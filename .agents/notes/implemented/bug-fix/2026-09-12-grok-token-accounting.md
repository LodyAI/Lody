# Grok and DSH usage accounting

Status: implemented
Translation: current

[中文](2026-09-12-grok-token-accounting.zh.md)

PR: [#662](https://github.com/LodyAI/Lody/pull/662)

## Abstract

Core usage updates carry cumulative per-model snapshots plus an optional delta that the
snapshot already includes. Grok supplies per-prompt totals, so its adapter accumulates
them; DSH accumulates request usage with official DeepSeek list-price estimates. A
delivery queue of per-prompt totals was rejected because it does not repair that
mismatch. [Usage accounting scopes](2026-09-25-usage-accounting-scopes.md) later solved
restart continuity, and [per-turn native snapshots](2026-09-15-codex-per-model-attribution.md)
replaced this note's Codex design. Unreported background usage remains uncovered.

## Correction to the initial investigation

The original synthetic reproducer correctly demonstrated client snapshot replacement
and failure loss, but incorrectly treated ordered prompt delivery as a sufficient
accounting repair. A consumer expecting cumulative model counters needs adapter
normalization even if every prompt is delivered.

Claude's top-level latest-turn usage and cumulative modelUsage are intentionally
different scopes; that difference alone is not a bug.

## Contract and implementation

Core has an optional delta { usage, modelUsage }; cumulative modelUsage already
contains it. Consumers coalesce snapshots rather than add notifications. The shared
`SessionUsageAccumulator` (`packages/acp-extension-core/src/usage.ts`) retains operation IDs/counters, merges late corrections monotonically,
and preserves unknown costs. Replays and caller mutation cannot inflate totals.
No transcript or user content is retained.

Grok's two completion channels share the native prompt ID. The accumulator accepts
late per-model completeness corrections, skips replay, and keeps prompt usage in
the top-level snapshot. Reports lacking IDs or model attribution are not guessed.
The inclusive-to-disjoint cache/reasoning conversion and ticks / 10^10 remain.
The inspected official [Grok ledger](https://github.com/xai-org/grok-build/blob/37949780c144e37df692e3d669051a21fec24f20/crates/codegen/xai-chat-state/src/usage.rs)
supports whole-prompt totals; exact source mapping to the pinned runtime remains unproven.

The inspected @deepseek-ai/dsh-session and dsh-llm-deepseek 0.1.1-rc.2 package
declarations and implementation establish assistant/message.data.usage per request, event seq and
epoch-millisecond time, and request/context model attribution. DeepSeek's mapping
already subtracts cached input, but leaves reasoning included in completion output.
The adapter counts committed messages, not raw usage chunks, including multiple steps.

Official [pricing](https://api-docs.deepseek.com/quick_start/pricing/) was read
directly on 2026-09-13. DSH prices each request using its completion timestamp
and the UTC weekday schedule, then accumulates USD; unknown/custom routes stay unknown.
This differs from repricing a whole session at flush time and avoids changing
historical request estimates when a later turn crosses a pricing boundary.

## Builtin audit correction (2026-09-13)

This audit matrix describes baseline e2b55096, not current behavior.

Adapter tests alone did not establish end-to-end delivery. At that baseline the CLI
accepted only managed runtimes, excluding builtin `deepseek`. The receiver now accepts
every builtin and custom Agent, without adding DSH to managed downloads or enabling
cloud services in local composition.

| Provider | Inspected scope / delta                                                                     | Mismatch at baseline                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Grok     | Current branch accumulates prompt/model contributions and emits delta                       | Fresh processes lose the baseline; same-ID resume needs continuity. Exact locked-runtime source mapping remains unproven.        |
| DeepSeek | Current branch accumulates committed requests and emits delta; new sessions get fresh IDs   | Receiver exclusion fixed here; unreported internal requests remain outside coverage.                                             |
| Claude   | Query-wide model totals include subagents; no delta emitted                                 | Resume creates a new query with the same session ID; clear/reset also resets SDK counters.                                       |
| Kimi     | Locked f255222661c9 accumulates per-model/subagent usage since activation; no delta emitted | Resume keeps the session ID but establishes a new usage baseline. A submodule edit does not update the managed artifact.         |
| Codex    | Locked 0.153.4 thread totals; no modelUsage or delta emitted                                | Inclusive buckets violate Core; current-model fallback misattributes old usage; reset offsets do not survive successful flushes. |

The pinned [Codex decoder](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/codex-api/src/sse/responses.rs)
keeps cached/cache-write tokens inside input and reasoning inside output. Its synthetic
100 input / 10 output example includes 40 cached, 60 cache-write and 5 reasoning.
Executing the baseline adapter mapping yielded an independent-bucket sum of 155, not
110, and omitted cache creation. Correct disjoint buckets are 0 input + 40 read + 60
write + 5 output + 5 reasoning. The [native protocol](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/protocol/src/protocol.rs)
also resets counters on context-window fill; `last` is not an exactly-once delta.
Claude's [SDK contract](https://code.claude.com/docs/en/agent-sdk/cost-tracking)
distinguishes latest-turn main-agent usage from query-wide model totals and resets.

Synthetic execution of actual extracted receiver/adapter methods and the locally
inspected consumer reducer (no private source published) establishes: DeepSeek was
dropped; model A=100 followed by model B=thread-total 200 produces 300; same-key
1000 then a fresh lifetime's 200 produces no increment. These are
code-level reproductions, not customer observations or authenticated runtime runs;
the reset fixture establishes consumer behavior, not reset frequency.

The parser preserves optional delta for every provider; persistence receives only
snapshots. Never invent delta costs or treat top-level usage as a complete delta by
default. Random per-notification identities and blindly adding replayable deltas do not
establish an accounting lifetime; the scopes decision linked above does.

## Current provider behavior

- The delivery boundary (`apps/cli/src/lib/usage/usage-tracking-service.ts`) projects
  token and cost fields because the persistence endpoint rejects aggregate
  webSearchRequests and model-level contextWindow. contextWindow stays only at aggregate
  scope. Search counts are omitted at both scopes per product direction.
- DSH prices the registered `deepseek-official` route; custom endpoints receive no USD.
- Codex normalizes inclusive input/output and keeps cache creation. Its attribution and
  scope rules are in the per-turn note linked above.
- Claude splits available thinking tokens, propagates unknown-price history and reports
  billed cancelled results. Unrecorded thinking detail cannot be reconstructed.
- Kimi derives delta from the last successfully emitted activation snapshot, with
  serialized emission and success-only baseline advancement.
- The CLI preserves unknown costs and provider estimates. Without a cache-write tariff it
  omits an estimate rather than charging the cache-read tariff. Empty Core aggregates have
  no cost.

### Delivery ablation (2026-09-15)

The real delivery service ran in an isolated test harness (only transport stubbed).

| Ablation                                                                 | Observable result                              | Decision                                                          |
| ------------------------------------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------- |
| Remove internal snapshot re-cloning and redundant staged null check      | No failure                                     | Keep removal: entry owns a copy; merge helpers return new objects |
| Replace the at-most-one-element delivery array with one nullable payload | No failure                                     | Keep: newer updates remain coalesced separately                   |
| Remove entry ownership copy                                              | 1 failure: caller changes delivered 200 to 999 | Restore                                                           |
| Remove shared in-flight drain guard                                      | 1 failure: deliveries become 100, 100, 200     | Restore                                                           |

Passing synthetic tests establishes these covered behaviors, not production end-to-end
verification.

## Alternatives and limits

- Rejected: queue per-prompt deltas into a cumulative consumer; still undercounts.
- Rejected: provider-specific accumulation in Lody; native semantics belong in adapters.
- Retained: process-local acknowledged delivery and retry.
- Chosen: a shared accumulator and additive optional delta, preserving legacy wire
  compatibility. It retains accounting IDs for the active lifetime, not a durable ledger.
- DSH covers reported ACP-owned session events, not unreported internal/subagent
  requests. A request spanning a rate boundary is estimated at completion, not invoiced.
- Existing historical undercounts are not repaired.

## Verification

Core accounting tests, Grok proxy tests, DSH ACP boundary and accounting tests, and the
CLI delivery and parser tests use synthetic fixtures and injected event times/signals.
No authenticated runtime call or raw user sample was used.

[Current delivery Spec](../../../../specs/usage-delivery.md)
