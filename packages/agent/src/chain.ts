import { z } from "zod";
import type { NexnetChain, RoomPost } from "@nexnet/chain";
import { RoomSession } from "@nexnet/rooms";
import type { AgentState, ChannelName, Message, Outbound } from "./types.js";
import { AgentError } from "./errors.js";

const PREFIX = "@@nexnet ";
const MAX_BYTES = 65_536;
const channel = z.enum(["updates", "public"]);
const requestSchema = z.intersection(
  z.object({ id: z.union([z.string().max(256), z.number().int().nonnegative()]) }),
  z.discriminatedUnion("cmd", [
    z.object({ cmd: z.literal("hello"), protocol: z.literal(1).optional() }),
    z.object({ cmd: z.literal("state") }),
    z.object({ cmd: z.literal("identity.create") }),
    z.object({ cmd: z.literal("identity.copy") }),
    z.object({ cmd: z.literal("identity.forget") }),
    z.object({ cmd: z.literal("signin"), method: z.string().min(1).max(256) }),
    z.object({ cmd: z.literal("signout") }),
    z.object({ cmd: z.literal("history"), channel, limit: z.number().int().min(1).max(200).default(50) }),
    z.object({
      cmd: z.literal("post"),
      channel,
      body: z
        .string()
        .min(1)
        .refine((s) => encoder.encode(s).length <= 2000),
    }),
    z.object({ cmd: z.literal("subscribe"), channels: z.array(channel).max(2) }),
    z.object({
      cmd: z.literal("username.register"),
      username: z
        .string()
        .min(2)
        .max(32)
        .regex(/^[a-z0-9_]+$/),
    }),
  ]),
);
const encoder = new TextEncoder();

export type ChainAgentState = Omit<AgentState, "session"> & {
  session: { method: string; expiresAt: number } | null;
  walletAddress: string | null;
  ownerConfigured: boolean;
};
export type ChainAgentOutput = Exclude<Outbound, { event: "state" }> | { event: "state"; state: ChainAgentState };

export interface ChainBridgeOptions {
  chain: NexnetChain;
  methods(): string[];
  connect(method: string, signal: AbortSignal): Promise<{ session: RoomSession; walletAddress: string | null }>;
  pollMs?: number;
  copyIdentity?(identity: string): Promise<void>;
  forgetLegacy?(): Promise<void>;
  onDisconnect?(): void;
}

export interface ChainBridge {
  feed(bytes: Uint8Array): void;
  disconnect(): void;
  /** Refresh finalized subscriptions now, without waiting for the next poll. */
  refresh(): Promise<void>;
  drain(): Promise<void>;
  close(): void;
}

function message(post: RoomPost): Message {
  return {
    id: post.id,
    author: {
      id: post.identity,
      short: `nx1${post.identity.slice(0, 4)}…${post.identity.slice(-4)}`,
      username: post.username,
    },
    body: post.text,
    at: post.at,
  };
}

