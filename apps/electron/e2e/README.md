# Desktop Cloud Acceptance Harness

Shared fixtures and runner for `apps/electron/e2e/main-desktop-cloud*.spec.ts`.

## Clean-machine build and full run

Commands below are taken verbatim from the verified `85608e401e` build and `--spec all` run (`lody-acc-merged-r1`).

### 0. Submodules and dependencies

```bash
git -c url."https://github.com/".insteadOf=git@github.com: submodule update --init \
  packages/acp-extension-core \
  packages/acp-extension-claude \
  packages/acp-extension-codex \
  packages/acp-extension-devin \
  packages/acp-extension-dsh \
  packages/acp-extension-grok \
  packages/acp-extension-minimax-code

pnpm install --frozen-lockfile --prefer-offline
pnpm --filter @lody/acp-extension-core build
```

### 1. Rust binaries (`lody`, `lody-app-server`, `lody-scripted-acp`)

Outputs land in `/tmp/lody-acceptance-target/debug/{lody,lody-app-server,lody-scripted-acp}`:

```bash
CARGO_INCREMENTAL=0 CARGO_TARGET_DIR=/tmp/lody-acceptance-target cargo build \
  --manifest-path apps/cli-rs/Cargo.toml --locked \
  --bin lody --bin lody-app-server --bin lody-scripted-acp \
  --features "lody-app-server/desktop-next,lody-app-server/connected,lody-app-server/dev-custody"
```

### 2. Canonical Wasm (`lody_next_wasm`)

Requires `wasm-bindgen 0.2.130` on `PATH` (in that run it was at `/tmp/next-real-backend/tools/wasm-bindgen`):

```bash
PATH="/tmp/next-real-backend/tools:$PATH" wasm-bindgen --version
PATH="/tmp/next-real-backend/tools:$PATH" pnpm --dir apps/electron run build:next-wasm
```

### 3. Local Electron build (`/tmp/lody-electron-local`)

Built first and moved out of `apps/electron/out` so the cloud build can occupy `apps/electron/out`:

```bash
env -u LODY_NEXT -u LODY_E2E_SELFHOST_URL \
  VITE_LODY_PLATFORM=local \
  LODY_PLATFORM=local \
  LODY_DISABLE_SHELL_ENV=1 \
  pnpm --dir apps/electron run build:e2e --force

rm -rf /tmp/lody-electron-local
mkdir -p /tmp/lody-electron-local
mv apps/electron/out /tmp/lody-electron-local/out
for item in package.json node_modules e2e src; do
  ln -s "$(pwd)/apps/electron/$item" "/tmp/lody-electron-local/$item"
done
```

### 4. Cloud Electron build (`apps/electron/out`)

```bash
env -u LODY_NEXT \
  VITE_LODY_PLATFORM=cloud \
  LODY_PLATFORM=cloud \
  LODY_REQUIRE_CANONICAL_WASM=1 \
  LODY_E2E_SELFHOST_URL=http://127.0.0.1:18443 \
  LODY_DISABLE_SHELL_ENV=1 \
  pnpm --dir apps/electron run build:e2e --force
```

### 5. Verify both Electron build modes

```bash
node --input-type=module -e '
import { detectElectronBuildMode } from "./apps/electron/e2e/lib/preflight.mts";
const cloud = await detectElectronBuildMode("./apps/electron");
const local = await detectElectronBuildMode("/tmp/lody-electron-local");
console.log({ cloud, local });
if (cloud !== "cloud" || local !== "local") process.exit(1);
'
```

### 6. Stable interop build (optional, required for `main-desktop-cloud-stable-interop.spec.ts`)

`main-desktop-cloud-stable-interop.spec.ts` compares Next against a built checkout of `origin/main` located at `LODY_STABLE_WORKTREE_DIR` (default `/tmp/lody-stable-main-wt`). Without it, preflight fails fast with `env_fault` (`exit 2`) unless `--allow-skip main-desktop-cloud-stable-interop.spec.ts` is explicitly passed:

```bash
git worktree add /tmp/lody-stable-main-wt origin/main
(
  cd /tmp/lody-stable-main-wt
  pnpm install --frozen-lockfile --prefer-offline
  pnpm --dir apps/cli run dev:build
  env -u LODY_NEXT \
    VITE_LODY_PLATFORM=cloud \
    LODY_PLATFORM=cloud \
    LODY_E2E_SELFHOST_URL=http://127.0.0.1:18443 \
    LODY_DISABLE_SHELL_ENV=1 \
    pnpm --dir apps/electron run build:e2e --force
)
export LODY_STABLE_WORKTREE_DIR=/tmp/lody-stable-main-wt
```

### 7. Artifact layout

- Cloud Electron: `<repo>/apps/electron` (built output in `apps/electron/out`)
- Local Electron: `/tmp/lody-electron-local` (built output in `/tmp/lody-electron-local/out`, symlinks to `package.json`, `node_modules`, `e2e`, `src`)
- Rust binaries: `/tmp/lody-acceptance-target/debug/{lody-app-server,lody,lody-scripted-acp}`

