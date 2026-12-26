import { z } from "zod";
import { cdeEncode, fromBase64Url, fromHex, toBase64Url } from "@nexnet/protocol";
import { hex32, credentialSchema } from "@nexnet/chain/protocol";
import type { NexnetChain } from "@nexnet/chain";
import { RoomSession } from "./index.js";

/** Creates a credential in the user's authenticator; the external wallet approves its public record. */
export async function registerBrowserPasskey(session: RoomSession, signal?: AbortSignal) {
  if (!session.canManageIdentity) throw new Error("Connect your external wallet to approve a passkey");
  if (!globalThis.isSecureContext || typeof PublicKeyCredential === "undefined" || !navigator.credentials)
    throw new Error("Passkeys require a supported browser on HTTPS or localhost");
  signal?.throwIfAborted();
  const created = await navigator.credentials.create({
    signal,
    publicKey: {
      rp: { id: location.hostname, name: "Nexnet" },
      user: { id: new Uint8Array(fromHex(session.identity)), name: session.identity, displayName: "Nexnet" },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
      timeout: 60_000,
    },
  });
  if (!(created instanceof PublicKeyCredential) || !(created.response instanceof AuthenticatorAttestationResponse))
    throw new Error("Passkey creation was cancelled");
  signal?.throwIfAborted();
  const spki = created.response.getPublicKey();
  if (!spki || created.response.getPublicKeyAlgorithm() !== -7) throw new Error("An ES256 passkey is required");
  const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  const coordinates = z
    .object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string(), y: z.string() })
    .parse(await crypto.subtle.exportKey("jwk", key));
  const publicKey = cdeEncode(
    new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, fromBase64Url(coordinates.x)],
      [-3, fromBase64Url(coordinates.y)],
    ]),
  );
  const data = new DataView(created.response.getAuthenticatorData());
  if (data.byteLength < 37 || !(data.getUint8(32) & 4)) throw new Error("Passkey user verification is required");
  const credential = credentialSchema.parse({
    kind: "passkey",
    id: toBase64Url(new Uint8Array(created.rawId)),
    publicKey: toBase64Url(publicKey),
    counter: data.getUint32(33, false),
    rpId: location.hostname,
    origin: location.origin,
  });
  signal?.throwIfAborted();
  await session.registerCredential(credential, signal);
  signal?.throwIfAborted();
  return credential;
}

/** Reauthenticate the same chain identity without a wallet prompt or a browser-held account key. */
export async function connectBrowserPasskey(
  chain: NexnetChain,
  identity: string,
  credentialId: string,
  signal?: AbortSignal,
): Promise<RoomSession> {
  if (!globalThis.isSecureContext || typeof PublicKeyCredential === "undefined" || !navigator.credentials)
    throw new Error("Passkeys require a supported browser on HTTPS or localhost");
  return RoomSession.connectWithCredential(chain, {
    identity: hex32.parse(identity),
    signal,
    authorization: {
      kind: "passkey",
      credentialId,
      async assert({ challenge, credential }) {
        if (credential.origin !== location.origin || credential.rpId !== location.hostname)
          throw new Error("This passkey belongs to another website; sign in there or connect your wallet");
        signal?.throwIfAborted();
        const result = await navigator.credentials.get({
          signal,
          publicKey: {
            challenge: new Uint8Array(fromBase64Url(challenge)),
            rpId: credential.rpId,
            userVerification: "required",
            allowCredentials: [{ type: "public-key", id: new Uint8Array(fromBase64Url(credential.id)) }],
            timeout: 60_000,
          },
        });
        if (!(result instanceof PublicKeyCredential) || !(result.response instanceof AuthenticatorAssertionResponse))
          throw new Error("Passkey sign-in was cancelled");
        const response = result.response;
        return {
          id: result.id,
          rawId: toBase64Url(new Uint8Array(result.rawId)),
          type: "public-key",
          clientExtensionResults: { ...result.getClientExtensionResults() },
          response: {
            clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
            authenticatorData: toBase64Url(new Uint8Array(response.authenticatorData)),
            signature: toBase64Url(new Uint8Array(response.signature)),
            ...(response.userHandle ? { userHandle: toBase64Url(new Uint8Array(response.userHandle)) } : {}),
          },
        };
      },
    },
  });
}
