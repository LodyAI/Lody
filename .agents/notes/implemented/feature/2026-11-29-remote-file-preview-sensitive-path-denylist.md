# Remote file preview sensitive-path denylist

Status: implemented
Translation: current

[中文](2026-11-29-remote-file-preview-sensitive-path-denylist.zh.md)

## Abstract

Restricting remote `file/preview` strictly to the session workspace blocked legitimate workflows whenever an agent wrote temporary outputs to `/tmp`, referenced user documents under `~/`, or cited files across sibling worktrees and agent plan directories. Remote file preview, Markdown link resolution, and paid download chunks now allow readable regular files outside the session workspace as read-only external files while denying global cryptographic keys, cloud and package-registry credentials, OS authentication databases, browser profiles, AI CLI auth files, and Lody internal secret paths. Non-sensitive files outside the workspace become readable to authorized remote viewers of a session, while writes (`code-collab/save-text`) and directory browsing (`file/list-dir`) remain confined to the session roots.

## Decision

`resolveFilePreviewPath` in [`packages/shared/src/node/file-preview-path-policy.ts`](../../../../packages/shared/src/node/file-preview-path-policy.ts) continues to require a resolved session workspace on remote calls so session and machine ownership checks run and relative paths never guess a base directory. Once that workspace resolves, remote requests enforce a compiled sensitive-path denylist instead of root containment:

- **Cryptographic keys and secret stores:** `~/.ssh`, `~/.gnupg`, `~/.password-store`, `~/.age`, `sops/age`, `~/.vault-token`, 1Password (`~/.op`, `~/.config/op`, desktop containers), Bitwarden CLI, macOS Keychains, Linux keyrings/KWallet, Windows DPAPI (`Microsoft/Protect`), `Microsoft/Credentials`, `Microsoft/Crypto`, and `Microsoft/Vault`.
- **Cloud, container, and database credentials:** `~/.aws`, `~/.azure`, `gcloud`, `~/.aliyun`, `~/.tccli`, `~/.oci`, `~/.kube`, `~/.talos`, `~/.minikube`, Docker config/TLS keys (`~/.docker/config.json`, `*.pem`, `key.json`, `contexts`), Podman `auth.json`, Fly/Cloudflare/Wrangler/DigitalOcean/Hetzner/Terraform/Pulumi/Rclone/S3 credentials, `.pgpass`, `.my.cnf`, `.mylogin.cnf`, MongoDB config, and database/shell histories, plus standard environment overrides (`AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`, `GOOGLE_APPLICATION_CREDENTIALS`, `KUBECONFIG`, `DOCKER_CONFIG`, `GNUPGHOME`, `SOPS_AGE_KEY_FILE`, `GH_CONFIG_DIR`).
- **Forge, network, and package-manager tokens:** `~/.netrc`, `~/_netrc`, `~/.git-credentials`, `gh` and `glab-cli` configs, `~/.npmrc`, `~/.yarnrc*`, `pnpm/rc`, `~/.pypirc`, `pip.conf`/`pip.ini`, `~/.cargo/credentials*`, `~/.gem/credentials`, `composer/auth.json`, `~/.m2/settings*.xml`, `~/.gradle/gradle.properties`, `NuGet.Config`, `hex.config`, `pub-credentials.json`, and top-level `~/.env` / `~/.env.local`.
- **AI coding agents, browser profiles, OS auth, and Lody state:** specific agent credential files (`~/.claude/.credentials.json`, `~/.claude.json`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`, `~/.kimi*/credentials`, `~/.grok/{auth.json,config.toml}`, `~/.pi/agent/{auth.json,models.json}` plus `PI_CODING_AGENT_DIR`, Copilot/OpenCode/Cursor auth stores), Chrome/Chromium/Brave/Edge/Arc/Firefox/Safari profile directories, `/etc/ssh`, `/etc/shadow*`, `/etc/sudoers*`, `/etc/ssl/private`, `/etc/kubernetes/*.conf`, `/run/secrets`, `/var/run/secrets`, macOS `dslocal` user records, Linux `/proc` (preventing `/proc/self/environ` environment leaks), Windows `System32/config` and `ProgramData/ssh`, Lody desktop `userData`, and everything under `.lody` / `.lody-oss` / `LODY_DATA_DIR` except `chats/`, `repos/`, `session-files/`, and non-secret session workspace subdirectories (`credentials.json`, `broker*.json*`, `run/`, `sorbet/`, `codex-profiles/`, `magpie/`, `deepseek-harness/`, `share-delivery-keys/`, `e2ee/`, and `loro-repo/` are unconditionally denied).

Denylist matching folds segment casing (sound on both case-sensitive and case-insensitive volumes because folding narrows access rather than widening it), resolves symlinked sensitive directories and credential files so their underlying storage targets are protected even when requested directly, and evaluates both the symlink-resolved target and the matched lexical candidate. For missing targets, any candidate spelling or deepest existing symlink-resolved ancestor that enters a sensitive path returns `path_not_allowed` before `file_not_found` or I/O error classification, preventing existence probing of secret files.

[`SessionFileErrorState`](../../../../packages/components/src/components/sessions/session-file-error-state.tsx) classifies `"File path is restricted"` into a dedicated `restricted-path` notice before generic `permission-denied` mapping while retaining `"outside the workspace"` detection for older daemons and workspace-only endpoints.

## Rejected alternatives

- **Re-adding fixed extra roots (`os.tmpdir()` and `chats/`):** solved `/tmp` alone while still rejecting `~/Documents`, sibling checkouts/worktrees, `~/.claude/plans`, and dependency sources under `~/.cargo/registry`.
- **Blocking entire tool directories (`~/.claude`, `~/.cargo`, `~/.m2`, `~/.gradle`):** prevented credential reads at the cost of blocking agent plan files (`~/.claude/plans/*.md`) and installed library source inspection (`~/.cargo/registry/src/...`). Targeting the credential files within those directories preserves both security and developer navigation.
- **Blocking `.env` filenames everywhere:** workspaces already permit project file reads, and developers inspect project `.env` templates or local configs intentionally; only home-root `~/.env` and `~/.env.local` represent global machine-wide secret stores.

## Consequences and trade-offs

Authorized remote viewers of a session can read non-sensitive regular files outside the session workspace on that machine (within the existing 10 MiB text / 5 MiB binary preview budgets and paid 100 MiB download limit), always marked `external: true` and `readonly: true`. Multi-user machine sharing continues to rely on workspace/machine authorization rather than treating remote preview as a per-directory sandbox, and custom credentials stored at arbitrary non-standard paths are not recognized by a static denylist. Same-machine Electron local IPC (`allowArbitraryPaths: true`) and Code Collab write/index boundaries remain unchanged.

## Verification

- [`apps/cli/src/lib/file-preview/file-preview-path-policy.test.ts`](../../../../apps/cli/src/lib/file-preview/file-preview-path-policy.test.ts) pins external tmpdir/home/plan/registry reads, cross-category sensitive-path rejections (existing, missing, case-folded, environment-overridden, and workspace-symlinked), Lody data-directory exemptions versus unconditional secret blocks, and filesystem error precedence.
- [`apps/cli/src/lib/file-preview/file-preview-service.test.ts`](../../../../apps/cli/src/lib/file-preview/file-preview-service.test.ts) exercises remote `previewFile`, `resolveMarkdownLink`, and `downloadFileChunk` across `/tmp`, `~/`, `..`, symlinks, and leading-space existence probes.
- [`packages/shared/tests/file-link-resolution.test.ts`](../../../../packages/shared/tests/file-link-resolution.test.ts) and [`packages/components/tests/session-file-content-view.test.tsx`](../../../../packages/components/tests/session-file-content-view.test.tsx) cover external Markdown link resolution and the `restricted-path` UI error state.
- Windows registry-hive paths and Linux `/proc/self/environ` rules are verified through path-policy unit rules; packaged multi-device behavior on physical Windows and Linux hosts remains unverified here.
