# ACP capability refresh cache

Status: draft
Translation: current

[中文](acp-capability-refresh-cache.zh.md)

A `machine/acp-capabilities-refresh` request asks a machine what an agent advertises. The
machine used to answer it the only way it could: start the agent, take its `session/new`
response, stop it. On an idle machine that is the most expensive recurring thing Lody does,
and the answer almost never differs from the one already stored.

## What the machine promises

The machine answers from the capability entry it already persisted when, and only when, all of
these hold:

- The entry was produced by a real probe.
- Its `capabilitySourceVersion` is exactly the version the current launch inputs would produce.
  That version identifies the binary: the ACP adapter build, the managed runtime version actually
  installed, a runtime-override path or extension set, and a custom launch command.
- The machine itself recorded that the entry came from exactly the current launch inputs,
  **including the config's environment**. The source version cannot carry this: for custom and
  registry configs, and for every builtin except DeepSeek's endpoint, it does not depend on the
  environment at all, yet a token or endpoint change can change what the agent advertises.
- The entry is not a degraded result. Explicit degradation — a model, mode or permission select
  with zero choices, or a builtin with a static catalog reporting no modes, models or options —
  is never written over a persisted entry. The machine rejects the write at the persisted-row
  boundary, keeps the previous entry whole, returns `success: false`, records any advertised
  `authMethods` independently under the same request-order and launch-identity fence, and revokes
  cache-reuse eligibility while retaining the last valid entry's launch identity so an unforced
  refresh probes again instead of answering from stale memory. A completely empty incoming
  catalog is also rejected against a healthy entry with the same launch identity; a changed
  source or launch-input identity may replace it once valid, and legitimate reductions (fewer
  models, removed effort or fast controls, an omitted model selector alongside healthy options)
  are accepted. Historical degraded entries remain readable as `degraded`/stale because
  `getAcpCapabilityDegradationReason` derives the state from the stored row, so they miss and
  self-heal on the next refresh. The same predicate drives the capability authority: such an
  entry is `degraded` rather than `authoritative`, which keeps verification flows (onboarding,
  provider test, agent config verification) from reporting a usable provider, and makes the
  selector fall back to the currently selected model — or, for a completely collapsed builtin
  row, to static options as `provisional` display-only data — never as verified authority.

Changing any launch input — binary, override, command, or any environment value — is a miss.

The launch-input record is deliberately kept only in the answering machine's memory. The entry
lives in the Machine Flock document, which syncs to the cloud, and neither an environment value
nor any derivative of one — a hash of a low-entropy token can be recovered by enumeration — may be
written there. The cost is that a machine that restarts cannot attribute an existing entry to its
current inputs, so it probes each config once before trusting the cache again. As a controlled
config-change path, a machine-owned Agent edit whose launch identity actually changes clears that
Agent's stale capability and per-model rows inside the same private-store transaction (and removes
the shared projection on publish); no-op saves, renames, and replayed operations keep them, so a
legitimate minimal catalog cannot be locked out by an edit before a daemon restart. Such a real
edit also revokes the old in-memory fingerprint and fences in-flight probes, so an old fingerprint
cannot later admit an empty overwrite over a healthy row written by a new-launch session. Request
order is allocated before the cache read; deduplication keys the full launch identity; a
superseded in-flight probe is never revived by a newer matching request; and every main-row,
`authMethods`, and fingerprint write is serialized per config and re-checks the latest generation
and current launch identity at the final write boundary. Session-created capability and passive
per-model writes validate the launch snapshot owned by the returned `SessionManager` session,
captured after the private Agent launch is frozen and before Git credentials are injected,
covering create, resume, fork, fallback, replacement, and restore paths uniformly; the execution
service never overwrites that snapshot with a failed attempt's earlier capture, and the per-model
path re-checks the persisted config at write time and skips when the session has no verifiable
launch snapshot. After a probe's asynchronous capability write completes, refresh re-validates
the latest generation and launch identity, with the final generation check immediately adjacent
to the in-memory fingerprint update, so an edit during that write cannot be undone by the stale
probe. Rejected-write and cache-hit logs never include raw command-bearing source versions.

