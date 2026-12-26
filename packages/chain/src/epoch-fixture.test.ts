import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { publicKeyFromSecret } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { digest } from "./protocol.js";
import { SyntheticStateRuntime } from "./fixtures/inauguration-state.js";
import {
  activate,
  boundaryHeight,
  SyntheticEpochStore,
  syntheticApplicationConversionSchema,
  syntheticApplicationSchema,
  transitionSchema,
  type SyntheticApplicationUpdate,
  type Transition,
} from "./fixtures/epoch-store.js";
import {
  Committee,
  HotStuff,
  committeeGenesisSchema,
  signVote,
  type CommitteeGenesis,
  type ConsensusConfig,
  type ConsensusSnapshot,
  type FinalityProof,
  type QuorumCertificate,
} from "./consensus.js";

// Public synthetic keys only. This fixture is not a production epoch coordinator.
const secrets = Array.from({ length: 5 }, (_, i) => new Uint8Array(32).fill(i + 1));
const publicKeys = secrets.map((secret) => toHex(publicKeyFromSecret(secret)));
const now = 1_700_000_000_000;
const genesis = committeeGenesisSchema.parse({
  version: 2,
  network: "synthetic-epochs-only",
  application: "a".repeat(64),
  initialStateRoot: "0".repeat(64),
  owner: null,
  epoch: 0,
  validators: publicKeys.slice(0, 4).map((publicKey) => ({ publicKey, power: 1 })),
});
const nextValidators = publicKeys.slice(1).map((publicKey, i) => ({ publicKey, power: i < 2 ? 1 : 2 }));

function scheduled(committee: Committee, validators = nextValidators): Transition {
  return transitionSchema.parse({
    version: 1,
    previousCommittee: committee.id,
    nextEpoch: committee.genesis.epoch + 1,
    boundaryHeight,
    validators,
  });
}

async function epochFixture(pinned: CommitteeGenesis, transition: Transition, reverseDelivery = false) {
  const committee = new Committee(pinned);
  const snapshots: (ConsensusSnapshot | null)[] = pinned.validators.map(() => null);
  const configs: ConsensusConfig[] = pinned.validators.map((validator, i) => {
    const keyIndex = publicKeys.indexOf(validator.publicKey);
    const secretKey = secrets[keyIndex];
    if (!secretKey) throw new Error("Fixture has no synthetic key for validator");
    return {
      genesis: pinned,
      secretKey,
      now: () => now,
      store: {
        load: () => structuredClone(snapshots[i]),
        save: (snapshot) => {
          snapshots[i] = structuredClone(snapshot);
        },
      },
      execute: async ({ parent, transactions, height }) => {
        if (transactions.length) throw new Error("Synthetic fixture accepts no application transactions");
        return height === boundaryHeight
          ? digest("nexnet synthetic epoch boundary v1", transition)
          : digest("nexnet synthetic epoch state v1", {
              parent: parent?.stateRoot ?? pinned.initialStateRoot,
              height,
              epoch: pinned.epoch,
              validatorSetHash: digest("nexnet synthetic validator set v1", pinned.validators),
            });
      },
    };
  });
  const nodes = await Promise.all(configs.map((config) => HotStuff.open(config)));
  async function round() {
    const leader = nodes.find((node) => node.validator === node.leader);
    if (!leader) throw new Error("Missing fixture leader");
    const block = await leader.propose([]);
    let qc: QuorumCertificate | null = null;
    const recipients = reverseDelivery ? [...nodes].reverse() : nodes;
    for (const node of recipients) {
      const vote = await node.receiveProposal(block);
      if (vote) qc = (await leader.receiveVote(vote)) ?? qc;
    }
    if (!qc) throw new Error("Fixture could not form a quorum");
    for (const node of recipients) await node.receiveQC(qc);
    return { block, qc };
  }
  async function restart() {
    for (const [i, config] of configs.entries()) nodes[i] = await HotStuff.open(config);
  }
  return { committee, nodes, round, restart };
}

test("synthetic epoch handoff is deterministic across delivery order and restart", async () => {
  const transcripts = [];
  for (const reverseDelivery of [false, true]) {
    const transition = scheduled(new Committee(genesis));
    const old = await epochFixture(genesis, transition, reverseDelivery);
    await old.round();
    await old.round();
    expect(old.nodes[0]!.finality()).toBeNull();
    await old.round();
    const beforeBoundary = old.nodes[0]!.finality();
    expect(() => activate(old.committee, transition, beforeBoundary)).toThrow("not at the epoch boundary");
    await old.round();
    await old.restart();
    await old.round();
    const proof = old.nodes[0]!.finality();
    expect(proof?.blocks[0].height).toBe(3);
    const activated = activate(old.committee, JSON.parse(JSON.stringify(transition)), proof);
    expect(activated.epoch).toBe(1);
    expect(activated.validators.map((v) => v.power)).toEqual([1, 1, 2, 2]);
    expect(activated.initialStateRoot).toBe(proof!.blocks[0].stateRoot);
    for (const node of old.nodes) expect(activate(old.committee, transition, node.finality())).toEqual(activated);

    const nextCommittee = new Committee(activated);
    expect(nextCommittee.id).not.toBe(old.committee.id);
    const nextTransition = scheduled(nextCommittee, genesis.validators);
    const next = await epochFixture(activated, nextTransition, reverseDelivery);
    const opening = await next.round();
    expect(opening.block.epoch).toBe(1);
    expect(opening.block.height).toBe(1);
    expect(opening.block.stateRoot).toBe(
      digest("nexnet synthetic epoch state v1", {
        parent: proof!.blocks[0].stateRoot,
        height: 1,
        epoch: 1,
        validatorSetHash: digest("nexnet synthetic validator set v1", nextValidators),
      }),
    );
    await next.round();
    await next.round();
    const nextProof = next.nodes[0]!.finality();
    expect(nextCommittee.verifyFinality(nextProof)).toBe(true);
    const checkpoints = next.nodes.map((node) => node.checkpoint());
    await next.restart();
    expect(next.nodes.map((node) => node.checkpoint())).toEqual(checkpoints);
    await next.round();
    await next.round();
    const secondHandoff = activate(nextCommittee, nextTransition, next.nodes[0]!.finality());
    expect(secondHandoff.epoch).toBe(2);
    expect(secondHandoff.validators).toEqual(genesis.validators);
    transcripts.push({ activated, openingStateRoot: opening.block.stateRoot, secondHandoff });
  }
  expect(transcripts[1]).toEqual(transcripts[0]);
});

