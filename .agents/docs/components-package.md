# `@lody/components`: why the shared-UI rules read the way they do

Scope: `packages/components`. The binding rules live in
[that package's AGENTS.md](../../packages/components/AGENTS.md) and its child scopes;
this page keeps the reasoning that would otherwise crowd them out.

Native and opted-in browser notifications use the authenticated host operations
in `lib/push-notifications.ts`, selecting OneSignal unless the hosted configuration
explicitly enables direct delivery; local Electron notifications remain host-owned.
The [direct push client decision](../notes/implemented/architecture/2026-10-16-direct-push-client.md)
explains registration ownership, logout fencing and the provider boundary.

Workspace durable synchronization is composed by `providers/workspace-streams-transport.ts`.
Its [content boundary](../../specs/workspace-streams-content.md) keeps ordinary SDK bytes
and persistence intact while exposing protection and snapshot handling to future callers.
The protected seam is not a product E2EE entry point or a persisted-mode resolver.
The owning transport suite also composes merged P07 signature/AEAD and P08 current
ledger replay through the published Repo interfaces, using a synthetic
native test signer. It checks v0 batches, compressed snapshots, safe error reasons
and durable state/cursor retention. This [P10 preparation](../notes/implemented/testing/2026-10-11-e2ee-sdk-preparation.md)
does not supply historical-author authorization, a production signer, host snapshot
admission or client recovery from an unusable remote snapshot.

Prompt Shortcuts use their own Repo. Ordinary workspaces retain legacy dual-read
and the `lody` bucket. Encrypted workspaces use only workspace-prefixed shortcut
rooms, the verified content token and dedicated encrypted bucket, and room-bound
AAD for updates and snapshots. Guest or missing ledger role permits reads only;
local save/delete and background publication also enforce this role. Their
IndexedDB name includes account, workspace, genesis, signing key and window.
Credential-confirmed removal/revocation closes that exact shortcut writer before
deleting its database; ordinary cache clearing still preserves shortcut data.
The settings GitHub scope picker uses the GitHub admission wrapper, including
verified encrypted member roles; guests cannot access that integration.
Shortcut analytics contains only scope enums and structural counts.

## Cloud room recovery

The dual-plane renderer enumerates every `cloud` binding, including rooms whose
readiness comes from cloud. `cloud-room-recovery.ts` selects room-local repairs
when errors exist: even an SDK reconnect with `resetBackoff: false` revives every
failed adapter session, bypassing a backed-off room's deadline. Each continuously
errored `kind:id` waits 30s, 60s, 120s, 240s, then at most five minutes between
attempts. Leaving error or losing the room clears its record. Disconnected and
newly failing rooms remain eligible independently; untouched sweep leftovers
retain eligibility. Batch width and total sweep time stay bounded.

The existing Effect-based reconnect loop waits until the earliest room deadline
when all problem rooms are backing off. Status updates can shorten that wait for
a new problem; visibility, online and token edges force immediate recovery while
preserving retry history. Periodic reconnects in both cloud-only and dual-plane
runtimes pass `resetBackoff: false`. The workspace runtime retains raw SDK rejoin
promises after waiter timeouts and joins them before Repo destruction. This fix
keeps the published Promise Repo boundary described in the
[Effect selection guide](cli-effect-ts.md#small-migrations-during-feature-and-fix-work);
it changes retry selection rather than migrating the Repo owner.

## Encrypted-workspace feature availability

`workspaceSupports` owns ordinary-channel capability verdicts. UI reads the existing admission-mode
atom through `useWorkspaceFeature` and gets localized reasons from
`useWorkspaceFeatureReason`; operations still check their explicit content/runtime.
Protected remote execution requires the host's real dispatch pair; feature reads
additionally require its feature pair (`protectedRpcAvailable`). This is not a blanket UI grant:
ordinary RPC/provider writes remain unavailable. Supported calls use the existing
signed request/response bridge, dedicated RPC grants and final receiving-machine
execution checks. A missing optional host port keeps protected dispatch unavailable.
Unsupported composer and conversation actions and remote-machine controls
explain the restriction before users begin editing or transfer. Presence
uses a neutral status-slot message; Code Collab reports unavailable rather than
waiting for an intentionally disabled index. Schedules use the protected Repo, including
the workspace Registry, and retain ordinary machine/readiness validation. Confirmed local desktop file preview
and prepared local file receipts keep their IPC paths. Same-computer local-project directory control (browse, create and prepare-add) also keeps its Electron `localProjects.control` path; other machines stay on the encrypted write lane. [Decision](../notes/implemented/bug-fix/2026-12-10-e2ee-local-project-control-latency.md). Encrypted attachments use per-file keys inside protected conversation content and opaque relay parts; preparation failures preserve the draft. The Loro pending queue prepares new images and files through that protected path and verifies their manifests before history writes. Direct ordinary uploads require an account/workspace-bound mode proof before any source bytes leave the client; unknown-mode admission waits before consuming the composer draft. The [attachment decision](../notes/implemented/architecture/2026-10-28-encrypted-attachments.md) explains historical reads, local backfill receipts and cloud authorization. Local failure cannot enable an unprotected upload. See the
[availability decision](../notes/implemented/bug-fix/2026-10-27-e2ee-feature-availability.md).

Legacy cloud machine/project visibility, inbox and content-bearing usage queries require
an explicit ordinary or legacy descriptor from `workspaceContentModeAtom`, bound
to the current account, workspace ID and routed slug. Unknown mode, including
`descriptor: null` on a provisional runtime, keeps those catalogs pending. No
query starts another describe or mode cache; runtime admission publishes the one
verdict, including after recovery. `useLegacyWorkspaceQuery`,
`useLegacyWorkspaceMutation` and `useLegacyWorkspaceAction` own these reads and
writes. Imperative writes recheck the live atoms at invocation and bind retained
callbacks to their original account and workspace; the GitHub token adapter also
checks after responses and before an auth retry. `pnpm check:legacy-cloud-access`
rejects direct legacy API references, including newly added operations in the
protected protocol families. Its `--inventory` output lists every client entry
and the exact non-React/control exceptions with their safety basis. Numeric usage timelines,
calendar and day details use the separately authorized accounting API in encrypted
workspaces; GitHub runtime admission does not gate that accounting scope.

Prompt Shortcuts waits before opening a cloud store/sync lifetime; its local store
needs no cloud admission. Retiring the mode immediately hides the old instance,
and its existing identity checks stop late initialization and pending sync calls.
The onboarding Projects step keeps unknown remote catalogs pending and local projects
and Back available. GitHub repository metadata and personal authorization use the narrow
`useGithubWorkspaceQuery`/mutation/action wrappers. Encrypted runtimes publish their
host-verified ledger role through the existing status subscription: owner/admin may manage
repositories, member may list/use them, and guest cannot access the integration. Retained
mutations and token requests recheck account, route, workspace and live role. Hosted PR
caches and legacy repository identity repair still require ordinary admission.
Local runtime opening, reading and composer input remain available while verification
runs. Encrypted workspaces keep the legacy content queries off, including paired desktops. Visibility retains only the
existing local owner projection; absent legacy access rows never grant another
member's machine. Account/control, billing and encrypted publication APIs retain
their own supported paths. Ordinary query failures still reach their owning error
boundary. Devices without an admitted encrypted runtime open the workspace control
route for pairing; paired runtimes retain the chat route.

Portable personal hosts expose requester-only pairing without desktop endorsement
methods. The control route shows desktop approval guidance for their typed missing
identity/approval outcomes, while public ledger verification remains available.
Only a successful host read-open offers the workspace entry; entering it rechecks
content readiness in RuntimeProvider. Control reads capture account and reader
labels, fence preallocated cold opens and retain incomplete closes across route
changes. Unknown-genesis cold readers block only the same account/workspace until
their actual close finishes; independent workspaces remain usable.
Runtime close cancels auth, joins attach/reconnect work, then destroys Repo.
Recoverable renderer close failures retry only unfinished stages through the retained
owner; retired runtimes stay fenced. A failed terminal Repo destroy is not retryable
when the SDK only exposes a destroyed flag and a subsequent no-op, rather than a
confirmed drain receipt. See the [close recovery decision](../notes/implemented/bug-fix/2026-11-03-workspace-close-retry.md).
Retirement joins native acquisition and confirmed close, never the subsequent
public describe/history refresh. Portable hosts close a preallocated label before
and after settlement; Electron's readers are an unlabeled count per window and
workspace, so a settled Electron acquisition is closed once. A second close would
release the other reader of that window, such as RuntimeProvider's content reader
or the control page that replaced it. A closed reader can reopen while an obsolete
public request remains pending; disposed results cannot ingest records, publish
a view or update observed checkpoints.

The onboarding tour uses the real session composer. Scheduled-message draft atoms
keep their identity while React reattaches subscriptions, and across simultaneous
observers in separate Jotai stores. The last release evicts only after a microtask
confirms there was no reattachment. Durable draft text remains in its existing
storage; the transient saving flag expires with its last observer.

Schedule mutations share the runtime's mode-admission gate before acquiring a
write store and recheck retirement before invoking the domain write. Provisional
local reading/input remains available; accepting a plan cannot clear its draft
into an ordinary namespace that an encrypted verdict would retire. The remote
machine owns timing and its durable occurrence ledger. An authorization-blocked
message displays the owner's review/save action instead of promising delivery;
the original signed-definition and actual-start checks remain in the CLI.

## Startup frame and handoff

The [startup intent](../../specs/app-startup-landing.md) keeps destination selection
and workspace readiness separate. Static BootShell and real `WorkspaceCard` share
`lib/workspace-frame.ts`'s document-safe `WORKSPACE_FRAME_CSS`: a 4px shell rim and
14px concentric radius, with the real card's values mapped to UI StyleX tokens. The
card has no border; page content reaches the frame edge, so separation comes from a
tight two-layer drop shadow on the shell ground plus a rim light over the card's
outermost pixels. The rim is an `::after` overlay — inset shadows on the card itself
would paint under the content that fills it — and follows the same overhead light as
the rest of the material: stronger on the top edge, weaker on the sides, all alphas so
custom themes need no per-theme values. Plain and mobile boot layouts suppress both
shadow and rim (`--lody-frame-rim: 0`) since the card fills the window there.
On macOS, frame-aware top rows compensate for the 4px origin so their controls retain
the native traffic lights' y=23 centreline.
`DocumentStyle` renders mutable React style elements and retires the inline
first-paint sheet in a layout effect after its replacement commits. A hoisted
`style href` ignores later content changes, so it must not own these live styles.
Before paint, the boot script records plain/workspace layout, stored width,
theme and mobile/compact state. A collapsed sidebar still leaves workspace-card
geometry; it does not imply plain layout.

Inside `RootOutlet`'s error boundary, `BootShellBoundary` reads live route, sidebar
and viewport state, plus router `state.isLoading || state.status === 'pending'`
as the provider's `pending` input. Both conditions matter: `isLoading` can become
false before the pending match renders.
`BootShellProvider` keeps one dormant visual frame mounted;
committed `BootShell` gates register path/status in layout effects. The latest
committed owner wins, and cleanup removes only that owner's ID. Suspense can clean
up outgoing layout effects before the destination is ready, so with no owners the
provider retains the last committed presentation while `pending` is true. Once no
owners remain and `pending` is false, it releases the frame and clears that memory;
later ordinary session navigation cannot revive the fullscreen boot overlay. `BootNavigate`
hints destination geometry before navigation completes. Login's `BrowserRedirect`
uses BootShell during asynchronous handoff; Electron completion uses the boot variant.

The router's optional `StartupAssets` lets a host recover required imports
during the first workspace open. The runtime provider reports only an import
rejection when the module is consumed. Layout code reports from a committed
consumer. Each owner cancels its request on retirement. The first ready layout
closes recovery for that document. BootShell still owns only presentation.

Presentation proceeds from static shell through React gates, redirect hints and
`PreloadedMainLayout`'s lazy fallback to the actual card. Content readiness keeps
its existing `LoadingPlaceholder`, using the same mark. No workspace UI or provider
mounts merely to draw boot presentation, and unresolved scope still fails closed.
Release after owners are gone and navigation has settled immediately makes the
frame inert and `aria-hidden` and removes live status; its 160ms fade and 320ms
geometry transitions are decorative.
Reduced motion disables animation. No timer or animation event decides readiness.
The outer error boundary unmounts the coordinator on failure, and
`BlockingWaitPlaceholder` recovery replaces its gate with immediately usable controls.

The [handoff decision](../notes/implemented/feature/2026-10-19-boot-shell-layout-handoff.md)
explains the retained DOM and owner-protocol trade-off, partially revising the
[first-paint note](../notes/implemented/feature/2026-09-26-boot-shell-first-paint.md)'s
overlay decision without changing startup guarantees. The
[thin-frame correction](../notes/implemented/bug-fix/2026-10-23-thin-workspace-frame.md)
owns the current geometry and traffic-light alignment.

## Crash surfaces

Recovery and diagnostic contracts, including callers outside `lib/`, are owned by
[the helper rules](../../packages/components/src/lib/AGENTS.md#crash-recovery-and-diagnostics).

A crash the user cannot read or copy is a crash we never hear about, which is why the
`ErrorBoundary` fallback shows the real error text and offers a one-click copy of the
full report on every build rather than only in development.

Automatic boundary diagnostics use the existing fixed error categories in every scope.
The mounted boundary owns one report through re-renders and failed retries; a healthy
commit permits the next independent failure. There is no companion
`app/error_boundary_triggered` analytics event. Use `$exception` with
`source=errorBoundary` for the product failure count, deduplicated by event UUID
across transport retries. Older dashboard queries for the retired event need to
move to that signal; raw error text, custom names/codes and message hashes stay out
of automatic diagnostics. User-initiated support copies retain their full details.

Crash screens wait for explicit user recovery; `resetKeys` cannot clear an error.
Authenticated cloud queries retry opaque server failures before reaching a boundary,
with a shared, finite budget. Pending retries return loading rather than stale access
rows. Structured application failures and exhausted retries still throw; the runtime
provider has its own page boundary because it sits above the Outlet boundary. See the
[query adapter](../../packages/components/src/hooks/README.md#cloud-query-recovery).

Both cache-recovery levels defer their asynchronous deletes to the next boot because
`deleteDatabase()` blocks while the runtime still holds a connection; synchronous
storage is cleared first so the boot flag is never written over a half-cleared state.
The IndexedDB pass targets known rebuildable cache names and replica/cursor
families. Unknown stores survive, including custody, installation receipts and
unresolved originals; late caller-supplied names use the same policy. Full reset
retains its explicit destructive semantics. The localStorage sweep is an explicit DELETE list rather than a keep-allowlist so that
the failure mode of forgetting a key is a surviving cache entry, not a wiped user
preference.

The report carries the tail of `lib/session-render-trace.ts` because a React #185
(nested update limit) report names the fiber where the limit tripped, not the loop that
drove it. The trace is diagnostics only, and its surface mount/unmount lines are written
from a layout effect because passive effects may never flush inside a crashing cascade.

`maybeClearLodyCacheOnBoot` is shared by `AppInitializer` and `RuntimeProvider` so a
user wedged before any workspace still gets the wipe, and so the repo IndexedDB is never
opened before the pending clear has run.

`stuck-connection-banner.tsx` is observational because a slow first sync is not a
failure: after 45s of continuous `loading` the banner reports once
(`workspace/boot_wait_stuck`, gate `control_connection_loading`) and offers the recovery
page below, while the connection attempt completes exactly as it would without it. A cache
clear alone was not enough there: it keeps the sign-in credential, which a reinstall
replaces.

No screen may leave a user with reinstalling as the only way out. Every route wait
(`routes/index.tsx`, `$workspaceName.tsx`, `$workspaceName/_auth.tsx`) renders
`blocking-wait-placeholder.tsx` with a `gate` naming what it waits for. It stays a
spinner until the wait fails or lasts 30s, then becomes a recovery page:

1. reload;
2. clear the local cache;
3. copy diagnostics: gate, scope blocker, idle gap before launch, last clear;
4. clear all local data and sign out.

Route failures go through `RouteMessage` with a `gate`. It always offers a retry
(reload when the caller has none, since the mobile app cannot refresh) and the same
recovery page. `gate: null` marks a message that is not a failure, such as a plan limit.

The two scope blockers nothing retries within a page load, `runtime_init_failed` and
`doc_meta_scan_failed`, show the recovery page at once instead of after 30s. The page
says local data may be damaged only for a storage error: a scan failure, or a runtime
that failed with an IndexedDB or `RepoStorageError` name. Nothing clears
automatically: the repo replica can hold edits that never synced, and a failure that
looks terminal can be transient, so every deletion is the person's choice.

A session check that keeps failing (offline, a 5xx, a timeout) is deliberately not
treated as a sign-out, so a wait can be stuck on the server rather than on local
data. `lib/boot-request-failures.ts` keeps the latest failing session, workspace-list,
active-workspace or switch request; while one is failing, the recovery page names it
(network, server with its HTTP status, rate limit, rejected sign-in) and says the
device is not the problem.

Clears take effect at the next boot:

- **Restarting into a clear.** Clearing the cache reloads the one window, as Settings
  always has. Relaunching the desktop stops the embedded CLI and its running agents,
  so it is used only to retry a clear that left databases behind earlier the same
  day, because the storage backend that failed lives on in this process. The relaunch
  goes through the same one-shot request as `lody app reset-cache`. A quit answered
  Stay arms nothing and withdraws the request.
- **Verifying a clear.** The boot clear re-enumerates databases and writes
  `lody:lastLocalClear`. A clear is never re-run on its own: a re-run deletes
  everything again, which after a hard reset would sign the person out a second time.
  Within a day of a clear that left databases behind, the recovery page says so.
- **Hard reset.** It prefers the host: the desktop relaunches into the native wipe, and
  a mobile shell implements `window.__LODY_NATIVE_RESET__`. Only those delete at the
  file level, which is what reinstalling did.

A spent workspace-list retry burst retries again on `online`, on return to the
foreground and every 30s while the page is visible. [Decision](../notes/implemented/bug-fix/2026-10-13-workspace-open-recovery.md).

## Published Roost history

A remote Roost session (both plaintext and encrypted) reads and writes directly
through the browser `RoostHistoryReplica` (`roost-history-replica.ts`) synced
over workspace Loro Streams (`{workspaceId}:sh:{sessionId}`, using
`@loro-dev/streams-crdt/effect` `makeDurableStream` in `explicit` mode with
`tail-join` and `allowMissingStream: true`). Plaintext workspaces use bucket
`lody`; encrypted workspaces use bucket `lody-ec` with `LSCE v2`
(`roost-update`, update batches only — never snapshots) provided by
`desktop-e2ee-content.ts` (`resolveRoost`), fail closed if the bucket is absent
or `'lody'`, and store local state in an incarnation-isolated IndexedDB
(`lody-roost-replica-v2:<instance>`) that `removeEncryptedWorkspaceLocalData`
erases after `replica.close()` drains open connections. Guests and non-writable
roles are enforced read-only before local commits (`canWrite`). Remote sessions
never fall back to machine RPC reads, writes, or subscriptions. A Streams access
refusal (HTTP 401/403/410) ends that read/write route. The plaintext replica
purges the refused stream. The encrypted replica retains the stream and any
pending local writes. Verified workspace access loss triggers encrypted local
data erasure.

Direct browser writes (`acceptUserTurn`, `respondPermission`, and `replaceTurn`
via sealed `acceptState`) commit into the IndexedDB Roost replica and upload
through the single Web Locks–elected leader tab, while follower tabs delegate
older-page fetches, full backfills, and upload-ack waits over `BroadcastChannel`.
On-demand backward paging and automatic same-turn sequence-gap backfill use
`readBackwardMessages` without fetching unrelated older prefixes.

Electron desktop composes `createRoostSessionDataFactoryForMachine` to switch
between local IPC (`local`, backed by `roost-history-cache.ts` and live
checkpoint subscriptions) and the browser Streams replica (`cloud`) as the
machine plane changes, expiring cursors across plane switches. Encrypted
workspaces always use the `cloud` plane through the same unified factory.

## Locally accepted messages

Child-tab draft promotion uses the same first-message acceptance unit as other
new conversations. `handleSendDraft` in `sessions/session-detail.tsx` commits the
metadata and first turn together through `startSession`, then promotes the tab.
This order prevents a visible promoted tab without its locally durable message;
a ref flushed after mount would reverse that boundary. The input draft cache
carries preserved composer text across promotion, while `requestSessionDispatch`
accelerates the already durable pointer. Binding draft and close rules remain in
[the product-surface instructions](../../packages/components/src/components/AGENTS.md#entry-points-drafts-and-layout).

`createWorkspaceAcceptedInputs` owns ready Roost input for browser and native
hosts through their existing document and RPC ports. `createWorkspacePendingSends`
adds the browser's held-attachment projection over that same coordinator. Hosts
can supply device-local attachment admission and guide-outcome presentation;
the shared coordinator retains input identity, acceptance lookup and delivery.
`createSessionOperationScope` owns cancellable work independently of the browser's
session-store cache; `createSessionSendResources` adds the existing cache borrows.

Loro ready messages commit to the live local history document. A ready Roost
input instead appears from the workspace's immutable input projection and saves
to account/workspace-scoped IndexedDB without waiting for owner RPC. Its write
transactions request strict durability because the pending record can hold the
only copy until the owner accepts the input. Normal rows reuse `UserChatBubble`,
including ready media and mention spans, with the ordinary pending delivery
circle and no separate acceptance badge. The circle remains
through local saving and unconfirmed owner work. A positive active owner receipt
publishes the existing delivery overlay; both the local row and authoritative row
use it, so history handoff cannot flash back to sending. A persisted `confirmed`
source state alone is not a receipt. First paint precedes the storage transaction
and does not prove crash durability.

Background persistence is independent of displaying that input, but owner handoff
waits for source save, the session lease and the persisted unknown-outcome marker.
Ready local inputs are individual `SessionChatStreamView.localUserMessages` engine
rows, keyed by their immutable turn IDs. Send anchoring can resolve before owner
history; a matching directory placeholder retains the local body, then hydrated
formal history replaces it once under the same key. Cleanup requires the hydrated
body, not just index membership. Unprepared attachments remain in `trailingContent`.
Local rows never enter authoritative history, outline, export or history selection
leases. Native text copy can still retain their mounted UI without fabricating a
history body. Local ordinary input displays truthful sending activity while its
outcome is unresolved and error-free; actual presence and formal pre-start take
priority. Startup/Stop derivation still requires the existing formal evidence. The
[current send comparison](../notes/implemented/architecture/2026-10-13-backend-independent-send-acceptance.md#current-lororoost-send-comparison-2026-10-15)
records the original integration gap, controlled ordering probes and repair limits.

The metadata circle is separate from the loading spinner beside the bubble.
Ready Roost input uses the same 500 ms loading delay as the ordinary Loro row,
with the same narrow-column visibility threshold. Its delay follows unresolved
owner confirmation, rather than synchronization of the Loro control document.
An input error stops the spinner; retry starts a new delay, and a real delivery
receipt removes it immediately.

Creating a Roost conversation commits routing metadata before admission, without
opening its history store on that path. Background delivery persists the trusted
`humanInputReceipts` control record before accepting owner history; Loro writes
and control queues preserve the same provenance-before-activation ordering.
Receipt lookup stays read-only.

Encrypted Roost syncs directly through the protected `lody-ec` Streams replica
rather than encrypted history RPC (`e2eeRoostHistory` and `session/history-read`
/ `session/history-write` are removed), gated on `e2eeRoostStreams` v1 so clients
never strand turns against pre-Streams daemons. Attachment preparation completes before
the device signs the input (`entry.e2eeIntent`), and the durable input record
retains this signature across retries. Both the Roost replica DB
(`lody-roost-replica-v2:<instance>`) and local cache belong to the account,
workspace, genesis, and device; authenticated access loss records cleanup before
disposal, closes open replicas, deletes them, and retries on the next open.

Ordinary Roost sends negotiate `sessionInputDispatch` v1 and use one
`accept_input_and_dispatch` owner request. The native writer queue commits trusted
human provenance and immutable history, checks current status/metadata, and publishes
activation before replying; the host wakes its existing history dispatcher without
awaiting execution. The sender neither rereads history nor sends a second dispatch
RPC. Recovery queries remain read-only and retry the same combined operation for
activation, without recreating removed input. Older owners refuse admission before
draft consumption. Guide application and its no-replay fence remain separate.

New input uses ordinary history-write normalization before storage validation,
including ready file/image records with `text: undefined`. Persisted records still
decode strictly, and same-ID content conflicts still fail. After attachment
preparation hands input to the durable owner, retry targets that owner even while
the memory queue awaits it; preparation-only failures still retry preparation.

The workspace owns restoration, session Web Locks and input reconciliation.
History operations resolve the fixed owner's current local/cloud plane, including
after a late local identity probe; cached stores do not freeze that transport.
Unknown history outcomes query or repeat the same immutable accept operation;
execution delivery follows only its owner receipt. The projection stays until
the authoritative view contains the same ID. Control queues keep the Loro writer
and wait behind earlier input under the same lease. Unprepared attachments remain
in the existing memory queue. Cache recovery preserves saved input; full reset
may delete it. See the [owning decision](../notes/implemented/architecture/2026-10-13-backend-independent-send-acceptance.md).

An unresolved input holds every later input of its conversation, in every window,
because they share storage and the session lease. The client log records this
without input content: `session_input.stalled` (input ID, state, failed stage,
error, count waiting behind it; once per distinct state), `session_input.slow`
(a lease or owner step still unsettled after 15 s, not interrupted) and
`session_input.resolved` when an earlier stall is confirmed.

## File preview versus Code Collab

File routing, cache, and caller contracts live in
[the helper rules](../../packages/components/src/lib/AGENTS.md#file-preview-and-code-collab).
[File identity background](components-file-paths.md) explains path provenance,
cache aliases, and the existing inspection gaps.

File Preview v3 uses a plain read without activating Code Collab. The machine
can open an unindexed file. The [session viewer](sessions-file-surfaces.md)
can request paid download ranges for a supported binary file that exceeds the
single-response budget. Same-machine Electron uses local resources directly.

Preview reads a wider path set than `save-text` writes, which stay inside the session
workspace. Without forcing `external: true` results readonly the editor would show a Save
button for a file the machine will refuse, and the user would lose the edit at save time.

## Theming and fields

Reusable visual primitives and semantic design tokens are owned by
[`@lody/ui`](../../packages/ui/README.md). `@lody/components` composes those
primitives into product surfaces and may add layout or interaction constraints,
while the primitive's props remain the owner of its visual variant, size, tone,
and shape.

For appearance-only migrations, keep each product component's visual rules in a
module-level `stylex.create` definition and name styles by their semantic role.
Reuse existing area surfaces and product tokens where they match; retain exact
CSS variables and dimensions when no equivalent token exists. Keep runtime
geometry and styles owned by external rendering engines at their existing dynamic
boundary. Configure shared primitives through their documented props when those
props reproduce the existing appearance. The [progressive StyleX migration note](../notes/implemented/simplification/2026-10-04-complex-surfaces-stylex.md) records the retained legacy overrides and
current application of these rules.

Lody Light's neutral surfaces, text, gray ramp and shadow ink use zero saturation
at their existing lightness; the blue primary and links remain semantic accents. Their
sources are the bundled VS Code theme, `@lody/ui`'s light palette and the Tailwind
fallbacks. `boot-shell.ts` mirrors the sidebar, edge and status colors before the
renderer starts. Keep those sources aligned when changing this palette. The
[neutral gray decision](../notes/implemented/bug-fix/2026-10-17-neutral-light-grays.md)
records the color correction and its verification limits.

The [sidebar tree background](components-sidebar-session-tree.md) explains row
geometry and opener navigation. The
[folded-group status decision](../notes/implemented/feature/2026-09-26-sidebar-folded-group-status.md)
explains why a folded header uses one activity mark instead of counts.

Settings' `CompactRow` keeps its label and helper in separate text nodes. Its
optional `labelId` and `helperId` let a caller associate a control with those
nodes through `aria-labelledby` and `aria-describedby`; visual adjacency alone
does not name a control. The Preferences switches use this association with the
existing translated copy. See the
[decision and browser regression](../notes/implemented/bug-fix/2026-10-01-preferences-switch-names.md).

Machine-list filters compose `Menu.Content width="compact"` and
`Menu.CheckboxItem indicatorSide="end"`. The trigger names this two-option menu,
so the popup contains only the independent filters. The shared checkable row
keeps keyboard and multi-select behavior; its existing start-aligned indicator
remains the default for other menus.

`--input` is the theme's raw `input.background` and doubles as a muted chip/composer
slab, so in a light theme it can sit below the page color and read as a disabled field.
`--input-field` is derived in `lib/vscode-theme/vscode-theme-css.ts` as the lighter of
the field and page colors, which keeps a dark theme's raised fill and lifts a light
theme's field onto the page. Keeping gray exclusively for `disabled:bg-muted` is what
makes disabled state legible at all.

## Text selection

Every host (Electron, browser and the native mobile shells) renders text as
unselectable by default, so dragging or double-clicking across navigation,
toolbars, menus, tabs and titles never paints a highlight. The base rule in
`src/style/index.css` re-enables selection inside text fields, editable
`contenteditable` regions and any subtree marked `data-text-selectable`.
Buttons and `[role='button']` elements inside a marked subtree stay
unselectable so a drag across prose does not pick up control labels.

The marker belongs on the container whose text a reader copies. Current owners:
conversation message bodies and attachments (`ai-gui/view.tsx`, including notice
detail), every `MarkdownRenderer` (so PR descriptions, review comments, skills
and changelogs inherit it), `@lody/ui` Dialog and AlertDialog panels (and so the
desktop Settings modal), the Pierre diff host, file viewers (Shiki source, paged
text, rendered Markdown, DOCX, document capture), `StatusPage` descriptions and
code blocks, and the Usage and Billing settings views. Session and page titles,
the sidebar, chips and popovers are deliberately not marked.

A `select-text` utility or StyleX `userSelect: 'text'` only reaches the element
it is on: its descendants still match the base rule, so use the attribute for
any subtree. Spreadsheet viewers (CSV, XLSX) keep their own cell selection and
copy, and toasts stay unmarked because their swipe-to-dismiss gesture competes
with a text drag. Monaco, xterm and the PDF.js text layer manage selection
themselves. The Pierre diff renders in a shadow root that the base selector
cannot reach, so its content follows the marked host.

On native mobile shells, the same marked subtrees also restore the long-press
callout, except on links ([iOS link preview note](../notes/implemented/bug-fix/2026-10-14-ios-link-preview-sticky-open.md)).

## Emoji picker dataset

`frimousse` fetches its dataset from a public CDN by default, which leaves the picker
spinning forever in an offline desktop or mobile app. The bundled dataset is a URL
contract rather than an import: the library builds `${emojibaseUrl}/${locale}/…` paths at
runtime, so a hashed `?url` asset cannot satisfy it and a host that forgets the Vite
plugin ships an empty picker. Anchoring on `document.baseURI` fails for the same class of
reason — the router uses browser history, so a deep route resolves the dataset path
against the route and the dev server answers with the SPA fallback HTML.

## Provider quota overview

Settings puts a stable read-only remaining-quota summary and a persistent named Provider action menu in the row, without a quota-details interstitial repeating visible data. See the [provider quota overview draft](../../specs/provider-quota-overview.md).

## Direct folder project creation

The Project editor uses the shared directory browser to prepare local folders
without writing catalog rows. Its draft keeps the canonical path and daemon
inspection; saving revalidates those selections, registers missing directories,
and then persists the complete Project. The `projectFolderSelection` capability
keeps older daemons on the existing-source path. GitHub-backed directories retain
portable repository-member semantics.

A local project's display name is its row's `name`. `LocalProjectNameField` edits it in
desktop and mobile Web settings; emptying the field restores the folder name.

Machine-local registrations carry optional `standaloneVisible` (legacy default:
true). Lists use the standalone projection; member sources, repository-copy
selection and session access use all accessible registrations. Explicit Add
promotes the same identity. Settings deletion directly submits the existing durable
command without a confirmation surface. The daemon retains registrations needed by
Project members or existing group runs and disables standalone display; otherwise
it runs normal deletion. Dependency checks stay internal. Cleanup-result notifications
remain available for earlier commands that explicitly requested cleanup. Behavior and scope:
[Spec](../../specs/multi-repo-projects.md#direct-folder-selection-and-standalone-visibility).

## Streams WebSocket rollout

Foreground workspace runtimes default to HTTP. An explicit
`streamsWebSocketEnabled` overrides `VITE_LORO_STREAMS_WS_ENABLED`; the environment
opts in only with `true` or `1`. Durable, ephemeral, ordinary RPC, and shortcut transports
then forward `webSocket: { enabled: true, url: streamsBaseUrl, authPoolKey }` where
`authPoolKey` is `${workspaceId}:${accountId}` when authenticated (or `workspaceId`
otherwise) so different accounts never share a pooled connection.
Encrypted machine RPC (`ensureEncryptedRpc` in `create-workspace-runtime.ts`) uses an
isolated `${authPoolKey}:e2ee-rpc:${signingPublicKey}` WebSocket pool so its narrowed
`rpcOnly` token never collides with workspace content streams or a replaced device
identity, detaches the channel abort signal from `/ds/ws` probes, and pre-warms its
`autoCreate`-enabled response channel on cloud attach (retrying on token refresh or
`online`) when WS and dispatch are enabled.
Presence retains its sharded HTTP URL for fallback. Disposable eager-sync workers
receive no WS option. The pinned `loro-repo` 0.29.2, `@loro-dev/streams-crdt` 0.28.0,
and `@loro-dev/streams-client` 0.19.0 packages implement URL override, Repo
forwarding, per-lease WS pool auth failover, startup/outage WS recovery, wake
liveness probing (`verifyLive`), and ephemeral error self-healing while keeping
WS default off. Physical connection reuse is not proven by HTTP compatibility
tests.

## Session metadata bootstrap and bucketed cache

`docMetaSubscriptionAtom` scans composite-key ranges in `lib/doc-meta-batch.ts` (open ends
preserve non-UUID and non-session room types, and each `m` boundary keeps all rows for a
document together) with a hybrid `MessageChannel` + periodic timer yielder, shares the
in-flight scan with `createWorkspaceRuntime` via `waitForDocMetaCache`, and stores all
active and archived sessions in 128 hash buckets (`atoms/session-meta-cache.ts`, preserving
insertion order separately) so live patches touch one bucket instead of cloning the full
session map. `readSessionOperationTargets` resolves session trees from one synchronous
Flock snapshot instead of `repo.listDoc` N+1 scans. Rationale, rejected client-side
preview/deferral trade-offs, and 10× measurements:
[Flock session metadata paging](../notes/implemented/architecture/2026-12-02-flock-session-metadata-paging.md).

## Sidebar render cost

The `AGENTS.md` rules on layout subscriptions and memoized sidebar rows exist because
re-rendering every row costs 130–150 ms on a full desktop sidebar: each row mounts its
own context menu, ⋯ menu, tooltip and hover card. A December 2026 desktop trace (v0.121.0)
spent 15 s of 71 s in such long tasks, triggered by clicks, pointer moves between
scopes and background metadata updates. Three leaks caused them:

- `activeFocusScopeAtom` changes on every press or focus move between scopes, and
  `LoroAppSidebar` and `WebWorkspaceLayout` subscribed to it through the keyboard
  navigation hooks. `ui/focus-scope.tsx` now reads it with `store.get` in key handlers.
- `useConfirmedSessionAction` returned a new archive action whenever its caller passed
  an inline `run`, and every row receives that action. It now holds `run` in a ref.
- Row objects were rebuilt from every session, presence or sharing change. Sharing
  states carry per-resolve closures, so content comparison never matched.
  `lib/sidebar-row-identity.ts` strips those actions from what rows receive, reuses
  unchanged row objects by id, and gives rows a `memo` comparator for per-render tree
  slots. The Status view clock advances only on its tick or wake, not on every session
  change.

`tests/encrypted-chat-landing.test.tsx` observes row renders through React's devtools
hook in Workspace, Updated and Status modes. Focus moves render no row, and renaming one
session renders only that row. Per-row overlay mounting (`ui/armed-overlays.tsx`) is not
applied to sidebar rows yet, so a change that does reach every row is still expensive.

## Session image upload compression

`packages/shared/src/session-image.ts` owns the conservative upload-compression policy
shared across Web/Electron (and mirrored on iOS/Android), while
`packages/components/src/lib/session-image-compression.ts` executes it at send time
inside `session-attachment-preparation.ts`:

- **Browser Canvas is never lossless**: `canvas.toBlob('image/webp', 1)` runs lossy VP8
  and can inflate screenshots. `browserSessionImageCodec` omits `encodeLossless`, so
  allowlisted PNG/WebP screenshots, transparent assets, long screenshots (`>= 3:1`),
  and animated GIF/WebP/APNG stay untouched in Web/Electron without decoding.
- **Draft intake vs send-time fallback**: `getSessionImageDraftMaxBytes` allows
  compressible photos (`image/jpeg`) up to 50 MiB into image drafts while gating
  PNG/WebP/GIF at 5 MiB (`SESSION_IMAGE_MAX_SIZE_BYTES`, kept unchanged for storage/wire
  compatibility). Send-time compression and oversized screenshot fallback enforce the
  5 MiB Base64 prompt ceiling (`SESSION_IMAGE_PROMPT_MAX_RAW_BYTES`, 3.75 MiB raw),
  returning `kind: 'fallback-file'` for uncompressible screenshots or animations above
  that bound so they upload intact through the file path rather than dropping frames,
  alpha, or resolution.
- **Magic-byte sniffing and reconciliation**: `@lody/shared` (`image-sniff.ts`) and Rust
  `lody-ports` (`image_sniff.rs`) both override mismatched declared MIME types and
  extensions whenever leading bytes match an allowed session raster (`PNG`, `JPEG`, `WebP`,
  `GIF`), reject or degrade known non-image/active payloads (`PDF`, `ZIP`, `SVG`, `XML`,
  `HTML`, `<script>`) and non-allowlisted rasters (`BMP`, `TIFF`, `AVIF`, `HEIC`, `HEIF`,
  `ICO`), and fall back to normalized hints for unrecognized synthetic bytes. Client
  send-time preparation (`compressSessionImage`) sniffs leading
  bytes once and returns a branded `CanonicalSessionImageFile` required by
  `uploadSessionImage` (preserving synchronous `authorizePlaintextAttachmentUpload`
  initiation). Both TS and Rust CLIs enforce strict sniffing on upload/prepare ingestion
  (including E2EE IPC and encrypted MCP uploads) and permissive self-healing on
  read/download and ACP V1+V2 wire egress so legacy, E2EE, bot, and MCP history self-heal
  before reaching model APIs. Legacy `local_attachment` images whose leading bytes are a
  recognized unsupported raster or non-image omit the ACP `image` block and preserve their
  resource-link MIME type instead of relabeling to `image/png`.
- **Electron local handoff invariant**: `ElectronLocalAttachmentDraft` makes
  `localSourcePath` mutually exclusive with compressed image bytes, so `prepareDraftAttachments`
  cannot silently read the uncompressed disk file after compressing a dropped photo.
