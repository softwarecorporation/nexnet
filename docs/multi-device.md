# Multi-device

**Signing in on a new device does not restore private history.** The
[OpenTUI client](terminal-agent.md#chain-backed-opentui-reference-client)
can reopen the original device database after a restart. It needs the same
identity, pinned chain, and local unlock key. A fresh device directory starts
with an empty inbox and delivery queue, even for the same account. Public room
history comes from the chain.

Nexnet has no device-to-device history transfer or backup restore yet. Keep
the original store and access to its unlock key. [Do not resume an old database
snapshot](storage.md#at-rest-encryption). It can reuse earlier message keys.

The sections below describe the intended multi-device protocol.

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

## Device history transfer (planned)

The proposed transfer requires two devices on the same account.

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
