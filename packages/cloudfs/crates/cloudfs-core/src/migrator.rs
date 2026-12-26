//! Symmetric, non-destructive Local ↔ Cloud volume migration primitive (`VolumeMigrator`).

use crate::error::{CloudFsError, CloudFsResult};
use crate::path::{VolumePath, matches_glob};
use crate::store::{FsStore, WriteOptions, sha256_hex, walk_files};
use futures_util::stream::FuturesUnordered;
use futures_util::{StreamExt, TryStreamExt, stream};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

/// Default inline transfer cutoff (50 KiB, matching TiDB FS inline storage tier).
const DEFAULT_INLINE_THRESHOLD_BYTES: u64 = 50_000;

/// Behavior when a target path already exists with different content during migration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MigrationConflictPolicy {
    /// Skip files whose destination SHA-256 already matches the source; overwrite differing files.
    #[default]
    SkipIdentical,
    /// Unconditionally overwrite every target file.
    Overwrite,
    /// Abort before writing anything if any destination file differs from the source.
    FailOnConflict,
}

/// Controls filtering, conflict behavior, checksum verification, and concurrency of migration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationOptions {
    /// POSIX glob patterns excluded from migration (e.g. `".lody-tmp-*"`, `"node_modules"`).
    pub exclude_globs: Vec<String>,
    /// Policy for existing destination files.
    pub conflict_policy: MigrationConflictPolicy,
    /// When `true`, verifies destination size and SHA-256 after transfer before reporting success.
    pub verify_checksum: bool,
    /// Maximum number of files transferred concurrently (clamped to `>= 1`).
    pub concurrency: usize,
    /// Files smaller than this byte size use [`FsStore::write`]; files at or above this size stream via [`FsStore::write_stream`].
    pub inline_threshold_bytes: u64,
}

impl Default for MigrationOptions {
    fn default() -> Self {
        Self {
            exclude_globs: Vec::new(),
            conflict_policy: MigrationConflictPolicy::SkipIdentical,
            verify_checksum: true,
            concurrency: 4,
            inline_threshold_bytes: DEFAULT_INLINE_THRESHOLD_BYTES,
        }
    }
}

/// A single source file scheduled for upload/copy in a [`MigrationPlan`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedFile {
    pub path: VolumePath,
    pub size_bytes: u64,
    pub sha256: String,
    pub target_exists: bool,
}

/// Dry-run inventory produced by [`VolumeMigrator::plan`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationPlan {
    pub to_transfer: Vec<PlannedFile>,
    pub skipped_identical: Vec<VolumePath>,
    pub conflicts: Vec<VolumePath>,
    pub excluded_count: usize,
    pub total_transfer_bytes: u64,
}

/// Real-time progress snapshot emitted during [`VolumeMigrator::execute`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationProgress {
    pub completed_files: usize,
    pub total_files: usize,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub current_path: VolumePath,
}

/// Final summary returned by [`VolumeMigrator::execute`] only after transfer and verification succeed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationReport {
    pub transferred_files: usize,
    pub skipped_identical: usize,
    pub excluded_count: usize,
    pub transferred_bytes: u64,
    pub verified: bool,
}

/// Symmetric, non-destructive migrator copying files between any two [`FsStore`] instances.
///
/// Guarantees:
/// - **Non-destructive**: never deletes or mutates files in `source`.
/// - **Idempotent**: interrupted runs resume safely under [`MigrationConflictPolicy::SkipIdentical`].
/// - **Fail-closed verification**: when `verify_checksum` is enabled, destination digests are
///   verified before `Ok(MigrationReport)` is returned so callers only cut over metadata after
///   confirmed durability.
pub struct VolumeMigrator;

impl VolumeMigrator {
    /// Computes a deterministic migration plan without modifying either store.
    ///
    /// Fails closed with [`CloudFsError::NotFound`] if the source volume root does not exist,
    /// so a misconfigured or unmounted source directory is never mistaken for an empty volume.
    pub async fn plan(
        source: &dyn FsStore,
        target: &dyn FsStore,
        opts: &MigrationOptions,
    ) -> CloudFsResult<MigrationPlan> {
        Ok(Self::plan_internal(source, target, opts).await?.0)
    }

