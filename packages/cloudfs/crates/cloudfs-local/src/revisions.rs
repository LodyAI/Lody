//! Lightweight CAS revision and metadata ledger for [`crate::LocalFsStore`].

use cloudfs_core::{ByteStream, CloudFsError, CloudFsResult, VolumePath};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Persisted metadata for one tracked local file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RevisionRecord {
    pub revision: i64,
    pub sha256: String,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub tags: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Tracks CAS revisions and optional tags/descriptions without polluting the working tree.
///
/// When `state_path` is `Some`, state is persisted atomically outside (or alongside)
/// the root directory so CAS revisions survive process restarts. When `None`, revisions
/// stay in memory and existing disk files still resolve to effective revision `>= 1`.
#[derive(Debug)]
pub(crate) struct RevisionLedger {
    state_path: Option<PathBuf>,
    entries: BTreeMap<String, RevisionRecord>,
}

impl RevisionLedger {
    /// Loads existing persisted revision state if configured and present.
    pub(crate) fn load(state_path: Option<PathBuf>) -> CloudFsResult<Self> {
        let entries = match &state_path {
            Some(path) => match std::fs::read(path) {
                Ok(bytes) => serde_json::from_slice::<BTreeMap<String, RevisionRecord>>(&bytes)
                    .map_err(|err| CloudFsError::Io {
                        context: format!("parse revision state {}", path.display()),
                        source: std::io::Error::new(std::io::ErrorKind::InvalidData, err),
                    })?,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
                Err(err) => {
                    return Err(CloudFsError::Io {
                        context: format!("read revision state {}", path.display()),
                        source: err,
                    });
                }
            },
            None => BTreeMap::new(),
        };
        Ok(Self {
            state_path,
            entries,
        })
    }

    pub(crate) fn get(&self, path: &VolumePath) -> Option<&RevisionRecord> {
        self.entries.get(path.as_str())
    }

    /// Computes effective revision for a file currently on disk.
    ///
    /// If the file exists on disk without a matching digest entry, returns
    /// `recorded_revision + 1` (minimum `1`) so external disk edits invalidate stale CAS
    /// expectations and `expected_revision = Some(0)` remains strictly create-only.
    pub(crate) fn effective_record(
        &self,
        path: &VolumePath,
        disk_sha256: &str,
        disk_mtime_ms: i64,
    ) -> RevisionRecord {
        match self.entries.get(path.as_str()) {
            Some(existing) if existing.sha256 == disk_sha256 => existing.clone(),
            Some(existing) => RevisionRecord {
                revision: existing.revision.saturating_add(1),
                sha256: disk_sha256.to_owned(),
                updated_at_ms: disk_mtime_ms,
                tags: existing.tags.clone(),
                description: existing.description.clone(),
            },
            None => RevisionRecord {
                revision: 1,
                sha256: disk_sha256.to_owned(),
                updated_at_ms: disk_mtime_ms,
                tags: BTreeMap::new(),
                description: None,
            },
        }
    }

    pub(crate) fn upsert(&mut self, path: &VolumePath, record: RevisionRecord) {
        self.entries.insert(path.as_str().to_owned(), record);
    }

    pub(crate) fn remove(&mut self, path: &VolumePath) {
        self.entries.remove(path.as_str());
    }

    pub(crate) fn remove_prefix(&mut self, prefix: &VolumePath) {
        if prefix.is_root() {
            self.entries.clear();
            return;
        }
        let needle = format!("{}/", prefix.as_str());
        self.entries
            .retain(|k, _| k != prefix.as_str() && !k.starts_with(&needle));
    }

    pub(crate) fn rename(&mut self, from: &VolumePath, to: &VolumePath) {
        if let Some(record) = self.entries.remove(from.as_str()) {
            self.entries.insert(to.as_str().to_owned(), record);
        }
        let prefix = format!("{}/", from.as_str());
        let moved: Vec<(String, RevisionRecord)> = self
            .entries
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .filter_map(|old_key| {
                let suffix = old_key.strip_prefix(&prefix)?;
                let new_key = format!("{}/{suffix}", to.as_str());
                self.entries.remove(&old_key).map(|rec| (new_key, rec))
            })
            .collect();
        for (new_key, rec) in moved {
            self.entries.insert(new_key, rec);
        }
    }

    pub(crate) async fn persist(&self) -> CloudFsResult<()> {
        let Some(ref path) = self.state_path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create revision state dir {}", parent.display()),
                    source,
                })?;
        }
        let payload = serde_json::to_vec_pretty(&self.entries).map_err(|err| CloudFsError::Io {
            context: format!("serialize revision state {}", path.display()),
            source: std::io::Error::new(std::io::ErrorKind::InvalidData, err),
        })?;
        write_atomic_file(path, &payload).await
    }
}

