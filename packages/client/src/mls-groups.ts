import { z } from "zod";
import type { GroupId, IdentityId } from "@nexnet/types";
import { DOMAIN_GROUP_ID } from "@nexnet/types";
import { fromHex, toHex } from "@nexnet/protocol";
import { decodeGroupState, encodeGroupState } from "ts-mls";
import { defaultClientConfig } from "ts-mls/clientConfig.js";
import type { NexnetClient } from "./client.js";
import {
  GroupTransport,
  groupRequestSchema,
  groupReplySchema,
  type GroupRequest,
  type GroupReply,
} from "./group-transport.js";
import {
  decodeKeyPackage,
  decodeWelcome,
  encodeCommit,
  encodeKeyPackage,
  encodeWelcome,
  generateMlsMember,
  mlsAddMember,
  mlsCreateGroup,
  mlsDecrypt,
  mlsEncrypt,
  mlsJoin,
  mlsProcessCommit,
  mlsRemoveMember,
  type ClientState,
} from "./mls.js";

type GroupSession = { creator: string; name: string; closed: boolean; state: ClientState };
const id = z.string().regex(/^[0-9a-f]{64}$/);
const groupName = z.string().trim().min(1).max(160);
const storedGroupSchema = z.object({
  creator: id,
  name: z.string().max(160).default(""),
  closed: z.boolean().default(false),
  wire: z.instanceof(Uint8Array),
});
const payloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), text: z.string().min(1).max(16_384), sender: id }).strict(),
  z.object({ kind: z.literal("metadata"), name: groupName, sender: id }).strict(),
  z.object({ kind: z.literal("close"), sender: id }).strict(),
]);
const deliverySchema = z.object({
  nonce: id,
  order: z.number().int().nonnegative().safe(),
  peers: z.array(id).min(1).max(31),
  request: z.discriminatedUnion("kind", [groupRequestSchema.options[1], groupRequestSchema.options[2]]),
});
const inboxSchema = z.object({
  order: z.number().int().nonnegative().safe(),
  request: groupRequestSchema,
  reply: groupReplySchema,
  message: z.object({ groupId: id, text: z.string(), sender: id }).optional(),
});
const invitationSchema = z.object({
  wire: z.string(),
  peer: id,
  expires: z.number().int().nonnegative(),
  privatePackage: z.object({
    initPrivateKey: z.instanceof(Uint8Array),
    hpkePrivateKey: z.instanceof(Uint8Array),
    signaturePrivateKey: z.instanceof(Uint8Array),
  }),
});
type GroupMessage = { text: string; senderId: IdentityId };
type GroupState = {
  transport: GroupTransport;
  groups: Map<string, z.infer<typeof storedGroupSchema>>;
  packages: Map<string, z.infer<typeof invitationSchema>>;
  inbox: Map<string, z.infer<typeof inboxSchema>>;
  outbox: Map<string, z.infer<typeof deliverySchema>>;
  listeners: Map<string, Set<(message: GroupMessage) => void>>;
  operations: Promise<unknown>;
  acceptingInvitations: boolean;
  nextOrder: number;
  flushing?: Promise<void>;
  retry?: ReturnType<typeof setInterval>;
  closed: boolean;
};
const clients = new WeakMap<NexnetClient, GroupState>();

