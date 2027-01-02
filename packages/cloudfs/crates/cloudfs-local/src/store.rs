//! Local filesystem implementation of [`FsStore`] with strict symlink containment and CAS.

use crate::revisions::{
    RevisionLedger, RevisionRecord, write_atomic_file, write_stream_atomic_file,
};
use async_trait::async_trait;
use bytes::Bytes;
use cloudfs_core::{
    ByteStream, CloudFsError, CloudFsResult, FileContent, FileEntry, FileKind, FileStat, FindQuery,
    FsStore, Revision, SearchHit, SearchQuery, VolumePath, WriteCondition, WriteOptions,
    WriteResult, ensure_non_root, matches_glob, sha256_hex, walk_files,
};
use futures_util::stream;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::sync::Mutex;

const TEMP_FILE_PREFIX: &str = ".cloudfs-tmp-";
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Configuration for [`LocalFsStore`].
#[derive(Debug, Clone)]
pub struct LocalFsStoreConfig {
    /// Host directory acting as the root of this volume.
    pub root_dir: PathBuf,
    /// Optional sidecar JSON file for durable CAS revision & tag metadata.
    ///
    /// Keeping this outside `root_dir` avoids leaving untracked metadata files in
    /// user project directories.
    pub revision_state_path: Option<PathBuf>,
}

impl LocalFsStoreConfig {
    /// Creates a configuration pointing at `root_dir` with in-memory revision tracking.
    pub fn new(root_dir: impl Into<PathBuf>) -> Self {
        Self {
            root_dir: root_dir.into(),
            revision_state_path: None,
        }
    }

    /// Configures a sidecar path for persisting CAS revisions and file metadata across restarts.
    pub fn with_revision_state_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.revision_state_path = Some(path.into());
        self
    }
}

/// Pure local-directory [`FsStore`] enforcing root containment, symlink rejection, and
/// single-holder CAS serialization (assuming one owning daemon instance per local volume).
#[derive(Debug)]
pub struct LocalFsStore {
    root_dir: PathBuf,
    ledger: Mutex<RevisionLedger>,
}

impl LocalFsStore {
    /// Opens a local store rooted at `config.root_dir`.
    ///
    /// Fails closed if `root_dir` is empty or is itself a symbolic link.
    pub fn open(config: LocalFsStoreConfig) -> CloudFsResult<Self> {
        if config.root_dir.as_os_str().is_empty() {
            return Err(CloudFsError::InvalidTarget {
                reason: "local root_dir must not be empty".to_owned(),
            });
        }
        if let Ok(meta) = std::fs::symlink_metadata(&config.root_dir)
            && meta.file_type().is_symlink()
        {
            return Err(CloudFsError::InvalidPath {
                path: config.root_dir.display().to_string(),
                reason: "volume root directory must not be a symbolic link".to_owned(),
            });
        }
        let ledger = RevisionLedger::load(config.revision_state_path)?;
        Ok(Self {
            root_dir: config.root_dir,
            ledger: Mutex::new(ledger),
        })
    }

