#![forbid(unsafe_code)]

//! A CloudFS volume scoped to a caller-configured Apache OpenDAL operator.

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use cloudfs_core::{
    ByteStream, CloudFsError as Error, CloudFsResult as Result, FileContent, FileEntry, FileKind,
    FileStat, FindQuery, FsStore, Revision, SearchHit, SearchQuery, VolumePath, WriteCondition,
    WriteOptions, WriteResult, collect_sized_stream, ensure_non_root, matches_glob, sha256_hex,
    walk_files,
};
use futures_util::{TryStreamExt, stream};
use opendal::{ErrorKind, Metadata, Operator};

// A single ASCII metadata value preserves arbitrary tag names, casing and Unicode.
const ATTRS: &str = "cloudfs_attrs";

/// A data-plane store with no implicit credentials, mounts or retry policy.
#[derive(Clone)]
pub struct OpenDalFsStore {
    op: Operator,
    root_prefix: VolumePath,
}

fn unsupported(operation: &str) -> Error {
    Error::Unsupported {
        operation: operation.into(),
        reason: "unsupported by this OpenDAL operator".into(),
    }
}

// OpenDAL error messages, sources and context can contain signed URLs.
fn map_error(path: &VolumePath, err: opendal::Error) -> Error {
    let path = path.to_string();
    let message = format!("OpenDAL: {:?}", err.kind());
    match err.kind() {
        ErrorKind::NotFound => Error::NotFound { path },
        ErrorKind::AlreadyExists => Error::AlreadyExists { path },
        ErrorKind::ConditionNotMatch => Error::RevisionConflict {
            path,
            expected: None,
            actual: None,
            message,
        },
        ErrorKind::PermissionDenied => Error::ScopeDenied {
            path: Some(path),
            message,
        },
        ErrorKind::IsADirectory | ErrorKind::NotADirectory | ErrorKind::IsSameFile => {
            Error::InvalidPath {
                path,
                reason: message,
            }
        }
        ErrorKind::Unsupported => unsupported("OpenDAL"),
        ErrorKind::ConfigInvalid => Error::InvalidTarget { reason: message },
        ErrorKind::RangeNotSatisfied => Error::InvalidArgument { reason: message },
        _ => Error::Unavailable { message },
    }
}

fn modified(meta: &Metadata) -> Option<i64> {
    meta.last_modified()
        .map(|t| t.into_inner().as_millisecond())
}

fn file_stat(path: &VolumePath, meta: &Metadata) -> Result<FileStat> {
    let (tags, description) = match meta.user_metadata().and_then(|m| m.get(ATTRS)) {
        Some(raw) => STANDARD
            .decode(raw)
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .ok_or_else(|| Error::Unavailable {
                message: "invalid CloudFS metadata".into(),
            })?,
        None => Default::default(),
    };
    Ok(FileStat {
        path: path.clone(),
        kind: if meta.is_dir() {
            FileKind::Directory
        } else {
            FileKind::File
        },
        size_bytes: meta.content_length(),
        revision: None,
        etag: meta.etag().map(str::to_owned),
        updated_at_ms: modified(meta),
        sha256: None,
        tags,
        description,
    })
}

impl OpenDalFsStore {
    /// All paths, including both sides of a move or copy, are relative to `root_prefix`.
    pub fn new(op: Operator, root_prefix: VolumePath) -> Self {
        Self { op, root_prefix }
    }

    async fn resolve(&self, path: &VolumePath) -> Result<VolumePath> {
        let key = self.root_prefix.join(path)?;
        // The fs service follows symlinks. Reject static links in the prefix and
        // in each relative segment, including a dangling destination link.
        let info = self.op.info();
        if info.scheme() == "fs" {
            let mut current = std::path::PathBuf::from(info.root());
            for segment in std::iter::once("").chain(key.segments()) {
                if !segment.is_empty() {
                    current.push(segment);
                }
                match tokio::fs::symlink_metadata(&current).await {
                    Ok(m) if m.is_symlink() => {
                        return Err(Error::InvalidPath {
                            path: path.to_string(),
                            reason: "symbolic links are not permitted".into(),
                        });
                    }
                    Ok(_) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => {
                        return Err(Error::AlreadyExists {
                            path: path.to_string(),
                        });
                    }
                    Err(source) => {
                        return Err(Error::Io {
                            context: format!("inspect {path}"),
                            source,
                        });
                    }
                }
            }
        }
        Ok(key)
    }

