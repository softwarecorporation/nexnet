import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateSigningKeyPair, publicKeyFromSecret, sign } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { commandSchema, digest, signingMessage, type Command, type Transaction } from "./protocol.js";
import {
  HotStuff,
  Committee,
  signProposal,
  signVote,
  type ConsensusConfig,
  type ConsensusSnapshot,
  type QuorumCertificate,
} from "./consensus.js";
import { SqliteConsensusStore, InaugurationConsensusApplication } from "./consensus-node.js";
import { Inauguration } from "./inauguration.js";
import { ChainState } from "./state.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const workRoot = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests");

async function network(powers = [1, 1, 1, 1]) {
  const keys = powers.map(() => generateSigningKeyPair());
  const genesis = {
    version: 2 as const,
    network: "hotstuff-test",
    application: "a".repeat(64),
    initialStateRoot: "0".repeat(64),
    owner: null,
    epoch: 0,
    validators: keys.map((key, i) => ({ publicKey: toHex(key.publicKey), power: powers[i]! })),
  };
  const snapshots: (ConsensusSnapshot | null)[] = keys.map(() => null);
  let failSave = -1;
  const configs: ConsensusConfig[] = keys.map((key, i) => ({
    genesis,
    secretKey: key.secretKey,
    store: {
      load: () => snapshots[i],
      save: (snapshot) => {
        if (failSave === i) throw new Error("simulated durable write failure");
        snapshots[i] = structuredClone(snapshot);
      },
    },
    execute: async ({ parent, transactions }) =>
      digest("consensus test state", { parent: parent?.stateRoot ?? genesis.initialStateRoot, transactions }),
  }));
  const nodes = await Promise.all(configs.map((config) => HotStuff.open(config)));
  const leader = () => nodes.find((node) => node.validator === nodes[0]!.leader)!;
  async function round(participants = nodes) {
    const proposer = leader();
    const block = await proposer.propose([]);
    const votes = await Promise.all(participants.map((node) => node.receiveProposal(block)));
    let qc: QuorumCertificate | null = null;
    for (const vote of votes) if (vote) qc = (await proposer.receiveVote(vote)) ?? qc;
    if (qc) for (const node of participants) await node.receiveQC(qc);
    return { block, votes, qc };
  }
  return {
    keys,
    genesis,
    nodes,
    snapshots,
    configs,
    leader,
    round,
    failSave(i: number) {
      failSave = i;
    },
  };
}

test("four validators commit only after three certified consecutive blocks and replay their durable locks", async () => {
  const f = await network();
  const first = await f.round();
  expect(first.qc).not.toBeNull();
  expect(f.nodes.map((n) => n.committedBlocks().length)).toEqual([0, 0, 0, 0]);
  expect(f.nodes[0]!.finality()).toBeNull();
  await f.round();
  expect(f.nodes.map((n) => n.committedBlocks().length)).toEqual([0, 0, 0, 0]);
  await f.round();
  expect(f.nodes.map((n) => n.committedBlocks().map((b) => b.id))).toEqual(f.nodes.map(() => [first.block.id]));
  expect(f.nodes[0]!.committee.verifyFinality(f.nodes[0]!.finality())).toBe(true);
  for (let i = 0; i < f.nodes.length; i++) {
    const before = f.nodes[i]!.checkpoint();
    f.nodes[i] = await HotStuff.open(f.configs[i]!);
    expect(f.nodes[i]!.checkpoint()).toEqual(before);
  }
  const next = await f.round();
  expect(next.qc).not.toBeNull();
  expect(f.nodes.map((n) => n.committedBlocks().length)).toEqual([2, 2, 2, 2]);
});

test("recovery requires proposal history for timeout authority as well as the stored high QC", async () => {
  const f = await network();
  const initial = f.nodes[0]!.checkpoint();
  await f.round();
  const timeouts = await Promise.all(f.nodes.map((node) => node.timeout()));
  f.snapshots[0] = { ...initial, view: 2, lastTimeout: timeouts[0]! };
  await expect(HotStuff.open(f.configs[0]!)).rejects.toThrow("Missing certified proposal");
  f.snapshots[0] = { ...initial, view: 3, timeoutCertificate: { view: 2, timeouts: timeouts.slice(0, 3) } };
  await expect(HotStuff.open(f.configs[0]!)).rejects.toThrow("Missing certified proposal");
});

