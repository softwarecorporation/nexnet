# Discovery

Multiple discovery systems. Private contact graphs must not be uploaded in
plaintext.

Profile upserts accept only identity proof fields, username (1–32 characters),
optional bio (truncated to 160 graphemes), and optional interests/languages (up to 16
non-empty strings of at most 32 characters each). Unknown fields, including
client-supplied online state, reputation and creation dates, are rejected;
malformed legacy profiles are skipped on load.

In chain mode, a username is optional. The service resolves the label from
verified chain history and ignores a submitted label. An identity can publish
a bio before it qualifies for a username. Bios and discovery preferences stay
off-chain. Publishing a profile makes those fields public.

Public profiles expose identityId, username, bio, interests, languages, online,
and `reputationEvidence: "insufficient"`. The evidence label is not an adverse
rating; signed negative signals affect private ranking independently, without
disclosing scores or block history. Online state comes from the relay's authenticated connection table via
the optional `RELAY_SERVICE` binding (`GET /online/:identityId`), never from a
profile publication or signed freshness claim. Missing/unavailable/invalid
relay evidence yields `online: null` (unknown), not an asserted offline state;
random matching requires an explicit `online: true`. No last-seen is exposed.

**AD-18 amended 2026-10-29:** while evidence is incomplete, the composite score
ranks eligible candidates but never excludes them. New profiles can random-match
on day one. Presence, overlap, mutual blocks and rate limits remain hard gates;
see [the decision and rationale](reputation.md#first-release-ad-18).

## Client API

`DiscoveryClient` from `@nexnet/client` accepts an existing `NexnetClient` and
`{url}` for a discovery service. The service requires an HTTPS origin, except
loopback HTTP during local development. Creating this client publishes nothing.

| Method                                          | Result                                                                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `publishProfile({bio, interests, languages})`   | Publish or replace the current identity's profile. Chain accounts need no username field. Development accounts require one. |
| `profile(identityId)`                           | Read a profile, or return `null` for HTTP 404.                                                                              |
| `removeProfile()`                               | Remove the current profile. Return whether one existed.                                                                     |
| `searchByInterest(tag)`                         | Find profiles with the exact tag, ignoring case.                                                                            |
| `searchByLanguage(language)`                    | Find profiles with the exact language, ignoring case.                                                                       |
| `randomMatch({interests, languages, exclude?})` | Request one candidate, or return `null` when no candidate qualifies.                                                        |
| `block(identityId)`                             | Exclude that identity from matching in either direction on this service.                                                    |
| `publishGroup({groupId, name, discoverable})`   | Publish, rename, or withdraw the creator's opt-in group listing. Requires a pinned chain.                                   |
| `groups()`                                      | Return listings whose creator matches the pinned chain.                                                                     |

Writes use the client's current certified device and never request the root
wallet key. Calls from multiple discovery views sharing one client run in order
with increasing signed timestamps. The service rejects stale timestamps and
replays across restart. Separate devices can still race on the identity-wide
timestamp. `DiscoveryRequestError` exposes the HTTP status and optional
`retryAfterMs`; the SDK does not retry an ambiguous write or random match.

The SDK replaces returned usernames with labels from verified chain history.
It also checks group creators against that history. Bio text, interests,
matching results, and reported online state still come from the discovery
service. Chain checks do not certify those claims or provide private routing.
The current API returns bounded, unpaginated results and rejects responses
larger than 1,000,000 bytes. Open-network pagination remains unfinished.

## Interest discovery

Users select interests from freeform tags, canonical tag IDs, public room
membership, or local preferences.

First implementation: **canonical normalised tags**.

```text
software.rust
music.experimental
photography.street
language.cantonese
```

## Mutual discovery

May derive from:

- direct contact graph intersections
- shared group membership
- shared chatroom participation

First implementation may limit mutuals to explicit shared groups and rooms.

## Nearby discovery (AD-19)

Optional and opt-in. **Post-MVP only** — not in first ship.

No precise coordinates. Coarse cells only (venue / ~1 km / suburb / city).

Location records must:

- expire quickly
- be unlinkable where possible
- never appear on-chain
- be hidden by default

## Language discovery

Users may specify:

- languages spoken
- preferred conversation languages
- optional proficiency

Matching prioritises shared preferred conversation languages.

## Link discovery

Links may resolve to:

- profile
- public chatroom
- private group invitation
- direct chat request
- random matching pool

## Group discovery

Discoverable groups may publish:

- group ID, name, description
- language, interest tags
- join policy
- approximate size

Private groups not publicly indexed unless explicitly enabled.

`POST /discovery/groups` accepts a signed `discovery.group.publish` body with
`identityId`, `issuedAt`, `auth`, `groupId`, `name`, and `discoverable`.
The service requires a pinned chain and the group's recorded creator identity.
A certified device can publish on that creator's behalf. The service rejects
unknown fields. Setting `discoverable: false`
removes the listing, but cannot erase copies other people already received.

`GET /discovery/groups` returns public group IDs, names, creators, and initial
publication times. It includes no member list, invitation, key, or message.
The name stays off-chain even when a listing is public. Description, tags,
join policy, and size fields remain unimplemented.

## Random matching

Combines:

- current online state
- interests
- language
- optional location
- partial reputation ranking, not an eligibility threshold while evidence is incomplete
- exclusion lists
- recent-match avoidance

Random sessions use **private routed mode** by default.

```mermaid
flowchart TD
  Req[request_random_match] --> Gate{presence · overlap · blocks · rate}
  Gate -->|fail| Reject[throttle / deny]
  Gate -->|pass| Pool[eligible candidates ranked by observed evidence]
  Pool --> Filter[interest ∩ language ∩ exclusions]
  Filter --> Pair[pair]
  Pair --> Route[private routed session]
```

See [reputation.md](reputation.md) and [transport.md](transport.md).
