#![forbid(unsafe_code)]

use async_trait::async_trait;
use bytes::Bytes;
use cloudfs_core::{
    ByteStream, CloudFsError, CloudFsResult, FileContent, FileEntry, FileStat, FindQuery, FsStore,
    InMemoryFsStore, MigrationConflictPolicy, MigrationOptions, Revision, SearchHit, SearchQuery,
    SecretString, TiDbFsTarget, VolumeMigrator, VolumePath, VolumeTarget, WriteOptions,
    WriteResult,
};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use url::Url;

type WriteHook = Box<
    dyn Fn(
            Arc<InMemoryFsStore>,
            VolumePath,
            Bytes,
            WriteOptions,
        ) -> Pin<Box<dyn Future<Output = CloudFsResult<WriteResult>> + Send>>
        + Send
        + Sync,
>;

/// Reusable test wrapper over [`InMemoryFsStore`] with optional path folding, missing-root,
/// stripped `stat().sha256`, and custom `write` fault hooks.
struct HookedFsStore {
    inner: Arc<InMemoryFsStore>,
    fold_ascii_lower: bool,
    missing_root: bool,
    omit_stat_sha256: bool,
    on_write: Option<WriteHook>,
}

impl HookedFsStore {
    fn new(inner: Arc<InMemoryFsStore>) -> Self {
        Self {
            inner,
            fold_ascii_lower: false,
            missing_root: false,
            omit_stat_sha256: false,
            on_write: None,
        }
    }

    fn map_path(&self, path: &VolumePath) -> VolumePath {
        if !self.fold_ascii_lower || path.is_root() {
            return path.clone();
        }
        VolumePath::parse(path.as_str().to_ascii_lowercase()).expect("folded path")
    }
}

#[async_trait]
impl FsStore for HookedFsStore {
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        if self.missing_root {
            return Err(CloudFsError::NotFound {
                path: path.to_string(),
            });
        }
        let mut s = self.inner.stat(&self.map_path(path)).await?;
        if self.omit_stat_sha256 {
            s.sha256 = None;
        }
        Ok(s)
    }
    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        if self.missing_root {
            return Err(CloudFsError::NotFound {
                path: prefix.to_string(),
            });
        }
        self.inner.list(&self.map_path(prefix)).await
    }
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        self.inner.read(&self.map_path(path)).await
    }
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        self.inner.read_stream(&self.map_path(path)).await
    }
    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let mapped = self.map_path(path);
        if let Some(ref hook) = self.on_write {
            return hook(Arc::clone(&self.inner), mapped, data, opts).await;
        }
        self.inner.write(&mapped, data, opts).await
    }
    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        self.inner
            .write_stream(&self.map_path(path), stream, size_bytes, opts)
            .await
    }
    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.mkdir(&self.map_path(path)).await
    }
    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()> {
        self.inner
            .rename(&self.map_path(from), &self.map_path(to), overwrite)
            .await
    }
    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        self.inner
            .copy(&self.map_path(from), &self.map_path(to))
            .await
    }
    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<Revision>,
    ) -> CloudFsResult<bool> {
        self.inner
            .delete(&self.map_path(path), expected_revision)
            .await
    }
    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        self.inner.remove_all(&self.map_path(path)).await
    }
    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        self.inner.search(query).await
    }
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        self.inner.find(query).await
    }
}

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

    let deserialized: Result<VolumePath, _> = serde_json::from_str(r#""../escape.txt""#);
    assert!(deserialized.is_err());
}

