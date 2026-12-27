# Terminal agent protocol

The terminal UI (`terminal/`, Rust, Crepuscularity) holds no keys and speaks no
network protocol. It talks to an **agent** with newline-delimited JSON. The agent
connects the UI to a wallet and either the development gateway or a pinned chain.
The chain browser adapter never receives the root wallet key.

Agents:

- `packages/agent` (Bun) for Linux and macOS terminals. The UI spawns it as a
  child process and uses its stdin/stdout.
- A browser host bridge for the website's Linux guest, over the serial line
  `/dev/hvc0` virtio console. Every line carries the prefix `@@nexnet ` so
  non-protocol console output can be ignored.

Each line is one JSON object, at most 65536 bytes, UTF-8.

## Requests (UI to agent)

```json
{"id": 1, "cmd": "hello", "protocol": 1}
{"id": 2, "cmd": "state"}
{"id": 3, "cmd": "identity.create"}
{"id": 4, "cmd": "signin", "method": "wallet"}
{"id": 5, "cmd": "signout"}
{"id": 6, "cmd": "history", "channel": "public", "limit": 50}
{"id": 7, "cmd": "post", "channel": "public", "body": "text"}
{"id": 8, "cmd": "subscribe", "channels": ["updates", "public"]}
```

`method` is an exact value from `hello.methods`, including browser wallet labels.
The development gateway offers `wallet`, `ssh`, and `passkey`.
`channel` is `updates` or `public`.
`body` is 1 to 2000 UTF-8 bytes.

## Responses (agent to UI)

```json
{"id": 1, "ok": true, "result": {}}
{"id": 7, "ok": false, "error": {"code": "forbidden", "message": "..."}}
```

Error codes: `unconfigured`, `offline`, `unauthenticated`, `forbidden`,
`revoked`, `rate_limited`, `invalid`, `internal`.

## Results

`hello`: `{"agent": "name", "protocol": 1, "methods": ["wallet", "ssh"]}`.
`methods` lists the sign-in methods this agent can perform.

`state` and the `state` event carry:

```json
{
  "gateway": { "status": "online", "url": "https://..." },
  "identity": { "id": "64hex", "short": "nx1abcd…wxyz", "username": null },
  "session": { "method": "ssh", "expiresAt": 1790000000000 },
  "owner": false
}
```

`gateway.status` is `unconfigured` (no gateway URL known), `offline` or `online`.
`identity` and `session` are `null` until they exist. `owner` is true only when the
signed-in identity matches the gateway's owner identity.

`history`: `{"channel": "public", "messages": [Message]}` oldest first.
`post`: `{"message": Message}`. `identity.create`, `signin` and `signout`: the
new `state` object.

## Events (agent to UI, no id)

```json
{"event": "message", "channel": "public", "message": Message}
{"event": "state", "state": {}}
{"event": "error", "code": "offline", "message": "..."}
```

`Message`:

```json
{
  "id": "64hex",
  "author": { "id": "64hex", "short": "nx1abcd…wxyz", "username": null },
  "body": "text",
  "at": 1790000000000
}
```

## Rules for the UI

- Reading works signed out; the UI shows `updates` and `public` history first.
- `updates` is never editable for non-owners; only `owner: true` may post there.
- Posting needs a session; the UI must present identity creation and sign-in
  rather than failing silently.
- The UI never displays raw tokens, keys or signatures.

## Chain-backed browser host

`@nexnet/agent/browser-chain` exports `createBrowserChainBridge({ url, genesis },
send)`. Bundle the module on the host site. `url` is the chain origin and
`genesis` is independently pinned JSON. The returned bridge accepts serial bytes
through `feed(bytes)` and releases its subscriptions and wallet listeners on
`close()`. Neither configuration nor failed verification falls back to the
gateway's development authority.

`hello` adds `chainBacked: true` and `browserAccount: true`. Both fields default
to false in older clients. EIP-6963 wallet announcements supply the method
labels, with an EIP-1193 injected-wallet fallback. `signin` asks the selected
wallet to authorize an eleven-hour posting key on Nexnet. The root key stays in
the external wallet. The posting key exists only in page memory. Account,
network, and provider-disconnect events discard the session.

The state adds public `walletAddress` and `ownerConfigured` fields. The existing
`gateway` field describes the chain connection in this mode. Ownership comes
only from genesis. Session expiry ends posting authority, not the identity.

The host also accepts these requests:

```json
{"id": 9, "cmd": "username.register", "username": "my_name"}
{"id": 10, "cmd": "identity.copy"}
{"id": 11, "cmd": "identity.forget"}
```

`username.register` requires a connected wallet and returns state only after
verified inclusion. The chain enforces account age, uniqueness, and one name
per wallet. `identity.copy` copies the public ID through the host callback.
`identity.forget` invokes an explicit legacy-data removal callback. It does not
delete the external wallet or public history. The terminal confirms removal
with uppercase X.

