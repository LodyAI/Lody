# Workspace Multi-Bot Collaboration

Status: draft
Translation: current

[中文](bot-workspace-collaboration.zh.md)

## Scenario

Today, each workspace member has at most one active standalone Bot session per workspace (`findWorkspaceBotSession` in [`project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts)). Multi-person teams need two extensions without building per-feature silos:

1. **Multiple Bots per member (`1 Primary Bot + N Specialist Bots`)**: each member owns one named personal **Primary Bot** plus any number of dedicated **Specialist Bots** (issue triage, sentiment monitoring, release automation) with isolated context, connectors, skills, and MCP defaults. The Primary Bot delegates tasks to the member's Specialist Bots, and an owner may optionally publish a Specialist Bot to the workspace directory so teammates can `@mention` it directly.
2. **Cross-member collaboration inside each member's private chat**: teammates can `@mention` another member's Primary Bot (or a published Specialist Bot) to send reminders, ask about shared work, hand off role-specific deliverables (PRDs, design specs, PRs) together with full conversation context, or request privileged execution on a machine owned by another member—with each participant interacting solely within their own private Bot conversation rather than forcing shared group threads.

## Scope and Boundaries With Existing Contracts

- **`Agent Role` stays a stateless Worker role**: [Agent Roles](agent-role-mentions.md) remain reusable execution presets (machine target, model/run config, instructions). Humans and Bots both dispatch concrete work to `Agent Role` workers; Bots do not replace or merge with `Agent Role`.
- **Same-owner `Primary Bot ↔ Specialist Bot` reuses existing orchestration**: because the authorization principal does not change within one owner's Bots, intra-owner dispatch, completion receipts, and loop limits directly reuse [Session Orchestration](session-orchestration.md) (`lody_session_chat`, `Operation`, `Session Inbox`, 16-hop `chainDepth`, `REVERSE_CHAT_FORBIDDEN`).
- **Explicit non-goals**:
  - **Persistent Bot memory**: constructed separately via Markdown files backed by Drive9 and intentionally excluded from this Spec.
  - **Proactive forgotten-branch / idle-staleness wakeups**: deferred until multi-Bot discovery and cross-member delivery are established.

## Architecture: Two New Primitives Over Four Existing Mechanisms

Only **two new primitives** are introduced—a discovery-only **Bot Directory** and a principal-crossing **Cross-Member Bot Inbox**. All other capabilities reuse existing Lody contracts:

| Capability | Owner / Reused Contract |
| :--- | :--- |
| Bot discovery, identity, and `@mention` lookup | **New**: Workspace **Bot Directory** (discovery & display only; never authority) |
| Principal-crossing delivery & offline queuing | **New**: Per-recipient **Cross-Member Bot Inbox** (single-claimer receipts, immutable origin provenance) |
| Same-owner `Primary ↔ Specialist` delegation & loop budget | Existing [Session Orchestration](session-orchestration.md) (`Operation` / `Session Inbox` / 16-hop `chainDepth`) |
| Isolated read-only execution for untrusted inbound text | Existing [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5 isolated baseline & exact-turn lease |
| Data readability & full conversation context transfer | Existing [Access to one conversation](session-access.md) effective access & personal read grants |
| Owner approval & progressive trust grants | Existing [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5 proposal & progressive grant model |

```mermaid
flowchart LR
  subgraph New["Two New Primitives"]
    Dir["1. Bot Directory\n(Workspace Flock row family)\nDiscovery & display only"]
    Inbox["2. Cross-Member Bot Inbox\n{workspaceId}:bot-inbox:{recipientUserId}\nPer-recipient queue + single-claimer receipts"]
  end

  subgraph Host["Recipient Host Runtime (Authoritative)"]
    Policy[("Owner-Local / Owner-Signed Policy")]
    Lanes["Action-Based Three-Lane Admission\n1. Deliver to human (no LLM)\n2. Isolated read-only session\n3. Owner decision / narrow grant"]
  end

  subgraph Existing["Reused Lody Substrate"]
    Orch["Operation / Session Inbox\n(Same-owner Bots & 16-hop chain)"]
    Access["session-access\n(Effective read scope & handoff read grants)"]
    Iso["Trigger Isolated Baseline\n& Atomic Proposal / Grant"]
    Worker["Agent Role (Worker)\nSkills · MCP · Connectors"]
  end

  Dir -->|"owner-bound botId"| Inbox
  Inbox -->|"syncs to recipient clients & claimer host"| Lanes
  Policy --> Lanes
  Lanes -->|"Lane 2"| Iso
  Lanes -->|"Lane 2 & handoff"| Access
  Lanes -->|"Lane 3"| Iso
  Lanes -->|"approved Worker run"| Worker
  Orch -. "same-owner dispatch" .-> Worker
```

### 1. `Bot Directory` (Discovery Only, Owner-Bound IDs)

The Bot Directory is a workspace Flock row family (same pattern as `agentRole`, containing zero secrets or local paths) used **strictly for discovery and presentation**:

- **Owner-bound `botId` (preventing both CRDT duplicates and routing hijacks)**:
  - A member's Primary Bot `botId` is derived deterministically from `(workspaceId, ownerUserId)`, preventing duplicate primary Bots under offline CRDT concurrency and letting senders verify ownership by recomputation.
  - A Specialist Bot `botId` is owner-bound (derived from owner + nonce, and owner-signed in E2EE workspaces) so a malicious workspace member cannot rewrite a mutable directory row's owner field to hijack deliveries or attachments.
  - `@mention` tokens bind to immutable `botId`, never `handle`. Handles need not be workspace-unique; pickers display the owner name from the workspace membership roster rather than the directory row.
- **Non-authoritative directory**: authoritative visibility, ownership, and standing grants live in the owner's host-local policy store (plaintext) or owner-signed policies (E2EE, matching [Access to one conversation](session-access.md) v3), never in mutable workspace Flock rows.
- **`homeSessionId` epoch derivation and `botId`-scoped state**:
  - `homeSessionId` derives deterministically from `(botId, epoch)` (analogous to Schedule `own_session`), eliminating concurrent offline dual-home creation; rotating a long home session increments `epoch`.
  - `WorkItem`s, Connectors, and Bot settings bind logically to `botId` so rotating `homeSessionId` preserves Bot state (requires a companion update to [Project Coordinator Mode](project-coordinator-mode.md) where `WorkItem` storage currently lives on a single session document).
  - **Multi-Bot deduplication**: a project or pull request wakes only the specific Bot(s) owning that `WorkItem` or subscribed via a Connector rule.
  - **MCP precedence**: `Turn override > Bot default > Project > Machine > Workspace`, **except** an explicit project-level disable (`[]`) is preserved and never silently re-enabled by a Bot default.

### 2. `Cross-Member Bot Inbox` (Principal-Crossing Delivery)

Only **cross-member** requests traverse the Cross-Member Bot Inbox; same-owner `Primary ↔ Specialist` traffic stays on existing `Operation` / `Session Inbox`.

- **Per-recipient private inbox**: each recipient owns `{workspaceId}:bot-inbox:{recipientUserId}` complying with the `{workspaceId}:` prefix in [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md). Private cross-member messages never enter workspace-wide readable documents.
- **Sender-side outbound guard**: outbound cross-member sends that include attachments or `sessionRefs`, or any outbound send initiated during a turn whose trust tier is lower than the owner's own human input (for example, an external connector wake), require **explicit sender human confirmation** before transmission. Issuing `sessionRefs` read grants follows [Access to one conversation](session-access.md) (authorized by the session's machine owner; personal-device signed in E2EE).
- **Offline visibility, single claimer, and mirrored receipts**:
  - Because the inbox syncs to the recipient's clients, incoming reminders, handoffs, and pending execution requests appear immediately even when the recipient's host machine is offline.
  - Each request has **one designated claimer host** (the owner-selected target machine M for delegated execution, or the target Bot's default machine otherwise). Client approval/rejection decisions and expiry act as inputs; the single claimer atomically accepts the first valid outcome by `envelopeId` and appends the authoritative receipt.
  - Terminal and progress receipts (`claimed`, `completed`, `rejected`, `expired`) mirror back into the sender's inbox so the sender never hangs without status. Expiry (`expired`) applies only to unapproved execution/disclosure requests (never to reminders or handoffs) and is evaluated only inside the claimer's atomic decision—never introducing wall-clock checks into E2EE execution-intent verification ([`execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts)).
  - Every claimed model/execution request runs in an **ephemeral isolated handling session**, never serializing into or polluting `toBot.homeSessionId`; `toBot.homeSessionId` displays concise summary or action cards only.
