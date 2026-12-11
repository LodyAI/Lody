use crate::DaemonRuntime;
use crate::actor::SessionHandle;
use crate::automation_runner::{ManagedRunRegistry, tick_workspace_automations};
use crate::pr_poller_runner::{PrPollTargetSpec, poll_github_targets};
use crate::remote_sync_runner::{WorkspaceRemoteSyncState, tick_workspace_remote_sync};
use crate::schedule_runner::tick_workspace_schedules;
use crate::task_scope::{TaskScope, TaskSpawner};
use futures_util::future::join_all;
use lody_app::{ApplicationService, AttachedWorkspaceView};
use lody_kernel::next_supervisor_wake_deadline_ms;
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet};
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
    pub sync: Arc<Mutex<WorkspaceRemoteSyncState>>,
    pub supervisor_wake: Arc<Notify>,
    pub supervisor_abort: Option<AbortHandle>,
    pub managed_runs: Arc<ManagedRunRegistry>,
    pub active_automation_checks: Arc<Mutex<HashSet<String>>>,
}

impl Default for RemoteSyncState {
    fn default() -> Self {
        Self {
            sync: Arc::new(Mutex::new(WorkspaceRemoteSyncState::default())),
            supervisor_wake: Arc::new(Notify::new()),
            supervisor_abort: None,
            managed_runs: Arc::new(ManagedRunRegistry::default()),
            active_automation_checks: Arc::new(Mutex::new(HashSet::new())),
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
    pub sync: Arc<Mutex<WorkspaceRemoteSyncState>>,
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
                sync: Arc::clone(&sync.sync),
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
        sync: remote_sync_state,
    } = res;
    let supervisor_spawner = spawner.clone();
    spawner
        .spawn_cooperative(move |cancel| async move {
            let mut startup_reconciled = false;
            let mut startup_loro_notified = false;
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
                let remote_next =
                    tick_workspace_remote_sync(&rt_clone, &ws_clone, &remote_sync_state, now_ms)
                        .await;
                if cancel.is_cancelled() {
                    break;
                }
                let sched_next = tick_workspace_schedules(&rt_clone, &ws_clone, now_ms)
                    .await
                    .ok()
                    .flatten();
                if cancel.is_cancelled() {
                    break;
                }
                let auto_next = tick_workspace_automations(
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
                .ok()
                .flatten();
                if cancel.is_cancelled() {
                    break;
                }
                let pr_targets: Vec<PrPollTargetSpec> = rt_clone
                    .deps
                    .engine
                    .list_session_metas(&ws_clone)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|m| !m.deleted && m.status != lody_ports::SessionRunStatus::Archived)
                    .flat_map(|m| {
                        let ws_id = ws_clone.clone();
                        let sid = m.session_id.clone();
                        let scope_key = format!("{}:{}", ws_clone.0, m.owner_user_id.0);
                        m.linked_pull_requests
                            .into_iter()
                            .filter(|pr| !pr.url.trim().is_empty())
                            .map(move |pr| PrPollTargetSpec {
                                workspace_id: ws_id.clone(),
                                session_id: sid.clone(),
                                pr_url: pr.url,
                                scope_key: scope_key.clone(),
                                interval_ms: 60_000,
                                token: None,
                            })
                    })
                    .collect();
                let pr_next = if pr_targets.is_empty() {
                    None
                } else {
                    poll_github_targets(&rt_clone, &pr_targets, now_ms)
                        .await
                        .ok()
                        .and_then(|s| s.next_due_at_ms)
                };
                if cancel.is_cancelled() {
                    break;
                }
                let combined = [remote_next, sched_next, auto_next, pr_next]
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

impl DaemonRuntime {
    pub(crate) async fn handle_steer_turn_command(
        &self,
        caller: &lody_app::VerifiedPrincipal,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: lody_ports::TurnId,
        prompt: String,
    ) -> PortResult<lody_app::AppResponse> {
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
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