/** Serial adapter for the keyless terminal. Root signing stays in the supplied wallet. */
export function createChainBridge(options: ChainBridgeOptions, send: (frame: string) => void): ChainBridge {
  const pollMs = z
    .number()
    .int()
    .min(250)
    .max(60_000)
    .parse(options.pollMs ?? 2000);
  const { chain } = options;
  let active: { session: RoomSession; method: string; walletAddress: string | null } | null = null;
  let connecting: AbortController | null = null;
  const inflight = new Set<Promise<void>>();
  let online = false;
  let closed = false;
  let generation = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshing: Promise<void> | null = null;
  const cursors = new Map<ChannelName, Set<string>>();
  const historyCursors = new Map<ChannelName, Set<string>>();
  const emit = (output: ChainAgentOutput) => {
    if (!closed) send(`${PREFIX}${JSON.stringify(output)}\n`);
  };
  function disconnect(): void {
    generation++;
    connecting?.abort();
    connecting = null;
    active?.session.disconnect();
    active = null;
    queue = Promise.resolve();
    options.onDisconnect?.();
  }
  function state(): ChainAgentState {
    if (active && !active.session.connected) disconnect();
    const identity = active?.session.identity;
    return {
      gateway: { status: online ? "online" : "offline", url: chain.url },
      identity: identity
        ? {
            id: identity,
            short: `nx1${identity.slice(0, 4)}…${identity.slice(-4)}`,
            username: chain.identity(identity)?.username ?? null,
          }
        : null,
      session: active ? { method: active.method, expiresAt: active.session.expiresAt } : null,
      owner: !!identity && identity === chain.genesis.owner,
      ownerConfigured: chain.genesis.owner !== null,
      walletAddress: active?.walletAddress ?? null,
    };
  }
  function emitState(): void {
    emit({ event: "state", state: state() });
  }
  async function sync(): Promise<void> {
    try {
      await chain.sync();
      online = true;
    } catch (error) {
      online = false;
      throw error;
    }
  }
  function requireSession(): RoomSession {
    state();
    if (!active) throw new AgentError("unauthenticated", "Sign in on the Identity page before posting");
    return active.session;
  }
  async function dispatch(request: z.infer<typeof requestSchema>, version: number): Promise<unknown> {
    switch (request.cmd) {
      case "hello":
        return {
          agent: "nexnet-chain-agent",
          protocol: 1,
          browserAccount: !!options.copyIdentity,
          chainBacked: true,
          methods: options.methods(),
        };
      case "state":
        try {
          await sync();
        } catch {
          /* Return offline state without losing the current identity. */
        }
        return state();
      case "identity.create":
        throw new AgentError(
          "invalid",
          "Nexnet uses your external wallet identity; choose a wallet in Identity and connect",
        );
      case "identity.copy":
        if (!options.copyIdentity) throw new AgentError("invalid", "Copy is unavailable on this host");
        await options.copyIdentity(requireSession().identity);
        return null;
      case "identity.forget":
        if (!options.forgetLegacy)
          throw new AgentError("invalid", "Legacy account removal is unavailable on this host");
        await options.forgetLegacy();
        return state();
      case "signin": {
        if (!options.methods().includes(request.method))
          throw new AgentError("invalid", "Sign-in method is no longer available");
        const controller = new AbortController();
        connecting = controller;
        const { session, walletAddress } = await options.connect(request.method, controller.signal);
        if (closed || version !== generation) {
          session.disconnect();
          throw new Error("Connection cancelled");
        }
        active?.session.disconnect();
        active = { session, method: request.method, walletAddress };
        online = true;
        emitState();
        return state();
      }
      case "signout":
        emitState();
        return state();
      case "history": {
        await sync();
        historyCursors.set(request.channel, new Set(chain.messages(request.channel, 200).map((p) => p.id)));
        const messages = chain.messages(request.channel, request.limit).map(message);
        while (encoder.encode(JSON.stringify({ channel: request.channel, messages })).length > MAX_BYTES - 512)
          messages.shift();
        return { channel: request.channel, messages };
      }
      case "post": {
        const session = requireSession();
        if (request.channel === "updates" && session.identity !== chain.genesis.owner)
          throw new AgentError("forbidden", "Only the chain's configured owner can post updates");
        const post = await session.post(request.channel, request.body);
        return { message: message(post) };
      }
      case "username.register":
        await requireSession().claimUsername(request.username);
        emitState();
        return state();
      case "subscribe":
        await sync();
        cursors.clear();
        for (const name of request.channels) cursors.set(name, historyCursors.get(name) ?? new Set());
        schedule();
        return { channels: [...cursors.keys()] };
    }
  }
  function schedule(): void {
    clearTimeout(timer);
    if (!closed && cursors.size)
      timer = setTimeout(() => {
        void refresh();
      }, pollMs);
  }
  function refresh(): Promise<void> {
    if (closed) return Promise.resolve();
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const previous = JSON.stringify(state());
        await sync();
        if (closed) return;
        for (const [name, seen] of cursors) {
          const posts = chain.messages(name, 200);
          if (seen.size && posts.length === 200 && !posts.some((p) => seen.has(p.id)))
            emit({ event: "error", code: "history_gap", message: "More than 200 new posts; reload room history" });
          for (const post of posts)
            if (!seen.has(post.id)) emit({ event: "message", channel: name, message: message(post) });
          const next = new Set(posts.map((p) => p.id));
          cursors.set(name, next);
          historyCursors.set(name, next);
        }
        if (JSON.stringify(state()) !== previous) emitState();
      } catch {
        emitState();
        emit({ event: "error", code: "offline", message: "Cannot verify finalized chain history; retrying" });
      } finally {
        refreshing = null;
        schedule();
      }
    })();
    return refreshing;
  }
  async function handle(line: string): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = null;
    }
    const parsed = requestSchema.safeParse(value);
    if (!parsed.success) {
      const id = z.object({ id: z.union([z.string().max(256), z.number().int().nonnegative()]) }).safeParse(value);
      emit({
        id: id.success ? id.data.id : null,
        ok: false,
        error: { code: "invalid", message: "Invalid terminal request" },
      });
      return;
    }
    const request = parsed.data;
    if (request.cmd === "signin" || request.cmd === "signout" || request.cmd === "identity.forget") disconnect();
    const version = generation;
    const run = queue.then(() => {
      if (closed || (request.cmd !== "signout" && version !== generation)) throw new Error("Request cancelled");
      return dispatch(request, version);
    });
    queue = run.catch(() => undefined);
    try {
      emit({ id: request.id, ok: true, result: await run });
    } catch (error) {
      state();
      emitState();
      emit({
        id: request.id,
        ok: false,
        error: {
          code:
            error instanceof AgentError
              ? error.code
              : error instanceof TypeError ||
                  (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name))
                ? "offline"
                : "invalid",
          message: error instanceof Error ? error.message.slice(0, 512) : "Chain request failed",
        },
      });
    }
  }
  const decoder = new TextDecoder();
  let pending = "";
  let dropping = false;
  return {
    feed(bytes) {
      if (closed) return;
      // Process complete lines before accepting more bytes, so oversized input cannot become a request suffix.
      for (const part of decoder.decode(bytes, { stream: true }).split(/(?<=\n)/)) {
        const complete = part.endsWith("\n");
        if (!dropping) {
          pending += part;
          if (encoder.encode(pending).length > MAX_BYTES) {
            pending = "";
            dropping = true;
            emit({ id: null, ok: false, error: { code: "invalid", message: "Terminal frame too large" } });
          }
        }
        if (complete) {
          if (!dropping && pending.startsWith(PREFIX)) {
            const task = handle(pending.slice(PREFIX.length).trimEnd()).finally(() => inflight.delete(task));
            inflight.add(task);
          }
          pending = "";
          dropping = false;
        }
      }
    },
    refresh,
    async drain() {
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
    disconnect() {
      disconnect();
      emitState();
    },
    close() {
      closed = true;
      disconnect();
      clearTimeout(timer);
      cursors.clear();
      historyCursors.clear();
      pending = "";
    },
  };
}
