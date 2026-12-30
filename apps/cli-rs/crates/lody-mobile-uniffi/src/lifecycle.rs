//! Storage transitions under MobileLodyClient::lifecycle_op_lock. Only the
//! instance owner may release shared stores. A scene owns no storage locks.
use crate::{MobileClientError, MobileLodyClient};
use loro_repo_engine::{EngineLifecycleState, SuspendMemoryBudget, SuspendOptions};
use std::time::{Duration, Instant};

impl MobileLodyClient {
    /// Always attempt both owners, including on expiration. The engine can
    /// return Ok(Suspended) with failed namespaces and files.lock still held.
    /// The key store can be marked suspended even when its checkpoint failed.
    pub(super) fn release_storage(
        &self,
        deadline: Instant,
        retain: SuspendMemoryBudget,
    ) -> Result<(), MobileClientError> {
        let remaining =
            deadline.saturating_duration_since(self.system_clock.deadline_after(Duration::ZERO));
        let repo = self.block_on_runtime(self.repo_engine.suspend(SuspendOptions {
            drain_timeout: remaining,
            retain,
        }));
        let keys = self.production_plan.e2ee_store.suspend_storage(deadline);
        let documents_released = matches!(
            &repo, Ok(Ok(report)) if report.all_storage_released && report.directory_lock_released
        );
        let keys_released = keys.is_ok() && self.production_plan.e2ee_store.is_suspended();
        tracing::debug!(
            documents_released,
            keys_released,
            "mobile storage suspension"
        );
        match (documents_released, keys_released) {
            (true, true) => Ok(()),
            (false, false) => Err(MobileClientError::unavailable(
                "RepoEngine and SqliteE2eeStore release unconfirmed",
            )),
            (false, true) => Err(MobileClientError::unavailable(
                "RepoEngine storage or directory lock release unconfirmed",
            )),
            (true, false) => Err(MobileClientError::unavailable(
                "SqliteE2eeStore release unconfirmed",
            )),
        }
    }

    /// RepoEngine reacquires files.lock before reopening namespaces. Do not
    /// open a second writer or publish readiness after a failed acquisition.
    pub(super) fn resume_storage(&self) -> Result<(), MobileClientError> {
        if self.repo_engine.lifecycle_state() != EngineLifecycleState::Active {
            self.block_on_runtime(self.repo_engine.resume())?
                .map_err(|_| MobileClientError::unavailable("RepoEngine resume failed"))?;
        }
        if self.repo_engine.lifecycle_state() != EngineLifecycleState::Active {
            return Err(MobileClientError::unavailable("RepoEngine is not active"));
        }
        let store = &self.production_plan.e2ee_store;
        if store.is_suspended() && store.resume_storage().is_err() {
            // Release the newly reacquired document lock even when the other
            // store cannot be reopened. The next explicit resume may retry.
            self.release_storage(
                self.system_clock.deadline_after(Duration::ZERO),
                SuspendMemoryBudget::MOBILE_BACKGROUND,
            )?;
            return Err(MobileClientError::unavailable(
                "SqliteE2eeStore resume failed",
            ));
        }
        Ok(())
    }
}
