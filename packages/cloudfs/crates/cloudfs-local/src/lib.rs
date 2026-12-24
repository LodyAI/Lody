#![forbid(unsafe_code)]

//! Pure local filesystem implementation of `cloudfs-core`.
//!
//! Zero network or cloud dependencies: default local-only builds link only
//! `cloudfs-core` and `cloudfs-local`.

pub mod mount;
pub mod revisions;
pub mod store;

pub use mount::LocalMountManager;
pub use store::{LocalFsStore, LocalFsStoreConfig};
