# Desktop E2E contributor guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Root `AGENTS.md`
also applies.

## Runtime boundary

- Regression E2E launches the built OSS desktop through Playwright Electron.
  The opt-in multi-device acceptance lane may consume a private isolated Cloud
  fixture; its service provisioning and authenticated composition stay private.
  A browser-only renderer test belongs in `packages/components`.
- Build once before a run. Scenarios consume `apps/electron/out/main/index.js`
  and the synced CLI under `apps/electron/resources/cli`; they never rebuild.
- Use a real Electron main process, preload, renderer, IPC graph, and bundled
  CLI. Only an external model/provider wire may be simulated.
- Every run owns a temporary Electron user-data directory, Lody data directory,
  workspace, artifact directory, and CLI host endpoint. `LODY_E2E=1` and the
  random TCP port on POSIX or unique named pipe on Windows must travel together
  to Electron and all CLI descendants. Never kill or attach to a user's
  existing Lody process.
- The scenario artifact directory is keyed by stable id, so every retry and
  every local run shares it. Name a fixture event log or control file there only
  through `freshScenarioFile`, which removes the previous attempt's copy;
  otherwise a retry reads stale ACP events and reports a misleading failure.
- Unpackaged smoke sets the existing dev-only plaintext-auth storage flag in
  that disposable profile to avoid shared macOS Keychain approval dialogs.
  These runs do not establish native Keychain acceptance or packaged auth behavior.
- An embedding repository may launch its own composition of the same desktop by setting
  `LODY_E2E_APP_DIR` (a directory with `package.json`, `out/` and `resources/cli/`) and
  `LODY_E2E_APP_CONFIG` (JSON `{ env, args }` with extra environment and Chromium
  switches). Unset, the harness
  launches the OSS build unchanged. Isolation keys always override extra values, and
  nothing private is named in this repository.
- Run scenarios serially until every remaining fixed OS endpoint has an
  explicit shared test binding. Do not raise Cucumber parallelism first.
- Keep the unpackaged E2E BrowserWindow hidden by default and disable renderer
  background throttling. `LODY_E2E_SHOW_WINDOW=1` opts into visible debugging.

## Scenario contract

- `journeys/registry.json` is the machine-readable source of truth for active
  journeys and evidence-backed gaps. `COVERAGE.md` is generated from it; never
  edit the matrix by hand. Every executable scenario has exactly one matching
  `active` registry row with the same id, priority, runtime, and feature path.
- Backlog scoring is deterministic. A candidate's semantic fingerprint covers
  its runtime, fixture, ordered actions, checkpoints, and cleanup. Keep blocked
  gaps in the registry with an actionable `blockedReason`; selection skips them
  instead of blocking the rest of the queue. Active journeys always use a null
  `blockedReason`; quarantined journeys always record a non-empty reason.
- Local authoring claims at most one backlog row per run. Codex works in an
  ephemeral detached worktree and cannot edit product code, harness policy, the
  registry, or generated coverage. It packages a candidate without executing
  generated code. After explicit human review, a second ephemeral worktree
  promotes the row, proves one assertion ablation fails, restores exact file
  hashes, and runs three fresh focused rounds plus the full suite. Only a passed
  candidate is applied to the maintainer checkout. Neither command publishes it.
- Every scenario has `@lody`, `@essence`, exactly one of `@P0` or `@P1`,
  exactly one `@runtime-*` owner, and one stable `@LODY-AREA-NNN` id.
- `@P0` is a short merge-blocking journey. `@P1` is a deeper scheduled or
  labeled journey. `@runtime-none` means no ACP model runtime is needed; it
  does not mean the bundled CLI may be mocked.
- Do not commit `@wip` scenarios. Keep Gherkin steps thin and put selectors and
  interaction policy in Page Objects.
- Prefer accessible roles and stable product-owned test ids. Never select by
  generated class names or animation timing.
- Await observable state or an explicit protocol response. Real sleeps,
  wall-clock races, retries that hide failure, and live network calls are
  forbidden.

## Evidence and lanes

- Regression E2E is deterministic and blocking. On failure, retain the
  screenshot, Playwright trace, renderer/main logs, CLI backlog, process and
  memory snapshot, and machine-readable failure index.
- Daily regression records each scenario independently, deletes passing videos,
  and retains one `failure.webm` per failed scenario. It runs one macOS, Linux,
  and Windows matrix per suite; the failure-issue reconciler treats the macOS
  artifact as canonical evidence until the other legs prove stable. The
  read-only runner only
  uploads evidence; a trusted default-branch reconciler validates and attaches
  every bounded WebM to an independently retryable Daily failure Issue comment.
  Only a successful full Daily may close that Issue; smoke success never clears
  failure state that can include P1 coverage.
- Pull-request regression runs on Linux when the PR body has an `E2E:` line naming
  features or the PR carries `e2e` / `e2e-full`; named features run with every P0
  feature ([selection](README.md#pr-journey-selection)). Keep the feature table
  there current when adding, renaming or re-prioritising a feature. It also records
  scenarios and retains failed videos. Its
  read-only runner uploads evidence; a trusted default-branch reconciler may
  validate that artifact and attach it only to the current matching PR head.
- Acceptance is a separate immutable round. It captures successful user-visible
  checkpoints and metrics for human review; a later repair creates a new round.
- Scout is a separate non-blocking soak lane. It may reuse this harness and Page
  Objects, but it owns repeated execution, explicit GC checkpoints, slope
  analysis, and diagnostic heap capture. Never put soak thresholds in `@P0` or
  `@P1` regression scenarios.
- Runtime artifacts under `e2e/artifacts/` are ignored. Fixtures committed to
  the suite must be synthetic and contain no user or agent transcript.

Run `pnpm e2e:check` after changing suite metadata and `pnpm e2e:build && pnpm
e2e:smoke` after changing the harness or an active P0 journey.
