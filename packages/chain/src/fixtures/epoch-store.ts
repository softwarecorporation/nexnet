import { Database } from "bun:sqlite";
import { z } from "zod";
import { digest, hex32 } from "../protocol.js";
import { Committee, committeeGenesisSchema, finalitySchema, type CommitteeGenesis } from "../consensus.js";
import type { SyntheticStateRuntime } from "./inauguration-state.js";

export const boundaryHeight = 3;
export const transitionSchema = z
  .object({
    version: z.literal(1),
    previousCommittee: hex32,
    nextEpoch: committeeGenesisSchema.shape.epoch,
    boundaryHeight: z.literal(boundaryHeight),
    validators: committeeGenesisSchema.shape.validators,
  })
  .strict();
export type Transition = z.infer<typeof transitionSchema>;

export function activate(committee: Committee, input: unknown, proof: unknown): CommitteeGenesis {
  const transition = transitionSchema.parse(input);
  if (transition.previousCommittee !== committee.id || transition.nextEpoch !== committee.genesis.epoch + 1)
    throw new Error("Transition belongs to another committee or epoch");
  if (!committee.verifyFinality(proof)) throw new Error("Old committee finality is required");
  const checkpoint = proof.blocks[0];
  if (checkpoint.height !== boundaryHeight) throw new Error("Transition is not at the epoch boundary");
  if (checkpoint.stateRoot !== digest("nexnet synthetic epoch boundary v1", transition))
    throw new Error("Finalized state does not commit this transition");
  return committeeGenesisSchema.parse({
    ...committee.genesis,
    epoch: transition.nextEpoch,
    initialStateRoot: checkpoint.stateRoot,
    validators: transition.validators,
  });
}

const recordSchema = z
  .object({ version: z.literal(1), transition: transitionSchema, proof: finalitySchema, next: committeeGenesisSchema })
  .strict();

const syntheticRecordSchema = z
  .object({
    id: z.string().min(1).max(64),
    title: z.string().max(120),
    body: z.string().max(2048),
    labels: z.array(z.string().max(40)).max(8),
    archived: z.boolean(),
  })
  .strict();
export const syntheticApplicationSchema = z
  .object({
    schema: z.literal("nexnet.synthetic.records"),
    version: z.literal(1),
    records: z
      .array(syntheticRecordSchema)
      .max(64)
      .refine((records) => new Set(records.map((record) => record.id)).size === records.length, "Duplicate record"),
  })
  .strict();
const storedApplicationSchema = z.discriminatedUnion("version", [
  syntheticApplicationSchema,
  z
    .object({
      schema: z.literal("nexnet.synthetic.records"),
      version: z.literal(2),
      entries: z
        .array(
          z
            .object({
              key: syntheticRecordSchema.shape.id,
              content: z
                .object({ heading: syntheticRecordSchema.shape.title, text: syntheticRecordSchema.shape.body })
                .strict(),
              tags: syntheticRecordSchema.shape.labels,
              status: z.enum(["active", "archived"]),
            })
            .strict(),
        )
        .max(64)
        .refine((entries) => new Set(entries.map((entry) => entry.key)).size === entries.length, "Duplicate record"),
    })
    .strict(),
]);
export const applicationSnapshotSchema = z
  .object({
    version: z.literal(1),
    revision: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    committeeId: hex32,
    state: syntheticApplicationSchema,
  })
  .strict();
const storedSnapshotSchema = applicationSnapshotSchema.extend({ state: storedApplicationSchema });
export const syntheticApplicationConversionSchema = z
  .object({ version: z.literal(1), from: z.literal(1), to: z.literal(2) })
  .strict();

function decodeSnapshot(input: unknown, format: z.infer<typeof storedApplicationSchema>["version"]) {
  const snapshot = storedSnapshotSchema.parse(input);
  const state = snapshot.state;
  if (state.version !== format) throw new Error("Synthetic application storage format mismatch");
  if (state.version === 1) return applicationSnapshotSchema.parse(snapshot);
  return applicationSnapshotSchema.parse({
    ...snapshot,
    state: {
      schema: state.schema,
      version: 1,
      records: state.entries.map((entry) => ({
        id: entry.key,
        title: entry.content.heading,
        body: entry.content.text,
        labels: entry.tags,
        archived: entry.status === "archived",
      })),
    },
  });
}

