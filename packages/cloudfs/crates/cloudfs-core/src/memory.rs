//! Deterministic in-memory [`FsStore`] implementation for offline and invariant testing.

use crate::error::{CloudFsError, CloudFsResult};
use crate::path::{VolumePath, matches_glob};
use crate::store::{
    ByteStream, FileContent, FileEntry, FileKind, FileStat, FindQuery, FsStore, SearchHit,
    SearchQuery, StoreCapabilities, WriteOptions, WriteResult, sha256_hex,
};
use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use futures_util::{TryStreamExt, stream};
use parking_lot::RwLock;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone)]
struct StoredFile {
    bytes: Bytes,
    revision: i64,
    updated_at_ms: i64,
    sha256: String,
    tags: BTreeMap<String, String>,
    description: Option<String>,
}

#[derive(Debug, Default)]
struct InnerState {
    files: BTreeMap<VolumePath, StoredFile>,
    dirs: BTreeSet<VolumePath>,
    clock_tick: i64,
}

impl InnerState {
    fn next_ts(&mut self) -> i64 {
        self.clock_tick += 1;
        self.clock_tick
    }

    fn ensure_parents(&mut self, path: &VolumePath) {
        let mut cursor = path.parent();
        while let Some(parent) = cursor {
            if parent.is_root() {
                break;
            }
            self.dirs.insert(parent.clone());
            cursor = parent.parent();
        }
    }

    fn has_dir(&self, path: &VolumePath) -> bool {
        path.is_root() || self.dirs.contains(path)
    }

    fn check_cas(&self, path: &VolumePath, expected_revision: Option<i64>) -> CloudFsResult<i64> {
        let existing_rev = self.files.get(path).map(|f| f.revision);
        match expected_revision {
            None => Ok(existing_rev.unwrap_or(0) + 1),
            Some(0) => {
                if let Some(actual) = existing_rev {
                    return Err(CloudFsError::RevisionConflict {
                        path: path.to_string(),
                        expected: Some(0),
                        actual: Some(actual),
                        message: "file already exists".to_owned(),
                    });
                }
                Ok(1)
            }
            Some(expected) if expected > 0 => match existing_rev {
                Some(actual) if actual == expected => Ok(actual + 1),
                actual => Err(CloudFsError::RevisionConflict {
                    path: path.to_string(),
                    expected: Some(expected),
                    actual,
                    message: "expected revision does not match current revision".to_owned(),
                }),
            },
            Some(other) => Err(CloudFsError::InvalidArgument {
                reason: format!("expected_revision must be >= 0, got {other}"),
            }),
        }
    }
}

/// Thread-safe, deterministic in-memory [`FsStore`] honoring CAS revisions, tags, and search/find.
#[derive(Debug, Default)]
pub struct InMemoryFsStore {
    state: RwLock<InnerState>,
}

impl InMemoryFsStore {
    /// Creates an empty in-memory volume.
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl FsStore for InMemoryFsStore {
    fn capabilities(&self) -> StoreCapabilities {
        StoreCapabilities {
            semantic_search: false,
            structured_find: true,
            batch_ops: false,
            cas_revisions: true,
            tags_and_descriptions: true,
            streaming_uploads: true,
        }
    }

    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        let state = self.state.read();
        if let Some(file) = state.files.get(path) {
            return Ok(FileStat {
                path: path.clone(),
                kind: FileKind::File,
                size_bytes: file.bytes.len() as u64,
                revision: Some(file.revision),
                updated_at_ms: Some(file.updated_at_ms),
                sha256: Some(file.sha256.clone()),
                tags: file.tags.clone(),
                description: file.description.clone(),
            });
        }
        if state.has_dir(path) {
            return Ok(FileStat {
                path: path.clone(),
                kind: FileKind::Directory,
                size_bytes: 0,
                revision: None,
                updated_at_ms: None,
                sha256: None,
                tags: BTreeMap::new(),
                description: None,
            });
        }
        Err(CloudFsError::NotFound {
            path: path.to_string(),
        })
    }

    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        let state = self.state.read();
        if !state.has_dir(prefix) {
            return Err(CloudFsError::NotFound {
                path: prefix.to_string(),
            });
        }
        let mut entries: BTreeMap<VolumePath, FileEntry> = BTreeMap::new();

