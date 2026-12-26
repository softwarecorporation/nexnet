/** Real device proofs, DM encryption, local files, SQLite and terminal. No wallet, chain writes or network. */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { mock, setSystemTime } from "bun:test";
import { cryptoProvider, generateSigningKeyPair, randomBytes, verify } from "@nexnet/crypto";
import { cdeDecode, cdeEncode, fromHex, issueDeviceCert, signDeliveryReceipt, toHex } from "@nexnet/protocol";
import type { DeviceCertificate, MessageEnvelope, MessagePayload } from "@nexnet/types";
import type { NexnetClient } from "@nexnet/client";
import type { NexnetChain } from "@nexnet/chain";
import * as ui from "../state";

const [step, directory] = process.argv.slice(2);
assert.equal(homedir(), directory);
assert.equal(tmpdir(), directory);
const input = await Bun.stdin.bytes();
const unlockKey = step === "source" ? randomBytes(32) : input;
assert.equal(unlockKey.length, 32);
const owner = "11".repeat(32);
const peer = "33".repeat(32);
const other = "44".repeat(32);
const replacement = { storagePath: join(directory, "new"), unlockKey };
const original = { storagePath: join(directory, "old"), unlockKey: randomBytes(32) };
const requestPath = join(directory, ".nexnet-transfer/request.nx");
const archivePath = join(directory, ".nexnet-transfer/history.nx");
const incoming = "private received ☃";
const outgoing = "private sent Δ";
const root = generateSigningKeyPair();
const records = new Map<string, DeviceCertificate>();
const chain = {
  id: "22".repeat(32),
  async certifyDeviceWithCredential({
    identity,
    device,
    sign,
  }: Parameters<NexnetChain["certifyDeviceWithCredential"]>[0]) {
    assert.equal(identity, owner);
    const challenge = "offline fixture device";
    assert.ok(verify(fromHex(device.publicKey), new TextEncoder().encode(challenge), fromHex(await sign(challenge))));
    const cert = issueDeviceCert(
      root.secretKey,
      fromHex(device.publicKey),
      fromHex(device.encryptionPublicKey),
      fromHex(device.deviceId),
      fromHex(identity),
      device.issuedAt,
      device.expiresAt,
      device.capabilities,
    );
    records.set(device.deviceId, cert);
    return cert;
  },
  deviceCertificate(identity: Uint8Array, device: Uint8Array) {
    const cert = records.get(toHex(device));
    return cert && toHex(identity) === toHex(cert.accountId) ? cert : null;
  },
  async resolveDeviceCertificate(identity: Uint8Array, device: Uint8Array) {
    return this.deviceCertificate(identity, device);
  },
  async resolveMessageCertificate(cert: DeviceCertificate) {
    return this.deviceCertificate(cert.accountId, cert.deviceId);
  },
  async sync() {},
  messages: (room: string) => [{ id: room, identity: owner, text: `public ${room}`, at: 1 }],
};
const chainModule = { ...(await import("@nexnet/chain")) };
mock.module("@nexnet/chain", () => ({ ...chainModule, chainFromEnv: () => chain }));
mock.module("@nexnet/agent/node-chain", () => ({
  nativeChainCredential: () => ({ identity: owner, authorization: { kind: "ssh", credentialId: "fixture" } }),
}));
class Relay {
  static current: Relay;
  onmessage?: (event: { data: string }) => void;
  frames: string[] = [];
  constructor() {
    Relay.current = this;
    queueMicrotask(() => this.receive({ type: "authenticated" }));
  }
  send(frame: string) {
    this.frames.push(frame);
  }
  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  close() {}
}
Object.assign(globalThis, { WebSocket: Relay, fetch: () => assert.fail("unexpected network request") });
const app = await import("../dev-client");
const { App } = await import("../app");
const { testRender } = await import("@opentui/solid");
const { receiveHistory, reviewExport } = await import("../history-transfer");
const { sealHistory } = await import("../history-archive");
const { createPersistentClient, openPersistentClient, onDirectMessage, sendDirectMessage } =
  await import("@nexnet/client");
