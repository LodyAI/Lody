# Workspace Multi-Bot Collaboration

Status: draft
Translation: current

[中文](bot-workspace-collaboration.zh.md)

## Scenario

Today, each workspace member has at most one active standalone Bot session per workspace (`findWorkspaceBotSession` in [`project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts)). Multi-person teams need two extensions without turning Bot features into ad-hoc special cases:

1. **Multiple Bots per member (`1 Primary Bot + N Specialist Bots`)**: each member owns one named personal **Primary Bot** plus any number of dedicated **Specialist Bots** (issue triage, sentiment monitoring, release automation) with isolated context, connectors, skills, and MCP defaults. The Primary Bot dispatches tasks to the member's Specialist Bots, while the owner may optionally publish a Specialist Bot to the workspace directory so teammates can `@mention` it directly.
2. **Cross-member collaboration inside each member's private chat**: teammates can `@mention` another member's Primary Bot (or a published Specialist Bot) to send reminders, ask about shared work, hand off role-specific deliverables (PRDs, design specs, PRs) together with full conversation context, or request privileged execution on a machine owned by another member—with each participant interacting within their own private Bot conversation rather than forcing shared group threads.

## Scope and Boundaries With Existing Contracts

- **`Agent Role` stays a stateless Worker role**: [Agent Roles](agent-role-mentions.md) define reusable execution presets (machine target, model/run config, instructions). Humans and Bots both dispatch concrete work to `Agent Role` workers; Bots do not replace or merge with `Agent Role`.
- **Same-owner `Primary Bot ↔ Specialist Bot` reuses existing orchestration**: because the authorization principal does not change within one owner's Bots, intra-owner delegation, completion receipts, and loop limits directly reuse [Session Orchestration](session-orchestration.md) (`lody_session_chat`, `Operation`, `Session Inbox`, 16-hop `chainDepth`, `REVERSE_CHAT_FORBIDDEN`) rather than introducing a parallel transport.
- **Explicit non-goals**:
  - **Persistent Bot memory**: constructed separately via Markdown files backed by Drive9 and intentionally omitted from this Spec.
  - **Proactive forgotten-branch / idle-staleness wakeups**: deferred until multi-Bot discovery and cross-member delivery are in place.

## Architecture: Two New Primitives Over Four Existing Mechanisms

Only **two new primitives** are added—a discovery-only **Bot Directory** and a principal-crossing **Cross-Member Bot Inbox**. Every other capability reuses an existing Lody contract:

| Capability | Owner / Reused Contract |
| :--- | :--- |
| Bot discovery, identity, and `@mention` lookup | **New**: Workspace **Bot Directory** (presentation/discovery only; never authority) |
| Principal-crossing delivery & offline queuing | **New**: Per-recipient **Cross-Member Bot Inbox** (append-only receipts, immutable origin provenance) |
| Same-owner `Primary ↔ Specialist` delegation & loop budget | Existing [Session Orchestration](session-orchestration.md) (`Operation` / `Session Inbox` / 16-hop `chainDepth`) |
| Isolated read-only execution for untrusted inbound text | Existing [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5 isolated baseline & exact-turn lease |
| Data readability & full conversation context transfer | Existing [Access to one conversation](session-access.md) effective access & personal read grants |
| Owner approval, atomic consumption, & standing narrow grants | Existing [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5 `Proposal` & progressive trust grants |

```mermaid
flowchart LR
  subgraph New["Two New Primitives"]
    Dir["1. Bot Directory\n(Workspace Flock row family)\nDiscovery & display only"]
    Inbox["2. Cross-Member Bot Inbox\n{workspaceId}:bot-inbox:{recipientUserId}\nSealed per-recipient queue + append-only receipts"]
  end

  subgraph Host["Recipient Host Runtime (Authoritative)"]
    Policy[("Owner-Local Policy Store\nSQLite (plaintext) / Signed v3 (E2EE)")]
    Lanes["Action-Based Three-Lane Admission\n1. Deliver to human (no LLM)\n2. Isolated read-only session\n3. Owner approval / standing grant"]
  end

  subgraph Existing["Reused Lody Substrate"]
    Orch["Operation / Session Inbox\n(Same-owner Bots & 16-hop chain)"]
    Access["session-access\n(Effective read scope & handoff read grants)"]
    Iso["Trigger Isolated Baseline\n& Atomic Proposal / Grant"]
    Worker["Agent Role (Worker)\nSkills · MCP · Connectors"]
  end

  Dir -->|"resolves botId"| Inbox
  Inbox -->|"syncs to recipient clients & host"| Lanes
  Policy --> Lanes
  Lanes -->|"Lane 2"| Iso
  Lanes -->|"Lane 2 & handoff"| Access
  Lanes -->|"Lane 3"| Iso
  Lanes -->|"approved Worker run"| Worker
  Orch -. "same-owner dispatch" .-> Worker
```

### 1. `Bot Directory` (Discovery and Presentation Only)

The Bot Directory is a workspace Flock row family (same pattern as `agentRole`, containing zero secrets or local filesystem paths) used **strictly for discovery and UI display**:

- **Deterministic Primary Bot ID**: a member's Primary Bot `botId` is derived deterministically from `(workspaceId, ownerUserId)` (analogous to Schedule `own_session`) so concurrent offline creation in CRDT never produces duplicate primary Bots. Specialist Bots use generated UUIDs.
- **Immutable `@mention` binding**: `@mention` tokens bind to `botId`, never `handle`. Handles are not required to be workspace-unique (offline concurrent creation cannot guarantee uniqueness); pickers disambiguate colliding names by owner, and renaming a handle can never hijack delivery.
- **Fields**: `botId`, `ownerUserId`, `kind` (`'primary' | 'specialist'`), `name`, `handle`, `avatar`, `visibility` (`'private' | 'workspace'`), `homeSessionId`, `defaultMachineId`, `agentConfigId`, `skillIds[]`, `mcpServerIds[]`, `defaultWorkerRoleIds[]`.
- **Non-authoritative directory rule**: because workspace Flock rows are CRDT-mutable by workspace members, **the receiving host never trusts directory fields (`ownerUserId`, `visibility`, policies) for authorization**. Authoritative visibility, standing grants, and ownership checks live in the owner's host-local SQLite store (plaintext) and owner-signed policies (E2EE, matching [Access to one conversation](session-access.md) v3 policies), verified against authenticated principal identity and machine ownership.
- **`botId`-scoped state and multi-Bot ownership**:
  - `WorkItem`s, Connector bindings, and Bot settings bind logically to `botId` (not a permanently fragile `homeSessionId`), so rotating `homeSessionId` when a conversation grows too long preserves all Bot state cleanly.
  - **Multi-Bot project/PR deduplication**: when one user owns multiple Bots, a project or pull request wakes only the specific Bot(s) explicitly owning that `WorkItem` or subscribed via a Connector rule—never fanning out redundant wakes to every Bot.
  - **MCP precedence**: Bot-level `mcpServerIds` insert cleanly into existing resolution order as `Turn override > Bot default > Project > Machine > Workspace`.

### 2. `Cross-Member Bot Inbox` (Principal-Crossing Durable Transport)

Only **cross-member** interactions use the Cross-Member Bot Inbox. Same-owner `Primary Bot ↔ Specialist Bot` communication uses existing `Operation` / `Session Inbox` directly.

- **Per-recipient private stream (never workspace-wide readable)**: each recipient owns an inbox stream `{workspaceId}:bot-inbox:{recipientUserId}` complying with the mandatory `{workspaceId}:` prefix in [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md). In E2EE workspaces, inbox entries are sealed to the recipient's devices (matching existing dispatch-frame sealing) so private cross-member exchanges are never exposed in workspace-wide shared documents.
- **Offline availability and concurrency isolation**:
  - Because the inbox syncs per recipient across devices, incoming reminders, handoff cards, and pending approval requests appear immediately on the recipient's phone or desktop **even when the recipient's host machine is offline**.
  - When the recipient's host is online, it claims items requiring model or execution work and runs each request in an **ephemeral isolated handling session**—never serializing untrusted inbound turns into `toBot.homeSessionId` or polluting the owner's private chat context. `toBot.homeSessionId` receives only compact summary or approval cards.
- **Append-only receipts (no cross-host mutable status enum)**:
  - The sender writes one immutable `BotInboxRequest` keyed by `envelopeId` (at-least-once delivery with `envelopeId` deduplication).
  - The recipient's host/clients append separate receipt records (`claimed`, `approval_decided`, `completed`, `rejected`, `expired`); UI state derives deterministically from the appended receipts.
  - **Expiry (`expired`)**: applies **only** to unapproved execution or private-disclosure proposals (never to reminders or handoffs), and never introduces wall-clock checks into E2EE execution-intent verification ([`execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)).
