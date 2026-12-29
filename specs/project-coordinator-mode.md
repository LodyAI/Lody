# Project Coordinator Mode

Status: draft
Translation: current

[中文](project-coordinator-mode.zh.md)

## Scenario

A project in Lody spans many conversations across roles, repositories, and machines. Routing every message through a single coordinator conversation breaks down in four situations:

1. **Direct collaboration desynchronization**: when the user works directly inside a child conversation (iterating on design, fixing issues, or opening pull requests), an isolated coordinator retains outdated context and keeps showing stale action cards.
2. **Multi-conversation collaboration**: a single goal frequently requires multiple conversations—such as an implementer paired with an independent reviewer, or parallel conversations across a main repository and submodules—without a shared task identity.
3. **Multi-artifact deliverables**: one task can produce multiple pull requests across repositories alongside non-PR external links (issues, previews, or exported files).
4. **High-bandwidth co-work vs. background orchestration**: relaying multi-turn design discussions through an intermediary adds latency and loses nuance, whereas waking the coordinator on every direct turn causes notification noise and token waste.

## Architecture: Narrow-Waist Project Store and Reconciler Loop

Project Coordinator Mode separates the **Control Plane** (intent decomposition, staffing, cross-session handoffs, and acceptance) from the **Data Plane** (high-bandwidth direct user-to-worker interaction and execution) around a single logical narrow waist: the **Project Store**.

```mermaid
flowchart TB
  subgraph Producers["Decoupled State Producers"]
    Human["User Interaction (Coordinator Chat / Direct Child Chat / Board Actions)"]
    Workers["Worker Sessions (Solo / Pipeline / Multi-Repo Squad)"]
    Connectors["Connectors and Plugins (Git / GitHub PRs / Issues / Schedules)"]
  end

  Store[("Logical Narrow Waist: Project Store\nWorkItems (id, mode, members[], artifacts[], revision)\n+ Monotonic Per-Session Turn Pointers")]

  subgraph Consumers["Independent Projections and Reconciler"]
    UI["Pure View Projection UI = f(Store)\nTask Groups / Multi-PR Chips / Causal Card Invalidation"]

    subgraph Reconciler["Coordinator Reconciler"]
      WakeGate["Stateless Wake Gate\nChild Turn Completion + Sandboxed Watch Predicates + Burst Debounce"]
      Coord["Coordinator Conversation (Holds Read Cursor)\nReads Store.diff(cursor..head) on Every Turn"]
    end
  end

  Human --> Store
  Workers --> Store
  Connectors --> Store

  Store --> UI
  Store --> WakeGate
  WakeGate -->|"poke() when shouldWake = true"| Coord
  Store -.->|"Bounded diff(cursor..head)"| Coord
  Coord -->|"Upsert WorkItems / Dispatch / Set Direct Mode / Mount Watches"| Store
  Store --> Workers
```

Endpoints do not couple to one another directly:

- **Worker Sessions** execute work and accept direct user turns without knowing whether a coordinator, board, or plugin observes them.
- **Connectors and Plugins** synchronize external state (such as pull requests, CI runs, issues, or scheduled triggers) as observable resources and artifacts without encoding orchestration rules.
- **UI Surfaces** project `Project Store` state purely: board buckets, multi-PR badges, and proactive card freshness derive deterministically without model calls.
- **The Coordinator Reconciler** consumes one unified input path—`Store.diff(cursor..head)`—whether woken by a user message in the coordinator chat or by a stateless `poke()` from the Wake Gate.

## Core Contracts

### 1. `WorkItem` and Squad Topologies

`WorkItem` is the unit of project tracking between a `Project` and individual `Session`s:

- **Membership (`0..N` conversations)**: a `WorkItem` may start with `0` conversations as a standalone Blackboard task card (`stage: "proposed"` awaiting user confirmation, or a coordinator-tracked item) before any child conversation is spawned, form an implicit 1-conversation item keyed by its `sessionId`, or group `2..N` collaborating conversations (including manually created same-user conversations explicitly bound via `lody_coordinator_work_item`) under one `workItemId` with per-member `workItemRole` labels. Reusing an existing `workItemId` (or lead child `sessionId`) preserves its durable identity across the Project Board, `<project_facts_delta>`, and CodeMode watches through `@lody/shared` without relying on distributed auto-incrementing task numbers.
- **Canonical state precedence and deliverables**: one shared state machine derives both `bucket` (`needsYou`, `working`, `review`, `accepted`) and `stage` (`proposed`, `working`, `blocked`, `review`, `done`):
  1. `needsYou` takes highest priority whenever any member needs user action OR the coordinator marked `stage: "blocked"` (even while sibling members continue running) OR `stage: "proposed"` awaits confirmation.
  2. `working` applies when any member is actively running (or a standalone card is `working`).
  3. `accepted` applies to child-backed WorkItems only when all members are archived/accepted OR `acceptedAt >= latestMessageAt`; any newer child activity invalidates acceptance and returns the item to `review`. Standalone items enter `accepted` on `stage: "done"` or `acceptedAt`.
  4. `review` is the default ready-for-review state.
     A `WorkItem` unions all associated pull requests across members and repositories (`pullRequests[]`, rendered as a compact overlapping avatar-style PR stack), holds optional `summary`, `progressNote`, `pendingAction`, and `externalRefs[]`, and archives all member conversations together on Accept.
- **Collaboration mode (`delegated` | `direct`)**:
  - `delegated`: the coordinator briefs workers, collects completion receipts, and presents next-step or review cards.
  - `direct`: for open-ended design, visual iteration, or multi-round back-and-forth, the coordinator seeds the child conversation with context and recommends direct collaboration in the side panel so the user can iterate without relay latency, while still summarizing each settled child turn completion back into the coordinator timeline.

### 2. Physical Storage Ownership

`Project Store` introduces **no new Loro Stream IDs** and **no cross-session write contention**. Its state is partitioned across three existing storage owners and joined in memory:

| Logical Data                                                                                                   | Physical Owner                                                                                                                     | Sync Scope                                                      | Guarantee                                                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workItems` control map (`id`, `title`, `mode`, `externalRefs`, `acceptedAt`, `archivedAt`)                    | Root key `workItems` on the coordinator's `SessionDoc` (`{workspaceId}:s:{coordinatorSessionId}`, via `sessionControlPlaneSchema`) | Synced with the coordinator session (E2EE-protected `doc` room) | Never bloats workspace-wide `{workspaceId}:meta` or `{workspaceId}:wf:workspace`; garbage-collected automatically when the coordinator session is deleted; ignored safely by older clients via `ignoreUnknownProperties`. |
| Child membership pointers (`workItemId`, `workItemRole`), live status, `latestUserMsgId`, and `pullRequests[]` | Each child conversation's own `SessionMeta` (`{workspaceId}:meta`)                                                                 | Synced in Workspace Meta Flock (~50 B added per grouped child)  | Remote worker machines write only their own `SessionMeta` and `SessionHistory`, never opening or contending on the coordinator's `SessionDoc`. No message previews enter `SessionMeta`.                                   |
| Proactive card causal anchor (`snapshotTurnBySession`) and `actionResolutions`                                 | `coordinator_message.card` inside the coordinator's `SessionHistory`                                                               | Synced with the turn entry                                      | Captures each linked session's `latestUserMsgId` when the card is authored, avoiding cross-machine wall-clock skew.                                                                                                       |
| Coordinator read `cursor` and active Watch Predicates                                                          | Coordinator host machine's private SQLite (`operations.sqlite` and `automations/ledger.sqlite`)                                    | Machine-local only (never synced)                               | High-frequency cursor advances and timer evaluations never broadcast over Loro Streams.                                                                                                                                   |

### 3. Causal Card Invalidation

When the coordinator emits a proactive `card`, the daemon records `snapshotTurnBySession[sessionId] = latestUserMsgId` for every linked child conversation (including sibling conversations in the same `WorkItem`).

- **UI projection**: an unchosen card whose linked session now reports a different `SessionMeta.latestUserMsgId` has been overtaken by direct child activity and automatically collapses as superseded.
- **CLI implicit reply matching**: when a user later types a plain message in the coordinator composer, `resolveCoordinatorPromptReplyHeader` skips open cards whose `snapshotTurnBySession` no longer matches current `SessionMeta.latestUserMsgId`, preventing stale `<related_card_context>` injection.

### 4. Domain-Agnostic Wake Gate and Unified Child Completion Reporting

The routing kernel contains no hardcoded domain status enums (such as GitHub PR states):

- **Unified child turn completion receipts**: every settled non-cancelled turn completion across coordinator-managed child conversations—whether dispatched by the coordinator (`lody_session_create` / `lody_session_chat`), triggered via a `session_dispatch` card button, or sent directly by the user inside the child conversation in `delegated` or `direct` mode—delivers an `OperationInbox` completion receipt (`chainDepth: 0` for human-initiated turns, deduplicated against coordinator-owned `operations` via local `coordinator_child_watermarks`) and wakes the coordinator regardless of whether the child tab is currently open (`session-viewing` never suppresses completion or watch wakes). While a follow-up turn is already in flight on that child conversation, reconciliation waits for the active turn to settle rather than waking mid-exchange.
- **Bounded `<project_facts_delta>` (`diff(cursor..head)`)**: when the coordinator runs any turn (human input or automatic completion continuation), the host filters changed child sessions in memory via `SessionMeta` against the local `cursor`, performs bounded transient tail reads (`<= 4` concurrent rooms, top-K recent work items) to build a compact `<project_facts_delta>` (recent direct user/child exchanges, PR status updates, and acceptance), and advances each child's `cursor` only when its facts were confirmed no-op or actually delivered within the turn budget (deferred, failed, or truncated updates retain their prior cursor for the next turn).
- **Programmable watch predicates (`CodeMode`)**: external milestones outside turn completion (such as CI check transitions or external issue triggers) are expressed as sandboxed `lody_automation` predicates over pluggable read adapters (`ctx.read` / `ctx.exec` / `ctx.fetch`) that return either `false` or a wake summary, coalescing rapid bursts within a short debounce window.

## Performance and Security Bounds

- **Zero streaming sync amplification**: ordinary child turns, token streaming, and cursor advances write 0 bytes to `workItems`.
- **No workspace-wide room opens**: board rendering and `diff` candidate filtering inspect in-memory `SessionMeta` only; session documents open transiently only for the bounded subset of conversations whose `latestUserMsgId` advanced since `cursor`.
- **Narrow renderer subscriptions**: virtualized coordinator message rows do not subscribe to board state; staleness sets compute once at the stream container and feed unsettled card rows by key.
- **Ownership boundary**: `lody_coordinator_work_item` verifies coordinator session identity and rejects grouping conversations owned by another user.

## Evidence

Sections 1 and 4 of this draft describe a wake after every direct child turn. In the [current Bot behavior](../apps/cli/src/orchestration/operation-coordinator.test.ts), an eligible delegated result can wake the Bot even while its child is open. A user's own turn in that child creates no completion receipt for the Bot. The Bot can pick up those changes [on its next turn](../apps/cli/src/bot/bot-project-delta.ts). The [Bot reporting guidance](../.agents/notes/implemented/feature/2026-12-29-bot-visible-replies.md) discusses when a result warrants a message.

- **Implemented and validated (Stages 1–3 — Blackboard, `WorkItem` grouping, multi-PR projection, causal card invalidation, `direct` handoff cards, SQLite cursor `<project_facts_delta>`, and `Wake Gate` with `coordinator.workItems` watch predicates)**:
  - Shared contracts, Loro control-plane schema, and automation read parameters: [`packages/shared/src/bot-work-items.ts`](../packages/shared/src/bot-work-items.ts), [`packages/shared/src/bot-actions.ts`](../packages/shared/src/bot-actions.ts), [`packages/shared/src/automations/reads.ts`](../packages/shared/src/automations/reads.ts), [`packages/shared/src/schema.ts`](../packages/shared/src/schema.ts), [`packages/shared/src/session-doc-schemas.ts`](../packages/shared/src/session-doc-schemas.ts).
  - Daemon `lody_coordinator_work_item` MCP tool, automatic `snapshotTurnBySession` capture on `lody_coordinator_send_message`, stale-card guard in `<related_card_context>`, machine-local SQLite `coordinator_read_cursors` / `coordinator_turn_deltas`, bounded `<project_facts_delta>` turn injection, and the `coordinator.workItems` `CodeMode` watch adapter + focus/debounce `Wake Gate`: [`apps/cli/src/lib/loro/doc.ts`](../apps/cli/src/lib/loro/doc.ts), [`apps/cli/src/mcp/lody-mcp-server.ts`](../apps/cli/src/mcp/lody-mcp-server.ts), [`apps/cli/src/bot/bot-reply-context.ts`](../apps/cli/src/bot/bot-reply-context.ts), [`apps/cli/src/bot/bot-project-delta.ts`](../apps/cli/src/bot/bot-project-delta.ts), [`apps/cli/src/automations/context/bot-watch-gate.ts`](../apps/cli/src/automations/context/bot-watch-gate.ts), [`apps/cli/src/automations/context/reads-legacy.ts`](../apps/cli/src/automations/context/reads-legacy.ts), [`apps/cli/src/automations/workspace-legacy.ts`](../apps/cli/src/automations/workspace-legacy.ts), [`apps/cli/src/orchestration/operation-store.ts`](../apps/cli/src/orchestration/operation-store.ts), [`apps/cli/src/lib/message-handler.ts`](../apps/cli/src/lib/message-handler.ts), [`apps/cli/src/bot/bot-system-prompt.md`](../apps/cli/src/bot/bot-system-prompt.md).
  - UI `WorkItem` board grouping, `direct` mode badges, `handoff` proactive cards, multi-PR chips across board/threads/cards, and reactive card supersession: [`packages/components/src/components/bot/bot-task-board-model.ts`](../packages/components/src/components/bot/bot-task-board-model.ts), [`packages/components/src/components/bot/bot-task-board.tsx`](../packages/components/src/components/bot/bot-task-board.tsx), [`packages/components/src/components/bot/bot-action-engine.ts`](../packages/components/src/components/bot/bot-action-engine.ts), [`packages/components/src/components/bot/bot-action-bar.tsx`](../packages/components/src/components/bot/bot-action-bar.tsx), [`packages/components/src/components/bot/use-bot-action-executor.ts`](../packages/components/src/components/bot/use-bot-action-executor.ts).
  - Automated suites: [`packages/shared/tests/session-doc-forward-compat.test.ts`](../packages/shared/tests/session-doc-forward-compat.test.ts), [`packages/components/tests/bot-task-board-model.test.ts`](../packages/components/tests/bot-task-board-model.test.ts), [`packages/components/tests/chat-virtual-rows-identity.test.ts`](../packages/components/tests/chat-virtual-rows-identity.test.ts), [`apps/cli/src/mcp/daemon-session-tools.test.ts`](../apps/cli/src/mcp/daemon-session-tools.test.ts), [`apps/cli/src/orchestration/operation-store.test.ts`](../apps/cli/src/orchestration/operation-store.test.ts), [`apps/cli/src/automations/automations.test.ts`](../apps/cli/src/automations/automations.test.ts).
- **Related context**: [Coordinator connector triggers](coordinator-connector-triggers.md), [Project coordinator mode gap analysis note](../.agents/notes/proposed/feature/2026-11-11-project-coordinator-mode.md), [Session orchestration](session-orchestration.md), [Automations](../apps/cli/src/automations/AGENTS.md).