const config = {
  crypto: cryptoProvider,
  codec: { encode: cdeEncode, decode: cdeDecode },
  identityChain: (await import("@nexnet/chain")).chainFromEnv({})!,
  relayUrl: "wss://offline.invalid",
};
const clients: NexnetClient[] = [];
function device(identity: string) {
  const pair = generateSigningKeyPair();
  const identityId = fromHex(identity);
  const deviceId = randomBytes(32);
  const deviceCertificate = issueDeviceCert(
    root.secretKey,
    pair.publicKey,
    randomBytes(32),
    deviceId,
    identityId,
    Date.now() - 1000,
    Date.now() + 3600_000,
    1,
  );
  records.set(toHex(deviceId), deviceCertificate);
  const client = createPersistentClient(
    { ...config, storagePath: join(directory, toHex(deviceId)), unlockKey: randomBytes(32) },
    {
      identityId,
      deviceId,
      deviceCertificate,
      chainId: chain.id,
      deviceSigningPublicKey: pair.publicKey,
      deviceSigningSecretKey: pair.secretKey,
    },
  );
  clients.push(client);
  return client;
}

const view = await testRender(App, {
  width: step === "source" || step === "export" ? 80 : 40,
  height: 24,
  exitOnCtrlC: false,
});
async function key(name: string, expected: string) {
  // The terminal waits for a possible escape sequence before dispatching a lone Esc.
  const pressed = Promise.withResolvers<void>();
  const onKey = () => pressed.resolve();
  view.renderer.keyInput.on("keypress", onKey);
  try {
    view.mockInput.pressKey(name);
    await pressed.promise;
  } finally {
    view.renderer.keyInput.off("keypress", onKey);
  }
  await view.flush();
  const frame = view.captureCharFrame().replace(/\s+/g, " ");
  assert.ok(frame.includes(expected), `${name}: missing ${expected} in ${frame}`);
  return frame;
}

