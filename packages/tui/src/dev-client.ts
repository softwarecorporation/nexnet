/**
 * Client adapter — real @nexnet/crypto and @nexnet/client.
 * Ed25519 keypairs, XChaCha20-Poly1305 encryption, WebSocket relay.
 */

import { generateKeyPair, generateSigningKeyPair, cryptoProvider, randomBytes, sign } from "@nexnet/crypto";
import { chainFromEnv, type RoomPost } from "@nexnet/chain";
import { nativeChainCredential } from "@nexnet/agent/node-chain";
import { RoomSession } from "@nexnet/rooms";
import {
  NexnetClient,
  DiscoveryClient,
  DiscoveryRequestError,
  sendDirectMessage,
  joinRoom,
  sendRoomMessage,
  onRoomMessage,
  deriveRoomId,
  onDirectMessage,
  publishLocalPrekeys,
  DEVICE_CERT_LIFETIME_MS,
  DEFAULT_DEVICE_LIMITS,
  createPersistentClient,
  reauthorizePersistentClient,
  directNetwork,
  type ClientNetwork,
  type PersistentClientConfig,
} from "@nexnet/client";
import { createTorNetwork } from "@nexnet/client/tor";
import { cdeEncode, cdeDecode, fromHex, toHex, identityIdFromWallet, issueDeviceCert } from "@nexnet/protocol";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CborCdeCodec, DeviceCertificate, OutboundQueueItem } from "@nexnet/types";
import { referenceDeviceStorage } from "./device-storage";
import { receiveHistory, reviewExport, transferredMessages } from "./history-transfer";

import {
  identity,
  setIdentity,
  setConnStatus,
  setConnProblem,
  setRoutingMode,
  addMessage,
  compareHistory,
  addRoomMessage,
  updateMessage,
  updateRoomMessage,
  setOnlinePeers,
  onlinePeers,
  setRooms,
  setConversations,
  setDiscoveredUsers,
  setActivePeer,
  setActiveRoom,
  navigate,
  nextMsgId,
  type LocalIdentity,
  type ChatMessage,
  type DiscoveredUser,
} from "./state";

// ── Codec singleton ─────────────────────────────────────────────────

const codec: CborCdeCodec = { encode: cdeEncode, decode: cdeDecode };

// ── Client singleton ────────────────────────────────────────────────

let client: NexnetClient | null = null;
let chainSession: RoomSession | null = null;
let chainRefresh: ReturnType<typeof setInterval> | undefined;
let connecting: AbortController | null = null;
let closing: Promise<void> = Promise.resolve();
const chainRooms = new Map<string, string>();
const pendingPosts = new Map<string, { roomId: string; message: ChatMessage }>();

/** Own DMs awaiting a delivery receipt: message id hex → where it is shown. */
const awaitingReceipt = new Map<string, { peerHex: string; id: string }>();

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^prekey publish failed: /, "");
}

