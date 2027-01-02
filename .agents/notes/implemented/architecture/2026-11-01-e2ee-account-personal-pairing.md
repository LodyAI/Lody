# E2EE account-wide personal device pairing

Status: implemented
Translation: current

[中文](2026-11-01-e2ee-account-personal-pairing.zh.md)

## Abstract

Repeated manual exchanges made second-device access cumbersome, and the relaying service must not be able to substitute keys. A 128-bit secret, shown as a 28-character code or QR code on one device and entered on the other, authenticates one request and one approval that cover all of the account's encrypted workspaces. New devices request access automatically; the person enters their code on an approved device, or scans a code that an approved device shows and then allows the phone there. The new device joins each workspace from the latest checkpoint before its MAC-bound admission record. The earlier six-digit comparison and the scan-that-signs mode are retired; their sections stay as the record of why. A warning reduces, but cannot prevent, a user approving an attacker's code, and packaged apps are unverified.

## Problem

- **Trust anchor.** The [earlier per-workspace flow](../../rejected/architecture/2026-10-26-e2ee-personal-desktop-join.md) sent
  the genesis and endorser pins over the pairing code. That out-of-band channel is what
  let the new device trust its first snapshot.
  - Whatever replaces it must still authenticate both the new device's keys to the
    approver and the approver's key to the new device. The relaying service must stay
    unable to substitute either.
- **Usability.** The user had to handle one code per workspace and compare full keys,
  click "check" by hand, and land on a ledger page.

## Decision (owner, 2026-11-01)

### Pairing string

- **Secret.** `S` is 128 bits from the platform's secure random source. It is generated
  by whichever side displays the code: the new device N by default, or the approving
  device A in the reverse direction.
- **Encoding.**
  - A 2-bit version (`00`) followed by `S` gives 130 bits. These are written as 26
    Crockford base32 characters.
  - Two further check characters hold the top 10 bits of
    `SHA-256("lody-e2ee/pair-check/v1\0" || version || S)`.
  - The result is 28 characters, shown as seven groups of four, for example
    `7K2M-9QXD-4HTR-...`.
- **Parsing.**
  - Case, spaces and dashes are ignored, and `O` is read as `0`, `I` and `L` as `1`.
  - A wrong length reads "the code has 28 characters".
  - A checksum mismatch reads "one character looks wrong; check the code". A random
    error slips through with probability 2⁻¹⁰.
  - Both checks happen before any network request.
- **QR.** The QR code contains `lody://pair/<28 characters>`. The plain string is
  accepted everywhere the QR code is.

### Derived values

Each value is HKDF-SHA256 over `S` with salt `"lody-e2ee/pair/v1\0"` and its own label:

- `lookupId`: 16 bytes, label `"lookup"`. This is the only value the service sees. It
  indexes the request under the authenticated account.
