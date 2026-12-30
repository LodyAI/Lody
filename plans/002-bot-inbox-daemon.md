# Plan 002: Add the daemon-owned Bot Inbox tool, settlement RPC, and root wake

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md` unless a reviewer dispatched you and owns the index.
>
> **Drift check (run first)**: `git diff --stat 09eb2ebb4a..HEAD -- apps/cli/src/bot/bot-inbox-service.ts apps/cli/src/bot/bot-catalog.ts apps/cli/src/mcp/bot-tools.ts apps/cli/src/bot/bot-tools-policy.ts apps/cli/src/lib/lody-fleet.ts packages/shared/src/bot-inbox.ts packages/shared/src/message.ts packages/shared/src/message-schemas.ts packages/shared/src/node/local-session-control.ts packages/shared/src/node/local-session-control.cjs`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH
- **Depends on**: plans/001-bot-inbox-store.md
- **Category**: feature
- **Planned at**: commit `09eb2ebb4a`, 2026-12-30

## Why this matters

Plan 001 created the durable per-user card store, but nothing can create or settle a card yet. This plan makes the CLI daemon the single owner of card mutations: the Bot agent gets a typed `lody_bot_inbox` tool, the desktop UI gets an authenticated `session/bot-inbox` RPC for human resolve/dismiss/snooze/unsnooze, and answering a card wakes the Bot's root conversation through the existing deterministic `enqueueBotSessionTurn` path.

The split matters: human UI must not write inbox state directly, and an answer must not be "marked resolved" without actually delivering the answer to the Bot. The RPC records the resolution and re-delivers the same deterministic wake on retry, so a partial failure is recoverable instead of silent.

## Current state

Read these files before editing:

- `apps/cli/src/mcp/bot-tools.ts` — Bot MCP tool registration. Key patterns:
  - `resolveBotToolContext({...})` (around line 869) verifies daemon workspace scope, active Bot session, `callerUserId` / `requesterUserId`, and verified `callerBot`.
  - `applyBotTurnOutput` (around line 958) commits `bot-output` history actions and is where `lody_bot_send_message` lives.
  - Tools use the `registerSessionTool(name, { summary, title, description, inputSchema, exemptFromHelp }, handler)` registrar from `apps/cli/src/mcp/session-tool-router.ts`.
- `apps/cli/src/bot/bot-tools-policy.ts` — tool exposure sets:
  - `BOT_SEND_MESSAGE_TOOL_NAME`, `BOT_WORK_ITEM_TOOL_NAME`, etc. are constants; `BACKGROUND_BOT_TOOLS`, `MEMBER_BOT_TOOLS`, `OWNER_SPECIALIST_BOT_TOOLS`, `OWNER_PRIMARY_BOT_TOOLS` are the allowlists.
  - `COLLAB_REQUEST_ALLOWED_MCP_TOOLS` is a strict read-only set; do not add inbox tools there.
- `apps/cli/src/bot/bot-catalog.ts` — daemon Flock helpers:
  - `withFlockDocRead` / `withFlockDocWrite` around lines 118-150 wrap `repo.openFlockDoc(docId)`.
  - `upsertBotWorkItemInRepo` around line 607 shows the atomic read/update/write/retention pattern to copy.
  - `BotWritableFlockDoc` currently intersects WorkItem and collab key types; the Inbox key type must be added without breaking existing helpers.
- `apps/cli/src/bot/bot-collab-request-service.ts` — the class/service pattern to copy:
  - `BotCollabRequestServiceDeps` has `workspaceId`, `machineId`, `userId`, `manager`, `logger`, `now?`, `enqueueSessionCheck?`.
  - `handleAction(sessionId, action)` returns a `session/bot-requests_response` and performs owner checks.
  - `enqueueBotSessionTurn` is imported from `./bot-turn-enqueue`; deterministic `operationId` prefixes prevent duplicate wakes.
- `apps/cli/src/lib/lody-fleet.ts` — local control dispatch:
  - `session/bot-requests` calls `runtime.botCollabRequests.handleAction(message.sessionId, message.action)` around line 2705.
  - `BotCollabRequestService` is constructed and attached to runtime around lines 1937-1983.
- `packages/shared/src/message.ts` — local session control unions: `SessionBotRequestsRequest` / `SessionBotRequestsResponse` around lines 1077-1095; add the new request/response types and include them in the request/response unions.
- `packages/shared/src/message-schemas.ts` — strict `LocalSessionControlRequestSchema` / `LocalSessionControlResponseSchema` around lines 2737 and 2879.
- `packages/shared/src/node/local-session-control.ts` and `packages/shared/src/node/local-session-control.cjs` — both validate incoming control messages (`session/bot-requests` checks around lines 565/972). Update both; `packages/shared/tests/local-session-control.test.ts` imports the `.cjs` copy.
- `apps/cli/src/bot/bot-turn-enqueue.ts` — `enqueueBotSessionTurn` requires workspaceId, machineId, session meta, userId, prompt, deterministic `operationId`, optional attachments, and handles Bot runtime defaults + E2EE signing.
- `apps/cli/src/bot/AGENTS.md` — Bot runtime rules; read before editing.

Repo conventions:

- Errors are plain `Error` with bracketed codes when authorization fails (`[BOT_ACCESS_REVOKED]`) and readable validation messages; match `bot-collab-request-service.ts` and `bot-tools.ts`.
- Domain logic belongs in the CLI daemon/service, not in `packages/components`; tool handlers only validate and delegate.
- New shared transport types live in `packages/shared/src/message.ts` plus strict Zod schemas; do not hand-cast unvalidated payloads.
- Agent-facing wake text is factual result data, not a workflow instruction list.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck CLI | `pnpm --filter lody typecheck` | exit 0 |
| Typecheck shared | `pnpm --filter @lody/shared typecheck` | exit 0 |
| Shared schema tests | `pnpm --filter @lody/shared test -- tests/local-session-control.test.ts tests/bot-inbox.test.ts` | all pass |
| CLI inbox service tests | `pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts` | all pass |
| CLI tool tests | `pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts` | all pass |
| Format | `pnpm exec oxfmt --write <changed ts files>` | exit 0 |
| Lint | `pnpm lint` | exit 0 |

## Scope

**In scope** (the only files you may modify/create):

- `packages/shared/src/bot-inbox.ts` (add `BotInboxActionSchema` and response/request helper types if they belong here)
- `packages/shared/src/message.ts`
- `packages/shared/src/message-schemas.ts`
- `packages/shared/src/node/local-session-control.ts`
- `packages/shared/src/node/local-session-control.cjs`
- `packages/shared/tests/local-session-control.test.ts`
- `apps/cli/src/bot/bot-inbox-service.ts` (create)
- `apps/cli/src/bot/bot-inbox-service.test.ts` (create)
- `apps/cli/src/bot/bot-catalog.ts`
- `apps/cli/src/mcp/bot-tools.ts`
- `apps/cli/src/bot/bot-tools-policy.ts`
- `apps/cli/src/lib/lody-fleet.ts`
- `apps/cli/src/bot/bot-runtime-service.ts` (only if wiring the service mirrors collab service)
- `apps/cli/src/bot/AGENTS.md` (add the new daemon ownership/wake rules)
- `apps/cli/src/bot/bot-system-prompt.md` (one factual sentence naming `lody_bot_inbox`; no workflow essay)

**Out of scope** (do NOT touch):

- `packages/components/**` and `packages/views/**` — UI uses the RPC in Plan 006.
- `packages/shared/src/bot-actions.ts`, `bot-requests.ts`, `bot-session.ts` — other plans own their rewrite.
- Shared-member Specialist Bot Inbox routing: this plan is owner-daemon scoped (`forUserId` must equal the authenticated daemon user). Do not accept a caller-provided `forUserId` or write another user's doc. If a shared member session calls the tool, fail with a clear error.
- Domain-owned card settlement (`permission`, `secret`, `pr_gate`, `question`); generic `resolve` rejects these in this plan.

## Steps

### Step 1: Add shared human-action protocol and the `session/bot-inbox` RPC type

In `packages/shared/src/bot-inbox.ts`, add:

```ts
export const BotInboxHumanActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('resolve'),
    cardId: z.string().trim().min(1).max(128),
    optionId: z.string().trim().min(1).max(128).optional(),
    note: z.string().trim().max(2000).optional(),
    outcome: z.enum(['succeeded', 'failed', 'unknown']).optional(),
  }).strict(),
  z.object({
    kind: z.literal('dismiss'),
    cardId: z.string().trim().min(1).max(128),
    reason: z.string().trim().max(500).optional(),
  }).strict(),
  z.object({
    kind: z.literal('snooze'),
    cardId: z.string().trim().min(1).max(128),
    until: z.number().finite().positive(),
  }).strict(),
  z.object({ kind: z.literal('unsnooze'), cardId: z.string().trim().min(1).max(128) }).strict(),
]);
export type BotInboxHumanAction = z.infer<typeof BotInboxHumanActionSchema>;
```

In `packages/shared/src/message.ts`:

- Add `SessionBotInboxRequest = { type: 'session/bot-inbox'; machineId: MachineId; workspaceId: WorkspaceId; sessionId: SessionId; action: import('./bot-inbox').BotInboxHumanAction }`.
- Add it to `LocalSessionControlRequest`.
- Add `SessionBotInboxResponse = { type: 'session/bot-inbox_response'; sessionId: SessionId; ok: boolean; error?: string; cardId?: string; card?: import('./bot-inbox').BotInboxCardDoc }`; add to `LocalSessionControlResponse`.

In `packages/shared/src/message-schemas.ts`, add strict Zod schemas for both. In `packages/shared/src/node/local-session-control.ts` and `.cjs`, add validation matching the existing `session/bot-requests` pattern:
- request requires strings `machineId`, `workspaceId`, `sessionId`, object `action` with string `kind`;
- response requires `sessionId`, boolean `ok`, optional strings `error`, `cardId`, optional object `card`.

Add tests to `packages/shared/tests/local-session-control.test.ts` for valid/invalid `session/bot-inbox` request/response payloads.

**Verify**: `pnpm --filter @lody/shared test -- tests/local-session-control.test.ts && pnpm --filter @lody/shared typecheck` → exit 0.

### Step 2: Add per-user Inbox repo helpers

In `apps/cli/src/bot/bot-catalog.ts`:

- Extend the writable/readable flock types so the inbox card key shape is accepted without weakening existing `WorkItem`/collab helpers (if a strict generic intersection is awkward, use a narrow helper-local cast matching the existing pattern, and keep `readBotWorkItemsFromRepo` behavior unchanged).
- Create and export:

```ts
export async function readBotInboxCardsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  userId: string | null | undefined
): Promise<Record<string, BotInboxCardDoc>>;
```

using `withFlockDocRead(repo, workspaceId && userId ? getBotInboxFlockDocId(workspaceId, userId) : null, readBotInboxCardsFromFlock, {})`.

- Create and export:

```ts
export async function upsertBotInboxCardInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  userId: string,
  cardId: string,
  updater: (existing: BotInboxCardDoc | undefined) => BotInboxCardDoc
): Promise<BotInboxCardDoc>;
```

Use `withFlockDocWrite` on `getBotInboxFlockDocId(workspaceId, userId)`: read the map, apply `updater`, normalize via `normalizeBotInboxCardDoc`, require `normalized.id === cardId && normalized.forUserId === userId`, write with `writeBotInboxCardToFlock`, and prune settled rows using `selectPrunableBotInboxCardIds` with `BOT_INBOX_RETENTION_LIMIT` (never pruning the just-written id). Return the normalized card.

Tests: extend/add a small test in `apps/cli/src/bot/bot-inbox-service.test.ts` (Step 3) or a repo test file; if you create a separate test file, keep it in scope and add it to the drift check. Cover read fallback on missing repo, upsert update, identity mismatch rejection, retention prune.

**Verify**: `pnpm --filter lody typecheck` → exit 0.

### Step 3: Implement `BotInboxService`

Create `apps/cli/src/bot/bot-inbox-service.ts` following `BotCollabRequestService` structure:

```ts
interface BotInboxServiceDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
}

export class BotInboxService {
  constructor(deps: BotInboxServiceDeps);
  async readCards(): Promise<BotInboxCardDoc[]>;
  async manage(input: BotInboxManageRequest, context: { sessionId: SessionId; meta: SessionMeta; bot: VerifiedWorkspaceBot | null }): Promise<BotInboxManageResult>;
  async handleAction(sessionId: SessionId, action: BotInboxHumanAction): Promise<SessionBotInboxResponse>;
}
```

`BotInboxManageRequest` / `BotInboxManageResult` are local CLI types (export from this file) matching DevinBot's `inbox_manage`: `action: 'list' | 'create' | 'update' | 'adjust' | 'snooze' | 'close'`, `state?: 'open' | 'on_hold' | 'handled' | 'all'`, `itemId?`, `kind?`, `title?`, `summary?`, `details?`, `urgency?`, `isBlocking?`, `effort?`, `priority?`, `delta?`, `options?`, `subject?`, `attachments?`, `tickets?`, `connections?`, `until?`, `reason?`.

Implement:

- `readCards()`: `readBotInboxCardsFromRepo(manager.repo, workspaceId, userId)` then `sortBotInboxCards`.
- `manage('list')`: filter to caller's cards; `open` = active + snoozed? follow DevinBot state mapping: `open` = active; `on_hold` = snoozed; `handled` = resolved + closed; `all` = everything. Return up to 100 newest sorted cards and a warning if truncated.
- `manage('create')`: generate id `card_${randomUUID()}` (or `itemId` only if the caller passes an id? keep agent ids server-generated), `forUserId: deps.userId`, resolve `botId` from verified context Bot or session Bot marker; `sourceSessionId`: current interactive session id when `readSessionBotContextKind(meta) === 'chat'`, otherwise verified Bot `activeSessionId` when available; `sourceTurnId` from `daemon.readActiveAssistantTurnId` only when called from the MCP handler (pass it in context or resolve in tool and pass through); validate with `createAgentInboxCardDoc`; reject if caller's `callerUserId` is present and differs from `deps.userId`; upsert via `upsertBotInboxCardInRepo`; return item.
- `manage('update')`: load card, reject if not found or not owned, apply `applyAgentInboxMutation` (only content/options/subject/attachments/urgency/blocking/effort; do not allow arbitrary status changes here), persist.
- `manage('adjust')`: adjust `priority` by `delta` (bounded `BOT_INBOX_PRIORITY_MIN..MAX`) or `priority` set; update `priorityChangedAt`; persist via agent mutation.
- `manage('snooze')`: requires future `until` (at most 1 year ahead); status -> snoozed, `automaticallyHeld: false`; use agent mutation rules (agent snooze does not change engagement).
- `manage('close')`: requires non-empty `reason`; agent close writes `status: 'closed'`, `resolution: { settledBy: 'agent', note: reason, resolvedAt: now }`, `resolvedAt: now`; reject domain kinds (`permission`/`secret`/`question`/`pr_gate`).
- `handleAction(sessionId, action)`:
  - Read session meta (`readSessionMeta`) and require it exists and is a Bot session owned by `deps.userId` (`meta.userId === deps.userId` or verified Bot owner). For cross-machine/foreign session, return `{ ok: false, error: 'Bot access denied' }` without writing.
  - Read card from caller's Inbox doc; return `{ ok: false, error: 'Inbox card not found' }` when absent.
  - Verify card `sourceSessionId` is either this session or a Bot session owned by `deps.userId` (read its meta); do not allow cross-user resolution.
  - Apply `applyHumanInboxAction(card, action, now)`.
  - Persist resolved/snoozed card with `upsertBotInboxCardInRepo` BEFORE waking. On persistence error return `{ ok:false, error }`.
  - For `resolve`, after persist, call `maybeWakeForResolution(card, next, context)` unless kind is `fyi` or `next_step` without options? Wake for kinds `decision`, `approval`, `freeform`, `review_ready`, `handoff`, `next_step` when the card was answered; no wake for `fyi`, `dismiss`, `snooze`, `unsnooze`, or domain kinds.
  - `maybeWakeForResolution`: resolve target session meta (`sourceSessionId`), verify Bot runtime allowed, build factual prompt:
    ```
    [Inbox card answered: <title> (id: <id>)]
    selected option: <optionId> — <label>          // only if optionId
    note: <note>                                    // only if note
    ```
    Use `operationId = `botInboxResolve:${card.id}`` and call `enqueueBotSessionTurn({ manager, workspaceId, machineId, sessionId: targetSessionId, meta: targetMeta, userId: deps.userId, prompt, operationId, enqueueSessionCheck: deps.enqueueSessionCheck })`.
  - Idempotent retry: if the card is already `resolved` with the same `optionId`/`note`, do not rewrite timestamps; re-run `maybeWakeForResolution` with the same deterministic operationId and return success. If already resolved with different answer or closed/dismissed, return conflict error.
  - Return `{ type:'session/bot-inbox_response', sessionId, ok:true, cardId: card.id, card: next }`.

Tests in `apps/cli/src/bot/bot-inbox-service.test.ts` modeled after `apps/cli/src/bot/bot-collab-request-service.test.ts` (reuse its fake workspace repo/flock helper):
- create/update/adjust/snooze/close happy paths and validation;
- agent update/snooze never moves `engagementSource`/`engagedAt`;
- human resolve writes card, enqueues one deterministic wake with factual prompt, second identical resolve does not duplicate (same operationId);
- dismiss/snooze/unsnooze do not wake; domain kind resolve rejected;
- foreign session/card rejected; card not found error;
- retention prune when settled cards exceed limit.

**Verify**: `pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts` → all pass.

### Step 4: Register the `lody_bot_inbox` MCP tool

In `apps/cli/src/bot/bot-tools-policy.ts`:
- Add `export const BOT_INBOX_TOOL_NAME = 'lody_bot_inbox';`.
- Add it to `BACKGROUND_BOT_TOOLS` (trigger/channel contexts), `OWNER_SPECIALIST_BOT_TOOLS`, and `OWNER_PRIMARY_BOT_TOOLS`. Do not add it to `MEMBER_BOT_TOOLS` or `COLLAB_REQUEST_ALLOWED_MCP_TOOLS` in this plan.

In `apps/cli/src/mcp/bot-tools.ts`:
- Add a Zod input schema for `lody_bot_inbox` with `action` enum and fields from Step 3. Use `.strict()`; validate option max counts/recommended rules in shared normalization and return readable errors.
- Register with `registerSessionTool(BOT_INBOX_TOOL_NAME, { summary, title, description, inputSchema, exemptFromHelp: true }, handler)` when `isToolAllowed(BOT_INBOX_TOOL_NAME)`.
- Handler:
  - `const context = await resolveBotToolContext({ toolName: BOT_INBOX_TOOL_NAME, requireBotSession: true })`.
  - Require `context.callerUserId` when present equals `context.daemon.userId` (the daemon owner); if not, return error `lody_bot_inbox is only available on the Bot owner's daemon in this version`.
  - Build `BotInboxService` with `{ workspaceId: context.daemon.workspaceId, machineId: context.daemon.machineId, userId: context.daemon.userId, manager: context.daemon.manager, logger: context.daemon.logger, enqueueSessionCheck: context.daemon.enqueueSessionCheck }` (match the actual daemon fields available; if a logger/enqueue callback is unavailable on `DaemonWorkspace`, follow how other tools obtain it; do not invent a field). Prefer a singleton on `BotRuntimeService`/`DaemonWorkspace` if all tools share the same workspace; either is fine as long as deterministic wake/locking is preserved.
  - Pass `sessionId`, `meta`, verified `callerBot` into `service.manage(...)`; return `jsonTextResult({ ok:true, ...result })` or `mcpErrorResult(error)`.
- Update `apps/cli/src/bot/bot-system-prompt.md` with one brief line naming `lody_bot_inbox` as the tool for user attention cards (`decision/approval/freeform/fyi`), with no workflow checklist.
- Add `apps/cli/src/bot/AGENTS.md` rules:
  - `BotInboxService` owns all card writes; MCP tool and `session/bot-inbox` RPC delegate to it.
  - `forUserId` is never caller-provided; `session/bot-inbox` requires the daemon owner; card resolution persists before deterministic root wake; domain kinds use their own settlement path.
  - `lody_bot_inbox` exposure is owner+background only in this plan; shared-member routing is deferred.

Tests in `apps/cli/src/mcp/daemon-session-tools.test.ts` (or a new focused test in scope; prefer extending existing tool exposure tests):
- `lody_bot_inbox` is allowed for owner primary/specialist and trigger/channel, denied for `none`, `member`, `collab_request`;
- calling create/list/update returns expected structure and writes into the user's inbox Flock doc.

**Verify**: `pnpm --filter lody test -- src/mcp/daemon-session-tools.test.ts` → all pass.

### Step 5: Wire `session/bot-inbox` through the daemon RPC

In `apps/cli/src/lib/lody-fleet.ts`:
- Add `botInbox?: BotInboxService` to the runtime state near `botCollabRequests`.
- Construct `BotInboxService` with `workspaceId`, `machineId`, `userId`, `manager`, `logger`, `enqueueSessionCheck` (copy the values passed to `BotCollabRequestService` around lines 1949-1958).
- In `dispatchLocalControl`, handle `message.type === 'session/bot-inbox'` similar to `session/bot-requests`:
  ```ts
  if (message.type === 'session/bot-inbox') {
    const response: LocalSessionControlResponse = runtime.botInbox
      ? await runtime.botInbox.handleAction(message.sessionId, message.action)
      : { type: 'session/bot-inbox_response', sessionId: message.sessionId, ok: false, error: 'Bot inbox service unavailable' };
    options.onResponse?.(response);
    return [response];
  }
  ```
- If `BotRuntimeService` tracks services (`setCollabRequests` etc.), mirror `setInbox`/`getInbox` only if required by existing wiring; do not add unused API.

**Verify**: `pnpm --filter lody typecheck` → exit 0.

### Step 6: Final gates

**Verify**:
`pnpm --filter @lody/shared test -- tests/local-session-control.test.ts tests/bot-inbox.test.ts && pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts src/mcp/daemon-session-tools.test.ts && pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck && pnpm lint` → exit 0.

## Test plan

- `apps/cli/src/bot/bot-inbox-service.test.ts`: all create/update/adjust/snooze/close and human action transitions, ownership rejection, persistence-before-wake, deterministic wake retry, domain-kind rejection, retention.
- `apps/cli/src/mcp/daemon-session-tools.test.ts`: tool exposure matrix and tool handler output; follow existing `lody_bot_send_message` cases around lines 3233-3600.
- `packages/shared/tests/local-session-control.test.ts`: valid/invalid `session/bot-inbox` request/response validation, including unknown fields rejected.
- `packages/shared/tests/bot-inbox.test.ts`: any new `BotInboxHumanActionSchema` normalization cases.

## Done criteria

- [ ] `lody_bot_inbox` is registered with `list/create/update/adjust/snooze/close` and exposure tests pass
- [ ] `session/bot-inbox` request/response exist in `message.ts`, strict schemas, and both `local-session-control` validators
- [ ] `BotInboxService.handleAction` persists resolution before enqueueing a deterministic `botInboxResolve:<cardId>` wake; retry does not duplicate the turn
- [ ] Agent updates/snoozes cannot change `engagementSource`/`engagedAt`
- [ ] `pnpm --filter @lody/shared typecheck && pnpm --filter lody typecheck` exit 0
- [ ] `pnpm --filter @lody/shared test -- tests/local-session-control.test.ts tests/bot-inbox.test.ts` exits 0
- [ ] `pnpm --filter lody test -- src/bot/bot-inbox-service.test.ts src/mcp/daemon-session-tools.test.ts` exits 0
- [ ] `pnpm lint` exits 0; no files outside Scope changed; `plans/README.md` updated

## STOP conditions

Stop and report back if:

- `BotWritableFlockDoc` / `ReadableFlockDoc` cannot accept the new card key shape without weakening or breaking existing WorkItem/collab helpers.
- `resolveBotToolContext` has no reliable authenticated user for background contexts, or `DaemonWorkspace` does not expose `enqueueSessionCheck`/logger needed by `enqueueBotSessionTurn` (do not invent new daemon fields without reporting the gap).
- `enqueueBotSessionTurn` cannot be called with a Bot session meta without also changing `packages/shared` types outside this plan's scope.
- An existing RPC or tool already implements inbox settlement with a conflicting contract (report path instead of duplicating it).
- Shared-member Bot chat sessions require a different `forUserId` routing than the daemon-owner rule in this plan; stop rather than silently writing to the owner's cards.

## Maintenance notes

- Later plans: `Plan 003` creates cards from `lody_bot_send_message` cards and links message -> `inboxCardId`; `Plan 006` consumes `session/bot-inbox` from the UI; `Plan 007` migrates collab/trigger/permission producers onto the same service.
- Keep `handleAction` idempotent: the deterministic operation id is `botInboxResolve:<cardId>` until a card can be reopened; if reopening is added, include a new resolution generation in the operation id.
- A human resolve currently wakes `sourceSessionId`; if background trigger/channel sessions get their own inbox cards later, verify their `sourceSessionId` points at the Bot's main conversation or add a dedicated wake target rather than waking a hidden context session.