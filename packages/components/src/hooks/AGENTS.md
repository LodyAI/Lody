# React hooks

Parent AGENTS apply. Edit `AGENTS.md`, not its `CLAUDE.md` symlink. Background: [README.md](README.md).

## Conversation scrolling

- The scroll engine owns the viewport: [its rules](../lib/conversation-scroll/AGENTS.md).
- Only viewport/tail/selection render bodies; other reads keep placeholders.
- Key readiness/window by the view; a new view resets both. Before the
  first viewport report the window is the tail plus the restored anchor's turn;
  ignore reports until the initial window is ready.
- A cached session renders in the frame after its click: no promise tick,
  effect-only state or deferred setState before its first cycle.

## Cloud Machine wake observations

- The authenticated workspace host owns the reporter and all observations. Dispose both together;
  a late reply or queued report cannot cross a host replacement, even for the same account.
- A wake receipt does not prove the daemon is online. Count only a new, fresh machine heartbeat.
  Turn timings belong to the exact session/user-turn pair assigned before dispatch; never guess
  from the latest assistant response. Reporting must not delay wake or send.

## GitHub PR access

- Public PR reads grant no hosted write access and never reuse authenticated
  caches. Known repository IDs must match.
- `enableAutoMerge` always resolves an allowed `mergeMethod` and falls back to
  immediate merge/enqueue on clean-status errors through the shared cache commit path.

## Sharing errors

- Keep error operation context independent of React progress state (which resets in
  `finally`). `lib/session-share-errors.ts` maps only known codes to localized advice;
  never display raw errors or claim a lost mutation response proves failure.

## Session, auth, and app shell

- Native iOS layout follows observed document width during folds; other hosts use
  window width.
