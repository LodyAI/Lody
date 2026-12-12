# Make ACP login runtime downloads visible and cancellable

Status: implemented
Translation: current

[中文](2026-09-21-acp-auth-runtime-download.zh.md)

## Abstract

A failed Codex sign-in could be followed by a bogus prompt to re-download the
acp-codex managed runtime (LodyAI/Lody#828, Bug 2). The login path resolved the
managed runtime without an abort signal or progress callback, so a download ran
invisibly, neither Cancel nor the authentication timeout could interrupt it, and
its failure was returned as the login error. The login path now forwards its
cancellation signal and reports a new `runtime-download` progress event that the
sign-in panel renders. A second defect found during the same investigation — a
runtime cache whose metadata no longer matched the pinned definition hard-failed
every status check and reinstall — is fixed by #906, so this decision covers the
login-path half.

## Discovery

Desktop builtin login spawns the managed provider binary directly:
`AcpAuthenticationManager.authenticate` → `resolveBuiltinAuthenticationProcessLaunch({ action: 'login' })`
→ `resolveManagedRuntimeForLaunch` → `ManagedAgentRuntimeManager.resolveRuntimeForLaunch`,
which downloads the runtime on the spot when it is not installed.

- The login call passed neither `signal` nor `onManagedRuntimeProgress`, unlike
  the status probe path (`probeBuiltinAuthentication` passes both). During a
  download the sign-in UI showed nothing, and Cancel/timeout only took effect
  after the download finished, because the interruption checks ran after launch
  resolution.
- Any failure from that resolve (including download errors) was returned by
  `authenticate()`'s catch as the login error, so a runtime problem presented as
  a sign-in failure.
- Separately, `readCurrentInstallation` threw when the cached `metadata.json` did
  not exactly match the pinned definition (same-version re-pin), dead-ending
  status, launch, and retry until the cache directory was deleted by hand.
  Upstream #906 fixed this half first: pin-mismatched entries are treated as
  absent and reinstalled, startup cache maintenance tolerates per-runtime
  failures, and unparseable metadata still rejects launch. The owner-approved cache repair below
  replaces the former permanent install/status rejection.

## Decision

- Login launch resolution (`apps/cli/src/agent/acp-authentication.ts`) passes
  `running.abortController.signal` and an `onManagedRuntimeProgress` callback
  that republishes download progress as a new `AcpAuthenticationProgressEvent`
  variant, `runtime-download` (`runtimeName`, `runtimePhase`, optional
  `runtimePercent`). The event crosses the wire on
  `machine/acp-authentication-progress`; the schema (`message-schemas.ts`), the
  hand-written interface (`message.ts`), and both local-session-control
  validators (`.ts` + `.cjs` mirror) were extended together. The sign-in panel
  renders an i18n status line while `phase === 'running'` and clears it on
  `starting`, `complete`, cancel, and error. Cancellation reuses the manager's
  consumer-lease semantics: aborting the login only releases that consumer, and
  a concurrent Settings install keeps the shared download alive.
- `AcpAuthenticationManagerOptions` gains a `resolveAuthenticationProcessLaunch`
  seam (matching the existing `spawnProcess`/`resolveLoginShellEnv` injections)
  so tests can observe the signal/progress wiring without a real download.

Alternatives considered:

- Refusing to download on the login path (require a Settings download first):
  safer, but changes first-run UX; download-on-login is now visible and
  cancellable instead.
- Corrupt metadata remains unlaunchable; status reports not-installed with a warning.
  Repairs publish a verified sibling `<arch>.gen-<uuid>` and preserve the original
  path and bytes, including on failed downloads. Same-version replacements also use
  a generation; publication never deletes an existing installation. Status, install
  and launch share selection across the base and all completed generations: filter
  current pins and host compatibility first, then rank by installedAt and command.
  Choosing a generation before checking pins hides valid same-version artifacts
  from another build, causing offline failures and repeated downloads.
  Bad older entries are skipped during reuse. Moving a directory before download,
  or even after verification, breaks active readers: the manager owns installs but
  has no process-lifetime leases to prove those readers absent. Independent generations
  avoid that dependency and keep repair available. The existing best-effort scan
  retains unreadable originals and generation trees conservatively; reclaiming those
  trees requires future reader-lifetime evidence and may retain extra disk space.
  The complete marker alone cannot repair corruption after publication.
  Downloads stop after 60 seconds without data, with no total deadline: a fixed
  ten-minute cap interrupts healthy slow transfers. Streaming writes directly to
  `.downloads/*.part`, retained after idle timeout for the next Range request.
  The outer cancellation catch only moves an already-complete archive back from
  scratch; partial streaming recovery does not depend on that outer signal.
  Consumer cancellation retains the existing independent leases and cleanup join.
  Session/provider orchestration stays Promise-based; migrating those owners would
  exceed this local fix. Provider setup download cancellation is not implemented:
  its stop signal is not forwarded inside session-execution-service, which remains
  follow-up work.

### Inspecting a managed download

The Provider list and editor need to observe downloads started by other callers, including
the background updater. Joining an install merely to watch it would start work on
open and keep another caller's download alive after cancellation. Instead, the
manager exposes the last phase of the existing shared transfer. An unsuccessful
attempt leaves one in-memory failure flag per runtime until retry or daemon exit.
It retains no error text and never determines launch readiness.

Published configurations omit all executable paths. The machine derives a
display-only `usesManagedRuntime` flag from its own configuration. Without that
flag the list cannot tell a custom executable from the shared installation.
Rows and the editor share one observer until the last view closes.

Both ends validate strict messages. Only a machine advertising `managedRuntimeUpdates`
receives `includeRuntimeUpdate` on `machine/acp-binary-status`, and only an opted-in
request can receive `runtimeUpdate`. A usable previous version stays installed
during an update. A timed-out install request triggers a status read because the
daemon can still be transferring bytes. Retry uses the same install owner.

## Evidence

- `apps/cli/src/agent/acp-authentication.test.ts`: new tests assert the login
  path forwards an `AbortSignal`, republishes progress as `runtime-download`,
  and that Cancel during launch resolution settles the flow as `cancelled`
  without spawning. On the pristine base the progress test fails and the cancel
  test hangs past its timeout.
- `packages/shared/tests/message-schemas.test.ts` and
  `local-session-control.test.ts` accept the new message shape and reject
  `runtime-download` payloads missing `runtimeName`/`runtimePhase` (TS + CJS).

## Limits

Remaining limits: when the download itself fails during login, the login error
is still the runtime install message — now accurate and preceded by visible
progress, but not a distinct "download failed" wording. The status-probe path
already had signal/progress and is unchanged.
