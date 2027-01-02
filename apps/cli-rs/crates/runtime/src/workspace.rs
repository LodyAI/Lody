use crate::DaemonRuntime;
use crate::actor::SessionHandle;
use crate::automation_runner::{ManagedRunRegistry, tick_workspace_automations};
use crate::cloud_mounts::{is_cloud_workspace_removed, spawn_detach_cloud_workspace};
use crate::delivery_runner::advance_workspace_delivery;
use crate::loro_session_runner::OfferAuthority;
use crate::pr_poller_runner::PrPollBgRunner;
use crate::schedule_runner::tick_workspace_schedules;
use crate::session_chat_data_plane::SessionStorageKind;
use crate::task_scope::{TaskScope, TaskSpawner};
use futures_util::future::join_all;
use lody_app::{
    ApplicationService, AttachedWorkspaceView, VerifiedPrincipal, enforce_command_policy,
};
use lody_kernel::next_supervisor_wake_deadline_ms;
use lody_ports::{
    AutomationWaitRecord, AutomationWorkspaceScope, PortError, PortErrorKind, PortResult,
    SessionId, SessionMetaSnapshot, SessionRunStatus, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, watch};
use tokio::task::AbortHandle;
use tokio_util::sync::CancellationToken;

/// Registry of active session actor handles within a single mounted workspace.
#[derive(Default)]
pub struct SessionRegistry {
    sessions: HashMap<SessionId, SessionHandle>,
}

impl SessionRegistry {
    pub fn get(&self, session_id: &SessionId) -> Option<&SessionHandle> {
        self.sessions.get(session_id)
    }

    pub fn insert(&mut self, session_id: SessionId, handle: SessionHandle) {
        self.sessions.insert(session_id, handle);
    }

    pub fn remove(&mut self, session_id: &SessionId) -> Option<SessionHandle> {
        self.sessions.remove(session_id)
    }

    pub fn remove_if_closed(&mut self, session_id: &SessionId) -> Option<SessionHandle> {
        if self
            .sessions
            .get(session_id)
            .is_some_and(SessionHandle::is_closed)
        {
            self.sessions.remove(session_id)
        } else {
            None
        }
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }

    pub fn drain_pairs(&mut self) -> (Vec<SessionId>, Vec<SessionHandle>) {
        let mut ids = Vec::with_capacity(self.sessions.len());
        let mut handles = Vec::with_capacity(self.sessions.len());
        for (sid, h) in self.sessions.drain() {
            ids.push(sid);
            handles.push(h);
        }
        (ids, handles)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&SessionId, &SessionHandle)> {
        self.sessions.iter()
    }
}