// A host credential prompt may outlive the session. Don't hold the SQLite lock for its reply.
async function waitForAuthorization<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await Promise.race([start(), cancelled.promise]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// ── Public API ──────────────────────────────────────────────────────

export function generateIdentity(): LocalIdentity {
  if (
    chainFromEnv({
      NEXNET_CHAIN_ENDPOINT: process.env.NEXNET_CHAIN_ENDPOINT,
      NEXNET_CHAIN_GENESIS: process.env.NEXNET_CHAIN_GENESIS,
    })
  )
    throw new Error("Use your wallet-approved credential to sign in to the chain");
  const kp = generateSigningKeyPair();
  // Relays and services only accept an identity id derived from the root key.
  const identityId = identityIdFromWallet(kp.publicKey);
  const identityIdHex = hexEncode(identityId);

  const id: LocalIdentity = {
    kind: "development",
    publicKeyHex: identityIdHex,
    secretKey: kp.secretKey,
    publicKey: kp.publicKey,
    username: identityIdHex.slice(0, 12),
  };
  setIdentity(id);
  return id;
}

/**
 * Connect to a relay. `presenceUrl` hosts X3DH prekey bundles; without it DMs
 * cannot open sessions with peers in other processes.
 */
export async function connectDev(
  relayUrl: string,
  presenceUrl: string | undefined = process.env.NEXNET_PRESENCE_URL,
  deviceStorage?: Pick<PersistentClientConfig, "storagePath" | "unlockKey">,
): Promise<void> {
  let id = identity();
  const previousClose = disconnectDev();
  const attempt = new AbortController();
  connecting = attempt;
  setConnStatus("connecting");
  await previousClose;
  attempt.signal.throwIfAborted();
  const setupDone = Promise.withResolvers<void>();
  const deviceKey = generateSigningKeyPair();
  const deviceId = randomBytes(32);
  const now = Date.now();
  let prepared: NexnetClient | undefined;
  let chain: ReturnType<typeof chainFromEnv> = null;
  try {
    const route =
      process.env.NEXNET_TOR_PROXY === undefined ? directNetwork : createTorNetwork(process.env.NEXNET_TOR_PROXY);
    const network: ClientNetwork = {
      ...route,
      fetch(url, options) {
        const signal = options?.signal ? AbortSignal.any([attempt.signal, options.signal]) : attempt.signal;
        signal.throwIfAborted();
        return route.fetch(url, { ...options, signal });
      },
    };
    chain = chainFromEnv(
      {
        NEXNET_CHAIN_ENDPOINT: process.env.NEXNET_CHAIN_ENDPOINT,
        NEXNET_CHAIN_GENESIS: process.env.NEXNET_CHAIN_GENESIS,
      },
      network.fetch,
    );
    if (chain) {
      const authority = chain;
      const credential = nativeChainCredential();
      if (!credential) throw new Error("Set NEXNET_IDENTITY and a wallet-approved NEXNET_SSH_KEY");
      const storage = deviceStorage
        ? { ...deviceStorage, unlockKey: new Uint8Array(deviceStorage.unlockKey) }
        : await referenceDeviceStorage(chain.id, credential.identity);
      const authorize = (previous: DeviceCertificate, issuedAt: number, signer: (message: Uint8Array) => Uint8Array) =>
        waitForAuthorization(attempt.signal, () =>
          authority.certifyDeviceWithCredential({
            identity: credential.identity,
            authorization: {
              ...credential.authorization,
              sign: (challenge) => {
                attempt.signal.throwIfAborted();
                return credential.authorization.sign(challenge);
              },
            },
            device: {
              deviceId: toHex(previous.deviceId),
              publicKey: toHex(previous.deviceSigningPublicKey),
              encryptionPublicKey: toHex(previous.deviceEncryptionPublicKey),
              issuedAt,
              expiresAt: issuedAt + DEVICE_CERT_LIFETIME_MS,
              capabilities: previous.capabilities,
            },
            sign: async (message) => {
              attempt.signal.throwIfAborted();
              return toHex(signer(new TextEncoder().encode(message)));
            },
          }),
        );
      try {
        attempt.signal.throwIfAborted();
        // The store can be locked before there is a connected client to close.
        closing = setupDone.promise;
        const config: PersistentClientConfig = {
          ...storage,
          crypto: cryptoProvider,
          codec,
          relayUrl,
          presenceUrl,
          network,
          identityChain: chain,
        };
        if (existsSync(join(storage.storagePath, "device.db"))) {
          prepared = await reauthorizePersistentClient(config, fromHex(credential.identity), authorize);
        } else {
          const encryption = generateKeyPair();
          try {
            const previous: DeviceCertificate = {
              accountId: fromHex(credential.identity),
              deviceId,
              deviceSigningPublicKey: deviceKey.publicKey,
              deviceEncryptionPublicKey: encryption.publicKey,
              issuedAt: now,
              expiresAt: now + DEVICE_CERT_LIFETIME_MS,
              capabilities: 1,
              rootSignature: new Uint8Array(),
            };
            const signer = (message: Uint8Array) => sign(deviceKey.secretKey, message);
            const certificate = await authorize(previous, now, signer);
            prepared = createPersistentClient(
              {
                ...config,
                renewDeviceCertificate: (cert, issuedAt) =>
                  authorize(cert, issuedAt, (message) => {
                    if (!prepared?.deviceSigningSecretKey) throw new Error("Device is not open");
                    return sign(prepared.deviceSigningSecretKey, message);
                  }),
              },
              {
                identityId: fromHex(credential.identity),
                deviceId,
                chainId: chain.id,
                deviceSigningSecretKey: deviceKey.secretKey,
                deviceSigningPublicKey: deviceKey.publicKey,
                deviceCertificate: certificate,
              },
            );
          } finally {
            encryption.secretKey.fill(0);
          }
        }
        prepared.persistentState!.configureLimits(DEFAULT_DEVICE_LIMITS);
        const session = await waitForAuthorization(attempt.signal, () =>
          RoomSession.connectWithCredential(authority, { ...credential, signal: attempt.signal }),
        );
        attempt.signal.throwIfAborted();
        if (!hasDeviceAccess(prepared)) throw new Error(accessEnded);
        chainSession = session;
        restorePrivateHistory(prepared);
        id = { kind: "chain", publicKeyHex: credential.identity, username: credential.identity.slice(0, 12) };
      } finally {
        storage.unlockKey.fill(0);
      }
    } else {
      if (!id || id.kind !== "development") throw new Error("generate a development identity first");
      const local = id;
      const identityId = identityIdFromWallet(local.publicKey);
      const deviceCertificate = issueDeviceCert(
        local.secretKey,
        deviceKey.publicKey,
        generateKeyPair().publicKey,
        deviceId,
        identityId,
        now,
        now + DEVICE_CERT_LIFETIME_MS,
        1,
      );
      prepared = new NexnetClient({
        identityId,
        signingSecretKey: local.secretKey,
        rootPublicKey: local.publicKey,
        deviceCertificate,
        renewDeviceCertificate: async (certificate, issuedAt) =>
          issueDeviceCert(
            local.secretKey,
            certificate.deviceSigningPublicKey,
            certificate.deviceEncryptionPublicKey,
            certificate.deviceId,
            certificate.accountId,
            issuedAt,
            issuedAt + DEVICE_CERT_LIFETIME_MS,
            certificate.capabilities,
          ),
        deviceId,
        crypto: cryptoProvider,
        codec,
        relayUrl,
        presenceUrl,
        network,
        storagePath: mkdtempSync(join(tmpdir(), "nexnet-tui-")),
        deviceSigningSecretKey: deviceKey.secretKey,
        deviceSigningPublicKey: deviceKey.publicKey,
      });
    }
  } catch (error) {
    await prepared?.close();
    prepared?.deviceSigningSecretKey?.fill(0);
    deviceKey.secretKey.fill(0);
    if (connecting === attempt) void disconnectDev(errorText(error));
    throw error;
  } finally {
    setupDone.resolve();
  }
  if (!id || !prepared) throw new Error("Sign-in did not return an identity");
  if (prepared.deviceSigningSecretKey !== deviceKey.secretKey) deviceKey.secretKey.fill(0);
  client = prepared;
  const active = client;
  setIdentity(id);
  setRoutingMode(active.network.mode);
  setConnProblem(null);

  // Status follows the real connection, not the last successful connect.
  active.on("connected", () => {
    if (client !== active) return;
    setConnStatus("connected");
    setConnProblem(null);
  });
  active.on("disconnected", () => {
    if (client !== active) return;
    setOnlinePeers(new Set<string>());
    setConnStatus("reconnecting");
  });
  active.on("reconnecting", () => {
    if (client !== active) return;
    setConnStatus("reconnecting");
  });
  active.on("auth_failed", (data) => {
    if (client !== active) return;
    const message = typeof data === "object" && data && "message" in data ? data.message : null;
    void disconnectDev(typeof message === "string" ? message : "Relay rejected authentication. Sign in again.");
  });
  active.on("error", (data) => {
    const event = data as { type?: string; message?: string };
    if (client === active && event.type === "prekey_publish_failed") {
      setConnProblem(`prekey republish failed (${errorText(new Error(event.message))})`);
    } else if (client === active && event.type === "device_certificate_renewal_failed") {
      setConnProblem(`device certificate renewal failed (${event.message})`);
    }
  });

  // Listen before connecting and publishing prekeys, so an early DM or receipt is not dropped.
  client.on("verified_delivery_receipt", (data) => {
    if (client !== active) return;
    const receipt = data as { from?: unknown; messageId?: Uint8Array | null };
    if (!receipt.messageId) return;
    const key = hexEncode(receipt.messageId);
    const pending = awaitingReceipt.get(key);
    // The queue verifies the recipient's signature before confirming delivery.
    if (!pending || receipt.from !== pending.peerHex) return;
    awaitingReceipt.delete(key);
    updateMessage(pending.peerHex, pending.id, { delivered: true, queued: false, error: undefined });
  });

  onDirectMessage(client, (envelope, payload) => {
    if (client !== active) return;
    const authorHex = hexEncode(envelope.senderIdentityId);
    const msg: ChatMessage = {
      id: hexEncode(envelope.messageId),
      senderHex: authorHex,
      senderName: authorHex.slice(0, 12),
      text: payload.text ?? "[non-text message]",
      createdAt: envelope.createdAt,
      delivered: true,
      own: false,
    };
    addMessage(authorHex, msg);
  });

  // Subscribe before connect: the initial authenticated snapshot can arrive immediately.
  setOnlinePeers(new Set<string>());
  client.on("presence", (data) => {
    if (client !== active) return;
    const p = data as { identityId?: string; status?: string };
    if (!p.identityId) return;
    const peers = new Set(onlinePeers());
    if (p.status === "online") peers.add(p.identityId);
    else if (p.status === "offline") peers.delete(p.identityId);
    setOnlinePeers(peers);
  });

  try {
    await active.connect();
    attempt.signal.throwIfAborted();
  } catch (error) {
    if (client === active) await disconnectDev(errorText(error));
    throw error;
  }

  // Rooms only need the relay; a presence failure must not drop the session,
  // but peers cannot open new DM sessions to us until a publish succeeds.
  if (active.presenceUrl) {
    await publishLocalPrekeys(active).catch(
      (error: unknown) =>
        client === active &&
        setConnProblem(`prekey publish failed (${errorText(error)}); peers cannot start DMs with you`),
    );
  }
  attempt.signal.throwIfAborted();

  setConnStatus("connected");

  // Subscribe to default rooms
  const defaultRooms = ["general", "dev"];
  if (chain && chainSession) {
    for (const name of defaultRooms) chainRooms.set(hexEncode(deriveRoomId(active.crypto, name)), name);
    refreshChainRooms(chainSession);
    const session = chainSession;
    let refreshing = false;
    chainRefresh = setInterval(() => {
      if (refreshing || chainSession !== session) return;
      refreshing = true;
      void chain
        .sync()
        .then(
          () => {
            if (checkSession(active)) refreshChainRooms(session);
          },
          (error: unknown) => {
            if (chainSession === session) setConnProblem(`Chain refresh failed (${errorText(error)})`);
          },
        )
        .finally(() => {
          refreshing = false;
        });
    }, 5000);
    return;
  }
  for (const name of defaultRooms) {
    const roomId = deriveRoomId(active.crypto, name);
    const roomIdHex = hexEncode(roomId);
    await joinRoom(active, name);
    attempt.signal.throwIfAborted();

    setRooms((prev) => {
      if (prev.some((r) => r.id === roomIdHex)) return prev;
      return [
        ...prev,
        {
          id: roomIdHex,
          name: `#${name}`,
          memberCount: 0,
          messages: [],
          lastActivity: Date.now(),
        },
      ];
    });

    onRoomMessage(active, roomId, (event) => {
      if (client !== active) return;
      const payload = codec.decode<{ text?: string }>(
        typeof event.payload === "object" && event.payload instanceof Uint8Array ? event.payload : new Uint8Array(),
      );
      const authorHex = hexEncode(event.authorIdentityId);
      const own = authorHex === id.publicKeyHex;
      const msg: ChatMessage = {
        id: nextMsgId(),
        senderHex: authorHex,
        senderName: own ? id.username : authorHex.slice(0, 12),
        text: payload.text ?? "",
        createdAt: event.createdAt,
        delivered: true,
        own,
      };
      addRoomMessage(roomIdHex, msg);
    });
  }
}

const accessEnded = "Device access expired or was revoked. Sign in again.";

/** Read the verified checkpoint, never infer revocation from a failed request. */
function hasDeviceAccess(active: NexnetClient): boolean {
  if (!active.identityChain) return true;
  const recorded = active.identityChain.deviceCertificate(active.identityId, active.deviceId);
  return (
    !!recorded &&
    !!active.deviceSigningPublicKey &&
    toHex(recorded.deviceSigningPublicKey) === toHex(active.deviceSigningPublicKey)
  );
}

function checkSession(active: NexnetClient): boolean {
  if (client !== active) return false;
  if (hasDeviceAccess(active)) return true;
  void disconnectDev(accessEnded);
  return false;
}

function refreshChainRooms(session: RoomSession): void {
  if ([...pendingPosts.values()].some(({ message }) => message.error === undefined)) return;
  const message = (post: RoomPost): ChatMessage => ({
    id: post.id,
    senderHex: post.identity,
    senderName: post.username ?? post.identity.slice(0, 12),
    text: post.text,
    createdAt: post.at,
    delivered: true,
    own: post.identity === session.identity,
  });
  setRooms(
    [...chainRooms].map(([id, name]) => {
      const messages = session.chain.messages(name, 200).map(message);
      for (const pending of pendingPosts.values()) if (pending.roomId === id) messages.push(pending.message);
      return { id, name: `#${name}`, memberCount: 0, messages, lastActivity: messages.at(-1)?.createdAt ?? 0 };
    }),
  );
}

function restorePrivateHistory(active: NexnetClient): void {
  const state = active.persistentState!;
  awaitingReceipt.clear();
  setConversations([]);
  const messages = transferredMessages(active);
  for (const { envelope, payload, contentExpired } of active.inbox()) {
    const peerHex = hexEncode(envelope.senderIdentityId);
    messages.push({
      peerHex,
      message: {
        id: hexEncode(envelope.messageId),
        senderHex: peerHex,
        senderName: peerHex.slice(0, 12),
        text: contentExpired ? "[message content expired]" : (payload.text ?? "[non-text message]"),
        createdAt: envelope.createdAt,
        delivered: true,
        own: false,
      },
    });
  }
  for (const name of state.store.keys("tui:outbox:")) {
    const saved = state.read<{ peerHex: string; message: ChatMessage }>(name);
    const messageId = name.slice("tui:outbox:".length);
    const item = state.read<OutboundQueueItem>(`queue:${messageId}`);
    const delivered = item.deliveryState === "delivered";
    messages.push({ ...saved, message: { ...saved.message, delivered, queued: !delivered } });
    if (!delivered) awaitingReceipt.set(messageId, { peerHex: saved.peerHex, id: saved.message.id });
  }
  messages.sort((a, b) => compareHistory(a.message, b.message));
  for (const { peerHex, message } of messages) addMessage(peerHex, message);
}

function historyClient() {
  if (!client?.identityChain || !client.persistentState || !checkSession(client)) throw new Error(accessEnded);
  return client;
}

export function requestDevHistory() {
  return receiveHistory(historyClient());
}

export function reviewDevExport(peerHex: string) {
  return reviewExport(historyClient(), peerHex);
}

export function sendDevMessage(recipientHex: string, text: string): Promise<ChatMessage> {
  const id = identity();
  const active = client;
  if (!id || !active) throw new Error("not connected");

  const msg: ChatMessage = {
    id: nextMsgId(),
    senderHex: id.publicKeyHex,
    senderName: id.username,
    text,
    createdAt: Date.now(),
    delivered: false,
    own: true,
  };

  addMessage(recipientHex, msg);

  // Delivered only when the recipient's receipt arrives; failures stay visible.
  return sendDirectMessage(
    active,
    hexDecode(recipientHex),
    text,
    undefined,
    active.persistentState
      ? {
          commitMetadata(messageId) {
            active.persistentState!.write(`tui:outbox:${hexEncode(messageId)}`, {
              peerHex: recipientHex,
              message: msg,
            });
            awaitingReceipt.set(hexEncode(messageId), { peerHex: recipientHex, id: msg.id });
          },
        }
      : undefined,
  ).then(
    (messageId) => {
      // The sender's durable queue retains the encrypted message while a peer
      // is offline. Lack of a receipt means queued, not lost or delivered.
      const key = hexEncode(messageId);
      if (client !== active) return { ...msg, queued: true };
      const delivered = active.persistentState
        ? active.persistentState.read<OutboundQueueItem>(`queue:${key}`).deliveryState === "delivered"
        : false;
      if (!delivered) awaitingReceipt.set(key, { peerHex: recipientHex, id: msg.id });
      updateMessage(recipientHex, msg.id, { delivered, queued: !delivered });
      return { ...msg, delivered, queued: !delivered };
    },
    (error: unknown) => {
      if (!checkSession(active)) return { ...msg, error: "Account disconnected before sending" };
      const reason = error instanceof Error ? error.message : "send failed";
      // Without a presence service, peers in other processes are unreachable; say so.
      const failed = {
        ...msg,
        error: active.presenceUrl
          ? reason
          : `NEXNET_PRESENCE_URL is not set, so this peer's prekeys cannot be fetched (${reason})`,
      };
      updateMessage(recipientHex, msg.id, { error: failed.error });
      return failed;
    },
  );
}

export function sendDevRoomMessage(roomId: string, text: string): Promise<ChatMessage> {
  const id = identity();
  const active = client;
  if (!id || !active) throw new Error("not connected");

  const msg: ChatMessage = {
    id: nextMsgId(),
    senderHex: id.publicKeyHex,
    senderName: id.username,
    text,
    createdAt: Date.now(),
    delivered: false,
    own: true,
  };

  const session = chainSession;
  if (active.identityChain) {
    const name = chainRooms.get(roomId);
    if (!session || !name) throw new Error("Reconnect to this chain room before posting");
    // Re-entering a failed draft in this room replaces its local error, never an in-flight or confirmed post.
    const retry = [...pendingPosts.values()].findLast(
      (pending) => pending.roomId === roomId && pending.message.error !== undefined && pending.message.text === text,
    );
    if (retry) {
      pendingPosts.delete(retry.message.id);
      updateRoomMessage(roomId, retry.message.id, { ...msg, error: undefined });
    } else addRoomMessage(roomId, msg);
    pendingPosts.set(msg.id, { roomId, message: msg });
    return session.post(name, text).then(
      (post) => {
        if (checkSession(active)) {
          pendingPosts.delete(msg.id);
          updateRoomMessage(roomId, msg.id, { id: post.id, createdAt: post.at, delivered: true });
          refreshChainRooms(session);
        }
        return { ...msg, id: post.id, delivered: true };
      },
      (error: unknown) => {
        const failed = { ...msg, error: errorText(error) };
        if (checkSession(active)) {
          pendingPosts.set(msg.id, { roomId, message: failed });
          updateRoomMessage(roomId, msg.id, failed);
          refreshChainRooms(session);
        }
        return failed;
      },
    );
  }
  addRoomMessage(roomId, msg);

  return sendRoomMessage(active, hexDecode(roomId), text).then(
    () => {
      updateRoomMessage(roomId, msg.id, { delivered: true });
      return { ...msg, delivered: true };
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : "send failed";
      updateRoomMessage(roomId, msg.id, { error: message });
      return { ...msg, error: message };
    },
  );
}

async function withDiscovery<T>(
  operation: (discovery: DiscoveryClient, active: NexnetClient) => Promise<T>,
): Promise<T> {
  const active = client;
  if (!active) throw new Error("Sign in before using discovery");
  const url = process.env.NEXNET_DISCOVERY_URL;
  if (!url) throw new Error("Set NEXNET_DISCOVERY_URL to a discovery service, then retry");
  try {
    const result = await operation(new DiscoveryClient(active, { url }), active);
    if (checkSession(active)) return result;
  } catch (error) {
    if (checkSession(active)) throw error;
  }
  throw new Error("Account disconnected during discovery; sign in and retry");
}

export function searchDiscovery(query: { by: "interest" | "language"; value: string }): Promise<DiscoveredUser[]> {
  return withDiscovery(async (discovery, active) => {
    const profiles =
      query.by === "language"
        ? await discovery.searchByLanguage(query.value)
        : await discovery.searchByInterest(query.value);
    return profiles
      .filter((profile) => profile.identityId !== active.identityHex)
      .map((profile) => ({
        identityHex: profile.identityId,
        username: profile.username ?? "No username",
        bio: profile.bio ?? "",
        interests: profile.interests,
        online: profile.online,
        reputationEvidence: profile.reputationEvidence,
      }));
  });
}

export function loadDiscoveryProfile() {
  return withDiscovery((discovery, active) => discovery.profile(active.identityHex));
}

export function publishDiscoveryProfile(input: { bio: string; interests: string[]; languages: string[] }) {
  return withDiscovery((discovery, active) =>
    discovery.publishProfile({
      ...input,
      ...(active.identityChain ? {} : { username: active.identityHex.slice(0, 12) }),
    }),
  );
}

export function removeDiscoveryProfile() {
  return withDiscovery((discovery) => discovery.removeProfile());
}

export function requestRandomMatch(exclude: string[]): Promise<DiscoveredUser | null> {
  return withDiscovery(async (discovery, active) => {
    if (active.network.mode !== "private")
      throw new Error("Random matching requires the private route. Set NEXNET_TOR_PROXY and sign in again.");
    const profile = await discovery.profile(active.identityHex);
    if (client !== active) throw new Error("Account disconnected during discovery; sign in and retry");
    if (!profile || (!profile.interests.length && !profile.languages.length))
      throw new Error("Publish interest tags or languages in your public profile before matching.");
    try {
      const match = await discovery.randomMatch({
        interests: profile.interests,
        languages: profile.languages,
        exclude: exclude.slice(-256),
      });
      return match
        ? {
            identityHex: match.identityId,
            username: match.username ?? "No username",
            bio: match.bio ?? "",
            interests: match.interests,
            online: true,
            reputationEvidence: match.reputationEvidence,
          }
        : null;
    } catch (error) {
      if (error instanceof DiscoveryRequestError && error.status === 429)
        throw new Error(
          error.retryAfterMs === undefined
            ? "Matching is rate-limited. Wait before trying again."
            : `Matching is rate-limited. Try again in ${Math.ceil(error.retryAfterMs / 1000)} seconds.`,
        );
      throw error;
    }
  });
}

export function blockDiscoveryIdentity(identityHex: string) {
  return withDiscovery((discovery) => discovery.block(identityHex));
}

export function disconnectDev(problem: string | null = null): Promise<void> {
  const active = client;
  client = null;
  connecting?.abort();
  connecting = null;
  clearInterval(chainRefresh);
  chainRefresh = undefined;
  chainSession?.disconnect();
  chainSession = null;
  chainRooms.clear();
  pendingPosts.clear();
  awaitingReceipt.clear();
  if (active) {
    closing = active.close().finally(() => active.deviceSigningSecretKey?.fill(0));
  }
  setIdentity(null);
  setActivePeer(null);
  setActiveRoom(null);
  setRooms([]);
  setConversations([]);
  setConnProblem(problem);
  setConnStatus("disconnected");
  setOnlinePeers(new Set<string>());
  setDiscoveredUsers([]);
  navigate("login");
  return closing;
}

// ── Hex helpers ─────────────────────────────────────────────────────

function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexDecode(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}
