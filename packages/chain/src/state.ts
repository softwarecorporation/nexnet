import { Inauguration } from "./inauguration.js";
import { verify } from "@nexnet/crypto";
import { fromHex, fromBase64Url, toBase64Url, sshFingerprint, verifySshSignature } from "@nexnet/protocol";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { UsernameTree, stateCommitment, type UsernameProof } from "./usernames.js";
import {
  digest,
  identityOf,
  relayRegistrationMessage,
  credentialDeviceChallenge,
  signerId,
  transactionId,
  verifyTransaction,
  type Genesis,
  type Transaction,
  type RoomPost,
  type Command,
  type RelayRecord,
  type CertifiedDeviceAction,
  type CredentialRecord,
} from "./protocol.js";

export interface Account {
  root: Exclude<Command["signer"], { kind: "device" }>;
  createdAt: number;
  lastActiveAt: number;
  username: string | null;
  devices: Map<string, { expiresAt: number; revoked: boolean; credential?: string }>;
  certificates: Map<string, CertifiedDeviceAction & { signature: string }>;
  credentials: Map<string, CredentialRecord>;
  revokedCredentials: Set<string>;
}

/** Rebuildable public indexes. Only signed blocks are authoritative. */
export class ChainState {
  accounts = new Map<string, Account>();
  names = new Map<string, string>();
  nonces = new Map<string, number>();
  posts: RoomPost[] = [];
  groups = new Map<string, string>();
  relays = new Map<string, RelayRecord>();

  private dataRoot(): string {
    const sorted = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return digest("nexnet chain state data v2", {
      accounts: sorted(this.accounts).map(([id, a]) => [
        id,
        {
          ...a,
          devices: sorted(a.devices),
          certificates: sorted(a.certificates),
          credentials: sorted(a.credentials),
          revokedCredentials: [...a.revokedCredentials].sort(),
        },
      ]),
      nonces: sorted(this.nonces),
      posts: this.posts,
      groups: sorted(this.groups),
      relays: sorted(this.relays),
    });
  }

  root(): string {
    return stateCommitment(this.dataRoot(), new UsernameTree(this.names).root);
  }

  usernameProof(name: string): UsernameProof {
    return { dataRoot: this.dataRoot(), tree: new UsernameTree(this.names).proof(name) };
  }

