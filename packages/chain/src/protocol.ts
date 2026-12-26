import { z } from "zod";
import { getAddress, isAddress, verifyMessage, sha256, stringToBytes } from "viem";
import { deriveId, verify } from "@nexnet/crypto";
import { cdeEncode, identityIdFromWallet, fromHex, toHex } from "@nexnet/protocol";

export const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const roomName = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
export const username = z
  .string()
  .min(2)
  .max(32)
  .regex(/^[a-z0-9_]+$/);
const base64url = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/);
export const credentialSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ssh"), publicKey: hex32, id: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }).strict(),
  z
    .object({
      kind: z.literal("passkey"),
      id: base64url.max(1024),
      publicKey: base64url,
      counter: integer,
      rpId: z.string().min(1).max(253),
      origin: z.string().max(2048).url(),
    })
    .strict(),
]);
export type Credential = z.infer<typeof credentialSchema>;
export interface CredentialRecord {
  credential: Credential;
  counter: number;
  revoked: boolean;
}
const certificateFields = z.object({
  deviceId: hex32,
  publicKey: hex32,
  encryptionPublicKey: hex32,
  issuedAt: integer,
  expiresAt: integer,
  capabilities: integer.max(0xffffffff),
});
const assertionSchema = z
  .object({
    id: base64url.max(1024),
    rawId: base64url.max(1024),
    type: z.literal("public-key"),
    response: z
      .object({
        clientDataJSON: base64url,
        authenticatorData: base64url,
        signature: base64url,
        userHandle: base64url.optional(),
      })
      .strict(),
    clientExtensionResults: z.record(z.unknown()),
    authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  })
  .strict();
export const relayRegistrationSchema = z
  .object({
    publicKey: hex32,
    protocols: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,39}$/))
      .min(1)
      .max(8),
    endpoints: z
      .array(
        z
          .string()
          .max(2048)
          .url()
          .refine((value) => {
            const url = new URL(value);
            return (
              ["https:", "wss:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
            );
          }),
      )
      .min(1)
      .max(4),
    sourceCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    buildHash: hex32,
    binaryChecksum: hex32,
    publicRoomRetentionMs: integer.min(1),
  })
  .strict();
export type RelayRegistration = z.infer<typeof relayRegistrationSchema>;
export interface RelayRecord {
  registration: RelayRegistration;
  operator: string;
  registeredAt: number;
  updatedAt: number;
  active: boolean;
}
export const signerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("ethereum"),
      address: z
        .string()
        .refine(isAddress)
        .transform((address) => getAddress(address)),
    })
    .strict(),
  z.object({ kind: z.literal("ed25519"), publicKey: hex32 }).strict(),
  z.object({ kind: z.literal("device"), identity: hex32, publicKey: hex32 }).strict(),
]);
export const commandSchema = z
  .object({
    version: z.literal(1),
    chainId: hex32,
    signer: signerSchema,
    nonce: integer.min(1),
    createdAt: integer,
    action: z.discriminatedUnion("type", [
      z.object({ type: z.literal("identity.register") }).strict(),
      z.object({ type: z.literal("device.authorize"), publicKey: hex32, expiresAt: integer }).strict(),
      certificateFields.extend({ type: z.literal("device.certify") }).strict(),
      z.object({ type: z.literal("credential.register"), credential: credentialSchema }).strict(),
      z
        .object({
          type: z.literal("credential.revoke"),
          kind: z.enum(["ssh", "passkey"]),
          credentialId: z.string().min(1).max(1024),
        })
        .strict(),
      certificateFields
        .extend({ type: z.literal("passkey.certify"), credentialId: base64url.max(1024), assertion: assertionSchema })
        .strict(),
      certificateFields
        .extend({
          type: z.literal("ssh.certify"),
          credentialId: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
          sshSignature: z.string().min(1).max(8192),
        })
        .strict(),
      z.object({ type: z.literal("device.revoke"), publicKey: hex32 }).strict(),
      z.object({ type: z.literal("username.register"), username }).strict(),
      z.object({ type: z.literal("group.register"), groupId: hex32 }).strict(),
      z
        .object({
          type: z.literal("relay.register"),
          registration: relayRegistrationSchema,
          relaySignature: z.string().regex(/^[0-9a-f]{128}$/),
        })
        .strict(),
      z.object({ type: z.literal("relay.unregister"), publicKey: hex32 }).strict(),
      z
        .object({
          type: z.literal("room.post"),
          room: roomName,
          text: z
            .string()
            .min(1)
            .refine((s) => new TextEncoder().encode(s).length <= 2000),
        })
        .strict(),
    ]),
  })
  .strict();