test("duplicate votes do not form a quorum and exactly two-thirds power is insufficient", async () => {
  const f = await network([2, 2, 1, 1]);
  const leader = f.leader();
  const proposal = await leader.propose([]);
  const a = await f.nodes[0]!.receiveProposal(proposal);
  const b = await f.nodes[1]!.receiveProposal(proposal);
  const c = await f.nodes[2]!.receiveProposal(proposal);
  expect(await leader.receiveVote(a)).toBeNull();
  expect(await leader.receiveVote(a)).toBeNull();
  expect(await leader.receiveVote(b)).toBeNull();
  const qc = await leader.receiveVote(c);
  expect(qc).not.toBeNull();
  expect(leader.committee.verifyQC(qc)).toBe(true);
  expect(leader.committee.verifyQC({ ...qc!, votes: [qc!.votes[0], qc!.votes[0], qc!.votes[1]] })).toBe(false);
  const outsider = generateSigningKeyPair();
  expect(
    leader.committee.verifyVote(
      signVote({ chainId: proposal.chainId, epoch: 0, view: 1, blockId: proposal.id }, outsider.secretKey),
    ),
  ).toBe(false);
  expect(new Committee({ ...f.genesis, epoch: 1 }).verifyQC(qc)).toBe(false);
  expect(new Committee({ ...f.genesis, network: "different" }).verifyQC(qc)).toBe(false);
});

test("a crashed leader is replaced by a timeout quorum; no quorum means no view jump", async () => {
  const f = await network();
  const participants = f.nodes.filter((node) => node !== f.leader());
  const timeouts = await Promise.all(participants.map((node) => node.timeout()));
  for (const node of participants) {
    expect(await node.receiveTimeout(timeouts[0])).toBeNull();
    expect(await node.receiveTimeout(timeouts[1])).toBeNull();
    expect(node.view).toBe(1);
    expect(await node.receiveTimeout(timeouts[2])).not.toBeNull();
    expect(node.view).toBe(2);
  }
  const newLeader = participants.find((node) => node.validator === node.leader)!;
  const proposal = await newLeader.propose([]);
  expect(proposal.view).toBe(2);
  expect(proposal.timeout).not.toBeNull();
  let qc: QuorumCertificate | null = null;
  for (const node of participants) {
    const vote = await node.receiveProposal(proposal);
    if (vote) qc = (await newLeader.receiveVote(vote)) ?? qc;
  }
  expect(qc).not.toBeNull();
  const lagging = f.nodes.find((node) => !participants.includes(node))!;
  expect(await lagging.receiveProposal(proposal)).not.toBeNull();
  await lagging.receiveQC(qc);
  expect(lagging.view).toBe(3);
});

test("split votes and delayed messages cannot create conflicting commits after a partition heals", async () => {
  const f = await network();
  const proposal = await f.leader().propose([]);
  const key = f.keys.find((key) => toHex(key.publicKey) === proposal.proposer)!;
  const { id: _id, signature: _signature, ...body } = proposal;
  const conflicting = signProposal({ ...body, timestamp: body.timestamp + 1 }, key.secretKey);
  const left = await Promise.all(f.nodes.slice(0, 2).map((n) => n.receiveProposal(proposal)));
  const right = await Promise.all(f.nodes.slice(2).map((n) => n.receiveProposal(conflicting)));
  for (const node of f.nodes.slice(0, 2)) expect(await node.receiveProposal(conflicting)).toBeNull();
  for (const node of f.nodes.slice(2)) expect(await node.receiveProposal(proposal)).toBeNull();
  for (const vote of [...left, ...right]) expect(await f.leader().receiveVote(vote)).toBeNull();
  const timeouts = await Promise.all(f.nodes.map((node) => node.timeout()));
  for (const node of f.nodes) {
    for (const timeout of timeouts) await node.receiveTimeout(timeout);
    expect(node.view).toBe(2);
  }
  const chosen = await f.round();
  await f.round();
  await f.round();
  const committed = f.nodes[0]!.committedBlocks().map((block) => block.id);
  expect(committed).toEqual([chosen.block.id]);
  for (const node of f.nodes) {
    await node.receiveProposal(proposal);
    await node.receiveProposal(conflicting);
    expect(node.committedBlocks().map((block) => block.id)).toEqual(committed);
  }
});

test("a restart cannot release a second vote, proposal, or post-timeout vote in the same view", async () => {
  const f = await network();
  const proposal = await f.leader().propose([]);
  const index = f.nodes.findIndex((node) => node !== f.leader());
  const first = await f.nodes[index]!.receiveProposal(proposal);
  const restarted = await HotStuff.open(f.configs[index]!);
  expect(await restarted.receiveProposal(proposal)).toEqual(first);
  const { id: _id, signature: _signature, ...body } = proposal;
  const key = f.keys.find((key) => toHex(key.publicKey) === proposal.proposer)!;
  const sibling = signProposal({ ...body, timestamp: body.timestamp + 1 }, key.secretKey);
  expect(await restarted.receiveProposal(sibling)).toBeNull();
  const leaderIndex = f.nodes.findIndex((node) => node.validator === proposal.proposer);
  const restartedLeader = await HotStuff.open(f.configs[leaderIndex]!);
  expect(await restartedLeader.propose([])).toEqual(proposal);
  const freshIndex = f.nodes.findIndex((_, i) => i !== leaderIndex && i !== index);
  const timeout = await f.nodes[freshIndex]!.timeout();
  const afterTimeout = await HotStuff.open(f.configs[freshIndex]!);
  expect(await afterTimeout.timeout()).toEqual(timeout);
  expect(await afterTimeout.receiveProposal(proposal)).toBeNull();
});

