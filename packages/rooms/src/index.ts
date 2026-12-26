import { z } from "zod";
import { getAddress, isAddress, stringToHex } from "viem";
import { generateKeyPair, generateSigningKeyPair, randomBytes, sign } from "@nexnet/crypto";
import { toHex } from "@nexnet/protocol";
import {
  NexnetChain,
  identityOf,
  signingMessage,
  transactionId,
  type ChainInclusion,
  type Command,
  type Transaction,
  type RoomPost,
  type RelayRegistration,
  type Credential,
} from "@nexnet/chain";
import { commandSchema, hex32, roomName } from "@nexnet/chain/protocol";

export { NexnetChain } from "@nexnet/chain";
export type { Genesis, RoomPost } from "@nexnet/chain";

export interface RootSigner {
  account: Exclude<Command["signer"], { kind: "device" }>;
  /** Return a lowercase hex signature without 0x; custody remains with the caller. */
  sign(message: string): Promise<string>;
  checkAccount?(): Promise<void>;
}
export interface EthereumProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}
export type CredentialAuthorization = Parameters<NexnetChain["certifyDeviceWithCredential"]>[0]["authorization"];

/** Works with compatible injected wallets and WalletConnect's EIP-1193 provider. */
export async function ethereumWallet(provider: EthereumProvider): Promise<RootSigner> {
  const accounts = z
    .array(z.string().refine(isAddress))
    .nonempty()
    .parse(await provider.request({ method: "eth_requestAccounts" }));
  const address = getAddress(accounts[0]);
  async function checkAccount(): Promise<void> {
    const current = z.array(z.string().refine(isAddress)).parse(await provider.request({ method: "eth_accounts" }));
    if (!current[0] || getAddress(current[0]) !== address) throw new Error("Wallet account changed; reconnect");
  }
  return {
    account: { kind: "ethereum", address },
    checkAccount,
    async sign(message) {
      await checkAccount();
      const signature = z
        .string()
        .regex(/^0x[0-9a-fA-F]{130}$/)
        .parse(await provider.request({ method: "personal_sign", params: [stringToHex(message), address] }));
      await checkAccount();
      return signature.slice(2).toLowerCase();
    },
  };
}

/** Disposable device session; never persists a root key, posting key or token. */
export class RoomSession {
  readonly identity: string;
  readonly expiresAt: number;
  private readonly key = generateSigningKeyPair();
  private ended = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly onAbort = () => this.disconnect();
  private constructor(
    readonly chain: NexnetChain,
    private readonly authority:
      | { kind: "wallet"; wallet: RootSigner }
      | { kind: "credential"; identity: string; credential: Pick<Credential, "kind" | "id"> },
    now: number,
    private readonly signal?: AbortSignal,
  ) {
    this.identity = authority.kind === "wallet" ? identityOf(authority.wallet.account) : authority.identity;
    this.expiresAt = now + 11 * 60 * 60_000;
    signal?.addEventListener("abort", this.onAbort, { once: true });
    if (signal?.aborted) this.disconnect();
  }

  static async connect(chain: NexnetChain, wallet: RootSigner, signal?: AbortSignal): Promise<RoomSession> {
    const session = new RoomSession(chain, { kind: "wallet", wallet }, Date.now(), signal);
    try {
      await session.write(
        { type: "device.authorize", publicKey: toHex(session.key.publicKey), expiresAt: session.expiresAt },
        true,
      );
      signal?.throwIfAborted();
      return session;
    } catch (error) {
      session.disconnect();
      throw error;
    }
  }

  /** Reauthenticate with a credential already approved by the root wallet on this chain. */
  static async connectWithCredential(
    chain: NexnetChain,
    options: {
      identity: string;
      authorization: CredentialAuthorization;
      signal?: AbortSignal;
    },
  ): Promise<RoomSession> {
    const now = Date.now();
    const session = new RoomSession(
      chain,
      {
        kind: "credential",
        identity: hex32.parse(options.identity),
        credential: { kind: options.authorization.kind, id: options.authorization.credentialId },
      },
      now,
      options.signal,
    );
    const encryption = generateKeyPair();
    try {
      options.signal?.throwIfAborted();
      const authorization = options.authorization;
      await chain.certifyDeviceWithCredential({
        identity: session.identity,
        device: {
          deviceId: toHex(randomBytes(32)),
          publicKey: toHex(session.key.publicKey),
          encryptionPublicKey: toHex(encryption.publicKey),
          issuedAt: now,
          expiresAt: session.expiresAt,
          capabilities: 1,
        },
        authorization:
          authorization.kind === "ssh"
            ? {
                ...authorization,
                sign: async (challenge) => {
                  options.signal?.throwIfAborted();
                  return authorization.sign(challenge);
                },
              }
            : {
                ...authorization,
                assert: async (request) => {
                  options.signal?.throwIfAborted();
                  return authorization.assert(request);
                },
              },
        sign: async (message) => {
          options.signal?.throwIfAborted();
          return toHex(sign(session.key.secretKey, new TextEncoder().encode(message)));
        },
      });
      options.signal?.throwIfAborted();
      return session;
    } catch (error) {
      session.disconnect();
      throw error;
    } finally {
      // This session only posts public text; it does not expose a messaging-device encryption key.
      encryption.secretKey.fill(0);
    }
  }

