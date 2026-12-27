import { z } from "zod";
import {
  fromHex,
  toHex,
  toBase64Url,
  cdeEncode,
  identityProofFromJson,
  verifyIdentityAuthJson,
  type VerifiedIdentity,
} from "@nexnet/protocol";
import type { DeviceCertificate, IdentityId, DeviceId, PasskeyAssertion } from "@nexnet/types";
import { emptyStateRoot, usernameProofSchema, verifyUsernameProof } from "./usernames.js";
import {
  Committee,
  committeeGenesisSchema,
  finalitySchema,
  proposalSchema,
  type CommitteeGenesis,
  type Proposal,
} from "./consensus-protocol.js";
import {
  blockSchema,
  chainId,
  genesisSchema,
  identityOf,
  signerId,
  transactionId,
  transactionSchema,
  verifyBlock,
  verifyTransaction,
  commandSchema,
  signingMessage,
  username,
  credentialDeviceChallenge,
  type Block,
  type Genesis,
  type Transaction,
  type Command,
  type RoomPost,
  type RelayRecord,
  type Credential,
} from "./protocol.js";

export type {
  Block,
  Genesis,
  Transaction,
  Command,
  RoomPost,
  RelayRegistration,
  RelayRecord,
  Credential,
} from "./protocol.js";
export type { CommitteeGenesis } from "./consensus-protocol.js";
export type ChainInclusion = Pick<Block, "id" | "height" | "timestamp" | "transaction">;
export { chainId, identityOf, signingMessage, transactionId } from "./protocol.js";

export class ChainRequestError extends Error {
  constructor(
    message: string,
    readonly rule: number | undefined,
  ) {
    super(message);
  }
}

export interface ChainEnvironment {
  NEXNET_CHAIN_ENDPOINT?: string;
  NEXNET_CHAIN_GENESIS?: string;
}

type ChainFetch = (url: string, options?: RequestInit) => Promise<Response>;

/** Both values are operator configuration; never discover trust from the endpoint. */
export function chainFromEnv(env: ChainEnvironment, fetch?: ChainFetch): NexnetChain | null {
  if (env.NEXNET_CHAIN_ENDPOINT === undefined && env.NEXNET_CHAIN_GENESIS === undefined) return null;
  if (!env.NEXNET_CHAIN_ENDPOINT || !env.NEXNET_CHAIN_GENESIS)
    throw new Error("Set both NEXNET_CHAIN_ENDPOINT and the independently pinned NEXNET_CHAIN_GENESIS");
  const urls = env.NEXNET_CHAIN_ENDPOINT.split(",").map((url) => url.trim());
  if (urls.some((url) => !url))
    throw new Error("Set NEXNET_CHAIN_ENDPOINT to one or more comma-separated bare origins");
  return new NexnetChain({
    url: urls,
    genesis: z.union([genesisSchema, committeeGenesisSchema]).parse(JSON.parse(env.NEXNET_CHAIN_GENESIS)),
    fetch,
  });
}

/** Browser-safe client. Trust comes from the caller's pinned genesis, not any endpoint URL. */
export class NexnetChain {
  readonly genesis: Genesis | CommitteeGenesis;
  readonly id: string;
  /** All configured origins, in operator preference order. */
  readonly urls: readonly string[];
  get url(): string {
    return this.urls[this.activeUrl]!;
  }
  readonly fetch: ChainFetch;
  private readonly redirect: "error" | "manual" = "error";
  private activeUrl = 0;
  private blocks: ChainInclusion[] = [];
  private committeeBlocks: Proposal[] = [];
  private head: { height: number; id: string };
  private lookupHead: { height: number; id: string } | null = null;
  private readonly committee: Committee | null;
  private syncing: Promise<void> | null = null;
  constructor(config: { url: string | readonly string[]; genesis: Genesis | CommitteeGenesis; fetch?: ChainFetch }) {
    const candidates = typeof config.url === "string" ? [config.url] : [...config.url];
    if (!candidates.length) throw new Error("At least one chain endpoint is required");
    const urls = candidates.map((candidate) => {
      const url = new URL(candidate.trim());
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/" ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      )
        throw new Error("Use a bare HTTPS chain origin (HTTP is permitted only for local development)");
      return url.origin;
    });
    this.urls = Object.freeze([...new Set(urls)]);
    this.fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    // With failover, treat redirect responses explicitly so they fail closed instead
    // of surfacing as a transport error and being retried on another endpoint.
    // Workerd otherwise rejects redirect: "error"; probe locally so no request is sent.
    if (this.urls.length > 1) {
      this.redirect = "manual";
    } else {
      try {
        if (!config.fetch) new Request(this.urls[0]!, { redirect: "error" });
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        this.redirect = "manual";
      }
    }
    this.genesis = z.union([genesisSchema, committeeGenesisSchema]).parse(config.genesis);
    this.committee = this.genesis.version === 2 ? new Committee(this.genesis) : null;
    this.id = this.genesis.version === 1 ? chainId(this.genesis) : new Committee(this.genesis).id;
    this.head = { height: 0, id: this.id };
  }

