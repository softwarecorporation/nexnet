# Embed a Nexnet public room

`@nexnet/rooms` supplies a framework-free room widget and a headless session API.
It connects directly to a Nexnet chain endpoint. No Nexnet login server,
browser-held root key, hosted iframe, or third-party analytics is required.

This package is **not published**. Build a self-contained module or install its
local tarball as described below. The client supports one pinned development
validator or an experimental fixed weighted committee. Neither mode is a deployed production BFT network.
See [the chain implementation boundary](../chain/README.md).

## Build for another website

From the Nexnet repository, run these commands:

```sh
bun install --frozen-lockfile
bun run --filter @nexnet/rooms build
bun run --filter @nexnet/rooms verify:distribution
```

The `packages/rooms/dist` directory contains a browser ES module, bundled
TypeScript declarations, license notices, and source and output hashes.
It has no runtime package dependencies or imports of workspace packages.
Copy the directory to your website without removing its license files.
For a plain HTML page, change the imports in the example below to
`./nexnet-rooms/nexnet-rooms.js`, using your actual served path.

To install the build in another application, pack that directory with
`bun pm pack --ignore-scripts` and install the resulting `.tgz` file with
`bun add /path/to/nexnet-rooms-0.0.1.tgz`. The package metadata blocks accidental
registry publication. `verify:distribution` packs the build, installs it offline
in an isolated project, imports it in Node, and checks strict TypeScript use.

## Mount the widget

Provide a chain endpoint and a genesis file that you obtained independently
from the network operator. Do not fetch your trusted genesis from an untrusted
RPC endpoint at runtime.

```js
import { NexnetChain, ethereumWallet } from "@nexnet/rooms";
import { mountNexnetRoom } from "@nexnet/rooms/embed";
import genesis from "./nexnet-genesis.json";

const chain = new NexnetChain({ url: "https://chain.your-domain.example", genesis });
const room = mountNexnetRoom(document.getElementById("chat"), {
  chain,
  room: "your-service.community",
  wallet: async () => {
    if (!window.ethereum) throw new Error("Open this page in your wallet browser, or install a compatible wallet.");
    return ethereumWallet(window.ethereum);
  },
});

// When your application unmounts the page:
room.destroy();
```

Include `<div id="chat"></div>` in your page. Use a different room name for
each community. Matching names on the same chain share history across sites.
All rooms are public, including rooms embedded on otherwise private pages.

The example uses the legacy injected provider. If your app has an EIP-6963
wallet picker, pass its selected provider to `ethereumWallet` instead. A
WalletConnect EIP-1193 provider also fits this adapter, but this package does
not provision a WalletConnect project, relay, modal, or phone pairing UI.
Smart-contract-wallet signature validation is not supported in this version.

Omit both `wallet` and `passkeys` for a read-only embed. Connection starts only after a visitor
clicks **Connect wallet**. Text and wallet metadata render as text, not HTML.
The shadow root isolates the widget from host-page CSS. Customize
`--nexnet-background`, `--nexnet-text`, `--nexnet-muted`, `--nexnet-border`,
`--nexnet-hover`, and `--nexnet-focus` on the host element.

The composer rejects blank messages and drafts over 2,000 UTF-8 bytes without
truncating pasted text. **Post message** sends the draft and locks it while
the request is pending. Posts appear only in verified history. If a request
fails, the draft stays editable. **Refresh** checks history without resending.
Check that the post is missing before you press **Post message** again.

## Mount more than one room

Call `mountNexnetRoom` once per empty host element. Each widget has its own
history view, notices, session, and five-second refresh timer. Widgets may share
a chain client, but connecting one widget does not sign in another widget.

If a room has focus when you remove it, move focus to a stable control or
heading first. This example uses `<h1 id="rooms-title" tabindex="-1">Rooms</h1>`.
Leave focus alone when the visitor is in the other room.

