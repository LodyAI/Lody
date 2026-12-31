# Personal-device client host

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Read the [custody Spec](../../specs/e2ee/client-custody.md), [core rules](../e2ee-core/AGENTS.md)
and [platform rules](../platform/AGENTS.md) before changing these boundaries.

- This package composes the existing core, portable curve capabilities and injected
  storage/custody/remote ports. It imports no Node, Electron, filesystem or SQLite API.
  Keep desktop adapters as consumers of shared logic, rather than copying a second service tree.
- Capture account/workspace/pinned genesis and the exact local incarnation before
  any work. An offer arrives independently; a relay cannot choose its pins. Login,
  custody readiness and receipts never authorize admission or key reception.
- Retain first request, approval and claim originals before network; reverify keys,
  credentials and approval on reopen. Never re-sign or switch a session on unknown
  results. Only independently verified current ledger admission permits receiving keys.
- History qualification (`PersonalHostRemote.history`, no caller today) must retain
  signed pages under the same identity/session, recheck the original snapshot and preserve its
  origin and rollback pin. A cached proof or checksum is never authority; missing raw bodies
  do not imply a fork.
- Keep genuine ledger and historical reads usable under independent key/repair failures.
  New seals prefer the installed current epoch inside core, never a cached hint.
  Only a genuinely missing key permits retained-published-key writes within core’s
  durable fifteen-minute observation budget; exhaustion fails for retry. Sealed old frames remain usable. Rotation advice alone never blocks sends, and malformed remote input never retires
  a healthy local store. No plaintext, fresh namespace or memory-only fallback.
- Enter custody writer ownership before allocating identity and through actual
  native settlement, then release before network. Only the same fiber may reenter.
  Close fences new work, aborts network waiters and drains actual borrowed crypto;
  late completion cannot revive closed or replaced owners. Acquire returned
  secret buffers together with wipe registration through acquireRelease or
  acquireUseRelease; native settlement alone does not establish cleanup ownership.
  Plaintext copies made before executor entry require immediate cleanup ownership:
  release on rejection before entry, then transfer exclusively to the entered program
  until actual native settlement. Reject delayed execution of a released copy.
- Replacement verifies the candidate's own new approval (desktop or account pairing,
  member join or recovery), drains the old incarnation and uses
  the approved atomic archive/current switch. Preserve old pins, wrappers and
  journals. Logout, close and ordinary cache cleanup never delete identity.
- Exact access loss comes only from the session's verified ledger classifying its own
  key as revoked or member-removed, or from a trusted adapter's typed
  `PersonalAccessLoss`; the runtime boundary projects either to `e2ee_device_revoked`
  or `e2ee_member_removed`. Messages, codes and transport, JWT or parse failures never
  do. Opens and admitted operations refuse such a device; ledger reads stay usable, and
  a confirmed self-revocation still reports success.
- A revoked device keeps its identity until replaced; activation deletes its KEK only
  on verified loss. New personal offers prepare a replacement; account pairing does only
  when a view verified from the pinned genesis (complete history or checkpoint join) shows
  that identity lost; its offer session derives from the replaced key, so revoked keys
  are never reused.
- Each remote round under a serial permit is bounded (`boundedBy`, injectable sleep):
  at the deadline it is interrupted, releases the permit and fails as `network`. Its
  outcome is unknown: retained originals and journals stay, and the retry resends or
  resumes them. Governance commands settle a journaled original first and never sign
  the same command again.
- RPC exposes the existing closed product methods and exact original retries,
  never private keys, credentials or generic signing to product callers. Real
  injected implementations are required; no empty handler substitutes for support.
- The optional `iroh` platform port receives the device seed once per session via
  `withTransportSeed`; targets come from the admitted ledger, and route network
  waits run outside session locks ([transport rules](../iroh-native/AGENTS.md)).

- Product/runtime assembly uses `makeOwnedPersonalDeviceHost` with resource-owning
  port Layers. Its bounded close retains the actual drain and all dependencies;
  the lower-level scoped constructor still joins actual native work. Keep the
  complete incomplete-close failure and its recovery owner until confirmed close,
  and refuse same-binding handoff meanwhile. Borrowed ports must outlive that owner.
