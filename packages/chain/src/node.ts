import { Database } from "bun:sqlite";
import { publicKeyFromSecret, sign } from "@nexnet/crypto";
import { fromHex, toHex } from "@nexnet/protocol";
import { Inauguration, RuleError } from "./inauguration.js";
import { ChainState } from "./state.js";
export { Inauguration } from "./inauguration.js";
import {
  blockId,
  blockSchema,
  chainId,
  genesisSchema,
  transactionId,
  transactionSchema,
  verifyBlock,
  type Block,
  type Genesis,
} from "./protocol.js";

export interface NodeConfig {
  database: string;
  network: string;
  owner: string | null;
  validatorSecret: Uint8Array;
  inauguration: Inauguration;
  now?: () => number;
}

/** Single-validator development executor. No claim of Byzantine consensus. */
export class ChainNode {
  readonly genesis: Genesis;
  readonly chainId: string;
  private state = new ChainState();
  private blocks: Block[] = [];
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private constructor(
    private readonly config: NodeConfig,
    private readonly db: Database,
  ) {
    this.genesis = genesisSchema.parse({
      version: 1,
      network: config.network,
      validator: toHex(publicKeyFromSecret(config.validatorSecret)),
      application: config.inauguration.applicationHash,
      owner: config.owner,
    });
    this.chainId = chainId(this.genesis);
  }

  static async open(config: NodeConfig): Promise<ChainNode> {
    const db = new Database(config.database, { create: true });
    try {
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS genesis (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS blocks (height INTEGER PRIMARY KEY, transaction_id TEXT NOT NULL UNIQUE, value TEXT NOT NULL)",
      );
      const node = new ChainNode(config, db);
      const stored = db.query<{ value: string }, []>("SELECT value FROM genesis WHERE id=1").get();
      if (stored) {
        if (chainId(genesisSchema.parse(JSON.parse(stored.value))) !== node.chainId)
          throw new Error("Genesis, validator or inauguration application changed; refusing existing chain");
      } else {
        db.query("INSERT INTO genesis(id,value) VALUES (1,?)").run(JSON.stringify(node.genesis));
      }
      for (const row of db
        .query<{ height: number; value: string }, []>("SELECT height,value FROM blocks ORDER BY height")
        .all()) {
        const block = blockSchema.parse(JSON.parse(row.value));
        if (row.height !== block.height) throw new Error("Stored block height differs from signed block");
        await node.accept(block);
      }
      return node;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private async transition(block: Block): Promise<ChainState> {
    const previous = this.blocks.at(-1);
    if (
      !verifyBlock(block, this.genesis, previous?.id ?? this.chainId, this.blocks.length + 1) ||
      block.timestamp < (previous?.timestamp ?? 0) ||
      block.transaction.command.chainId !== this.chainId
    )
      throw new Error("Invalid signed block or chain continuity");
    const next = await this.state.apply(
      block.transaction,
      block.timestamp,
      block.height,
      this.genesis,
      this.config.inauguration,
    );
    if (next.root() !== block.stateRoot) throw new Error("Replayed state does not match signed state root");
    return next;
  }

  private async accept(block: Block): Promise<void> {
    this.state = await this.transition(block);
    this.blocks.push(block);
  }

  private async commit(input: unknown): Promise<Block> {
    const tx = transactionSchema.parse(input);
    if (tx.command.chainId !== this.chainId) throw new Error("Transaction belongs to a different chain");
    const id = transactionId(tx);
    const duplicate = this.db
      .query<{ value: string }, [string]>("SELECT value FROM blocks WHERE transaction_id=?")
      .get(id);
    if (duplicate) return blockSchema.parse(JSON.parse(duplicate.value));
    const previous = this.blocks.at(-1);
    const timestamp = Math.max((this.config.now ?? Date.now)(), previous?.timestamp ?? 0);
    const height = this.blocks.length + 1;
    const next = await this.state.apply(tx, timestamp, height, this.genesis, this.config.inauguration);
    const unsigned = {
      version: 1 as const,
      chainId: this.chainId,
      height,
      parent: previous?.id ?? this.chainId,
      timestamp,
      transaction: tx,
      stateRoot: next.root(),
    };
    const blockDigest = blockId(unsigned);
    const block: Block = {
      ...unsigned,
      id: blockDigest,
      signature: toHex(sign(this.config.validatorSecret, fromHex(blockDigest))),
    };
    this.db
      .query("INSERT INTO blocks(height,transaction_id,value) VALUES (?,?,?)")
      .run(height, id, JSON.stringify(block));
    this.state = next;
    this.blocks.push(block);
    return block;
  }

  submit(input: unknown): Promise<Block> {
    if (this.pending >= 32) return Promise.reject(new Error("Chain queue full; retry later"));
    this.pending++;
    const result = this.tail.then(() => this.commit(input));
    this.tail = result.catch(() => undefined);
    return result.finally(() => this.pending--);
  }

  async fetch(request: Request): Promise<Response> {
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/v1/chain/info")
        return json({
          version: 1,
          mode: "single-validator-development",
          chainId: this.chainId,
          genesis: this.genesis,
          height: this.blocks.length,
          head: this.blocks.at(-1)?.id ?? this.chainId,
        });
      if (request.method === "GET" && url.pathname === "/v1/chain/blocks") {
        const after = Number(url.searchParams.get("after") ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) return json({ error: "Invalid after height" }, 400);
        return json({ blocks: this.blocks.slice(after, after + 100), height: this.blocks.length });
      }
      if (request.method === "GET" && url.pathname.startsWith("/v1/chain/usernames/")) {
        const name = url.pathname.slice("/v1/chain/usernames/".length);
        return json({
          genesis: this.genesis,
          block: this.blocks.at(-1) ?? null,
          proof: this.state.usernameProof(name),
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/chain/transactions") {
        if (Number(request.headers.get("content-length")) > 16_384)
          return json({ error: "Transaction too large" }, 413);
        const reader = request.body?.getReader();
        if (!reader) return json({ error: "Transaction required" }, 400);
        const chunks: Uint8Array[] = [];
        let length = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.length;
          if (length > 16_384) {
            await reader.cancel();
            return json({ error: "Transaction too large" }, 413);
          }
          chunks.push(chunk.value);
        }
        const body = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.length;
        }
        return json({ block: await this.submit(JSON.parse(new TextDecoder().decode(body))) }, 201);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json(
        {
          error: error instanceof RuleError ? error.message : "Transaction rejected",
          ...(error instanceof RuleError ? { rule: error.code } : {}),
        },
        400,
      );
    }
  }

  async close(): Promise<void> {
    await this.tail;
    this.db.close();
  }
}
