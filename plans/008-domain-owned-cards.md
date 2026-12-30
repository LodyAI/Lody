# Plan 008: Add domain-owned permission and PR cards on the unified Inbox contract

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-inbox.ts packages/shared/src/bot-inbox-domain.ts apps/cli/src/bot/bot-domain-card-service.ts apps/cli/src/bot/bot-inbox-service.ts apps/cli/src/lib/message-handler.ts apps/cli/src/lib/lody-fleet.ts packages/components/src/inbox/sources/bot-inbox-detail-view.tsx packages/components/src/components/bot/use-bot-action-executor.ts`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md, plans/007-unify-producers-cleanup.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

DevinBot's `Needs you` queue includes cards whose settlement is owned by a domain, not a generic decision:
- `permission` cards are settled by answering the live ACP deferred request; if the runner dies, the host closes the card;
- PR merge/review gates are settled by GitHub/PR facts with a `headSha` guard and conflict withdrawal;
- secret cards are settled by a protected credential form, never by chat.

Lody already has live permission prompts (`usePendingInteractions`/`FloatingPermissionRequest`), child permission cards, and PR merge actions in `use-bot-action-executor.ts`, but they do not appear in the unified Bot Inbox and rely on separate UI state. This plan adds domain-owned adapters on top of the Plan 007 Inbox contract, keeping each domain's single legitimate settlement path and rejecting generic resolve on domain cards.

**Secret scope decision:** Lody keeps connector credentials in its existing native `ConnectorSetupDialog`/local auth flow. Do not add an agent-facing secret request/vault card in this plan; if a later product decision needs one, it must be a separate security-reviewed plan. A `BotInboxCardDoc` with `kind:'secret'` or `subjectRef:'secret:...'` must reject generic resolve/dismiss and remain uncreatable by `lody_bot_inbox`.

## Current state

Read these files before editing:

- `packages/components/src/components/sessions/use-pending-interactions.ts` — `session/list-interactions` and `session/respond-interaction` live transport used by executing CLI; maps pending entries with `interactionId`, `turnId`, `permission`, `askQuestionMeta`.
- `packages/components/src/components/sessions/floating-permission-request.tsx` and `packages/components/src/components/sessions/ask-user-question-card.tsx` — existing permission/question response UI and `usePermissionResponse` pattern.
- `packages/components/src/components/bot/bot-child-attention-cards.tsx` — child session permission/question cards; it calls `usePermissionResponse`/`dispatchTextToChildSession` for child attention. Keep live prompt rendering; reuse its response semantics when a canonical permission card points at a child interaction.
- `apps/cli/src/lib/message-handler.ts` — creates/handles permission and ask-question interactions; grep `requestPermission`, `pendingInteractions`, `requestKind` around lines 13965-14240 and the interaction response path. This is where a Bot/child permission request transitions from pending to answered/cancelled.
- `packages/shared/src/bot-inbox.ts` (Plans 001-007) — `BotInboxCardKind` includes `permission`/`secret`/`pr_gate`? If `pr_gate` is not in the kind list after Plan 007, extend it here and update `createAgentInboxCardDoc` to reject agent creation of all domain kinds.
- `apps/cli/src/bot/bot-inbox-service.ts` — domain cards must be rejected by `handleAction` generic `resolve`/`dismiss` based on kind and `subjectRef` prefix; reuse its writer helpers for domain sync.
- `packages/components/src/components/bot/use-bot-action-executor.ts` — `BOT_CLIENT_COMMANDS.githubPrMerge`/`githubPrReady`/`githubPrClose` use `githubFetchPullRequestDetails` and pass `sha: prDetails.headSha` to `githubMergePullRequest`; `resolvePrTarget` resolves session/PR url. This is the existing PR settlement path.
- `packages/components/src/inbox/sources/bot-inbox-detail-view.tsx` (Plan 006) — currently shows non-actionable domain kinds as a quiet message; extend it with domain-specific rendering/actions.
- `packages/shared/tests/` patterns: `bot-inbox.test.ts`, `bot-requests.test.ts`; CLI `bot-inbox-service.test.ts`; components tests for floating permission/question cards (`packages/components/tests/permission-prompt.test.tsx`, `channel-connector-ui.test.tsx` as style references).

Repo conventions:

- One legitimate settlement writer per card kind:
  - permission → existing ACP interaction response path (`session/respond-interaction` / `usePermissionResponse`) then domain sync closes/resolves the card;
  - PR gate/merge → existing GitHub PR action path with current `headSha`; conflict/closed PR closes/withdraws the card; never generic `session/bot-inbox resolve`;
  - secret → no card creation; existing native credential flows only.
- Do not create a second interactive prompt for a pending permission that already renders in the transcript/floating prompt; the Inbox card is a synchronized projection (or a card synced on request and closed on answer), not a fork of the interaction state.
- Any new async sweep must use injected clocks/fake timers in tests; no real sleeps.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0 |
| CLI typecheck | `pnpm --filter lody typecheck` | exit 0 |
| Components typecheck | `pnpm --filter @lody/components typecheck` | exit 0 |
| Shared tests | `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts` | all pass |
| CLI tests | `pnpm --filter lody test -- src/bot/bot-domain-card-service.test.ts src/bot/bot-inbox-service.test.ts src/mcp/daemon-session-tools.test.ts` | all pass |
| Components tests | `pnpm --filter @lody/components test -- tests/bot-inbox-detail.test.tsx tests/permission-prompt.test.tsx` | all pass |
| Format | `pnpm exec oxfmt --write <changed ts/tsx files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-inbox.ts`
- `packages/shared/src/bot-inbox-domain.ts` (create; parsers for `subjectRef` domain prefixes and domain card helpers)
- `packages/shared/src/index.ts` (export new module)
- `packages/shared/tests/bot-inbox.test.ts`
- `apps/cli/src/bot/bot-domain-card-service.ts` (create)
- `apps/cli/src/bot/bot-domain-card-service.test.ts` (create)
- `apps/cli/src/bot/bot-inbox-service.ts`
- `apps/cli/src/bot/bot-inbox-service.test.ts`
- `apps/cli/src/bot/bot-catalog.ts` (only if domain sync needs repo helpers)
- `apps/cli/src/lib/message-handler.ts`
- `apps/cli/src/lib/lody-fleet.ts`
- `apps/cli/src/bot/bot-runtime-service.ts` (only if service wiring mirrors collab/inbox)
- `apps/cli/src/mcp/daemon-session-tools.test.ts`
- `packages/components/src/inbox/sources/bot-inbox-detail-view.tsx`
- `packages/components/src/components/bot/use-bot-action-executor.ts`
- `packages/components/src/components/bot/bot-child-attention-cards.tsx` (only if reusing/shared permission detail; keep visual behavior)
- `packages/components/tests/bot-inbox-detail.test.tsx`
- `packages/components/tests/permission-prompt.test.tsx` (only if shared response helper tests)
- `packages/components/src/components/bot/AGENTS.md`, `packages/components/src/inbox/AGENTS.md`, `apps/cli/src/bot/AGENTS.md`

**Out of scope** (do NOT touch):

- `apps/cli/src/automations/connectors/**` secret storage/connector credential dialogs — Lody's existing secret flow stays.
- `packages/components/src/components/sessions/floating-permission-request.tsx` ACP response contract unless a small shared helper extraction is required; do not rewrite the live interaction transport.
- Snooze expiry, priority reset, pacing, effort escalation, PR dedupe — Plan 009.
- Rust (`apps/cli-rs/**`) — explicitly out of scope.

## Steps

### Step 1: Add domain subjectRef/kinds helpers and guards

In `packages/shared/src/bot-inbox-domain.ts`:
- Add `BOT_INBOX_DOMAIN_REF_PREFIXES = { permission: 'interaction:', secret: 'secret:', collab: 'collab_request:', pr: 'pr:' }` and `parseBotInboxDomainRef(subjectRef)` returning `{ kind: 'permission'|'secret'|'collab'|'pr', idParts... } | null`.
- Add helpers:
  - `isAgentManageableInboxKind(kind)`: false for `permission`, `secret`, `pr_gate`, `question`;
  - `isGenericSettleAllowed(card)`: false when kind is domain-owned or `subjectRef` has a domain prefix; true only for agent/decision/approval/freeform/fyi/next_step/review_ready/handoff cards with no domain ref;
  - `buildPermissionSubjectRef(sessionId, interactionId)` / `parsePermissionSubjectRef(ref)`; `buildPrSubjectRef(sessionId, prUrl)` / `parsePrSubjectRef(ref)` (URL must be safe http(s)).
- Ensure `BotInboxCardKind` includes `permission`, `secret`, `pr_gate` (and `question` as already in Plan 001); `createAgentInboxCardDoc` rejects domain kinds; `applyHumanInboxAction` rejects resolve/dismiss for domain cards. Update `bot-inbox.test.ts`.

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts` → all pass.

### Step 2: Sync live permission interactions to canonical cards

Create `apps/cli/src/bot/bot-domain-card-service.ts` (or extend `BotInboxService` with domain methods; prefer a separate service using the same repo helpers/wake rules):

```ts
interface BotDomainCardServiceDeps {
  workspaceId: WorkspaceId;
  machineId: MachineId;
  userId: string;
  manager: LoroDocumentManager;
  logger: Logger;
  now?: () => number;
  enqueueSessionCheck?: (sessionId: SessionId) => void;
}
```

Implement:
- `syncPermissionRequest(args: { session: SessionMeta; interactionId: string; turnId?: string; toolCallKind?: string; title?: string; summary?: string; subject?: string })`:
  - Only for Bot-owned sessions accessible to `deps.userId` (main Bot or child session; resolve owner/target for wake).
  - Upsert one card per `(sessionId, interactionId)`: `id = 'perm_' + hash(sessionId + ':' + interactionId)`? Use deterministic id so retries update one card; `kind: 'permission'`, `subjectRef: buildPermissionSubjectRef(sessionId, interactionId)`, `status: 'active'`, `isBlocking: true`, `urgency: 'blocking'`, `engagementSource: 'auto'`, `title` from tool kind/title, `summary` from subject (bounded), `sourceSessionId: session.id`, `botId: resolved bot id`, `forUserId: deps.userId`. Do not wake the Bot when creating a permission card (the live ACP request is already waiting; UI may notify via Inbox Peek).
  - When an existing card already exists for that interaction, update copy/urgency only; do not reset human engagement or duplicate.
- `settlePermissionInteraction(args: { sessionId: SessionId; interactionId: string; outcome: 'approved'|'rejected'|'expired'|'cancelled'; settledBy: 'human'|'host'|'system'; note?: string })`:
  - Find the deterministic card; if active/snoozed set `status:'resolved'` (or `closed` for host abandonment? Choose: answered → `resolved`, outcome succeeded/failed; runner gone/abandoned → `closed`, `resolution.settledBy:'host'`, note), `resolution` with `settledBy`, `outcome`/note, `resolvedAt: now`; do not wake the Bot here because the live interaction response already resumes it.
- Hook into `apps/cli/src/lib/message-handler.ts` at the points where a permission interaction is created and where it is answered/cleared/abandoned; pass minimal tool-call summary only (never raw secrets/tool inputs beyond the existing permission prompt title). Inspect the actual lifecycle before editing; add one sync call per transition, with tests.
- Wire service construction into `lody-fleet.ts`/`BotRuntimeService` near `BotInboxService`; no periodic timer in this plan (sync is event-driven).

Tests `apps/cli/src/bot/bot-domain-card-service.test.ts`:
- create permission card is idempotent (same session+interaction one card);
- answer resolves card with human+outcome; expiry/abandon closes with host; duplicate settlement idempotent;
- generic `BotInboxService.handleAction` rejects resolve/dismiss on `kind:'permission'`/`subjectRef:'interaction:'`;
- foreign user/session rejected.

**Verify**: `pnpm --filter lody test -- src/bot/bot-domain-card-service.test.ts src/bot/bot-inbox-service.test.ts` → all pass.

### Step 3: Render/answer permission cards in the Inbox detail

Extend `packages/components/src/inbox/sources/bot-inbox-detail-view.tsx`:
- Parse `card.subjectRef` with `parsePermissionSubjectRef`; for a permission card:
  - render title/summary/tool kind/subject similarly to `bot-child-attention-cards.tsx`/`FloatingPermissionRequest`;
  - render the three honest options (`allow_once`, `allow_always`, `reject_once`) using the existing permission response contract; call the existing `usePermissionResponse`/`requestSessionInteractions` path for the interaction's owning session (`sessionId` from subjectRef), not the generic inbox resolve RPC;
  - show in-flight and error states; keep the card open on failure; on successful response, wait for the store card update to disappear/settle (or call a local refresh); never pretend the card settled before the interaction answer is accepted.
- For a PR/merge card (`kind:'pr_gate'` or `subject.kind === 'pr'` with merge action): render PR subject summary/url and bind actions to the existing `use-bot-action-executor` command path; do not render generic resolve.
- For `kind:'secret'` or `subjectRef:'secret:'`: show a quiet message pointing at the native credential flow; no input field in chat/Inbox; generic resolve rejected.
- Update `packages/components/tests/bot-inbox-detail.test.tsx` for permission/PR/secret rendering and interaction response call; update `permission-prompt.test.tsx` if shared helper changes.

**Verify**: `pnpm --filter @lody/components test -- tests/bot-inbox-detail.test.tsx tests/permission-prompt.test.tsx` → all pass.

### Step 4: Add PR/merge gate settlement guard

In `packages/components/src/components/bot/use-bot-action-executor.ts`:
- Ensure PR merge action uses the live PR `headSha` and rejects stale/missing details; if merge/close/ready succeeds or PR becomes closed/merged, update the canonical card (if `inboxCardId` is present) via `session/bot-inbox` domain action? Define a **domain-only** RPC action or a daemon notification:
  - Prefer: the existing PR action runs in the renderer; after success call a new domain action on `session/bot-inbox` (extend `BotInboxHumanActionSchema` with `{kind:'domain-settle', cardId, settledBy:'human'|'github', outcome, note?}` only allowed for `pr_gate`/`subjectRef:'pr:'`, or add a separate helper in `BotDomainCardService`). If adding an action, strict schema + daemon validates PR card subject and update; do not allow it for permission/secret.
  - On PR conflict/closed/merged fact, if the PR fact source is already available in UI (`SessionPullRequestView` status/mergeable), sync card state; if no reliable fact source exists, STOP and report instead of guessing from UI state.
- Add tests: stale head refuses merge, success resolves card once, conflict/closed closes the card, generic resolve still rejected for PR/permission/secret cards.

**Verify**: `pnpm --filter @lody/components test -- tests/bot-inbox-detail.test.tsx` + focused executor test → all pass.

### Step 5: Final gates and docs

Update `packages/components/src/components/bot/AGENTS.md`, `packages/components/src/inbox/AGENTS.md`, `apps/cli/src/bot/AGENTS.md` with domain-chain rules (permission → ACP interaction response; PR → GitHub facts/action; secret → native flow; no generic resolve; no duplicate card on sync). Update the Plan 007 Agent Note with these domain rules or add a short linked section.

**Verify**:
`pnpm --filter @lody/shared test -- tests/bot-inbox.test.ts && pnpm --filter lody test -- src/bot/bot-domain-card-service.test.ts src/bot/bot-inbox-service.test.ts src/mcp/daemon-session-tools.test.ts && pnpm --filter @lody/components test -- tests/bot-inbox-detail.test.tsx tests/permission-prompt.test.tsx && pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck && pnpm --filter @lody/components typecheck && pnpm lint && pnpm run docs check` → exit 0.

## Test plan

- Shared: domain ref parser, domain kind guards, generic settle rejection.
- CLI: permission card idempotent sync, answer/abandon transitions, no wake on permission sync, foreign session rejection.
- Components: permission/PR/secret detail branches, permission calls existing interaction response not inbox RPC, error keeps card open, PR head-SHA guard/card settlement.
- Patterns: `packages/shared/tests/bot-inbox.test.ts`, `apps/cli/src/bot/bot-inbox-service.test.ts`, `packages/components/tests/permission-prompt.test.tsx`.

## Done criteria

- [ ] Permission interactions create/update one canonical `permission` card per session+interaction and resolve/close via the domain lifecycle; generic inbox resolve/dismiss rejects it
- [ ] Inbox detail answers permission cards through the existing interaction response path; PR/secret domain branches render without generic resolve
- [ ] PR merge/close/ready actions guard `headSha` and update the canonical PR card only on verified outcome
- [ ] No secret card/input is added; existing native connector auth flow untouched
- [ ] Focused shared/CLI/components tests, all three typechecks, `pnpm lint`, `pnpm run docs check` exit 0; no out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- The permission request lifecycle in `message-handler.ts` has no single creation/settlement point; report all call sites instead of hooking multiple paths blindly.
- A permission interaction can exist in a child session whose owning user is not `deps.userId` (shared member Bot); do not write another user's card; report the routing gap.
- There is no durable PR fact source for conflict/closed/merged transitions; report the existing PR meta/action owner rather than inferring from optimistic UI state.
- Adding a domain-settle action to `session/bot-inbox` would conflict with `BotInboxActionSchema` or require touching an out-of-scope shared RPC file; report the exact contract needed.
- A secret requirement appears in the permission/PR path; stop and design it separately.

## Maintenance notes

- Plan 009 adds snooze expiry/pacing/priority reset/effort escalation/PR dedupe; domain cards must participate in those sweeps (`permission` blocking/protected, PR gates deduped by canonical PR subject, secret excluded unless separately added).
- `subjectRef` is domain identity, not display text; keep parsers in `bot-inbox-domain.ts` and never let an agent create a domain prefix.
- Live ACP interaction transport remains the source for pending permission timing; the card is a synchronized attention projection and must not become a second permission state machine.