# On-demand Provider quota refresh

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1535

[中文](2026-10-13-provider-quota-refresh.zh.md)

## Abstract

Composer and Agent settings previously displayed quota without asking for a current reading. Lody now projects Core's existing `rateLimits` capability into its Provider cache and requests an independent quota read when eligible UI becomes visible. A daemon-owned, short-lived ACP process queries independently without creating a session. Failed or ambiguous empty responses preserve cached quota; authoritative snapshot replacement and freshness timestamps remain deferred. The Antigravity compatibility readers originally added here were later removed; see [Antigravity quota removal](../simplification/2026-11-30-remove-antigravity-quota.md).

## Contract and ownership

Core already defines `_lody/rate_limits/get` and `{version: 1, query?: true}`. The shared Core query contract remains unchanged. Display requires a runtime declaration; refresh additionally requires `query: true` and Machine protocol `providerRateLimitsRefresh: 1`. Push-only providers can display existing quota. Builtin credential/account overrides, brand routes, Codex API-key profiles, and Antigravity providers remain ineligible; custom ACP providers own their declared account semantics.

The UI hook refreshes on visible composer/provider activation, foreground return, and popover opening. The workspace runtime coalesces requests and uses its existing local-control or Machine RPC route, then reconciles existing Flock handles. There is no polling, new subscription, guessed percentage, or loading overlay.

The RPC accepts only a persisted config ID plus routing identifiers. The daemon freezes that config, resolves the same launch/profile credentials, and runs initialize followed by the Core query. Terminal, filesystem, and permission grants are disabled. Core queries do not create sessions. Installed builtin runtime checks avoid automatic builtin installation; custom/registry commands retain their existing launcher behavior. The owned process is terminated before success. An unconfirmed cleanup quarantines that Provider until daemon restart rather than launching replacement processes.

Requests share a Provider/config-fingerprint owner: 15-second successful TTL, 5-second failure backoff, and bounded settled metadata. Existing ACP startup admission controls launch concurrency. A changed config waits for the previous raw operation to settle. UI unmount does not terminate shared work. Query timeout is 20 seconds after process startup, within a 45-second overall signal.

## Antigravity compatibility (removed)

Earlier revisions projected compatibility quota readers for legacy registry `antigravity-acp` (via an isolated `/usage` ACP session) and builtin Antigravity (via `agy --print /usage --output-format json`). Both readers and their capability projections were removed in [Antigravity quota removal](../simplification/2026-11-30-remove-antigravity-quota.md) to avoid user-agreement ambiguity around external quota probing.

## Persistence and ordering

Both push and pull use the existing Provider-scoped quota writer. A push revision fences late query results; config identity is rechecked before publication and inside the serialized Flock writer. Custom agent identifiers now round-trip in Provider-scoped keys, while legacy keys keep their builtin validation. This preserves the [Provider isolation decision](../bug-fix/2026-09-30-provider-rate-limit-isolation.md).

Claude/Kimi v1 adapters can encode upstream failures as empty snapshots. Consequently an empty query returns unsuccessful and preserves existing rows. Nonempty replies upsert reported buckets; absent buckets are not deleted. No new freshness timestamp is persisted or displayed. Strong empty/error semantics and full snapshot replacement require a separate adapter contract change.

## Alternatives and lifecycle assessment

A live conversation connection could avoid cold startup, but would couple cancellation and credential identity to conversation ownership. This implementation always owns a separate read-only connection. Core retains shared protocol definitions and adapters retain vendor requests; Lody does not read vendor credentials in the UI.

The Effect feature/fix assessment found ACP launch, startup gate/transport, and Loro coordination still expose Promise lifecycle boundaries. A native migration would require those unfinished dependencies and exceed this unit. The cache remains a small explicit Promise owner; this is not claimed as a native Effect migration. Broader lifecycle work stays in the [migration roadmap](../../proposed/architecture/2026-09-27-effect-lifecycle-migration-roadmap.md).

## Verification limits

Deterministic tests cover initialize/query without a session, capability negotiation, request coalescing/backoff, configuration and push races, cleanup quarantine, strict local routing, Machine RPC responses, custom Provider keys, and UI capability gating. Synthetic ACP stream tests in `apps/cli/src/agent/acp-runner.test.ts` cover Core rate-limit negotiation; no captured user transcript is committed.

Synthetic protocol tests do not establish published managed-runtime artifact compatibility. Temporary metadata fixtures cannot substitute for verification against matching installed artifacts. Adapter dependency revisions and the root lockfile must remain aligned for frozen CI installation; the workspace release-age policy still applies.
