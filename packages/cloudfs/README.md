# `packages/cloudfs`

Standalone, domain-agnostic Rust filesystem foundation supporting pure local
directories, Apache OpenDAL and managed TiDB Cloud Filesystem (Drive9) volumes under a single
contract, including on-demand Local ↔ Cloud migration.

Design intent and boundaries live in
[`specs/cloudfs-foundation.md`](../../specs/cloudfs-foundation.md).

## Crates

| Crate | Purpose |
| --- | --- |
| [`crates/cloudfs-core`](crates/cloudfs-core/Cargo.toml) | Vendor-neutral traits (`FsStore`, `CredentialProvider`, `MountManager`), validated targets (`LocalTarget`, `TiDbFsTarget`, `VolumeTarget`), `VolumePath`, `Revision`, `WriteCondition`, `VolumeMigrator`, error taxonomy, and `test-support` (`InMemoryFsStore`, `StaticCredentialProvider`). |
| [`crates/cloudfs-local`](crates/cloudfs-local/Cargo.toml) | Pure local filesystem implementation (`LocalFsStore`) and zero-overhead `DirectLocal` passthrough mount (`LocalMountManager`). Zero network dependencies. |
| [`crates/cloudfs-opendal`](crates/cloudfs-opendal/Cargo.toml) | Optional `OpenDalFsStore` for a caller-supplied OpenDAL 0.60 operator and a validated volume prefix. Requires Rust 1.95. |
| [`crates/cloudfs-tidbfs`](crates/cloudfs-tidbfs/Cargo.toml) | Pure Rust HTTP data-plane client (`TiDbFsStore`) targeting regional TiDB Cloud Filesystem endpoints (`https://<region>.drive9.ai`). No OS mount or subprocess dependencies. |
| [`crates/cloudfs-tidbfs-mount`](crates/cloudfs-tidbfs-mount/Cargo.toml) | CLI-only host mount lifecycle manager (`TiDbFsMountManager`, `CompositeMountManager`) wrapping a managed `drive9` binary with isolated credentials, `drain`, and `unmount`. |

## OpenDAL volumes

Enable only the services you need (`services-memory`, `services-fs`, `services-s3`,
`services-gcs`, `services-azblob`, `services-oss`, `services-webdav`, `services-http`).
Call `opendal::install_default()` before building HTTP operators to install the
rustls transport. Configure credentials and layers on the operator, then pass it
to `OpenDalFsStore::new(operator, root_prefix)`. A missing prefix yields
`NotFound` on stat and list. Create empty volumes with `mkdir` on the volume root.

Use `WriteOptions::if_etag` with an unchanged ETag from stat or write. Unsupported
conditions and renames return `Unsupported`. Single-request services buffer sized
uploads. For atomic streaming writes on the fs service, set `atomic_write_dir`
outside the volume on the same filesystem. Search reads each candidate file.

## Checks

```sh
cargo fmt --all --manifest-path packages/cloudfs/Cargo.toml --check
cargo clippy --manifest-path packages/cloudfs/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path packages/cloudfs/Cargo.toml --workspace
```
