# Plan 006: Rewrite the Bot Inbox UI on the first-class store

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/components/src/inbox/ packages/components/src/lib/bot-flock-rooms.ts packages/components/src/lib/bot-inbox-client.ts packages/components/src/components/bot/bot-chat-surface.tsx packages/components/src/components/bot/bot-detail.tsx packages/components/src/components/bot/bot-inbox-summary-pill.tsx packages/components/src/components/bot/AGENTS.md packages/components/src/inbox/AGENTS.md`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md, plans/003-message-user-contract.md, plans/004-attachment-bundling.md, plans/005-inline-question.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

The current Inbox UI is a projection of several unrelated sources: `BotMetadataInboxSource` derives one summary item from `SessionMeta.bot.pendingDecisionAt/Title`; `useRegisterActiveBotInboxDecisions` replaces it with history-derived cards only while the Bot chat is mounted; `BotCollabInboxSource` renders another card shape; `SessionInboxSource` skips Bot-owned sessions. There is no snooze, priority, blocking, resolved/closed detail, or consistent action surface.

This plan switches the Bot Inbox UI to the first-class per-user store from Plans 001-005. The existing `GlobalInboxIsland` shell and `InboxItem` contract remain the visual/aggregation layer; Bot cards become one properly projected source with real detail actions and attachment/option rendering. Old metadata/history projections stop being registered so there are never two Bot Inbox sources at once.

## Current state

Read these files before editing:

- `packages/components/src/inbox/workspace-inbox-host.tsx`:
  - when `botModeEnabled`, mounts `InboxProvider` with `<BotMetadataInboxSource />`, `<BotCollabInboxSource />`, `<SessionInboxSource />`, `<TodayInboxSource />`;
  - `InboxCommandBridge` registers `inbox.toggle`.
- `packages/components/src/inbox/sources/bot-inbox-source.tsx`:
  - exports `useRegisterActiveBotInboxDecisions` (route-level bridge used inside `BotChatSurface`) and `BotMetadataInboxSource`;
  - `BotMetadataInboxSource` reads `SessionMeta.bot.pendingDecisionAt/Title` for each active Bot and emits `bot-decision-meta:*` items with `dedupeKey: bot-decision:<botId>`;
  - the same file emits Bot-owned child task attention items (`bot-task-failed`, `bot-task-await`) using `findOwnerBot`.
- `packages/components/src/inbox/sources/offscreen-bot-decision-detail-view.tsx` and `bot-decision-detail-view.tsx` — old history-derived decision detail views. Stop using them in this plan; Plan 007 deletes them.
- `packages/components/src/inbox/sources/bot-collab-inbox-source.tsx` — old collab source; keep registering it until Plan 007 migrates collab requests into the unified card model (do not regress collab approvals).
- `packages/components/src/inbox/model.ts` / `types.ts` — `InboxItem`, `InboxAction`, `InboxDetailRenderContext`, `InboxUrgency` (`action`/`notice`), `resolveInboxItems` sorting/dedupe. Use this contract; do not create a parallel Inbox store in components.
- `packages/components/src/lib/bot-flock-rooms.ts` — lazy shared Flock room registry (`createKeyedSharedFlockRoomRegistry`, `acquireBotWorkItemsRoom`, `acquireBotRequestsRoom`, `acquireBotAvatarsRoom`). Add the per-user Inbox room here following the same pattern.
- `packages/components/src/lib/bot-inbox-client.ts` (created by Plan 003) — `sendBotInboxAction` calls `session/bot-inbox`; reuse it, do not call `sendLocalSessionControl` directly from the new source/detail.
- `packages/components/src/components/bot/bot-chat-surface.tsx` — calls `useRegisterActiveBotInboxDecisions` around lines 560-700 / near `BotConversationProvider`; remove/replace that route bridge once the new source is active.
- `packages/components/src/components/bot/bot-detail.tsx` — Bot page shell/header (`BotSessionTopBar` from `lody-bot-icon.tsx`); add the Inbox summary pill here if chosen.
- `packages/components/src/components/bot/bot-attachment-list.tsx` (Plan 004) — attachment renderer for card detail.
- `packages/components/src/components/bot/AGENTS.md` and `packages/components/src/inbox/AGENTS.md` — read the current source/inbox contracts before editing; update them as noted in Steps.

Repo conventions:

- Inbox core (`global-inbox-island.tsx`, `inbox-context.tsx`, `model.ts`, `types.ts`) stays domain-agnostic; domain projections live under `inbox/sources/`.
- Lazy Flock rooms open only while a subscriber is mounted and tear down when the last subscriber unmounts; follow `bot-flock-rooms.ts`.
- Detail views are lazy-loaded via `React.lazy` + `Suspense` inside source adapters (existing inbox AGENTS rule).
- Use StyleX exclusively inside `bot/`; reuse existing tokens/surfaces (`bot-surface.ts`) and `Tooltip` from `@/ui/armed-overlays`, `writeTextToClipboard` where needed.
- User actions call the daemon RPC; never write `{workspaceId}:bi:*` directly from the renderer.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Components typecheck | `pnpm --filter @lody/components typecheck` | exit 0 |
| Components tests | `pnpm --filter @lody/components test -- tests/bot-inbox-source.test.tsx tests/bot-inbox-detail.test.tsx` | all pass |
| i18n check | `pnpm lint:i18n` | exit 0 |
| Format | `pnpm exec oxfmt --write <changed ts/tsx files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/components/src/lib/bot-flock-rooms.ts`
- `packages/components/src/hooks/use-bot-inbox-cards.ts` (create; or place under `components/bot/use-bot-inbox-cards.ts` if that matches existing hook layout)
- `packages/components/src/inbox/sources/bot-inbox-source.tsx` (rewrite)
- `packages/components/src/inbox/sources/bot-inbox-detail-view.tsx` (create)
- `packages/components/src/inbox/sources/bot-child-attention-source.tsx` (create; preserves Bot-owned child task attention while the old metadata source stops owning it)
- `packages/components/src/inbox/workspace-inbox-host.tsx`
- `packages/components/src/inbox/AGENTS.md`
- `packages/components/src/components/bot/bot-chat-surface.tsx` (remove/replace `useRegisterActiveBotInboxDecisions` call only)
- `packages/components/src/components/bot/bot-detail.tsx` (header Inbox summary pill if added)
- `packages/components/src/components/bot/bot-inbox-summary-pill.tsx` (create, optional if you add the header pill)
- `packages/components/src/components/bot/AGENTS.md`
- `packages/components/src/components/bot/use-pending-bot-decisions.ts` (only if still imported by removed route bridge; do not delete history card engine)
- `packages/components/tests/bot-inbox-source.test.tsx` (create)
- `packages/components/tests/bot-inbox-detail.test.tsx` (create)
- `locales/*.json` (new keys; run `pnpm lint:i18n`)

**Out of scope** (do NOT touch):

- `packages/components/src/inbox/sources/bot-collab-inbox-source.tsx` — keep it until Plan 007 migrates collab.
- `packages/components/src/inbox/sources/session-inbox-source.tsx`, `today-inbox-source.tsx` — unrelated ordinary Session/Today sources.
- `packages/components/src/inbox/global-inbox-island.tsx`, `inbox-context.tsx`, `model.ts`, `types.ts` — only change if a proven generic gap exists; report first instead of expanding the core.
- Old detail files deletion, `usePendingBotDecisions` removal, `bot-action-engine`/`actionResolutions` cleanup — Plan 007.
- Do not read `SessionMeta.bot.pendingDecisionAt/Title` in the new source; legacy cards are migrated/ignored by Plan 007.

## Steps

### Step 1: Add the lazy per-user Inbox Flock room

In `packages/components/src/lib/bot-flock-rooms.ts`:
- Import `applyBotInboxCardFlockEvents`, `getBotInboxFlockDocId`, `readBotInboxCardsFromFlock`, `BotInboxCardDoc` from `@lody/shared`.
- Add a registry `inboxCardsRooms = createKeyedSharedFlockRoomRegistry<Readonly<Record<string, BotInboxCardDoc>>>({ label: 'bot inbox flock', empty: EMPTY_BOT_INBOX_CARDS, read: readBotInboxCardsFromFlock, applyEvents: applyBotInboxCardFlockEvents })`.
- Export `EMPTY_BOT_INBOX_CARDS`, `peekBotInboxRoom(runtime, userId)`, and `acquireBotInboxRoom(runtime, userId, listener)` following `peekBotWorkItemsRoom` / `acquireBotWorkItemsRoom` with `getBotInboxFlockDocId(runtime.workspaceId, userId)`.
- The room opens only while subscribed; it must not open from Bot list/sidebar components.

Create `packages/components/src/hooks/use-bot-inbox-cards.ts`:
- Read current user id via `useWorkspaceLocalAccountId()` (do not use another identity source).
- Subscribe to `acquireBotInboxRoom(runtime, currentUserId, listener)` only when `enabled` (passed by Inbox source/bot page) and runtime/currentUserId exist; return `Readonly<Record<string, BotInboxCardDoc>>` (empty when disabled/absent). Match the state/effect pattern of `useWorkspaceBotWorkItems` in `use-workspace-bots-catalog.ts`.
- Add a unit test for the registry/room or hook if existing patterns cover it (keep in scope).

**Verify**: `pnpm --filter @lody/components typecheck` → exit 0.

### Step 2: Project canonical cards into `InboxItem`s

Rewrite `packages/components/src/inbox/sources/bot-inbox-source.tsx` as a store-driven source and export pure helpers for testing:

- Export `projectBotInboxCards(args)` returning `InboxItem[]`:
  - Filter cards to `status === 'active'` (snoozed cards remain hidden until a later snooze-expiry mechanism; `automaticallyHeld` cards are hidden; resolved/closed are not in the active Inbox).
  - Determine `urgency`: `card.urgency === 'low' && !card.isBlocking ? 'notice' : 'action'`. `fyi` cards are notices when low; blocking decision/permission/approval are actions.
  - `priority`: map shared priority/blocks into `InboxItem` ordering fields: keep `priority` as `Math.round(card.priority * 100)`? Better set `InboxItem.priority` from a deterministic projection: `(card.isBlocking ? 1000 : 0) + card.priority` (or use the existing numeric priority contract; document the mapping in code). Use `dedupeKey: `bot-inbox:${card.id}``; `id: `bot-inbox:${card.id}``; `sourceId: 'bot:inbox'`; `category: 'bot'`.
  - `eyebrow`: `${bot.name} · <kind label or "Needs your call">` using existing i18n keys where available; `title: card.title`; `subtitle`: first markdown line of `summary`/`details`; `timestamp: card.engagedAt ?? card.updatedAt ?? card.createdAt`; `visual`: Bot avatar via `resolveBotAvatarUrl(bot, avatarsByBotId)` fallback `coordinatorIdleAvatarUrl` (same as old source).
  - `isCurrentContext`: route target is the Bot id or `card.sourceSessionId`; `suppressedFromPeek` same.
  - `openLabel`: reuse jump/open Bot label; `onOpen`: navigate to `/$workspaceName/bots/$botId` (or focus detail; follow existing source).
  - `actions`: optional row quick actions only for safe direct actions (e.g. decision option buttons? Keep row quiet: primary option maybe; otherwise leave detail to render). Include `onDismiss` that calls `sendBotInboxAction` `{kind:'dismiss', cardId}` and handles error without removing the item locally (store update will remove it).
  - `detailTitle`/`detailEyebrow` and `renderDetail` lazy-load `BotInboxDetailView` with `card`, `bot`, `sessionId: card.sourceSessionId`, `onOpenBot`, `onDone/backToList`, `onClose`.
- In the component `BotInboxSource`:
  - `const cards = useBotInboxCards({ enabled: botModeEnabled })`; register source `'bot:inbox'` via `useRegisterInboxSource('bot:inbox', items, { ready: cardsLoaded })`.
  - Use `useWorkspaceBotSessionIndex`/`useWorkspaceBotsCatalog` for bot/route/current user; no `SessionMeta.bot.pendingDecision*` reads.
  - Keep `useRegisterActiveBotInboxDecisions` export removed or return false? Plan scope removes its import/call from BotChatSurface; remove the hook and the route-level registration. Do not leave a dead export.
- Move the Bot-owned child task attention block from the old `bot-inbox-source.tsx` into new `bot-child-attention-source.tsx` (same predicates and `'bot:metadata'`/`'bot:child'` source id as chosen; preserve existing behavior until Plan 007 migrates). Register it in `workspace-inbox-host.tsx`; remove old `BotMetadataInboxSource` registration.
- Update `workspace-inbox-host.tsx` to mount `<BotInboxSource />` and `<BotChildAttentionSource />` (names exported from the new files) instead of `<BotMetadataInboxSource />`.
- Remove `useRegisterActiveBotInboxDecisions` call/import from `bot-chat-surface.tsx`; keep chat card rendering/handling code intact for now (Plan 007 cleans it).
- Update `packages/components/src/inbox/AGENTS.md` and `packages/components/src/components/bot/AGENTS.md`:
  - Bot Inbox source is the per-user Flock store (`{workspaceId}:bi:{userKey}`), opened lazily only when Bot mode Inbox/page is active;
  - never project Bot cards from `SessionMeta.bot.pendingDecision*` or history `actionResolutions`;
  - keep collab source separate until Plan 007;
  - detail views lazy-loaded.

Tests `packages/components/tests/bot-inbox-source.test.tsx`:
- pure projection: active vs snoozed/resolved/closed filtering; low fyi -> notice; blocking -> action; priority ordering via `resolveInboxItems`; dedupe/id/source fields; avatar fallback; current-context flags.
- component test with mocked hook/runtime if existing test harness supports it (or test helpers only); verify old metadata source is not registered and child attention still emits items.

**Verify**: `pnpm --filter @lody/components test -- tests/bot-inbox-source.test.tsx` → all pass.

### Step 3: Build the new Bot Inbox detail view

Create `packages/components/src/inbox/sources/bot-inbox-detail-view.tsx` (lazy-loaded):
- Props: `{ card: BotInboxCardDoc; bot?: WorkspaceBot; onOpenBot: () => void; onDone: () => void; onClose: () => void }`.
- Render:
  - header: kind label, title, relative engaged time, urgency/blocking/effort badges if present;
  - summary/details markdown using the existing markdown renderer pattern from old detail views (do not add a new markdown engine);
  - `BotAttachmentList` for `card.attachments` (from Plan 004) with `sessionId: card.sourceSessionId`;
  - `options` list: each option as a row/button with label/description/recommended marker/tone; clicking the option calls `sendBotInboxAction` `{kind:'resolve', cardId, optionId}`; disable in-flight; show inline error on failure and keep the card open;
  - freeform note textarea (applies to freeform/approval/decision with note, optional if options exist) with submit button calling `resolve` with `{note}` (and selected `optionId` if chosen); clear draft only on success;
  - actions: `Snooze` presets (1 hour, tomorrow 9am, next Monday 9am; compute UTC/epoch ms; follow existing date helpers if present) calling `{kind:'snooze', until}`; if card is snoozed show `Unsnooze` (`{kind:'unsnooze'}`); `Dismiss` with confirmation if needed calling `{kind:'dismiss'}`; `Open Bot` calling `onOpenBot` and closing.
  - show a quiet status for non-actionable/domain kinds (`permission`/`secret`/`question`/`pr_gate`) explaining the card must be settled through its own surface (Plan 007 migrates these to richer cards; do not offer generic resolve).
  - On success, call `onDone()`/`backToList` or `onClose` consistently with existing detail views; on RPC error show error and keep the detail open.
- Use StyleX and existing design tokens; reuse `Button` from `@lody/ui/button`/existing inbox detail primitives.
- Tests `packages/components/tests/bot-inbox-detail.test.tsx`: option click calls RPC with cardId/optionId; freeform note calls resolve; snooze/unsnooze/dismiss actions call RPC with correct payloads; error keeps state; non-actionable domain kind shows no generic resolve; attachment renderer is invoked.

**Verify**: `pnpm --filter @lody/components test -- tests/bot-inbox-detail.test.tsx` → all pass.

### Step 4: Add the Bot page Inbox summary pill (if the header has a clean slot)

Inspect `packages/components/src/components/bot/bot-detail.tsx` and `lody-bot-icon.tsx` `BotSessionTopBar` before editing.
- Add a small `BotInboxSummaryPill` (new file or inside existing header file if smaller) that subscribes to `useBotInboxCards` for the current user, counts active blocking/action cards for the active Bot, and on click opens the global Inbox via `useInboxActions().open({ filter: 'bot' })` or focuses the first item via `focusItem`.
- If no clean header slot exists or the header is owned by another component, do NOT force it: record the limitation in the plan's maintenance notes / report to the operator.

**Verify**: `pnpm --filter @lody/components typecheck` → exit 0.

### Step 5: Add i18n keys and run final gates

- Add new labels (`bot.inbox.*` or reuse existing keys) to all locale JSON files following repository i18n conventions; run `pnpm lint:i18n`.
- Update `packages/components/src/components/bot/AGENTS.md` if the header pill adds a new rule.

**Verify**:
`pnpm --filter @lody/components typecheck && pnpm --filter @lody/components test -- tests/bot-inbox-source.test.tsx tests/bot-inbox-detail.test.tsx && pnpm lint:i18n && pnpm lint` → exit 0.

## Test plan

- `packages/components/tests/bot-inbox-source.test.tsx`: projection/filter/urgency/priority/dedupe/current-context/avatar; registration of new sources and absence of old metadata registration; child attention preserved.
- `packages/components/tests/bot-inbox-detail.test.tsx`: all human actions and RPC payloads, in-flight/error behavior, attachment rendering, domain-kind message.
- If the hook/room registry has an existing test pattern (`packages/components/tests` or shared flock test), add a small room open/close/live-update test; otherwise rely on pure projection + source component tests and note the gap.

## Done criteria

- [ ] `BotInboxSource` reads the per-user Inbox Flock doc through a lazy room; no `SessionMeta.bot.pendingDecision*`/history projection remains in the active Bot Inbox source
- [ ] `workspace-inbox-host.tsx` mounts new Bot Inbox + child attention sources; old `BotMetadataInboxSource` and `useRegisterActiveBotInboxDecisions` call are gone
- [ ] Detail view supports option resolve, note resolve, snooze/unsnooze, dismiss, attachments, Open Bot, and surfaces RPC errors without false success
- [ ] Tests for projection and detail pass; `pnpm --filter @lody/components typecheck`, `pnpm lint:i18n`, `pnpm lint` exit 0
- [ ] No out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- `GlobalInboxIsland`/`InboxItem` cannot render the new detail/actions without changing its generic contract; report the exact gap instead of forking the Inbox core.
- The per-user Flock room cannot sync/open on the renderer runtime (e.g. missing `openFlockDoc` permission/scope); do not fall back to session-history card projection — report the blocker.
- `sendBotInboxAction`/`session/bot-inbox` is missing or its response shape cannot update the source; Plan 002 must be fixed first.
- Removing `useRegisterActiveBotInboxDecisions` leaves `bot-chat-surface.tsx` with a second card registration path or breaks chat card rendering; stop and coordinate with Plan 007 instead of deleting unrelated card logic.
- Snooze presets need a date helper that does not exist; report the existing date/time utility to reuse.

## Maintenance notes

- Plan 007 migrates `BotCollabInboxSource`, child attention cards, permission/secret/PR cards, and cleanup of old detail files; keep source IDs/categories distinct so dedupe remains predictable.
- Snoozed cards are hidden in this plan. When snooze expiry is added, the daemon should return due cards to `active` and the source should not reimplement expiry in the renderer.
- The Bot Inbox room is per-user and lazy; do not subscribe it from the sidebar/Bot navigation list or open per-Bot task rooms for Inbox.
- If the header summary pill is skipped due to layout ownership, the global Inbox remains the entry point; record that in the PR description rather than forcing a header edit.