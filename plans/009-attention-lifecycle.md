# Plan 009: Add Inbox attention lifecycle rules (snooze expiry, pacing, priority reset, effort, PR dedupe)

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-inbox-attention.ts packages/shared/src/bot-inbox.ts packages/shared/tests/bot-inbox-attention.test.ts apps/cli/src/bot/bot-inbox-sweep.ts apps/cli/src/bot/bot-inbox-service.ts apps/cli/src/bot/bot-runtime-service.ts apps/cli/src/lib/lody-fleet.ts`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: L
- **Risk**: MED
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md, plans/007-unify-producers-cleanup.md, plans/008-domain-owned-cards.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

DevinBot's Inbox is not just a list; it keeps the queue honest over time:
- snoozed cards return and wake the Bot when due;
- stale priorities reset after 24 hours so an agent cannot permanently pin a card by rewriting it;
- automatic pacing holds low-priority non-protected cards beyond the top three without losing them;
- `effort` escalates from real subject size instead of agent optimism;
- one PR has one open actionable card, with `headSha/base` guards on merge approvals.

These are the rules that make a "Needs you" queue a product instead of a pile of notifications. This plan implements them over the Plan 001/002 store and the Plan 008 domain cards, with deterministic clocks and no network.

## Current state

Read these files before editing:

- `packages/shared/src/bot-inbox.ts` — card fields from Plan 001: `priority` (-50..50), `isBlocking`, `urgency`, `effort`, `engagementSource`, `engagedAt`, `priorityChangedAt`, `snoozeUntil`, `automaticallyHeld`, `subject`, `status`, `resolution`; helpers `applyAgentInboxMutation`, `applyHumanInboxAction`, `sortBotInboxCards`, `selectPrunableBotInboxCardIds`.
- `apps/cli/src/bot/bot-inbox-service.ts` — Plan 002 create/update/adjust/snooze/close and Plan 007/008 domain guards; the place to enforce effort escalation and PR dedupe on writes.
- `apps/cli/src/bot/bot-inbox-sweep.ts` (create in this plan) — periodic runtime sweep owned by the daemon; model lifecycle on `apps/cli/src/bot/bot-child-watchdog.ts` (`makeBotChildWatchdog`, Effect v4 `Schedule.spaced`, semaphore-serialized `scanOnce`, scope-owned interruption). Read `.agents/skills/effect-ts/SKILL.md` before writing Effect lifecycle code.
- `apps/cli/src/bot/bot-runtime-service.ts` and `apps/cli/src/lib/lody-fleet.ts` — runtime start/stop wiring for `BotChildWatchdog`, `BotCollabRequestService`, `BotInboxService`; wire the sweep and dispose it with the runtime.
- `apps/cli/src/bot/bot-turn-enqueue.ts` — `enqueueBotSessionTurn` for deterministic snooze-due wake; operation id must be deterministic per card + due time.
- `apps/cli/src/bot/bot-catalog.ts` — `readWorkspaceBotsFromRepo`/`withFlockDocWrite` patterns and retention pruning.
- `packages/components/src/inbox/sources/bot-inbox-detail-view.tsx` — Plan 006 hides snoozed cards; expired snoozes become active via this daemon sweep, not renderer timers.

Repo conventions:

- All timers/periodic work must use injected clocks or fake timers in tests; no real sleeps or scheduler luck. Effect lifecycle code follows `bot-child-watchdog.ts` and the Effect skill.
- The daemon is the only writer to `{workspaceId}:bi:{userKey}`; UI does not implement pacing/snooze expiry.
- Protected cards (blocking, permission, secret) are never auto-held; active human snoozes are distinct from `automaticallyHeld`.
- A sweep must be idempotent: repeated scans with the same clock produce no writes and no duplicate wakes.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0 |
| CLI typecheck | `pnpm --filter lody typecheck` | exit 0 |
| Shared tests | `pnpm --filter @lody/shared test -- tests/bot-inbox-attention.test.ts tests/bot-inbox.test.ts` | all pass |
| CLI tests | `pnpm --filter lody test -- src/bot/bot-inbox-sweep.test.ts src/bot/bot-inbox-service.test.ts src/bot/bot-inbox-service.test.ts` | all pass |
| Format | `pnpm exec oxfmt --write <changed ts files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |
| Docs | `pnpm run docs check` | exit 0 |

