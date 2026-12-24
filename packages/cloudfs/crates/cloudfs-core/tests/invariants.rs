#![forbid(unsafe_code)]

use async_trait::async_trait;
use bytes::Bytes;
use cloudfs_core::{
    ByteStream, CloudFsError, CloudFsResult, FileContent, FileEntry, FileStat, FindQuery, FsStore,
    InMemoryFsStore, MigrationConflictPolicy, MigrationOptions, SearchHit, SearchQuery,
    SecretString, StoreCapabilities, VolumeMigrator, VolumePath, VolumeTarget, WriteOptions,
    WriteResult,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use url::Url;

#[test]
fn volume_path_rejects_traversal_control_chars_and_overlength() {
    let invalid = [
        "",
        "/",
        "/leading",
        "trailing/",
        "a//b",
        ".",
        "..",
        "a/../b",
        "a/./b",
        r"win\path",
        "C:foo",
        "C:a/b",
        "dir/C:foo",
        "a/b/file:stream",
        "bad\0null",
        "bad\nnewline",
    ];
    for candidate in invalid {
        assert!(
            VolumePath::parse(candidate).is_err(),
            "expected `{candidate:?}` to be rejected"
        );
    }

    let overlength = "a".repeat(cloudfs_core::MAX_VOLUME_PATH_BYTES + 1);
    assert!(VolumePath::parse(&overlength).is_err());

    // Untrusted JSON deserialization must fail closed on traversal segments.
    let deserialized: Result<VolumePath, _> = serde_json::from_str(r#""../escape.txt""#);
    assert!(deserialized.is_err());
}

#[test]
fn tidbfs_target_rejects_global_api_host_and_insecure_http() {
    let global = Url::parse("https://api.drive9.ai").expect("valid url");
    assert!(matches!(
        VolumeTarget::tidbfs("aws-us-east-1", global, VolumePath::root()),
        Err(CloudFsError::InvalidTarget { .. })
    ));

    let insecure_remote = Url::parse("http://aws-us-east-1.drive9.ai").expect("valid url");
    assert!(matches!(
        VolumeTarget::tidbfs("aws-us-east-1", insecure_remote, VolumePath::root()),
        Err(CloudFsError::InvalidTarget { .. })
    ));

    let regional = Url::parse("https://aws-us-east-1.drive9.ai").expect("valid url");
    assert!(VolumeTarget::tidbfs("aws-us-east-1", regional, VolumePath::root()).is_ok());

    let loopback = Url::parse("http://127.0.0.1:9009").expect("valid url");
    assert!(VolumeTarget::tidbfs("local-dev", loopback, VolumePath::root()).is_ok());

    let secret = SecretString::new("d9_super_secret_token");
    assert!(!format!("{secret:?}").contains("d9_super_secret_token"));
    assert!(!format!("{secret}").contains("d9_super_secret_token"));
}

/// Fault-injecting wrapper that fails writes with `QuotaExceeded` once `fail_after` writes occur.
struct FaultingTargetStore {
    inner: Arc<InMemoryFsStore>,
    writes: AtomicUsize,
    fail_after: usize,
    armed: AtomicBool,
}

#[async_trait]
impl FsStore for FaultingTargetStore {
    fn capabilities(&self) -> StoreCapabilities {
        self.inner.capabilities()
    }
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        self.inner.stat(path).await
    }
    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.list(prefix).await
    }
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        self.inner.read(path).await
    }
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        self.inner.read_stream(path).await
    }
    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let count = self.writes.fetch_add(1, Ordering::SeqCst);
        if self.armed.load(Ordering::SeqCst) && count >= self.fail_after {
            return Err(CloudFsError::QuotaExceeded {
                message: "simulated quota limit reached".to_owned(),
            });
        }
        self.inner.write(path, data, opts).await
    }
    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        self.inner
            .write_stream(path, stream, size_bytes, opts)
            .await
    }
    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.mkdir(path).await
    }
    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()> {
        self.inner.rename(from, to, overwrite).await
    }
    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        self.inner.copy(from, to).await
    }
    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<i64>,
    ) -> CloudFsResult<bool> {
        self.inner.delete(path, expected_revision).await
    }
    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.remove_all(path).await
    }
    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        self.inner.search(query).await
    }
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.find(query).await
    }
}

