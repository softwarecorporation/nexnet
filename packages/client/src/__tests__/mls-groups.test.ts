import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { cryptoProvider } from "@nexnet/crypto";
import { cdeDecode, cdeEncode, identityIdFromWallet, issueDeviceCert, toHex } from "@nexnet/protocol";
import { NexnetClient } from "../client.js";
import { createPersistentClient, openPersistentClient } from "../persistent-client.js";
import {
  addMember,
  createGroup,
  listGroupMembers,
  onGroupMessage,
  publishMlsKeyPackage,
  removeMember,
  sendGroupMessage,
  flushGroupDeliveries,
  groupInbox,
  groupInfo,
  renameGroup,
  closeGroup,
} from "../mls-groups.js";

const relayModule = "../../../relay-standalone/src/index.ts";

test("network MLS groups preserve membership, sender identity and epoch boundaries", async () => {
  const { createRelay } = await import(relayModule);
  const relay = createRelay().listen({ hostname: "127.0.0.1", port: 0 });
  const clients = Array.from({ length: 3 }, () => {
    const root = cryptoProvider.generateSigningKeyPair();
    return new NexnetClient({
      identityId: identityIdFromWallet(root.publicKey),
      deviceId: crypto.getRandomValues(new Uint8Array(32)),
      crypto: cryptoProvider,
      codec: { encode: cdeEncode, decode: cdeDecode },
      relayUrl: `http://127.0.0.1:${relay.server.port}`,
      storagePath: "",
      signingSecretKey: root.secretKey,
    });
  });
  const [alice, bob, carol] = clients;
  try {
    await Promise.all(
      clients.map(async (client) => {
        await publishMlsKeyPackage(client);
        await client.connect();
      }),
    );
    const group = await createGroup(alice!, "network crew", [bob!.identityId]);
    const received = clients.map(() => [] as { text: string; sender: string }[]);
    clients.forEach((client, index) =>
      onGroupMessage(client, group, ({ text, senderId }) => {
        received[index]!.push({ text, sender: toHex(senderId) });
      }),
    );
    const originalSend = bob!.sendWs.bind(bob);
    let droppedAcknowledgement = false;
    bob!.sendWs = (message) => {
      if (message.type === "group_frame" && !droppedAcknowledgement) {
        droppedAcknowledgement = true;
        return;
      }
      originalSend(message);
    };
    await sendGroupMessage(alice!, group, "before Carol joined");
    bob!.sendWs = originalSend;
    expect(droppedAcknowledgement).toBe(true);
    expect(received[1]).toEqual([{ text: "before Carol joined", sender: alice!.identityHex }]);
    expect(received[2]).toEqual([]);
    await expect(renameGroup(bob!, group, "not the owner")).rejects.toThrow("Only the group creator");
    await expect(closeGroup(bob!, group)).rejects.toThrow("Only the group creator");
    await renameGroup(alice!, group, "renamed private crew");
    await addMember(alice!, group, carol!.identityId);
    for (const client of clients) {
      expect(groupInfo(client, group)).toEqual({
        name: "renamed private crew",
        closed: false,
        creator: alice!.identityId,
      });
      expect(listGroupMembers(client, group).map(toHex).sort()).toEqual(
        clients.map((member) => member.identityHex).sort(),
      );
    }

    await Promise.all([
      sendGroupMessage(bob!, group, "Bob speaking"),
      sendGroupMessage(carol!, group, "Carol speaking"),
    ]);
    expect(received[0]).toEqual(
      expect.arrayContaining([
        { text: "Bob speaking", sender: bob!.identityHex },
        { text: "Carol speaking", sender: carol!.identityHex },
      ]),
    );
    expect(received[1]).toContainEqual({ text: "Carol speaking", sender: carol!.identityHex });
    expect(received[2]).toEqual([{ text: "Bob speaking", sender: bob!.identityHex }]);
    await expect(removeMember(bob!, group, alice!.identityId)).rejects.toThrow("Only the group creator");
    await removeMember(alice!, group, bob!.identityId);
    await expect(sendGroupMessage(bob!, group, "removed member")).rejects.toThrow("Removed from group");
    await sendGroupMessage(carol!, group, "after Bob left");
    expect(received[0]).toContainEqual({ text: "after Bob left", sender: carol!.identityHex });
    expect(received[1]!.some((message) => message.text === "after Bob left")).toBe(false);
    await expect(createGroup(alice!, "network crew", [])).rejects.toThrow("already joined");
    await closeGroup(alice!, group);
    expect(groupInfo(carol!, group).closed).toBe(true);
    await expect(sendGroupMessage(carol!, group, "after closure")).rejects.toThrow("Group is closed");
    await expect(renameGroup(alice!, group, "reopen")).rejects.toThrow("Group is closed");
    await expect(addMember(alice!, group, bob!.identityId)).rejects.toThrow("Group is closed");
    expect(
      groupInbox(carol!, group)
        .map((message) => message.text)
        .sort(),
    ).toEqual(["Bob speaking", "Carol speaking", "after Bob left"]);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await relay.stop();
  }
}, 30_000);