`history`, `post`, and subscriptions use verified finalized chain records.
Public posts are permanent. Private messages never enter this adapter.
History responses fit the serial frame limit by dropping the oldest records
first. Subscription cursors bridge the history-to-subscribe interval. If a
client misses more than the 200-post refresh window, it receives `history_gap`
and must reload history.

`@nexnet/agent/chain` exposes the same adapter for other hosts. The host supplies
a `connect(method, signal)` callback returning a `RoomSession` and optional
public wallet address. It can connect an external wallet or use an already
approved credential. The bridge aborts pending sign-in when the user disconnects
or selects another method. Copying public IDs and deleting legacy data are
optional host callbacks. `drain()` waits for accepted requests before shutdown.

## Chain-backed native agent

The Bun agent selects chain mode when either `NEXNET_CHAIN_ENDPOINT` or
`NEXNET_CHAIN_GENESIS` is set. Both values are required. `NEXNET_CHAIN_ENDPOINT`
can list comma-separated origins for the same pinned genesis; the client fails
over only on connection or timeout failures, never after a validation error or
redirect. Invalid or incomplete configuration fails startup without opening
the development wallet.

Chain mode supports `serve`. Set `NEXNET_IDENTITY` to the existing full
64-character lowercase hex identity, and `NEXNET_SSH_KEY` to an Ed25519 key
or its public-key file. The external root wallet must first approve that SSH
credential on the same chain. The agent advertises `ssh` only when the identity
and a usable public key are configured. A configured public key alone does not
grant access. Validators verify its registration, signature, and revocation.

Each sign-in asks `ssh-agent` or `ssh-keygen` to sign a new device authorization
in the `nexnet-auth` namespace. The agent keeps its temporary posting key in
memory and discards it on sign-out or exit. It never creates a root wallet or
links a legacy account. Restarting requires sign-in again and preserves the
chain identity. Username claims and credential changes still require the root
wallet through another host. This native path does not implement passkey prompts
on Linux or wallet-extension discovery outside a browser.

The terminal protocol stays unprefixed on stdin and stdout. Requests remain
bounded, and the agent finishes accepted requests before exiting at stdin EOF.
The `gateway` state field describes the pinned chain endpoint in this mode.
`walletAddress` is null for credential sessions because an SSH key is not the
account's root wallet address. With neither chain setting present, the older
development gateway behavior remains unchanged.

## Chain-backed OpenTUI reference client

The reference client uses the same chain settings, full identity ID, and
wallet-approved SSH key as the native agent. `NEXNET_RELAY_URL` selects its
messaging relay. `NEXNET_PRESENCE_URL` selects the prekey service needed for DMs
between processes. Both services must use the same pinned chain authority.

When either chain setting is present, the login screen offers credential sign-in
instead of identity generation. Invalid or incomplete settings fail without a
development-wallet fallback. The root wallet stays outside the client.
Separate temporary device certificates authorize encrypted messaging and public
room posts. The messaging certificate renews through the approved SSH key.

Before the first sign-in, run `bun run --cwd packages/tui device:setup` with
the chain settings and `NEXNET_IDENTITY` configured. This command creates a
random unlock key in the OS keychain. It never prints the key or writes it
beside the database. Repeating the command keeps the existing key. If a database
exists but its key is missing, setup refuses to replace the key.

`NEXNET_DEVICE_DIR` selects the encrypted device directory. The default is
`~/.local/share/nexnet/<chain-id>/<identity-id>`. `NEXNET_DEVICE_SECRET_SERVICE`
and `NEXNET_DEVICE_SECRET_NAME` select a host-managed keychain entry. Their
defaults isolate each identity, chain, and directory. There is no environment
variable or plaintext-file fallback for the unlock key. A host without an
unlocked OS keychain cannot open private history.

Open a room or DM, type a message, and press **Enter** to send it.
In `general` and `dev`, a check mark means the client verified the exact post
in public chain history. The client polls for new posts every five seconds.
If the connection drops before a reply arrives, the client checks history
without reposting. If history is unavailable, check the room before retrying.
To retry a rejected post, enter the same text in the same room. This replaces
the local error row. Unconfirmed drafts do not survive sign-out.

Private DMs and their receipts stay off the public chain. **Queued on this
device** means the sender still holds a retry copy. A check mark on your DM
means your device verified and saved the recipient's delivery receipt. It
does not mean the recipient read the message.

The encrypted local database retains received messages, sent text, delivery
receipts, and pending encrypted envelopes. Sent text commits in the same
transaction as its delivery obligation. After a restart, sign in with the same
identity and pinned chain and unlock the original device directory. The client
reloads retained messages and resumes pending deliveries. Renewing the device
certificate preserves the queue. Revoking the device or its credential blocks
those deliveries.

