#![forbid(unsafe_code)]

use bytes::Bytes;
use cloudfs_core::{
    CloudFsError, FsStore, InMemoryFsStore, MigrationConflictPolicy, MigrationOptions,
    VolumeMigrator, VolumePath, WriteOptions, walk_files,
};
use cloudfs_local::{LocalFsStore, LocalFsStoreConfig};
use std::sync::Arc;
use tempfile::TempDir;

#[cfg(unix)]
#[tokio::test]
async fn local_store_rejects_symlink_escape_for_read_write_and_listing() {
    use std::os::unix::fs::symlink;

    let outside = TempDir::new().expect("outside tempdir");
    let secret_file = outside.path().join("host-secret.txt");
    std::fs::write(&secret_file, b"do-not-read").expect("write outside secret");

    let volume_dir = TempDir::new().expect("volume tempdir");
    symlink(&secret_file, volume_dir.path().join("escape.txt")).expect("create file symlink");
    symlink(outside.path(), volume_dir.path().join("escape-dir")).expect("create dir symlink");

    let store = LocalFsStore::open(LocalFsStoreConfig::new(volume_dir.path())).expect("open store");
    let escape_file = VolumePath::parse("escape.txt").expect("valid");
    let escape_nested = VolumePath::parse("escape-dir/host-secret.txt").expect("valid");

    assert!(matches!(
        store.read(&escape_file).await,
        Err(CloudFsError::InvalidPath { .. })
    ));
    assert!(matches!(
        store
            .write(
                &escape_file,
                Bytes::from_static(b"pwn"),
                WriteOptions::unconditional()
            )
            .await,
        Err(CloudFsError::InvalidPath { .. })
    ));
    assert!(matches!(
        store.read(&escape_nested).await,
        Err(CloudFsError::InvalidPath { .. })
    ));
    assert!(matches!(
        store.delete(&escape_file, None).await,
        Err(CloudFsError::InvalidPath { .. })
    ));

    // Directory listings and walks must never surface symlink targets.
    let entries = walk_files(&store, &VolumePath::root()).await.expect("walk");
    assert!(entries.is_empty());

    // Outside file must remain untouched.
    assert_eq!(
        std::fs::read(&secret_file).expect("read outside"),
        b"do-not-read"
    );
}

#[tokio::test]
async fn local_store_cas_create_only_and_external_edit_invalidation() {
    let dir = TempDir::new().expect("tempdir");
    let state_dir = TempDir::new().expect("state tempdir");
    let state_file = state_dir.path().join("revisions.json");

    // Pre-existing untracked file on disk must have effective revision >= 1.
    let path = VolumePath::parse("MEMORY.md").expect("valid");
    std::fs::write(dir.path().join("MEMORY.md"), b"initial").expect("seed disk file");

    let store = LocalFsStore::open(
        LocalFsStoreConfig::new(dir.path()).with_revision_state_path(&state_file),
    )
    .expect("open store");

    let err = store
        .write(
            &path,
            Bytes::from_static(b"clobber"),
            WriteOptions::create_only(),
        )
        .await
        .expect_err("create_only must reject pre-existing file");
    assert!(matches!(err, CloudFsError::RevisionConflict { .. }));

    let stat = store.stat(&path).await.expect("stat");
    let rev = stat.revision.expect("regular file has revision");
    assert!(rev.get() >= 1);

    let updated = store
        .write(
            &path,
            Bytes::from_static(b"v2"),
            WriteOptions::if_revision(rev),
        )
        .await
        .expect("matching CAS succeeds");
    let updated_rev = updated.revision.expect("local write returns revision");

    // Out-of-band external disk edit invalidates the recorded revision.
    std::fs::write(dir.path().join("MEMORY.md"), b"external-edit").expect("external write");
    let stale_err = store
        .write(
            &path,
            Bytes::from_static(b"stale-overwrite"),
            WriteOptions::if_revision(updated_rev),
        )
        .await
        .expect_err("stale CAS after external edit must fail closed");
    assert!(matches!(stale_err, CloudFsError::RevisionConflict { .. }));

    // Sidecar revision ledger lives outside root_dir so root_dir stays clean.
    assert!(state_file.exists());
    let listed = store.list(&VolumePath::root()).await.expect("list root");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].path, path);

    // Local `stat()` never returns potentially stale cached digests; re-migrating over an
    // equal-length externally altered target file must repair it instead of falsely skipping.
    assert!(store.stat(&path).await.expect("stat").sha256.is_none());
    let cloud_src = Arc::new(InMemoryFsStore::new());
    let _ = cloud_src
        .write(
            &VolumePath::parse("sync.txt").expect("valid"),
            Bytes::from_static(b"RIGHT"),
            WriteOptions::unconditional(),
        )
        .await
        .expect("seed cloud");
    let local_dst = Arc::new(store);
    let _ = VolumeMigrator::execute(
        Arc::clone(&cloud_src) as Arc<dyn FsStore>,
        Arc::clone(&local_dst) as Arc<dyn FsStore>,
        &MigrationOptions::default(),
        |_| {},
    )
    .await
    .expect("initial migration");
    std::fs::write(dir.path().join("sync.txt"), b"WRONG").expect("corrupt equal-length disk copy");
    let report = VolumeMigrator::execute(
        Arc::clone(&cloud_src) as Arc<dyn FsStore>,
        Arc::clone(&local_dst) as Arc<dyn FsStore>,
        &MigrationOptions {
            conflict_policy: MigrationConflictPolicy::SkipIdentical,
            verify_checksum: true,
            ..MigrationOptions::default()
        },
        |_| {},
    )
    .await
    .expect("re-migration repairs modified target");
    assert_eq!(report.transferred_files, 1);
    assert_eq!(report.skipped_identical, 0);
    assert_eq!(
        std::fs::read(dir.path().join("sync.txt")).expect("read repaired"),
        b"RIGHT"
    );
}
