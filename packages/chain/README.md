# Nexnet development chain

This package provides a single-validator development chain, an experimental
fixed-committee HotStuff service, and a browser-safe client. Username and
public-post acceptance invokes the actual inauguration executable. There is
no TypeScript rules fallback. Neither mode is a deployed production network.

`chain/execute.in` invokes the username policy in `chain/rules.in`. The host
verifies signatures and supplies public-state facts. The `.in` sources are
snapshotted when the executor starts and their digest is pinned in genesis.
The application digest also pins the state commitment format. Changing the
rules or that format requires a different network or an explicit future upgrade
mechanism. Restart replays every stored block through that same application.

## Configuration

`bun run --filter @nexnet/chain start` reads these environment variables:

| Variable                  | Meaning                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| `NEXNET_CHAIN_MODE`       | Must equal `single-validator-development`.                                                 |
| `NEXNET_CHAIN_DATABASE`   | SQLite ledger path. Contains public blocks, not private keys.                              |
| `NEXNET_CHAIN_NETWORK`    | Explicit network name, pinned in genesis.                                                  |
| `NEXNET_VALIDATOR_SECRET` | Operator-supplied 32-byte Ed25519 seed, lowercase hex. Supply through your secret manager. |
| `NEXNET_IN_BINARY`        | Path to the inauguration `in` executable.                                                  |
| `NEXNET_IN_WORK_DIR`      | Scratch directory for generated integer-only `.in` entrypoints.                            |
| `NEXNET_OWNER_IDENTITY`   | Optional full 64-character identity permitted to post to `updates`. Defaults to no owner.  |
| `HOST`                    | Listen address. Defaults to `127.0.0.1`.                                                   |
| `PORT`                    | Listen port. Defaults to `8798`.                                                           |

The compiler revision exercised by CI is
`softwarecorporation/inauguration@17ea8b8f580f8775677c3ba51ce408e1a58fa4b1`.
CI builds `in-cli/Cargo.toml` with `--locked --bin in` and requires the
real-executor chain and room tests. Ordinary unit-test runs skip that
integration suite when no compiler is configured.

The startup event includes the public genesis and chain ID. Clients must
obtain and pin that genesis through a trusted channel. A bare HTTPS endpoint
is required outside loopback development. The service has no TLS terminator,
public rate-limiting proxy, validator key manager, or production deployment.

## HTTP interface