export function groupState(client: NexnetClient): GroupState {
  const previous = clients.get(client);
  if (previous) return previous;
  const value: GroupState = {
    transport: new GroupTransport(client, (from, request, nonce) =>
      serialize(value, () => receive(client, value, from, request, nonce)),
    ),
    groups: new Map(),
    packages: new Map(),
    inbox: new Map(),
    outbox: new Map(),
    listeners: new Map(),
    operations: Promise.resolve(),
    acceptingInvitations: false,
    nextOrder: 0,
    closed: false,
  };
  if (client.persistentState) {
    for (const key of client.persistentState.store.keys("mls-group:v1:")) {
      const groupId = key.slice("mls-group:v1:".length);
      if (!/^[0-9a-f]{64}$/.test(groupId)) throw new Error("Invalid persisted MLS group id");
      value.groups.set(groupId, storedGroupSchema.parse(client.persistentState.read<unknown>(key)));
      const recovered = getSession(value, groupId);
      if (toHex(recovered.state.groupContext.groupId) !== groupId) throw new Error("Persisted MLS group mismatch");
    }
    for (const key of client.persistentState.store.keys("mls-outbox:v1:")) {
      const delivery = deliverySchema.parse(client.persistentState.read<unknown>(key));
      if (key !== `mls-outbox:v1:${delivery.nonce}`) throw new Error("Persisted MLS delivery mismatch");
      value.outbox.set(delivery.nonce, delivery);
      value.nextOrder = Math.max(value.nextOrder, delivery.order);
    }
    for (const key of client.persistentState.store.keys("mls-inbox:v1:")) {
      const receipt = inboxSchema.parse(client.persistentState.read<unknown>(key));
      value.nextOrder = Math.max(value.nextOrder, receipt.order);
    }
    for (const key of client.persistentState.store.keys("mls-invite:v1:")) {
      const invitation = invitationSchema.parse(client.persistentState.read<unknown>(key));
      if (invitation.expires > Date.now()) value.packages.set(key.slice("mls-invite:v1:".length), invitation);
      else client.persistentState.store.delete(key);
    }
  }
  clients.set(client, value);
  const startRetry = () => {
    void flushGroupDeliveries(client);
    clearInterval(value.retry);
    value.retry = setInterval(() => void flushGroupDeliveries(client), 30_000);
    value.retry.unref();
  };
  client.on("connected", startRetry);
  client.on("disconnected", () => {
    clearInterval(value.retry);
  });
  client.on("closed", () => {
    value.closed = true;
    clearInterval(value.retry);
  });
  if (client.online) startRetry();
  return value;
}

function serialize<T>(state: GroupState, operation: () => Promise<T>): Promise<T> {
  const result = state.operations.then(operation);
  state.operations = result.catch(() => {});
  return result;
}

function getSession(state: GroupState, groupId: string): GroupSession {
  const session = state.groups.get(groupId);
  if (!session) throw new Error("MLS group is not joined");
  const decoded = decodeGroupState(new Uint8Array(session.wire), 0);
  if (!decoded || decoded[1] !== session.wire.length) throw new Error("Invalid persisted MLS group state");
  return {
    creator: session.creator,
    name: session.name,
    closed: session.closed,
    state: { ...decoded[0], clientConfig: defaultClientConfig },
  };
}

function commit(
  client: NexnetClient,
  state: GroupState,
  change: {
    group?: { id: string; session: GroupSession };
    incoming?: { key: string; record: z.infer<typeof inboxSchema> };
    outgoing?: z.infer<typeof deliverySchema>[];
    invitation?: { key: string; record: z.infer<typeof invitationSchema> };
    consumeInvitation?: string;
  },
): void {
  if (state.closed) throw new Error("Private group client closed");
  const group = change.group && {
    creator: change.group.session.creator,
    name: change.group.session.name,
    closed: change.group.session.closed,
    wire: new Uint8Array(encodeGroupState(change.group.session.state)),
  };
  if (state.outbox.size + (change.outgoing?.length ?? 0) > 256)
    throw new Error("Private group outbox capacity reached; pending work retained");
  const persistent = client.persistentState;
  if (!persistent && change.incoming && state.inbox.size >= 4096)
    throw new Error("Private group inbox capacity reached");
  persistent?.store.transaction(() => {
    if (group && change.group) persistent.write(`mls-group:v1:${change.group.id}`, group);
    if (change.incoming) persistent.write(`mls-inbox:v1:${change.incoming.key}`, change.incoming.record);
    for (const outgoing of change.outgoing ?? []) persistent.write(`mls-outbox:v1:${outgoing.nonce}`, outgoing);
    if (change.invitation) persistent.write(`mls-invite:v1:${change.invitation.key}`, change.invitation.record);
    if (change.consumeInvitation) persistent.store.delete(`mls-invite:v1:${change.consumeInvitation}`);
  });
  if (group && change.group) state.groups.set(change.group.id, group);
  if (change.incoming && !persistent) state.inbox.set(change.incoming.key, change.incoming.record);
  for (const outgoing of change.outgoing ?? []) state.outbox.set(outgoing.nonce, outgoing);
  if (change.invitation) state.packages.set(change.invitation.key, change.invitation.record);
  if (change.consumeInvitation) state.packages.delete(change.consumeInvitation);
}

