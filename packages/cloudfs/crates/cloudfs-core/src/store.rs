//! Data-plane filesystem trait (`FsStore`), CAS revision types, and shared stream/walk helpers.

use crate::error::{CloudFsError, CloudFsResult};
use crate::path::VolumePath;
use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use futures_core::Stream;
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU64;
use std::pin::Pin;

/// Asynchronous stream of byte chunks returned by streaming reads and accepted by streaming writes.
pub type ByteStream = Pin<Box<dyn Stream<Item = CloudFsResult<Bytes>> + Send>>;

/// Monotonic positive file revision (`>= 1`).
///
/// Using [`NonZeroU64`] prevents callers or backends from confusing "missing/create-only"
/// (`0`) with a real persisted file revision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Revision(NonZeroU64);

impl Revision {
    /// Revision `1`, assigned to newly created files.
    pub const INITIAL: Self = Self(NonZeroU64::MIN);

    /// Wraps a positive `u64`, returning `None` for `0`.
    pub const fn new(value: u64) -> Option<Self> {
        match NonZeroU64::new(value) {
            Some(nz) => Some(Self(nz)),
            None => None,
        }
    }

    /// Parses a positive signed wire revision (`>= 1`), rejecting `<= 0`.
    pub fn from_i64(value: i64) -> Option<Self> {
        u64::try_from(value).ok().and_then(Self::new)
    }

    /// Returns the underlying positive revision value.
    pub const fn get(self) -> u64 {
        self.0.get()
    }

    /// Returns the revision as a signed `i64` for wire headers / error payloads.
    pub fn as_i64(self) -> i64 {
        i64::try_from(self.0.get()).unwrap_or(i64::MAX)
    }

    /// Returns the next monotonic revision (`self + 1`).
    pub fn next(self) -> Self {
        Self(self.0.saturating_add(1))
    }
}

impl fmt::Display for Revision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// Compare-and-swap write precondition eliminating magic `0` / negative integer meanings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub enum WriteCondition {
    /// Overwrite or create unconditionally.
    #[default]
    Unconditional,
    /// Create only; fail with [`CloudFsError::RevisionConflict`] if the file already exists.
    CreateOnly,
    /// Update only if the persisted file revision equals the given [`Revision`].
    IfRevision(Revision),
    /// Match an opaque entity tag exactly as returned by the store.
    IfEtag(String),
}

impl WriteCondition {
    /// Evaluates this precondition against `current` and returns the next revision on success.
    pub fn evaluate(
        &self,
        path: &VolumePath,
        current: Option<Revision>,
    ) -> CloudFsResult<Revision> {
        match (self, current) {
            (Self::IfEtag(_), _) => Err(Self::unsupported_etag()),
            (Self::Unconditional, None) => Ok(Revision::INITIAL),
            (Self::Unconditional, Some(cur)) => Ok(cur.next()),
            (Self::CreateOnly, None) => Ok(Revision::INITIAL),
            (Self::CreateOnly, Some(actual)) => Err(CloudFsError::RevisionConflict {
                path: path.to_string(),
                expected: Some(0),
                actual: Some(actual.as_i64()),
                message: "file already exists".to_owned(),
            }),
            (Self::IfRevision(expected), Some(actual)) if actual == *expected => Ok(actual.next()),
            (Self::IfRevision(expected), actual) => Err(CloudFsError::RevisionConflict {
                path: path.to_string(),
                expected: Some(expected.as_i64()),
                actual: actual.map(Revision::as_i64),
                message: "expected revision does not match current revision".to_owned(),
            }),
        }
    }

    /// Encodes a Drive9 precondition without silently dropping an unsupported ETag.
    pub fn to_wire_expected_revision(&self) -> CloudFsResult<Option<i64>> {
        match self {
            Self::Unconditional => Ok(None),
            Self::CreateOnly => Ok(Some(0)),
            Self::IfRevision(rev) => Ok(Some(rev.as_i64())),
            Self::IfEtag(_) => Err(Self::unsupported_etag()),
        }
    }

    fn unsupported_etag() -> CloudFsError {
        CloudFsError::Unsupported {
            operation: "IfEtag".into(),
            reason: "this store uses numeric revisions".into(),
        }
    }
}

/// Rejects the empty volume root path for operations that strictly target a file or child entry.
pub fn ensure_non_root(path: &VolumePath, operation: &str) -> CloudFsResult<()> {
    if path.is_root() {
        return Err(CloudFsError::InvalidPath {
            path: String::new(),
            reason: format!("cannot {operation} at volume root"),
        });
    }
    Ok(())
}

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
    pub revision: Option<Revision>,
    /// Opaque entity tag for [`WriteCondition::IfEtag`], including any quotes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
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
    pub revision: Option<Revision>,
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
    /// Optimistic compare-and-swap precondition.
    pub condition: WriteCondition,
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

    /// Create-only write (fails if the target path already exists).
    pub fn create_only() -> Self {
        Self {
            condition: WriteCondition::CreateOnly,
            ..Self::default()
        }
    }

    /// Optimistic compare-and-swap write requiring `revision`.
    pub fn if_revision(revision: Revision) -> Self {
        Self {
            condition: WriteCondition::IfRevision(revision),
            ..Self::default()
        }
    }

    /// Conditional write requiring the supplied entity tag.
    pub fn if_etag(etag: impl Into<String>) -> Self {
        Self {
            condition: WriteCondition::IfEtag(etag.into()),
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
    /// Server- or store-assigned revision (`None` when the backend omits revision on write).
    pub revision: Option<Revision>,
    /// Opaque entity tag for [`WriteCondition::IfEtag`], including any quotes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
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

/// Uniform data-plane contract implemented by both pure local and TiDB FS backends.
///
/// Every path passed to an `FsStore` is relative to that store's root (local
/// `root_dir` or TiDB FS `root_prefix`). Implementations must enforce strict
/// root containment and never access paths outside their root.
#[async_trait]
pub trait FsStore: Send + Sync {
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
        expected_revision: Option<Revision>,
    ) -> CloudFsResult<bool>;

    /// Recursively removes a file or directory subtree.
    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()>;

    /// Searches file contents under `query.prefix`.
    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>>;

    /// Finds files structurally by name glob, tag, or size bounds.
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>>;
}

/// Collects a sized [`ByteStream`] into [`Bytes`], aborting immediately if the stream
/// yields more than `expected_size` bytes so misbehaving streams cannot exhaust memory.
pub async fn collect_sized_stream(
    mut stream: ByteStream,
    expected_size: u64,
    path: &VolumePath,
) -> CloudFsResult<Bytes> {
    let cap = usize::try_from(expected_size.min(1024 * 1024)).unwrap_or(1024 * 1024);
    let mut buf = BytesMut::with_capacity(cap);
    while let Some(chunk) = stream.try_next().await? {
        let next_len = (buf.len() as u64).saturating_add(chunk.len() as u64);
        if next_len > expected_size {
            return Err(CloudFsError::InvalidArgument {
                reason: format!(
                    "stream size exceeded declared {expected_size} bytes on `{path}` (received at least {next_len})"
                ),
            });
        }
        buf.extend_from_slice(&chunk);
    }
    if buf.len() as u64 != expected_size {
        return Err(CloudFsError::InvalidArgument {
            reason: format!(
                "stream size mismatch on `{path}`: expected {expected_size}, received {}",
                buf.len()
            ),
        });
    }
    Ok(buf.freeze())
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