export type Command = z.infer<typeof commandSchema>;
export type CertifiedDeviceAction = Extract<
  Command["action"],
  { type: "device.certify" | "passkey.certify" | "ssh.certify" }
>;
export const transactionSchema = z
  .object({
    command: commandSchema,
    signature: z
      .string()
      .regex(/^[0-9a-f]+$/)
      .max(130),
  })
  .strict();
export type Transaction = z.infer<typeof transactionSchema>;
export const genesisSchema = z
  .object({
    version: z.literal(1),
    network: z.string().min(1).max(80),
    validator: hex32,
    application: hex32,
    owner: hex32.nullable(),
  })
  .strict();
export type Genesis = z.infer<typeof genesisSchema>;
export const blockSchema = z
  .object({
    version: z.literal(1),
    chainId: hex32,
    height: integer.min(1),
    parent: hex32,
    timestamp: integer,
    transaction: transactionSchema,
    stateRoot: hex32,
    id: hex32,
    signature: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();
export type Block = z.infer<typeof blockSchema>;
export const postSchema = z.object({
  id: hex32,
  height: integer.min(1),
  room: roomName,
  identity: hex32,
  username: username.nullable(),
  text: z.string(),
  at: integer,
});
export type RoomPost = z.infer<typeof postSchema>;

export const digest = (context: string, value: unknown) => toHex(deriveId(context, cdeEncode(value)));
export const chainId = (genesis: Genesis) => digest("nexnet chain genesis v1", genesis);
export const transactionId = (tx: Transaction) => digest("nexnet chain transaction v1", tx);

/** Bind a credential assertion to one network, nonce, device, lifetime, and transaction signer. */
export function credentialDeviceChallenge(command: Command): string {
  const action = command.action;
  if (action.type !== "passkey.certify" && action.type !== "ssh.certify")
    throw new Error("A credential challenge requires a credential-certified device");
  return digest("nexnet chain credential device v1", {
    chainId: command.chainId,
    signer: command.signer,
    nonce: command.nonce,
    createdAt: command.createdAt,
    action: action.type,
    credentialId: action.credentialId,
    deviceId: action.deviceId,
    publicKey: action.publicKey,
    encryptionPublicKey: action.encryptionPublicKey,
    issuedAt: action.issuedAt,
    expiresAt: action.expiresAt,
    capabilities: action.capabilities,
  });
}

/** Relay-key consent binds its public metadata to this chain and root-wallet operator. */
export function relayRegistrationMessage(chain: string, operator: string, registration: RelayRegistration): Uint8Array {
  return fromHex(digest("nexnet relay registration v1", { chain, operator, registration }));
}

export function identityOf(signer: Command["signer"]): string {
  switch (signer.kind) {
    case "device":
      return signer.identity;
    case "ed25519":
      return toHex(identityIdFromWallet(fromHex(signer.publicKey)));
    case "ethereum":
      return sha256(stringToBytes(`nexnet ethereum eoa identity v1:${signer.address.toLowerCase()}`)).slice(2);
  }
}

export function signerId(signer: Command["signer"]): string {
  return signer.kind === "device" ? `${signer.identity}:${signer.publicKey}` : identityOf(signer);
}

/** Human-readable EIP-191 message; the exact same bytes are verified by every node. */
export function signingMessage(command: Command): string {
  return `Nexnet public chain\nChain: ${command.chainId}\nAction: ${command.action.type}\nNonce: ${command.nonce}\nCreated at: ${command.createdAt}\n\n${JSON.stringify(command)}`;
}

export async function verifyTransaction(tx: Transaction): Promise<boolean> {
  const message = signingMessage(tx.command);
  const signer = tx.command.signer;
  if (signer.kind === "ethereum") {
    try {
      return await verifyMessage({ address: signer.address, message, signature: `0x${tx.signature}` });
    } catch {
      return false;
    }
  }
  return (
    tx.signature.length === 128 &&
    verify(fromHex(signer.publicKey), new TextEncoder().encode(message), fromHex(tx.signature))
  );
}

export function blockId(block: Omit<Block, "id" | "signature">): string {
  return digest("nexnet chain block v1", block);
}

export function verifyBlock(block: Block, genesis: Genesis, parent: string, height: number): boolean {
  const { id, signature, ...unsigned } = block;
  return (
    block.chainId === chainId(genesis) &&
    block.parent === parent &&
    block.height === height &&
    id === blockId(unsigned) &&
    verify(fromHex(genesis.validator), fromHex(id), fromHex(signature))
  );
}