- `requestKey`: label `"request-mac"`. `requestTag` is
  `HMAC-SHA256(requestKey, canonical request)`. The canonical request covers:
  - the account, `lookupId`, direction, display name and expiry;
  - every per-workspace `(genesis, possession evidence, credential hash)` row (request v2,
    [formats v1 §17](../../../../specs/e2ee/formats-v1.md#17-account-pairing-request-rows-and-approval-mac)); the evidence carries the device's keys.
- `approvalKey`: label `"approval-mac"`. `approvalTag` is
  an HMAC-SHA256 over the request digest, A's deviceId and every per-workspace
  `(genesis, admission record hash)` (approval v2; the earlier invitation digest is retired).

### Flow

1. N submits the request with `requestTag`.
2. A obtains `S` by scan or paste and derives `lookupId`. It then fetches the request and
   verifies `requestTag` before showing anything.
3. After approval, A publishes `approvalTag` beside the signed admissions.
4. N verifies `approvalTag` and only then trusts each genesis and admission record hash. It
   finds that record, authenticates back to the nearest checkpoint and joins from it.

## Security argument

- **Substitution.** To change any key, row, name or expiry, the service must forge an
  HMAC under a key derived from a 128-bit secret it never sees. A forged approval toward
  N meets the same bound. Its success probability is about 2⁻¹²⁸.
  - Distinct HKDF labels separate the request tag from the approval tag. A tag for one
    purpose therefore cannot be reflected as the other.
- **Offline attack.** `lookupId` is an HKDF output, so it reveals nothing usable about
  `S`. Brute-forcing a 128-bit secret is infeasible, so there is no online-attempt budget
  to manage.
- **Replay and expiry are client-enforced.** The service's view of the request state is
  not trusted. A malicious service could return an old request whose MAC is valid and
  claim it is still pending.
  - The request's original expiry, at most 10 minutes, is covered by `requestTag`. A
    checks it before signing, and N checks it before accepting an approval.
  - Both persist the terminal states they know (approved, declined, expired) and every
    used `S`. A restart or retry can neither extend nor revive a request, and N destroys
    its `S` after use.
  - N accepts an approval only for the digest of its own current request. An old
    `approvalTag` is bound to an old digest and is rejected.
  - **Remaining limit.** If another approver already declined or consumed the request and
    the service hides it, the MACs cannot reveal that. Global one-time use holds only
    within local state plus the 10-minute expiry, and a leaked `S` is useful only inside
    that window. No further mechanism is added.
- **Social engineering ("ghost pairing").** An attacker who knows the account password
  can create a genuine request on their own device and persuade the user to scan or paste
  its code on the user's device. Every MAC then verifies and the service need not
  misbehave. Whoever holds `S` cannot distinguish that device from the user's own.
  - Before signing, the approver shows fixed warnings. Where it takes a code: never use one
    someone sent you. Where it shows one: never send it to anyone. Beside Allow: the device
    reads the selected workspaces and all their history, so allow only the one you have
    with you.
  - The confirmation names the target device and lists the workspaces to join, each
    deselectable. It says that the device chose its name itself and that the location is
    an estimate.
  - After approval, every approved device and the account email receive a "new device
    added" notice with a revoke link.
  - These measures reduce the risk and expose it after the fact, as Signal's
    linked-device warning does; they do not prevent it.
- **Account binding.** The service returns a request only to the same authenticated
  account. This is defense in depth; integrity never relies on it.
- **Exposure.** `S` is a short-lived bearer secret. Someone who sees it and also controls
  the relay could substitute keys within the 10-minute window. A bystander without the
  service cannot read or alter another account's request.
  - Mitigations: the code is shown only on the requesting screen, it is single-use, it
    expires, and Lody clears it from its own copy buffer best-effort after pasting.
- **Lineage.** Signal's linked-device QR code carries the new device's key directly; that
  is too long to paste, and Lody covers many workspaces. Keybase kex2 authenticates its
  channel with a shared secret phrase. This design follows kex2's shared-secret MAC in a
  shorter form.

## Other decisions (manual flow)

- **Starting a request.** Desktop and mobile start automatically. Web starts only after
  "Request access", because browsers are often public or shared; the
  [client custody Spec](../../../../specs/e2ee/client-custody.md) carries the same
  rule.
- **Approvers.** Any active personal device of the same user may approve. Machines and
  recovery devices may not.
- **Location.** The approximate location is estimated from the IP address and shown as an
  estimate.
- **Manual pairing** uses the same string.
- **Scope.** One approval covers all the account's encrypted workspaces, with
  deselection.
- **Member approvers.** A Member approves the same way as any other role. No snapshot
  invitation exists, so the earlier
  [history increment](../../../../specs/e2ee-foundations.md#member-approvers-deliver-history-instead-of-a-snapshot-approved-increment)
  for Members is not a separate path any more.

## Rejected alternatives

- **CPace with a 6-digit code typed on the new device.** No audited JavaScript CPace
  implementation exists, and it adds a protocol that needs its own vetting.
- **Comparing a short authentication string on both screens** was rejected in the original flow: it needs an additional security argument and users may click through comparison. The 2026-11-10 decision revisited this trade-off, and the 2026-12-04 decision returned to rejecting it.
- **Typing a short authentication string.** A short code needs a PAKE or a commitment
  protocol to be safe, plus extra interaction.
- **Putting full public keys in the QR code**, as Signal does. Too long to paste, and Lody
  needs one key set per workspace.
- **One device key across workspaces, or a new account-level ledger operation.** Both
  change per-genesis custody or the ledger without need.

## Batch signing and failure

- **Journaling.** A journals each workspace's exact `AdmitDevice` original and the
  request ID before any network step.
- **Retries.** A retries those exact bytes and reconciles unknown outcomes from the
  original. It never re-signs, and a crash resumes the remaining workspaces.
- **Per-workspace state.** Each workspace is either admitted with its key delivered,
  admitted and awaiting delivery, or not admitted.
- **New-device identities.** N keeps its per-workspace identities from before submission.
  A later request reuses them, and N never generates an identity over them.

## Relay contract

The public relay DTOs are in [`packages/cloud-api`](../../../../packages/cloud-api/src/e2ee-account-pairing.ts)
under `e2eeAccountPairing`: submit, pending, read by lookup ID, decline, publish and claim.

- **Authoritative bytes.** Clients trust only the canonical request and approval bytes and
  their tags. Status, device name, expiry, location and the workspace routing list are
  advisory copies for routing, rate limiting and notifications.
- **Several approvers.** A claim returns every published approval, because each approver
  covers only the workspaces it can sign for.
- **Admissions.** These go through the ledger append path, with their possession evidence.

## Client surface

The host port is the optional `E2eeAccountPairingRuntime` in
[`packages/platform`](../../../../packages/platform/src/e2ee-account-pairing.ts). The
new device's page is in [`e2ee-automatic-pairing.tsx`](../../../../packages/components/src/components/pages/e2ee-automatic-pairing.tsx),
the approving device's window in [`e2ee-device-approval.tsx`](../../../../packages/components/src/components/pages/e2ee-device-approval.tsx).
Since the owner decision of 2026-11-04 they are shown by default, with no developer
mode or client switch. The emergency off is the service refusing with
`e2ee_account_pairing_disabled`, which the page explains; a per-device local
preference could not stop the flow fleet-wide, so none is kept.

- **Ownership.** The host owns `S`, every tag check, the lifetime check, terminal records
  and signing. The UI checks a typed code locally only to name a typo before any network
  request, and wipes the decoded bytes at once.
- **Visibility.** A host without the methods shows nothing, and the existing
  per-workspace pairing stays below. The desktop implements the methods over IPC. Portable hosts can approve and request; browser requesting is capability-gated.

## Verification limits

- The string format, key derivation, canonical request and approval bytes and both tags
  are pinned by `packages/e2ee-core/test/pairing-vector.json` and `pairing-v2-vector.json`.
  Independent Python generators beside them produce both.
- The relay is outside this repository. Suspended-app notifications and location are unverified.
- One end-to-end test runs on real desktop custody, bootstrap, ledger hosts and SQLite,
  with an in-memory relay. No packaged, native or live-backend run exists.

## Desktop host

The shared workflow is [`@lody/e2ee-client/account-pairing`](../../../../packages/e2ee-client/src/account-pairing.ts),
behind an `AccountPairingStore` port.
[`e2ee-account-pairing.mts`](../../../../apps/electron/src/main/services/e2ee-account-pairing.mts)
is the desktop's SQLite store and composition.
[`e2ee-account-pairing-host.mts`](../../../../apps/electron/src/main/services/e2ee-account-pairing-host.mts)
connects it to the per-workspace hosts, and `E2eeIpc` exposes it to the #2196 port.

- **Workspace list.** The renderer passes its encrypted workspace list as routing hints.
  The host verifies every genesis against its own ledger or the request tag.
- **New device.** It proves possession for the membership that verified history assigns
  to the account's crypto user. On accept it finds the admission record by its
  tag-authenticated ledger hash and installs through the per-workspace join journal.
- **Pairing after device revocation.** A new code authenticates the request, but
  reusing the revoked device would make admission impossible. The desktop checks
  the signed history or joined view against its local genesis and ledger pin,
  the old device ID and the account's current membership. It stages a separate
  OS-protected identity keyed by the predecessor. Cancellation, decline and
  lost replies leave the old approval in place. Only pairing history may use
  the pending credential. After the shared requester verifies the new approval
  and exact admission, the host drains the old workspace outside the account lock.
  Under the bootstrap mutex, one SQLite transaction archives the personal join
  and commits the new origin and custody selection. A failed transaction keeps
  the same candidate for retry. Device-bound journals and keys use a separate
  directory because the new device cannot reuse the old device's bindings.
  The workspace ledger pin stays shared.
- **No snapshot invitation (approval v2).** Every approval row is
  `[genesis, admissionRecordHash]` and no snapshot invitation is signed or relayed, whatever
  the approver's role. The new device finds its admission by the authenticated record hash,
  walks back to the nearest checkpoint, checks that checkpoint's snapshot against its digest
  and replays forward ([`checkpoint-join.ts`](../../../../packages/e2ee-client/src/checkpoint-join.ts)).
  Before the first checkpoint it replays from genesis. Relay entries keep only delivery hints
  (`admissionRecordHex`, mailbox preview).
- **After install.** The new device opens the workspace, refreshes it and runs one key
  round with its own credential, as the per-workspace claim does. This is best effort:
  opening the workspace later repeats it.
- **Runtime entries.** Every runtime entry the workflow opens is closed again unless a
  window reads that workspace.
- **Unfinished per-workspace pairing.** An unrelated, unfinished per-workspace pairing
  keeps its journal row. That workspace reports `blocked` and the UI names it; finishing
  or cancelling that pairing lets the request continue.
- **Secret.** `S` stays in memory and never touches disk. A restart ends that request
  locally, and the device starts a new one with the same retained identities.
- **Terminal states.** Approved, declined, expired and cancelled are recorded per lookup
  ID in local SQLite. The first state wins and is never revived, whatever the relay
  reports.
- **Approver.** The approver authenticates the request with its tag and checks the expiry
  against its own clock. It checks both again immediately before each signature.
  - Each workspace's exact signed admission is journaled before any network step and
    retried as-is, including after a restart.
  - The journal is keyed by workspace, the new device's ID and its possession-evidence
    digest, not by request. If
    a request expires after admission but before delivery, the next request from the same
    retained identity reuses that original, so a workspace is never signed twice.
  - Pairing operations run one at a time, which keeps check, sign and journal atomic.
  - The secret and derived keys are wiped on every exit, including failure and
    interruption.
  - An approval is published only after this device has verified its own approval tag.
    Its `approverDeviceId` is the signer of the first row, sorted by genesis; each
    row's record hash binds that workspace's actual signer.
- **New device.** It installs only after the approval tag verifies, the approval binds
  its own request digest, its own expiry still holds and its verified history contains
  the approved admission record. Anything else from the relay is ignored.
- **Decoding.** Relayed bytes are decoded by core's strict `decodePairingRequest` and
  `decodePairingApproval`, which accept only canonical encodings.

## Portable host

[`account-requester.ts`](../../../../packages/e2ee-client/src/account-requester.ts) is the
mobile and Web new-device side, and the personal device host implements it.

- **Fixed offer.** A portable identity's credential packet is bound to an offer, but the
  account flow prepares the identity before any approver is known. Each workspace
  therefore uses one fixed account offer: its genesis record and membership, a
  placeholder endorser (`00…`), and a `pairingSessionId` derived from the workspace ID.
  Every request and reopen finds the same identity and journal, and the local credential
  format is unchanged.
- **Real approver.** The signer of the admission record whose ledger hash the approval tag
  authenticated is stored with the approval original in place of the placeholder. No
  snapshot endorsement is checked: trust comes from the tag and the checkpoint.
- **Protection.** Identity protection stays with each platform's custody: Keychain or
  Keystore on mobile, web-crypto on Web.
- **Known limit.** Portable hosts do not report an unfinished per-workspace join yet, so
  such a workspace is not shown as blocked.

## Automatic current-workspace verification (2026-11-10)

Superseded on 2026-12-04 by [code-only approval](#code-only-approval-2026-12-04); kept as the record of the retired comparison exchange.

The owner approved the Ryugi flow in session `318781d5`: a phone opens the workspace, displays a code, and continues automatically after one approval on an existing device. Only the current workspace is granted. Later preserves an inbox count and the same request. This was UI approval, not independent cryptographic review. The manual protocol and per-workspace fallback remain.

The committed P-256 ECDH exchange binds account, workspace, genesis, request ID, name and original expiry. Before seeing the requester public key, the responder commits SHA-256 over this canonical domain-separated context, a random peer ID, its public key and a 256-bit random nonce. Both freeze their peer’s first message. HKDF-SHA256 over the shared key and complete transcript derives separate comparison and 128-bit pairing-secret outputs. The relay transports only public messages. The existing request/approval HMACs still authenticate admissions. The approving device asks the person to type the six-digit code the new device shows and signs only on a local match; it never displays its own code, and its third wrong entry ends the request (owner decision 2026-11-11 after design review `5b3fb2d9`, so a careless click cannot admit an attacker's device). This is approximately 20 bits of comparison, not the manual scheme’s 128-bit out-of-band authentication. Commitment ordering prevents selecting the responder key/nonce after observing the requester key. This is not a PAKE or a completed independent protocol audit.

A responder first reads its verified local personal identity; service metadata and an approved relay status grant nothing. Native preparation and reopen use the fixed account offer, placeholder endorser and workspace-derived session ID. The real signer is retained in the authenticated approval descriptor. Replacing those journal keys after approval loses the original identity on reopen.

The first foreground responder is fixed for an attempt. If it exits, help explicitly cancels and starts a fresh attempt with another device, retaining the device identity. Remount and Later resume within the same application owner; process restart loses the memory-only secret. The coordinator is separate from content readers and never overrides their close method. Expiry, refusal and cancellation dispose ephemeral material. Discovery records retain the hourly rate window, then indexed bounded cleanup removes them; account purge removes them too. Both relay protocols honor the existing emergency switch.

The real coordinator/HMAC workflow tests and native-host fixture cover admission, key installation and offline reopen. UI tests cover automatic advancement and Later/inbox resumption. These do not establish packaged iOS/desktop acceptance, suspended-app push receipt or independent protocol review.

Running desktop apps can show one generic OS notification per locally verified request while backgrounded; only clicking it focuses Lody. Discovery uses a live query subscription, with scoped polling on subscription failure and while waiting for native progress. No new APNs/FCM path wakes a suspended mobile app.

Approvals and their inbox hold [private telemetry surface leases](../simplification/2026-12-05-remove-telemetry-allowlist.md) even above an ordinary workspace. Disposal occurs once admission is verified; waiting for a delayed content key does not retain the temporary pairing secret.

## Instant QR join (2026-11-12)

Retired: the [one six-digit path](#one-six-digit-path-2026-11-27) removed this presentation, and [adding a phone from a computer](#adding-a-phone-from-a-computer-2026-12-10) brings back a computer-shown code that only lets a phone ask. The text below is the record of the retired behavior.

The owner asked that a phone join right after scanning, with no further step (session `207baaf6`, 2026-11-12). In the reverse direction the approving device signs every listed workspace as soon as a request under its own displayed code verifies, and names the requested workspaces it cannot approve. A first version revealed the code only on a click, so that a request sent by someone holding the account password could not put the bearer secret on screen. After reviewing that trade-off the owner chose to show it at once: a computer shows the code in the approval window as soon as a request arrives, the console's Add device action shows it immediately, and a phone shows its code only when asked, because a phone usually scans instead. The accepted cost is exposure of the displayed secret: screen sharing or a camera that captures it within ten minutes admits the viewer's device. The window states the split scope: scanning admits the phone to this device's encrypted workspaces, typing the six-digit code approves only the current workspace. Approval stays single-flight per offer and pauses while the window is hidden. The new device keeps the automatic discovery row open until the scanned join reports joined, ends its own scanned request when the join is cancelled or fails, and stops with an explanation when other workspaces joined but the current one cannot be unlocked by the approver. That stop comes from protocol state, not a timer: the request reports per-workspace coverage from verified approvals (`waiting`, `approved`, `omitted`), and an approver publishes only once every workspace it admitted has its invitation, so `omitted` is exact and a slow installation of an approved workspace is never ended. The approving side latches the verified request and resumes the same approval on every tick until it is delivered: `awaiting-delivery` and transient failures keep the code, and only a typed refusal ends it. Automatic-pairing relay calls are bounded, and cancelling settles locally and detaches the request before the relay notice, so an offline relay never blocks a fresh request.

A new computer also shows `lody://auto-pair?id=…&code=…` beside its six-digit comparison code. A phone approving the request with the in-app scanner scans it instead of typing; a scan for another request sends nothing, and a matching scan submits the code to the same local comparison and attempt counter. External `lody://auto-pair` and `lody://pair` links opened outside Lody are untrusted: `auto-pair` only opens/prefills the matching request without overwriting an active pairing surface, `pair` stays queued until a ready new-device join page opens and stages explicit confirmation there (replacing its own automatic request on confirm and cancelling only the derived lookup ID if abandoned or partially omitted), and both keep explicit user confirmation. Phones and tablets scan; computers show codes, and the role follows the device rather than the window width.

Component tests in `packages/components/tests/e2ee-account-pairing.test.tsx` cover the immediate code in the window and its scope text, the single approval without a click, deferral after a code join, the scanned join that leaves discovery open, cancellation and partial joins, the request-id check, links from the system camera and the desktop/phone layouts. Real-camera decoding on iOS/Android, the native link delivery and packaged-app behavior are unverified.

## One six-digit path (2026-11-27)

Superseded on 2026-12-04 by [code-only approval](#code-only-approval-2026-12-04): the six-digit code, its QR payload and the `auto-pair` links are gone; the workspace selection and single native request below still hold.

The owner approved this in session `911f5684` (relayed). It supersedes the Instant QR presentation recorded above, in the approval window and in Settings → Workspace → Add device, and the scan-to-join entry on the new-device page. The Add device card now explains the six-digit flow and keeps the offline pairing-code entry; the platform's `accountPairingCode` operation is untouched. Every new device shows its six-digit code directly, and a computer also shows it as `lody://auto-pair?id&code`. The approval window has one code field; a phone may scan the new screen instead of typing, and an external `auto-pair` link shows the carried code for comparison, still behind the explicit click, the local comparison and the attempt counter. The runtime no longer surfaces preparing reviews, which existed only to show that QR early.

The window lists `E2eeAutomaticPairingReview.workspaces`, the request's own first, all ticked, the request's own one fixed, and passes exactly the listed ids. `approveAutomaticPairing(id, code, workspaceIds?)` checks the code first; the matching entry fixes the set, ignores ids outside the review and always includes the request's own workspace, and every retry signs that set, because the native workflow refuses a changed scope as `pairing-used`. Since the follow-up change the requester asks for every encrypted workspace the host lists (`requestAccountPairing` without `workspace`, the path Instant QR join already used) and ends its own submission with `pairing-unavailable` when the list lacks the workspace it opened, since no approver could answer it. It waits only for its own workspace to join; while syncing it keeps reading the request so the other approved workspaces' claims finish, and an unticked one is `omitted`, not pending. The native host still holds one request: a second window, even for another workspace, gets `pairing-elsewhere`, now with its workspace usually covered by the first window's request. The multi-window tests in `packages/e2ee-client/test/account-pairing.test.ts` timed out on this change only because their harness recognised the second window by the workspace it named; they now give that window its own host and assert the first request covers both workspaces. Default device names are `Lody desktop`, `Lody iOS`, `Lody Android`, `Lody mobile web` for a phone's browser and `Lody Web` for any other.

A `lody://pair` link opened by the system camera no longer joins from the new-device page; that page shows its own code only. With no external consumer left, the native shell and the shared link queue accept only `auto-pair` links and drop a `pair` link instead of keeping its secret pending; the `auto-pair` queue still drops an unclaimed link 60 seconds after it arrives.

## Code-only approval (2026-12-04)

The owner approved §11 of the [post-quantum decision](2026-12-03-e2ee-pq-signatures-and-checkpoints.md#11-pairing) (LodyAI/Lody#3782). The committed P-256 comparison exchange is removed: its comparison code and pairing secret came from the ephemeral exchange alone, so a relay able to break P-256 within ten minutes could substitute keys without changing the code, and a post-quantum variant would need a new protocol and review. Every approval now transfers the existing 128-bit secret out of band.

- **Requester.** Automatic requests remain. The new device asks its host for a `requester-shows` request with the announced deadline and no pairing string, so the host draws the secret and journals the request first; a computer's page shows that code as text and as the ordinary `lody://pair/…` QR code. A phone scans the other device's code instead, and shows its own only to carry it to its own browser. A code on a visible page is replaced a minute before it expires. After a refusal the computer shows a new code without announcing it: announced, it would make the device that just refused ask again by itself. The announcement to the account's other devices carries only the public context; the code never reaches that relay. A retry after a lost reply finds the same retained request by its deadline; another window's open request has a different deadline and is refused as `pairing-elsewhere`, never adopted or replaced.
- **Inbox completion.** Manual approval has no announcement ID. Only the requester holds that ID together with the original host `lookupId`. Device labels and deadlines can coincide across requests. Once that exact request joins the opened workspace, the requester sends one bounded, idempotent approval notice in the background. Disposal stops the wait. A lost notice leaves discovery to expire without delaying key reception or changing other approvals.
- **Approver.** An announcement only opens the approval window. The person types, pastes or scans the new device's code; `verifyAutomaticPairingCode` has the host fetch and authenticate the request under that code and accepts it only if it names the announced workspace with the announced deadline (`pairing-code-mismatch` otherwise). Only then are the requested workspaces listed, all ticked except that the announced one is fixed, and `approveAutomaticPairing(id, workspaceIds?)` signs exactly that set through the manual protocol. A 128-bit code cannot be guessed, so a wrong entry ends nothing and there is no attempt counter.
- **Links.** No surface acts on an OS-opened `lody://` pairing link any more; the `auto-pair` link queue, its shared parser and the mobile shell's forwarding are deleted, so the OS URL handler never carries a pairing secret. Both manual directions are unchanged, and a code can still be typed without an announcement, through **Add a phone** or **Add a computer**; Instant QR stays retired.
- **Approval binding.** The approval MAC already covers each row's `admissionRecordHash`. `pairingApprovalOf` and `admissionRecordHash` in `packages/e2ee-client/src/account-pairing.ts` are the single place both sides choose the bound values (formats-v1 §17.2: v2 record hash, approver `deviceId`, no invitation digest).

Runtime tests in `packages/e2ee-client/test/account-pairing.test.ts` and component tests in `packages/components/tests/e2ee-account-pairing*.test.tsx` cover the request that never sends its code to the relay, refusal before a code, a code from no request, workspace deselection, retries and the multi-window refusal. Real-camera scanning and packaged apps are unverified.

## A computer scans another computer (2027-01-02)

Typing 28 characters was the only way between two computers. The owner was offered a camera scan, or other ways that need a new protocol, and chose the scan. A computer with a camera now opens on **Scan QR code**, with typing beside it, as a phone does. This replaces the earlier rule that computers only show codes. The scanned text goes through the same `verifyAutomaticPairingCode` or `inspectAccountPairing` check as a typed one, so the protocol and the separate Allow step are unchanged.

The new computer's page leads with its QR code, so a first screen that asked for the text code sent the person to look for another button. The question opens by itself, so the camera starts only when the person asks for it. A computer without a camera starts with typing; listing devices tells that without a permission. A phone's code and the app's code on the same computer are still typed. A new computer never scans to join. The preview is mirrored on a computer, since its camera faces the person. Without permission, the same step offers another try and typing. Real webcams and the packaged app are unverified.

## Adding a phone from a computer (2026-12-10)

The owner was offered (A) after the scan, one more click on the computer to allow the phone, or (B) scanning alone admits the phone, and answered "ok A". The accepted proposal also said that scanning happens inside Lody, the system camera is not supported for now, and the phone gets scan entries on its home screen and on the page where it waits to join. This brings back the code a computer shows, but not Instant QR: a captured code only lets a device of the same account ask.

- **Device in use** (`e2ee-add-phone.tsx`, in the window of `e2ee-device-approval.tsx`). Any personal device that opens the workspace can show the code, a phone included. Showing it calls `accountPairingCode`; a code nobody used is replaced a minute before it expires. The device watches the code's lookup key and polls `inspectAccountPairing` until a request verifies, then shows the other device and its workspaces, all ticked. Only Allow calls `approveAccountPairing`, with the ticked set. The code lives in that window alone: closing it forgets the code and declines a request that arrived under it unseen. A request the person was already asked about waits on Home and in the device requests list instead, until it is answered, cancelled or expired, the person reviews another phone instead, which refuses it, or the app closes. Closing a question is not an answer to it, and only this device holds the code it can be approved under.
- **Phone** (`e2ee-scan-to-join.ts`). The scan starts on the page where the phone waits to join. The scanned or typed code is checked locally, then submitted with `requestAccountPairing({ pairingString })`, naming every encrypted workspace the phone can request. Once the request arrived, or when the person gives up, the phone withdraws its own automatic announcement, so the computer is not later asked for a code nobody shows. It keeps the announcement while a failed send can be retried, because the computer's window closes soon after it is gone. It polls `accountPairingRequest` and ends a partly approved request with `cancelAccountPairing({ expectedLookupId })` once the approved workspaces joined. The waiting page pauses its own request while the person scans or types a code.
- **Endings.** The service keeps a code unique across accounts and answers `e2ee_account_pairing_conflict` once another account or phone used it or its request was refused. For an approver-shown code this becomes `pairing-used`: the phone ends its local request and asks for a new code, never a retry. Any other failed send stays retryable until the person leaves that step, which cancels it. Cancelling an unanswered request under a shown code also declines it at the service, best effort and only if the service still holds this phone's own bytes; the computer keeps reading while it asks and stops offering Allow. A refusal that did not arrive is sent again by the next Refuse.
- **What is shown is what is signed.** The service chooses request IDs, so they bind nothing. The first request that verifies under a code is kept until its authenticated expiry; any later read with other bytes or another tag is `pairing-tampered`. Allow reads the request once more before the first signature: a cancelled one signs nothing. If that read fails, approval continues with the displayed original.
- **A phone that asks first.** When an announced request names a phone, the device in use opens on this QR code, with typing the phone's code and refusing it beside it. The announced name is unauthenticated and only chooses the first screen. A phone's browser therefore announces itself as `Lody mobile web`: only the asking device knows whether it scans a code or shows one. Every device in use opens this window, so one closes itself when the announcement is gone and a successful read that began at least 5 seconds later still finds no request under its own code. That request always arrives before the announcement goes, so the wait is only for a phone that renews its announcement: it withdraws the old one before it makes the new one.
- **Prompt.** Creating, pairing into or joining an encrypted workspace by invitation leaves a local marker. Home then lists what is still open in that workspace, and the person can hide the list. Whoever created or joined it finds adding a phone there, or adding a computer when on a phone.

Limits: a phone signed in to another account submits under that account, so the computer never sees it; “Can’t find the request?” on its waiting page says which account the other device needs. That scan also uses the code up, so after switching accounts the person shows a new one. A phone that scans a code after the dialog closed gets no answer either, because no approver holds the code and the service does not say so. In both cases that link, which shows at once, leads to starting again. A phone that cancels while offline cannot tell the computer, which then reports that the phone can open the workspaces although it stopped waiting.

`packages/components/tests/e2ee-add-phone.test.tsx` covers no signature before Allow, deselection, refusal, closing with and without a question on screen, renewal, expiry, reuse, an unverifiable request, an account change, cancellation, failed sends and refusals, unfinished workspaces, announced phones, paused recording and the waiting page. Real phone cameras and packaged apps are unverified.
