# Lody Automations

A Session registers a condition in CodeMode’s supported JavaScript subset. The local Host rechecks it after the
Agent exits and across daemon restarts. `false` keeps waiting;
`{ resumeText, payload? }` completes the wait and queues one continuation in the
registering Session. Workspace identifies the daemon/storage owner; it does not
replace the Session as the continuation target.

Automations perceive state transitions; time-triggered work belongs to Schedules. The
[Session automation events Spec](../../../../specs/session-automation-events.md) (draft) defines the
event-perception boundary, slot supersession and causal-depth contract, and the
[event perception design note](../../../../.agents/notes/implemented/architecture/2026-11-28-session-automation-event-perception.md)
records the rationale and rejected alternatives behind it.

| Boundary            | Owner                                                                                                                                               | Responsibility                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Public API          | [condition contracts](../../../../packages/shared/src/automations/conditions.ts), [control](../../../../packages/shared/src/automations/control.ts) | Registration, result, inspection, cancellation and Session feature settings                   |
| Agent guidance      | [MCP skill](../mcp/skills/lody-automations/SKILL.md)                                                                                                | Progressive workflow, data references, runnable example and generated API schemas             |
| Persistence         | [ledger](storage/ledger.ts), [schema](storage/schema.ts)                                                                                            | Waits, results, fixed continuation identities, source observations and native unfinished work |
| Scheduling          | [runtime](runtime/engine.ts), [managed runs](runtime/managed-runs.ts)                                                                               | Reevaluation, expiry, submission fencing, reconciliation, cancellation and long-run ownership |
| JavaScript          | [programs](programs/codemode.ts)                                                                                                                    | CodeMode interpreter and scoped read capability                                               |
| Product policy      | [Session policies](policies/session.ts), [delivery](policies/delivery.ts)                                                                           | Fixed merge/archive, auto delivery coordinator, quota/recovery and idle/compact behavior      |
| Admission & effects | [authorization](actions/authorization.ts), [Session adapter](actions/session-actions-legacy.ts)                                                     | Built-in conditions, sync/async admission, queue handoff, archive and compaction              |
| Control surface     | [commands](control/commands.ts)                                                                                                                     | Local CLI/MCP command routing and proof-verified remote machine control                       |
| Composition         | [workspace](workspace-legacy.ts)                                                                                                                    | Fleet lifetime, shutdown drain, shared wake queue and existing source owners                  |
| Execution authority | [Session authority](../session/session-automation-authority.ts)                                                                                     | Admission barriers, release proof, group settlement and exact-input cancellation              |

Automations run in plaintext and encrypted workspaces. In an encrypted workspace, the
[Session adapter](actions/session-actions-legacy.ts) signs each queued continuation as this
machine, and encrypted admission refuses an automation input without that signature, as it
does for scheduled runs. The ledger stays machine-local, and continuation text enters the
Session through its encrypted history. The local PR poller uses the account’s repository-scoped GitHub credentials and feeds
PR/CI observations into the local automation ledger. PR state stays in protected Loro metadata;
hosted PR association and content caches remain disabled. Device-only machine composition
keeps its existing lack of account GitHub credentials. Remote control rides workspace Machine RPC, which encrypted
workspaces withhold. Fleet therefore installs the remote verifier, and the renderer offers
remote controls, only where the shared content policy supports `rpc`.

## Register a condition

The bundled [Automations skill](../mcp/skills/lody-automations/SKILL.md) documents
`lody_automation`, `ctx` resources and Session settings. The MCP server publishes it
at `skill://lody-automations/SKILL.md`. The Agent's MCP host owns discovery and activation; see [the delivery path](../mcp/README.md#skills-over-mcp).

```js
async ({ ctx }) => {
  const { value } = await ctx.read('github.workflowRuns');
  if (value.status !== 'observed') return false;
  const failed = value.pullRequests.flatMap((pr) =>
    pr.runs.filter((run) => run.status === 'completed' && run.conclusion === 'failure')
  );
  if (!failed.length) return false;
  return { resumeText: 'CI failed; inspect the result and continue fixing.', payload: failed };
};
```

Save the function as `condition.js`, then register it:

```sh
lody automation register --file condition.js --reason 'Waiting for the result'
lody automation list
lody automation show AUTOMATION_ID
lody automation cancel AUTOMATION_ID
```

Managed sessions supply `LODY_SESSION_ID` and `LODY_WORKSPACE_ID`. Outside a Session,
pass `--session SESSION_ID --workspace WORKSPACE_ID`. MCP `lody_automation` accepts
`{command: {type: "register", program: "async ({ctx}) => ..."}}` and binds the
current Session by default. Pass `sessionId` to target another owned Session on the
same machine; continuations return to the target Session. CLI and MCP share the same local control endpoint. The Electron Session
UI uses that endpoint for local-machine waits and settings, and the remote machine
control bridge for eligible remote Sessions. Encrypted workspaces have local-machine controls only; Web Sessions always use the
remote bridge.
The [general availability decision](../../../../.agents/notes/implemented/feature/2026-10-30-session-continuation-general-availability.md) explains the UI gate removal; the [UI design](../../../../.agents/notes/implemented/feature/2026-10-27-session-continuation-note-ui.md) records its presentation trade-offs.

Optional `reason`, `intervalMs` (default 30 seconds, minimum 1 second) and
`expiresAt` (absolute epoch milliseconds) describe the wait. CLI exposes
`--interval` and `--expires-at` (ISO time or epoch milliseconds). Checks begin at
registration; already-ready conditions do not require a later source transition.
Intervals are minimum delays after a check, subject to bounded concurrency and Host
availability. Expired waits cannot create a continuation.

Every registration belongs to a slot: its optional `key` (CLI `--key`), or the
Session's shared default slot when omitted. Registering into a slot atomically
supersedes that slot's unfinished wait and withdraws its continuation when it has
not started execution, atomically at the Session input owner; a continuation
already running is never cancelled by replacement. Rephrasing or
redirecting a task therefore replaces its watcher rather than multiplying it, and
cancelling the visible wait ends the lineage behind it. Parallel observation is an
explicit opt-in through distinct keys. Registration reports the superseded wait ids
and the Session's active waits, so a caller never needs a prior `list` to know what
already watches. Matching active registrations in the same slot deduplicate; a
terminal wait may be registered again.

Each evaluation receives `{ctx}` with `sessionId`, `workspaceId`, `now` and
`read(resource, parameters?)`. Reads return `{value, observedAt}`; the Host checks
Session ownership and active registration for every call. CodeMode combines these
observations into predicates using its supported JavaScript subset. Resources describe available data, not a
catalog of business conditions.

| Resource              | Observation                                                                         |
| --------------------- | ----------------------------------------------------------------------------------- |
| `session`             | Bound Session's input identifiers and stopped/archived flags                        |
| `session.group`       | Authoritative group settlement (`yes`, `no` or `unknown`), excluding this wait      |
| `bot.workItems`       | Coordinator Session's managed `WorkItem`s, member `SessionMeta`, PRs and view focus |
| `github.pullRequests` | Associated PR lifecycle and timestamped poll observations                           |
| `github.workflowRuns` | Current PR HEAD's trusted Run/Attempt observations, or `status: "unknown"`          |
| `provider.capacity`   | Current binding's sanitized quota windows and eligibility; no active provider query |
| `events`              | Bound Session's persisted facts; optional `since` timestamp and `limit` (1–100)     |

All other resources/parameters are rejected. A new resource adapter belongs beside
its existing owner and must define its scope, freshness and admission evidence.
Programs cannot select another Session or directly access Node or the daemon environment. Credentials stay with existing source owners. `ctx.fetch(url, options?)` performs an HTTP or HTTPS GET or HEAD and returns `ok`, `status`, `url`, selected `headers`, and repeatable `text()` and `json()` methods. Only `accept` and `accept-language` request headers are accepted. URL credentials and redirects are rejected. A response body is limited to 64 KiB; HTTP error statuses are returned, while transport failures fail the check. Requests can reach services accessible to the Host, including local services, and may repeat. Do not put secrets in program text or use endpoints with side effects. Await every operation. The [interpreter decision](../../../../.agents/notes/implemented/architecture/2026-10-28-codemode-automation-interpreter.md) records the CodeMode trade-offs. See [CI](examples/wait-for-ci.js) and
[event composition](examples/wait-for-event.js); an event example requires an
installed source that publishes that fact.

