# E2EE workspace creation and ledger inspection

[中文](e2ee-workspace-bootstrap.zh.md)

Encrypted workspace creation fixes the content mode and exposes verified control history. Account membership permits control access; an admitted paired desktop can also open the protected content runtime. Legacy plaintext catalogs remain unavailable after pairing. The public OSS desktop remains local-only; cloud composition supplies the control-plane port. This is not all-platform Beta acceptance.

## Reading map

| Question                                    | Owner                                                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Library services, protocol and whitepaper   | [Core guide](../../packages/e2ee-core/README.md)                                                   |
| Public cloud requests and responses         | [Cloud DTOs](../../packages/cloud-api/src/e2ee-workspaces.ts)                                      |
| Host/cloud composition and ownership        | [Platform port](../../packages/platform/src/e2ee-workspaces.ts)                                    |
| Durable device preparation                  | [Desktop bootstrap](../../apps/electron/src/main/services/e2ee-bootstrap.mts)                      |
| Desktop custody in the Lody Rust Engine     | [App-server lifecycle](../../apps/cli-rs/crates/lody-client/src/e2ee_runtime/desktop_lifecycle.rs) |
| Cloud account and receipt checks            | [Cloud adapter](../../packages/components/src/providers/cloud-e2ee-workspaces.ts)                  |
| Pending requests and fixed local identity   | [Renderer storage](../../packages/components/src/lib/e2ee-workspace-storage.ts)                    |
| Signature verification and readable history | [Ledger reader](../../packages/components/src/lib/e2ee-ledger-history.ts)                          |
| Control page                                | [Workspace ledger](../../packages/components/src/components/pages/e2ee-workspace-control-page.tsx) |
| Runtime admission                           | [Runtime provider](../../packages/components/src/providers/runtime-provider.tsx)                   |
| Decision and evidence limits                | [Implementation note](../notes/implemented/feature/2026-10-17-e2ee-workspace-bootstrap.md)         |

When the Lody Rust Engine's `e2eeRuntime` module is active, `lody-app-server` owns desktop custody and Electron main refuses its own custody calls. The app-server keeps custody in its own `e2ee.sqlite3`; it neither imports nor modifies main's `e2ee/` directory, so a device paired only through main reports `missing-binding` and pairs or recovers again. Where this page describes main's custody files and account owners, it describes the path with that module off.

## Creation ownership

```mermaid
sequenceDiagram
  participant UI as Creation page
  participant Host as Desktop custody
  participant Cloud as Cloud control service
  UI->>UI: Persist account-bound creation intent
  UI->>Host: Prepare the same request ID and fields
  Host->>Host: Retain original genesis and protected device/epoch keys
  Host->>Host: Reload keys and verify before marking ready
  Host-->>UI: Public signed genesis and hash
  UI->>Cloud: Commit original genesis under request ID
  Cloud-->>UI: Fixed workspace ID, mode and genesis
  UI->>UI: Compare receipt, retain genesis pin, complete intent
```

The developer preference controls new creation, not access to existing workspaces or retry of an unresolved intent. Only a host with the persistent preparation capability offers creation. Desktop main verifies the signed-in account itself; IPC exposes neither arbitrary signing nor private-key export. The signing (ML-DSA-65 and P-384), X-Wing encryption and Ed25519 transport private keys, and epoch zero, remain in desktop custody. Cloud creation receives public canonical signed bytes. Workspace names and slugs are ordinary cloud metadata in this preview.