- Concurrent close callers share one ticket; serialize finite ticket creation,
  never native settlement. Worker-to-consumer plaintext transfer owns cleanup
  before and after publication, including cancellation of the waiting consumer.

- Shared runtime assembly uses the existing platform DTOs and one content bridge.
  Opening a reader never starts pairing. Bind reader retirement to its captured
  account and owner; retain incomplete failures until actual close confirmation.
  Account change retires the assembly permanently. Only real optional port Layers
  advertise RPC or machine sharing; no unsupported channel becomes plaintext.

- `personalRuntimeRecovery` exposes only closed setup, restore, old-recovery-device
  revocation and abandonment on the existing owned host. All but restore
  require an active reader; callers release only their own. Recovery failure never
  retires unrelated content readers.
  Setup serializes per session without holding the session round permit across
  caller vault or submission I/O; caller restore page streams own their transport deadlines.

- Member approval on the portable runtime uses the optional `members` platform port with
  the session's own credential. A listed key package is pinned per session; approval
  signs only that pinned package through the session's ledger journal, never re-signs on
  a lost reply, and key delivery afterwards never holds or undoes the admission.
  Delivery holds the reader only during an attempt, never opens one, and ends `failed` only
  for a manual retry ([schedule](README.md#member-key-delivery)). An open on
  an active member's non-recovery device schedules one delayed background installing key
  round, even before the current key is installed: it receives and installs before it
  distributes.
  A created invitation returns the offer signed here, never the relay's copy. Refusing
  answers `allowed`, and refuses nothing, while the admission signed here may still be appended.
  Unattended automatic approval is disabled on both portable and desktop hosts:
  `approveMemberJoin` accepts only `'explicit'` and refuses `'automatic'` with
  `invalid-input`. Retained joins, links and lists still read offers without signatures,
  and a retained join keeps its signed request id.
- Removing a member on the portable runtime follows core authority, as desktop does: only
  the owner removes and publishes the next epoch in one record. An administrator removes
  the member plainly, declaring removal support first if the ledger lacks it; that marks
  the epoch for rotation, which an administrator may then publish as a separate update.
- Joining a team on the portable runtime prepares this workspace's identity for
  `memberPairingOffer`, whose request id is the admitted membership and the pairing
  session of the credential binding. The key package is retained before submission and
  resubmitted unchanged on retry. The relay's `committed` is a hint: only this device's
  admission in a view verified by a checkpoint join is accepted, as a checkpoint
  approval. The join starts from the link's checkpoint, which the view must contain,
  or, for an email invitation, from its genesis alone (`first-use`).
  The retained join reports `joined` once that approval original exists, so a reopened
  join page shows it joined before its confirming claim; the hint grants nothing.
- A new invitation after an unapproved join first retires the old request through the relay.
  Only `cancelled` writes the terminal receipt. Applicants can cancel only before admission.
  An approved join blocks another invitation until confirmed member removal. Preserve its
  originals. The credential pins one membership, so activate a replacement identity only
  after verifying its own admission.
- Automatic pairing approval signs only the ticked workspaces of a request the host
  verified under the entered 128-bit code; the relay never carries that code, and a
  wrong code ends nothing. Under an approver-shown code, scanning
  only submits a request: it signs the ticked workspaces after an explicit click.
  Approvers publish only once every admitted workspace has its
  invitation, so `omitted` coverage is exact. Offline account pairing stays
  `waiting` until all requested workspaces join (supporting multiple approvers);
  single-approver automatic pairing releases its underlying request once every
  approved workspace settles and retries remaining approved siblings in bounded
  background work after the opened workspace joins.
- Requester listings open only the workspaces a request names. Cached history saves
  downloads, never verification.

- Management exposes last-personal-device risk from the verified ledger and requires
  explicit recovery-only confirmation before signing its revocation.

- Content `openContent` uses `'admitted-on-delivery'` to run post-decrypt
  `verifiedLoss` and wipe plaintext on refusal. `SessionReadCycle` fences
  in-cycle reads via `untilStable` and triggers `InstalledEpochHistory.invalidate()`.
  Cold `open` hands off its preopened identity scope once and never reuses it
  across replacement.

[Recovery scheduling](src/AGENTS.md) owns workspace concurrency and joins.
