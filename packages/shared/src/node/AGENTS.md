# packages/shared/src/node

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

CLI, desktop main and supervisor helpers. Rules: [shared](../../AGENTS.md).

## Local-project Git (`local-project.ts`)

- Native workflows require `LocalProjects`, provided by `LocalProjectsLive` with
  filesystem paths, host environment and the official process spawner. Compose
  their Effects directly; do not call a Promise facade from an Effect workflow.
- Expected Git statuses may represent absence. Startup, deadline, corruption,
  filesystem and release failures must remain observable; parallel probe failure
  interrupts and joins its siblings. Preserve exact-ref and canonical project
  identity behavior.
- `localProjectsLegacy` is the single deprecated execution facade for remaining
  CLI entrypoints. Keep Legacy visible in calls; remove it after those owners
  receive the native service. Its synchronous path/identity methods remain
  explicitly blocking. Worktree setup/GC still need their own lifecycle migration.

## Process layer (`process.ts`)

The sole OS process implementation. Effect and boundary rules: [cli-effect-ts](../../../../.agents/docs/cli-effect-ts.md). Decision
record: [process tree layer](../../../../.agents/notes/implemented/architecture/2026-09-27-effect-process-tree-layer.md).

- Effect callers use `effect/process` commands and `ChildProcessSpawner`,
  provided by `ProcessSpawnerLive` with Lody's bounded backend. Process acquisition
  requires Scope; only legacy Promise entry points use raw handle compatibility.
  Temporary execution entry points carry the `Legacy` suffix and `@deprecated`;
  keep it visible in imports and calls. New Effect workflows compose core APIs
  and execute once at their owning application entry point.
  Use the workspace Effect v4 catalog and `Context.Service` / `Layer.effect`;
  follow the pinned-version APIs in cli-effect-ts, not v3 compatibility helpers.
- Only `process.ts` imports `child_process`, a process library (`cross-spawn`,
  `execa`, `shell-env`, ...) or signals the OS (`process.kill`, Node `child.kill`).
  Everything else uses the official process service or shared legacy facades;
  never put an Effect through a Promise facade and wrap it back into Effect.
  `pnpm check:cli-process-boundary` enforces this across `apps/cli`,
  `apps/electron/src/main`, `packages/cli-supervisor`,
  `packages/code-review-helper` and this directory; its allowlist names each
  exception and its reason.
- Login-shell probes use `LoginShellEnvironment`; the shared `LoginShellCache`
  Layer owns one producer in the application's Scope. Reader cancellation/timeout
  does not stop siblings; application shutdown interrupts and joins the producer.
  `makeApplicationRuntime` joins concurrent disposal and retains recovery owners
  after failed Scope close. Only named Legacy application boundaries execute.
  Retry completed probe failures on the next read after five seconds; retain
  unconfirmed process-release owners and never cache failure as empty success. Read [the decision](../../../../.agents/notes/implemented/architecture/2026-10-10-effect-login-shell-probe.md)
  before changing the probe or either cache consumer.
- `process.ts` stays one module with no relative imports (Electron's
  `node --test` resolves them only via `node-test-ts-resolve.mjs`).
- Missing a capability (a new spawn shape, a pid-only kill)? Add it to
  `process.ts` with a test and a facade; never work around the layer in a caller.
- End processes through the official Effect handle or `terminateTree`; never add another
  SIGTERM→wait→SIGKILL loop. Every wait is bounded, and a tree that cannot be
  proven gone fails with `TerminationFailed`, never success. Scope release failure
  is a `ProcessReleaseFailed` defect carrying the unresolved tree's recovery lease;
  retain it until `isAlive` proves absence or `retryTermination` succeeds. Logging
  alone cannot turn that failure into success. Promise boundaries must use
  `squashProcessFailure` to preserve every lease alongside the primary failure.
  Acquisition error conversions preserve the full Cause, including release
  defects from the spawner's failed child Scope, before reaching that boundary.
- Termination often runs in a finalizer, where nothing is interruptible: bound
  its waits by the clock (`waitUntilGone`), never by `timeout*` or a race.
