//! Managed `drive9` executable locator injected by the host runtime.

use async_trait::async_trait;
use cloudfs_core::{CloudFsError, CloudFsResult};
use std::path::PathBuf;

/// Resolves the verified, managed `drive9` CLI executable path on the host.
///
/// Kept as an injected trait so `packages/cloudfs` stays independent of any
/// specific download channel or runtime artifact registry.
#[async_trait]
pub trait Drive9BinaryLocator: Send + Sync {
    /// Returns the absolute path to an executable `drive9` binary.
    async fn resolve(&self) -> CloudFsResult<PathBuf>;
}

/// Locator pointing at a caller-supplied pre-installed `drive9` binary path.
#[derive(Debug, Clone)]
pub struct StaticBinaryLocator {
    path: PathBuf,
}

impl StaticBinaryLocator {
    /// Creates a locator for a fixed `drive9` binary path.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

#[async_trait]
impl Drive9BinaryLocator for StaticBinaryLocator {
    async fn resolve(&self) -> CloudFsResult<PathBuf> {
        if self.path.as_os_str().is_empty() {
            return Err(CloudFsError::Unavailable {
                message: "drive9 binary path is empty".to_owned(),
            });
        }
        match tokio::fs::metadata(&self.path).await {
            Ok(meta) if meta.is_file() => Ok(self.path.clone()),
            Ok(_) => Err(CloudFsError::Unavailable {
                message: format!("drive9 binary path `{}` is not a file", self.path.display()),
            }),
            Err(err) => Err(CloudFsError::Unavailable {
                message: format!("drive9 binary `{}` unavailable: {err}", self.path.display()),
            }),
        }
    }
}