#[tokio::test]
async fn migrator_preserves_source_on_mid_transfer_failure_and_resumes_idempotently() {
    let source = Arc::new(InMemoryFsStore::new());
    let p1 = VolumePath::parse("a.md").expect("valid");
    let p2 = VolumePath::parse("b.md").expect("valid");
    let _ = source
        .write(
            &p1,
            Bytes::from_static(b"alpha"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed p1");
    let _ = source
        .write(
            &p2,
            Bytes::from_static(b"beta"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed p2");

    let target_inner = Arc::new(InMemoryFsStore::new());
    let faulting_target = Arc::new(FaultingTargetStore {
        inner: Arc::clone(&target_inner),
        writes: AtomicUsize::new(0),
        fail_after: 1,
        armed: AtomicBool::new(true),
    });

    let opts = MigrationOptions {
        concurrency: 1,
        verify_checksum: true,
        conflict_policy: MigrationConflictPolicy::SkipIdentical,
        ..MigrationOptions::default()
    };

    let err = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        Arc::clone(&faulting_target) as Arc<dyn FsStore>,
        &opts,
        |_| {},
    )
    .await
    .expect_err("second write must trigger QuotaExceeded");
    assert!(matches!(err, CloudFsError::QuotaExceeded { .. }));

    // Invariant: source files remain completely intact after failed migration.
    assert_eq!(
        source.read(&p1).await.expect("p1 intact").bytes,
        Bytes::from_static(b"alpha")
    );
    assert_eq!(
        source.read(&p2).await.expect("p2 intact").bytes,
        Bytes::from_static(b"beta")
    );

    // Resume after quota is expanded: already-copied file is skipped, remainder transfers cleanly.
    faulting_target.armed.store(false, Ordering::SeqCst);
    let report = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        Arc::clone(&faulting_target) as Arc<dyn FsStore>,
        &opts,
        |_| {},
    )
    .await
    .expect("resume migration");

    assert_eq!(report.skipped_identical, 1);
    assert_eq!(report.transferred_files, 1);
    assert!(report.verified);
    assert_eq!(
        target_inner.read(&p2).await.expect("p2 transferred").bytes,
        Bytes::from_static(b"beta")
    );
}

#[tokio::test]
async fn migrator_fail_on_conflict_aborts_before_writing_anything() {
    let source = Arc::new(InMemoryFsStore::new());
    let target = Arc::new(InMemoryFsStore::new());

    let conflict_path = VolumePath::parse("conflict.md").expect("valid");
    let clean_path = VolumePath::parse("new.md").expect("valid");
    let _ = source
        .write(
            &conflict_path,
            Bytes::from_static(b"from-local"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed src conflict");
    let _ = source
        .write(
            &clean_path,
            Bytes::from_static(b"new-file"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed src clean");
    let _ = target
        .write(
            &conflict_path,
            Bytes::from_static(b"from-cloud"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed dst conflict");

    let opts = MigrationOptions {
        conflict_policy: MigrationConflictPolicy::FailOnConflict,
        ..MigrationOptions::default()
    };

    let err = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        Arc::clone(&target) as Arc<dyn FsStore>,
        &opts,
        |_| {},
    )
    .await
    .expect_err("must fail closed on conflict");
    assert!(matches!(err, CloudFsError::AlreadyExists { .. }));

    // Invariant: neither the conflicting file nor the non-conflicting sibling was mutated.
    assert_eq!(
        target
            .read(&conflict_path)
            .await
            .expect("dst untouched")
            .bytes,
        Bytes::from_static(b"from-cloud")
    );
    assert!(
        target
            .stat(&clean_path)
            .await
            .expect_err("must not exist")
            .is_not_found()
    );
}

/// Target store that silently corrupts written bytes with equal-length garbage and
/// returns `WriteResult.sha256 = None` (matching remote stores without server-computed digests).
struct CorruptingTargetStore {
    inner: Arc<InMemoryFsStore>,
}

#[async_trait]
impl FsStore for CorruptingTargetStore {
    fn capabilities(&self) -> StoreCapabilities {
        self.inner.capabilities()
    }
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        let mut s = self.inner.stat(path).await?;
        s.sha256 = None;
        Ok(s)
    }
    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.list(prefix).await
    }
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        self.inner.read(path).await
    }
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        self.inner.read_stream(path).await
    }
    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let corrupted = Bytes::from(vec![b'X'; data.len()]);
        let mut res = self.inner.write(path, corrupted, opts).await?;
        res.sha256 = None;
        Ok(res)
    }
    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let mut res = self
            .inner
            .write_stream(path, stream, size_bytes, opts)
            .await?;
        res.sha256 = None;
        Ok(res)
    }
    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.mkdir(path).await
    }
    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()> {
        self.inner.rename(from, to, overwrite).await
    }
    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        self.inner.copy(from, to).await
    }
    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<i64>,
    ) -> CloudFsResult<bool> {
        self.inner.delete(path, expected_revision).await
    }
    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.remove_all(path).await
    }
    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        self.inner.search(query).await
    }
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.find(query).await
    }
}