### 7. Run `--spec all` (exact command from `85608e401e` round 1)

```bash
node apps/electron/e2e/run-cloud-acceptance.mts \
  --suite desktop \
  --spec all \
  --repeat 1 \
  --seed lody-verify-v1 \
  --backend mock \
  --electron-dir "$(pwd)/apps/electron" \
  --local-electron-dir /tmp/lody-electron-local \
  --app-server-bin /tmp/lody-acceptance-target/debug/lody-app-server \
  --rust-cli-bin /tmp/lody-acceptance-target/debug/lody \
  --scripted-acp-bin /tmp/lody-acceptance-target/debug/lody-scripted-acp \
  --output-dir /tmp/lody-acc-merged-r1
```

(The `85608e401e` verification above used `--repeat 1 --seed lody-verify-v1`. For the default fixed seed `lody-acceptance-v1`, omit `--seed`.)

## Running

```bash
node --no-use-env-proxy --import ./apps/electron/scripts/node-test-ts-resolve.mjs \
  ./apps/electron/e2e/run-cloud-acceptance.mts \
  --seed lody-acceptance-v1 \
  --backend mock \
  --spec main-desktop-cloud-recovery.spec.ts \
  --repeat 1
```

Key flags:

- `--suite <all|desktop|rust|checks>`: Run desktop E2E, Rust suites (`lody-arch-check`, `lody-scripted-acp`, `lody-agent --lib`, `lody-client --features sqlite-store --lib`, `lody-runtime --lib tonbo_hold`, `lody-app-server` check), checks (`acceptance-lib`, `test:scripts`, `check:boundaries`, `lint`, `typecheck`), or all in sequence without stopping on first failure (default `desktop`).
- `--cargo-target-dir <path>`: Cargo target dir for `--suite rust` (default `CARGO_TARGET_DIR` or `apps/cli-rs/target/acceptance`).
- `--seed <value>`: Round seed (default `lody-acceptance-v1`, also via `LODY_ACCEPTANCE_SEED`). Each case derives its own seed from `sha256(roundSeed + "\0" + caseName)` so running one case alone produces the same synthetic data and tokens as running the full round.
- `--repeat <N>`: Run `N` independent rounds and report per-case `passed/total` counts in `summary.json`. Retries are fixed at `0`.
- `--backend <mock|external>`: Use the in-process `mobile-selfhost-server` (`mock`, default) or an external self-hosted HTTPS stack (`external`, requires `--external-config <path>`, `LODY_ACCEPTANCE_EXTERNAL_CONFIG`, or `LODY_E2E_CLOUD_BACKEND_FILE`).
- `--external-config <path>`: JSON config for `--backend external` containing `web`, `convex`, `auth`, `streams`, `worker`, `caFile`, and `accountCommand` (argument array printing `{"email","password"}` on stdout; fixed `email`/`password` are fallback only).
  - Sets `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and `LODY_E2E_CA_CERT` before Playwright launches and on Electron/child processes.
  - Starts 4 kernel-assigned pure TCP passthrough proxies (TLS untouched) for `convex`, `auth`, `streams`, and `worker` wired into `LODY_E2E_SELFHOST_URL`, `LODY_E2E_SELFHOST_SITE_URL`, `LODY_E2E_SELFHOST_STREAMS_URL`, and `LODY_E2E_SELFHOST_WORKER_URL`, controlled by one `setOffline` switch.
  - Uses the built `out/renderer` so CSP injects the proxy origins from those env vars.
  - Signs in each fresh account via `POST {auth}/api/auth/sign-in/email` (`Origin: {web}`), fetches `GET {auth}/api/auth/organization/list`, and asserts `contentMode === "plaintext"`.
- `--min-free-mem-mb <N>` / `--min-free-disk-mb <N>`: Preflight free memory and disk thresholds (default `2048` MB each). Insufficient resources exit with code `2` (`env_fault`).
- **Preflight & mid-run guards**:
  - Verifies `out/main/index.js`, `out/preload/index.js`, `out/renderer/index.html`, the 3 Rust binaries (`lody-app-server`, `lody`, `lody-scripted-acp`), and Wasm exist and records SHA-256 hashes before and after the run (`artifactsBefore` / `artifactsAfter` / `artifactDiff`). Any missing or mutated artifact reports `env_fault` (exit `2`).
  - For `external`, checks TCP liveness of all 4 endpoints before and after every case/round; for `mock`, checks the mock server's internal origin before teardown. If a backend process dies (for example, local Convex OOM), that case is recorded as `env_fault` (neither `passed` nor `failed`), the round stops immediately, and the runner exits `2`.
- `--spec <file|all>` / `--grep <pattern>`: Target spec file (or `all` non-scale specs from `critical-paths.json`) and case filter. When not filtered by `--grep`, executed case counts are checked against `critical-paths.json` and any mismatch (including skipped cases reducing executed count below `expectedCases`) fails the run. Unselected `scale`-lane specs are listed under `unselectedSpecs` in `summary.json` and printed in the console summary.
- `--include-scale`: Include `scale`-lane specs when `--spec all` is passed. Note that `main-desktop-cloud-large-real.spec.ts` generates synthetic data from `WORD_POOL` (`large-real-workspace-seed.mts`) and does not test real user exports.
- `--allow-skip <spec>`: Explicitly allow skipped cases in `<spec>` (repeatable or comma-separated). Any skip without `--allow-skip` or `not-applicable.json` fails the run and is listed in `summary.json` under `untested` with count and reason. Allowed skips are also recorded verbatim in `summary.json` (`allowedSkips`, `untested`).
- `--app-server-bin`, `--rust-cli-bin`, `--scripted-acp-bin`, `--electron-dir`: Explicit build artifact paths.
- `--commit <sha>`: Expected git commit; warns if it differs from `HEAD`.
- `--replay-faults <path>`: Replay recorded event-driven faults from a previous failure's `fault-sequence.json`.

Every failed case prints a single copy-pasteable rerun command (also saved to `repro.txt` and `summary.json`).

## Determinism boundaries

Fixed by the harness:

- Round seed and derived per-case seeds (`lib/rng.mts`), driving all test-generated tokens, UUIDs, barrier names, and synthetic orderings.
- Event-driven fault rules (`lib/fault-proxy.mts`) triggered by matching request counts instead of millisecond delays, with recording and replay (`fault-sequence.json`).
- Per-case isolated `tmpRoot`, `dataDir`, `profileDir`, account, workspace, proxy, and backend processes. Unique run IDs are used only for temp directories and global uniqueness and never consume the case PRNG.
- Kernel-assigned loopback ports (`listen(0)` directly without probe-then-rebind), recorded in `environment.json`. On Unix, the local CLI host uses a per-`dataDir` Unix domain socket instead of a probed port; on Windows, it uses a unique named pipe.

Not fixed (cannot be guaranteed identical across runs):

- IDs generated internally by the product (session IDs, turn/input IDs, machine IDs, ACP session IDs).
- OS process and thread scheduling.
- Real network/IPC latency and ordering across concurrent processes.

## Stability rules

- Wait for explicit signals via `d.waitFor(description, check, { timeoutMs })`, which includes what was being waited for, elapsed/budget ms, and an actual state snapshot on timeout.
- Fixed-duration waits are avoided. When a test genuinely needs to confirm that an unwanted event does _not_ occur during a window (for example, no duplicate prompt after recovery), use `observeAbsenceWindow(ms, reason)` so the wait and reason are explicit in code and logs.
- On clean teardown, the fixture verifies tracked PIDs (`electron`, `app-server`, `remote-daemon`) have exited and writes `stray-processes.json` if any linger.

## Failure archive

On failure, `saveFailureArtifacts` archives redacted diagnostics into the case directory (`artifacts/cloud-acceptance/<roundId>/<caseSlug>-r<repeat>/`):

- `window-<n>.png`, `window-<n>-dom.html`, `window-<n>-text.txt`: screenshots, DOM, and body text for every open window.
- `console.log`, `page-errors.json`: renderer console and uncaught errors.
- `logs/`, `main-process-logs/`: Electron main and local `lody-app-server` (`daemon-*.jsonl`) logs.
- `remote-daemon-logs/`: remote daemon logs when present (`server.dataDir/logs`).
- `acp-events.jsonl`: `lody-scripted-acp` events (with `ts_ms`).
- `proxy-requests.jsonl`: HTTP/WS request timeline (`seq`, `tsMs`, `tsIso`, `method`, `path`, `status`, `durationMs`, `kind`, `faultAction` — no tokens, cookies, or bodies).
- `backend.log`: mock/external backend lifecycle events.
- `fault-sequence.json`: actual fault trigger order for replay.
- `stray-processes.json`: lingering PIDs observed at teardown.
- `environment.json`: OS, Node, CPU, load average, memory, git commit/dirty state, ports, binaries, seeds.
- `timeline.jsonl`, `diagnosis.json`, `diagnosis.md`: chronologically merged timeline correlated across `ui_send_click` → `input_submit` → `create_publish` → `sync_meta_upload` → `dispatch_rpc` → `runner_offer` → `acp_session_new` → `session-new` → `acp_prompt_send` → `prompt-start` → `prompt-end` → `ui_reply_visible`, explicitly reporting the last reached stage, stalled duration, and missing downstream stages.
- `repro.txt`: one-line rerun command.

All archived text, logs, URLs, and structured JSON pass through `lib/redact.mts` to strip bearer/CLI/JWT tokens, cookies, passwords, and email addresses before writing.