    async fn metadata(&self, path: &VolumePath) -> Result<Metadata> {
        let key = self.resolve(path).await?;
        if !path.is_root() {
            match self.op.stat(key.as_str()).await {
                Ok(meta) => return Ok(meta),
                Err(e) if e.kind() == ErrorKind::NotFound && self.op.info().capability().list() => {
                }
                Err(e) => return Err(map_error(path, e)),
            }
        }
        // A trailing slash lets OpenDAL recognize implicit object-store directories.
        self.op
            .stat(&format!("{key}/"))
            .await
            .map_err(|e| map_error(path, e))
    }

    async fn reader(&self, path: &VolumePath) -> Result<opendal::Reader> {
        ensure_non_root(path, "read")?;
        let key = self.resolve(path).await?;
        self.op
            .reader(key.as_str())
            .await
            .map_err(|e| map_error(path, e))
    }

    async fn destination(&self, path: &VolumePath) -> Result<VolumePath> {
        let key = self.resolve(path).await?;
        // Flat key spaces allow "a" and "a/b" to coexist. Such a tree cannot
        // be represented by FsStore or migrated back to a local directory.
        if self.op.info().hints().file_and_dir_coexist() {
            let mut parent = path.parent();
            while let Some(dir) = parent.filter(|p| !p.is_root()) {
                let full = self.root_prefix.join(&dir)?;
                if self
                    .op
                    .exists(full.as_str())
                    .await
                    .map_err(|e| map_error(&dir, e))?
                {
                    return Err(Error::AlreadyExists {
                        path: dir.to_string(),
                    });
                }
                parent = dir.parent();
            }
        }
        Ok(key)
    }

    async fn check_destination(&self, path: &VolumePath, overwrite: bool) -> Result<()> {
        match self.metadata(path).await {
            Ok(m) if overwrite && m.is_file() => Ok(()),
            Ok(_) => Err(Error::AlreadyExists {
                path: path.to_string(),
            }),
            Err(Error::NotFound { .. }) => Ok(()),
            Err(e) => Err(e),
        }
    }
}

#[async_trait]
impl FsStore for OpenDalFsStore {
    async fn stat(&self, path: &VolumePath) -> Result<FileStat> {
        file_stat(path, &self.metadata(path).await?)
    }

    async fn list(&self, prefix: &VolumePath) -> Result<Vec<FileEntry>> {
        let dir = format!("{}/", self.resolve(prefix).await?);
        let entries = self.op.list(&dir).await.map_err(|e| map_error(prefix, e))?;
        let mut children = Vec::new();
        for entry in entries {
            if entry.path() == dir {
                continue;
            }
            let full = VolumePath::parse(entry.path().strip_suffix('/').unwrap_or(entry.path()))?;
            let path = full
                .strip_prefix(&self.root_prefix)
                .filter(|p| p.parent().as_ref() == Some(prefix))
                .ok_or_else(|| Error::InvalidPath {
                    path: prefix.to_string(),
                    reason: "unexpected path in directory listing".into(),
                })?;
            let (_, mut meta) = entry.into_parts();
            if self.op.info().scheme() == "fs" {
                self.resolve(&path).await?;
            }
            if !meta.is_file() && !meta.is_dir() {
                meta = self.metadata(&path).await?;
            }
            children.push(FileEntry {
                path,
                kind: if meta.is_dir() {
                    FileKind::Directory
                } else {
                    FileKind::File
                },
                size_bytes: meta.content_length(),
                revision: None,
                updated_at_ms: modified(&meta),
            });
        }
        // OpenDAL also returns an empty listing for missing directories.
        if children.is_empty() && !self.metadata(prefix).await?.is_dir() {
            return Err(Error::InvalidPath {
                path: prefix.to_string(),
                reason: "expected directory".into(),
            });
        }
        children.sort_by(|a, b| a.path.cmp(&b.path));
        if children.windows(2).any(|pair| pair[0].path == pair[1].path) {
            return Err(Error::InvalidPath {
                path: prefix.to_string(),
                reason: "ambiguous file and directory names".into(),
            });
        }
        Ok(children)
    }

    async fn read(&self, path: &VolumePath) -> Result<FileContent> {
        let reader = self.reader(path).await?;
        let bytes = reader
            .read(..)
            .await
            .map_err(|e| map_error(path, e))?
            .to_bytes();
        let mut stat = match reader.metadata() {
            Some(meta) => file_stat(path, meta)?,
            None => {
                let mut stat = self.stat(path).await?;
                // A separate HEAD may describe a newer object than the one we read.
                stat.etag = None;
                stat
            }
        };
        stat.size_bytes = bytes.len() as u64;
        stat.sha256 = Some(sha256_hex(&bytes));
        Ok(FileContent { stat, bytes })
    }

