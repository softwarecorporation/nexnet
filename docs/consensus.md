# Consensus (AD-9)

**Locked:** HotStuff-family — conservative **chained HotStuff** with
**three-chain commit** for the first multi-validator version.

Working name: **NexnetHotstuff**. Safety core stays recognisably standard
HotStuff; customisation is staking, epochs, mempool, and Nexnet state only.

Both modes execute the same inauguration transaction rules. Their block wire
formats differ: version 1 has one validator and transaction per block; version
2 has a fixed weighted committee and batches of up to 16 transactions.

## Current implementation

`packages/chain/src/consensus.ts` implements a fixed-epoch state machine.
The SQLite adapter and inauguration executor are in `consensus-node.ts`.
`committee-node.ts` connects a bounded public transaction queue to the HTTP
transport in `consensus-network.ts`. Votes, proposals, and timeouts become
durable before the engine releases them. Restart replays proposal execution.
A restarted validator may retain a validly signed proposal whose branch lost to
later finality. Peers ignore that obsolete proposal and its descendants as
catch-up entries; they never vote on them or admit them as committed ancestry,
and keep importing the certified branch that follows it in the validator's log.

The browser client verifies a three-chain finality proof before accepting
public history. The room library uses this same path for wallet authorization
and posting. Compiler-backed integration tests exercise real HTTP peers,
leader replacement, a minority partition, catch-up, and restart.

This is experimental fixed-committee software. Polling follows the current
leader, which collects votes. After timeout, the next leader collects timeout
messages. History catch-up and unaggregated certificates mean that linear
byte complexity per view remains unimplemented. Username lookups verify Merkle
membership or absence against the finalized root without downloading history.
Epoch transitions, stake selection, emissions, slashing, and production operations remain unimplemented. The
sections below describe the target design unless the implementation above
states otherwise. Configuration is in the [chain README](../packages/chain/README.md).

### Local epoch-transition fixture

`bun test packages/chain/src/epoch-fixture.test.ts` runs without network access.
Compiler-backed import cases require `NEXNET_IN_BINARY` or an installed `in`
executable. Bun reports those cases as skipped when neither is available.
The remaining cases run without the compiler. The fixture uses fixed synthetic keys, a fixed clock,
and three-block epochs to exercise two committee handoffs
through the actual HotStuff engine. Synthetic state commitments replace the
application executor in this fixture only.

The old committee finalizes a boundary commitment before the fixture derives
the next committee. That commitment binds the old committee ID, next epoch,
boundary height, and ordered validator powers. The next opening state commits
the new validator-set hash and the finalized boundary root. Tests cover added
and removed validators, changed voting powers, restart, and reversed message
delivery. The derived committees and application roots match across runs.
Valid quorum certificates can contain different signer subsets, so their
bytes and the proposal IDs that include them need not match.

The fixture-only SQLite adapter writes the verified handoff record and active
committee in one transaction with WAL and full synchronization. Every read
replays the records from the pinned genesis through the same transition and
finality checks. Disposable-store tests cover a separate-process commit and
restart, a writer killed after both writes but before COMMIT, successful retry,
and deterministic replay with reversed delivery. An interrupted write leaves
the prior active committee and history unchanged. Corrupted active metadata
and invalid persisted finality proofs prevent recovery and further handoffs.
These tests verify process-crash recovery, not physical power-loss behavior.

The opt-in application fixture carries versioned, nonfinancial note records
across both handoffs. The synthetic genesis root pins their exact initial
content. In-epoch body-append updates bind a global sequence number, epoch,
committee ID, and record ID. Reads replay this versioned journal from the pinned
initial state and compare each epoch-opening snapshot with the preceding
epoch's replay result. Record order, Unicode, empty values, labels, and archived
flags survive updates and migration. `commitApplication` uses the unchanged
handoff commit and writes the application snapshot inside that same transaction.
A killed writer therefore rolls back both parts. Journal writes also use full
SQLite transactions. Every application read checks versions, schema, committee
history, update order, and snapshot contents.
Repeated migration requests revalidate the original finality and checkpoint,
then leave completed migrations unchanged, including replay after a later epoch.
Exact update retries also leave state unchanged. Reused sequence numbers with
different payloads, sequence gaps, and new updates for old or future epochs fail.
Serial regressions cover updates before and after both handoffs, committed
restart, interrupted update and migration writes, and exact replay retention.
The existing handoff-only API still rejects replay. Unsupported schemas and
versions fail without advancing the epoch. The update journal is local fixture
state; validators do not execute or finalize these updates.