/// Source store whose root directory does not exist.
struct MissingRootStore;

#[async_trait]
impl FsStore for MissingRootStore {
    fn capabilities(&self) -> StoreCapabilities {
        StoreCapabilities::default()
    }
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        Err(CloudFsError::NotFound {
            path: path.to_string(),
        })
    }
    async fn list(&self, path: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        Err(CloudFsError::NotFound {
            path: path.to_string(),
        })
    }
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        Err(CloudFsError::NotFound {
            path: path.to_string(),
        })
    }
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        Err(CloudFsError::NotFound {
            path: path.to_string(),
        })
    }
    async fn write(
        &self,
        _path: &VolumePath,
        _data: Bytes,
        _opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        Err(CloudFsError::NotFound {
            path: String::new(),
        })
    }
    async fn write_stream(
        &self,
        _path: &VolumePath,
        _stream: ByteStream,
        _size_bytes: u64,
        _opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        Err(CloudFsError::NotFound {
            path: String::new(),
        })
    }
    async fn mkdir(&self, _path: &VolumePath) -> CloudFsResult<()> {
        Ok(())
    }
    async fn rename(
        &self,
        _from: &VolumePath,
        _to: &VolumePath,
        _overwrite: bool,
    ) -> CloudFsResult<()> {
        Ok(())
    }
    async fn copy(&self, _from: &VolumePath, _to: &VolumePath) -> CloudFsResult<()> {
        Ok(())
    }
    async fn delete(
        &self,
        _path: &VolumePath,
        _expected_revision: Option<i64>,
    ) -> CloudFsResult<bool> {
        Ok(false)
    }
    async fn remove_all(&self, _path: &VolumePath) -> CloudFsResult<()> {
        Ok(())
    }
    async fn search(&self, _query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        Ok(Vec::new())
    }
    async fn find(&self, _query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        Ok(Vec::new())
    }
}

