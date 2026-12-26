import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { HotStuff, Committee, type ConsensusSnapshot, type ExecutionInput } from "./consensus.js";
import { ConsensusNetwork } from "./consensus-network.js";
import { InaugurationConsensusApplication, SqliteConsensusStore } from "./consensus-node.js";
import { Inauguration } from "./inauguration.js";
import { ChainState } from "./state.js";
import { commandSchema, digest, signingMessage, type Transaction } from "./protocol.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const workRoot = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests");

async function cluster(inauguration?: Inauguration, directory?: string, size = 4) {
  const keys = Array.from({ length: size }, () => generateSigningKeyPair());
  const genesis = {
    version: 2 as const,
    network: "http-committee",
    application: inauguration?.applicationHash ?? "a".repeat(64),
    initialStateRoot: inauguration ? new ChainState().root() : "0".repeat(64),
    owner: null,
    epoch: 0,
    validators: keys.map((key) => ({ publicKey: toHex(key.publicKey), power: 1 })),
  };
  const nodes: HotStuff[] = [];
  const networks: ConsensusNetwork[] = [];
  const snapshots: (ConsensusSnapshot | null)[] = keys.map(() => null);
  const stores = keys.map((_, i) => (directory ? new SqliteConsensusStore(join(directory, `${i}.sqlite`)) : null));
  const online = keys.map(() => true);
  const contacts = keys.map(() => new Set<string>());
  let now = 0;
  let transactions: (node: HotStuff) => Promise<Transaction[]> = async () => [];
  const errors: string[] = [];
  const servers = keys.map((_, i) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => (online[i] ? networks[i]!.fetch(request) : new Response(null, { status: 503 })),
    }),
  );
  const urls = servers.map((server) => `http://127.0.0.1:${server.port}`);
  async function open(i: number) {
    const execute = inauguration
      ? new InaugurationConsensusApplication(genesis, inauguration).execute
      : async ({ parent, transactions }: ExecutionInput) =>
          digest("network test state", { parent: parent?.stateRoot ?? genesis.initialStateRoot, transactions });
    nodes[i] = await HotStuff.open({
      genesis,
      secretKey: keys[i]!.secretKey,
      execute,
      store: stores[i] ?? {
        load: () => snapshots[i],
        save: (value) => {
          snapshots[i] = value;
        },
      },
    });
    networks[i] = new ConsensusNetwork({
      node: nodes[i]!,
      peers: keys.flatMap((key, j) => (i === j ? [] : [{ validator: toHex(key.publicKey), url: urls[j]! }])),
      now: () => now,
      blockMs: 0,
      timeoutMs: 50,
      requestMs: 2000,
      fetch: async (input, init) => {
        const url = new URL(input);
        if (url.pathname === "/v2/consensus/status") contacts[i]!.add(url.origin);
        return fetch(input, init);
      },
      transactions: () => transactions(nodes[i]!),
      onError: (error) => {
        errors.push(String(error));
      },
    });
  }
  try {
    for (let i = 0; i < keys.length; i++) await open(i);
  } catch (error) {
    for (const server of servers) await server.stop(true);
    for (const store of stores) store?.close();
    throw error;
  }
  return {
    nodes,
    networks,
    urls,
    online,
    genesis,
    errors,
    contacts,
    setTransactions(value: typeof transactions) {
      transactions = value;
    },
    async tick(count = 1) {
      for (let n = 0; n < count; n++) {
        now += 10;
        await Promise.all(networks.map((network, i) => (online[i] ? network.tick() : Promise.resolve())));
      }
    },
    async restart(i: number) {
      await networks[i]!.stop();
      stores[i]?.close();
      if (directory) stores[i] = new SqliteConsensusStore(join(directory, `${i}.sqlite`));
      await open(i);
    },
    async close() {
      for (const network of networks) await network.stop();
      for (const server of servers) await server.stop(true);
      for (const store of stores) store?.close();
    },
  };
}

test("followers contact the leader, while only the leader collects from every validator", async () => {
  for (const size of [4, 7]) {
    const f = await cluster(undefined, undefined, size);
    try {
      await f.tick();
      for (let i = 0; i < size; i++) {
        const expected = i === 1 ? f.urls.filter((_, j) => i !== j) : [f.urls[1]!];
        expect([...f.contacts[i]!].sort()).toEqual(expected.sort());
      }
    } finally {
      await f.close();
    }
  }
});