    async fn plan_internal(
        source: &dyn FsStore,
        target: &dyn FsStore,
        opts: &MigrationOptions,
    ) -> CloudFsResult<(MigrationPlan, Vec<(VolumePath, u64, String)>)> {
        let _ = source.stat(&VolumePath::root()).await?;
        let source_files = walk_files(source, &VolumePath::root()).await?;

        let mut to_transfer = Vec::new();
        let mut skipped_identical = Vec::new();
        let mut conflicts = Vec::new();
        let mut expected_files = Vec::new();
        let mut excluded_count = 0usize;
        let mut total_transfer_bytes = 0u64;

        for entry in source_files {
            if is_excluded(&entry.path, &opts.exclude_globs) {
                excluded_count += 1;
                continue;
            }
            let src_digest = compute_store_sha256(source, &entry.path).await?;
            expected_files.push((
                entry.path.clone(),
                src_digest.size_bytes,
                src_digest.sha256.clone(),
            ));
            let target_stat = match target.stat(&entry.path).await {
                Ok(stat) => Some(stat),
                Err(err) if err.is_not_found() => None,
                Err(err) => return Err(err),
            };

            let Some(dst_stat) = target_stat else {
                total_transfer_bytes = total_transfer_bytes.saturating_add(src_digest.size_bytes);
                to_transfer.push(PlannedFile {
                    path: entry.path,
                    size_bytes: src_digest.size_bytes,
                    sha256: src_digest.sha256,
                    target_exists: false,
                });
                continue;
            };

            match opts.conflict_policy {
                MigrationConflictPolicy::Overwrite => {
                    total_transfer_bytes =
                        total_transfer_bytes.saturating_add(src_digest.size_bytes);
                    to_transfer.push(PlannedFile {
                        path: entry.path,
                        size_bytes: src_digest.size_bytes,
                        sha256: src_digest.sha256,
                        target_exists: true,
                    });
                }
                MigrationConflictPolicy::SkipIdentical => {
                    let dst_sha = resolve_target_sha256(
                        target,
                        &entry.path,
                        dst_stat.size_bytes,
                        dst_stat.sha256,
                        src_digest.size_bytes,
                    )
                    .await?;
                    if dst_sha == src_digest.sha256 {
                        skipped_identical.push(entry.path);
                    } else {
                        total_transfer_bytes =
                            total_transfer_bytes.saturating_add(src_digest.size_bytes);
                        to_transfer.push(PlannedFile {
                            path: entry.path,
                            size_bytes: src_digest.size_bytes,
                            sha256: src_digest.sha256,
                            target_exists: true,
                        });
                    }
                }
                MigrationConflictPolicy::FailOnConflict => {
                    let dst_sha = resolve_target_sha256(
                        target,
                        &entry.path,
                        dst_stat.size_bytes,
                        dst_stat.sha256,
                        src_digest.size_bytes,
                    )
                    .await?;
                    if dst_sha == src_digest.sha256 {
                        skipped_identical.push(entry.path);
                    } else {
                        conflicts.push(entry.path);
                    }
                }
            }
        }

        Ok((
            MigrationPlan {
                to_transfer,
                skipped_identical,
                conflicts,
                excluded_count,
                total_transfer_bytes,
            },
            expected_files,
        ))
    }