Older daemons that still answer `success: true` with a degraded catalog are rejected by the
client's full degradation predicate in onboarding, the config dialog, provider refresh hooks and
startup refresh (which leaves the config retryable). UI snapshots, overlays and incremental rows
apply the same same-source relative-empty protection while letting a newer cross-source row
replace an old source; projected `custom:` source versions never prove a custom launch, so edit
verification requires an exact command match or a fresh test. Rust per-model probing validates the
raw model selector, its choices and the switched model id before stripping the selector; shared
Rust rows project advertised sign-in methods without login command arguments and project custom
or override-bearing source versions to non-sensitive forms based on the trusted Provider
`cliType` (including raw handshake observations), while real sessions carry the canonical launcher
`source_version` separately from the protocol-negotiation `ver_hint`. A rejected degraded probe
persists those projected methods independently while leaving the old catalog, per-model rows and
`fetchedAt` untouched; absolute degradation assessment uses the raw observation with the trusted
runtime-override context, while relative same-source overwrite protection compares the projected
shared-row form on both sides. Rust probes are serialized per workspace/config with a generation fence,
final config re-read, and a commit lock shared with config edits; main, auth-method, and
per-model writes validate the expected Provider or pending-setup revision inside the actual write
transaction, retrying CAS attempts safely. Runtime probe fingerprints are bound to the Provider
revision they were recorded at, so an old revision's fingerprint cannot authorize an empty
overwrite over a healthy row written by a new-launch session. Launch-changing Rust edits persist
a private-store pending-cleanup marker, delete full capability/per-model keys, and compensate on
replay, reads, or restart if the shared cleanup fails; each cleanup acquires the target config's
commit lock and re-checks the marker before deleting, preventing concurrent cleaners from
deleting a newly written healthy row. Stale-session writeback skips when config reading fails or
the config disappeared.

An entry the machine cannot key on is never reused. If the expected version depends on work the
machine refuses to do without being asked — a managed runtime that is not installed yet — the
machine probes instead of guessing the version it would install. Entries older than a bounded
lifetime are re-probed, because an agent's slash commands, sub-agents, and model entitlements can
change in the agent's own configuration where Lody cannot see them.

The lifetime is measured from the last time a probe or a created session confirmed the entry,
not from the last time its content changed. Writers still skip rewriting unchanged content, because
every write costs a Flock write, flush and sync, but only while the entry is younger than half its
lifetime; after that an unchanged confirmation renews it. Without renewal an entry whose content
never changes would expire once and then miss on every request that followed.

A cached answer is indistinguishable from a probed one to the caller: it carries the same modes,
models, config options, commands, and capability entry, so a client writes it into its Machine
Flock rows the same way.

## What must still start the agent

Caching is the default path, not the only one. A request may set `force` to require a real probe,
and every request a person or a setup workflow asked for does:

- The Settings refresh a person pressed, which exists because they changed something Lody cannot
  see in the launch inputs.
- The `refresh-capabilities` CLI command, for the same reason.
- Capability verification after authentication succeeds, where the question is whether the new
  credentials actually work and what the account now entitles.
- Onboarding's provider test and provider setup's verification, which exist to prove the runtime
  Lody just installed really starts.

A machine that answers from a cache and a machine that understands `force` are the same machine,
so one negotiated capability covers both: a client sends `force` only to a machine that advertised
`acpCapabilityRefreshCache`, and omits the field entirely otherwise. Omission is the whole
mechanism, not a formality — a machine without the capability parses this request strictly and
would drop or reject one carrying an undeclared field, leaving a forced caller with a timeout
instead of a refresh. A machine that never advertised the capability also has no cache to opt out
of, so omitting the field still gives that caller the probe it asked for.

