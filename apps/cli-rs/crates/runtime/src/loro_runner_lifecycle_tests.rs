#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use lody_ports::{EnginePort, SessionMetaSnapshot, WorkspaceSecurityMode};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notify_room_changed_meta_coalesces_bursts_and_runs_single_pass_lifecycle_with_tombstone_cleanup()
 {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct CoalescingWorktree {
        wt_root: PathBuf,
        released: Mutex<Vec<String>>,
        released_tx: tokio::sync::watch::Sender<usize>,
    }

    impl WorktreePort for CoalescingWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }
        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            Ok(self.wt_root.join(repo_key).join(&session_id.0))
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                project_id: pid.clone(),
                session_id: sid.clone(),
                worktree_path: root.to_path_buf(),
                branch_name: format!("lody/{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            std::fs::remove_dir_all(&lease.worktree_path)
                .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
            let count = {
                let mut guard = self.released.lock();
                guard.push(lease.session_id.0.clone());
                guard.len()
            };
            self.released_tx.send_replace(count);
            Ok(())
        }
    }

    struct CoalescingScanDataPlane {
        mid: String,
        scan_calls: AtomicUsize,
        legacy_list_calls: AtomicUsize,
        legacy_tombstone_calls: AtomicUsize,
        include_late_tombstone: AtomicBool,
        scan_entered_tx: tokio::sync::watch::Sender<usize>,
        first_scan_gate: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        scan_done_tx: tokio::sync::watch::Sender<usize>,
    }

    impl DataPlaneSyncPort for CoalescingScanDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn list_machine_sessions_needing_dispatch(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
            self.legacy_list_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn list_workspace_session_meta_fields(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            self.legacy_tombstone_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn scan_machine_session_lifecycle(
            &self,
            _: &WorkspaceId,
            mid: &str,
        ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
            let call_num = self.scan_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call_num == 1 {
                self.scan_entered_tx.send_replace(call_num);
                let (lock, cvar) = &*self.first_scan_gate;
                let mut released = lock.lock().expect("gate lock");
                while !*released {
                    released = cvar.wait(released).expect("gate wait");
                }
            }
            let mut tombstoned = Vec::new();
            if call_num >= 2 && self.include_late_tombstone.load(Ordering::SeqCst) {
                tombstoned.push(lody_ports::LoroMetaSessionInfo {
                    session_id: "s_tomb_late".to_string(),
                    machine_id: mid.to_string(),
                    owner_user_id: Some("u1".to_string()),
                    agent_config_id: None,
                    cli_type: "builtin".to_string(),
                    agent_type: "codex".to_string(),
                    project_kind: Some("local".to_string()),
                    local_project_id: Some("proj-1".to_string()),
                    local_project_path: Some("/tmp/repo-tomb".to_string()),
                    use_worktree: true,
                    is_worktree: true,
                    project_branch: None,
                    project_new_branch: None,
                    base_branch: None,
                    branch_name: Some("lody/s_tomb_late".to_string()),
                    parent_session_id: None,
                    repo_full_name: None,
                    gitlab_base_url: None,
                    gitlab_repo_path: None,
                    acp_session_id: None,
                    history_backend: None,
                    message_queue_updated_at: None,
                    latest_user_msg_id: None,
                    last_handled_user_msg_id: None,
                    processing_user_msg_id: None,
                    last_canceled_turn: None,
                    is_archived: true,
                    is_deleted: true,
                });
            }
            self.scan_done_tx.send_replace(call_num);
            assert_eq!(mid, self.mid);
            Ok(lody_ports::MachineSessionLifecycleScan {
                active: Vec::new(),
                tombstoned,
            })
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_coal".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let wt_root = temp.path().join("worktrees");
    std::fs::create_dir_all(wt_root.join("proj-1").join("s_tomb_late"))
        .expect("create synthetic tombstone worktree dir");
    let (released_tx, mut released_rx) = tokio::sync::watch::channel(0usize);
    let (scan_entered_tx, mut scan_entered_rx) = tokio::sync::watch::channel(0usize);
    let (scan_done_tx, mut scan_done_rx) = tokio::sync::watch::channel(0usize);
    let wt = Arc::new(CoalescingWorktree {
        wt_root,
        released: Mutex::new(Vec::new()),
        released_tx,
    });
    let dp = Arc::new(CoalescingScanDataPlane {
        mid: mid.0.clone(),
        scan_calls: AtomicUsize::new(0),
        legacy_list_calls: AtomicUsize::new(0),
        legacy_tombstone_calls: AtomicUsize::new(0),
        include_late_tombstone: AtomicBool::new(false),
        scan_entered_tx,
        first_scan_gate: Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new())),
        scan_done_tx,
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: temp.path().to_path_buf(),
        worktree: Arc::clone(&wt) as Arc<dyn WorktreePort>,
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_coalesce".to_string());

    // Start first scan and wait until it enters scan_machine_session_lifecycle.
    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    scan_entered_rx
        .wait_for(|&c| c >= 1)
        .await
        .expect("scan entered");

    // Burst 20 Meta change notifications while first scan is in flight and introduce late tombstone.
    dp.include_late_tombstone.store(true, Ordering::SeqCst);
    for _ in 0..20 {
        runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    }

    // Release first scan; single-flight coalescing must trigger exactly 1 follow-up scan.
    {
        let (lock, cvar) = &*dp.first_scan_gate;
        *lock.lock().expect("gate lock") = true;
        cvar.notify_all();
    }
    scan_done_rx
        .wait_for(|&c| c >= 2)
        .await
        .expect("second scan done");
    released_rx
        .wait_for(|&c| c >= 1)
        .await
        .expect("tombstone worktree released");
    runner.shutdown().await;

    assert_eq!(
        dp.scan_calls.load(Ordering::SeqCst),
        2,
        "20 burst Meta notifications during an active scan must coalesce into 1 follow-up scan"
    );
    assert_eq!(dp.legacy_list_calls.load(Ordering::SeqCst), 0);
    assert_eq!(dp.legacy_tombstone_calls.load(Ordering::SeqCst), 0);
    assert_eq!(wt.released.lock().as_slice(), &["s_tomb_late".to_string()]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn collect_workspace_pr_poll_targets_uses_single_pass_projection_without_per_session_meta_reads()
 {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingEngine {
        list_metas_calls: AtomicUsize,
    }
    impl EnginePort for CountingEngine {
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
            Ok(None)
        }
        fn list_session_metas(&self, _: &WorkspaceId) -> PortResult<Vec<SessionMetaSnapshot>> {
            self.list_metas_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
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

    struct CountingPrPollDataPlane {
        pr_scan_calls: AtomicUsize,
        read_meta_fields_calls: AtomicUsize,
    }
    impl DataPlaneSyncPort for CountingPrPollDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            self.read_meta_fields_calls.fetch_add(1, Ordering::SeqCst);
            Ok(None)
        }
        fn list_machine_pr_poll_sessions(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<Vec<lody_ports::MachinePrPollSessionMeta>>> {
            self.pr_scan_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Some(vec![
                lody_ports::MachinePrPollSessionMeta {
                    session_id: SessionId("s-pr-1".to_string()),
                    owner_user_id: lody_ports::UserId("u1".to_string()),
                    parent_session_id: None,
                    linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                        url: "https://github.com/LodyAI/Lody/pull/42".to_string(),
                        status: "open".to_string(),
                    }],
                    unlinked_pr_keys: std::collections::BTreeSet::new(),
                    pr_link_raw_keys: Vec::new(),
                    discovery_branch: None,
                    local_project_id: None,
                    discovery_repos: Vec::new(),
                    native_github_repos: std::collections::BTreeSet::new(),
                    last_message_at_ms: None,
                },
                lody_ports::MachinePrPollSessionMeta {
                    session_id: SessionId("s-pr-child".to_string()),
                    owner_user_id: lody_ports::UserId("u1".to_string()),
                    parent_session_id: Some("s-pr-1".to_string()),
                    linked_pull_requests: Vec::new(),
                    unlinked_pr_keys: std::collections::BTreeSet::new(),
                    pr_link_raw_keys: Vec::new(),
                    discovery_branch: None,
                    local_project_id: None,
                    discovery_repos: Vec::new(),
                    native_github_repos: std::collections::BTreeSet::new(),
                    last_message_at_ms: None,
                },
            ]))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_pr".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let engine = Arc::new(CountingEngine {
        list_metas_calls: AtomicUsize::new(0),
    });
    let dp = Arc::new(CountingPrPollDataPlane {
        pr_scan_calls: AtomicUsize::new(0),
        read_meta_fields_calls: AtomicUsize::new(0),
    });
    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let now_mono = runtime.deps.clock.now_monotonic_ms().as_u64();
    *runtime.gh_token_cache.lock() = Some((now_mono, Some("synthetic-gh-token".to_string())));

    let targets =
        crate::collect_workspace_pr_poll_targets(&runtime, &WorkspaceId("ws_pr".into())).await;
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].pr_url, "https://github.com/LodyAI/Lody/pull/42");
    assert_eq!(targets[0].session_id.0, "s-pr-1");
    assert_eq!(
        targets[0].checkpoint_session_ids,
        vec![
            SessionId("s-pr-1".to_string()),
            SessionId("s-pr-child".to_string())
        ]
    );
    assert_eq!(dp.pr_scan_calls.load(Ordering::SeqCst), 1);
    assert_eq!(dp.read_meta_fields_calls.load(Ordering::SeqCst), 0);
    assert_eq!(engine.list_metas_calls.load(Ordering::SeqCst), 0);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn meta_scan_unavailable_preserves_live_session_slot_and_skips_tombstone_worktree_cleanup() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ErrWorktree {
        wt_root: PathBuf,
        released: Mutex<Vec<String>>,
    }
    impl WorktreePort for ErrWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }
        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            Ok(self.wt_root.join(repo_key).join(&session_id.0))
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                project_id: pid.clone(),
                session_id: sid.clone(),
                worktree_path: root.to_path_buf(),
                branch_name: format!("lody/{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            self.released.lock().push(lease.session_id.0.clone());
            Ok(())
        }
    }

    struct ErrMetaScanDataPlane {
        scan_calls: AtomicUsize,
        scan_attempted_tx: tokio::sync::watch::Sender<usize>,
    }
    impl DataPlaneSyncPort for ErrMetaScanDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn scan_machine_session_lifecycle(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
            let call = self.scan_calls.fetch_add(1, Ordering::SeqCst) + 1;
            self.scan_attempted_tx.send_replace(call);
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected e/m inconsistency",
            ))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_err".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let wt_root = temp.path().join("wt");
    std::fs::create_dir_all(wt_root.join("proj-live").join("s_live")).expect("wt dir");
    let wt = Arc::new(ErrWorktree {
        wt_root,
        released: Mutex::new(Vec::new()),
    });
    let (scan_tx, mut scan_rx) = tokio::sync::watch::channel(0usize);
    let dp = Arc::new(ErrMetaScanDataPlane {
        scan_calls: AtomicUsize::new(0),
        scan_attempted_tx: scan_tx,
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: temp.path().to_path_buf(),
        worktree: Arc::clone(&wt) as Arc<dyn WorktreePort>,
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_err".to_string());
    let actions = runner
        .handle_kernel_event(
            &ws,
            "s_live",
            KernelEvent::SubmitInput {
                invocation: FrozenTurnInvocation {
                    turn_id: "t-live".to_string(),
                    requester_user_id: "u1".to_string(),
                    prompt_text: "hello".to_string(),
                    source: TurnSourceKind::Human,
                    adapter_id: "codex".to_string(),
                    mcp_selection_digest: "mcp".to_string(),
                    signed_intent_verified: true,
                    from_inbox: false,
                },
            },
        )
        .await;
    assert!(!actions.is_empty());
    assert!(runner.has_session_slot(&ws, "s_live"));

    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    scan_rx.wait_for(|&c| c >= 1).await.expect("scan called");
    runner.shutdown().await;

    assert!(
        runner.has_session_slot(&ws, "s_live"),
        "Err from scan_machine_session_lifecycle must not evict active slots"
    );
    assert!(
        wt.released.lock().is_empty(),
        "Err from scan_machine_session_lifecycle must never trigger worktree cleanup"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn grok_always_approve_transition_resolves_card_agent_and_kernel_pending_state() {
    use crate::kernel_action_exec::WarmLoroAgent;
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_kernel::SessionPhase;
    use lody_ports::{
        AcpSessionPort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncResult, LoroSessionDocMutation,
        PermissionDecision, SteerVerdict,
    };

    struct PermDp {
        inner: MetaCaptureDataPlane,
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
    }
    impl DataPlaneSyncPort for PermDp {
        fn export_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            ver: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            self.inner.export_room_delta(ws, room, ver)
        }
        fn import_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            delta: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.inner.import_room_delta(ws, room, delta)
        }
        fn update_loro_session_meta_fields(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            patch: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            self.inner.update_loro_session_meta_fields(ws, sid, patch)
        }
        fn mutate_loro_session_doc(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            is_roost: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            self.inner
                .mutate_loro_session_doc(ws, sid, is_roost, mutation)
        }
    }

    struct ReplyPort {
        replies: Mutex<Vec<PermissionDecision>>,
    }
    impl AcpSessionPort for ReplyPort {
        fn acp_session_id(&self) -> &str {
            "grok-s1"
        }
        fn set_config_option(&self, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, d: &PermissionDecision) -> PortResult<()> {
            self.replies.lock().push(d.clone());
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_grok".to_string());
    let dp = Arc::new(PermDp {
        inner: MetaCaptureDataPlane::default(),
        mutations: Mutex::new(Vec::new()),
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-grok-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_grok".to_string());
    let sid = "s_grok";
    let reply_port = Arc::new(ReplyPort {
        replies: Mutex::new(Vec::new()),
    });
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    {
        let slot = runner.slot_for(&ws, sid);
        let mut guard = slot.lock();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_grok".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: true,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }

    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_grok_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "run".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:grok".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_grok".to_string(),
                        adapter_id: "builtin:grok".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: json!([
                        { "id": "permission_mode", "type": "select", "currentValue": "ask" }
                    ]),
                },
            )
            .await,
    );

    let opts_allow = vec![json!({ "optionId": "once", "name": "Once", "kind": "allow_once" })];
    let opts_always =
        vec![json!({ "optionId": "always", "name": "Always", "kind": "allow_always" })];
    for (req_id, tc_id, opts) in [
        ("req-allow", "tc-1", opts_allow),
        ("req-cancel", "tc-2", opts_always.clone()),
    ] {
        drop(
            runner
                .handle_kernel_event(
                    &ws,
                    sid,
                    KernelEvent::AgentRequestedPermission {
                        generation: Generation(1),
                        request_id: req_id.to_string(),
                        tool_call_id: tc_id.to_string(),
                        requested_at_ms: 100,
                        auto_resolve_at_ms: None,
                    },
                )
                .await,
        );
        let slot = runner.slot_for(&ws, sid);
        slot.lock().pending_perm_meta.insert(
            req_id.to_string(),
            PendingPermMeta {
                interaction: Default::default(),
                owner: PermissionOwner {
                    generation: Generation(1),
                    user_turn_id: "t_grok_1".to_string(),
                    assistant_id: "a_grok_1".to_string(),
                },
                tool_call_id: tc_id.to_string(),
                options: opts,
                title: Some("Allow command".to_string()),
                tool_kind: Some("execute".to_string()),
            },
        );
    }

    // Transition permission_mode -> always-approve.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: json!([
                        { "id": "permission_mode", "type": "select", "currentValue": "always-approve" }
                    ]),
                },
            )
            .await,
    );

    {
        let slot = runner.slot_for(&ws, sid);
        let guard = slot.lock();
        assert!(guard.pending_perm_meta.is_empty());
        match &guard.state.phase {
            SessionPhase::Running(r) => {
                assert!(r.pending_permissions.is_empty());
                assert_eq!(r.current_action.as_deref(), Some("running"));
            }
            other => panic!("expected Running, got {other:?}"),
        }
    }

    {
        let replies = reply_port.replies.lock();
        assert_eq!(replies.len(), 2);
        assert!(replies.iter().any(|r| r.request_id == "req-allow"
            && r.selected_option_id.as_deref() == Some("once")
            && !r.cancelled));
        assert!(replies.iter().any(|r| r.request_id == "req-cancel"
            && r.selected_option_id.is_none()
            && r.cancelled));
    }

    {
        let muts = dp.mutations.lock();
        assert!(muts.iter().any(|m| matches!(
            m,
            LoroSessionDocMutation::UpsertAssistantToolCall {
                permission_request: Some(pr),
                ..
            } if pr["requestId"] == "req-allow"
                && pr["outcome"] == json!({ "outcome": "selected", "optionId": "once" })
        )));
        assert!(muts.iter().any(|m| matches!(
            m,
            LoroSessionDocMutation::UpsertAssistantToolCall {
                permission_request: Some(pr),
                ..
            } if pr["requestId"] == "req-cancel"
                && pr["outcome"] == json!({ "outcome": "cancelled" })
        )));
    }

    // Request queued while always-approve is already on stays pending on unrelated config update.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "req-late".to_string(),
                    tool_call_id: "tc-3".to_string(),
                    requested_at_ms: 200,
                    auto_resolve_at_ms: None,
                },
            )
            .await,
    );
    {
        let slot = runner.slot_for(&ws, sid);
        slot.lock().pending_perm_meta.insert(
            "req-late".to_string(),
            PendingPermMeta {
                interaction: Default::default(),
                owner: PermissionOwner {
                    generation: Generation(1),
                    user_turn_id: "t_grok_1".to_string(),
                    assistant_id: "a_grok_1".to_string(),
                },
                tool_call_id: "tc-3".to_string(),
                options: opts_always,
                title: Some("Late command".to_string()),
                tool_kind: Some("execute".to_string()),
            },
        );
    }
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: json!([
                        { "id": "permission_mode", "type": "select", "currentValue": "always-approve" },
                        { "id": "model", "type": "select", "currentValue": "grok-4" }
                    ]),
                },
            )
            .await,
    );
    let slot = runner.slot_for(&ws, sid);
    let guard = slot.lock();
    assert!(guard.pending_perm_meta.contains_key("req-late"));
    match &guard.state.phase {
        SessionPhase::Running(r) => assert!(r.pending_permissions.contains_key("req-late")),
        other => panic!("expected Running, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_work_delays_success_notification_until_settled_interrupted_or_superseded() {
    use lody_kernel::{KernelAction, TurnOutcome, TurnTerminalReason};
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        CloudNotificationPort, ControlPlanePort, MachineAccessCheck, MachineAccessDecision,
        NotificationOutcome, PermissionNotificationRequest, PermissionResolutionRequest, ProfileId,
        StreamsSyncToken, TurnOutcomeNotificationRequest, UserId, WellKnownDiscoveryDocument,
    };

    #[derive(Default)]
    struct CaptureNotifs {
        completed: Mutex<Vec<TurnOutcomeNotificationRequest>>,
    }

    impl CloudNotificationPort for CaptureNotifs {
        fn notify_session_completed(&self, req: &TurnOutcomeNotificationRequest) -> PortResult<()> {
            self.completed.lock().push(req.clone());
            Ok(())
        }
        fn notify_permission_requested(&self, _: &PermissionNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn record_permission_requested(&self, _: &PermissionNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn resolve_permission_requested(&self, _: &PermissionResolutionRequest) -> PortResult<()> {
            Ok(())
        }
    }

    struct NotifBackend {
        profile: BackendProfile,
        notifs: Arc<CaptureNotifs>,
    }

    impl ControlPlanePort for NotifBackend {
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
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
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u-1".to_string())))
        }
    }

    impl BackendPort for NotifBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn notifications(&self) -> Option<&dyn CloudNotificationPort> {
            Some(self.notifs.as_ref())
        }
    }

    let hub = lody_engine::LoroEngineHub::in_memory(MachineId("m_native".to_string()));
    let notifs = Arc::new(CaptureNotifs::default());
    let backend: Arc<dyn BackendPort> = Arc::new(NotifBackend {
        profile: BackendProfile {
            profile_id: ProfileId("native-test".into()),
            server_origin: "http://127.0.0.1:1".into(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "native-test".into(),
                control_api_url: "http://127.0.0.1:1".into(),
                auth_issuer_url: "http://127.0.0.1:1".into(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        notifs: Arc::clone(&notifs),
    });

    let mid = MachineId("m_native".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: temp.path().to_path_buf(),
        engine: Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub))),
        backend: Some(backend),
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_native_work".to_string());

    let drive_turn_to_settling = |sid: &str, turn_id: &str| {
        let hub = Arc::clone(&hub);
        let ws = ws.clone();
        let runner = runner.clone();
        let sid = sid.to_string();
        let turn_id = turn_id.to_string();
        async move {
            hub.create_loro_session_meta(
                &ws,
                &sid,
                &BTreeMap::from([
                    ("id".into(), json!(sid)),
                    ("userId".into(), json!("u-1")),
                    ("title".into(), json!("Native work task")),
                ]),
            )
            .unwrap();
            hub.mutate_loro_session_doc(
                &ws,
                &sid,
                false,
                &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                    turn_id: turn_id.clone(),
                    user_id: "u-1".into(),
                    author: None,
                    status: "processing".into(),
                    timestamp: "2026-12-23T00:00:00Z".into(),
                    text: "run subagent".into(),
                    items: None,
                    input_config: json!({}),
                },
            )
            .unwrap();
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::SubmitInput {
                            invocation: FrozenTurnInvocation {
                                turn_id: turn_id.clone(),
                                requester_user_id: "u-1".to_string(),
                                prompt_text: "run subagent".to_string(),
                                source: TurnSourceKind::Human,
                                adapter_id: "claude".to_string(),
                                mcp_selection_digest: "mcp".to_string(),
                                signed_intent_verified: true,
                                from_inbox: false,
                            },
                        },
                    )
                    .await,
            );
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::AgentPrepared {
                            generation: Generation(1),
                            agent: WarmAgentHandle {
                                agent_instance_id: format!("w-{sid}"),
                                adapter_id: "claude".to_string(),
                                mcp_selection_digest: "mcp".to_string(),
                                owner_user_id: "u-1".to_string(),
                                advertises_session_activity: true,
                                reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                            },
                        },
                    )
                    .await,
            );
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::AgentOutputChunk {
                            generation: Generation(1),
                            text: "started".to_string(),
                            observed_at_ms: 1_000,
                        },
                    )
                    .await,
            );
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::AgentNativeActivityUpdated {
                            generation: Generation(1),
                            activity: NativeSessionActivity::Running,
                        },
                    )
                    .await,
            );
            let actions = runner
                .handle_kernel_event(
                    &ws,
                    &sid,
                    KernelEvent::AgentPromptFinished {
                        generation: Generation(1),
                    },
                )
                .await;
            let ctx = actions
                .into_iter()
                .find_map(|a| match a {
                    KernelAction::BeginSettling {
                        finalization_ctx, ..
                    } => Some(finalization_ctx),
                    _ => None,
                })
                .expect("BeginSettling action");
            assert!(ctx.has_native_background_work);
            let slot = runner.slot_for(&ws, &sid);
            let sink = runner.history_sink_for(&ws, &sid, false);
            runner
                .run_settling(
                    &ws,
                    &sid,
                    &turn_id,
                    &format!("assistant-{turn_id}"),
                    Generation(1),
                    TurnTerminalReason::Completed,
                    TurnOutcome::Completed,
                    ctx,
                    None,
                    None,
                    &slot,
                    &sink,
                    true,
                )
                .await;
        }
    };

    // 1. Settled: notification held back while Running, fires Succeeded once Idle arrives.
    drive_turn_to_settling("s-settle", "t-settle").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        notifs.completed.lock().is_empty(),
        "Succeeded notification must be held back while native agent work is still running"
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-settle",
                KernelEvent::AgentNativeActivityUpdated {
                    generation: Generation(1),
                    activity: NativeSessionActivity::Idle,
                },
            )
            .await,
    );
    for _ in 0..50 {
        if !notifs.completed.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(notifs.completed.lock().len(), 1);
    assert_eq!(notifs.completed.lock()[0].session_id.0, "s-settle");
    assert_eq!(
        notifs.completed.lock()[0].outcome,
        NotificationOutcome::Succeeded
    );
    notifs.completed.lock().clear();

    // 2. Interrupted: process exits while Running -> fires Unknown and publishes lastMessageAt.
    drive_turn_to_settling("s-interrupt", "t-interrupt").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(notifs.completed.lock().is_empty());
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-interrupt",
                KernelEvent::NativeWorkProcessExited {
                    generation: Generation(1),
                    exit_code: Some(1),
                },
            )
            .await,
    );
    for _ in 0..50 {
        if !notifs.completed.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(notifs.completed.lock().len(), 1);
    assert_eq!(notifs.completed.lock()[0].session_id.0, "s-interrupt");
    assert_eq!(
        notifs.completed.lock()[0].outcome,
        NotificationOutcome::Unknown
    );
    let meta_int = hub
        .read_session_meta_fields_map(&ws, "s-interrupt")
        .unwrap()
        .expect("meta");
    assert!(
        meta_int.contains_key("lastMessageAt"),
        "interrupted native work must still publish lastMessageAt"
    );
    notifs.completed.lock().clear();

    // 3. Superseded: Stop arrives before native work settles -> no stale notification.
    drive_turn_to_settling("s-supersede", "t-supersede").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(notifs.completed.lock().is_empty());
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-supersede",
                KernelEvent::CancelRequested {
                    target_turn_id: None,
                    pause_inbox: false,
                    marker: None,
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-supersede",
                KernelEvent::NativeWorkProcessExited {
                    generation: Generation(1),
                    exit_code: Some(1),
                },
            )
            .await,
    );
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        notifs.completed.lock().is_empty(),
        "superseded native work wait must not emit a stale notification"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn imported_fenced_queue_item_stays_held_and_new_message_runs_alone() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_ports::WorkspaceBundlePort as _;
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let src_dir = temp.path().join("src");
    let dst_dir = temp.path().join("dst");
    std::fs::create_dir_all(&src_dir).expect("create src_dir");
    std::fs::create_dir_all(&dst_dir).expect("create dst_dir");

    let mid_src = MachineId("m_src".to_string());
    let mid_dst = MachineId("m_dst".to_string());
    let ws_src = WorkspaceId("ws_src".to_string());
    let sid = "s_fenced";
    let room_id = format!("session-{sid}");

    // Seed source workspace with a non-paused queued item (and an unhandled user turn).
    let src_hub =
        lody_engine::LoroEngineHub::open_dir(&src_dir, mid_src.clone()).expect("open src hub");
    src_hub
        .flock_put_batch(
            &ws_src,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &room_id], &json!(true)),
                (&["m", &room_id, "id"], &json!(sid)),
                (&["m", &room_id, "machineId"], &json!(mid_src.0)),
                (&["m", &room_id, "userId"], &json!("u_host")),
                (&["m", &room_id, "cliType"], &json!("custom")),
                (&["m", &room_id, "agentType"], &json!("ok")),
                (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
                (&["m", &room_id, "isArchived"], &json!(false)),
                (&["m", &room_id, "status"], &json!({ "type": "idle" })),
                (&["m", &room_id, "latestUserMsgId"], &json!("u-old")),
            ],
        )
        .expect("seed src meta");
    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    let old_turn = history
        .push_container(loro::LoroMap::new())
        .expect("old turn");
    old_turn.insert("role", "user").expect("role");
    old_turn.insert("id", "u-old").expect("id");
    old_turn.insert("status", "pending").expect("status");
    old_turn.insert("text", "old unhandled turn").expect("text");
    let mq = doc.get_movable_list("mq");
    let draft = mq.push_container(loro::LoroMap::new()).expect("mq item");
    draft.insert("userTurnId", "q-fenced").expect("turn id");
    draft.insert("userId", "u_host").expect("userId");
    draft.insert("task", "fenced queued prompt").expect("task");
    draft.insert("paused", false).expect("paused");
    doc.commit();
    src_hub
        .import_room_delta(
            &ws_src,
            &DataPlaneRoom::Doc {
                doc_id: room_id.clone(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).expect("snap")),
            },
        )
        .expect("seed src session doc");

    let bundle_path = temp.path().join("fenced.lodybundle");
    let src_svc = crate::workspace_bundle::LocalWorkspaceBundleService::new(
        mid_src.0.clone(),
        Arc::new(SystemClock::new()),
        Arc::new(RwLock::new(None)),
    );
    src_svc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
    src_svc.set_data_dir(src_dir.clone());
    src_svc
        .export_bundle_with_options(&ws_src, &bundle_path, "u_host", true)
        .expect("export bundle");

    // Set up target runner and import the bundle into ws_dst.
    let (dst_hub, runner, acp_state, mut prompt_rx, _term_rx, _push_sink, mut meta_rx, ws_dst) =
        setup_handoff_runner(&dst_dir, &mid_dst, "s_other");
    let dst_svc = crate::workspace_bundle::LocalWorkspaceBundleService::new(
        mid_dst.0.clone(),
        Arc::new(SystemClock::new()),
        Arc::new(RwLock::new(None)),
    );
    dst_svc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
    dst_svc.set_data_dir(dst_dir.clone());
    dst_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "u_host")
        .expect("import bundle");

    // Reassign ownership to this machine so the runner actually enters promote_first_queued.
    dst_hub
        .flock_put_batch(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &[(&["m", &room_id, "machineId"], &json!(mid_dst.0))],
        )
        .expect("assign ownership to dst");

    // Drain the imported session: no agent may start and the queued item must stay in mq.
    runner.schedule_session_drain(ws_dst.clone(), sid.to_string());
    let mut drain_rx = runner
        .slot_for(&ws_dst, sid)
        .lock()
        .drain_active_tx
        .subscribe();
    tokio::time::timeout(Duration::from_secs(3), drain_rx.wait_for(|active| !*active))
        .await
        .expect("drain settled")
        .expect("drain watch");
    assert_eq!(
        acp_state.launch_count.load(Ordering::SeqCst),
        0,
        "fenced turn/queue item must not launch an agent"
    );
    let mq_after_import = dst_hub
        .read_loro_session_control(&ws_dst, sid)
        .expect("read control");
    assert!(
        mq_after_import.has_queued_drafts || mq_after_import.queued_count == 1,
        "fenced queued item must stay in mq: {mq_after_import:?}"
    );
    let mq_rows = dst_hub
        .read_loro_session_mq_entries(&ws_dst, sid)
        .expect("read mq entries");
    assert_eq!(mq_rows.len(), 1);
    assert_eq!(mq_rows[0]["userTurnId"], json!("q-fenced"));

    // Send a new user message afterwards: it must run normally without promoting the fenced draft.
    dst_hub
        .mutate_loro_session_doc(
            &ws_dst,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-new".to_string(),
                user_id: "u_host".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "fresh follow-up".to_string(),
                items: None,
                input_config: json!({}),
                timestamp: "2026-12-23T00:00:00.000Z".to_string(),
                e2ee_intent: None,
                derived_from: None,
            },
        )
        .expect("append new user turn");
    dst_hub
        .flock_put_batch(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &[(&["m", &room_id, "latestUserMsgId"], &json!("u-new"))],
        )
        .expect("update latestUserMsgId");
    runner.schedule_session_drain(ws_dst.clone(), sid.to_string());
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("new turn prompted")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&dst_hub, &ws_dst, sid, "u-new", &mut meta_rx).await;
    let mut drain_rx = runner
        .slot_for(&ws_dst, sid)
        .lock()
        .drain_active_tx
        .subscribe();
    tokio::time::timeout(Duration::from_secs(3), drain_rx.wait_for(|active| !*active))
        .await
        .expect("post-turn drain settled")
        .expect("drain watch");
    runner.shutdown().await;

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec!["fresh follow-up".to_string()]
    );
    let mq_after_new_turn = dst_hub
        .read_loro_session_mq_entries(&ws_dst, sid)
        .expect("read mq entries after new turn");
    assert_eq!(
        mq_after_new_turn.len(),
        1,
        "old fenced queue item must remain untouched after new turn"
    );
    assert_eq!(mq_after_new_turn[0]["userTurnId"], json!("q-fenced"));
}

