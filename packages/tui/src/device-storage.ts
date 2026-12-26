import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chainFromEnv } from "@nexnet/chain";
import { hex32 } from "@nexnet/chain/protocol";
import { readOsSecret32 } from "@nexnet/client";
import { randomBytes } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";

function location(chainId: string, identity: string) {
  const storagePath = resolve(
    process.env.NEXNET_DEVICE_DIR ?? join(homedir(), ".local", "share", "nexnet", chainId, identity),
  );
  const directoryId = createHash("sha256").update(storagePath).digest("hex");
  return {
    storagePath,
    secret: {
      service: process.env.NEXNET_DEVICE_SECRET_SERVICE ?? "nexnet",
      name: process.env.NEXNET_DEVICE_SECRET_NAME ?? `device:${chainId}:${identity}:${directoryId}`,
    },
  };
}

export async function referenceDeviceStorage(chainId: string, identity: string) {
  const { storagePath, secret } = location(chainId, identity);
  try {
    return { storagePath, unlockKey: await readOsSecret32(secret) };
  } catch (cause) {
    throw new Error(
      "Cannot unlock private history. Run the device:setup command with these chain settings, or unlock your OS keychain. Existing history is never replaced.",
      { cause },
    );
  }
}

if (import.meta.main) {
  const chain = chainFromEnv({
    NEXNET_CHAIN_ENDPOINT: process.env.NEXNET_CHAIN_ENDPOINT,
    NEXNET_CHAIN_GENESIS: process.env.NEXNET_CHAIN_GENESIS,
  });
  if (!chain) throw new Error("Set the pinned chain endpoint and genesis before setting up private storage");
  const identity = hex32.parse(process.env.NEXNET_IDENTITY);
  const { storagePath, secret } = location(chain.id, identity);
  mkdirSync(storagePath, { recursive: true, mode: 0o700 });
  const lock = new Database(join(storagePath, "device.lock"));
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    const existing = await Bun.secrets.get(secret);
    if (existing !== null) {
      const key = await readOsSecret32(secret);
      key.fill(0);
    } else {
      if (existsSync(join(storagePath, "device.db")))
        throw new Error(
          "Private history already exists but its OS secret is missing. Restore that secret; no replacement was generated.",
        );
      const key = randomBytes(32);
      try {
        await Bun.secrets.set({ ...secret, value: toHex(key) });
      } finally {
        key.fill(0);
      }
    }
    process.stdout.write("Encrypted device storage is ready. The wallet root key stays in your wallet.\n");
  } finally {
    lock.close();
  }
}
