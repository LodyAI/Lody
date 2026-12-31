# Host-owned external checks for Automations

Status: implemented
Translation: current

[中文](2026-10-28-automation-external-checks.zh.md)

## Abstract

Automation conditions depended on Lody-owned observation adapters, so waiting for a new external service required product work. `ctx.fetch` and `ctx.exec` are two generic operations a condition can call, with the same interpreter, persisted polling and same-Session continuation. The Agent writes one bounded check; the Host runs it, cancels it and retries it. Local command execution has the local OS user's authority and is not a read-only sandbox, and checks may repeat. The registration-time capability grants, network-target restrictions and crash reconciliation of the original design are not implemented.

## Decision and boundaries

This extends the [automation coordinator](2026-10-25-session-automation-coordinator.md), independently of the [CodeMode interpreter choice](2026-10-28-codemode-automation-interpreter.md). `ctx.read` remains the source of internal observations and their trusted evidence. Two generic Host operations replace the need for a deployment-service adapter catalog. The result stays `false | { resumeText, payload? }` and the scheduler is unchanged.

This deliberately revises the coordinator's exclusion of a generic command runner. Interpreter restrictions cannot make arbitrary commands read-only, so allowing local execution during unattended checks is the consequential part of the decision.

- [`programs/codemode.ts`](../../../../apps/cli/src/automations/programs/codemode.ts) exposes the read, fetch and exec tools and creates the guest `ctx` wrapper. It sets a 30-second evaluation limit, 32 tool calls and four concurrent slots shared by all three. Registration validates function syntax without execution.
- [`context/fetch.ts`](../../../../apps/cli/src/automations/context/fetch.ts) and [`context/exec.ts`](../../../../apps/cli/src/automations/context/exec.ts) own the two operations.
- [`runtime/engine.ts`](../../../../apps/cli/src/automations/runtime/engine.ts) owns expiry, polling and failure after five consecutive errors. [`storage/ledger.ts`](../../../../apps/cli/src/automations/storage/ledger.ts) owns atomic result/continuation acceptance and restart recovery.
- [`process.ts`](../../../../packages/shared/src/node/process.ts) provides scoped process execution. Its `runCommand` deliberately preserves descendants after normal completion, so exec uses `spawnProcess` with explicit termination instead.

## Caller contract

The user says, for example, “Continue when this deployment is ready” or “Run the project's existing check until it passes.” The Agent finds the endpoint or script, writes one check and registers it, then exits. Lody chooses the polling cadence and execution budget; neither the user nor the Agent has to invent millisecond values. No polling loop, sleep, daemon, per-tick model invocation or new workflow DSL is needed inside the function.

An optional user instruction such as “Give up after half an hour” describes the lifetime of the whole wait and maps to the existing registration expiry. It is separate from the runtime's per-check timeout. An explicit request such as “Check every five minutes” can map to the existing interval; otherwise use the product default. The normal interaction reports what is being watched, whether it is still waiting, and how to cancel. It does not ask users to configure concurrency, byte limits, tool-call budgets or operation timeouts. A stalled check is reported as a check failure, distinct from “the deployment is not ready”; diagnostics should help the Agent inspect or replace the check, not ask the user to guess a larger timeout.

```js
async ({ ctx }) => {
  const response = await ctx.fetch('https://example.com/status');
  if (!response.ok) throw new Error('Deployment status request failed');
  const data = await response.json();
  return data.ready === true
    ? { resumeText: 'Deployment is ready. Continue checking.' }
    : false;
};
```

```js
async ({ ctx }) => {
  const result = await ctx.exec({
    command: 'pnpm',
    args: ['run', 'check:deployment'],
  });
  return result.exitCode === 0
    ? { resumeText: 'Deployment check passed. Continue.' }
    : false;
};
```

The second example assumes the selected script defines a nonzero exit as “not ready.” Where a script distinguishes pending from failure, the condition must inspect those codes and throw for actual failure. The Agent should use the existing script's contract rather than infer it from a name. Include deployment/job/commit identity in queries and comparisons when it matters; a generic `ready` endpoint can otherwise describe unrelated work.

API:

```ts
ctx.fetch(url: string, options?: {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
}): Promise<{
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  url: string;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>

ctx.exec(options: {
  command: string;
  args?: string[];
  cwd?: string; // Relative to the Session workdir; default ".".
}): Promise<{
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}>
```

`fetch` is a deliberately small response facade, not a native `Response`. The Host consumes and bounds the decoded body before crossing the tool boundary; the guest wrapper implements `text()` and `json()` over that buffered string. Repeated body reads return the same data; invalid JSON throws. No streams, cookies, browser session, file URLs or native objects cross into CodeMode. HTTP error statuses return a response; transport failures, invalid requests, timeout and excessive output throw. Redirects fail, avoiding implicit target or credential changes. GET/HEAD cover status queries; query POST would need a separate explicit method/body contract.

