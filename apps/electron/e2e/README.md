# Desktop Cloud Acceptance Harness

Shared fixtures and runner for `apps/electron/e2e/main-desktop-cloud*.spec.ts`.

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
- `--spec <file|all>` / `--grep <pattern>`: Target spec file (or `all` non-scale specs from `critical-paths.json`) and case filter. When not filtered by `--grep`, executed case counts are checked against `critical-paths.json` and any mismatch fails the run.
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
