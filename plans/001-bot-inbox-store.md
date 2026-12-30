# Plan 001: Establish the first-class per-human Bot Inbox store

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-inbox.ts packages/shared/src/bot-inbox-flock.ts packages/shared/src/index.ts packages/shared/tests/bot-inbox.test.ts packages/shared/tests/bot-inbox-flock.test.ts .agents/docs/loro-streams-user-space.md packages/shared/src/AGENTS.md`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: none
- **Category**: architecture
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

LodyBot currently derives its attention cards from three unrelated places: `bot_message.card` / `actionResolutions` in session history, `SessionMeta.bot.pendingDecisionAt/Title` in workspace metadata, and localStorage dismissals in the renderer. That cannot port DevinBot's Inbox contract: a card has no durable status, priority, sticky engagement, snooze, or single settlement owner, and cross-conversation cards cannot be listed without opening every Bot session.

This plan establishes the first-class shared contract and Loro/Flock storage that every later plan writes to and reads from. It is intentionally a foundation layer: no existing UI or tool switches behavior yet, but the new contract must be complete enough that later plans never go back to session-derived card state.

## Current state

Read these files before editing:

- `packages/shared/src/bot-actions.ts` — existing `BotProactiveCardSpec`, `BotActionSpec`, `BotActionResolution`; card content and resolutions currently live on a `bot_message` entry.
  - `BotCardKindSchema = z.enum(['next_step', 'decision', 'review_ready', 'handoff'])`
  - `BotProactiveCardSpecSchema` carries `kind`, `title`, `summary`, `workItemId`, `snapshotTurnBySession`, `actions` (1-6 `BotActionSpec`s).
  - `BotActionResolutionStatusSchema = z.enum(['executed', 'dismissed'])`.
- `packages/shared/src/bot-flock.ts` — existing Loro/Flock storage patterns. Use it as the structural exemplar for the new per-user Inbox doc:
  - `getBotStateFlockDocId(workspaceId, botId)` uses `{workspaceId}:bot:{botKey}`.
  - `BotFlockReadable` / `BotFlockWritable<TKey>` interfaces and `readExactRow`, `jsonEqual`, `apply...FlockEvents` patterns.
  - Existing streams doc table in `.agents/docs/loro-streams-user-space.md` lists `{workspaceId}:bot:{botKey}`, `{workspaceId}:br`, `{workspaceId}:ba`; add the new row there.
- `packages/shared/src/index.ts` — barrel only re-exports modules; current bot exports include `./bot-actions`, `./bot-work-items`, `./bot-requests`, `./bot-flock`.
- `packages/shared/src/AGENTS.md` — Bots contracts section and barrel rule. `packages/shared/src/bot-flock.ts` imports `isPlainRecord`, `normalizeBoundedText`, `normalizeNonNegativeTimestamp` from `./bot-normalize`; match that pattern.
- `packages/shared/tests/workspace-flock.test.ts` — existing fake-Flock test pattern for `getBotStateFlockDocId`, `writeBotWorkItemToBotFlock`, `readBotWorkItemsFromBotFlock`, event application and retention.

Repo conventions:

- Shared package runtime code must live in a module re-exported by `packages/shared/src/index.ts`; the barrel only re-exports and declares types.
- Files that evaluate Loro Mirror schemas retain WASM; this plan adds no Loro Mirror schema, only plain types/Zod and Flock helpers.
- Formatting is `oxfmt`; typecheck with `pnpm --filter @lody/shared typecheck`; tests with `pnpm --filter @lody/shared test -- <files>`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Status | `pnpm run docs status` | exit 0 (read-only report) |
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0, no errors |
| New shared tests | `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts tests/bot-inbox-flock.test.ts` | all pass |
| Format changed files | `pnpm exec oxfmt --write packages/shared/src/bot-inbox.ts packages/shared/src/bot-inbox-flock.ts packages/shared/src/index.ts packages/shared/tests/bot-inbox.test.ts packages/shared/tests/bot-inbox-flock.test.ts` | exit 0 |
| Lint | `pnpm lint` | exit 0 |
| Docs check | `pnpm run docs check` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-inbox.ts` (create)
- `packages/shared/src/bot-inbox-flock.ts` (create)
- `packages/shared/src/index.ts` (add re-export lines)
- `packages/shared/tests/bot-inbox.test.ts` (create)
- `packages/shared/tests/bot-inbox-flock.test.ts` (create)
- `.agents/docs/loro-streams-user-space.md` (add the new stream row)
- `packages/shared/src/AGENTS.md` (add one short Bots rule for the new store)