`ctx.exec({ command, args?, cwd? })` runs a local executable without shell interpolation in the Session workdir; `cwd` is relative to that directory. It returns `exitCode`, `signal`, `stdout` and `stderr`, including nonzero exits. Commands run with the local OS user's authority and can access files and the network. The Host supplies a limited environment (`PATH`, home/temp directories, and host proxy variables `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` in either case, which may carry proxy URL credentials, while excluding unrelated host or Agent credentials). Use only checks that are safe to repeat: interruption and Host restart may cause another execution, and a Host crash can leave a process running. The [external-check decision](../../../../.agents/notes/implemented/architecture/2026-10-28-automation-external-checks.md) records why Host commands and requests are allowed, and which safeguards are not implemented.

Each check has a 30-second deadline, at most 32 read, fetch or exec calls, four concurrent calls
and a 128-KiB bound per operation. Cancellation interrupts the interpreter and
joins in-flight operations. Five consecutive check errors
end the wait as `failed`; successful checks reset the error count. An input that violates the
frozen `ctx` shapes — an unknown read resource or parameters, a positional or shell-string
`ctx.exec` input instead of the options object — cannot be repaired by retrying and fails the
wait at the first check. `show` retains the error, check count, next check time and continuation state.

A wake is never produced without observation: a check returning a result without
any `read`, `fetch` or `exec` call fails the wait immediately, because it can only
encode a clock comparison or a constant, and time-triggered work belongs to
Schedules. Answering `false` — observed or not — costs no agent wake at all, so
polling stays with the Host.

CI reads request observations through the existing PR poller, using its credential,
quota and cooldown owners. Active demand shortens the observation interval under
existing attempt floors and fairness gates. Only the current associated PR per repository is used;
queries filter by HEAD. Fork/missing/stale or truncated evidence remains unknown.
Run attempt and source revision are captured by the Host, separately from the
program's result. Accepted continuations keep observation demand alive. A changed
HEAD or rerun supersedes old evidence; dispatch checks it again, and CI continuations also verify the referenced checkouts immediately before the native
prompt, resolving Project members through their existing scoped worktree paths.

## Run a long command

