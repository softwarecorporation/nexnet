import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { cryptoProvider, generateKeyPair, generateSigningKeyPair, randomBytes, sign } from "@nexnet/crypto";
import { cdeDecode, cdeEncode, fromHex, signIdentityAuthJson, toHex, verifyIdentityAuthJson } from "@nexnet/protocol";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { NexnetChain, chainFromEnv } from "@nexnet/chain";
import { ChainNode, Inauguration } from "@nexnet/chain/node";
import { RoomSession, type RootSigner } from "@nexnet/rooms";
import { DOMAIN_GROUP_ID } from "@nexnet/types";
import {
  NexnetClient,
  DiscoveryClient,
  addMember,
  createGroup,
  createPersistentClient,
  listGroupMembers,
  openPersistentClient,
  reauthorizePersistentClient,
  onDirectMessage,
  onGroupMessage,
  publishLocalPrekeys,
  publishMlsKeyPackage,
  sendDirectMessage,
  sendGroupMessage,
  unpublishBundle,
  type PersistentClientConfig,
} from "../index.js";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
const relayModule = "../../../relay-standalone/src/index.ts";
const presenceModule = "../../../../workers/presence/src/index.ts";
const discoveryModule = "../../../../workers/discovery/src/index.ts";

test("incomplete chain configuration cannot silently enable development identities", () => {
  expect(chainFromEnv({})).toBeNull();
  expect(() => chainFromEnv({ NEXNET_CHAIN_ENDPOINT: "http://localhost:8798" })).toThrow("both");
  expect(() => chainFromEnv({ NEXNET_CHAIN_GENESIS: "{}" })).toThrow("both");
});