        for dir in &state.dirs {
            if let Some(rel) = dir.strip_prefix(prefix)
                && !rel.is_root()
                && let Some(first) = rel.segments().next()
            {
                let child = prefix.join_segment(first)?;
                entries.entry(child.clone()).or_insert(FileEntry {
                    path: child,
                    kind: FileKind::Directory,
                    size_bytes: 0,
                    revision: None,
                    updated_at_ms: None,
                });
            }
        }

        for (file_path, file) in &state.files {
            if let Some(rel) = file_path.strip_prefix(prefix)
                && !rel.is_root()
            {
                let mut segs = rel.segments();
                if let Some(first) = segs.next() {
                    let child = prefix.join_segment(first)?;
                    if segs.next().is_none() {
                        entries.insert(
                            child.clone(),
                            FileEntry {
                                path: child,
                                kind: FileKind::File,
                                size_bytes: file.bytes.len() as u64,
                                revision: Some(file.revision),
                                updated_at_ms: Some(file.updated_at_ms),
                            },
                        );
                    } else {
                        entries.entry(child.clone()).or_insert(FileEntry {
                            path: child,
                            kind: FileKind::Directory,
                            size_bytes: 0,
                            revision: None,
                            updated_at_ms: None,
                        });
                    }
                }
            }
        }

