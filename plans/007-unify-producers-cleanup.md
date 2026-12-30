# Plan 007: Unify remaining card producers, cover Bot conversations, and delete the legacy card state

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-actions.ts packages/shared/src/bot-session.ts packages/shared/src/schema.ts packages/shared/src/session-data/history-actions.ts apps/cli/src/bot/bot-collab-request-service.ts apps/cli/src/mcp/bot-tools.ts packages/components/src/inbox/sources/ packages/components/src/components/bot/`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md, plans/003-message-user-contract.md, plans/004-attachment-bundling.md, plans/005-inline-question.md, plans/006-bot-inbox-ui.md
- **Category**: architecture
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

Plans 001-006 introduce the canonical Inbox card, message/question contracts, and the new Inbox UI, but several producers still write old card shapes: `BotProactiveCardSpec`/`actionResolutions`, `SessionMeta.bot.pendingDecision*`, the collab approval banner/source, child attention cards, and per-source attention predicates. Leaving those paths alive would recreate the exact duplicate-state problem this rewrite exists to remove.

This plan completes the migration: chat cards render canonical store cards, incoming collab requests become canonical approval cards, Bot and channel conversations surface in the attention queue, old metadata/history card state and duplicate UI files are deleted. It ends with the repo containing one Bot card contract and one Bot attention queue.

## Current state

Read these files before editing:

- `packages/shared/src/bot-actions.ts` — still holds `BotProactiveCardSpec`/`BotActionResolution`; card state was moved to `BotInboxCardDoc` in Plan 001. Keep `BotActionSpec`/intents as the action primitive; legacy `card`/`actionResolutions` fields remain for reading old stored history until this plan removes their ownership.
- `packages/shared/src/bot-session.ts` / `schema.ts` — `SessionMeta.bot.pendingDecisionAt/Title` remain from the old metadata projection. Plan 006 no longer reads them in the new Inbox source; this plan removes writes/fields and updates `patchSessionBotMarker`.
- `apps/cli/src/mcp/bot-tools.ts` — still writes legacy `card`, `actionResolutions` (via `persistActionResolution` in components), and `pendingDecisionAt/Title` in `applyBotTurnOutput`; Plan 003 added the new `inboxCardId` path but kept legacy snapshots for transition.
- `apps/cli/src/automations/connectors/service.ts` around lines 2279-2280 and `apps/cli/src/mcp/bot-tools.ts` around 1138-1139 are the two remaining writers of `pendingDecisionAt/Title` (grep before editing).
- `packages/components/src/components/bot/bot-action-engine.ts` — `resolveBotProactiveCard`/`collectPendingBotDecisions`/`buildSupersededBotCardKeys` read `entry.card` + `actionResolutions`; replace the card state source with `BotInboxCardDoc` (lookup by `inboxCardId`) and keep only pure rendering mapping.
- `packages/components/src/components/bot/bot-action-bar.tsx` — renders old card actions; rewrite it to render canonical `BotInboxCardDoc` options/title/summary/attachments (`BotAttachmentList`) and bind actions to `session/bot-inbox` or the action intent executor.
- `packages/components/src/components/bot/use-bot-action-executor.ts` — still persists `bot-action-resolved` history actions and executes intents; switch to RPC/store settlement (Plan 003's transitional branch should become the only path).
- `packages/components/src/inbox/sources/offscreen-bot-decision-detail-view.tsx`, `bot-decision-detail-view.tsx`, `use-pending-bot-decisions.ts`, `bot-inbox-source.tsx`'s old metadata path, `bot-collab-inbox-source.tsx` — old projections/detail views to remove or replace.
- `apps/cli/src/bot/bot-collab-request-service.ts` — watcher/handleAction service for `{workspaceId}:br` collab requests; `apps/cli/src/bot/bot-catalog.ts` has `writeBotCollabRequestInRepo`; `packages/shared/src/bot-requests.ts` defines `BotCollabRequestDoc`/actions/statuses.
- `packages/components/src/inbox/sources/session-inbox-source.tsx` explicitly skips Bot-owned sessions (`if (isBotOwnedSession(session)) continue;` near line 52); `packages/components/src/inbox/sources/bot-child-attention-source.tsx` (from Plan 006) duplicates failed/permission/awaiting predicates for Bot child tasks.
- `packages/components/src/components/bot/bot-collab-approval-banner.tsx`, `bot-collab-shared.tsx`, `bot-collab-request-card.tsx` — collab UI using `session/bot-requests` RPC; reuse the RPC but move incoming request presentation to the canonical card/detail.
- `packages/components/src/components/bot/AGENTS.md`, `packages/components/src/inbox/AGENTS.md`, `packages/shared/src/AGENTS.md` — update the contracts and add a durable Agent Note for the first-class Inbox decision.

Repo conventions:

- Notes need bilingual `.md` + `.zh.md` in the same change, `Status: proposed` or `implemented` as appropriate, an `## Abstract`/`## 摘要`, and an owner link from a current-state doc (AGENTS/README/`.agents/docs/`). Run `pnpm run docs check` after.
- `AGENTS.md` rules stay concise; move explanations to `.agents/docs/` or a note if over the word ceiling.
- Do not keep two ways to render or settle a Bot card in the final state; legacy history rows may still be parsed, but no new writes or UI production may use them.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0 |
| CLI typecheck | `pnpm --filter lody typecheck` | exit 0 |
| Components typecheck | `pnpm --filter @lody/components typecheck` | exit 0 |
| Shared tests | `pnpm --filter @lody/shared test -- tests/bot-actions.test.ts tests/bot-inbox.test.ts tests/bot-requests.test.ts tests/session-history-actions.test.ts` | all pass |
| CLI tests | `pnpm --filter lody test -- src/bot/bot-collab-request-service.test.ts src/bot/bot-inbox-service.test.ts src/mcp/daemon-session-tools.test.ts` | all pass |
| Components tests | `pnpm --filter @lody/components test -- tests/bot-inbox-source.test.tsx tests/bot-inbox-detail.test.tsx tests/channel-connector-ui.test.tsx` plus focused new tests | all pass |
| Docs | `pnpm run docs check` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-actions.ts` (remove/deprecate legacy card lifecycle; keep action primitives/legacy read parsing as needed)
- `packages/shared/src/bot-session.ts`, `packages/shared/src/schema.ts`
- `packages/shared/src/session-data/history-actions.ts` (remove/stop writing `bot-action-resolved` if no longer needed; keep parser compatibility if required)
- `packages/shared/src/bot-requests.ts` (structured card/attachments if needed by the collab card projection)
- `packages/shared/src/bot-inbox.ts` (extend kinds/fields only if collab/other producer needs it; document the extension)
- `packages/shared/tests/bot-actions.test.ts`, `bot-inbox.test.ts`, `bot-requests.test.ts`, `session-history-actions.test.ts`
- `apps/cli/src/bot/bot-collab-request-service.ts`
- `apps/cli/src/bot/bot-collab-request-service.test.ts`
- `apps/cli/src/bot/bot-inbox-service.ts` (domain `subjectRef` guards and collab projection helpers)
- `apps/cli/src/bot/bot-inbox-service.test.ts`
- `apps/cli/src/bot/bot-catalog.ts`
- `apps/cli/src/mcp/bot-tools.ts`
- `apps/cli/src/automations/connectors/service.ts` (only remove `pendingDecisionAt/Title` writes)
- `packages/components/src/components/bot/bot-action-engine.ts`
- `packages/components/src/components/bot/bot-action-bar.tsx`
- `packages/components/src/components/bot/use-bot-action-executor.ts`
- `packages/components/src/components/bot/bot-message-stream.tsx`
- `packages/components/src/components/bot/bot-collab-approval-banner.tsx`
- `packages/components/src/components/bot/bot-collab-shared.tsx`
- `packages/components/src/components/bot/bot-collab-request-card.tsx`
- `packages/components/src/components/bot/use-pending-bot-decisions.ts` (delete or narrow to new store)
- `packages/components/src/inbox/sources/bot-inbox-source.tsx`
- `packages/components/src/inbox/sources/bot-collab-inbox-source.tsx`
- `packages/components/src/inbox/sources/bot-child-attention-source.tsx`
- `packages/components/src/inbox/sources/offscreen-bot-decision-detail-view.tsx` (delete)
- `packages/components/src/inbox/sources/bot-decision-detail-view.tsx` (delete)
- `packages/components/src/inbox/workspace-inbox-host.tsx`
- `packages/components/src/inbox/AGENTS.md`, `packages/components/src/components/bot/AGENTS.md`, `packages/shared/src/AGENTS.md`
- `.agents/docs/loro-streams-user-space.md` (only if a stream/projection detail changed)
- `.agents/notes/implemented/feature/2026-12-30-bot-inbox-first-class.md` and `.zh.md` (create; owner link from the nearest AGENTS/README)
- `locales/*.json`
- Tests under `packages/components/tests/` and `packages/shared/tests/` for the changed paths.

**Out of scope** (do NOT touch):

- `packages/components/src/components/bot/bot-triggers-panel.tsx` — GenUI connector setup stays its own native dialog surface; do not rewrite connector setup.
- `packages/components/src/components/bot/bot-child-attention-cards.tsx` — keep live child prompt rendering; Plan 008 decides permission/question card adoption.
- Permission/secret/PR gate domain cards and snooze expiry/pacing — Plan 008/009.
- `apps/cli-rs/**` and other Rust code — explicitly out of scope for this stack.

## Steps

### Step 1: Make the canonical store the only Bot chat card source

In `packages/shared/src/bot-actions.ts`:
- Keep `BotActionSpec`/intent schema and legacy card schema only as read-compat types if stored history needs them; remove `BotActionResolution` as the lifecycle or mark it deprecated read-only. Add a helper `resolveBotInboxCardRenderState(card: BotInboxCardDoc, resolutions?)` or equivalent if the renderer needs chosen-option state from `card.resolution`/`options`.

In `packages/components/src/components/bot/bot-action-engine.ts`:
- Replace card state resolution from `entry.card/actionResolutions` with store-backed `BotInboxCardDoc` lookup by `entry.inboxCardId` (pass cards into `resolveBotProactiveCard`/`collectPendingBotDecisions` or a new `resolveBotInboxCard` function).
- Keep legacy `entry.card` fallback only for old messages without `inboxCardId`; it must render read-only (no new action resolution writes). New messages never hit that branch.
- Remove the metadata/history pending decision projection helpers that are no longer used by the Inbox source (`buildSupersededBotCardKeys`/`collectPendingBotDecisions` can be deleted once chat rendering uses store state; if they still serve rendering of legacy cards, narrow them).
- `packages/components/src/components/bot/bot-message-stream.tsx` / `bot-action-bar.tsx`:
  - pass current user's Inbox cards into the message stream (via `useBotInboxCards` in `BotChatSurface` or a per-session filtered map), `inboxCardId` -> canonical card
  - render `BotAttachmentList` for `card.attachments` and option buttons/descriptions/state from `card.options`; use `BotInboxCardDoc.resolution` for chosen/dismissed state;
  - clicking an option executes its `BotActionSpec.action` if present (existing executor), otherwise resolves the card via `session/bot-inbox`; never write `actionResolutions` as source;
  - freeform feedback resolves via RPC; preserve thread/reply behavior.
- `use-bot-action-executor.ts`: make `session/bot-inbox` the only settlement path for cards with `inboxCardId`; remove the transitional `persistActionResolution` for new cards. Keep legacy history writes only for messages without `inboxCardId` (read-only legacy card path) if tests require; otherwise delete the legacy write path.
- Delete `use-pending-bot-decisions.ts` if no longer imported; remove old detail files from `inbox/sources/` once no imports remain.

Tests: update/add component tests verifying a store card message renders title/options/attachments/resolution; option click calls action + RPC; legacy message without `inboxCardId` renders read-only without writing `actionResolutions`.

**Verify**: `pnpm --filter @lody/components typecheck` + focused component tests → exit 0.

### Step 2: Remove `pendingDecisionAt/Title` and legacy card writes

- Remove `pendingDecisionAt`/`pendingDecisionTitle` from `SessionMeta.bot` type/schema, `createSessionBotMarker`/`patchSessionBotMarker`, and all readers; search `grep -rn 'pendingDecision' packages apps` before editing and update every caller.
- In `apps/cli/src/mcp/bot-tools.ts` remove the `SessionMeta.bot.pendingDecisionAt/Title` update after `lody_bot_send_message` (Plan 003 stopped writing it for new cards; ensure ordinary card/message paths do not write it).
- In `apps/cli/src/automations/connectors/service.ts` remove the trigger receipt `pendingDecisionAt/Title` update; trigger receipts use canonical cards/notices if needed.
- In `session-data/history-actions.ts`, remove `bot-action-resolved` writes/actions if no callers remain; if old stored history still parses `actionResolutions`, keep only the parser field—never expose an action to write it.
- Update tests/fixtures that assert `pendingDecisionAt` or `bot-action-resolved`; add a grep-based done criterion.

**Verify**: `pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck` and `grep -rn 'pendingDecision' packages apps` → no production matches (tests/fixtures may keep legacy read tests).

### Step 3: Migrate incoming collab requests to canonical cards

Keep `{workspaceId}:br` as the cross-member transport but make the recipient's Inbox store the UI state:

- In `packages/shared/src/bot-requests.ts` / `bot-inbox.ts`: support a canonical card representation for incoming collab requests:
  - kind `approval` for `kind: 'request'`, kind `fyi` for `kind: 'notify'`;
  - `subjectRef: `collab_request:${req.id}``;
  - `title`/`summary` from sender + prompt (bounded); `sourceSessionId = toBot.activeSessionId` when available or a stable Bot session id; `forUserId = req.toOwnerUserId`, `botId = req.toBotId`;
  - options for request: `approve`, `draft`, `decline` (with labels/descriptions from existing i18n); for notify: `acknowledge`; no generic `BotActionSpec.action` intents—the UI recognizes `subjectRef` prefix and dispatches the existing `session/bot-requests` RPC;
  - `attachments`/structured card content only if the collab producer can transfer them through existing Lody attachment transfer; otherwise leave attachments out and record the limitation in the note (do not invent a blob store).
- In `apps/cli/src/bot/bot-collab-request-service.ts`:
  - when scanning/writing a pending/draft_ready incoming request for owner `toOwnerUserId`, upsert the canonical card into that user's Inbox doc through `BotInboxService`/repo helpers; keep it in sync when status changes to completed/rejected/failed/cancelled (resolve/close the card with the domain outcome, settledBy host/agent as appropriate);
  - in `handleAction`, after the collab doc transition succeeds, update the Inbox card; retries should be idempotent via the canonical card state helpers;
  - remove the incoming branch of `BotCollabInboxSource`; keep a small requester-side outgoing/settled notice source only if it is still required (or move it to canonical fyi cards in requester inbox; choose one and document).
- In `packages/components/src/inbox/sources/bot-collab-inbox-source.tsx`: rewrite to only project outgoing/settled notices if retained; remove duplicate incoming detail/approval rendering. In `packages/components/src/components/bot/bot-collab-approval-banner.tsx` / `bot-collab-request-card.tsx`, keep the existing action UI but bind incoming actions through the canonical card/detail path or shared RPC; delete duplicated card shells where the canonical renderer now covers them.
- `BotInboxService.handleAction` must reject generic `resolve`/`dismiss` on cards whose `subjectRef` is a domain prefix (`collab_request:`, `interaction:`, `secret:`, `pr_gate:` etc.) — domain paths own settlement.
- Tests in `packages/shared/tests/bot-requests.test.ts`, `apps/cli/src/bot/bot-collab-request-service.test.ts`, `bot-inbox-service.test.ts`: incoming request creates one canonical card for the right user/bot; approve/draft/reject updates card + collab doc; no duplicate card on rescan; generic resolve rejected for subjectRef domain card.

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-requests.test.ts && pnpm --filter lody test -- src/bot/bot-collab-request-service.test.ts src/bot/bot-inbox-service.test.ts` → all pass.

### Step 4: Cover Bot conversations and deduplicate attention predicates

- Add a `BotConversationInboxSource` (new file under `packages/components/src/inbox/sources/`; or extend the new `bot-child-attention-source.tsx` if cleaner) that surfaces:
  - Bot main conversation unread replies (notice tier) when the Bot session has unread assistant output (use the existing unread/read watermark semantics, e.g. `lastReadAt`/`unreadMessageAt`/`lastMessageAt`; inspect `session-inbox-source.tsx` and `useWorkspaceBotSessionIndex` before choosing the exact fields). Mark-read uses `markSessionRead` on the Bot session; `isCurrentContext` suppresses peek when viewing that Bot.
  - Bot channel context conversations (`contextKind: 'channel'`) with unread replies, grouped under their Bot with the same notice treatment; read state follows the existing session read action. Do not read connector daemon state for this; derive from active Session metas (existing `listBotChannelConversations` pattern in `bot-channel-conversations.tsx`).
  - Do not duplicate: if the same Bot session is already represented by child attention action or a question card, keep distinct categories/dedupe keys so one row wins; document keys in the source.
- Extract the repeated failed/permission/awaiting predicate from `bot-child-attention-source.tsx` and `session-inbox-source.tsx` into one helper (e.g. `resolveSessionAttentionState` in `packages/components/src/inbox/sources/shared.ts` or a shared session helper) and call it from both; keep behavior identical for ordinary sessions and Bot child tasks.
- Register new source(s) in `workspace-inbox-host.tsx`; ensure Bot-owned sessions are no longer silently skipped by `session-inbox-source.tsx` if this new source owns them (choose one owner; update tests).
- Tests: unread Bot reply produces one notice row; channel context unread produces one row; marking read removes it; viewing current Bot suppresses peek; ordinary session attention unchanged; predicates shared tests.

**Verify**: `pnpm --filter @lody/components test -- tests/bot-inbox-source.test.tsx` + new/extended tests → all pass.

### Step 5: Cleanup, docs, and durable note

- Delete now-unused files: `packages/components/src/inbox/sources/offscreen-bot-decision-detail-view.tsx`, `bot-decision-detail-view.tsx`, `use-pending-bot-decisions.ts` (if unused), old Bot card resolution helpers, and any legacy compatibility code that has no remaining caller. Keep only the read-only parser/normalizer needed for old stored history; document why it remains.
- Remove legacy `SessionMeta.bot.pendingDecision*` fields and corresponding dead tests; update `packages/components/src/components/bot/AGENTS.md`, `packages/components/src/inbox/AGENTS.md`, `packages/shared/src/AGENTS.md` to state the final contract (per-user Inbox store, one card model, no metadata/history card state).
- Write `.agents/notes/implemented/feature/2026-12-30-bot-inbox-first-class.md` + `.zh.md` recording: the problem (three conflicting card systems), the decision (per-user Flock Inbox + daemon settlement/wake + unified producer/card contract), alternatives rejected (keeping session-history projection, per-Bot Flock rooms, generic PATCH resolve), trade-offs (per-user doc, legacy read-only rows, deferred domain kinds/pacing), and owner links. Add the note link to the nearest AGENTS/README owner.
- Update i18n keys for any new labels; remove dead keys only if no locale references remain.
- Run docs/supersession check: search active notes for `bot inbox`/`pendingDecision`/`BotProactiveCard`; update or reject obsolete proposals in the same change.

**Verify**: `pnpm run docs status` (inspect unlinked/stale entries) and `pnpm run docs check` exit 0; `pnpm --filter @lody/components typecheck && pnpm --filter lody typecheck && pnpm --filter @lody/shared typecheck`; focused tests; `pnpm lint`.

## Test plan

- Shared: collab card projection/normalization, bot requests unchanged, legacy read parsing still accepts old rows, history action removal only where no longer used.
- CLI: collab watcher/card sync idempotency, domain subjectRef resolve rejection, removal of pendingDecision writes.
- Components: canonical chat card rendering/action path; collab incoming no duplication; unread Bot/channel conversation notice; shared attention predicate; deleted-file import checks (`grep`).

## Done criteria

- [ ] No new write of `actionResolutions` or `SessionMeta.bot.pendingDecisionAt/Title`; grep production paths clean
- [ ] Bot chat cards render from `BotInboxCardDoc` via `inboxCardId`; legacy cards render read-only without creating new state
- [ ] Incoming collab requests appear once as canonical approval/fyi cards and settle through domain RPC with card sync; outgoing notice path (if kept) has no duplicate incoming branch
- [ ] Bot main/channel unread notices surface; ordinary session attention unchanged; shared predicate used by both
- [ ] Deleted legacy files have no imports; `pnpm --filter @lody/shared typecheck`, `pnpm --filter lody typecheck`, `pnpm --filter @lody/components typecheck`, focused tests, `pnpm lint`, `pnpm run docs check` all exit 0
- [ ] Durable bilingual Agent Note exists and is linked; no out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- Removing `pendingDecisionAt/Title` breaks a consumer outside the listed scope (e.g. a mobile/extension/client package not found in the initial grep); list all consumers before changing schema.
- Collab card projection cannot determine a stable recipient `sourceSessionId` (e.g. target Bot has no `activeSessionId`); report and choose a documented fallback rather than inventing a fake session id that cannot wake.
- Existing attachment transfer cannot move collab request attachments across members; leave them out and record the limitation instead of embedding machine-local refs.
- Bot conversation unread semantics conflict with existing `lastReadAt`/`unreadMessageAt`/status-view rules; stop and report the exact read watermark source instead of adding a parallel watermark.
- A legacy read path cannot be removed without corrupting old stored history; keep it read-only and document the compatibility boundary in the note.

## Maintenance notes

- After this plan, only Plan 008/009 domain adapters may add new card kinds/settlement paths; they must use the same `BotInboxCardDoc` store and typed writers, never a new card table/room.
- Old messages may still contain `card`/`actionResolutions` fields; they are display-only compatibility. If a future migration wants to adopt them into the store, do it once with an explicit marker—do not re-derive on every render.
- Keep collab outgoing receipts notification-only unless a future plan gives them their own canonical card lifecycle.