- Cloud queries (authenticated and public) share one subscription/retry budget per
  client, session and arguments. Retry only opaque server failures; return `undefined`
  and report once on exhaustion or structured errors — never throw into render. Surfaces
  needing explicit error/retry UI read `useCloudQueryState`. Auth recovery stays
  separate. [Implementation](README.md#cloud-query-recovery).

- Cloud auth recovery has a per-session budget and per-attempt deadline; loading or
  visibility changes never reset it. Exhaustion requires explicit retry or sign-in.
  Preserve mounted routes and local data.
  [Contract](../../../../specs/auth-recovery.md).

- Provider overrides govern model catalogs and command previews. Sessions own actual commands.

- History uses SessionData commands.
- Existing-session run-config drafts store only edited fields, scoped to account,
  workspace and session. Only successful local admission retires captured field
  generations; remote Turns never consume them. Never retain history IDs or empty
  visited-session entries. Deletion/account teardown invalidates edit callbacks;
  navigation preserves intent. [Contract](../../../../specs/session-run-config-drafts.md).
- Held-send config is a session/runtime-scoped input to selection, never a stored
  resolved selection. Keep its logical Turn fence across history/queue handoff;
  next-draft edits win and attachment progress does not rebuild the catalog.
- A proven-undelivered steer (`no-active-turn` or `promotion-failed`) repairs ordinary
  dispatch for pending/seen entries even if CLI already changed their status. Never
  repair active, terminal, removed, or delivery-unknown turns.

- `getStableSessionSupervisor`/`acquireStableSessionSupervisor` own one ref-counted
  Better Auth room per auth client: session atom, retry/grace state, 401 verification,
  boot publication, resume and keepalive refreshes. React only borrows/releases and projects
  it; it never calls `authClient.useSession()` or owns those timers/listeners. Verify a 401
  against the current credential; only an unchanged-token second 401 is terminal. Token
  rotation/success fences old responses. Transport failure or a userless in-flight read never
  signs out a recoverable user; root invalidation respects the native-login fence.
  `getAuthRecoverySupervisor`/`acquireAuthRecoverySupervisor` likewise own one room per
  session/restart owner for the per-session budget, deadlines, availability pause and
  automatic-command fence. `AuthenticatedConvexProvider` only bridges SDK auth state,
  borrows/releases that room, projects its snapshot and renders the nonmodal notice.
- `setSessionParentConversation` enforces `assertCanManageSessions`, reloads the target
  and candidate ancestor chain fresh from `runtime.repo.getDocMeta` via
  `resolveSessionTreeParentId` before running `validateSetParentConversation`, and persists
  explicit `null` for detach; `markSessionUnread` lifts `unreadMessageAt` on quiet sessions
  without advancing `lastMessageAt`.
- `use-session-doc.ts` publishes the initial mirror snapshot immediately, then coalesces
  history-only mirror bursts to the latest snapshot once per animation frame through
  `lib/latest-frame-subscription.ts`. Control state (`session`, message queue, fork,
  preview, external cursor) stays synchronous: never delay it behind transcript rendering
  or restore a direct `setState` for history-only mirror events.
- `use-safe-area-insets.ts` is ONE module-level store: never add a per-instance
  `getComputedStyle`. Keep the snapshot identity stable while values hold, and the resize
  listeners for the document's life.
- `use-keyboard-navigation.ts`: at most one session navigation per painted frame.
  With no frame owed, a press navigates and re-anchors on the route; during an owed
  frame it only advances the target. No time-based debounce.

Legacy machine, project and content-bearing usage catalogs require the
runtime admission atom's explicit ordinary or legacy descriptor bound to the current
account, workspace ID and route slug. Unknown mode stays pending; local runtime
opening, reading and input remain available. E2EE Inbox and push registration use notification wrappers after matching verified runtime admission. Other catalogs stay closed. GitHub metadata uses narrow wrappers and verified runtime roles. Owner/admin manage, member uses, guest is blocked; PR caches and identity repair stay legacy. Use the shared legacy query/mutation/action
wrappers; imperative operations recheck live admission before sending and retained
callbacks cannot cross accounts. The repository legacy-cloud check rejects direct
references; its inventory owns the exact control/CLI exceptions. Preserve ordinary errors and owner-only local
visibility; skipping a catalog grants no machine or execution authority.

## Workspace catalog

- `use-workspace-catalog.ts` reads the ref-counted room in
  `lib/workspace-catalog-room.ts`. Never open, subscribe or join per mount. MCP servers
  and Agent Roles share that ONE Flock document; their hooks derive from the room and
  preserve snapshot identity across mounts.
- Role/MCP catalog `upsert`/`remove` resolve on DURABILITY; upload runs independently
  and no surface waits for or reports it.
- MCP: [rules](../../../../specs/project-default-mcp.md).
- Role filtering uses shared `listAccessibleAgentRoles` / `resolveAgentRoleAvailability`,
  never local predicates. Availability stays `unknown` until bound machine configs load;
  subscribe exactly those machines. Settings rows describe their own binding;
  `machine_offline` belongs to the group pill.

## Code Collab

- File-index hooks borrow owner-session resources from the workspace Effect
  `ScopedCache`, never open/scan/subscribe/join per mount. Subscribe before cold scan,
  advance by batches and compare Flock versions before remote catch-up rescans.
- Each entry owns a loro-repo Flock lease. LRU eviction closes room and Flock
  subscriptions, releases the lease, then unloads the replica. Late room joins after
  eviction must unsubscribe and best-effort unload again. Never cache failed opens;
  invalidate failed resources after their last borrower releases.
- Workspace disposal closes borrower Scopes before destroying the repo. Provider
  memoization includes cache-resource identity. Local-machine RPC snapshots seed the
  shared resource before exposure; later Flock events stay deduplicated across mounts.

## Mobile prompts and Live Activity

- `use-app-store-review-prompt.ts` takes its baseline only from the first
  ready-and-synced session snapshot. Hydrated turns seed eligibility but never trigger
  a prompt; later finalized turns are processed once, and streaming updates with no new
  outcome must not synchronously rewrite local storage. Its idle timer depends on the
  stable candidate turn id, not the derived outcomes array, and the negative-context
  gate reaches that timer through a ref.
- Persisted state (`lody:app-store-review:v2:<userId>`) is device-local, not synced, and
  deliberately NOT in `clear-local-cache.ts` (user state, not cache). Store only the
  newest 50 completed-turn timestamps plus the last attempt time.
- NO stored time may ever be in the future: reject future input (deferred, not lost)
  and drop stored future times.
- Keep the product gates at engagement + cooldown + a narrow negative-context check;
  never add a rate limiter on top of StoreKit's own cap.
- `mobile/app_store_review_prompt_requested` fires once per actual bridge call;
  `_blocked` names the FIRST gate a candidate turn died on (policy gates from
  `resolveAppStoreReviewBlockReason`, plus missing bridge, text entry, interaction
  cancel, hidden app) and is deduplicated per user AND per reason for the process
  lifetime. Keep both bounds when adding a gate.
- `use-lody-live-activity.ts` throttles the summary INPUT (the bridge debounce cannot):
  EVERY summary input goes through one leading-edge throttle whose trailing deadline
  is anchored to the last EMIT; one input left outside it restores starvation.
- Nothing reaching the payload memo may carry a per-render identity: depend on the
  permission candidate's key.
- Keep the bridge debounce at 250ms.
- Pending permissions from the UNTHROTTLED list flush the window. Summaries stay
  silent and refresh all rows; ordinary Push owns alerts.
- Only a matching account/workspace runtime with explicit plaintext or E2EE mode permits Live Activity publication; E2EE omits HTTP permission actions. Other states end existing activities.
- Compute nothing when disabled: both `iosLiveActivitiesEnabledAtom` and the native
  iOS shell are required, not equivalent. Derive activity id separately so disable
  and unmount can end an activity the payload no longer describes.

Display-only member directories retain same-account/workspace labels on failure and expose the shared query owner’s retry without blocking grant controls.

Local-project admin reads worktree scripts only for the explicitly viewed project key; list-only callers omit it. Preserve persisted-cache rendering and once-per-mount background refresh.