- **Immutable origin provenance and lowest-trust propagation**:
  - Every inbox request carries host- or server-authenticated `originPrincipalUserId`, `originTrustTier` (`'workspace_member' | 'external_connector'`), `originBotId`, `targetBotId`, `correlationId`, and the current `chainDepth` from [Session Orchestration](session-orchestration.md) (sharing the single 16-hop causal chain budget; no separate `hopCount`).
  - Any downstream dispatch, forwarding, or internal `Primary ↔ Specialist` hop triggered by a cross-member request **must preserve `originPrincipalUserId` and propagate `min(currentTrustTier, parentTrustTier)`**. Re-forwarding through a Bot owned by the recipient can never upgrade a cross-member or external request into `self`.
- **Full context and artifact transfer**:
  - `body` carries a concise Markdown brief; `intent` (`'notify' | 'ask' | 'handoff' | 'execute_request'`) is a **display hint only** and never grants authority.
  - **Full conversation context (`sessionRefs[]`)**: a sender handing off work (for example, a PM passing a PRD discussion to an engineer's Bot) may include source `sessionRefs[]` and atomically issue personal read grants under [Access to one conversation](session-access.md) (`{sessionId, userId: recipientUserId, level: 'read'}`), allowing the recipient and recipient's Bot to read and cite full source transcripts without copying raw histories.
  - **Attachments (`attachments[]`)**: cross-member files and images transfer as **delivery-time snapshot copies**. In E2EE workspaces, the sealed inbox manifest carries per-file decryption keys; delivery is irrevocable once received, retention follows the recipient session, and relays issue attachment-scoped download grants only.

### 3. Action-Based Three-Lane Host Admission and Principal Transition

Authorization is determined exclusively by **(a) `originPrincipalUserId` & `originTrustTier`** and **(b) what the receiving side actually performs**—never by the sender's self-reported `intent`:

```mermaid
sequenceDiagram
  participant UA as Member A (Private Chat)
  participant BA as A's Primary Bot
  participant Inbox as B's Per-Recipient Inbox
  participant HostB as B's Host Runtime
  participant UB as Member B (Any Client)

  UA->>BA: "@B's Bot, deploy branch X on machine M"
  BA->>Inbox: Immutable BotInboxRequest (origin=A, envelopeId, frozen brief)
  Inbox-->>UB: Approval card visible immediately (even if Host B offline)
  UB->>HostB: Atomic approve (proposalId, inputDigest, machine M, Role R)
  HostB->>HostB: Principal transitions A -> B; execute Worker on machine M
  HostB-->>UB: Optional review of output before reply
  HostB->>Inbox: Append completed receipt + reply to A's inbox
  Inbox-->>UA: Summary & artifact refs in A's private chat
```

1. **Lane 1 — Deliver to Human Only (Zero Model Wake)**:
   - Reminders (`notify`) and incoming deliverable notifications (`handoff`) project directly as inbox / summary cards in the recipient's private UI without waking any LLM or spawning any Worker. On a `handoff` card, the recipient decides whether to start work (and with which Worker Role).
2. **Lane 2 — Isolated Read-Only Answer**:
   - Used only for read-only Q&A that touches **no owner-local MCP credentials, no write/terminal tools, and no `homeSession` history**.
   - Runs in an ephemeral isolated session using the exact shared isolated baseline and exact-turn `TriggerTurnLease` defined in [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5.
   - Readable sessions and resources are restricted strictly to what `originPrincipalUserId` already holds effective read access to under [Access to one conversation](session-access.md).
   - **Published Specialist Bots with owner MCP credentials**: invoking a published Specialist Bot that relies on the owner's local MCP credentials or host environment is delegated execution (**Lane 3**), never Lane 2 auto-read.
3. **Lane 3 — Owner Decision or Standing Narrow Grant (Everything Else)**:
   - **Private context disclosure**: if answering requires owner-private context not readable by `originPrincipalUserId` under `session-access`, the owner's Bot prepares a **reply draft** for the owner to inspect and approve before sending—never an abstract "allow private access" prompt.
   - **Delegated / privileged execution (supporting owner-selected target machines)**:
     - **Explicit reconciliation with [Message Author Identity](message-author-identity.md)**: intra-principal delegation keeps the driving human as authorization principal throughout. Cross-member delegated execution explicitly transitions the **execution principal** from `originPrincipalUserId` (Member A) to `approvingOwnerUserId` (Member B) **only** at the atomic owner-approval transaction (or matching standing grant), while preserving A as immutable `originPrincipalUserId` in provenance and audit records.
     - **Frozen execution binding**: the owner does not approve free-form model improvisation; the owner approves a frozen `BotExecutionProposal` committing `(proposalId, envelopeId, inputDigest, targetMachineId, agentRoleId, workerModeCap, configRevision, grantRevision)`—explicitly allowing execution on a specified machine owned by B (unlike Triggers v1's same-machine-only constraint). Approval consumes `proposalId` atomically in a single SQLite `IMMEDIATE` transaction (reusing `TriggerActionProposal` in [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5). In E2EE workspaces, approval commits `inputDigest` into `turnExecutionContent` / signed permission verification; in plaintext workspaces, into the host receipt. Runtime tool calls remain subject to B's normal permission mode.
     - **Standing narrow grants (v1)**: to make published team Specialist Bots (such as a team Release Bot) practical without approving every invocation, an owner may commit a versioned narrow standing grant stored in owner-local SQLite (and owner-signed in E2EE) keyed by `(botId, requesterScope: userId | 'workspace', actionTemplate, targetMachineId, agentRoleId, workerModeCap, configRevision, grantRevision)`, upgraded atomically via the progressive-trust proposal pattern from [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5. Untrusted `external_connector` origins can never match a standing cross-member execution grant.
     - **Honest exfiltration boundary**: running on B's machine ensures B's credential channels, keys, and direct machine access are never exported to A. However, because prompt injection inside A's request could still instruct the executing model to echo secrets into its output, Lane 3 execution replies default to **owner review before returning output to A** unless the owner explicitly opts into auto-return on a narrow standing grant.

## Scenario Composition Matrix

| Workflow | Composition |
| :--- | :--- |
| Member creates `1 Primary Bot + N Specialist Bots` | `Bot Directory` (deterministic primary `botId`, UUID specialists) + `botId`-bound `WorkItem`s / `Connectors` / `Skills` / `MCP` + `Agent Role` workers |
| Same-owner `Primary Bot ↔ Specialist Bot` dispatch & reporting | Existing [Session Orchestration](session-orchestration.md) (`lody_session_chat` / `Operation` / `Session Inbox`, no cross-member inbox) |
| `@mention` teammate's Bot to send a reminder | `Bot Directory` (`botId`) → `Cross-Member Bot Inbox` → **Lane 1** (human-only card, works offline, zero LLM wake) |
| `@mention` teammate's Bot to ask past implementation details | `Cross-Member Bot Inbox` → **Lane 2** (isolated read-only session bounded by `session-access`); if private context is needed → **Lane 3** (owner approves drafted reply) |
| Cross-role artifact & context handoff (PM PRD → Dev, Design → Frontend, Dev → Ops) | `Cross-Member Bot Inbox` (`body` + `attachments[]` snapshots + `sessionRefs[]` with `session-access` read grants) → **Lane 1** handoff card; recipient chooses whether to launch `Agent Role` workers |
| Cross-member / cross-machine privileged execution (or published Specialist Bot with owner MCP) | `Cross-Member Bot Inbox` → **Lane 3** (atomic frozen `BotExecutionProposal` or narrow standing grant → owner-machine execution → owner-reviewed reply) |

## Open Questions

1. **Plaintext sender authentication**: in E2EE workspaces, `originPrincipalUserId` is cryptographically verified from the sender's device signature against the membership ledger. Plaintext workspaces must define the server-authenticated write path for `{workspaceId}:bot-inbox:{recipientUserId}` so `originPrincipalUserId` cannot be forged by a malicious client.
2. **Cross-machine owner approval routing**: when Member B approves an execution proposal from a phone or laptop targeting B's desktop/build machine M, define the exact signed-proposal delivery path to machine M (extending remote `session-control` / E2EE owner-signed intents).
3. **`homeSessionId` compaction vs. rotation**: decide whether `homeSessionId` stays permanent with automatic context compaction or supports explicit session rotation while keeping `botId`-owned `WorkItem`s and Connectors attached.

## Evidence and Current Gap

- **Intended architecture (not yet implemented)**: `Bot Directory` Flock row family, `botId`-scoped multi-Bot ownership (`1 Primary Bot + N Specialist Bots`), per-recipient `{workspaceId}:bot-inbox:{recipientUserId}` stream with append-only receipts, lowest-trust `originPrincipalUserId` propagation, and Lane 1/2/3 cross-member admission with frozen `BotExecutionProposal` & standing narrow grants.
- **Existing codebase anchors (implemented today and reused by this design)**:
  - Per-user Bot lookup, `WorkItem`, proactive cards, and child liveness watchdog: [`packages/components/src/components/project-mode/project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts) (`findWorkspaceBotSession`), [`packages/shared/src/coordinator-work-items.ts`](../packages/shared/src/coordinator-work-items.ts), [`packages/shared/src/coordinator-actions.ts`](../packages/shared/src/coordinator-actions.ts), [`packages/shared/src/coordinator-watchdog.ts`](../packages/shared/src/coordinator-watchdog.ts), [`apps/cli/src/orchestration/coordinator-child-watchdog.ts`](../apps/cli/src/orchestration/coordinator-child-watchdog.ts).
  - Connectors catalog, right-sidebar tab, isolated trigger baseline, and atomic proposal pattern: [`packages/shared/src/coordinator-triggers.ts`](../packages/shared/src/coordinator-triggers.ts), [`packages/components/src/components/project-mode/coordinator-triggers-panel.tsx`](../packages/components/src/components/project-mode/coordinator-triggers-panel.tsx), [`apps/cli/src/automations/connectors/service.ts`](../apps/cli/src/automations/connectors/service.ts).
  - `Agent Role` workers, `session-access`, author identity, and E2EE intent verification: [`packages/shared/src/agent-role.ts`](../packages/shared/src/agent-role.ts), [`packages/platform/src/session-access.ts`](../packages/platform/src/session-access.ts), [`apps/cli/src/orchestration/operation-coordinator.ts`](../apps/cli/src/orchestration/operation-coordinator.ts), [`apps/cli/src/lib/e2ee/execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts).
- **Related Specs**: [Project Coordinator Mode](project-coordinator-mode.md), [Coordinator Connector Triggers](coordinator-connector-triggers.md), [Session Orchestration](session-orchestration.md), [Access to one conversation](session-access.md), [Message Author Identity](message-author-identity.md), [Agent Role Mentions](agent-role-mentions.md).