#[tokio::test]
async fn migrator_fails_closed_on_missing_source_and_corrupted_target_bytes() {
    let target = Arc::new(InMemoryFsStore::new());
    let missing_err = VolumeMigrator::execute(
        Arc::new(MissingRootStore) as Arc<dyn FsStore>,
        Arc::clone(&target) as Arc<dyn FsStore>,
        &MigrationOptions::default(),
        |_| {},
    )
    .await
    .expect_err("missing source root must not report an empty verified migration");
    assert!(missing_err.is_not_found());

    let source = Arc::new(InMemoryFsStore::new());
    let _ = source
        .write(
            &VolumePath::parse("important.md").expect("valid"),
            Bytes::from_static(b"RIGHT"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed source");

    let corrupting = Arc::new(CorruptingTargetStore {
        inner: Arc::new(InMemoryFsStore::new()),
    });
    let verify_err = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        corrupting as Arc<dyn FsStore>,
        &MigrationOptions {
            verify_checksum: true,
            ..MigrationOptions::default()
        },
        |_| {},
    )
    .await
    .expect_err("equal-length corrupted target bytes must fail checksum verification");
    assert!(matches!(verify_err, CloudFsError::Unavailable { .. }));
}

/// Simulates a case-insensitive filesystem (such as default macOS APFS / Windows NTFS)
/// where `Readme.md` and `README.md` collapse onto one entry.
struct CaseInsensitiveTargetStore {
    inner: Arc<InMemoryFsStore>,
}

impl CaseInsensitiveTargetStore {
    fn fold(path: &VolumePath) -> VolumePath {
        if path.is_root() {
            VolumePath::root()
        } else {
            VolumePath::parse(path.as_str().to_ascii_lowercase()).expect("folded path")
        }
    }
}

#[async_trait]
impl FsStore for CaseInsensitiveTargetStore {
    fn capabilities(&self) -> StoreCapabilities {
        self.inner.capabilities()
    }
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        self.inner.stat(&Self::fold(path)).await
    }
    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.list(&Self::fold(prefix)).await
    }
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        self.inner.read(&Self::fold(path)).await
    }
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        self.inner.read_stream(&Self::fold(path)).await
    }
    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        self.inner.write(&Self::fold(path), data, opts).await
    }
    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        self.inner
            .write_stream(&Self::fold(path), stream, size_bytes, opts)
            .await
    }
    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.mkdir(&Self::fold(path)).await
    }
    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()> {
        self.inner
            .rename(&Self::fold(from), &Self::fold(to), overwrite)
            .await
    }
    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        self.inner.copy(&Self::fold(from), &Self::fold(to)).await
    }
    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<i64>,
    ) -> CloudFsResult<bool> {
        self.inner
            .delete(&Self::fold(path), expected_revision)
            .await
    }
    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.remove_all(&Self::fold(path)).await
    }
    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        self.inner.search(query).await
    }
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.find(query).await
    }
}