test("group sends, inbox receipts and membership survive failed writes and both peers restarting", async () => {
  const { createRelay } = await import(relayModule);
  const relay = createRelay().listen({ hostname: "127.0.0.1", port: 0 });
  const scratch = process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../../chain-tests");
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "group-recovery-"));
  const clients = new Set<NexnetClient>();
  function peer(name: string) {
    const root = cryptoProvider.generateSigningKeyPair();
    const device = cryptoProvider.generateSigningKeyPair();
    const identityId = identityIdFromWallet(root.publicKey);
    const deviceId = cryptoProvider.randomBytes(32);
    const config = {
      storagePath: join(directory, name),
      unlockKey: cryptoProvider.randomBytes(32),
      crypto: cryptoProvider,
      codec: { encode: cdeEncode, decode: cdeDecode },
      relayUrl: `http://127.0.0.1:${relay.server.port}`,
    };
    const client = createPersistentClient(config, {
      identityId,
      deviceId,
      rootPublicKey: root.publicKey,
      deviceSigningSecretKey: device.secretKey,
      deviceSigningPublicKey: device.publicKey,
      deviceCertificate: issueDeviceCert(
        root.secretKey,
        device.publicKey,
        cryptoProvider.randomBytes(32),
        deviceId,
        identityId,
        Date.now() - 1000,
        Date.now() + 11 * 3_600_000,
        1,
      ),
    });
    clients.add(client);
    return { client, config };
  }
  const alice = peer("alice");
  const bob = peer("bob");
  try {
    await publishMlsKeyPackage(bob.client);
    await Promise.all([alice.client.connect(), bob.client.connect()]);
    const group = await createGroup(alice.client, "restart-safe group", []);
    const membershipQueued = Promise.withResolvers<void>();
    const aliceSend = alice.client.sendWs.bind(alice.client);
    alice.client.sendWs = (message) => {
      if (
        message.type === "group_frame" &&
        typeof message.frame === "string" &&
        message.frame.includes('"membership"')
      ) {
        membershipQueued.resolve();
        return;
      }
      aliceSend(message);
    };
    const interruptedAdd = addMember(alice.client, group, bob.client.identityId).then(
      () => "unexpected success",
      (error: Error) => error.message,
    );
    await membershipQueued.promise;
    await alice.client.close();
    expect(await interruptedAdd).toContain("queued");
    await bob.client.close();
    alice.client = openPersistentClient(alice.config);
    bob.client = openPersistentClient(bob.config);
    clients.add(alice.client);
    clients.add(bob.client);
    await bob.client.connect();
    await alice.client.connect();
    await flushGroupDeliveries(alice.client);
    expect(listGroupMembers(bob.client, group).map(toHex).sort()).toEqual(
      [alice.client.identityHex, bob.client.identityHex].sort(),
    );
    const aliceStore = alice.client.persistentState!.store;
    const alicePut = aliceStore.put.bind(aliceStore);
    aliceStore.put = (name, value) => {
      if (name.startsWith("mls-outbox:")) throw new Error("injected group outbox failure");
      alicePut(name, value);
    };
    await expect(sendGroupMessage(alice.client, group, "must not advance")).rejects.toThrow("injected group outbox");
    expect(groupInbox(bob.client, group)).toEqual([]);
    expect(groupInbox(alice.client, group)).toEqual([]);
    aliceStore.put = alicePut;
    await sendGroupMessage(alice.client, group, "one successful send");
    expect(groupInbox(bob.client, group).map(({ text }) => text)).toEqual(["one successful send"]);
    expect(groupInbox(alice.client, group).map(({ text, senderId }) => [text, toHex(senderId)])).toEqual([
      ["one successful send", alice.client.identityHex],
    ]);

    const bobStore = bob.client.persistentState!.store;
    const bobPut = bobStore.put.bind(bobStore);
    bobStore.put = (name, value) => {
      if (name.startsWith("mls-inbox:")) throw new Error("injected group inbox failure");
      bobPut(name, value);
    };
    await expect(sendGroupMessage(alice.client, group, "receive rolls back")).rejects.toThrow("queued");
    expect(groupInbox(bob.client, group).map(({ text }) => text)).toEqual(["one successful send"]);
    bobStore.put = bobPut;
    await flushGroupDeliveries(alice.client);
    expect(groupInbox(bob.client, group).map(({ text }) => text)).toEqual([
      "one successful send",
      "receive rolls back",
    ]);
    expect(aliceStore.keys("mls-outbox:")).toEqual([]);

    const received = Promise.withResolvers<void>();
    onGroupMessage(bob.client, group, () => received.resolve());
    bob.client.sendWs = () => {};
    const interruptedSend = sendGroupMessage(alice.client, group, "persisted before lost acknowledgement").then(
      () => "unexpected success",
      (error: Error) => error.message,
    );
    await received.promise;
    const disconnected: boolean[] = [];
    alice.client.on("disconnected", () => disconnected.push(alice.client.online));
    await alice.client.disconnect();
    await alice.client.disconnect();
    expect(disconnected).toEqual([false]);
    expect(
      await Promise.race([interruptedSend, Bun.sleep(1000).then(() => "disconnect did not release pending delivery")]),
    ).toContain("queued");
    await alice.client.close();
    await bob.client.close();
    expect(
      readFileSync(join(bob.config.storagePath, "device.db")).includes(
        Buffer.from("persisted before lost acknowledgement"),
      ),
    ).toBe(false);
    alice.client = openPersistentClient(alice.config);
    bob.client = openPersistentClient(bob.config);
    clients.add(alice.client);
    clients.add(bob.client);
    // Offline messages retain their sequence behind the already-delivered, unacknowledged packet.
    await expect(sendGroupMessage(alice.client, group, "queued second")).rejects.toThrow("queued");
    await expect(sendGroupMessage(alice.client, group, "queued third")).rejects.toThrow("queued");
    await alice.client.close();
    alice.client = openPersistentClient(alice.config);
    clients.add(alice.client);
    const afterRestart: string[] = [];
    onGroupMessage(bob.client, group, ({ text }) => afterRestart.push(text));
    await bob.client.connect();
    await alice.client.connect();
    await flushGroupDeliveries(alice.client);
    expect(afterRestart).toEqual(["queued second", "queued third"]);
    expect(groupInbox(bob.client, group).map(({ text }) => text)).toEqual([
      "one successful send",
      "receive rolls back",
      "persisted before lost acknowledgement",
      "queued second",
      "queued third",
    ]);
    expect(groupInbox(alice.client, group).map(({ text }) => text)).toEqual([
      "one successful send",
      "receive rolls back",
      "persisted before lost acknowledgement",
      "queued second",
      "queued third",
    ]);
    expect(alice.client.persistentState!.store.keys("mls-outbox:")).toEqual([]);

    // Membership removal is durable even while the sender is disconnected.
    await alice.client.disconnect();
    await expect(removeMember(alice.client, group, bob.client.identityId)).rejects.toThrow("queued");
    await alice.client.close();
    alice.client = openPersistentClient(alice.config);
    clients.add(alice.client);
    await alice.client.connect();
    await flushGroupDeliveries(alice.client);
    await expect(sendGroupMessage(bob.client, group, "removed after recovery")).rejects.toThrow("Removed from group");
    expect(alice.client.persistentState!.store.keys("mls-outbox:")).toEqual([]);

    await publishMlsKeyPackage(bob.client);
    const closing = await createGroup(alice.client, "durable lifecycle", [bob.client.identityId]);
    await sendGroupMessage(alice.client, closing, "history survives closure");
    await alice.client.disconnect();
    await expect(renameGroup(alice.client, closing, "private renamed lifecycle")).rejects.toThrow("queued");
    await expect(closeGroup(alice.client, closing)).rejects.toThrow("queued");
    await Promise.all([alice.client.close(), bob.client.close()]);
    alice.client = openPersistentClient(alice.config);
    bob.client = openPersistentClient(bob.config);
    clients.add(alice.client);
    clients.add(bob.client);
    await bob.client.connect();
    await alice.client.connect();
    await flushGroupDeliveries(alice.client);
    for (const client of [alice.client, bob.client]) {
      expect(groupInfo(client, closing)).toEqual({
        name: "private renamed lifecycle",
        closed: true,
        creator: alice.client.identityId,
      });
      expect(groupInbox(client, closing).map((message) => message.text)).toEqual(["history survives closure"]);
      await expect(sendGroupMessage(client, closing, "closed after restart")).rejects.toThrow("Group is closed");
    }
  } finally {
    await Promise.all([...clients].map((client) => client.close()));
    await relay.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
