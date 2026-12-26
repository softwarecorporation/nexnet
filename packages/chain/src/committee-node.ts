import { HotStuff, type ConsensusConfig } from "./consensus.js";
import { ConsensusNetwork, type ConsensusNetworkConfig } from "./consensus-network.js";
import { InaugurationConsensusApplication, SqliteConsensusStore } from "./consensus-node.js";
import { RuleError, type Inauguration } from "./inauguration.js";
import { transactionId, transactionSchema, verifyTransaction, type Transaction } from "./protocol.js";

export interface CommitteeNodeConfig extends Pick<ConsensusConfig, "genesis" | "secretKey" | "now"> {
  database: string;
  inauguration: Inauguration;
  network: Omit<ConsensusNetworkConfig, "node" | "transactions" | "mempool">;
}

/** Fixed-epoch validator host with a bounded, rebuildable transaction queue. */
export class CommitteeNode {
  readonly consensus: HotStuff;
  readonly network: ConsensusNetwork;
  private readonly queue = new Map<string, Transaction>();
  private constructor(
    private readonly config: CommitteeNodeConfig,
    private readonly store: SqliteConsensusStore,
    private readonly application: InaugurationConsensusApplication,
    consensus: HotStuff,
  ) {
    this.consensus = consensus;
    this.network = new ConsensusNetwork({
      ...config.network,
      node: consensus,
      transactions: () => this.select(),
      mempool: { pending: () => this.pending(), submit: (input) => this.submit(input) },
    });
  }

  static async open(config: CommitteeNodeConfig): Promise<CommitteeNode> {
    const store = new SqliteConsensusStore(config.database);
    try {
      const application = new InaugurationConsensusApplication(config.genesis, config.inauguration);
      const consensus = await HotStuff.open({ ...config, store, execute: application.execute });
      return new CommitteeNode(config, store, application, consensus);
    } catch (error) {
      store.close();
      throw error;
    }
  }

  private finalizedIds(): Set<string> {
    return new Set(this.consensus.committedBlocks().flatMap((block) => block.transactions.map(transactionId)));
  }
  pending(): Transaction[] {
    const finalized = this.finalizedIds();
    const now = (this.config.now ?? Date.now)();
    for (const [id, tx] of this.queue)
      if (finalized.has(id) || tx.command.createdAt < now - 300_000) this.queue.delete(id);
    return structuredClone([...this.queue.values()]);
  }
  async submit(input: unknown): Promise<string> {
    const tx = transactionSchema.parse(input);
    const id = transactionId(tx);
    if (this.finalizedIds().has(id) || this.queue.has(id)) return id;
    const now = (this.config.now ?? Date.now)();
    if (
      tx.command.chainId !== this.consensus.committee.id ||
      Math.abs(tx.command.createdAt - now) > 300_000 ||
      JSON.stringify(tx).length > 16_384 ||
      !(await verifyTransaction(tx))
    )
      throw new Error("Invalid pending transaction");
    this.pending();
    if (this.queue.size >= 32) throw new Error("Transaction queue full");
    this.queue.set(id, tx);
    return id;
  }
  private async select(): Promise<Transaction[]> {
    const parent = this.consensus.proposal(this.consensus.checkpoint().highQC.blockId);
    const selected: Transaction[] = [];
    const pending = this.pending().sort((a, b) => transactionId(a).localeCompare(transactionId(b)));
    // Retry deferred dependencies after selecting their prerequisites in this block.
    while (selected.length < 16) {
      let changed = false;
      for (let i = 0; i < pending.length && selected.length < 16;) {
        const tx = pending[i]!;
        try {
          await this.application.execute({
            parent,
            transactions: [...selected, tx],
            height: (parent?.height ?? 0) + 1,
            timestamp: Math.max((this.config.now ?? Date.now)(), parent?.timestamp ?? 0),
          });
          selected.push(tx);
          pending.splice(i, 1);
          changed = true;
        } catch (error) {
          if (!(error instanceof RuleError)) throw error;
          i++;
        }
      }
      if (!changed) break;
    }
    return selected;
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/v2/chain/usernames/")) {
      const headers = {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      try {
        const finality = this.consensus.finality();
        const root = finality?.blocks[0].stateRoot ?? this.consensus.committee.genesis.initialStateRoot;
        return Response.json(
          {
            genesis: this.consensus.committee.genesis,
            finality,
            proof: this.application.usernameProof(root, url.pathname.slice("/v2/chain/usernames/".length)),
          },
          { headers },
        );
      } catch {
        return Response.json({ error: "Invalid username proof request" }, { status: 400, headers });
      }
    }
    return this.network.fetch(request);
  }
  start(): void {
    this.network.start();
  }
  async close(): Promise<void> {
    await this.network.stop();
    this.store.close();
  }
}
