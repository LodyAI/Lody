#![forbid(unsafe_code)]

//! Pure Rust HTTP data-plane client for managed TiDB Cloud Filesystem (Drive9).
//!
//! Contains zero host mount or subprocess dependencies so it can be embedded in
//! CLI daemons as well as Desktop (`lody-app-server`) and Mobile (`lody-mobile-uniffi`)
//! runtimes.

pub mod client;
pub mod config;
pub mod upload;
pub mod wire;

pub use client::TiDbFsStore;
pub use config::{DEFAULT_INLINE_THRESHOLD_BYTES, DEFAULT_REQUEST_TIMEOUT, TiDbFsConfig};
