import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DEVICE_LIMITS, deriveConversationId, type NexnetClient } from "@nexnet/client";
import { cdeEncode, fromHex, toHex } from "@nexnet/protocol";
import type { OutboundQueueItem } from "@nexnet/types";
import type { ChatMessage } from "./state";
import { checkRequest, requestHistory, sealHistory, transferCode, TransferError } from "./history-archive";

const prefix = "tui:history:v1:";
const directory = join(homedir(), ".nexnet-transfer");
const requestFile = "request.nx";
const archiveFile = "history.nx";
const maxBytes = 2 * 1024 * 1024;
const lifetime = DEFAULT_DEVICE_LIMITS.retentionMs;
const invalid = "Invalid or expired DM history.";
type Entry = Pick<ChatMessage, "id" | "createdAt" | "own" | "text"> & { storedAt: number };
type History = { peerHex: string; entries: Entry[] };
type LocalCopy = { owner: string; chain: string; peerHex: string; entry: Entry };

function file(name: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0)
    throw new TransferError("Use a private ~/.nexnet-transfer folder.");
  return join(directory, name);
}

function read(name: string): Buffer {
  const path = file(name);
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size < 1 || stat.size > (name === requestFile ? 4096 : maxBytes)) throw new Error();
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size) throw new Error();
      return bytes.subarray(0, stat.size);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new TransferError(`Check ${name} in ~/.nexnet-transfer.`);
  }
}

function write(name: string, bytes: Buffer) {
  if (bytes.length > maxBytes) throw new TransferError("History exceeds the 2 MiB file limit.");
  const path = file(name);
  try {
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  } catch {
    throw new TransferError(`Cannot save ${name}. Move any previous file first.`);
  }
  return transferCode(bytes);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function history(value: unknown, owner: string): History {
  const now = Date.now();
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 2 ||
    !("peerHex" in value) ||
    !("entries" in value)
  )
    throw new TransferError(invalid);
  const { peerHex, entries } = value;
  if (
    !isId(peerHex) ||
    peerHex === owner ||
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > DEFAULT_DEVICE_LIMITS.inbox
  )
    throw new TransferError(invalid);
  const ids = new Set<string>();
  for (const item of entries) {
    if (
      !item ||
      Object.keys(item).length !== 5 ||
      !isId(item.id) ||
      ids.has(item.id) ||
      typeof item.text !== "string" ||
      !item.text ||
      typeof item.own !== "boolean" ||
      !Number.isSafeInteger(item.createdAt) ||
      item.createdAt < 0 ||
      item.createdAt > now ||
      !Number.isSafeInteger(item.storedAt) ||
      item.storedAt <= now - lifetime ||
      item.storedAt > now
    )
      throw new TransferError(invalid);
    ids.add(item.id);
  }
  return { peerHex, entries };
}

// Select text from committed DM records only. The host owns sent text, not the transport queue.
function select(client: NexnetClient, peerHex: string): History {
  const state = client.persistentState!;
  const cutoff = Date.now() - lifetime;
  const conversation = toHex(deriveConversationId(client.crypto, client.identityId, fromHex(peerHex)));
  const entries: Entry[] = [];
  for (const { envelope, payload, receivedAt, contentExpired } of client.inbox()) {
    if (contentExpired || !receivedAt || receivedAt <= cutoff || payload.contentType !== "text" || !payload.text)
      continue;
    if (toHex(envelope.senderIdentityId) !== peerHex) continue;
    if (toHex(envelope.recipientIdentityId) !== client.identityHex || toHex(envelope.conversationId) !== conversation)
      throw new TransferError(invalid);
    entries.push({
      id: toHex(envelope.messageId),
      text: payload.text,
      own: false,
      createdAt: envelope.createdAt,
      storedAt: receivedAt,
    });
  }
  for (const name of state.store.keys("tui:outbox:")) {
    const saved = state.read<{ peerHex: string; message: ChatMessage }>(name);
    const { text, createdAt, own, senderHex } = saved.message;
    if (saved.peerHex !== peerHex || createdAt <= cutoff || !text) continue;
    const id = name.slice("tui:outbox:".length);
    const item = state.read<OutboundQueueItem>(`queue:${id}`);
    if (item.deliveryState !== "delivered") continue;
    if (
      !own ||
      senderHex !== client.identityHex ||
      toHex(item.messageId) !== id ||
      toHex(item.recipientIdentityId) !== peerHex ||
      !state.store.get(`receipt:${id}`)
    )
      throw new TransferError(invalid);
    entries.push({ id, text, own: true, createdAt, storedAt: createdAt });
  }
  if (!entries.length) throw new TransferError("No retained DM text to export.");
  return history({ peerHex, entries }, client.identityHex);
}

