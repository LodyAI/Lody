//! UI-independent background owner for post-seal owed Roost dispatches (`disp:`, `qst:`, `crt:`,
//! and unconfirmed `supp:` uploads).
//!
//! Lifecycle contract:
//! - Owned by [`LodyClientRuntime`], independent of any UI window or `WorkspaceSessionCoordinator`
//!   open-session registry (recovers sessions that are never opened after restart).
//! - Triggers on startup, workspace mount/connect/attach, remote-health recovery, and capped
//!   exponential backoff with NO retry count limit.
//! - Normal app shutdown (`stop_all`) cancels background tasks while preserving durable disk state
//!   for recovery on next restart.
//! - Logout, account switch, workspace detach/removal, and device revocation cancel tasks AND
//!   wipe both `pending-roost-dispatches/` index files and `lody_mc_supp_v1` `disp:`/`qst:`/`crt:`
//!   records.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use lody_core::LodyControlBackend;
use lody_mobile_projection::{doc_fields_from_meta, mq_item_matches_id, session_present};
use lody_ports::{
    ClockPort, DataPlaneRoom, PortErrorKind, PortResult, SessionId, WorkspaceId,
    WorkspaceSecurityMode, is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::repo_meta::{set_doc_meta_field, upsert_doc};
use loro_repo_client::loro_repo_types::{
    ProtectFailureKind, RemoteHealthState, RoomKey, RoomKind, RoomUploadFailureKind,
    WritePrecondition,
};
use loro_repo_client::{Namespace, NamespaceConfig, ReadMode, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use tokio::sync::{Notify, broadcast};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::catalog_sync::CatalogSyncHub;
use crate::commands::is_precondition_failed;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
use crate::error::{is_streams_http_403_client_err, push_rooms};
use crate::owed_dispatch::{
    OwedSessionIndex, OwedWriteGuard, PendingCreateRowRecord, PendingQueueStampRecord,
    clear_all_owed_records_for_session, load_pending_create_rows, load_pending_queue_stamps,
    mark_unconfirmed_uploads_rejected_403, remove_pending_create_row, remove_pending_queue_stamp,
};
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{
    DEFAULT_REMOTE_ID, session_doc, session_doc_id, session_roost_id, wire_value_from_json,
};
use crate::roost_index_client::{
    PendingRoostDispatchRecord, clear_room_unconfirmed_uploads_matching,
    ensure_client_roost_index_caught_up, load_pending_roost_dispatches, load_unconfirmed_uploads,
    read_biz_entries_batch, remove_pending_roost_dispatch, roost_supersessions_sealed,
    take_burned_primary,
};
use crate::rpc::roost_access::{CustodyVerdict, is_doc_soft_deleted, resolve_e2ee_custody_state};
use crate::rpc::roost_write::{
    meta_fields_mark_turn_retired, read_recorded_once_turn_id, remove_mq_item_doc_cas,
    roost_binding_key_b64,
};
use crate::rpc::{load_meta_docs_cas_with_client, read_session_doc_root, roost_owner_hex};
use crate::session_sync_recovery::{
    PendingDispatchMetaAction, SessionSyncHub, find_workspace_remote_status,
    is_workspace_remote_degraded, publish_pending_dispatch_meta_cas_with_client,
};

const DEFAULT_BACKOFF_BASE_MS: u64 = 1_000;
const DEFAULT_BACKOFF_MAX_MS: u64 = 30_000;
const OWED_PUSH_TIMEOUT_MS: u64 = 10_000;
const OWED_CAS_RETRIES: usize = 8;
const REMOTE_OBSERVER_RESUBSCRIBE_BASE_MS: u64 = 250;
const REMOTE_OBSERVER_RESUBSCRIBE_MAX_MS: u64 = 10_000;

/// Configurable capped exponential backoff for [`OwedDispatchOwner`] (unlimited retry count).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OwedBackoffConfig {
    pub base_ms: u64,
    pub max_ms: u64,
}

impl Default for OwedBackoffConfig {
    fn default() -> Self {
        Self {
            base_ms: DEFAULT_BACKOFF_BASE_MS,
            max_ms: DEFAULT_BACKOFF_MAX_MS,
        }
    }
}

impl OwedBackoffConfig {
    pub(crate) fn delay_for_attempt(self, attempt: u32) -> Duration {
        let base = self.base_ms.max(1);
        let max = self.max_ms.max(base);
        let shift = attempt.min(16);
        let ms = base.saturating_mul(1u64 << shift).min(max);
        Duration::from_millis(ms)
    }
}

/// Shared non-circular handles allowing [`OwedDispatchOwner`] to run independently of any UI
/// window or open-session coordinator.
#[derive(Clone)]
pub(crate) struct OwedRuntimeHandles {
    pub repo_client: Arc<RepoClient>,
    pub e2ee_engine: Arc<dyn ClientE2eeEngine>,
    pub clock: Arc<dyn ClockPort>,
    pub catalog_sync: Arc<CatalogSyncHub>,
    pub session_sync: Arc<SessionSyncHub>,
    pub role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    pub default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    pub control_backend: Arc<RwLock<Arc<dyn LodyControlBackend>>>,
    pub local_edits: broadcast::Sender<(WorkspaceId, DataPlaneRoom)>,
    pub running: Arc<AtomicBool>,
    pub read_only_offline: Arc<AtomicBool>,
    pub attached_namespaces: Arc<RwLock<BTreeMap<WorkspaceId, Namespace>>>,
}

impl OwedRuntimeHandles {
    fn is_running(&self) -> bool {
        self.running.load(Ordering::Acquire)
    }

    fn is_offline(&self) -> bool {
        self.read_only_offline.load(Ordering::Acquire)
    }

    fn role_policy_for(&self, ws: &WorkspaceId) -> WorkspaceRolePolicy {
        self.role_policies
            .read()
            .get(ws)
            .copied()
            .unwrap_or_else(|| *self.default_role_policy.read())
    }

    fn is_read_only_role(&self, ws: &WorkspaceId) -> bool {
        self.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole
    }

    fn is_receive_halted(&self, ws: &WorkspaceId, ns: &Namespace) -> bool {
        ns.is_receive_halted()
            || self
                .session_sync
                .get_workspace(ws)
                .is_some_and(|c| c.is_workspace_receive_halted())
    }

    fn is_encrypted(&self, ws: &WorkspaceId) -> bool {
        matches!(
            self.e2ee_engine.workspace_security_mode(ws),
            WorkspaceSecurityMode::Encrypted { .. }
        )
    }

    fn now_ms(&self) -> u64 {
        self.clock.now_epoch_ms().as_u64()
    }

    fn note_local_edit(&self, ws: &WorkspaceId, room: DataPlaneRoom) {
        drop(self.local_edits.send((ws.clone(), room)));
    }

    async fn resolve_local_owner_hex(&self) -> Option<String> {
        let reply = self
            .e2ee_engine
            .execute_s5_rpc(crate::e2ee_runtime::ROOST_WRITER_OWNER, json!({}))
            .await
            .ok()?;
        let owner_b64 = reply.get("ownerB64").and_then(Value::as_str)?.trim();
        roost_owner_hex(owner_b64).ok()
    }

    fn in_flight_uploads(&self, ws: &WorkspaceId, sid: &SessionId) -> HashSet<String> {
        self.session_sync
            .get_workspace(ws)
            .map(|coord| coord.in_flight_uploads_for(sid))
            .unwrap_or_default()
    }

    async fn flush_catalog_best_effort(&self, ws: &WorkspaceId, sid: Option<&SessionId>) {
        let Some(cat) = self.catalog_sync.get_workspace(ws) else {
            return;
        };
        let res = match sid {
            Some(sid) => cat.flush_session_after_mutation(sid).await,
            None => cat.flush_after_mutation().await,
        };
        if let Err(err) = res {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                error = %err,
                "catalog flush after owed dispatch confirmation failed"
            );
        }
    }
}

/// A parked worker still rescans at this pace, covering wakeups nobody sends: a foreground send
/// dropped halfway, an encrypted workspace unlocked later, or an index file briefly unreadable.
const IDLE_RESCAN: std::time::Duration = std::time::Duration::from_secs(60);

struct WorkspaceOwedWorker {
    cancel: CancellationToken,
    wake: Arc<Notify>,
    schedule: Arc<Notify>,
    observer: Option<JoinHandle<()>>,
    worker: Option<JoinHandle<()>>,
}