  private async fetchResponse(path: string, tx?: Transaction): Promise<{ response: Response; index: number }> {
    const options = (): RequestInit => ({
      method: tx ? "POST" : "GET",
      credentials: "omit",
      redirect: this.redirect,
      headers: tx ? { "content-type": "application/json" } : {},
      body: tx ? JSON.stringify(tx) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (this.urls.length === 1) return { response: await this.fetch(`${this.urls[0]}${path}`, options()), index: 0 };
    let lastError: unknown;
    for (let attempt = 0; attempt < this.urls.length; attempt++) {
      const index = (this.activeUrl + attempt) % this.urls.length;
      try {
        const response = await this.fetch(`${this.urls[index]}${path}`, options());
        return { response, index };
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error("No reachable configured chain endpoint", { cause: lastError });
  }

  private async request(path: string): Promise<{ value: unknown; index: number }> {
    const { response, index } = await this.fetchResponse(path);
    return { value: await this.readResponse(response), index };
  }

  private async readResponse(response: Response): Promise<unknown> {
    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel();
      throw new Error("Chain redirects are not allowed");
    }
    const length = Number(response.headers.get("content-length"));
    if (length > 2_000_000) throw new Error("Chain response too large");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty chain response");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 2_000_000) {
        await reader.cancel();
        throw new Error("Chain response too large");
      }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    if (!response.ok) {
      const error = z.object({ error: z.string(), rule: z.number().int().optional() }).parse(value);
      throw new ChainRequestError(error.error, error.rule);
    }
    return value;
  }

  private async synchronize(): Promise<void> {
    if (this.genesis.version === 2) {
      if (!this.committee) throw new Error("Missing pinned committee");
      return this.synchronizeCommittee(this.committee);
    }
    let endpoint = this.activeUrl;
    const infoResponse = await this.request("/v1/chain/info");
    endpoint = infoResponse.index;
    const info = z
      .object({ genesis: genesisSchema, height: z.number().int().nonnegative(), head: z.string() })
      .parse(infoResponse.value);
    if (chainId(info.genesis) !== this.id) throw new Error("Chain genesis differs from the pinned network");
    this.checkLookupCheckpoint({ height: info.height, id: info.head });
    if (info.height < this.blocks.length) throw new Error("Chain endpoint rolled back previously observed blocks");
    const incoming: Block[] = [];
    let parent = this.blocks.at(-1)?.id ?? this.id;
    let timestamp = this.blocks.at(-1)?.timestamp ?? 0;
    let height = this.blocks.length;
    while (height < info.height) {
      const pageResponse = await this.request(`/v1/chain/blocks?after=${height}`);
      endpoint = pageResponse.index;
      const page = z.object({ blocks: z.array(blockSchema).min(1).max(100) }).parse(pageResponse.value);
      for (const block of page.blocks) {
        if (height === info.height) break;
        if (
          !verifyBlock(block, this.genesis, parent, height + 1) ||
          block.timestamp < timestamp ||
          block.transaction.command.chainId !== this.id ||
          !(await verifyTransaction(block.transaction))
        )
          throw new Error("Invalid chain block, transaction signature or continuity");
        incoming.push(block);
        parent = block.id;
        timestamp = block.timestamp;
        height++;
      }
    }
    if (parent !== info.head) throw new Error("Chain head differs from the observed checkpoint");
    this.checkLookupCheckpoint({ height, id: parent });
    this.blocks.push(...incoming);
    this.head = { height, id: parent };
    this.activeUrl = endpoint;
  }

  private async synchronizeCommittee(committee: Committee): Promise<void> {
    let endpoint = this.activeUrl;
    const infoResponse = await this.request("/v2/chain/info");
    endpoint = infoResponse.index;
    const info = z
      .object({
        genesis: committeeGenesisSchema,
        height: z.number().int().nonnegative(),
        head: z.string(),
        proof: finalitySchema.nullable(),
      })
      .parse(infoResponse.value);
    if (new Committee(info.genesis).id !== this.id || info.height < this.head.height)
      throw new Error("Committee endpoint changed its genesis or rolled back finalized history");
    this.checkLookupCheckpoint({ height: info.height, id: info.head });
    if (info.height === 0) {
      if (info.head !== this.id || info.proof !== null) throw new Error("Invalid empty committee checkpoint");
      this.activeUrl = endpoint;
      return;
    }
    if (
      !info.proof ||
      !committee.verifyFinality(info.proof) ||
      info.proof.blocks[0].id !== info.head ||
      info.proof.blocks[0].height !== info.height
    )
      throw new Error("Invalid three-chain finality proof");
    const incoming: Proposal[] = [];
    let previous = this.committeeBlocks.at(-1);
    let height = this.head.height;
    while (height < info.height) {
      const pageResponse = await this.request(`/v2/chain/blocks?after=${height}`);
      endpoint = pageResponse.index;
      const page = z.object({ blocks: z.array(proposalSchema).min(1).max(4) }).parse(pageResponse.value);
      for (const block of page.blocks) {
        if (height === info.height) break;
        if (
          !committee.verifyProposal(block) ||
          block.parent !== (previous?.id ?? this.id) ||
          block.height !== height + 1 ||
          block.justify.view !== (previous?.view ?? 0) ||
          block.timestamp < (previous?.timestamp ?? 0) ||
          block.timestamp > Date.now() + 300_000
        )
          throw new Error("Invalid finalized proposal or ancestry");
        for (const tx of block.transactions)
          if (tx.command.chainId !== this.id || !(await verifyTransaction(tx)))
            throw new Error("Invalid finalized transaction");
        incoming.push(block);
        previous = block;
        height++;
      }
    }
    if (previous?.id !== info.head) throw new Error("Finality proof conflicts with downloaded history");
    this.checkLookupCheckpoint({ height, id: info.head });
    this.committeeBlocks.push(...incoming);
    this.blocks.push(
      ...incoming.flatMap((block) =>
        block.transactions.map((transaction) => ({
          id: block.id,
          height: block.height,
          timestamp: block.timestamp,
          transaction,
        })),
      ),
    );
    this.head = { height, id: info.head };
    this.activeUrl = endpoint;
  }

  async sync(): Promise<void> {
    if (!this.syncing)
      this.syncing = this.synchronize().finally(() => {
        this.syncing = null;
      });
    return this.syncing;
  }

  private checkLookupCheckpoint(checkpoint: { height: number; id: string }): void {
    for (const observed of [this.head, this.lookupHead]) {
      if (
        observed &&
        (checkpoint.height < observed.height ||
          (checkpoint.height === observed.height && checkpoint.id !== observed.id))
      )
        throw new Error("Username endpoint rolled back or conflicts with an observed checkpoint");
    }
  }

  /** Verify current ownership or absence without downloading transaction history. */
  async lookupUsername(name: string): Promise<{
    identity: string | null;
    checkpoint: { height: number; id: string };
    timestamp: number | null;
  }> {
    username.parse(name);
    let stateRoot: string;
    let checkpoint: { height: number; id: string };
    let timestamp: number | null;
    let proof: unknown;
    if (this.genesis.version === 2) {
      const reply = await this.request(`/v2/chain/usernames/${name}`);
      const response = z
        .object({ genesis: committeeGenesisSchema, finality: finalitySchema.nullable(), proof: usernameProofSchema })
        .parse(reply.value);
      if (
        !this.committee ||
        new Committee(response.genesis).id !== this.id ||
        (response.finality && !this.committee.verifyFinality(response.finality))
      )
        throw new Error("Invalid username finality proof or pinned genesis");
      const block = response.finality?.blocks[0];
      stateRoot = block?.stateRoot ?? this.genesis.initialStateRoot;
      checkpoint = { height: block?.height ?? 0, id: block?.id ?? this.id };
      timestamp = block?.timestamp ?? null;
      proof = response.proof;
      if (timestamp !== null && timestamp > Date.now() + 300_000)
        throw new Error("Username checkpoint is in the future");
      this.checkLookupCheckpoint(checkpoint);
      const identity = verifyUsernameProof(stateRoot, name, proof);
      this.lookupHead = checkpoint;
      this.activeUrl = reply.index;
      return { identity, checkpoint: { ...checkpoint }, timestamp };
    }
    const reply = await this.request(`/v1/chain/usernames/${name}`);
    const response = z
      .object({ genesis: genesisSchema, block: blockSchema.nullable(), proof: usernameProofSchema })
      .parse(reply.value);
    const block = response.block;
    if (
      chainId(response.genesis) !== this.id ||
      (block && !verifyBlock(block, this.genesis, block.parent, block.height))
    )
      throw new Error("Invalid username validator signature or pinned genesis");
    stateRoot = block?.stateRoot ?? emptyStateRoot;
    checkpoint = { height: block?.height ?? 0, id: block?.id ?? this.id };
    timestamp = block?.timestamp ?? null;
    proof = response.proof;
    if (timestamp !== null && timestamp > Date.now() + 300_000) throw new Error("Username checkpoint is in the future");
    this.checkLookupCheckpoint(checkpoint);
    const identity = verifyUsernameProof(stateRoot, name, proof);
    this.lookupHead = checkpoint;
    this.activeUrl = reply.index;
    return { identity, checkpoint: { ...checkpoint }, timestamp };
  }

  async submit(input: Transaction): Promise<ChainInclusion> {
    const tx = transactionSchema.parse(input);
    if (tx.command.chainId !== this.id) throw new Error("Transaction is for another chain");
    const id = transactionId(tx);
    const inclusion = () => this.blocks.findLast((block) => transactionId(block.transaction) === id);
    let attempt: { response: Response; index: number };
    try {
      attempt = await this.fetchResponse(`/v${this.genesis.version}/chain/transactions`, tx);
    } catch (error) {
      // A room post can commit before the reply is lost. A poll already in flight can predate that commit.
      if (tx.command.action.type !== "room.post" || error instanceof ChainRequestError) throw error;
      if (this.syncing) await this.syncing;
      await this.sync();
      const included = inclusion();
      if (!included) throw error;
      return included;
    }
    const reply = await this.readResponse(attempt.response);
    this.activeUrl = attempt.index;
    if (this.genesis.version === 2) {
      const result = z.object({ id: z.string() }).parse(reply);
      if (result.id !== id) throw new Error("Endpoint acknowledged another transaction");
      const deadline = Date.now() + 30_000;
      do {
        await this.sync();
        const included = inclusion();
        if (included) return included;
        await new Promise((resolve) => setTimeout(resolve, 200));
      } while (Date.now() < deadline);
      throw new Error("Transaction queued but not finalized; retry the same signed transaction");
    }
    const result = z.object({ block: blockSchema }).parse(reply);
    await this.sync();
    if (this.blocks.length < result.block.height) await this.sync();
    const accepted = this.blocks[result.block.height - 1];
    if (!accepted || accepted.id !== result.block.id || transactionId(accepted.transaction) !== id)
      throw new Error("Submission was not included in the verified chain");
    return accepted;
  }

  nonce(signer: Command["signer"]): number {
    const key = signerId(signer);
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const command = this.blocks[i]?.transaction.command;
      if (command && signerId(command.signer) === key) return command.nonce + 1;
    }
    return 1;
  }

  identity(identity: string): {
    root: Exclude<Command["signer"], { kind: "device" }>;
    username: string | null;
    createdAt: number;
    lastActiveAt: number;
  } | null {
    let root: Exclude<Command["signer"], { kind: "device" }> | null = null;
    let createdAt: number | null = null;
    let lastActiveAt = 0;
    let username: string | null = null;
    for (const block of this.blocks) {
      const command = block.transaction.command;
      if (identityOf(command.signer) === identity) {
        if (command.signer.kind !== "device") root ??= command.signer;
        createdAt ??= block.timestamp;
        lastActiveAt = block.timestamp;
        if (command.action.type === "username.register") username = command.action.username;
      } else if (command.action.type === "username.register" && command.action.username === username) username = null;
    }
    return createdAt === null || !root ? null : { root: { ...root }, username, createdAt, lastActiveAt };
  }

  /** Chain-recorded authorization, not an independently root-signed certificate. */
  async resolveDeviceCertificate(identity: IdentityId, device: DeviceId): Promise<DeviceCertificate | null> {
    await this.sync();
    return this.deviceCertificate(identity, device);
  }

  /** Read only the verified checkpoint. Call sync() before provisioning or recovering a device. */
  deviceCertificate(identity: IdentityId, device: DeviceId): DeviceCertificate | null {
    return this.recordedDeviceCertificate(identity, device, Date.now());
  }

  /** Queued messages retain their original authority across renewal, but never across revocation. */
  async resolveMessageCertificate(
    certificate: DeviceCertificate,
    createdAt: number,
  ): Promise<DeviceCertificate | null> {
    if (!Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > Date.now()) return null;
    await this.sync();
    return this.recordedDeviceCertificate(certificate.accountId, certificate.deviceId, createdAt, certificate);
  }

  private recordedDeviceCertificate(
    identity: IdentityId,
    device: DeviceId,
    at: number,
    expected?: DeviceCertificate,
  ): DeviceCertificate | null {
    const id = toHex(identity);
    const deviceId = toHex(device);
    let certificate: DeviceCertificate | null = null;
    let credential: string | null = null;
    const revoked = new Set<string>();
    const revokedCredentials = new Set<string>();
    for (const block of this.blocks) {
      const { action, signer } = block.transaction.command;
      if (identityOf(signer) !== id) continue;
      if (action.type === "device.revoke") revoked.add(action.publicKey);
      if (action.type === "credential.revoke") revokedCredentials.add(`${action.kind}:${action.credentialId}`);
      if (
        (action.type === "device.certify" || action.type === "passkey.certify" || action.type === "ssh.certify") &&
        action.deviceId === deviceId &&
        block.timestamp <= at
      ) {
        const candidate: DeviceCertificate = {
          accountId: fromHex(id),
          deviceId: fromHex(deviceId),
          deviceSigningPublicKey: fromHex(action.publicKey),
          deviceEncryptionPublicKey: fromHex(action.encryptionPublicKey),
          issuedAt: action.issuedAt,
          expiresAt: action.expiresAt,
          capabilities: action.capabilities,
          rootSignature: fromHex(block.transaction.signature),
        };
        if (expected && toHex(cdeEncode(candidate)) !== toHex(cdeEncode(expected))) continue;
        certificate = candidate;
        credential =
          action.type === "device.certify"
            ? null
            : `${action.type === "passkey.certify" ? "passkey" : "ssh"}:${action.credentialId}`;
      }
    }
    if (
      !certificate ||
      certificate.issuedAt > at ||
      certificate.expiresAt <= at ||
      revoked.has(toHex(certificate.deviceSigningPublicKey)) ||
      (credential !== null && revokedCredentials.has(credential))
    )
      return null;
    return certificate;
  }

  /** Public wallet-approved credentials from verified history, excluding permanent revocations. */
  credentials(identity: string): Credential[] {
    const registered = new Map<string, Credential>();
    const revoked = new Set<string>();
    for (const { transaction } of this.blocks) {
      const { signer, action } = transaction.command;
      if (identityOf(signer) !== identity) continue;
      if (action.type === "credential.register")
        registered.set(`${action.credential.kind}:${action.credential.id}`, action.credential);
      if (action.type === "credential.revoke") revoked.add(`${action.kind}:${action.credentialId}`);
    }
    return [...registered].filter(([key]) => !revoked.has(key)).map(([, credential]) => ({ ...credential }));
  }

  /** Credential and device key custody stay in caller-supplied signers; no server challenge database is needed. */
  async certifyDeviceWithCredential(config: {
    identity: string;
    device: Omit<Extract<Command["action"], { type: "device.certify" }>, "type">;
    sign(message: string): Promise<string>;
    authorization:
      | {
          kind: "passkey";
          credentialId: string;
          assert(options: {
            challenge: string;
            credential: Extract<Credential, { kind: "passkey" }>;
          }): Promise<PasskeyAssertion>;
        }
      | { kind: "ssh"; credentialId: string; sign(challenge: Uint8Array): Promise<string> };
  }): Promise<DeviceCertificate> {
    await this.sync();
    const authorization = config.authorization;
    const credential = this.credentials(config.identity).find(
      (entry) => entry.kind === authorization.kind && entry.id === authorization.credentialId,
    );
    if (!credential) throw new Error("Credential is not registered or has been revoked on the pinned chain");
    const signer = {
      kind: "device",
      identity: config.identity,
      publicKey: config.device.publicKey,
    } satisfies Command["signer"];
    const base = { version: 1, chainId: this.id, signer, nonce: this.nonce(signer), createdAt: Date.now() };
    let command: Command;
    if (authorization.kind === "passkey" && credential.kind === "passkey") {
      const pending = commandSchema.parse({
        ...base,
        action: {
          ...config.device,
          type: "passkey.certify",
          credentialId: credential.id,
          assertion: {
            id: credential.id,
            rawId: credential.id,
            type: "public-key",
            clientExtensionResults: {},
            response: { clientDataJSON: "AA", authenticatorData: "AA", signature: "AA" },
          },
        },
      });
      const assertion = await authorization.assert({
        challenge: toBase64Url(fromHex(credentialDeviceChallenge(pending))),
        credential,
      });
      command = commandSchema.parse({ ...pending, action: { ...pending.action, assertion } });
    } else if (authorization.kind === "ssh" && credential.kind === "ssh") {
      const pending = commandSchema.parse({
        ...base,
        action: {
          ...config.device,
          type: "ssh.certify",
          credentialId: credential.id,
          sshSignature: "pending",
        },
      });
      const sshSignature = await authorization.sign(fromHex(credentialDeviceChallenge(pending)));
      command = commandSchema.parse({ ...pending, action: { ...pending.action, sshSignature } });
    } else throw new Error("Credential kind mismatch");
    await this.submit({ command, signature: await config.sign(signingMessage(command)) });
    const certificate = this.deviceCertificate(fromHex(config.identity), fromHex(config.device.deviceId));
    if (!certificate) throw new Error("Device certificate missing after verified inclusion");
    return certificate;
  }

  /** Chain mode never falls back to a self-declared or self-certifying account. */
  async verifyIdentityAuthJson(
    body: Record<string, unknown>,
    operation: string,
    identityHex: unknown,
    now = Date.now(),
  ): Promise<VerifiedIdentity | null> {
    try {
      if (typeof identityHex !== "string" || !/^[0-9a-f]{64}$/.test(identityHex)) return null;
      const proof = identityProofFromJson(body.auth);
      if (proof.chainId !== this.id) return null;
      const certificate = await this.resolveDeviceCertificate(fromHex(identityHex), proof.certificate.deviceId);
      if (!certificate) return null;
      return verifyIdentityAuthJson(body, operation, identityHex, now, { chainId: this.id, certificate });
    } catch {
      return null;
    }
  }

  resolveUsername(name: string): string | null {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const command = this.blocks[i]?.transaction.command;
      if (command?.action.type === "username.register" && command.action.username === name)
        return identityOf(command.signer);
    }
    return null;
  }

