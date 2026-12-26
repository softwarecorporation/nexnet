# Private group chats

Creator-controlled private groups.

## Authority

Creator can:

- add / remove members
- rename group / change metadata
- close the group
- optionally transfer ownership later (not required in MVP)

### On-chain record (AD-23)

Group identity may be recorded on-chain as `group_id -> creator` (optional
metadata). Membership and messages stay off-chain. Chain record supports
discovery and ownership claims; encryption/membership still MLS off-chain.

## Membership events

Signed group events:

```text
group_created
group_member_added
group_member_removed
group_metadata_changed
group_closed
```

```mermaid
stateDiagram-v2
  [*] --> Open: group_created
  Open --> Open: member_added / removed / metadata
  Open --> Closed: group_closed
  Closed --> [*]
```

## Encryption

The client uses `ts-mls` for RFC 9420 encryption and membership epochs.

A removed member must not decrypt future messages after membership epoch
change.

## History

Group history remains on member devices.

New members receive earlier history **only** if an existing member explicitly
transfers it.

Default: **no automatic pre-membership history**.

## Client implementation

`@nexnet/client` exports `createGroup`, `addMember`, `removeMember`,
`renameGroup`, `closeGroup`, `sendGroupMessage`, `onGroupMessage`,
`groupInfo`, `groupInbox`, and `flushGroupDeliveries`.
Recipients opt into invitations with `publishMlsKeyPackage`.

Signed frames travel through the standalone relay or relay Worker. Peers do
not share a process-local key directory. The relay forwards MLS ciphertext
and membership frames only while recipients are online. It has no durable
private group mailbox. Identity and group IDs, participants' routing IDs,
message sizes, timing, and membership operations remain visible to the relay.
Group names, close controls, and message bodies use MLS encryption.

In chain mode, the wallet must first register the group ID with
`RoomSession.registerGroup`. Clients check the pinned chain for the creator
before accepting a membership change. Only that creator can add or remove
members, rename the group, or close it. New members receive current metadata
after their welcome, without prior messages. Closing prevents later messages
and membership changes while preserving each device's existing history.

With a persistent client, one encrypted database transaction stores the MLS
state and its outgoing delivery obligations. Received state, message history,
and duplicate acknowledgement records also commit together. Acknowledgement
means that the recipient stored the operation, not that anyone read it.
Sender history includes its own messages even when recipients are offline.
`groupInbox` returns locally stored messages in local commit order. Concurrent
senders need not have the same arrival order on every device.

An incomplete delivery rejects with an explicit queued error and keeps the
sender's obligation. It retries after reconnect and every thirty seconds
while connected. Retry order is preserved per recipient. Membership welcomes
and their encrypted metadata commit together, so a restart cannot forget the
second operation. `flushGroupDeliveries` retries immediately. Disconnect
releases pending requests without deleting queued work. `close()` releases the
client's database and timers. It does not close any group on the network.

Current limits are 32 members per group, 128 joined groups per client,
32 pending invitations, 256 queued operations, and 16,384 UTF-8 bytes per
message. Nonpersistent clients retain up to 4,096 transport records and lose
their state on process exit. Persistent clients also obey their encrypted
device-store capacity. Expired private invitation packages are deleted.

The implementation does not transfer earlier history to a new member.
Explicit group-history export and ownership transfer are not implemented.
Offline delivery requires the sender to reconnect while the recipient is
online. Group metadata and membership are not recovered from the public chain.