`convertApplication({version: 1, from: 1, to: 2})` converts all stored application
snapshots in one SQLite transaction without changing the original table layout. Storage v2 uses
ordered entries with nested content, tags, and an explicit active or archived
status. Reads normalize both versions to the original v1 semantic state before
the existing pinned-state and journal checks. The initial snapshot identifies
the expected storage version for every snapshot. Conversion leaves the update
journal, handoff records, and active committee unchanged. Later handoffs write
snapshots in the selected format. Tests compare explicit stored v2 fields and
exact semantic state after conversion at either handoff, committed restart,
replay, a thrown pre-commit error, and a killed writer. Unknown request versions,
unknown stored versions, and mixed snapshot formats fail without further writes,
including on conversion retries. These checks cover disposable synthetic stores
only. Production schema conversion remains unimplemented.

`exportApplication` and `importApplication` add a local archive for this synthetic
fixture. The archive contains the pinned genesis, verified handoff records,
canonical v1 application snapshots, the update journal, and current note state.
Both operations pass current note state through `fixtures/application-state.in`
using the actual inauguration executable. The compiled function validates a
length-prefixed integer frame, its version, field bounds, and expected genesis,
fixture-code, and committee identities before it exports the frame. The Bun
adapter supplies validated numeric literals, decodes the compiled output, and
requires exact semantic equality. There is no TypeScript execution fallback.

Import only extends the target's existing history. It retains the target's
storage format and uses the unchanged finality, pinned-state, sequence, and
snapshot-replay checks before committing all appended records in one transaction.
Exact retries perform no writes. Tests cover export and import across both
handoffs, v2 stores, committed process restart, conflicting and older archives,
schema and identity mismatches, corrupted proofs and journals, compiler failure,
and a writer killed before COMMIT. Failed imports retain the previous committed
state and table contents.

This is serialized synthetic note-state portability, not a compiler heap snapshot
or production `ChainState` bootstrap. The host still validates history and owns
SQLite persistence. Synthetic note updates remain unsigned and unfinalized;
archive consistency does not establish their external authenticity. The fixture
accepts at most 16 handoffs, 256 updates, 64 notes per snapshot, and 65,536 integer
slots in the compiled current-state frame. Tests verify process-crash rollback,
not physical power-loss recovery. Production inauguration state import remains
unimplemented.

The fixture rejects early activation, insufficient finality, altered
commitments, foreign committees, skipped epochs, replay, duplicate validators,
and malformed powers. It does not change the production protocol. Each epoch
still opens a separate fixed-committee instance, with a new committee chain
ID and local heights starting at one. Stable network identity, production
handoff coordinated with validator signing state, production application-state migration,
and network coordination remain missing.
The old committee also needs two pipeline blocks to finalize the boundary;
the fixture does not define production rules for transactions in those blocks.
No stake selection, token economics, or production validator choices are part
of this fixture.

## Model

```text
model: partially synchronous BFT
validator count: n = 3f + 1
quorum: 2f + 1 weighted votes (greater than two-thirds power)
leader: rotates every view
finality: deterministic (no probabilistic confirmations)
pipeline: one proposed block per view
commit rule: three certified blocks in a direct chain
```

HotStuff property to preserve: after the network stabilises, a correct leader
can progress according to actual delay, with linear communication per
successful view and during leader changes.

## Block

```text
block {
  version
  chain_id
  epoch
  view
  height

  parent_id
  justify_qc

  proposer
  timestamp
  transactions_root
  state_root

  signature
}
```

## Vote

Validators vote over a block digest:

```text
vote {
  chain_id
  epoch
  view
  block_id
  validator_id
  signature
}
```

## Quorum certificate

Votes representing at least two-thirds of validator power form a QC:

```text
quorum_certificate {
  epoch
  view
  block_id
  signer_bitmap
  aggregate_signature
}
```

**Signatures (v1):** Ed25519 votes — easier to debug and audit; QCs larger.

**Later:** BLS aggregate QCs so many votes collapse to one signature + bitmap.

## Commit rule (three-chain)

```text
B0 <- B1 <- B2
      QC0   QC1
```

When `B2` extends `B1`, which extends `B0`, with the required consecutive QCs,
`B0` becomes committed.

