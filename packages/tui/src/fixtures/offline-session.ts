/** Real app, client, CBOR, SQLite transactions and locks. The process-local
 * adapters use only synthetic rows, without signing, encryption or network I/O. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { jest, mock } from "bun:test";
import { DM_X3DH_QUEUE_FORMAT, type CryptoProvider, type DeviceCertificate } from "@nexnet/types";
import type { NexnetClient } from "@nexnet/client";
import type { NexnetChain } from "@nexnet/chain";
import * as ui from "../state";

const [step, directory] = process.argv.slice(2);
const first = "11".repeat(32),
  second = "22".repeat(32),
  peer = "33".repeat(32);
let owner = first;
let forbiddenCalls = 0;
function forbidden(): never {
  forbiddenCalls++;
  throw new Error("Unexpected external or cryptographic operation");
}
const empty = () => new Uint8Array();
const inertPair = () => ({ publicKey: empty(), secretKey: empty() });
const row: CryptoProvider["encrypt"] = (_, __, ___, value) => value;
const primitives = await import("@nexnet/crypto");
let sequence = 0;
const cryptoProvider: CryptoProvider = {
  deriveId: primitives.deriveId,
  encrypt: row,
  decrypt: row,
  randomBytes: (size) => new Uint8Array(size).fill(++sequence),
  generateSigningKeyPair: inertPair,
  sign: forbidden,
  verify: forbidden,
  hkdf: forbidden,
};
mock.module("@nexnet/crypto", () => ({
  ...cryptoProvider,
  cryptoProvider,
  publicKeyFromSecret: empty,
  generateKeyPair: inertPair,
  getSharedSecret: forbidden,
}));
mock.module("../../../client/src/x3dh.ts", () => ({
  createLocalPrekeys: () => ({}),
  exportBundle: () => ({}),
  x3dhInitiate: forbidden,
  x3dhRespond: forbidden,
  verifyBundle: forbidden,
}));
mock.module("@nexnet/agent/node-chain", () => ({
  nativeChainCredential: () => ({
    identity: owner,
    authorization: { kind: "ssh", credentialId: "fixture", sign: forbidden },
  }),
}));

const { fromHex, toHex } = await import("@nexnet/protocol");
const authority = new Map<string, DeviceCertificate>();
let revoked = false,
  outage = false;
let lookup: Promise<void> | undefined, refresh: Promise<void> | undefined;
let duringAuthorization: ((device: string) => Promise<void>) | undefined;
let revokeOnLookup = false;
const chain = {
  id: "fixture",
  async certifyDeviceWithCredential({ identity, device }: Parameters<NexnetChain["certifyDeviceWithCredential"]>[0]) {
    if (revoked && identity === first) throw new Error("Credential revoked");
    await duringAuthorization?.(device.deviceId);
    const certificate = {
      accountId: fromHex(identity),
      deviceId: fromHex(device.deviceId),
      deviceSigningPublicKey: empty(),
      deviceEncryptionPublicKey: empty(),
      issuedAt: device.issuedAt,
      expiresAt: device.expiresAt,
      capabilities: device.capabilities,
      rootSignature: empty(),
    };
    authority.set(`${identity}:${device.deviceId}`, certificate);
    return certificate;
  },
  deviceCertificate(identity: Uint8Array, device: Uint8Array) {
    if (revoked && toHex(identity) === first) return null;
    return authority.get(`${toHex(identity)}:${toHex(device)}`) ?? null;
  },
  async resolveDeviceCertificate(identity: Uint8Array, device: Uint8Array) {
    if (revokeOnLookup) revoked = true;
    const certificate = this.deviceCertificate(identity, device);
    const pending = lookup;
    lookup = undefined;
    await pending;
    return certificate;
  },
  credentials: (identity: string) => (revoked && identity === first ? [] : [{ kind: "ssh", id: "fixture" }]),
  async sync() {
    if (outage) throw new Error("temporary outage");
    await refresh;
  },
  messages: (room: string) => [
    { id: room, identity: room === "general" ? first : second, text: `public ${room}`, at: 1 },
  ],
  submit: forbidden,
};
mock.module("@nexnet/chain", () => ({
  chainFromEnv: () => chain,
  NexnetChain: forbidden,
  identityOf: forbidden,
  signingMessage: forbidden,
  transactionId: forbidden,
}));

let rejectHandshake = false;
const frames: unknown[] = [];
let dropRelay: () => void = forbidden;
class Relay {
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  constructor() {
    dropRelay = () => this.close();
    queueMicrotask(() => (rejectHandshake ? this.close(4401) : this.onmessage?.({ data: '{"type":"authenticated"}' })));
  }
  close(code = 1006) {
    this.onclose?.({ code });
  }
  send(data: string) {
    frames.push(JSON.parse(data));
  }
}
const search = Promise.withResolvers<Response>();
let searchSignal: AbortSignal | undefined;
process.env.NEXNET_DISCOVERY_URL = "https://offline.invalid";
Object.assign(globalThis, {
  WebSocket: Relay,
  fetch(url: string, init: RequestInit) {
    if (url !== "https://offline.invalid/discovery/search/interest" || !init.signal) return forbidden();
    searchSignal = init.signal;
    searchSignal.addEventListener("abort", () => search.reject(new Error("cancelled")), { once: true });
    return search.promise;
  },
});
const sdk = { ...(await import("@nexnet/client")) };
let active!: NexnetClient;
mock.module("@nexnet/client", () => ({
  ...sdk,
  createPersistentClient: (...args: Parameters<typeof sdk.createPersistentClient>) =>
    (active = sdk.createPersistentClient(...args)),
  reauthorizePersistentClient: async (...args: Parameters<typeof sdk.reauthorizePersistentClient>) =>
    (active = await sdk.reauthorizePersistentClient(...args)),
}));
const app = await import("../dev-client");
jest.useFakeTimers();

// Drain promise continuations without advancing retry or refresh timers.
async function tick(ms = 0) {
  jest.advanceTimersByTime(ms);
  await new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

async function open(identity = first, folder = identity) {
  owner = identity;
  await app.connectDev("wss://offline.invalid", "", {
    storagePath: join(directory, folder),
    unlockKey: new Uint8Array(32),
  });
  assert.equal(ui.identity()?.publicKeyHex, identity);
  assert.equal(ui.connStatus(), "connected");
  assert.deepEqual(
    ui.rooms().map((r) => [r.name, r.messages.map((m) => [m.text, m.own])]),
    [
      ["#general", [["public general", identity === first]]],
      ["#dev", [["public dev", identity === second]]],
    ],
  );
}

function seed(label: "A" | "B") {
  const state = active.persistentState!;
  const messageId = fromHex("44".repeat(32));
  const recipientIdentityId = fromHex(peer);
  state.store.transaction(() => {
    state.write("inbox:55", {
      envelope: { senderIdentityId: recipientIdentityId, messageId: fromHex("55"), createdAt: 1 },
      payload: { contentType: "text", text: `inbound ${label}` },
    });
    state.enqueue({
      messageId,
      recipientIdentityId,
      deliveryState: "pending",
      attemptCount: 0,
      createdAt: 2,
      encryptionFormat: DM_X3DH_QUEUE_FORMAT,
      encryptedEnvelope: new Uint8Array([7, 4, owner === first ? 1 : 2]),
    });
    state.write(`tui:outbox:${toHex(messageId)}`, {
      peerHex: peer,
      message: {
        id: "queued",
        text: `outbound ${label}`,
        senderHex: owner,
        senderName: label,
        own: true,
        createdAt: 2,
      },
    });
  });
}

function checkHistory(label: "A" | "B") {
  assert.deepEqual(
    ui
      .conversations()
      .map((c) => [c.peerHex, c.messages.map((m) => [m.text, m.senderHex, m.own, m.delivered, !!m.queued])]),
    [
      [
        peer,
        [
          [`inbound ${label}`, peer, false, true, false],
          [`outbound ${label}`, label === "A" ? first : second, true, false, true],
        ],
      ],
    ],
  );
  assert.deepEqual(
    active
      .outboundQueue()
      .pendingForRecipient(fromHex(peer))
      .map((item) => [...item.encryptedEnvelope]),
    [[7, 4, label === "A" ? 1 : 2]],
  );
}

function takeLock() {
  const lock = new Database(join(directory, first, "device.lock"));
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK");
  } finally {
    lock.close();
  }
}

function checkSignedOut() {
  assert.equal(ui.connStatus(), "disconnected");
  assert.equal(ui.identity(), null);
  assert.deepEqual(ui.conversations(), []);
  assert.deepEqual(ui.rooms(), []);
  assert.equal(ui.activePeer(), null);
  assert.equal(ui.activeRoom(), null);
  assert.equal(ui.onlinePeers().size, 0);
  assert.deepEqual(ui.discoveredUsers(), []);
  assert.equal(ui.screen(), "login");
  assert.throws(() => app.sendDevMessage(peer, "blocked"), /not connected/);
  assert.throws(() => app.sendDevRoomMessage("general", "blocked"), /not connected/);
}

try {
  await open();
  if (step === "seed") {
    seed("A");
    await open(second);
    assert.deepEqual(ui.conversations(), []);
    seed("B");
  } else if (step === "restart") {
    checkHistory("A");
    assert.deepEqual(frames, [{ type: "dm", to: peer, envelope: [7, 4, 1] }]);
    await assert.rejects(open(second, first), /different identity/);
    checkSignedOut();
    await open(second);
    checkHistory("B");
    assert.deepEqual(frames, [
      { type: "dm", to: peer, envelope: [7, 4, 1] },
      { type: "dm", to: peer, envelope: [7, 4, 2] },
    ]);
    await open(first, "replacement");
    assert.deepEqual(ui.conversations(), []);
    assert.deepEqual(active.outboundQueue().pendingForRecipient(fromHex(peer)), []);
    await open();
    checkHistory("A");
    assert.equal(frames.length, 2);
  } else if (step === "cancel-device" || step === "cancel-room") {
    seed("A");
    const storedDevice = active.deviceHex;
    const gate = Promise.withResolvers<void>();
    let blocked = false;
    duringAuthorization = async (device) => {
      if ((device === storedDevice) !== (step === "cancel-device")) return;
      blocked = true;
      await gate.promise;
    };
    const opening = assert.rejects(open(), /aborted|cancelled/i);
    await tick();
    assert.ok(blocked);
    assert.throws(takeLock, /locked/);
    await app.disconnectDev();
    checkSignedOut();
    takeLock();
    assert.deepEqual(frames, []);
    duringAuthorization = undefined;
    await open();
    gate.resolve();
    await opening;
    await tick();
    checkHistory("A");
    assert.equal(ui.connStatus(), "connected");
    assert.equal(ui.connProblem(), null);
    assert.equal(frames.length, 1);
  } else if (step === "revoked-opening") {
    seed("A");
    const storedDevice = active.deviceHex;
    duringAuthorization = async (device) => {
      if (device !== storedDevice) authority.delete(`${first}:${storedDevice}`);
    };
    await assert.rejects(open(), /revoked|expired/i);
    checkSignedOut();
    takeLock();
    assert.deepEqual(frames, []);
  } else if (step === "incomplete") {
    seed("A");
    active.persistentState!.store.delete(`queue:${"44".repeat(32)}`);
    await assert.rejects(open(), /Incomplete device state/);
    checkSignedOut();
    takeLock();
    await assert.rejects(open(), /Incomplete device state/);
  } else {
    seed("A");
    await open();
    checkHistory("A");
    assert.throws(takeLock, /locked/);
    const old = active;
    const oldQueue = old.outboundQueue();
    const general = ui.rooms()[0].id;
    ui.setActivePeer(peer);
    ui.setActiveRoom(general);
    ui.navigate("dm");
    ui.setDiscoveredUsers([
      {
        identityHex: peer,
        username: "fixture",
        bio: "",
        interests: [],
        online: null,
        reputationEvidence: "insufficient",
      },
    ]);
    old.emit("presence", { identityId: peer, status: "online" });
    assert.equal(ui.onlinePeers().size, 1);
    const gate = Promise.withResolvers<void>();
    lookup = gate.promise;
    const sending = app.sendDevMessage(peer, "do not persist");
    const searching = app.searchDiscovery({ by: "interest", value: "fixture" }).catch((error: unknown) => error);
    await tick();
    assert.equal(lookup, undefined);
    assert.equal(searchSignal?.aborted, false);
    assert.equal(ui.conversations()[0].messages.length, 3);
    const sent = frames.length;
    let posting;
    if (step === "logout") {
      refresh = gate.promise;
      posting = app.sendDevRoomMessage(general, "do not publish");
      await tick();
      assert.deepEqual(
        ui.rooms().map((room) => room.messages.map((message) => message.text)),
        [["public general", "do not publish"], ["public dev"]],
      );
      await app.disconnectDev();
    } else if (step === "rejected") {
      dropRelay();
      assert.equal(ui.connStatus(), "reconnecting");
      assert.equal(ui.identity()?.publicKeyHex, first);
      await tick(1000);
      assert.equal(ui.connStatus(), "connected");
      rejectHandshake = true;
      dropRelay();
      await tick(1000);
    } else if (step === "revoked") {
      outage = true;
      await tick(5000);
      assert.match(ui.connProblem() ?? "", /temporary outage/);
      assert.equal(ui.identity()?.publicKeyHex, first);
      outage = false;
      revoked = true;
      await tick(5000);
    } else if (step === "dm") {
      revokeOnLookup = true;
      assert.equal((await app.sendDevMessage(peer, "revoked")).delivered, false);
      revokeOnLookup = false;
    } else {
      assert.equal(step, "post");
      revoked = true;
      const refused = await app.sendDevRoomMessage(general, "revoked");
      assert.match(refused.error ?? "", /revoked/);
    }
    await tick();
    checkSignedOut();
    takeLock();
    assert.throws(() => old.inbox(), /closed/i);
    assert.throws(() => old.outboundQueue(), /closed/i);
    assert.throws(() => oldQueue.pending(), /closed/i);
    assert.throws(() => old.identitySigner(), /closed/i);
    await assert.rejects(old.connect(), /closed/i);
    assert.equal(searchSignal?.aborted, true);
    const error = await searching;
    assert.ok(error instanceof Error && error.message.includes("Account disconnected during discovery"));
    await assert.rejects(app.searchDiscovery({ by: "interest", value: "fixture" }), /Sign in/);
    if (step !== "logout") assert.ok(ui.connProblem());
    if (revoked) {
      await assert.rejects(open(), /revoked/);
      checkSignedOut();
      takeLock();
    }
    rejectHandshake = false;
    await open(second);
    gate.resolve();
    const cancelled = await sending;
    assert.equal(cancelled.delivered, false);
    assert.match(cancelled.error ?? "", /closed|cancelled|disconnected/i);
    if (posting) assert.equal((await posting).delivered, false);
    old.emit("auth_failed", { message: "stale rejection" });
    old.emit("presence", { identityId: peer, status: "online" });
    await tick(30 * 60_000);
    assert.equal(frames.length, sent);
    assert.equal(ui.identity()?.publicKeyHex, second);
    assert.equal(ui.onlinePeers().size, 0);
    assert.deepEqual(ui.conversations(), []);
    assert.equal(ui.rooms()[0].messages.length, 1);
    // A later authorized open must see only previously committed rows.
    revoked = false;
    await open();
    checkHistory("A");
  }
} finally {
  await app.disconnectDev();
  jest.useRealTimers();
}
assert.equal(forbiddenCalls, 0);
process.stdout.write(`completed ${step}\n`);