async fn wait_for_idle_target(runner: &LoroSessionRunner, ws: &WorkspaceId, sid: &str) {
    let mut active = runner.slot_for(ws, sid).lock().drain_active_tx.subscribe();
    tokio::time::timeout(Duration::from_secs(3), active.wait_for(|active| !*active))
        .await
        .expect("drain settled")
        .expect("drain watch");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn targeted_terminate_rejects_stale_instance_turn_and_requester_without_clearing_queue() {
    use crate::loro_session_runner::StopInstanceOutcome;
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let sid = "s_targeted_reject";
    let (hub, runner, acp_state, mut prompt_rx, _term_rx, _push_sink, mut meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    let disp1 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
        .expect("offer t1");
    assert_eq!(disp1, "accepted");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");
    // The fake provider owns this sender for the whole warm session. Dropping
    // it after t1 tells the runner the provider crashed before t2.
    let provider = acp_state.next_sink();
    provider.on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_meta_handled(&hub, &ws, sid, "t1", &mut meta_rx).await;
    wait_for_idle_target(&runner, &ws, sid).await;
    let owner = lody_ports::UserId("u_host".to_string());
    let snap_idle = runner
        .session_runtime_instance(&ws, sid)
        .expect("warm instance snapshot");
    assert_eq!(snap_idle.active_turn_id, None);
    assert!(!snap_idle.stopping);

    assert_eq!(
        runner
            .stop_session_instance(&ws, sid, "loro-warm-999", None, &owner)
            .await,
        StopInstanceOutcome::StaleOrMismatch
    );
    // Late terminate naming finished turn t1 after session returned to idle must fail closed.
    assert_eq!(
        runner
            .stop_session_instance(&ws, sid, &snap_idle.agent_instance_id, Some("t1"), &owner)
            .await,
        StopInstanceOutcome::StaleOrMismatch
    );
    assert_eq!(acp_state.terminate_entered_count.load(Ordering::SeqCst), 0);

    // Start t2 on the same warm agent instance.
    let disp2 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t2", "turn-2"))
        .expect("offer t2");
    assert_eq!(disp2, "accepted");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("prompt 2 entered")
        .expect("prompt watch");

    let running = runner
        .session_runtime_instance(&ws, sid)
        .expect("active target");
    assert_eq!(running.agent_instance_id, snap_idle.agent_instance_id);
    assert_eq!(running.active_turn_id.as_deref(), Some("t2"));
    let bob = lody_ports::UserId("bob".to_string());

    // Old idle snapshot (turn=None), old turn id (t1), and another user (bob) must all fail closed.
    assert_eq!(
        runner
            .stop_session_instance(&ws, sid, &snap_idle.agent_instance_id, None, &owner)
            .await,
        StopInstanceOutcome::StaleOrMismatch
    );
    assert_eq!(
        runner
            .stop_session_instance(&ws, sid, &snap_idle.agent_instance_id, Some("t1"), &owner,)
            .await,
        StopInstanceOutcome::StaleOrMismatch
    );
    assert_eq!(
        runner
            .stop_session_instance(&ws, sid, &snap_idle.agent_instance_id, Some("t2"), &bob,)
            .await,
        StopInstanceOutcome::StaleOrMismatch
    );
    assert_eq!(acp_state.terminate_entered_count.load(Ordering::SeqCst), 0);

    // Matching instance + turn + requester stops only the target and preserves queued t3.
    let disp3 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t3", "turn-3"))
        .expect("offer queued t3");
    assert_eq!(disp3, "accepted");
    assert_eq!(
        runner.session_runtime_instance(&ws, sid).as_ref(),
        Some(&running)
    );
    assert_eq!(
        runner
            .slot_for(&ws, sid)
            .lock()
            .in_flight_human_requester
            .as_ref(),
        Some(&owner)
    );
    let outcome = runner
        .stop_session_instance(&ws, sid, &running.agent_instance_id, Some("t2"), &owner)
        .await;
    assert!(
        matches!(outcome, StopInstanceOutcome::Stopped { .. }),
        "{outcome:?} after {:?}",
        acp_state.events.lock()
    );
    assert_eq!(acp_state.terminate_entered_count.load(Ordering::SeqCst), 1);
    assert!(
        runner.has_rpc_pending_turn(&ws.0, sid),
        "targeted terminate must not discard queued rpc turn t3"
    );
    drop(provider);
    runner.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn targeted_terminate_concurrent_race_stops_once_and_preserves_rescan() {
    use crate::loro_session_runner::StopInstanceOutcome;
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let sid = "s_targeted_race";
    let (hub, runner, acp_state, mut prompt_rx, mut term_rx, _push_sink, mut meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    let disp1 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
        .expect("offer t1");
    assert_eq!(disp1, "accepted");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");
    let provider = acp_state.next_sink();
    provider.on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_meta_handled(&hub, &ws, sid, "t1", &mut meta_rx).await;
    wait_for_idle_target(&runner, &ws, sid).await;
    let old_slot = runner.slot_for(&ws, sid);
    let owner = lody_ports::UserId("u_host".to_string());
    let snap = runner
        .session_runtime_instance(&ws, sid)
        .expect("warm instance snapshot");
    let gate_tx = acp_state.arm_terminate_gate();

    let r1 = runner.clone();
    let owner1 = owner.clone();
    let ws1 = ws.clone();
    let inst1 = snap.agent_instance_id.clone();
    let turn1 = snap.active_turn_id.clone();
    let first = tokio::spawn(async move {
        r1.stop_session_instance(&ws1, sid, &inst1, turn1.as_deref(), &owner1)
            .await
    });

    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 1))
        .await
        .expect("first terminate entered")
        .expect("term watch");

    // Concurrent second targeted terminate on the same instance must return Busy without
    // entering `acp.terminate()` a second time.
    assert_eq!(
        runner
            .stop_session_instance(
                &ws,
                sid,
                &snap.agent_instance_id,
                snap.active_turn_id.as_deref(),
                &owner,
            )
            .await,
        StopInstanceOutcome::Busy
    );
    assert_eq!(acp_state.terminate_entered_count.load(Ordering::SeqCst), 1);

    // A new turn offered while the target is terminating must reschedule on a fresh slot.
    let disp2 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t2", "turn-2"))
        .expect("offer t2 during terminate");
    assert_eq!(disp2, "accepted");
    runner.schedule_session_drain(ws.clone(), sid.to_string());
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);

    gate_tx.send(()).expect("release terminate gate");
    assert_eq!(
        first.await.expect("first join"),
        StopInstanceOutcome::Stopped {
            rescan_requested: true,
        }
    );
    drop(provider);
    runner.reschedule_if_owned_in_meta(&ws, sid).await;

    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("prompt 2 started on fresh slot")
        .expect("prompt watch");
    let new_slot = runner.slot_for(&ws, sid);
    assert!(!Arc::ptr_eq(&new_slot, &old_slot));
    assert_eq!(acp_state.terminate_entered_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        *acp_state.events.lock(),
        vec![
            "launch#1",
            "prompt:turn-1",
            "terminate_enter#1",
            "terminate_exit#1",
            "launch#2",
            "prompt:turn-2",
        ]
    );
    let next = runner
        .session_runtime_instance(&ws, sid)
        .expect("new target");
    assert_ne!(next.agent_instance_id, snap.agent_instance_id);
    acp_state.fail_terminate.store(true, Ordering::SeqCst);
    assert_eq!(
        runner
            .stop_session_instance(
                &ws,
                sid,
                &next.agent_instance_id,
                next.active_turn_id.as_deref(),
                &owner
            )
            .await,
        StopInstanceOutcome::Unconfirmed,
        "a failed ACP termination must never be reported as stopped"
    );
    runner.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drain_session_loop_panic_releases_busy_state_and_allows_next_drain() {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_panic".to_string());
    let sid = "s_drain_panic";
    let (_hub, runner, _acp_state, _prompt_rx, _term_rx, _push_sink, _meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    let slot = runner.slot_for(&ws, sid);
    runner.inject_drain_panic.store(true, Ordering::SeqCst);
    runner.schedule_session_drain(ws.clone(), sid.to_string());

    // Wait for the panicked drain task to release drain_active via catch_unwind + Drop guard.
    let mut drain_rx = slot.lock().drain_active_tx.subscribe();
    tokio::time::timeout(Duration::from_secs(2), drain_rx.wait_for(|&active| !active))
        .await
        .expect("drain_active must clear after panic")
        .expect("drain_active watch");

    assert!(!slot.lock().drain_active);
    assert!(slot.lock().in_flight_turn_id.is_none());
    assert!(!slot.lock().state.is_busy());
    assert!(!runner.is_workspace_busy(&ws));

    // A subsequent schedule_session_drain must still run cleanly (not stuck behind stale busy flags).
    runner.schedule_session_drain(ws.clone(), sid.to_string());
    tokio::time::timeout(Duration::from_secs(2), drain_rx.wait_for(|&active| !active))
        .await
        .expect("follow-up drain must complete")
        .expect("follow-up drain watch");
    assert!(!runner.is_workspace_busy(&ws));

    runner.shutdown().await;
}