function encodeSnapshot(
  snapshot: z.infer<typeof applicationSnapshotSchema>,
  format: z.infer<typeof storedApplicationSchema>["version"],
): z.infer<typeof storedSnapshotSchema> {
  if (format === 1) return snapshot;
  return {
    ...snapshot,
    state: {
      schema: snapshot.state.schema,
      version: 2,
      entries: snapshot.state.records.map((record) => ({
        key: record.id,
        content: { heading: record.title, text: record.body },
        tags: record.labels,
        status: record.archived ? "archived" : "active",
      })),
    },
  };
}

export const syntheticApplicationUpdateSchema = z
  .object({
    version: z.literal(1),
    sequence: applicationSnapshotSchema.shape.revision.min(1),
    revision: applicationSnapshotSchema.shape.revision,
    committeeId: hex32,
    recordId: z.string().min(1).max(64),
    append: z.string().min(1).max(256),
  })
  .strict();
export type SyntheticApplicationUpdate = z.infer<typeof syntheticApplicationUpdateSchema>;

export const syntheticApplicationArchiveSchema = z
  .object({
    schema: z.literal("nexnet.synthetic.inauguration-state"),
    version: z.literal(1),
    runtime: hex32,
    initial: committeeGenesisSchema,
    handoffs: z.array(recordSchema).max(16),
    snapshots: z.array(applicationSnapshotSchema).min(1).max(17),
    updates: z.array(syntheticApplicationUpdateSchema).max(256),
    current: applicationSnapshotSchema,
  })
  .strict();

/** Disposable synthetic fixture only; no production consensus store or runtime imports this adapter. */
export class SyntheticEpochStore {
  private readonly db: Database;
  private readonly initial: Committee;

