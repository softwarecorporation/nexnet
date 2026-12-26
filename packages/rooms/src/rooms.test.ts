import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair, sign } from "@nexnet/crypto";
import { sshFingerprint, toHex } from "@nexnet/protocol";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ChainNode } from "@nexnet/chain/node";
import { Inauguration } from "../../chain/src/inauguration.js";
import { NexnetChain, RoomSession, ethereumWallet, type RootSigner } from "./index.js";
import { resolve } from "node:path";

const binary = process.env.NEXNET_IN_BINARY ?? Bun.which("in");
describe.skipIf(!binary)("embeddable room library against a real chain and .in executor", () => {
  test("Ethereum and native-wallet clients exchange room posts; disconnected sessions cannot post", async () => {
    const validator = generateSigningKeyPair();
    const native = generateSigningKeyPair();
    const ethereum = privateKeyToAccount(generatePrivateKey());
    let walletConnected = true;
    let cancelApproval: (() => void) | null = null;
    const root: RootSigner = {
      account: { kind: "ed25519", publicKey: toHex(native.publicKey) },
      sign: async (message) => {
        cancelApproval?.();
        return toHex(sign(native.secretKey, new TextEncoder().encode(message)));
      },
    };
    const wallet = await ethereumWallet({
      async request({ method, params }) {
        if (method === "eth_requestAccounts" || method === "eth_accounts")
          return walletConnected ? [ethereum.address] : [];
        if (method === "personal_sign" && typeof params?.[0] === "string" && params[0].startsWith("0x"))
          return ethereum.signMessage({ message: { raw: params[0] as `0x${string}` } });
        throw new Error("Unexpected wallet request");
      },
    });
    const node = await ChainNode.open({
      database: ":memory:",
      network: "rooms-integration",
      owner: null,
      validatorSecret: validator.secretKey,
      inauguration: new Inauguration(
        binary!,
        process.env.NEXNET_TEST_WORK_DIR ?? resolve(import.meta.dir, "../../../../chain-tests"),
      ),
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => node.fetch(req) });
    const a = new NexnetChain({ url: server.url.origin, genesis: node.genesis });
    const b = new NexnetChain({ url: server.url.origin, genesis: node.genesis });
    let first: RoomSession | undefined;
    let second: RoomSession | undefined;
    try {
      first = await RoomSession.connect(a, root);
      second = await RoomSession.connect(b, wallet);
      expect(first.canManageIdentity).toBe(true);
      expect(first.identity).not.toBe(second.identity);
      await first.post("software.rust", "Hello from native wallet");
      await second.post("software.rust", "Hello from Ethereum wallet");
      await a.sync();
      expect(a.messages("software.rust").map((m) => m.text)).toEqual([
        "Hello from native wallet",
        "Hello from Ethereum wallet",
      ]);
      expect(a.messages("other.room")).toEqual([]);
      const simultaneous = await Promise.all([
        first.post("software.rust", "Native concurrent post"),
        second.post("software.rust", "Ethereum concurrent post"),
      ]);
      expect(simultaneous.map((post) => post.text)).toEqual(["Native concurrent post", "Ethereum concurrent post"]);
      expect(simultaneous[0]?.identity).toBe(first.identity);
      expect(simultaneous[1]?.identity).toBe(second.identity);
      await expect(second.claimUsername("max")).rejects.toMatchObject({ rule: 4 });
      await second.revoke();
      await expect(second.post("software.rust", "after disconnect")).rejects.toThrow("Connect your wallet");
      const before = first.identity;
      first.disconnect();
      expect(first.canManageIdentity).toBe(false);
      first = await RoomSession.connect(a, root);
      expect(first.identity).toBe(before);
      const approval = new AbortController();
      const credential = {
        kind: "ssh",
        id: sshFingerprint(native.publicKey),
        publicKey: toHex(native.publicKey),
      } as const;
      const checkpoint = a.checkpoint();
      cancelApproval = () => approval.abort();
      await expect(first.registerCredential(credential, approval.signal)).rejects.toThrow();
      expect(a.checkpoint()).toEqual(checkpoint);
      expect(a.credentials(before)).toEqual([]);
      expect(first.canManageIdentity).toBe(true);
      cancelApproval = null;
      await first.registerCredential(credential);
      expect(a.credentials(before)).toEqual([credential]);
      await first.post("software.rust", "Same account after reconnect");
      await b.sync();
      expect(b.messages("software.rust").at(-1)?.identity).toBe(before);
      second = await RoomSession.connect(b, wallet);
      walletConnected = false;
      await expect(second.post("software.rust", "Must not use the old wallet after disconnect")).rejects.toThrow(
        "Wallet account changed",
      );
      walletConnected = true;
      await expect(second.post("software.rust", "Must reconnect explicitly")).rejects.toThrow("Connect your wallet");
    } finally {
      first?.disconnect();
      second?.disconnect();
      await server.stop(true);
      await node.close();
    }
  }, 30_000);
});
