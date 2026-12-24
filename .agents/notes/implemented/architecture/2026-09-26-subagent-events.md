# Normalize provider subagent events at the adapter boundary

Status: implemented
Translation: current

[中文](2026-09-26-subagent-events.zh.md)

## Abstract

Builtin providers expose different subagent surfaces: separate child transcripts,
task summaries, or queryable output tails. Core normalizes them into three event
kinds with explicit per-run capabilities and ACP content reuse, and the host stores
each run's output in the parent history. This adds adapter work but makes missing
provider output visible rather than pretending every task has a complete live
transcript. The user has confirmed that Codex works; the other adapters have source
integrations and synthetic coverage but no recorded live verification. Durable
reconnect reconciliation is not implemented.

## Event inventory

The schema and semantics live in the [draft Spec](../../../../specs/subagent-events.md).
This table records the original pre-integration inventory. Current source support
is recorded under “Remaining builtin adapters” below.

| Provider | Native input and existing adapter surface                                                                                                                                                                        | Mapping chosen and limits at the time                                                                                                                                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude   | SDK `task_started`, `task_progress`, `task_updated`, `task_notification`; child messages use `parent_tool_use_id`. Native ACP mode emits `subagent_spawned`, `subagent_state_update` and ordinary child updates. | Start/metadata/terminal facts → snapshot; summary/last tool/usage → progress; child text/thought/tool updates → output. Only actual subagent tasks enter this stream; Bash/background/scheduled tasks remain separate.                                     |
| Codex    | `collabAgentToolCall`, `subAgentActivity`, child `turn/*`, `item/agentMessage/delta`, reasoning and tool `item/*`. Adapter already emits native ACP spawn/state and child output.                                | Lifecycle → snapshot; child content → output. Do not claim native numeric progress when absent. Tool activity can remain in output without synthetic counters. Reused terminal threads need new run identities.                                            |
| Grok     | `_x.ai/session_notification`: `subagent_spawned`, `subagent_progress`, `subagent_finished`; child ordinary ACP output; xAI `tool_call_delta_chunk` carries raw argument fragments.                               | Lifecycle → snapshot; duration/turns/tools/context/errors → progress; child ACP → output. Buffer argument fragments within the adapter and emit valid ACP tool updates, never parse incomplete JSON as complete input.                                     |
| Kimi     | Main-agent `task.started` / `task.terminated` → Core `_meta.lody.task`; list/output/cancel endpoints. Child executor writes output after completion.                                                             | snapshot plus terminal summary; stream empty; outputRead final_tail. ACP subscribes to main-agent content, not child deltas. Live child output requires new engine-to-adapter subscription work.                                                           |
| Pi       | Child `message_update(text_delta)` appends a bounded buffer; `tool_execution_start` publishes lastToolName; child exit publishes lifecycle. Core list/output/cancel supported.                                   | snapshot and progress; outputRead live_tail; stream currently empty. Live text output is feasible by forwarding already-received deltas, but is not shipped. Tool names are progress, not full tool calls; thought/tool-result feeds need additional work. |
| DSH      | Preset subagent/spawn/fork/control tools; ACP processes only owned registered Agent/session events.                                                                                                              | Existing parent tool calls remain parent output. Do not synthesize a child solely from its title. Dedicated child discovery, ownership and event subscriptions are needed before advertising normalized lifecycle/output.                                  |

Stream categories are advertised per run, only where the adapter implements them.
Plan streaming is allowed by the schema but not claimed for every provider. Cancel support is independently negotiated; native
spawn/state support alone does not imply cancellation support.

## Rationale and alternatives

1. Three events instead of one large provider union: full task snapshots make
   state recovery explicit, sparse progress preserves optional observations,
   and ACP output keeps existing rich content/tool behavior. The UI has one reducer.
2. A run is not an agent: Codex can reactivate a terminal thread. Grouping only by
   native agent ID merges different executions and accepts late output incorrectly.
3. Observation loss is not execution failure. Existing task status unions collapse
   several outcomes; the run projection retains cancelled/unknown and reasons.
   Do not rewrite legacy rows to infer facts that were never stored.
4. Keep progress separate from accounting. Grok context occupancy is not cumulative
   billing, while providers account for child usage differently.
5. Keep queries separate from streaming. Pi's repeated text tails overlap; Kimi's
   output appears at completion. Calling either `output: true` a live transcript
   would overpromise and can duplicate content.