function prepareDelivery(
  client: NexnetClient,
  state: GroupState,
  peers: string[],
  request: z.infer<typeof deliverySchema>["request"],
): z.infer<typeof deliverySchema> | undefined {
  const targets = peers.filter((peer) => peer !== client.identityHex);
  if (!targets.length) return undefined;
  if (state.outbox.size >= 256) throw new Error("Private group outbox capacity reached; pending work retained");
  return deliverySchema.parse({
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
    order: ++state.nextOrder,
    peers: targets,
    request,
  });
}

/** Retry sender-held obligations in order per peer; acknowledgements never discard another peer's work. */
export async function flushGroupDeliveries(client: NexnetClient): Promise<void> {
  const state = groupState(client);
  if (state.closed || !client.online) return;
  if (state.flushing) return state.flushing;
  const flushing = (async () => {
    const blocked = new Set<string>();
    for (;;) {
      const delivery = [...state.outbox.values()]
        .sort((a, b) => a.order - b.order)
        .find((item) => item.peers.some((peer) => !blocked.has(peer)));
      if (!delivery || state.closed || !client.online) return;
      await Promise.all(
        delivery.peers
          .filter((peer) => !blocked.has(peer))
          .map(async (peer) => {
            try {
              const reply = await state.transport.request(peer, delivery.request, delivery.nonce);
              if (reply.kind !== "accepted") throw new Error("Unexpected private group reply");
              await serialize(state, async () => {
                if (state.closed) return;
                const current = state.outbox.get(delivery.nonce);
                if (!current) return;
                const remaining = { ...current, peers: current.peers.filter((target) => target !== peer) };
                if (remaining.peers.length) {
                  client.persistentState?.write(`mls-outbox:v1:${delivery.nonce}`, remaining);
                  state.outbox.set(delivery.nonce, remaining);
                } else {
                  client.persistentState?.store.delete(`mls-outbox:v1:${delivery.nonce}`);
                  state.outbox.delete(delivery.nonce);
                }
              });
            } catch {
              blocked.add(peer);
            }
          }),
      );
    }
  })();
  state.flushing = flushing;
  try {
    await flushing;
  } finally {
    state.flushing = undefined;
  }
}

async function acknowledge(
  client: NexnetClient,
  state: GroupState,
  delivery: z.infer<typeof deliverySchema> | undefined,
): Promise<void> {
  await flushGroupDeliveries(client);
  if (delivery && state.outbox.has(delivery.nonce))
    throw new Error("Private group delivery is queued on this sender; it will retry after reconnect");
}

function memberIds(state: ClientState): string[] {
  return state.ratchetTree.flatMap((node) =>
    node?.nodeType === "leaf" && node.leaf.credential.credentialType === "basic"
      ? [toHex(node.leaf.credential.identity)]
      : [],
  );
}