test("failed durable writes release no vote and stop later signing until reopen", async () => {
  const f = await network();
  const proposal = await f.leader().propose([]);
  const index = f.nodes.findIndex((node) => node !== f.leader());
  f.failSave(index);
  await expect(f.nodes[index]!.receiveProposal(proposal)).rejects.toThrow("durable write failure");
  await expect(f.nodes[index]!.timeout()).rejects.toThrow("reopen before signing");
  expect(f.snapshots[index]!.lastVote).toBeNull();
  f.failSave(-1);
  const recovered = await HotStuff.open(f.configs[index]!);
  expect(await recovered.receiveProposal(proposal)).not.toBeNull();
});

test("validators execute before voting and reject a leader's false state root", async () => {
  const f = await network();
  const proposal = await f.leader().propose([]);
  const { id: _id, signature: _signature, ...body } = proposal;
  const key = f.keys.find((key) => toHex(key.publicKey) === proposal.proposer)!;
  const falseState = signProposal({ ...body, stateRoot: "f".repeat(64) }, key.secretKey);
  const node = f.nodes.find((node) => node !== f.leader())!;
  await expect(node.receiveProposal(falseState)).rejects.toThrow("local execution");
  expect(node.checkpoint().lastVote).toBeNull();
  expect(await node.receiveProposal(proposal)).not.toBeNull();
});