    /// Returns the configured host root directory.
    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Resolves `path` beneath `self.root_dir`, rejecting any symlink along every segment.
    async fn resolve_contained(&self, path: &VolumePath) -> CloudFsResult<PathBuf> {
        if let Ok(root_meta) = tokio::fs::symlink_metadata(&self.root_dir).await
            && root_meta.file_type().is_symlink()
        {
            return Err(CloudFsError::InvalidPath {
                path: self.root_dir.display().to_string(),
                reason: "volume root directory must not be a symbolic link".to_owned(),
            });
        }

        let mut current = self.root_dir.clone();
        for segment in path.segments() {
            if segment.starts_with(TEMP_FILE_PREFIX) {
                return Err(CloudFsError::InvalidPath {
                    path: path.to_string(),
                    reason: "reserved internal scratch filename".to_owned(),
                });
            }
            current.push(segment);
            match tokio::fs::symlink_metadata(&current).await {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(CloudFsError::InvalidPath {
                            path: path.to_string(),
                            reason: "symbolic links are not permitted inside a CloudFS volume"
                                .to_owned(),
                        });
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    // Remaining segments do not exist yet; continue appending so callers
                    // get the exact target path for creation or NotFound handling.
                }
                Err(source) => {
                    return Err(CloudFsError::Io {
                        context: format!("inspect path {}", current.display()),
                        source,
                    });
                }
            }
        }
        Ok(current)
    }

    /// Ensures all parent directories of `path` exist without crossing any symlink.
    async fn ensure_parent_dirs(&self, path: &VolumePath) -> CloudFsResult<()> {
        tokio::fs::create_dir_all(&self.root_dir)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("create root dir {}", self.root_dir.display()),
                source,
            })?;
        let Some(parent) = path.parent() else {
            return Ok(());
        };
        let mut current = self.root_dir.clone();
        for segment in parent.segments() {
            current.push(segment);
            match tokio::fs::symlink_metadata(&current).await {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(CloudFsError::InvalidPath {
                            path: path.to_string(),
                            reason: "ancestor directory is a symbolic link".to_owned(),
                        });
                    }
                    if !meta.is_dir() {
                        return Err(CloudFsError::AlreadyExists {
                            path: current.display().to_string(),
                        });
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    tokio::fs::create_dir(&current)
                        .await
                        .map_err(|source| CloudFsError::Io {
                            context: format!("create directory {}", current.display()),
                            source,
                        })?;
                }
                Err(source) => {
                    return Err(CloudFsError::Io {
                        context: format!("inspect directory {}", current.display()),
                        source,
                    });
                }
            }
        }
        Ok(())
    }

    async fn ensure_regular_file_meta(
        path: &VolumePath,
        abs_path: &Path,
    ) -> CloudFsResult<std::fs::Metadata> {
        let meta = tokio::fs::symlink_metadata(abs_path)
            .await
            .map_err(|err| map_not_found_or_io(path, err))?;
        if meta.file_type().is_symlink() {
            return Err(CloudFsError::InvalidPath {
                path: path.to_string(),
                reason: "symbolic links are not permitted".to_owned(),
            });
        }
        if meta.is_dir() {
            return Err(CloudFsError::InvalidPath {
                path: path.to_string(),
                reason: "expected regular file, found directory".to_owned(),
            });
        }
        Ok(meta)
    }

    async fn hash_disk_file_streaming(
        path: &VolumePath,
        abs_path: &Path,
    ) -> CloudFsResult<(String, i64)> {
        use sha2::{Digest, Sha256};

        let meta = Self::ensure_regular_file_meta(path, abs_path).await?;
        let mut file = tokio::fs::File::open(abs_path)
            .await
            .map_err(|err| map_not_found_or_io(path, err))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
        loop {
            let n = file
                .read(&mut buf)
                .await
                .map_err(|err| map_not_found_or_io(path, err))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok((
            hex::encode(hasher.finalize()),
            system_time_to_ms(meta.modified().ok()),
        ))
    }

    async fn read_disk_file_and_hash(
        path: &VolumePath,
        abs_path: &Path,
    ) -> CloudFsResult<(Bytes, String, i64)> {
        let meta = Self::ensure_regular_file_meta(path, abs_path).await?;
        let raw = tokio::fs::read(abs_path)
            .await
            .map_err(|err| map_not_found_or_io(path, err))?;
        let sha = sha256_hex(&raw);
        Ok((
            Bytes::from(raw),
            sha,
            system_time_to_ms(meta.modified().ok()),
        ))
    }

    async fn evaluate_write_precondition(
        ledger: &RevisionLedger,
        path: &VolumePath,
        abs: &Path,
        condition: &WriteCondition,
    ) -> CloudFsResult<Revision> {
        let current_rev = match tokio::fs::symlink_metadata(abs).await {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(CloudFsError::InvalidPath {
                        path: path.to_string(),
                        reason: "symbolic links are not permitted".to_owned(),
                    });
                }
                if meta.is_dir() {
                    return Err(CloudFsError::AlreadyExists {
                        path: path.to_string(),
                    });
                }
                let rev = if matches!(condition, WriteCondition::IfRevision(_)) {
                    let (existing_sha, mtime_ms) =
                        Self::hash_disk_file_streaming(path, abs).await?;
                    ledger
                        .effective_record(path, &existing_sha, mtime_ms)
                        .revision
                } else {
                    ledger.get(path).map_or(Revision::INITIAL, |r| r.revision)
                };
                Some(rev)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(source) => {
                return Err(CloudFsError::Io {
                    context: format!("stat `{path}` before write"),
                    source,
                });
            }
        };
        condition.evaluate(path, current_rev)
    }

    async fn commit_write(
        ledger: &mut RevisionLedger,
        path: &VolumePath,
        next_revision: Revision,
        size_bytes: u64,
        sha: String,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let now_ms = system_time_to_ms(Some(SystemTime::now()));
        ledger.upsert(
            path,
            RevisionRecord {
                revision: next_revision,
                sha256: sha.clone(),
                updated_at_ms: now_ms,
                tags: opts.tags,
                description: opts.description,
            },
        );
        ledger.persist().await?;
        Ok(WriteResult {
            path: path.clone(),
            size_bytes,
            revision: Some(next_revision),
            etag: None,
            updated_at_ms: Some(now_ms),
            sha256: Some(sha),
        })
    }
}