async function receive(
  client: NexnetClient,
  state: GroupState,
  from: string,
  request: GroupRequest,
  nonce: string,
): Promise<GroupReply> {
  if (state.closed) throw new Error("Private group client closed");
  const key = `${from}:${nonce}`;
  const stored = client.persistentState?.store.get(`mls-inbox:v1:${key}`);
  const previous = stored ? inboxSchema.parse(client.codec.decode<unknown>(stored)) : state.inbox.get(key);
  if (previous) {
    if (toHex(client.codec.encode(previous.request)) !== toHex(client.codec.encode(request)))
      throw new Error("Private group request id was reused for different content");
    return previous.reply;
  }
  if (request.kind === "key_request") {
    if (!state.acceptingInvitations) throw new Error("Private group invitations are disabled");
    for (const [key, entry] of state.packages) {
      if (entry.expires > Date.now()) continue;
      client.persistentState?.store.delete(`mls-invite:v1:${key}`);
      state.packages.delete(key);
    }
    if (state.packages.size >= 32) throw new Error("Too many pending group invitations");
    const member = await generateMlsMember(new Uint8Array(client.identityId));
    const wire = toHex(encodeKeyPackage(member.publicPackage));
    const reply = { kind: "key_package", wire } satisfies GroupReply;
    commit(client, state, {
      incoming: { key, record: { request, reply, order: ++state.nextOrder } },
      invitation: {
        key,
        record: invitationSchema.parse({
          wire,
          peer: from,
          expires: Number(member.publicPackage.leafNode.lifetime.notAfter) * 1000,
          privatePackage: member.privatePackage,
        }),
      },
    });
    return reply;
  }
  const accepted = {
    key,
    record: { request, reply: { kind: "accepted" }, order: ++state.nextOrder },
  } satisfies NonNullable<Parameters<typeof commit>[2]["incoming"]>;
  if (request.kind === "membership") {
    let session = state.groups.has(request.groupId) ? getSession(state, request.groupId) : undefined;
    if (session?.closed) throw new Error("Group is closed");
    if (client.identityChain) {
      await client.identityChain.sync();
      if (client.identityChain.groupCreator(request.groupId) !== from) throw new Error("Unregistered group creator");
    }
    if (request.action === "add" && request.memberId === client.identityHex && request.welcome && request.keyPackage) {
      if (session?.state.groupActiveState.kind === "active") throw new Error("Group is already joined");
      if (!session && state.groups.size >= 128) throw new Error("Private group capacity reached");
      const invitation = [...state.packages.entries()].find(([, entry]) => entry.wire === request.keyPackage);
      if (!invitation || invitation[1].peer !== from || invitation[1].expires <= Date.now())
        throw new Error("Unrequested group welcome");
      const [invitationId, entry] = invitation;
      const joined = await mlsJoin(decodeWelcome(fromHex(request.welcome)), {
        identity: new Uint8Array(client.identityId),
        publicPackage: decodeKeyPackage(fromHex(entry.wire)),
        privatePackage: {
          initPrivateKey: new Uint8Array(entry.privatePackage.initPrivateKey),
          hpkePrivateKey: new Uint8Array(entry.privatePackage.hpkePrivateKey),
          signaturePrivateKey: new Uint8Array(entry.privatePackage.signaturePrivateKey),
        },
      });
      if (
        toHex(joined.groupContext.groupId) !== request.groupId ||
        !memberIds(joined).includes(from) ||
        memberIds(joined).length > 32
      )
        throw new Error("Welcome does not match the signed group invitation");
      session = { creator: from, name: "", closed: false, state: joined };
      commit(client, state, {
        group: { id: request.groupId, session },
        incoming: accepted,
        consumeInvitation: invitationId,
      });
    } else {
      if (!session || session.creator !== from) throw new Error("Only the group creator can change membership");
      session.state = await mlsProcessCommit(session.state, fromHex(request.commit));
      commit(client, state, { group: { id: request.groupId, session }, incoming: accepted });
    }
    return { kind: "accepted" };
  }
  const session = getSession(state, request.groupId);
  if (session.closed) throw new Error("Group is closed");
  if (!memberIds(session.state).includes(from)) throw new Error("Sender is not a group member");
  const result = await mlsDecrypt(session.state, fromHex(request.wire));
  session.state = result.state;
  const payload = payloadSchema.parse(client.codec.decode<unknown>(result.plaintext));
  if (payload.sender !== from) throw new Error("Group payload sender mismatch");
  if (payload.kind !== "message") {
    if (session.creator !== from) throw new Error("Only the group creator can change metadata or close it");
    if (payload.kind === "metadata") session.name = payload.name;
    else session.closed = true;
    commit(client, state, { group: { id: request.groupId, session }, incoming: accepted });
    return { kind: "accepted" };
  }
  commit(client, state, {
    group: { id: request.groupId, session },
    incoming: {
      key,
      record: { ...accepted.record, message: { groupId: request.groupId, text: payload.text, sender: from } },
    },
  });
  for (const callback of state.listeners.get(request.groupId) ?? []) {
    try {
      callback({ text: payload.text, senderId: fromHex(from) });
    } catch {
      client.emit("error", { message: "Private group message callback failed" });
    }
  }
  return { kind: "accepted" };
}

/** Enable signed online invitation exchange. Private MLS key material never leaves this client. */
export async function publishMlsKeyPackage(client: NexnetClient): Promise<void> {
  groupState(client).acceptingInvitations = true;
}

