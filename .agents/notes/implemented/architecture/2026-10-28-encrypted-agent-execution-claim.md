# Shared encrypted agent execution claim

Status: implemented
Translation: current

[中文](2026-10-28-encrypted-agent-execution-claim.zh.md)

## Abstract

The durable Meta/history dispatch path and a realtime offer can describe the same
user turn while carrying different transport requests. In-memory dispatch guards
cannot prevent another start after a daemon restart. Both entry paths use the
SQLite execution journal with a stable `userTurnId` intent before creating
or restoring an agent or submitting its prompt. Unknown outcomes never permit a
retry; production authorization uses the same workspace host, with an optional
injected override and fail-closed behavior when the capability is absent. Other
members can start work only under an owner-signed machine policy.

## Boundary and authorization

This extends the [host journal boundary](2026-10-26-e2ee-realtime-journal.md) and
its [workspace-scoped recovery](../bug-fix/2026-10-27-e2ee-realtime-journal-recovery.md).
Execution records follow their raw-frame receipts, reset retirement and retention
policy. There is no timeout takeover, evidence pruning or plaintext fallback.

```text
Meta/history -> dispatchPreparedSessionTurn --+
RPC offer -> watcher -> prepared dispatch ----+-> start/continue plan
                                                  verify original turn signer
                                                  authorize(workspace, device, project)
                                                  journal claim(userTurnId)
                                                  agent creation/restore/prompt
                                                  retain settlement
```

