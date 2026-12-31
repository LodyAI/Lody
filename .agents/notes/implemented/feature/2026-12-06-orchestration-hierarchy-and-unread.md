# Mutable orchestration hierarchy, receipt-symmetric unread, and folded opener status

Status: implemented
Translation: current

[中文](2026-12-06-orchestration-hierarchy-and-unread.zh.md)

## Abstract

When one Lody session orchestrates several delegated sessions, every spawned
conversation permanently bound itself to the opener in the sidebar and lit up
human unread indicators on completion even though the orchestrating agent
already consumed its reply, while spinning off an independent workstream had no
way to detach or opt out of parent receipts. We keep all Lody Sessions
transparent in the sidebar (rejecting a hidden/embedded session third state),
separate mutable logical hierarchy (`parentConversationId`) from immutable
provenance (`openedBySessionId`) and workspace containment (`parentSessionId`),
tie human unread signaling (`unreadMessageAt`) to receipt symmetry
(`standalone: true` alerts humans; Agent-consumed subtasks stay unread-quiet
while still surfacing waits and failures), expose `lody_session_manage`
`set_parent` and `settle`, and roll folded opener children's status up into the
parent row. Both agents (MCP) and humans (menus plus searchable picker) can
adjust parent links, while sidebar drag-to-reparent and native mobile menu UI
remain deferred.

## Problem

- **Trivial fan-out noise**: Delegated sub-conversations finished and turned on
  human unread dots even when another Agent received the completion receipt,
  creating alert fatigue.
- **Rigid hierarchy**: `SessionMeta.openedBySessionId` was overloaded as both
  immutable creation provenance and permanent visual/operational hierarchy, so
  spinning off a new project or attaching a standalone conversation under a
  parent was impossible.
- **Hidden work when folded**: Collapsing an opener row hid waiting, working,
  and failed sub-conversations without carrying a summary mark onto the parent
  row.
- **Lingering completed workers**: Finished sub-conversations stayed in Focus
  until the human settled them manually.

## Decision

- **No hidden Lody Session third state**: Every Lody Session remains a visible
  sidebar row so session counts, billing transparency, and conversation
  interactions stay consistent. Quick, read-only local codebase exploration uses
  the provider's native subagents instead of spawning full Lody Sessions.
- **Mutable `parentConversationId` (`SessionId | null | undefined`)**:
  - `undefined` (legacy/default) falls back to `openedBySessionId`.
  - `null` explicitly detaches the conversation as a top-level standalone row
    (returning it to its own repository/project group and removing it from the
    former parent's Archive-tree, Status-tree, and Collaboration-Stop scopes
    while keeping `openedBySessionId` intact for reverse navigation).
  - `<SessionId>` explicitly attaches or reparents an active root conversation
    under another active root conversation (shared validation rejects child
    Tabs, archived targets, self-parenting, and cycles).
  - Sidebar keeps a maximum of one visual indentation level; the Info Bar
    relations popover (`SessionRelationsChip`) shows the full multi-level tree.
- **Receipt symmetry and `unreadMessageAt`**:
  - `lody_session_create({ standalone: true })` persists
    `parentConversationId: null` and `_lodyStandaloneCreate: true`, skips Role
    auto-Tab creation, finishes the Operation immediately once durable without
    enqueueing an Inbox completion receipt or wake-up, and alerts the human
    user on normal completion.
  - Default delegated subtasks and `lody_session_chat` turns have an Agent
    receipt consumer: normal completion advances `lastMessageAt` (preserving
    sorting, PR polling priority, and 7-day auto-settle) while keeping
    `unreadMessageAt` quiet (snapshotting any earlier human unread watermark
    rather than erasing it). Permission/question waits (`Waiting`) and unseen
    failed turns (`hasFailedTurn`, red `!`) still surface, and any subsequent
    human message restores normal unread alerting. Manually clicking **Mark as
    unread** lifts `unreadMessageAt` alongside `lastReadAt` so quiet rows can
    still be flagged.
  - Unread is per tab. A child Tab's activity still advances its workspace
    main session's `lastMessageAt` (sorting, settling, worktree cleanup and PR
    polling treat the workspace as one), but never its `unreadMessageAt` or
    `lastReadAt`: the first made every child message light the main tab, the
    second let reading a child clear the main tab's own output. CLI and
    renderer rollups both write it as a quiet activity patch. Surfaces showing a
    whole workspace OR the unread state of its Tabs.
