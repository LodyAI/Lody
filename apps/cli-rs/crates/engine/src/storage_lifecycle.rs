//! Resumable storage lifecycle primitives for [`LoroEngineHub`].
//!
//! Unlike terminal [`LoroEngineHub::suspend_storage`], [`LoroEngineHub::pause_storage`]
//! suspends `RepoEngine` SQLite/index handles and `loro/files.lock` while retaining the
//! process-level `local-writer.sqlite3` exclusive lock so no other writer can claim the
//! directory during suspend or resume.

use std::time::Duration;

use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_repo_engine::{EngineLifecycleState, SuspendOptions, SuspendReport};

pub use loro_repo_engine::SuspendMemoryBudget;

use crate::hub::{LoroEngineHub, map_v2_err};

const DEFAULT_RESUME_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageLifecycleState {
    Active,
    Suspending,
    Suspended,
    Resuming,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoragePauseReport {
    pub already_suspended: bool,
    pub all_storage_released: bool,
    pub directory_lock_released: bool,
    pub failed_namespaces: Vec<String>,
    pub evicted_rooms: usize,
}

impl From<SuspendReport> for StoragePauseReport {
    fn from(report: SuspendReport) -> Self {
        Self {
            already_suspended: report.already_suspended,
            all_storage_released: report.all_storage_released,
            directory_lock_released: report.directory_lock_released,
            failed_namespaces: report.failed_namespaces,
            evicted_rooms: report.evicted_rooms,
        }
    }
}

fn permanently_shut_down() -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        "local storage has been permanently shut down",
    )
}

fn engine_closed() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "local storage engine is closed")
}

impl LoroEngineHub {
    /// Returns the hub's observable storage lifecycle state.
    pub fn storage_lifecycle_state(&self) -> StorageLifecycleState {
        if self.data_dir.is_some()
            && self
                .local_writer_lock
                .try_read()
                .is_ok_and(|guard| guard.is_none())
        {
            return StorageLifecycleState::Closed;
        }
        match self.engine.lifecycle_state() {
            EngineLifecycleState::Active => StorageLifecycleState::Active,
            EngineLifecycleState::Suspending => StorageLifecycleState::Suspending,
            EngineLifecycleState::Suspended => StorageLifecycleState::Suspended,
            EngineLifecycleState::Resuming => StorageLifecycleState::Resuming,
            EngineLifecycleState::Closed => StorageLifecycleState::Closed,
        }
    }