  constructor(path: string, pinned: CommitteeGenesis) {
    this.initial = new Committee(pinned);
    this.db = new Database(path, { create: true });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS synthetic_epoch_state (
        id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1),
        revision INTEGER NOT NULL, initial_genesis TEXT NOT NULL, active_genesis TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS synthetic_epoch_handoffs (revision INTEGER PRIMARY KEY, record TEXT NOT NULL);
    `);
    const encoded = JSON.stringify(this.initial.genesis);
    this.db.query("INSERT OR IGNORE INTO synthetic_epoch_state VALUES(1,1,0,?,?)").run(encoded, encoded);
  }

  read(): { revision: number; genesis: CommitteeGenesis } {
    return this.db.transaction(() => {
      const state = this.db
        .query<{ version: number; revision: number; initial_genesis: string; active_genesis: string }, []>(
          "SELECT version,revision,initial_genesis,active_genesis FROM synthetic_epoch_state WHERE id=1",
        )
        .get();
      if (!state || state.version !== 1) throw new Error("Invalid synthetic epoch store version");
      const initial = new Committee(committeeGenesisSchema.parse(JSON.parse(state.initial_genesis)));
      if (initial.id !== this.initial.id) throw new Error("Synthetic epoch store belongs to another genesis");
      const rows = this.db
        .query<{ revision: number; record: string }, []>(
          "SELECT revision,record FROM synthetic_epoch_handoffs ORDER BY revision",
        )
        .all();
      let committee = initial;
      for (const [i, row] of rows.entries()) {
        if (row.revision !== i + 1) throw new Error("Synthetic handoff history has a revision gap");
        const record = recordSchema.parse(JSON.parse(row.record));
        const next = new Committee(activate(committee, record.transition, record.proof));
        if (next.id !== new Committee(record.next).id) throw new Error("Stored synthetic handoff differs from replay");
        committee = next;
      }
      const active = committeeGenesisSchema.parse(JSON.parse(state.active_genesis));
      if (state.revision !== rows.length || new Committee(active).id !== committee.id)
        throw new Error("Active synthetic epoch differs from replay");
      return { revision: rows.length, genesis: committee.genesis };
    })();
  }

  commit(input: unknown, proof: unknown, beforeCommit: () => void = () => {}): void {
    this.db
      .transaction(() => {
        const current = this.read();
        const next = activate(new Committee(current.genesis), input, proof);
        const record = recordSchema.parse({ version: 1, transition: input, proof, next });
        this.db
          .query("INSERT INTO synthetic_epoch_handoffs VALUES(?,?)")
          .run(current.revision + 1, JSON.stringify(record));
        this.db
          .query("UPDATE synthetic_epoch_state SET revision=?,active_genesis=? WHERE id=1")
          .run(current.revision + 1, JSON.stringify(next));
        beforeCommit();
      })
      .immediate();
  }

  initializeApplication(input: unknown): void {
    const state = syntheticApplicationSchema.parse(input);
    if (digest("nexnet synthetic application v1", state) !== this.initial.genesis.initialStateRoot)
      throw new Error("Synthetic application does not match pinned genesis");
    this.db
      .transaction(() => {
        if (this.read().revision !== 0) throw new Error("Initialize synthetic application before any handoff");
        this.db.exec(
          "CREATE TABLE IF NOT EXISTS synthetic_application (revision INTEGER PRIMARY KEY, snapshot TEXT NOT NULL); CREATE TABLE IF NOT EXISTS synthetic_application_updates (sequence INTEGER PRIMARY KEY, command TEXT NOT NULL)",
        );
        this.db
          .query("INSERT OR IGNORE INTO synthetic_application VALUES(0,?)")
          .run(JSON.stringify({ version: 1, revision: 0, committeeId: this.initial.id, state }));
        this.applicationAt(0);
      })
      .immediate();
  }

  private committeeAt(revision: number): Committee {
    if (revision === 0) return this.initial;
    const row = this.db
      .query<{ record: string }, [number]>("SELECT record FROM synthetic_epoch_handoffs WHERE revision=?")
      .get(revision);
    if (!row) throw new Error("Missing synthetic handoff");
    return new Committee(recordSchema.parse(JSON.parse(row.record)).next);
  }

  private applicationFormat(): z.infer<typeof storedApplicationSchema>["version"] {
    const row = this.db
      .query<{ snapshot: string }, []>("SELECT snapshot FROM synthetic_application WHERE revision=0")
      .get();
    if (!row) throw new Error("Missing synthetic application state");
    return storedSnapshotSchema.parse(JSON.parse(row.snapshot)).state.version;
  }

  private applicationAt(revision: number): z.infer<typeof applicationSnapshotSchema> {
    const format = this.applicationFormat();
    const rows = this.db
      .query<{ revision: number; snapshot: string }, []>(
        "SELECT revision,snapshot FROM synthetic_application ORDER BY revision",
      )
      .all();
    if (rows.length !== revision + 1) throw new Error("Synthetic application revision mismatch");
    let previousRevision = 0;
    const updates = this.db
      .query<{ sequence: number; command: string }, []>(
        "SELECT sequence,command FROM synthetic_application_updates ORDER BY sequence",
      )
      .all()
      .map((row, i) => {
        const update = syntheticApplicationUpdateSchema.parse(JSON.parse(row.command));
        if (row.sequence !== i + 1 || update.sequence !== i + 1)
          throw new Error("Invalid synthetic application update sequence");
        if (
          update.revision < previousRevision ||
          update.revision > revision ||
          update.committeeId !== this.committeeAt(update.revision).id
        )
          throw new Error("Invalid synthetic application update epoch order");
        previousRevision = update.revision;
        return update;
      });
    let cursor = 0;
    let expected: z.infer<typeof syntheticApplicationSchema> | undefined;
    let latest: z.infer<typeof applicationSnapshotSchema> | undefined;
    for (const [i, row] of rows.entries()) {
      const snapshot = decodeSnapshot(JSON.parse(row.snapshot), format);
      if (row.revision !== i || snapshot.revision !== i || snapshot.committeeId !== this.committeeAt(i).id)
        throw new Error("Synthetic application does not match epoch history");
      if (
        i === 0 &&
        digest("nexnet synthetic application v1", snapshot.state) !== this.initial.genesis.initialStateRoot
      )
        throw new Error("Synthetic application records differ from pinned state");
      if (
        expected &&
        digest("nexnet synthetic application v1", snapshot.state) !==
          digest("nexnet synthetic application v1", expected)
      )
        throw new Error("Synthetic application snapshot differs from replay");
      let state = snapshot.state;
      while (updates[cursor]?.revision === i) {
        const update = updates[cursor]!;
        const target = state.records.findIndex((record) => record.id === update.recordId);
        if (target < 0) throw new Error("Unknown synthetic application record");
        state = syntheticApplicationSchema.parse({
          ...state,
          records: state.records.map((record, index) =>
            index === target ? { ...record, body: record.body + update.append } : record,
          ),
        });
        cursor++;
      }
      expected = state;
      latest = { ...snapshot, state };
    }
    if (!latest) throw new Error("Missing synthetic application state");
    return latest;
  }

  applicationState(): z.infer<typeof applicationSnapshotSchema> {
    return this.db.transaction(() => this.applicationAt(this.read().revision))();
  }

  private applicationArchive(runtime: string): z.infer<typeof syntheticApplicationArchiveSchema> {
    const current = this.applicationAt(this.read().revision);
    const format = this.applicationFormat();
    return syntheticApplicationArchiveSchema.parse({
      schema: "nexnet.synthetic.inauguration-state",
      version: 1,
      runtime,
      initial: this.initial.genesis,
      handoffs: this.db
        .query<{ record: string }, []>("SELECT record FROM synthetic_epoch_handoffs ORDER BY revision")
        .all()
        .map((row) => JSON.parse(row.record)),
      snapshots: this.db
        .query<{ snapshot: string }, []>("SELECT snapshot FROM synthetic_application ORDER BY revision")
        .all()
        .map((row) => decodeSnapshot(JSON.parse(row.snapshot), format)),
      updates: this.db
        .query<{ command: string }, []>("SELECT command FROM synthetic_application_updates ORDER BY sequence")
        .all()
        .map((row) => JSON.parse(row.command)),
      current,
    });
  }

  async exportApplication(runtime: SyntheticStateRuntime): Promise<z.infer<typeof syntheticApplicationArchiveSchema>> {
    const archive = this.db.transaction(() => this.applicationArchive(runtime.applicationHash))();
    archive.current = await runtime.roundTrip(archive.current, this.initial.id);
    return archive;
  }

  async importApplication(
    input: unknown,
    runtime: SyntheticStateRuntime,
    beforeCommit: () => void = () => {},
  ): Promise<void> {
    const archive = syntheticApplicationArchiveSchema.parse(input);
    if (new Committee(archive.initial).id !== this.initial.id || archive.runtime !== runtime.applicationHash)
      throw new Error("Synthetic import application or genesis identity mismatch");
    const imported = await runtime.roundTrip(archive.current, this.initial.id);
    this.db
      .transaction(() => {
        const prior = this.applicationArchive(runtime.applicationHash);
        const retains = <T>(existing: readonly T[], incoming: readonly T[]) =>
          incoming.length >= existing.length &&
          JSON.stringify(incoming.slice(0, existing.length)) === JSON.stringify(existing);
        if (
          !retains(prior.handoffs, archive.handoffs) ||
          !retains(prior.snapshots, archive.snapshots) ||
          !retains(prior.updates, archive.updates)
        )
          throw new Error("Synthetic import would replace committed history");
        if (JSON.stringify(prior) === JSON.stringify(archive)) return;
        const format = this.applicationFormat();
        for (const [i, record] of archive.handoffs.entries()) {
          if (i >= prior.handoffs.length)
            this.db.query("INSERT INTO synthetic_epoch_handoffs VALUES(?,?)").run(i + 1, JSON.stringify(record));
        }
        for (const snapshot of archive.snapshots.slice(prior.snapshots.length))
          this.db
            .query("INSERT INTO synthetic_application VALUES(?,?)")
            .run(snapshot.revision, JSON.stringify(encodeSnapshot(snapshot, format)));
        for (const update of archive.updates.slice(prior.updates.length))
          this.db
            .query("INSERT INTO synthetic_application_updates VALUES(?,?)")
            .run(update.sequence, JSON.stringify(update));
        const active = archive.handoffs.at(-1)?.next ?? archive.initial;
        this.db
          .query("UPDATE synthetic_epoch_state SET revision=?,active_genesis=? WHERE id=1")
          .run(archive.handoffs.length, JSON.stringify(active));
        const recovered = this.applicationAt(this.read().revision);
        if (JSON.stringify(recovered) !== JSON.stringify(imported))
          throw new Error("Synthetic import differs from validated application replay");
        beforeCommit();
      })
      .immediate();
  }

  convertApplication(input: unknown, beforeCommit: () => void = () => {}): void {
    const conversion = syntheticApplicationConversionSchema.parse(input);
    this.db
      .transaction(() => {
        const current = this.read();
        const before = this.applicationAt(current.revision);
        const format = this.applicationFormat();
        if (format === conversion.to) return;
        const rows = this.db
          .query<{ revision: number; snapshot: string }, []>(
            "SELECT revision,snapshot FROM synthetic_application ORDER BY revision",
          )
          .all();
        for (const row of rows) {
          const snapshot = encodeSnapshot(decodeSnapshot(JSON.parse(row.snapshot), format), conversion.to);
          this.db
            .query("UPDATE synthetic_application SET snapshot=? WHERE revision=?")
            .run(JSON.stringify(snapshot), row.revision);
        }
        const after = this.applicationAt(current.revision);
        if (
          digest("nexnet synthetic application snapshot v1", before) !==
          digest("nexnet synthetic application snapshot v1", after)
        )
          throw new Error("Synthetic schema conversion changed application semantics");
        beforeCommit();
      })
      .immediate();
  }

  updateApplication(input: unknown, beforeCommit: () => void = () => {}): void {
    const update = syntheticApplicationUpdateSchema.parse(input);
    this.db
      .transaction(() => {
        const current = this.read();
        this.applicationAt(current.revision);
        const existing = this.db
          .query<{ command: string }, [number]>("SELECT command FROM synthetic_application_updates WHERE sequence=?")
          .get(update.sequence);
        if (existing) {
          const previous = syntheticApplicationUpdateSchema.parse(JSON.parse(existing.command));
          if (digest("nexnet synthetic update v1", previous) !== digest("nexnet synthetic update v1", update))
            throw new Error("Conflicting synthetic application update replay");
          return;
        }
        const count = this.db
          .query<{ total: number }, []>("SELECT COUNT(*) AS total FROM synthetic_application_updates")
          .get();
        if (!count || update.sequence !== count.total + 1)
          throw new Error("Invalid synthetic application update sequence");
        if (update.revision !== current.revision || update.committeeId !== new Committee(current.genesis).id)
          throw new Error("Update belongs to another synthetic epoch");
        this.db
          .query("INSERT INTO synthetic_application_updates VALUES(?,?)")
          .run(update.sequence, JSON.stringify(update));
        this.applicationAt(current.revision);
        beforeCommit();
      })
      .immediate();
  }

  commitApplication(input: unknown, proof: unknown, beforeCommit: () => void = () => {}): void {
    this.db
      .transaction(() => {
        const current = this.read();
        const application = this.applicationAt(current.revision);
        const transition = transitionSchema.parse(input);
        const revision = transition.nextEpoch - this.initial.genesis.epoch;
        if (revision >= 1 && revision <= current.revision) {
          const next = new Committee(activate(this.committeeAt(revision - 1), transition, proof));
          const row = this.db
            .query<{ record: string }, [number]>("SELECT record FROM synthetic_epoch_handoffs WHERE revision=?")
            .get(revision);
          if (!row) throw new Error("Missing synthetic handoff");
          const existing = recordSchema.parse(JSON.parse(row.record));
          if (
            next.id !== new Committee(existing.next).id ||
            finalitySchema.parse(proof).blocks[0].id !== existing.proof.blocks[0].id
          )
            throw new Error("Conflicting synthetic application replay");
          return;
        }
        this.commit(transition, proof, () => {
          const next = this.read();
          const snapshot = applicationSnapshotSchema.parse({
            ...application,
            revision: next.revision,
            committeeId: new Committee(next.genesis).id,
          });
          this.db
            .query("INSERT INTO synthetic_application VALUES(?,?)")
            .run(next.revision, JSON.stringify(encodeSnapshot(snapshot, this.applicationFormat())));
          beforeCommit();
        });
      })
      .immediate();
  }

  close(): void {
    this.db.close();
  }
}