async function open(storage: { storagePath: string; unlockKey: Uint8Array }) {
  await app.connectDev(config.relayUrl, "", storage);
  ui.navigate("chatList");
  await view.flush();
  assert.equal(ui.identity()?.publicKeyHex, owner);
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function deliver(client: NexnetClient, message: string | MessagePayload) {
  const id = await sendDirectMessage(client, fromHex(owner), message);
  const item = client
    .outboundQueue()
    .pendingForRecipient(fromHex(owner))
    .find((row) => toHex(row.messageId) === toHex(id))!;
  Relay.current.receive({ type: "dm", envelope: Array.from(item.encryptedEnvelope) });
  await tick();
  assert.ok(
    ui.conversations().some((c) => c.peerHex === client.identityHex && c.messages.some((m) => m.id === toHex(id))),
  );
}

async function populate() {
  await open(original);
  const correspondent = device(peer);
  await deliver(device(other), "other DM");
  await deliver(correspondent, { contentType: "agent", text: "not a chat message" });
  await deliver(correspondent, incoming);
  const sent = await app.sendDevMessage(peer, outgoing);
  assert.equal(sent.queued, true);
  const packet = JSON.parse(Relay.current.frames.at(-1)!);
  const { messageId } = cdeDecode<MessageEnvelope>(new Uint8Array(packet.envelope));
  onDirectMessage(correspondent, () => {});
  correspondent.emit("dm", packet);
  await tick();
  assert.equal(correspondent.inbox()[0]?.payload.text, outgoing);
  const receipt = signDeliveryReceipt(correspondent.identitySigner(), {
    version: 2,
    senderIdentityId: fromHex(owner),
    recipientIdentityId: correspondent.identityId,
    recipientDeviceId: correspondent.deviceId,
    messageId,
    storedAt: Date.now(),
  });
  Relay.current.receive({ type: "delivery_receipt", receipt });
  await tick();
  assert.equal(ui.conversations()[0].messages.at(-1)?.delivered, true);
  assert.equal((await app.sendDevMessage(peer, "still queued")).queued, true);
  await view.flush();
  return correspondent;
}

function assertRestored() {
  assert.deepEqual(
    ui.conversations().map((c) => c.peerHex),
    [peer],
  );
  assert.deepEqual(
    ui.conversations()[0].messages.map((m) => [m.text, m.senderHex, m.own, m.transferred, m.delivered, m.queued]),
    [
      [incoming, peer, false, true, false, undefined],
      [outgoing, owner, true, true, false, undefined],
    ],
  );
  assert.deepEqual(
    ui.rooms().map((r) => r.messages.map((m) => m.text)),
    [["public general"], ["public dev"]],
  );
  assert.deepEqual(Relay.current.frames, []);
  const db = new Database(join(replacement.storagePath, "device.db"), { readonly: true });
  try {
    const rows = db.query("SELECT name FROM device_state ORDER BY name").values().flat().map(String);
    assert.equal(rows.filter((name) => name.startsWith("tui:history:v1:")).length, 2);
    assert.deepEqual(
      rows.filter((name) => !name.startsWith("tui:history:v1:")),
      ["credentials:v1", "format", "prekeys:v1"],
    );
  } finally {
    db.close();
  }
  for (const text of [incoming, outgoing])
    assert.ok(!readFileSync(join(replacement.storagePath, "device.db")).includes(text));
}

function moveFiles() {
  for (const path of [requestPath, archivePath]) rmSync(path, { force: true });
}

function fingerprint(storage: { storagePath: string }) {
  return Bun.SHA256.hash(readFileSync(join(storage.storagePath, "device.db")), "hex");
}

// Simulate the pinned directory over the test pipe, never by trusting certificates in either file.
function checkpoint(screen: string) {
  const code = /(?:Request|Archive) code ((?:[a-f0-9]{4} ){4}[a-f0-9]{4})/.exec(screen)?.[1];
  assert.ok(code);
  return { code, certificates: [...records.values()].filter((cert) => toHex(cert.accountId) === owner) };
}

function sync(bytes: Uint8Array) {
  // Bun gives stdout as a Buffer. Decode as protocol bytes so CBOR keeps byte-string fields canonical.
  const { code, certificates } = cdeDecode<ReturnType<typeof checkpoint>>(new Uint8Array(bytes));
  assert.ok(
    Buffer.from(cdeEncode({ code, certificates })).equals(bytes),
    "Test pipe changed the encoded device approvals",
  );
  for (const cert of certificates) records.set(toHex(cert.deviceId), cert);
  return code;
}

async function transfer() {
  await open(replacement);
  assert.deepEqual(ui.conversations(), []);
  await key("h", "Transfer DM history");
  assert.ok(!existsSync(requestPath));
  const waiting = await key("r", "Request code");
  const home = join(directory, "source");
  const folder = join(home, ".nexnet-transfer");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  copyFileSync(requestPath, join(folder, "request.nx"));
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-install",
      "--no-env-file",
      "--preload",
      Bun.resolveSync("@opentui/solid/preload", import.meta.dir),
      import.meta.path,
      "source",
      home,
    ],
    {
      stdin: cdeEncode(checkpoint(waiting)),
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
      timeout: 15_000,
    },
  );
  assert.equal(child.exitCode, 0, child.stderr.toString());
  const code = sync(child.stdout);
  copyFileSync(join(folder, "history.nx"), archivePath);
  for (const file of [requestPath, archivePath]) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    for (const text of [peer, other, incoming, outgoing, "still queued"]) assert.ok(!readFileSync(file).includes(text));
  }
  const inspect = await key("i", code);
  assert.ok(inspect.replaceAll(" ", "").includes(peer), "Review the full peer ID before import");
  assert.deepEqual(ui.conversations(), []);
  await key("y", "Restored 2 new messages");
  assertRestored();
  await key("ESCAPE", "chat list");
  const frame = await key("RETURN", "transferred");
  assert.ok(frame.includes(incoming) && frame.includes(outgoing) && !frame.includes("✓") && !frame.includes("queued"));
}