- **Immutable origin provenance and shared chain budget**:
  - Every request carries authenticated `originPrincipalUserId`, `originTrustTier`, `originBotId`, `targetBotId`, `correlationId`, and shares the 16-hop `chainDepth` budget in [Session Orchestration](session-orchestration.md) (requiring companion updates to [Session Orchestration](session-orchestration.md) and [Message Author Identity](message-author-identity.md)).
  - Downstream propagation preserves `originPrincipalUserId` and the minimum trust tier across the chain. An owner's explicit human approval resets `chainDepth` (matching an ordinary human turn), whereas an automated standing grant does not.
- **Context and artifact transfer**:
  - Sender `intent` (`notify`, `ask`, `handoff`, `execute_request`) is a **display hint only** and never grants authority.
  - **Full conversation context**: a `handoff` may attach `sessionRefs[]` accompanied by personal read grants under [Access to one conversation](session-access.md), enabling the recipient and recipient's Bot to read and cite full source transcripts without copying raw history.
  - **Attachments**: cross-member files/images transfer as **delivery-time snapshot copies** (irrevocable once delivered; retention follows the recipient session).

### 3. Action-Based Three-Lane Host Admission

The receiving host authorizes strictly by **(a) `originPrincipalUserId` & `originTrustTier`** and **(b) what the receiving side actually does**:

```mermaid
sequenceDiagram
  participant UA as Member A (Private Chat)
  participant BA as A's Primary Bot
  participant InboxB as B's Per-Recipient Inbox
  participant UB as Member B (Any Client)
  participant HostM as Target Machine M (Single Claimer)

  UA->>BA: "@B's Bot, deploy branch X on machine M"
  BA->>InboxB: Immutable request (origin=A, envelopeId, frozen brief)
  InboxB-->>UB: Pending request card visible immediately (even if M offline)
  UB->>InboxB: Client-signed decision (envelopeId, inputDigest, M, Role R, cap)
  HostM->>HostM: Single claimer atomically consumes decision; principal A -> B
  HostM-->>UB: Owner reviews output before reply (default)
  HostM->>InboxB: Authoritative receipt + mirrored reply to A's inbox
  InboxB-->>UA: Result summary & artifact refs in A's private chat
```

1. **Lane 1 — Deliver to Human Only (No Model Wake)**:
   - Reminders and `handoff` deliveries surface directly as inbox / private-chat cards without waking any LLM or spawning any Worker. On a `handoff` card, the recipient decides whether to start work and which `Agent Role` Worker to launch.
2. **Lane 2 — Isolated Read-Only Answer**:
   - Runs in an ephemeral isolated session using the shared isolated baseline and exact-turn lease from [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5, with **zero write, terminal, host/MCP credential, or `lody_session_create` / `lody_session_chat` tools** (breaking forwarding-based privilege laundering at the root).
   - **Strict readable scope**: restricted to the **intersection of `originPrincipalUserId`'s effective read access under [Access to one conversation](session-access.md) and the host's own readable scope**. In v1, Lane 2 does **not** read the host's local filesystem (preventing uncommitted code or `.env` disclosure) and does **not** load Drive9 memory.
   - Any published Specialist Bot that requires owner-local MCP credentials or host tools runs under **Lane 3**, never Lane 2.
3. **Lane 3 — Owner Decision or Standing Narrow Grant**:
   - **Two-step private reply drafting**: when Lane 2 cannot answer within readable scope, the recipient receives a card asking whether to draft a reply using private context. Only after the owner opts in does a read-only, no-write, no-terminal, no-dispatch drafting run execute; the resulting draft still requires owner review before sending.
   - **Delegated / privileged execution**:
     - **Explicit principal transition**: unlike intra-principal delegation in [Message Author Identity](message-author-identity.md), the **execution principal** transitions from `originPrincipalUserId` (Member A) to `approvingOwnerUserId` (Member B) **only** when B's signed decision (or a matching standing grant) is atomically consumed by the designated target machine M, while keeping A as immutable `originPrincipalUserId` in provenance and audit records. Git commits authored on B's machine follow the requester-differs-from-machine-owner contract in [Git Commit Identity](git-commit-identity.md).
     - **Frozen input & owner-chosen execution target**: B's signed approval commits `(envelopeId, inputDigest, targetMachineId, agentRoleId, permissionCap)`, where `inputDigest` hashes the exact frozen input blocks delivered to the Worker (either A's verbatim text + provenance header, or B's edited version), and B selects `agentRoleId` and permission cap at approval time. Subsequent tool calls follow B's normal permission mode.
     - **Honest exfiltration boundary**: executing on B's machine ensures B's credential channels, keys, and direct machine access are never exported to A. Because prompt injection inside A's input could still instruct the model to print sensitive data into its reply, Lane 3 execution outputs default to **owner review before returning to A** (auto-return requires explicit opt-in on a narrow standing grant).

## Scenario Composition Matrix

| Workflow | Composition |
| :--- | :--- |
| Member creates `1 Primary Bot + N Specialist Bots` | `Bot Directory` (owner-bound `botId`, `(botId, epoch)` home session) + `botId`-bound `WorkItem`s / `Connectors` / `Skills` / `MCP` + `Agent Role` workers |
| Same-owner `Primary Bot ↔ Specialist Bot` delegation | Existing [Session Orchestration](session-orchestration.md) (`lody_session_chat` / `Operation` / `Session Inbox`) |
| `@mention` teammate's Bot to send a reminder | `Bot Directory` (`botId`) → `Cross-Member Bot Inbox` → **Lane 1** (human card, offline-visible, no LLM wake) |
| `@mention` teammate's Bot to ask shared work details | `Cross-Member Bot Inbox` → **Lane 2** (isolated read-only session, `session-access` intersection, no local FS); if private context needed → **Lane 3** two-step owner-reviewed draft |
| Cross-role artifact & context handoff (PM → Dev, Design → Frontend, Dev → Ops) | Sender-confirmed `Cross-Member Bot Inbox` (`body` + attachment snapshots + `sessionRefs[]` with `session-access` read grants) → **Lane 1** handoff card |
| Cross-member / cross-machine privileged execution | `Cross-Member Bot Inbox` → **Lane 3** (client-signed decision consumed by target machine M → Worker execution → owner-reviewed reply) |

## Deferred Security & Permission TODOs (Refine Before Implementation)

The following deeper permission, transport, and cryptographic boundaries are intentionally deferred to a dedicated security refinement pass before implementation; recommended directions are recorded here so later work starts from the agreed constraints:

- [ ] **TODO 1 — Per-recipient inbox write-only / read-only transport, sender auth, quotas, and E2EE key layer**:
  - *Problem*: `{workspaceId}:bot-inbox:{recipientUserId}` requires any workspace member to append while only the recipient can read; existing UserSpace rules do not yet define per-stream write-only token scopes, plaintext sender authentication must not trust client-asserted CRDT fields, and sealing E2EE entries only to currently paired devices hides history from newly added recipient devices.
  - *Recommended direction*: define a server-authenticated append path (or write-only scoped token) as a v1 prerequisite; seal E2EE inbox entries to the recipient's per-user identity/content key layer (or document explicit new-device boundaries); enforce per-sender message count, payload size, retention/GC, and Lane-2 model-quota caps.
- [ ] **TODO 2 — Standing narrow grants (`actionTemplate` and dynamic membership)**:
  - *Problem*: free-text template matching falls back to LLM-as-gate; `requesterScope: 'workspace'` must clarify whether newly joined members inherit grants automatically.
  - *Recommended direction*: represent standing grants as typed structured parameter skeletons bound to `(botId, requesterScope, targetMachineId, agentRoleId, permissionCap, configRevision, grantRevision)` in owner-local / owner-signed policy, upgraded via [Coordinator Connector Triggers](coordinator-connector-triggers.md) §5 progressive trust, with explicit opt-in for auto-return and zero match for `external_connector` origins.
- [ ] **TODO 3 — E2EE cross-member attachment snapshot key lifecycle**:
  - *Problem*: specify exact per-file key wrapping inside the sealed inbox manifest, relay attachment-scoped download grants, and retention cleanup when transferring files originated in private sessions.
- [ ] **TODO 4 — Published Specialist Bots holding owner-local MCP credentials**:
  - *Problem*: define the exact UX and safety envelope for team-facing Specialist Bots (such as a shared Release Bot) that combine Lane 3 approval / standing typed templates with owner-MCP execution and output exfiltration checks.
- [ ] **TODO 5 — Companion Spec updates before implementation**:
  - Update [Project Coordinator Mode](project-coordinator-mode.md) (`WorkItem` storage ownership under `botId` + `(botId, epoch)` rotation), [Session Orchestration](session-orchestration.md) (carrying `originPrincipalUserId` & lowest trust tier across chains and resetting `chainDepth` on human approval), and [Message Author Identity](message-author-identity.md) (explicit execution-principal handoff at owner approval).

## Evidence and Current Gap

- **Intended architecture (not yet implemented)**: `Bot Directory` Flock row family with owner-bound IDs, `(botId, epoch)` multi-Bot state ownership, per-recipient `{workspaceId}:bot-inbox:{recipientUserId}` with single-claimer receipts, sender outbound confirmation, and Lane 1/2/3 cross-member admission.
- **Existing codebase anchors (implemented today and reused)**:
  - Per-user Bot lookup, `WorkItem`, proactive cards, and child liveness watchdog: [`packages/components/src/components/project-mode/project-board-model.ts`](../packages/components/src/components/project-mode/project-board-model.ts) (`findWorkspaceBotSession`), [`packages/shared/src/coordinator-work-items.ts`](../packages/shared/src/coordinator-work-items.ts), [`packages/shared/src/coordinator-actions.ts`](../packages/shared/src/coordinator-actions.ts), [`packages/shared/src/coordinator-watchdog.ts`](../packages/shared/src/coordinator-watchdog.ts), [`apps/cli/src/orchestration/coordinator-child-watchdog.ts`](../apps/cli/src/orchestration/coordinator-child-watchdog.ts).
  - Connectors catalog, right-sidebar tab, isolated trigger baseline, and proposal model: [`packages/shared/src/coordinator-triggers.ts`](../packages/shared/src/coordinator-triggers.ts), [`packages/components/src/components/project-mode/coordinator-triggers-panel.tsx`](../packages/components/src/components/project-mode/coordinator-triggers-panel.tsx), [`apps/cli/src/automations/connectors/service.ts`](../apps/cli/src/automations/connectors/service.ts).
  - `Agent Role` workers, `session-access`, author identity, and E2EE intent verification: [`packages/shared/src/agent-role.ts`](../packages/shared/src/agent-role.ts), [`packages/platform/src/session-access.ts`](../packages/platform/src/session-access.ts), [`apps/cli/src/orchestration/operation-coordinator.ts`](../apps/cli/src/orchestration/operation-coordinator.ts), [`apps/cli/src/lib/e2ee/execution-intent-verification.ts`](../apps/cli/src/lib/e2ee/execution-intent-verification.ts).
- **Related Specs**: [Project Coordinator Mode](project-coordinator-mode.md), [Coordinator Connector Triggers](coordinator-connector-triggers.md), [Session Orchestration](session-orchestration.md), [Access to one conversation](session-access.md), [Message Author Identity](message-author-identity.md), [Git Commit Identity](git-commit-identity.md), [Agent Role Mentions](agent-role-mentions.md).