test("pending membership and power changes apply only to the next synthetic epoch", async () => {
  const committee = new Committee(genesis);
  const transition = scheduled(committee);
  const old = await epochFixture(genesis, transition);
  const first = await old.round();
  const vote = (index: number, chainId: string, epoch: number) =>
    signVote({ chainId, epoch, view: 1, blockId: first.block.id }, secrets[index]!);
  expect(committee.verifyVote(vote(0, committee.id, 0))).toBe(true);
  expect(committee.verifyVote(vote(4, committee.id, 0))).toBe(false);
  await old.round();
  await old.round();
  await old.round();
  await old.round();
  const next = new Committee(activate(committee, transition, old.nodes[0]!.finality()));
  expect(next.verifyVote(vote(0, next.id, 1))).toBe(false);
  expect(next.verifyVote(vote(4, next.id, 1))).toBe(true);
  expect(next.verifyVote(vote(4, next.id, 0))).toBe(false);
  expect(next.verifyQC(first.qc)).toBe(false);
  expect(committee.verifyVote(vote(4, next.id, 1))).toBe(false);
  expect(next.quorum([publicKeys[1]!, publicKeys[2]!, publicKeys[3]!])).toBe(false);
  expect(next.quorum([publicKeys[1]!, publicKeys[3]!, publicKeys[4]!])).toBe(true);
  expect(next.quorum([publicKeys[3]!, publicKeys[3]!, publicKeys[4]!])).toBe(false);
});

test("synthetic activation rejects unfinalized, foreign, tampered, and replayed handoffs", async () => {
  const committee = new Committee(genesis);
  const transition = scheduled(committee);
  const old = await epochFixture(genesis, transition);
  const first = await old.round();
  expect(() => activate(committee, transition, first.qc)).toThrow("Old committee finality");
  await old.round();
  await old.round();
  await old.round();
  await old.round();
  const proof = old.nodes[0]!.finality();
  if (!proof) throw new Error("Missing fixture proof");
  expect(() =>
    activate(committee, transition, { ...proof, qc: { ...proof.qc, votes: proof.qc.votes.slice(0, 2) } }),
  ).toThrow("Old committee finality");
  const altered = structuredClone(proof);
  altered.blocks[0].stateRoot = "f".repeat(64);
  expect(() => activate(committee, transition, altered)).toThrow("Old committee finality");
  expect(() => activate(new Committee({ ...genesis, network: "foreign" }), transition, proof)).toThrow(
    "another committee or epoch",
  );
  expect(() => activate(committee, { ...transition, nextEpoch: 2 }, proof)).toThrow("another committee or epoch");
  expect(() => activate(committee, { ...transition, validators: genesis.validators }, proof)).toThrow(
    "does not commit this transition",
  );
  expect(() => activate(committee, { ...transition, validators: [...nextValidators].reverse() }, proof)).toThrow(
    "does not commit this transition",
  );
  const next = new Committee(activate(committee, transition, proof));
  expect(() => activate(next, transition, proof)).toThrow("another committee or epoch");
});

test("synthetic transition parser rejects malformed validator sets and descriptors", () => {
  const transition = scheduled(new Committee(genesis));
  const invalid = [
    null,
    { ...transition, version: 2 },
    { ...transition, boundaryHeight: 2 },
    { ...transition, previousCommittee: "invalid" },
    { ...transition, nextEpoch: -1 },
    { ...transition, nextEpoch: 1.5 },
    { ...transition, nextEpoch: Number.MAX_SAFE_INTEGER },
    { ...transition, unexpected: true },
    { ...transition, validators: nextValidators.slice(0, 3) },
    {
      ...transition,
      validators: Array.from({ length: 22 }, (_, i) => ({ publicKey: i.toString(16).padStart(64, "0"), power: 1 })),
    },
    { ...transition, validators: [nextValidators[0], ...nextValidators.slice(0, 3)] },
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER].map((power) => ({
      ...transition,
      validators: nextValidators.map((v, i) => (i === 0 ? { ...v, power } : v)),
    })),
    { ...transition, validators: nextValidators.map((v, i) => (i === 0 ? { ...v, publicKey: "xyz" } : v)) },
  ];
  for (const input of invalid) expect(() => transitionSchema.parse(input)).toThrow();
});

async function finalizedBoundary(fixture: Awaited<ReturnType<typeof epochFixture>>): Promise<FinalityProof> {
  for (let i = 0; i < boundaryHeight + 2; i++) await fixture.round();
  const proof = fixture.nodes[0]!.finality();
  if (!proof) throw new Error("Missing synthetic boundary finality");
  return proof;
}

