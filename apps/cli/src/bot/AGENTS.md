# Bot runtime contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Parent [CLI rules](../../AGENTS.md) and [shared source rules](../../../../packages/shared/src/AGENTS.md#bots) apply.

## System prompts and bootstrap

- Only Bot conversations (`SessionMeta.bot: { version: 1 }`) send a client system prompt, emitted as ACP `systemPrompt` (`mode: 'append'`) on every `session/new`, `session/load`, `session/resume`, and `session/fork`; an agent lacking that capability fails startup with `[ACP_SYSTEM_PROMPT_UNSUPPORTED]`, and the prompt must never be folded into user text.
- `resolveBotSystemPrompt` (`bot-system-prompt.ts`) builds layered prompts (Identity & Voice, optional Scope/Capabilities and Working Instructions, and the context-specific runtime protocol for `chat`, `trigger`, `collab_request`, or `channel`, plus a trailing voice reminder for non-background `chat` and `channel` contexts).
- Unknown `SessionMeta.bot` versions must fail startup with `[BOT_SESSION_UNSUPPORTED]`; ordinary sessions return `ORDINARY_SESSION_BOOTSTRAP` without touching Workspace Flock. See [Bot prompt details](../agent/README.md#client-system-prompts-bot-conversations).

## Catalog reads and failure containment

- Keep Workspace Flock Bot reads fail-closed. Use single-row `readWorkspaceBotFromFlock` via `readWorkspaceBotByIdStrict` whenever a `botId` is known so an absent row stays distinct from a repository or Flock read error, rather than scanning every Flock row or collapsing failures into missing records.
- Verify every `WorkspaceBot` row read from Workspace Flock with `verifyWorkspaceBot` (producing branded `VerifiedWorkspaceBot`) or `verifyWorkspaceBotOwnership` before trusting `kind`, `ownerUserId`, or a primary Bot's `workspaceId`.
- Call `reportIfWasmFault` on every caught Loro or Workspace Flock error (`bot-catalog.ts`, `bot-collab-request-service.ts`, `bot-child-watchdog.ts`) so WebAssembly traps reach `lib/loro/wasm-runtime-health.ts` instead of silently leaving the instance broken.
- Enforce `assertBotSessionExecutionAccess` on Bot turn execution so archived, private, missing, or unverified Bots fail with `[BOT_ACCESS_REVOKED]`.

## Collaboration trust boundary (`collab_request`)

- Incoming `pending` collaboration requests never wake the target owner's model or read owner data. Every owner decision (`approve`, `reject`, `read_draft`, `send_draft`, `cancel_draft`) verifies the authenticated daemon `userId` against both the deterministic `BotId` ownership encoding and the stored request target.
- Approved requests run in a fresh isolated `collab_request` session without resuming the owner's private ACP transcript (`resume: undefined`). Enforce `mcpServerIds: []` across bootstrap (`bot-catalog.ts`), `BotCollabRequestService`, `session-execution-service.ts`, `session-edit-and-resend-service.ts`, and `session-fork-service.ts` so external requests never mount third-party or owner write MCP servers.
- Only `COLLAB_REQUEST_ALLOWED_MCP_TOOLS` (`lody_catalog`, `lody_session_list`, `lody_session_status_many`, `lody_session_history`, and `lody_today`) may be registered or executed in `collab_request` contexts, and note that these five read-only tools still execute under the owner's `userId` on the isolated turn. Skip `registerLodySkills` for `collab_request`.
- Treat the `x-lody-mcp-bot` HTTP header as an exposure hint only. Daemon IPC (`../mcp/daemon-session-tools.ts`) derives authoritative `BotToolsExposure` from persisted `SessionMeta`, an ownership-verified `WorkspaceBot`, and the frozen requester user via `resolveBotToolsExposureForSession`, and rejects disallowed calls via `isToolAllowedForBotExposure` (checking `collab_request` first because it is strictly narrower than `none`).
- When `reviewBeforeSend` is enabled, keep generated draft text strictly private on the owner's machine (bounded `privateDrafts` cache and isolated execution session) and never write `draft_ready` draft text to Workspace Flock; the Flock row transitions to `status: 'draft_ready'` without `replyText` until `send_draft` explicitly publishes `completed`.
- Redact `draft_ready` to `running` on every requester-visible surface using `toRequesterVisibleCollabStatus` so requesters cannot distinguish a pending review draft from an in-flight run.
- `wakeOnSettle` wakes the requester's own non-archived Primary Bot on its owning machine only for `wakeOnSettle === true` requests settled in `completed`, `rejected`, or `failed` within the 24-hour window (`COLLAB_RESULT_WAKE_MAX_AGE_MS`). Keep wakes idempotent with deterministic `bot_collab_result:<requestId>` `operationId` and `userTurnId`, checking both the queued `mq` and `backend.readTurn` (leaving the in-memory `wokenResultIds` set clear when storage is unavailable so a later scan retries).

## WorkItems, turn enqueue, and watchdog

- Isolate shared-member Specialist Bot WorkItems: read and write teammate WorkItems strictly in their own `SessionDoc.workItems`, while owner WorkItems live in Workspace Flock (`['botWorkItem', botId, workItemId]`) only, falling back to `sessionWorkItems` solely for legacy `botId`-less sessions (`readMergedBotWorkItems`, `../mcp/bot-tools.ts`).
- Enqueue daemon-originated Bot turns through `enqueueBotSessionTurn` (`bot-turn-enqueue.ts`): require explicit deterministic `operationId` (and `userTurnId`, defaulting to `operationId`), require `cliType` and `agentType`, inherit dispatch defaults via `resolveTurnDispatchDefaultsFromHistory`, fail closed when `manager.signMachineInput` cannot produce `e2eeIntent` in an encrypted workspace, check `isAborted`, invoke `onEnqueued` only after `pushMessageQueue` resolves, and call `doc.signalMessageQueue()` when `doc.handle` exists.
- `makeBotChildWatchdog` (`bot-child-watchdog.ts`) is the scoped Effect v4 kernel for periodic child-turn liveness scanning (`Schedule.spaced`, semaphore-serialized `scanOnce`, scope-owned interruption); `BotChildWatchdog` is a `@deprecated` legacy Promise facade retained only until `BotRuntimeService` and `MessageHandler` compose `makeBotChildWatchdog` directly.
