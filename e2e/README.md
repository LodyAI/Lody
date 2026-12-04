# Lody desktop verification

This workspace verifies the OSS desktop as one product process tree: Electron
main, preload, renderer, IPC, and the bundled local CLI. It separates repeatable
regression, exploratory resource scouting, and human acceptance so a noisy soak
signal cannot make the merge gate untrustworthy.

| Lane             | Purpose                                            | Trigger                     | Decision owner          |
| ---------------- | -------------------------------------------------- | --------------------------- | ----------------------- |
| Regression smoke | Short `@P0` user journeys against the real desktop | Pull request critical paths | Automated, blocking     |
| Regression full  | `@P0` plus `@P1` user journeys                     | Label, schedule, or manual  | Automated, blocking     |
| Scout soak       | Repeated lifecycle and resource recovery analysis  | Nightly or manual           | Initially informational |
| Acceptance       | Immutable before/after evidence for a delivery     | Explicit local run          | Human reviewer          |

## Plugin release verification

[Plugin integration CI](../.github/workflows/plugin-integration.yml) runs on pull requests and `main`; both release workflows call it. The checks have distinct boundaries:

| Target | What the check exercises |
| --- | --- |
| Chromium and WebKit | Two same-custody tabs, a CLI-packed release served by a separate HTTPS origin, failed SRI, IndexedDB restoration, and evaluation of the verified module. The fixture calls the production delivery APIs; it does not sign in or render the full workspace. |
| Electron | The built local app imports a pin in Settings and reopens its unapproved disclosure through a plugin-specific deep link after reload. A separate run checks main-process safe-mode denial. |
| Capacitor | The Android debug APK loads a test-only registry through the installed WebView, verifies a release, and reopens its cache after reload. The iOS job checks the production renderer assets are copied into the app, not that a simulator ran them. |

These checks do not establish paired Desktop/Web dev-mode HMR, authenticated remote secret saves or workflow approval, or the full reference-plugin scenarios in §16.8.

## Plugin live preview (owner acceptance)

`pnpm --dir e2e exec tsx scripts/plugin-live-preview.ts` compares the built desktop with Chromium after each of 20 edits to the same Focus Sidebar source. Both windows must show the revised header and retain their selected Agent Tree view. Run it from the machine owner's interactive terminal after building the desktop and syncing its CLI.

This run needs a disposable Web workspace connected to the harness machine. Set `LODY_E2E_PLUGIN_WEB_URL` to that workspace and `LODY_E2E_PLUGIN_WEB_SETTINGS_URL` to its Plugins settings on the same origin. If the site needs a login, `LODY_E2E_PLUGIN_WEB_STORAGE_STATE` can point to a local Playwright storage-state file for the disposable owner. Keep that file outside the repository. An ordinary OSS desktop build by itself does not provide a linked Web workspace.

## Architecture

[`src/support/electron-harness.ts`](./src/support/electron-harness.ts) owns the
process boundary and isolation. Cucumber World adapts it to scenarios, Page
Objects own user interaction, and hooks own evidence retention. The harness
launches the built main entry directly with Playwright Electron; it does not
start a normal Chromium browser or an Electron Vite web server.

After finding the first Electron window, the harness waits for the built renderer
entry document to reach `DOMContentLoaded` before reading its boot profile or
marking readiness. The initial `about:blank` document is not an application-ready
signal. Console listeners and tracing attach before this navigation wait.

Onboarding Page Objects wait for the final Configure Lody action, which remains
available after the intro finishes. Local CLI readiness can arrive after the
transient Skip intro button disappears, so that button is not a setup prerequisite.

The onboarding smoke also cold-restarts the local profile without a cloud account with a valid
cleanup receipt and IndexedDB content belonging to another encrypted identity. It
checks the ordinary workspace cache, editable composer and unchanged foreign data;
no cloud credentials or keys are installed.

Each run uses fresh durable directories and a kernel-assigned loopback port.
The test-only port override is accepted only when `LODY_E2E=1`, so Electron and
its bundled CLI cannot attach to the normal local daemon. Teardown first asks
Electron to quit through its production shutdown barrier, then verifies the
port can be rebound before deleting temporary state.

Fresh test profiles use English. On macOS the process-local `AppleLanguages`
preference supplies the application's native language list. Saved language choices
take precedence, including across a profile restart.

The harness keeps E2E windows hidden and disables Chromium background throttling,
so regression and CI runs do not activate or focus Lody while preserving renderer
timers and performance instrumentation. Use headed mode only for visual debugging:

```bash
LODY_E2E_SHOW_WINDOW=1 pnpm e2e:full
```

## Commands

