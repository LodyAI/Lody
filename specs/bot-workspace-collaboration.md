# Workspace Multi-Bot Collaboration

Status: draft
Translation: current

[中文](bot-workspace-collaboration.zh.md)

## Scenario

In [Project Coordinator Mode](project-coordinator-mode.md), a single coordinator conversation manages child task sessions for one user. In a multi-person workspace, team collaboration outgrows a single per-user coordinator in three ways:

1. **Per-member personal assistants (`Primary Bot`)**: each workspace member wants one named, `@mention`-able personal Bot (for example, `@Zelda` or `@Neo`) that serves as their private inbox and external representative. Teammates can `@mention` another member's Primary Bot to send reminders, ask about implementation details of past shared work, or hand off role-specific deliverables (such as a product manager passing a PRD and decision context to an engineer's Bot, or a designer passing specs to a frontend engineer's Bot) while each participant interacts solely within their own private chat with their Primary Bot.
2. **Delegated privileged execution across machines and owners**: in real teams, sensitive credentials, signing keys, deployment access, or restricted environments live only on specific members' machines or Bots. A teammate without those credentials needs a way to request an action from the authorized member's Bot, receive explicit owner approval, and have the owner's Bot execute the action locally on the owner's machine—returning results without ever exporting credentials.
3. **Multiple dedicated functional assistants (`Specialist Bots`)**: beyond their Primary Bot, each member needs arbitrary dedicated Bots for distinct responsibilities—such as issue triage, sentiment monitoring, or release automation—each with isolated conversation context, connectors, skills, and MCP servers. A Primary Bot must be able to dispatch tasks to the owner's Specialist Bots and collect results, while an owner may optionally publish a Specialist Bot to the workspace directory so teammates can `@mention` it directly.

## Scope and Boundaries With Existing Primitives

- **`Agent Role` remains a stateless Worker role**: [Agent Roles](agent-role-mentions.md) define reusable execution presets (machine target, model/run config, prompt instructions) for concrete worker tasks. Both humans and Bots dispatch execution work to `Agent Role` workers. Bots do not replace or merge with `Agent Role`.
- **Execution and Connectors are reused, not rebuilt**: each Bot anchors on one `homeSessionId` and reuses existing [Project Coordinator Mode](project-coordinator-mode.md) primitives (`WorkItem`, `Project Store`, `Operation`, child liveness watchdog, proactive approval cards) and [Coordinator Connector Triggers](coordinator-connector-triggers.md) (Connectors side-panel tab, schedules, GitHub, and subsequent plugins) once coordinator ownership generalizes from a single session per workspace to per-`botId`.
- **Explicit non-goals in this Spec**:
  - **Persistent Bot memory**: constructed separately via Markdown files backed by Drive9 and intentionally excluded from this Spec. Once available, memory attaches per `botId` and is read-gated by the Authority Gate below.
  - **Proactive idle-branch / forgotten-work wakeups**: deferred until the multi-Bot identity, cross-Bot envelope, and authority boundaries below are in place.

## Architecture: Three Atomic Primitives

All single-owner multi-Bot orchestration and cross-member Bot collaboration compose from **three orthogonal atomic primitives** layered over Lody's existing session, attachment, connector, and `Agent Role` execution substrate:

```mermaid
flowchart LR
  subgraph Primitives["Three New Atomic Primitives"]
    P1["1. Bot Entity & Directory\nbotId · owner · primary/specialist\nvisibility · homeSessionId · capability refs"]
    P2["2. Bot Envelope\nfromBot -> toBot · expectReply\nbody + attachments · hopCount"]
    P3["3. Authority Gate\nallow / require_owner_approval / deny\n(host-enforced, credentials stay local)"]
  end

  subgraph Reused["Existing Lody Substrate"]
    R1["Agent Role (Worker)\nSkills · MCP · Connectors"]
    R2["Session · Operation · WorkItem\nWatchdog · Approval Cards · Attachments"]
  end

  P1 -->|"resolves @mention & ownership"| P2
  P2 -->|"evaluated on ingress"| P3
  P1 -. "mounts by ID" .-> R1
  P1 -. "anchors homeSessionId" .-> R2
  P3 -->|"after allow / owner approval"| R2
```