function rejectFiles(old: NexnetClient) {
  const target = device(owner);
  const before = fingerprint(target);
  const source = fingerprint(old);
  const same = receiveHistory(old);
  assert.throws(() => reviewExport(old, peer));
  same.close();
  moveFiles();

  const pinned = chain.id;
  chain.id = "88".repeat(32);
  const anotherChain = receiveHistory(device(owner));
  chain.id = pinned;
  assert.throws(() => reviewExport(old, peer));
  anotherChain.close();
  moveFiles();

  // This archive opens on the two other-account devices for which it was made.
  const foreign = receiveHistory(device(other));
  assert.throws(() => reviewExport(old, peer));
  const now = Date.now();
  const entry = { id: "55".repeat(32), text: "unrelated", createdAt: now, storedAt: now, own: false };
  const foreignFile = sealHistory(device(other), readFileSync(requestPath), { peerHex: peer, entries: [entry] });
  writeFileSync(archivePath, foreignFile);
  assert.equal(foreign.review().count, 1);
  foreign.close();
  moveFiles();

  const receiver = receiveHistory(target);
  const originalRequest = readFileSync(requestPath);
  assert.throws(() => receiveHistory(target), /previous file/);
  assert.ok(originalRequest.equals(readFileSync(requestPath)));
  const preview = reviewExport(old, peer);
  const altered = JSON.parse(originalRequest.toString());
  altered.data = toHex(randomBytes(32));
  writeFileSync(requestPath, JSON.stringify(altered));
  assert.throws(() => reviewExport(old, peer));
  moveFiles();
  const substitute = receiveHistory(device(owner));
  assert.throws(() => preview.approve(), /changed/);
  assert.ok(!existsSync(archivePath));
  reviewExport(old, peer).approve();
  assert.equal(substitute.review().count, 2);
  assert.throws(() => receiver.review());
  substitute.close();
  moveFiles();

  writeFileSync(requestPath, originalRequest);
  reviewExport(old, peer).approve();
  const file = readFileSync(archivePath);
  assert.throws(() => reviewExport(old, other).approve(), /previous file/);
  assert.ok(file.equals(readFileSync(archivePath)));
  const approved = receiver.review();
  const damaged = Buffer.from(file);
  damaged[damaged.length - 1] ^= 1;
  for (const invalid of [foreignFile, damaged, file.subarray(0, 24), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    writeFileSync(archivePath, invalid);
    assert.throws(() => receiver.review());
    assert.throws(() => approved.approve());
    assert.equal(fingerprint(target), before);
  }
  for (const invalid of [
    { peerHex: peer, entries: [entry, entry] },
    { peerHex: peer, entries: [{ ...entry, storedAt: now - 86_400_000 }] },
    { peerHex: owner, entries: [entry] },
    { peerHex: peer, entries: [entry], room: "general" },
  ]) {
    writeFileSync(archivePath, sealHistory(old, originalRequest, invalid));
    assert.throws(() => receiver.review(), /Invalid or expired/);
    assert.equal(fingerprint(target), before);
  }
  writeFileSync(archivePath, file);
  receiver.close();
  assert.throws(() => approved.approve());
  assert.equal(fingerprint(target), before);
  assert.equal(fingerprint(old), source);
}

async function checkAuthority(old: NexnetClient) {
  const target = device(owner);
  const before = fingerprint(target);
  const receiver = receiveHistory(target);
  const preview = reviewExport(old, peer);
  for (const client of [target, old]) {
    records.delete(client.deviceHex);
    assert.throws(() => preview.approve());
    assert.ok(!existsSync(archivePath));
    records.set(client.deviceHex, client.deviceCertificate!);
  }
  preview.approve();
  const review = receiver.review();
  for (const client of [old, target]) {
    records.delete(client.deviceHex);
    assert.throws(() => review.approve());
    records.set(client.deviceHex, { ...client.deviceCertificate!, expiresAt: client.deviceCertificate!.expiresAt + 1 });
    assert.throws(() => review.approve());
    records.set(client.deviceHex, client.deviceCertificate!);
    assert.equal(fingerprint(target), before);
  }
  setSystemTime(Date.now() + 301_000);
  assert.throws(() => review.approve());
  setSystemTime();
  assert.equal(fingerprint(target), before);
  await target.close();
  assert.throws(() => review.approve(), /new transfer request/);
  assert.equal(fingerprint(target), before);
}

const retained = "already on replacement";
const recent = "newer local text";
function assertMerged() {
  const chats = ui.conversations();
  assert.deepEqual(
    chats.map((c) => [c.peerHex, c.messages.map((m) => [m.text, !!m.transferred])]),
    [
      [
        peer,
        [
          [incoming, true],
          [outgoing, true],
          [recent, false],
        ],
      ],
      [other, [[retained, false]]],
    ],
  );
}

async function retry(old: NexnetClient) {
  await open(replacement);
  await deliver(device(other), retained);
  await deliver(device(peer), recent);
  const previous = ui.conversations();
  const frames = [...Relay.current.frames];
  const db = new Database(join(replacement.storagePath, "device.db"));
  try {
    db.exec(`CREATE TRIGGER interrupted BEFORE INSERT ON device_state
      WHEN NEW.name LIKE 'tui:history:%' AND (SELECT count(*) FROM device_state WHERE name LIKE 'tui:history:%') = 1
      BEGIN SELECT RAISE(ABORT, 'synthetic second-write interruption'); END`);
    const before = fingerprint(replacement);
    await key("h", "Review export");
    await key("r", "Request code");
    await key("i", reviewExport(old, peer).approve());
    await key("ESCAPE", "chat list");
    assert.equal(fingerprint(replacement), before);
    assert.deepEqual(ui.conversations(), previous);
    moveFiles();
    await key("h", "Review export");
    await key("r", "Request code");
    const code = reviewExport(old, peer).approve();
    await key("i", code);
    assert.equal(fingerprint(replacement), before);
    const failed = await key("y", "No messages restored");
    assert.ok(!failed.includes("synthetic second-write"));
    assert.equal(fingerprint(replacement), before);
    assert.deepEqual(ui.conversations(), previous);
    db.exec("DROP TRIGGER interrupted");
    await key("i", code);
    await key("y", "Restored 2 new messages");
    assertMerged();
    await key("ESCAPE", "chat list");
    moveFiles();
    const after = fingerprint(replacement);
    await key("h", "Review export");
    await key("r", "Request code");
    await key("i", reviewExport(old, peer).approve());
    await key("y", "Restored 0 new messages");
    assert.equal(fingerprint(replacement), after);
    assertMerged();
    assert.deepEqual(Relay.current.frames, frames);
    assert.equal(old.outboundQueue().pendingForRecipient(fromHex(peer)).length, 1);
  } finally {
    db.close();
  }
}

async function tiedMessages() {
  await open(replacement);
  if (step === "ties") {
    await deliver(device(peer), recent);
    const { createdAt } = ui.conversations()[0].messages[0];
    const old = device(owner);
    const entry = { createdAt, storedAt: createdAt, own: false };
    const first = { ...entry, id: "ab".repeat(32), text: "first copy" };
    const second = { ...entry, id: "cd".repeat(32), text: "second copy" };
    await key("h", "Transfer DM history");
    await key("r", "Request code");
    writeFileSync(
      archivePath,
      sealHistory(old, readFileSync(requestPath), { peerHex: peer, entries: [second, first] }),
    );
    await key("i", "2 text messages");
    await key("y", "Restored 2 new messages");
    await key("ESCAPE", "chat list");
    moveFiles();

    const before = fingerprint(replacement);
    await key("h", "Transfer DM history");
    await key("r", "Request code");
    const entries = [
      { ...first, id: "ee".repeat(32) },
      { ...second, text: "conflicting copy" },
    ];
    writeFileSync(archivePath, sealHistory(old, readFileSync(requestPath), { peerHex: peer, entries }));
    await key("i", "2 text messages");
    await key("y", "Conflicting local history. Nothing restored.");
    assert.equal(fingerprint(replacement), before);
  }
  assert.deepEqual(
    ui.conversations()[0].messages.map((m) => m.text),
    ["first copy", "second copy", recent],
  );
}

try {
  if (step === "transfer") {
    await transfer();
  } else if (step === "ties" || step === "reopened-ties") {
    await tiedMessages();
  } else if (step === "restart" || step === "merged") {
    await open(replacement);
    if (step === "merged") assertMerged();
    else {
      assertRestored();
      moveFiles();
      const next = receiveHistory(device(owner));
      assert.throws(() => app.reviewDevExport(peer), /No retained DM text/);
      next.close();
      await app.disconnectDev();
      setSystemTime(Date.now() + 86_400_000);
      await open(replacement);
      assert.deepEqual(ui.conversations(), []);
      const db = new Database(join(replacement.storagePath, "device.db"), { readonly: true });
      try {
        assert.deepEqual(db.query("SELECT name FROM device_state WHERE name LIKE 'tui:history:%'").values(), []);
      } finally {
        db.close();
      }
    }
  } else {
    const correspondent = await populate();
    if (step === "source") {
      const requestCode = sync(input);
      const before = fingerprint(original);
      await key("h", "Review export");
      const screen = await key("e", requestCode);
      assert.ok(screen.replaceAll(" ", "").includes(peer), "Review the full peer ID before export");
      assert.ok(screen.includes("2 text messages") && !existsSync(archivePath));
      const saved = await key("y", "Archive code");
      assert.equal(fingerprint(original), before);
      process.stdout.write(cdeEncode(checkpoint(saved)));
    } else if (step === "export") {
      const receiver = receiveHistory(device(owner));
      await key("h", "Review export");
      await key("e", receiver.code);
      assert.ok(!existsSync(archivePath));
      await key("ESCAPE", "chat list");
      assert.ok(!existsSync(archivePath));
      await key("h", "Review export");
      await key("e", "2 text messages");
      await deliver(correspondent, "arrived after review");
      await key("y", "Request or messages changed");
      assert.ok(!existsSync(archivePath));
      await key("e", "3 text messages");
      const screen = await key("y", "Archive code");
      const review = receiver.review();
      assert.ok(screen.includes(review.code));
      assert.equal(review.peerHex, peer);
      assert.deepEqual(
        review
          .approve()
          .map(({ message }) => message.text)
          .sort(),
        [incoming, outgoing, "arrived after review"].sort(),
      );
      assert.throws(() => review.approve());
      assert.equal(ui.conversations().length, 2);
    } else {
      await app.disconnectDev();
      const old = openPersistentClient({ ...config, ...original });
      clients.push(old);
      if (step === "reject") rejectFiles(old);
      else if (step === "authority") await checkAuthority(old);
      else {
        assert.equal(step, "retry");
        await retry(old);
      }
    }
  }
  if (step !== "source") console.log(`completed ${step}`);
} finally {
  setSystemTime();
  await app.disconnectDev();
  for (const client of clients) await client.close();
  view.renderer.destroy();
  unlockKey.fill(0);
  original.unlockKey.fill(0);
  root.secretKey.fill(0);
}
