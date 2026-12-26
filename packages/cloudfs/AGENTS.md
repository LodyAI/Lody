# CloudFS Foundation (`packages/cloudfs`)

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [CloudFS Foundation Spec](../../specs/cloudfs-foundation.md) apply.

## Boundaries and invariants

- Keep `packages/cloudfs` completely independent of Lody domain code: never depend
  on any `lody-*` crate or import Bot, Session, Flock, or private cloud concepts.
- Keep `cloudfs-core` and `cloudfs-local` free of network and host-mount
  dependencies, and keep `cloudfs-tidbfs-mount` free of `cloudfs-local`, so
  default local builds link only local code and perform zero cloud requests.
- Keep OpenDAL services opt-in in `cloudfs-opendal`. Callers supply the operator.
  Rebase paths under its volume prefix, keep transport errors private, and never
  substitute numeric revisions or unconditional writes for ETag preconditions.
- Keep `cloudfs-tidbfs` free of host OS mount and subprocess dependencies so
  Desktop (`lody-app-server`) and Mobile (`lody-mobile-uniffi`) can embed the
  data plane directly.
- Never allow `https://api.drive9.ai` as a TiDB Cloud Filesystem endpoint or
  fallback; `TiDbFsTarget` validates regional HTTPS (or loopback HTTP) endpoints
  at construction and deserialization.
- Never send bearer tokens over non-loopback plain HTTP, never log `SecretString`
  values, never pass tokens via process argv or plain `env_set`, and never read
  or mutate `~/.drive9/config` when launching managed `drive9` mounts.
- Refresh expired credentials at most once per operation on HTTP `401` before
  failing closed, including across `503` retries in `remove_all`.
- Route uploads at `size >= inline_threshold_bytes` (default `50,000`, matching
  Drive9 `IsLargeFile`) and `202 Accepted` inline PUT responses through
  `/v2/uploads/*`; strip presigned URLs from transport errors via `without_url()`
  and abort unfinished server-side uploads on failure.
- Keep `read_stream` governed by `connect_timeout` + `stream_idle_timeout` rather
  than total `request_timeout` so healthy large downloads never time out.
- Local CAS (`LocalFsStore`) is single-instance per root directory, writes files
  and its sidecar revision ledger atomically (`write_all` → `flush` → `sync_all`
  → `rename`), omits `stat().sha256` so external equal-length edits are never
  falsely skipped, and validates each path segment against symlinks before I/O
  (best-effort containment against static symlinks, not kernel `openat` TOCTOU).
- `VolumeMigrator` never deletes source files, stops scheduling new transfers and
  drains already-started in-flight futures on error, and verifies target listings
  and streamed SHA-256 digests when `verify_checksum` is enabled; callers must
  quiesce writes to the source volume during migration before cutting over.
- `TiDbFsMountManager` pins the `drive9` binary and isolated HOME per live mount,
  enforces `--require-drain` on FUSE unmount, and retains mount ownership when
  unmount fails; hosts must call `shutdown_all()` on graceful exit so mounts do
  not outlive the daemon.
- Keep `[lints] workspace = true` and `#![forbid(unsafe_code)]` on every crate in
  this workspace.
