# `packages/cloudfs`

Standalone, domain-agnostic Rust filesystem foundation supporting pure local
directories and managed TiDB Cloud Filesystem (Drive9) volumes under a single
contract, including on-demand Local ↔ Cloud migration.

Design intent and boundaries live in
[`specs/cloudfs-foundation.md`](../../specs/cloudfs-foundation.md).

## Crates

| Crate | Purpose |
| --- | --- |
| [`crates/cloudfs-core`](crates/cloudfs-core/Cargo.toml) | Vendor-neutral traits (`FsStore`, `CredentialProvider`, `MountManager`), validated targets (`LocalTarget`, `TiDbFsTarget`, `VolumeTarget`), `VolumePath`, `Revision`, `WriteCondition`, `VolumeMigrator`, error taxonomy, and `test-support` (`InMemoryFsStore`, `StaticCredentialProvider`). |
| [`crates/cloudfs-local`](crates/cloudfs-local/Cargo.toml) | Pure local filesystem implementation (`LocalFsStore`) and zero-overhead `DirectLocal` passthrough mount (`LocalMountManager`). Zero network dependencies. |
| [`crates/cloudfs-tidbfs`](crates/cloudfs-tidbfs/Cargo.toml) | Pure Rust HTTP data-plane client (`TiDbFsStore`) targeting regional TiDB Cloud Filesystem endpoints (`https://<region>.drive9.ai`). No OS mount or subprocess dependencies. |
| [`crates/cloudfs-tidbfs-mount`](crates/cloudfs-tidbfs-mount/Cargo.toml) | CLI-only host mount lifecycle manager (`TiDbFsMountManager`, `CompositeMountManager`) wrapping a managed `drive9` binary with isolated credentials, `drain`, and `unmount`. |

## Checks

```sh
cargo fmt --all --manifest-path packages/cloudfs/Cargo.toml --check
cargo clippy --manifest-path packages/cloudfs/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path packages/cloudfs/Cargo.toml --workspace
```
