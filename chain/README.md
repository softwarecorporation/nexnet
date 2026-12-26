# Nexnet chain app (`.in`)

Application logic for scarce public state. **No private chat content.**

## Status

Shared transition rules live in `rules.in`. `nexnet_chain.in` runs their
self-check. `execute.in` supplies the transaction acceptance entrypoint used by
the [single-validator and fixed-committee development nodes](../packages/chain/README.md).
Public indexes and persistence remain in the TypeScript host.

## Rules encoded

| Code | Meaning                                                           |
| ---- | ----------------------------------------------------------------- |
| 0    | ok                                                                |
| 1    | username too short                                                |
| 2    | username too long                                                 |
| 3    | wallet already owns username (AD-10)                              |
| 4    | account younger than 7d                                           |
| 5    | username taken (owner active)                                     |
| 10   | transfer disabled                                                 |
| 11   | group creator already set (AD-23)                                 |
| 12   | relay key empty (AD-22)                                           |
| 13   | identity root already bound                                       |
| 20   | already a validator                                               |
| 21   | insufficient stake                                                |
| 22   | validator set full (max 21)                                       |
| 23   | leave would drop below min 4                                      |
| 30   | identity id is not derived from the wallet                        |
| 31   | identity proof is not signed by the wallet                        |
| 32   | too many ssh keys (max 8)                                         |
| 33   | ssh key already registered                                        |
| 34   | ssh key revoked                                                   |
| 35   | credential commitment not signed by the wallet                    |
| 36   | revocation sequence stale                                         |
| 37   | revocation not signed by the wallet                               |
| 38   | device certificate revoked (itself or its authorising credential) |
| 39   | device certificate expired                                        |
| 40   | revocation sequence too far ahead                                 |
| 41   | transaction nonce is not next for this signer                     |
| 42   | transaction time, account, or device lifetime is invalid          |
| 43   | this action requires the root wallet                              |
| 44   | public post body, permission, or rate limit is invalid            |
| 45   | unknown chain action                                              |
| 46   | device grant is revoked or certificate fields are invalid         |
| 47   | relay key belongs to another operator or has no registration      |
| 48   | relay metadata lacks consent from the relay signing key           |
| 49   | passkey capacity reached (max 16 live credentials)                |
| 50   | credential proof does not authorize this device transaction       |

Constants:

- `MIN_ACCOUNT_AGE_MS` = 7 days
- `INACTIVITY_RELEASE_MS` = 90 days
- validators: min 4, max 21, target 7 (AD-14)

## Run self-check

```bash
in execute chain/nexnet_chain.in
# expect exit / return 0
```

## Client mirror

`packages/client/src/chain-stub.ts` (`DevChainClient`) remains the identity
adapter used by the older gateway. The new chain node executes `.in` for
identity registration, device grants and certificates, usernames, and public posts, but does not yet cover the older
adapter's complete identity API.
It also records group creators, relay registrations, and wallet-approved
passkey and SSH credentials. Credential assertions authorize or renew devices
through signed transactions without a central challenge database. Membership,
private group names, and private messages stay off-chain.

## Parity with the development chain

`packages/client/src/__tests__/chain-in-parity.test.ts` generates one-rule
programs from `rules.in`, runs them with `in execute`, and checks the
exit status against what `DevChainClient` does for the same situation. The test
is skipped when `in` is not installed.

## What `.in` cannot do yet (verified against inauguration)

- **No map or table type.** `let m: Map<Int, Int>` fails with "unknown type in
  `let` annotation", so identities, usernames, credentials and revocations
  cannot live in `.in` state. The rules above take pre-resolved flags.
- **No Ed25519, BLAKE3 or CBOR in the language.** Signature checks, identity
  derivation and event verification stay in TypeScript, and the `.in` rules
  trust the flags the caller computes.
- **No language-native persistence or networking.** The new TypeScript node
  hosts the public SQLite ledger, signed blocks, HTTP API, and replay. It offers
  single-validator mode and experimental fixed-committee HotStuff consensus.
  The gateway still refuses `NEXNET_MODE=chain` because its complete identity
  interface has not been connected to this node.
- The host reads the integer execution result from `in execute --verbose`.
  Rejection codes are not inferred from the operating system's exit status.