Press `o` on the chat list to sign out. The client clears the account from the
screen, cancels requests, stops retries, clears the in-memory device signing
key, and releases the database lock. It keeps committed history and queued
messages on disk. A late response cannot update the next session.

The client also signs out if the relay rejects authentication or the verified
chain history shows the messaging device has lost access. The five-second room
poll checks for this even when you send nothing. A failed poll alone does not
prove revocation. A temporary relay disconnect allows the client to reconnect.
Sign-out cannot recall a message that has already left the device.

**A replacement device starts with no private history.** Signing in with the
same identity does not copy the inbox or delivery queue to a new directory.
With both devices open, press `h` on the chat list to [transfer one DM](multi-device.md#transfer-one-dm-in-opentui).
Review and approve the export and restore separately. A **transferred** label
identifies a display copy without a local delivery receipt. Pending sends
remain on the original device. The approved SSH key can renew access to the
original device after its certificate expires, but it cannot replace a lost
database or unlock key. A wrong key, mismatched identity, or incomplete outbox
stops sign-in without replacing the store.

Public history reloads from the chain. Username and credential management still
require an external-wallet host. With neither chain setting present, the
original temporary development-identity flow remains available.

The Discover screen requires `NEXNET_DISCOVERY_URL`, a bare HTTPS origin or
loopback HTTP origin for local development. Its service must use the same
pinned chain. Enter an exact interest tag, such as `software.rust`, or a
language query, such as `lang:en`, then press Enter. Tab switches between the
search field and results. Up and down select a person. Enter opens that
person's private conversation. Search omits the signed-in identity and never
publishes a profile. Names come from verified chain history. Other profile
fields and online status come from the discovery service.

The screen shows missing configuration, service errors, and empty results.
After an error, Enter retries the current query. Results arriving after sign-out
cannot populate the next account's directory.

Press `p` on the chat list to open the optional public profile. Opening it
loads the current discovery profile without publishing anything. Tab selects
the bio, comma-separated interest tags, or comma-separated languages.
Ctrl+S publishes those fields through the current certified device. Ctrl+R
reloads the published version. Ctrl+D asks for confirmation before removing
the public listing. Removal does not erase copies others have received or
delete the wallet, username, or private history. Drafts exist only on this
screen and disappear when you leave it. Username changes remain root-wallet
actions and are not editable profile fields.

Press `r` on the chat list to open private random matching. Opening the screen
sends no match request. Enter requests a candidate using the interests and
languages in the current public profile. A profile with at least one tag or
language is required. Matching requires the native private route described
below; the client refuses a direct-route request before reading the profile.

The discovery service selects an eligible online identity. That result is a
service claim, not a guarantee that the person remains online. Enter opens
the selected DM without sending a message. `n` skips the candidate and requests
another. The screen excludes up to 256 recently returned identities until you
leave it. Requests never retry automatically, including after rate limits.

`b` asks for confirmation before excluding the candidate from matching on that
discovery service. `y` submits the block; `n` or Escape cancels. A failed block
retains the candidate and offers a retry. This matching block does not suppress
incoming DMs. The screen labels insufficient reputation evidence without
presenting it as an adverse rating. Group listings remain SDK-only.

## Native Tor routing

The OpenTUI client selects private routing when `NEXNET_TOR_PROXY` is set.
The value must be a bare HTTP URL with a literal loopback address and an
explicit port, such as `http://127.0.0.1:9080`. An independently operated Tor
daemon must expose an `HTTPTunnelPort` there. Nexnet does not install or start
Tor. The adapter requires Bun 1.4.4 or newer.

Private mode routes chain requests, discovery, prekey requests, and relay
WebSockets through the selected proxy. All service endpoints must use HTTPS
or WSS. TLS certificate verification remains enabled. HTTP redirects fail
instead of selecting another route. An unavailable proxy fails without a
direct fallback. Direct peer connections and attachment transfers are disabled.

Both `NO_PROXY` and `no_proxy` must be unset or empty before sign-in. Bun can
bypass an explicit WebSocket proxy when either variable is set, so Nexnet
refuses private WebSockets in that configuration. HTTP requests explicitly
disable the bypass. Each adapter uses a fresh proxy isolation credential.
Whether Tor separates circuits depends on the daemon's isolation settings.

The login screen discloses the configured local proxy. The connected status
bar shows `Tor` when the private adapter is active. That marker identifies the
selected route; it does not attest that the local proxy runs Tor. The relay
still sees account identity and timing. The Tor entry sees the client's IP,
and the exit sees service destinations. Private routing does not make public
profiles, online status, or blockchain posts anonymous.

This adapter is native-only. Browser widgets do not inherit it. It does not
implement Nexnet-operated onion relays, per-session route selection, or the
automatic route setup for random matching. The reference client instead
requires an already-private sign-in before matching.
