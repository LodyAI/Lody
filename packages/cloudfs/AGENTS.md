# CloudFS Foundation (`packages/cloudfs`)

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [CloudFS Foundation Spec](../../specs/cloudfs-foundation.md) apply.

## Boundaries and invariants

- Keep `packages/cloudfs` completely independent of Lody domain code: never depend
  on any `lody-*` crate or import Bot, Session, Flock, or private cloud concepts.
- Keep `cloudfs-core` and `cloudfs-local` free of network and host-mount
  dependencies so default local builds link only local code and perform zero
  cloud requests.
- Keep `cloudfs-tidbfs` free of host OS mount and subprocess dependencies so
  Desktop (`lody-app-server`) and Mobile (`lody-mobile-uniffi`) can embed the
  data plane directly.
- Never allow `https://api.drive9.ai` as a TiDB Cloud Filesystem endpoint or
  fallback; every `VolumeTarget::TiDbFs` requires an explicit regional endpoint.
- Never send bearer tokens over non-loopback plain HTTP, never log `SecretString`
  values, never pass tokens via process argv, and never read or mutate
  `~/.drive9/config` when launching managed `drive9` mounts.
- Refresh expired credentials at most once on HTTP `401` before failing closed.
- Preserve source data in `VolumeMigrator`: migration never deletes source files
  and reports success only after full transfer (and checksum verification when
  enabled).
- Keep `[lints] workspace = true` and `#![forbid(unsafe_code)]` on every crate in
  this workspace.
