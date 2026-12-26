import assert from "node:assert/strict";
import { join } from "node:path";
import { z } from "zod";
import { cryptoProvider, generateKeyPair, generateSigningKeyPair, randomBytes, sign } from "@nexnet/crypto";
import { cdeDecode, cdeEncode, identityIdFromWallet, issueDeviceCert, toHex } from "@nexnet/protocol";
import { chainFromEnv } from "@nexnet/chain";
import { RoomSession } from "@nexnet/rooms";
import { createTorNetwork } from "../../tor-network.js";
import { NexnetClient } from "../../client.js";
import { DiscoveryClient } from "../../discovery.js";
import { publishLocalPrekeys } from "../../prekey-network.js";
import { unpublishBundle } from "../../prekeys.js";
import { onDirectMessage, sendDirectMessage } from "../../dm.js";
import { PeerManager } from "../../webrtc.js";
import { sendAttachment } from "../../attachments.js";

const config = z
  .object({
    proxy: z.string(),
    unavailableProxy: z.string(),
    services: z.string(),
    relay: z.string(),
    directProbe: z.string(),
    storage: z.string(),
  })
  .parse(JSON.parse(process.env.NEXNET_PRIVATE_TEST!));

async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Private peer did not reach the expected state");
    await Bun.sleep(10);
  }
}

const network = createTorNetwork(config.proxy);
const otherNetwork = createTorNetwork(config.proxy);
const clients: NexnetClient[] = [];
async function peer(name: string, path = network) {
  const root = generateSigningKeyPair();
  const device = generateSigningKeyPair();
  const identityId = identityIdFromWallet(root.publicKey);
  const deviceId = randomBytes(32);
  const now = Date.now();
  const client = new NexnetClient({
    identityId,
    deviceId,
    crypto: cryptoProvider,
    codec: { encode: cdeEncode, decode: cdeDecode },
    relayUrl: config.relay,
    presenceUrl: config.services,
    network: path,
    storagePath: join(config.storage, name),
    signingSecretKey: root.secretKey,
    rootPublicKey: root.publicKey,
    deviceSigningSecretKey: device.secretKey,
    deviceSigningPublicKey: device.publicKey,
    deviceCertificate: issueDeviceCert(
      root.secretKey,
      device.publicKey,
      generateKeyPair().publicKey,
      deviceId,
      identityId,
      now,
      now + 3600_000,
      1,
    ),
    maxReconnectAttempts: 1,
  });
  clients.push(client);
  await client.connect();
  await publishLocalPrekeys(client);
  return client;
}

try {
  assert.equal(await network.fetch(`${config.services}/health`).then((r) => r.text()), "healthy");
  await assert.rejects(async () => network.fetch(`${config.services}/redirect`));
  await assert.rejects(async () => network.fetch(config.services.replace("nexnet-test.invalid", "wrong-cert.invalid")));
  for (const endpoint of ["http://localhost", "file:///etc/hosts", "https://user:pass@nexnet-test.invalid/"])
    await assert.rejects(async () => network.fetch(endpoint));
  assert.throws(() => network.webSocket("ws://localhost"));
  assert.throws(() => network.webSocket(config.relay), /NO_PROXY/);
  delete process.env.NO_PROXY;
  assert.throws(() => network.webSocket(config.relay), /NO_PROXY/);
  delete process.env.no_proxy;

  const chain = chainFromEnv(
    {
      NEXNET_CHAIN_ENDPOINT: process.env.NEXNET_CHAIN_ENDPOINT,
      NEXNET_CHAIN_GENESIS: process.env.NEXNET_CHAIN_GENESIS,
    },
    network.fetch,
  );
  if (chain) {
    const key = generateSigningKeyPair();
    const session = await RoomSession.connect(chain, {
      account: { kind: "ed25519", publicKey: toHex(key.publicKey) },
      sign: async (message) => toHex(sign(key.secretKey, new TextEncoder().encode(message))),
    });
    try {
      await session.post("private-transport", "Public chain post through the configured proxy");
      assert.equal(chain.messages("private-transport").at(-1)?.identity, session.identity);
      assert.equal(chain.messages("private-transport").at(-1)?.text, "Public chain post through the configured proxy");
    } finally {
      session.disconnect();
    }
  }

  const alice = await peer("alice");
  const bob = await peer("bob", otherNetwork);
  const directory = new DiscoveryClient(alice, { url: config.services });
  await directory.publishProfile({
    username: "alice",
    bio: "Explicitly public test profile",
    interests: ["rust"],
    languages: ["en"],
  });
  assert.equal((await directory.searchByInterest("rust"))[0]?.identityId, alice.identityHex);
  await directory.removeProfile();
  assert.equal((await directory.searchByInterest("rust")).length, 0);
  assert.throws(() => new DiscoveryClient(alice, { url: config.services, fetch: globalThis.fetch }));
  await assert.rejects(() => publishLocalPrekeys(alice, 1, globalThis.fetch));
  assert.throws(
    () =>
      new PeerManager({
        client: alice,
        createPeerConnection() {
          throw new Error("Must never create ICE candidates");
        },
      }),
    /disabled/,
  );
  await assert.rejects(
    () => sendAttachment(alice, bob.identityId, new Uint8Array([1]), "private.txt", "text/plain"),
    /direct connection/,
  );

  const received: string[] = [];
  onDirectMessage(bob, (_event, payload) => received.push(payload.text!));
  const outgoing = await sendDirectMessage(alice, bob.identityId, "Encrypted over the private connection");
  await until(() => received.length === 1 && alice.outboundQueue().pending().length === 0);
  assert.deepEqual(received, ["Encrypted over the private connection"]);
  assert.equal(outgoing.length, 32);
  await bob.disconnect();
  await bob.connect();
  await sendDirectMessage(alice, bob.identityId, "After reconnect");
  await until(() => received.length === 2 && alice.outboundQueue().pending().length === 0);
  assert.deepEqual(received, ["Encrypted over the private connection", "After reconnect"]);

  // A fresh identity forces both the recipient lookup and replacement-prekey publication.
  const carol = await peer("carol");
  unpublishBundle(carol.identityId);
  onDirectMessage(carol, (_event, payload) => received.push(payload.text!));
  await sendDirectMessage(alice, carol.identityId, "Fresh prekey lookup");
  await until(() => received.length === 3 && alice.outboundQueue().pending().length === 0);

  const unavailable = createTorNetwork(config.unavailableProxy);
  await assert.rejects(() => unavailable.fetch(config.directProbe, { signal: AbortSignal.timeout(2000) }));
  await assert.rejects(async () => {
    const ws = unavailable.webSocket(config.directProbe.replace("https:", "wss:"));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Unavailable proxy timed out")), 2000);
        ws.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("Proxy unavailable"));
        };
      });
    } finally {
      ws.close();
    }
  });
  process.stdout.write(JSON.stringify({ ok: true, chain: chain !== null, received }) + "\n");
} finally {
  for (const client of clients) await client.close();
}