test("HTTP validators replace an offline leader, catch up paginated history and resume after restart", async () => {
  const f = await cluster();
  try {
    // View one belongs to validator one. Three others must advance without it.
    f.online[1] = false;
    await f.tick(60);
    const active = f.nodes.filter((_, i) => f.online[i]);
    const committed = active[0]!.committedBlocks();
    expect(committed.length).toBeGreaterThan(4);
    expect(active.every((node) => node.committedBlocks().some((block) => block.id === committed[0]!.id))).toBe(true);
    expect(f.nodes[1]!.committedBlocks()).toEqual([]);
    f.online[1] = true;
    await f.tick(35);
    expect(f.nodes[1]!.committedBlocks().some((block) => block.id === committed.at(-1)!.id)).toBe(true);
    const prefix = f.nodes[1]!.committedBlocks().map((block) => block.id);
    await f.restart(1);
    await f.tick(20);
    for (const node of f.nodes)
      expect(
        node
          .committedBlocks()
          .slice(0, prefix.length)
          .map((block) => block.id),
      ).toEqual(prefix);
    const response = await fetch(`${f.urls[0]}/v2/consensus/proposals?after=-1`);
    expect(response.status).toBe(400);
    expect(f.errors.some((error) => error.includes("Consensus peer request failed"))).toBe(true);
    expect(f.errors.filter((error) => !error.includes("Consensus peer request failed"))).toEqual([]);
  } finally {
    await f.close();
  }
}, 120_000);

test("an HTTP minority cannot advance or finalize until quorum connectivity returns", async () => {
  const f = await cluster();
  try {
    f.online[2] = false;
    f.online[3] = false;
    await f.tick(12);
    expect(f.nodes.slice(0, 2).map((node) => node.view)).toEqual([1, 1]);
    expect(f.nodes.slice(0, 2).map((node) => node.committedBlocks())).toEqual([[], []]);
    f.online[2] = true;
    f.online[3] = true;
    await f.tick(18);
    expect(f.nodes.every((node) => node.committedBlocks().length > 0)).toBe(true);
    const first = f.nodes[0]!.committedBlocks()[0]!.id;
    expect(f.nodes.every((node) => node.committedBlocks()[0]!.id === first)).toBe(true);
  } finally {
    await f.close();
  }
}, 30_000);

test.skipIf(!binary)(
  "four HTTP SQLite validators finalize inauguration posts and retain them across restart",
  async () => {
    mkdirSync(workRoot, { recursive: true });
    const directory = mkdtempSync(join(workRoot, "http-consensus-"));
    const inauguration = new Inauguration(binary!, directory);
    const f = await cluster(inauguration, directory);
    try {
      const wallet = generateSigningKeyPair();
      const committee = new Committee(f.genesis);
      const commands = [
        { type: "identity.register" as const },
        { type: "room.post" as const, room: "public", text: "Public post finalized over HTTP" },
      ];
      const txs = commands.map((action, i) => {
        const command = commandSchema.parse({
          version: 1,
          chainId: committee.id,
          signer: { kind: "ed25519", publicKey: toHex(wallet.publicKey) },
          nonce: i + 1,
          createdAt: Date.now(),
          action,
        });
        return { command, signature: toHex(sign(wallet.secretKey, new TextEncoder().encode(signingMessage(command)))) };
      });
      f.setTransactions(async (node) => {
        let count = 0;
        for (let block = node.proposal(node.checkpoint().highQC.blockId); block; block = node.proposal(block.parent))
          count += block.transactions.length;
        return txs[count] ? [txs[count]!] : [];
      });
      await f.tick(18);
      for (const node of f.nodes) {
        expect(node.committedBlocks().flatMap((block) => block.transactions)).toEqual(txs);
      }
      const prefix = f.nodes[2]!.committedBlocks().map((block) => block.id);
      await f.restart(2);
      await f.tick(8);
      expect(
        f.nodes[2]!.committedBlocks()
          .slice(0, prefix.length)
          .map((block) => block.id),
      ).toEqual(prefix);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