`LodyOptions.authorizeEncryptedExecution` has the same call/result shape as
`host.authorizeExecution` from [#1991](https://github.com/LodyAI/Lody/pull/1991):

```ts
type AuthorizeEncryptedExecution = (
  workspaceId: string,
  requesterDevice: string, // verified device transport key, lowercase hex
  localProjectId?: string
) => Effect.Effect<ExecutionAuthorization, unknown>;
```

The production turn origin resolver is supplied by the encrypted workspace host,
not by history author fields. Since the owner decision of 2026-11-10 it verifies the
signed execution intent stored with the turn row
([signed execution intents](2026-11-10-e2ee-signed-execution-intent.md)):
it recomputes the content digest from the invocation configuration that will run and
checks the signature for this workspace, machine, session and message. No original
frame, reconstruction or `forkAt` is involved, so a snapshot carries the same evidence.

Execution identity is the verified signing device and its ledger actor, returned
as `requesterCryptoUserId`. The native `host.authorizeExecution` resolves that
device in the current verified ledger and checks its membership, role and
revocation state. Another active device of the machine's own
member can execute; Guest/recovery/revoked devices remain forbidden.
Another member can execute only when a current owner-signed policy shares the machine
and every resolved local project, otherwise the start is refused with
`e2ee_machine_not_shared`. [Machine sharing](2026-10-28-e2ee-machine-sharing.md)
replaced the first version's rule that refused every other member.
The original signature and current authority remain separate
checks. UI `requesterUserId`/turn account IDs are display metadata and are never
compared with the crypto actor, used to select authority, or bound into new
execution claim evidence. Display-field edits do not change execution input.
Older execution evidence containing an account field still matches by session and
turn without rewriting its exact bytes or permitting another start. The machine
adds no account directory query or inferred account-to-crypto mapping. Encrypted
watcher dispatch bypasses ordinary account visibility/catalog admission and does
not read or publish account-based authority snapshots; it still must pass the
execution service's verified-device and ownership-or-sharing gate. Ordinary
workspace visibility and project-sharing admission is unchanged.
Thus revoking one device denies its pending turns even while its user and another
device stay active. A missing or invalid signature and modified execution input
prevent a new start with their own refusal reasons. A snapshot signer never becomes
the origin of every old turn inside that snapshot.

Only an unreadable ledger leaves a turn pending, without a journal start, failure
marker, handled pointer or completed Inbox input. The watcher reuses its per-session
admission retry owner. New evidence wakes it at once: the host reports each received
frame for its document and each confirmed ledger read. The timer is only a fallback,
doubling from one second up to five minutes. Stop, unwatch and ownership changes
cancel that owner. No time window applies to an execution input.

Realtime offers supply the same verified intent evidence through the same execution
boundary. Errors remain errors; cancellation belongs to the caller's Effect fiber.
Production `Lody.create` defaults to the same owned host's `authorizeExecution`;
`LodyOptions.authorizeEncryptedExecution` remains an optional compatible override.
A missing capability denies new starts; omitting the override uses native host
authorization rather than denying every encrypted turn.

The execution key is `(genesis, workspaceId, targetMachineId,
agent-start:<userTurnId>)`. Its immutable bytes encode the intent version, session,
turn and content digest. Transport request IDs and signed/encrypted frames
retain independent journal records; they must not become business execution IDs.
Other content under a started ID is refused, and an input cancelled before it started
is retired. An identical completed request does not
run again; already terminal history is preserved. Stale pending history receives a
visible refusal. A retained start without confirmed completion displays "Result
unknown" and is never taken over.

## Ownership, cancellation and failure containment

- Trigger/owner: each encrypted Lody workspace lazily owns one journal instance under
  its device-key-scoped content directory. SessionExecutionService's existing turn
  fiber owns authorization, claim, raw ACP work and cleanup. Ordinary workspaces
  install no gate and open no execution database.
- Cancellation/handoff: cancellation before claim leaves no start evidence. After
  claim, even cancellation before prompt leaves conservative uncertainty. Existing
  ACP drain and session release ownership remain intact. A disconnected encrypted
  submission cannot use ordinary stale-connection replay: no output does not prove
  non-consumption. The ordinary recovery behavior remains covered by its suite.
- Failure/recovery: journal open/claim failure refuses only this workspace's turn;
  it does not block content startup, unrelated workspaces or ordinary dispatch.
  The journal uses a 5-second SQLite busy timeout. Missing main files
  with retained control evidence are errors, never silently provisioned replacements.
  Explicit reset retains retired execution keys; a new user turn has a new key.
- Confirmed credential revocation: branded errors from the fixed machine-credential
  endpoint do not enter the pending-evidence retry. The host synchronously closes new
  execution admission and invalidates its native grant cache, then reuses the
  removal callback to drain only that workspace. Whole-member removal keeps the
  identity-verified durable receipt and managed-data erasure. A single-device revoke
  stops/closes without claiming whole-member removal; see
  [desktop device revocation](2026-10-30-e2ee-desktop-device-revocation.md) for its cleanup.
  Network errors, arbitrary error-message strings and unknown authorization failures
  do not authorize that terminal path. Shared refresh I/O remains owned by the native
  Scope until close; terminal invalidation rejects cached and in-flight grants.
  A synchronous open check inside the SQLite claim also rejects a late authorization
  result after closure, including an injected authorization implementation. Existing
  completed/uncertain evidence stays readable and never permits a new execution.
- Completion: after the turn body settles, a small fixed settlement marker is
  persisted. It is not an encrypted response or proof of business success. A failed
  finish write logs through the owning turn's observed warning boundary and leaves
  the start uncertain; it never reruns the business action or blocks independent
  release. Existing journal exact-outcome retries remain available.

The realtime journal is the only durable execution gate. The first version kept a
separate store of original encrypted frames to prove who sent a turn, with bounded
network recovery when one was missing. [Signed execution intents](2026-11-10-e2ee-signed-execution-intent.md)
replaced it: the evidence travels with the turn row.

The gate composes native Effects in the existing turn fiber and adapts only
the synchronous SQLite leaf. It launches no nested runtime and has no
global failure cache or dependency on a realtime connection. The watcher owns delayed
admission retries. Session, Repo and MessageHandler remain Promise dependencies.
No end-to-end latency improvement was measured.

## Evidence and limits

Synthetic tests in the [startup](../../../../apps/cli/tests/session-execution-service-startup.test.ts),
[watcher](../../../../apps/cli/tests/session-dispatch-watcher.test.ts) and
[journal](../../../../apps/cli/src/lib/e2ee/realtime-journal.test.ts) suites cover two
independent service instances for one turn, overlapping RPC and prepared durable
execution, reopened completed and uncertain journals, denied/expired durable create,
disconnected submission without retry, corrupted-workspace isolation, ordinary and
healthy-workspace execution, exact intent binding, cancellation before admission,
backwards clocks, failed completion writes, missing used journals and explicit reset.
Composition tests verify lazy journal access, missing-capability denial and ordinary-path absence.

These tests use real SQLite, injected time and explicit synchronization signals;
they do not assert a throughput threshold or real encrypted network delivery.
Real signed-ledger/content and SQLite tests additionally cover same-user device
revocation, independent display accounts, payload changes and signature rejection.
A [production-construction regression](../../../../apps/cli/tests/e2ee-runtime-execution.test.ts)
uses real custody, signed ledger/content, SQLite, native authorization and the actual
`Lody.create` composition without an authorization callback or mock host. It rejects
turns signed before device revocation, member downgrade to Guest or member removal,
despite an otherwise valid display account. Other cases cover cached authorization
after a credential revocation and a late authorization claiming a start after close.
Exact credential-response parsing does not trust a removal-looking error message.
Ordinary `not_visible` and `project_not_shared` verdicts remain definitive denials.