#[async_trait]
impl FsStore for LocalFsStore {
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        let abs = self.resolve_contained(path).await?;
        let meta = tokio::fs::symlink_metadata(&abs)
            .await
            .map_err(|err| map_not_found_or_io(path, err))?;
        if meta.file_type().is_symlink() {
            return Err(CloudFsError::InvalidPath {
                path: path.to_string(),
                reason: "symbolic links are not permitted".to_owned(),
            });
        }
        let mtime_ms = system_time_to_ms(meta.modified().ok());
        if meta.is_dir() {
            return Ok(FileStat {
                path: path.clone(),
                kind: FileKind::Directory,
                size_bytes: 0,
                revision: None,
                etag: None,
                updated_at_ms: Some(mtime_ms),
                sha256: None,
                tags: BTreeMap::new(),
                description: None,
            });
        }

        let ledger = self.ledger.lock().await;
        let rec = ledger.get(path);
        Ok(FileStat {
            path: path.clone(),
            kind: FileKind::File,
            size_bytes: meta.len(),
            revision: Some(rec.map_or(Revision::INITIAL, |r| r.revision)),
            etag: None,
            updated_at_ms: Some(rec.map_or(mtime_ms, |r| r.updated_at_ms)),
            // `stat()` does not read file bytes from disk, so leave `sha256` unset rather than
            // returning a potentially stale ledger digest.
            sha256: None,
            tags: rec.map(|r| r.tags.clone()).unwrap_or_default(),
            description: rec.and_then(|r| r.description.clone()),
        })
    }

    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        let abs = self.resolve_contained(prefix).await?;
        let mut rd = tokio::fs::read_dir(&abs)
            .await
            .map_err(|err| map_not_found_or_io(prefix, err))?;

        let mut raw_entries = Vec::new();
        while let Some(entry) = rd.next_entry().await.map_err(|source| CloudFsError::Io {
            context: format!("read directory {}", abs.display()),
            source,
        })? {
            let file_name = entry.file_name();
            let name_str = file_name
                .to_str()
                .ok_or_else(|| CloudFsError::InvalidPath {
                    path: entry.path().display().to_string(),
                    reason: "directory entry filename is not valid UTF-8".to_owned(),
                })?;
            if name_str.starts_with(TEMP_FILE_PREFIX) {
                continue;
            }
            let meta = tokio::fs::symlink_metadata(entry.path())
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("inspect entry {}", entry.path().display()),
                    source,
                })?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let child_path = prefix.join_segment(name_str)?;
            let kind = if meta.is_dir() {
                FileKind::Directory
            } else if meta.is_file() {
                FileKind::File
            } else {
                continue;
            };
            raw_entries.push((
                child_path,
                kind,
                if kind == FileKind::File {
                    meta.len()
                } else {
                    0
                },
                system_time_to_ms(meta.modified().ok()),
            ));
        }

        let ledger = self.ledger.lock().await;
        let mut entries: Vec<FileEntry> = raw_entries
            .into_iter()
            .map(|(path, kind, size_bytes, mtime_ms)| {
                let revision = (kind == FileKind::File)
                    .then(|| ledger.get(&path).map(|r| r.revision))
                    .flatten();
                FileEntry {
                    path,
                    kind,
                    size_bytes,
                    revision,
                    updated_at_ms: Some(mtime_ms),
                }
            })
            .collect();
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        let abs = self.resolve_contained(path).await?;
        let (bytes, sha, mtime_ms) = Self::read_disk_file_and_hash(path, &abs).await?;
        let ledger = self.ledger.lock().await;
        let rec = ledger.effective_record(path, &sha, mtime_ms);
        Ok(FileContent {
            stat: FileStat {
                path: path.clone(),
                kind: FileKind::File,
                size_bytes: bytes.len() as u64,
                revision: Some(rec.revision),
                etag: None,
                updated_at_ms: Some(rec.updated_at_ms),
                sha256: Some(rec.sha256),
                tags: rec.tags,
                description: rec.description,
            },
            bytes,
        })
    }

    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        let abs = self.resolve_contained(path).await?;
        let _ = Self::ensure_regular_file_meta(path, &abs).await?;
        let file = tokio::fs::File::open(&abs)
            .await
            .map_err(|err| map_not_found_or_io(path, err))?;
        let path_label = path.to_string();
        let s = stream::try_unfold((file, path_label), |(mut file, label)| async move {
            let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
            let n = file
                .read(&mut buf)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("stream read `{label}`"),
                    source,
                })?;
            if n == 0 {
                return Ok(None);
            }
            buf.truncate(n);
            Ok(Some((Bytes::from(buf), (file, label))))
        });
        Ok(Box::pin(s))
    }

    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        ensure_non_root(path, "write file")?;
        let mut ledger = self.ledger.lock().await;
        let abs = self.resolve_contained(path).await?;
        let next_revision =
            Self::evaluate_write_precondition(&ledger, path, &abs, &opts.condition).await?;
        self.ensure_parent_dirs(path).await?;
        write_atomic_file(&abs, &data).await?;
        let sha = sha256_hex(&data);
        Self::commit_write(
            &mut ledger,
            path,
            next_revision,
            data.len() as u64,
            sha,
            opts,
        )
        .await
    }

    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        ensure_non_root(path, "write file")?;
        let mut ledger = self.ledger.lock().await;
        let abs = self.resolve_contained(path).await?;
        let next_revision =
            Self::evaluate_write_precondition(&ledger, path, &abs, &opts.condition).await?;
        self.ensure_parent_dirs(path).await?;
        let sha = write_stream_atomic_file(&abs, stream, size_bytes, path.as_str()).await?;
        Self::commit_write(&mut ledger, path, next_revision, size_bytes, sha, opts).await
    }

    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        let _guard = self.ledger.lock().await;
        if path.is_root() {
            tokio::fs::create_dir_all(&self.root_dir)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create root dir {}", self.root_dir.display()),
                    source,
                })?;
            return Ok(());
        }
        let abs = self.resolve_contained(path).await?;
        if let Ok(meta) = tokio::fs::symlink_metadata(&abs).await {
            if meta.file_type().is_symlink() {
                return Err(CloudFsError::InvalidPath {
                    path: path.to_string(),
                    reason: "symbolic links are not permitted".to_owned(),
                });
            }
            if meta.is_dir() {
                return Ok(());
            }
            return Err(CloudFsError::AlreadyExists {
                path: path.to_string(),
            });
        }
        self.ensure_parent_dirs(path).await?;
        tokio::fs::create_dir(&abs)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("create directory `{path}`"),
                source,
            })?;
        Ok(())
    }

    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()> {
        if from.is_root() || to.is_root() {
            return Err(CloudFsError::InvalidPath {
                path: String::new(),
                reason: "cannot rename volume root".to_owned(),
            });
        }
        let mut ledger = self.ledger.lock().await;
        let abs_from = self.resolve_contained(from).await?;
        let abs_to = self.resolve_contained(to).await?;

        if tokio::fs::symlink_metadata(&abs_from).await.is_err() {
            return Err(CloudFsError::NotFound {
                path: from.to_string(),
            });
        }
        if !overwrite && tokio::fs::symlink_metadata(&abs_to).await.is_ok() {
            return Err(CloudFsError::AlreadyExists {
                path: to.to_string(),
            });
        }

        self.ensure_parent_dirs(to).await?;
        tokio::fs::rename(&abs_from, &abs_to)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("rename `{from}` -> `{to}`"),
                source,
            })?;
        ledger.rename(from, to);
        ledger.persist().await?;
        Ok(())
    }

    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        let content = self.read(from).await?;
        let opts = WriteOptions {
            condition: WriteCondition::Unconditional,
            tags: content.stat.tags,
            description: content.stat.description,
        };
        let _ = self.write(to, content.bytes, opts).await?;
        Ok(())
    }

    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<Revision>,
    ) -> CloudFsResult<bool> {
        ensure_non_root(path, "delete")?;
        let mut ledger = self.ledger.lock().await;
        let abs = self.resolve_contained(path).await?;
        let meta = match tokio::fs::symlink_metadata(&abs).await {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Some(expected) = expected_revision {
                    return Err(CloudFsError::RevisionConflict {
                        path: path.to_string(),
                        expected: Some(expected.as_i64()),
                        actual: None,
                        message: "target file does not exist".to_owned(),
                    });
                }
                return Ok(false);
            }
            Err(source) => {
                return Err(CloudFsError::Io {
                    context: format!("stat `{path}` before delete"),
                    source,
                });
            }
        };

        if meta.file_type().is_symlink() {
            return Err(CloudFsError::InvalidPath {
                path: path.to_string(),
                reason: "symbolic links are not permitted".to_owned(),
            });
        }

        if meta.is_dir() {
            if expected_revision.is_some() {
                return Err(CloudFsError::InvalidArgument {
                    reason: "expected_revision is only valid when deleting files".to_owned(),
                });
            }
            tokio::fs::remove_dir(&abs).await.map_err(|source| {
                if source.kind() == std::io::ErrorKind::DirectoryNotEmpty {
                    CloudFsError::AlreadyExists {
                        path: format!("{path} (directory is not empty)"),
                    }
                } else {
                    CloudFsError::Io {
                        context: format!("remove directory `{path}`"),
                        source,
                    }
                }
            })?;
            return Ok(true);
        }

        if let Some(expected) = expected_revision {
            let (sha, mtime_ms) = Self::hash_disk_file_streaming(path, &abs).await?;
            let actual = ledger.effective_record(path, &sha, mtime_ms).revision;
            if actual != expected {
                return Err(CloudFsError::RevisionConflict {
                    path: path.to_string(),
                    expected: Some(expected.as_i64()),
                    actual: Some(actual.as_i64()),
                    message: "expected revision does not match current revision".to_owned(),
                });
            }
        }

        tokio::fs::remove_file(&abs)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("delete file `{path}`"),
                source,
            })?;
        ledger.remove(path);
        ledger.persist().await?;
        Ok(true)
    }

    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        let mut ledger = self.ledger.lock().await;
        let abs = self.resolve_contained(path).await?;
        let meta = match tokio::fs::symlink_metadata(&abs).await {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(source) => {
                return Err(CloudFsError::Io {
                    context: format!("stat `{path}` before remove_all"),
                    source,
                });
            }
        };

        if path.is_root() {
            let mut rd = tokio::fs::read_dir(&abs)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("read root dir {}", abs.display()),
                    source,
                })?;
            while let Some(entry) = rd.next_entry().await.map_err(|source| CloudFsError::Io {
                context: format!("iterate root dir {}", abs.display()),
                source,
            })? {
                let p = entry.path();
                let m =
                    tokio::fs::symlink_metadata(&p)
                        .await
                        .map_err(|source| CloudFsError::Io {
                            context: format!("stat {}", p.display()),
                            source,
                        })?;
                if m.is_dir() {
                    tokio::fs::remove_dir_all(&p).await
                } else {
                    tokio::fs::remove_file(&p).await
                }
                .map_err(|source| CloudFsError::Io {
                    context: format!("remove {}", p.display()),
                    source,
                })?;
            }
        } else if meta.is_dir() {
            tokio::fs::remove_dir_all(&abs)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("remove_dir_all `{path}`"),
                    source,
                })?;
        } else {
            tokio::fs::remove_file(&abs)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("remove_file `{path}`"),
                    source,
                })?;
        }

        ledger.remove_prefix(path);
        ledger.persist().await?;
        Ok(())
    }

    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        let needle = query.query.to_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        let files = walk_files(self, &query.prefix).await?;
        let mut hits = Vec::new();
        for entry in files {
            let Ok(content) = self.read(&entry.path).await else {
                continue;
            };
            let Ok(text) = std::str::from_utf8(&content.bytes) else {
                continue;
            };
            if let Some(line) = text.lines().find(|l| l.to_lowercase().contains(&needle)) {
                hits.push(SearchHit {
                    path: entry.path,
                    score: Some(1.0),
                    size_bytes: Some(entry.size_bytes),
                    snippet: Some(line.chars().take(200).collect()),
                });
                if let Some(limit) = query.limit
                    && hits.len() >= limit
                {
                    break;
                }
            }
        }
        Ok(hits)
    }

    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        let files = walk_files(self, &query.prefix).await?;
        let ledger = self.ledger.lock().await;
        let mut matched = Vec::new();
        for entry in files {
            if let Some(ref glob) = query.name_glob
                && !matches_glob(&entry.path, glob)
            {
                continue;
            }
            if let Some(min) = query.min_size_bytes
                && entry.size_bytes < min
            {
                continue;
            }
            if let Some(max) = query.max_size_bytes
                && entry.size_bytes > max
            {
                continue;
            }
            if let Some((ref k, ref v)) = query.tag {
                let tag_matches = ledger
                    .get(&entry.path)
                    .and_then(|rec| rec.tags.get(k))
                    .is_some_and(|val| val == v);
                if !tag_matches {
                    continue;
                }
            }
            matched.push(entry);
        }
        Ok(matched)
    }
}

fn system_time_to_ms(time: Option<SystemTime>) -> i64 {
    time.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn map_not_found_or_io(path: &VolumePath, err: std::io::Error) -> CloudFsError {
    if err.kind() == std::io::ErrorKind::NotFound {
        CloudFsError::NotFound {
            path: path.to_string(),
        }
    } else {
        CloudFsError::Io {
            context: format!("local fs op on `{path}`"),
            source: err,
        }
    }
}