  private write(action: Command["action"], root: boolean, signal?: AbortSignal): Promise<ChainInclusion> {
    const result = this.tail.then(async () => {
      if (this.ended || Date.now() >= this.expiresAt) throw new Error("Connect your wallet again to post");
      this.signal?.throwIfAborted();
      signal?.throwIfAborted();
      const wallet = this.authority.kind === "wallet" ? this.authority.wallet : null;
      if (root && !wallet) throw new Error("Connect your external wallet to approve this change");
      try {
        await wallet?.checkAccount?.();
      } catch (error) {
        this.disconnect();
        throw error;
      }
      await this.chain.sync();
      if (this.ended) throw new Error("Session disconnected");
      this.signal?.throwIfAborted();
      signal?.throwIfAborted();
      if (this.authority.kind === "credential") {
        const credential = this.authority.credential;
        if (
          !this.chain
            .credentials(this.identity)
            .some((entry) => entry.kind === credential.kind && entry.id === credential.id)
        ) {
          this.disconnect();
          throw new Error("Sign-in credential has been revoked; reconnect with an approved credential");
        }
      }
      const signer: Command["signer"] =
        root && wallet
          ? wallet.account
          : { kind: "device", identity: this.identity, publicKey: toHex(this.key.publicKey) };
      const command = commandSchema.parse({
        version: 1,
        chainId: this.chain.id,
        signer,
        nonce: this.chain.nonce(signer),
        createdAt: Date.now(),
        action,
      });
      const message = signingMessage(command);
      const signature =
        root && wallet
          ? await wallet.sign(message)
          : toHex(sign(this.key.secretKey, new TextEncoder().encode(message)));
      if (this.ended) throw new Error("Session disconnected");
      this.signal?.throwIfAborted();
      signal?.throwIfAborted();
      const tx: Transaction = { command, signature };
      return this.chain.submit(tx);
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  async post(room: string, text: string): Promise<RoomPost> {
    roomName.parse(room);
    const block = await this.write({ type: "room.post", room, text }, false);
    const post = this.chain
      .messages(room, 200, block.height)
      .find((post) => post.id === transactionId(block.transaction));
    if (!post) throw new Error("Post not found in verified chain");
    return post;
  }
  async claimUsername(username: string): Promise<void> {
    await this.write({ type: "username.register", username }, true);
  }
  async registerGroup(groupId: string): Promise<void> {
    await this.write({ type: "group.register", groupId }, true);
  }
  async registerRelay(registration: RelayRegistration, relaySignature: string): Promise<void> {
    await this.write({ type: "relay.register", registration, relaySignature }, true);
  }
  async unregisterRelay(publicKey: string): Promise<void> {
    await this.write({ type: "relay.unregister", publicKey }, true);
  }
  /** Bind an existing messaging device without giving this library its secret keys. */
  async certifyDevice(device: Omit<Extract<Command["action"], { type: "device.certify" }>, "type">): Promise<void> {
    await this.write({ type: "device.certify", ...device }, true);
  }
  async revokeDevice(publicKey: string): Promise<void> {
    await this.write({ type: "device.revoke", publicKey }, true);
  }
  async registerCredential(credential: Credential, signal?: AbortSignal): Promise<void> {
    await this.write({ type: "credential.register", credential }, true, signal);
  }
  async revokeCredential(kind: Credential["kind"], credentialId: string): Promise<void> {
    await this.write({ type: "credential.revoke", kind, credentialId }, true);
  }
  async revoke(): Promise<void> {
    try {
      await this.write({ type: "device.revoke", publicKey: toHex(this.key.publicKey) }, true);
    } finally {
      this.disconnect();
    }
  }
  get connected(): boolean {
    return !this.ended && !this.signal?.aborted && Date.now() < this.expiresAt;
  }
  get canManageIdentity(): boolean {
    return this.connected && this.authority.kind === "wallet";
  }
  disconnect(): void {
    this.ended = true;
    this.signal?.removeEventListener("abort", this.onAbort);
    this.key.secretKey.fill(0);
  }
}