## Suggested executor toolkit

- Read `.agents/skills/effect-ts/SKILL.md` before writing the sweep lifecycle; follow `apps/cli/src/bot/bot-child-watchdog.ts` for scope/finalizer ordering.
- Follow `.agents/skills/failure-containment-review/SKILL.md` if you touch teardown/readiness wiring.

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-inbox-attention.ts` (create; pure rules)
- `packages/shared/src/bot-inbox.ts` (extend `subject` with optional `headSha`, `base`, `mergeMethod` if not already present; export helpers)
- `packages/shared/src/index.ts` (export new module)
- `packages/shared/tests/bot-inbox-attention.test.ts` (create)
- `packages/shared/tests/bot-inbox.test.ts`
- `apps/cli/src/bot/bot-inbox-sweep.ts` (create)
- `apps/cli/src/bot/bot-inbox-sweep.test.ts` (create)
- `apps/cli/src/bot/bot-inbox-service.ts`
- `apps/cli/src/bot/bot-inbox-service.test.ts`
- `apps/cli/src/bot/bot-runtime-service.ts`
- `apps/cli/src/lib/lody-fleet.ts`
- `apps/cli/src/bot/bot-catalog.ts` (only if user doc discovery/prune helpers are needed)
- `apps/cli/src/bot/AGENTS.md`
- `.agents/docs/loro-streams-user-space.md` (only if a doc scope note changes)
- `.agents/notes/implemented/feature/2026-12-30-bot-inbox-first-class.md` / `.zh.md` (append/update the attention rules section; keep bilingual)

**Out of scope** (do NOT touch):

- UI rendering except reading the resulting active/snoozed status; do not add renderer timers.
- Domain settlement logic (Plan 008) except protecting domain cards from pacing/expiry and deduping PR cards.
- Scheduling/automation UI, notifications, public docs, Rust.

## Steps

### Step 1: Implement pure attention rules in shared

Create `packages/shared/src/bot-inbox-attention.ts` with deterministic, injected-now functions (no I/O):

1. `BOT_INBOX_STALE_PRIORITY_MS = 24 * 60 * 60_000`, `BOT_INBOX_PACING_ACTIVE_NON_PROTECTED = 3`.
2. `isProtectedFromPacing(card)`: `card.isBlocking || card.kind === 'permission' || card.kind === 'secret' || card.kind === 'pr_gate'`.
3. `expireDueSnoozedCards(cards, now)`: for each card with `status === 'snoozed'`, `automaticallyHeld !== true`, `snoozeUntil !== undefined && snoozeUntil <= now`, return a copy with `status:'active'`, `snoozeUntil: undefined`, `updatedAt: now`; do NOT change `engagedAt` or `priority`; return `{ cards, due: BotInboxCardDoc[] }`. Idempotent: due list only contains newly active cards.
4. `reconcilePacing(cards, now)`:
   - Consider only `status === 'active'` non-protected cards that are not human-snoozed (`automaticallyHeld` is the pacing marker).
   - Rank non-protected candidates by `priority DESC`, human (`engagementSource === 'human'`) first, `engagedAt DESC`, `id ASC`; keep top `3`.
   - Cards outside top 3 -> `status:'snoozed'`, `automaticallyHeld:true`, `snoozeUntil: undefined`, `updatedAt: now`.
   - Cards currently `status:'snoozed' && automaticallyHeld===true` that now fit in top 3 -> `status:'active'`, `automaticallyHeld:false`, `updatedAt: now`.
   - Protected cards are always active and never count toward the 3; user-snoozed cards (`snoozed && !automaticallyHeld && snoozeUntil`) are untouched until their own expiry.
   - Return only changed cards (or full map + changed ids).
5. `resetStalePriorities(cards, now, opts?: { archivedBotIds?: ReadonlySet<BotId>; failedTreeIds?: ReadonlySet<SessionId> })`:
   - A card is stale when `now - Math.max(card.engagedAt, card.priorityChangedAt ?? card.createdAt) >= 24h`, or its `botId` is in `archivedBotIds`, or its `sourceSessionId` is in `failedTreeIds` (if passed); then reset priority to `0` and set `priorityChangedAt: now`, `updatedAt: now`, preserving status/engagement fields.
   - Only cards with non-zero priority (or stale marker?) need change; return changed cards. Agent updates alone never refresh `engagedAt`; `priorityChangedAt` is set by agent priority changes/adjust.
6. `escalateInboxEffort(input: { kind; effort?; subject?; options? }): BotInboxEffort | undefined`:
   - PR subject with `lineCount > 300` or doc `lineCount > 300` or `pageCount > 4` -> `deep`;
   - an option/action targeting a PR (subject.kind === 'pr' or an action param with `prUrl`/`url`) with `effort === 'quick'` -> `short` (never `quick` for PR review/merge);
   - never downgrade a deeper explicit effort; return undefined when no rule applies.
7. `canonicalInboxPrKey(card): string | null`: for `subject.kind === 'pr'` with safe http(s) url, return lowercase normalized URL (strip trailing slash? keep path; reject non-http); otherwise null.
8. `findOpenPrCardConflict(cards, candidate)`: find another open (`active`/`snoozed`) card for the same user with same `canonicalInboxPrKey`; return conflict when different `botId` or different `subject.headSha`/`base`; return same-card update when same identity.

Tests `packages/shared/tests/bot-inbox-attention.test.ts`:
- snooze expiry with before/at/after boundaries and `automaticallyHeld` ignored;
- pacing top-3/human-first/protected/user-snoozed/unsnooze-when-slot-frees;
- stale priority reset at 24h, archived/failed sets, engagedAt untouched;
- effort escalation rules and no downgrade;
- PR canonical key/conflict rules.

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-inbox-attention.test.ts tests/bot-inbox.test.ts` → all pass.