- **Bidirectional adjustment and explicit `settle`**:
  - Agents use `lody_session_create` (`standalone`, `parentConversationId` via
    mutually exclusive `SessionCreatePlacement`), `lody_session_manage`
    (`action: "set_parent"` and `action: "settle"`, single or 1–20 batch, with
    `TurnHandle.settleOnCompletion` + atomic `computeActivityWatermarkPatch`
    stamping `settledAt` at completion without lowering watermarks or clobbering
    newer snoozes), and `lody_session_list` (`parentConversation` filter plus
    `parentConversationId` and `settledAt` fields). Causal sender provenance
    (`turnNotificationAudience`) stays strictly author-derived while
    `resolveEffectiveTurnAudience` elevates `_lodyStandaloneCreate` for alerting;
    standalone create Operations persist terminal `items_json` in
    `LodyOperationStore.finish` and settle `operation_progress` cards at `'created'`.
  - Humans adjust parent links from sidebar row `⋯`/context menus,
    `SessionHeaderMenu`, mobile WebView menus, and `SessionRelationsChip` via
    the workspace-singleton `<ParentConversationPickerHost />`
    (`useOpenParentConversationPicker`, zero-hook-when-closed, deriving live
    root parent and eligible candidates from `allActiveSessionsAtom`).
- **Standing guidance**: The owner-approved preference for native subagents
  for quick read-only research remains in `SESSION_CREATE_EFFECTS_GUIDANCE`.
  Merely removing the earlier proactive-settle sentence proved insufficient
  because Agents still inferred proactive settling from `lody_session_manage`'s
  `settle` discovery summary and help framing, moving sub-conversations out of
  Focus before users saw the results. The product owner (`zxch3n`) approved one
  concise sentence instructing Agents not to automatically settle completed
  sub-conversations and to call `lody_session_manage(action="settle")` only when
  the user explicitly asks, carried in `SESSION_COLLABORATION_GUIDANCE`,
  `lody_session_manage` discovery/help, and the Rust parity mirrors
  (`apps/cli-rs/crates/entry/src/{mcp_http.rs,mcp_skills.rs}`, serving both
  CLI-rs and the Rust engine `lody-app-server`).
- **Folded opener status aggregation**: Manually collapsed opener rows remain
  expanded by default and manual-only, and now roll hidden children's status
  (`sendFailed > waiting > working > sending > failedTurn > unread`) into the
  parent row's single trailing `SidebarRowEndSlot` mark with hover/screen-reader
  summary counts and no inline count badges.

## Alternatives

- **Hidden/embedded "internal" Lody Session container**: Rejected. Hiding real
  Lody Sessions adds a parallel UI surface, breaks conversation interactions,
  and obscures session counts used for quotas and billing.
- **Overwriting `openedBySessionId` on reparent/detach**: Rejected. Causal
  creation provenance cannot be reconstructed once overwritten and is still
  needed by "Go to Opener Session" and conversation-start attribution cards.
- **Suppressing `lastMessageAt` on Agent-consumed turns**: Rejected.
  `lastMessageAt` drives recency sorting, PR polling priority, and 7-day
  inactivity settling; separating `unreadMessageAt` preserves those invariants.
- **Sidebar drag-to-reparent in this pass**: Deferred. Focus/Pinned reorder
  drag and conversation-mention drag already share sidebar pointer gestures;
  menus and the searchable picker ship complete functionality without gesture
  conflicts.

## Consequences

- Older clients that ignore `parentConversationId` and `unreadMessageAt` fall
  back safely to `openedBySessionId` and `lastMessageAt`.
- `apps/cli/src/mcp/skills/lody/` stays mirrored with the pinned `skills`
  submodule; once the companion `LodyAI/skills` PR lands and bumps the submodule,
  run `pnpm --filter lody run sync:lody-skill` to update the bundled MCP skill.

## Verification

- Shared relation, unread, tree, and operation-target rules:
  `packages/shared/tests/session-operation-targets.test.ts` and
  `packages/shared/tests/status-view.test.ts`.
- CLI MCP schemas, daemon `set_parent` / `settle` / `standalone` / quiet
  unread, and coordinator recovery replay:
  `apps/cli/src/mcp/lody-mcp-server.test.ts`,
  `apps/cli/src/mcp/daemon-session-tools.test.ts`, and
  `apps/cli/src/orchestration/operation-coordinator.test.ts`.
- Desktop and WebView UI nesting, Workspace placement, folded opener status,
  relation tree/chip, picker dialog, read receipts, and management guard:
  `packages/components/tests/session-list-opened-by.test.ts`,
  `packages/components/tests/session-relation-tree.test.ts`,
  `packages/components/tests/session-relations-chip.test.tsx`,
  `packages/components/tests/session-read-receipt.test.ts`, and
  `packages/components/tests/use-session-actions-management.test.ts`.
- Unverified / out of scope: native Swift/Kotlin menu items for `set_parent` in
  `apps/mobile` (native clients inherit layout and unread behavior through
  `@lody/shared/status-view`), live mixed-version multi-machine runs, and
  sidebar drag-to-reparent.