```bash
pnpm install
pnpm e2e:check
pnpm e2e:build
pnpm e2e:smoke
pnpm e2e:full
pnpm e2e:scout
pnpm e2e:scout -- --journey review --iterations 50
pnpm e2e:scout:ablation -- --iterations 12
pnpm e2e:load -- --sessions 24 --body-bytes 1024,8192,65536
pnpm e2e:load -- --sessions 100 --samples 8
pnpm e2e:acceptance -- --subject desktop-local-bootstrap
pnpm e2e:acceptance -- --subject desktop-session-lifecycle \
  --before before.json --after after.json --retained-path retained-path.txt
pnpm e2e:journey:author -- --prepare-only
pnpm e2e:journey:author
pnpm e2e:journey:validate -- --artifact-dir e2e/artifacts/journey-author/RUN \
  --approve-reviewed
pnpm --filter @lody/e2e journey:candidate -- --json
pnpm --filter @lody/e2e journey:coverage
```

`e2e:build` prepares the renderer and synchronized CLI once. The other commands
never rebuild, which keeps scenario timing about product behavior rather than
toolchain work. `e2e:check` also dry-runs every Cucumber scenario so ambiguous
or undefined step bindings fail before Electron starts. `e2e:acceptance` creates a unique round under
`e2e/artifacts/acceptance/`; it never overwrites an earlier round. Supported
subjects are `desktop-local-bootstrap`, `desktop-session-lifecycle`,
`desktop-review-lifecycle`, `desktop-work-lifecycle`, and `desktop-lifecycle`.
Optional before/after JSON and a retained-path summary are copied into the
round, then covered by its checksummed manifest.
Scout operation, classification, and triage are specified in
[the Scout contract](./SCOUT.md).

The [message schema memory decision](../.agents/notes/implemented/architecture/2026-10-30-desktop-schema-initialization.md)
records isolated startup/conversation measurements and the bounded sharing of
message string rules. The broader temporary experiments are separate from the
production change and do not establish regression thresholds.

The load lane first creates synthetic persisted Sessions through the real
Electron/CLI/ACP path, then closes and relaunches the same isolated profile.
The warm launch proves that the expected Session count, a representative
message, an editable composer, and a scroll action remain usable while the
harness records preload milestones, textless-frame/blank-surface samples, and
process/resource snapshots. It writes
`artifacts/load/<round>/load-result.json`, `seed/boot.json`,
`reopen/boot.json`, `reopen/runtime.json`, `reopen/heavy-session.png`, and a
Playwright `reopen/trace.zip`. The default 24-session run is a bounded baseline;
larger counts are opt-in and do not establish a performance threshold.

## PR journey selection

A pull request runs desktop journeys when its body has an `E2E:` line or it carries
the `e2e` / `e2e-full` label. The line names the features whose flows the change
touches, for example `E2E: mcp-catalog, session-fork`. The `Desktop E2E PR` check
(Linux, Xvfb) then runs those features in full plus every feature with a P0 journey;
an unknown name fails the check and lists valid names. `e2e` alone runs the P0
journeys and `e2e-full` runs every feature. Nightly and Stable still run the whole
suite, so a missed name is caught at release, later and at higher cost.

| Feature                     | Covers                                                            |
| --------------------------- | ----------------------------------------------------------------- |
| `agent-provider-lifecycle`  | Agent Provider configuration add, edit, disable, delete           |
| `agent-role`                | Agent Role execution target freezing                              |
| `conversation-context-copy` | Copying a Session's context as Markdown                           |
| `desktop-windows` (P0)      | Multiple workspace windows                                        |
| `lifecycle` (P0)            | Desktop resource lifecycle, large diffs and the side-panel Review |
| `mcp-catalog`               | Workspace MCP catalog: add, select for a turn, delete             |
| `mcp-catalog-editing`       | Workspace MCP catalog: edit, disable, re-enable                   |
| `onboarding` (P0)           | First local desktop launch                                        |
| `project-lifecycle`         | Removing local project folders safely                             |
| `project-reopen`            | Reopening local projects keeps catalog identity                   |
| `session-follow-up` (P0)    | Follow-up messages in an idle Session                             |
| `session-fork`              | Forking a Session to its own worktree                             |
| `session-goal`              | Session goal control                                              |
| `session-management`        | Session metadata, opener relations, archive, restore, delete      |
| `session-queue`             | Message queue in a running Session                                |
| `session-read-state`        | Unread state and reading position                                 |
| `settings-appearance`       | Appearance theme preview and persistence                          |
| `shortcuts` (P0)            | Desktop keyboard shortcuts                                        |
| `sidebar-search`            | Sidebar search for local Sessions                                 |
| `text-attachment`           | Local text attachments across Sessions                            |
| `turn-lifecycle`            | Turns across permission requests, agent crashes and restart       |

`e2e/scripts/select-pr-journeys.mjs` owns the selection and its test keeps this list
honest about P0 features.

## Codex account acceptance