    /// Executes a non-destructive migration from `source` to `target`.
    pub async fn execute<F>(
        source: Arc<dyn FsStore>,
        target: Arc<dyn FsStore>,
        opts: &MigrationOptions,
        on_progress: F,
    ) -> CloudFsResult<MigrationReport>
    where
        F: Fn(MigrationProgress) + Send + Sync + 'static,
    {
        let (plan, expected_files) =
            Self::plan_internal(source.as_ref(), target.as_ref(), opts).await?;
        if opts.conflict_policy == MigrationConflictPolicy::FailOnConflict
            && !plan.conflicts.is_empty()
        {
            let first = &plan.conflicts[0];
            return Err(CloudFsError::AlreadyExists {
                path: format!(
                    "{first} (and {} more conflicting target file(s))",
                    plan.conflicts.len().saturating_sub(1)
                ),
            });
        }

        let total_files = plan.to_transfer.len();
        let total_bytes = plan.total_transfer_bytes;
        let concurrency = opts.concurrency.max(1);
        let inline_threshold = opts.inline_threshold_bytes;
        let verify_checksum = opts.verify_checksum;
        let fail_on_conflict = opts.conflict_policy == MigrationConflictPolicy::FailOnConflict;

        let completed_files = Arc::new(AtomicUsize::new(0));
        let transferred_bytes = Arc::new(AtomicU64::new(0));
        let on_progress = Arc::new(on_progress);

        // Structured bounded concurrency without `tokio::spawn`: on first error, stop
        // scheduling new transfers and drain already-started in-flight futures so active
        // multipart uploads can finish or run their server-side abort cleanup cleanly.
        let mut pending = plan.to_transfer.into_iter();
        let mut in_flight = FuturesUnordered::new();
        let mut first_err: Option<CloudFsError> = None;

        let make_task = |item: PlannedFile| {
            let src = Arc::clone(&source);
            let dst = Arc::clone(&target);
            let completed = Arc::clone(&completed_files);
            let bytes_counter = Arc::clone(&transferred_bytes);
            let progress_cb = Arc::clone(&on_progress);
            async move {
                transfer_single_file(
                    src.as_ref(),
                    dst.as_ref(),
                    &item,
                    inline_threshold,
                    fail_on_conflict,
                )
                .await?;

                let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                let bytes_done =
                    bytes_counter.fetch_add(item.size_bytes, Ordering::Relaxed) + item.size_bytes;
                progress_cb(MigrationProgress {
                    completed_files: done,
                    total_files,
                    transferred_bytes: bytes_done,
                    total_bytes,
                    current_path: item.path,
                });
                Ok::<(), CloudFsError>(())
            }
        };

        for item in pending.by_ref().take(concurrency) {
            in_flight.push(make_task(item));
        }

        while let Some(res) = in_flight.next().await {
            match res {
                Ok(()) => {
                    if first_err.is_none()
                        && let Some(next_item) = pending.next()
                    {
                        in_flight.push(make_task(next_item));
                    }
                }
                Err(err) => {
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
        }

        if let Some(err) = first_err {
            return Err(err);
        }

        if verify_checksum && !expected_files.is_empty() {
            verify_target_manifest(target, expected_files, concurrency).await?;
        }

        Ok(MigrationReport {
            transferred_files: total_files,
            skipped_identical: plan.skipped_identical.len(),
            excluded_count: plan.excluded_count,
            transferred_bytes: total_bytes,
            verified: verify_checksum,
        })
    }
}

async fn transfer_single_file(
    source: &dyn FsStore,
    target: &dyn FsStore,
    item: &PlannedFile,
    inline_threshold: u64,
    fail_on_conflict: bool,
) -> CloudFsResult<()> {
    let mut write_opts = if fail_on_conflict && !item.target_exists {
        WriteOptions::create_only()
    } else {
        WriteOptions::unconditional()
    };

    if item.size_bytes < inline_threshold {
        let content = source.read(&item.path).await?;
        write_opts.tags = content.stat.tags;
        write_opts.description = content.stat.description;
        let actual_sha = sha256_hex(&content.bytes);
        if actual_sha != item.sha256 {
            return Err(CloudFsError::RevisionConflict {
                path: item.path.to_string(),
                expected: None,
                actual: None,
                message: "source file changed during migration".to_owned(),
            });
        }
        let _ = target.write(&item.path, content.bytes, write_opts).await?;
    } else {
        let stat = source.stat(&item.path).await?;
        write_opts.tags = stat.tags;
        write_opts.description = stat.description;
        let stream = source.read_stream(&item.path).await?;
        let _ = target
            .write_stream(&item.path, stream, item.size_bytes, write_opts)
            .await?;
    }
    Ok(())
}

/// Verifies after all transfers complete that every expected source file (transferred and
/// skipped) exists distinctly in the target listing and matches the expected size and SHA-256.
///
/// Checking the target listing catches case-insensitive path collisions (e.g. `Readme.md` and
/// `README.md` collapsing into one file on macOS/Windows), while streaming every file from
/// `target` catches silent corruption or stale target content.
async fn verify_target_manifest(
    target: Arc<dyn FsStore>,
    expected_files: Vec<(VolumePath, u64, String)>,
    concurrency: usize,
) -> CloudFsResult<()> {
    let target_paths: HashSet<VolumePath> = walk_files(target.as_ref(), &VolumePath::root())
        .await?
        .into_iter()
        .map(|entry| entry.path)
        .collect();

    for (path, _, _) in &expected_files {
        if !target_paths.contains(path) {
            return Err(CloudFsError::Unavailable {
                message: format!(
                    "migration verification failed: `{path}` is missing from target listing (possible path collision)"
                ),
            });
        }
    }

    let mut checks = stream::iter(expected_files.into_iter().map(
        |(path, expected_size, expected_sha256)| {
            let dst = Arc::clone(&target);
            async move {
                let verified = compute_store_sha256(dst.as_ref(), &path).await?;
                if verified.size_bytes != expected_size || verified.sha256 != expected_sha256 {
                    return Err(CloudFsError::Unavailable {
                        message: format!(
                            "migration checksum verification failed for `{path}`: expected {expected_size}B/{expected_sha256}, observed {}B/{}",
                            verified.size_bytes, verified.sha256
                        ),
                    });
                }
                Ok::<(), CloudFsError>(())
            }
        },
    ))
    .buffer_unordered(concurrency);

    while let Some(res) = checks.next().await {
        res?;
    }
    Ok(())
}

struct FileDigest {
    size_bytes: u64,
    sha256: String,
}

async fn compute_store_sha256(store: &dyn FsStore, path: &VolumePath) -> CloudFsResult<FileDigest> {
    let mut stream = store.read_stream(path).await?;
    let mut hasher = Sha256::new();
    let mut size_bytes = 0u64;
    while let Some(chunk) = stream.try_next().await? {
        size_bytes = size_bytes.saturating_add(chunk.len() as u64);
        hasher.update(&chunk);
    }
    Ok(FileDigest {
        size_bytes,
        sha256: hex::encode(hasher.finalize()),
    })
}

async fn resolve_target_sha256(
    target: &dyn FsStore,
    path: &VolumePath,
    target_size: u64,
    target_sha256: Option<String>,
    expected_size: u64,
) -> CloudFsResult<String> {
    if target_size != expected_size {
        return Ok(String::new());
    }
    match target_sha256 {
        Some(sha) => Ok(sha),
        None => Ok(compute_store_sha256(target, path).await?.sha256),
    }
}

fn is_excluded(path: &VolumePath, exclude_globs: &[String]) -> bool {
    exclude_globs.iter().any(|glob| matches_glob(path, glob))
}
