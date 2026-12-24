//! Data-plane filesystem trait (`FsStore`), batch extension (`BatchStore`), and models.

use crate::error::CloudFsResult;
use crate::path::VolumePath;
use async_trait::async_trait;
use bytes::Bytes;
use futures_core::Stream;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::pin::Pin;

/// Asynchronous stream of byte chunks returned by streaming reads and accepted by streaming writes.
pub type ByteStream = Pin<Box<dyn Stream<Item = CloudFsResult<Bytes>> + Send>>;

/// Distinguishes regular files from directories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    File,
    Directory,
}

/// Metadata returned by [`FsStore::stat`] and [`FsStore::read`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileStat {
    pub path: VolumePath,
    pub kind: FileKind,
    pub size_bytes: u64,
    /// Server- or store-assigned monotonic revision when known (`None` for directories or
    /// when a remote `GET` response omits revision headers).
    pub revision: Option<i64>,
    pub updated_at_ms: Option<i64>,
    pub sha256: Option<String>,
    pub tags: BTreeMap<String, String>,
    pub description: Option<String>,
}

/// Directory entry returned by [`FsStore::list`] and [`FsStore::find`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    pub path: VolumePath,
    pub kind: FileKind,
    pub size_bytes: u64,
    pub revision: Option<i64>,
    pub updated_at_ms: Option<i64>,
}

/// Complete file payload paired with its metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileContent {
    pub stat: FileStat,
    pub bytes: Bytes,
}

/// Write options supporting CAS concurrency control and structured metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WriteOptions {
    /// Compare-and-swap precondition:
    /// - `None`: unconditional overwrite.
    /// - `Some(0)`: create-only; fails with conflict if the file already exists.
    /// - `Some(rev)` (`rev > 0`): update only if current revision equals `rev`.
    pub expected_revision: Option<i64>,
    /// Optional key-value tags stored on the file.
    pub tags: BTreeMap<String, String>,
    /// Optional human- or agent-readable description stored on the file.
    pub description: Option<String>,
}

impl WriteOptions {
    /// Unconditional write that creates or overwrites the target path.
    pub fn unconditional() -> Self {
        Self::default()
    }

    /// Create-only write (`expected_revision = Some(0)`).
    pub fn create_only() -> Self {
        Self {
            expected_revision: Some(0),
            ..Self::default()
        }
    }

    /// Optimistic compare-and-swap write requiring `revision`.
    pub fn if_revision(revision: i64) -> Self {
        Self {
            expected_revision: Some(revision),
            ..Self::default()
        }
    }

    /// Attaches a metadata tag to this write.
    pub fn with_tag(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.tags.insert(key.into(), value.into());
        self
    }

    /// Attaches a description to this write.
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }
}

/// Outcome of a successful [`FsStore::write`] or [`FsStore::write_stream`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteResult {
    pub path: VolumePath,
    pub size_bytes: u64,
    pub revision: i64,
    pub updated_at_ms: Option<i64>,
    /// Target-verified SHA-256 digest when confirmed by the storage backend itself
    /// (`None` when the remote protocol does not echo a server-computed digest).
    pub sha256: Option<String>,
}

/// Content search query (semantic/hybrid on TiDB FS, literal match on Local).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchQuery {
    pub query: String,
    pub prefix: VolumePath,
    pub limit: Option<usize>,
}

/// Single content search match.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub path: VolumePath,
    pub score: Option<f64>,
    pub size_bytes: Option<u64>,
    pub snippet: Option<String>,
}

/// Structural find query matching by name glob, tag, or byte size bounds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FindQuery {
    pub prefix: VolumePath,
    pub name_glob: Option<String>,
    pub tag: Option<(String, String)>,
    pub min_size_bytes: Option<u64>,
    pub max_size_bytes: Option<u64>,
}

/// Declared feature capabilities of a concrete [`FsStore`] implementation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct StoreCapabilities {
    pub semantic_search: bool,
    pub structured_find: bool,
    pub batch_ops: bool,
    pub cas_revisions: bool,
    pub tags_and_descriptions: bool,
    pub streaming_uploads: bool,
}