The ledger user ID is the signed-in account ID in a frozen 32-byte encoding, computed locally before signing; the service checks it names the authenticated account ([decision](../notes/implemented/architecture/2026-11-06-e2ee-ledger-user-id.md)). Each request ID freezes account, name, slug and genesis. An unknown cloud result retries the same bytes, and never switches mode or replaces identity. Independent windows retain independent pending requests; completing one must not remove another. Pending intents are parsed per canonical request key; malformed JSON or a mismatched key remains byte-for-byte in storage for reconciliation and cannot block healthy or new requests. Archiving a saved request only writes a per-request display marker (`lody-e2ee-pending-creation-archived:<account>:<request>`): the request record, its slug reservation evidence and host-prepared identity stay unchanged, nothing is cancelled on the server, and restore resumes the same request. Archived requests are never resumed automatically; a submit in flight keeps its request even if another window archives it, and a late unknown result leaves it archived. Completing or removing a request also drops its marker. Deleting a saved request is permanent and confirmed first: the same request is reconciled with the server, a workspace it already created is deleted through `e2eeWorkspaces:deleteWorkspace` to release its allowance slot, and only then is the request removed. A refusal that proves no reservation (including `free_workspace_limit_reached`, checked only after the retained-receipt lookup) removes it without creating anything; an unknown result or a failed workspace deletion keeps the request, archived state included. Host-retained keys are not deleted. Host storage owns interrupted key preparation. Missing protected material after an interrupted preparation fails visibly instead of silently creating replacement keys.

If the device confirmation is explicitly cancelled during preparation of a fresh
request, the creation page removes that intent and returns to the editable form.
Cancelling preparation for an existing request keeps the original available for
reconciliation because an earlier submission may have committed.

The cloud response binds the product workspace ID to `contentMode=e2ee`, version 1 and `cryptoOrgId=genesisHash`. It identifies an encrypted organization within the existing cloud service; it does not select another deployment. The ordinary workspace-creation API cannot create or convert an encrypted workspace. Server account membership authorizes reading public control records, not decrypting content or enrolling a device.

## History and runtime boundary

Desktop workspace-specific device approval reads and verifies one immutable join
request, signs its admission, and confirms the admitted record through ledger-only
refresh before publishing the invitation. The approval does not wait for a full
key-maintenance round. The existing account/workspace-bound main delivery owner
tracks the original admission request and recipient, retains its own reader, and
retries distribution independently of the approving window. Invitation publication
is not proof of key receipt or content readiness; an unconfirmed ledger cannot
publish an invitation or start that delivery.

Each explicit approval captures its account generation before its first await and
its native owner on first access. An in-flight operation ticket is invalidated by
matching workspace/account reset even before any delivery slot exists. Registration
rechecks that ticket and original owner under the account lock; same-account login
cannot reuse an earlier generation. Tickets are released when the call settles and
never gate unrelated workspaces. A control-only sender receives its missing current
key before distribution. Existing main retries retain admission, back off from half
a second to five minutes for at most eight automatic retries, and stop on revoked or
removed access. Delivery slots also retain their login generation, so an already
registered retry cannot borrow a later same-account login. Explicit retry accepts
the original `personal-device-<UUID>` id.

History starts at genesis and follows a fixed advertised head/count across pages. The client checks every signature, chain transition, index and final checkpoint using the core verifier. Pagination cannot silently skip, reorder, duplicate, truncate or splice records. Rows explain each ledger operation and expose original public details for inspection. Creation starts at genesis; later accepted records appear through the same reader, without invented events.

Verified history checkpoints are retained per account and workspace, with independent storage keys so concurrent windows cannot overwrite a newer observation. Only a prefix actually verified by the core is recorded. Later pages and refreshes must agree with every retained checkpoint; a failed or incomplete refresh keeps the previous history visible and never accepts a shorter or conflicting chain.

A personal-device invitation can start the native runtime at snapshot `m` after the
control page already observed `n < m`. The compact snapshot has no hashes for that
prefix. Main requests the missing public history outside the account lock; the host
replays its signed originals from the retained genesis, checks the snapshot head,
count and complete-state digest, and checks the original native pin and renderer
observation together before retaining any proof originals or advancing the pin.
Same-length conflicting heads fail before history is requested. Reopening
uses that retained proof offline. A missing proof requests history; a conflicting
proof remains `local-evidence-conflict`. Neither case resets identity or checkpoints,
and bridging does not change the runtime view's endorsed-snapshot provenance.

A locally pinned genesis is independent of the history response. A device without that pin is explicitly shown a server-anchored verification state; a valid signature alone cannot prove it received the intended organization's genesis. The history page does not claim a new device is enrolled.

