//! Reads the latest ledger and records how each read ended, so that the remote-authority
//! limits of `specs/e2ee/execution-freshness-outage.md` know how old the ledger is.

use super::recovery::restore_ledger_view_from_cbor;
use super::{E2eeMachineLifecycleController, LedgerView, ManagedWorkspace};
use crate::e2ee_ledger_read::{LedgerReadFailure, LedgerReadReport};
use lody_core::e2ee::ledger_authority::{LatestReadOutcome, LedgerAuthority};
use lody_ports::WorkspaceId;
use lody_telemetry::ResultObserveExt as _;
use loro_e2ee::{CustodyScope, RuntimeError, to_lower_hex};
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

/// A latest read that takes longer than this counts as unanswered.
const LATEST_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// How often one read starts over because the ledger grew while it was paged.
const MAX_READ_RESTARTS: usize = 5;

impl E2eeMachineLifecycleController {
    /// The record of latest ledger reads that bounds remote requests.
    #[must_use]
    pub fn ledger_authority(&self) -> &Arc<LedgerAuthority> {
        &self.ledger_authority
    }

    /// Whether a workspace works from the verified ledger on this machine because the latest
    /// one cannot be read.
    pub(super) fn is_access_unconfirmed(&self, workspace_id: &str) -> bool {
        self.ledger_authority
            .is_window_in_use(&WorkspaceId(workspace_id.to_owned()))
    }

    pub(super) fn workspace_lock(&self, workspace_id: &str) -> Arc<AsyncMutex<()>> {
        let mut guard = self.ws_locks.lock();
        guard
            .entry(workspace_id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// Reads and verifies the latest ledger of a workspace whose lock the caller holds.
    pub(super) async fn read_ledger_recorded(
        &self,
        slot: &Mutex<ManagedWorkspace>,
    ) -> Result<Option<(LedgerView, u32)>, RuntimeError> {
        let (workspace_id, genesis, runtime, backend) = {
            let guard = slot.lock();
            (
                WorkspaceId(guard.workspace_id.clone()),
                guard.genesis_hash,
                Arc::clone(&guard.runtime),
                Arc::clone(&guard.e2ee_backend),
            )
        };
        let started_mono = self.cfg.clock.now_monotonic_ms().as_u64();
        let read = self.ledger_authority.begin_read(&workspace_id, genesis);
        let mut restarts = 0;
        let (result, report) = loop {
            backend.begin_ledger_read();
            let result = runtime.sync_ledger().await.map(|state| state.epoch);
            let report = backend.ledger_read_report();
            if report.failure != Some(LedgerReadFailure::HeadAdvanced)
                || restarts == MAX_READ_RESTARTS
            {
                break (result, report);
            }
            restarts += 1;
        };
        let verified = match (&result, report.failure) {
            (Ok(_) | Err(RuntimeError::Keyring(_)), None) => {
                self.matching_stored_ledger(slot, &report)
            }
            _ => None,
        };
        let outcome = match report.failure {
            Some(LedgerReadFailure::Unanswered) => LatestReadOutcome::Unanswered,
            Some(LedgerReadFailure::HeadAdvanced) => LatestReadOutcome::Inconclusive,
            // The verified ledger is stored before its keys are applied, so a key failure
            // does not undo the read.
            None if verified.is_some() => LatestReadOutcome::Confirmed,
            Some(LedgerReadFailure::Refused) | None => LatestReadOutcome::Refused,
        };
        self.ledger_authority.finish_read(read, outcome);
        if result.is_ok() {
            self.record_authority_confirmed(&workspace_id.0, started_mono);
        }
        result.map(|epoch| verified.map(|view| (view, epoch)))
    }

    /// Return only the verified ledger matching this read's exact checkpoint.
    fn matching_stored_ledger(
        &self,
        slot: &Mutex<ManagedWorkspace>,
        report: &LedgerReadReport,
    ) -> Option<LedgerView> {
        let checkpoint = report.checkpoint.as_ref()?;
        let (genesis, store) = {
            let guard = slot.lock();
            (guard.genesis_hash, Arc::clone(&guard.store))
        };
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis,
        };
        store
            .load_sync(&scope)
            .warn_on_err("e2ee_machine_controller.latest_read_store")
            .flatten()
            .and_then(|stored| {
                restore_ledger_view_from_cbor(&stored.ledger_checkpoint_cbor)
                    .warn_on_err("e2ee_machine_controller.latest_read_ledger")
            })
            .filter(|view| {
                view.genesis() == genesis
                    && view.length() == checkpoint.length
                    && to_lower_hex(&view.head()) == checkpoint.head_hash
            })
    }

    /// Reads the latest ledger for a waiting remote request, or joins the read in progress.
    /// The caller learns the result from [`Self::ledger_authority`].
    pub async fn read_latest_ledger(self: &Arc<Self>, workspace_id: &str) {
        let Some(genesis) = self
            .workspaces
            .read()
            .get(workspace_id)
            .map(|slot| slot.lock().genesis_hash)
        else {
            return;
        };
        let id = WorkspaceId(workspace_id.to_owned());
        let waiting = self.ledger_authority.begin_read(&id, genesis);
        let before = self.ledger_authority.finished_reads(&id, genesis);
        // Runs detached: a caller that gives up must not cut a ledger sync short.
        let read = lody_task_scope::spawn_tracked_named("backend.e2ee_latest_read", {
            let controller = Arc::clone(self);
            let id = id.clone();
            async move {
                controller.read_unless_done(&id, genesis, before).await;
            }
        });
        let outcome = match tokio::time::timeout(LATEST_READ_TIMEOUT, read).await {
            Ok(joined) => {
                joined.warn_on_err("e2ee_machine_controller.latest_read_task");
                // Nothing was recorded: the read could not run on this machine.
                LatestReadOutcome::Refused
            }
            Err(_) => LatestReadOutcome::Unanswered,
        };
        if self.ledger_authority.finished_reads(&id, genesis) == before {
            self.ledger_authority.finish_read(waiting, outcome);
        }
    }

    async fn read_unless_done(&self, workspace_id: &WorkspaceId, genesis: [u8; 32], before: u64) {
        let ws_lock = self.workspace_lock(&workspace_id.0);
        let _gate = ws_lock.lock().await;
        if self.ledger_authority.finished_reads(workspace_id, genesis) != before {
            return;
        }
        let Some(slot) = self.workspaces.read().get(&workspace_id.0).cloned() else {
            return;
        };
        let (account_id, current_genesis) = {
            let guard = slot.lock();
            (guard.account_id.clone(), guard.genesis_hash)
        };
        let removed = self
            .cfg
            .wipe_fence
            .is_removed(&account_id, &workspace_id.0)
            .await
            .warn_on_err("e2ee_machine_controller.latest_read_fence");
        if current_genesis != genesis || removed != Some(false) {
            return;
        }
        // The sync cycle acts on upgrades, wipes and new keys; this only refreshes authority.
        self.read_ledger_recorded(&slot)
            .await
            .map(drop)
            .log_debug_if_err("e2ee_machine_controller.latest_read");
    }
}