/// Uniform data-plane contract implemented by both pure local and TiDB FS backends.
///
/// Every path passed to an `FsStore` is relative to that store's root (local
/// `root_dir` or TiDB FS `root_prefix`). Implementations must enforce strict
/// root containment and never access paths outside their root.
#[async_trait]
pub trait FsStore: Send + Sync {
    /// Reports the feature capabilities supported by this store backend.
    fn capabilities(&self) -> StoreCapabilities;

    /// Returns metadata for a single file or directory.
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat>;

    /// Lists direct children of the directory at `prefix`.
    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>>;

    /// Reads an entire file into memory together with its metadata.
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent>;

    /// Opens a streaming reader for a file.
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream>;

    /// Writes an in-memory payload to `path`, creating intermediate directories as needed.
    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult>;

    /// Writes a sized stream to `path`, creating intermediate directories as needed.
    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult>;

    /// Ensures the directory at `path` (and its parents) exist.
    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()>;

    /// Moves or renames `from` to `to`.
    ///
    /// When `overwrite` is `false` and `to` already exists, returns
    /// [`crate::CloudFsError::AlreadyExists`].
    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()>;

    /// Copies a file from `from` to `to`.
    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()>;

    /// Deletes a single file or empty directory.
    ///
    /// Returns `Ok(true)` if an entry was removed, or `Ok(false)` if the path did
    /// not exist (when `expected_revision` is `None`). When `expected_revision` is
    /// `Some(rev)`, a mismatch fails with [`crate::CloudFsError::RevisionConflict`].
    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<i64>,
    ) -> CloudFsResult<bool>;

    /// Recursively removes a file or directory subtree.
    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()>;

    /// Searches file contents under `query.prefix`.
    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>>;

    /// Finds files structurally by name glob, tag, or size bounds.
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>>;
}

/// Per-item stat result returned by [`BatchStore::batch_stat`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchStatItem {
    pub path: VolumePath,
    pub status: u16,
    pub stat: Option<FileStat>,
    pub error: Option<String>,
}

/// Per-item small-file read result returned by [`BatchStore::batch_read_small`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchReadItem {
    pub path: VolumePath,
    pub status: u16,
    pub bytes: Option<Bytes>,
    pub revision: Option<i64>,
    pub error: Option<String>,
}

/// Per-item write request passed to [`BatchStore::batch_write`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchWriteItem {
    pub path: VolumePath,
    pub data: Bytes,
    pub expected_revision: Option<i64>,
}

/// Per-item write result returned by [`BatchStore::batch_write`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchWriteResult {
    pub path: VolumePath,
    pub status: u16,
    pub revision: Option<i64>,
    pub error: Option<String>,
}

/// Optional high-throughput batch extension trait for WAN-backed stores (e.g. TiDB FS).
#[async_trait]
pub trait BatchStore: FsStore {
    /// Stats multiple paths in one round-trip.
    async fn batch_stat(&self, paths: &[VolumePath]) -> CloudFsResult<Vec<BatchStatItem>>;

    /// Reads multiple small files in one round-trip.
    async fn batch_read_small(
        &self,
        paths: &[VolumePath],
        max_bytes: Option<u64>,
    ) -> CloudFsResult<Vec<BatchReadItem>>;

    /// Writes multiple small files in one round-trip.
    async fn batch_write(&self, items: &[BatchWriteItem]) -> CloudFsResult<Vec<BatchWriteResult>>;
}

/// Computes the lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(digest)
}

/// Recursively walks all regular files under `prefix` in deterministic path order.
pub async fn walk_files(store: &dyn FsStore, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
    const MAX_DEPTH: usize = 64;

    let mut files = Vec::new();
    let mut stack = vec![(prefix.clone(), 0usize)];

    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_DEPTH {
            return Err(crate::CloudFsError::InvalidPath {
                path: dir.to_string(),
                reason: format!("directory nesting exceeds {MAX_DEPTH} levels"),
            });
        }
        let mut entries = match store.list(&dir).await {
            Ok(entries) => entries,
            Err(err) if err.is_not_found() && dir == *prefix => return Ok(Vec::new()),
            Err(err) => return Err(err),
        };
        entries.sort_by(|a, b| a.path.cmp(&b.path));

        let mut subdirs = Vec::new();
        for entry in entries {
            match entry.kind {
                FileKind::File => files.push(entry),
                FileKind::Directory => subdirs.push(entry.path),
            }
        }
        for sub in subdirs.into_iter().rev() {
            stack.push((sub, depth + 1));
        }
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}