6. Use ACP delivery order without envelope stream IDs or sequence numbers.
   This keeps the initial contract small without suggesting a replay guarantee
   the providers do not supply. Reconnection marks observation incomplete;
   future history recovery needs its own reconciliation contract.

An alternative is native ACP child sessions end to end, adding only Core progress
metadata. That follows the draft directly and avoids a new content envelope, but
requires host support for multiple wire identities, draft variants and xAI
normalization; task-only providers still need synthetic child sessions. The
envelope reuses ACP payloads while centralizing that adaptation. The host's ACP v2
driver has since adopted the native route: `v2-event-mapper.ts` reads
`subagent_update` and child-session updates directly, and the envelope below serves
v1 connections (`v1-uplift-mapper.ts`). Poll-only unification is simpler but loses tool/thought fidelity
and introduces overlapping snapshots; lifecycle-only unification does not meet
the requirement to inspect execution details.

## Implementation and evidence

### Codex-first implementation

Companion PRs: [Core contract](https://github.com/LodyAI/acp-extension-core/pull/15)
and [Codex adapter](https://github.com/LodyAI/acp-extension-codex/pull/56).
Host/UI PR: [Lody #996](https://github.com/LodyAI/Lody/pull/996).
Codex came first. Core owns the
`_lody/subagents/event` validator and bilateral v1 capability. Codex adapts its
existing native router, with new opaque run IDs for reused executions and no
synthetic numeric progress. The client validates root/run ownership before
forwarding events or accepting consent requests. Child permission tool IDs are
namespaced on the root interaction path; canonical child output retains native IDs.

```text
Codex child events → Core envelope → AgentClient → HistoryWriter
                                                  └─ subagent_task.run
                                                     ├─ snapshot / progress
                                                     └─ text / thought / tool / plan
```

Each run stays in its initiating assistant entry, including updates received
during later turns. Tool enrichment is isolated per run and permission mirrors
do not duplicate edit evidence. Message/turn identities stay child-local. Existing
histories remain compatible. The daemon advertises `subagentEvents` v1; live
UI is gated on it, while retained transcripts are readable offline. The compact task
list shows the latest action and a dialog shows the full retained history.

No `streamId`, sequence field, replay guarantee or new scheduler is introduced.
Disconnect preserves partial history as unknown/incomplete. Codex runs claim neither
per-run cancellation nor output queries. Non-text message chunks mark the transcript
incomplete; tool rich content is retained. No transcript cap is added.

Behavioral validation covers negotiation, permission ownership, connection loss,
nested/reused runs, late output, cross-turn persistence and tool isolation. The user
confirmed live Codex behavior. Durable reconnect mappings are not implemented, and the
linked Spec remains a draft.

The daemon advertises `subagentEvents` and `codexAuthProfiles` independently;
neither capability implies the other. Subagent history keeps its dedicated
dialog while the DeepSeek-only thought visibility remains a parent-conversation
rule. HistoryWriter keeps both run-owned child output and durable submission
preparation; neither feature introduces a second writer.

### Remaining builtin adapters

Companion PRs: [Claude #36](https://github.com/LodyAI/acp-extension-claude/pull/36),
[Grok #23](https://github.com/LodyAI/acp-extension-grok/pull/23),
[DSH #25](https://github.com/LodyAI/acp-extension-dsh/pull/25),
[Kimi #18](https://github.com/LodyAI/acp-extension-kimi/pull/18), and
[Pi #7](https://github.com/LodyAI/acp-extension-pi/pull/7).

All new paths require bilateral v1 negotiation and preserve legacy clients. The
existing host, persistence and UI need no provider-specific branches. Core's
per-activation emitter handles fresh run IDs, terminal protection and partial snapshots;
adapters own native ordering, subscriptions and ancestry.

| Adapter | Source integration                                                                       | Limits                                                                                     |
| ------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Claude  | Native routing → snapshot and text/thought/tool/plan; SDK progress → progress            | Actual subagents only; unknown consent ownership denied; no child replay into root history |
| Grok    | Native lifecycle/progress, child ACP, cumulative argument fragments, attempt-aware reuse | Context tokens are not billing; not validated against the live runtime                     |
| DSH     | Scoped start/end establishes ancestry; local descendants reuse rich tool projection      | Non-local children expose lifecycle/final summary only; no delegated questionnaires        |
| Kimi    | Task registry discovers children; Klient streams nested tasks and text/thought/tools     | Subscription may miss initial output, so mark incomplete; engine unchanged                 |
| Pi      | Child JSONL text/thinking/tool events and process lifecycle/progress                     | No child questions or nested spawning; native process ownership unchanged                  |

Claude, Codex, Grok, Kimi and Pi report `cancel: false` and `outputRead: 'none'` per
run. DSH reports cancellation and a live tail for its local children and a final tail
for the rest. Existing task-ID APIs are unchanged. Consent uses root ACP requests with
run ownership and namespaced tool IDs; canonical child tools retain their native IDs.
Kimi and Pi remain outside the root workspace graph. The MiniMax Code and Devin
adapters were added later and use the same Core events.

Tests cover normalized payloads, legacy paths, nested ownership, execution reuse,
late output and streaming history. No paid or live provider other than Codex was executed.

### Ablation of apparent redundancy

Controlled deletions used the existing Core and Grok behavior suites, not source-text
assertions. Removing Core's preliminary `get` in `start` changes no behavior:
`live` already performs that lookup and rejects missing or terminal runs. Grok's
terminal status classification is computed once for state and incompleteness, with
explicit completed/failed/cancelled/unknown coverage.

Two deletion candidates were rejected and restored. Removing Core's output liveness
guard fails the retained-transcript assertion by admitting a late terminal output.
Removing Grok's `turns`/`tool_calls` mappings fails the final-counter assertion;
native progress and completion genuinely use different field names. The original
Grok test omitted final counters, so it was extended before evaluating that deletion.
These are bounded
equivalence checks, not proof of live-provider parity or a repository-wide audit.

### Source inventory at the time of the investigation (September 2026)

- Claude pin `f88c966a`, Codex pin `5e18d2a0`, Grok wrapper pin `21768816`,
  DSH pin `48dc9556`, Kimi source pin `4befe38f`, Pi source pin `49570ee8`. All have
  moved since; use the submodule pins and runtime manifests for current versions.
- Kimi's managed source is `d4caf044fe0c`, Pi's is `e6debc2f6aac`; their inspected
  task/output behavior has the same limitations. A source gitlink is not the
  managed artifact: a source integration ships only when the artifact is published and
  pinned.
- Grok public source `f0e3be11` is 1.0.41. The same lifecycle/progress surfaces
  occur in public 1.0.38 snapshot `4247f661`; no exact 1.0.40 source snapshot/tag
  was found, so the 1.0.40 binary was not verified.
- Existing [client-surface decision](../simplification/2026-09-12-subagent-client-surface.md)
  removed unused host list/output wrappers. This change added a real UI consumer
  without restoring them. Existing
  [single-writer decision](2026-09-07-single-history-writer.md)
  remains authoritative for persistence ownership.
- The user confirmed live Codex behavior. The other adapters need their own
  live checks; Codex success does not
  establish equivalent output or deployment parity for other providers.

Source entry points: [Claude routing](../../../../packages/acp-extension-claude/src/native-subagents.ts),
[Codex routing](../../../../packages/acp-extension-codex/src/subagents/CodexSubagentEventRouter.ts),
[Kimi ACP](https://github.com/LodyAI/acp-extension-kimi/blob/4befe38ffe0a1d8b0313162c40e7359ed95e5244/packages/acp-server/src/session.ts),
[Kimi task output](https://github.com/LodyAI/acp-extension-kimi/blob/4befe38ffe0a1d8b0313162c40e7359ed95e5244/packages/agent-core-v2/src/agent/tools/agent/subagent-task.ts),
[Pi tasks](https://github.com/LodyAI/acp-extension-pi/blob/49570ee8f6358e804d3c2481a378960009ad478f/src/subagents.ts),
[DSH adapter](../../../../packages/acp-extension-dsh/src/adapter.ts),
[Grok events](https://github.com/xai-org/grok-build/blob/f0e3be1100ef5252488e3be8bb0e91cf68d8c305/crates/codegen/xai-grok-shell/src/extensions/notification.rs),
[Grok routing](https://github.com/xai-org/grok-build/blob/f0e3be1100ef5252488e3be8bb0e91cf68d8c305/crates/codegen/xai-grok-shell/src/leader/server.rs).
