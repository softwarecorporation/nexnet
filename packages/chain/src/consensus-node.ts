import { Database } from "bun:sqlite";
import { Committee, type CommitteeGenesis } from "./consensus-protocol.js";
import { type ConsensusSnapshot, type ConsensusStore, type ExecutionInput } from "./consensus.js";
import { Inauguration } from "./inauguration.js";
import { ChainState } from "./state.js";
import type { UsernameProof } from "./usernames.js";

/** Compare-and-swap excludes stale writers sharing this database. Never clone or roll back a live validator database. */
export class SqliteConsensusStore implements ConsensusStore {
  private readonly db: Database;
  private revision = -1;
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS consensus (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, snapshot TEXT); INSERT OR IGNORE INTO consensus(id,revision,snapshot) VALUES(1,0,NULL)",
    );
  }
  load(): unknown {
    if (this.revision !== -1) throw new Error("Open a separate consensus store for each validator instance");
    const row = this.db
      .query<{ revision: number; snapshot: string | null }, []>("SELECT revision,snapshot FROM consensus WHERE id=1")
      .get();
    if (!row) throw new Error("Missing consensus storage row");
    this.revision = row.revision;
    return row.snapshot === null ? null : JSON.parse(row.snapshot);
  }
  save(snapshot: ConsensusSnapshot): void {
    if (this.revision < 0) throw new Error("Load consensus storage before writing");
    const result = this.db
      .query("UPDATE consensus SET revision=revision+1,snapshot=? WHERE id=1 AND revision=?")
      .run(JSON.stringify(snapshot), this.revision);
    if (result.changes !== 1) throw new Error("Another validator writer changed the durable state; refusing to sign");
    this.revision++;
  }
  close(): void {
    this.db.close();
  }
}

/** Rebuildable fork-local indexes. Only the consensus engine's committed prefix is final. */
export class InaugurationConsensusApplication {
  static readonly initialStateRoot = new ChainState().root();
  private readonly committee: Committee;
  private readonly states = new Map<string, ChainState>();
  constructor(
    genesis: CommitteeGenesis,
    private readonly inauguration: Inauguration,
  ) {
    this.committee = new Committee(genesis);
    const initial = new ChainState();
    if (genesis.application !== inauguration.applicationHash || genesis.initialStateRoot !== initial.root())
      throw new Error("Consensus genesis does not pin this inauguration application and initial state");
    this.states.set(initial.root(), initial);
  }
  usernameProof(stateRoot: string, name: string): UsernameProof {
    const state = this.states.get(stateRoot);
    if (!state) throw new Error("Missing finalized application state");
    return state.usernameProof(name);
  }
  execute = async (input: ExecutionInput): Promise<string> => {
    const genesis = this.committee.genesis;
    const previous = input.parent?.stateRoot ?? genesis.initialStateRoot;
    let next = this.states.get(previous);
    if (!next) throw new Error("Execute the parent proposal before its child");
    for (const tx of input.transactions) {
      if (tx.command.chainId !== this.committee.id) throw new Error("Transaction belongs to another chain");
      next = await next.apply(tx, input.timestamp, input.height, genesis, this.inauguration);
    }
    const root = next.root();
    this.states.set(root, next);
    return root;
  };
}