| Request                         | Result                                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /v1/chain/info`            | Public genesis, development mode, height, and head.                                             |
| `GET /v1/chain/blocks?after=0`  | Up to 100 signed blocks after the supplied height.                                              |
| `GET /v1/chain/usernames/:name` | A username membership or absence proof and its signed state checkpoint.                         |
| `POST /v1/chain/transactions`   | Validate and commit one signed transaction. Same-transaction retries return the original block. |

Requests accept no cookies and use public CORS. Transactions are bounded to
16 KiB and the queue to 32 pending submissions. Root wallets can authorize or
revoke temporary device keys, register a username, and post. Authorized devices
can post until expiry or revocation. Posts are limited to five per minute per
identity and 2,000 UTF-8 bytes each. Usernames require a seven-day-old account,
allow one owned name per wallet, and can be reclaimed after 90 inactive days.

The signed ledger is authoritative. Account, name, nonce, grant, and post
indexes rebuild from it. There is no separate account/session database. This
does not make the chain stateless: validators must keep its public history.
The current client downloads that history and verifies signatures and ancestry;
it trusts the pinned validator for state-transition correctness.

## Fixed-committee service

`bun run --filter @nexnet/chain start:committee` requires
`NEXNET_CHAIN_MODE=fixed-committee-experimental`. It shares the database,
validator-secret, inauguration, host, and port settings above. Instead of a
network name and owner setting, it requires these JSON values:

- `NEXNET_COMMITTEE_GENESIS` pins version 2, network name, application digest,
  initial state root, owner, epoch, and 4–21 distinct weighted validator keys.
- `NEXNET_COMMITTEE_PEERS` lists the other validators as `{validator, url}`
  objects. URLs must be HTTPS origins, except loopback HTTP for local tests.

Every validator executes proposals before voting. SQLite stores proposals,
votes, locks, and timeouts before the node releases signed messages. A quorum
requires strictly more than two-thirds of the pinned voting power. Three
consecutive certified blocks finalize their oldest block. An adaptive timeout
replaces an unavailable leader after a timeout quorum.

The current transport directs polling through the view leader. The leader
collects peer votes and pending transactions. Other validators follow that
leader. After a timeout, validators also contact the next leader, which collects
timeouts to replace the unavailable leader. Every other committee member must
have a configured endpoint.

The transport imports signed proposal history in bounded pages. A restarted
validator can still list validly signed proposals from a branch that lost to a
newer final block. Peers ignore such obsolete proposals and their descendants
without voting on or admitting them, then continue importing canonical history.
Polling, history catch-up, and unaggregated certificates still prevent a claim
of the design's linear byte complexity per view. Its transaction queue is bounded to 32 entries,
exists only in memory, and never acknowledges finality at queue admission.
Clients can retry the same signed transaction after a restart. Selection orders
transactions by digest, defers unmet dependencies, and skips rule rejections.

| Request                               | Result                                                              |
| ------------------------------------- | ------------------------------------------------------------------- |
| `GET /v2/chain/info`                  | Pinned genesis, finalized height and head, and a three-chain proof. |
| `GET /v2/chain/blocks?after=0`        | Up to four finalized proposals after the supplied height.           |
| `POST /v2/chain/transactions`         | Queue a signed transaction and return its digest with HTTP 202.     |
| `GET /v2/consensus/status`            | Peer voting and timeout state. This is not a finalized checkpoint.  |
| `GET /v2/consensus/proposals?after=0` | Up to four proposals in stored insertion order, including forks.    |
| `GET /v2/consensus/pending`           | Pending public transactions.                                        |

`NexnetChain` accepts either genesis version. In committee mode, it verifies
the finality proof, proposal ancestry, and transaction signatures before it
changes its public indexes. `submit` waits for verified inclusion rather than
treating HTTP 202 as success. Rooms and chain-backed messaging authority use
the same client. Browsers trust the pinned committee's execution quorum;
they do not execute inauguration. Username lookups can verify Merkle ownership
proofs without downloading history, as described below.

The SQLite revision check excludes competing writers to the same database.
It cannot protect copied databases with the same validator key. Operators
must never restore a live validator to an older snapshot or run copies of its
key against independent databases. Safe validator backup and key management
remain operator responsibilities.

Compiler-backed tests cover four HTTP validators, an unavailable leader,
minority partitions, paginated catch-up, SQLite restart, concurrent room
sessions, and rejection of an insufficient finality proof.

## Not implemented by this package

- Epoch transitions, stake-ranked committee selection, staking, slashing, or emissions.
- Linear byte complexity per view, production denial-of-service protection, or validator key management.
- Independent browser execution, pruning, or checkpoints across browser restarts.
- The older `ChainApiClient` contract for passkey commitments and SSH keys.
- Treasury operations or migration of the website gateway's existing accounts and posts.
- A production network, selected validators, or default trusted genesis.

Those boundaries are intentional and visible. This development protocol must
not be advertised as the completed original Nexnet design. The older gateway
still rejects `NEXNET_MODE=chain`; it cannot safely use a partial identity API.

## Verify a username without downloading history

`await chain.lookupUsername("max")` returns the identity or `null`, the verified
checkpoint, and its timestamp. It makes one request to
`GET /v1/chain/usernames/:name` or `GET /v2/chain/usernames/:name`. It does not
populate the client's message history or change `checkpoint()`, which describes
the downloaded prefix. `resolveUsername` remains a synchronous read of that prefix.

The state commitment combines a digest of the other public indexes with a
count-bound Merkle root for sorted username and identity pairs. Odd tree levels
duplicate their last node. A membership proof authenticates the requested
name and identity. An absence proof authenticates its adjacent leaves or the
tree boundary. A missing result without a valid absence proof is an error.
Private messages, private group state, and contacts never enter this tree.

In development mode, the client checks the pinned validator's signature over
the state root. In committee mode, it checks the three-chain finality proof.
Both modes verify the Merkle path. Neither asks the RPC server to decide which
identity owns a name. They still trust the pinned validator or quorum to execute
the application rules correctly.

The client remembers observed lookup checkpoints in memory. Later lookups and
history syncs reject older checkpoints and conflicting blocks at the same
height. A first lookup cannot prove that an endpoint supplied the newest state.
The returned timestamp lets the caller apply a freshness policy. This memory
does not survive a reload. Epoch transitions remain unsupported.

The Merkle commitment changes the unpublished development application digest.
Older development databases fail closed rather than silently migrate or rewrite
their signed blocks. No production chain or existing website account is migrated.

## Public registries

Root wallets can bind a group ID to their identity with `group.register`.
The same creator may repeat that registration, but another identity cannot
replace the creator. The registry publishes no private group name, membership,
encryption keys, or messages. The network MLS client requires this registration in
chain mode and verifies the recorded creator before accepting membership changes.

`relay.register` publishes a relay key, operator identity, protocol versions,
HTTPS or WSS endpoints, source commit, build hash, binary checksum, and public
room retention interval. Both the operator wallet and the relay key consent.
The relay key signs `relayRegistrationMessage(chainId, operatorId, registration)`
from `@nexnet/chain/protocol`. The wallet then signs the transaction containing
that signature. Session posting keys cannot change either registry.

The original operator can update a relay or withdraw it with `relay.unregister`.
Withdrawal leaves a public record and reserves the key to its original operator.
That operator can reactivate it. The registry does not fetch endpoints or
claim that an operator actually runs the advertised binary.

After `sync()`, the client exposes `groupCreator(groupId)`, `relay(publicKey)`,
and `relays()`. The last method lists active registrations only. All reads use
verified public history. Compiler-backed tests cover ownership, metadata
consent, withdrawal, replay, and committee finality.

## Encrypted messaging authority

Root wallets can register a messaging device with `device.certify`. The record
binds its identity, device ID, signing key, encryption key, capabilities, and
validity window. The chain rejects key replacement for an existing device ID
and reauthorization of a revoked signing key. A certificate lasts at most
eleven hours. Wallet approval can renew that certificate without exporting the
wallet key. Public room posting grants and messaging certificates are separate.

`RoomSession.certifyDevice(device)` submits the wallet-approved certificate.
`NexnetChain.resolveDeviceCertificate(identityId, deviceId)` synchronizes and
resolves its current authority. The certificate's `rootSignature` field carries
the chain transaction signature. It is not a legacy standalone certificate.
Consumers must use the pinned chain resolver rather than verify that field
against a native root key.

`@nexnet/client` accepts `identityChain` for relay authentication, prekey proofs,
encrypted DMs, and delivery receipts. Chain proofs bind the network ID and
require chain-recorded authority. They cannot fall back to native root proofs.
Renewal verifies the returned certificate against the current chain record
before replacing the client's credentials.

The standalone relay, presence Worker, discovery Worker, and relay Worker
accept `NEXNET_CHAIN_ENDPOINT` and `NEXNET_CHAIN_GENESIS`. The genesis JSON is
independently pinned operator configuration. Setting only one value fails
startup. Omitting both preserves the legacy development mode. `NEXNET_CHAIN_ENDPOINT`
may list comma-separated origins for the same pinned genesis. `NexnetChain`
tries the remaining origins only when a request cannot obtain a response, then
keeps the working origin. Responses are still validated against the pinned
genesis; a wrong genesis, invalid proof, rollback, redirect, or mixed history
fails closed instead of being retried on another origin. Redirects are never
followed, requests omit credentials and cookies, and origins cannot contain
credentials, paths, queries, or fragments. Discovery reads usernames from the
chain rather than accepting a profile's claimed username.

Native persistent clients also accept `identityChain`. Synchronize the chain
before calling `createPersistentClient` or `openPersistentClient`. Supply
`chainId` instead of `rootPublicKey` in chain-backed `DeviceCredentials`. The
encrypted local database stores device keys, ratchets, inbox, and queue state.
It never receives the root wallet key. Recovery rejects a missing or mismatched
chain, a missing current certificate, and revoked credentials. This native
device database is separate from the browser embed, whose posting key exists
only in memory. Opening a database does not constitute interactive wallet or
passkey sign-in.

`reauthorizePersistentClient(config, identityId, authorize)` unlocks an existing
database and holds its writer lock during fresh wallet-approved authorization.
The callback receives the stored certificate, the new issue time, and a device
signing callback. It never receives the raw signing key. The returned
certificate must match the same identity, device keys, capabilities, and pinned
chain record. Recovery updates only that certificate. A failed local write
retains the inbox and pending sends even if the chain already accepted renewal.

Queued DMs use `resolveMessageCertificate(certificate, createdAt)` to check the
exact certificate against signed history at the message's claimed creation
time. Renewal or later expiry does not discard a sender's queued messages.
The resolver still rejects a device key or approving credential revoked in
the current verified history. Authentication, prekey publication, and delivery
receipts continue to require current device authority.

Revocation takes effect at the next chain authority check. Existing relay
sockets are not proactively disconnected. Receivers check sender authority,
and reconnects require a live recorded certificate. Private message bodies
remain encrypted and off-chain.

## Wallet-approved sign-in credentials

`credential.register` binds a passkey or SSH key to the approving wallet.
`credential.revoke` permanently revokes that credential and every dependent
device certificate. Re-registration of the same credential ID is rejected.
Each identity can have eight live SSH keys and sixteen live passkeys. The
passkey cap is a current implementation limit, not a protocol economics rule.

A passkey record contains its base64url credential ID, COSE public key, initial
counter, RP ID, and exact origin. An SSH record contains its Ed25519 public key
as lowercase hex and its OpenSSH SHA256 fingerprint. These records are public.
Registering the same credential on multiple identities exposes that relationship.
Private keys never enter the chain client or node.

`NexnetChain.certifyDeviceWithCredential({ identity, device, sign, authorization })`
authorizes a messaging device without contacting a central challenge service.
The `sign` callback uses the device's own key. `authorization` supplies either
a passkey `assert` callback or an SSH `sign` callback. The assertion or SSHSIG
binds the chain ID, transaction signer and nonce, credential, device keys,
capabilities, and lifetime. Validators check the proof before executing the
`.in` acceptance rule. Reusing the transaction is idempotent. Reusing an old
assertion in a different transaction is rejected.

For passkeys, `assert({ challenge, credential })` receives a base64url challenge
and the wallet-approved record. Call `navigator.credentials.get` with the
decoded challenge, recorded RP ID, allowed credential ID, and required user
verification. Return its serialized WebAuthn assertion. Cancellation rejects
the operation without creating a certificate or falling back to a wallet.
Validators verify the exact origin, RP ID, user verification, signature, and
counter through `@simplewebauthn/server`. Zero-counter authenticators remain
supported by that library's WebAuthn policy.

For SSH, `sign(challenge)` receives bytes. Return an OpenSSH SSHSIG using the
`nexnet-auth` namespace. Key custody can remain in an SSH agent or a local
key file controlled by the caller. The chain client never requests that file.

Credentials do not expire after eleven hours. Their device certificates do.
Each interactive open still needs explicit authorization. Possessing an
encrypted device database is not proof of a fresh passkey interaction.
The older gateway's challenge-based `ChainApiClient` is a separate contract
and remains disconnected from this transaction API.
