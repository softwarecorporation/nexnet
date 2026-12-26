import { createSignal } from "solid-js";

// ── Screen routing ──────────────────────────────────────────────────

export type Screen = "login" | "chatList" | "dm" | "room" | "discover" | "profile" | "randomMatch" | "history";

const [screen, setScreen] = createSignal<Screen>("login");
export { screen };
export const navigate = setScreen;

// ── Identity ────────────────────────────────────────────────────────

export type LocalIdentity = {
  publicKeyHex: string;
  username: string;
} & ({ kind: "development"; secretKey: Uint8Array; publicKey: Uint8Array } | { kind: "chain" });

const [identity, setIdentity] = createSignal<LocalIdentity | null>(null);
export { identity, setIdentity };

// ── Connection ──────────────────────────────────────────────────────

export type ConnStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

const [connStatus, setConnStatus] = createSignal<ConnStatus>("disconnected");
export { connStatus, setConnStatus };

const [routingMode, setRoutingMode] = createSignal<"direct" | "private">("direct");
export { routingMode, setRoutingMode };

/** Why the connection is degraded (expired certificate, rejected auth, prekey publish failure); null when healthy. */
const [connProblem, setConnProblem] = createSignal<string | null>(null);
export { connProblem, setConnProblem };

// ── Messages ────────────────────────────────────────────────────────

export interface ChatMessage {
  id: string;
  senderHex: string;
  senderName: string;
  text: string;
  createdAt: number;
  /** Own DMs require a stored recipient receipt. Chain room posts require verified inclusion. */
  delivered: boolean;
  /** Display copy from another device. No local proof of delivery. */
  transferred?: true;
  /** An encrypted retry copy remains on this sender until a receipt arrives. */
  queued?: boolean;
  /** The send failed or could not be confirmed. */
  error?: string;
  own: boolean;
}

export interface Conversation {
  peerHex: string;
  peerName: string;
  messages: ChatMessage[];
  lastActivity: number;
  online: boolean;
}

const [conversations, setConversations] = createSignal<Conversation[]>([]);
export { conversations, setConversations };

// Tied copies have no arrival order on this device. Keep the local message as the latest preview.
export function compareHistory(a: ChatMessage, b: ChatMessage): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.transferred !== b.transferred) return a.transferred ? -1 : 1;
  return a.transferred ? a.id.localeCompare(b.id) : 0;
}

export function addMessage(peerHex: string, msg: ChatMessage) {
  setConversations((prev) => {
    const idx = prev.findIndex((c) => c.peerHex === peerHex);
    if (idx >= 0) {
      const updated = [...prev];
      const messages = updated[idx].messages.filter((m) => !m.transferred || m.id !== msg.id);
      const replacesCopy = messages.length !== updated[idx].messages.length;
      messages.push(msg);
      if (msg.transferred || replacesCopy) messages.sort(compareHistory);
      updated[idx] = {
        ...updated[idx],
        messages,
        lastActivity: messages.at(-1)!.createdAt,
      };
      return updated.sort((a, b) => b.lastActivity - a.lastActivity);
    }
    return [
      ...prev,
      {
        peerHex,
        peerName: msg.own ? peerHex.slice(0, 12) : msg.senderName,
        messages: [msg],
        lastActivity: msg.createdAt,
        online: false,
      },
    ].sort((a, b) => b.lastActivity - a.lastActivity);
  });
}

export function updateMessage(peerHex: string, id: string, patch: Partial<ChatMessage>) {
  setConversations((prev) =>
    prev.map((c) =>
      c.peerHex !== peerHex ? c : { ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) },
    ),
  );
}

// ── Active conversation ─────────────────────────────────────────────

const [activePeer, setActivePeer] = createSignal<string | null>(null);
export { activePeer, setActivePeer };

// ── Rooms ───────────────────────────────────────────────────────────

export interface Room {
  id: string;
  name: string;
  memberCount: number;
  messages: ChatMessage[];
  lastActivity: number;
}

const [rooms, setRooms] = createSignal<Room[]>([]);
export { rooms, setRooms };

export function addRoomMessage(roomId: string, msg: ChatMessage) {
  setRooms((prev) => {
    const idx = prev.findIndex((r) => r.id === roomId);
    if (idx >= 0) {
      const updated = [...prev];
      updated[idx] = {
        ...updated[idx],
        messages: [...updated[idx].messages, msg],
        lastActivity: msg.createdAt,
      };
      return updated.sort((a, b) => b.lastActivity - a.lastActivity);
    }
    return prev;
  });
}

export function updateRoomMessage(roomId: string, id: string, patch: Partial<ChatMessage>) {
  setRooms((prev) =>
    prev.map((r) =>
      r.id !== roomId ? r : { ...r, messages: r.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) },
    ),
  );
}

const [activeRoom, setActiveRoom] = createSignal<string | null>(null);
export { activeRoom, setActiveRoom };

// ── Presence ────────────────────────────────────────────────────────

const [onlinePeers, setOnlinePeers] = createSignal<Set<string>>(new Set());
export { onlinePeers, setOnlinePeers };

// ── Discovery ───────────────────────────────────────────────────────

export interface DiscoveredUser {
  identityHex: string;
  username: string;
  bio: string;
  interests: string[];
  /** null: no relay observation available; do not present a claimed status as fact. */
  online: boolean | null;
  /** Missing evidence is not an adverse rating; never publish scores or block history. */
  reputationEvidence?: "insufficient";
}

const [discoveredUsers, setDiscoveredUsers] = createSignal<DiscoveredUser[]>([]);
export { discoveredUsers, setDiscoveredUsers };

// ── Dev mode helpers ────────────────────────────────────────────────

let messageCounter = 0;
export function nextMsgId(): string {
  return `msg-${Date.now()}-${++messageCounter}`;
}
