import { z } from "zod";
import { HotStuff } from "./consensus.js";
import {
  proposalSchema,
  quorumSchema,
  timeoutCertificateSchema,
  timeoutSchema,
  voteSchema,
} from "./consensus-protocol.js";
import { hex32, transactionSchema, type Transaction } from "./protocol.js";

const statusSchema = z
  .object({
    chainId: hex32,
    validator: hex32,
    count: z.number().int().nonnegative(),
    highQC: quorumSchema,
    lastVote: voteSchema.nullable(),
    lastTimeout: timeoutSchema.nullable(),
    timeoutCertificate: timeoutCertificateSchema.nullable(),
  })
  .strict();
const pageSchema = z.object({ blocks: z.array(proposalSchema).max(4) }).strict();
const configSchema = z.object({
  peers: z.array(z.object({ validator: hex32, url: z.string().url() }).strict()).max(20),
  pollMs: z.number().int().min(10).max(60_000).default(200),
  blockMs: z.number().int().min(0).max(60_000).default(1000),
  timeoutMs: z.number().int().min(50).max(600_000).default(3000),
  requestMs: z.number().int().min(10).max(60_000).default(2000),
});
export interface ConsensusNetworkConfig extends z.input<typeof configSchema> {
  node: HotStuff;
  transactions?: () => Promise<Transaction[]>;
  mempool?: { pending(): Transaction[]; submit(input: unknown): Promise<string> };
  fetch?: (url: string, options: RequestInit) => Promise<Response>;
  now?: () => number;
  onError?: (error: unknown) => void;
}

async function readJson(response: Response, limit = 1_100_000): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error("Consensus peer request failed");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) throw new Error("Consensus response exceeds limit");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Leader-directed polling transport. Only signed, locally executed proposals enter the engine. */
export class ConsensusNetwork {
  private readonly config: z.output<typeof configSchema>;
  private readonly offsets = new Map<string, number>();
  private active: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private observedView: number;
  private viewStarted: number;
  private timeoutMs: number;

  constructor(private readonly input: ConsensusNetworkConfig) {
    this.config = configSchema.parse(input);
    const seen = new Set<string>();
    for (const peer of this.config.peers) {
      const url = new URL(peer.url);
      if (
        !input.node.committee.has(peer.validator) ||
        peer.validator === input.node.validator ||
        seen.has(peer.validator)
      )
        throw new Error("Peers must be distinct other validators in the pinned committee");
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/" ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      )
        throw new Error("Consensus peers require an HTTPS origin or loopback HTTP");
      seen.add(peer.validator);
      peer.url = url.origin;
    }
    if (seen.size !== input.node.committee.genesis.validators.length - 1)
      throw new Error("Configure an endpoint for every other validator in the pinned committee");
    this.observedView = input.node.view;
    this.viewStarted = this.now();
    this.timeoutMs = this.config.timeoutMs;
  }