#[tokio::test]
async fn migrator_fails_closed_on_case_insensitive_collision_and_drains_inflight_on_error() {
    // 1. Two case-distinct files with identical content colliding on a case-insensitive target
    //    must fail post-transfer manifest verification rather than returning `verified: true`.
    let source = Arc::new(InMemoryFsStore::new());
    let _ = source
        .write(
            &VolumePath::parse("Readme.md").expect("valid"),
            Bytes::from_static(b"same"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed Readme.md");
    let _ = source
        .write(
            &VolumePath::parse("README.md").expect("valid"),
            Bytes::from_static(b"same"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed README.md");

    let ci_target = Arc::new(CaseInsensitiveTargetStore {
        inner: Arc::new(InMemoryFsStore::new()),
    });
    let collision_err = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        ci_target as Arc<dyn FsStore>,
        &MigrationOptions {
            verify_checksum: true,
            ..MigrationOptions::default()
        },
        |_| {},
    )
    .await
    .expect_err("case collision must fail verification");
    assert!(matches!(collision_err, CloudFsError::Unavailable { .. }));

    // 2. When one concurrent transfer fails with QuotaExceeded, already-started sibling
    //    transfers must finish their cleanup before `execute()` returns, while queued
    //    files not yet started must never be scheduled.
    struct DrainCheckTarget {
        inner: Arc<InMemoryFsStore>,
        b_started: Arc<tokio::sync::Notify>,
        a_failed: Arc<tokio::sync::Notify>,
        b_cleaned_up: Arc<AtomicBool>,
        c_started: Arc<AtomicBool>,
    }

    #[async_trait]
    impl FsStore for DrainCheckTarget {
        fn capabilities(&self) -> StoreCapabilities {
            self.inner.capabilities()
        }
        async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
            self.inner.stat(path).await
        }
        async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
            self.inner.list(prefix).await
        }
        async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
            self.inner.read(path).await
        }
        async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
            self.inner.read_stream(path).await
        }
        async fn write(
            &self,
            path: &VolumePath,
            data: Bytes,
            opts: WriteOptions,
        ) -> CloudFsResult<WriteResult> {
            match path.as_str() {
                "a.md" => {
                    // Wait until `b.md` is definitely in-flight before failing.
                    self.b_started.notified().await;
                    self.a_failed.notify_one();
                    Err(CloudFsError::QuotaExceeded {
                        message: "quota hit".to_owned(),
                    })
                }
                "b.md" => {
                    self.b_started.notify_one();
                    self.a_failed.notified().await;
                    // Simulates completing an in-flight multipart abort/cleanup step.
                    tokio::task::yield_now().await;
                    self.b_cleaned_up.store(true, Ordering::SeqCst);
                    self.inner.write(path, data, opts).await
                }
                "c.md" => {
                    self.c_started.store(true, Ordering::SeqCst);
                    self.inner.write(path, data, opts).await
                }
                _ => self.inner.write(path, data, opts).await,
            }
        }
        async fn write_stream(
            &self,
            path: &VolumePath,
            stream: ByteStream,
            size_bytes: u64,
            opts: WriteOptions,
        ) -> CloudFsResult<WriteResult> {
            self.inner
                .write_stream(path, stream, size_bytes, opts)
                .await
        }
        async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
            self.inner.mkdir(path).await
        }
        async fn rename(
            &self,
            from: &VolumePath,
            to: &VolumePath,
            overwrite: bool,
        ) -> CloudFsResult<()> {
            self.inner.rename(from, to, overwrite).await
        }
        async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
            self.inner.copy(from, to).await
        }
        async fn delete(
            &self,
            path: &VolumePath,
            expected_revision: Option<i64>,
        ) -> CloudFsResult<bool> {
            self.inner.delete(path, expected_revision).await
        }
        async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
            self.inner.remove_all(path).await
        }
        async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
            self.inner.search(query).await
        }
        async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
            self.inner.find(query).await
        }
    }

    let src3 = Arc::new(InMemoryFsStore::new());
    for name in ["a.md", "b.md", "c.md"] {
        let _ = src3
            .write(
                &VolumePath::parse(name).expect("valid"),
                Bytes::from_static(b"data"),
                WriteOptions::unconditional(),
            )
            .await
            .expect("seed");
    }

    let b_cleaned_up = Arc::new(AtomicBool::new(false));
    let c_started = Arc::new(AtomicBool::new(false));
    let drain_target = Arc::new(DrainCheckTarget {
        inner: Arc::new(InMemoryFsStore::new()),
        b_started: Arc::new(tokio::sync::Notify::new()),
        a_failed: Arc::new(tokio::sync::Notify::new()),
        b_cleaned_up: Arc::clone(&b_cleaned_up),
        c_started: Arc::clone(&c_started),
    });

    let err = VolumeMigrator::execute(
        src3 as Arc<dyn FsStore>,
        drain_target as Arc<dyn FsStore>,
        &MigrationOptions {
            concurrency: 2,
            ..MigrationOptions::default()
        },
        |_| {},
    )
    .await
    .expect_err("a.md must surface QuotaExceeded");

    assert!(matches!(err, CloudFsError::QuotaExceeded { .. }));
    assert!(
        b_cleaned_up.load(Ordering::SeqCst),
        "in-flight transfer must finish cleanup before execute() returns"
    );
    assert!(
        !c_started.load(Ordering::SeqCst),
        "queued transfer must not start after first error"
    );
}
