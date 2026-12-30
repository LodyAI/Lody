# Plan 003: Rewrite the Bot message contract to `message_user` semantics

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-actions.ts packages/shared/src/bot-inbox.ts packages/shared/src/bot-session.ts packages/shared/src/schema.ts packages/shared/src/message-schemas.ts packages/shared/src/ai.ts packages/shared/src/session-doc-schemas.ts packages/shared/src/session-data/history-actions.ts apps/cli/src/mcp/bot-tools.ts apps/cli/src/bot/bot-reply-context.ts apps/cli/src/lib/message-handler.ts packages/components/src/components/bot/`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

`lody_bot_send_message` is currently only a bubble emitter: it accepts markdown, files, a card snapshot, and a thread id. It has no way to say "this message blocks on the user", "replace my previous progress card", "reply to this human message", or "stop spamming me after three unprompted messages". Cards and their resolution also live on `bot_message` rather than in the Inbox store created by Plans 001-002.

This plan makes the Bot tool and history contract match DevinBot's `message_user` behavior while keeping Lody's existing queue/steer/send pipeline untouched. New card messages are backed by the first-class Inbox store; the message carries `inboxCardId`; legacy `card`/`actionResolutions` remain readable only until Plan 007 removes them.

## Current state

Read these files before editing:

- `apps/cli/src/mcp/bot-tools.ts`:
  - `BotSendMessageCardInputSchema` / `BotSendMessageInputSchema` (around lines 340-460) define `markdown`, `attachments`, `threadId`, `card` (`kind`, `title`, `summary`, `workItemId`, `actions`). There are no `replyToMessageId`, `replaces`, `blockOnUser`, `userActionRequired`, `sleep`, or `inboxItems` fields.
  - `applyBotTurnOutput` (around line 958) resolves attachments, resolves `replyTo` with `resolveBotOutboundReplyRef`, normalizes `card` via `normalizeBotProactiveCard`, commits a `bot-output` history action, writes channel delivery, and writes `SessionMeta.bot.pendingDecisionAt/Title`.
  - The response `{ ok: true, messageId, ... }` returns `messageId`, `hasCard`, `actionCount`; keep returning the messageId and add `inboxCardId` when applicable.
- `packages/shared/src/message-schemas.ts` around line 4439: `bot_message` schema has `id`, `body`, `images?`, `files?`, `replyTo?`, `linkedSessionIds?`, `card?`, `actionResolutions?`, `createdAt?`.
- `packages/shared/src/ai.ts` around line 2528 declares the `bot_message` content type; `packages/shared/src/session-doc-schemas.ts` around line 249 validates `bot_message` fields for Loro Mirror.
- `packages/shared/src/session-data/history-actions.ts`:
  - `bot-output` output `kind: 'message'` writes the `bot_message` item around line 403.
  - `bot-action-resolved` writes `actionResolutions` around line 480; it remains for legacy messages until Plan 007.
- `packages/shared/src/bot-actions.ts` owns `BotProactiveCardSpec`, `BotActionSpec`, `BotActionResolution`; keep `BotActionSpec` / intents as action primitives, but stop treating `BotActionResolution` as the card lifecycle.
- `packages/shared/src/bot-session.ts` owns `SessionBotMarker` (`version`, `botId`, `contextKind`, `contextKey`, `pendingDecisionAt`, `pendingDecisionTitle`) and `patchSessionBotMarker`; `packages/shared/src/schema.ts` around line 592 defines the marker type.
- `apps/cli/src/bot/bot-reply-context.ts` around line 510 resolves the outbound `replyTo` reference from the turn's `<reply_context>` and `explicitThreadId`.
- `packages/components/src/components/bot/use-bot-action-executor.ts`:
  - `persistActionResolution` writes `bot-action-resolved` through `sessionStore.sessionData.commands.applyHistoryAction`.
  - `executeBubbleAction` / `submitCardFeedback` / `dismissCard` are the current chat-card action paths; they must also settle via `session/bot-inbox` when the message has `inboxCardId`.
- `packages/components/src/components/bot/bot-action-engine.ts`:
  - `resolveBotProactiveCard` resolves `entry.card` + `actionResolutions`; requests carry `turnId`, `bubbleId`, `action`; add optional `inboxCardId` plumbing from the message entry.
- `apps/cli/src/lib/message-handler.ts` contains the session turn lifecycle where `awaitingUserSince` is set/cleared (grep `awaitingUserSince`; around lines 14389 and 14622). Use that location to clear Bot `userActionRequired`/reset `turnState` when a human turn is accepted.

Repo conventions:

- Shared history schemas are strict for authored input but must tolerate older stored rows; use `.optional()` fields and normalizers like the existing `bot_message` fields.
- Do not add a second send queue or steer path; continue using the existing `useSessionSendPipeline` / `enqueueBotSessionTurn` and deterministic `operationId` rules.
- Agent-facing wake/prompt text carries factual answer data, not workflow checklists.
- Components own no card state; they read/write through shared helpers and the daemon RPC.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0 |
| CLI typecheck | `pnpm --filter lody typecheck` | exit 0 |
| Shared tests | `pnpm --filter @lody/shared test -- tests/message-schemas.test.ts tests/session-history-actions.test.ts tests/bot-actions.test.ts` (use actual file if present; otherwise add `tests/bot-message-contract.test.ts`) | all pass |
| CLI tests | `pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts src/bot/bot-runtime-service.test.ts src/bot/bot-inbox-service.test.ts` | all pass |
| Components tests | `pnpm --filter @lody/components test -- tests/bot-action-engine.test.tsx` (or the existing bot action test) | all pass |
| Format | `pnpm exec oxfmt --write <changed ts/tsx files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-actions.ts`
- `packages/shared/src/bot-inbox.ts`
- `packages/shared/src/bot-session.ts`
- `packages/shared/src/schema.ts`
- `packages/shared/src/message-schemas.ts`
- `packages/shared/src/ai.ts`
- `packages/shared/src/session-doc-schemas.ts`
- `packages/shared/src/session-data/history-actions.ts`
- `packages/shared/tests/message-schemas.test.ts`
- `packages/shared/tests/session-history-actions.test.ts`
- `apps/cli/src/mcp/bot-tools.ts`
- `apps/cli/src/bot/bot-catalog.ts` (only if a delete-card helper is needed for compensation)
- `apps/cli/src/bot/bot-reply-context.ts`
- `apps/cli/src/lib/message-handler.ts`
- `apps/cli/src/bot/bot-system-prompt.md`
- `apps/cli/src/bot/AGENTS.md`
- `apps/cli/src/mcp/daemon-session-tools.test.ts`
- `apps/cli/src/bot/bot-inbox-service.test.ts` (only if card-from-message helper tests belong there)
- `packages/components/src/components/bot/use-bot-action-executor.ts`
- `packages/components/src/components/bot/bot-action-engine.ts`
- `packages/components/src/components/bot/bot-message-stream.tsx`
- `packages/components/src/lib/bot-inbox-client.ts` (create; `sendBotInboxAction` helper modeled on `sendBotSessionControl` in `bot-collab-shared.tsx`)
- `packages/components/tests/` existing bot action test (modify) or create `packages/components/tests/bot-message-contract.test.ts`

**Out of scope** (do NOT touch):

- `packages/components/src/inbox/**` — the new Inbox UI is Plan 006.
- `packages/components/src/components/bot/bot-collab-*`, `bot-child-attention-cards.tsx`, `bot-action-bar.tsx` visual rewrite — Plan 007 migrates producers/rendering.
- Do not remove legacy `actionResolutions` / `pendingDecisionAt` reading yet; Plan 007 owns final deletion.
- Do not change `lody_bot_send_message`'s name; external channel/trigger prompts already use it. Treat it as Lody's `message_user` equivalent.

## Steps

### Step 1: Add new `bot_message` fields and Bot turn-state marker

In `packages/shared/src/message-schemas.ts` (`bot_message` schema) add optional fields:

- `inboxCardId: SharedTrimmedNonEmptyStringSchema.max(128).optional()`
- `inboxItemIds: z.array(SharedTrimmedNonEmptyStringSchema.max(128)).max(16).optional()`
- `replaces: z.array(SharedTrimmedNonEmptyStringSchema.max(128)).max(8).optional()`
- `edited: z.boolean().optional()` (derived/display, written only when replacing)
Keep `card` and `actionResolutions` optional for legacy rows; do not require them for new messages.

Update `packages/shared/src/ai.ts` `bot_message` content type and `packages/shared/src/session-doc-schemas.ts` `bot_message` validator to accept optional `inboxCardId`, `inboxItemIds`, `replaces`, `edited` (string/array/boolean guards; keep old rows valid).

In `packages/shared/src/bot-session.ts` / `schema.ts`:
- Extend `SessionBotMarker` with optional `turnState?: 'working' | 'blocked' | 'sleeping'` and `userActionRequired?: string` (trim/cap 120).
- Extend `createSessionBotMarker` / `patchSessionBotMarker` to preserve and clear these fields with the same `undefined` retains / `null` clears convention as `pendingDecisionAt`.
- Export a small helper `readSessionBotTurnState(meta)` returning `{ turnState, userActionRequired } | null` for status surfaces.
- Add tests in `packages/shared/tests/message-schemas.test.ts` for old rows, all new optional fields, invalid oversized arrays, and `patchSessionBotMarker` preservation/clearing.

**Verify**: `pnpm --filter @lody/shared typecheck && pnpm --filter @lody/shared test -- tests/message-schemas.test.ts` → exit 0.

### Step 2: Add card <-> actions conversion and message-state history support

In `packages/shared/src/bot-actions.ts`:
- Keep `BotActionSpecSchema` / `BotActionIntentSchema` as the single action primitive.
- Add `botCardActionsToInboxOptions(actions, kind)` that maps each `BotActionSpec` to a `BotInboxOption` with `action: spec`, `recommended` only for a decision's first `primary` action (if a decision has no primary, mark the first option recommended; if multiple primary, only the first is recommended), and `botInboxOptionsToCardActions(options)` for rendering. Use stable ids; preserve `tone`/description/id.
- Keep legacy `BotProactiveCardSpec` parsing/normalization for stored rows; do not extend it with lifecycle fields.

In `packages/shared/src/session-data/history-actions.ts`:
- Extend the `bot-output` message output with optional `inboxCardId`, `inboxItemIds`, `replaces`, `edited` and write them onto the appended `bot_message` item in the order they arrived.
- Validate `replaces`: it must contain only earlier `bot_message` ids in the same session history; reject self/duplicate/unknown targets; when applied, mark each target `edited: true`? Do not mutate old bodies; the new message carries `replaces`, and the UI collapses superseded ids.
- Keep `bot-action-resolved` unchanged for legacy messages.

**Verify**: add/extend `packages/shared/tests/session-history-actions.test.ts` for `bot-output` writing the new fields and `replaces`; `pnpm --filter @lody/shared test -- tests/session-history-actions.test.ts` → exit 0.

### Step 3: Extend `lody_bot_send_message` input and validation

In `apps/cli/src/mcp/bot-tools.ts`, extend `BotSendMessageInputSchema` with:

- `replyToMessageId?: string` — target must be a visible human message id in the same session history; reject Bot/system ids with a clear validation error. Extend `resolveBotOutboundReplyRef` in `apps/cli/src/bot/bot-reply-context.ts` to accept an explicit `replyToMessageId` and create the existing `BotReplyRef` target (follow `createBotReplyRef`/`resolveBotOutboundReplyRef` rules).
- `replaces?: string[]` — prior `bot_message` ids in the same session, not already superseded; reject replacement of unknown/non-bot/already-replaced targets (validate from `backend.history` before commit). Set `edited: true` on the new message.
- `blockOnUser?: boolean`, `userActionRequired?: string`, `sleep?: boolean` — mutually consistent (`sleep` and `blockOnUser` cannot both be true; `userActionRequired` only with `blockOnUser`, cap 120). Persist through `patchSessionBotMarker(meta.bot, { turnState, userActionRequired })` after successful commit using the daemon repo (`upsertDocMeta`); `blockOnUser` -> `blocked`, `sleep` -> `sleeping`, otherwise `working` (do not downgrade an existing `blocked`/`sleeping` marker unless the call explicitly changes it; exact rule: `blockOnUser` sets blocked + label, `sleep` sets sleeping, ordinary message sets working and clears label).
- `inboxItems?: string[]` — existing Inbox card ids for the caller user; validate each card exists in the caller's Inbox doc and belongs to the same `botId`; store them as `inboxItemIds` on the message. Do not change the card itself.
- `pinAttachments?: boolean`, `dropAttachments?: boolean` — accept the fields only if Plan 004 has already landed; if Plan 004 is not present in the tree, STOP and report rather than inventing attachment pin semantics. (Plan 004 adds these fields; leave this bullet as a STOP guard for now.)

In `applyBotTurnOutput`:
- Resolve attachments with the existing `resolveOrPrepareSessionAttachments` path unchanged.
- Resolve reply target using the new `replyToMessageId` option; preserve existing thread inheritance.
- Validate replaces/inboxItems/block-sleep before committing anything.
- Enforce background unprompted cap: when `isBotBackgroundContextSession(meta)` is true, count existing `bot_message` items in the current assistant turn (`backend.history`, active `turnId`) and reject a fourth `lody_bot_send_message` call in the same turn with a conflict message explaining to finish the turn or use an Inbox card. Non-background interactive chat is not capped.
- When `card` is present:
  1. Build a `BotInboxCardDoc` using `createAgentInboxCardDoc` / `upsertBotInboxCardInRepo` (Plan 001/002):
     - `id = `card_${randomUUID()}``, `forUserId = daemon.userId`, `botId` from verified `meta.bot.botId`/`resolveVerifiedSessionBot`, `sourceSessionId = sessionId`, `sourceTurnId = turnId`, `sourceMessageId = messageId`.
     - `kind = card.kind ?? 'next_step'`; `title/summary` from card; `options = botCardActionsToInboxOptions(card.actions, kind)`; `priority = 0`, `isBlocking = kind === 'decision' || kind === 'review_ready'`, `urgency = kind === 'fyi' ? 'low' : 'important'`, `status = 'active'`.
     - Persist the card BEFORE committing the history message. If the history commit fails, delete the just-created card best-effort and rethrow; if delete helper is needed add `deleteBotInboxCardInRepo` to `bot-catalog.ts` (scope allows).
     - Commit the `bot_message` with `inboxCardId` AND the legacy `card` snapshot (keeps the existing chat renderer working until Plan 006/007); do NOT write `actionResolutions` for new messages.
     - Do not write `SessionMeta.bot.pendingDecisionAt/Title` for new card messages; the Inbox store is authoritative going forward (leave the old metadata read path for legacy rows until Plan 007).
  2. Return `{ ok: true, messageId, ...(inboxCardId ? { inboxCardId } : {}), ... }`.
- When `card` is absent: unchanged message behavior; still set/replace fields and turn state.

Update `apps/cli/src/bot/bot-system-prompt.md` to describe the new `lody_bot_send_message` capabilities briefly (cards/options, `blockOnUser`/`userActionRequired`, reply/replaces, recovery via Inbox card rather than spam); do not add a long workflow checklist.
Update `apps/cli/src/bot/AGENTS.md` with the new invariants (message cards write the Inbox store first; `replaces` validated; background cap; `inboxItemIds` validated).

Tests in `apps/cli/src/mcp/daemon-session-tools.test.ts` (or a new focused test in scope):
- card message creates an Inbox card in the per-user Flock doc and stores `inboxCardId` on `bot_message`; legacy `actionResolutions` absent;
- replyToMessageId rejects non-human/foreign ids and accepts a prior human turn;
- replaces rejects unknown/already-superseded/self and writes `replaces`/`edited`;
- blockOnUser/sleep write `SessionMeta.bot.turnState`/`userActionRequired` and ordinary message clears them; reset human turn clears them in `message-handler.ts` (add a message-handler unit test or targeted test if existing harness covers it);
- background cap rejects the 4th message in one assistant turn, allows interactive chat;
- inboxItems rejects missing/foreign cards.
**Verify**: `pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts` → all pass.

### Step 4: Settle chat card actions through the Inbox RPC

Add `packages/components/src/lib/bot-inbox-client.ts` exporting `sendBotInboxAction(args)` modeled on `sendBotSessionControl` in `packages/components/src/components/bot/bot-collab-shared.tsx`:
- request `{ type:'session/bot-inbox', machineId, workspaceId, sessionId, action }`, response type `'session/bot-inbox_response'`; return `{ ok, response, error }`.

Update `packages/components/src/components/bot/use-bot-action-executor.ts` and `bot-action-engine.ts`/`bot-message-stream.tsx`:
- Thread optional `inboxCardId` from the `bot_message` entry through `BotBubbleActionExecutionRequest`, `BotCardFeedbackRequest`, `BotCardDismissRequest` (add field to types; pass it where `BotReplyBubble` builds requests).
- When `inboxCardId` exists:
  - action execution: after the action succeeds, call `sendBotInboxAction` with `{kind:'resolve', cardId: inboxCardId, optionId: action.id}` (and `note`/outcome if the action returns a summary) and ONLY write legacy `bot-action-resolved` when the RPC fails? To keep the existing chat renderer consistent until Plan 006, write the legacy resolution as a display cache (best-effort) but treat RPC success as authoritative; if RPC fails, show error/toast and do not present the card as resolved in the new state.
  - custom feedback: send message first as today; on success call `{kind:'resolve', cardId, note: trimmed}`.
  - dismiss: call `{kind:'dismiss', cardId}`; keep legacy cache best-effort.
- When no `inboxCardId` (legacy card): keep current `persistActionResolution` behavior unchanged.
- Do not add new visual card designs here; Plan 006 owns the unified renderer.
- Add a component test covering: message with `inboxCardId` calls the new RPC and writes the legacy display cache on success; RPC failure surfaces an error and does not mark the store resolved.

**Verify**: `pnpm --filter @lody/components typecheck` (or root typecheck command from package scripts) and the focused component test → exit 0.

### Step 5: Final gates

**Verify**:
`pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck && pnpm --filter @lody/components typecheck` → exit 0.
`pnpm --filter @lody/shared test -- tests/message-schemas.test.ts tests/session-history-actions.test.ts && pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts src/bot/bot-runtime-service.test.ts src/bot/bot-inbox-service.test.ts && pnpm --filter @lody/components test -- <focused test files>` → all pass.
`pnpm lint` → exit 0.

## Test plan

- Shared: message schema accepts old rows and new optional fields; rejects malformed `replaces`/`inboxItemIds`; history action writes new bot fields; Bot marker patch preserves/clears turn state.
- CLI: tool validations, card creation ordering/compensation, reply/replaces/inboxItems/background cap, turn-state reset on human input.
- Components: chat action path calls `session/bot-inbox` for messages with `inboxCardId`, preserves legacy path for old messages, and surfaces RPC failure.
- Structural patterns: `apps/cli/src/mcp/daemon-session-tools.test.ts` for Bot tool behavior; `packages/shared/tests/session-history-actions.test.ts` for history actions; existing bot action executor tests for component actions.

## Done criteria

- [ ] `bot_message` supports `inboxCardId`, `inboxItemIds`, `replaces`, `edited` in Zod, TypeScript, and Loro Mirror validator; old rows still parse
- [ ] `lody_bot_send_message` supports `replyToMessageId`, `replaces`, `blockOnUser`, `userActionRequired`, `sleep`, `inboxItems`, and enforces background cap
- [ ] New card messages create a canonical Inbox card first and write `inboxCardId` + legacy `card` snapshot; no new `actionResolutions`
- [ ] Chat card actions with `inboxCardId` call `session/bot-inbox`; legacy card actions still work
- [ ] `pnpm --filter @lody/shared typecheck`, `pnpm --filter lody typecheck`, `pnpm --filter @lody/components typecheck` exit 0
- [ ] Focused tests for shared/CLI/components pass; `pnpm lint` exits 0; no out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- `bot_message` strict schema or `session-doc-schemas.ts` validation cannot accept the new optional fields without breaking old stored rows or another hardcoded switch.
- `message-handler.ts` does not expose a single safe place to reset Bot turn state on human input; report the actual lifecycle location instead of patching multiple paths blindly.
- `resolveBotOutboundReplyRef` cannot validate a human target with the history available at tool time.
- The card store write and history commit cannot be ordered with a safe compensation path (e.g. failure leaves an orphan card that cannot be deleted); report the failure semantics before proceeding.
- Plan 004's attachment pin/drop fields are already present with a conflicting contract.

## Maintenance notes

- Plan 006 replaces the legacy `card` snapshot rendering and the Inbox metadata source; Plan 007 deletes `actionResolutions`, `pendingDecisionAt/Title`, and any transitional dual-write. Keep the transitional writes clearly marked with `TODO(plan-007)` in code comments only where a reader needs the reason.
- `replaces` is display/history supersession; it does not delete old messages. Plan 007 decides whether superseded bubbles are collapsed or hidden in the final renderer.
- The background unprompted cap is per assistant turn in this plan; if later background cycles span multiple turns, move the counter to a durable per-cycle field rather than increasing this cap silently.