A known encrypted mode or genesis pin takes precedence over a later server claim of plaintext. So does an identity the device host retains when renderer storage has no record (cleared site data, another profile): before admitting any non-encrypted answer, the provider asks the expected-account `readIdentity`. Only the host's missing-identity answer permits plaintext; a retained identity writes its genesis as the known-encrypted marker and fails as a mode conflict. Each host read is bounded; account-routing, closed, busy, storage and unanswered states are asked again with backoff while the workspace stays unclassified, until the initialization ends in the background path or the admission timeout (with the last host error as its cause) in the admission-first path. An unanswered read is joined, never repeated, until it settles. After fifteen seconds of continuous transient failure the provider logs the host's original error and shows a non-terminal notice with that code and a Check again action; waiters stay pending and an answer clears the notice. Other host failures leave the workspace unclassified. Background proof prefetch applies the same check, saves nothing when the host holds an identity or fails, and ends its round at the first transient host state. A device with no local identity at all still trusts its first authenticated answer. On the CLI, a retained machine pairing `binding.json` plays the same role. A readable binding that contradicts a listed or cached row keeps that row from starting, relabelling a running encrypted runtime or rewriting its cached row; the row is neither revoked nor marked missing. A binding that cannot be read is not a verdict: runtime and one-shot command opens refuse with the original error, and Fleet retries from ten seconds up to five minutes, reporting one issue per errno with its stack logged once. An explicit local identity reset is the exit for a contradicted row: it archives the identity, parks the workspace for pairing and re-screens the last list. Ordinary cache cleanup must preserve these identity records. An authenticated plaintext descriptor is retained per account and workspace ID for later offline startup because mode cannot change in place; a proof saved under an earlier slug still applies and is rewritten under the current slug. After the session is confirmed, the runtime provider also retains proofs for the other listed, not-encrypted workspaces in the background. The control-only encrypted route never constructs the old Repo/execution runtime. Backend admission independently rejects its ordinary Streams, token, sharing and execution routes.

A paired device can have valid identity and approval evidence before its first epoch key is installed. `RuntimeProvider` keeps that admission initializing while the existing receiver runs, so `WorkspaceAdmissionGate` does not navigate away and retire its reader mid-reception. A host-reported usable key triggers fresh admission before content is published; a settled failure or no-key result returns to control. The existing loading placeholder keeps its recovery actions, and leaving the route retires the captured reader. This does not grant content access from a claim receipt or fall back to plaintext.

A workspace without encrypted evidence may open its local Repo before authenticated mode classification, so local reads and editing do not wait for the network. A cached workspace ID or a provisional `descriptor: null` grants no ordinary body egress. The provider owns one classification result for that initialization; transport attachment, tokens, RPC, accepted sends, sharing and exports wait for it. An encrypted or contradictory answer retires the provisional runtime before any ordinary path can use its bytes. A lookup failure leaves local data available and outbound work rejected or pending; it never classifies the workspace as plaintext. A later send or online event can retry the read, and a newly retained matching ordinary/legacy proof can recover admission on the same Repo. Retained immutable ordinary/legacy admission still opens offline without a new lookup. Encryption evidence, pins and encrypted listings retain their stricter content-open admission. See [the egress decision](../notes/implemented/bug-fix/2026-10-29-unknown-workspace-egress.md). Direct attachment I/O also requires account/workspace-bound mode proof before sending source bytes; provisional runtime admission cannot authorize HTTP or local attachment fallback. Failed verification preserves the composer for retry.

Legacy remote machine/project and shortcut catalogs also wait for the runtime admission atom to hold a trusted ordinary or legacy descriptor matching the current account, workspace ID and routed slug. A provisional runtime or an unmarked listing cannot enable these queries. Unknown catalogs remain pending while local reads and input remain available. Inbox and GitHub queries accept the same descriptor or a matching admitted encrypted runtime; GitHub then also requires a verified member role above Guest, and managing it requires Owner or Admin. Numeric usage queries also accept a matching encrypted admission; session activity records DAU through the cloud mutation. CLI account-token reporting sends only numeric counters, model identifiers and opaque accounting IDs, and skips encrypted turns attributed to another user. Device-only machine ports have no account usage capability. Lock-screen widgets and Live Activity retain their separate plaintext-only guards.

