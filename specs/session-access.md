# Access to one conversation

Status: draft
Translation: current

[中文](session-access.zh.md)

A machine owner can share one conversation for team or selected-member reading
while keeping the machine private. Recipients can read its full Loro or Roost
history and reference it from their own conversations. They cannot send input,
execute work or manage that conversation. History sharing follows the same rules in both workspace modes. Live files have separate checks below.
Owner decisions of 2026-11-10 are pending approval of this draft in PR #2487.

## Authority and effective access

Only the owner of the machine named by current `SessionMeta.machineId` manages
sharing. Assignment through `SessionMeta.userId` supplies a read-only visibility
fallback, never management or execution. Ownership transfer still requires the
recipient to have machine/project access.

Effective access is the maximum of these sources:

| Source                                                                     | Access                                                   |
| -------------------------------------------------------------------------- | -------------------------------------------------------- |
| Machine owner                                                              | Manage and edit; always visible                          |
| Shared machine and, for a local project, shared project                    | Edit                                                     |
| Matching team or personal session read grant                               | Read only                                                |
| Assigned session owner                                                     | Read only, unless machine/project access permits editing |
| Every member of the workspace it was imported into from a workspace bundle | Read only (its machine stays in the source workspace)    |
| None                                                                       | Hidden                                                   |

A verified shared Cloud Machine opens all of its local projects, so its sessions need
no separate project share. Grants apply only when their machine equals current Meta's machine. Only direct,
same-machine contained Tabs and Side Chats inherit the root's grant. Missing
`childSessionPlacement` means Tab; `side-panel` means Side Chat. Unknown placements,
nested parents and opener-only provenance do not inherit. Team and personal grants
coexist and revoking one does not remove the other. A session read grant never
opens the machine/project execution switches. This phase cannot hide an individual
conversation inside an otherwise editable shared machine/project.

## Storage and read admission

Ordinary machine rows hold the team session ID set and explicit
`{sessionId, userId}` read grants. Only the current machine owner may mutate them;
selected recipients must be current workspace members. Convex subscriptions carry
changes. Public code owns DTOs and capability-gated platform calls; private #4253
owns backend handlers.

Encrypted owner-signed v4 policies hold
`sessions: [{sessionId, audience: 'team' | {userId}, level: 'read'}]` independently of
machine/project switches. IDs are bounded, entries are canonical and duplicate
session/audience pairs fail. Only read is supported; later write access requires a
new reviewed contract. The format is current-only, with no old reader, migration or
reset script. E2EE has no production data; old clients reject the new shape.
The membership ledger format is unchanged.

Verify only the latest original: decrypt, verify the historical owner-personal
signer and resource/binding/generation, and compare local pins. Lower revisions and
differing digests at an equal revision fail; missing intermediate policies do not
matter. Parent digests order server CAS writes. A service-accepted policy remains
effective after its signer is revoked. Settings and affected machine cards show a
nonblocking review reminder; a current personal device can re-sign the full current
machine/project/session list unchanged, or edit it first. This depends on trusting
the service to reject revoked signers at commit time and not withhold newer heads.
Guest, recovery and machine devices cannot sign sharing policies.

Encrypted version subscriptions are invalidation hints, never authority; deep links
also force a policy reread. Receiving-machine execution authorization is unchanged:
both user turns and tool permission responses carry signed `e2eeIntent` records
verified against the ledger and current machine/project sharing policy.

Roost history syncs directly over workspace Loro Streams (`lody` for ordinary
workspaces, `lody-ec` with `LSCE v2` `roost-update` for encrypted workspaces)
under the same backend-independent visibility and read-only interface rules as
Loro. Because published Roost history lives in workspace Streams, readers with
workspace access can also read published Roost history while the owning machine
is offline without a separate per-stream detached grant. Encrypted
`session/history-read` and `session/history-write` feature RPC methods are
removed; ordinary RPC history reads/writes remain for local/legacy callers only.

