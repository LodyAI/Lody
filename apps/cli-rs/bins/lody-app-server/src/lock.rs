pub use lody_runtime::lock::{
    DataDirGuard, DataDirLock, DataDirLockConflict, DataDirLockError,
    ERROR_CODE_LOCKED_LEGACY_OR_OTHER, ERROR_CODE_LOCKED_SAME_OR_NEWER, ExclusiveFileLock,
    LockConflictKind, LockHolderMetadata, compare_semver, data_dir_lock_path, ensure_private_dir,
    socket_lock_path,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::AppServerEndpointMetadata;
    use std::cmp::Ordering;
    use std::fs;

    #[test]
    fn semver_ordering_distinguishes_older_same_and_newer() {
        assert_eq!(compare_semver("0.1.0", "0.1.0"), Ordering::Equal);
        assert_eq!(compare_semver("0.2.0", "0.1.0"), Ordering::Greater);
        assert_eq!(compare_semver("0.0.9", "0.1.0"), Ordering::Less);
        assert_eq!(compare_semver("1.0.0", "1.0.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_semver("1.0.0-alpha", "1.0.0-beta"), Ordering::Less);
    }

    #[test]
    fn data_dir_lock_distinguishes_same_newer_older_and_external_daemon_holders() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lock_path = data_dir_lock_path(dir.path());
        let held = ExclusiveFileLock::try_acquire(&lock_path)
            .expect("try acquire")
            .expect("first lock succeeds");

        // 1. Same/newer app-server holder metadata.
        let same_meta = AppServerEndpointMetadata {
            pid: 4242,
            endpoint: "unix:///tmp/same.sock".to_string(),
            protocol_version: 1,
            version: "0.2.0".to_string(),
            transport: "raw-pipe-v1".to_string(),
        };
        AppServerEndpointMetadata::write_atomic(dir.path(), &same_meta).expect("write meta");
        let conflict = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .err()
            .expect("second lock must conflict");
        let c = conflict.as_conflict().expect("conflict details");
        assert_eq!(c.kind, LockConflictKind::SameOrNewerAppServer);
        assert_eq!(c.error_code, ERROR_CODE_LOCKED_SAME_OR_NEWER);
        let holder = c.holder.as_ref().expect("holder metadata");
        assert_eq!(holder.version.as_deref(), Some("0.2.0"));
        assert_eq!(holder.protocol_version, Some(1));
        assert_eq!(holder.pipe_path.as_deref(), Some("unix:///tmp/same.sock"));

        // 2. Older app-server holder metadata.
        let older_meta = AppServerEndpointMetadata {
            pid: 4243,
            endpoint: "unix:///tmp/old.sock".to_string(),
            protocol_version: 1,
            version: "0.0.9".to_string(),
            transport: "raw-pipe-v1".to_string(),
        };
        AppServerEndpointMetadata::write_atomic(dir.path(), &older_meta).expect("write older meta");
        let older_conflict = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .err()
            .expect("older lock must conflict");
        let oc = older_conflict.as_conflict().expect("older details");
        assert_eq!(oc.kind, LockConflictKind::LegacyOrOtherImplementation);
        assert_eq!(oc.error_code, ERROR_CODE_LOCKED_LEGACY_OR_OTHER);

        drop(held);
        AppServerEndpointMetadata::remove_if_pid(dir.path(), 4243);

        // 3. External daemon lock (online-host.lock) blocks startup with LegacyOrOtherImplementation.
        let locks_dir = dir.path().join("locks");
        let ext_lock = ExclusiveFileLock::try_acquire(&locks_dir.join("online-host.lock"))
            .expect("acquire external")
            .expect("external lock ok");
        fs::create_dir_all(dir.path().join("run")).expect("mkdir run");
        fs::write(
            dir.path().join("run").join("daemon.json"),
            r#"{"pid":7777,"version":"0.115.0","socketPath":"/tmp/node-daemon.sock"}"#,
        )
        .expect("write daemon.json");
        let ext_err = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .err()
            .expect("external daemon lock must fail closed");
        let ec = ext_err.as_conflict().expect("external conflict");
        assert_eq!(ec.kind, LockConflictKind::LegacyOrOtherImplementation);
        assert_eq!(ec.error_code, ERROR_CODE_LOCKED_LEGACY_OR_OTHER);
        assert_eq!(
            ec.holder.as_ref().and_then(|h| h.version.as_deref()),
            Some("0.115.0")
        );
        assert_eq!(
            ec.holder.as_ref().and_then(|h| h.pipe_path.as_deref()),
            Some("/tmp/node-daemon.sock")
        );

        drop(ext_lock);

        // 4. Stale daemon.json without an active lock or live socket must NOT block takeover.
        let acquired = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .expect("stale daemon.json must allow clean takeover");
        assert_eq!(acquired.lock_path(), lock_path);
    }
}