The opt-in [Codex recorder](scripts/acceptance-codex-profiles.mts) exercises the built
desktop, bundled CLI, real managed Codex, and macOS system keychain. Only external
device-auth and model wires are simulated by [the synthetic provider](fixtures/codex-external-wire.mjs).
It proves two independent ChatGPT accounts, restoring A after B, two simultaneous native
requests on account A held until both reach a deterministic response barrier, a custom API session,
rejected key replacement preserving the old key, and UI deletion cleaning the API vault.
The successful video, screenshots, result, and cleanup evidence remain under the ignored
`artifacts/acceptance/` directory. This is acceptance, not a promoted regression journey.

On macOS with `openssl` and an unlocked user keychain:

```bash
pnpm e2e:build
LODY_CODEX_ACCEPTANCE_RUNTIME_DIR=/absolute/path/to/isolated-runtime-cache \
  pnpm --dir e2e exec tsx --tsconfig ../apps/cli/tsconfig.json scripts/acceptance-codex-profiles.mts
```

The runtime cache is owned by this command and prepared through the normal checksum-verified
public runtime downloader before recording. Every run uses a fresh application profile;
the fixture CA is process-scoped, never installed as system trust. The OS `HOME` remains
available for keychain access, while `CODEX_HOME`, Lody data, userData, workspace, and host
endpoint are isolated. Cleanup targets only synthetic profile entries and retains history.
Windows/Linux vaults, real-account refresh, and remote desktop transport need separate gates.

## Journey registry

[`journeys/registry.json`](./journeys/registry.json) owns both implemented
journeys and evidence-backed product gaps. `COVERAGE.md` is generated from the
registry, while the suite checker proves that every active row and executable
scenario agree on id, priority, runtime, and feature path in both directions.

Candidate selection is deterministic, removes semantic duplicates, skips rows
with a `blockedReason`, and emits at most one result with a complete score
breakdown. It accepts frozen discovery signals without changing the registry:

```bash
pnpm --filter @lody/e2e journey:candidate -- --changed-files changed.txt --json
pnpm --filter @lody/e2e journey:candidate -- --escaped-defects escaped-ids.txt --json
pnpm --filter @lody/e2e journey:candidate -- --scout-summary artifacts/scout/ROUND/summary.json --json
```

Changed files and escaped-defect inputs are newline-delimited. Scout input uses
the existing `summary.json` schema. These signals only rank registered gaps;
they never generate selectors, shell commands, or executable product code.

The local Journey Foundry takes one eligible backlog row at a time under the
[restricted authoring contract](./journeys/AUTHORING.md). It requires a clean
maintainer checkout, Node.js 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+ (26.x), with Node-API 10+, the pinned pnpm,
macOS desktop prerequisites, and an authenticated Codex CLI. `codex login` may
use the maintainer's ChatGPT account; GitHub receives neither that login nor an
API key.

The author command creates an ephemeral detached worktree and invokes Codex
there with a restricted environment, ignored user configuration, an ephemeral
session, and the `workspace-write` sandbox. Trusted local code packages the
allowlisted files into `candidate.patch` plus a readable `review/` tree. It does
not execute or apply generated code. Evidence remains under the ignored
`e2e/artifacts/journey-author/` directory.

After reviewing every generated file, the maintainer runs the validation
command with `--approve-reviewed`. A second ephemeral worktree with a temporary
home receives the candidate, promotes the matching registry row, rejects a
bounded counterfactual, restores exact file hashes, runs three fresh focused
rounds, and runs the full suite. Failure removes that worktree and leaves the
maintainer checkout clean. Success applies the frozen validated patch only when
the checkout is still clean and at the candidate's exact base commit.

`--prepare-only` records the selected task without invoking Codex or changing
the checkout. Neither local command commits, pushes, opens a PR, or merges. The
maintainer publishes the validated patch through the normal contribution flow,
where existing PR checks rerun the deterministic suite. A blocked result
remains local evidence and the next run can skip that id with
`--excluded <path>`.

## Failure model

Project journeys select empty folders through the picker and Settings because
the sidebar lists populated projects only. The [Daily drift decision](../.agents/notes/implemented/testing/2026-09-29-daily-e2e-journey-drift.md)
records the current observation boundaries and the retained product assertions.

A failed scenario keeps the evidence described in [the artifact contract](./ARTIFACTS.md).
Evidence capture failures are appended to the scenario log and do not replace
the original product failure. Teardown failures do fail the scenario because a
surviving CLI or occupied endpoint invalidates the next result.

Daily regression additionally records each scenario and retains only failed
WebMs. Its read-only runner uploads the complete artifact; a trusted
default-branch reconciler creates or reopens one Daily failure Issue and appends
every validated recording as its own independently retryable inline player. A
later successful full Daily closes the Issue with the recovery run link; a
successful manually dispatched smoke run cannot clear full-suite failure state.
Pull-request failures follow the same evidence validation in a trusted
default-branch reconciler. It skips stale heads and appends each failed journey
as an independently retryable inline video comment on the matching open PR.

The current active coverage is tracked in [the coverage matrix](./COVERAGE.md).
The suite checker parses Gherkin and enforces IDs, priorities, runtime ownership,
documentation indexes, and P0 matrix entries before any application build.