#[test]
fn tidbfs_target_enforces_endpoint_invariants_at_construction_and_deserialization() {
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

    // Deserializing untrusted JSON must enforce the same regional endpoint invariant.
    let bad_global_json =
        r#"{"region":"aws-us-east-1","endpoint":"https://api.drive9.ai","root_prefix":""}"#;
    assert!(serde_json::from_str::<TiDbFsTarget>(bad_global_json).is_err());
    let bad_http_json = r#"{"region":"aws-us-east-1","endpoint":"http://aws-us-east-1.drive9.ai","root_prefix":""}"#;
    assert!(serde_json::from_str::<TiDbFsTarget>(bad_http_json).is_err());

    let secret = SecretString::new("d9_super_secret_token");
    assert!(!format!("{secret:?}").contains("d9_super_secret_token"));
    assert!(!format!("{secret}").contains("d9_super_secret_token"));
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
    let writes = Arc::new(AtomicUsize::new(0));
    let armed = Arc::new(AtomicBool::new(true));
    let writes_hook = Arc::clone(&writes);
    let armed_hook = Arc::clone(&armed);

    let mut faulting_target = HookedFsStore::new(Arc::clone(&target_inner));
    faulting_target.on_write = Some(Box::new(move |inner, path, data, opts| {
        let writes = Arc::clone(&writes_hook);
        let armed = Arc::clone(&armed_hook);
        Box::pin(async move {
            let count = writes.fetch_add(1, Ordering::SeqCst);
            if armed.load(Ordering::SeqCst) && count >= 1 {
                return Err(CloudFsError::QuotaExceeded {
                    message: "simulated quota limit reached".to_owned(),
                });
            }
            inner.write(&path, data, opts).await
        })
    }));
    let faulting_target = Arc::new(faulting_target);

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
    armed.store(false, Ordering::SeqCst);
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

#[tokio::test]
async fn migrator_fails_closed_on_missing_source_and_corrupted_target_bytes() {
    let mut missing = HookedFsStore::new(Arc::new(InMemoryFsStore::new()));
    missing.missing_root = true;

    let target = Arc::new(InMemoryFsStore::new());
    let missing_err = VolumeMigrator::execute(
        Arc::new(missing) as Arc<dyn FsStore>,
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

    let mut corrupting = HookedFsStore::new(Arc::new(InMemoryFsStore::new()));
    corrupting.omit_stat_sha256 = true;
    corrupting.on_write = Some(Box::new(|inner, path, data, opts| {
        Box::pin(async move {
            let corrupted = Bytes::from(vec![b'X'; data.len()]);
            let mut res = inner.write(&path, corrupted, opts).await?;
            res.sha256 = None;
            Ok(res)
        })
    }));
    let verify_err = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        Arc::new(corrupting) as Arc<dyn FsStore>,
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

    let mut ci_target = HookedFsStore::new(Arc::new(InMemoryFsStore::new()));
    ci_target.fold_ascii_lower = true;
    let collision_err = VolumeMigrator::execute(
        Arc::clone(&source) as Arc<dyn FsStore>,
        Arc::new(ci_target) as Arc<dyn FsStore>,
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

    let b_started = Arc::new(tokio::sync::Notify::new());
    let a_failed = Arc::new(tokio::sync::Notify::new());
    let b_cleaned_up = Arc::new(AtomicBool::new(false));
    let c_started = Arc::new(AtomicBool::new(false));

    let b_started_h = Arc::clone(&b_started);
    let a_failed_h = Arc::clone(&a_failed);
    let b_cleaned_up_h = Arc::clone(&b_cleaned_up);
    let c_started_h = Arc::clone(&c_started);

    let mut drain_target = HookedFsStore::new(Arc::new(InMemoryFsStore::new()));
    drain_target.on_write = Some(Box::new(move |inner, path, data, opts| {
        let b_started = Arc::clone(&b_started_h);
        let a_failed = Arc::clone(&a_failed_h);
        let b_cleaned_up = Arc::clone(&b_cleaned_up_h);
        let c_started = Arc::clone(&c_started_h);
        Box::pin(async move {
            match path.as_str() {
                "a.md" => {
                    b_started.notified().await;
                    a_failed.notify_one();
                    Err(CloudFsError::QuotaExceeded {
                        message: "quota hit".to_owned(),
                    })
                }
                "b.md" => {
                    b_started.notify_one();
                    a_failed.notified().await;
                    tokio::task::yield_now().await;
                    b_cleaned_up.store(true, Ordering::SeqCst);
                    inner.write(&path, data, opts).await
                }
                "c.md" => {
                    c_started.store(true, Ordering::SeqCst);
                    inner.write(&path, data, opts).await
                }
                _ => inner.write(&path, data, opts).await,
            }
        })
    }));

    let err = VolumeMigrator::execute(
        src3 as Arc<dyn FsStore>,
        Arc::new(drain_target) as Arc<dyn FsStore>,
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