impl WorkspaceOwedWorker {
    /// A worker that panicked or returned must be replaced, or owed messages wait for a restart.
    fn is_alive(&self) -> bool {
        !self.cancel.is_cancelled() && self.worker.as_ref().is_some_and(|w| !w.is_finished())
    }

    fn abort(&mut self) {
        self.cancel.cancel();
        if let Some(handle) = self.observer.take() {
            handle.abort();
        }
        if let Some(handle) = self.worker.take() {
            handle.abort();
        }
    }
}

type SessionLockMap = HashMap<(WorkspaceId, SessionId), Weak<tokio::sync::Mutex<()>>>;

/// UI-independent background owner responsible for draining owed Roost dispatches across startup,
/// workspace mount/connect, remote health recovery, and capped exponential backoff.
pub(crate) struct OwedDispatchOwner {
    index: Arc<OwedSessionIndex>,
    handles: OwedRuntimeHandles,
    backoff: Mutex<OwedBackoffConfig>,
    workers: Mutex<BTreeMap<WorkspaceId, WorkspaceOwedWorker>>,
    drain_locks: Mutex<SessionLockMap>,
}

impl OwedDispatchOwner {
    pub(crate) fn new(handles: OwedRuntimeHandles) -> Arc<Self> {
        Arc::new(Self {
            index: Arc::new(OwedSessionIndex::new()),
            handles,
            backoff: Mutex::new(OwedBackoffConfig::default()),
            workers: Mutex::new(BTreeMap::new()),
            drain_locks: Mutex::new(HashMap::new()),
        })
    }

    #[cfg(test)]
    pub(crate) fn index(&self) -> &Arc<OwedSessionIndex> {
        &self.index
    }

    pub(crate) fn set_backoff(&self, config: OwedBackoffConfig) {
        *self.backoff.lock() = config;
    }

    pub(crate) fn backoff_config(&self) -> OwedBackoffConfig {
        *self.backoff.lock()
    }

    pub(crate) fn configure_start(&self, scoped_data_dir: &Path, read_only_offline: bool) {
        self.stop_all();
        self.index.set_scoped_data_dir(Some(scoped_data_dir));
        self.handles
            .read_only_offline
            .store(read_only_offline, Ordering::Release);
        self.handles.running.store(true, Ordering::Release);
    }

    /// Cancels all background workers on normal shutdown WITHOUT deleting durable disk records so
    /// the next startup recovers every owed dispatch.
    pub(crate) fn stop_all(&self) {
        self.handles.running.store(false, Ordering::Release);
        self.handles.attached_namespaces.write().clear();
        let mut workers = self.workers.lock();
        for (_, mut worker) in std::mem::take(&mut *workers) {
            worker.abort();
        }
    }

    /// Records the session index file FIRST under the per-session lock before committing the
    /// message and owed record to SQLite.
    pub(crate) async fn begin_session_write(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<OwedWriteGuard> {
        self.index.begin_session_write(ws, sid).await
    }

    /// Attempts to delete the session index file under the per-session lock if zero in-flight
    /// writes and zero retryable owed records remain.
    pub(crate) async fn maybe_remove_session_index(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        ns: &Namespace,
    ) {
        let roost = ns.roost(session_roost_id(ws, sid));
        let _removed = self.index.maybe_remove_session(ws, sid, &roost).await;
    }

    /// Called when a workspace is connected/attached/promoted to a live remote namespace.
    /// Starts the per-workspace remote-status observer + drain worker and immediately wakes it
    /// if any owed sessions exist on disk.
    pub(crate) fn on_workspace_connected(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        ns: Namespace,
        remote_configured: bool,
    ) {
        if is_local_workspace_id(&ws.0) {
            return;
        }
        self.handles
            .attached_namespaces
            .write()
            .insert(ws.clone(), ns.clone());
        if !remote_configured || self.handles.is_offline() || !self.handles.is_running() {
            return;
        }
        self.ensure_workspace_worker(ws, ns, false);
        self.wake_workspace(ws);
    }

    /// Schedules the workspace's background drain worker after a post-seal send encounters a
    /// transient failure or timeout. Waits one initial backoff interval (cancelable immediately by
    /// remote-health recovery) so a freshly failed foreground send does not trigger an immediate
    /// 0ms duplicate retry storm.
    pub(crate) fn schedule_session(self: &Arc<Self>, ws: &WorkspaceId, _sid: &SessionId) {
        if is_local_workspace_id(&ws.0) || !self.handles.is_running() || self.handles.is_offline() {
            return;
        }
        let maybe_ns = self.handles.attached_namespaces.read().get(ws).cloned();
        if let Some(ns) = maybe_ns {
            self.ensure_workspace_worker(ws, ns, true);
            self.schedule_workspace_retry(ws);
        }
    }

    /// Scans `pending-roost-dispatches/` at startup and wakes any already-attached workspace.
    pub(crate) fn scan_startup_and_wake(self: &Arc<Self>) {
        if !self.handles.is_running() || self.handles.is_offline() {
            return;
        }
        let entries = self.index.list_all(self.handles.now_ms());
        let mut seen_ws = HashSet::new();
        for (ws, _sid) in entries {
            if seen_ws.insert(ws.clone()) {
                let maybe_ns = self.handles.attached_namespaces.read().get(&ws).cloned();
                if let Some(ns) = maybe_ns {
                    self.ensure_workspace_worker(&ws, ns, false);
                    self.wake_workspace(&ws);
                }
            }
        }
    }

    /// Synchronously cancels the workspace worker and removes `pending-roost-dispatches/` files
    /// for `ws`, returning the cleared session IDs so the caller can wipe SQLite `disp:`/`qst:`/
    /// `crt:` records strictly BEFORE any `drop_namespace` (preventing races or re-opening a
    /// revoked namespace DB).
    pub(crate) fn purge_workspace_take_sessions(&self, ws: &WorkspaceId) -> Vec<SessionId> {
        self.handles.attached_namespaces.write().remove(ws);
        if let Some(mut worker) = self.workers.lock().remove(ws) {
            worker.abort();
        }
        self.index.remove_workspace_files(ws, self.handles.now_ms())
    }

    /// Synchronously cancels ALL workers, deletes ALL `pending-roost-dispatches/` files, and
    /// spawns SQLite cleanup of `disp:`/`qst:`/`crt:` records across all owed sessions
    /// (invoked on logout / `sign_out` / account switch).
    pub(crate) fn purge_all_sync(&self) {
        self.handles.attached_namespaces.write().clear();
        {
            let mut workers = self.workers.lock();
            for (_, mut worker) in std::mem::take(&mut *workers) {
                worker.abort();
            }
        }
        let entries = self.index.remove_all_files(self.handles.now_ms());
        if entries.is_empty() {
            return;
        }
        let repo_client = Arc::clone(&self.handles.repo_client);
        if tokio::runtime::Handle::try_current().is_ok() {
            lody_task_scope::spawn_named("owed_dispatch.purge", async move {
                let mut by_ws: BTreeMap<WorkspaceId, Vec<SessionId>> = BTreeMap::new();
                for (ws, sid) in entries {
                    by_ws.entry(ws).or_default().push(sid);
                }
                for (ws, sids) in by_ws {
                    clear_sessions_in_sqlite(&repo_client, &ws, &sids).await;
                }
            });
        }
    }

    /// Async variant awaiting full purge of both index files and SQLite `lody_mc_supp_v1` records
    /// across all workspaces (logout / account switch).
    pub(crate) async fn purge_all_async(&self) {
        self.handles.attached_namespaces.write().clear();
        {
            let mut workers = self.workers.lock();
            for (_, mut worker) in std::mem::take(&mut *workers) {
                worker.abort();
            }
        }
        let entries = self.index.remove_all_files(self.handles.now_ms());
        let mut by_ws: BTreeMap<WorkspaceId, Vec<SessionId>> = BTreeMap::new();
        for (ws, sid) in entries {
            by_ws.entry(ws).or_default().push(sid);
        }
        for (ws, sids) in by_ws {
            clear_sessions_in_sqlite(&self.handles.repo_client, &ws, &sids).await;
        }
    }

    fn drain_lock(&self, ws: &WorkspaceId, sid: &SessionId) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.drain_locks.lock();
        locks.retain(|_, weak| weak.strong_count() > 0);
        let key = (ws.clone(), sid.clone());
        if let Some(existing) = locks.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }

    fn wake_workspace(&self, ws: &WorkspaceId) {
        if let Some(worker) = self.workers.lock().get(ws) {
            worker.wake.notify_one();
        }
    }

    fn schedule_workspace_retry(&self, ws: &WorkspaceId) {
        if let Some(worker) = self.workers.lock().get(ws) {
            worker.schedule.notify_one();
        }
    }

    fn ensure_workspace_worker(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        ns: Namespace,
        start_deferred: bool,
    ) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let mut workers = self.workers.lock();
        if let Some(existing) = workers.get(ws)
            && existing.is_alive()
        {
            return;
        }
        if let Some(mut dead) = workers.remove(ws) {
            dead.abort();
        }
        let cancel = CancellationToken::new();
        let wake = Arc::new(Notify::new());
        let schedule = Arc::new(Notify::new());

        let obs_ws = ws.clone();
        let obs_ns = ns.clone();
        let obs_cancel = cancel.clone();
        let obs_wake = Arc::clone(&wake);
        let observer = lody_task_scope::spawn_tracked_named("owed_dispatch.observer", async move {
            run_workspace_remote_health_observer(obs_ws, obs_ns, obs_wake, obs_cancel).await;
        });

        let owner = Arc::clone(self);
        let worker_ws = ws.clone();
        let worker_ns = ns;
        let worker_cancel = cancel.clone();
        let worker_wake = Arc::clone(&wake);
        let worker_schedule = Arc::clone(&schedule);
        let worker = lody_task_scope::spawn_tracked_named("owed_dispatch.worker", async move {
            owner
                .run_workspace_worker(
                    worker_ws,
                    worker_ns,
                    worker_wake,
                    worker_schedule,
                    start_deferred,
                    worker_cancel,
                )
                .await;
        });