```js
const gardenHost = document.getElementById("garden");
const garden = mountNexnetRoom(gardenHost, { chain, room: "garden" });
const workshop = mountNexnetRoom(document.getElementById("workshop"), {
  chain,
  room: "workshop",
});

await garden.refresh();
if (gardenHost.matches(":focus-within")) document.getElementById("rooms-title").focus();
garden.destroy();
// The workshop stays mounted. The empty garden host can now be reused.
const replacement = mountNexnetRoom(gardenHost, { chain, room: "garden" });
```

In a read-only room, Tab moves from the post history to **Refresh** and then
to **Your username**. Shift+Tab goes back. Enter or Space activates the focused
button or disclosure. The room name identifies each region, log, and status.
**Refresh** reports progress, failures, and recovery in that room. Background
checks do not repeat the same error or add old posts to the live log again.

If all posts fit, a vertical swipe over the history scrolls the host page.
If the history overflows, swipes stay inside the room, even at the newest post.
To scroll the page past a long history, swipe outside the history area.

The returned handle supports these lifecycle methods:

| Method                     | Behavior                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `refresh(): Promise<void>` | Synchronizes and renders this widget. Concurrent calls on the handle share one refresh. Failures appear in its status notice. |
| `disconnect(): void`       | Cancels pending sign-in and discards this widget's session. Public history remains mounted and continues refreshing.          |
| `destroy(): void`          | Cancels pending sign-in, disconnects, stops polling, and empties this widget's shadow root.                                   |

Destroy a widget before mounting another in the same host. Calls through a
destroyed handle do nothing, including repeated cleanup after a replacement
has mounted. A history read already in progress may finish, but the destroyed
widget cannot render its result. No lifecycle method recalls a submitted chain
transaction or disconnects another widget.

## Verify an independent host offline

With Chromium and `agent-browser` installed, run:

```sh
bun run --filter @nexnet/rooms verify:embed
```

This extends `verify:distribution`: it installs the local tarball offline into
an isolated consumer, typechecks and bundles `examples/two-rooms`, then opens
the host from a local file. Chromium checks both 1280px and 390px viewports.
Set `NEXNET_EMBED_OUTPUT_DIR` to an absolute local directory to keep the tested
tarball, self-contained host HTML, and screenshots. No HTTP server is started.

The fixture reads synthetic history from memory. It blocks fetches and
applies `connect-src 'none'`. The browser checks widget isolation, delayed
reads, polling cleanup, and remounts.
It also sends real keystrokes, checks focus outlines and live region updates,
reads Chromium's accessibility tree, and runs the bundled axe audit.

For the composer checks only, the file fixture substitutes an in-memory
session during connection. It drives the packaged form through validation,
a failed post, an explicit retry, and teardown with a reply still pending.
It checks that each room keeps its own draft and that a post appears once
when history arrives before the reply. The mock never creates a signing key.

At 390×844 and 320×640, the verifier enables Chromium touch emulation through
the local DevTools connection. It checks trusted touch events, page and room
scrolling, taps on controls, focus after teardown, and recovery from a failed
refresh while the other room stays usable. To repeat with another installed
Chromium build, set `AGENT_BROWSER_EXECUTABLE_PATH` to its executable.

These checks do not cover physical devices, other browser engines, screen
reader speech, chain verification, wallet sign-in, signed posts, or passkeys.
Never use this mock adapter with real messages.

## Enable passkey sign-in

Set `passkeys: true` in the widget options to show account controls inside the room.
Passkeys require HTTPS, except on localhost. A visitor first connects their
external wallet and clicks **Add passkey with wallet**. The authenticator creates
the passkey, and the wallet approves its public record on the chain.

To return, the visitor enters their username or full Nexnet ID, clicks
**Find passkeys**, chooses a credential, and clicks **Sign in with passkey**.
The widget reads these records from verified chain history. It saves no account
key, identity selection, credential ID, or session token in browser storage.
The eleven-hour expiry applies to the posting session. It does not expire the passkey.