export function listGroupMembers(client: NexnetClient, groupId: GroupId): IdentityId[] {
  return memberIds(getSession(groupState(client), toHex(groupId)).state).map(fromHex);
}

export function groupInfo(
  client: NexnetClient,
  groupId: GroupId,
): { name: string; closed: boolean; creator: IdentityId } {
  const group = getSession(groupState(client), toHex(groupId));
  return { name: group.name, closed: group.closed, creator: fromHex(group.creator) };
}

/** Recover transport history; callbacks only notify the currently running process. */
export function groupInbox(client: NexnetClient, groupId: GroupId): GroupMessage[] {
  const state = groupState(client);
  const persistent = client.persistentState;
  const records = persistent
    ? persistent.store.keys("mls-inbox:v1:").map((key) => inboxSchema.parse(persistent.read<unknown>(key)))
    : [...state.inbox.values()];
  return records
    .sort((a, b) => a.order - b.order)
    .flatMap(({ message }) =>
      message?.groupId === toHex(groupId) ? [{ text: message.text, senderId: fromHex(message.sender) }] : [],
    );
}

export async function createGroup(client: NexnetClient, name: string, memberIds: IdentityId[]): Promise<GroupId> {
  const normalized = groupName.parse(name);
  const groupId = client.crypto.deriveId(DOMAIN_GROUP_ID, new TextEncoder().encode(normalized));
  if (client.identityChain) {
    await client.identityChain.sync();
    if (client.identityChain.groupCreator(toHex(groupId)) !== client.identityHex)
      throw new Error("The wallet must register this group's creator on the pinned chain before creating it");
  }
  const state = groupState(client);
  await serialize(state, async () => {
    if (state.groups.has(toHex(groupId))) throw new Error("Group is already joined");
    if (state.groups.size >= 128) throw new Error("Private group capacity reached");
    const member = await generateMlsMember(new Uint8Array(client.identityId));
    commit(client, state, {
      group: {
        id: toHex(groupId),
        session: {
          creator: client.identityHex,
          name: normalized,
          closed: false,
          state: await mlsCreateGroup(groupId, member),
        },
      },
    });
  });
  for (const memberId of memberIds) await addMember(client, groupId, memberId);
  return groupId;
}

export async function addMember(client: NexnetClient, groupId: GroupId, identityId: IdentityId): Promise<void> {
  const state = groupState(client);
  const group = toHex(groupId);
  const peer = toHex(identityId);
  const current = getSession(state, group);
  if (current.closed) throw new Error("Group is closed");
  if (current.creator !== client.identityHex) throw new Error("Only the group creator can change membership");
  const response = await state.transport.request(peer, { kind: "key_request" });
  if (response.kind !== "key_package") throw new Error("Member MLS key package is unavailable");
  const keyPackage = decodeKeyPackage(fromHex(response.wire));
  if (
    keyPackage.leafNode.credential.credentialType !== "basic" ||
    toHex(keyPackage.leafNode.credential.identity) !== peer
  )
    throw new Error("MLS key package belongs to another identity");
  const delivery = await serialize(state, async () => {
    const session = getSession(state, group);
    if (session.closed) throw new Error("Group is closed");
    if (memberIds(session.state).includes(peer)) throw new Error("Identity is already a group member");
    if (memberIds(session.state).length >= 32) throw new Error("Private group member capacity reached");
    const result = await mlsAddMember(session.state, keyPackage);
    session.state = result.state;
    const outgoing = prepareDelivery(client, state, memberIds(session.state), {
      kind: "membership",
      action: "add",
      groupId: group,
      memberId: peer,
      commit: toHex(encodeCommit(result.commit)),
      welcome: toHex(encodeWelcome(result.welcome)),
      keyPackage: response.wire,
    });
    const encrypted = await mlsEncrypt(
      session.state,
      client.codec.encode({
        kind: "metadata",
        name: session.name,
        sender: client.identityHex,
      }),
    );
    session.state = encrypted.state;
    const metadata = prepareDelivery(client, state, memberIds(session.state), {
      kind: "message",
      groupId: group,
      wire: toHex(encrypted.wire),
    });
    commit(client, state, {
      group: { id: group, session },
      outgoing: [...(outgoing ? [outgoing] : []), ...(metadata ? [metadata] : [])],
    });
    return metadata ?? outgoing;
  });
  await acknowledge(client, state, delivery);
}