        workers.insert(
            ws.clone(),
            WorkspaceOwedWorker {
                cancel,
                wake,
                schedule,
                observer: Some(observer),
                worker: Some(worker),
            },
        );
    }

    async fn run_workspace_worker(
        self: Arc<Self>,
        ws: WorkspaceId,
        ns: Namespace,
        wake: Arc<Notify>,
        schedule: Arc<Notify>,
        start_deferred: bool,
        cancel: CancellationToken,
    ) {
        if start_deferred {
            let initial = self.backoff_config().delay_for_attempt(0);
            tokio::select! {
                () = cancel.cancelled() => return,
                () = wake.notified() => {}
                () = tokio::time::sleep(initial) => {}
            }
        }
        let mut retry_step: u32 = 0;
        loop {
            if cancel.is_cancelled() || !self.handles.is_running() {
                return;
            }
            let sessions = self.index.list_for_workspace(&ws, self.handles.now_ms());
            if sessions.is_empty() {
                retry_step = 0;
                let deferred = tokio::select! {
                    () = cancel.cancelled() => return,
                    () = wake.notified() => false,
                    () = schedule.notified() => true,
                    () = tokio::time::sleep(IDLE_RESCAN) => false,
                };
                if deferred {
                    let delay = self.backoff_config().delay_for_attempt(0);
                    tokio::select! {
                        () = cancel.cancelled() => return,
                        () = wake.notified() => {}
                        () = tokio::time::sleep(delay) => {}
                    }
                }
                continue;
            }

            let mut any_retryable = false;
            let mut any_progress = false;
            for sid in sessions {
                if cancel.is_cancelled() || !self.handles.is_running() {
                    return;
                }
                match self.drain_session_owed(&ws, &sid, &ns, &cancel).await {
                    SessionDrainOutcome::Done { made_progress } => {
                        any_progress |= made_progress;
                    }
                    SessionDrainOutcome::RetryLater { made_progress } => {
                        any_retryable = true;
                        any_progress |= made_progress;
                    }
                    SessionDrainOutcome::Stopped => {}
                }
            }

            if any_progress {
                retry_step = 0;
            }
            if !any_retryable {
                retry_step = 0;
                let deferred = tokio::select! {
                    () = cancel.cancelled() => return,
                    () = wake.notified() => false,
                    () = schedule.notified() => true,
                    () = tokio::time::sleep(IDLE_RESCAN) => false,
                };
                if deferred {
                    let delay = self.backoff_config().delay_for_attempt(0);
                    tokio::select! {
                        () = cancel.cancelled() => return,
                        () = wake.notified() => {}
                        () = tokio::time::sleep(delay) => {}
                    }
                }
                continue;
            }

            // Capped exponential backoff with NO retry count cap.
            let delay = self.backoff_config().delay_for_attempt(retry_step);
            retry_step = retry_step.saturating_add(1);
            tokio::select! {
                () = cancel.cancelled() => return,
                () = wake.notified() => {
                    retry_step = 0;
                }
                () = tokio::time::sleep(delay) => {}
            }
        }
    }

    /// Drains all owed records (`crt:`, `disp:`, `qst:`, and unconfirmed `supp:`) for one
    /// `(workspace_id, session_id)` pair. Safe to call directly in tests or from the worker.
    pub(crate) async fn drain_session_owed(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        ns: &Namespace,
        cancel: &CancellationToken,
    ) -> SessionDrainOutcome {
        let drain_lock = self.drain_lock(ws, sid);
        let _drain_guard = drain_lock.lock().await;
        if cancel.is_cancelled() || !self.handles.is_running() || self.handles.is_offline() {
            return SessionDrainOutcome::Stopped;
        }
        if self.handles.is_receive_halted(ws, ns) {
            return SessionDrainOutcome::Stopped;
        }

        let encrypted = self.handles.is_encrypted(ws);
        let roost_id = session_roost_id(ws, sid);
        let roost = ns.roost(roost_id.clone());

        // Live permission + E2EE custody pre-gate BEFORE touching remote or `:meta`.
        match check_owed_write_permission(&self.handles, ws, ns).await {
            OwedPermissionGate::Writable => {}
            OwedPermissionGate::RetryLater => {
                return SessionDrainOutcome::RetryLater {
                    made_progress: false,
                };
            }
            OwedPermissionGate::Forbidden403 => {
                let all_phys = collect_unconfirmed_phys_ids(&roost).await;
                if !all_phys.is_empty() {
                    drop(
                        mark_unconfirmed_uploads_rejected_403(&roost, &all_phys, &HashSet::new())
                            .await,
                    );
                    self.handles.note_local_edit(
                        ws,
                        DataPlaneRoom::RoostStream {
                            session_id: sid.0.clone(),
                        },
                    );
                }
                drop(clear_all_owed_records_for_session(&roost).await);
                let _removed = self.index.maybe_remove_session(ws, sid, &roost).await;
                return SessionDrainOutcome::Stopped;
            }
            OwedPermissionGate::StopNoRetry => {
                return SessionDrainOutcome::Stopped;
            }
        }

        let mut any_retryable = false;
        let mut made_progress = false;
        let now_ms = self.handles.now_ms();
        let local_owner_hex = self.handles.resolve_local_owner_hex().await;

        // 1. Drain `crt:` (CreateRow, Condition 4)
        match self
            .drain_create_rows(ws, sid, ns, &roost, now_ms, cancel)
            .await
        {
            StepOutcome::Done(prog) => made_progress |= prog,
            StepOutcome::RetryLater(prog) => {
                any_retryable = true;
                made_progress |= prog;
            }
            StepOutcome::Stopped => return SessionDrainOutcome::Stopped,
        }

        // 2. Drain `disp:` (Turn direct send / MQ promote, Condition 6)
        match self
            .drain_turn_dispatches(
                ws,
                sid,
                ns,
                &roost,
                now_ms,
                encrypted,
                local_owner_hex.as_deref(),
                cancel,
            )
            .await
        {
            StepOutcome::Done(prog) => made_progress |= prog,
            StepOutcome::RetryLater(prog) => {
                any_retryable = true;
                made_progress |= prog;
            }
            StepOutcome::Stopped => return SessionDrainOutcome::Stopped,
        }

        // 3. Drain `qst:` (QueueStamp, Condition 5 + "有欠账、没有消息" harmless cleanup)
        match self
            .drain_queue_stamps(ws, sid, ns, &roost, now_ms, encrypted, cancel)
            .await
        {
            StepOutcome::Done(prog) => made_progress |= prog,
            StepOutcome::RetryLater(prog) => {
                any_retryable = true;
                made_progress |= prog;
            }
            StepOutcome::Stopped => return SessionDrainOutcome::Stopped,
        }

        // 4. Drain any remaining standalone non-403 `supp:` records
        match self
            .drain_standalone_unconfirmed_uploads(ws, sid, ns, &roost, cancel)
            .await
        {
            StepOutcome::Done(prog) => made_progress |= prog,
            StepOutcome::RetryLater(prog) => {
                any_retryable = true;
                made_progress |= prog;
            }
            StepOutcome::Stopped => return SessionDrainOutcome::Stopped,
        }

        // 5. Under per-session lock, remove index file ONLY if zero in-flight writes and zero
        //    remaining owed records.
        if !any_retryable {
            let _removed = self.index.maybe_remove_session(ws, sid, &roost).await;
            SessionDrainOutcome::Done { made_progress }
        } else {
            SessionDrainOutcome::RetryLater { made_progress }
        }
    }

    async fn drain_create_rows(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        ns: &Namespace,
        roost: &loro_repo_client::RoostHandle,
        _now_ms: u64,
        cancel: &CancellationToken,
    ) -> StepOutcome {
        let Ok(records) = load_pending_create_rows(roost).await else {
            return StepOutcome::RetryLater(false);
        };
        if records.is_empty() {
            return StepOutcome::Done(false);
        }
        if cancel.is_cancelled() {
            return StepOutcome::Stopped;
        }

        // Condition 4: re-check permissions before replaying CreateRow.
        match check_create_row_replay_permission(&self.handles, ws, ns).await {
            OwedPermissionGate::Writable => {}
            OwedPermissionGate::RetryLater => return StepOutcome::RetryLater(false),
            OwedPermissionGate::Forbidden403 => {
                let mut phys_ids = HashSet::new();
                let mut biz_ids = HashSet::new();
                for rec in &records {
                    biz_ids.insert(rec.logical_turn_id.clone());
                    if let Some(ref tid) = rec.physical_turn_id {
                        phys_ids.insert(tid.to_ascii_lowercase());
                    }
                    drop(remove_pending_create_row(roost, &rec.logical_turn_id).await);
                }
                drop(mark_unconfirmed_uploads_rejected_403(roost, &phys_ids, &biz_ids).await);
                self.handles.note_local_edit(
                    ws,
                    DataPlaneRoom::RoostStream {
                        session_id: sid.0.clone(),
                    },
                );
                return StepOutcome::Stopped;
            }
            OwedPermissionGate::StopNoRetry => return StepOutcome::Stopped,
        }

        let blocked_403 = collect_403_phys_ids(roost).await;
        let mut active_records = Vec::new();
        let mut made_progress = false;
        for mut rec in records {
            if rec.physical_turn_id.is_none() {
                let key_b64 = roost_binding_key_b64("message", &rec.logical_turn_id, "primary");
                rec.physical_turn_id = read_recorded_once_turn_id(roost, &key_b64)
                    .await
                    .ok()
                    .flatten()
                    .map(|tid| tid.to_ascii_lowercase());
            }
            if rec
                .physical_turn_id
                .as_deref()
                .is_some_and(|tid| blocked_403.contains(tid))
            {
                drop(remove_pending_create_row(roost, &rec.logical_turn_id).await);
                made_progress = true;
                continue;
            }
            active_records.push(rec);
        }
        if active_records.is_empty() {
            return StepOutcome::Done(made_progress);
        }

        let pre_meta_rooms = [
            RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid)),
            RoomKey::doc(session_doc_id(sid)),
        ];
        match push_and_confirm_rooms_detailed(ns, ws, &pre_meta_rooms).await {
            DetailedRoomPushConfirm::Confirmed => {}
            DetailedRoomPushConfirm::Rejected403 => {
                let mut phys_ids = HashSet::new();
                let mut biz_ids = HashSet::new();
                for rec in &active_records {
                    biz_ids.insert(rec.logical_turn_id.clone());
                    if let Some(ref tid) = rec.physical_turn_id {
                        phys_ids.insert(tid.to_ascii_lowercase());
                    }
                    drop(remove_pending_create_row(roost, &rec.logical_turn_id).await);
                }
                drop(mark_unconfirmed_uploads_rejected_403(roost, &phys_ids, &biz_ids).await);
                self.handles.note_local_edit(
                    ws,
                    DataPlaneRoom::RoostStream {
                        session_id: sid.0.clone(),
                    },
                );
                return StepOutcome::Done(true);
            }
            DetailedRoomPushConfirm::BlockedNoRetry => return StepOutcome::Stopped,
            DetailedRoomPushConfirm::Retryable => return StepOutcome::RetryLater(made_progress),
        }

        let phys_set: HashSet<String> = active_records
            .iter()
            .filter_map(|r| r.physical_turn_id.clone())
            .collect();
        if !phys_set.is_empty()
            && matches!(
                clear_room_unconfirmed_uploads_matching(roost, &phys_set, || {
                    self.handles.in_flight_uploads(ws, sid)
                })
                .await,
                Ok(n) if n > 0
            )
        {
            made_progress = true;
            self.handles.note_local_edit(
                ws,
                DataPlaneRoom::RoostStream {
                    session_id: sid.0.clone(),
                },
            );
        }

        // Pull `:meta` so Condition 4 sees remote deletes/archives or edits by other devices.
        match pull_room_bounded(ns, RoomKey::meta()).await {
            PullOutcome::Ok => {}
            PullOutcome::Stopped => return StepOutcome::Stopped,
            PullOutcome::Retryable => return StepOutcome::RetryLater(made_progress),
        }

        let mut needs_meta_upload = Vec::new();
        let mut any_retryable = false;
        for rec in &active_records {
            match publish_create_row_meta_cas_with_client(
                ns,
                &self.handles.repo_client,
                ws,
                sid,
                rec,
            )
            .await
            {
                PendingDispatchMetaAction::Done => {
                    if remove_pending_create_row(roost, &rec.logical_turn_id)
                        .await
                        .is_ok()
                    {
                        made_progress = true;
                    } else {
                        any_retryable = true;
                    }
                }
                PendingDispatchMetaAction::NeedsMetaUpload => {
                    needs_meta_upload.push(rec.logical_turn_id.clone());
                }
                PendingDispatchMetaAction::RetryLater => {
                    any_retryable = true;
                }
                PendingDispatchMetaAction::SkipWithoutRetry => return StepOutcome::Stopped,
            }
        }

        if !needs_meta_upload.is_empty() {
            match push_and_confirm_rooms_detailed(ns, ws, &[RoomKey::meta()]).await {
                DetailedRoomPushConfirm::Confirmed => {
                    for tid in needs_meta_upload {
                        if remove_pending_create_row(roost, &tid).await.is_ok() {
                            made_progress = true;
                        } else {
                            any_retryable = true;
                        }
                    }
                    self.handles.flush_catalog_best_effort(ws, Some(sid)).await;
                    self.handles.note_local_edit(ws, DataPlaneRoom::Meta);
                }
                DetailedRoomPushConfirm::Rejected403 => {
                    let biz_ids: HashSet<String> = needs_meta_upload.iter().cloned().collect();
                    drop(mark_unconfirmed_uploads_rejected_403(roost, &phys_set, &biz_ids).await);
                    for tid in needs_meta_upload {
                        drop(remove_pending_create_row(roost, &tid).await);
                    }
                    self.handles.note_local_edit(
                        ws,
                        DataPlaneRoom::RoostStream {
                            session_id: sid.0.clone(),
                        },
                    );
                    return StepOutcome::Done(true);
                }
                DetailedRoomPushConfirm::BlockedNoRetry => return StepOutcome::Stopped,
                DetailedRoomPushConfirm::Retryable => any_retryable = true,
            }
        }

        if any_retryable {
            StepOutcome::RetryLater(made_progress)
        } else {
            StepOutcome::Done(made_progress)
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "one drain step carries the full send context"
    )]
    async fn drain_turn_dispatches(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        ns: &Namespace,
        roost: &loro_repo_client::RoostHandle,
        now_ms: u64,
        encrypted: bool,
        local_owner_hex: Option<&str>,
        cancel: &CancellationToken,
    ) -> StepOutcome {
        let Ok(dispatches) = load_pending_roost_dispatches(roost).await else {
            return StepOutcome::RetryLater(false);
        };
        if dispatches.is_empty() {
            return StepOutcome::Done(false);
        }
        if cancel.is_cancelled() {
            return StepOutcome::Stopped;
        }

        let blocked_403 = collect_403_phys_ids(roost).await;
        let in_flight = self.handles.in_flight_uploads(ws, sid);
        let mut eligible = Vec::new();
        let mut made_progress = false;
        let mut any_retryable = false;

        for mut disp in dispatches {
            if disp.physical_turn_id.is_none() {
                let key_b64 = roost_binding_key_b64("message", &disp.logical_turn_id, "primary");
                disp.physical_turn_id = read_recorded_once_turn_id(roost, &key_b64)
                    .await
                    .ok()
                    .flatten()
                    .map(|tid| tid.to_ascii_lowercase());
            }
            if disp
                .physical_turn_id
                .as_deref()
                .is_some_and(|tid| blocked_403.contains(tid))
            {
                drop(remove_pending_roost_dispatch(roost, &disp.logical_turn_id).await);
                made_progress = true;
                continue;
            }
            if disp
                .physical_turn_id
                .as_deref()
                .is_some_and(|tid| in_flight.contains(tid))
            {
                any_retryable = true;
                continue;
            }
            eligible.push(disp);
        }
        if eligible.is_empty() {
            return if any_retryable {
                StepOutcome::RetryLater(made_progress)
            } else {
                StepOutcome::Done(made_progress)
            };
        }

        match roost_supersessions_sealed(roost).await {
            Ok(true) => {}
            Ok(false) => return StepOutcome::Stopped,
            Err(_) => return StepOutcome::RetryLater(made_progress),
        }

        // Complete any deferred MQ removal + burned primary cleanup before pushing `[roost, doc]`.
        let doc = session_doc(ns, sid);
        let mut ready_dispatches: Vec<PendingRoostDispatchRecord> =
            Vec::with_capacity(eligible.len());
        for disp in eligible {
            if let Some(ref mq_id) = disp.mq_item_id {
                match remove_mq_item_doc_cas(&doc, ReadMode::LocalOnly, mq_id, true).await {
                    Ok(_) => {
                        if let Some(ref burn_key) = disp.burned_mq_key
                            && take_burned_primary(roost, burn_key).await.is_err()
                        {
                            any_retryable = true;
                            continue;
                        }
                    }
                    Err(err) if err.kind == PortErrorKind::Forbidden => continue,
                    Err(_) => {
                        any_retryable = true;
                        continue;
                    }
                }
            } else if let Some(ref burn_key) = disp.burned_mq_key
                && take_burned_primary(roost, burn_key).await.is_err()
            {
                any_retryable = true;
                continue;
            }
            ready_dispatches.push(disp);
        }
        if ready_dispatches.is_empty() {
            return if any_retryable {
                StepOutcome::RetryLater(made_progress)
            } else {
                StepOutcome::Done(made_progress)
            };
        }

        let pre_meta_rooms = [
            RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid)),
            RoomKey::doc(session_doc_id(sid)),
        ];
        match push_and_confirm_rooms_detailed(ns, ws, &pre_meta_rooms).await {
            DetailedRoomPushConfirm::Confirmed => {}
            DetailedRoomPushConfirm::Rejected403 => {
                let mut phys_ids = HashSet::new();
                let mut biz_ids = HashSet::new();
                for disp in &ready_dispatches {
                    biz_ids.insert(disp.logical_turn_id.clone());
                    if let Some(ref tid) = disp.physical_turn_id {
                        phys_ids.insert(tid.to_ascii_lowercase());
                    }
                    drop(remove_pending_roost_dispatch(roost, &disp.logical_turn_id).await);
                }
                drop(mark_unconfirmed_uploads_rejected_403(roost, &phys_ids, &biz_ids).await);
                self.handles.note_local_edit(
                    ws,
                    DataPlaneRoom::RoostStream {
                        session_id: sid.0.clone(),
                    },
                );
                return StepOutcome::Done(true);
            }
            DetailedRoomPushConfirm::BlockedNoRetry => return StepOutcome::Stopped,
            DetailedRoomPushConfirm::Retryable => return StepOutcome::RetryLater(made_progress),
        }

        let phys_set: HashSet<String> = ready_dispatches
            .iter()
            .filter_map(|d| d.physical_turn_id.clone())
            .collect();
        if !phys_set.is_empty()
            && matches!(
                clear_room_unconfirmed_uploads_matching(roost, &phys_set, || {
                    self.handles.in_flight_uploads(ws, sid)
                })
                .await,
                Ok(n) if n > 0
            )
        {
            made_progress = true;
            self.handles.note_local_edit(
                ws,
                DataPlaneRoom::RoostStream {
                    session_id: sid.0.clone(),
                },
            );
        }

        match pull_room_bounded(ns, RoomKey::meta()).await {
            PullOutcome::Ok => {}
            PullOutcome::Stopped => return StepOutcome::Stopped,
            PullOutcome::Retryable => return StepOutcome::RetryLater(made_progress),
        }

        let mut needs_meta_upload = Vec::new();
        for disp in &ready_dispatches {
            match publish_pending_dispatch_meta_cas_with_client(
                ns,
                &self.handles.repo_client,
                ws,
                sid,
                disp,
                now_ms,
                encrypted,
                local_owner_hex,
            )
            .await
            {
                PendingDispatchMetaAction::Done => {
                    if remove_pending_roost_dispatch(roost, &disp.logical_turn_id)
                        .await
                        .is_ok()
                    {
                        made_progress = true;
                    } else {
                        any_retryable = true;
                    }
                }
                PendingDispatchMetaAction::NeedsMetaUpload => {
                    needs_meta_upload.push(disp.logical_turn_id.clone());
                }
                PendingDispatchMetaAction::RetryLater => {
                    any_retryable = true;
                }
                PendingDispatchMetaAction::SkipWithoutRetry => return StepOutcome::Stopped,
            }
        }

        if !needs_meta_upload.is_empty() {
            match push_and_confirm_rooms_detailed(ns, ws, &[RoomKey::meta()]).await {
                DetailedRoomPushConfirm::Confirmed => {
                    for tid in needs_meta_upload {
                        if remove_pending_roost_dispatch(roost, &tid).await.is_ok() {
                            made_progress = true;
                        } else {
                            any_retryable = true;
                        }
                    }
                    self.handles.flush_catalog_best_effort(ws, Some(sid)).await;
                    self.handles.note_local_edit(ws, DataPlaneRoom::Meta);
                }
                DetailedRoomPushConfirm::Rejected403 => {
                    let biz_ids: HashSet<String> = needs_meta_upload.iter().cloned().collect();
                    drop(mark_unconfirmed_uploads_rejected_403(roost, &phys_set, &biz_ids).await);
                    for tid in needs_meta_upload {
                        drop(remove_pending_roost_dispatch(roost, &tid).await);
                    }
                    self.handles.note_local_edit(
                        ws,
                        DataPlaneRoom::RoostStream {
                            session_id: sid.0.clone(),
                        },
                    );
                    return StepOutcome::Done(true);
                }
                DetailedRoomPushConfirm::BlockedNoRetry => return StepOutcome::Stopped,
                DetailedRoomPushConfirm::Retryable => any_retryable = true,
            }
        }

        if any_retryable {
            StepOutcome::RetryLater(made_progress)
        } else {
            StepOutcome::Done(made_progress)
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "one drain step carries the full send context"
    )]
    async fn drain_queue_stamps(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        ns: &Namespace,
        roost: &loro_repo_client::RoostHandle,
        now_ms: u64,
        encrypted: bool,
        cancel: &CancellationToken,
    ) -> StepOutcome {
        let Ok(stamps) = load_pending_queue_stamps(roost).await else {
            return StepOutcome::RetryLater(false);
        };
        if stamps.is_empty() {
            return StepOutcome::Done(false);
        }
        if cancel.is_cancelled() {
            return StepOutcome::Stopped;
        }

        let doc = session_doc(ns, sid);
        let Ok((_, local_doc)) = read_session_doc_root(&doc, ReadMode::LocalOnly).await else {
            return StepOutcome::RetryLater(false);
        };

        // Pre-check locally: if `qst:` exists without an active unpaused `mq` item (e.g. crash
        // between `qst:` and `mq` write, or item already deleted/paused/promoted), clear `qst:`
        // harmlessly WITHOUT writing `:meta` or notifying (Conditions 1 & 5).
        let mut live_stamps = Vec::new();
        let mut made_progress = false;
        let mut any_retryable = false;
        for qst in stamps {
            if !mq_item_is_active_unpaused(&local_doc, &qst.logical_turn_id) {
                if remove_pending_queue_stamp(roost, &qst.logical_turn_id)
                    .await
                    .is_ok()
                {
                    made_progress = true;
                } else {
                    any_retryable = true;
                }
            } else {
                live_stamps.push(qst);
            }
        }
        if live_stamps.is_empty() {
            return if any_retryable {
                StepOutcome::RetryLater(made_progress)
            } else {
                StepOutcome::Done(made_progress)
            };
        }

        // Upload `:s:<sid>` and pull latest remote mutations (deletes/pauses/promotions).
        let doc_room = RoomKey::doc(session_doc_id(sid));
        match push_and_confirm_rooms_detailed(ns, ws, std::slice::from_ref(&doc_room)).await {
            DetailedRoomPushConfirm::Confirmed => {}
            DetailedRoomPushConfirm::Rejected403 => {
                for qst in &live_stamps {
                    drop(remove_pending_queue_stamp(roost, &qst.logical_turn_id).await);
                }
                return StepOutcome::Done(true);
            }
            DetailedRoomPushConfirm::BlockedNoRetry => return StepOutcome::Stopped,
            DetailedRoomPushConfirm::Retryable => return StepOutcome::RetryLater(made_progress),
        }
        match pull_room_bounded(ns, doc_room).await {
            PullOutcome::Ok => {}
            PullOutcome::Stopped => return StepOutcome::Stopped,
            PullOutcome::Retryable => return StepOutcome::RetryLater(made_progress),
        }
        let Ok((_, synced_doc)) = read_session_doc_root(&doc, ReadMode::LocalOnly).await else {
            return StepOutcome::RetryLater(made_progress);
        };

        // Re-check `:s:<sid>` after remote sync + check Roost stream for already-promoted turns.
        let mut after_doc_stamps = Vec::new();
        for qst in live_stamps {
            if !mq_item_is_active_unpaused(&synced_doc, &qst.logical_turn_id) {
                if remove_pending_queue_stamp(roost, &qst.logical_turn_id)
                    .await
                    .is_ok()
                {
                    made_progress = true;
                } else {
                    any_retryable = true;
                }
            } else {
                after_doc_stamps.push(qst);
            }
        }
        if after_doc_stamps.is_empty() {
            return if any_retryable {
                StepOutcome::RetryLater(made_progress)
            } else {
                StepOutcome::Done(made_progress)
            };
        }

        // Check if any queued turn was already promoted into `{ws}:sh:{sid}`.
        let mut promoted_ids = HashSet::new();
        if ensure_client_roost_index_caught_up(roost, encrypted)
            .await
            .is_ok()
        {
            let query_ids: Vec<String> = after_doc_stamps
                .iter()
                .map(|q| q.logical_turn_id.clone())
                .collect();
            if let Ok(biz_map) = read_biz_entries_batch(roost, &query_ids).await {
                for (biz_id, group) in biz_map {
                    let has_live_primary = group
                        .primary_turn_ids
                        .iter()
                        .any(|tid| group.superseded_turn_ids.binary_search(tid).is_err());
                    if has_live_primary {
                        promoted_ids.insert(biz_id);
                    }
                }
            }
        }
        let mut still_active = Vec::new();
        for qst in after_doc_stamps {
            if promoted_ids.contains(&qst.logical_turn_id) {
                if remove_pending_queue_stamp(roost, &qst.logical_turn_id)
                    .await
                    .is_ok()
                {
                    made_progress = true;
                } else {
                    any_retryable = true;
                }
            } else {
                still_active.push(qst);
            }
        }
        if still_active.is_empty() {
            return if any_retryable {
                StepOutcome::RetryLater(made_progress)
            } else {
                StepOutcome::Done(made_progress)
            };
        }

        // Pull `:meta` and check monotonic timestamp update (Condition 5).
        match pull_room_bounded(ns, RoomKey::meta()).await {
            PullOutcome::Ok => {}
            PullOutcome::Stopped => return StepOutcome::Stopped,
            PullOutcome::Retryable => return StepOutcome::RetryLater(made_progress),
        }

        let mut needs_meta_upload = Vec::new();
        for qst in &still_active {
            match publish_queue_stamp_meta_cas_with_client(
                ns,
                &self.handles.repo_client,
                ws,
                sid,
                qst,
                now_ms,
            )
            .await
            {
                PendingDispatchMetaAction::Done => {
                    if remove_pending_queue_stamp(roost, &qst.logical_turn_id)
                        .await
                        .is_ok()
                    {
                        made_progress = true;
                    } else {
                        any_retryable = true;
                    }
                }
                PendingDispatchMetaAction::NeedsMetaUpload => {
                    needs_meta_upload.push(qst.logical_turn_id.clone());
                }
                PendingDispatchMetaAction::RetryLater => {
                    any_retryable = true;
                }
                PendingDispatchMetaAction::SkipWithoutRetry => return StepOutcome::Stopped,
            }
        }

        if !needs_meta_upload.is_empty() {
            match push_and_confirm_rooms_detailed(ns, ws, &[RoomKey::meta()]).await {
                DetailedRoomPushConfirm::Confirmed => {
                    for tid in needs_meta_upload {
                        if remove_pending_queue_stamp(roost, &tid).await.is_ok() {
                            made_progress = true;
                        } else {
                            any_retryable = true;
                        }
                    }
                    self.handles.flush_catalog_best_effort(ws, Some(sid)).await;
                    self.handles.note_local_edit(ws, DataPlaneRoom::Meta);
                }
                DetailedRoomPushConfirm::Rejected403 => {
                    for tid in needs_meta_upload {
                        drop(remove_pending_queue_stamp(roost, &tid).await);
                    }
                    return StepOutcome::Done(true);
                }
                DetailedRoomPushConfirm::BlockedNoRetry => return StepOutcome::Stopped,
                DetailedRoomPushConfirm::Retryable => any_retryable = true,
            }
        }

        if any_retryable {
            StepOutcome::RetryLater(made_progress)
        } else {
            StepOutcome::Done(made_progress)
        }
    }

    async fn drain_standalone_unconfirmed_uploads(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        ns: &Namespace,
        roost: &loro_repo_client::RoostHandle,
        cancel: &CancellationToken,
    ) -> StepOutcome {
        let Ok(records) = load_unconfirmed_uploads(roost).await else {
            return StepOutcome::RetryLater(false);
        };
        let in_flight = self.handles.in_flight_uploads(ws, sid);
        let retryable_ids: HashSet<String> = records
            .into_iter()
            .filter(|rec| {
                !rec.last_error_403
                    && !in_flight.contains(&rec.physical_turn_id.to_ascii_lowercase())
            })
            .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
            .collect();
        if retryable_ids.is_empty() {
            return StepOutcome::Done(false);
        }
        if cancel.is_cancelled() {
            return StepOutcome::Stopped;
        }
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
        match push_and_confirm_rooms_detailed(ns, ws, &[roost_room]).await {
            DetailedRoomPushConfirm::Confirmed => {
                let cleared =
                    clear_room_unconfirmed_uploads_matching(roost, &retryable_ids, || {
                        self.handles.in_flight_uploads(ws, sid)
                    })
                    .await;
                if matches!(cleared, Ok(n) if n > 0) {
                    self.handles.note_local_edit(
                        ws,
                        DataPlaneRoom::RoostStream {
                            session_id: sid.0.clone(),
                        },
                    );
                    StepOutcome::Done(true)
                } else {
                    StepOutcome::Done(false)
                }
            }
            DetailedRoomPushConfirm::Rejected403 => {
                drop(
                    mark_unconfirmed_uploads_rejected_403(roost, &retryable_ids, &HashSet::new())
                        .await,
                );
                self.handles.note_local_edit(
                    ws,
                    DataPlaneRoom::RoostStream {
                        session_id: sid.0.clone(),
                    },
                );
                StepOutcome::Done(true)
            }
            DetailedRoomPushConfirm::BlockedNoRetry => StepOutcome::Stopped,
            DetailedRoomPushConfirm::Retryable => StepOutcome::RetryLater(false),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionDrainOutcome {
    Done { made_progress: bool },
    RetryLater { made_progress: bool },
    Stopped,
}

enum StepOutcome {
    Done(bool),
    RetryLater(bool),
    Stopped,
}

enum OwedPermissionGate {
    Writable,
    RetryLater,
    Forbidden403,
    StopNoRetry,
}

enum PullOutcome {
    Ok,
    Retryable,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DetailedRoomPushConfirm {
    Confirmed,
    Rejected403,
    BlockedNoRetry,
    Retryable,
}

async fn check_owed_write_permission(
    handles: &OwedRuntimeHandles,
    ws: &WorkspaceId,
    ns: &Namespace,
) -> OwedPermissionGate {
    if !handles.is_running() || handles.is_offline() || handles.is_receive_halted(ws, ns) {
        return OwedPermissionGate::StopNoRetry;
    }
    if handles.is_read_only_role(ws) {
        return OwedPermissionGate::Forbidden403;
    }
    match resolve_e2ee_custody_state(handles.e2ee_engine.as_ref(), ws).await {
        CustodyVerdict::Plaintext
        | CustodyVerdict::Active(E2eeStateV2::Unlocked {
            can_seal_writes: true,
            ..
        }) => OwedPermissionGate::Writable,
        CustodyVerdict::Active(E2eeStateV2::SealingHeld { .. }) => OwedPermissionGate::RetryLater,
        CustodyVerdict::Terminal { .. } | CustodyVerdict::Active(_) => {
            OwedPermissionGate::StopNoRetry
        }
    }
}

async fn check_create_row_replay_permission(
    handles: &OwedRuntimeHandles,
    ws: &WorkspaceId,
    ns: &Namespace,
) -> OwedPermissionGate {
    match check_owed_write_permission(handles, ws, ns).await {
        OwedPermissionGate::Writable => {}
        other => return other,
    }
    let backend = Arc::clone(&handles.control_backend.read());
    let user = match backend.auth_and_access().current_user_id().await {
        Ok(Some(u)) if !u.0.trim().is_empty() => u,
        Ok(_) => return OwedPermissionGate::StopNoRetry,
        Err(err)
            if err.kind == PortErrorKind::Forbidden || err.kind == PortErrorKind::Unauthorized =>
        {
            return OwedPermissionGate::Forbidden403;
        }
        Err(_) => return OwedPermissionGate::RetryLater,
    };
    if let Ok(Some(role)) = backend
        .auth_and_access()
        .fetch_ordinary_workspace_role(ws, &user)
        .await
        && matches!(
            role.trim().to_ascii_lowercase().as_str(),
            "guest" | "viewer"
        )
    {
        return OwedPermissionGate::Forbidden403;
    }
    OwedPermissionGate::Writable
}

async fn pull_room_bounded(ns: &Namespace, room: RoomKey) -> PullOutcome {
    match room.kind {
        RoomKind::Meta => {
            drop(ns.meta().read(ReadMode::LocalOnly).await);
        }
        RoomKind::LoroDoc => {
            drop(
                ns.doc(room.id.clone(), None)
                    .read(Vec::new(), ReadMode::LocalOnly)
                    .await,
            );
        }
        RoomKind::RoostStream => {
            drop(
                ns.roost(room.id.clone())
                    .read(
                        loro_repo_client::loro_repo_types::RoostQuery::Changes,
                        ReadMode::LocalOnly,
                    )
                    .await,
            );
        }
        RoomKind::Flock => {}
    }
    let res = tokio::time::timeout(
        Duration::from_millis(OWED_PUSH_TIMEOUT_MS),
        ns.sync_rooms(vec![room], Some(DEFAULT_REMOTE_ID), true),
    )
    .await;
    if ns.is_receive_halted() {
        return PullOutcome::Stopped;
    }
    match res {
        Ok(Ok(report)) if report.blocked_rooms == 0 => PullOutcome::Ok,
        Ok(Ok(_)) => PullOutcome::Stopped,
        Ok(Err(err)) if is_streams_http_403_client_err(&err) => PullOutcome::Stopped,
        _ => PullOutcome::Retryable,
    }
}

async fn push_and_confirm_rooms_detailed(
    ns: &Namespace,
    ws: &WorkspaceId,
    rooms: &[RoomKey],
) -> DetailedRoomPushConfirm {
    if rooms.is_empty() {
        return DetailedRoomPushConfirm::Confirmed;
    }
    if ns.is_receive_halted() {
        return DetailedRoomPushConfirm::BlockedNoRetry;
    }
    for room in rooms.iter().filter(|r| r.kind == RoomKind::RoostStream) {
        match roost_supersessions_sealed(&ns.roost(room.id.clone())).await {
            Ok(true) => {}
            Ok(false) => return DetailedRoomPushConfirm::BlockedNoRetry,
            Err(_) => return DetailedRoomPushConfirm::Retryable,
        }
    }
    let report = match tokio::time::timeout(
        Duration::from_millis(OWED_PUSH_TIMEOUT_MS),
        push_rooms(ns, rooms, Some(DEFAULT_REMOTE_ID)),
    )
    .await
    {
        Ok(Ok(report)) => report,
        Ok(Err(err)) => {
            if ns.is_receive_halted() {
                return DetailedRoomPushConfirm::BlockedNoRetry;
            }
            if is_streams_http_403_client_err(&err) {
                return DetailedRoomPushConfirm::Rejected403;
            }
            return DetailedRoomPushConfirm::Retryable;
        }
        Err(_) => return DetailedRoomPushConfirm::Retryable,
    };
    if ns.is_receive_halted() {
        return DetailedRoomPushConfirm::BlockedNoRetry;
    }
    let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await else {
        return DetailedRoomPushConfirm::Retryable;
    };
    let Some(ws_status) = find_workspace_remote_status(ws, &statuses) else {
        return DetailedRoomPushConfirm::Retryable;
    };
    let target_upload_403 = ws_status
        .upload_failures
        .iter()
        .any(|f| rooms.contains(&f.room) && matches!(f.kind, RoomUploadFailureKind::Forbidden));
    if target_upload_403 {
        return DetailedRoomPushConfirm::Rejected403;
    }
    let target_blocks: Vec<_> = ws_status
        .blocked_rooms
        .iter()
        .filter(|b| rooms.contains(&b.room))
        .collect();
    if !target_blocks.is_empty() {
        let is_403_or_rejected = target_blocks.iter().any(|b| {
            matches!(
                b.kind,
                ProtectFailureKind::Unauthorized | ProtectFailureKind::InvalidFrame
            )
        });
        return if is_403_or_rejected {
            DetailedRoomPushConfirm::Rejected403
        } else {
            DetailedRoomPushConfirm::BlockedNoRetry
        };
    }
    let health_ok = matches!(
        ws_status.health,
        RemoteHealthState::Idle
            | RemoteHealthState::CatchingUp
            | RemoteHealthState::Current
            | RemoteHealthState::ProtectionBlocked
    );
    let empty_protection_block = ws_status.health == RemoteHealthState::ProtectionBlocked
        && ws_status.blocked_rooms.is_empty();
    let unexplained_report_block = report.blocked_rooms > 0 && ws_status.blocked_rooms.is_empty();
    if ws_status.paused || empty_protection_block || unexplained_report_block {
        return DetailedRoomPushConfirm::BlockedNoRetry;
    }
    if health_ok {
        DetailedRoomPushConfirm::Confirmed
    } else {
        DetailedRoomPushConfirm::Retryable
    }
}

/// Condition 4: publishes a newly created session `:meta` row safely:
/// - Never resurrects a soft-deleted or archived session.
/// - When `:meta` already has a row for the session, fills ONLY missing fields (never overwrites
///   another device's `title`, `isPinned`, etc.).
pub(crate) async fn publish_create_row_meta_cas_with_client(
    ns: &Namespace,
    repo_client: &Arc<RepoClient>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    record: &PendingCreateRowRecord,
) -> PendingDispatchMetaAction {
    let doc_id = session_doc_id(session_id);
    for _attempt in 0..OWED_CAS_RETRIES {
        let Ok((room_tx_id, meta_rows)) =
            load_meta_docs_cas_with_client(repo_client, workspace_id, &[&doc_id]).await
        else {
            return PendingDispatchMetaAction::RetryLater;
        };
        if is_doc_soft_deleted(&meta_rows, &doc_id) {
            return PendingDispatchMetaAction::Done;
        }
        let ops = if session_present(&meta_rows, &doc_id) {
            let existing: BTreeMap<String, Value> = doc_fields_from_meta(&meta_rows, &doc_id)
                .into_iter()
                .collect();
            if existing.get("isArchived").and_then(Value::as_bool) == Some(true)
                || existing.get("isDeleted").and_then(Value::as_bool) == Some(true)
                || existing.get("deleted").and_then(Value::as_bool) == Some(true)
            {
                return PendingDispatchMetaAction::Done;
            }
            let turn_retired = meta_fields_mark_turn_retired(&existing, &record.logical_turn_id);
            let mut missing_ops = Vec::new();
            for (k, v) in &record.meta_fields {
                if v.is_null() {
                    continue;
                }
                if k == "latestUserMsgId" && turn_retired {
                    continue;
                }
                let already_set = existing
                    .get(k)
                    .is_some_and(|cur| !cur.is_null() && cur.as_str() != Some(""));
                if already_set {
                    continue;
                }
                let Ok(wv) = wire_value_from_json(v) else {
                    return PendingDispatchMetaAction::RetryLater;
                };
                missing_ops.push(set_doc_meta_field(&doc_id, k, wv));
            }
            if missing_ops.is_empty() {
                return PendingDispatchMetaAction::NeedsMetaUpload;
            }
            missing_ops
        } else {
            let mut wire_fields = Vec::with_capacity(record.meta_fields.len());
            for (k, v) in &record.meta_fields {
                let Ok(wv) = wire_value_from_json(v) else {
                    return PendingDispatchMetaAction::RetryLater;
                };
                wire_fields.push((k.clone(), wv));
            }
            upsert_doc(&doc_id, wire_fields, std::iter::empty::<String>())
        };
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => return PendingDispatchMetaAction::NeedsMetaUpload,
            Err(err) if is_precondition_failed(&err) => continue,
            Err(_) => return PendingDispatchMetaAction::RetryLater,
        }
    }
    PendingDispatchMetaAction::RetryLater
}

/// Condition 5: checks whether `logical_turn_id` is still present, unpaused, and unpromoted in
/// `:s:<sid>.mq`.
pub(crate) fn mq_item_is_active_unpaused(doc_root: &Value, logical_turn_id: &str) -> bool {
    if doc_root
        .pointer("/meta/queuePaused")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return false;
    }
    if let Some(ledger) = doc_root
        .get("queuePromotionLedger")
        .and_then(Value::as_object)
    {
        let op_key = format!("queue:{logical_turn_id}");
        if ledger.contains_key(logical_turn_id) || ledger.contains_key(&op_key) {
            return false;
        }
    }
    let Some(mq) = doc_root.get("mq").and_then(Value::as_array) else {
        return false;
    };
    let Some(item) = mq
        .iter()
        .enumerate()
        .find_map(|(i, item)| mq_item_matches_id(item, i, logical_turn_id).then_some(item))
    else {
        return false;
    };
    item.get("paused").and_then(Value::as_bool) != Some(true)
}

/// Condition 5: publishes strictly monotonic `messageQueueUpdatedAt` & `lastUserActivityAt` to
/// `:meta` without touching `latestUserMsgId` and without resurrecting deleted/archived sessions.
pub(crate) async fn publish_queue_stamp_meta_cas_with_client(
    ns: &Namespace,
    repo_client: &Arc<RepoClient>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    qst: &PendingQueueStampRecord,
    now_ms: u64,
) -> PendingDispatchMetaAction {
    let doc_id = session_doc_id(session_id);
    let stamp_ms = now_ms.max(u64::try_from(qst.created_at_ms).unwrap_or(0));
    for _attempt in 0..OWED_CAS_RETRIES {
        let Ok((room_tx_id, meta_rows)) =
            load_meta_docs_cas_with_client(repo_client, workspace_id, &[&doc_id]).await
        else {
            return PendingDispatchMetaAction::RetryLater;
        };
        if !session_present(&meta_rows, &doc_id) {
            return if is_doc_soft_deleted(&meta_rows, &doc_id) {
                PendingDispatchMetaAction::Done
            } else {
                PendingDispatchMetaAction::RetryLater
            };
        }
        let fields: BTreeMap<String, Value> = doc_fields_from_meta(&meta_rows, &doc_id)
            .into_iter()
            .collect();
        if fields.get("isArchived").and_then(Value::as_bool) == Some(true)
            || fields.get("isDeleted").and_then(Value::as_bool) == Some(true)
            || fields.get("deleted").and_then(Value::as_bool) == Some(true)
            || meta_fields_mark_turn_retired(&fields, &qst.logical_turn_id)
        {
            return PendingDispatchMetaAction::Done;
        }
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = if prev_updated > 0 {
            stamp_ms.max(prev_updated.saturating_add(1))
        } else {
            stamp_ms
        };
        let prev_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = prev_activity.max(stamp_ms);

        let Ok(v_updated) = wire_value_from_json(&json!(next_updated)) else {
            return PendingDispatchMetaAction::RetryLater;
        };
        let Ok(v_activity) = wire_value_from_json(&json!(next_activity)) else {
            return PendingDispatchMetaAction::RetryLater;
        };
        let ops = vec![
            set_doc_meta_field(&doc_id, "messageQueueUpdatedAt", v_updated),
            set_doc_meta_field(&doc_id, "lastUserActivityAt", v_activity),
        ];
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => return PendingDispatchMetaAction::NeedsMetaUpload,
            Err(err) if is_precondition_failed(&err) => continue,
            Err(_) => return PendingDispatchMetaAction::RetryLater,
        }
    }
    PendingDispatchMetaAction::RetryLater
}

