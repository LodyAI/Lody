# Durable provider setup

How the CLI creates a verified builtin agent config as durable, cancellable workspace
state instead of an in-memory wizard. Managed builtins use the queue to check that this machine can run them and, when their
runtime is already here, that it works; Bub, Dimcode, Oh My Pi, MiniMax Code and Lody Agent (`sorbet`) use it to verify their ACP process
before publication.
[`apps/cli/src/lib/AGENTS.md`](../../apps/cli/src/lib/AGENTS.md) requires this page to
be read before `provider-setup-manager.ts` is changed, because the rules below bind it.

## Rows and ownership

`provider-setup-manager.ts` owns durable builtin creation for managed runtimes, Bub, Dimcode, Oh My Pi, MiniMax Code, and Lody Agent. The
in-progress config lives in the machine's `MachineAgentStore` under `['providerSetup', configId]` while
runtime, auth, and live-probe work is incomplete, and only the target CLI may publish
it — by writing `agentConfig` and deleting `providerSetup` in one commit. Setup rows
with executable runtime overrides are invalid.

Only managed builtins enter binary status handling, and setup never downloads a runtime. A
missing runtime cannot be probed, so its config is published unverified and the first real
run downloads it. A config bound to its own account still waits for sign-in first. See
[runtimes download on first use](../notes/implemented/architecture/2026-12-29-agent-runtime-download-on-first-use.md);
which local logins add an Agent automatically is recorded in
[credential detection](../notes/implemented/bug-fix/2026-10-28-builtin-agent-credentials.md).
Bub and Dimcode use
user-installed commands, while Oh My Pi, MiniMax Code and Lody Agent launch adapters bundled with the CLI,
so their queued setup advances directly to the live ACP probe.
Missing-executable or missing-ACP support leaves a failed, retryable setup row with
`runtime-unavailable` and never publishes an `agentConfig`. The UI offers the Bub ACP
preset installer or a copyable `npm install -g dimcode` command. Other startup/protocol failures
remain `verification-failed`. When `omp` is missing, the setup row links to the
official installation guide. Retry checks the execution machine's PATH again and
starts the [bundled adapter](../../apps/cli/src/agent/README.md#builtin-omp).
Dimcode versions belong to the user; its builtin launch
disables upstream auto-update, and a manual refresh re-probes capabilities after upgrades.

Bub's configuration dialog can explicitly start this queue with Test and observe
its setup row in place, including installation guidance, retry, and deletion.
Successful publication returns the dialog to the form with Refresh and Save;
subsequent refreshes use the published config rather than queueing setup again.
Closing the dialog leaves the task in the provider list. See the
[Bub verification Spec](../../specs/bub-provider-verification.md).

Cancellation is a separate row, `['providerSetupCancellation', configId]`. The owning CLI
deletes any concurrently published setup or config, so a
cancellation that raced a publish still wins. Restart resumes only non-interactive
states.

A setup is queued, retried or cancelled through `machine/agent-config`. The Machine Flock
shows its status and cannot start one. Saving the same draft again replaces an unfinished
setup as a new attempt, or changes the Agent if its setup has finished and no other device
changed it since. See
[machine-owned Agent configuration](../../specs/machine-owned-agent-config.md).

## When the queue may start

In cloud or dual mode, queue processing starts only after the machine Flock's first
remote sync, because unfinished setups of an earlier version are imported from it and a
stale local row must not outrun a remote cancellation. The OSS local platform has no remote
transport at all: the import runs at startup and existing rows are processed immediately. Never make local mode wait on `firstSyncedWithRemote`.

The durable command subscription that delivers these rows is described in
[`apps/cli/src/lib/loro/AGENTS.md`](../../apps/cli/src/lib/loro/AGENTS.md).

Unreadable profile records are skipped with one warning per file and scanned again next time.
A failed full scan warns and leaves the setup queue running; targeted account validation remains strict.

## Secrets

Never add authorization URLs, codes, tokens, or raw provider output to a setup row, and
never publish a row from caller-supplied auth RPC fields. A setup row is workspace
state that reaches every member's client.