/// Atomically writes `data` to `target` using a unique sibling temp file and rename.
pub(crate) async fn write_atomic_file(target: &Path, data: &[u8]) -> CloudFsResult<()> {
    let parent = target.parent().ok_or_else(|| CloudFsError::InvalidPath {
        path: target.display().to_string(),
        reason: "target file has no parent directory".to_owned(),
    })?;
    let tmp_name = format!(".cloudfs-tmp-{}", Uuid::new_v4());
    let tmp_path = parent.join(tmp_name);

    let write_res: std::io::Result<()> = async {
        use tokio::io::AsyncWriteExt;
        let mut file = tokio::fs::File::create(&tmp_path).await?;
        file.write_all(data).await?;
        file.flush().await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&tmp_path, target).await?;
        Ok(())
    }
    .await;

    if let Err(source) = write_res {
        drop(tokio::fs::remove_file(&tmp_path).await);
        return Err(CloudFsError::Io {
            context: format!("atomic write {}", target.display()),
            source,
        });
    }
    Ok(())
}

/// Atomically streams `stream` into `target` via a sibling temp file, hashing SHA-256
/// incrementally without buffering the full payload in memory.
pub(crate) async fn write_stream_atomic_file(
    target: &Path,
    mut stream: ByteStream,
    expected_size: u64,
    path_label: &str,
) -> CloudFsResult<String> {
    let parent = target.parent().ok_or_else(|| CloudFsError::InvalidPath {
        path: target.display().to_string(),
        reason: "target file has no parent directory".to_owned(),
    })?;
    let tmp_name = format!(".cloudfs-tmp-{}", Uuid::new_v4());
    let tmp_path = parent.join(tmp_name);

    let result: CloudFsResult<String> = async {
        use tokio::io::AsyncWriteExt;
        let mut file =
            tokio::fs::File::create(&tmp_path)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create temp file {}", tmp_path.display()),
                    source,
                })?;
        let mut hasher = Sha256::new();
        let mut written = 0u64;

        while let Some(chunk) = stream.try_next().await? {
            written = written.saturating_add(chunk.len() as u64);
            if written > expected_size {
                return Err(CloudFsError::InvalidArgument {
                    reason: format!(
                        "stream size mismatch on `{path_label}`: expected {expected_size}, exceeded at {written}"
                    ),
                });
            }
            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("stream write {}", tmp_path.display()),
                    source,
                })?;
        }

        if written != expected_size {
            return Err(CloudFsError::InvalidArgument {
                reason: format!(
                    "stream size mismatch on `{path_label}`: expected {expected_size}, received {written}"
                ),
            });
        }

        file.flush().await.map_err(|source| CloudFsError::Io {
            context: format!("flush {}", tmp_path.display()),
            source,
        })?;
        file.sync_all().await.map_err(|source| CloudFsError::Io {
            context: format!("sync {}", tmp_path.display()),
            source,
        })?;
        drop(file);
        tokio::fs::rename(&tmp_path, target)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("atomic rename {}", target.display()),
                source,
            })?;
        Ok(hex::encode(hasher.finalize()))
    }
    .await;

    if result.is_err() {
        drop(tokio::fs::remove_file(&tmp_path).await);
    }
    result
}
