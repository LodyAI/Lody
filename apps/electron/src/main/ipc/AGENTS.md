# Main IPC

`CLAUDE.md` symlinks here. Edit `AGENTS.md` only. Parent main-process rules apply.

## Renderer authority

All product service classes extend `ProductWindowIpcService`. Register one-way product
messages through `onProductWindowMessage`; both admit only a registered product
window's trusted main frame. Packaged file URLs match exact renderer paths,
ignoring path case only on Windows after Windows path normalization. The trusted
recovery page may invoke only
`app.requestRendererReload` and `app.reportRendererFatalError`; it has no other
product IPC authority. Public browser views and preview frames have no product
IPC authority. Launch requests carry only a launcher id and absolute target path;
main resolves built-ins and natively approved, main-stored custom commands. Never
accept command specifications from a launch or probe request.
Desktop Next adds projects only through a native folder dialog. Keep paths in
main and Rust. Bind each short-lived selection to the initiating document
and its authenticated UiClient connection and consume it once.
For ordinary remote Session control, expose only Stop and Steer to product
windows. Keep proofs and CLI credentials out of the renderer. The authenticated
daemon checks ownership and constructs the final [request](../../../../../.agents/docs/rpc-loro-streams-rpc.md#ordinary-session-control).
Default-application opening refuses types whose default handler runs them
(programs, installers, scripts with an interpreter launcher, shortcuts and URL
locators, Linux launchers; `.js` on Windows) and, outside Windows, untyped files
with an execute bit; every other file or ordinary folder opens at the
policy-checked real path. Refusals return `unsupported_file_type`, and the
renderer says why; Reveal and configured editors remain available. On macOS,
refuse bundle targets by their own name and documents inside ancestors with a
bundle suffix and an `Info.plist` marker; bundle-like repository names alone do
not block their documents.

## Personal-device approval

`E2eeIpc` keeps every `@IpcMethod()` with its input and sender/reader validation and
public failure projection, then delegates. Key delivery lives in
`services/e2ee-key-delivery.mts`; local-agent and remote-machine pairing orchestration
lives in `services/e2ee-agent-pairing-service.mts`. Those modules receive the validated
reader id and must not become renderer-facing.

Confirm and persist the signed admission through the verified ledger feed, using
inline originals or a ledger-only refresh, before publishing its invitation. Key distribution belongs to the existing account/workspace-bound main
owner and must not block the approval response. Register that delivery before the
publication await so reset or sign-out can stop it; a late publication result must
never recreate a stopped task. Invitation publication is not key receipt or content
readiness.

Capture a personal approval's account generation before its first await and its
original native owner on first access. Reset invalidates matching in-flight
approvals even without a delivery slot. Check that operation and owner while
registering delivery under the account lock; same-account re-login cannot revive
it. Retire the operation ticket on settlement without gating other workspaces.
Control-only senders receive a missing current key before distributing; failed
key delivery retains the approved admission and its bounded retry owner. Delivery
slots retain their login generation; starts, retries and result settlement cannot
borrow a later same-account login.

A window's open also starts `services/e2ee-open-key-round.mts`: one delayed, quiet
background round per account and workspace on the shared schedule. It refreshes the
verified ledger to the relay's tip before it sends, starts deliveries only to active
devices whose mailbox slot still needs the current key, and never signs a ledger record.
It takes no main-owned reader, so closing the last window, sign-out and quit abort it.

## E2EE access loss

Only parsed HTTP 560 codes `e2ee_member_removed`/`e2ee_device_revoked` from explicitly
credential-bound endpoints (content-grant action: also HTTP 200), or a fully verified
ledger view that no longer contains this device or membership, may produce
`E2eeMemberRemovedError`/`E2eeDeviceRevokedError`.
JWT, transport, parsing and unrelated endpoint failures never authorize cleanup,
even with matching codes or types. The account boundary projects typed results,
including causes, to their exact codes with the `accessLoss` marker.
Revocation uses the device-bound removal receipt and cleanup, records its reason,
and remains terminal until re-pairing replaces the key. Failed local operations,
including dispatch, confirm loss through this device's credential.
Dispatch still requires its calling reader. Temporary status hosts drain outside
the account lock on every exit, including failed identity rechecks, unless another
reader owns them.
[Decision](../../../../../.agents/notes/implemented/architecture/2026-10-30-e2ee-desktop-device-revocation.md).

Dispatch checks the credential beside local preparation with a 50 ms waiter
budget for an unknown verdict. Latch an exact loss before its native cleanup:
slow cleanup cannot turn known loss into uncertainty or replace its exact code
with a local error. Return exact refusal without awaiting cleanup or an admitted
native read. The original native owner synchronously fences its binding, including
reset, and retains raw cleanup outside the account lock. Only verified terminal
erase releases that fence; a five-second diagnostic deadline or failed cleanup
never proves drain. Exact loss
discards the frame and records the receipt; unknown-verdict timeout or an
unclassified failure leaves the local result unchanged. The bounded network
request continues and records exact late loss, including the reader hint. Never
retry the check or replace a refusal with a fallback. Before returning a frame,
recheck the originating account generation, owner, reader incarnation and credential
binding; lifecycle cancellation always refuses the old frame.
A failed dispatch captured without a reader never returns a frame and awaits its
retained credential's existing bounded network request outside the account lock.
This diagnoses loss instead of substituting an unknown-verdict timeout; JWT or
transport uncertainty retains the original refusal. Live-reader sends keep the
50 ms budget. No second request or retry is added.
A sender without a reader is refused with the identity's recorded removal reason as
its exact public code. Without a receipt, and on account mismatch, the refusal stays
the untagged `e2ee_not_open`, which the boundary publishes only as the sanitized
`e2ee_host_operation_failed`. After recording a loss, main sends reader windows the
reason-free `e2ee.accessLost` hint; the renderer's own refresh learns the exact code.
[Rationale](../../../../../.agents/notes/implemented/architecture/2026-10-30-e2ee-desktop-device-revocation.md#live-reader-cut).

## Native Workspace Meta in encrypted workspaces

Behind `LODY_NATIVE_E2EE=1`, native IPC admits a request only while the sending
window holds that workspace's E2EE reader lease for the signed-in account; the
first admitted request attaches the namespace. Every Session document request is
checked with the shared `@lody/shared/session-visibility` rules, whose inputs come
from native Meta and the host's verified ledger and sharing view; never copy the rules
here. Reads need a visible Session and writes an editable one; a Preview comment
document follows its Session. Machine ownership is the verified owner membership,
never a Meta field. Renderers commit raw Loro updates only to replica documents
(Schedule, Preview comment, Prompt Shortcut); a Session is written only through checked patches.
Every request runs under the workspace's access fence: a view is registered only if
access survived its establishment, and replies started before a loss are discarded.
Native Roost sessions (`historyBackend === 'roost'`) follow the same session read/write
admission (`upgradeRequired` throws `e2ee_upgrade_required` before read-only checks),
derive `expectedUserId` in main, distinguish unpulled cloud Meta
(`native_roost_meta_unpulled`) from confirmed non-Roost or deleted rows
(`native_roost_session_mismatch`), enforce the workspace and sender fences with a
per-window `roost` view bucket (limit 64) and bounded handle LRU (128), push
`{ observationId, invalidated: true }` on invalidation, tear down cached handles and
clients on access loss, and keep account-scoped `0o600` desktop Ed25519 author seeds
in main.
Design: [encrypted workspaces](../../../../../.agents/docs/native-workspace-meta.md#encrypted-workspaces).