**Out of scope** (do NOT touch):

- `apps/cli/**`, `packages/components/**`, `packages/views/**` — no tool, RPC, or UI changes in this plan.
- `packages/shared/src/bot-actions.ts`, `bot-session.ts`, `bot-requests.ts` — keep existing contracts untouched until their owning plans rewrite them.
- `packages/shared/src/bot-flock.ts` — reuse its exported `BotFlockReadable` / `BotFlockWritable` types; do not add the inbox room there.
- Do not delete `SessionMeta.bot.pendingDecisionAt/Title` or `bot_message.actionResolutions`; Plan 007 removes them after all producers migrate.

## Steps

### Step 1: Add the canonical Bot Inbox card model

Create `packages/shared/src/bot-inbox.ts`. Export these constants and schemas (names are part of the contract; later plans import them):

```ts
export const BOT_INBOX_CARD_VERSION = 1 as const;
export const BOT_INBOX_CARD_STATUSES = ['active', 'snoozed', 'resolved', 'closed'] as const;
export const BOT_INBOX_CARD_KINDS = [
  'decision', 'approval', 'freeform', 'fyi', 'permission', 'secret', 'pr_gate',
  'review_ready', 'handoff', 'next_step', 'question',
] as const;
export const BOT_INBOX_URGENCIES = ['blocking', 'important', 'low'] as const;
export const BOT_INBOX_EFFORTS = ['quick', 'short', 'deep'] as const;
export const BOT_INBOX_ENGAGEMENT_SOURCES = ['human', 'auto'] as const;
export const BOT_INBOX_PRIORITY_MIN = -50;
export const BOT_INBOX_PRIORITY_MAX = 50;
export const BOT_INBOX_RETENTION_LIMIT = 200;

export type BotInboxCardStatus = typeof BOT_INBOX_CARD_STATUSES[number];
export type BotInboxCardKind = typeof BOT_INBOX_CARD_KINDS[number];
export type BotInboxUrgency = typeof BOT_INBOX_URGENCIES[number];
export type BotInboxEffort = typeof BOT_INBOX_EFFORTS[number];
export type BotInboxEngagementSource = typeof BOT_INBOX_ENGAGEMENT_SOURCES[number];
```

`BotInboxCardDoc` is a `z.infer` type with this shape and limits:

- `v: 1`, `id: string` (1-128, `[A-Za-z0-9_.:-]`), `forUserId: string` (1-200), `botId: BotId`, `sourceSessionId: SessionId`.
- Optional source anchors: `sourceTurnId?: string` (<=200), `sourceMessageId?: string` (<=200), `subjectRef?: string` (<=512, used by domain-owned permission/secret/PR cards).
- `kind: BotInboxCardKind`, `status: BotInboxCardStatus`.
- `priority: number` (default 0, bounded -50..50; preserve fraction up to 1e-6), `isBlocking: boolean` (default false), `urgency: BotInboxUrgency` (default `important`), `effort?: BotInboxEffort`.
- `engagementSource: BotInboxEngagementSource`, `engagedAt: number` (ms), `priorityChangedAt?: number` (ms).
- Snooze fields: `snoozeUntil?: number` (ms), `automaticallyHeld?: boolean`. Valid only when `status === 'snoozed'`; `snoozeUntil` and `automaticallyHeld === true` are mutually exclusive.
- Copy: `title: string` (1-140), `summary?: string` (<=600), `details?: string` (<=8000).
- `options?: BotInboxOption[]` (0-6), each `{ id: string (<=128), label: string (<=80), description?: string (<=240), recommended?: boolean, tone?: 'primary'|'default'|'danger', action?: BotActionSpec }`. Reuse `BotActionSpecSchema` from `./bot-actions` for `action`; this preserves Lody-native client commands and dispatches without a second action system. For `decision`, require 2-4 options and exactly one `recommended: true`; for `freeform`, allow 0-3 options; for `approval`, require 1-3 options with the first/recommended as the primary action when options are present.
- `subject?: { kind: 'pr' | 'doc' | 'change', url?: string, actions?: ('approve_pr' | 'merge')[], filename?: string, lineCount?: number, pageCount?: number, changeKind?: string, requestId?: string, approvalLabel?: string }`.
- `attachments?: BotInboxAttachment[]` (0-8): `{ label: string (<=120), ref: string (<=2048), kind?: 'image' | 'file' | 'link' }`. This plan stores refs opaquely; Plan 004 resolves and validates them.
- `tickets?: string[]` (<=8), `connections?: string[]` (<=8).
- `resolution?: BotInboxResolution`: `{ optionId?: string, note?: string (<=2000), settledBy: 'human' | 'agent' | 'github' | 'host' | 'system', outcome?: 'succeeded' | 'failed' | 'unknown', url?: string, botId?: BotId, prState?: string, status?: string, resolvedAt: number }`.
- Timestamps: `createdAt`, `updatedAt`, optional `resolvedAt`.

Implement and export these pure functions (all must return normalized copies and never mutate input):

1. `normalizeBotInboxCardDoc(raw, fallbackId?)`: returns `BotInboxCardDoc | undefined`; version must be 1; required strings/ids must validate; invalid options/subjects/attachments are rejected per field or bounded (never throw on persisted unknown shapes); optional fields omitted when empty; default `engagementSource: 'auto'`, `engagedAt: createdAt`, `priority: 0`, `isBlocking: false`, `urgency: 'important'` only for newly created docs; for existing persisted docs preserve stored values.
2. `createAgentInboxCardDoc(input)`: validates agent-create shape; forces `engagementSource: 'auto'`, `engagedAt: createdAt`, `status` only `'active' | 'snoozed'`, rejects agent creation of domain kinds (`permission`, `secret`, `pr_gate`, `question`); sets `priorityChangedAt` when priority differs from 0; sets `updatedAt = createdAt`.
3. `applyAgentInboxMutation(existing, patch, now)`: updates only `title`, `summary`, `details`, `options`, `subject`, `attachments`, `tickets`, `connections`, `priority`, `isBlocking`, `urgency`, `effort`, `status` (`active`/`snoozed`), `snoozeUntil`, `resolution` for `close` only (`settledBy: 'agent'`, `status: 'closed'`, `resolvedAt: now`). It MUST NOT change `engagementSource`, `engagedAt`, `forUserId`, `botId`, `sourceSessionId`, `id`, `createdAt`; reject changes to `resolved`/`closed` cards; reject agent close of domain kinds; increment/update `priorityChangedAt` only when priority changes; validate snooze future time and `automaticallyHeld` XOR.
4. `applyHumanInboxAction(existing, action, now)`: actions are `{ kind: 'resolve', optionId?, note?, outcome?, url?, botId?, prState?, status? }`, `{ kind: 'dismiss', reason? }`, `{ kind: 'snooze', until }`, `{ kind: 'unsnooze' }`. All human actions require a valid transition and set `engagementSource: 'human'`, `engagedAt: now`, `updatedAt: now`. Resolve requires `status` active/snoozed, records `status: 'resolved'`, `resolution: { ... , settledBy: 'human', resolvedAt: now }`, and sets `resolvedAt`; if an optionId is given it must exist on a decision/approval/freeform card. Dismiss sets `status: 'closed'`, `resolution: { settledBy: 'human', note: reason, resolvedAt: now }`, and `resolvedAt`. Snooze requires `status === 'active'`, `until > now`, sets `status: 'snoozed'`, `snoozeUntil: until`, `automaticallyHeld: false`. Unsnooze requires `status === 'snoozed'`, sets `status: 'active'`, clears `snoozeUntil` and `automaticallyHeld`. Reject resolving or dismissing `permission`/`secret`/`pr_gate`/`question` through this generic helper (domain settlement owns those).
5. `sortBotInboxCards(cards)`: comparator `priority DESC, isBlocking DESC, engagedAt DESC, id ASC`; helper `selectOpenBotInboxCards(cards)` / `selectPrunableBotInboxCardIds(cards, limit = BOT_INBOX_RETENTION_LIMIT)` (only `resolved`/`closed`, oldest `resolvedAt ?? updatedAt` first; never prune active/snoozed).

