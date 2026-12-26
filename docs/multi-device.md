# Multi-device

**Signing in on a new device does not restore private history.** The
[OpenTUI client](terminal-agent.md#chain-backed-opentui-reference-client)
can reopen the original device database after a restart. It needs the same
identity, pinned chain, and local unlock key. A fresh device directory starts
with an empty inbox and delivery queue, even for the same account. Public room
history comes from the chain.

## Transfer one DM in OpenTUI

Use this while you still have both devices. Each needs its own unlocked store
and a current messaging certificate for the same account on the same pinned
chain. The [terminal client](terminal-agent.md#chain-backed-opentui-reference-client)
uses its existing approved SSH credential. A temporary development identity
cannot transfer history.

1. On the **new device**, press `h` on the chat list, then `r`. Keep the screen
   open. Move `~/.nexnet-transfer/request.nx` to the same private folder on the
   old device. Use local media you control. The request identifies your account
   and device. Complete the exchange within five minutes.
2. On the **old device**, highlight one DM, press `h`, then `e`. Check the peer
   and count. Compare the entire request code on both screens. Only if they
   match, press `y` to save the encrypted `history.nx`.
3. Move `history.nx` to `~/.nexnet-transfer/` on the **new device**. Press `i`
   to inspect it. Check the peer and count again. Compare the entire archive
   code with the old screen. Press `y` to restore, or `Esc` to cancel.

Use a folder accessible only to your OS user (mode `0700`). The client does
not overwrite files. Move previous files aside before starting. After a write
failure, fix the storage problem and press `i` to review again. After cancel,
timeout, sign-out or restart, start a new request. Remove both files from both
devices and the transfer medium when finished.

Only received DM text and sent text with a stored delivery receipt qualify.
The limit is 1,024 messages and 2 MiB per archive. The 24-hour window starts
at original receipt for incoming text and at send time for outgoing text.
Imported copies show **transferred**. They cannot be forwarded as fresh
history, retried or acknowledged. A device signature authenticates the copy,
not the peer's original plaintext or a new delivery. Public rooms, groups,
attachments, agent payloads, private keys, sessions and queued messages stay
out of the transfer.

This is a two-device handoff. Neither file can recover a lost device on its
own. [Do not resume an old database snapshot](storage.md#at-rest-encryption).
It can reuse earlier message keys.

## How the local handoff is verified

The new device signs a request containing a fresh X25519 public key. The old
device signs the selected text and the request digest. A fresh sender key,
X25519, HKDF-SHA256 and XChaCha20-Poly1305 bind the encrypted response to
that request. Both signatures use the protocol's device identity proofs.
Both devices check the exact certificates against their own verified chain
checkpoint and require distinct device IDs and signing keys. An offline
checkpoint cannot reveal revocations it has not observed.

The request exposes the chain ID, public device certificate, issue time and
temporary public key. The archive exposes its size, temporary public key and
nonce. Anyone with access to the files can also observe filesystem metadata.
The client keeps the request secret in memory only and discards it on cancel,
close, timeout or successful import. The file exchange itself uses no service.
Normal sign-in and chain refresh still use the configured services.

The sections below describe the intended multi-device protocol. Interactive
passkey login and automatic peer sync remain separate work for this client.

## Login

Each device authenticates with a passkey on every interactive app open and
receives a device certificate valid until process death (AD-6).

## Message fanout (AD-7)

**Locked:** fan out live DMs only to recipient devices that are **online**
(valid presence lease), not to every historically authorised device.

- Sender encrypts per online recipient device session
- Offline recipient devices do **not** receive a sender-side fanout copy
- A message is **delivered** after at least one authorised online device stores it
- The design calls for direct history sync between the recipient's devices
  when both are online. The sender does not send a second copy for this purpose.

```mermaid
flowchart TD
  S[Sender] --> On{Recipient devices with live presence}
  On -->|device A online| A[Encrypt + deliver A]
  On -->|device B offline| Skip[Skip fanout]
  A --> Ack[Delivered if any device ACKs]
  B2[Device B later online] --> Sync[P2P history sync with A]
```

## Direct device sync (planned)

The proposed direct transfer requires two devices on the same account.

```mermaid
sequenceDiagram
  participant Old as Existing device
  participant New as New device
  participant Auth as Passkey / root

  New->>Auth: authenticate
  Auth-->>New: device certificate
  New->>Old: prove shared account authority
  Old->>New: encrypted history export
  New->>New: verify signatures + import
```

Steps:

1. new device authenticates via passkey
2. receives device certificate
3. devices verify shared account authority
4. encrypted session established
5. existing device exports selected logs
6. new device verifies signatures and imports

## Conflict handling (planned)

History is append-only signed events.

If two devices create messages while disconnected, both branches are retained
and merged through deterministic event ordering.

## No cloud backup

Relays do not keep a private message archive. Losing the only device store
or its unlock key loses access to that history.
