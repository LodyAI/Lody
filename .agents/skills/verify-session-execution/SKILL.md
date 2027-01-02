---
name: verify-session-execution
description: Model-check Session Inbox delivery, Stop, admission, shared SQLite retries and reply waiting, or Roost dispatch index repair and execution progress. Use for bounded verification, counterexample replay and model maintenance.
---

# Verify Session execution

Choose a profile whose model can express the suspected ordering. For example,
a Stop blocked by index repair belongs to the Roost profile. A Stop racing
with final admission belongs to the Inbox profile.

## Run the relevant profile

Run from the repository root with the supported Node runtime, Python 3 and
Java 11+. Use a fresh external directory for each optional `--out` path.

**Session Inbox** covers delivery, scheduling, retry and output waiting.
Read the [proof obligations](../../../.agents/verification/state-machines/requirements.md)
and the [coverage](../../../.agents/verification/state-machines/coverage.json)
and [expanded coverage](../../../.agents/verification/state-machines/expanded-coverage.json)
maps for assumptions and production boundaries.

```sh
python3 -B .agents/verification/state-machines/check.py
```

On first use, pass `--prepare-tools --tools <fresh-external-directory>` to
install the locked replay dependencies. Reuse the directory with `--tools`.
Inspect `summary.json` and the raw evidence. Exit 0 means the requested checks
passed, 1 reports a property failure and 2 means verification was incomplete.
The expanded runner's `--source-only` and `--safety-only` options omit evidence
required for full verification.

**Roost dispatch index** covers bounded index writes, takeover, checkpoint
visibility and Stop while repair is blocked. Install workspace dependencies
and check the [Roost mapping](../../../.agents/verification/state-machines/roost-index.json).

```sh
python3 -B .agents/verification/state-machines/roost_index.py
```

This separate command runs TLC, checks eight deliberately broken variants
and replays the native contract with SQLite and a synthetic Agent. Inspect
the first failing stage. A nonzero exit can also indicate a stale mapping.

## Interpret evidence

Each map pins a product revision and exact source hashes. If a source changed,
identify the mismatch and review the affected behavior and model before
updating the map. Never refresh hashes just to make the check run.

To reproduce the pinned result, use an isolated checkout of `syncCommit` with
this revision's `.agents/verification/state-machines/` directory. Record both
revisions. A historical pass establishes no result for the current checkout.

A broken variant must fail for the expected reason. Replay counterexamples
against the owning production boundary. Selecting an input alone cannot prove
Agent execution. Report the checked revision, assumptions and omitted paths.
Consult the [state machines and verification limits](../../../.agents/docs/app-state-machines.md)
for chart generation, model maintenance and the limits of finite replay.