### 1. `Bot` Entity and Workspace Directory

A `Bot` is elevated from a flag on one `SessionMeta` to a first-class workspace registry record (following the workspace Flock registry pattern used by `ScheduleRegistry`, storing zero secrets or local filesystem paths):

- **Identity**: `botId`, `ownerUserId`, `kind` (`'primary' | 'specialist'`), `name`, `handle` (the `@mention` slug), and `avatar`.
- **Visibility**: `visibility` (`'private' | 'workspace'`).
  - Every member has at most one active `primary` Bot per workspace, defaulting to `visibility: 'workspace'` so teammates can `@mention` it.
  - A member may create any number of `specialist` Bots, defaulting to `visibility: 'private'` (reachable only by `ownerUserId` and the owner's own Bots) and optionally publishable to `visibility: 'workspace'` so teammates can `@mention` them directly.
- **Execution anchor**: `homeSessionId` (the owner's dedicated private conversation with this Bot), `machineId`, and `agentConfigId`.
- **Capability mounts (references only)**: `skillIds[]`, `mcpServerIds[]`, `defaultWorkerRoleIds[]` (preferred `Agent Role` workers when dispatching tasks), plus Connectors bound to `homeSessionId`.
- **Authority policy**: `authorityPolicy` governing non-owner callers (defaulting to fail-closed privacy and owner-approved execution).
- **Ownership guarantee**: only `ownerUserId` may edit a Bot's identity, visibility, mounted capabilities, or authority policy.

### 2. `Bot Envelope` (Unified Cross-Bot Async Transport)

Every interaction between two Bots—whether **same-owner** (`Primary Bot ↔ Specialist Bot`) or **cross-member** (`Member A's Bot ↔ Member B's Bot`)—uses one durable, asynchronous request/reply envelope rather than per-feature protocols:

- **Addressing and verified sender**: `envelopeId`, `correlationId`, `fromBotId`, `toBotId`, and host-verified `senderUserId` (derived from the authenticated principal/device, never trusted from model text).
- **Interaction mode**:
  - `expectReply: false`: one-way delivery (reminders, status updates).
  - `expectReply: true`: asynchronous request-response (implementation Q&A, artifact handoff, intra-owner delegation, privileged execution request).
- **Payload**: `intent` (`'notify' | 'ask' | 'handoff' | 'execute_request'`), `subject`, `body` (structured Markdown brief, constraints, and source pointers), `attachments[]` (reusing Lody attachment upload/reference mechanics so files, images, PRDs, and PR links transfer cleanly across machines and E2EE rooms without leaking raw host paths), and optional `requestedAction` (explicit declaration of the privileged action, target scope, and parameters).
- **Loop prevention**: every forwarded or derived envelope increments `hopCount` and is rejected when `hopCount > maxHops` (default `3`). Terminal replies never emit conversational acknowledgements back to the sender.
- **Lifecycle**: `sent → delivered → awaiting_owner_approval → running → replied | rejected | expired`.
- **Private-chat interaction model**: incoming envelopes are handled inside `toBot.homeSessionId` (the receiving owner's private chat). When `expectReply` is `true`, the terminal reply (summary, produced artifact references, and audit outcome) routes back into `fromBot.homeSessionId` (the sender owner's private chat). Neither owner's private chat transcript is shared with the other.

```mermaid
sequenceDiagram
  participant UA as Member A (Private Chat)
  participant BA as A's Primary Bot
  participant Gate as B's Host Authority Gate
  participant BB as B's Primary Bot
  participant UB as Member B (Private Chat)

  UA->>BA: "@B's Bot, deploy branch X to staging"
  BA->>Gate: BotEnvelope (intent=execute_request, expectReply=true)
  Gate->>BB: Pause envelope (awaiting_owner_approval)
  BB->>UB: Approval card (requester, action, machine, scope)
  UB->>BB: Approve once
  BB->>Gate: Owner-authorized execution on B's machine (credentials stay local)
  BB-->>BA: Reply envelope (status, output summary, artifact refs)
  BA-->>UA: Report result in A's private chat
```

### 3. `Authority Gate` (Host-Enforced Privacy and Delegated Execution)

Every incoming `Bot Envelope` is evaluated deterministically by the target Bot's host runtime **before** waking the target Bot or exposing data—never by prompt instructions alone:

- **Caller classification**:
  - `self`: `senderUserId === toBot.ownerUserId` (the owner or another Bot owned by the same user).
  - `workspace_member`: an authenticated peer in the same workspace.
  - `external`: untrusted connector ingress (subject to [Coordinator Connector Triggers](coordinator-connector-triggers.md) isolation rules).
- **Admission decisions**:
  1. **`auto` (allow)**:
     - `self` intra-owner Bot dispatches (within the target Bot's own configured machine and tool permissions).
     - `workspace_member` `notify` deliveries to a `visibility: 'workspace'` Bot.
     - `workspace_member` read-only `ask` queries strictly bounded to the **`workspace_shared` data scope** (shared workspace sessions, shared repositories/code, attachments explicitly carried in the envelope, and any future team-readable memory).
  2. **`require_owner_approval` (pause and confirm)**:
     - Any cross-member `ask` that would read or disclose `owner_private` sessions or private context: the target Bot drafts or flags the request and asks the owner to approve disclosure before replying.
     - Any cross-member `execute_request` that mutates state, runs privileged MCP tools, or executes on the owner's machine: the envelope pauses in `awaiting_owner_approval` and renders a host-verified approval card in `toBot.homeSessionId`.
  3. **`deny` (reject)**:
     - Non-owner callers targeting a `visibility: 'private'` Specialist Bot.
     - Hop-limit violations, forged sender claims, expired envelopes, or explicit owner rejection.
- **Credentials-never-leave-host guarantee**: when an owner approves a cross-member `execute_request`, the target Bot executes the task **on the owner's machine using the owner's local credentials and MCP servers** (compatible with owner-signed E2EE execution verification in [`execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)). Only the execution result, produced artifacts, and an audit summary return in the reply envelope; secrets, host tokens, and raw machine access are never granted to the requester.

## Scenario Composition Matrix

Every product workflow composes directly from the three primitives plus existing Lody modules without introducing per-scenario transport or permission frameworks:

| Workflow | Composition |
| :--- | :--- |
| Member creates `1 Primary Bot + N Specialist Bots` (monitoring, issue triage, release) | `Bot Entity` (`kind`, `visibility`, `homeSessionId`) + existing `Skills`, `MCP`, `Connectors`, and `Agent Role` workers |
| Primary Bot dispatches work to owner's Specialist Bot and collects results | `Bot Envelope` (`expectReply: true`) + `Authority Gate` (`self → auto`) |
| `@mention` teammate's Primary Bot to send a reminder | `Bot Directory` lookup + `Bot Envelope` (`intent: 'notify'`, `expectReply: false`) + `Authority Gate` (`auto` into recipient's private chat) |
| `@mention` teammate's Primary Bot to ask past implementation details | `Bot Envelope` (`intent: 'ask'`, `expectReply: true`) + `Authority Gate` (`workspace_shared` auto-read; `owner_private` requires owner confirmation) |
| Cross-role artifact handoff (PM PRD → Dev Bot, Design → Frontend, Dev → Ops) | `Bot Envelope` (`intent: 'handoff'`, `body` + `attachments[]`) → recipient Bot dispatches `Agent Role` workers in its own execution plane and replies with deliverables |
| Cross-member / cross-machine privileged execution request | `Bot Envelope` (`intent: 'execute_request'`) + `Authority Gate` (`require_owner_approval` card → local host execution → reply with output & audit record) |

## Durability, Offline Delivery, and E2EE Guarantees

- **Offline queueing and expiry**: envelopes are persisted durably before waking the target host. If the target Bot's host machine is offline, the envelope remains `sent` until the host reconnects or reaches its bounded TTL (`expired`), returning a deterministic expiry notice to the sender rather than hanging indefinitely.
- **E2EE workspace compatibility**:
  - `Bot Directory` records contain only non-secret metadata (never tokens, credentials, or raw host paths).
  - `Bot Envelope` bodies and attached files stay inside encrypted workspace sync/attachment channels; sending a local or private file across members transfers an encrypted snapshot scoped to the envelope rather than exposing raw host paths.
  - Delegated execution on an encrypted machine preserves the owner-authorization invariant (`actingUserId === machineOwnerUserId`): a teammate's envelope can stage a pending approval card, never self-authorize execution on another user's machine.
- **External connector non-escalation**: an untrusted connector wake (`external`) on Bot A cannot automatically escalate into a cross-member `execute_request` on Bot B without explicit owner authorization.

## Open Questions

1. **Physical Loro stream ownership**: whether `Bot Directory` and `Bot Envelope` queues extend existing workspace Flock documents or introduce dedicated stream IDs under [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md).
2. **`@handle` namespace and disambiguation**: whether handles are unique across a workspace (`@zelda`) or scoped by owner on collision (`@alice/zelda`).
3. **Cross-member E2EE attachment grant lifecycle**: exact key-wrapping and retention policy when an envelope transfers a file originated in a private session inside an encrypted workspace.
4. **Standing delegation rules**: whether v2 should allow an owner to pre-authorize narrow, repeatable `execute_request` scopes for specific teammates (analogous to `TriggerActionProposal` progressive trust in [Coordinator Connector Triggers](coordinator-connector-triggers.md)), or keep every cross-member privileged execution one-time approved.

## Evidence and Current Gap

- **Intended architecture (not yet implemented)**: `Bot` workspace directory, de-singletonizing Coordinator ownership to per-`botId` (`1 Primary Bot + N Specialist Bots`), `Bot Envelope` async transport/routing, and the `Authority Gate` cross-member privacy & delegated-execution approval flow.
- **Existing codebase anchors (implemented today and reused by this design)**:
  - Coordinator `WorkItem`, `Project Store`, proactive cards, and child liveness watchdog: [`packages/shared/src/coordinator-work-items.ts`](../packages/shared/src/coordinator-work-items.ts), [`packages/shared/src/coordinator-actions.ts`](../packages/shared/src/coordinator-actions.ts), [`packages/shared/src/coordinator-watchdog.ts`](../packages/shared/src/coordinator-watchdog.ts), [`apps/cli/src/orchestration/operation-coordinator.ts`](../apps/cli/src/orchestration/operation-coordinator.ts), [`apps/cli/src/orchestration/coordinator-child-watchdog.ts`](../apps/cli/src/orchestration/coordinator-child-watchdog.ts).
  - Connectors catalog and right-sidebar Connectors tab: [`packages/shared/src/coordinator-triggers.ts`](../packages/shared/src/coordinator-triggers.ts), [`packages/components/src/components/project-mode/coordinator-triggers-panel.tsx`](../packages/components/src/components/project-mode/coordinator-triggers-panel.tsx).
  - Stateless `Agent Role` workers and workspace Flock registry pattern: [`packages/shared/src/agent-role.ts`](../packages/shared/src/agent-role.ts), [`packages/shared/src/schedule-types.ts`](../packages/shared/src/schedule-types.ts), [`apps/cli/src/lib/e2ee/execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts).
- **Related Specs**: [Project Coordinator Mode](project-coordinator-mode.md), [Coordinator Connector Triggers](coordinator-connector-triggers.md), [Session Orchestration](session-orchestration.md), [Agent Role Mentions](agent-role-mentions.md).