  async apply(
    tx: Transaction,
    timestamp: number,
    height: number,
    genesis: Pick<Genesis, "owner">,
    rules: Inauguration,
  ): Promise<ChainState> {
    const { command } = tx;
    const { signer, action } = command;
    const id = identityOf(signer);
    const account = this.accounts.get(id);
    const root = signer.kind !== "device";
    const grant = signer.kind === "device" ? account?.devices.get(signer.publicKey) : null;
    const nameOwner = action.type === "username.register" ? this.names.get(action.username) : undefined;
    const previousOwner = nameOwner ? this.accounts.get(nameOwner) : undefined;
    const operations = {
      "device.authorize": 1,
      "username.register": 2,
      "room.post": 3,
      "device.revoke": 4,
      "identity.register": 5,
      "device.certify": 6,
      "group.register": 7,
      "relay.register": 8,
      "relay.unregister": 9,
      "credential.register": action.type === "credential.register" && action.credential.kind === "ssh" ? 10 : 11,
      "credential.revoke": 12,
      "passkey.certify": 13,
      "ssh.certify": 14,
    };
    const registryOwner =
      action.type === "group.register"
        ? this.groups.get(action.groupId)
        : action.type === "relay.register"
          ? this.relays.get(action.registration.publicKey)?.operator
          : action.type === "relay.unregister"
            ? this.relays.get(action.publicKey)?.operator
            : undefined;
    const relayProofOk =
      action.type !== "relay.register" ||
      verify(
        fromHex(action.registration.publicKey),
        relayRegistrationMessage(command.chainId, id, action.registration),
        fromHex(action.relaySignature),
      );
    const grantOk = root ? !!account : !!grant && !grant.revoked && grant.expiresAt > timestamp;
    const recent = this.posts.filter((p) => p.identity === id && p.at > timestamp - 60_000);
    const textOk =
      action.type !== "room.post" ||
      (action.text.trim().length > 0 &&
        !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(action.text) &&
        (action.room !== "updates" || genesis.owner === id) &&
        recent.length < 5);
    const certifying =
      action.type === "device.certify" || action.type === "passkey.certify" || action.type === "ssh.certify";
    const authorizing = action.type === "device.authorize" || certifying;
    const existingCertificate = certifying ? account?.certificates.get(action.deviceId) : null;
    let credentialProofOk = true;
    let credentialCounter = 0;
    if (action.type === "credential.register" && action.credential.kind === "ssh")
      credentialProofOk = sshFingerprint(fromHex(action.credential.publicKey)) === action.credential.id;
    if (action.type === "passkey.certify" || action.type === "ssh.certify") {
      const kind = action.type === "passkey.certify" ? "passkey" : "ssh";
      const key = `${kind}:${action.credentialId}`;
      const registered = account?.credentials.get(key);
      credentialProofOk = false;
      if (
        registered &&
        !account?.revokedCredentials.has(key) &&
        signer.kind === "device" &&
        signer.publicKey === action.publicKey
      ) {
        const challenge = fromHex(credentialDeviceChallenge(command));
        if (action.type === "ssh.certify" && registered.credential.kind === "ssh") {
          credentialProofOk = verifySshSignature(
            action.sshSignature,
            challenge,
            fromHex(registered.credential.publicKey),
          );
        } else if (action.type === "passkey.certify" && registered.credential.kind === "passkey") {
          try {
            const result = await verifyAuthenticationResponse({
              response: action.assertion,
              expectedChallenge: toBase64Url(challenge),
              expectedOrigin: registered.credential.origin,
              expectedRPID: registered.credential.rpId,
              credential: {
                id: registered.credential.id,
                publicKey: new Uint8Array(fromBase64Url(registered.credential.publicKey)),
                counter: registered.counter,
              },
              requireUserVerification: true,
            });
            credentialProofOk = result.verified;
            credentialCounter = result.authenticationInfo.newCounter;
          } catch {
            credentialProofOk = false;
          }
        }
      }
    }
    const grantBodyOk =
      !authorizing ||
      (!account?.devices.get(action.publicKey)?.revoked &&
        (!certifying ||
          ((!existingCertificate ||
            (existingCertificate.publicKey === action.publicKey &&
              existingCertificate.encryptionPublicKey === action.encryptionPublicKey)) &&
            action.issuedAt <= timestamp &&
            action.issuedAt >= timestamp - 5 * 60_000 &&
            action.expiresAt > action.issuedAt &&
            action.expiresAt - action.issuedAt <= 11 * 60 * 60_000)));
    const windowOk =
      Math.abs(command.createdAt - timestamp) <= 5 * 60_000 &&
      (!authorizing || (action.expiresAt > timestamp && action.expiresAt <= timestamp + 11 * 60 * 60_000)) &&
      (authorizing || action.type === "identity.register" || !!account);
    await rules.apply([
      operations[action.type],
      account ? timestamp - account.createdAt : 0,
      account?.username ? 1 : 0,
      action.type === "credential.register"
        ? account?.credentials.has(`${action.credential.kind}:${action.credential.id}`)
          ? 1
          : 0
        : nameOwner
          ? 1
          : 0,
      previousOwner ? timestamp - previousOwner.lastActiveAt : 0,
      action.type === "username.register"
        ? action.username.length
        : action.type === "relay.register"
          ? action.registration.publicKey.length
          : action.type === "credential.register"
            ? [...(account?.credentials.values() ?? [])].filter(
                (entry) => entry.credential.kind === action.credential.kind && !entry.revoked,
              ).length
            : 0,
      root ? 1 : 0,
      (await verifyTransaction(tx)) ? 1 : 0,
      command.nonce === (this.nonces.get(signerId(signer)) ?? 0) + 1 ? 1 : 0,
      windowOk ? 1 : 0,
      textOk && grantBodyOk && relayProofOk && credentialProofOk ? 1 : 0,
      action.type === "credential.register"
        ? account?.revokedCredentials.has(`${action.credential.kind}:${action.credential.id}`)
          ? 0
          : 1
        : grantOk
          ? 1
          : 0,
      registryOwner ? 1 : 0,
      registryOwner === id ? 1 : 0,
    ]);
    const next = new ChainState();
    next.accounts = structuredClone(this.accounts);
    next.names = new Map(this.names);
    next.nonces = new Map(this.nonces);
    next.posts = [...this.posts];
    next.groups = new Map(this.groups);
    next.relays = structuredClone(this.relays);
    let owner = next.accounts.get(id);
    if (!owner) {
      if (signer.kind === "device") throw new Error("Device cannot create an account");
      owner = {
        root: signer,
        createdAt: timestamp,
        lastActiveAt: timestamp,
        username: null,
        devices: new Map(),
        certificates: new Map(),
        credentials: new Map(),
        revokedCredentials: new Set(),
      };
      next.accounts.set(id, owner);
    }
    owner.lastActiveAt = timestamp;
    switch (action.type) {
      case "identity.register":
        break;
      case "group.register":
        next.groups.set(action.groupId, id);
        break;
      case "relay.register":
        next.relays.set(action.registration.publicKey, {
          registration: structuredClone(action.registration),
          operator: id,
          registeredAt: next.relays.get(action.registration.publicKey)?.registeredAt ?? timestamp,
          updatedAt: timestamp,
          active: true,
        });
        break;
      case "relay.unregister": {
        const relay = next.relays.get(action.publicKey);
        if (!relay) throw new Error("Accepted relay removal without an existing record");
        relay.active = false;
        relay.updatedAt = timestamp;
        break;
      }
      case "device.certify":
      case "passkey.certify":
      case "ssh.certify": {
        const credential =
          action.type === "device.certify"
            ? undefined
            : `${action.type === "passkey.certify" ? "passkey" : "ssh"}:${action.credentialId}`;
        owner.certificates.set(action.deviceId, { ...action, signature: tx.signature });
        owner.devices.set(action.publicKey, {
          expiresAt: action.expiresAt,
          revoked: false,
          ...(credential ? { credential } : {}),
        });
        const record = credential && owner.credentials.get(credential);
        if (record && action.type === "passkey.certify") record.counter = credentialCounter;
        break;
      }
      case "credential.register":
        owner.credentials.set(`${action.credential.kind}:${action.credential.id}`, {
          credential: structuredClone(action.credential),
          counter: action.credential.kind === "passkey" ? action.credential.counter : 0,
          revoked: false,
        });
        break;
      case "credential.revoke": {
        const key = `${action.kind}:${action.credentialId}`;
        owner.revokedCredentials.add(key);
        const record = owner.credentials.get(key);
        if (record) record.revoked = true;
        for (const device of owner.devices.values()) if (device.credential === key) device.revoked = true;
        break;
      }
      case "device.authorize":
        owner.devices.set(action.publicKey, { expiresAt: action.expiresAt, revoked: false });
        break;
      case "device.revoke":
        owner.devices.set(action.publicKey, { expiresAt: timestamp, revoked: true });
        break;
      case "username.register": {
        if (nameOwner) {
          const former = next.accounts.get(nameOwner);
          if (former) former.username = null;
        }
        owner.username = action.username;
        next.names.set(action.username, id);
        break;
      }
      case "room.post":
        next.posts.push({
          id: transactionId(tx),
          height,
          room: action.room,
          identity: id,
          username: owner.username,
          text: action.text,
          at: timestamp,
        });
        break;
    }
    next.nonces.set(signerId(signer), command.nonce);
    return next;
  }
}