Add focused tests in `packages/shared/tests/bot-inbox.test.ts` covering:
- normalization defaults, invalid shapes, length/priority/option validation;
- decision requires 2-4 options and exactly one recommended; freeform 0-3;
- agent mutation cannot move `engagementSource`/`engagedAt` or alter required identity fields; agent cannot close domain kinds; resolved/closed immutable;
- human resolve/dismiss/snooze/unsnooze transitions and sticky engagement; snooze XOR; future snooze; invalid transitions throw/return failure as implemented;
- sort order with equal priority/blocking/timestamps; retention prunes only settled oldest first.

**Verify**: `pnpm --filter @lody/shared typecheck && pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts` → exit 0, all new tests pass.

### Step 2: Add the per-user Bot Inbox Flock document

Create `packages/shared/src/bot-inbox-flock.ts`.

- Export `BOT_INBOX_FLOCK_STREAM_SEGMENT = 'bi'`.
- Export `getBotInboxFlockDocId(workspaceId: WorkspaceId, userKey: string): string` returning `${workspaceId}:bi:${encodedKey}`. Encode `userKey` as URL-safe base64url (follow `encodeBotFlockKey` in `bot-flock.ts` for the alphabet and validation; reject empty user keys). Validate the result with `isValidLoroStreamsResourceId` and throw on invalid input.
- Export `parseBotInboxFlockDocId(docId)` returning `{ workspaceId, userKey } | null`, rejecting malformed/non-canonical keys.
- Export key helper `botInboxFlockKeys = { card: (cardId: string) => ['card', cardId] as const }`.
- Export `BotInboxCardRow = { key: ['card', string], value: BotInboxCardDoc }`.
- Export `readBotInboxCardsFromFlock(flock: BotFlockReadable): Record<string, BotInboxCardDoc>` scanning prefix `['card']`, normalizing each row and keying by doc id.
- Export `writeBotInboxCardToFlock(flock: BotFlockWritable<readonly ['card', string]>, card: BotInboxCardDoc): boolean` and `deleteBotInboxCardFromFlock` following `writeBotWorkItemToBotFlock` / `deleteBotWorkItemFromBotFlock` (`readExactRow`, `jsonEqual`, no-op when unchanged, `flock.set/delete` + `flock.commit`).
- Export `applyBotInboxCardFlockEvents(previous, events)` following `applyBotWorkItemFlockEvents`: clone only on first changed row; ignore malformed rows; delete rows on `value === undefined`; return previous reference when nothing changed.
- Export `selectPrunableBotInboxCardIds` wrapper or re-export from `bot-inbox.ts`.

Add tests in `packages/shared/tests/bot-inbox-flock.test.ts` modeled after `packages/shared/tests/workspace-flock.test.ts`:
- doc id round-trip for ordinary and colon-containing user keys; different users get different doc ids and all start with `{workspaceId}:`;
- write/read/update/no-op/delete; event apply add/update/delete/malformed/unchanged; no mutation of previous map.

**Verify**: `pnpm --filter @lody/shared typecheck && pnpm --filter @lody/shared test -- tests/bot-inbox-flock.test.ts tests/workspace-flock.test.ts` → exit 0.

### Step 3: Export and document the new contract

- In `packages/shared/src/index.ts`, add `export * from './bot-inbox';` and `export * from './bot-inbox-flock';` next to the existing bot exports. Follow the barrel rule; no runtime code in `index.ts`.
- In `.agents/docs/loro-streams-user-space.md`, add a table row after `{workspaceId}:bot:{botKey}`:
  `| Bot per-user Inbox | `{workspaceId}:bi:{userKey}` | `getBotInboxFlockDocId` in [`bot-inbox-flock.ts`](../../packages/shared/src/bot-inbox-flock.ts) |`
  and mention that per-user inbox docs live in the same workspace space and are opened only for the authenticated user.