    async fn read_stream(&self, path: &VolumePath) -> Result<ByteStream> {
        let reader = self.reader(path).await?;
        let mut stream = reader
            .into_stream(..)
            .await
            .map_err(|e| map_error(path, e))?;
        if let Err(e) = stream.metadata().await
            && e.kind() != ErrorKind::Unsupported
        {
            return Err(map_error(path, e));
        }
        let path = path.clone();
        Ok(Box::pin(
            stream
                .map_ok(|b| b.to_bytes())
                .map_err(move |e| map_error(&path, e)),
        ))
    }

    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> Result<WriteResult> {
        let size = data.len() as u64;
        let stream = Box::pin(stream::once(async move { Ok(data) }));
        self.write_stream(path, stream, size, opts).await
    }

    async fn write_stream(
        &self,
        path: &VolumePath,
        mut stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> Result<WriteResult> {
        ensure_non_root(path, "write")?;
        let cap = self.op.info().capability();
        let key = self.root_prefix.join(path)?;
        let request = self.op.writer_with(key.as_str());
        let mut request = match &opts.condition {
            WriteCondition::Unconditional => request,
            WriteCondition::CreateOnly if cap.write_with_if_not_exists() => {
                request.if_not_exists(true)
            }
            WriteCondition::IfEtag(tag) if cap.write_with_if_match() => {
                let value = tag.trim();
                let quoted = value.starts_with('"')
                    && value.ends_with('"')
                    && value.matches('"').count() == 2;
                if value.is_empty() || value == "*" || (!quoted && value.contains(',')) {
                    return Err(Error::InvalidArgument {
                        reason: "expected a single ETag".into(),
                    });
                }
                request.if_match(tag)
            }
            _ => return Err(unsupported("conditional write")),
        };
        if !opts.tags.is_empty() || opts.description.is_some() {
            if !cap.write_with_user_metadata() {
                return Err(unsupported("write metadata"));
            }
            let data = serde_json::to_vec(&(opts.tags, opts.description)).map_err(|_| {
                Error::InvalidArgument {
                    reason: "invalid metadata".into(),
                }
            })?;
            request = request.user_metadata([(ATTRS.into(), STANDARD.encode(data))]);
        }
        self.destination(path).await?;
        if !matches!(opts.condition, WriteCondition::IfEtag(_))
            && self.op.info().hints().file_and_dir_coexist()
            && cap.list()
            && cap.stat()
            && self
                .op
                .exists(&format!("{key}/"))
                .await
                .map_err(|e| map_error(path, e))?
        {
            return Err(Error::AlreadyExists {
                path: path.to_string(),
            });
        }
        let mut writer = request.await.map_err(|e| map_error(path, e))?;
        let result = async {
            if cap.write_can_multi() {
                let mut remaining = size_bytes;
                while let Some(chunk) = stream.try_next().await? {
                    if chunk.len() as u64 > remaining {
                        return Err(size_error(path, size_bytes));
                    }
                    remaining -= chunk.len() as u64;
                    writer.write(chunk).await.map_err(|e| map_error(path, e))?;
                }
                if remaining != 0 {
                    return Err(size_error(path, size_bytes));
                }
            } else {
                let data = collect_sized_stream(stream, size_bytes, path).await?;
                writer.write(data).await.map_err(|e| map_error(path, e))?;
            }
            writer.close().await.map_err(|e| map_error(path, e))
        }
        .await;
        if result.is_err() {
            drop(writer.abort().await);
        }
        let meta = result?;
        Ok(WriteResult {
            path: path.clone(),
            size_bytes,
            revision: None,
            etag: meta.etag().map(str::to_owned),
            updated_at_ms: modified(&meta),
            sha256: None,
        })
    }

    async fn mkdir(&self, path: &VolumePath) -> Result<()> {
        let key = self.destination(path).await?;
        if key.is_root() {
            return Ok(());
        }
        match self.metadata(path).await {
            Ok(m) if m.is_dir() => return Ok(()),
            Ok(_) => {
                return Err(Error::AlreadyExists {
                    path: path.to_string(),
                });
            }
            Err(Error::NotFound { .. }) => (),
            Err(e) => return Err(e),
        }
        self.op
            .create_dir(&format!("{key}/"))
            .await
            .map_err(|e| map_error(path, e))
    }

    async fn rename(&self, from: &VolumePath, to: &VolumePath, overwrite: bool) -> Result<()> {
        ensure_non_root(from, "rename")?;
        ensure_non_root(to, "rename")?;
        self.check_destination(to, overwrite).await?;
        let cap = self.op.info().capability();
        if !cap.rename() || (!overwrite && !cap.rename_with_if_not_exists()) {
            return Err(unsupported("rename"));
        }
        let src = self.resolve(from).await?;
        let dst = self.destination(to).await?;
        self.op
            .rename_with(src.as_str(), dst.as_str())
            .if_not_exists(!overwrite)
            .await
            .map_err(|e| match e.kind() {
                ErrorKind::ConditionNotMatch | ErrorKind::AlreadyExists => Error::AlreadyExists {
                    path: to.to_string(),
                },
                _ => map_error(from, e),
            })
    }

    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> Result<()> {
        ensure_non_root(from, "copy")?;
        ensure_non_root(to, "copy")?;
        self.check_destination(to, true).await?;
        if self.op.info().capability().copy() {
            let src = self.resolve(from).await?;
            let dst = self.destination(to).await?;
            self.op
                .copy(src.as_str(), dst.as_str())
                .await
                .map_err(|e| map_error(from, e))?;
        } else {
            let stat = self.stat(from).await?;
            let opts = WriteOptions {
                tags: stat.tags,
                description: stat.description,
                ..Default::default()
            };
            self.write_stream(to, self.read_stream(from).await?, stat.size_bytes, opts)
                .await?;
        }
        Ok(())
    }

    async fn delete(&self, path: &VolumePath, expected_revision: Option<Revision>) -> Result<bool> {
        ensure_non_root(path, "delete")?;
        if expected_revision.is_some() {
            return Err(unsupported("revision delete"));
        }
        let meta = match self.metadata(path).await {
            Ok(m) => m,
            Err(Error::NotFound { .. }) => return Ok(false),
            Err(e) => return Err(e),
        };
        let mut key = self.resolve(path).await?.to_string();
        if meta.is_dir() {
            if !self.list(path).await?.is_empty() {
                return Err(Error::AlreadyExists {
                    path: path.to_string(),
                });
            }
            key.push('/');
        }
        self.op.delete(&key).await.map_err(|e| map_error(path, e))?;
        Ok(true)
    }

    async fn remove_all(&self, path: &VolumePath) -> Result<()> {
        let meta = match self.metadata(path).await {
            Ok(m) => m,
            Err(Error::NotFound { .. }) => return Ok(()),
            Err(e) => return Err(e),
        };
        if path.is_root() && !self.root_prefix.is_root() {
            // Preserve the configured volume directory when clearing its contents.
            for child in self.list(path).await? {
                self.remove_all(&child.path).await?;
            }
            return Ok(());
        }
        let key = self.resolve(path).await?;
        if meta.is_dir() {
            self.op
                .delete_with(&format!("{key}/"))
                .recursive(true)
                .await
        } else {
            self.op.delete(key.as_str()).await
        }
        .map_err(|e| map_error(path, e))
    }

    async fn find(&self, query: FindQuery) -> Result<Vec<FileEntry>> {
        let mut files = Vec::new();
        for file in walk_files(self, &query.prefix).await? {
            if query.min_size_bytes.is_some_and(|n| file.size_bytes < n)
                || query.max_size_bytes.is_some_and(|n| file.size_bytes > n)
                || query
                    .name_glob
                    .as_ref()
                    .is_some_and(|g| !matches_glob(&file.path, g))
            {
                continue;
            }
            if let Some((k, v)) = &query.tag
                && self.stat(&file.path).await?.tags.get(k) != Some(v)
            {
                continue;
            }
            files.push(file);
        }
        Ok(files)
    }

    async fn search(&self, query: SearchQuery) -> Result<Vec<SearchHit>> {
        let needle = query.query.to_lowercase();
        let mut hits = Vec::new();
        if needle.is_empty() || query.limit == Some(0) {
            return Ok(hits);
        }
        for file in walk_files(self, &query.prefix).await? {
            let content = self.read(&file.path).await?;
            if let Ok(text) = std::str::from_utf8(&content.bytes)
                && let Some(line) = text.lines().find(|l| l.to_lowercase().contains(&needle))
            {
                hits.push(SearchHit {
                    path: file.path,
                    score: Some(1.0),
                    size_bytes: Some(file.size_bytes),
                    snippet: Some(line.chars().take(200).collect()),
                });
                if query.limit == Some(hits.len()) {
                    break;
                }
            }
        }
        Ok(hits)
    }
}

fn size_error(path: &VolumePath, size: u64) -> Error {
    Error::InvalidArgument {
        reason: format!("expected {size} bytes on `{path}`"),
    }
}