- Never signal a child without a pid (pid 0 is the caller's own group), and
  never resolve a Windows command from the working directory.
- Liveness covers the whole tree (process group, cgroup), not just the root.
  A group left with only zombies is gone; only an exact member scan proves it.
- A command that exits on its own keeps what it deliberately left running; only
  a caller that stops waiting (timeout, interruption, output limit) ends the tree.
- Scope owns process acquisition before configuration or other interruptible
  post-spawn work. Failed owner hooks also release the acquired process.
- Subscribe to a child's events in the same synchronous step as the spawn
  (`SpawnSpec.onSpawned`, an `Effect.callback` register).
- The Effect core has no Promise APIs, timers, `AbortController`s or mutable
  module state; the facade section at the end of `process.ts` is the only
  Promise door. Tests use `@effect/vitest` with `TestClock` and
  `process-testing.ts` (the fake process table); a real-process test waits on
  explicit readiness output, never on elapsed time.

## File locks (`file-lock.ts`)

- Native workflows compose `withFileLock` through one owner-provided `FileLocks`
  service. Only unmigrated application entrypoints use `fileLocksLegacy`; keep
  Legacy visible and never execute it inside a native Effect workflow.
- Resolve each operation using explicit locksDir, current LODY_LOCKS_DIR, then
  current profile locks; production composition must not freeze environment paths.
- Keep strict FIFO, fail-fast same-context reentry, profile paths and the deadline
  that starts after local admission. A plain Semaphore does not preserve FIFO
  on immediate reacquisition in 4.0.2. Use the owned Ref/Deferred handoff.
- Publish complete metadata exclusively; register release before the body. Cancelled
  tickets leave the queue immediately. Retain failed release generations, verify
  pid plus token, and surface unreadable-lock/cleanup errors. Changed stale
  generations must return to backoff/deadline checks. Stale cleanup also collects
  crash-orphan scratch using ownership/age checks, preserving fresh live
  candidates and giving unidentified preparation a 30-minute grace period. Decision and limits:
  [file lock lifecycle](../../../../.agents/notes/implemented/architecture/2026-10-10-effect-file-lock-lifecycle.md).

- The holder waits once (5 seconds) for its file and scratch. A slow or failed
  deletion never fails that holder: the service retains it, and successors join
  it within their acquisition deadline, charged once per attempt (later ones fail fast).
  Only `LockOwnershipLost` fails the holder.
  Only settled failures permit a new deletion attempt.
- Retry acquisition only. Use `squashFileLockFailure` at Legacy boundaries
  ([holder release](../../../../.agents/notes/implemented/architecture/2026-10-16-file-lock-holder-release.md)).

## Supervised Inbox compatibility

Supervisor launch contract v3 requires Inbox protocol v2. TS and CJS constants agree.
A mismatched supervised worker exits 45 before host ownership/storage; do not downgrade
to an earlier worker contract. Foreground arbitrary old binaries are unsupported.

## Local Loro writer boundary

`local-loro-writer.ts` owns the real Node turn and socket write/drain adapters.
Applications provide one process-wide writer; never add a workspace scheduler.
Native workflow and release rules: [writer](../local-loro-writer/AGENTS.md).

## Local session control

Keep history requests and receipts aligned in the Zod protocol and both lightweight
TS/CJS guards. The declared-operation suite must admit each supported operation;
advertising a capability alone does not prove the local IPC path accepts it.

E2EE: same-user socket only. `e2ee-identity.ts` holds sibling SQLite leases;
reset drains native owners, archives whole dirs and retains idempotent receipts.

## E2EE test clock

`e2ee-clock.ts` provides the existing Effect Clock at native E2EE entry points.
The compile-time gate and runtime `LODY_E2E=1` are both required. Public builds
compile the gate to false and remove the file adapter. Test compositions alone
may enable it. Preserve the same clock object across operations; new clock
domains must not restart durable epoch grace. The private owner-only file moves
wall and monotonic readings together; sleep and process ownership use real time.
The inspector is passive and cannot initialize or mutate the clock.

Application-owned process observers inventory acquired trees without granting signal authority. Managed daemon drain receipts require every observed tree to be proven gone.

## Local IPC authentication

Control, probe and Loro data-plane requests require the private daemon token before dispatch. Publish credentials and random Windows endpoints atomically in the `0600` run file; never log or expose secrets to renderers. See [compatibility and filesystem limits](../../../../.agents/notes/implemented/bug-fix/2026-11-12-local-ipc-and-native-preview-security.md).

## Native engine switch and the legacy path

- Workspace Meta, Session document reads and writes, Loro sync, and import or
  export each have two working paths: the legacy LoroRepo path and the native
  engine. Both paths must stay usable until the legacy path is removed, so a
  change to one path is either made in the other as well or confined to its path
  by the switch.
- A change on these paths is tested with the switch off, which is the default,
  and with it on. With the switch off, no host process is launched, no engine data
  directory is created, desktop main refuses every engine call over IPC, the
  renderer stays on the legacy path, and no browser bundle imports engine code
  (`scripts/check-native-engine-boundary.mjs`).
- The switch is resolved once per start, in this order: a remote "disabled",
  then either environment variable (`LODY_NATIVE_WORKSPACE_META`,
  `LODY_NATIVE_E2EE`), then off. The stored device setting does not turn the
  engine on (`NATIVE_ENGINE_SETTING_ENABLES`), and Settings does not show it. The
  remote switch is one global flag that only cloud builds read; the desktop caches
  it for offline starts. A remote "disabled" takes the engine out of use on the
  next start through the same write-back path as any other switch-off, so it is a
  rollback for every desktop at once. Local builds have no remote switch.
- Any user-facing way to turn the engine on, including showing the Settings
  switch again or honoring its stored value, needs the owner's approval before it
  ships.
- The legacy desktop and daemon path is removed only in phase 3 of the
  [native engine Spec](../../../../specs/native-engine-cloud-e2ee.md), after the
  engine has been on by default through a soak and full `verify:release` passes.
  Web and mobile are unchanged by that removal.

## Native Repo (`native-repo*.ts`, `native-workspace-meta.ts`)

- The engine runs only in the separate host process. Daemon and desktop main each
  hold one `connectNativeRepo` connection for every observation and command; they
  never stop the host, and a missing host is relaunched by whichever side reconnects.
  A host holding `files.lock` while it starts or stops is waited for, never joined
  by a second launch; the host runs with `exitOnStall`, so one past the engine's
  limit exits and releases the lock instead of being raced.
- A host lacking this build's engine capabilities is never used, and one of an
  earlier release is replaced: `connectNativeRepo` launches this build's host,
  which takes it over through the SDK handoff. Never signal or kill a host to
  upgrade it; the host process exits once its engine has stopped.
- `observe` is the only subscription lifecycle. Domains add projection and
  authorization, never their own retry, release or reconnect state.
- Ordinary paths use key/prefix reads, read-set conditional writes and changed-key
  observation; never scan or copy a whole room per operation.
- Legacy replicas (Meta and owned named Flock documents) migrate by LWW import and
  are published only after bounded coverage verification. Never dual-write a
  legacy replica in native mode; owned named Flock and Loro documents go through
  loro-repo's external owners, never storage or the local data plane.
  A renderer patch reaches the engine only after `authorizeSessionPatch`.
  Design: [native Workspace Meta](../../../../.agents/docs/native-workspace-meta.md).
- Device-local Prompt Shortcut rooms (`shortcut-local:`, `shortcut-working:`) never
  get a remote route, and write-back returns Shortcut rooms only through the
  member's handoff file, never the CLI's legacy store.
- An encrypted workspace's namespace is registered (`setNativeNamespaceEncryption`)
  before any of its rooms is created, because room encryption is fixed at creation.
  Only `attachNativeEncryptedWorkspace` connects it to the cloud, after the caller's
  content-open admission; a pending wipe is finished before anything else opens it.
  Every local write to it names this process's writer (`nativeWriteOptions`), and a
  replica's local edits import with `nativeLocalImportOptions` so they upload.
  The attachment keeps Meta and the fixed Flock rooms live with room interest; any
  other first read pulls its room through `syncNativeColdRooms`, bounded, so a room
  another device wrote is never answered from an empty local copy.