Remaining `session-read` feature RPC methods (`session/live-status`, Code Collab
diffs) keep exact-session admission: ordinary requests relay a short-lived,
purpose-bound proof while the serving machine checks current membership and
target metadata online (CLI proofs bind the credential account, declared
requester and source machine); encrypted requests use the verified device and v4
policy with a revocable ledger-generation/policy permit through the response.
Contained children resolve the same root. Read admission confers no write, execution, terminal, machine-wide file or other session rights. Loro retains its document reader.

**Code Collab scope.** Read access covers recorded historical Turn Diff for this session on routes that can verify the scope. Ordinary workspaces exclude files and live Diff by default. During or after sharing the machine owner can separately grant registered roots for this session and audience. Show directories and audience before confirmation and explain that other users’ or sessions’ uncommitted changes are included. Older shares require fresh confirmation to add that scope. It can be revoked separately. Apply the [protocol permission table](code-collab-v3.md). If an ordinary workspace cannot serve Turn Diff safely, keep authorized synchronized history available. Show a narrower selection immediately but mark it pending until prior wider rights expire or are invalidated. Encrypted workspaces omit this extension. Files still require the owner with machine read, and live Diff depends on root exclusivity.

## Interface

The header shows Private / Team read-only / Team can edit; with only personal
grants it shows Shared with N people. Team access offers Private and Team read-only.
Machine sharing explains editing and links to settings. A Members section always
includes the assigned owner, marked owner and not removable, and explicit read-only
recipients. The machine owner can add workspace members and remove explicit grants,
even while team reading is on. Nonowners see the same list and disabled controls.
Public links keep separate publication consent and authorization.

The read-only page replaces its composer with a machine-labelled banner and
Reference in a new session, which prefills a real session mention. It retains
pinning, mark unread, Markdown copy and references. It exposes no Stop, Steer,
queue, approval/question replies, run/Role controls, rename/archive/owner/sharing
mutations, file saves, terminal input, Commit/Push or browser/simulator previews.
Desktop and mobile lists show read-only markers. Management callbacks recheck current
editing authority before writing; assignment/read grants do not pass that guard.

## Accepted trust boundary and later phases

**Directory visibility and machine routing prevent accidental interface exposure
for honest members.** `machineId`,
containment and `userId` are mutable CRDT metadata. A malicious member can forge
those fields and defeat these visibility/read-routing rules, including the assigned-owner
fallback. Owner accepted that boundary on 2026-11-10. Workspace Loro Streams
(both Loro and Roost history) share this interface-hiding read boundary.

**E2EE privacy is interface hiding, not cryptographic privacy.** Members retain
workspace content keys and may recover content outside this interface. Under
workspace-wide epoch keys, active non-guest members can likewise mutate or
supersede shared workspace stream history on both Loro and Roost; cryptographic
isolation against unshared members is enforced on execution authority instead
(`entry.e2eeIntent` for user turns and `outcome.e2eeIntent` kind `4` bound to the
rendered permission prompt and outcome). Stronger per-session content isolation
needs authoritative session-to-machine registration plus server filtering by
session; per-session keys remain a later phase. Writable sharing and other
invitation semantics require separate review.

## Evidence and rollout

Owners: [platform port](../packages/platform/src/session-access.ts),
[policy](../packages/e2ee-core/src/internal/machine-sharing.ts),
[visibility](../packages/components/src/lib/session-visibility.ts),
[decision note](../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.md).

**History-backend scope:** ordinary and encrypted workspaces both sync Roost
history over workspace Loro Streams (`lody` for plaintext; `lody-ec` with
`LSCE v2` `roost-update` for E2EE) and share this Spec's backend-independent
session-read authorization semantics with no separate sharing rules. Encrypted
`session/history-read` and `session/history-write` feature RPC methods are
removed; remaining `session-read` feature methods (`session/live-status`,
Code Collab diffs) continue to use this same authority and revocable permit.

Local-only composition
makes no product-cloud calls. Automated suites do not establish deployed,
two-account or native-device acceptance; this Spec remains draft.