async function writeEpoch(
  input: {
    path: string;
    pauseBeforeCommit: boolean;
    pinned?: CommitteeGenesis;
  } & (
    | { operation?: "handoff" | "application"; transition: Transition; proof: FinalityProof }
    | { operation: "update"; update: SyntheticApplicationUpdate }
    | { operation: "convert"; conversion: typeof schemaConversion }
    | { operation: "import"; archive: Awaited<ReturnType<SyntheticEpochStore["exportApplication"]>> }
  ),
) {
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "fixtures/epoch-writer.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(10_000),
  });
  const { pinned = genesis, ...request } = input;
  child.stdin.write(JSON.stringify({ ...request, genesis: pinned }));
  child.stdin.end();
  try {
    const first = await child.stdout.getReader().read();
    const output = new TextDecoder().decode(first.value);
    if (input.pauseBeforeCommit) {
      expect(output).toBe("uncommitted\n");
      child.kill("SIGKILL");
      expect(await child.exited).not.toBe(0);
    } else {
      const exitCode = await child.exited;
      if (exitCode !== 0) throw new Error(await new Response(child.stderr).text());
      expect(output).toBe("committed\n");
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

const scratch = resolve(import.meta.dir, "../../../../epoch-handoff-tests");

test("durable synthetic handoff survives committed restart and rolls back a killed writer", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "restart-"));
  const path = join(dir, "epochs.sqlite");
  try {
    const transition = scheduled(new Committee(genesis));
    const proof = await finalizedBoundary(await epochFixture(genesis, transition));
    await writeEpoch({ path, transition, proof, pauseBeforeCommit: false });
    let store = new SyntheticEpochStore(path, genesis);
    let before;
    try {
      before = store.read();
      expect(before).toEqual({ revision: 1, genesis: activate(new Committee(genesis), transition, proof) });
    } finally {
      store.close();
    }
    const nextCommittee = new Committee(before.genesis);
    const nextTransition = scheduled(nextCommittee, genesis.validators);
    const nextFixture = await epochFixture(before.genesis, nextTransition);
    const nextProof = await finalizedBoundary(nextFixture);
    await writeEpoch({ path, transition: nextTransition, proof: nextProof, pauseBeforeCommit: true });
    store = new SyntheticEpochStore(path, genesis);
    try {
      expect(store.read()).toEqual(before);
    } finally {
      store.close();
    }
    await writeEpoch({ path, transition: nextTransition, proof: nextProof, pauseBeforeCommit: false });
    store = new SyntheticEpochStore(path, genesis);
    try {
      expect(store.read()).toEqual({ revision: 2, genesis: activate(nextCommittee, nextTransition, nextProof) });
      expect(() => store.commit(nextTransition, nextProof)).toThrow("another committee or epoch");
      expect(store.read().revision).toBe(2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

const schemaConversion = syntheticApplicationConversionSchema.parse({ version: 1, from: 1, to: 2 });

function applicationContents(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      layout: db.query("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all(),
      snapshots: db
        .query<{ revision: number; snapshot: string }, []>(
          "SELECT revision,snapshot FROM synthetic_application ORDER BY revision",
        )
        .all(),
      updates: db.query("SELECT sequence,command FROM synthetic_application_updates ORDER BY sequence").all(),
      epoch: db.query("SELECT * FROM synthetic_epoch_state ORDER BY id").all(),
      handoffs: db.query("SELECT revision,record FROM synthetic_epoch_handoffs ORDER BY revision").all(),
    };
  } finally {
    db.close();
  }
}

test("versioned schema conversion retains application semantics across handoffs, crashes, and replay", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "schema-conversion-"));
  const results = [];
  try {
    for (const conversionRevision of [1, 2]) {
      const path = join(dir, `${conversionRevision}.sqlite`);
      let store = new SyntheticEpochStore(path, applicationGenesis);
      try {
        if (conversionRevision === 1) {
          const db = new Database(path);
          try {
            db.exec(
              "CREATE TABLE synthetic_application (revision INTEGER PRIMARY KEY, snapshot TEXT NOT NULL); CREATE TABLE synthetic_application_updates (sequence INTEGER PRIMARY KEY, command TEXT NOT NULL)",
            );
            db.query("INSERT INTO synthetic_application VALUES(0,?)").run(
              JSON.stringify({
                version: 1,
                revision: 0,
                committeeId: new Committee(applicationGenesis).id,
                state: syntheticApplication,
              }),
            );
          } finally {
            db.close();
          }
        } else store.initializeApplication(syntheticApplication);
        const updates: SyntheticApplicationUpdate[] = [];
        const handoffs: { transition: Transition; proof: FinalityProof }[] = [];
        const expected = structuredClone(syntheticApplication);
        for (let epoch = 0; epoch < 2; epoch++) {
          const before: SyntheticApplicationUpdate = {
            version: 1,
            sequence: epoch * 2 + 1,
            revision: epoch,
            committeeId: new Committee(store.read().genesis).id,
            recordId: "note-z",
            append: epoch === 0 ? "|before-one" : "|before-two",
          };
          store.updateApplication(before);
          expected.records[0]!.body += before.append;
          updates.push(before);
          const transition = scheduled(
            new Committee(store.read().genesis),
            epoch === 0 ? nextValidators : genesis.validators,
          );
          const proof = await finalizedBoundary(
            await epochFixture(store.read().genesis, transition, conversionRevision === 2),
          );
          store.commitApplication(transition, proof);
          handoffs.push({ transition, proof });
          const after: SyntheticApplicationUpdate = {
            ...before,
            sequence: epoch * 2 + 2,
            revision: epoch + 1,
            committeeId: new Committee(store.read().genesis).id,
            recordId: "note-a",
            append: epoch === 0 ? "|after-one" : "|after-two",
          };
          store.updateApplication(after);
          expected.records[1]!.body += after.append;
          updates.push(after);
          expect(store.applicationState().state).toEqual(expected);

          if (epoch + 1 === conversionRevision) {
            const beforeConversion = { epoch: store.read(), application: store.applicationState() };
            const persisted = applicationContents(path);
            expect(persisted.snapshots.map((row) => JSON.parse(row.snapshot).state.version)).toEqual(
              Array(conversionRevision + 1).fill(1),
            );
            expect(() =>
              store.convertApplication(schemaConversion, () => {
                throw new Error("interrupted conversion");
              }),
            ).toThrow("interrupted conversion");
            expect(applicationContents(path)).toEqual(persisted);
            store.close();
            await writeEpoch({
              path,
              operation: "convert",
              conversion: schemaConversion,
              pinned: applicationGenesis,
              pauseBeforeCommit: true,
            });
            store = new SyntheticEpochStore(path, applicationGenesis);
            expect(applicationContents(path)).toEqual(persisted);
            expect({ epoch: store.read(), application: store.applicationState() }).toEqual(beforeConversion);
            store.close();
            await writeEpoch({
              path,
              operation: "convert",
              conversion: schemaConversion,
              pinned: applicationGenesis,
              pauseBeforeCommit: false,
            });
            store = new SyntheticEpochStore(path, applicationGenesis);
            expect({ epoch: store.read(), application: store.applicationState() }).toEqual(beforeConversion);
            const converted = applicationContents(path);
            expect(converted.layout).toEqual(persisted.layout);
            expect(converted.updates).toEqual(persisted.updates);
            expect(converted.epoch).toEqual(persisted.epoch);
            expect(converted.handoffs).toEqual(persisted.handoffs);
            expect(converted.snapshots.map((row) => JSON.parse(row.snapshot).state.version)).toEqual(
              Array(conversionRevision + 1).fill(2),
            );
            expect(JSON.parse(converted.snapshots[0]!.snapshot).state).toEqual({
              schema: "nexnet.synthetic.records",
              version: 2,
              entries: [
                {
                  key: "note-z",
                  content: { heading: "天気 / weather", text: "line one\nline two 🌲" },
                  tags: ["local", "draft"],
                  status: "active",
                },
                { key: "note-a", content: { heading: "", text: "" }, tags: [], status: "archived" },
                {
                  key: "note-7",
                  content: { heading: "Keep punctuation", text: 'zero: 0; quote: "' },
                  tags: ["solo"],
                  status: "active",
                },
              ],
            });
            store.convertApplication(schemaConversion, () => {
              throw new Error("Replay must not write");
            });
            expect(applicationContents(path)).toEqual(converted);
          }
        }
        const complete = { epoch: store.read(), application: store.applicationState() };
        const persisted = applicationContents(path);
        expect(persisted.snapshots.map((row) => JSON.parse(row.snapshot).state.version)).toEqual([2, 2, 2]);
        store.close();
        await writeEpoch({
          path,
          operation: "convert",
          conversion: schemaConversion,
          pinned: applicationGenesis,
          pauseBeforeCommit: false,
        });
        store = new SyntheticEpochStore(path, applicationGenesis);
        for (const update of updates) store.updateApplication(update);
        for (const handoff of handoffs) store.commitApplication(handoff.transition, handoff.proof);
        expect({ epoch: store.read(), application: store.applicationState() }).toEqual(complete);
        expect(applicationContents(path)).toEqual(persisted);
        expect(complete.application.state.records[0]!.body).toBe("line one\nline two 🌲|before-one|before-two");
        expect(complete.application.state.records[1]!.body).toBe("|after-one|after-two");
        results.push(complete);
      } finally {
        store.close();
      }
    }
    expect(results[1]).toEqual(results[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("schema conversion rejects unknown requests and persisted versions without changing state", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "schema-rejection-"));
  const path = join(dir, "epochs.sqlite");
  const store = new SyntheticEpochStore(path, applicationGenesis);
  try {
    store.initializeApplication(syntheticApplication);
    const transition = scheduled(new Committee(applicationGenesis));
    const proof = await finalizedBoundary(await epochFixture(applicationGenesis, transition));
    store.commitApplication(transition, proof);
    const initial = { epoch: store.read(), application: store.applicationState() };
    for (const converted of [false, true]) {
      if (converted) store.convertApplication(schemaConversion);
      const persisted = applicationContents(path);
      for (const malformed of [
        { ...schemaConversion, version: 2 },
        { ...schemaConversion, from: 0 },
        { ...schemaConversion, to: 3 },
        { ...schemaConversion, from: 2, to: 1 },
        { ...schemaConversion, extra: true },
      ]) {
        expect(() => store.convertApplication(malformed)).toThrow();
        expect(applicationContents(path)).toEqual(persisted);
        expect({ epoch: store.read(), application: store.applicationState() }).toEqual(initial);
      }
      const db = new Database(path);
      try {
        const opening = JSON.parse(persisted.snapshots[1]!.snapshot);
        for (const corrupted of [
          { ...opening, version: 9 },
          { ...opening, state: { ...opening.state, version: 9 } },
          { ...opening, state: { ...opening.state, schema: "unknown.application" } },
          { ...opening, state: syntheticApplication },
        ].slice(0, converted ? 4 : 3)) {
          db.query("UPDATE synthetic_application SET snapshot=? WHERE revision=1").run(JSON.stringify(corrupted));
          const beforeRejection = applicationContents(path);
          expect(() => store.applicationState()).toThrow();
          expect(() => store.convertApplication(schemaConversion)).toThrow();
          expect(() => store.commitApplication(transition, proof)).toThrow();
          expect(() =>
            store.updateApplication({
              version: 1,
              sequence: 1,
              revision: 1,
              committeeId: initial.application.committeeId,
              recordId: "note-z",
              append: "must not persist",
            }),
          ).toThrow();
          expect(applicationContents(path)).toEqual(beforeRejection);
          expect(store.read()).toEqual(initial.epoch);
        }
        db.query("UPDATE synthetic_application SET snapshot=? WHERE revision=1").run(persisted.snapshots[1]!.snapshot);
        const first = JSON.parse(persisted.snapshots[0]!.snapshot);
        db.query("UPDATE synthetic_application SET snapshot=? WHERE revision=0").run(
          JSON.stringify({ ...first, state: { ...first.state, version: 9 } }),
        );
        const beforeRejection = applicationContents(path);
        expect(() => store.applicationState()).toThrow();
        expect(() => store.convertApplication(schemaConversion)).toThrow();
        expect(applicationContents(path)).toEqual(beforeRejection);
        db.query("UPDATE synthetic_application SET snapshot=? WHERE revision=0").run(persisted.snapshots[0]!.snapshot);
      } finally {
        db.close();
      }
      expect(applicationContents(path)).toEqual(persisted);
      expect({ epoch: store.read(), application: store.applicationState() }).toEqual(initial);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

const syntheticApplication = syntheticApplicationSchema.parse({
  schema: "nexnet.synthetic.records",
  version: 1,
  records: [
    {
      id: "note-z",
      title: "天気 / weather",
      body: "line one\nline two 🌲",
      labels: ["local", "draft"],
      archived: false,
    },
    { id: "note-a", title: "", body: "", labels: [], archived: true },
    { id: "note-7", title: "Keep punctuation", body: 'zero: 0; quote: "', labels: ["solo"], archived: false },
  ],
});
const applicationGenesis = committeeGenesisSchema.parse({
  ...genesis,
  initialStateRoot: digest("nexnet synthetic application v1", syntheticApplication),
});

test("synthetic application records survive two handoffs, interrupted migration, and idempotent replay", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "application-"));
  const results = [];
  try {
    for (const reverseDelivery of [false, true]) {
      const path = join(dir, `${reverseDelivery}.sqlite`);
      let store = new SyntheticEpochStore(path, applicationGenesis);
      try {
        store.initializeApplication(syntheticApplication);
        store.initializeApplication(syntheticApplication);
        expect(store.applicationState().state).toEqual(syntheticApplication);
        const receipts: { transition: Transition; proof: FinalityProof }[] = [];
        for (let epoch = 0; epoch < 2; epoch++) {
          const before = store.read();
          const beforeApplication = store.applicationState();
          const transition = scheduled(
            new Committee(before.genesis),
            epoch === 0 ? nextValidators : genesis.validators,
          );
          const proof = await finalizedBoundary(await epochFixture(before.genesis, transition, reverseDelivery));
          store.close();
          if (epoch === 1) {
            await writeEpoch({
              path,
              transition,
              proof,
              pauseBeforeCommit: true,
              operation: "application",
              pinned: applicationGenesis,
            });
            store = new SyntheticEpochStore(path, applicationGenesis);
            expect(store.read()).toEqual(before);
            expect(store.applicationState()).toEqual(beforeApplication);
            store.close();
          }
          await writeEpoch({
            path,
            transition,
            proof,
            pauseBeforeCommit: false,
            operation: "application",
            pinned: applicationGenesis,
          });
          store = new SyntheticEpochStore(path, applicationGenesis);
          const migrated = store.applicationState();
          expect(migrated).toEqual({
            version: 1,
            revision: epoch + 1,
            committeeId: new Committee(store.read().genesis).id,
            state: syntheticApplication,
          });
          store.commitApplication(transition, proof);
          expect(store.applicationState()).toEqual(migrated);
          expect(store.read().revision).toBe(epoch + 1);
          expect(() => store.commitApplication(transition, { ...proof, qc: { ...proof.qc, votes: [] } })).toThrow(
            "Old committee finality",
          );
          expect(store.applicationState()).toEqual(migrated);
          receipts.push({ transition, proof });
        }
        const complete = { epoch: store.read(), application: store.applicationState() };
        store.close();
        store = new SyntheticEpochStore(path, applicationGenesis);
        for (const receipt of receipts) store.commitApplication(receipt.transition, receipt.proof);
        expect({ epoch: store.read(), application: store.applicationState() }).toEqual(complete);
        results.push(complete);
      } finally {
        store.close();
      }
    }
    expect(results[1]).toEqual(results[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("synthetic application migration rejects schema, version, and pinned-state mismatch without advancing", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "application-schema-"));
  const path = join(dir, "epochs.sqlite");
  const store = new SyntheticEpochStore(path, applicationGenesis);
  try {
    const before = store.read();
    expect(() => store.initializeApplication({ ...syntheticApplication, version: 2 })).toThrow();
    expect(() => store.initializeApplication({ ...syntheticApplication, schema: "unknown.application" })).toThrow();
    expect(() => store.initializeApplication({ ...syntheticApplication, records: [] })).toThrow(
      "does not match pinned genesis",
    );
    expect(store.read()).toEqual(before);
    store.initializeApplication(syntheticApplication);
    const initial = store.applicationState();
    const transition = scheduled(new Committee(applicationGenesis));
    const proof = await finalizedBoundary(await epochFixture(applicationGenesis, transition));
    const db = new Database(path);
    try {
      for (const malformed of [
        { ...initial, version: 2 },
        { ...initial, state: { ...syntheticApplication, version: 2 } },
        { ...initial, state: { ...syntheticApplication, schema: "unknown.application" } },
        { ...initial, state: { ...syntheticApplication, records: [] } },
      ]) {
        db.query("UPDATE synthetic_application SET snapshot=? WHERE revision=0").run(JSON.stringify(malformed));
        expect(() => store.applicationState()).toThrow();
        expect(() => store.commitApplication(transition, proof)).toThrow();
        expect(store.read()).toEqual(before);
      }
      db.query("UPDATE synthetic_application SET snapshot=? WHERE revision=0").run(JSON.stringify(initial));
    } finally {
      db.close();
    }
    expect(store.applicationState()).toEqual(initial);
    store.commitApplication(transition, proof);
    expect(store.applicationState().state).toEqual(syntheticApplication);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("disposable epoch stores replay the same synthetic fixture deterministically", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "replay-"));
  const results = [];
  try {
    for (const reverseDelivery of [false, true]) {
      const path = join(dir, `${reverseDelivery}.sqlite`);
      let store = new SyntheticEpochStore(path, genesis);
      try {
        for (let epoch = 0; epoch < 2; epoch++) {
          const current = store.read();
          const committee = new Committee(current.genesis);
          const transition = scheduled(committee, epoch === 0 ? nextValidators : genesis.validators);
          const proof = await finalizedBoundary(await epochFixture(current.genesis, transition, reverseDelivery));
          const before = store.read();
          expect(() => store.commit({ ...transition, nextEpoch: epoch + 2 }, proof)).toThrow(
            "another committee or epoch",
          );
          expect(store.read()).toEqual(before);
          store.commit(transition, proof);
          const committed = store.read();
          store.close();
          store = new SyntheticEpochStore(path, genesis);
          expect(store.read()).toEqual(committed);
        }
        results.push(store.read());
      } finally {
        store.close();
      }
    }
    expect(results[0]?.revision).toBe(2);
    expect(results[1]).toEqual(results[0]);
    const db = new Database(join(dir, "false.sqlite"));
    try {
      db.query("UPDATE synthetic_epoch_state SET active_genesis=? WHERE id=1").run(JSON.stringify(genesis));
    } finally {
      db.close();
    }
    const corrupted = new SyntheticEpochStore(join(dir, "false.sqlite"), genesis);
    try {
      expect(() => corrupted.read()).toThrow("differs from replay");
    } finally {
      corrupted.close();
    }
    const expected = results[0];
    if (!expected) throw new Error("Missing synthetic replay result");
    const tampered = new Database(join(dir, "false.sqlite"));
    try {
      tampered
        .query("UPDATE synthetic_epoch_state SET active_genesis=? WHERE id=1")
        .run(JSON.stringify(expected.genesis));
      tampered
        .query(
          "UPDATE synthetic_epoch_handoffs SET record=json_set(record,'$.proof.qc.votes[0].signature',?) WHERE revision=1",
        )
        .run("0".repeat(128));
    } finally {
      tampered.close();
    }
    const invalidProof = new SyntheticEpochStore(join(dir, "false.sqlite"), genesis);
    try {
      expect(() => invalidProof.read()).toThrow("Old committee finality is required");
      expect(() => invalidProof.commit({}, {})).toThrow("Old committee finality is required");
    } finally {
      invalidProof.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("in-epoch updates before and after both handoffs survive crashes and replay exactly once", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "updates-"));
  const results = [];
  try {
    for (const reverseDelivery of [false, true]) {
      const path = join(dir, `${reverseDelivery}.sqlite`);
      let store = new SyntheticEpochStore(path, applicationGenesis);
      try {
        store.initializeApplication(syntheticApplication);
        const expected = structuredClone(syntheticApplication);
        const updates: SyntheticApplicationUpdate[] = [];
        const handoffs: { transition: Transition; proof: FinalityProof }[] = [];
        for (let epoch = 0; epoch < 2; epoch++) {
          const priorEpoch = store.read();
          const priorApplication = store.applicationState();
          const append = epoch === 0 ? "|before-one" : "|before-two";
          const before: SyntheticApplicationUpdate = {
            version: 1,
            sequence: epoch * 2 + 1,
            revision: epoch,
            committeeId: new Committee(priorEpoch.genesis).id,
            recordId: "note-z",
            append,
          };
          store.close();
          if (epoch === 1) {
            await writeEpoch({
              path,
              operation: "update",
              update: before,
              pinned: applicationGenesis,
              pauseBeforeCommit: true,
            });
            store = new SyntheticEpochStore(path, applicationGenesis);
            expect(store.read()).toEqual(priorEpoch);
            expect(store.applicationState()).toEqual(priorApplication);
            store.close();
          }
          await writeEpoch({
            path,
            operation: "update",
            update: before,
            pinned: applicationGenesis,
            pauseBeforeCommit: false,
          });
          store = new SyntheticEpochStore(path, applicationGenesis);
          expected.records[0]!.body += append;
          expect(store.applicationState().state).toEqual(expected);
          store.updateApplication(before);
          expect(store.applicationState().state).toEqual(expected);
          updates.push(before);

          const transition = scheduled(
            new Committee(priorEpoch.genesis),
            epoch === 0 ? nextValidators : genesis.validators,
          );
          const proof = await finalizedBoundary(await epochFixture(priorEpoch.genesis, transition, reverseDelivery));
          const beforeHandoff = { epoch: store.read(), application: store.applicationState() };
          store.close();
          if (epoch === 1) {
            await writeEpoch({
              path,
              transition,
              proof,
              operation: "application",
              pinned: applicationGenesis,
              pauseBeforeCommit: true,
            });
            store = new SyntheticEpochStore(path, applicationGenesis);
            expect({ epoch: store.read(), application: store.applicationState() }).toEqual(beforeHandoff);
            store.close();
          }
          await writeEpoch({
            path,
            transition,
            proof,
            operation: "application",
            pinned: applicationGenesis,
            pauseBeforeCommit: false,
          });
          store = new SyntheticEpochStore(path, applicationGenesis);
          expect(store.applicationState().state).toEqual(expected);
          expect(store.read().revision).toBe(epoch + 1);
          handoffs.push({ transition, proof });

          const after: SyntheticApplicationUpdate = {
            version: 1,
            sequence: epoch * 2 + 2,
            revision: epoch + 1,
            committeeId: new Committee(store.read().genesis).id,
            recordId: "note-a",
            append: epoch === 0 ? "|after-one" : "|after-two",
          };
          store.close();
          await writeEpoch({
            path,
            operation: "update",
            update: after,
            pinned: applicationGenesis,
            pauseBeforeCommit: false,
          });
          store = new SyntheticEpochStore(path, applicationGenesis);
          expected.records[1]!.body += after.append;
          expect(store.applicationState().state).toEqual(expected);
          store.updateApplication(after);
          expect(store.applicationState().state).toEqual(expected);
          updates.push(after);
        }
        const complete = { epoch: store.read(), application: store.applicationState() };
        store.close();
        store = new SyntheticEpochStore(path, applicationGenesis);
        for (const update of updates) store.updateApplication(update);
        for (const handoff of handoffs) store.commitApplication(handoff.transition, handoff.proof);
        expect({ epoch: store.read(), application: store.applicationState() }).toEqual(complete);
        expect(store.applicationState().state.records[0]!.body).toBe("line one\nline two 🌲|before-one|before-two");
        expect(store.applicationState().state.records[1]!.body).toBe("|after-one|after-two");
        results.push(complete);
      } finally {
        store.close();
      }
    }
    expect(results[1]).toEqual(results[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("in-epoch updates reject invalid versions, gaps, conflicting retries, and epoch order", async () => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "update-order-"));
  const path = join(dir, "epochs.sqlite");
  const store = new SyntheticEpochStore(path, applicationGenesis);
  try {
    store.initializeApplication(syntheticApplication);
    const initial = { epoch: store.read(), application: store.applicationState() };
    const first: SyntheticApplicationUpdate = {
      version: 1,
      sequence: 1,
      revision: 0,
      committeeId: new Committee(applicationGenesis).id,
      recordId: "note-7",
      append: "|first",
    };
    for (const malformed of [
      { ...first, version: 2 },
      { ...first, sequence: 0 },
      { ...first, sequence: 1.5 },
      { ...first, sequence: 2 },
      { ...first, revision: 1 },
      { ...first, committeeId: "f".repeat(64) },
      { ...first, recordId: "missing" },
      { ...first, append: "x".repeat(257) },
    ]) {
      expect(() => store.updateApplication(malformed)).toThrow();
      expect({ epoch: store.read(), application: store.applicationState() }).toEqual(initial);
    }
    store.updateApplication(first);
    const once = store.applicationState();
    expect(() => store.updateApplication({ ...first, append: "|different" })).toThrow("Conflicting");
    expect(() => store.updateApplication({ ...first, sequence: 3 })).toThrow("sequence");
    expect(store.applicationState()).toEqual(once);
    const transition = scheduled(new Committee(applicationGenesis));
    const proof = await finalizedBoundary(await epochFixture(applicationGenesis, transition));
    store.commitApplication(transition, proof);
    expect(() => store.updateApplication({ ...first, sequence: 2 })).toThrow("another synthetic epoch");
    const second: SyntheticApplicationUpdate = {
      ...first,
      sequence: 2,
      revision: 1,
      committeeId: new Committee(store.read().genesis).id,
      append: "|second",
    };
    store.updateApplication(second);
    const complete = { epoch: store.read(), application: store.applicationState() };
    expect(complete.application.state.records[2]!.body).toBe('zero: 0; quote: "|first|second');
    const db = new Database(path);
    try {
      for (const malformed of [
        { ...second, version: 2 },
        { ...second, sequence: 3 },
        { ...second, revision: 0, committeeId: first.committeeId },
      ]) {
        db.query("UPDATE synthetic_application_updates SET command=? WHERE sequence=2").run(JSON.stringify(malformed));
        expect(() => store.applicationState()).toThrow();
        expect(() => store.updateApplication(second)).toThrow();
        expect(() => store.commitApplication(transition, proof)).toThrow();
        expect(store.read()).toEqual(complete.epoch);
      }
      db.query("UPDATE synthetic_application_updates SET command=? WHERE sequence=2").run(JSON.stringify(second));
    } finally {
      db.close();
    }
    expect({ epoch: store.read(), application: store.applicationState() }).toEqual(complete);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

const compiler = process.env.NEXNET_IN_BINARY ?? Bun.which("in");

test.skipIf(!compiler)(
  "compiled synthetic state import rejects malformed frames and identity changes",
  async () => {
    if (!compiler) throw new Error("Compiler is required");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "compiled-state-"));
    try {
      const runtime = new SyntheticStateRuntime(compiler, dir);
      const identity = Array.from({ length: 96 }, (_, i) => i + 1);
      // One archived note: id=z, empty title, body=🌲, labels=[empty,x].
      const frame = [1, 7, ...identity, 1, 1, 122, 0, 4, 240, 159, 140, 178, 2, 0, 1, 120, 1];
      expect(await runtime.execute(frame, identity)).toEqual(frame);
      const empty = [1, 0, ...identity, 0];
      expect(await runtime.execute(empty, identity)).toEqual(empty);
      for (const index of [2, 34, 66]) {
        const foreign = [...frame];
        foreign[index] = 0;
        await expect(runtime.execute(foreign, identity)).rejects.toThrow("rule 64");
      }
      await expect(runtime.execute([2, ...frame.slice(1)], identity)).rejects.toThrow("rule 63");
      for (const malformed of [frame.slice(0, -1), [...frame, 0], [...frame.slice(0, -1), 2]])
        await expect(runtime.execute(malformed, identity)).rejects.toThrow("rule 65");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!compiler)(
  "inauguration state archives round-trip both handoffs and retain committed state after interrupted import",
  async () => {
    if (!compiler) throw new Error("Compiler is required");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "state-roundtrip-"));
    const runtime = new SyntheticStateRuntime(compiler, dir);
    const source = new SyntheticEpochStore(join(dir, "source.sqlite"), applicationGenesis);
    const path = join(dir, "target.sqlite");
    let target = new SyntheticEpochStore(path, applicationGenesis);
    try {
      source.initializeApplication(syntheticApplication);
      target.initializeApplication(syntheticApplication);
      target.convertApplication(schemaConversion);
      const initial = await source.exportApplication(runtime);
      await target.importApplication(initial, runtime);
      const expected = structuredClone(syntheticApplication);
      for (let epoch = 0; epoch < 2; epoch++) {
        const before: SyntheticApplicationUpdate = {
          version: 1,
          sequence: epoch * 2 + 1,
          revision: epoch,
          committeeId: new Committee(source.read().genesis).id,
          recordId: "note-z",
          append: epoch === 0 ? "|before-one" : "|before-two",
        };
        source.updateApplication(before);
        expected.records[0]!.body += before.append;
        const transition = scheduled(
          new Committee(source.read().genesis),
          epoch === 0 ? nextValidators : genesis.validators,
        );
        const proof = await finalizedBoundary(await epochFixture(source.read().genesis, transition));
        source.commitApplication(transition, proof);
        const after: SyntheticApplicationUpdate = {
          ...before,
          sequence: epoch * 2 + 2,
          revision: epoch + 1,
          committeeId: new Committee(source.read().genesis).id,
          recordId: "note-a",
          append: epoch === 0 ? "|after-one" : "|after-two",
        };
        source.updateApplication(after);
        expected.records[1]!.body += after.append;
        if (epoch === 0) source.convertApplication(schemaConversion);
        const archive = await source.exportApplication(runtime);
        expect(archive.current.state).toEqual(expected);
        expect(archive.current).toEqual(source.applicationState());
        expect(archive.handoffs).toHaveLength(epoch + 1);
        expect(archive.updates).toHaveLength((epoch + 1) * 2);
        const prior = applicationContents(path);
        if (epoch === 1) {
          await expect(
            target.importApplication(archive, runtime, () => {
              throw new Error("interrupted import");
            }),
          ).rejects.toThrow("interrupted import");
          expect(applicationContents(path)).toEqual(prior);
          target.close();
          await writeEpoch({ path, operation: "import", archive, pinned: applicationGenesis, pauseBeforeCommit: true });
          target = new SyntheticEpochStore(path, applicationGenesis);
          expect(applicationContents(path)).toEqual(prior);
          expect(target.read().revision).toBe(1);
          expect(target.applicationState().state.records[0]!.body).toBe("line one\nline two 🌲|before-one");
        }
        target.close();
        await writeEpoch({ path, operation: "import", archive, pinned: applicationGenesis, pauseBeforeCommit: false });
        target = new SyntheticEpochStore(path, applicationGenesis);
        expect(target.applicationState()).toEqual(archive.current);
        expect(target.read()).toEqual(source.read());
        expect(await target.exportApplication(runtime)).toEqual(archive);
        const committed = applicationContents(path);
        expect(committed.snapshots.map((row) => JSON.parse(row.snapshot).state.version)).toEqual(
          Array(epoch + 2).fill(2),
        );
        await target.importApplication(archive, runtime, () => {
          throw new Error("Replay must not write");
        });
        expect(applicationContents(path)).toEqual(committed);
        await expect(target.importApplication(initial, runtime)).rejects.toThrow("replace committed history");
        expect(applicationContents(path)).toEqual(committed);
      }
      expect(target.applicationState().state).toEqual(expected);
      expect(target.applicationState().state.records[0]!.body).toBe("line one\nline two 🌲|before-one|before-two");
      expect(target.applicationState().state.records[1]!.body).toBe("|after-one|after-two");
    } finally {
      source.close();
      target.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!compiler)(
  "inauguration state imports reject schema, identity, proof, and replay mismatches atomically",
  async () => {
    if (!compiler) throw new Error("Compiler is required");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "state-rejection-"));
    const runtime = new SyntheticStateRuntime(compiler, dir);
    const source = new SyntheticEpochStore(join(dir, "source.sqlite"), applicationGenesis);
    const path = join(dir, "target.sqlite");
    const target = new SyntheticEpochStore(path, applicationGenesis);
    try {
      source.initializeApplication(syntheticApplication);
      target.initializeApplication(syntheticApplication);
      source.updateApplication({
        version: 1,
        sequence: 1,
        revision: 0,
        committeeId: new Committee(applicationGenesis).id,
        recordId: "note-z",
        append: "|import",
      });
      const transition = scheduled(new Committee(applicationGenesis));
      const proof = await finalizedBoundary(await epochFixture(applicationGenesis, transition));
      source.commitApplication(transition, proof);
      const archive = await source.exportApplication(runtime);
      const badProof = structuredClone(archive);
      badProof.handoffs[0]!.proof.qc.votes = [];
      const badSnapshot = structuredClone(archive);
      badSnapshot.snapshots[1]!.state.records[0]!.body += "|wrong";
      const badOrder = structuredClone(archive);
      badOrder.updates[0]!.sequence = 2;
      const badCurrent = structuredClone(archive);
      badCurrent.current.state.records[0]!.body += "|not-in-history";
      const before = applicationContents(path);
      for (const malformed of [
        { ...archive, schema: "unknown" },
        { ...archive, version: 2 },
        { ...archive, runtime: "f".repeat(64) },
        { ...archive, initial: { ...archive.initial, network: "foreign-synthetic" } },
        { ...archive, initial: { ...archive.initial, application: "f".repeat(64) } },
        { ...archive, current: { ...archive.current, committeeId: "f".repeat(64) } },
        { ...archive, current: { ...archive.current, state: { ...archive.current.state, version: 2 } } },
        badProof,
        badSnapshot,
        badOrder,
        badCurrent,
      ]) {
        await expect(target.importApplication(malformed, runtime)).rejects.toThrow();
        expect(applicationContents(path)).toEqual(before);
        expect(target.read().revision).toBe(0);
        expect(target.applicationState().state).toEqual(syntheticApplication);
      }
      const unavailable = new SyntheticStateRuntime(process.execPath, dir);
      await expect(target.importApplication(archive, unavailable)).rejects.toThrow("execution failed");
      expect(applicationContents(path)).toEqual(before);
      await target.importApplication(archive, runtime);
      expect(await target.exportApplication(runtime)).toEqual(archive);
      const committed = applicationContents(path);
      const conflicting = structuredClone(archive);
      conflicting.updates[0]!.append = "|different";
      await expect(target.importApplication(conflicting, runtime)).rejects.toThrow("replace committed history");
      expect(applicationContents(path)).toEqual(committed);
    } finally {
      source.close();
      target.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
