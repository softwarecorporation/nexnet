import type { NexnetClient } from "@nexnet/client";
import { decrypt, deriveId, encrypt, generateKeyPair, getSharedSecret, hkdf, randomBytes } from "@nexnet/crypto";
import {
  IDENTITY_AUTH_MAX_SKEW_MS,
  cdeEncode,
  fromHex,
  identityProofFromJson,
  identityProofToJson,
  isFreshIssuedAt,
  signIdentityAuthJson,
  toHex,
  verifyIdentityAuth,
} from "@nexnet/protocol";

const REQUEST = "dm.history.request.v1";
const ARCHIVE = "dm.history.archive.v1";
const invalid = "Check the transfer file, device approvals and request time.";

/** Only these messages are safe to show in the terminal. */
export class TransferError extends Error {}

function signPacket(client: NexnetClient, operation: string, data: string): Buffer {
  const recorded = client.identityChain?.deviceCertificate(client.identityId, client.deviceId);
  if (
    client.closed ||
    !client.persistentState ||
    !recorded ||
    !client.deviceCertificate ||
    !Buffer.from(cdeEncode(recorded)).equals(cdeEncode(client.deviceCertificate))
  )
    throw new TransferError(invalid);
  const fields = { version: 1, issuedAt: Date.now(), data };
  const signed = signIdentityAuthJson(client.identitySigner(), operation, client.identityId, fields);
  return Buffer.from(JSON.stringify(signed));
}

// Neither an embedded certificate nor a valid signature under a different authority is sufficient.
function verifyPacket(client: NexnetClient, packet: Buffer, operation: string, signer: "self" | "other"): string {
  const chain = client.identityChain;
  if (client.closed || !client.persistentState || !chain || !client.deviceSigningPublicKey)
    throw new TransferError("Sign in with an approved device first.");
  try {
    const { version, issuedAt, data, auth } = JSON.parse(packet.toString("utf8"));
    const now = Date.now();
    const proof = identityProofFromJson(auth);
    if (proof.chainId !== chain.id || version !== 1 || !isFreshIssuedAt(issuedAt, now) || typeof data !== "string")
      throw new Error();
    const cert = proof.certificate;
    const recorded = chain.deviceCertificate(client.identityId, cert.deviceId);
    const fields = { version, issuedAt, data };
    const local = signer === "self";
    if (
      !recorded ||
      issuedAt < cert.issuedAt ||
      issuedAt >= cert.expiresAt ||
      (toHex(cert.deviceId) === client.deviceHex) !== local ||
      (toHex(cert.deviceSigningPublicKey) === toHex(client.deviceSigningPublicKey)) !== local ||
      !packet.equals(Buffer.from(JSON.stringify({ ...fields, auth: identityProofToJson(proof) }))) ||
      !verifyIdentityAuth(proof, operation, client.identityId, fields, now, {
        chainId: chain.id,
        certificate: recorded,
      })
    )
      throw new Error();
    return data;
  } catch {
    throw new TransferError(invalid);
  }
}

function requestId(request: Buffer) {
  return deriveId("nexnet dm history request v1", request);
}

export function transferCode(file: Buffer): string {
  const code = toHex(deriveId("nexnet dm history comparison v1", file)).slice(0, 20);
  return code.replace(/(.{4})(?=.)/g, "$1 ");
}

// The certificate's encryption secret is not retained by the terminal. Use fresh transfer-only keys in both directions.
function archiveKey(secret: Uint8Array, remote: Uint8Array, senderKey: Uint8Array, id: Uint8Array) {
  const shared = getSharedSecret(secret, remote);
  try {
    return hkdf(shared, id, cdeEncode({ domain: ARCHIVE, senderKey: toHex(senderKey) }), 32);
  } finally {
    shared.fill(0);
  }
}

export function checkRequest(client: NexnetClient, request: Buffer): Uint8Array {
  const target = verifyPacket(client, request, REQUEST, "other");
  if (!/^[0-9a-f]{64}$/.test(target)) throw new TransferError(invalid);
  return fromHex(target);
}

export function sealHistory(client: NexnetClient, request: Buffer, history: unknown): Buffer {
  const target = checkRequest(client, request);
  const id = requestId(request);
  const signed = signPacket(client, ARCHIVE, JSON.stringify({ requestId: toHex(id), history }));
  const sender = generateKeyPair();
  let key: Uint8Array | undefined;
  try {
    verifyPacket(client, signed, ARCHIVE, "self");
    key = archiveKey(sender.secretKey, target, sender.publicKey, id);
    const nonce = randomBytes(24);
    return Buffer.concat([sender.publicKey, nonce, encrypt(key, nonce, id, signed)]);
  } finally {
    key?.fill(0);
    sender.secretKey.fill(0);
    signed.fill(0);
  }
}

/** Only the still-open requesting device can read a reply. No transfer secret is written to either file. */
export function requestHistory(client: NexnetClient) {
  const receiver = generateKeyPair();
  let request: Buffer;
  let closed = false;
  const expiry = setTimeout(close, IDENTITY_AUTH_MAX_SKEW_MS);
  expiry.unref();
  function close() {
    closed = true;
    clearTimeout(expiry);
    receiver.secretKey.fill(0);
    client.off("closed", close);
  }
  try {
    request = signPacket(client, REQUEST, toHex(receiver.publicKey));
    verifyPacket(client, request, REQUEST, "self");
    client.on("closed", close);
  } catch (error) {
    close();
    throw error;
  }
  const id = requestId(request);
  return {
    request,
    close,
    open(file: Buffer): unknown {
      if (closed) throw new TransferError("Start a new transfer request.");
      verifyPacket(client, request, REQUEST, "self");
      let key: Uint8Array | undefined;
      let plaintext: Uint8Array | undefined;
      try {
        const senderKey = file.subarray(0, 32);
        key = archiveKey(receiver.secretKey, senderKey, senderKey, id);
        plaintext = decrypt(key, file.subarray(32, 56), id, file.subarray(56));
        const packet = Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
        const payload = JSON.parse(verifyPacket(client, packet, ARCHIVE, "other"));
        if (payload.requestId !== toHex(id)) throw new Error();
        return payload.history;
      } catch {
        throw new TransferError(invalid);
      } finally {
        plaintext?.fill(0);
        key?.fill(0);
      }
    },
  };
}