  private now(): number {
    return (this.input.now ?? (() => performance.now()))();
  }
  private request(url: string): Promise<unknown> {
    return (this.input.fetch ?? globalThis.fetch)(url, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(this.config.requestMs),
    }).then((response) => readJson(response));
  }

  private async sync(peer: z.output<typeof configSchema>["peers"][number], raw: unknown): Promise<void> {
    const status = statusSchema.parse(raw);
    const node = this.input.node;
    if (
      status.chainId !== node.committee.id ||
      status.validator !== peer.validator ||
      (status.lastVote && status.lastVote.validator !== peer.validator) ||
      (status.lastTimeout && status.lastTimeout.validator !== peer.validator)
    )
      throw new Error("Consensus status belongs to another network or peer");
    let offset = this.offsets.get(peer.validator) ?? 0;
    if (status.count < offset) throw new Error("Consensus peer rolled back its proposal history");
    if (status.count > offset) {
      const page = pageSchema.parse(await this.request(`${peer.url}/v2/consensus/proposals?after=${offset}`));
      if (page.blocks.length === 0) throw new Error("Consensus peer omitted proposal history");
      for (const block of page.blocks) {
        const vote = await node.receiveProposal(block);
        if (vote) await node.receiveVote(vote);
        this.offsets.set(peer.validator, ++offset);
      }
    }
    // A page may end before these certificates' ancestors. Finish importing first.
    if (offset < status.count) return;
    // Votes and certificates for a valid instruction we ignored as obsolete can never
    // contribute to committed ancestry. Do not let them abort the rest of peer sync.
    const obsolete = (blockId: string) => node.isObsoleteProposal(blockId);
    if (!obsolete(status.highQC.blockId)) await node.receiveQC(status.highQC);
    if (status.timeoutCertificate)
      for (const timeout of status.timeoutCertificate.timeouts)
        if (!obsolete(timeout.highQC.blockId)) await node.receiveTimeout(timeout);
    if (status.lastTimeout && !obsolete(status.lastTimeout.highQC.blockId))
      await node.receiveTimeout(status.lastTimeout);
    if (status.lastVote && !obsolete(status.lastVote.blockId)) await node.receiveVote(status.lastVote);
    if (this.input.mempool) {
      const pending = z
        .array(transactionSchema)
        .max(32)
        .parse(await this.request(`${peer.url}/v2/consensus/pending`));
      for (const transaction of pending) await this.input.mempool.submit(transaction);
    }
  }

  tick(): Promise<void> {
    if (this.active) return this.active;
    const operation = this.step();
    this.active = operation;
    void operation
      .finally(() => {
        this.active = null;
      })
      .catch(() => undefined);
    return operation;
  }

  private async step(): Promise<void> {
    const node = this.input.node;
    const timedOut = node.checkpoint().lastTimeout?.view === node.view;
    const nextLeader = node.committee.leader(node.view + 1);
    // The leader collects votes; after timeout the next leader collects timeouts.
    // Other validators follow the collector instead of polling the whole committee.
    const collector = node.validator === node.leader || (timedOut && node.validator === nextLeader);
    const peers = collector
      ? this.config.peers
      : this.config.peers.filter(
          (peer) => peer.validator === node.leader || (timedOut && peer.validator === nextLeader),
        );
    const responses = await Promise.all(
      peers.map(async (peer) => {
        try {
          return { peer, status: await this.request(`${peer.url}/v2/consensus/status`) };
        } catch (error) {
          this.input.onError?.(error);
          return null;
        }
      }),
    );
    for (const response of responses) {
      if (!response) continue;
      try {
        await this.sync(response.peer, response.status);
      } catch (error) {
        this.input.onError?.(error);
      }
    }
    const now = this.now();
    if (node.view !== this.observedView) {
      const progressed = node.checkpoint().highQC.view >= this.observedView;
      this.timeoutMs = progressed ? this.config.timeoutMs : Math.min(600_000, Math.ceil(this.timeoutMs * 1.5));
      this.observedView = node.view;
      this.viewStarted = now;
    }
    if (now - this.viewStarted >= this.timeoutMs) {
      await node.receiveTimeout(await node.timeout());
    } else if (
      node.leader === node.validator &&
      now - this.viewStarted >= this.config.blockMs &&
      node.checkpoint().lastTimeout?.view !== node.view
    ) {
      const previous = node.checkpoint().lastProposal;
      if (!previous || node.proposal(previous)?.view !== node.view) {
        const proposal = await node.propose((await this.input.transactions?.()) ?? []);
        const vote = await node.receiveProposal(proposal);
        if (vote) await node.receiveVote(vote);
      }
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const run = async () => {
      try {
        await this.tick();
      } catch (error) {
        this.input.onError?.(error);
      }
      if (this.running) this.timer = setTimeout(run, this.config.pollMs);
    };
    void run();
  }
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.active;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const headers = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    };
    const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method === "POST" && url.pathname === "/v2/chain/transactions" && this.input.mempool) {
      try {
        if (!request.body) return json({ error: "Transaction required" }, 400);
        const input = await readJson(new Response(request.body), 16_384);
        return json({ id: await this.input.mempool.submit(input) }, 202);
      } catch {
        return json({ error: "Transaction rejected or queue full" }, 400);
      }
    }
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    if (url.pathname === "/v2/chain/info") {
      const proof = this.input.node.finality();
      const head = proof?.blocks[0];
      return json({
        genesis: this.input.node.committee.genesis,
        height: head?.height ?? 0,
        head: head?.id ?? this.input.node.committee.id,
        proof,
      });
    }
    if (url.pathname === "/v2/chain/blocks") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) return json({ error: "Invalid finalized height" }, 400);
      return json({ blocks: this.input.node.committedBlocks().slice(after, after + 4) });
    }
    if (url.pathname === "/v2/consensus/pending") return json(this.input.mempool?.pending() ?? []);
    const snapshot = this.input.node.checkpoint();
    if (url.pathname === "/v2/consensus/status")
      return json({
        chainId: snapshot.chainId,
        validator: snapshot.validator,
        count: snapshot.blocks.length,
        highQC: snapshot.highQC,
        lastVote: snapshot.lastVote,
        lastTimeout: snapshot.lastTimeout,
        timeoutCertificate: snapshot.timeoutCertificate,
      });
    if (url.pathname === "/v2/consensus/proposals") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) return json({ error: "Invalid proposal offset" }, 400);
      return json({ blocks: snapshot.blocks.slice(after, after + 4) });
    }
    return json({ error: "Not found" }, 404);
  }
}
