import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { NexnetChain } from "@nexnet/chain";
import { ChainNode, Inauguration } from "@nexnet/chain/node";
import { cryptoProvider, generateKeyPair, generateSigningKeyPair, randomBytes } from "@nexnet/crypto";
import { cdeDecode, cdeEncode, fromHex, parseSshPublicKey, sshFingerprint, toHex } from "@nexnet/protocol";
import { NexnetClient, DiscoveryClient, onDirectMessage, publishLocalPrekeys, sendDirectMessage } from "@nexnet/client";
import { RoomSession, type RootSigner } from "@nexnet/rooms";
import {
  connectDev,
  disconnectDev,
  generateIdentity,
  sendDevMessage,
  sendDevRoomMessage,
  searchDiscovery,
  loadDiscoveryProfile,
  publishDiscoveryProfile,
  removeDiscoveryProfile,
} from "./dev-client";
import { connStatus, conversations, identity, rooms } from "./state";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const relayModule = "../../relay-standalone/src/index.ts";
const presenceModule = "../../../workers/presence/src/index.ts";
const discoveryModule = "../../../workers/discovery/src/index.ts";

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Reference client did not reach the expected state");
    await Bun.sleep(20);
  }
}

describe.skipIf(!binary)("chain-backed reference client", () => {
  // Isolate the inert authority and relay from the signed suite. Each process reopens the same disposable stores.
  function offline(...steps: string[]) {
    const work = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests");
    mkdirSync(work, { recursive: true });
    const directory = mkdtempSync(join(work, "app-delivery-"));
    try {
      for (const step of steps) {
        const child = Bun.spawnSync(
          [
            process.execPath,
            "--no-install",
            "--no-env-file",
            "--preload",
            Bun.resolveSync("@opentui/solid/preload", import.meta.dir),
            join(import.meta.dir, "fixtures/offline-delivery.ts"),
            step,
            directory,
          ],
          {
            env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, NEXNET_IN_BINARY: binary! },
            timeout: 30_000,
          },
        );
        if (child.exitCode !== 0 || child.stdout.toString().trim() !== `completed ${step}`)
          throw new Error(`${step} did not finish (exit ${child.exitCode}): ${child.stderr.toString()}`);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  test("offline app delivery: public room routing and the private outbox survive two restarts", () => {
    offline("queue", "deliver", "restart");
  }, 90_000);

  test("offline app delivery: rejected posts require an explicit retry", () => offline("reject"), 30_000);
  test(
    "offline app delivery: a lost response is reconciled against the exact included post",
    () => offline("lost"),
    30_000,
  );
  test("offline app delivery: an invalid response or history cannot confirm a post", () => offline("invalid"), 30_000);

  test("approved SSH sign-in, finalized public rooms, encrypted DMs, reconnect and revocation", async () => {
    const work = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests");
    mkdirSync(work, { recursive: true });
    const directory = mkdtempSync(join(work, "reference-client-"));
    const key = join(directory, "ssh-key");
    expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]).exitCode).toBe(0);
    const publicKey = parseSshPublicKey(readFileSync(`${key}.pub`, "utf8"));
    const account = privateKeyToAccount(generatePrivateKey());
    const wallet: RootSigner = {
      account: { kind: "ethereum", address: account.address },
      sign: async (message) => (await account.signMessage({ message })).slice(2),
    };
    const node = await ChainNode.open({
      database: ":memory:",
      network: "reference-client",
      owner: null,
      validatorSecret: generateSigningKeyPair().secretKey,
      inauguration: new Inauguration(binary!, directory),
    });
    let holdNextResponse = false;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const response = await node.fetch(request);
        if (holdNextResponse && request.method === "POST") {
          holdNextResponse = false;
          held.resolve();
          await release.promise;
        }
        return response;
      },
    });
    const chain = new NexnetChain({ url: server.url.origin, genesis: node.genesis });
    let session = await RoomSession.connect(chain, wallet);
    const credential = { kind: "ssh", id: sshFingerprint(publicKey), publicKey: toHex(publicKey) } as const;
    await session.registerCredential(credential);
    const { createRelay } = await import(relayModule);
    const relay = createRelay({ verifyAuth: chain.verifyIdentityAuthJson.bind(chain) }).listen({
      hostname: "127.0.0.1",
      port: 0,
    });
    const { default: presenceWorker, PresenceTracker } = await import(presenceModule);
    const storage = new Map<string, unknown>();
    const env = { NEXNET_CHAIN_ENDPOINT: server.url.origin, NEXNET_CHAIN_GENESIS: JSON.stringify(node.genesis) };
    const serviceState = {
      storage: {
        get: async (key: string) => storage.get(key),
        put: async (key: string, value: unknown) => void storage.set(key, value),
        delete: async (key: string) => storage.delete(key),
        list: async () => storage,
      },
      acceptWebSocket() {},
    };
    const tracker = new PresenceTracker(serviceState, env);
    const { default: discoveryWorker, DiscoveryIndex } = await import(discoveryModule);
    const directoryIndex = new DiscoveryIndex(serviceState, env);
    let holdSearch = false;
    const searchRequested = Promise.withResolvers<void>();
    const releaseSearch = Promise.withResolvers<void>();
    const discovery = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const response = await discoveryWorker.fetch(request, {
          ...env,
          DISCOVERY: {
            idFromName: () => "global",
            get: () => ({
              fetch: (input: RequestInfo, init?: RequestInit) => directoryIndex.fetch(new Request(input, init)),
            }),
          },
        });
        if (holdSearch) {
          holdSearch = false;
          searchRequested.resolve();
          await releaseSearch.promise;
        }
        return response;
      },
    });
    const presence = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        presenceWorker.fetch(request, {
          ...env,
          PRESENCE: {
            idFromName: () => "global",
            get: () => ({ fetch: (input: RequestInfo, init?: RequestInit) => tracker.fetch(new Request(input, init)) }),
          },
        }),
    });
    const changes = {
      ...env,
      NEXNET_IDENTITY: session.identity,
      NEXNET_SSH_KEY: key,
      NEXNET_DISCOVERY_URL: discovery.url.origin,
    };
    const deviceStorage = { storagePath: join(directory, "reference"), unlockKey: randomBytes(32) };
    const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
    let bob: NexnetClient | null = null;
    let peerSession: RoomSession | null = null;
    try {
      Object.assign(process.env, changes);
      expect(() => generateIdentity()).toThrow("wallet-approved credential");
      const relayUrl = `ws://127.0.0.1:${relay.server.port}`;
      await connectDev(relayUrl, presence.url.origin, deviceStorage);
      expect(connStatus()).toBe("connected");
      expect(identity()).toEqual({
        kind: "chain",
        publicKeyHex: session.identity,
        username: session.identity.slice(0, 12),
      });
      const general = rooms().find((room) => room.name === "#general")!;
      holdNextResponse = true;
      const pending = sendDevRoomMessage(general.id, "Finalized reference-client post 香港");
      expect(rooms().find((room) => room.id === general.id)?.messages[0]?.delivered).toBe(false);
      await held.promise;
      await Bun.sleep(5200);
      expect(rooms().find((room) => room.id === general.id)?.messages).toHaveLength(1);
      release.resolve();
      const posted = await pending;
      expect(posted.delivered).toBe(true);
      expect(posted.error).toBeUndefined();
      expect(rooms().find((room) => room.id === general.id)?.messages).toHaveLength(1);

      const peerAccount = privateKeyToAccount(generatePrivateKey());
      peerSession = await RoomSession.connect(chain, {
        account: { kind: "ethereum", address: peerAccount.address },
        sign: async (message) => (await peerAccount.signMessage({ message })).slice(2),
      });
      const remoteDevice = generateSigningKeyPair();
      const remoteId = randomBytes(32);
      const now = Date.now();
      await peerSession.certifyDevice({
        deviceId: toHex(remoteId),
        publicKey: toHex(remoteDevice.publicKey),
        encryptionPublicKey: toHex(generateKeyPair().publicKey),
        issuedAt: now,
        expiresAt: now + 3_600_000,
        capabilities: 1,
      });
      const certificate = await chain.resolveDeviceCertificate(fromHex(peerSession.identity), remoteId);
      if (!certificate) throw new Error("Missing peer certificate");
      bob = new NexnetClient({
        identityId: fromHex(peerSession.identity),
        deviceId: remoteId,
        identityChain: chain,
        crypto: cryptoProvider,
        codec: { encode: cdeEncode, decode: cdeDecode },
        relayUrl,
        presenceUrl: presence.url.origin,
        storagePath: join(directory, "peer"),
        signingSecretKey: remoteDevice.secretKey,
        deviceSigningSecretKey: remoteDevice.secretKey,
        deviceSigningPublicKey: remoteDevice.publicKey,
        deviceCertificate: certificate,
      });
      await bob.connect();
      await publishLocalPrekeys(bob);
      const peerDiscovery = new DiscoveryClient(bob, { url: discovery.url.origin });
      await peerDiscovery.publishProfile({
        bio: "Public reference-client profile",
        interests: ["software.rust"],
        languages: ["en"],
      });
      expect(await loadDiscoveryProfile()).toBeNull();
      expect(
        await publishDiscoveryProfile({ bio: "My optional bio 6382", interests: ["software.rust"], languages: ["en"] }),
      ).toMatchObject({
        identityId: session.identity,
        username: null,
        bio: "My optional bio 6382",
      });
      expect((await peerDiscovery.profile(session.identity))?.bio).toBe("My optional bio 6382");
      expect((await loadDiscoveryProfile())?.languages).toEqual(["en"]);
      expect(await searchDiscovery({ by: "interest", value: "software.rust" })).toEqual([
        {
          identityHex: bob.identityHex,
          username: "No username",
          bio: "Public reference-client profile",
          interests: ["software.rust"],
          online: null,
          reputationEvidence: "insufficient",
        },
      ]);
      expect((await searchDiscovery({ by: "language", value: "en" })).map((person) => person.identityHex)).toEqual([
        bob.identityHex,
      ]);
      expect(await searchDiscovery({ by: "language", value: "fr" })).toEqual([]);
      expect(await removeDiscoveryProfile()).toBe(true);
      expect(await loadDiscoveryProfile()).toBeNull();
      expect((await peerDiscovery.profile(bob.identityHex))?.bio).toBe("Public reference-client profile");
      const inbound: string[] = [];
      onDirectMessage(bob, (_envelope, payload) => inbound.push(payload.text!));
      await sendDevMessage(bob.identityHex, "Private reference-client message 9137");
      await until(() => inbound.includes("Private reference-client message 9137"));
      await until(() =>
        conversations().some((conversation) => conversation.messages.some((message) => message.delivered)),
      );
      await sendDirectMessage(bob, fromHex(session.identity), "Private reply 6842");
      await until(() =>
        conversations().some((conversation) =>
          conversation.messages.some((message) => message.text === "Private reply 6842" && !message.own),
        ),
      );
      await peerSession.post("general", "Remote chain history");
      await until(() =>
        rooms().some((room) => room.messages.some((message) => message.text === "Remote chain history")),
      );
      expect(
        rooms()
          .find((room) => room.id === general.id)
          ?.messages.filter((message) => message.text === "Finalized reference-client post 香港"),
      ).toHaveLength(1);
      const history = await fetch(`${server.url.origin}/v1/chain/blocks`).then((response) => response.text());
      expect(history).not.toContain("Private reference-client message");
      expect(history).not.toContain("Private reply");
      expect(history).not.toContain("My optional bio");
      expect(JSON.stringify([...storage])).not.toContain("Private reference-client message");

      await bob.disconnect();
      const queued = await sendDevMessage(bob.identityHex, "Queued across sender restart 5279");
      expect(queued.queued).toBe(true);
      holdSearch = true;
      const delayedSearch = searchDiscovery({ by: "interest", value: "software.rust" });
      await searchRequested.promise;
      disconnectDev();
      releaseSearch.resolve();
      await expect(delayedSearch).rejects.toThrow("Account disconnected during discovery");
      await expect(searchDiscovery({ by: "interest", value: "software.rust" })).rejects.toThrow("Sign in");
      expect(identity()).toBeNull();
      expect(conversations()).toEqual([]);
      expect(rooms()).toEqual([]);
      await expect(
        connectDev(relayUrl, presence.url.origin, { ...deviceStorage, unlockKey: randomBytes(32) }),
      ).rejects.toThrow("Cannot unlock");
      expect(identity()).toBeNull();
      await disconnectDev();
      const restarted = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          import { connectDev, disconnectDev } from ${JSON.stringify(join(import.meta.dir, "dev-client.ts"))};
          import { conversations, identity } from ${JSON.stringify(join(import.meta.dir, "state.ts"))};
          const input = await Bun.stdin.json();
          await connectDev(input.relay, input.presence, {
            storagePath: input.storagePath, unlockKey: new Uint8Array(input.unlockKey),
          });
          process.stdout.write(JSON.stringify({ identity: identity()?.publicKeyHex, conversations: conversations() }));
          await disconnectDev();
        `,
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 10_000, env: { ...process.env, ...changes } },
      );
      restarted.stdin.write(
        JSON.stringify({
          relay: relayUrl,
          presence: presence.url.origin,
          storagePath: deviceStorage.storagePath,
          unlockKey: Array.from(deviceStorage.unlockKey),
        }),
      );
      restarted.stdin.end();
      const [output, errors, exit] = await Promise.all([
        new Response(restarted.stdout).text(),
        new Response(restarted.stderr).text(),
        restarted.exited,
      ]);
      if (exit !== 0) throw new Error(`Restarted reference client failed: ${errors}`);
      const recoveredProcess = JSON.parse(output);
      expect(recoveredProcess.identity).toBe(session.identity);
      expect(recoveredProcess.conversations[0].messages).toHaveLength(3);
      expect(recoveredProcess.conversations[0].messages[2]).toMatchObject({ queued: true, delivered: false });
      await connectDev(relayUrl, presence.url.origin, deviceStorage);
      expect(identity()?.publicKeyHex).toBe(session.identity);
      expect(rooms().find((room) => room.id === general.id)?.messages).toHaveLength(2);
      const recovered = conversations().find((conversation) => conversation.peerHex === bob!.identityHex)!.messages;
      expect(recovered.map((message) => message.text)).toEqual([
        "Private reference-client message 9137",
        "Private reply 6842",
        "Queued across sender restart 5279",
      ]);
      expect(recovered[0]).toMatchObject({ delivered: true, own: true });
      expect(recovered[1]).toMatchObject({ delivered: true, own: false });
      expect(recovered[2]).toMatchObject({ delivered: false, queued: true });
      await bob.connect();
      await until(() => inbound.includes("Queued across sender restart 5279"));
      await until(() =>
        conversations().some((conversation) =>
          conversation.messages.some(
            (message) => message.text === "Queued across sender restart 5279" && message.delivered,
          ),
        ),
      );
      expect(inbound.filter((text) => text === "Queued across sender restart 5279")).toHaveLength(1);
      const database = readFileSync(join(deviceStorage.storagePath, "device.db"));
      expect(database.includes(Buffer.from("Private reference-client message"))).toBe(false);
      expect(database.includes(Buffer.from("Private reply"))).toBe(false);
      expect(database.includes(Buffer.from("Queued across sender restart"))).toBe(false);
      disconnectDev();
      setSystemTime(new Date(Date.now() + 12 * 3_600_000));
      await connectDev(relayUrl, presence.url.origin, deviceStorage);
      expect(identity()?.publicKeyHex).toBe(session.identity);
      expect(conversations().flatMap((conversation) => conversation.messages)).toHaveLength(3);
      expect((await sendDevRoomMessage(general.id, "After device certificate expiry")).delivered).toBe(true);
      session.disconnect();
      session = await RoomSession.connect(chain, wallet);
      await session.revokeCredential("ssh", credential.id);
      const refused = await sendDevRoomMessage(general.id, "Revoked key cannot post");
      expect(refused.delivered).toBe(false);
      expect(refused.error).toContain("revoked");
      await chain.sync();
      expect(chain.messages("general")).toHaveLength(3);
      disconnectDev();
      await expect(connectDev(relayUrl, presence.url.origin, deviceStorage)).rejects.toThrow("revoked");
      expect(connStatus()).toBe("disconnected");
    } finally {
      release.resolve();
      releaseSearch.resolve();
      disconnectDev();
      setSystemTime();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await bob?.disconnect();
      peerSession?.disconnect();
      session.disconnect();
      await relay.stop(true);
      await presence.stop(true);
      await discovery.stop(true);
      await server.stop(true);
      await node.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
