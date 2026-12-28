# M5 realtime contract revision

Status: implemented
Translation: current

[中文](2026-10-26-e2ee-realtime-contract.zh.md)

## Abstract

Encrypted remote execution needs unambiguous bytes and one durable start boundary
across realtime and persistent delivery. Encrypted RPC goes over iroh when it can,
then over Streams RPC, with encrypted history/Meta dispatch as the final fallback;
all routes meet at one actual-start claim. Persistent request expiry is separate
from memory-only execution freshness. The Spec revision `e4351fda` is approved as recorded in
[PR #1894](https://github.com/LodyAI/Lody/pull/1894);
the owner approved whole-frame RPC sizing and canonical machine resource encoding
on 2026-10-28. Presence is minimal plaintext on the 90-second channel, filtered
before publication. RPC frames use [content frame v1](2026-12-03-e2ee-pq-signatures-and-checkpoints.md)
with 175 bytes of overhead. The one-second start target is unmeasured.

## Decisions and alternatives

The [owning draft](../../../../specs/e2ee-foundations.md#realtime-rpc-and-presence-m5-review-draft)
contains the RPC byte profile. RPC uses content purposes 8/9 and retains the exact original
ciphertext across realtime retries. The 2026-10-28 owner decision selects encrypted
Streams RPC with encrypted history/Meta durable dispatch as the final fallback
for the MVP, both converging on one actual-start claim. Iroh was outside the MVP
and was added on 2026-11-10 as the preferred route. A dispatch ACK is receipt/progress,
not agent completion.
Preserve userTurnId and existing steer/fork evidence; never automatically restart
uncertain work. Execution/request/response evidence has no automatic collection;
capacity exhaustion refuses new work rather than evicting deduplication evidence.

Old developer ledgers must be recreated; there is no old machine-record reader or
document-sync exception. Signed tag4 and machine
possession bind the strict UTF-8 machineId; credential binding (now v2, P-384) still binds the
pairing session. Do not invent an extra machine-binding proof or capability code.
`rotationRequired` remains an administrator prompt and alone blocks no seal, send
or execution. Keep current authorization and epoch-key checks.

Execution freshness starts before the machine's own authenticated latest-ledger
read, lasts at most 15 minutes and is cached only in memory. Restart requires an
online authenticated recheck. The journal's separate persistent per-workspace
expiry floor cannot grant that freshness; its authenticated-time skew checks and
evidence-preserving explicit reset retain their own contract. Neither reset nor
refresh renews request expiry or permits uncertain takeover.

The owner approved these two byte choices on **2026-10-28**:

1. The whole RPC content frame fits in 1,048,576 bytes including overhead. The
   approved numbers were 143 bytes overhead and a body of at most 1,048,433 bytes;
   content v1 has 175 bytes overhead, so the body is now at most 1,048,401 bytes.
   This replaces the old plaintext-only 1 MiB interpretation. The reserved presence codec is not an MVP limit.
2. Encode the ledger's exact 1..256 strict UTF-8 machineId bytes as canonical
   unpadded base64url in `rpc:<encodedMachineId>`, with no normalization or alternate
   spellings. The segment is at most 342 ASCII bytes and resource at most 346.
   Rejecting all non-ASCII or >128-byte IDs would exclude valid ledger machines;
   lossy normalization could merge distinct identities.
   [`e2ee-resource.ts`](../../../../packages/loro-streams-rpc/src/e2ee-resource.ts)
   implements this codec.

The 2026-10-28 owner decision selects minimal plaintext presence for encrypted
workspaces. It reuses the 90-second TTL channel and publishes only the IDs,
status enums and timestamps listed in the [Spec allowlist](../../../../specs/e2ee-foundations.md#mvp-presence-minimal-plaintext-owner-approved-2026-10-28).
The allowlisted record is built before any store/publication; `status.detail`
and all other free text, names, paths and content are dropped, including nested fields.
[Minimal plaintext presence](2026-10-28-minimal-plaintext-presence.md) owns the implementation.
The service can infer this metadata from connections, traffic and accounts;
encrypting it offers little benefit with greater complexity and availability risk.
Encrypted presence is outside the MVP: purpose 7 and the merged #1990 presence
body codec remain reserved/unused, including their 64 KiB/60-second limits.
This explicit metadata choice does not relax RPC/content encryption or authority.

For the iroh layer, EndpointId is the device's Ed25519 transport key registered in
the ledger. It was the workspace device signing key until device signatures moved to P-384. On 2026-11-10 the owner made iroh the preferred
route ahead of Streams RPC; the [iroh transport decision](2026-11-10-e2ee-iroh-transport.md)
owns that route, its wire format and its reachability. The 2026-10-28 owner decision
records that the domain-separation review found no signing-protocol confusion;
this is not native key-lifetime or installed-platform acceptance. The
send-to-actual-start acceptance target is ≤1 second, not ACK or
business completion; no measurement is claimed and offline durable catch-up has
no one-second delivery guarantee.

## Source audit and integration boundary

Each module supplies one part; none of them alone authorizes execution.

| Source                                                                                            | Capability and limit                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/e2ee-core/src/internal/content/realtime.ts`                                             | Purpose-specific seal/open APIs for presence, request, response and notification over opaque bytes; no resource/body, freshness or execution authority. Purpose 7 is reserved, not used for presence. `sealDocument` stays document-only. |
| `packages/e2ee-core/src/internal/ledger/{records,machine-id,policy}.ts`                           | Signed machineId and possession digest, strict UTF-8 1..256 bytes, same-member atomic replacement and active binding index.                                                                                                               |
| `packages/loro-streams-rpc/src/e2ee-wire.ts` and `e2ee-client.ts`                                 | [Body codecs](2026-10-28-e2ee-realtime-body-codecs.md), response correlation and retained sender originals. The presence body codec is reserved and unused.                                                                               |
| `apps/cli/src/lib/e2ee/execution-authorization.ts`                                                | The machine's own authenticated latest-ledger read and its 15-minute memory-only freshness.                                                                                                                                               |
| `apps/cli/src/lib/e2ee/realtime-rpc.ts` and `realtime-journal.ts`                                 | The receiver, with exact originals, immutable first outcome, single claim, response originals, workspace clock floors and retired IDs across explicit reset. The journal itself grants no authentication or freshness.                    |
| `apps/cli/src/lib/e2ee/agent-execution.ts` and `apps/cli/src/session/session-dispatch-watcher.ts` | The [actual-start claim](2026-10-28-encrypted-agent-execution-claim.md) shared by RPC offers and durable history dispatch, including restart.                                                                                             |

[PR #1990](https://github.com/LodyAI/Lody/pull/1990) introduced the body codec and its
independent Python vectors. They do not authenticate a caller, check current time or
allocate durable sequences.

Related public decisions: [machine binding](2026-10-27-e2ee-machine-ledger-binding.md),
[realtime primitives](2026-10-26-e2ee-realtime-content-primitives.md),
[journal](2026-10-26-e2ee-realtime-journal.md), and
[journal recovery](../bug-fix/2026-10-27-e2ee-realtime-journal-recovery.md).
The shared presence schema still permits bounded `status.detail` for ordinary
workspaces; encrypted workspaces use the minimal schema.

## Verification boundary

[PR #1894](https://github.com/LodyAI/Lody/pull/1894) records approval of revision
`e4351fda5f0455b121b7e80db8ebc79752dee862` on 2026-10-28 by the owner-authorized
coordinator (session `b12f1597`). Spec approval is not product acceptance. The
[receiver](../../../../apps/cli/src/lib/e2ee/realtime-rpc.test.ts),
[journal](../../../../apps/cli/src/lib/e2ee/realtime-journal.test.ts) and
[wire](../../../../packages/loro-streams-rpc/tests/e2ee-wire.test.ts) suites pin the
behavior above. Real gateways, installed platforms and the latency target are not
established by them.