Legacy organizations with all four mode/crypto fields absent may receive an explicit `legacy-unclassified` admission only after the service excludes retained encrypted-workspace evidence. That preserves their existing behavior without classifying them as plaintext. This account/workspace/slug-bound admission can also be retained for offline startup; a local encrypted pin always overrides it. Partial or unknown formats and lookup failures never grant this compatibility path.

Without retained admission, a workspace that requires admission needs a server workspace ID and the same account's live authentication before querying mode. Backend authentication that has not caught up with the session (the Convex auth-mismatch case), opaque query server errors and network failures retry with the auth-recovery backoff. Each of those mode-admission waits, including an unresponsive mode read, ends after 15 seconds; the gate then shows an in-place Retry action. Its wording is ordinary ("Loading workspace", "Unable to open workspace") unless the workspace is known to be encrypted or the developer encrypted-creation option is on; failures unrelated to mode, such as a rejected shutdown of the previous runtime, never use mode wording. Outer sign-in and access-loading gates still use their existing recovery screens, and may appear first when there is no local token. The same account becoming authenticated or the browser reconnecting also retries a failed admission. Cancelling or timing out releases the authentication subscription; superseding a read does not block the next workspace, and a late response cannot admit the old workspace. Authentication refresh after admission does not rebuild the runtime, and a restart of the same account/workspace (local-agent toggle, retry) keeps the last verified mode so the workspace does not unmount. Cache-to-server confirmation of the same workspace ID and storage events for other accounts/workspaces preserve the runtime and held sends. Changes to this workspace's encrypted evidence still invalidate admission.

An authenticated ordinary/legacy descriptor can open the current runtime even if its offline cache cannot be written, such as when storage quota is full. This loses offline admission for the next launch, not the current verified admission. Descriptor validation, evidence reads and encrypted identity writes still fail closed. A cache persistence exception must never swallow a pin conflict, corrupt evidence or a mode downgrade.

Desktop main selects the offline E2EE account from one local record that binds a session token hash to the user ID it resolved (`makeOfflineAuthIdentityCache` in `apps/electron/src/main/auth-storage.ts`). It is directory selection only, never a credential. Better Auth stores the session cookie signed as `token.signature`, while session responses and the renderer bearer carry the raw token, so the record is keyed by the raw token and a signed cookie matches it by the part before its last `.`; a record written earlier under the signed form still matches that cookie. The bearer a window binds through `e2ee.account` stays the remembered token: the embedded CLI's bootstrap may receive the cookie token, but an unconfirmed cookie never replaces it, and a verification that cannot reach the network does not drop it. Without those rules an offline cold start lost its identity once the CLI started and later E2EE calls failed with `e2ee_account_unavailable`. When main masks a non-public failure as `e2ee_host_operation_failed`, it logs one `[E2EE] masked failure` warning carrying only the short code (the error's `code`, its `e2ee_*` message suffix, or `_tag`/`name`), never message text.

