# Lody Cloud Machine Image (Tonbo `linux/arm64`)

Container image for running `lody daemon` inside Tonbo cloud Machines (`linux/arm64`), preinstalled with Node 22, common developer tooling (`git`, `curl`, `ripgrep`, `jq`, `procps`, `python3`, `build-essential`, `openssh-client`, `sudo`, `pnpm`, `gh`), and the `lody` CLI installed under `/opt/lody-cli` (symlinked at `/usr/local/bin/lody`).

## Runtime Contract

- Runs as non-root user `lody` with `/workspace` and `/home/lody` owned by `lody`.
- Defaults:
  - `LODY_PLATFORM=cloud`
  - `LODY_MACHINE_HOST_TYPE=cloud`
  - `TONBO_SECRETS_DIR=/run/tonbo/secrets`
  - `LODY_CLI_DIR=/opt/lody-cli`
- Environment variables consumed at runtime:
  - `LODY_MACHINE_ID`: deterministic machine identity persisted to `~/.lody/machine-id` (validated via `parseMachineId`).
  - `LODY_MACHINE_NAME`: fallback display name when `--machine-name` is omitted.
  - `LODY_MACHINE_HOST_TYPE`: set to `cloud` so the Machine registers with `hostType: 'cloud'`.
  - `LODY_AUTH_URL`, `LODY_AUTH_SITE_URL`, `LODY_SERVER_URL`: cloud deployment endpoints.
  - `LODY_USER_ID`, `LODY_USER_EMAIL`, `LODY_USER_NAME`: optional owner identity metadata when provisioning `credentials.json` offline.
  - `LODY_TONBO_HOLD_SOCKET` (default `/run/tonbo-hold.sock`), `LODY_TONBO_HOLD_TTL_SECONDS` (default `600`, clamped `60..3600`), `LODY_TONBO_HOLD_IDLE_MS` (default `600000`).
- Installed runtime scripts:
  - `/usr/local/bin/lody-cloud-prune-cli`: removes non-target-platform packages, unused `better-sqlite3` prebuilds, non-Node `loro-crdt` WASM bundles, `effect/src` TypeScript sources, and JS sourcemaps from `LODY_CLI_DIR` during image build and runtime `--target-cli-version` upgrades.
  - `/usr/local/bin/lody-cloud-entrypoint`: syncs `$TONBO_SECRETS_DIR/LODY_CLI_TOKEN` -> `~/.lody/credentials.json` (`0600`) and `LODY_MACHINE_ID` -> `~/.lody/machine-id` (`0600`), starts `lody daemon`, restarts on persisted `restart-required` credential/identity changes or terminal `fatal`/`rejected` auth states with bounded backoff, and handles `SIGTERM`/`SIGINT` cleanly.
  - `/usr/local/bin/lody-cloud-ensure-running`: idempotent wake/exec entrypoint that atomically syncs credentials/machine-id under `cloud-sync.lock` (writing `0600` `restart-required` on updates to existing credentials/identity), acquires a 10-minute `/holds/lody-wake-warmup` hold, optionally upgrades `lody` to `--target-cli-version <semver>` (or `LODY_TARGET_CLI_VERSION`), restarts an existing daemon if credentials/machine-id changed, `restart-required` is set, or it is in a terminal `fatal`/`rejected` state, starts `lody daemon start --skip-auth-check` if stopped under `cloud-lifecycle.lock`, waits outside the lock until `lody daemon status` reports `Phase: running` (plus `Backend Auth: authorized`, `Backend Link: connected`, and target `LODY_WORKSPACE_ID` `Backend: connected` when reported), and prints a JSON summary (`{"ok":true,"daemon":"running"|"started","machineId":"...","cliVersion":"...","upgraded":false}`).
  - `/etc/tonbo/boot.d/10-lody-daemon`: cold-boot hook invoking `lody-cloud-ensure-running`.

  - `/etc/tonbo/on-resume`: notifies the existing daemon after snapshot restore. The daemon consumes each `wake_gen` once and nudges the live Streams metadata connection. Tonbo runs the hook as the image user. The hook and daemon share the image-defined `LODY_DATA_DIR`, defaulting to `/home/lody/.lody`, independent of the hook shell’s `HOME`. A new daemon treats an existing marker as history and checks again after installing its watcher to catch a concurrent resume. Failed reads preserve the last handled generation. The daemon asks the socket’s existing token provider to refresh expired credentials while probing. The probe allows 1.5 seconds for cross-region replies. The shared socket handles reconnects and the workspace token provider handles refresh. Resume must never attach a detached workspace, signal readiness, or restart the room sweep. Ordinary cold start and network retry do not depend on the hook.

## Build & Push (`linux/arm64`)

Create/select a `buildx` builder if needed:

```bash
docker buildx create --name lody-arm64 --use || docker buildx use lody-arm64
```

### GHCR (`ghcr.io/lodyai/lody-cloud-machine:latest`)

```bash
docker buildx build \
  --platform linux/arm64 \
  --build-arg LODY_CLI_VERSION=latest \
  -t ghcr.io/lodyai/lody-cloud-machine:latest \
  --push \
  docker/tonbo-machine
```

### Docker Hub (`docker.io/<org>/lody-cloud-machine:latest`)

```bash
docker buildx build \
  --platform linux/arm64 \
  --build-arg LODY_CLI_VERSION=latest \
  -t docker.io/<org>/lody-cloud-machine:latest \
  --push \
  docker/tonbo-machine
```

To build locally without pushing (into the local OCI cache or tarball):

```bash
docker buildx build \
  --platform linux/arm64 \
  --build-arg LODY_CLI_VERSION=latest \
  -t ghcr.io/lodyai/lody-cloud-machine:latest \
  --load \
  docker/tonbo-machine
```
