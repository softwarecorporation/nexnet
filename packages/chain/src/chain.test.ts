import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign as signWebAuthn } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { cdeEncode, fromHex, toHex, toBase64Url, parseSshPublicKey, sshFingerprint } from "@nexnet/protocol";
import type { PasskeyAssertion } from "@nexnet/types";
import { ChainNode } from "./node.js";
import { Inauguration } from "./inauguration.js";
import { NexnetChain, chainFromEnv } from "./client.js";
import {
  chainId,
  commandSchema,
  blockSchema,
  genesisSchema,
  identityOf,
  relayRegistrationMessage,
  signingMessage,
  type Command,
  type Credential,
} from "./protocol.js";
import { usernameProofSchema } from "./usernames.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const workRoot = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests");

describe.skipIf(!binary)("actual inauguration chain", () => {
  async function fixture(startedAt = Date.now()) {
    mkdirSync(workRoot, { recursive: true });
    const dir = mkdtempSync(join(workRoot, "chain-"));
    const validator = generateSigningKeyPair();
    const wallet = generateSigningKeyPair();
    const other = generateSigningKeyPair();
    const signer = { kind: "ed25519" as const, publicKey: toHex(wallet.publicKey) };
    const otherSigner = { kind: "ed25519" as const, publicKey: toHex(other.publicKey) };
    let now = startedAt;
    const config = {
      database: join(dir, "public.sqlite"),
      network: "nexnet-test",
      owner: identityOf(signer),
      validatorSecret: validator.secretKey,
      inauguration: new Inauguration(binary!, dir),
      now: () => now,
    };
    let node = await ChainNode.open(config);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => node.fetch(request) });
    const chain = new NexnetChain({ url: server.url.origin, genesis: node.genesis });
    async function tx(
      action: Command["action"],
      options: { nonce?: number; other?: boolean; createdAt?: number; chainId?: string } = {},
    ) {
      await chain.sync();
      const root = options.other ? otherSigner : signer;
      const key = options.other ? other.secretKey : wallet.secretKey;
      const command = commandSchema.parse({
        version: 1,
        chainId: options.chainId ?? chain.id,
        signer: root,
        nonce: options.nonce ?? chain.nonce(root),
        createdAt: options.createdAt ?? now,
        action,
      });
      return { command, signature: toHex(sign(key, new TextEncoder().encode(signingMessage(command)))) };
    }
    return {
      config,
      wallet,
      other,
      signer,
      otherSigner,
      chain,
      tx,
      advance(ms: number) {
        now += ms;
      },
      submit: (input: unknown) => node.submit(input),
      async restart() {
        await node.close();
        node = await ChainNode.open(config);
      },
      async close() {
        await server.stop(true);
        await node.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test(".in rules execute; same signed transaction is idempotent and invalid signatures do not consume nonces", async () => {
    const f = await fixture();
    try {
      const auth = await f.tx({
        type: "device.authorize",
        publicKey: "a".repeat(64),
        expiresAt: Date.now() + 3_600_000,
      });
      const block = await f.chain.submit(auth);
      expect(block.height).toBe(1);
      expect((await f.chain.submit(auth)).id).toBe(block.id);
      const post = await f.tx({ type: "room.post", room: "software.rust", text: "A signed public post" });
      await expect(f.submit({ ...post, signature: "00".repeat(64) })).rejects.toMatchObject({ code: 31 });
      expect((await f.chain.submit(post)).height).toBe(2);
      await f.chain.sync();
      expect(f.chain.messages("software.rust").map((p) => p.text)).toEqual(["A signed public post"]);
      await expect(
        f.submit(await f.tx({ type: "room.post", room: "software.rust", text: "wrong nonce" }, { nonce: 2 })),
      ).rejects.toMatchObject({ code: 41 });
      await expect(
        f.submit(
          await f.tx({ type: "room.post", room: "software.rust", text: "wrong chain" }, { chainId: "0".repeat(64) }),
        ),
      ).rejects.toThrow("different chain");
    } finally {
      await f.close();
    }
  }, 30_000);

  test("wallet-approved passkeys authorize one certificate without a server challenge and revoke every dependent device", async () => {
    const f = await fixture();
    const passkey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = passkey.publicKey.export({ format: "jwk" });
    if (!jwk.x || !jwk.y) throw new Error("Missing test authenticator public key");
    const credential = {
      kind: "passkey",
      id: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      publicKey: toBase64Url(
        cdeEncode(
          new Map<number, number | Uint8Array>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))],
            [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))],
          ]),
        ),
      ),
      counter: 0,
      origin: "https://chat.example",
      rpId: "chat.example",
    } satisfies Extract<Credential, { kind: "passkey" }>;
    function assertion(challenge: string, counter: number, origin = credential.origin, flags = 5): PasskeyAssertion {
      const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
      const authenticatorData = Buffer.alloc(37);
      createHash("sha256").update(credential.rpId).digest().copy(authenticatorData);
      authenticatorData[32] = flags;
      authenticatorData.writeUInt32BE(counter, 33);
      const signature = signWebAuthn(
        "sha256",
        Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]),
        passkey.privateKey,
      );
      return {
        id: credential.id,
        rawId: credential.id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientData.toString("base64url"),
          authenticatorData: authenticatorData.toString("base64url"),
          signature: signature.toString("base64url"),
        },
      };
    }
    const device = generateSigningKeyPair();
    const fields = {
      deviceId: toHex(crypto.getRandomValues(new Uint8Array(32))),
      publicKey: toHex(device.publicKey),
      encryptionPublicKey: "f".repeat(64),
      issuedAt: f.config.now(),
      expiresAt: f.config.now() + 3_600_000,
      capabilities: 1,
    };
    const identity = identityOf(f.signer);
    const config = {
      identity,
      device: fields,
      sign: async (message: string) => toHex(sign(device.secretKey, new TextEncoder().encode(message))),
    };
    try {
      await f.chain.submit(await f.tx({ type: "identity.register" }));
      await f.chain.submit(await f.tx({ type: "credential.register", credential }));
      expect(f.chain.credentials(identity)).toEqual([credential]);
      await expect(f.submit(await f.tx({ type: "credential.register", credential }))).rejects.toMatchObject({
        code: 33,
      });
      const checkpoint = f.chain.checkpoint();
      await expect(
        f.chain.certifyDeviceWithCredential({
          ...config,
          authorization: {
            kind: "passkey",
            credentialId: credential.id,
            assert: async () => {
              throw new Error("User cancelled");
            },
          },
        }),
      ).rejects.toThrow("User cancelled");
      expect(f.chain.checkpoint()).toEqual(checkpoint);
      const certify = (counter: number, origin = credential.origin, flags = 5) =>
        f.chain.certifyDeviceWithCredential({
          ...config,
          authorization: {
            kind: "passkey",
            credentialId: credential.id,
            assert: async ({ challenge }) => assertion(challenge, counter, origin, flags),
          },
        });
      await expect(certify(1, "https://wrong.example")).rejects.toMatchObject({ rule: 50 });
      await expect(certify(1, credential.origin, 1)).rejects.toMatchObject({ rule: 50 });
      const certificate = await certify(1);
      expect(certificate.deviceId).toEqual(fromHex(fields.deviceId));
      expect(f.chain.deviceCertificate(fromHex(identity), fromHex(fields.deviceId))).toEqual(certificate);
      await f.restart();
      await expect(certify(1)).rejects.toMatchObject({ rule: 50 });
      await certify(2);
      let approved: Command | undefined;
      await expect(
        f.chain.certifyDeviceWithCredential({
          ...config,
          sign: async (message) => {
            approved = commandSchema.parse(JSON.parse(message.slice(message.indexOf("\n\n") + 2)));
            throw new Error("Capture unsubmitted authorization");
          },
          authorization: {
            kind: "passkey",
            credentialId: credential.id,
            assert: async ({ challenge }) => assertion(challenge, 3),
          },
        }),
      ).rejects.toThrow("Capture unsubmitted authorization");
      if (!approved || approved.action.type !== "passkey.certify")
        throw new Error("Missing approved certificate command");
      const changed = { ...approved, action: { ...approved.action, capabilities: 2 } };
      await expect(
        f.submit({
          command: changed,
          signature: toHex(sign(device.secretKey, new TextEncoder().encode(signingMessage(changed)))),
        }),
      ).rejects.toMatchObject({ code: 50 });
      await f.chain.submit(await f.tx({ type: "credential.revoke", kind: "passkey", credentialId: credential.id }));
      expect(f.chain.credentials(identity)).toEqual([]);
      expect(await f.chain.resolveDeviceCertificate(fromHex(identity), fromHex(fields.deviceId))).toBeNull();
      await expect(certify(3)).rejects.toThrow("revoked");
      const fresh = new NexnetChain({ url: f.chain.url, genesis: f.chain.genesis });
      await f.restart();
      await fresh.sync();
      expect(fresh.credentials(identity)).toEqual([]);
      expect(fresh.deviceCertificate(fromHex(identity), fromHex(fields.deviceId))).toBeNull();
    } finally {
      await f.close();
    }
  }, 30_000);

  test("real SSHSIG credentials authorize and revoke devices without exposing an SSH key to the chain client", async () => {
    const f = await fixture();
    const keyPath = join(dirname(f.config.database), "ssh-test-key");
    const key = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", keyPath]);
    if (key.exitCode !== 0) {
      await f.close();
      throw new Error(key.stderr.toString());
    }
    const sshPublicKey = parseSshPublicKey(readFileSync(`${keyPath}.pub`, "utf8"));
    const credential = {
      kind: "ssh",
      publicKey: toHex(sshPublicKey),
      id: sshFingerprint(sshPublicKey),
    } satisfies Credential;
    const device = generateSigningKeyPair();
    const identity = identityOf(f.signer);
    const config = {
      identity,
      device: {
        deviceId: "c".repeat(64),
        publicKey: toHex(device.publicKey),
        encryptionPublicKey: "e".repeat(64),
        issuedAt: f.config.now(),
        expiresAt: f.config.now() + 3_600_000,
        capabilities: 1,
      },
      sign: async (message: string) => toHex(sign(device.secretKey, new TextEncoder().encode(message))),
    };
    const certify = (namespace: string) =>
      f.chain.certifyDeviceWithCredential({
        ...config,
        authorization: {
          kind: "ssh",
          credentialId: credential.id,
          async sign(challenge) {
            const messagePath = `${keyPath}-challenge`;
            rmSync(`${messagePath}.sig`, { force: true });
            writeFileSync(messagePath, challenge);
            const result = Bun.spawnSync(["ssh-keygen", "-Y", "sign", "-f", keyPath, "-n", namespace, messagePath]);
            if (result.exitCode !== 0) throw new Error(result.stderr.toString());
            return readFileSync(`${messagePath}.sig`, "utf8");
          },
        },
      });
    try {
      await f.chain.submit(await f.tx({ type: "identity.register" }));
      await expect(
        f.submit(
          await f.tx({ type: "credential.register", credential: { ...credential, id: `SHA256:${"A".repeat(43)}` } }),
        ),
      ).rejects.toMatchObject({ code: 35 });
      await f.chain.submit(await f.tx({ type: "credential.register", credential }));
      await expect(certify("git")).rejects.toMatchObject({ rule: 50 });
      const certificate = await certify("nexnet-auth");
      expect(certificate.deviceSigningPublicKey).toEqual(device.publicKey);
      await f.restart();
      expect(await f.chain.resolveDeviceCertificate(fromHex(identity), certificate.deviceId)).toEqual(certificate);
      const queuedAt = Date.now();
      expect(await f.chain.resolveMessageCertificate(certificate, queuedAt)).toEqual(certificate);
      await f.chain.submit(await f.tx({ type: "credential.revoke", kind: "ssh", credentialId: credential.id }));
      expect(await f.chain.resolveDeviceCertificate(fromHex(identity), certificate.deviceId)).toBeNull();
      expect(await f.chain.resolveMessageCertificate(certificate, queuedAt)).toBeNull();
      await expect(certify("nexnet-auth")).rejects.toThrow("revoked");
    } finally {
      await f.close();
    }
  }, 30_000);

  test("submission catches up after an older concurrent history read", async () => {
    const f = await fixture();
    const readStarted = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let holdNextInfo = true;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const response = await fetch(new Request(new URL(path, f.chain.url), request));
        if (path === "/v1/chain/info" && holdNextInfo) {
          holdNextInfo = false;
          readStarted.resolve();
          await releaseRead.promise;
        }
        if (request.method === "POST") committed.resolve();
        return response;
      },
    });
    try {
      const auth = await f.tx({
        type: "device.authorize",
        publicKey: "f".repeat(64),
        expiresAt: Date.now() + 3_600_000,
      });
      const chain = new NexnetChain({ url: proxy.url.origin, genesis: f.chain.genesis });
      const staleRead = chain.sync();
      await readStarted.promise;
      const posting = chain.submit(auth);
      await committed.promise;
      // Keep the pre-commit response in flight while the submission response reaches the client.
      await Bun.sleep(25);
      releaseRead.resolve();
      await staleRead;
      expect((await posting).height).toBe(1);
      expect(chain.checkpoint().height).toBe(1);
    } finally {
      releaseRead.resolve();
      await proxy.stop(true);
      await f.close();
    }
  }, 30_000);

  test("username age boundary, uniqueness, one per wallet and historical authorship survive full replay", async () => {
    const f = await fixture();
    try {
      await f.chain.submit(
        await f.tx({ type: "device.authorize", publicKey: "b".repeat(64), expiresAt: Date.now() + 3_600_000 }),
      );
      await f.chain.submit(
        await f.tx(
          { type: "device.authorize", publicKey: "c".repeat(64), expiresAt: Date.now() + 3_600_000 },
          { other: true },
        ),
      );
      await expect(f.submit(await f.tx({ type: "username.register", username: "max" }))).rejects.toMatchObject({
        code: 4,
      });
      f.advance(7 * 86_400_000 - 1);
      await expect(f.submit(await f.tx({ type: "username.register", username: "max" }))).rejects.toMatchObject({
        code: 4,
      });
      f.advance(1);
      await f.chain.submit(await f.tx({ type: "username.register", username: "max" }));
      await expect(
        f.submit(await f.tx({ type: "username.register", username: "max" }, { other: true })),
      ).rejects.toMatchObject({ code: 5 });
      await expect(f.submit(await f.tx({ type: "username.register", username: "second" }))).rejects.toMatchObject({
        code: 3,
      });
      await f.chain.submit(
        await f.tx({ type: "room.post", room: "public", text: "History retains my signing identity" }),
      );
      const checkpoint = f.chain.checkpoint();
      const fresh = new NexnetChain({ url: f.chain.url, genesis: f.chain.genesis });
      await f.restart();
      await fresh.sync();
      expect(fresh.checkpoint()).toEqual(checkpoint);
      expect(fresh.resolveUsername("max")).toBe(identityOf(f.signer));
      expect(fresh.messages("public")[0]).toMatchObject({ username: "max", identity: identityOf(f.signer) });
      f.advance(90 * 86_400_000);
      await f.chain.submit(await f.tx({ type: "username.register", username: "max" }, { other: true }));
      expect(f.chain.resolveUsername("max")).toBe(identityOf(f.otherSigner));
      expect(f.chain.messages("public")[0]).toMatchObject({ username: "max", identity: identityOf(f.signer) });
    } finally {
      await f.close();
    }
  }, 30_000);

  test("a history-free username lookup verifies ownership and absence, rejects corruption and remembers observed checkpoints", async () => {
    const f = await fixture(Date.now() - 10 * 86_400_000);
    const paths: string[] = [];
    let mode: "normal" | "identity" | "rollback" = "normal";
    let empty: unknown;
    let historyAllowed = false;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        paths.push(path);
        if (path.endsWith("/blocks") && !historyAllowed) return new Response(null, { status: 503 });
        if (path.startsWith("/v1/chain/usernames/") && mode === "rollback") return Response.json(empty);
        const response = await fetch(`${f.chain.url}${path}`);
        if (!path.startsWith("/v1/chain/usernames/")) return response;
        const value = z
          .object({ genesis: genesisSchema, block: blockSchema.nullable(), proof: usernameProofSchema })
          .parse(await response.json());
        if (!value.block) empty = structuredClone(value);
        if (mode === "identity" && value.proof.tree.kind === "present")
          value.proof.tree.member.entry.identity = "0".repeat(64);
        return Response.json(value);
      },
    });
    const light = new NexnetChain({ url: proxy.url.origin, genesis: f.chain.genesis });
    try {
      expect((await light.lookupUsername("max")).identity).toBeNull();
      await f.chain.submit(await f.tx({ type: "identity.register" }));
      await f.chain.submit(await f.tx({ type: "identity.register" }, { other: true }));
      f.advance(7 * 86_400_000);
      await f.chain.submit(await f.tx({ type: "username.register", username: "max" }));
      await f.chain.submit(await f.tx({ type: "username.register", username: "zoe" }, { other: true }));
      const answer = await light.lookupUsername("max");
      expect(answer.identity).toBe(identityOf(f.signer));
      expect(answer.checkpoint).toEqual(f.chain.checkpoint());
      expect(light.checkpoint().height).toBe(0);
      for (const name of ["aa", "nick", "zz"]) expect((await light.lookupUsername(name)).identity).toBeNull();
      expect(paths.every((path) => path.startsWith("/v1/chain/usernames/"))).toBe(true);
      mode = "identity";
      await expect(light.lookupUsername("max")).rejects.toThrow("finalized state");
      mode = "rollback";
      await expect(light.lookupUsername("max")).rejects.toThrow("rolled back");
      mode = "normal";
      await f.restart();
      expect((await light.lookupUsername("max")).identity).toBe(identityOf(f.signer));
      historyAllowed = true;
      await light.sync();
      expect(light.checkpoint()).toEqual(answer.checkpoint);
      expect(light.resolveUsername("max")).toBe(answer.identity);
    } finally {
      await proxy.stop(true);
      await f.close();
    }
  }, 30_000);

  test("revoked devices, owner-only updates and private payloads fail closed", async () => {
    const f = await fixture();
    const device = generateSigningKeyPair();
    try {
      await f.chain.submit(
        await f.tx({ type: "device.authorize", publicKey: toHex(device.publicKey), expiresAt: Date.now() + 3_600_000 }),
      );
      const signer = { kind: "device" as const, identity: identityOf(f.signer), publicKey: toHex(device.publicKey) };
      const command = commandSchema.parse({
        version: 1,
        chainId: f.chain.id,
        signer,
        nonce: 1,
        createdAt: Date.now(),
        action: { type: "room.post", room: "public", text: "Delegated posting" },
      });
      const post = {
        command,
        signature: toHex(sign(device.secretKey, new TextEncoder().encode(signingMessage(command)))),
      };
      await f.chain.submit(post);
      await f.chain.submit(await f.tx({ type: "device.revoke", publicKey: signer.publicKey }));
      const next = { ...command, nonce: 2 };
      await expect(
        f.submit({
          command: next,
          signature: toHex(sign(device.secretKey, new TextEncoder().encode(signingMessage(next)))),
        }),
      ).rejects.toMatchObject({ code: 38 });
      await f.chain.submit(
        await f.tx(
          { type: "device.authorize", publicKey: "d".repeat(64), expiresAt: Date.now() + 3_600_000 },
          { other: true },
        ),
      );
      await expect(
        f.submit(await f.tx({ type: "room.post", room: "updates", text: "Not the owner" }, { other: true })),
      ).rejects.toMatchObject({ code: 44 });
      await expect(
        f.submit({ ...post, command: { ...post.command, action: { type: "dm", ciphertext: "private" } } }),
      ).rejects.toThrow();
    } finally {
      await f.close();
    }
  }, 30_000);

  test("messaging certificates bind device keys to chain identity, survive replay, and cannot replace or revive a revoked device", async () => {
    const f = await fixture();
    try {
      await f.chain.submit(await f.tx({ type: "identity.register" }));
      expect(f.chain.identity(identityOf(f.signer))?.root).toEqual(f.signer);
      const action = {
        type: "device.certify" as const,
        deviceId: "12".repeat(32),
        publicKey: "34".repeat(32),
        encryptionPublicKey: "56".repeat(32),
        issuedAt: f.config.now(),
        expiresAt: f.config.now() + 3_600_000,
        capabilities: 1,
      };
      const signed = await f.tx(action);
      await f.chain.submit(signed);
      const identity = fromHex(identityOf(f.signer));
      const device = fromHex(action.deviceId);
      const certificate = await f.chain.resolveDeviceCertificate(identity, device);
      expect(certificate).toEqual({
        accountId: identity,
        deviceId: device,
        deviceSigningPublicKey: fromHex(action.publicKey),
        deviceEncryptionPublicKey: fromHex(action.encryptionPublicKey),
        issuedAt: action.issuedAt,
        expiresAt: action.expiresAt,
        capabilities: 1,
        rootSignature: fromHex(signed.signature),
      });
      expect(await f.chain.resolveDeviceCertificate(fromHex(identityOf(f.otherSigner)), device)).toBeNull();
      await expect(f.submit(await f.tx({ ...action, encryptionPublicKey: "78".repeat(32) }))).rejects.toMatchObject({
        code: 46,
      });
      await expect(f.submit(await f.tx({ ...action, expiresAt: Date.now() + 12 * 3_600_000 }))).rejects.toMatchObject({
        code: 42,
      });
      await f.restart();
      const fresh = new NexnetChain({ url: f.chain.url, genesis: f.chain.genesis });
      expect(await fresh.resolveDeviceCertificate(identity, device)).toEqual(certificate);
      await f.chain.submit(await f.tx({ type: "device.revoke", publicKey: action.publicKey }));
      expect(await fresh.resolveDeviceCertificate(identity, device)).toBeNull();
      await expect(f.submit(await f.tx(action))).rejects.toMatchObject({ code: 46 });
      await expect(
        f.submit(await f.tx({ type: "device.authorize", publicKey: action.publicKey, expiresAt: action.expiresAt })),
      ).rejects.toMatchObject({ code: 46 });
    } finally {
      await f.close();
    }
  }, 30_000);

  test("group and relay registries enforce root ownership, relay consent, withdrawal and full replay", async () => {
    const f = await fixture();
    const relay = generateSigningKeyPair();
    const device = generateSigningKeyPair();
    const groupId = "91".repeat(32);
    const operator = identityOf(f.signer);
    const registration = {
      publicKey: toHex(relay.publicKey),
      protocols: ["nexnet/1"],
      endpoints: ["wss://relay.example/nexnet"],
      sourceCommit: "3".repeat(40),
      buildHash: "4".repeat(64),
      binaryChecksum: "5".repeat(64),
      publicRoomRetentionMs: 86_400_000,
    };
    const register = (record = registration, owner = operator) => ({
      type: "relay.register" as const,
      registration: record,
      relaySignature: toHex(sign(relay.secretKey, relayRegistrationMessage(f.chain.id, owner, record))),
    });
    try {
      await f.chain.submit(await f.tx({ type: "identity.register" }));
      await f.chain.submit(await f.tx({ type: "identity.register" }, { other: true }));
      await f.chain.submit(await f.tx({ type: "group.register", groupId }));
      await f.chain.submit(await f.tx({ type: "group.register", groupId }));
      expect(f.chain.groupCreator(groupId)).toBe(operator);
      await expect(f.submit(await f.tx({ type: "group.register", groupId }, { other: true }))).rejects.toMatchObject({
        code: 11,
      });
      const record = register();
      await expect(
        f.submit(await f.tx({ ...record, registration: { ...registration, binaryChecksum: "6".repeat(64) } })),
      ).rejects.toMatchObject({ code: 48 });
      await f.chain.submit(await f.tx(record));
      const registeredAt = f.config.now();
      expect(f.chain.relays()).toEqual([
        {
          registration,
          operator,
          registeredAt,
          updatedAt: registeredAt,
          active: true,
        },
      ]);
      await expect(
        f.submit(await f.tx(register(registration, identityOf(f.otherSigner)), { other: true })),
      ).rejects.toMatchObject({ code: 47 });
      await expect(
        f.submit(await f.tx({ type: "relay.unregister", publicKey: registration.publicKey }, { other: true })),
      ).rejects.toMatchObject({ code: 47 });
      await f.chain.submit(
        await f.tx({
          type: "device.authorize",
          publicKey: toHex(device.publicKey),
          expiresAt: f.config.now() + 3_600_000,
        }),
      );
      for (const action of [
        { type: "group.register", groupId: "92".repeat(32) },
        register(),
        { type: "relay.unregister", publicKey: registration.publicKey },
      ]) {
        const command = commandSchema.parse({
          version: 1,
          chainId: f.chain.id,
          signer: { kind: "device", identity: operator, publicKey: toHex(device.publicKey) },
          nonce: 1,
          createdAt: f.config.now(),
          action,
        });
        await expect(
          f.submit({
            command,
            signature: toHex(sign(device.secretKey, new TextEncoder().encode(signingMessage(command)))),
          }),
        ).rejects.toMatchObject({ code: 43 });
      }
      f.advance(1000);
      const updated = { ...registration, endpoints: ["https://relay.example/v2"], publicRoomRetentionMs: 172_800_000 };
      await f.chain.submit(await f.tx(register(updated)));
      await f.restart();
      const fresh = new NexnetChain({ url: f.chain.url, genesis: f.chain.genesis });
      await fresh.sync();
      expect(fresh.groupCreator(groupId)).toBe(operator);
      expect(fresh.relays()).toEqual([
        { registration: updated, operator, registeredAt, updatedAt: f.config.now(), active: true },
      ]);
      await f.chain.submit(await f.tx({ type: "relay.unregister", publicKey: registration.publicKey }));
      await fresh.sync();
      expect(fresh.relays()).toEqual([]);
      expect(fresh.relay(registration.publicKey)?.active).toBe(false);
      await expect(
        f.submit(await f.tx(register(updated, identityOf(f.otherSigner)), { other: true })),
      ).rejects.toMatchObject({ code: 47 });
      await f.chain.submit(await f.tx(register(updated)));
      await fresh.sync();
      expect(fresh.relay(registration.publicKey)).toMatchObject({ operator, registeredAt, active: true });
      for (const endpoint of [
        "http://relay.example",
        "wss://relay.example/?token=private",
        "wss://user:password@relay.example",
      ]) {
        expect(
          commandSchema.safeParse({
            ...(await f.tx(register())).command,
            action: { ...register(), registration: { ...registration, endpoints: [endpoint] } },
          }).success,
        ).toBe(false);
      }
    } finally {
      await f.close();
    }
  }, 30_000);

  test("changed validator, modified signed history and wrong pinned genesis cannot be opened", async () => {
    const f = await fixture();
    try {
      await f.chain.submit(
        await f.tx({ type: "device.authorize", publicKey: "e".repeat(64), expiresAt: Date.now() + 3_600_000 }),
      );
      await expect(
        ChainNode.open({ ...f.config, validatorSecret: generateSigningKeyPair().secretKey }),
      ).rejects.toThrow("Genesis");
      const wrong = new NexnetChain({ url: f.chain.url, genesis: { ...f.chain.genesis, network: "other" } });
      await expect(wrong.sync()).rejects.toThrow("pinned");
      const db = new Database(f.config.database);
      db.query("UPDATE blocks SET value=json_set(value,'$.timestamp',1) WHERE height=1").run();
      db.close();
      await expect(ChainNode.open(f.config)).rejects.toThrow("Invalid signed block");
    } finally {
      await f.close();
    }
  }, 30_000);
});