Web and the mobile WebView select that account from the retained login instead: a stored session token plus the account snapshot written with it (`lody:auth-bootstrap`, valid for seven days after its last use). While the server has not answered, the platform session stays `loading` with that `localAccountId`; another tab signing out or storing another account's login ends it, also while offline: this tab forgets its in-memory session, ignores late answers for it, closes the workspace and moves account pages to the login page without touching the stored login; public pages stay where they are. The signing-in tab stores the account snapshot before its token, so a new token under the same account's snapshot is a refresh and changes nothing on screen. A sign-out in this tab forgets the in-memory session too; otherwise the app would store that login again when the sign-out request fails offline. It selects local encrypted data only, under the [offline open rules](../../packages/client-e2ee/README.md#offline-open). A device that cannot open the workspace by itself gets an in-place offline message with Retry, and initialization retries when the same account signs in. After an offline open, that same sign-in edge subscribes to ledger hints and repeats a failed refresh, so a revocation or removal made meanwhile applies even without a browser `online` event. The `online` event retries mode classification only for provisionally opened ordinary workspaces; it never retires an admitted encrypted runtime.

An account owner closed because the identity became unavailable, switched or changed login takes its window readers with it, and `e2ee.status`, content and dispatch calls from those windows then fail as the masked `not_open`. Main snapshots the readers of such an owner and, once the cached identity names that account again, sends each still-current window (same reload epoch) `e2ee.accessLost` with `reason: 'reader-dropped'`. The runtime provider answers with one `open` of its workspace (concurrent hints join it), adopts the new reader owner for its later close, and handles an access-loss refusal of that open as a removal. Removals, resets, logout and quit close owners without this hint, and `not_open` stays non-public.

## Live ledger updates

An open Encryption or Members settings page can subscribe to the optional cloud ledger-head hint. It ignores
unchanged heads, coalesces pending notifications and reads only suffixes from its
current host position. The existing reader verifies and publishes those records;
notification values never become trusted checkpoints. Successful admission also
refreshes immediately on the same reader and reloads display profiles. Closing or
switching scope cancels the subscription and discards late reads. A subscription
failure leaves verified history and manual refresh available. With a live verified
version, the team-management host no longer polls its ledger; request and key-delivery
polling keep their separate roles. The cloud ledger-head query must be deployed
before the subscribing client.

The member join page also watches the authenticated claim status for its active
request. A state change wakes the host's existing claim immediately. Only the
host's verified result can advance membership or open the workspace. A timer
covers missed notifications. Once the host confirms admission, early key checks
back off from 500 ms to 3 s, then return to 5 s after two minutes. Email and link requests
both need explicit approval from an Owner or Admin
([joining surfaces](../notes/implemented/feature/2026-10-28-e2ee-team-joining-ui.md)).

## Ledger compatibility

Ledger v1 (its records carry record version 2) locks its backward-compatibility baseline when a production deployment first enables creation, not when this code merges; until then an owner-approved format change may regenerate the vector, and production creation waits for a format review of the open permission-ledger items. Once that baseline is locked, existing v1 record verification stays backward-compatible and future evolution moves strictly forward: the [foundations Spec](../../specs/e2ee-foundations.md#format-compatibility) owns the contract, and `packages/e2ee-core/test/ledger-v2-vector.json` (generated by an independent Python encoder) must keep verifying unchanged. New operations need an earlier capability declaration (tag 9) from an Owner or Admin personal device. This client supports capability 1 (independent removal) and 2 (epoch abandonment and device quotas); an unsupported genuine declaration ends verification at its position: the control page shows the verified prefix, stops paging and asks the user to update Lody. A newer mode version or unknown `activation` likewise fails closed with an update message instead of reporting damage. Snapshot and other formats stay current-only because they can be rebuilt from v1 history.

## Encrypted markers and local recovery

Workspace lists (desktop switcher, mobile sheet, onboarding) show a lock from the listed `contentMode`. That metadata cannot prove plaintext: a listed encrypted mode only makes the workspace wait for authoritative admission, and a forged marker cannot open plaintext data or block an encrypted route. The control page is titled "Encrypted workspace" with a "Developer preview" tag. It opens with a ledger verification card: the 64-digit verification code, the ledger version (verified record count) beside its label, and a QR code. The page states no pin verdict, because a consistent-but-unpinned ledger is the normal case on other devices and a warning there only alarms people; failures still show as alerts. Explanations, the workspace ID and the genesis hash sit behind a help button. The code is core's comparison digest (`ledgerStateDigest`, equal to a comparison note's `stateDigest`), which binds protocol, genesis, version, head and the actual permission state, as the [whitepaper](../../specs/e2ee/whitepaper.md) requires of safety codes; a bare head hash is not enough. Members compare it out of band by copying it or scanning the QR (camera via `getUserMedia` and `jsqr`; pasting always works). Same version and digest is a match; an earlier version whose head is this ledger's record at that position is an older copy of the same history; any other difference at the same or a shared position is a mismatch. Results are not persisted, so the page does not yet show "independently compared". Below come current members and one readable line per record; each line expands to the record fields and raw bytes. Cloud composition may provide account profile labels through the optional `memberProfiles` directory. The route reads it independently from ledger history and discards late replies after account, workspace or refresh changes. The page resolves crypto user IDs through verified current members, then uses names and avatars for display only; unknown members retain "Member N" by admission order. Directory failure does not block verification. The connected route never infers the creator from this device's genesis pin. Profiles cannot change roles, permission state, key pins or the verification code; removed members retain their ledger labels when absent from the current directory. `e2ee-ledger-overview.ts` and `e2ee-ledger-verification.ts` derive all of this and grant no authority. The control ledger alone does not establish content readiness: the runtime also needs verified admission and an installed usable epoch key.

Failures are classified before any recovery is offered. Server history that does not verify, network and authentication failures only offer refresh and diagnostics. Readable identity conflicts remain possible substitutions or downgrades and have no automatic reset. An unreadable renderer pin or known-encrypted marker can be rebuilt from the same account/workspace native verified ledger only when all readable identity records agree with that genesis. Recovery archives every damaged original before any replacement and never learns a replacement pin from the server. Recovery first removes unreadable optional caches and re-reads evidence; readable evidence retries without native access. Only damaged sticky markers, and the admission of a non-encrypted answer described above, use expected-account-bound `readIdentity`. That IPC reads verified local identity under the account lock, preserves existing readers and closes a cold temporary read before replying, without granting status/content access. Admission Retry and native ledger entry use this repair; missing native identity or a conflict directs the user to compare codes on a trusted paired device and re-pair only after confirming identity. A progress conflict (rollback or fork against this device's observed checkpoint) offers a two-step reset of observed progress for that one workspace, meant only after support confirms the server history. Unreadable optional caches (mode proofs and observed checkpoints) can be deleted; pins, known-encrypted and rejected-mode markers and creation intents never are. Retrying a plaintext mode-admission failure caused by an unreadable cache removes only those entries and re-reads storage in place. "Copy diagnostics" produces a report with identifiers, hashes, counts, build information and error codes; it excludes account IDs, keys, signatures and record bodies, and stays visible when clipboard access is denied.

## Recovery adoption and key repair

Desktop recovery keeps a completed workspace identity and its original continuity anchor,
even when the vault now names a different recovery device. `adoptRecoveredWorkspace`
opens that retained identity, feeds only the newly verified history suffix and installs
recovered keys through the normal commitment checks. It does not prepare another join.
A partial restore remains retryable until the current key is installed.

For an unfinished personal join, `prepareRecoveryPersonalJoin` first verifies signed
history proving that the retained personal signing and encryption keys are admitted to
the expected membership. Only the same workspace, genesis record and membership may
be rebound to the recovery endorser/session. The old public pin and request are archived
before the unfinished row changes, and the existing private identity and credential stay
in custody. Invitations, completed history anchors, foreign bindings and unreadable
identity evidence cannot be overwritten through this path. Ordinary pairing retains
its existing conflict and exact-original retry behavior.

## Remaining integration

Recovery enrollment, approved device joining, ledger mutations, protected data transports and all-platform custody remain separate batches. Closing the creation option preserves existing control access and pending reconciliation. This preview does not establish production deployment, native OS keychain usability, recovery coverage, or encrypted real-time collaboration.

Rollout order: deploy the backend exposing `e2eeWorkspaces.describe` before shipping the client. Unknown workspaces call it in the background and remain locally usable, but cannot send content until classification succeeds. Retained ordinary/legacy admission preserves offline sending through its existing authorized paths. Workspaces that require content-open admission still need it; the timeout makes their failed first admission recoverable in place. A full localStorage quota prevents retaining new proofs, which only means the next launch keeps local access while verifying outbound admission again.

## Private ledger storage behind the cloud port

Creation and history use Convex actions; mode description remains a query. The private backend stores original signed ledger records in a separate Streams bucket and verifies complete core authorization before conditional append. No public DTO exposes a Streams address or credential. Clients continue verifying original records and retained checkpoints independently.

Creation spans a database reservation and an external atomic genesis write/readback. A pending request retains its original bytes; only the backend attempt that owns the durable writer can dispatch. A settled failure before any write dispatch, or an explicit rejection of every write attempt, can release ownership for exact retry. An unknown append result is resolved by reading its position and, if empty, replaying the same signed bytes at the saved CAS offset, never by timeout or re-signing. An ambiguous genesis PUT keeps a permanent marker that blocks erasure and account-deletion completion: the current Streams service lets a late PUT recreate a deleted URL. Only the Streams permanent-delete tombstone ([loro-streams#428](https://github.com/loro-dev/loro-streams/issues/428)) plus a delayed-old-PUT integration test can lift that gate; no timeout, HEAD 404 or Convex row edit substitutes for it. This boundary does not enable the content runtime or provide a product ledger-editing UI.

## Explicit native identity reset

[Local identity recovery](../notes/implemented/feature/2026-10-27-e2ee-local-identity-reset.md)
adds whole-directory archival and independent per-workspace custody. Pending creation
owners move intact after server publication; exact retries follow retained request
receipts. Permission/keyring errors offer repair and retry. Missing/corrupt originals
offer explicit reset and fresh approved pairing; account archival is available for
permanent OS protection loss. Confirmation binds account/auth generation and is rechecked
after lock admission and native drain. SQLite image corruption keeps its originals
and exposes this recovery. Cold identity reads open only the workspace directory.
Local-history and trusted-pin failures offer explicit archival and fresh approval;
a failed writer close instead requires restarting Lody and exposes no reset control.
Renderer genesis pins, history checkpoints and mode
evidence remain. Earlier shared developer custody is not imported; account archival
preserves it. Archived unsent work is retained without replay and old remote devices
are not revoked. Personal identities still require OS protection.

## Member controls and terminal local cleanup

The removal dialog follows the active runtime's `ownerRemovalRotatesKey` and the verified actor role. For an Owner on the Rust App Server, Web or Capacitor, it explains that removal also replaces the key (tag 8). Confirmation sends only `removeMember`. For TypeScript Electron and for Admins, removal and key replacement are separate. The dialog offers a checked option when `updateKeys` is available and runs it only after a successful removal if the user leaves it checked.

The TypeScript Electron member controls sign ordinary `SetRole` and capability-1 `RemoveMember` commands through the existing `host.manage` entry and its durable submission journal. Only `rotate` recovers an uncommitted candidate; independent commands first reconcile any unknown CAS using its original bytes, then compare the full operation intent before reporting success. Role changes require Owner authority. Owner/Admin removal preserves the epoch and leaves rotation to the existing settings key-update entry. A `rotationRequired` hint never gates sending. Only a credential-authenticated whole-member removal response triggers automatic cleanup: match the original native account/device/credential, retain a terminal receipt, stop the workspace and drain its owners. The account coordinator then takes the exclusive identity lease before erasing native data. Renderer storage and cleanup share the exact account/workspace/genesis/signing-key namespace; replica/cursor/high-water state adds window scope, and pending inputs/locks/broadcasts share the identity instance across windows. A public retained locator handles cold-open removal without deleting another account or rejoined device. CLI content lives at `e2ee/<account-hash>/<workspace>/content/<genesis>/<signing-key>` (the 32-byte Ed25519 transport public key in hex) under the same identity lease as its owner. Close waits for identity verification and the terminal receipt before releasing custody; full deletion remains independent of parent close. CLI execution drains before deletion and keeps user project directories. Busy/interrupted deletion retries on the next relevant workspace open; ordinary network and individual-device failures retain data. See [the decision and limits](../notes/implemented/architecture/2026-10-28-e2ee-member-controls-and-local-removal.md). Removal and rotation are separate ledger commands ([independent removal](../notes/implemented/architecture/2026-10-27-e2ee-independent-member-removal.md)), and rotation runs only when a person asks for it ([manual rotation](../notes/implemented/architecture/2026-10-27-e2ee-mvp-manual-rotation.md)).

## Automatic personal-device request

After an engine switch, a workspace creator can retain the genesis pin while the new host reports `missing-binding`. The control page checks the signed history against the pin and any observed checkpoints, fetching more pages as needed. Only then does it offer the existing pairing flow. The pin stays in place and grants no device access.

Native hosts with automatic pairing start a current-workspace request when an unapproved device opens that workspace. A new computer shows the existing 128-bit pairing code (28 characters and a QR code); a new phone scans one instead, and shows its own only to carry it to its own browser. An existing same-account personal device opens the matching question by itself: a computer's request asks for that code, typed, pasted or scanned (a phone starts with its camera, a computer with typing), and a phone's request shows a code for the phone to scan instead, as the next paragraph describes. It says that the requester chose its device name itself, and signs only a request its host verified under a code, for the workspaces left ticked. A wrong code ends nothing. Closing the question does not answer it: the request stays on Home and behind a Device requests count in desktop and mobile chrome, and opening it there resumes the same request. It stays closed while that device renews its announcement. The dialog initially focuses its container, never the authorization button; another open dialog defers presentation. Recovery stays behind a quiet link of the waiting page. Approval does not bypass the existing reader, ledger or current-key installation.

Any personal device that opens the workspace can also let a phone in the other way round. It shows a one-time QR code, by itself when a phone asks or from **Add a phone**; the phone scans it inside Lody, on the page where it waits to join, and the person allows the phone on the device that shows the code. Scanning signs nothing. Closing the window drops the code, but a phone the person was already asked about keeps waiting. See [the decision and phone sequence](../notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#adding-a-phone-from-a-computer-2026-12-10).

The relay announcement is discovery only and never carries the code; the code moves only out of band, so the account pairing MACs keep their 128-bit authentication. See [the coordinator and limits](../../packages/e2ee-client/README.md#automatic-pairing-by-code). Deploy the private discovery relay before clients and update an approving app too. A running background desktop shows a deduplicated OS notification that says only whether a phone or a computer asks, and focuses only after its click. This path adds no APNs/FCM wakeup for suspended mobile apps.

When the verified ledger shows that this account still holds the same membership but its desktop device was revoked, [account pairing](../notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#desktop-host) prepares a new identity for that workspace. The current identity changes only after fresh approval and verified admission. A retry reuses the candidate and preserves the workspace ledger pin.

## Authorized device labels

The [member display directory decision](../notes/implemented/feature/2026-10-26-e2ee-member-profile-directory.md) keeps account/device labels separate from verified ledger authority.

Device names come from the workspace's encrypted [device notes](../../specs/e2ee/device-notes.md),
keyed by the ledger deviceId. The Spec owns the format, precedence and approval paths. The
Devices tab, change log and revoke confirmation show the note and its approval time beside
the device ID. Without a note, this device's own row uses what this host collects, a machine
row uses its name and OS from the workspace machine directory (matched by ledger machine ID),
and any other row shows its ledger type and ID. The account directory supplies only owner
names and avatars. Browser compatibility UA versions never establish a real OS version or
hardware model; native iPhone identifiers use an explicit known-model lookup.

Approval surfaces call `rememberE2eeDeviceApproval` with the label they showed. The writer
mounted with the workspace turns waiting approvals into notes once the verified ledger has
the device, and adds this device's own name once. The standalone console page has no open
workspace, so it shows IDs.

Clients and daemons still report a display profile to the hosted device projection for older
clients. It is not read as a device name. Failed or older endpoints preserve ledger reads and
original revoke behavior; an endpoint without the report mutation is logged once and not
retried until the profile or scope changes.

This component
coverage does not establish native hardware/plugin, installed app or deployed backend acceptance.
