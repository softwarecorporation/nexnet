import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { resolve } from "node:path";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import { NexnetChain, identityOf } from "@nexnet/chain";
import { commandSchema, signingMessage } from "@nexnet/chain/protocol";
import { ChainNode, Inauguration } from "@nexnet/chain/node";
import { RoomSession, type RootSigner } from "@nexnet/rooms";
import { createChainBridge } from "../chain.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const reply = z.object({
  id: z.number(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const state = z.object({
  identity: z.object({ id: z.string(), username: z.string().nullable() }).nullable(),
  session: z.object({ method: z.string() }).nullable(),
  owner: z.boolean(),
});

describe.skipIf(!binary)("chain-backed serial terminal", () => {
  async function fixture(accountAgeMs = 0) {
    const keys = generateSigningKeyPair();
    const validator = generateSigningKeyPair();
    const wallet: RootSigner = {
      account: { kind: "ed25519", publicKey: toHex(keys.publicKey) },
      sign: async (text) => toHex(sign(keys.secretKey, new TextEncoder().encode(text))),
    };
    const registeredAt = Date.now() - accountAgeMs;
    let historical = accountAgeMs > 0;
    const node = await ChainNode.open({
      database: ":memory:",
      network: "serial-test",
      owner: identityOf(wallet.account),
      validatorSecret: validator.secretKey,
      now: () => (historical ? registeredAt : Date.now()),
      inauguration: new Inauguration(
        binary!,
        process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../../chain-tests"),
      ),
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => node.fetch(request) });
    let selectedWallet = wallet;
    const outputs: unknown[] = [];
    const waiters = new Map<number, (response: z.infer<typeof reply>) => void>();
    const chain = new NexnetChain({ url: server.url.origin, genesis: node.genesis });
    if (accountAgeMs) {
      const command = commandSchema.parse({
        version: 1,
        chainId: chain.id,
        signer: wallet.account,
        nonce: 1,
        createdAt: registeredAt,
        action: { type: "identity.register" },
      });
      await node.submit({ command, signature: await wallet.sign(signingMessage(command)) });
      historical = false;
    }
    const bridge = createChainBridge(
      {
        chain,
        methods: () => ["extension:test"],
        connect: async (_method, signal) => ({
          session: await RoomSession.connect(chain, selectedWallet, signal),
          walletAddress:
            selectedWallet.account.kind === "ethereum"
              ? selectedWallet.account.address
              : selectedWallet.account.publicKey,
        }),
        pollMs: 60_000,
      },
      (frame) => {
        expect(frame.startsWith("@@nexnet ")).toBe(true);
        const value: unknown = JSON.parse(frame.slice(9));
        outputs.push(value);
        const result = reply.safeParse(value);
        if (result.success) waiters.get(result.data.id)?.(result.data);
      },
    );
    let id = 0;
    function request(command: object, fragment = false) {
      const requestId = ++id;
      const result = new Promise<z.infer<typeof reply>>((resolve) => waiters.set(requestId, resolve));
      const bytes = new TextEncoder().encode(`@@nexnet ${JSON.stringify({ ...command, id: requestId })}\n`);
      if (fragment) for (const byte of bytes) bridge.feed(Uint8Array.of(byte));
      else bridge.feed(bytes);
      return result.finally(() => waiters.delete(requestId));
    }
    return {
      chain,
      wallet,
      bridge,
      request,
      outputs,
      select(next: RootSigner) {
        selectedWallet = next;
      },
      async close() {
        bridge.close();
        await server.stop(true);
        await node.close();
        keys.secretKey.fill(0);
        validator.secretKey.fill(0);
      },
    };
  }

  test("external wallet signs in, posts finalized UTF-8 history, and reconnects with the same identity", async () => {
    const f = await fixture();
    try {
      expect((await f.request({ cmd: "hello", protocol: 1 })).result).toMatchObject({ methods: ["extension:test"] });
      const signed = state.parse((await f.request({ cmd: "signin", method: "extension:test" })).result);
      expect(signed).toMatchObject({
        owner: true,
        identity: { id: identityOf(f.wallet.account) },
        session: { method: "extension:test" },
      });
      expect((await f.request({ cmd: "subscribe", channels: ["public", "updates"] })).ok).toBe(true);
      const first = await f.request({ cmd: "post", channel: "public", body: "Hello 香港 🌄" }, true);
      expect(first).toMatchObject({
        ok: true,
        result: { message: { body: "Hello 香港 🌄", author: { id: signed.identity?.id } } },
      });
      expect((await f.request({ cmd: "post", channel: "updates", body: "Owner update" })).ok).toBe(true);
      await f.bridge.refresh();
      const events = f.outputs.filter((value) => z.object({ event: z.literal("message") }).safeParse(value).success);
      expect(events).toHaveLength(2);
      expect(events).toMatchObject([
        { channel: "public", message: { body: "Hello 香港 🌄" } },
        { channel: "updates", message: { body: "Owner update" } },
      ]);
      await f.bridge.refresh();
      expect(
        f.outputs.filter((value) => z.object({ event: z.literal("message") }).safeParse(value).success),
      ).toHaveLength(2);
      expect((await f.request({ cmd: "history", channel: "public", limit: 50 })).result).toMatchObject({
        messages: [{ body: "Hello 香港 🌄" }],
      });
      expect(await f.request({ cmd: "username.register", username: "new_name" })).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
      expect((await f.request({ cmd: "signout" })).result).toMatchObject({
        identity: null,
        session: null,
        owner: false,
      });
      expect((await f.request({ cmd: "post", channel: "public", body: "Must not post" })).ok).toBe(false);
      expect(state.parse((await f.request({ cmd: "signin", method: "extension:test" })).result).identity?.id).toBe(
        signed.identity?.id,
      );
      const other = generateSigningKeyPair();
      f.select({
        account: { kind: "ed25519", publicKey: toHex(other.publicKey) },
        sign: async (text) => toHex(sign(other.secretKey, new TextEncoder().encode(text))),
      });
      expect(state.parse((await f.request({ cmd: "signin", method: "extension:test" })).result).owner).toBe(false);
      expect((await f.request({ cmd: "post", channel: "updates", body: "Unauthorized" })).ok).toBe(false);
      expect(f.chain.messages("updates").map((post) => post.text)).toEqual(["Owner update"]);
    } finally {
      await f.close();
    }
  }, 30_000);

  test("terminal claims a chain username and recovers it after disconnect without changing past authors", async () => {
    const f = await fixture(7 * 86_400_000);
    try {
      await f.request({ cmd: "signin", method: "extension:test" });
      const identity = identityOf(f.wallet.account);
      expect(await f.request({ cmd: "post", channel: "public", body: "Before my username" })).toMatchObject({
        ok: true,
      });
      expect(await f.request({ cmd: "username.register", username: "max_carter" })).toMatchObject({
        ok: true,
        result: { identity: { id: identity, username: "max_carter" } },
      });
      expect(f.chain.resolveUsername("max_carter")).toBe(identity);
      expect(await f.request({ cmd: "username.register", username: "second_name" })).toMatchObject({ ok: false });
      await f.request({ cmd: "signout" });
      expect(await f.request({ cmd: "signin", method: "extension:test" })).toMatchObject({
        ok: true,
        result: { identity: { id: identity, username: "max_carter" } },
      });
      expect(await f.request({ cmd: "post", channel: "public", body: "After my username" })).toMatchObject({
        ok: true,
      });
      const messages = f.chain.messages("public");
      expect(messages.map((p) => [p.identity, p.username, p.text])).toEqual([
        [identity, null, "Before my username"],
        [identity, "max_carter", "After my username"],
      ]);
    } finally {
      await f.close();
    }
  }, 30_000);

  test("signout and close cancel outstanding wallet prompts before submitting authorization", async () => {
    const f = await fixture();
    try {
      let release: (() => void) | undefined;
      let started: (() => void) | undefined;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      f.select({
        ...f.wallet,
        sign: async (text) => {
          await new Promise<void>((resolve) => {
            release = resolve;
            started?.();
          });
          return f.wallet.sign(text);
        },
      });
      const connecting = f.request({ cmd: "signin", method: "extension:test" });
      await entered;
      const disconnecting = f.request({ cmd: "signout" });
      expect((await disconnecting).result).toMatchObject({ identity: null, session: null });
      release?.();
      expect((await connecting).ok).toBe(false);
      await f.chain.sync();
      expect(f.chain.checkpoint().height).toBe(0);

      const secondEntered = Promise.withResolvers<void>();
      const secondRelease = Promise.withResolvers<void>();
      f.select({
        ...f.wallet,
        sign: async (text) => {
          secondEntered.resolve();
          await secondRelease.promise;
          return f.wallet.sign(text);
        },
      });
      void f.request({ cmd: "signin", method: "extension:test" });
      await secondEntered.promise;
      f.bridge.close();
      const count = f.outputs.length;
      secondRelease.resolve();
      await Bun.sleep(100);
      await f.chain.sync();
      expect(f.chain.checkpoint().height).toBe(0);
      expect(f.outputs).toHaveLength(count);
    } finally {
      await f.close();
    }
  }, 30_000);

  test("bounded history and history-to-subscribe handoff do not lose finalized posts", async () => {
    const f = await fixture();
    try {
      expect((await f.request({ cmd: "signin", method: "extension:test" })).ok).toBe(true);
      expect((await f.request({ cmd: "history", channel: "public" })).result).toMatchObject({ messages: [] });
      for (let index = 0; index < 35; index++) {
        if (index > 0 && index % 5 === 0) {
          const key = generateSigningKeyPair();
          f.select({
            account: { kind: "ed25519", publicKey: toHex(key.publicKey) },
            sign: async (text) => toHex(sign(key.secretKey, new TextEncoder().encode(text))),
          });
          expect((await f.request({ cmd: "signin", method: "extension:test" })).ok).toBe(true);
        }
        expect(await f.request({ cmd: "post", channel: "public", body: `${index}:` + "x".repeat(1996) })).toMatchObject(
          { ok: true },
        );
      }
      expect((await f.request({ cmd: "subscribe", channels: ["public"] })).ok).toBe(true);
      await f.bridge.refresh();
      const events = f.outputs.filter((value) => z.object({ event: z.literal("message") }).safeParse(value).success);
      expect(events).toHaveLength(35);
      const history = await f.request({ cmd: "history", channel: "public", limit: 200 });
      expect(new TextEncoder().encode(`@@nexnet ${JSON.stringify(history)}\n`).length).toBeLessThanOrEqual(65_536);
      const messages = z.object({ messages: z.array(z.object({ body: z.string() })) }).parse(history.result).messages;
      expect(messages.length).toBeGreaterThan(0);
      expect(messages.length).toBeLessThan(35);
      expect(messages.at(-1)?.body.startsWith("34:")).toBe(true);
      expect((await f.request({ cmd: "subscribe", channels: ["public"] })).ok).toBe(true);
      await f.bridge.refresh();
      expect(
        f.outputs.filter((value) => z.object({ event: z.literal("message") }).safeParse(value).success),
      ).toHaveLength(35);
    } finally {
      await f.close();
    }
  }, 30_000);

  test("oversized and malformed serial input cannot execute a suffix command", async () => {
    const f = await fixture();
    try {
      f.bridge.feed(new TextEncoder().encode(`@@nexnet ${"x".repeat(65_536)}`));
      f.bridge.feed(new TextEncoder().encode('@@nexnet {"id":999,"cmd":"signin","method":"extension:test"}\n'));
      expect(await f.request({ cmd: "state" })).toMatchObject({ ok: true, result: { identity: null, session: null } });
      expect(await f.request({ cmd: "post", channel: "public", body: "😀".repeat(501) })).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
      expect(f.outputs).not.toContainEqual(expect.objectContaining({ id: 999 }));
      expect(f.chain.checkpoint().height).toBe(0);
      expect((await f.request({ cmd: "identity.create" })).ok).toBe(false);
    } finally {
      await f.close();
    }
  }, 30_000);
});