test("competing SQLite writers cannot release two votes from a stale validator snapshot", async () => {
  mkdirSync(workRoot, { recursive: true });
  const dir = mkdtempSync(join(workRoot, "hotstuff-writer-"));
  const firstStore = new SqliteConsensusStore(join(dir, "validator.sqlite"));
  const secondStore = new SqliteConsensusStore(join(dir, "validator.sqlite"));
  try {
    const f = await network();
    const proposal = await f.leader().propose([]);
    const config = f.configs.find((config) => toHex(publicKeyFromSecret(config.secretKey)) !== proposal.proposer)!;
    const first = await HotStuff.open({ ...config, store: firstStore });
    const second = await HotStuff.open({ ...config, store: secondStore });
    expect(await first.receiveProposal(proposal)).not.toBeNull();
    await expect(second.receiveProposal(proposal)).rejects.toThrow("Another validator writer");
    await expect(second.timeout()).rejects.toThrow("reopen before signing");
  } finally {
    firstStore.close();
    secondStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!binary)(
  "four SQLite validators execute inauguration, finalize public posts and replay the same state",
  async () => {
    mkdirSync(workRoot, { recursive: true });
    const dir = mkdtempSync(join(workRoot, "hotstuff-inauguration-"));
    const keys = Array.from({ length: 4 }, () => generateSigningKeyPair());
    const inApp = new Inauguration(binary!, dir);
    const genesis = {
      version: 2 as const,
      network: "nexnet-hotstuff-integration",
      application: inApp.applicationHash,
      initialStateRoot: new ChainState().root(),
      owner: null,
      epoch: 0,
      validators: keys.map((key) => ({ publicKey: toHex(key.publicKey), power: 1 })),
    };
    const committee = new Committee(genesis);
    const stores = keys.map((_, i) => new SqliteConsensusStore(join(dir, `validator-${i}.sqlite`)));
    const nodes: HotStuff[] = [];
    const wallet = generateSigningKeyPair();
    const now = Date.now();
    function transaction(nonce: number, action: Command["action"]): Transaction {
      const command = commandSchema.parse({
        version: 1,
        chainId: committee.id,
        signer: { kind: "ed25519", publicKey: toHex(wallet.publicKey) },
        nonce,
        createdAt: now,
        action,
      });
      return { command, signature: toHex(sign(wallet.secretKey, new TextEncoder().encode(signingMessage(command)))) };
    }
    async function round(transactions: Transaction[]) {
      const leader = nodes.find((node) => node.validator === node.leader)!;
      const proposal = await leader.propose(transactions);
      let qc: QuorumCertificate | null = null;
      for (const node of nodes) {
        const vote = await node.receiveProposal(proposal);
        if (vote) qc = (await leader.receiveVote(vote)) ?? qc;
      }
      if (!qc) throw new Error("No integration quorum");
      for (const node of nodes) await node.receiveQC(qc);
      return proposal;
    }
    try {
      for (const [i, key] of keys.entries())
        nodes.push(
          await HotStuff.open({
            genesis,
            secretKey: key.secretKey,
            store: stores[i]!,
            execute: new InaugurationConsensusApplication(genesis, inApp).execute,
            now: () => now,
          }),
        );
      await round([transaction(1, { type: "identity.register" })]);
      const post = await round([
        transaction(2, { type: "room.post", room: "public", text: "Finalized by the inauguration committee" }),
      ]);
      expect(nodes.every((node) => node.committedBlocks().length === 0)).toBe(true);
      await round([]);
      expect(nodes.every((node) => node.committedBlocks().length === 1)).toBe(true);
      await round([]);
      for (const node of nodes) {
        expect(node.committedBlocks().at(-1)?.id).toBe(post.id);
        expect(node.committedBlocks().at(-1)?.transactions).toEqual(post.transactions);
        expect(committee.verifyQC(node.checkpoint().highQC)).toBe(true);
      }
      const before = nodes[0]!.checkpoint();
      stores[0]!.close();
      stores[0] = new SqliteConsensusStore(join(dir, "validator-0.sqlite"));
      nodes[0] = await HotStuff.open({
        genesis,
        secretKey: keys[0]!.secretKey,
        store: stores[0]!,
        execute: new InaugurationConsensusApplication(genesis, inApp).execute,
        now: () => now,
      });
      expect(nodes[0]!.checkpoint()).toEqual(before);
      const leader = nodes.find((node) => node.validator === node.leader)!;
      await expect(
        leader.propose([transaction(3, { type: "username.register", username: "too_early" })]),
      ).rejects.toMatchObject({ code: 4 });
    } finally {
      for (const store of stores) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test("a superseded proposal and its descendants are ignored during catch-up without changing committed history", async () => {
  const f = await network();
  const rounds = [];
  for (let i = 0; i < 5; i++) rounds.push(await f.round());
  const [block1, block2, block3] = rounds.map((round) => round.block);
  const qc2 = rounds[1]!.qc!;
  // A validly signed sibling of block3 whose parent is only block2, so it no longer
  // extends the committed block3. This is what a restarted stale leader still serves.
  const proposer3 = f.keys.find((key) => toHex(key.publicKey) === block3!.proposer)!;
  const { id: _id, signature: _signature, ...body } = block3!;
  const stale3 = signProposal({ ...body, timestamp: body.timestamp + 1 }, proposer3.secretKey);
  const node = f.nodes[0]!;
  const before = node.checkpoint();
  expect(await node.receiveProposal(stale3)).toBeNull();
  expect(node.checkpoint()).toEqual(before);
  expect(node.proposal(stale3.id)).toBeNull();
  expect(node.isObsoleteProposal(stale3.id)).toBe(true);
  expect(node.isObsoleteProposal("f".repeat(64))).toBe(false);

  // A child on the stale branch must also be ignored; its parent was never admitted.
  const votes = [0, 1, 2].map((index) =>
    signVote({ chainId: node.committee.id, epoch: 0, view: stale3.view, blockId: stale3.id }, f.keys[index]!.secretKey),
  );
  const staleQC = {
    chainId: node.committee.id,
    epoch: 0,
    view: stale3.view,
    blockId: stale3.id,
    votes: votes
      .map(({ validator, signature }) => ({ validator, signature }))
      .sort((a, b) => a.validator.localeCompare(b.validator)),
  };
  expect(node.committee.verifyQC(staleQC)).toBe(true);
  const view4 = stale3.view + 1;
  const proposer4 = f.keys.find((key) => toHex(key.publicKey) === node.committee.leader(view4))!;
  const stale4 = signProposal(
    {
      version: 2,
      chainId: node.committee.id,
      epoch: 0,
      view: view4,
      height: stale3.height + 1,
      parent: stale3.id,
      justify: staleQC,
      timeout: null,
      proposer: toHex(proposer4.publicKey),
      timestamp: stale3.timestamp,
      transactions: [],
      stateRoot: stale3.stateRoot,
    },
    proposer4.secretKey,
  );
  expect(await node.receiveProposal(stale4)).toBeNull();
  expect(node.proposal(stale4.id)).toBeNull();
  expect(node.checkpoint()).toEqual(before);
  // Normal consensus continues on the committed branch.
  const next = await f.round();
  expect(next.qc).not.toBeNull();
  expect(
    node
      .committedBlocks()
      .map((block) => block.id)
      .slice(0, 3),
  ).toEqual([block1!.id, block2!.id, block3!.id]);
});

test("invalid signatures are still rejected before stale classification", async () => {
  const f = await network();
  for (let i = 0; i < 5; i++) await f.round();
  const block = (await f.round()).block;
  const { id: _id, signature: _signature, ...body } = block;
  const tampered = { ...body, id: block.id, signature: "00".repeat(64) };
  await expect(f.nodes[0]!.receiveProposal(tampered)).rejects.toThrow("Invalid signed proposal");
});