    /// Resumable pause: drains local filesystem writes, suspends `RepoEngine` storage
    /// and `loro/files.lock`, and keeps `local-writer.sqlite3` locked exclusively.
    ///
    /// Fails closed when any namespace or managed directory lock is not released,
    /// leaving the engine suspended/retryable without releasing the single-writer lock.
    pub async fn pause_storage(
        &self,
        drain_timeout: Duration,
        retain: SuspendMemoryBudget,
    ) -> PortResult<StoragePauseReport> {
        let clock = self.clock.read().clone();
        let start = clock.as_ref().map(|clock| clock.now_monotonic_ms());
        let deadline = tokio::time::sleep(drain_timeout).deadline();
        let _lifecycle = tokio::time::timeout_at(deadline, self.storage_lifecycle_lock.lock())
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "storage lifecycle transition timed out before pause",
                )
            })?;
        // Holding the write guard immediately denies new `local_write_permit()` callers
        // across drain and `engine.suspend`. The `Option<LocalWriterLock>` is never taken.
        let writer = tokio::time::timeout_at(deadline, self.local_writer_lock.write())
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "local file writes did not drain before pause timeout",
                )
            })?;
        if self.data_dir.is_some() && writer.is_none() {
            return Err(permanently_shut_down());
        }
        if self.engine.lifecycle_state() == EngineLifecycleState::Closed {
            return Err(engine_closed());
        }
        let remaining = match (clock, start) {
            (Some(clock), Some(start)) => drain_timeout.saturating_sub(Duration::from_millis(
                clock.now_monotonic_ms().elapsed_since(start),
            )),
            // For a standalone hub the outer Tokio deadline still bounds
            // the combined lock wait and engine drain.
            _ => drain_timeout,
        };
        if remaining.is_zero() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "storage pause drain timeout expired",
            ));
        }
        self.flock_sync_cache
            .shutdown(remaining.min(Duration::from_secs(2)))
            .await;
        let opts = SuspendOptions {
            drain_timeout: remaining,
            retain,
        };
        let report = tokio::time::timeout_at(deadline, self.engine.suspend(opts))
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "storage pause timed out while draining repo engine",
                )
            })?
            .map_err(map_v2_err)?;
        if !report.all_storage_released || (writer.is_some() && !report.directory_lock_released) {
            lody_telemetry::tracing::warn!(
                failed_namespaces = report.failed_namespaces.len(),
                all_storage_released = report.all_storage_released,
                directory_lock_released = report.directory_lock_released,
                "pause_storage did not release all storage handles"
            );
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "storage pause did not release all handles",
            ));
        }
        Ok(StoragePauseReport::from(report))
    }

    /// Resumes storage paused by [`Self::pause_storage`] using the default timeout.
    pub async fn resume_storage(&self) -> PortResult<()> {
        self.resume_storage_within(DEFAULT_RESUME_TIMEOUT).await
    }

    /// Resumes storage paused by [`Self::pause_storage`] within `timeout`.
    ///
    /// Safe to retry after a failed resume or timeout; never resurrects a hub whose
    /// terminal [`Self::suspend_storage`] has already released `local-writer.sqlite3`.
    pub async fn resume_storage_within(&self, timeout: Duration) -> PortResult<()> {
        let deadline = tokio::time::sleep(timeout).deadline();
        let _lifecycle = tokio::time::timeout_at(deadline, self.storage_lifecycle_lock.lock())
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "storage lifecycle transition timed out before resume",
                )
            })?;
        let writer = tokio::time::timeout_at(deadline, self.local_writer_lock.write())
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "local writer lock busy during resume",
                )
            })?;
        if self.data_dir.is_some() && writer.is_none() {
            return Err(permanently_shut_down());
        }
        match self.engine.lifecycle_state() {
            EngineLifecycleState::Closed => return Err(engine_closed()),
            EngineLifecycleState::Active => return Ok(()),
            EngineLifecycleState::Suspending
            | EngineLifecycleState::Suspended
            | EngineLifecycleState::Resuming => {}
        }
        tokio::time::timeout_at(deadline, self.engine.resume())
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "storage resume timed out while reopening repo engine",
                )
            })?
            .map_err(map_v2_err)
    }

    /// Trims in-memory rooms according to `budget` without releasing exclusive locks.
    pub fn trim_memory(&self, budget: SuspendMemoryBudget) -> PortResult<usize> {
        if self.engine.lifecycle_state() == EngineLifecycleState::Closed {
            return Err(engine_closed());
        }
        if self.data_dir.is_some()
            && self
                .local_writer_lock
                .try_read()
                .is_ok_and(|guard| guard.is_none())
        {
            return Err(permanently_shut_down());
        }
        Ok(self.engine.trim_memory(budget))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_writer_lock::LocalWriterLock;
    use lody_ports::{LocalWorkspacesPort as _, MachineId, WorkspaceId};

    #[tokio::test]
    async fn pause_and_resume_block_writes_and_preserve_exclusive_writer_lock() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let active = temp.path().join("active");
        let blocked = temp.path().join("blocked");
        std::fs::create_dir(&active).unwrap();
        std::fs::create_dir(&blocked).unwrap();

        let mid = MachineId("m_h5_lifecycle".into());
        let ws = WorkspaceId("lw_h5_active".into());
        let ws2 = WorkspaceId("lw_h5_second".into());
        let hub = LoroEngineHub::open_dir(&data, mid).unwrap();
        hub.create(&ws, &active, "Active").unwrap();
        assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Active);

        // Pausing releases repo storage while preserving the single-writer SQLite lock.
        let report = hub
            .pause_storage(Duration::from_secs(2), SuspendMemoryBudget::EVICT_ALL)
            .await
            .expect("pause_storage succeeds");
        assert!(!report.already_suspended);
        assert!(report.all_storage_released);
        assert!(report.directory_lock_released);
        assert_eq!(
            hub.storage_lifecycle_state(),
            StorageLifecycleState::Suspended
        );

        // Writes are denied while paused.
        assert_eq!(
            hub.local_write_permit().err().expect("writer paused").kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            hub.create(&ws2, &blocked, "Blocked").unwrap_err().kind,
            PortErrorKind::Unavailable
        );

        // Exclusive process writer mutex MUST remain held while paused.
        assert_eq!(
            LocalWriterLock::acquire_exclusive(&data)
                .err()
                .expect("second writer rejected while paused")
                .kind,
            PortErrorKind::Conflict
        );

        // Repeated pause is idempotent.
        let second = hub
            .pause_storage(Duration::from_secs(2), SuspendMemoryBudget::EVICT_ALL)
            .await
            .expect("idempotent pause");
        assert!(second.already_suspended);
        assert!(second.all_storage_released);

        // Resume restores writes and still retains exclusive writer lock.
        hub.resume_storage().await.expect("resume_storage succeeds");
        assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Active);
        hub.resume_storage().await.expect("idempotent resume");
        assert!(hub.local_write_permit().is_ok());
        hub.create(&ws2, &blocked, "Resumed").unwrap();
        assert_eq!(
            LocalWriterLock::acquire_exclusive(&data)
                .err()
                .expect("second writer rejected after resume")
                .kind,
            PortErrorKind::Conflict
        );

        // trim_memory succeeds without dropping locks or suspending storage.
        let _ = hub
            .trim_memory(SuspendMemoryBudget::EVICT_ALL)
            .expect("trim_memory succeeds");
        assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Active);
        assert!(hub.local_write_permit().is_ok());

        // Terminal shutdown releases the writer lock and blocks subsequent pause/resume.
        hub.suspend_storage().await.expect("terminal suspend");
        assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Closed);
        assert!(LocalWriterLock::acquire_exclusive(&data).is_ok());
        assert_eq!(
            hub.pause_storage(Duration::from_secs(1), SuspendMemoryBudget::EVICT_ALL)
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            hub.resume_storage().await.unwrap_err().kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            hub.trim_memory(SuspendMemoryBudget::EVICT_ALL)
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
    }

    #[tokio::test]
    async fn pause_times_out_while_local_write_permit_is_held_without_dropping_lock() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let hub = LoroEngineHub::open_dir(&data, MachineId("m_h5_timeout".into())).unwrap();
        let permit = hub.local_write_permit().expect("permit");

        let err = hub
            .pause_storage(Duration::from_millis(25), SuspendMemoryBudget::EVICT_ALL)
            .await
            .expect_err("pause must time out while write permit held");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Active);
        assert_eq!(
            LocalWriterLock::acquire_exclusive(&data)
                .err()
                .expect("writer lock retained after failed pause")
                .kind,
            PortErrorKind::Conflict
        );

        drop(permit);
        hub.pause_storage(Duration::from_secs(2), SuspendMemoryBudget::EVICT_ALL)
            .await
            .expect("pause succeeds after permit dropped");
        hub.resume_storage().await.expect("resume succeeds");
        hub.suspend_storage().await.expect("terminal suspend");
    }

    #[tokio::test]
    async fn suspend_storage_shuts_down_flock_watcher_and_allows_immediate_reopen() {
        use lody_ports::{DataPlaneRoom, DataPlaneSyncPort as _};

        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let mid = MachineId("m_watcher_reopen".into());
        let ws = WorkspaceId("lw_watcher_reopen".into());

        for cycle in 0..5_u32 {
            let hub = LoroEngineHub::open_dir(&data, mid.clone())
                .unwrap_or_else(|err| panic!("cycle {cycle} open_dir failed: {err}"));
            let value = serde_json::json!(cycle);
            hub.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["m", "probe", "cycle"], &value)],
            )
            .expect("write meta");
            // Exporting a delta spawns the in-process FlockSyncCache watcher holding Arc<RepoEngine>.
            let delta = hub
                .export_room_delta(&ws, &DataPlaneRoom::Meta, None)
                .expect("export room delta");
            assert!(delta.server_version.is_some());
            hub.suspend_storage()
                .await
                .unwrap_or_else(|err| panic!("cycle {cycle} suspend_storage failed: {err}"));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_a_hub_with_a_live_flock_watcher_releases_the_data_directory() {
        use lody_ports::{DataPlaneRoom, DataPlaneSyncPort as _};

        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let mid = MachineId("m_watcher_drop".into());
        let ws = WorkspaceId("lw_watcher_drop".into());

        let hub = LoroEngineHub::open_dir(&data, mid.clone()).expect("open engine");
        let value = serde_json::json!(1);
        hub.flock_put_batch(&ws, &DataPlaneRoom::Meta, &[(&["m", "probe", "v"], &value)])
            .expect("write meta");
        hub.export_room_delta(&ws, &DataPlaneRoom::Meta, None)
            .expect("export room delta");
        // A subscribed room proves the watcher connection is serving before the drop.
        tokio::time::timeout(Duration::from_secs(10), async {
            while !hub.flock_sync_cache.has_active_subscription() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("watcher subscribed");
        drop(hub);

        // The watcher's tasks finish on their own threads, so wait for the lock itself.
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match LoroEngineHub::open_dir(&data, mid.clone()) {
                    Err(err) if err.message().contains("in use by another") => {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    opened => return opened.expect("reopen data directory"),
                }
            }
        })
        .await
        .expect("the dropped hub released its data directory");
    }
}
