/** Run only in a disposable child. Real app, room sessions, ledger replay, .in rules, wire codecs and device stores.
 * The approval table and transparent row codec are test doubles, not signatures, encryption or key material. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import type { CryptoProvider, MessageEnvelope } from "@nexnet/types";
import * as ui from "../state";

const [step, directory] = process.argv.slice(2);
const path = join(directory, "mock-approvals.json");
const records: { next: number; approvals: Record<string, string>; packet?: string } = existsSync(path)
  ? JSON.parse(readFileSync(path, "utf8"))
  : { next: 0, approvals: {} };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fingerprint = (b: Uint8Array) => Bun.CryptoHasher.hash("sha256", b, "hex");
function marker(size: number) {
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(0, ++records.next);
  return bytes;
}
function pair() {
  const label = marker(32);
  return { publicKey: label, secretKey: label.slice() };
}
function approve(actor: Uint8Array, payload: Uint8Array) {
  const ticket = marker(64);
  records.approvals[hex(ticket)] = `${hex(actor)}:${fingerprint(payload)}`;
  return ticket;
}
const row: CryptoProvider["encrypt"] = (_, __, ___, bytes) => bytes;
const provider: CryptoProvider = {
  deriveId: (await import("@nexnet/crypto")).deriveId,
  randomBytes: marker,
  generateSigningKeyPair: pair,
  sign: approve,
  verify: (actor, payload, ticket) => records.approvals[hex(ticket)] === `${hex(actor)}:${fingerprint(payload)}`,
  hkdf: (_, __, ___, length) => new Uint8Array(length),
  encrypt: row,
  decrypt: row,
};
mock.module("@nexnet/crypto", () => ({
  ...provider,
  cryptoProvider: provider,
  generateKeyPair: pair,
  publicKeyFromSecret: (label: Uint8Array) => label.slice(),
  getSharedSecret: () => new Uint8Array(32),
}));
const protocol = { ...(await import("@nexnet/protocol")) };
mock.module("@nexnet/protocol", () => ({
  ...protocol,
  verifySshSignature: (ticket: string, challenge: Uint8Array, actor: Uint8Array) =>
    provider.verify(actor, challenge, protocol.fromHex(ticket)),
}));

const { ChainNode, Inauguration } = await import("@nexnet/chain/node");
const { NexnetChain, identityOf } = await import("@nexnet/chain");
const { RoomSession } = await import("@nexnet/rooms");
const origin = "https://chain.invalid";
const node = await ChainNode.open({
  database: join(directory, "ledger.db"),
  network: "offline-delivery",
  owner: null,
  validatorSecret: new Uint8Array(32).fill(90),
  inauguration: new Inauguration(process.env.NEXNET_IN_BINARY!, directory),
});
process.env.NEXNET_CHAIN_ENDPOINT = origin;
process.env.NEXNET_CHAIN_GENESIS = JSON.stringify(node.genesis);

function participant(n: number) {
  const root = new Uint8Array(32).fill(n);
  const actor = new Uint8Array(32).fill(n + 1);
  const account = { kind: "ed25519", publicKey: hex(root) } as const;
  const credential = { kind: "ssh", id: protocol.sshFingerprint(actor), publicKey: hex(actor) } as const;
  return {
    identity: identityOf(account),
    authorization: {
      kind: "ssh" as const,
      credentialId: credential.id,
      sign: async (challenge: Uint8Array) => hex(approve(actor, challenge)),
    },
    async register() {
      const session = await RoomSession.connect(reader, {
        account,
        sign: async (message) => hex(approve(root, new TextEncoder().encode(message))),
      });
      await session.registerCredential(credential);
      session.disconnect();
    },
  };
}
const sender = participant(11),
  recipient = participant(22);
let owner = sender;
mock.module("@nexnet/agent/node-chain", () => ({ nativeChainCredential: () => owner }));

type Frame =
  | { type: "dm"; to: string; envelope: number[] }
  | { type: "delivery_receipt"; to: string; receipt: { messageId: number[]; storedAt: number } };
class Relay {
  static active?: Relay;
  frames: Frame[] = [];
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) {
    const target = new URL(url);
    assert.equal(target.origin, "wss://relay.invalid");
    assert.equal(target.searchParams.get("identity"), owner.identity);
    Relay.active = this;
    queueMicrotask(() => this.receive({ type: "authenticated" }));
  }
  send(data: string) {
    const frame: Frame = JSON.parse(data);
    this.frames.push(frame);
    if (step === "queue") throw new Error("Mock relay unavailable");
  }
  receive(frame: object) {
    if ("to" in frame) assert.equal(frame.to, owner.identity);
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  async forward(frame: Frame) {
    this.receive(frame);
    // All receipt and certificate lookups resolve through in-process promise continuations.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  close() {
    this.onmessage = undefined;
    Relay.active = undefined;
  }
}

let fault: "reject" | "lost" | "offline" | "oversized" | "invalid-history" | undefined;
let submissions = 0;
let alterNextPage = false;
Object.assign(globalThis, {
  WebSocket: Relay,
  async fetch(url: string, init?: RequestInit) {
    assert.equal(new URL(url).origin, origin);
    if (init?.method !== "POST") {
      const response = await node.fetch(new Request(url, init));
      if (!alterNextPage || new URL(url).pathname !== "/v1/chain/blocks") return response;
      alterNextPage = false;
      const page = await response.json();
      page.blocks[0].signature = "00".repeat(64);
      return Response.json(page);
    }
    submissions++;
    const mode = fault;
    fault = undefined;
    if (mode === "offline") throw new Error("Mock request never arrived");
    if (mode === "reject") {
      const body = JSON.parse(String(init.body));
      body.signature = "00".repeat(64);
      return node.fetch(new Request(url, { ...init, body: JSON.stringify(body) }));
    }
    const response = await node.fetch(new Request(url, init));
    if (mode === "oversized") response.headers.set("content-length", "2000001");
    if (mode === "lost" || mode === "invalid-history") {
      assert.equal(response.status, 201);
      alterNextPage = mode === "invalid-history";
      throw new Error("Mock reply lost after commit");
    }
    return response;
  },
});
const reader = new NexnetChain({ url: origin, genesis: node.genesis });
const app = await import("../dev-client");
async function open(user: typeof sender) {
  await app.disconnectDev();
  owner = user;
  await app.connectDev("wss://relay.invalid", "", {
    storagePath: join(directory, user.identity),
    unlockKey: new Uint8Array(32),
  });
  assert.equal(ui.identity()?.publicKeyHex, user.identity);
  assert.equal(ui.connStatus(), "connected");
  assert.ok(Relay.active);
  return Relay.active;
}
function room(name: string) {
  const found = ui.rooms().find((r) => r.name === `#${name}`);
  assert.ok(found);
  return found;
}

async function openFirstChat() {
  const { testRender } = await import("@opentui/solid");
  const { App } = await import("../app");
  ui.navigate("chatList");
  const view = await testRender(App, { width: 40, height: 24, exitOnCtrlC: false });
  await view.flush();
  view.mockInput.pressEnter();
  await view.flush();
  return view;
}

async function postFromKeyboard(view: Awaited<ReturnType<typeof openFirstChat>>, text: string) {
  assert.equal(ui.activeRoom(), room("general").id);
  const before = submissions;
  await view.mockInput.typeText(text);
  await view.flush();
  assert.ok(view.captureCharFrame().includes(`> ${text}`));
  assert.equal(submissions, before, "typing must not publish");
  view.mockInput.pressEnter();
  assert.equal(room("general").messages.at(-1)?.delivered, false);
  const deadline = Date.now() + 8000;
  while (!room("general").messages.at(-1)?.delivered && Date.now() < deadline) await Bun.sleep(10);
  const post = room("general").messages.at(-1);
  assert.ok(post?.delivered, post?.error ?? "the keyboard post was not confirmed");
  assert.equal(submissions, before + 1);
  await view.flush();
  const frame = view.captureCharFrame();
  assert.ok(frame.includes("✓") && frame.includes(text) && frame.includes("type a room message"), frame);
  assert.ok(!frame.includes("✗"), frame);
  return post;
}

const privateText = "synthetic private note 817";
function checkPrivate(delivered: boolean) {
  const mine = owner === sender;
  const peer = mine ? recipient.identity : sender.identity;
  assert.deepEqual(
    ui
      .conversations()
      .map((c) => [c.peerHex, c.peerName, c.messages.map((m) => [m.text, m.own, m.delivered, !!m.queued, m.error])]),
    [[peer, peer.slice(0, 12), [[privateText, mine, delivered, !delivered, undefined]]]],
  );
}
function checkRooms() {
  assert.deepEqual(
    ui
      .rooms()
      .map((r) => r.name)
      .sort(),
    ["#dev", "#general"],
  );
  for (const [name, author] of [
    ["general", sender],
    ["dev", recipient],
  ] as const) {
    assert.deepEqual(
      room(name).messages.map((m) => [m.text, m.senderHex, m.own, m.delivered]),
      [[`synthetic ${name}`, author.identity, author === owner, true]],
    );
  }
}

try {
  if (step === "queue") {
    await sender.register();
    await recipient.register();
    await assert.rejects(
      RoomSession.connectWithCredential(reader, { ...sender, authorization: recipient.authorization }),
      /not registered/,
    );
    await open(recipient);
    await app.sendDevRoomMessage(room("dev").id, "synthetic dev");
    const relay = await open(sender);
    const view = await openFirstChat();
    try {
      const post = await postFromKeyboard(view, "synthetic general");
      await reader.sync();
      checkRooms();
      assert.equal(reader.messages("general")[0].id, post.id);
      assert.deepEqual(ui.conversations(), []);

      // Start with the same peer selection as Discover, without contacting a directory.
      ui.setActivePeer(recipient.identity);
      ui.navigate("dm");
      await view.flush();
      await view.mockInput.typeText(privateText);
      assert.equal(relay.frames.length, 0);
      view.mockInput.pressEnter();
      await view.flush();
      checkPrivate(false);
      const frame = view.captureCharFrame().replace(/\s+/g, " ");
      assert.ok(frame.includes(`${recipient.identity.slice(0, 12)} · DM`), frame);
      assert.ok(frame.includes("queued on this device") && frame.includes(privateText), frame);
      assert.ok(!frame.includes("✓") && !frame.includes("synthetic general"), frame);
    } finally {
      view.renderer.destroy();
    }
    assert.equal(relay.frames.length, 1);
    const frame = relay.frames[0];
    assert.equal(frame.type, "dm");
    assert.equal(frame.to, recipient.identity);
    records.packet = fingerprint(new Uint8Array(frame.envelope));
    const before = reader.checkpoint();
    await reader.sync();
    assert.deepEqual(reader.checkpoint(), before, "DM must not write to the public chain");
  } else if (step === "deliver") {
    const relay = await open(sender);
    checkRooms();
    checkPrivate(false);
    assert.equal(relay.frames.length, 1);
    const packet = relay.frames[0];
    assert.equal(packet.type, "dm");
    const bytes = new Uint8Array(packet.envelope);
    assert.equal(fingerprint(bytes), records.packet);
    const envelope = protocol.cdeDecode<MessageEnvelope>(bytes);
    assert.equal(hex(envelope.senderIdentityId), sender.identity);
    assert.equal(hex(envelope.recipientIdentityId), recipient.identity);
    relay.receive({ type: "presence_update", identityId: sender.identity, status: "online" });
    assert.equal(relay.frames.length, 1);
    relay.receive({ type: "presence_update", identityId: recipient.identity, status: "online" });
    assert.deepEqual(relay.frames, [packet, packet]);
    checkPrivate(false);

    const peer = await open(recipient);
    checkRooms();
    assert.deepEqual(ui.conversations(), []);
    const db = new Database(join(directory, recipient.identity, "device.db"));
    try {
      db.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON device_state WHEN NEW.name LIKE 'inbox:%'
        BEGIN SELECT RAISE(ABORT, 'mock inbox unavailable'); END`);
      await peer.forward(packet);
      assert.deepEqual(ui.conversations(), []);
      assert.equal(peer.frames.length, 0, "no acknowledgement on failed inbox commit");
      db.exec("DROP TRIGGER unavailable");
    } finally {
      db.close();
    }
    await peer.forward(packet);
    checkPrivate(true);
    assert.equal(peer.frames.length, 1);
    await peer.forward(packet); // lost first receipt, same envelope
    checkPrivate(true);
    assert.equal(peer.frames.length, 2);
    const ack = peer.frames[1];
    assert.equal(ack.type, "delivery_receipt");
    assert.deepEqual(ack.receipt.messageId, [...envelope.messageId]);
    const resumed = await open(sender);
    checkPrivate(false);
    await resumed.forward({ ...ack, receipt: { ...ack.receipt, storedAt: ack.receipt.storedAt + 1 } });
    checkPrivate(false);
    const outbox = new Database(join(directory, sender.identity, "device.db"));
    try {
      outbox.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON device_state WHEN NEW.name LIKE 'queue:%'
        BEGIN SELECT RAISE(ABORT, 'mock queue unavailable'); END`);
      await resumed.forward(ack);
      checkPrivate(false);
      assert.equal(outbox.query("SELECT name FROM device_state WHERE name LIKE 'receipt:%'").get(), null);
      outbox.exec("DROP TRIGGER unavailable");
    } finally {
      outbox.close();
    }
    const view = await openFirstChat();
    try {
      assert.equal(ui.activePeer(), recipient.identity);
      assert.match(view.captureCharFrame(), /queued on this device/);
      await resumed.forward(ack);
      checkPrivate(true);
      await resumed.forward(ack);
      checkPrivate(true);
      await view.flush();
      const frame = view.captureCharFrame();
      assert.ok(frame.includes("✓") && !frame.includes("queued"), frame);
      assert.equal(frame.split(privateText).length, 2, "the DM appears only once");
    } finally {
      view.renderer.destroy();
    }
  } else if (step === "restart") {
    for (const user of [sender, recipient]) {
      const relay = await open(user);
      checkRooms();
      checkPrivate(true);
      relay.receive({ type: "presence_update", identityId: recipient.identity, status: "online" });
      assert.deepEqual(relay.frames, [], "a delivered message must not resume sending");
    }
    const blocks = await node.fetch(new Request(`${origin}/v1/chain/blocks?after=0`));
    assert.ok(!(await blocks.text()).includes(privateText));
  } else if (step === "invalid") {
    await sender.register();
    await open(sender);
    const general = room("general").id;
    fault = "oversized";
    const malformed = await app.sendDevRoomMessage(general, "invalid response");
    assert.equal(malformed.delivered, false);
    assert.match(malformed.error ?? "", /response too large/);
    fault = "invalid-history";
    const unverified = await app.sendDevRoomMessage(general, "invalid history");
    assert.equal(unverified.delivered, false);
    assert.match(unverified.error ?? "", /Invalid chain block/);
    assert.ok(!alterNextPage);
  } else if (step === "reject" || step === "lost") {
    await sender.register();
    await open(sender);
    const general = room("general").id;
    const text = "repeat intentionally";
    const first = await app.sendDevRoomMessage(general, text);
    assert.equal(first.delivered, true);
    const before = submissions;
    fault = step;
    const result = await app.sendDevRoomMessage(general, text);
    assert.equal(submissions, before + 1, "never resubmit a post automatically");
    await reader.sync();
    if (step === "reject") {
      assert.match(result.error ?? "", /rule 31/);
      assert.equal(result.delivered, false);
      assert.deepEqual(
        reader.messages("general").map((m) => m.id),
        [first.id],
      );
      const other = await app.sendDevRoomMessage(room("dev").id, text);
      assert.equal(other.delivered, true);
      assert.deepEqual(room("general").messages.at(-1), result, "another room must not clear the failed draft");
      const view = await openFirstChat();
      try {
        assert.match(view.captureCharFrame(), /✗[\s\S]*rule 31/);
        const retry = await postFromKeyboard(view, text);
        assert.notEqual(retry.id, first.id);
      } finally {
        view.renderer.destroy();
      }
      assert.deepEqual(
        room("dev").messages.map((m) => m.id),
        [other.id],
      );
    } else {
      assert.equal(reader.messages("general").length, 2);
      assert.equal(result.delivered, true, result.error ?? "the included post was not reconciled");
      assert.equal(result.id, reader.messages("general")[1].id);
      assert.deepEqual(room("dev").messages, []);
    }
    await reader.sync();
    assert.equal(reader.messages("general").length, 2);
    assert.deepEqual(
      room("general").messages.map((m) => m.id),
      reader.messages("general").map((m) => m.id),
    );
    fault = "offline";
    const missing = await app.sendDevRoomMessage(general, text);
    assert.equal(missing.delivered, false, "same text is not proof of inclusion");
    assert.match(missing.error ?? "", /never arrived/);
  } else throw new Error(`Unknown step ${step}`);
  writeFileSync(path, JSON.stringify(records));
} finally {
  await app.disconnectDev();
  await node.close();
}
console.log(`completed ${step}`);