Chained HotStuff pipelines phases across blocks rather than running every
phase separately for one block.

```mermaid
flowchart LR
  B0[B0] -->|QC0| B1[B1]
  B1 -->|QC1| B2[B2]
  B0 -.->|committed when B2 certifies chain| Commit[Commit B0]
```

## Explicitly not first version

- Fast-HotStuff
- Jolteon / other two-chain fast paths
- Novel locking or voting rules
- Optimistic one-chain finality
- Instant mid-epoch validator-set changes
- Consensus over chat messages

Two-chain / async fallback only after the base protocol is tested.

## Nexnet customisation (safe surface)

### Proof of stake

```text
voting_power = bonded_stake
effective_power = min(raw_stake, validator_power_cap)
```

Caps limit concentration so few holders cannot own username registration.

Early committee sizes:

```text
minimum validators: 4      // f=1
initial target: 7–21
later target: 50–100
```

### Epochs

Validator membership changes **only** at epoch boundaries:

```text
epoch length: 10,000 blocks
pending changes activate next epoch
validator set hash embedded in epoch-opening block
```

Last committed block of epoch `e` defines the set for epoch `e + 1`.
Next epoch starts only after a transition block commits under the **old** set.

### Leader selection

v1 deterministic:

```text
leader = validators[view mod validator_count]
```

Later stake-weighted pseudorandom:

```text
leader = sample(
  validator_set,
  seed = previous_epoch_randomness || view
)
```

Current proposer must not choose randomness used to select future proposers.

### Pacemaker

Separate from the state machine:

```text
initial timeout: 1 second
on timeout: timeout *= 1.5
on successful progress: gradually reduce timeout
```

On timeout, validator broadcasts:

```text
timeout {
  epoch
  view
  high_qc
  validator_id
  signature
}
```

`2f + 1` timeout messages → timeout certificate; next leader advances safely.

### Mempool / workload

Chain workload is small (not chat content):

- username registration and inactivity release
- identity key changes
- passkey / device authorisation records
- validator and staking operations
- relay registry records
- optional group ownership later

```text
target block time: 1–2 seconds
max block size: ~256 KiB initially
transaction expiry: explicit epoch or block height
```

Users are not meant to pay per tx. Ordering is fee-independent and
deterministic, e.g.:

```text
priority class
transaction expiry
received bucket
transaction hash
```

Do **not** use exact local arrival time as consensus-visible ordering.

### Free writes and spam

Token may fund validators without user fees. Free writes need quotas, e.g.:

```text
username ownership: max 1 per identity (AD-10)
username registration: fails if identity already owns one;
                       also rate-limited (e.g. one create / 24 hours)
identity updates: limited per epoch
username transfers: disabled
general: PoW stamp or renewable account allowance (optional later)
```

Validators may receive emissions:

```text
block_reward = validator_emission + treasury_relay_allocation
```

### Slashing (narrow)

Objectively provable only:

```text
double vote: same validator, epoch and view, different block IDs
double proposal: same leader, epoch and view, conflicting blocks
```

No initial slash for downtime, latency, suspected censorship, or failed
proposals. Prefer missed-reward / inactivity accounting.

### Light clients

Each committed block exposes:

```text
block_id
state_root
validator_set_hash
commit_qc
```

Light clients track validator-set transitions and verify QCs without replaying
every transaction.

Username lookup via Merkle proof against finalised state root:

```text
username -> account identity
```

Clients must not need to trust a relay or RPC server for ownership proofs.

## Implementation boundary

```mermaid
flowchart TB
  Client[nexnet-chain-client] --> API[Chain API]
  API --> Exec[Block / tx execution interface]
  Exec --> SM[State machine .in]
  HS[NexnetHotstuff consensus] --> Exec
  Single[Single-validator mode] --> Exec
```

- State machine in inauguration `.in` (AD-1/2)
- Consensus host may be TypeScript/Bun initially (AD-2)
- Messaging never depends on consensus internals

## Future extensions

- BLS aggregate quorum certificates
- Stake-weighted pseudorandom leaders
- Adaptive timeout estimation
- Reviewed two-chain fast path after base is solid
- Async fallback only after base protocol is tested

## Non-goals

- Novel locking or voting rules for originality
- Instant validator-set changes
- Optimistic one-chain finality
- Consensus over private or public chat payloads