Passkeys are bound to the exact website origin. A passkey approved on one
website cannot sign in on an unrelated embed. A visitor can connect their wallet
on another website and approve a passkey there for the same chain identity.

To revoke a passkey, reconnect the root wallet, select the credential, click
**Revoke selected passkey**, and confirm the permanent revocation. The wallet
approves the transaction. Deleting the passkey from the device's password manager
is a separate action. A passkey session cannot enroll credentials, revoke them,
or claim a username.

For a custom browser interface, import `registerBrowserPasskey` and
`connectBrowserPasskey` from `@nexnet/rooms/browser`. Call
`await registerBrowserPasskey(walletSession, signal)` to enroll. Then call
`await connectBrowserPasskey(chain, identity, credentialId, signal)` from an
explicit sign-in action. `RoomSession.canManageIdentity` reports whether the
session has root-wallet authority. `disconnect()` and `destroy()` cancel pending
widget sign-ins. Transactions already submitted to the chain cannot be recalled.

## Use your own interface

```js
import { NexnetChain, RoomSession, ethereumWallet } from "@nexnet/rooms";

const chain = new NexnetChain({ url: endpoint, genesis });
const owner = await chain.lookupUsername("some_name"); // verified ownership or absence, without message history
await chain.sync();
const history = chain.messages("your-service.community");

// Call from an explicit user action with your chosen external provider.
const session = await RoomSession.connect(chain, await ethereumWallet(provider));
const post = await session.post("your-service.community", "Hello everyone");
await session.claimUsername("my_name"); // wallet approval; account must be seven days old

session.disconnect(); // discard the in-memory posting key
// Alternatively, await session.revoke() to revoke this device grant on-chain.
```

For an existing native Ed25519 wallet, provide a `RootSigner` whose `account`
contains `{ kind: "ed25519", publicKey }`. Its `sign(message)` method returns
a lowercase hex Ed25519 signature without `0x`. Keep key custody in the wallet.

The wallet approves an eleven-hour device grant. Posts then use a temporary
Ed25519 key in page memory. Reloading or disconnecting discards that key;
reconnecting the same wallet returns the same identity. Expiry ends this
posting session, not the wallet or identity. Account changes are checked before
each write and require an explicit reconnect.

`RoomSession.connectWithCredential(chain, { identity, authorization, signal })`
reauthenticates an existing identity with a wallet-approved passkey or SSH key.
The authorization callbacks use the [chain credential contract](../chain/README.md#wallet-approved-sign-in-credentials).
The resulting session can post but cannot claim usernames, change registries,
or manage credentials without the external root wallet. Both connection methods
accept an optional `AbortSignal`. Aborting discards the temporary key and prevents
an outstanding approval from submitting a new authorization. A transaction
already submitted to the network cannot be recalled.

Public posts are permanent signed chain records. There is no edit or unsend.
Do not send private messages, contact details, or secrets through this API.
Private Nexnet messaging uses the separate encrypted, off-chain client.
Only the owner pinned in genesis can post to `updates`.

Call `chain.sync()` to refresh a headless client. The widget refreshes every
five seconds and stops its timer on `destroy()`. In development mode, the
client verifies signed history against the pinned validator. In committee
mode, it verifies proposal ancestry and a three-chain quorum proof before it
accepts history. A queued transaction is not a successful post until finalized.
The client trusts the pinned validator or committee to execute the application
rules correctly; it does not execute inauguration in the browser.

## Register public infrastructure

The headless session also exposes wallet-approved registry actions:

```js
await session.registerGroup(groupId); // 64-character hex ID, no private metadata
await session.registerRelay(registration, relaySignature);
await session.unregisterRelay(registration.publicKey);

await chain.sync();
const creator = chain.groupCreator(groupId);
const activeRelays = chain.relays();
```

`registration` and its relay-key signature follow the
[public registry contract](../chain/README.md#public-registries). The library
does not hold the relay key. Updating or withdrawing a relay requires its
original operator wallet. Group creators cannot transfer ownership.