- In `packages/shared/src/AGENTS.md` under `## Bots`, add one sentence: `Bot Inbox card state lives in the per-user `{workspaceId}:bi:{userKey}` Flock doc through `bot-inbox.ts` / `bot-inbox-flock.ts`; never make `bot_message.actionResolutions`, `SessionMeta.bot.pendingDecision*`, or renderer localStorage the authoritative card state.` Keep the paragraph style of the file; if the AGENTS word budget is at its ceiling, put the binding stream/store sentence in `.agents/docs/loro-streams-user-space.md` instead and report the ceiling rather than compressing another rule or raising the budget silently. Do not add a note yet (Plan 007 adds the final durable note).

**Verify**: `pnpm exec oxfmt --write packages/shared/src/bot-inbox.ts packages/shared/src/bot-inbox-flock.ts packages/shared/src/index.ts packages/shared/tests/bot-inbox.test.ts packages/shared/tests/bot-inbox-flock.test.ts && pnpm --filter @lody/shared typecheck && pnpm lint` → exit 0.

### Step 4: Run the final gates

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts tests/bot-inbox-flock.test.ts tests/workspace-flock.test.ts && pnpm run docs check` → exit 0, `docs check` reports no new errors.

## Test plan

- New file `packages/shared/tests/bot-inbox.test.ts`: normalization, validation limits, option rules, agent/human transition matrices, sticky engagement invariant, snooze XOR/future, immutable settled rows, sorting, retention.
- New file `packages/shared/tests/bot-inbox-flock.test.ts`: doc id encoding/parsing, read/write/delete/no-op, immutable event application, malformed rows ignored.
- Structural pattern: `packages/shared/tests/workspace-flock.test.ts` for fake Flock and event assertions; `packages/shared/tests/bot-actions.test.ts` (if absent, follow `packages/shared/tests/workspace-flock.test.ts` normalization style) for schema normalization.
- Verification: `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts tests/bot-inbox-flock.test.ts` → all pass, including the new tests.

## Done criteria

- [ ] `packages/shared/src/bot-inbox.ts` and `bot-inbox-flock.ts` exist and are exported from `packages/shared/src/index.ts`
- [ ] `pnpm --filter @lody/shared typecheck` exits 0
- [ ] `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts tests/bot-inbox-flock.test.ts tests/workspace-flock.test.ts` exits 0
- [ ] `pnpm lint` exits 0
- [ ] `pnpm run docs check` exits 0 and `.agents/docs/loro-streams-user-space.md` names `{workspaceId}:bi:{userKey}`
- [ ] No files outside the Scope list are modified (`git status --short`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back if:

- `BotFlockReadable` / `BotFlockWritable` in `packages/shared/src/bot-flock.ts` do not expose the scan/set/delete/commit shape assumed here, or adding the new module requires editing `bot-flock.ts` beyond imports.
- `isValidLoroStreamsResourceId` rejects `{workspaceId}:bi:<encodedKey>` for valid workspace ids/user keys (do not weaken stream validation).
- Existing shared tests already define a conflicting `bot-inbox` module or type names.
- You find an existing active note or Spec that owns this exact decision; update it instead of inventing a parallel one (report the path).

## Maintenance notes

- Plans 002-007 import `BotInboxCardDoc`, the transition helpers, and the Flock doc helpers. Do not add a second card state shape in `bot-actions.ts` or `SessionMeta`.
- `BOT_INBOX_RETENTION_LIMIT` bounds only settled rows; if active/snoozed growth becomes a sync-size problem, add pacing/archiving in a later change rather than deleting open cards.
- Legacy `bot_message.actionResolutions`, `SessionMeta.bot.pendingDecision*`, and localStorage collab dismissals remain readable until Plan 007 removes them; do not grow them further.