### Step 2: Enforce effort and PR dedupe on every card write

In `apps/cli/src/bot/bot-inbox-service.ts` (and `bot-catalog` upsert if shared):
- On agent/human create/update of `subject`/`options`, run `escalateInboxEffort` and persist the escalated `effort`; do not allow a caller to lower an escalated `deep` back to `short`/`quick` in the same subject.
- On create/update of a PR card (`canonicalInboxPrKey` non-null), read the user's current cards inside the same flock write and apply `findOpenPrCardConflict`:
  - same canonical PR URL + same bot + same headSha/base -> update that card, not a second card;
  - different bot or different headSha/base -> return a conflict error (`check Needs you before retrying` style) unless the caller is a domain merge path explicitly superseding the old card (Plan 008 domain service can close old card then create new in one write);
  - never have two open cards for the same canonical PR URL/user after a successful write.
- Add tests in `apps/cli/src/bot/bot-inbox-service.test.ts`: effort escalation on create/update; quick+PR option -> short; PR duplicate same identity updates one card; different head/base conflicts; domain supersede closes old and creates new.

**Verify**: `pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts` → all pass.

### Step 3: Add the daemon Inbox sweep with snooze wake

Create `apps/cli/src/bot/bot-inbox-sweep.ts`:

- Model it on `apps/cli/src/bot/bot-child-watchdog.ts`:
  - `makeBotInboxSweep(deps)` with injected `now`, schedule interval (default e.g. 60_000; tests can call `scanOnce(now)` directly), semaphore-serialized scans, scope-owned interruption and a finalizer that clears tracked work first / interrupts scans on dispose.
  - deps include `workspaceId`, `machineId`, `userId` (daemon owner), `manager`, `logger`, `enqueueSessionCheck?`, `readCardsForUser`/`writeCardsForUser` repo helpers, `listBotOwnerUserIds()` (unique daemon user + owners of Bots hosted on this machine from Workspace Flock; verify owner via `readWorkspaceBotsFromRepo`/`verifyWorkspaceBot` and handle missing/archived Bots), and `now`.