function display({ peerHex, entries }: History, owner: string) {
  return entries.map(({ id, text, own, createdAt }) => {
    const senderHex = own ? owner : peerHex;
    const message: ChatMessage = {
      id,
      text,
      own,
      createdAt,
      senderHex,
      senderName: senderHex.slice(0, 12),
      delivered: false,
      transferred: true,
    };
    return { peerHex, message };
  });
}

/** A transfer never creates inbox entries, receipts or retry obligations. Live records and tombstones win. */
export function transferredMessages(client: NexnetClient) {
  const state = client.persistentState!;
  const messages: ReturnType<typeof display> = [];
  for (const name of state.store.keys(prefix)) {
    const { owner, chain, peerHex, entry } = state.read<LocalCopy>(name);
    if (owner !== client.identityHex || chain !== client.identityChain?.id || name !== prefix + entry.id)
      throw new TransferError(invalid);
    if (
      entry.storedAt <= Date.now() - lifetime ||
      state.store.get(`inbox:${entry.id}`) ||
      state.store.get(`queue:${entry.id}`)
    ) {
      state.store.delete(name);
      continue;
    }
    messages.push(...display(history({ peerHex, entries: [entry] }, owner), owner));
  }
  return messages;
}

/** Confirm the exact reviewed request and selection. A newly arrived DM requires a new review. */
export function reviewExport(client: NexnetClient, peerHex: string) {
  const request = read(requestFile);
  checkRequest(client, request);
  const selected = select(client, peerHex);
  return {
    peerHex,
    count: selected.entries.length,
    code: transferCode(request),
    approve() {
      if (!request.equals(read(requestFile)) || JSON.stringify(selected) !== JSON.stringify(select(client, peerHex)))
        throw new TransferError("Request or messages changed. Review again.");
      return write(archiveFile, sealHistory(client, request, selected));
    },
  };
}

export function receiveHistory(client: NexnetClient) {
  const receiver = requestHistory(client);
  let code: string;
  try {
    code = write(requestFile, receiver.request);
  } catch (error) {
    receiver.close();
    throw error;
  }
  return {
    code,
    close: receiver.close,
    review() {
      const file = read(archiveFile);
      const { peerHex, entries } = history(receiver.open(file), client.identityHex);
      return {
        peerHex,
        count: entries.length,
        code: transferCode(file),
        approve() {
          if (!file.equals(read(archiveFile))) throw new TransferError("File changed. Review again.");
          const approved = history(receiver.open(file), client.identityHex);
          const state = client.persistentState!;
          const added = state.store.transaction(() => {
            const fresh: Entry[] = [];
            for (const entry of approved.entries) {
              if (state.store.get(`inbox:${entry.id}`) || state.store.get(`queue:${entry.id}`)) continue;
              const name = prefix + entry.id;
              const copy: LocalCopy = { owner: client.identityHex, chain: client.identityChain!.id, peerHex, entry };
              const previous = state.store.get(name);
              if (previous) {
                if (!Buffer.from(previous).equals(cdeEncode(copy)))
                  throw new TransferError("Conflicting local history. Nothing restored.");
                continue;
              }
              state.write(name, copy);
              fresh.push(entry);
            }
            return fresh;
          });
          receiver.close();
          return display({ peerHex, entries: added }, client.identityHex);
        },
      };
    },
  };
}