  /** Only creator identity is public. Membership, names, and private messages stay off-chain. */
  groupCreator(groupId: string): string | null {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const command = this.blocks[i]?.transaction.command;
      if (command?.action.type === "group.register" && command.action.groupId === groupId)
        return identityOf(command.signer);
    }
    return null;
  }

  /** Includes withdrawn records so a relay's key cannot silently acquire a new operator. */
  relay(publicKey: string): RelayRecord | null {
    let record: RelayRecord | null = null;
    for (const block of this.blocks) {
      const { action, signer } = block.transaction.command;
      if (action.type === "relay.register" && action.registration.publicKey === publicKey) {
        const next: RelayRecord = {
          registration: structuredClone(action.registration),
          operator: identityOf(signer),
          registeredAt: block.timestamp,
          updatedAt: block.timestamp,
          active: true,
        };
        if (record) next.registeredAt = record.registeredAt;
        record = next;
      }
      if (action.type === "relay.unregister" && action.publicKey === publicKey && record) {
        record.active = false;
        record.updatedAt = block.timestamp;
      }
    }
    return record;
  }

  relays(): RelayRecord[] {
    const keys = new Set(
      this.blocks.flatMap(
        ({
          transaction: {
            command: { action },
          },
        }) => (action.type === "relay.register" ? [action.registration.publicKey] : []),
      ),
    );
    return [...keys].flatMap((key) => {
      const record = this.relay(key);
      return record?.active ? [record] : [];
    });
  }

  messages(room: string, limit = 50, throughHeight = this.head.height): RoomPost[] {
    const posts: RoomPost[] = [];
    const names = new Map<string, string>();
    for (const block of this.blocks) {
      if (block.height > throughHeight) break;
      const tx = block.transaction;
      const { action, signer } = tx.command;
      const identity = identityOf(signer);
      if (action.type === "username.register") {
        for (const [owner, name] of names) if (name === action.username) names.delete(owner);
        names.set(identity, action.username);
      }
      if (action.type === "room.post" && action.room === room)
        posts.push({
          id: transactionId(tx),
          height: block.height,
          room,
          identity,
          username: names.get(identity) ?? null,
          text: action.text,
          at: block.timestamp,
        });
    }
    return posts.slice(-Math.min(200, Math.max(1, limit)));
  }

  checkpoint(): { height: number; id: string } {
    return { ...this.head };
  }
}
