# Terminal automation failure is a delivered outcome

Date: 2026-12-11
Status: implemented
Translation: current

[中文](2026-12-11-automation-failure-delivery.zh.md)

## Abstract

A condition wait whose checks failed terminally ended silently: the frozen
error lived only in the machine-local ledger, so the agent that wrote the
program never learned of it, and the user saw a dead end with no self-repair
path. In one incident an agent registered six waits whose `ctx.exec` inputs
followed the `child_process.execFile` shape instead of the documented
`{command, args?, cwd?}` object; every check raised the same validation error,
five retries later each wait died, and nothing told anyone why. Terminal
failure is now an outcome: the engine publishes one `automation.condition.failed`
event through the same atomic pipeline as a match and queues one continuation
carrying the frozen error, subject to the same causal budget, admission
rechecks and slot supersession. Validation-shaped inputs fail at the first
check instead of burning the five retries reserved for transient errors. The
[Session automation events Spec](../../../../specs/session-automation-events.md)
records the intent; this note keeps the alternatives and trade-offs behind it.

## Decision

A failed wait queues exactly one failure continuation in the registering
Session. The continuation input carries provenance facts and the frozen error
as reference data; it does not direct the agent's work. The failure lineage
joins the slot, so a corrected re-registration supersedes it and withdraws the
not-yet-started failure wake, because the new wait's own outcome replaces the
old failure. A failure continuation costs the same single causal hop as any
continuation, so a repair loop that keeps failing terminates at the shared
depth cap. Inputs the frozen `ctx` shapes reject — an unknown read resource or
a positional or shell-string `ctx.exec` input — are tagged
`AUTOMATION_CHECK_INPUT_INVALID` at the interpreter boundary and fail the wait
at the first check; retry cannot heal a frozen shape, and the error count stays
reserved for transient observations.

## Alternatives

- **Silent failure (status quo):** rejected. The only witness was a
  user-facing note card, and the only diagnosis path was reading the ledger
  SQLite by hand — the incident's author did exactly that.
- **Fail fast on every error:** rejected. Observations travel over the local
  network and the host process table; transient failure is real, and waking
  the agent on the first transient blip would cost a turn per blip with no
  information gain. The five-error budget stays for genuinely transient errors.
- **Directive wake text** telling the agent to re-register: rejected. Text the
  product delivers to agents carries facts the agent cannot discover; it never
  adds workflow steps the user did not ask for. Whether to repair or drop the
  wait is the agent's own judgment.
- **Waking a fresh Session instead of the registering one:** rejected. The
  author of the broken program is the one actor that holds the context needed
  to repair it, and automation continuations bind the registering Session
  everywhere else.

## Consequences

A failed wait costs one agent turn per failure, where it previously cost
nothing — this is the price of self-repair, and the causal cap bounds
repetition. The `lody_automation` MCP description and the `program` schema
description now spell out the exact `ctx.exec({command, args})` object shape
and reject positional/shell strings, since the incident showed agents write
the wrong shape four-plus times in a row when they never see the signature.
`lastError` rides the continuation note popover and the remote control schema
so the user-facing failure card is no longer a dead end either.

## Evidence and verification

- Implementation: failure commit pipeline in
  `apps/cli/src/automations/storage/ledger.ts`, terminal routing and fail-fast
  in `apps/cli/src/automations/runtime/engine.ts` and
  `programs/codemode.ts`, failure prompt assembly in
  `actions/session-actions-legacy.ts`.
- Synthetic coverage: the five-error terminal failure accepts exactly one
  `automation.condition.failed` receipt with the frozen error, and a
  positional `ctx.exec` input fails at the first check with
  `AUTOMATION_CHECK_INPUT_INVALID` (`automations.test.ts`).
- Limit at the time: no live agent reproduction of the repair loop; supersession
  of the failure wake was covered by the shared supersession contract, not a
  dedicated test.

## Addendum (2026-12-18): admission rejected the failure wake it was built for

The first live terminal failure showed the delivery above never started:
`automation.wait.ready` admitted only `matched` waits, so the failure
continuation — whose wait is in state `failed` — was refused as `wait_revoked`
and dead-looped in `blocked` retries until manually cancelled. The synthetic
coverage had stopped at receipt acceptance and never ran the real admission
condition. The condition now accepts `failed` waits under the same receipt
identity, supersession and foreign receipts still revoke, and the admission
path is covered directly (`automations.test.ts`). The same incident exposed
the user-facing half: `cancelWait` early-returned on `failed` waits, so the
outcome card could never be dismissed, and the live-waits inventory kept
failed waits forever regardless of their continuation. Cancel now retires a
matched/failed wait to `cancelled` — the continuation belongs to the runtime
owner's fencing path — and ended waits leave the inventory once their
continuation settles.