async fn collect_403_phys_ids(roost: &loro_repo_client::RoostHandle) -> HashSet<String> {
    load_unconfirmed_uploads(roost)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|rec| rec.last_error_403)
        .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
        .collect()
}

async fn collect_unconfirmed_phys_ids(roost: &loro_repo_client::RoostHandle) -> HashSet<String> {
    load_unconfirmed_uploads(roost)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
        .collect()
}

pub(crate) async fn clear_sessions_in_sqlite(
    repo_client: &Arc<RepoClient>,
    ws: &WorkspaceId,
    sessions: &[SessionId],
) {
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    for sid in sessions {
        let roost = ns.roost(session_roost_id(ws, sid));
        drop(clear_all_owed_records_for_session(&roost).await);
    }
}

async fn run_workspace_remote_health_observer(
    ws: WorkspaceId,
    ns: Namespace,
    wake: Arc<Notify>,
    cancel: CancellationToken,
) {
    let mut resubscribe_ms = REMOTE_OBSERVER_RESUBSCRIBE_BASE_MS;
    let mut was_degraded = false;
    loop {
        if cancel.is_cancelled() {
            return;
        }
        let obs_res = tokio::select! {
            () = cancel.cancelled() => return,
            res = ns.subscribe_remote_status(None) => res,
        };
        let mut obs = match obs_res {
            Ok(obs) => {
                resubscribe_ms = REMOTE_OBSERVER_RESUBSCRIBE_BASE_MS;
                obs
            }
            Err(_) => {
                tokio::select! {
                    () = cancel.cancelled() => return,
                    () = tokio::time::sleep(Duration::from_millis(resubscribe_ms)) => {}
                }
                resubscribe_ms = resubscribe_ms
                    .saturating_mul(2)
                    .min(REMOTE_OBSERVER_RESUBSCRIBE_MAX_MS);
                continue;
            }
        };
        loop {
            let next_statuses = tokio::select! {
                () = cancel.cancelled() => return,
                item = obs.next() => item,
            };
            let Some(statuses) = next_statuses else {
                break;
            };
            let Some(ws_status) = find_workspace_remote_status(&ws, &statuses) else {
                continue;
            };
            let degraded = is_workspace_remote_degraded(ws_status);
            if degraded {
                was_degraded = true;
            } else if was_degraded {
                was_degraded = false;
                wake.notify_one();
            }
        }
        tokio::select! {
            () = cancel.cancelled() => return,
            () = tokio::time::sleep(Duration::from_millis(resubscribe_ms)) => {}
        }
        resubscribe_ms = resubscribe_ms
            .saturating_mul(2)
            .min(REMOTE_OBSERVER_RESUBSCRIBE_MAX_MS);
    }
}

#[cfg(test)]
#[path = "owed_dispatch_owner_tests.rs"]
mod tests;