export async function removeMember(client: NexnetClient, groupId: GroupId, identityId: IdentityId): Promise<void> {
  const state = groupState(client);
  const delivery = await serialize(state, async () => {
    const session = getSession(state, toHex(groupId));
    if (session.closed) throw new Error("Group is closed");
    if (session.creator !== client.identityHex) throw new Error("Only the group creator can change membership");
    if (toHex(identityId) === client.identityHex) throw new Error("The group creator cannot remove itself");
    const peers = memberIds(session.state);
    const nodeIndex = session.state.ratchetTree.findIndex(
      (node) =>
        node?.nodeType === "leaf" &&
        node.leaf.credential.credentialType === "basic" &&
        toHex(node.leaf.credential.identity) === toHex(identityId),
    );
    if (nodeIndex < 0) throw new Error("Group member does not exist");
    const result = await mlsRemoveMember(session.state, nodeIndex / 2);
    session.state = result.state;
    const outgoing = prepareDelivery(client, state, peers, {
      kind: "membership",
      action: "remove",
      groupId: toHex(groupId),
      memberId: toHex(identityId),
      commit: toHex(encodeCommit(result.commit)),
    });
    commit(client, state, { group: { id: toHex(groupId), session }, outgoing: outgoing ? [outgoing] : [] });
    return outgoing;
  });
  await acknowledge(client, state, delivery);
}

export async function sendGroupMessage(client: NexnetClient, groupId: GroupId, text: string): Promise<void> {
  if (!text || new TextEncoder().encode(text).length > 16_384) throw new Error("Group text must be 1-16384 bytes");
  await sendPayload(client, groupId, { kind: "message", text, sender: client.identityHex });
}

export async function renameGroup(client: NexnetClient, groupId: GroupId, name: string): Promise<void> {
  await sendPayload(client, groupId, { kind: "metadata", name: groupName.parse(name), sender: client.identityHex });
}

export async function closeGroup(client: NexnetClient, groupId: GroupId): Promise<void> {
  await sendPayload(client, groupId, { kind: "close", sender: client.identityHex });
}

async function sendPayload(
  client: NexnetClient,
  groupId: GroupId,
  payload: z.infer<typeof payloadSchema>,
): Promise<void> {
  const state = groupState(client);
  const delivery = await serialize(state, async () => {
    const session = getSession(state, toHex(groupId));
    if (session.closed) throw new Error("Group is closed");
    if (session.state.groupActiveState.kind !== "active") throw new Error("Removed from group");
    if (payload.kind !== "message" && session.creator !== client.identityHex)
      throw new Error("Only the group creator can change metadata or close it");
    const encrypted = await mlsEncrypt(session.state, client.codec.encode(payload));
    session.state = encrypted.state;
    if (payload.kind === "metadata") session.name = payload.name;
    if (payload.kind === "close") session.closed = true;
    const outgoing = prepareDelivery(client, state, memberIds(session.state), {
      kind: "message",
      groupId: toHex(groupId),
      wire: toHex(encrypted.wire),
    });
    const nonce = outgoing?.nonce ?? toHex(crypto.getRandomValues(new Uint8Array(32)));
    commit(client, state, {
      group: { id: toHex(groupId), session },
      outgoing: outgoing ? [outgoing] : [],
      incoming: {
        key: `${client.identityHex}:${nonce}`,
        record: {
          order: ++state.nextOrder,
          request: { kind: "message", groupId: toHex(groupId), wire: toHex(encrypted.wire) },
          reply: { kind: "accepted" },
          ...(payload.kind === "message"
            ? { message: { groupId: toHex(groupId), text: payload.text, sender: client.identityHex } }
            : {}),
        },
      },
    });
    return outgoing;
  });
  await acknowledge(client, state, delivery);
}

export function onGroupMessage(
  client: NexnetClient,
  groupId: GroupId,
  callback: (message: GroupMessage) => void,
): void {
  const state = groupState(client);
  const key = toHex(groupId);
  const listeners = state.listeners.get(key) ?? new Set();
  listeners.add(callback);
  state.listeners.set(key, listeners);
}