`run` hands a long command to the Host instead of a check: `lody automation run --
pnpm test`, or MCP `{command: {type: "run", command, args?, cwd?, env?, reason?}}`.
It is a wait without a program, so it shares `list`, `show`, `cancel`, the
Session group's unsettled state and the continuation path above. The
[run owner](runtime/managed-runs.ts) starts the process on the first check, in the
Session workdir or a `cwd` inside it, with no shell and an explicit environment:
the login-shell and daemon `PATH`, home/temp variables, host proxy variables (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` in either case, which may carry proxy URL credentials), plus the caller's `env`.
Output goes to `<data dir>/automations/runs/<workspace>/<wait>.log`, capped at
16 MiB; logs older than seven days are removed when another run starts.

The start is persisted before spawn. The exit, or a failure to start, is recorded
with the bounded output tail and makes the wait due at once; the next check
completes it with facts only: command, outcome, exit code or signal, duration,
log path and tail. Cancel interrupts the owner, which terminates the process tree.
Closing the owner terminates every run without recording an exit. A restarted owner
reports each started, unfinished run as interrupted, with its pid, and never starts
it again; a Host crash can leave that process running. Identical unfinished runs in
one Session deduplicate. The [run decision](../../../../.agents/notes/implemented/feature/2026-11-16-managed-long-runs.md)
records the ownership, no-restart and environment trade-offs.
[Agent guidance](../../../../.agents/notes/implemented/simplification/2026-11-21-automation-guidance-scope.md)
limits `run` to work that must continue beyond the current turn and resume the
Session on exit; ordinary commands stay in the current turn.

## Completion and cancellation

A terminal failure is an outcome too. When a wait ends as `failed`, the Host commits one
failure event through the same atomic pipeline as a match and queues one continuation in the
registering Session: provenance facts, the wait's failure summary and the frozen last error,
so the owning agent can correct its program or drop the wait. Slot supersession treats that
failure lineage like a match: a corrected registration into the same slot withdraws the
not-yet-started failure wake, because the new wait's own outcome replaces it. Failure
continuations cost the same single causal hop as any continuation, so a repair loop that
keeps failing terminates at the shared depth cap.

The Host commits the matched result, captured evidence and stable continuation identity atomically.
The matched result is final: its JS program does not run again. The original result
is delivered after current source, permission and Session admission checks pass. The [match decision](../../../../.agents/notes/implemented/bug-fix/2026-10-30-automation-match-is-final.md) explains why a committed event is not reevaluated.
JavaScript cannot choose actions, grants, targets or dispatch policies. Resume text
becomes the Session input; optional JSON payload is included as reference data.
Existing Session/Inbox owners retain queueing, transport, permissions and Stop.
Busy sessions enqueue the result. Unavailable or stopped targets remain inspectably
blocked; automation never clears Stop or silently creates a replacement Session.
Stop leaves authorized condition checks active. A match retains its original
continuation as `blocked` with reason `target_stopped`, without increasing the
condition error count. The local note offers explicit restoration through the
existing collaboration control; admission then rechecks permissions, the Session and
captured source evidence before submitting the same continuation. Cancel revokes that intent. The [Stop and observation decision](../../../../.agents/notes/implemented/bug-fix/2026-10-30-automation-pending-observations-and-stop.md) explains this admission boundary.

A lost submission acknowledgement triggers reconciliation of the same turn, not
another prompt. Automation queue admission publishes the control document frontier with its
wake signal; reconciliation re-publishes the signal for an existing queued input after
an interrupted handoff ([queue activation decision](../../../../.agents/notes/implemented/bug-fix/2026-11-02-automation-idle-queue.md)). `matched` means the condition finished; the nested `continuation`
reports whether delivery is queued, running, blocked or settled. Cancel first
revokes future admission, interrupts an active check and joins cleanup. If a result
already created work, it cancels that exact input through its owner. Completed work
is not undone. `activities --limit 50` also exposes native maintenance/recovery
receipts; pass the returned `nextCursor` as JSON to `--before` for the next page.
Private launch snapshots and credential-derived fingerprints stay in local storage.

A continuation input opens with frozen provenance facts — the wait, its key,
reason, registration time, check count and causal chain depth against its limit —
before the resume text, so the agent can tell an automation wake from a human
message and a superseded continuation never masquerades as a fresh instruction.
Registration does not evaluate the program and the first check runs at once, so a
match on that check (`matchedOnFirstCheck`) observed a state that already held
when the agent registered it; the MCP tool description states the same behavior.
The prefix states facts only. Every
automation continuation advances the Session's causal chain depth by one hop
over the depth frozen into its registration: the exact invoking turn when the
runtime carries provenance, otherwise the requesting Session's in-flight turn,
otherwise a human or external root at depth zero. Target-Session history never
resets that count. A turn at the cap cannot register new machine-caused work,
and a continuation whose frozen depth would exceed it fails durably instead of
blocking, so an unattended loop through the ledger or cross-Session messages
reaches `CHAIN_DEPTH_EXCEEDED` within the shared hop budget. A receipt settles
when the input it delivered settles, regardless of other work the Session group
still runs; delegated outcomes report through their own owners.

The ledger retires what has ended. Terminal waits — cancelled, expired, failed,
superseded — and their one-shot rules are pruned 48 hours after their terminal
update; a normally matched wait retires from its continuation's settlement,
measured from settlement time, while receipts stay inspectable through
`activities`. One-shot rules share their wait's id; policy rules do not, so
settling a continuation disables only its one-shot rule. Archiving or
deleting the Session cancels its unfinished waits on the next evaluation. `list`
returns only live rows: unfinished waits and failed waits still awaiting a
decision; completed history is paged through `activities`.

## Built-in Session behavior

`lody automation configure --file settings.json` changes ordinary Session settings;
`settings` reads them. All features default off, except `compactWhenIdle`, which
defaults on for active Bot sessions (`chat`, `channel`, and `trigger`, excluding
archived, settled, and one-shot `collab_request` sessions) unless explicitly disabled.
Event-to-action mapping is native
Lody code and is not a caller-authored rule graph.

```json
{
  "recoverCapacity": true,
  "archiveAfterMerge": true,
  "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": false },
  "compactWhenIdle": {
    "contextTokens": 300000,
    "cacheTtlMs": 600000,
    "leadTimeMs": 60000
  }
}
```

Enabling capacity recovery also admits the current Session’s confirmed, still-current capacity failure when its work was recorded before the setting was enabled. Set a boolean feature or `compactWhenIdle`
to `false` to prevent new submissions. Use `cancel` for an already accepted input.

- **Capacity recovery:** structured quota or Codex model-overload failure, the original native conversation,
  launch binding, input and tool boundary are retained before execution release.
  All reported quota windows participate. A reset estimate only schedules a recheck;
  missing or stale evidence never becomes an availability fact. A fresh available
  observation wakes the existing quota recovery; the reset estimate triggers a query.
  Unknown quota waits for a later observation without dispatching or starting a new poller.
  Overload retains its bounded attempts when capacity is unknown. Unconfirmed
  release or tool effects block recovery; new input supersedes older recovery work.
  Model overload uses up to three retries with increasing minimum delays of 5, 10,
  and 20 seconds; the Host persists the work and applies the same admission checks.
  New Claude scheduled continuations identify the failed Turn and share Session
  admission with this policy. Unassociated unprepared old shortcuts are skipped;
  prepared or dispatched legacy work retains its Schedule owner. The [overload design](../../../../.agents/notes/implemented/feature/2026-10-27-codex-overload-automation.md) and [unassociated reservation cleanup](../../../../.agents/notes/implemented/bug-fix/2026-10-30-discard-unassociated-quota-reservations.md) record recovery trade-offs. The Claude failure banner enables this Session policy rather than creating a Schedule; the [shortcut history](../../../../.agents/notes/implemented/feature/2026-10-30-restore-quota-continue-shortcut.md) records the earlier decision.
- **Merge archive:** enabling the policy checks whether the currently linked PR has
  already merged, using the stored provider observation rather than replaying past merge events. Whether the merge is found
  at enablement or observed later, archive waits for the entire Session group,
  including children, queues, Goals and native/automation work. Before archiving,
  it rechecks that the same PR is still linked and merged under the existing
  admission barriers, and commits the root last.
- **Auto delivery:** the user's click or request turns it on for the Session's current
  pull request ([Spec](../../../../specs/session-auto-delivery.md)). [`policies/delivery.ts`](policies/delivery.ts)
  decides each step from PR poller checkpoints, which now record CI and merge state,
  and keeps attempts per enablement in its own checkpoint. A step publishes one
  `session.delivery.step` event with a deterministic id before progress is recorded,
  so a crash repeats nothing. The policy turns the event into the existing Create PR,
  Mark Ready, Fix CI, Resolve Conflicts or a merge request. Admission checks that
  the target Session and its contained Tabs are idle and that the PR state still
  matches (`status === 'draft'` for `mark_ready`, head-independent; `status === 'open'`
  and matching `headSha` for repair/merge). A draft PR is asked to mark ready at most
  once per PR per enablement (`prAttempts[url].readyRequested`) and stalls with
  `pr_draft` only if a post-settlement observation still reports `draft`. To stay
  wire-compatible with `lody-mobile-projection`'s 8-state whitelist (`catalog.rs`),
  `SessionMeta.autoDelivery` keeps `state: 'pr'` for both steps (no `prUrl` = creating
  a PR, `prUrl` present = marking a linked draft PR ready).
  A GitHub merge queue entry or GitLab merge train keeps delivery waiting without
  requesting another merge unless its checks fail (while still queued or after ejection,
  including timeout/merge errors), which triggers `fix_ci` (or `resolve_conflicts` on
  conflicts) instead of waiting or stalling as `merge_failed`. Queue/train repair attempts
  dedupe by queue failure commit so an earlier ordinary `fix_ci` on the same head still
  repairs, and stale ejection commits fall back to the head's own CI rollup. Only a
  provider-reported merge completes delivery.
  Opened Sessions have independent lifecycles. Progress is written to
  `SessionMeta.autoDelivery` at transitions only, under a `Semaphore` that `configure`
  also holds, so a pass never republishes a status the user cleared. Only an open or
  draft current PR/MR binds an enablement; a head with no reported check waits out
  `DELIVERY_CI_REPORT_GRACE_MS` (60 s) before it counts as having no CI (and the merge
  request states that no checks were reported), and local workspace
  dirty/unpushed flags never block delivery (they may reflect submodule updates or a
  different checkout than the linked PR/MR); legacy workspace-blocked merge requests still
  wait for a post-block PR/MR observation before dispatch. Turning it off cancels a request that
  has not reached the Session queue, since a disabled rule's receipt would stay
  `blocked` and keep the group from settling. The daemon never mutates GitHub or GitLab;
  the agent merges with its own CLI/auth access (`gh` on GitHub, GitLab tooling on GitLab). The session UI does not offer it in encrypted workspaces yet,
  although the daemon accepts the setting there and its local PR poller supplies the observations.
- **Idle compact:** context occupancy must reach the configured threshold. The same
  idle turn and its finished assistant boundary must still be current. The finalized
  observation freezes a versioned whitelist of model, mode, Role, memory, MCP and
  option selections before Inbox release; prompt content, attachments, provenance and
  launch overrides never enter the maintenance receipt. New receipts prepare from that
  snapshot, while receipts written by older builds retain their source-turn read path.
  Goal and Inbox turns inherit missing selections from their preceding execution
  context and mounted MCP/memory configuration; explicit empty selections still clear
  them. Unprovable inheritance omits this maintenance boundary with a diagnostic.
  The provider preview gates preparation. Before
  sending, the CLI checks the live native Session's commands, waiting up to two
  seconds within the deadline for the first advertisement. An empty list or a
  skill named `compact` prevents automatic submission.
  A passive unmatched condition may keep observing the Session without blocking
  compaction; an active check, matched continuation or managed run still blocks it.
  Admission rechecks the boundary before queueing and again when execution starts;
  the latter ignores only this compact input's exact queue/dispatch slot, not later
  input, active Goals, native work or other Automation work. New input, a newer
  assistant, runtime drift or the deadline invalidates maintenance. A temporarily
  unreadable assistant boundary waits within the existing deadline. `cacheTtlMs` is an operator
  estimate, not provider cache evidence or a guaranteed discount. Agents that
  publish cache facts take precedence: Sorbet reports the real expiry deadline in
  its usage metadata, and that deadline replaces the estimate for both the
  schedule and the admission guard. `settings` and `configure` also return a
  read-only `compactWhenIdleDetection` snapshot (latest finalized turn's cache
  facts with `observedAt`, Session context usage, and native `/compact`
  capability). The shared default matcher derives a new setting from that snapshot:
  threshold 80% of the detected window capped at 300k, and the reported cache TTL
  when present. Stored explicit values stay authoritative.
  If later input arrives after compact has been promoted to history, admission
  supersedes and cancels that unstarted compact so the later input can advance.
  New builds read legacy receipts, including empty source configurations. Downgrading
  while a new receipt is unfinished is unsupported: older builds' strict action
  schema cannot read its `idleBoundary` field.

Action deadlines remain in the accepted receipt across restart. A persisted action deadline writes
a deduplicated `timer.due` fact when due; it does not create a second invocation or establish
provider capacity. Wait reevaluation deadlines are persisted with the wait itself.
Staged turn outcomes remain in a durable pending table until observation succeeds.
Each pass reads up to 100 due rows; unconfirmed release or failed reads retain a
15-second retry deadline. Fresh release evidence makes its row due immediately.
Hashes only deduplicate identities: recovery uses no scan cursor, so later facts
and earlier unfinished rows stay eligible independently. The ledger upgrades
existing rows in place with an initially due deadline.

Existing recurring Schedules retain timezone, overlap, misfire and run-ledger
semantics. They do not need another DSL or a replacement scheduler. The
[decision note](../../../../.agents/notes/implemented/architecture/2026-10-25-session-automation-coordinator.md)
records alternatives and verification limits. Synthetic tests exercise local
storage and execution boundaries without accessing provider accounts.