const emptyGenesis = {
  version: 1 as const,
  network: "test",
  validator: "11".repeat(32),
  application: "22".repeat(32),
  owner: null,
};

test("chain sync works with Worker and browser fetch receiver checks", async () => {
  const original = globalThis.fetch;
  const requests: string[][] = [];
  globalThis.fetch = new Proxy(original, {
    apply(_target, receiver, [url, options]) {
      if (receiver !== undefined && receiver !== globalThis) throw new TypeError("Illegal invocation");
      requests.push([url, options.redirect, options.credentials]);
      return Promise.resolve(Response.json({ genesis: emptyGenesis, height: 0, head: chainId(emptyGenesis) }));
    },
  });
  try {
    await new NexnetChain({ url: "https://chain.invalid", genesis: emptyGenesis }).sync();
    expect(requests).toEqual([["https://chain.invalid/v1/chain/info", "error", "omit"]]);
  } finally {
    globalThis.fetch = original;
  }
});

test("chain sync refuses redirects on Workers without redirect error mode and can recover", async () => {
  const originalRequest = globalThis.Request;
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.Request = new Proxy(originalRequest, {
    construct(target, args) {
      if (args[1]?.redirect === "error") throw new TypeError("Unsupported redirect mode");
      return Reflect.construct(target, args);
    },
  });
  globalThis.fetch = new Proxy(originalFetch, {
    apply(_target, _receiver, [url, options]) {
      requests.push(new Request(url, options));
      if (requests.length === 1) return Promise.resolve(Response.redirect("https://other.invalid", 307));
      return Promise.resolve(Response.json({ genesis: emptyGenesis, height: 0, head: chainId(emptyGenesis) }));
    },
  });
  try {
    const chain = new NexnetChain({ url: "https://chain.invalid", genesis: emptyGenesis });
    await expect(chain.sync()).rejects.toThrow("Chain redirect");
    expect(requests).toHaveLength(1);
    await chain.sync();
    expect(requests.map((r) => [r.url, r.redirect])).toEqual([
      ["https://chain.invalid/v1/chain/info", "manual"],
      ["https://chain.invalid/v1/chain/info", "manual"],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Request = originalRequest;
  }
});

test("missing inauguration is an error, never a TypeScript rules fallback", () => {
  expect(() => new Inauguration("/no-such-inauguration-binary", workRoot)).toThrow("Build inauguration");
});

test("chain failover uses the next configured origin only after transport failure and keeps the pinned genesis", async () => {
  const first = "https://one.invalid";
  const second = "https://two.invalid";
  const good = { genesis: emptyGenesis, height: 0, head: chainId(emptyGenesis) };
  const seen: string[] = [];
  const seenOptions: RequestInit[] = [];
  const fakeFetch = async (input: string, options?: RequestInit) => {
    seen.push(input);
    seenOptions.push(options ?? {});
    if (input.startsWith(first)) throw new TypeError("connect ECONNREFUSED");
    return Response.json(good);
  };
  const chain = new NexnetChain({ url: [first, second], genesis: emptyGenesis, fetch: fakeFetch });
  expect(chain.urls).toEqual([first, second]);
  await chain.sync();
  expect(chain.url).toBe(second);
  expect(seen).toEqual([`${first}/v1/chain/info`, `${second}/v1/chain/info`]);
  expect(
    seenOptions.every(
      (options) =>
        options.method === "GET" &&
        options.redirect === "manual" &&
        options.credentials === "omit" &&
        !Object.keys(options.headers ?? {}).some((name) => /^(cookie|authorization)$/i.test(name)),
    ),
  ).toBe(true);
  // The working endpoint stays selected until it fails as well.
  seen.length = 0;
  await chain.sync();
  expect(seen).toEqual([`${second}/v1/chain/info`]);
  expect(chain.checkpoint()).toEqual({ height: 0, id: chain.id });
});

test("chain failover fails closed on wrong genesis, redirects and an exhausted list without leaking credentials", async () => {
  const first = "https://one.invalid";
  const second = "https://two.invalid";
  const other = { ...emptyGenesis, network: "other" };
  const calls: string[] = [];
  const routes = new Map<string, () => Response | Promise<Response>>();
  const fakeFetch = async (input: string) => {
    calls.push(input);
    const route = routes.get(new URL(input).origin + new URL(input).pathname);
    if (!route) throw new TypeError("connect ECONNREFUSED");
    return route();
  };
  const chain = new NexnetChain({ url: [first, second], genesis: emptyGenesis, fetch: fakeFetch });
  routes.set(`${first}/v1/chain/info`, () => Response.json({ genesis: other, height: 0, head: chainId(other) }));
  routes.set(`${second}/v1/chain/info`, () =>
    Response.json({ genesis: emptyGenesis, height: 0, head: chainId(emptyGenesis) }),
  );
  await expect(chain.sync()).rejects.toThrow("pinned network");
  expect(calls).toEqual([`${first}/v1/chain/info`]);
  expect(chain.checkpoint()).toEqual({ height: 0, id: chain.id });

  calls.length = 0;
  routes.set(`${first}/v1/chain/info`, () => Response.redirect("https://redirect.invalid/steal", 307));
  await expect(chain.sync()).rejects.toThrow("Chain redirects are not allowed");
  expect(calls).toEqual([`${first}/v1/chain/info`]);
  expect(chain.checkpoint()).toEqual({ height: 0, id: chain.id });

  calls.length = 0;
  routes.clear();
  await expect(chain.sync()).rejects.toThrow("No reachable configured chain endpoint");
  expect(calls).toEqual([`${first}/v1/chain/info`, `${second}/v1/chain/info`]);
  expect(chain.checkpoint()).toEqual({ height: 0, id: chain.id });
});

test("chain endpoint configuration accepts a comma-separated list and rejects credentials, paths and empty entries", async () => {
  const good = { genesis: emptyGenesis, height: 0, head: chainId(emptyGenesis) };
  const env = {
    NEXNET_CHAIN_ENDPOINT: "https://one.invalid, https://two.invalid",
    NEXNET_CHAIN_GENESIS: JSON.stringify(emptyGenesis),
  };
  const chain = chainFromEnv(env, async () => Response.json(good))!;
  expect(chain.urls).toEqual(["https://one.invalid", "https://two.invalid"]);
  for (const bad of [
    "https://one.invalid,",
    "https://one.invalid,,https://two.invalid",
    "http://example.invalid",
    "https://user:pass@one.invalid",
    "https://one.invalid/path",
    "https://one.invalid?x=1",
  ]) {
    expect(() => chainFromEnv({ ...env, NEXNET_CHAIN_ENDPOINT: bad })).toThrow();
  }
  expect(() => new NexnetChain({ url: [], genesis: emptyGenesis })).toThrow("At least one");
});
