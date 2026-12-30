# Plan 005: Add persistent Bot inline questions with answer and withdraw

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- packages/shared/src/bot-question.ts packages/shared/src/message-schemas.ts packages/shared/src/ai.ts packages/shared/src/session-doc-schemas.ts packages/shared/src/session-data/history-actions.ts packages/shared/src/message.ts apps/cli/src/bot/bot-question-service.ts apps/cli/src/mcp/bot-tools.ts apps/cli/src/lib/lody-fleet.ts packages/components/src/components/bot/`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: plans/001-bot-inbox-store.md, plans/002-bot-inbox-daemon.md, plans/003-message-user-contract.md, plans/004-attachment-bundling.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

Lody's ordinary Session has live `ask_user_question` prompts through `usePendingInteractions`, and child Sessions surface questions in `bot-child-attention-cards.tsx`. But the Bot coordinator itself has no persistent `user_question` contract: it uses a proactive card with action buttons as a workaround, so there is no single-open-question invariant, no multi-question/multi-select/freeform model, no withdraw path, and no transcript event that survives an ended turn or CLI restart.

This plan ports DevinBot's inline question contract to LodyBot: at most one open question per Bot root session, 1-6 typed sub-questions with options/freeform/multi-select/optional, explicit `answer`/`skip`/`withdraw`, deterministic wake to the Bot, and durable transcript settlement events. It reuses the existing `AskUserQuestionCard` visual leaf instead of building a second question UI.

## Current state

Read these files before editing:

- `packages/views/src/sessions/ask-user-question-card.tsx`:
  - `AskUserQuestionOption = { label, description?, preview? }`;
  - `AskUserQuestion = { id?, header, question, options, multiSelect, allowCustomAnswer?, isSecret?, note? }`;
  - `AskUserQuestionPermissionMeta = { source, version, allowCustomAnswer, questions, autoResolveAt? }`;
  - `AskUserQuestionAnswers = Record<string, string | string[]>`;
  - modes are `interactive`, `readonly` (with answers), `readonly_pending`; the component renders options, custom answer, pager, cancel/submit.
- `packages/components/src/components/sessions/ask-user-question-card.tsx` — host wrapper wiring `Dialog`, `Tooltip`, markdown renderer and `getServerNow`; use this wrapper for Bot questions.
- `packages/shared/src/acp/ask-user-question.ts` — existing shared helpers/types for ACP question meta and answer keys (`getAskUserQuestionAnswerKey`, `extractAskUserQuestionAnswersFromOutcome`, etc.). Reuse its vocabulary/helpers where applicable; do not duplicate question-key rules.
- `packages/components/src/components/sessions/use-pending-interactions.ts` — live permission/question transport for the executing CLI (`session/list-interactions` / `session/respond-interaction`). This remains the live path for ACP permission/ask_user_question; Bot questions are persistent root-session state and use a separate daemon RPC.
- `packages/components/src/components/bot/bot-child-attention-cards.tsx` — renders `AskUserQuestionCard` for child session questions; it currently answers a child by sending a message after the live interaction. Do not break this rendering; Plan 007 decides if child questions become cards.
- `packages/shared/src/session-data/history-actions.ts` — existing history action switching (`bot-output`, `bot-action-resolved`, etc.) and `historyActionTarget`.
- `packages/shared/src/session-doc-schemas.ts` — Loro Mirror session doc schema. Add a new optional root field `botQuestion` (forward-compatible; older clients ignore unknown root properties). See the file's root-schema comment about adding optional root fields.
- `apps/cli/src/lib/loro/doc.ts` — `SessionDocument` methods such as `upsertBotWorkItem` around line 6191 show how to mutate a SessionDoc root map through the Mirror; add a `setBotQuestion`/`readBotQuestion` equivalent.
- `apps/cli/src/bot/bot-inbox-service.ts` (Plan 002) and `apps/cli/src/bot/bot-turn-enqueue.ts` — the service/deterministic wake pattern to copy for `BotQuestionService`.
- `apps/cli/src/mcp/bot-tools.ts` — `resolveBotToolContext`, `registerSessionTool`, and `applyBotTurnOutput` commit pattern.
- `packages/components/src/components/bot/bot-message-stream.tsx` — Bot transcript renderer; add rendering for the new `bot_question` / `bot_question_settled` items.

Repo conventions:

- One open question per root session is a hard invariant; do not allow a second `lody_bot_question ask` until the first is answered/skipped/withdrawn.
- A question answer is a factual result delivered to the root Bot; never clear the question and then lose the answer if the wake fails. Persist the settlement, then enqueue an idempotent wake; retries reuse the same operation id.
- The UI is a renderer, not the owner: answers go through the daemon RPC; the daemon validates question id, root ownership, and current status.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Shared typecheck | `pnpm --filter @lody/shared typecheck` | exit 0 |
| CLI typecheck | `pnpm --filter lody typecheck` | exit 0 |
| Components typecheck | `pnpm --filter @lody/components typecheck` | exit 0 |
| Shared tests | `pnpm --filter @lody/shared test -- tests/bot-question.test.ts tests/session-history-actions.test.ts tests/local-session-control.test.ts` | all pass |
| CLI tests | `pnpm --filter lody test -- src/bot/bot-question-service.test.ts src/mcp/daemon-session-tools.test.ts` | all pass |
| Components tests | `pnpm --filter @lody/components test -- tests/bot-question-card.test.tsx` (create) | all pass |
| Format | `pnpm exec oxfmt --write <changed ts/tsx files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-question.ts` (create)
- `packages/shared/src/index.ts` (export new module)
- `packages/shared/src/message-schemas.ts`
- `packages/shared/src/ai.ts`
- `packages/shared/src/session-doc-schemas.ts`
- `packages/shared/src/schema.ts` (only if `SessionDocMeta`/`SessionDoc` types need the new root field)
- `packages/shared/src/session-data/history-actions.ts`
- `packages/shared/src/message.ts`
- `packages/shared/src/node/local-session-control.ts`
- `packages/shared/src/node/local-session-control.cjs`
- `packages/shared/tests/bot-question.test.ts` (create)
- `packages/shared/tests/session-history-actions.test.ts`
- `packages/shared/tests/local-session-control.test.ts`
- `apps/cli/src/bot/bot-question-service.ts` (create)
- `apps/cli/src/bot/bot-question-service.test.ts` (create)
- `apps/cli/src/lib/loro/doc.ts`
- `apps/cli/src/mcp/bot-tools.ts`
- `apps/cli/src/bot/bot-tools-policy.ts`
- `apps/cli/src/lib/lody-fleet.ts`
- `apps/cli/src/mcp/daemon-session-tools.test.ts`
- `apps/cli/src/bot/bot-system-prompt.md`
- `apps/cli/src/bot/AGENTS.md`
- `packages/components/src/components/bot/bot-question-card.tsx` (create)
- `packages/components/src/components/bot/bot-message-stream.tsx`
- `packages/components/src/lib/bot-question-client.ts` (create; `sendBotQuestionAction` modeled on `bot-collab-shared.tsx` `sendBotSessionControl`)
- `packages/components/tests/bot-question-card.test.tsx` (create)
- `packages/components/src/components/bot/AGENTS.md`

**Out of scope** (do NOT touch):

- `packages/components/src/components/sessions/use-pending-interactions.ts` and ACP `session/list-interactions` — live CLI permission/ask-question transport stays unchanged.
- `packages/components/src/inbox/**` — Plan 006 adds Inbox projection/detail for question cards if needed.
- Collab requests, child attention card redesign, channel question routing — Plan 007 owns producers.
- Do not add a second `AskUserQuestionCard` visual implementation; wrap the existing component.

## Steps

### Step 1: Define the persistent Bot question contract

Create `packages/shared/src/bot-question.ts`:

```ts
export const BOT_QUESTION_VERSION = 1 as const;
export const BOT_QUESTION_MAX_QUESTIONS = 6;
export const BOT_QUESTION_MIN_OPTIONS = 2;
export const BOT_QUESTION_MAX_OPTIONS = 8;

export type BotQuestionStatus = 'open' | 'answered' | 'skipped' | 'withdrawn';

export type BotQuestionOption = { label: string; description?: string; preview?: string };
export type BotQuestionItem = {
  id: string;                 // stable within this question doc, <=128
  header: string;             // <=60
  question: string;           // <=2000
  options: BotQuestionOption[]; // 0 (freeform) or 2-8
  multiSelect: boolean;
  allowCustomAnswer?: boolean;
  optional?: boolean;
};
export type BotQuestionDoc = {
  v: 1;
  id: string;                 // q_<uuid>, <=128
  sessionId: SessionId;
  status: BotQuestionStatus;
  questions: BotQuestionItem[]; // 1-6
  attachments?: BotInboxAttachment[]; // 0-8, reuse Plan 004 contract
  requestedByTurnId?: string;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
  answers?: Record<string, string | string[]>; // keyed by question id or getAskUserQuestionAnswerKey
  note?: string;              // optional freeform note/skip reason <=2000
};
```

Rules:
- `options.length === 0` is allowed only when the question allows freeform (`allowCustomAnswer !== false`); if options are present require 2-8; `multiSelect` maps to DevinBot `allow_multiple`; `optional` maps to skipped answers allowed.
- `status === 'open'` iff `settledAt` absent; `answered` requires `answers` with at least one answered question; `skipped` requires no answers (or partial optional skips) and optional questions; `withdrawn` requires `settledAt`, no answers. Define exact validation: `answered` records answers for all non-optional questions; `skipped` allows unanswered optional questions; `withdrawn` clears answers.
- Export `normalizeBotQuestionDoc`, `createBotQuestionDoc`, `settleBotQuestionDoc(existing, { status:'answered'|'skipped'|'withdrawn', answers?, note? }, now)`, and `toAskUserQuestionMeta(doc): AskUserQuestionPermissionMeta` that maps to the existing view component shape:
  - `source: 'lody'`, `version: 1`, `allowCustomAnswer: doc.questions.some(q => q.allowCustomAnswer !== false)`, `questions: doc.questions.map(...)` with `multiSelect`, options, `allowCustomAnswer`, `note` not secret.
- Answers are stored as a plain record keyed by question id (or the shared answer-key helper if the view component uses index keys; choose one and use the same key function in UI/service/tests). Do not store both.

Add tests in `packages/shared/tests/bot-question.test.ts`: limits (1-6/0 or 2-8), option/header lengths, required/optional answer rules, settle transitions, toAskUserQuestionMeta shape.

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-question.test.ts` → all pass.

### Step 2: Persist open question state and history events

Extend `packages/shared/src/session-doc-schemas.ts` with an optional root field `botQuestion: botQuestionRootSchema` (a LoroMap with the scalar/string/array fields from `BotQuestionDoc`; answers can be `schema.Any({ required: false, defaultLoroText: false })` because answer values are string|string[]). Update `packages/shared/src/schema.ts` types if `SessionDocMeta` needs `botQuestion?: BotQuestionDoc`. Add a forward-compat test if the existing `packages/shared/tests/session-doc-forward-compat.test.ts` covers root fields (extend it or report if not present).

Extend `packages/shared/src/message-schemas.ts` `MessageContent` union with:
- `bot_question`: `{ type:'bot_question'; id: string; body?: string; questions: BotQuestionItem[]; attachments?: BotInboxAttachment[]; createdAt?: number }` (or derive questions from root state; include the question snapshot in history so old transcript renders without reading root state).
- `bot_question_settled`: `{ type:'bot_question_settled'; questionId: string; status: Exclude<BotQuestionStatus,'open'>; answers?: Record<string, string|string[]>; note?: string; settledAt: number }`.
Update `packages/shared/src/ai.ts` content type union and `packages/shared/src/session-doc-schemas.ts` `historyMessageItemSchema` validator for the new item types (keep unknown-type tolerance).

Extend `packages/shared/src/session-data/history-actions.ts` with:
- `{ kind: 'bot-question-asked'; turnId?: string; question: BotQuestionDoc; body?: string; attachments?: BotInboxAttachment[] }` — appends a `bot_question` item into the open assistant turn (or the active turn target; match `bot-output` behavior and reject when no open turn).
- `{ kind: 'bot-question-settled'; questionId: string; status; answers?; note?; settledAt; settledBy: 'human'|'agent' }` — appends a `bot_question_settled` item to the turn containing the `bot_question` item (or appends a new item to the appropriate turn); idempotent for same status/answers/settledAt; never mutates the original question item.
Update `historyActionTarget`, `planHistoryAction` remaining switches, and `history-selection` if it enumerates action kinds. Add tests in `packages/shared/tests/session-history-actions.test.ts`.

**Verify**: `pnpm --filter @lody/shared typecheck && pnpm --filter @lody/shared test -- tests/session-history-actions.test.ts tests/message-schemas.test.ts` → exit 0.

### Step 3: Add the CLI `BotQuestionService` and deterministic wake

Create `apps/cli/src/bot/bot-question-service.ts` modeled on `BotInboxService`:

- Deps: `workspaceId`, `machineId`, `userId`, `manager`, `logger`, `now?`, `enqueueSessionCheck?`, plus attachment callbacks from Plan 004 if question attachments are resolved.
- Methods:
  - `readQuestion(sessionId): Promise<BotQuestionDoc | null>` via `manager.getOrCreateSessionDoc` / `SessionDocument.readBotQuestion()` (add `readBotQuestion`/`setBotQuestion` to `apps/cli/src/lib/loro/doc.ts` mirroring `upsertBotWorkItem` + state read; keep it O(1), never scan history).
  - `ask({ sessionId, questions, body?, attachments? })`: verify Bot session/owner; reject if an open question exists (including a question in `status:'open'`); resolve attachments with Plan 004 helper before writing; create doc with `id = q_${randomUUID()}`, `requestedByTurnId = daemon.readActiveAssistantTurnId(sessionId)`, set root state via `setBotQuestion`, commit history `bot-question-asked` with question snapshot/body/attachments, set `SessionMeta.bot.turnState='blocked'` + `userActionRequired` (use `patchSessionBotMarker` + `repo.upsertDocMeta`, preserve other fields). Return `{ ok:true, question }`.
  - `cancel({ sessionId, questionId? })`: require open question (and matching questionId if provided); call `settleBotQuestionDoc` with `status:'withdrawn'`, update root state (keep settled doc or clear? Keep the doc with status withdrawn for transcript/answer checks; reject new ask only on `status==='open'`), commit history `bot-question-settled`, clear `SessionMeta.bot.userActionRequired`/set `working`; return `{ ok:true, question }`.
  - `handleAnswer(sessionId, action: {kind:'answer', questionId, answers, note?}|{kind:'skip', questionId, note?})`: read root doc; require open and matching id; validate all non-optional questions answered, optional can be skipped, multi-select values are arrays and single-select strings (match view card answer contract); call `settleBotQuestionDoc`; persist root state, commit settlement history, clear turn state; then enqueue one deterministic wake to the **root** Bot session via `enqueueBotSessionTurn`:
    - `operationId = botQuestionAnswer:${questionId}`;
    - prompt contains only factual answers/note:
      ```
      [Inline question answered: <questionId>]
      <question header>: <answer text(s)>
      note: <note>                // when present
      ```
      For skip: `[Inline question skipped: <questionId>]` + note.
    - If enqueue fails after settlement, return `{ok:false, error}`; retry with identical answers re-runs enqueue with the same operationId and returns ok. If question already settled with same answers/status, retry wake; conflicting answers return conflict error.
  - `handleAction` returns `SessionBotQuestionResponse` (shared).
- Add session-scoped owner checks matching `BotInboxService` (`meta.userId === deps.userId` or verified owner Bot; foreign session rejected).

Tests in `apps/cli/src/bot/bot-question-service.test.ts`:
- ask rejects when open; accepts 1-6 questions and correct option/freeform shapes; writes root state + history + blocked marker;
- cancel clears open and writes `withdrawn`; second cancel/wrong id errors;
- answer validates required/optional/multi; writes settlement + clear marker; enqueues one deterministic wake; retry same answer doesn't duplicate; conflicting answer rejected;
- skip path; foreign session rejected; attachment resolution failure rejects ask without writing.

**Verify**: `pnpm --filter lody test -- src/bot/bot-question-service.test.ts` → all pass.

### Step 4: Register the `lody_bot_question` tool and `session/bot-question` RPC

Shared transport:
- Add `BotQuestionHumanActionSchema` (answer/skip) to `packages/shared/src/bot-question.ts`.
- In `packages/shared/src/message.ts`, add `SessionBotQuestionRequest = {type:'session/bot-question'; machineId; workspaceId; sessionId; action: BotQuestionHumanAction}` and `SessionBotQuestionResponse = {type:'session/bot-question_response'; sessionId; ok; error?; questionId?; question?}`; include in unions.
- Add strict Zod schemas in `message-schemas.ts`; validate both request and response in `local-session-control.ts` and `.cjs`; add cases to `packages/shared/tests/local-session-control.test.ts`.

Tool:
- `apps/cli/src/bot/bot-tools-policy.ts`: add `BOT_QUESTION_TOOL_NAME = 'lody_bot_question'`; allow in `OWNER_PRIMARY_BOT_TOOLS`, `OWNER_SPECIALIST_BOT_TOOLS`, and `MEMBER_BOT_TOOLS` (member uses own shared session doc); do not allow in `trigger`/`channel`/`collab_request` in this plan (background/hidden sessions have no visible answer surface).
- `apps/cli/src/mcp/bot-tools.ts`: register `lody_bot_question` with `action: 'ask' | 'cancel'`, `questions?` (1-6; each `{id?, header, question, options?, multiSelect?, allowCustomAnswer?, optional?}`), `body?` (markdown), `attachments?` (max 8), `questionId?` (cancel). Use `resolveBotToolContext({ toolName, requireBotSession: true })`; check owner/member access; call `BotQuestionService.ask/cancel`; return `{ok, questionId, question}`.
- `apps/cli/src/bot/bot-system-prompt.md`: add one concise line naming `lody_bot_question` for blocking questions and `lody_bot_inbox` for asynchronous cards; do not add a checklist.
- `apps/cli/src/bot/AGENTS.md`: add rules (one open per root; answer persists then wakes; cancel/withdraw; root target; no generic settle).

RPC wiring:
- In `apps/cli/src/lib/lody-fleet.ts`, construct `BotQuestionService` near `BotInboxService`, expose on runtime, and dispatch `session/bot-question` to `runtime.botQuestion.handleAnswer`.
- Add tool exposure/handler tests in `apps/cli/src/mcp/daemon-session-tools.test.ts` (owner/member allowed; trigger/channel/none/collab denied; ask/cancel results, open question conflict).

**Verify**: `pnpm --filter @lody/shared test -- tests/bot-question.test.ts tests/local-session-control.test.ts && pnpm --filter lody test -- src/bot/bot-question-service.test.ts src/mcp/daemon-session-tools.test.ts` → all pass.

### Step 5: Render and answer Bot questions in the Bot transcript

Create `packages/components/src/components/bot/bot-question-card.tsx`:
- Input: a `bot_question` history item (or `BotQuestionDoc`) plus optional settled item; render `AskUserQuestionCard` with:
  - `meta = toAskUserQuestionMeta(questionDoc)` or a compatible meta built from the history item;
  - `mode = interactive` while open and viewing the active Bot conversation: `onSubmit(answers)` / `onCancel` call `sendBotQuestionAction` from `packages/components/src/lib/bot-question-client.ts` (`session/bot-question` RPC), then surface pending/error state; do not optimistically mark settled until RPC success;
  - `mode = readonly` with recorded answers for `bot_question_settled` `answered` / `skipped` states; `withdrawn` shows a quiet settled/withdrawn state or no interactive controls;
  - `mode = readonly_pending` when not the active owner/connection or when the question cannot be answered here.
- `sendBotQuestionAction`: model on `sendBotSessionControl` in `bot-collab-shared.tsx`; request includes `machineId`/`workspaceId`/`sessionId` from the current Bot session; response handled like `BotCollabRequest`.
- In `packages/components/src/components/bot/bot-message-stream.tsx`, render `bot_question` items through `BotQuestionCard`; render `bot_question_settled` items as the settled summary or attach them to the matching question card (do not render duplicate cards if both are in history; choose one: render question card once with latest settlement state and hide the raw settled item). Ensure the stream still hides internal turns and does not let ordinary assistant text become a card.
- Add `packages/components/tests/bot-question-card.test.tsx`: open question renders options/pager; submitting calls RPC with questionId/answers; failed RPC keeps controls and shows error; settled answered/skipped/withdrawn renders read-only state; cancelled/withdraw path.
- Update `packages/components/src/components/bot/AGENTS.md` with the renderer/RPC rule.

**Verify**: `pnpm --filter @lody/components typecheck && pnpm --filter @lody/components test -- tests/bot-question-card.test.tsx` → exit 0.

### Step 6: Final gates

**Verify**:
`pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck && pnpm --filter @lody/components typecheck` → 0.
`pnpm --filter @lody/shared test -- tests/bot-question.test.ts tests/session-history-actions.test.ts tests/local-session-control.test.ts tests/message-schemas.test.ts && pnpm --filter lody test -- src/bot/bot-question-service.test.ts src/mcp/daemon-session-tools.test.ts && pnpm --filter @lody/components test -- tests/bot-question-card.test.tsx` → all pass.
`pnpm lint` → exit 0.

## Test plan

- Shared: question schema limits/validation, open/settled transitions, `toAskUserQuestionMeta`, history actions for ask/settle, RPC schema validation.
- CLI: ask/cancel/answer/skip invariants, one-open enforcement, required/optional/multi answers, attachment failure rollback, deterministic wake and retry, foreign session rejection, tool exposure matrix.
- Components: interactive submit/cancel/error behavior, read-only answered/skipped/withdrawn rendering, no duplicate card for settlement event.
- Patterns: `packages/shared/tests/bot-requests.test.ts`/`bot-inbox.test.ts`; `apps/cli/src/bot/bot-inbox-service.test.ts`; `packages/components/src/components/bot/bot-child-attention-cards.tsx` for `AskUserQuestionCard` usage.

## Done criteria

- [ ] `BotQuestionDoc` contract + `toAskUserQuestionMeta` exported from `@lody/shared`
- [ ] One open question per root enforced in CLI service; history stores `bot_question` and `bot_question_settled`; SessionDoc root `botQuestion` stores current open/settled state
- [ ] `lody_bot_question` `ask`/`cancel` and `session/bot-question` answer/skip RPC wired and validated
- [ ] Answer persists settlement then enqueues `botQuestionAnswer:<questionId>` wake; retries are idempotent and conflicting answers rejected
- [ ] Bot transcript renders interactive/read-only `AskUserQuestionCard` and handles RPC failure without false settlement
- [ ] Shared/CLI/components focused tests + typechecks + `pnpm lint` exit 0; no out-of-scope files changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- `sessionDocSchema` cannot add an optional root `botQuestion` field without breaking existing forward-compat tests or the Rust/Node doc readers in scope (Rust parity is explicitly out of scope; report but do not modify Rust).
- `history-actions.ts` has no safe way to locate/append a settlement event without scanning the whole history (the repo forbids per-write full-history scans); report the existing indexed/window mechanism to use.
- `AskUserQuestionCard` cannot render the Bot question/answer shape without changing its public props in an incompatible way; report the minimal prop extension instead of copying the view.
- A Bot question needs to be answerable from a hidden trigger/channel context; stop and defer that routing rather than exposing a hidden session question with no surface.
- Answer wake target is not the Bot root interactive session (e.g. background context), or `enqueueBotSessionTurn` cannot target it with deterministic `operationId`.

## Maintenance notes

- Plan 006/007 may surface question cards in Inbox/attention; keep the root `botQuestion` state and history settlement items as the single source.
- `AskUserQuestionCard` is reused visually; any future question rendering change must keep `toAskUserQuestionMeta` compatible with the view's `questions`/answer-key rules.
- Live ACP `ask_user_question` (pending interactions) remains a separate channel. Do not merge its transport with `session/bot-question` without rewriting the CLI interaction owner.