`exec` accepts an executable and argument vector, with no implicit shell interpolation, interactive input, PTY, detached option or public environment override. A nonzero exit is data; inability to start, timeout and oversized output are errors. A signal exit has `exitCode: null`. The Host resolves the Session workdir when the check runs; it is not frozen at registration, and there is no registration field that selects a Project member. A relative `cwd` must resolve inside that workdir after symlinks. This is location validation, not filesystem confinement.

## Authority and credentials

A condition can call `ctx.fetch` and `ctx.exec` without a registration-time capability request. The original design added one (`capabilities.fetch.origins`, `capabilities.exec.context`), intersected with a local policy and frozen with the registration. That request, the policy and the DNS, private-network and loopback restrictions are not implemented: a fetch can reach any HTTP or HTTPS service the Host can reach, including local ones.

Fetch rejects URL credentials and accepts only the `accept` and `accept-language` request headers. It sends no daemon cookies, tokens or internal control authentication. Authenticated HTTP is unsupported; it would need an opaque reference resolved by an existing credential owner, rather than secrets in persisted program text.

Exec runs with the ordinary OS user's authority. A script can read files, run other commands and make network requests. Neither cwd validation nor the filtered environment is a security sandbox, and the Agent's provider sandbox does not apply to daemon execution. The child environment is built explicitly from `PATH`, home and temp directories and the Host proxy variables; the rest of the daemon environment is not passed on. Proxy URLs may themselves carry credentials.

Node's [process API](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options) defaults environment inheritance to `process.env`; the adapter overrides that deliberately. Switching to [`node:vm`](https://nodejs.org/api/vm.html#vm-executing-javascript) would not supply a security boundary. Neither operation adds authenticated Lody product-cloud access.

## Execution, repeatability and recovery

```mermaid
flowchart LR
  A[Persisted wait] --> B[Host schedules one evaluation]
  B --> C[CodeMode predicate]
  C --> D[Host input validation]
  D --> E[Existing read owner / HTTP / process owner]
  E --> C
  C --> F{Result}
  F -->|false| A
  F -->|matched| G[Atomic result and continuation receipt]
  G --> H[Existing Session admission and queue]
```

- **Trigger:** registration and persisted polling deadlines. The interpreter never owns scheduling. External status observations have point-in-time semantics; they cannot guarantee readiness remains true when the Agent eventually runs.
- **Owner:** each evaluation owns all its operations in an Effect scope.
- **Cancellation:** timeout, expiry, cancellation and Host disposal interrupt the evaluation, abort HTTP including body consumption, and terminate the command's process group. Programs must await every operation. Cancellation cannot undo an already received remote request or script write.
- **Handoff:** the result, evidence and continuation identity commit atomically. Neither operation supplies trusted CI/HEAD/capacity evidence; `ctx.read` evidence remains authoritative in mixed programs. A generic result only requests a same-Session prompt under ordinary admission. A match is [final](../bug-fix/2026-10-30-automation-match-is-final.md), so admission does not run the condition again.
- **Recovery:** conditions may execute multiple times, including after an interruption or Host restart. Scripts must be observational or safely repeatable; no deploy, payment, commit or destructive action belongs in a check. There is no exactly-once tool-effect guarantee. Five consecutive evaluation errors fail the wait; a successful check resets that counter. Input that violates the frozen `ctx` shapes, and a result from a check that observed nothing, fail the wait at the first check.

Execution limits belong to the Host, not the public `ctx.fetch`/`ctx.exec` API: a 30-second evaluation deadline, 32 calls and four concurrent calls shared across read/fetch/exec, a 64-KiB response body and 128 KiB of command output. Exceeding a limit fails the check rather than silently truncating. Operations share the evaluation deadline; there are no caller-selected sub-budgets. Work that needs longer than a check uses the separate [managed run](../feature/2026-11-16-managed-long-runs.md), rather than a larger hidden limit.

When the command exits, its process group is terminated, with a two-second grace period and a two-second kill wait, before the result is returned. A normal exit therefore leaves no background work in that group.

Exec writes no admission record before spawn. The design called for one so that a restarted Host could reconcile an uncertain process before retrying; that reconciliation and its `exec_recovery_unconfirmed` failure are not implemented. A Host crash can leave a process running, and the check may run again after restart.

## Diagnostics and Agent guidance

`show` retains the last error, check count, next check time and continuation state. Capability summaries, operation kind, HTTP status or exit code and byte counts are not recorded per wait. The Agent chooses a small safe result payload, because resume text and payload enter Session history.

The bundled Automation skill carries the caller guidance. There is no dry-run tool, durable guest state or business-condition name.

## Verification

`apps/cli/src/automations/automations.test.ts` covers the interpreter bridge, fetch interruption, invalid exec input and restart of interrupted checks. `apps/cli/src/automations/context/exec.test.ts` runs real commands for literal arguments, nonzero exits, symlinked `cwd` escape, descendant release, oversized output and the filtered environment. No live deployment endpoint or cross-platform crash cleanup has been verified.