/// Workspace-scoped background supervisor and sync coordination state.
pub struct RemoteSyncState {
    pub supervisor_wake: Arc<Notify>,
    pub supervisor_abort: Option<AbortHandle>,
    pub managed_runs: Arc<ManagedRunRegistry>,
    pub active_automation_checks: Arc<Mutex<HashSet<String>>>,
    pub automation_dispatch_lock: Arc<tokio::sync::Mutex<()>>,
    pub delivery_status_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for RemoteSyncState {
    fn default() -> Self {
        Self {
            supervisor_wake: Arc::new(Notify::new()),
            supervisor_abort: None,
            managed_runs: Arc::new(ManagedRunRegistry::default()),
            active_automation_checks: Arc::new(Mutex::new(HashSet::new())),
            automation_dispatch_lock: Arc::new(tokio::sync::Mutex::new(())),
            delivery_status_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

enum MountState {
    Active {
        scope: TaskScope,
        sessions: SessionRegistry,
        sync: RemoteSyncState,
    },
    Detaching {
        done: watch::Receiver<bool>,
    },
}

/// Drained workspace resources handed to [`crate::DaemonRuntime::shutdown_with_budget`].
pub struct DrainedWorkspace {
    pub workspace_id: WorkspaceId,
    pub session_ids: Vec<SessionId>,
    pub sessions: Vec<SessionHandle>,
    pub scope: TaskScope,
    pub managed_runs: Arc<ManagedRunRegistry>,
    pub done_tx: Option<watch::Sender<bool>>,
}

/// Outcome of initiating a workspace detach transition.
pub enum DetachDisposition {
    Absent,
    JoinedInFlight(watch::Receiver<bool>),
    Started {
        session_ids: Vec<SessionId>,
        sessions: Vec<SessionHandle>,
        scope: TaskScope,
        managed_runs: Arc<ManagedRunRegistry>,
        done_tx: watch::Sender<bool>,
    },
}

/// Cloned synchronization handles needed by a workspace supervisor loop.
pub struct SupervisorResources {
    pub spawner: TaskSpawner,
    pub wake: Arc<Notify>,
    pub managed_runs: Arc<ManagedRunRegistry>,
    pub active_automation_checks: Arc<Mutex<HashSet<String>>>,
    pub automation_dispatch_lock: Arc<tokio::sync::Mutex<()>>,
}

/// Explicit per-workspace lifecycle mount owning its [`TaskScope`] and session registry.
pub struct WorkspaceMount {
    workspace_id: WorkspaceId,
    security_mode: WorkspaceSecurityMode,
    state: MountState,
}

impl WorkspaceMount {
    fn new(
        workspace_id: WorkspaceId,
        security_mode: WorkspaceSecurityMode,
        scope: TaskScope,
    ) -> Self {
        Self {
            workspace_id,
            security_mode,
            state: MountState::Active {
                scope,
                sessions: SessionRegistry::default(),
                sync: RemoteSyncState::default(),
            },
        }
    }

    pub fn security_mode(&self) -> &WorkspaceSecurityMode {
        &self.security_mode
    }

    pub fn is_draining(&self) -> bool {
        matches!(self.state, MountState::Detaching { .. })
    }

    pub fn view(&self) -> AttachedWorkspaceView {
        let active_session_count = match &self.state {
            MountState::Active { sessions, .. } => sessions.len(),
            MountState::Detaching { .. } => 0,
        };
        AttachedWorkspaceView {
            workspace_id: self.workspace_id.clone(),
            security_mode: self.security_mode.clone(),
            active_session_count,
        }
    }

    pub fn spawner(&self) -> Option<TaskSpawner> {
        match &self.state {
            MountState::Active { scope, .. } => Some(scope.spawner()),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn supervisor_wake(&self) -> Option<&Arc<Notify>> {
        match &self.state {
            MountState::Active { sync, .. } => Some(&sync.supervisor_wake),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn managed_runs(&self) -> Option<&Arc<ManagedRunRegistry>> {
        match &self.state {
            MountState::Active { sync, .. } => Some(&sync.managed_runs),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn active_automation_checks(&self) -> Option<&Arc<Mutex<HashSet<String>>>> {
        match &self.state {
            MountState::Active { sync, .. } => Some(&sync.active_automation_checks),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn automation_dispatch_lock(&self) -> Option<&Arc<tokio::sync::Mutex<()>>> {
        match &self.state {
            MountState::Active { sync, .. } => Some(&sync.automation_dispatch_lock),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn delivery_status_lock(&self) -> Option<&Arc<tokio::sync::Mutex<()>>> {
        match &self.state {
            MountState::Active { sync, .. } => Some(&sync.delivery_status_lock),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn supervisor_is_alive(&self) -> bool {
        match &self.state {
            MountState::Active { sync, .. } => sync
                .supervisor_abort
                .as_ref()
                .is_some_and(|handle| !handle.is_finished()),
            MountState::Detaching { .. } => true,
        }
    }

    pub fn set_supervisor_abort(&mut self, abort: AbortHandle) {
        if let MountState::Active { sync, .. } = &mut self.state {
            sync.supervisor_abort = Some(abort);
        }
    }

    pub fn supervisor_resources(&self) -> Option<SupervisorResources> {
        match &self.state {
            MountState::Active { scope, sync, .. } => Some(SupervisorResources {
                spawner: scope.spawner(),
                wake: Arc::clone(&sync.supervisor_wake),
                managed_runs: Arc::clone(&sync.managed_runs),
                active_automation_checks: Arc::clone(&sync.active_automation_checks),
                automation_dispatch_lock: Arc::clone(&sync.automation_dispatch_lock),
            }),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn session(&self, session_id: &SessionId) -> Option<&SessionHandle> {
        match &self.state {
            MountState::Active { sessions, .. } => sessions.get(session_id),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn session_handles(&self) -> Vec<SessionHandle> {
        match &self.state {
            MountState::Active { sessions, .. } => {
                sessions.iter().map(|(_, handle)| handle.clone()).collect()
            }
            MountState::Detaching { .. } => Vec::new(),
        }
    }

    pub fn insert_session(&mut self, session_id: SessionId, handle: SessionHandle) {
        if let MountState::Active { sessions, .. } = &mut self.state {
            sessions.insert(session_id, handle);
        }
    }

    pub fn remove_session(&mut self, session_id: &SessionId) -> Option<SessionHandle> {
        match &mut self.state {
            MountState::Active { sessions, .. } => sessions.remove(session_id),
            MountState::Detaching { .. } => None,
        }
    }

    pub fn remove_session_if_closed(&mut self, session_id: &SessionId) -> Option<SessionHandle> {
        match &mut self.state {
            MountState::Active { sessions, .. } => sessions.remove_if_closed(session_id),
            MountState::Detaching { .. } => None,
        }
    }
}

/// Authoritative workspace mount table exposing only explicit state transitions
/// (`attach`, `get`, `begin_detach`).
#[derive(Default)]
pub struct FleetWorkspaceTable {
    mounts: HashMap<WorkspaceId, WorkspaceMount>,
}

impl FleetWorkspaceTable {
    /// Attaches a workspace mount or validates a security-mode transition on an active mount.
    pub fn attach(
        &mut self,
        workspace_id: &WorkspaceId,
        mode: WorkspaceSecurityMode,
        parent_cancel: &CancellationToken,
    ) -> PortResult<AttachedWorkspaceView> {
        if let Some(existing) = self.mounts.get_mut(workspace_id) {
            if existing.is_draining() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "workspace is currently detaching",
                ));
            }
            existing
                .security_mode
                .validate_transition(&mode)
                .map_err(|msg| PortError::new(PortErrorKind::Conflict, msg))?;
            existing.security_mode = mode;
            return Ok(existing.view());
        }

        let mount = WorkspaceMount::new(
            workspace_id.clone(),
            mode,
            TaskScope::child_from_token(parent_cancel, "workspace"),
        );
        let view = mount.view();
        self.mounts.insert(workspace_id.clone(), mount);
        Ok(view)
    }

    /// Returns an immutable reference to an active (non-detaching) workspace mount.
    pub fn get(&self, workspace_id: &WorkspaceId) -> Option<&WorkspaceMount> {
        self.mounts.get(workspace_id).filter(|m| !m.is_draining())
    }

    /// Returns a mutable reference to an active (non-detaching) workspace mount.
    pub fn get_mut(&mut self, workspace_id: &WorkspaceId) -> Option<&mut WorkspaceMount> {
        self.mounts
            .get_mut(workspace_id)
            .filter(|m| !m.is_draining())
    }

    /// Returns `true` if `workspace_id` is currently transitioning through detach.
    pub fn is_detaching(&self, workspace_id: &WorkspaceId) -> bool {
        self.mounts
            .get(workspace_id)
            .is_some_and(WorkspaceMount::is_draining)
    }

    /// Transitions an active mount to `Detaching`, or joins an in-flight detach receiver.
    pub fn begin_detach(&mut self, workspace_id: &WorkspaceId) -> DetachDisposition {
        let Some(mount) = self.mounts.get_mut(workspace_id) else {
            return DetachDisposition::Absent;
        };
        if let MountState::Detaching { done } = &mount.state {
            return DetachDisposition::JoinedInFlight(done.clone());
        }
        let (done_tx, done_rx) = watch::channel(false);
        let prev = std::mem::replace(&mut mount.state, MountState::Detaching { done: done_rx });
        match prev {
            MountState::Active {
                scope,
                mut sessions,
                sync,
            } => {
                let (session_ids, session_handles) = sessions.drain_pairs();
                DetachDisposition::Started {
                    session_ids,
                    sessions: session_handles,
                    scope,
                    managed_runs: sync.managed_runs,
                    done_tx,
                }
            }
            MountState::Detaching { .. } => DetachDisposition::Absent,
        }
    }

    /// Removes the detaching mount entry once teardown finishes.
    pub fn finish_detach(&mut self, workspace_id: &WorkspaceId) {
        self.mounts.remove(workspace_id);
    }

    /// Drains all mounted workspaces for runtime-wide shutdown.
    pub fn drain_all(&mut self) -> (Vec<DrainedWorkspace>, Vec<watch::Receiver<bool>>) {
        let mut drained = Vec::new();
        let mut in_flight = Vec::new();
        for (workspace_id, mount) in self.mounts.drain() {
            match mount.state {
                MountState::Active {
                    scope,
                    mut sessions,
                    sync,
                } => {
                    let (session_ids, session_handles) = sessions.drain_pairs();
                    drained.push(DrainedWorkspace {
                        workspace_id,
                        session_ids,
                        sessions: session_handles,
                        scope,
                        managed_runs: sync.managed_runs,
                        done_tx: None,
                    });
                }
                MountState::Detaching { done } => {
                    in_flight.push(done);
                }
            }
        }
        (drained, in_flight)
    }

    pub fn get_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<SessionHandle> {
        self.get(workspace_id)
            .and_then(|m| m.session(session_id).cloned())
    }

    pub fn find_session_by_id(
        &self,
        session_id: &SessionId,
    ) -> Option<(WorkspaceId, SessionHandle)> {
        for (ws_id, mount) in &self.mounts {
            if let MountState::Active { sessions, .. } = &mount.state
                && let Some(handle) = sessions.get(session_id)
            {
                return Some((ws_id.clone(), handle.clone()));
            }
        }
        None
    }

    pub fn remove_session(
        &mut self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<SessionHandle> {
        self.mounts
            .get_mut(workspace_id)
            .and_then(|m| m.remove_session(session_id))
    }

    pub fn remove_session_if_closed(
        &mut self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<SessionHandle> {
        self.mounts
            .get_mut(workspace_id)
            .and_then(|m| m.remove_session_if_closed(session_id))
    }

    pub fn list_views(&self) -> Vec<AttachedWorkspaceView> {
        let mut out: Vec<AttachedWorkspaceView> = self
            .mounts
            .values()
            .filter(|m| !m.is_draining())
            .map(WorkspaceMount::view)
            .collect();
        out.sort_by(|a, b| a.workspace_id.cmp(&b.workspace_id));
        out
    }

    pub fn all_sessions(&self) -> Vec<(SessionId, SessionHandle)> {
        let mut out = Vec::new();
        for mount in self.mounts.values() {
            if let MountState::Active { sessions, .. } = &mount.state {
                for (sid, handle) in sessions.iter() {
                    out.push((sid.clone(), handle.clone()));
                }
            }
        }
        out
    }

    /// The supervisor wake handle of every active mount, to signal outside the table lock.
    pub fn supervisor_wakes(&self) -> Vec<Arc<Notify>> {
        self.mounts
            .values()
            .filter_map(|mount| mount.supervisor_wake().cloned())
            .collect()
    }

    pub fn workspace_sessions(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Vec<(SessionId, SessionHandle)> {
        let Some(mount) = self.get(workspace_id) else {
            return Vec::new();
        };
        if let MountState::Active { sessions, .. } = &mount.state {
            sessions
                .iter()
                .map(|(sid, handle)| (sid.clone(), handle.clone()))
                .collect()
        } else {
            Vec::new()
        }
    }
}

/// Spawns the cooperative per-workspace background supervisor loop inside its `TaskScope`.
pub(crate) fn spawn_workspace_supervisor(
    rt_clone: DaemonRuntime,
    ws_clone: WorkspaceId,
    res: SupervisorResources,
) -> AbortHandle {
    let SupervisorResources {
        spawner,
        wake: wake_notify,
        managed_runs,
        active_automation_checks: active_checks,
        automation_dispatch_lock: _,
    } = res;
    let supervisor_spawner = spawner.clone();
    spawner
        .spawn_service("runtime.workspace_supervisor", move |cancel| {
            let rt_clone = rt_clone.clone();
            let ws_clone = ws_clone.clone();
            let supervisor_spawner = supervisor_spawner.clone();
            let managed_runs = Arc::clone(&managed_runs);
            let active_checks = Arc::clone(&active_checks);
            let wake_notify = Arc::clone(&wake_notify);
            async move {
                let mut startup_reconciled = false;
                let mut startup_loro_notified = false;
                let pr_bg = PrPollBgRunner::default();
                loop {
                    if cancel.is_cancelled() {
                        break;
                    }
                    if !startup_loro_notified {
                        startup_loro_notified = true;
                        rt_clone.notify_data_plane_room_changed(
                            &ws_clone,
                            &lody_ports::DataPlaneRoom::Meta,
                        );
                    }
                    let now_ms = rt_clone.deps.clock.now_epoch_ms().as_i64();
                    if is_cloud_workspace_removed(&rt_clone, &ws_clone) {
                        spawn_detach_cloud_workspace(&rt_clone, &ws_clone);
                    }
                    let inbox_next = match rt_clone.deliver_operation_receipts(&ws_clone).await {
                        Ok(next) => next,
                        Err(err) => {
                            Err::<(), _>(err).log_warn_if_err("inbox.deliver_operation_receipts");
                            None
                        }
                    };
                    let sched_next = tick_workspace_schedules(&rt_clone, &ws_clone, now_ms)
                        .await
                        .ok()
                        .flatten();
                    if cancel.is_cancelled() {
                        break;
                    }
                    let auto_next = match tick_workspace_automations(
                        &rt_clone,
                        &ws_clone,
                        &supervisor_spawner,
                        &managed_runs,
                        &active_checks,
                        &wake_notify,
                        &mut startup_reconciled,
                        now_ms,
                    )
                    .await
                    {
                        Ok(next) => next,
                        Err(err) if err.kind == PortErrorKind::Unavailable => None,
                        Err(err) => {
                            Err::<(), _>(err).log_warn_if_err("workspace.tick_automations");
                            None
                        }
                    };
                    if cancel.is_cancelled() {
                        break;
                    }
                    let pr_next = pr_bg
                        .maybe_start(
                            &rt_clone,
                            &ws_clone,
                            &supervisor_spawner,
                            &wake_notify,
                            now_ms,
                        )
                        .await;
                    if cancel.is_cancelled() {
                        break;
                    }
                    let delivery_next = advance_workspace_delivery(&rt_clone, &ws_clone, now_ms)
                        .await
                        .ok()
                        .flatten();
                    if cancel.is_cancelled() {
                        break;
                    }
                    let combined = [inbox_next, sched_next, auto_next, pr_next, delivery_next]
                        .into_iter()
                        .flatten()
                        .min();
                    let after_ms = rt_clone.deps.clock.now_epoch_ms().as_i64();
                    let deadline_ms = next_supervisor_wake_deadline_ms(after_ms, combined);
                    let sleep_dur = Duration::from_millis((deadline_ms - after_ms).max(10) as u64);

                    tokio::select! {
                        biased;
                        _ = cancel.cancelled() => break,
                        _ = wake_notify.notified() => {}
                        _ = tokio::time::sleep(sleep_dur) => {}
                    }
                }
            }
        })
        .abort_handle()
}

/// Ensures `finish_detach` and the level-triggered completion signal fire even on cancellation.
pub(crate) struct DetachCompletionGuard<'a> {
    pub workspaces: &'a RwLock<FleetWorkspaceTable>,
    pub workspace_id: &'a WorkspaceId,
    pub done_tx: Option<watch::Sender<bool>>,
}

impl Drop for DetachCompletionGuard<'_> {
    fn drop(&mut self) {
        self.workspaces.write().finish_detach(self.workspace_id);
        if let Some(tx) = self.done_tx.take() {
            tx.send_replace(true);
        }
    }
}

/// Concurrently drains all detached workspaces and waits within `budget` per workspace.
pub(crate) async fn shutdown_drained_workspaces(
    deps: &crate::DaemonDependencies,
    drained: Vec<DrainedWorkspace>,
    in_flight: Vec<watch::Receiver<bool>>,
    budget: Duration,
) {
    let pty = Arc::clone(&deps.pty);
    drop(
        join_all(drained.into_iter().map(|ws| {
            let pty = Arc::clone(&pty);
            async move {
                ws.managed_runs.stop_all();
                for sid in &ws.session_ids {
                    pty.close_session_terminals(sid);
                }
                let actors_shutdown = async {
                    drop(
                        join_all(ws.sessions.into_iter().map(|handle| async move {
                            handle.shutdown().await;
                        }))
                        .await,
                    );
                };
                drop(tokio::time::timeout(budget, actors_shutdown).await);
                ws.scope.shutdown(budget).await;
            }
        }))
        .await,
    );
    drop(
        join_all(in_flight.into_iter().map(|mut done| async move {
            drop(tokio::time::timeout(budget, done.wait_for(|v| *v)).await);
        }))
        .await,
    );
}

/// Resolves the authoritative requester `userId` for `session/steer`:
/// a trusted local host may preserve an unpinned or matching `turn.user_id` (matching TS local RPC),
/// whereas non-local callers (`AgentSession`, `ConnectedMember`, `EncryptedMember`) and any mismatched
/// `LocalHost` account use the verified `requester` resolved from the principal.
fn resolve_verified_steer_user_id(
    caller: &lody_app::VerifiedPrincipal,
    verified_requester: &UserId,
    claimed_user_id: Option<&str>,
) -> String {
    match caller {
        lody_app::VerifiedPrincipal::LocalHost {
            account_id: None, ..
        } => claimed_user_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| verified_requester.0.clone()),
        lody_app::VerifiedPrincipal::LocalHost {
            account_id: Some(acct),
            ..
        } => match claimed_user_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(claimed) if claimed == acct.0 => claimed.to_string(),
            _ => verified_requester.0.clone(),
        },
        lody_app::VerifiedPrincipal::AgentSession { .. }
        | lody_app::VerifiedPrincipal::ConnectedMember { .. }
        | lody_app::VerifiedPrincipal::EncryptedMember { .. } => verified_requester.0.clone(),
    }
}

impl DaemonRuntime {
    pub(crate) async fn handle_steer_turn_command(
        &self,
        caller: &lody_app::VerifiedPrincipal,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: lody_ports::TurnId,
        prompt: String,
    ) -> PortResult<lody_app::AppResponse> {
        self.ensure_connected_member_plaintext_workspace(caller, &workspace_id)?;
        let requester = self.resolve_session_dispatch_requester(caller).await?;
        let signed_intent_verified = matches!(
            caller,
            lody_app::VerifiedPrincipal::LocalHost { .. }
                | lody_app::VerifiedPrincipal::AgentSession { .. }
                | lody_app::VerifiedPrincipal::EncryptedMember { .. }
        );
        let invocation = lody_kernel::FrozenTurnInvocation {
            turn_id: turn_id.0,
            requester_user_id: requester.0,
            prompt_text: prompt,
            source: lody_kernel::TurnSourceKind::Human,
            adapter_id: "default".to_string(),
            mcp_selection_digest: "default".to_string(),
            signed_intent_verified,
            from_inbox: false,
        };
        let verdict = if let Some(handle) = self.session_handle(&workspace_id, &session_id) {
            handle.steer(invocation).await?
        } else if let Some(runner) = &self.loro_runner {
            runner
                .steer_session(&workspace_id, &session_id.0, invocation)
                .await?
        } else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "session not active",
            ));
        };
        Ok(lody_app::AppResponse::TurnSteered {
            session_id,
            verdict,
        })
    }

    pub(crate) fn steer_session_rpc_sync(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        expected_turn_id: Option<&str>,
        turn: lody_ports::LoroPendingUserTurn,
    ) -> PortResult<lody_app::SessionSteerRpcOutcome> {
        self.tonbo_hold.mark_activity("rpc:session/steer");
        let fut =
            self.handle_steer_session_rpc(caller, workspace_id, session_id, expected_turn_id, turn);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(fut))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(fut)
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "single-threaded tokio runtime cannot block_in_place",
                ))
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(fut)
        } else {
            Err(PortError::new(
                PortErrorKind::Internal,
                "tokio runtime unavailable",
            ))
        }
    }

    pub(crate) async fn handle_steer_session_rpc(
        &self,
        caller: &lody_app::VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        expected_turn_id: Option<&str>,
        turn: lody_ports::LoroPendingUserTurn,
    ) -> PortResult<lody_app::SessionSteerRpcOutcome> {
        let policy_cmd = lody_app::AppCommand::SteerTurn {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            turn_id: lody_ports::TurnId(turn.turn_id.clone()),
            prompt: turn.prompt.clone(),
        };
        enforce_command_policy(caller, &policy_cmd)?;
        self.ensure_connected_member_plaintext_workspace(caller, workspace_id)?;
        let requester = self.resolve_session_dispatch_requester(caller).await?;
        let authority = match caller {
            VerifiedPrincipal::EncryptedMember {
                device_pubkey_hex, ..
            } => OfferAuthority::Device(device_pubkey_hex.clone()),
            VerifiedPrincipal::LocalHost { .. } | VerifiedPrincipal::AgentSession { .. } => {
                OfferAuthority::Local
            }
            _ => OfferAuthority::Unverified,
        };
        let verified_user_id =
            resolve_verified_steer_user_id(caller, &requester, turn.user_id.as_deref());
        if matches!(caller, VerifiedPrincipal::ConnectedMember { .. })
            && self.session_storage_kind(workspace_id, session_id)
                != SessionStorageKind::LocalDataPlane
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "remote steer requires a local session",
            ));
        }
        if !matches!(caller, VerifiedPrincipal::ConnectedMember { .. })
            && let Some(handle) = self.session_handle(workspace_id, session_id)
        {
            let invocation = lody_kernel::FrozenTurnInvocation {
                turn_id: turn.turn_id,
                requester_user_id: verified_user_id,
                prompt_text: turn.prompt,
                source: lody_kernel::TurnSourceKind::Human,
                adapter_id: "default".to_string(),
                mcp_selection_digest: "default".to_string(),
                signed_intent_verified: authority != OfferAuthority::Unverified,
                from_inbox: false,
            };
            return lody_app::SessionSteerRpcOutcome::from_unowned_verdict_result(
                handle.steer(invocation).await,
            );
        }
        if let Some(runner) = &self.loro_runner {
            let mut target_ws = workspace_id.clone();
            if (workspace_id.0 == "*" || workspace_id.0.is_empty()) && caller.is_remote() {
                let (resolved_ws, _) = runner
                    .resolve_steer_workspace_and_meta(workspace_id, &session_id.0)
                    .await?;
                let resolved_cmd = lody_app::AppCommand::SteerTurn {
                    workspace_id: resolved_ws.clone(),
                    session_id: session_id.clone(),
                    turn_id: lody_ports::TurnId(turn.turn_id.clone()),
                    prompt: turn.prompt.clone(),
                };
                enforce_command_policy(caller, &resolved_cmd)?;
                self.ensure_connected_member_plaintext_workspace(caller, &resolved_ws)?;
                target_ws = resolved_ws;
            }
            let mut normalized_turn = turn;
            normalized_turn.user_id = Some(verified_user_id);
            return runner
                .steer_session_rpc(
                    &target_ws,
                    &session_id.0,
                    expected_turn_id,
                    normalized_turn,
                    &authority,
                )
                .await;
        }
        Ok(lody_app::SessionSteerRpcOutcome {
            applied: false,
            recovery_owned: false,
            disposition: "no-active-turn",
            error: None,
        })
    }

    pub(crate) async fn execute_cancel_session_core(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: Option<&str>,
        subagent_task_id: Option<&str>,
        cancel_id: Option<&str>,
        pause_inbox: bool,
    ) -> PortResult<crate::loro_cancel::CancelOutcome> {
        // Data-plane (Roost/Loro) sessions must cancel through the Loro runner first. A stale
        // legacy actor handle (or one spawned by an unrelated path) cannot stop a live Loro turn
        // and must not preempt the runner; otherwise the legacy `cancel_targeted` reports
        // `applied: false` while the running turn keeps executing. A remote/deleted/unknown
        // session must never be executed locally, so it is a no-op cancel.
        match self.session_storage_kind(workspace_id, session_id) {
            SessionStorageKind::LocalDataPlane => {
                if let Some(runner) = &self.loro_runner {
                    return runner
                        .cancel_session_targeted(
                            workspace_id,
                            &session_id.0,
                            turn_id,
                            subagent_task_id,
                            cancel_id,
                            pause_inbox,
                        )
                        .await;
                }
            }
            SessionStorageKind::NonLocal => {
                return Ok(crate::loro_cancel::CancelOutcome::default());
            }
            SessionStorageKind::Legacy => {}
        }
        if let Some(handle) = self.session_handle(workspace_id, session_id) {
            let out = handle
                .cancel_targeted(turn_id, subagent_task_id, cancel_id, pause_inbox)
                .await?;
            if out.paused_inbox && self.deps.engine.is_connected() {
                self.deps
                    .engine
                    .set_message_queue_paused(workspace_id, session_id, true)
                    .log_warn_if_err("runtime.pause_mq_on_cancel");
            }
            return Ok(out);
        }
        if let Some(runner) = &self.loro_runner {
            return runner
                .cancel_session_targeted(
                    workspace_id,
                    &session_id.0,
                    turn_id,
                    subagent_task_id,
                    cancel_id,
                    pause_inbox,
                )
                .await;
        }
        if subagent_task_id.is_some() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "The parent turn is no longer active.",
            ));
        }
        let paused_inbox = pause_inbox && turn_id.is_none();
        if paused_inbox {
            let deps = Arc::clone(&self.deps);
            let ws = workspace_id.clone();
            let sid = session_id.clone();
            tokio::task::spawn_blocking(move || -> PortResult<()> {
                deps.inbox.set_inbox_paused(&ws, &sid, true)?;
                if deps.engine.is_connected() {
                    deps.engine
                        .set_message_queue_paused(&ws, &sid, true)
                        .log_warn_if_err("runtime.pause_mq_on_cancel");
                }
                Ok(())
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        }
        Ok(crate::loro_cancel::CancelOutcome {
            applied: false,
            paused_inbox,
        })
    }

    pub(crate) fn is_session_archived(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> bool {
        if self
            .deps
            .engine
            .read_session_meta(workspace_id, session_id)
            .ok()
            .flatten()
            .is_some_and(|m| m.deleted || m.status == SessionRunStatus::Archived)
        {
            return true;
        }
        let key = (workspace_id.clone(), session_id.clone());
        let dp_info = self.data_plane_slot.read().as_ref().and_then(|dp| {
            dp.read_session_meta_entry(workspace_id, &session_id.0)
                .ok()
                .flatten()
        });
        if let Some(info) = dp_info {
            if info.is_archived {
                return true;
            }
            if self.archived_sessions.read().get(&key) == Some(&false) {
                return true;
            }
            return self
                .loro_runner
                .as_ref()
                .is_some_and(|runner| runner.is_session_archived(workspace_id, &session_id.0));
        }
        if self.archived_sessions.read().contains_key(&key) {
            return true;
        }
        self.loro_runner
            .as_ref()
            .is_some_and(|runner| runner.is_session_archived(workspace_id, &session_id.0))
    }

    pub(crate) async fn record_archive_tombstone(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) {
        if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" {
            lody_telemetry::tracing::warn!(
                session_id = %session_id.0,
                "refused to record archive tombstone for wildcard or empty workspace_id"
            );
            return;
        }
        let deps = Arc::clone(&self.deps);
        let dp_opt = self.data_plane_slot.read().clone();
        let ws = workspace_id.clone();
        let sid = session_id.clone();
        let dp_confirmed = tokio::task::spawn_blocking(move || {
            crate::ignore_unwired(deps.inbox.set_inbox_paused(&ws, &sid, true))
                .log_warn_if_err("runtime.pause_inbox_on_archive");

            let session_doc_id = format!("session-{}", sid.0);
            let meta = match deps.engine.read_session_meta(&ws, &sid) {
                Ok(Some(mut existing)) => {
                    existing.status = SessionRunStatus::Archived;
                    existing.queue_paused = true;
                    Some(existing)
                }
                Ok(None) => {
                    let deleted_check = dp_opt
                        .as_ref()
                        .map(|dp| dp.is_meta_doc_deleted(&ws, &session_doc_id));
                    match deleted_check {
                        Some(Ok(true)) => None,
                        Some(Err(err)) => {
                            lody_telemetry::tracing::warn!(
                                workspace_id = %ws.0,
                                session_id = %sid.0,
                                error = %err,
                                "runtime.check_deleted_on_archive"
                            );
                            None
                        }
                        None | Some(Ok(false)) => Some(SessionMetaSnapshot {
                            workspace_id: ws.clone(),
                            session_id: sid.clone(),
                            root_session_id: sid.clone(),
                            owner_user_id: UserId("local-host".to_string()),
                            owner_machine_id: deps.machine_id.clone(),
                            deleted: false,
                            local_project_id: None,
                            base_branch: None,
                            title: None,
                            status: SessionRunStatus::Archived,
                            queue_paused: true,
                            queued_count: 0,
                            agent_config_id: None,
                            agent_config_fingerprint: None,
                            latest_user_msg_id: None,
                            last_handled_user_msg_id: None,
                            linked_pull_requests: Vec::new(),
                        }),
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws.0,
                        session_id = %sid.0,
                        error = %err,
                        "runtime.read_session_meta_on_archive"
                    );
                    None
                }
            };
            let Some(meta) = meta else {
                return false;
            };
            if let Err(err) = crate::ignore_unwired(deps.engine.upsert_session_meta(&meta)) {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %sid.0,
                    error = %err,
                    "runtime.upsert_archived_session_meta"
                );
                return false;
            }

            let mut dp_confirmed = false;
            if let Some(dp) = dp_opt {
                let mut fields = BTreeMap::new();
                fields.insert("isArchived".to_string(), json!(true));
                fields.insert("status".to_string(), json!({ "type": "idle" }));
                crate::ignore_unwired(dp.update_loro_session_meta_fields(&ws, &sid.0, &fields))
                    .log_warn_if_err("runtime.upsert_loro_archived_tombstone");
                dp_confirmed = dp
                    .read_session_meta_entry(&ws, &sid.0)
                    .ok()
                    .flatten()
                    .is_some_and(|info| info.is_archived);
            }
            dp_confirmed
        })
        .await
        .warn_on_err("runtime.record_archive_tombstone_join")
        .unwrap_or(false);
        self.archived_sessions
            .write()
            .insert((workspace_id.clone(), session_id.clone()), dp_confirmed);
    }

    pub(crate) async fn resolve_session_workspace_id_async(
        &self,
        session_id: &SessionId,
    ) -> PortResult<Option<WorkspaceId>> {
        if session_id.0.trim().is_empty() {
            return Ok(None);
        }
        {
            let guard = self.workspaces.read();
            if let Some((ws_id, handle)) = guard.find_session_by_id(session_id)
                && !handle.is_closed()
                && !ws_id.0.trim().is_empty()
                && ws_id.0 != "*"
            {
                return Ok(Some(ws_id));
            }
        }
        if let Some(runner) = &self.loro_runner
            && let Some(ws_id) = runner.find_session_workspace(&session_id.0)
        {
            return Ok(Some(ws_id));
        }
        let rt = self.clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || rt.resolve_session_workspace_id(&sid))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    pub(crate) fn resolve_session_workspace_id_fast(
        &self,
        session_id: &SessionId,
    ) -> PortResult<Option<WorkspaceId>> {
        if session_id.0.trim().is_empty() {
            return Ok(None);
        }
        {
            let guard = self.workspaces.read();
            if let Some((ws_id, handle)) = guard.find_session_by_id(session_id)
                && !handle.is_closed()
                && !ws_id.0.trim().is_empty()
                && ws_id.0 != "*"
            {
                return Ok(Some(ws_id));
            }
        }
        if let Some(runner) = &self.loro_runner
            && let Some(ws_id) = runner.find_session_workspace(&session_id.0)
        {
            return Ok(Some(ws_id));
        }
        if let Some(ws_id) = self.deps.inbox.find_session_workspace(session_id)?
            && !ws_id.0.trim().is_empty()
            && ws_id.0 != "*"
        {
            return Ok(Some(ws_id));
        }
        Ok(None)
    }

    pub(crate) fn resolve_session_workspace_id(
        &self,
        session_id: &SessionId,
    ) -> PortResult<Option<WorkspaceId>> {
        if let Some(ws) = self.resolve_session_workspace_id_fast(session_id)? {
            return Ok(Some(ws));
        }
        if session_id.0.trim().is_empty() {
            return Ok(None);
        }
        if let Some(ws) = self
            .archived_sessions
            .read()
            .keys()
            .find(|(ws, sid)| sid == session_id && !ws.0.trim().is_empty() && ws.0 != "*")
            .map(|(ws, _)| ws.clone())
        {
            return Ok(Some(ws));
        }

        let mut seen = BTreeSet::new();
        let mut candidates = Vec::new();
        let mut push_candidate = |ws: WorkspaceId| {
            let trimmed = ws.0.trim();
            if !trimmed.is_empty() && trimmed != "*" && seen.insert(trimmed.to_string()) {
                candidates.push(WorkspaceId(trimmed.to_string()));
            }
        };

        let closed_actor_ws = {
            let guard = self.workspaces.read();
            let found = guard
                .find_session_by_id(session_id)
                .map(|(ws, _)| ws)
                .filter(|ws| !ws.0.trim().is_empty() && ws.0 != "*");
            for view in guard.list_views() {
                push_candidate(view.workspace_id);
            }
            found
        };
        if let Some(runner) = &self.loro_runner {
            for ws in runner.known_workspace_ids() {
                push_candidate(WorkspaceId(ws));
            }
        }
        let dp = self.data_plane.clone();
        if let Some(dp) = &dp {
            for ws in dp.list_known_workspace_ids() {
                push_candidate(ws);
            }
        } else if let Some(dir) = self.project_catalog_data_dir.as_deref()
            && let Ok(raw) = std::fs::read_to_string(dir.join("workspace-catalog.json"))
            && let Ok(catalog) = serde_json::from_str::<Value>(&raw)
        {
            if let Some(active) = catalog.get("activeWorkspaceId").and_then(Value::as_str) {
                push_candidate(WorkspaceId(active.to_string()));
            }
            if let Some(rows) = catalog.get("workspaces").and_then(Value::as_array) {
                for row in rows {
                    let is_active = row
                        .get("state")
                        .and_then(Value::as_str)
                        .is_none_or(|state| state == "active");
                    if is_active && let Some(id) = row.get("workspaceId").and_then(Value::as_str) {
                        push_candidate(WorkspaceId(id.to_string()));
                    }
                }
            }
        }
        push_candidate(WorkspaceId("local".to_string()));

        for ws in candidates {
            if let Some(dp) = &dp {
                match dp.read_session_meta_fields_map(&ws, &session_id.0) {
                    Ok(Some(_)) => return Ok(Some(ws)),
                    Ok(None) => {}
                    Err(err) if err.kind == PortErrorKind::Forbidden => {}
                    Err(err) => return Err(err),
                }
            } else if self.deps.engine.is_connected() {
                match self.deps.engine.read_session_meta(&ws, session_id) {
                    Ok(Some(_)) => return Ok(Some(ws)),
                    Ok(None) => {}
                    Err(err)
                        if matches!(
                            err.kind,
                            PortErrorKind::Forbidden | PortErrorKind::Unavailable
                        ) => {}
                    Err(err) => return Err(err),
                }
            }

            match self.deps.history.read_session_turns(&ws, session_id) {
                Ok(turns) if !turns.is_empty() => return Ok(Some(ws)),
                Ok(_) => {}
                Err(err)
                    if matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unavailable
                    ) => {}
                Err(err) => return Err(err),
            }

            if let Some(dp) = &dp {
                match dp.read_session_doc_snapshot_fields(&ws, &session_id.0) {
                    Ok(Some(_)) => return Ok(Some(ws)),
                    Ok(None) => {}
                    Err(err) if err.kind == PortErrorKind::Forbidden => {}
                    Err(err) => return Err(err),
                }
            }
        }

        Ok(closed_actor_ws)
    }

    pub(crate) async fn resolve_session_dispatch_requester(
        &self,
        caller: &VerifiedPrincipal,
    ) -> PortResult<UserId> {
        match caller {
            VerifiedPrincipal::AgentSession {
                workspace_id,
                session_id,
                machine_id,
                account_id,
            } => {
                if machine_id != &self.deps.machine_id {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "agent session machineId does not match this host",
                    ));
                }
                if let Some(uid) = account_id {
                    return Ok(uid.clone());
                }
                if let Some(handle) = self.session_handle(workspace_id, session_id)
                    && let Ok(Some(uid)) = handle.inspect_driving_user().await
                {
                    return Ok(uid);
                }
                if let Ok(Some(meta)) = self.deps.engine.read_session_meta(workspace_id, session_id)
                    && !meta.deleted
                    && &meta.workspace_id == workspace_id
                    && meta.owner_machine_id == self.deps.machine_id
                {
                    return Ok(meta.owner_user_id);
                }
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invoking agent session is not active on this host",
                ))
            }
            _ => Ok(caller
                .effective_user_id()
                .cloned()
                .unwrap_or_else(|| UserId("local-host".to_string()))),
        }
    }

    pub(crate) async fn authorize_schedule_caller(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: Option<&SessionId>,
    ) -> PortResult<UserId> {
        let effective_session_id = match caller {
            VerifiedPrincipal::AgentSession {
                session_id,
                machine_id,
                ..
            } => {
                if machine_id != &self.deps.machine_id {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedule tools require the invoking Session owner",
                    ));
                }
                Some(session_id)
            }
            _ => invoking_session_id,
        };

        if let Some(sid) = effective_session_id {
            let meta_opt = self.deps.engine.read_session_meta(workspace_id, sid)?;
            let Some(meta) = meta_opt else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            };
            if meta.deleted
                || &meta.workspace_id != workspace_id
                || meta.owner_machine_id != self.deps.machine_id
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            }
            if let Some(caller_uid) = caller.effective_user_id()
                && caller_uid != &meta.owner_user_id
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            }
            if let Some(handle) = self.session_handle(workspace_id, sid)
                && let Ok(Some(driving_uid)) = handle.inspect_driving_user().await
                && driving_uid != meta.owner_user_id
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            }
            return Ok(meta.owner_user_id);
        }

        caller.effective_user_id().cloned().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "Schedule commands require a verified user identity",
            )
        })
    }

    pub(crate) async fn verify_owned_automation_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        principal_uid: &UserId,
    ) -> PortResult<()> {
        match self.deps.engine.read_session_meta(workspace_id, session_id) {
            Ok(Some(meta)) => {
                if meta.deleted
                    || &meta.workspace_id != workspace_id
                    || meta.owner_machine_id != self.deps.machine_id
                {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_SESSION_UNAVAILABLE",
                    ));
                }
                if meta.status == SessionRunStatus::Archived {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "AUTOMATION_SESSION_ARCHIVED",
                    ));
                }
                if &meta.owner_user_id != principal_uid {
                    let local_project_id = self
                        .data_plane
                        .as_ref()
                        .and_then(|dp| {
                            dp.read_session_meta_entry(workspace_id, &session_id.0)
                                .ok()
                                .flatten()
                        })
                        .and_then(|info| info.local_project_id)
                        .map(|pid| pid.trim().to_string())
                        .filter(|pid| !pid.is_empty())
                        .map(lody_ports::LocalProjectId);
                    let decision = match self.deps.backend.as_ref() {
                        Some(backend) => backend.control_plane().verify_machine_access(
                            &lody_ports::MachineAccessCheck {
                                workspace_id: workspace_id.clone(),
                                requester_user_id: principal_uid.clone(),
                                machine_id: Some(self.deps.machine_id.clone()),
                                local_project_id,
                            },
                        ),
                        None => {
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "AUTOMATION_PERMISSION_UNCONFIRMED",
                            ));
                        }
                    };
                    match decision {
                        Ok(lody_ports::MachineAccessDecision::Allowed) => {}
                        Ok(lody_ports::MachineAccessDecision::Denied { .. }) => {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "AUTOMATION_PERMISSION_DENIED",
                            ));
                        }
                        Err(_) => {
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "AUTOMATION_PERMISSION_UNCONFIRMED",
                            ));
                        }
                    }
                }
                Ok(())
            }
            Ok(None) => {
                if !self.deps.engine.is_connected()
                    && self.session_handle(workspace_id, session_id).is_some()
                {
                    return Ok(());
                }
                Err(PortError::new(
                    PortErrorKind::NotFound,
                    "AUTOMATION_SESSION_UNAVAILABLE",
                ))
            }
            Err(err)
                if err.kind == PortErrorKind::Unavailable && !self.deps.engine.is_connected() =>
            {
                if self.session_handle(workspace_id, session_id).is_some() {
                    Ok(())
                } else {
                    Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_SESSION_UNAVAILABLE",
                    ))
                }
            }
            Err(err) => Err(err),
        }
    }

    pub(crate) async fn authorize_automation_context(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: Option<&SessionId>,
        target_session_id: Option<&SessionId>,
        require_target: bool,
    ) -> PortResult<(UserId, Option<SessionId>)> {
        let requester = self.resolve_session_dispatch_requester(caller).await?;
        let effective_invoking = match caller {
            VerifiedPrincipal::AgentSession { session_id, .. } => Some(session_id),
            _ => invoking_session_id,
        };
        let resolved_target = target_session_id.or(effective_invoking).cloned();
        if let Some(ref sid) = resolved_target {
            self.verify_owned_automation_session(workspace_id, sid, &requester)
                .await?;
        } else if require_target {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "AUTOMATION_SESSION_REQUIRED",
            ));
        }
        Ok((requester, resolved_target))
    }

    pub(crate) fn public_wait_json(
        &self,
        scope: &AutomationWorkspaceScope,
        wait: &AutomationWaitRecord,
    ) -> PortResult<Value> {
        let mut val = serde_json::to_value(wait)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if let Some(inv_id) = &wait.invocation_id
            && let Some(receipt) = self.deps.automation_store.get_receipt(scope, inv_id)?
            && let Some(obj) = val.as_object_mut()
        {
            let mut cont = serde_json::Map::new();
            cont.insert("id".to_string(), json!(receipt.id));
            cont.insert("state".to_string(), json!(receipt.state));
            if let Some(reason) = &receipt.reason {
                cont.insert("reason".to_string(), json!(reason));
            }
            if let Some(turn_id) = &receipt.turn_id {
                cont.insert("turnId".to_string(), json!(turn_id));
            }
            cont.insert("attempts".to_string(), json!(receipt.attempts));
            if let Some(retry_at) = receipt.retry_at {
                cont.insert("retryAt".to_string(), json!(retry_at));
            }
            obj.insert("continuation".to_string(), Value::Object(cont));
        }
        Ok(val)
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::test_support::NoopEngine;
    use lody_ports::TurnId;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn mount_state_guards_late_wake_joins_detach_and_bounds_stuck_sibling_shutdown() {
        let root = TaskScope::root("test_root");
        let root_token = root.token().clone();
        let mut table = FleetWorkspaceTable::default();
        let ws_stuck = WorkspaceId("ws_stuck".to_string());
        let ws_ok = WorkspaceId("ws_ok".to_string());

        table
            .attach(&ws_stuck, WorkspaceSecurityMode::Plaintext, &root_token)
            .expect("attach ws_stuck");
        table
            .attach(&ws_ok, WorkspaceSecurityMode::Plaintext, &root_token)
            .expect("attach ws_ok");

        // Panicked/finished supervisor handle must report not alive so caller rebuilds it.
        let panicking_handle = tokio::spawn(async move {
            panic!("simulated supervisor panic");
        });
        let abort_panicked = panicking_handle.abort_handle();
        let _panicked_res = panicking_handle.await;
        table
            .get_mut(&ws_ok)
            .expect("active ws_ok")
            .set_supervisor_abort(abort_panicked);
        assert!(
            !table
                .get(&ws_ok)
                .expect("active ws_ok")
                .supervisor_is_alive(),
            "finished supervisor must report not alive"
        );

        // Concurrent detach returns JoinedInFlight and late get() never resurrects detaching mount.
        let disp1 = table.begin_detach(&ws_ok);
        let DetachDisposition::Started {
            scope: ok_scope,
            done_tx,
            ..
        } = disp1
        else {
            panic!("expected Started");
        };
        assert!(table.is_detaching(&ws_ok));
        assert!(table.get(&ws_ok).is_none());
        let disp2 = table.begin_detach(&ws_ok);
        let DetachDisposition::JoinedInFlight(mut joined_rx) = disp2 else {
            panic!("expected JoinedInFlight");
        };
        table.finish_detach(&ws_ok);
        done_tx.send_replace(true);
        joined_rx.wait_for(|v| *v).await.expect("detach completion");
        assert!(table.get(&ws_ok).is_none());
        ok_scope.shutdown(Duration::from_millis(50)).await;

        // Re-attach ws_ok alongside ws_stuck and verify paused-time concurrent budget shutdown.
        table
            .attach(&ws_ok, WorkspaceSecurityMode::Plaintext, &root_token)
            .expect("re-attach ws_ok");
        let stuck_spawner = table
            .get(&ws_stuck)
            .and_then(WorkspaceMount::spawner)
            .expect("stuck spawner");
        let ok_spawner = table
            .get(&ws_ok)
            .and_then(WorkspaceMount::spawner)
            .expect("ok spawner");

        // ws_stuck ignores cancellation forever; ws_ok cleans up cooperatively.
        stuck_spawner.spawn_cooperative(|_cancel| std::future::pending::<()>());
        let ok_closed = Arc::new(AtomicBool::new(false));
        let ok_closed_flag = Arc::clone(&ok_closed);
        drop(ok_spawner.spawn_cooperative(move |cancel| async move {
            cancel.cancelled().await;
            ok_closed_flag.store(true, Ordering::SeqCst);
        }));

        root_token.cancel();
        let (drained, _) = table.drain_all();
        let budget = Duration::from_millis(150);
        let reports = tokio::time::timeout(
            Duration::from_millis(300),
            join_all(
                drained
                    .into_iter()
                    .map(|ws| async move { ws.scope.shutdown(budget).await }),
            ),
        )
        .await
        .expect("shutdown with stuck sibling must finish within budget under paused time");
        assert_eq!(reports.len(), 2);
        assert!(ok_closed.load(Ordering::SeqCst));
        root.shutdown(budget).await;
    }

    struct BlockingGate {
        entered_tx: Mutex<Option<std::sync::mpsc::SyncSender<()>>>,
        entered_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        release_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        release_tx: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    }

    impl BlockingGate {
        fn new() -> Arc<Self> {
            let (entered_tx, entered_rx) = std::sync::mpsc::sync_channel(4);
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            Arc::new(Self {
                entered_tx: Mutex::new(Some(entered_tx)),
                entered_rx: Mutex::new(Some(entered_rx)),
                release_rx: Mutex::new(Some(release_rx)),
                release_tx: Mutex::new(Some(release_tx)),
            })
        }

        fn hit_once(&self) {
            let rx_opt = self.release_rx.lock().take();
            if let Some(rx) = rx_opt {
                if let Some(tx) = self.entered_tx.lock().take() {
                    tx.send(()).expect("notify gate entered");
                }
                assert!(
                    rx.recv_timeout(Duration::from_secs(10)).is_ok(),
                    "blocking gate timed out waiting for release"
                );
            }
        }

        fn wait_entered(&self) {
            let rx = self
                .entered_rx
                .lock()
                .take()
                .expect("wait_entered called at most once");
            assert!(
                rx.recv_timeout(Duration::from_secs(10)).is_ok(),
                "timed out waiting for task to enter gated store call"
            );
        }

        fn release(&self) {
            if let Some(tx) = self.release_tx.lock().take()
                && tx.send(()).is_err()
            {
                lody_telemetry::tracing::debug!("gate receiver dropped");
            }
        }
    }

    struct TestStubHistory;
    impl lody_ports::HistoryPort for TestStubHistory {
        fn backend_name(&self) -> &'static str {
            "stub"
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &lody_ports::HistoryTurnRecord,
        ) -> PortResult<()> {
            Ok(())
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<lody_ports::HistoryTurnRecord>> {
            Ok(Vec::new())
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct InstantCompleteAcpSession {
        sink: Arc<dyn lody_ports::AcpEventSink>,
    }

    impl lody_ports::AcpSessionPort for InstantCompleteAcpSession {
        fn acp_session_id(&self) -> &str {
            "acp-nonstarve-1"
        }
        fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
            self.sink
                .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
                    stop_reason: "end_turn".to_string(),
                });
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<lody_ports::SteerVerdict> {
            Ok(lody_ports::SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &lody_ports::PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    struct InstantCompleteAcpLauncher;
    impl lody_ports::AcpLauncherPort for InstantCompleteAcpLauncher {
        fn max_concurrent_starts(&self) -> usize {
            2
        }
        fn launch_session(
            &self,
            _: &lody_ports::AcpSpawnSpec,
            sink: Arc<dyn lody_ports::AcpEventSink>,
        ) -> PortResult<Box<dyn lody_ports::AcpSessionPort>> {
            Ok(Box::new(InstantCompleteAcpSession { sink }))
        }
    }

    struct GatedInboxStore {
        admit_gate: Option<Arc<BlockingGate>>,
        claim_gate: Option<Arc<BlockingGate>>,
        queue: Mutex<std::collections::VecDeque<lody_ports::AdmittedTurnInput>>,
        events: Mutex<Vec<String>>,
        admitted_tx: tokio::sync::watch::Sender<usize>,
        settled_tx: tokio::sync::watch::Sender<usize>,
    }

    impl GatedInboxStore {
        fn new(
            admit_gate: Option<Arc<BlockingGate>>,
            claim_gate: Option<Arc<BlockingGate>>,
        ) -> (
            Arc<Self>,
            tokio::sync::watch::Receiver<usize>,
            tokio::sync::watch::Receiver<usize>,
        ) {
            let (admitted_tx, admitted_rx) = tokio::sync::watch::channel(0);
            let (settled_tx, settled_rx) = tokio::sync::watch::channel(0);
            (
                Arc::new(Self {
                    admit_gate,
                    claim_gate,
                    queue: Mutex::new(std::collections::VecDeque::new()),
                    events: Mutex::new(Vec::new()),
                    admitted_tx,
                    settled_tx,
                }),
                admitted_rx,
                settled_rx,
            )
        }
    }

    impl lody_ports::InboxStorePort for GatedInboxStore {
        fn admit_turn(
            &self,
            input: &lody_ports::AdmittedTurnInput,
        ) -> PortResult<lody_ports::AdmissionVerdict> {
            if let Some(gate) = &self.admit_gate {
                gate.hit_once();
            }
            self.queue.lock().push_back(input.clone());
            self.events
                .lock()
                .push(format!("admit:{}", input.turn_id.0));
            let next = *self.admitted_tx.borrow() + 1;
            self.admitted_tx.send_replace(next);
            Ok(lody_ports::AdmissionVerdict::Admitted)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            turn_id: &TurnId,
            stage: lody_ports::SubmissionStage,
        ) -> PortResult<()> {
            self.events
                .lock()
                .push(format!("stage:{}:{stage:?}", turn_id.0));
            if stage == lody_ports::SubmissionStage::Settled {
                let next = *self.settled_tx.borrow() + 1;
                self.settled_tx.send_replace(next);
            }
            Ok(())
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
            if let Some(gate) = &self.claim_gate {
                gate.hit_once();
            }
            let next = self.queue.lock().pop_front();
            if let Some(ref item) = next {
                self.events.lock().push(format!("claim:{}", item.turn_id.0));
            }
            Ok(next)
        }
        fn record_delegated_result(
            &self,
            _: &lody_ports::DelegatedResultRecord,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
    }

    struct GatedScheduleLedgerStore {
        gate: Arc<BlockingGate>,
        inner: lody_ports::UnavailableScheduleLedger,
    }

    impl lody_ports::ScheduleLedgerPort for GatedScheduleLedgerStore {
        fn read_planning_cursor(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            aid: &str,
        ) -> PortResult<Option<lody_ports::ScheduleCursorRecord>> {
            self.inner.read_planning_cursor(ws, sid, aid)
        }
        fn commit_planned_slot(
            &self,
            cursor: &lody_ports::ScheduleCursorRecord,
            run: Option<&lody_ports::ScheduleLedgerRunRecord>,
        ) -> PortResult<()> {
            self.inner.commit_planned_slot(cursor, run)
        }
        fn get_run(
            &self,
            run_key: &str,
        ) -> PortResult<Option<lody_ports::ScheduleLedgerRunRecord>> {
            self.inner.get_run(run_key)
        }
        fn unfinished_runs(
            &self,
            _ws: &WorkspaceId,
        ) -> PortResult<Vec<lody_ports::ScheduleLedgerRunRecord>> {
            self.gate.hit_once();
            Ok(Vec::new())
        }
        fn transition_run(
            &self,
            run_key: &str,
            allowed_from: &[lody_ports::ScheduleRunState],
            next_state: lody_ports::ScheduleRunState,
            updated_payload_json: &str,
        ) -> PortResult<()> {
            self.inner
                .transition_run(run_key, allowed_from, next_state, updated_payload_json)
        }
        fn has_consumed_complete_message(&self, ws: &WorkspaceId, sid: &str) -> PortResult<bool> {
            self.inner.has_consumed_complete_message(ws, sid)
        }
    }

    struct GatedAutomationStore {
        gate: Arc<BlockingGate>,
        inner: lody_ports::UnavailableAutomationStore,
    }

    impl lody_ports::AutomationStorePort for GatedAutomationStore {
        fn workspace_run_logs_dir(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
        ) -> std::path::PathBuf {
            self.inner.workspace_run_logs_dir(scope)
        }
        fn register_wait(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            sid: &SessionId,
            uid: &UserId,
            input: &lody_ports::AutomationRegistrationInput,
            now_ms: i64,
        ) -> PortResult<lody_ports::AutomationWaitRecord> {
            self.inner.register_wait(scope, sid, uid, input, now_ms)
        }
        fn register_run(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            sid: &SessionId,
            uid: &UserId,
            input: &lody_ports::AutomationRunInput,
            now_ms: i64,
        ) -> PortResult<lody_ports::AutomationWaitRecord> {
            self.inner.register_run(scope, sid, uid, input, now_ms)
        }
        fn get_wait(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
        ) -> PortResult<Option<lody_ports::AutomationWaitRecord>> {
            self.inner.get_wait(scope, wait_id)
        }
        fn list_waits(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            owner_user_id: Option<&UserId>,
            sid: Option<&SessionId>,
        ) -> PortResult<Vec<lody_ports::AutomationWaitRecord>> {
            self.inner.list_waits(scope, owner_user_id, sid)
        }
        fn due_waits(
            &self,
            _scope: &lody_ports::AutomationWorkspaceScope,
            _now_ms: i64,
            _limit: usize,
        ) -> PortResult<Vec<lody_ports::AutomationWaitRecord>> {
            self.gate.hit_once();
            Ok(Vec::new())
        }
        fn claim_wait(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
            now_ms: i64,
        ) -> PortResult<Option<lody_ports::AutomationWaitRecord>> {
            self.inner.claim_wait(scope, wait_id, now_ms)
        }
        fn claim_run_start(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
            now_ms: i64,
        ) -> PortResult<bool> {
            self.inner.claim_run_start(scope, wait_id, now_ms)
        }
        fn record_run_pid(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
            pid: u32,
            now_ms: i64,
        ) -> PortResult<()> {
            self.inner.record_run_pid(scope, wait_id, pid, now_ms)
        }
        fn record_run_exit(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
            exit: &lody_ports::AutomationRunExit,
            now_ms: i64,
        ) -> PortResult<Option<lody_ports::AutomationWaitRecord>> {
            self.inner.record_run_exit(scope, wait_id, exit, now_ms)
        }
        fn orphan_started_runs(
            &self,
            _scope: &lody_ports::AutomationWorkspaceScope,
            _now_ms: i64,
        ) -> PortResult<usize> {
            Ok(0)
        }
        fn finish_wait_not_ready(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            completion: &lody_ports::AutomationWaitCompletion,
            next_check_at: i64,
        ) -> PortResult<()> {
            self.inner
                .finish_wait_not_ready(scope, completion, next_check_at)
        }
        fn finish_wait_matched(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            completion: &lody_ports::AutomationWaitCompletion,
            result: &lody_ports::AutomationMatchResult,
        ) -> PortResult<Option<lody_ports::AutomationReceiptRecord>> {
            self.inner.finish_wait_matched(scope, completion, result)
        }
        fn finish_wait_error(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
            error_msg: &str,
            failed: bool,
            next_check_at: i64,
            now_ms: i64,
        ) -> PortResult<()> {
            self.inner
                .finish_wait_error(scope, wait_id, error_msg, failed, next_check_at, now_ms)
        }
        fn expire_wait(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            wait_id: &str,
            now_ms: i64,
        ) -> PortResult<()> {
            self.inner.expire_wait(scope, wait_id, now_ms)
        }
        fn cancel_item(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            id: &str,
            now_ms: i64,
        ) -> PortResult<Option<Value>> {
            self.inner.cancel_item(scope, id, now_ms)
        }
        fn get_receipt(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            receipt_id: &str,
        ) -> PortResult<Option<lody_ports::AutomationReceiptRecord>> {
            self.inner.get_receipt(scope, receipt_id)
        }
        fn actionable_receipts(
            &self,
            _scope: &lody_ports::AutomationWorkspaceScope,
            _now_ms: i64,
            _limit: usize,
        ) -> PortResult<Vec<lody_ports::AutomationReceiptRecord>> {
            Ok(Vec::new())
        }
        fn update_receipt(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            receipt_id: &str,
            patch: &lody_ports::AutomationReceiptPatch,
        ) -> PortResult<()> {
            self.inner.update_receipt(scope, receipt_id, patch)
        }
        fn read_session_settings(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            sid: &SessionId,
        ) -> PortResult<Value> {
            self.inner.read_session_settings(scope, sid)
        }
        fn configure_session_settings(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            sid: &SessionId,
            uid: &UserId,
            settings: &Value,
            now_ms: i64,
        ) -> PortResult<Value> {
            self.inner
                .configure_session_settings(scope, sid, uid, settings, now_ms)
        }
        fn list_activities(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
            owner_user_id: Option<&UserId>,
            sid: Option<&SessionId>,
            limit: usize,
            before: Option<&lody_ports::AutomationActivityCursor>,
        ) -> PortResult<lody_ports::AutomationActivityPage> {
            self.inner
                .list_activities(scope, owner_user_id, sid, limit, before)
        }
        fn next_due_at(
            &self,
            _scope: &lody_ports::AutomationWorkspaceScope,
        ) -> PortResult<Option<i64>> {
            Ok(None)
        }
        fn erase_workspace_store(
            &self,
            scope: &lody_ports::AutomationWorkspaceScope,
        ) -> PortResult<()> {
            self.inner.erase_workspace_store(scope)
        }
    }

    fn build_non_starve_runtime(
        inbox: Arc<dyn lody_ports::InboxStorePort>,
        schedule_ledger: Arc<dyn lody_ports::ScheduleLedgerPort>,
        automation_store: Arc<dyn lody_ports::AutomationStorePort>,
    ) -> crate::DaemonRuntime {
        let mid = lody_ports::MachineId("m_nonstarve".to_string());
        let deps = crate::DaemonDependencies {
            engine: Arc::new(NoopEngine { connected: false }),
            history: Arc::new(TestStubHistory),
            inbox,
            schedule_ledger,
            automation_store,
            acp: Arc::new(InstantCompleteAcpLauncher),
            clock: Arc::new(lody_ports::VirtualClock::new(1_000)),
            ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
            ..crate::test_support::noop_deps(mid.clone())
        };
        crate::DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(200))
    }

    async fn assert_concurrent_heartbeat_and_status_progress(
        runtime: &crate::DaemonRuntime,
        caller: &VerifiedPrincipal,
    ) {
        let (hb_tx, mut hb_rx) = tokio::sync::mpsc::channel::<usize>(16);
        let hb_task = tokio::spawn(async move {
            for idx in 0..10 {
                tokio::task::yield_now().await;
                hb_tx.send(idx).await.expect("send heartbeat");
            }
        });
        let mut seen = Vec::new();
        while let Some(idx) = tokio::time::timeout(Duration::from_secs(5), hb_rx.recv())
            .await
            .expect("heartbeat must not starve on 1-worker Tokio runtime")
        {
            seen.push(idx);
        }
        assert_eq!(seen, (0..10).collect::<Vec<_>>());
        hb_task.await.expect("heartbeat join");

        let status = tokio::time::timeout(
            Duration::from_secs(5),
            runtime.query_async(caller, lody_app::AppQuery::DaemonStatus),
        )
        .await
        .expect("DaemonStatus must not starve on 1-worker Tokio runtime")
        .expect("DaemonStatus ok");
        assert!(matches!(status, lody_app::AppResponse::DaemonStatus(_)));
    }

    #[test]
    fn single_worker_tokio_runtime_does_not_starve_while_gated_inbox_and_session_actor_block() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("1-worker tokio runtime");

        rt.block_on(async {
            let admit_gate = BlockingGate::new();
            let claim_gate = BlockingGate::new();
            let (inbox, mut admitted_rx, mut settled_rx) =
                GatedInboxStore::new(Some(Arc::clone(&admit_gate)), Some(Arc::clone(&claim_gate)));
            let runtime = build_non_starve_runtime(
                Arc::clone(&inbox) as Arc<dyn lody_ports::InboxStorePort>,
                Arc::new(lody_ports::UnavailableScheduleLedger),
                Arc::new(lody_ports::UnavailableAutomationStore),
            );
            let caller = VerifiedPrincipal::LocalHost {
                caller_pid: Some(100),
                account_id: None,
            };
            let ws = WorkspaceId("local".to_string());
            let sid = SessionId("00000000-0000-4000-8000-000000000333".to_string());

            let rt_send = runtime.clone();
            let caller_send = caller.clone();
            let ws_send = ws.clone();
            let sid_send = sid.clone();
            let send_task = tokio::spawn(async move {
                rt_send
                    .execute_async(
                        &caller_send,
                        lody_app::AppCommand::SendChat {
                            workspace_id: ws_send,
                            session_id: sid_send,
                            turn_id: TurnId("t_nonstarve_1".to_string()),
                            custom_acp: None,
                            mcp_server_ids: Vec::new(),
                            prompt: "first".to_string(),
                            mode_id: None,
                            model_id: None,
                        },
                    )
                    .await
            });

            // 1. While execute_async is blocked inside InboxStorePort::admit_turn, the 1-worker
            //    Tokio runtime continues advancing heartbeats and control queries.
            admit_gate.wait_entered();
            assert_concurrent_heartbeat_and_status_progress(&runtime, &caller).await;
            admit_gate.release();

            let resp1 = send_task
                .await
                .expect("send_task join")
                .expect("send_task ok");
            assert!(matches!(
                resp1,
                lody_app::AppResponse::SessionAccepted { .. }
            ));

            // 2. While SessionActor is blocked inside InboxStorePort::claim_next_runnable, the
            //    1-worker Tokio runtime still advances heartbeats and control queries.
            claim_gate.wait_entered();
            assert_concurrent_heartbeat_and_status_progress(&runtime, &caller).await;

            // Enqueue a second turn while the first is being claimed (spawned so
            // `inspect_phase` waits for the actor after claim_gate releases); FIFO order inside
            // the actor must be preserved.
            let rt_send2 = runtime.clone();
            let caller_send2 = caller.clone();
            let ws_send2 = ws.clone();
            let sid_send2 = sid.clone();
            let send2_task = tokio::spawn(async move {
                rt_send2
                    .execute_async(
                        &caller_send2,
                        lody_app::AppCommand::SendChat {
                            workspace_id: ws_send2,
                            session_id: sid_send2,
                            turn_id: TurnId("t_nonstarve_2".to_string()),
                            custom_acp: None,
                            mcp_server_ids: Vec::new(),
                            prompt: "second".to_string(),
                            mode_id: None,
                            model_id: None,
                        },
                    )
                    .await
            });
            claim_gate.release();

            let resp2 = send2_task
                .await
                .expect("send2_task join")
                .expect("second SendChat ok");
            assert!(matches!(
                resp2,
                lody_app::AppResponse::SessionAccepted { .. }
            ));
            tokio::time::timeout(Duration::from_secs(5), admitted_rx.wait_for(|&c| c >= 2))
                .await
                .expect("both turns admitted")
                .expect("admitted watch open");

            tokio::time::timeout(Duration::from_secs(10), settled_rx.wait_for(|&c| c >= 2))
                .await
                .expect("both turns must settle")
                .expect("settled watch open");

            let events = inbox.events.lock().clone();
            let claim_1 = events
                .iter()
                .position(|e| e == "claim:t_nonstarve_1")
                .expect("claim t_nonstarve_1");
            let settle_1 = events
                .iter()
                .position(|e| e == "stage:t_nonstarve_1:Settled")
                .expect("settle t_nonstarve_1");
            let claim_2 = events
                .iter()
                .position(|e| e == "claim:t_nonstarve_2")
                .expect("claim t_nonstarve_2");
            let settle_2 = events
                .iter()
                .position(|e| e == "stage:t_nonstarve_2:Settled")
                .expect("settle t_nonstarve_2");
            assert!(
                claim_1 < settle_1 && settle_1 < claim_2 && claim_2 < settle_2,
                "FIFO order violated: {events:?}"
            );

            runtime
                .shutdown_with_budget(Duration::from_millis(250))
                .await;
        });
    }

    #[test]
    fn single_worker_tokio_runtime_does_not_starve_while_gated_schedule_and_automation_stores_block()
     {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("1-worker tokio runtime");

        rt.block_on(async {
            let sched_gate = BlockingGate::new();
            let auto_gate = BlockingGate::new();
            let (inbox, _, _) = GatedInboxStore::new(None, None);
            let sched = Arc::new(GatedScheduleLedgerStore {
                gate: Arc::clone(&sched_gate),
                inner: lody_ports::UnavailableScheduleLedger,
            });
            let auto = Arc::new(GatedAutomationStore {
                gate: Arc::clone(&auto_gate),
                inner: lody_ports::UnavailableAutomationStore,
            });
            let runtime = build_non_starve_runtime(inbox, sched, auto);
            let caller = VerifiedPrincipal::LocalHost {
                caller_pid: Some(101),
                account_id: None,
            };
            let ws = WorkspaceId("local".to_string());

            let rt_sched = runtime.clone();
            let ws_sched = ws.clone();
            let sched_task = tokio::spawn(async move {
                crate::schedule_runner::tick_workspace_schedules(&rt_sched, &ws_sched, 1_000).await
            });
            sched_gate.wait_entered();
            assert_concurrent_heartbeat_and_status_progress(&runtime, &caller).await;
            sched_gate.release();
            assert!(sched_task.await.expect("sched join").is_ok());

            let scope = TaskScope::root("auto_nonstarve");
            let spawner = scope.spawner();
            let managed_runs = Arc::new(crate::automation_runner::ManagedRunRegistry::default());
            let active_checks = Arc::new(Mutex::new(HashSet::new()));
            let wake_notify = Arc::new(Notify::new());
            let rt_auto = runtime.clone();
            let ws_auto = ws.clone();
            let auto_task = tokio::spawn(async move {
                let mut reconciled = false;
                crate::automation_runner::tick_workspace_automations(
                    &rt_auto,
                    &ws_auto,
                    &spawner,
                    &managed_runs,
                    &active_checks,
                    &wake_notify,
                    &mut reconciled,
                    1_000,
                )
                .await
            });
            auto_gate.wait_entered();
            assert_concurrent_heartbeat_and_status_progress(&runtime, &caller).await;
            auto_gate.release();
            assert!(auto_task.await.expect("auto join").is_ok());

            scope.shutdown(Duration::from_millis(100)).await;
            runtime
                .shutdown_with_budget(Duration::from_millis(250))
                .await;
        });
    }

    #[tokio::test]
    async fn verify_owned_automation_session_distinguishes_denied_and_unconfirmed() {
        use crate::test_support::StaticBackend;
        use lody_ports::{
            AuthMethodDescriptor, BackendPort, BackendProfile, CapabilitySet, ControlPlanePort,
            MachineAccessCheck, MachineAccessDecision, MachineId, ProfileId, StreamsSyncToken,
            WellKnownDiscoveryDocument,
        };

        struct MetaEngine(SessionMetaSnapshot);
        impl lody_ports::EnginePort for MetaEngine {
            fn is_connected(&self) -> bool {
                true
            }
            fn read_workspace_security_mode(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<WorkspaceSecurityMode> {
                Ok(WorkspaceSecurityMode::Plaintext)
            }
            fn read_session_meta(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
            ) -> PortResult<Option<SessionMetaSnapshot>> {
                Ok(Some(self.0.clone()))
            }
            fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
                Ok(())
            }
            fn set_message_queue_paused(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
                _: bool,
            ) -> PortResult<()> {
                Ok(())
            }
        }

        enum DecisionMode {
            Allowed,
            Denied,
            Err,
        }
        struct DecisionControlPlane(DecisionMode);
        impl ControlPlanePort for DecisionControlPlane {
            fn verify_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                match self.0 {
                    DecisionMode::Allowed => Ok(MachineAccessDecision::Allowed),
                    DecisionMode::Denied => Ok(MachineAccessDecision::Denied {
                        reason: "not shared".to_string(),
                    }),
                    DecisionMode::Err => Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "backend unreachable",
                    )),
                }
            }
            fn verify_delegated_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                self.verify_machine_access(&MachineAccessCheck {
                    workspace_id: WorkspaceId("ws_1".to_string()),
                    requester_user_id: UserId("u_other".to_string()),
                    machine_id: None,
                    local_project_id: None,
                })
            }
            fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
                Ok(())
            }
            fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn verify_session_history_read(
                &self,
                _: &WorkspaceId,
                _: &MachineId,
                _: &SessionId,
                _: &str,
            ) -> PortResult<bool> {
                Ok(true)
            }
            fn has_authenticated_session(&self) -> Option<bool> {
                Some(true)
            }
            fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
                Ok(Some(UserId("u_owner".to_string())))
            }
        }

        let make_rt = |mode: Option<DecisionMode>| {
            let ws = WorkspaceId("ws_1".to_string());
            let sid = SessionId("sess_1".to_string());
            let mid = MachineId("m_1".to_string());
            let meta = SessionMetaSnapshot {
                workspace_id: ws,
                session_id: sid.clone(),
                root_session_id: sid,
                owner_user_id: UserId("u_owner".to_string()),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            };
            let backend = mode.map(|m| {
                Arc::new(StaticBackend {
                    profile: BackendProfile {
                        profile_id: ProfileId("prof-auto".to_string()),
                        server_origin: "https://example.invalid".to_string(),
                        discovery: WellKnownDiscoveryDocument {
                            schema_version: 1,
                            instance_id: "inst-auto".to_string(),
                            control_api_url: "https://example.invalid/api".to_string(),
                            auth_issuer_url: "https://example.invalid/auth".to_string(),
                            site_origin: None,
                            auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                            streams_sync_url: None,
                            blob_service_url: None,
                            artifact_mirror_url: None,
                            preview_tunnel_url: None,
                            iroh_relays: None,
                            capabilities: CapabilitySet::default(),
                        },
                        network: Default::default(),
                    },
                    control: Arc::new(DecisionControlPlane(m)),
                }) as Arc<dyn BackendPort>
            });
            let deps = crate::DaemonDependencies {
                engine: Arc::new(MetaEngine(meta)),
                history: Arc::new(TestStubHistory),
                inbox: GatedInboxStore::new(None, None).0,
                acp: Arc::new(InstantCompleteAcpLauncher),
                backend,
                clock: Arc::new(lody_ports::VirtualClock::new(1_000)),
                ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
                ..crate::test_support::noop_deps(mid.clone())
            };
            crate::DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(200))
        };

        let ws = WorkspaceId("ws_1".to_string());
        let sid = SessionId("sess_1".to_string());
        let other = UserId("u_other".to_string());

        assert!(
            make_rt(Some(DecisionMode::Allowed))
                .verify_owned_automation_session(&ws, &sid, &other)
                .await
                .is_ok()
        );
        let denied = make_rt(Some(DecisionMode::Denied))
            .verify_owned_automation_session(&ws, &sid, &other)
            .await
            .unwrap_err();
        assert_eq!(denied.message, "AUTOMATION_PERMISSION_DENIED");
        assert_eq!(denied.kind, PortErrorKind::Forbidden);

        let err_unconfirmed = make_rt(Some(DecisionMode::Err))
            .verify_owned_automation_session(&ws, &sid, &other)
            .await
            .unwrap_err();
        assert_eq!(err_unconfirmed.message, "AUTOMATION_PERMISSION_UNCONFIRMED");
        assert_eq!(err_unconfirmed.kind, PortErrorKind::Unavailable);

        let missing_unconfirmed = make_rt(None)
            .verify_owned_automation_session(&ws, &sid, &other)
            .await
            .unwrap_err();
        assert_eq!(
            missing_unconfirmed.message,
            "AUTOMATION_PERMISSION_UNCONFIRMED"
        );
        assert_eq!(missing_unconfirmed.kind, PortErrorKind::Unavailable);
    }

    #[tokio::test]
    async fn record_archive_tombstone_preserves_deleted_session_and_rejects_meta_read_error() {
        use lody_engine::{LoroEngineHub, RepoEngineClient};
        use lody_ports::{
            DataPlaneRoom, DataPlaneSyncPort, EnginePort, MachineId, WorkspaceSecurityMode,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        let ws = WorkspaceId("ws_archive_tombstone_guard".to_string());
        let mid = MachineId("m_archive_tombstone_guard".to_string());
        let deleted_sid = SessionId("sess_deleted_before_archive".to_string());
        let live_sid = SessionId("sess_live_before_archive".to_string());

        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

        let make_snap = |sid: &SessionId, deleted: bool| SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_owner".to_string()),
            owner_machine_id: mid.clone(),
            deleted,
            local_project_id: None,
            base_branch: None,
            title: Some("Title".to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        };

        engine
            .upsert_session_meta(&make_snap(&deleted_sid, false))
            .unwrap();
        engine
            .upsert_session_meta(&make_snap(&live_sid, false))
            .unwrap();
        // Permanently delete deleted_sid.
        engine
            .upsert_session_meta(&make_snap(&deleted_sid, true))
            .unwrap();

        let deps = crate::DaemonDependencies {
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(TestStubHistory),
            inbox: GatedInboxStore::new(None, None).0,
            acp: Arc::new(InstantCompleteAcpLauncher),
            clock: Arc::new(lody_ports::VirtualClock::new(1_000)),
            ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
            ..crate::test_support::noop_deps(mid.clone())
        };
        let rt = crate::DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(200))
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

        // 1. Archiving a permanently deleted session must NOT resurrect e = false.
        rt.record_archive_tombstone(&ws, &deleted_sid).await;
        assert_eq!(
            hub.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["e", "session-sess_deleted_before_archive"]
            )
            .unwrap(),
            Some(json!(false)),
            "record_archive_tombstone must not resurrect a permanently deleted session"
        );
        assert!(
            engine
                .read_session_meta(&ws, &deleted_sid)
                .unwrap()
                .is_none()
        );

        // 2. Archiving a live session still works as before.
        rt.record_archive_tombstone(&ws, &live_sid).await;
        assert_eq!(
            hub.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["e", "session-sess_live_before_archive"]
            )
            .unwrap(),
            Some(json!(true))
        );
        assert_eq!(
            engine
                .read_session_meta(&ws, &live_sid)
                .unwrap()
                .map(|m| m.status),
            Some(SessionRunStatus::Archived)
        );

        // 3. A Meta read error must NOT be treated as "no such conversation" to synthesize a live record.
        struct FailingReadEngine {
            upserts: Arc<AtomicUsize>,
        }
        impl EnginePort for FailingReadEngine {
            fn is_connected(&self) -> bool {
                true
            }
            fn read_session_meta(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
            ) -> PortResult<Option<SessionMetaSnapshot>> {
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "simulated sqlite busy",
                ))
            }
            fn list_session_metas(&self, _: &WorkspaceId) -> PortResult<Vec<SessionMetaSnapshot>> {
                Ok(Vec::new())
            }
            fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
                self.upserts.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
            fn is_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId) -> PortResult<bool> {
                Ok(false)
            }
            fn read_workspace_security_mode(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<WorkspaceSecurityMode> {
                Ok(WorkspaceSecurityMode::Plaintext)
            }
            fn set_message_queue_paused(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
                _: bool,
            ) -> PortResult<()> {
                Ok(())
            }
        }
        let upserts = Arc::new(AtomicUsize::new(0));
        let err_deps = crate::DaemonDependencies {
            engine: Arc::new(FailingReadEngine {
                upserts: Arc::clone(&upserts),
            }),
            history: Arc::new(TestStubHistory),
            inbox: GatedInboxStore::new(None, None).0,
            acp: Arc::new(InstantCompleteAcpLauncher),
            clock: Arc::new(lody_ports::VirtualClock::new(1_000)),
            ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
            ..crate::test_support::noop_deps(mid)
        };
        let err_rt =
            crate::DaemonRuntime::with_settling_timeout(err_deps, Duration::from_millis(200));
        err_rt
            .record_archive_tombstone(&ws, &SessionId("sess_err_read".to_string()))
            .await;
        assert_eq!(
            upserts.load(Ordering::SeqCst),
            0,
            "Meta read error must not synthesize and upsert a fresh live record"
        );
    }

    #[tokio::test]
    async fn admit_turn_and_wake_rejects_deleted_session_without_blocking_live_sessions() {
        use lody_app::{AppCommand, TurnId, VerifiedPrincipal};
        use lody_engine::{LoroEngineHub, RepoEngineClient};
        use lody_ports::{
            DataPlaneRoom, DataPlaneSyncPort, EnginePort, ErrorCode, InboxStorePort, MachineId,
        };

        let ws = WorkspaceId("ws_admit_deleted".to_string());
        let mid = MachineId("m_admit_deleted".to_string());
        let deleted_sid = SessionId("sess_admit_deleted".to_string());
        let live_sid = SessionId("sess_admit_live".to_string());

        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

        let make_snap = |sid: &SessionId, deleted: bool| SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_owner".to_string()),
            owner_machine_id: mid.clone(),
            deleted,
            local_project_id: None,
            base_branch: None,
            title: Some("Title".to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        };

        engine
            .upsert_session_meta(&make_snap(&deleted_sid, false))
            .unwrap();
        engine
            .upsert_session_meta(&make_snap(&deleted_sid, true))
            .unwrap();

        let inbox = GatedInboxStore::new(None, None).0;
        let deps = crate::DaemonDependencies {
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(TestStubHistory),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            acp: Arc::new(InstantCompleteAcpLauncher),
            clock: Arc::new(lody_ports::VirtualClock::new(1_000)),
            ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
            ..crate::test_support::noop_deps(mid.clone())
        };
        let rt = crate::DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(200))
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        };

        // 1. Submitting a turn to a permanently deleted session must fail with SessionDeleted,
        // leave e = false, and not enqueue anything into inbox.
        let err = rt
            .execute_async(
                &caller,
                AppCommand::CreateSession {
                    workspace_id: ws.clone(),
                    session_id: deleted_sid.clone(),
                    turn_id: TurnId("turn-del-1".to_string()),
                    local_project_id: None,
                    base_branch: None,
                    new_branch: None,
                    use_worktree: false,
                    adapter_id: "default".to_string(),
                    custom_acp: None,
                    mcp_server_ids: Vec::new(),
                    prompt: "should not resurrect".to_string(),
                    title: Some("Resurrect?".to_string()),
                    mode_id: None,
                    model_id: None,
                },
            )
            .await
            .expect_err("admit_turn_and_wake must reject a permanently deleted session");
        assert_eq!(err.code(), ErrorCode::SessionDeleted);
        assert_eq!(
            hub.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["e", "session-sess_admit_deleted"]
            )
            .unwrap(),
            Some(json!(false))
        );
        assert!(
            inbox
                .list_pending_inbox_inputs(&ws, &deleted_sid)
                .unwrap()
                .is_empty(),
            "deleted session must not enqueue a turn into inbox"
        );

        // 2. Another live/new session in the same workspace is unaffected and succeeds.
        rt.execute_async(
            &caller,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: live_sid.clone(),
                turn_id: TurnId("turn-live-1".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "default".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "hello live".to_string(),
                title: Some("Live".to_string()),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("live session must still succeed after deleted session rejection");
        assert_eq!(
            hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &["e", "session-sess_admit_live"])
                .unwrap(),
            Some(json!(true))
        );
    }

    #[test]
    fn scheduled_run_materialization_refuses_deleted_session_without_resurrection() {
        use lody_engine::{LoroEngineHub, RepoEngineClient};
        use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, EnginePort, ErrorCode, MachineId};
        use std::collections::BTreeMap;

        let ws = WorkspaceId("ws_sched_deleted".to_string());
        let mid = MachineId("m_sched_deleted".to_string());
        let sid = SessionId("sess_sched_deleted".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = RepoEngineClient::new(Arc::clone(&hub));

        let make_snap = |deleted: bool| SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_owner".to_string()),
            owner_machine_id: mid.clone(),
            deleted,
            local_project_id: None,
            base_branch: None,
            title: Some("Scheduled".to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("cfg-1".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        };
        engine.upsert_session_meta(&make_snap(false)).unwrap();
        engine.upsert_session_meta(&make_snap(true)).unwrap();

        let dp = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
        let prepared = json!({
            "sessionId": sid.0,
            "meta": {
                "id": sid.0,
                "machineId": mid.0,
                "userId": "u_owner",
                "agentConfigId": "cfg-1",
                "historyBackend": "loro",
            },
            "userTurn": {
                "id": "sched-turn-del-1",
                "role": "user",
                "status": "pending",
                "userId": "u_owner",
                "inputConfig": {},
            }
        });

        let err = crate::ts_schedule_targets::materialize_prepared_session_with_backend(
            &dp,
            &ws,
            &prepared,
            None,
            |dp, ws, sid, meta_obj| {
                let fields: BTreeMap<String, Value> = meta_obj
                    .iter()
                    .filter(|(_, v)| !v.is_null())
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                dp.create_loro_session_meta(ws, sid, &fields)
            },
        )
        .expect_err("scheduled run materialization must refuse permanently deleted session");
        assert_eq!(err.code(), ErrorCode::SessionDeleted);
        assert_eq!(
            hub.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["e", "session-sess_sched_deleted"]
            )
            .unwrap(),
            Some(json!(false))
        );
    }
}