        Ok(entries.into_values().collect())
    }

    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        let state = self.state.read();
        let Some(file) = state.files.get(path) else {
            return Err(CloudFsError::NotFound {
                path: path.to_string(),
            });
        };
        Ok(FileContent {
            stat: FileStat {
                path: path.clone(),
                kind: FileKind::File,
                size_bytes: file.bytes.len() as u64,
                revision: Some(file.revision),
                updated_at_ms: Some(file.updated_at_ms),
                sha256: Some(file.sha256.clone()),
                tags: file.tags.clone(),
                description: file.description.clone(),
            },
            bytes: file.bytes.clone(),
        })
    }

    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        let content = self.read(path).await?;
        Ok(Box::pin(stream::once(async move { Ok(content.bytes) })))
    }

    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        if path.is_root() {
            return Err(CloudFsError::InvalidPath {
                path: String::new(),
                reason: "cannot write file at volume root".to_owned(),
            });
        }
        let mut state = self.state.write();
        if state.dirs.contains(path) {
            return Err(CloudFsError::AlreadyExists {
                path: path.to_string(),
            });
        }
        let revision = state.check_cas(path, opts.expected_revision)?;
        let ts = state.next_ts();
        let sha = sha256_hex(&data);
        let size_bytes = data.len() as u64;
        state.ensure_parents(path);
        state.files.insert(
            path.clone(),
            StoredFile {
                bytes: data,
                revision,
                updated_at_ms: ts,
                sha256: sha.clone(),
                tags: opts.tags,
                description: opts.description,
            },
        );
        Ok(WriteResult {
            path: path.clone(),
            size_bytes,
            revision,
            updated_at_ms: Some(ts),
            sha256: Some(sha),
        })
    }

    async fn write_stream(
        &self,
        path: &VolumePath,
        mut stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let mut buf = BytesMut::with_capacity(size_bytes.min(1024 * 1024) as usize);
        while let Some(chunk) = stream.try_next().await? {
            buf.extend_from_slice(&chunk);
        }
        if buf.len() as u64 != size_bytes {
            return Err(CloudFsError::InvalidArgument {
                reason: format!(
                    "stream size mismatch on `{path}`: expected {size_bytes}, received {}",
                    buf.len()
                ),
            });
        }
        self.write(path, buf.freeze(), opts).await
    }

    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        if path.is_root() {
            return Ok(());
        }
        let mut state = self.state.write();
        if state.files.contains_key(path) {
            return Err(CloudFsError::AlreadyExists {
                path: path.to_string(),
            });
        }
        state.ensure_parents(path);
        state.dirs.insert(path.clone());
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
        let mut state = self.state.write();
        if !overwrite && (state.files.contains_key(to) || state.dirs.contains(to)) {
            return Err(CloudFsError::AlreadyExists {
                path: to.to_string(),
            });
        }
        if let Some(mut file) = state.files.remove(from) {
            file.revision += 1;
            file.updated_at_ms = state.next_ts();
            state.ensure_parents(to);
            state.files.insert(to.clone(), file);
            return Ok(());
        }
        if state.dirs.remove(from) {
            state.ensure_parents(to);
            state.dirs.insert(to.clone());
            let moved_files: Vec<(VolumePath, StoredFile)> = state
                .files
                .keys()
                .filter_map(|p| {
                    p.strip_prefix(from)
                        .filter(|rel| !rel.is_root())
                        .map(|rel| (p.clone(), rel))
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|(old_p, rel)| {
                    let new_p = to.join(&rel).ok()?;
                    state.files.remove(&old_p).map(|f| (new_p, f))
                })
                .collect();
            for (new_p, f) in moved_files {
                state.ensure_parents(&new_p);
                state.files.insert(new_p, f);
            }
            let moved_dirs: Vec<VolumePath> = state
                .dirs
                .iter()
                .filter_map(|d| {
                    d.strip_prefix(from)
                        .filter(|rel| !rel.is_root())
                        .map(|rel| (d.clone(), rel))
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|(old_d, rel)| {
                    state.dirs.remove(&old_d);
                    to.join(&rel).ok()
                })
                .collect();
            for new_d in moved_dirs {
                state.dirs.insert(new_d);
            }
            return Ok(());
        }
        Err(CloudFsError::NotFound {
            path: from.to_string(),
        })
    }

    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        let mut state = self.state.write();
        let Some(mut copied) = state.files.get(from).cloned() else {
            return Err(CloudFsError::NotFound {
                path: from.to_string(),
            });
        };
        let next_rev = state.files.get(to).map(|f| f.revision).unwrap_or(0) + 1;
        copied.revision = next_rev;
        copied.updated_at_ms = state.next_ts();
        state.ensure_parents(to);
        state.files.insert(to.clone(), copied);
        Ok(())
    }

    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<i64>,
    ) -> CloudFsResult<bool> {
        let mut state = self.state.write();
        if let Some(existing) = state.files.get(path) {
            if let Some(expected) = expected_revision
                && existing.revision != expected
            {
                return Err(CloudFsError::RevisionConflict {
                    path: path.to_string(),
                    expected: Some(expected),
                    actual: Some(existing.revision),
                    message: "expected revision does not match current revision".to_owned(),
                });
            }
            state.files.remove(path);
            return Ok(true);
        }
        if state.dirs.contains(path) {
            let has_children = state
                .files
                .keys()
                .chain(state.dirs.iter())
                .any(|p| p != path && p.strip_prefix(path).is_some());
            if has_children {
                return Err(CloudFsError::AlreadyExists {
                    path: format!("{path} (directory is not empty)"),
                });
            }
            state.dirs.remove(path);
            return Ok(true);
        }
        if let Some(expected) = expected_revision {
            return Err(CloudFsError::RevisionConflict {
                path: path.to_string(),
                expected: Some(expected),
                actual: None,
                message: "target file does not exist".to_owned(),
            });
        }
        Ok(false)
    }

    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        let mut state = self.state.write();
        if path.is_root() {
            state.files.clear();
            state.dirs.clear();
            return Ok(());
        }
        state.files.retain(|p, _| p.strip_prefix(path).is_none());
        state.dirs.retain(|d| d.strip_prefix(path).is_none());
        Ok(())
    }

    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        let needle = query.query.to_lowercase();
        let state = self.state.read();
        let mut hits = Vec::new();
        for (path, file) in &state.files {
            if path.strip_prefix(&query.prefix).is_none() {
                continue;
            }
            let Ok(text) = std::str::from_utf8(&file.bytes) else {
                continue;
            };
            if let Some(line) = text.lines().find(|l| l.to_lowercase().contains(&needle)) {
                hits.push(SearchHit {
                    path: path.clone(),
                    score: Some(1.0),
                    size_bytes: Some(file.bytes.len() as u64),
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
        let state = self.state.read();
        let mut results = Vec::new();
        for (path, file) in &state.files {
            if path.strip_prefix(&query.prefix).is_none() {
                continue;
            }
            if let Some(ref glob) = query.name_glob
                && !matches_glob(path, glob)
            {
                continue;
            }
            if let Some((ref k, ref v)) = query.tag
                && file.tags.get(k) != Some(v)
            {
                continue;
            }
            let size = file.bytes.len() as u64;
            if let Some(min) = query.min_size_bytes
                && size < min
            {
                continue;
            }
            if let Some(max) = query.max_size_bytes
                && size > max
            {
                continue;
            }
            results.push(FileEntry {
                path: path.clone(),
                kind: FileKind::File,
                size_bytes: size,
                revision: Some(file.revision),
                updated_at_ms: Some(file.updated_at_ms),
            });
        }
        Ok(results)
    }
}
