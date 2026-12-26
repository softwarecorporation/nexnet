import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { parseSshPublicKey, sshFingerprint, toHex } from "@nexnet/protocol";
import { NexnetChain } from "@nexnet/chain";
import { ChainNode, Inauguration } from "@nexnet/chain/node";
import { RoomSession, type RootSigner } from "@nexnet/rooms";
import { sshSigner } from "../node-platform.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const main = resolve(import.meta.dir, "../main.ts");
const responseSchema = z.object({
  id: z.number(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

test("incomplete chain configuration fails closed before opening a development wallet", async () => {
  const child = Bun.spawn([process.execPath, main], {
    env: { ...process.env, NEXNET_CHAIN_ENDPOINT: "http://127.0.0.1:1", NEXNET_CHAIN_GENESIS: undefined },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("Set both NEXNET_CHAIN_ENDPOINT");
});

describe.skipIf(!binary)("native chain credential sign-in", () => {
  test("a separate agent process uses a wallet-approved SSH credential and never creates a wallet", async () => {
    const work = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../../chain-tests");
    mkdirSync(work, { recursive: true });
    const directory = mkdtempSync(join(work, "native-agent-"));
    const keyPath = join(directory, "ssh-key");
    const generated = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", keyPath]);
    expect(generated.exitCode).toBe(0);
    const publicKey = parseSshPublicKey(readFileSync(`${keyPath}.pub`, "utf8"));
    const credential = { kind: "ssh", id: sshFingerprint(publicKey), publicKey: toHex(publicKey) } as const;
    const validator = generateSigningKeyPair();
    const root = generateSigningKeyPair();
    const wallet: RootSigner = {
      account: { kind: "ed25519", publicKey: toHex(root.publicKey) },
      sign: async (message) => toHex(sign(root.secretKey, new TextEncoder().encode(message))),
    };
    const node = await ChainNode.open({
      database: ":memory:",
      network: "native-agent",
      owner: null,
      validatorSecret: validator.secretKey,
      inauguration: new Inauguration(binary!, work),
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => node.fetch(request) });
    const chain = new NexnetChain({ url: server.url.origin, genesis: node.genesis });
    const owner = await RoomSession.connect(chain, wallet);
    const children: { process: Bun.Subprocess<"pipe", "pipe", "pipe">; reading: Promise<void>; walletPath: string }[] =
      [];
    function start(identity = owner.identity) {
      const walletPath = join(directory, `must-not-exist-${children.length}.json`);
      const process = Bun.spawn([globalThis.process.execPath, main], {
        env: {
          ...globalThis.process.env,
          NEXNET_CHAIN_ENDPOINT: server.url.origin,
          NEXNET_CHAIN_GENESIS: JSON.stringify(node.genesis),
          NEXNET_IDENTITY: identity,
          NEXNET_SSH_KEY: keyPath,
          NEXNET_WALLET: walletPath,
          SSH_AUTH_SOCK: undefined,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      let nextId = 0;
      const waiters = new Map<number, (value: z.infer<typeof responseSchema>) => void>();
      const reading = (async () => {
        const decoder = new TextDecoder();
        let pending = "";
        for await (const chunk of process.stdout) {
          pending += decoder.decode(chunk, { stream: true });
          let newline: number;
          while ((newline = pending.indexOf("\n")) !== -1) {
            const value: unknown = JSON.parse(pending.slice(0, newline));
            pending = pending.slice(newline + 1);
            const response = responseSchema.safeParse(value);
            if (response.success) waiters.get(response.data.id)?.(response.data);
          }
        }
      })();
      const child = {
        process,
        reading,
        walletPath,
        request(command: object) {
          const id = ++nextId;
          const result = new Promise<z.infer<typeof responseSchema>>((resolve) => waiters.set(id, resolve));
          process.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
          return result.finally(() => waiters.delete(id));
        },
      };
      children.push(child);
      return child;
    }
    try {
      await owner.registerCredential(credential);
      const authorize = sshSigner({ publicPath: `${keyPath}.pub`, privatePath: keyPath }, {});
      const controller = new AbortController();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const height = chain.checkpoint().height;
      const cancelled = RoomSession.connectWithCredential(chain, {
        identity: owner.identity,
        signal: controller.signal,
        authorization: {
          kind: "ssh",
          credentialId: credential.id,
          async sign(challenge) {
            entered.resolve();
            await release.promise;
            return (await authorize(challenge)).signature;
          },
        },
      });
      const settled = cancelled.then(
        () => null,
        (error: unknown) => error,
      );
      await Promise.race([
        entered.promise,
        settled.then((error) => {
          throw error ?? new Error("Authorization did not request SSH approval");
        }),
      ]);
      controller.abort();
      release.resolve();
      expect(await settled).toBeInstanceOf(Error);
      await chain.sync();
      expect(chain.checkpoint().height).toBe(height);

      const first = start();
      expect(await first.request({ cmd: "hello", protocol: 1 })).toMatchObject({
        ok: true,
        result: { chainBacked: true, browserAccount: false, methods: ["ssh"] },
      });
      expect(await first.request({ cmd: "identity.create" })).toMatchObject({ ok: false });
      expect(await first.request({ cmd: "signin", method: "ssh" })).toMatchObject({
        ok: true,
        result: { identity: { id: owner.identity }, walletAddress: null },
      });
      expect(await first.request({ cmd: "username.register", username: "must_need_wallet" })).toMatchObject({
        ok: false,
        error: { message: "Connect your external wallet to approve this change" },
      });
      const posted = first.request({ cmd: "post", channel: "public", body: "Separate native process 香港" });
      first.process.stdin.end();
      expect(await posted).toMatchObject({
        ok: true,
        result: { message: { body: "Separate native process 香港", author: { id: owner.identity } } },
      });
      expect(await first.process.exited).toBe(0);
      await first.reading;
      const second = start();
      expect(await second.request({ cmd: "signin", method: "ssh" })).toMatchObject({
        ok: true,
        result: { identity: { id: owner.identity } },
      });
      expect(await second.request({ cmd: "history", channel: "public" })).toMatchObject({
        ok: true,
        result: { messages: [{ body: "Separate native process 香港" }] },
      });
      const wrong = start("f".repeat(64));
      expect(await wrong.request({ cmd: "signin", method: "ssh" })).toMatchObject({ ok: false });
      await owner.revokeCredential("ssh", credential.id);
      expect(
        await second.request({ cmd: "post", channel: "public", body: "Revoked credential must not post" }),
      ).toMatchObject({
        ok: false,
        error: { message: "Sign-in credential has been revoked; reconnect with an approved credential" },
      });
      expect(await second.request({ cmd: "signin", method: "ssh" })).toMatchObject({ ok: false });
      await chain.sync();
      expect(chain.messages("public").map((post) => post.text)).toEqual(["Separate native process 香港"]);
    } finally {
      for (const child of children) {
        child.process.stdin.end();
        await child.process.exited;
        await child.reading;
        expect(await new Response(child.process.stderr).text()).toBe("");
        expect(existsSync(child.walletPath)).toBe(false);
      }
      owner.disconnect();
      await server.stop(true);
      await node.close();
      root.secretKey.fill(0);
      validator.secretKey.fill(0);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