- One `scanOnce(now)` per user doc:
  1. Read all cards.
  2. `expireDueSnoozedCards(cards, now)`; for each due card, enqueue a deterministic wake to its `sourceSessionId` (verify target session exists and is Bot-owned) with `operationId = botInboxSnooze:${card.id}:${card.snoozeUntil}` (use the original due timestamp before clearing it; store due timestamp in a local variable) and factual prompt `[Inbox card due: <title> (id: <id>)]` (no workflow instruction); collect results; if enqueue fails, keep the card snoozed? Choose failure semantics: persist active only after successful wake, or persist active and retry wake with same op id on next scan. Prefer: persist active + record a deterministic wake attempt in-memory; next scan with same op id retries enqueue idempotently; tests cover retry without duplicate turn.
  3. `resetStalePriorities` (pass archived Bot ids and failed-tree ids if available; if not available, implement the 24h rule and note the deferred archived/failed reset; do not guess failure state).
  4. `reconcilePacing`.
  5. Write changed cards atomically per user (use `upsertBotInboxCardInRepo`/flock write or a batch helper that validates identity); prune settled retention; if nothing changed, write nothing.
- Wire into `BotRuntimeService` / `lody-fleet` start/stop near `BotChildWatchdog`: start after runtime ready, stop/dispose before runtime teardown; follow existing finalizer ordering rules from failure containment docs.
- Tests `apps/cli/src/bot/bot-inbox-sweep.test.ts` with injected clock and fake repo (no real timers):
  - due snooze moves to active and wakes once with deterministic op id; repeated scan does not duplicate; enqueue failure retries same op id;
  - stale priority reset/pacing changes persist only when needed; protected/user-snoozed untouched;
  - sweep enumerates only local Bot owners + daemon user; missing doc skipped;

**Verify**: `pnpm --filter lody test -- src/bot/bot-inbox-sweep.test.ts` → all pass.

### Step 4: Update docs and final gates

- Update `apps/cli/src/bot/AGENTS.md` with the sweep rules (daemon-only pacing/expiry, injected clock, no renderer timers, protected cards, `operationId` snooze wake).
- Update the bilingual Agent Note (Plan 007) with a short "Attention lifecycle" section: 24h stale priority reset, pacing protected/top-3, snooze expiry wake, effort escalation, PR dedupe; note any deferred archived/failed reset if not wired.
- Run `pnpm run docs status`/`docs check`.

**Verify**:
`pnpm --filter @lody/shared test -- tests/bot-inbox-attention.test.ts tests/bot-inbox.test.ts && pnpm --filter lody test -- src/bot/bot-inbox-sweep.test.ts src/bot/bot-inbox-service.test.ts && pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck && pnpm lint && pnpm run docs check` → exit 0.

## Test plan

- Shared: pure rules boundary cases and idempotency.
- CLI: sweep with injected clock/fake timers; snooze wake deterministic; service effort/PR dedupe.
- No real sleeps/network; use existing test harnesses in `bot-inbox-service.test.ts` / `bot-child-watchdog.test.ts`.

## Done criteria

- [ ] Pure attention helpers exported from `@lody/shared` with tests
- [ ] `BotInboxService` applies effort escalation and one-open-PR dedupe/conflict on writes
- [ ] Daemon sweep runs with injected clock, expires snoozes and wakes with deterministic operation id, resets stale priorities, reconciles pacing, writes only changed cards
- [ ] UI renders resulting active/snoozed state without timers
- [ ] Focused tests + typechecks + `pnpm lint` + `pnpm run docs check` exit 0; no out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- Discovering all local user inbox docs requires a repo API that does not exist (e.g. listing Flock doc ids); report the available API rather than scanning arbitrary docs.
- Effect lifecycle wiring cannot follow `bot-child-watchdog.ts` without touching failure-containment-owned files outside scope; report the required file.
- A background sweep wake cannot target a Bot root session on this machine (e.g. card source session belongs to another machine); skip/report rather than waking the wrong machine/session.
- `subject` currently does not carry `headSha`/`base` and Plan 008's PR guard depends on a different field; coordinate the shared field before adding dedupe.
- A user-snoozed card could be confused with an `automaticallyHeld` card by existing helpers; fix the helper contract in shared before wiring sweep.

## Maintenance notes

- Snooze expiry is a daemon sweep, not a UI timer; if the user opens the app after the laptop was asleep, the next sweep makes the card active and wakes the Bot once with the same deterministic operation id.
- Pacing holds are reversible; never delete held cards. Retention only prunes settled cards via existing `selectPrunableBotInboxCardIds`.
- 24h priority reset uses `GREATEST(engagedAt, priorityChangedAt)`; agent edits to copy must never refresh `engagedAt`, or agents can pin cards forever.