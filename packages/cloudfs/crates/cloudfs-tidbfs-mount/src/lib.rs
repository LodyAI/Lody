#![forbid(unsafe_code)]

//! Host mount lifecycle management for managed TiDB Cloud Filesystem (Drive9).
//!
//! Intended for CLI daemon (`lodyd`) hosts only; pure data-plane consumers
//! (Desktop/Mobile) should depend only on `cloudfs-core` and `cloudfs-tidbfs`.

pub mod binary;
pub mod command;
pub mod manager;

pub use binary::{Drive9BinaryLocator, StaticBinaryLocator};
pub use command::{
    ENV_DRIVE9_API_KEY, ENV_DRIVE9_SERVER, HostOs, MountCommandSpec, build_drain_command,
    build_mount_command, build_unmount_command,
};
pub use manager::{CompositeMountManager, TiDbFsMountConfig, TiDbFsMountManager};