describe.skipIf(!binary)("chain-authorized encrypted messaging", () => {
  test("native and external-wallet accounts authenticate, exchange encrypted DMs and receipts, then reject revoked credentials", async () => {
    const root = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../../chain-tests");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "messaging-"));
    const node = await ChainNode.open({
      database: ":memory:",
      network: "messaging-integration",
      owner: null,
      validatorSecret: generateSigningKeyPair().secretKey,
      inauguration: new Inauguration(binary!, dir),
    });
    const chainServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => node.fetch(req) });
    const chainConfig = { url: chainServer.url.origin, genesis: node.genesis };
    const env = { NEXNET_CHAIN_ENDPOINT: chainConfig.url, NEXNET_CHAIN_GENESIS: JSON.stringify(node.genesis) };
    const authority = new NexnetChain(chainConfig);
    const { createRelay } = await import(relayModule);
    const { default: presenceWorker, PresenceTracker } = await import(presenceModule);
    const { default: discoveryWorker, DiscoveryIndex } = await import(discoveryModule);
    const relay = createRelay({ verifyAuth: authority.verifyIdentityAuthJson.bind(authority) }).listen({
      port: 0,
      hostname: "127.0.0.1",
    });
    const publicStore = new Map<string, unknown>();
    const state = {
      storage: {
        get: async (key: string) => publicStore.get(key),
        put: async (key: string, value: unknown) => void publicStore.set(key, value),
        delete: async (key: string) => publicStore.delete(key),
        list: async () => publicStore,
      },
      acceptWebSocket() {},
    };
    const tracker = new PresenceTracker(state, env);
    const discoveryConfig = {
      ...env,
      RELAY_SERVICE: {
        fetch: (request: Request) => fetch(`http://127.0.0.1:${relay.server.port}${new URL(request.url).pathname}`),
      },
    };
    let discovery = new DiscoveryIndex(state, discoveryConfig);
    const discoveryServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        discoveryWorker.fetch(request, {
          ...discoveryConfig,
          DISCOVERY: {
            idFromName: () => "global",
            get: () => ({
              fetch: (input: RequestInfo, init?: RequestInit) => discovery.fetch(new Request(input, init)),
            }),
          },
        }),
    });
    const presenceEnv = {
      ...env,
      PRESENCE: {
        idFromName: () => "global",
        get: () => ({ fetch: (input: RequestInfo, init?: RequestInit) => tracker.fetch(new Request(input, init)) }),
      },
    };
    const presence = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => presenceWorker.fetch(req, presenceEnv),
    });
    const clients: NexnetClient[] = [];
    const configs: PersistentClientConfig[] = [];
    const sessions: RoomSession[] = [];
    const native = generateSigningKeyPair();
    const external = privateKeyToAccount(generatePrivateKey());
    const wallets: RootSigner[] = [
      {
        account: { kind: "ed25519", publicKey: toHex(native.publicKey) },
        sign: async (message) => toHex(sign(native.secretKey, new TextEncoder().encode(message))),
      },
      {
        account: { kind: "ethereum", address: external.address },
        sign: async (message) => (await external.signMessage({ message })).slice(2),
      },
    ];
    try {
      for (const [i, wallet] of wallets.entries()) {
        const chain = new NexnetChain(chainConfig);
        const session = await RoomSession.connect(chain, wallet);
        sessions.push(session);
        const keys = generateSigningKeyPair();
        const device = randomBytes(32);
        const now = Date.now();
        await session.certifyDevice({
          deviceId: toHex(device),
          publicKey: toHex(keys.publicKey),
          encryptionPublicKey: toHex(generateKeyPair().publicKey),
          issuedAt: now,
          expiresAt: now + 3_600_000,
          capabilities: 1,
        });
        const identity = fromHex(session.identity);
        const certificate = await chain.resolveDeviceCertificate(identity, device);
        if (!certificate) throw new Error("Certified device missing from chain");
        let recordRenewal = false;
        const config: PersistentClientConfig = {
          crypto: cryptoProvider,
          codec: { encode: cdeEncode, decode: cdeDecode },
          relayUrl: `http://127.0.0.1:${relay.server.port}`,
          presenceUrl: presence.url.origin,
          storagePath: join(dir, `client-${i}`),
          unlockKey: randomBytes(32),
          identityChain: chain,
          renewDeviceCertificate:
            i === 1
              ? async (previous, issuedAt) => {
                  const renewed = { ...previous, issuedAt, expiresAt: issuedAt + 11 * 3_600_000 };
                  if (!recordRenewal) return renewed;
                  await session.certifyDevice({
                    deviceId: toHex(device),
                    publicKey: toHex(keys.publicKey),
                    encryptionPublicKey: toHex(previous.deviceEncryptionPublicKey),
                    issuedAt,
                    expiresAt: renewed.expiresAt,
                    capabilities: previous.capabilities,
                  });
                  const recorded = await chain.resolveDeviceCertificate(identity, device);
                  if (!recorded) throw new Error("Renewed certificate missing from chain");
                  return recorded;
                }
              : undefined,
        };
        configs.push(config);
        const client = createPersistentClient(config, {
          identityId: identity,
          deviceId: device,
          chainId: chain.id,
          deviceSigningSecretKey: keys.secretKey,
          deviceSigningPublicKey: keys.publicKey,
          deviceCertificate: certificate,
        });
        clients.push(client);
        const groupName = "Private group name stays off-chain: 3197";
        await expect(createGroup(client, groupName, [])).rejects.toThrow("register this group's creator");
        if (i === 0) {
          const group = cryptoProvider.deriveId(DOMAIN_GROUP_ID, new TextEncoder().encode(groupName));
          await session.registerGroup(toHex(group));
          expect(await createGroup(client, groupName, [])).toEqual(group);
        }
        if (i === 1) {
          await expect(client.ensureDeviceCertificate()).rejects.toThrow("not authorized by the pinned chain");
          expect(client.deviceCertificate).toEqual(certificate);
          recordRenewal = true;
        }
        await client.connect();
        if (i === 1) expect(client.deviceCertificate!.expiresAt).toBeGreaterThan(certificate.expiresAt);
        await publishLocalPrekeys(client);
      }
      const [alice] = clients;
      let bob = clients[1];
      if (!alice || !bob) throw new Error("Missing integration peers");
      const group = cryptoProvider.deriveId(
        DOMAIN_GROUP_ID,
        new TextEncoder().encode("Private group name stays off-chain: 3197"),
      );
      await publishMlsKeyPackage(bob);
      await addMember(alice, group, bob.identityId);
      const groupMessages: string[] = [];
      onGroupMessage(bob, group, ({ text }) => groupMessages.push(text));
      const privateGroupText = "Private group content stays off-chain: 6291";
      await sendGroupMessage(alice, group, privateGroupText);
      expect(groupMessages).toEqual([privateGroupText]);
      const privateText = "Private content stays off-chain: 7183";
      const received = Promise.withResolvers<string>();
      const delivered = Promise.withResolvers<void>();
      let relayEnvelope = "";
      bob.on("dm", (message) => {
        relayEnvelope = JSON.stringify(message);
      });
      onDirectMessage(bob, (_envelope, payload) => received.resolve(payload.text));
      alice.on("verified_delivery_receipt", () => delivered.resolve());
      unpublishBundle(bob.identityId);
      await sendDirectMessage(alice, bob.identityId, privateText);
      expect(await received.promise).toBe(privateText);
      await delivered.promise;
      expect(alice.outboundQueue().pending()).toEqual([]);
      expect(relayEnvelope).not.toContain(privateText);
      expect(JSON.stringify([...publicStore])).not.toContain(privateText);
      const history = await (await fetch(`${chainConfig.url}/v1/chain/blocks`)).text();
      expect(history).not.toContain(privateText);
      expect(history).not.toContain(privateGroupText);
      expect(history).not.toContain("Private group name stays off-chain: 3197");
      expect((await fetch(`http://127.0.0.1:${relay.server.port}/health`).then((r) => r.json())).clients).toBe(2);

      const bobConfig = configs[1];
      if (!bobConfig) throw new Error("Missing recovered peer configuration");
      const identityBefore = bob.identityHex;
      await bob.close();
      expect(() => openPersistentClient({ ...bobConfig, identityChain: undefined })).toThrow("pinned chain");
      let rejectWrite = false;
      await expect(
        reauthorizePersistentClient(
          {
            ...bobConfig,
            codec: {
              decode: cdeDecode,
              encode(value) {
                if (rejectWrite) throw new Error("Injected local certificate write failure");
                return cdeEncode(value);
              },
            },
          },
          bob.identityId,
          async (previous, issuedAt) => {
            const renewed = await bobConfig.renewDeviceCertificate!(previous, issuedAt);
            rejectWrite = true;
            return renewed;
          },
        ),
      ).rejects.toThrow("Injected local certificate write failure");
      bob = await reauthorizePersistentClient(bobConfig, bob.identityId, bobConfig.renewDeviceCertificate!);
      clients[1] = bob;
      expect(bob.identityHex).toBe(identityBefore);
      expect(bob.rootPublicKey).toBeUndefined();
      expect(bob.persistentState!.inbox().map((message) => message.payload.text)).toEqual([privateText]);
      await bob.connect();
      expect(listGroupMembers(bob, group).map(toHex).sort()).toEqual([alice.identityHex, bob.identityHex].sort());
      const recoveredGroupMessages: string[] = [];
      onGroupMessage(bob, group, ({ text }) => recoveredGroupMessages.push(text));
      await sendGroupMessage(alice, group, "Group message after encrypted device recovery");
      expect(recoveredGroupMessages).toEqual(["Group message after encrypted device recovery"]);
      const reply = Promise.withResolvers<string>();
      const replyDelivered = Promise.withResolvers<void>();
      onDirectMessage(alice, (_envelope, payload) => reply.resolve(payload.text));
      bob.on("verified_delivery_receipt", () => replyDelivered.resolve());
      await sendDirectMessage(bob, alice.identityId, "Reply after encrypted device recovery");
      expect(await reply.promise).toBe("Reply after encrypted device recovery");
      await replyDelivered.promise;
      expect(bob.outboundQueue().pending()).toEqual([]);

      const historicalCertificate = bob.deviceCertificate!;
      const queuedAt = Date.now();
      const renewed = await bobConfig.renewDeviceCertificate!(historicalCertificate, Date.now());
      bob.setDeviceCredentials(renewed, bob.deviceSigningSecretKey!, bob.deviceSigningPublicKey!);
      expect(await authority.resolveMessageCertificate(historicalCertificate, queuedAt)).toEqual(historicalCertificate);
      expect(
        await authority.resolveMessageCertificate({ ...historicalCertificate, capabilities: 2 }, queuedAt),
      ).toBeNull();
      expect(
        await authority.resolveMessageCertificate(historicalCertificate, historicalCertificate.issuedAt - 1),
      ).toBeNull();
      expect(await authority.resolveMessageCertificate(historicalCertificate, Date.now() + 60_000)).toBeNull();

      const body = signIdentityAuthJson(bob.identitySigner(), "discovery.profile.upsert", bob.identityId, {
        identityId: bob.identityHex,
        issuedAt: Date.now(),
        username: "not_my_chain_name",
        interests: ["software.rust"],
        languages: ["en"],
      });
      const profileResponse = await discovery.fetch(
        new Request("https://discovery/do/profile/upsert", { method: "POST", body: JSON.stringify(body) }),
      );
      expect(profileResponse.status).toBe(200);
      expect((await profileResponse.json()).profile.username).toBeNull();
      expect(verifyIdentityAuthJson(body, "discovery.profile.upsert", bob.identityHex)).toBeNull();
      expect(await authority.verifyIdentityAuthJson(body, "discovery.profile.upsert", bob.identityHex)).not.toBeNull();
      expect(
        await authority.verifyIdentityAuthJson(
          { ...body, username: "tampered" },
          "discovery.profile.upsert",
          bob.identityHex,
        ),
      ).toBeNull();

      const aliceDiscovery = new DiscoveryClient(alice, { url: discoveryServer.url.origin });
      const bobDiscovery = new DiscoveryClient(bob, { url: discoveryServer.url.origin });
      const secondAliceView = new DiscoveryClient(alice, { url: discoveryServer.url.origin });
      const bio = "👨‍👩‍👧‍👦e\u0301".repeat(81);
      const profile = await aliceDiscovery.publishProfile({ bio, interests: ["software.rust"], languages: ["en"] });
      expect(profile.username).toBeNull();
      expect(profile.bio).toBe("👨‍👩‍👧‍👦e\u0301".repeat(80));
      expect(profile.online).toBe(true);
      const alteredDirectory = new DiscoveryClient(bob, {
        url: discoveryServer.url.origin,
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          const value = await response.json();
          if (new URL(String(input)).pathname.endsWith(`/profile/${alice.identityHex}`))
            value.username = "not_a_chain_name";
          if (Array.isArray(value.groups))
            value.groups.push({
              groupId: toHex(group),
              creator: bob.identityHex,
              name: "Unverified owner",
              discoverable: true,
              createdAt: Date.now(),
            });
          return Response.json(value, { status: response.status });
        },
      });
      expect((await alteredDirectory.profile(alice.identityHex))?.username).toBeNull();
      await Promise.all([
        aliceDiscovery.publishProfile({ bio: "First view", interests: ["software.rust"], languages: ["en"] }),
        secondAliceView.publishProfile({ bio: "Second view", interests: ["software.rust"], languages: ["en"] }),
      ]);
      expect((await bobDiscovery.profile(alice.identityHex))?.bio).toBe("Second view");
      expect(await bobDiscovery.profile("ef".repeat(32))).toBeNull();
      expect((await bobDiscovery.searchByInterest("SOFTWARE.RUST")).map((p) => p.identityId).sort()).toEqual(
        [alice.identityHex, bob.identityHex].sort(),
      );
      expect((await bobDiscovery.searchByLanguage("EN")).map((p) => p.identityId).sort()).toEqual(
        [alice.identityHex, bob.identityHex].sort(),
      );
      expect((await bobDiscovery.randomMatch({ interests: ["software.rust"], languages: ["en"] }))?.identityId).toBe(
        alice.identityHex,
      );
      expect(
        await bobDiscovery.randomMatch({
          interests: ["software.rust"],
          languages: ["en"],
          exclude: [alice.identityHex],
        }),
      ).toBeNull();
      await bobDiscovery.block(alice.identityHex);
      expect(await bobDiscovery.randomMatch({ interests: ["software.rust"], languages: ["en"] })).toBeNull();
      expect(await aliceDiscovery.randomMatch({ interests: ["software.rust"], languages: ["en"] })).toBeNull();
      await bobDiscovery.randomMatch({ interests: ["software.rust"], languages: ["en"] });
      await bobDiscovery.randomMatch({ interests: ["software.rust"], languages: ["en"] });
      await expect(bobDiscovery.randomMatch({ interests: ["software.rust"], languages: ["en"] })).rejects.toMatchObject(
        { status: 429 },
      );

      expect(await aliceDiscovery.groups()).toEqual([]);
      await expect(
        bobDiscovery.publishGroup({ groupId: toHex(group), name: "Forged listing", discoverable: true }),
      ).rejects.toThrow("chain-recorded creator");
      await aliceDiscovery.publishGroup({ groupId: toHex(group), name: "Opt-in public group", discoverable: true });
      const [listing] = await bobDiscovery.groups();
      expect(listing).toMatchObject({ groupId: toHex(group), creator: alice.identityHex, name: "Opt-in public group" });
      expect(await alteredDirectory.groups()).toEqual([listing!]);
      discovery = new DiscoveryIndex(state, discoveryConfig);
      expect(await bobDiscovery.groups()).toEqual([listing!]);
      expect((await bobDiscovery.profile(alice.identityHex))?.bio).toBe("Second view");
      await aliceDiscovery.publishGroup({ groupId: toHex(group), name: "Updated public group", discoverable: true });
      expect((await bobDiscovery.groups())[0]).toEqual({ ...listing!, name: "Updated public group" });
      const forgedListing = signIdentityAuthJson(bob.identitySigner(), "discovery.group.publish", bob.identityId, {
        identityId: bob.identityHex,
        issuedAt: Date.now() + 10_000,
        groupId: toHex(group),
        name: "Forged server-side listing",
        discoverable: true,
      });
      const forgedRequest = () =>
        fetch(`${discoveryServer.url.origin}/discovery/groups`, {
          method: "POST",
          body: JSON.stringify(forgedListing),
        });
      expect((await forgedRequest()).status).toBe(403);
      expect((await forgedRequest()).status).toBe(409);
      expect((await aliceDiscovery.groups())[0]?.name).toBe("Updated public group");
      await aliceDiscovery.publishGroup({ groupId: toHex(group), name: "Updated public group", discoverable: false });
      expect(await aliceDiscovery.groups()).toEqual([]);
      expect(await aliceDiscovery.removeProfile()).toBe(true);
      expect(await aliceDiscovery.removeProfile()).toBe(false);
      expect(await aliceDiscovery.profile(alice.identityHex)).toBeNull();

      await sessions[1]!.revokeDevice(toHex(bob.deviceSigningPublicKey!));
      await expect(bobDiscovery.publishProfile({ bio: "Revoked", interests: [], languages: [] })).rejects.toMatchObject(
        { status: 401 },
      );
      expect(await authority.resolveMessageCertificate(historicalCertificate, queuedAt)).toBeNull();
      expect(await authority.verifyIdentityAuthJson(body, "discovery.profile.upsert", bob.identityHex)).toBeNull();
      await expect(sendDirectMessage(bob, alice.identityId, "revoked sender")).rejects.toThrow(
        "Invalid device certificate",
      );
      await bob.disconnect();
      await expect(bob.connect()).rejects.toThrow("prekey publish failed: 401");
      await bob.close();
      await bobConfig.identityChain!.sync();
      expect(() => openPersistentClient(bobConfig)).toThrow("pinned chain");
    } finally {
      for (const client of clients) await client.close();
      for (const session of sessions) session.disconnect();
      await relay.stop();
      await presence.stop(true);
      await discoveryServer.stop(true);
      await chainServer.stop(true);
      await node.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