`force` is likewise absent by default on a machine that does support it, and absence there means
"you may answer from the cache". Both transports carry the field the same way, because the desktop
app and the machine daemon are upgraded separately and either can be the newer one.

## Refreshing is not a schedule

Startup capability discovery is one pass per client, recorded per config rather than per pass, so
a pass interrupted and restarted — losing presence does exactly that — does not re-probe configs
that already answered. Failed configs stay retryable. A client must not turn reconnection into a
recurring probe cycle; nothing in this protocol offers a refresh interval.

## Evidence

`packages/shared/tests/ai-capability-cache.test.ts` (reuse, expiry, unresolved version,
provenance), `packages/shared/tests/local-session-control.test.ts` and
`packages/loro-streams-rpc/tests/machine-rpc-server.test.ts` (the `force` flag on both
transports), `packages/shared/tests/machine-protocol-capabilities.test.ts` and
`packages/loro-streams-rpc/tests/loro-streams-rpc.test.ts` (negotiation: the emitted payload is
validated against a previous-generation schema derived from the current one, on both transports),
`apps/cli/tests/session-execution-service.test.ts` over a real `MachineDocument` (cache hit
starts no agent; override change, expiry, an environment edit, a restart, and `force` all do; an
expired entry re-probed with identical content is served from the cache again; a young one is not
rewritten; no environment value or digest prefix reaches the persisted rows),
`apps/cli/src/lib/loro/machine-document-capabilities.test.ts` (renewal threshold, rejected
degraded overwrites and per-model filtering), `apps/cli/tests/agent-setting.test.ts` (the expected version equals
what a launch stamps, and is unavailable while a managed runtime is missing),
`apps/cli/tests/session-execution-service-turns-part-2.test.ts` (degraded probe failure, retained
entry across a failed forced refresh, request-order and launch-identity fencing, stale-probe
dedupe, legitimate minimal catalogs after launch-input/config-edit changes, guarded auth methods,
and historical row healing), `apps/cli/src/lib/machine-agent-store.test.ts` (private-store
config edits clear stale capability rows only for launch changes, across replay, restart and
publish) and `apps/cli/src/lib/loro/machine-document-capabilities.test.ts` (rejected writes never
log raw source details; passive per-model writes reject a changed launch),
`packages/components/tests/use-machine-flock-rows.test.tsx` (same-source relative emptiness and
cross-source rows, degraded snapshots and incremental events preserve a healthy row while explicit
deletion still wins), `packages/components/tests/startup-network-behavior.test.ts` (degraded
`success: true` is retried, not settled), `packages/components/tests/agent-config-dialog.test.tsx`
(projected `custom:` source cannot prove verification),
`packages/components/tests/acp-selector-options.test.ts` (provisional static fallback) and
`packages/components/tests/startup-acp-capabilities-refresh.test.ts` (an aborted pass does not
re-probe what already answered). Rust coverage: `lody-agent` capabilities probe tests (raw
switched-model degradation is not persisted) and handshake assumptions (observed capabilities use
the canonical launcher source version, not the protocol `ver_hint`), engine data-plane tests
(rejected writes, per-model filtering, shared source/auth projection, trusted override
assessment, pending-setup revision bump, revision-fenced writes and config-edit cleanup across
restart), runtime `cloud_provider` four-step regression (old-revision fingerprint cannot authorize
a new session's healthy row overwrite) and `acp_helpers` tests; TS `SessionManager` tests bind the
frozen launch snapshot before Git env injection, passive per-model writes reject a changed launch
or missing snapshot, and delayed-flush config-edit race coverage verifies a revoked fingerprint
is not restored. Measured behavior before the change is recorded in
`.agents/notes/implemented/bug-fix/2026-09-16-acp-capability-refresh-cache.md`. Draft for human
review; tests do not grant approval.
