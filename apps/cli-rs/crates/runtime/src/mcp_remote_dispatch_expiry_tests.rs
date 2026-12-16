#[cfg(test)]
mod cases {
    use super::super::*;
    use crate::DaemonDependencies;
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
        AdmittedTurnInput, ArtifactRegistryPort, AuthMethodDescriptor, BackendNetworkPolicy,
        BackendPort, BackendProfile, CapabilitySet, ClockPort as _, ControlPlanePort,
        DataPlaneDelta, DataPlanePushSink, DataPlaneSyncResult, DiffCaptureScope, DiffStorePort,
        EnginePort, EpochKeyMaterial, HistoryPort, HistoryTurnRecord, InboxStorePort,
        InstalledArtifact, LocalProjectId, LocalProjectRecord, MachineAccessCheck,
        MachineAccessDecision, ManagedArtifactSource, OperationItemRecord, OperationItemStatus,
        PortErrorKind, ProfileId, ProjectStorePort, QueuedDraftItem, RemoteMachinePresence,
        RemoteSyncHandle, SequentialIdGenerator, SessionId, SessionMetaSnapshot,
        StaticMachineIdentity, StorageLeaseMode, StreamsSyncToken, SubmissionStage,
        TurnDiffSummary, TurnId, UnavailableAutomationSandbox, UnavailableAutomationStore,
        UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
        UnavailableScheduleLedger, UnavailableScheduleRepo, VirtualClock,
        WellKnownDiscoveryDocument, WorktreeLease, WorktreePort, build_operation_completion_value,
        format_iso_millis,
    };
    use parking_lot::Mutex;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct PlaintextEngine;
    impl EnginePort for PlaintextEngine {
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
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct NoopHistory;
    impl HistoryPort for NoopHistory {
        fn backend_name(&self) -> &'static str {
            "noop"
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &HistoryTurnRecord,
        ) -> PortResult<()> {
            Ok(())
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Ok(Vec::new())
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Ok(false)
        }
    }

    struct NoopProjects;
    impl ProjectStorePort for NoopProjects {
        fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }

    struct NoopDiff;
    impl DiffStorePort for NoopDiff {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: &Path,
            _: &DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok(None)
        }
    }

    struct NoopArtifacts;
    impl ArtifactRegistryPort for NoopArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
    }

    struct NoopAcp;
    impl AcpLauncherPort for NoopAcp {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
    }

    struct NoopWorktree;
    impl WorktreePort for NoopWorktree {
        fn supports_git_worktree(&self) -> bool {
            false
        }
        fn acquire_worktree(
            &self,
            _: &LocalProjectId,
            _: &Path,
            _: &SessionId,
            _: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }
    }

    struct HookControlPlane {
        auth_user: String,
        on_delegated_access: Option<Arc<dyn Fn() + Send + Sync>>,
    }

    impl ControlPlanePort for HookControlPlane {
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            if let Some(hook) = &self.on_delegated_access {
                hook();
            }
            Ok(MachineAccessDecision::Allowed)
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
            Ok(Some(UserId(self.auth_user.clone())))
        }
    }

    struct TestBackend {
        profile: BackendProfile,
        cp: HookControlPlane,
    }

    impl TestBackend {
        fn new(auth_user: &str, on_delegated_access: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
            Self {
                profile: BackendProfile {
                    profile_id: ProfileId("prof-expiry-test".to_string()),
                    server_origin: "https://example.invalid".to_string(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "inst-expiry-test".to_string(),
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
                    network: BackendNetworkPolicy::default(),
                },
                cp: HookControlPlane {
                    auth_user: auth_user.to_string(),
                    on_delegated_access,
                },
            }
        }
    }

    impl BackendPort for TestBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
    }

    struct MaterializedRemoteDataPlane {
        target_machine_id: String,
        owner_user_id: String,
        target_sid: String,
        user_turn_id: String,
    }

    impl DataPlaneSyncPort for MaterializedRemoteDataPlane {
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
        fn flock_get_value(
            &self,
            _: &WorkspaceId,
            room: &DataPlaneRoom,
            key: &[&str],
        ) -> PortResult<Option<Value>> {
            let expected = format!("machine-{}", self.target_machine_id);
            if *room == DataPlaneRoom::Meta && key == ["e", expected.as_str()] {
                return Ok(Some(json!(true)));
            }
            Ok(None)
        }
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            if session_id != self.target_sid {
                return Ok(None);
            }
            let mut map = serde_json::Map::new();
            map.insert("machineId".to_string(), json!(self.target_machine_id));
            map.insert("ownerUserId".to_string(), json!(self.owner_user_id));
            Ok(Some(map))
        }
        fn read_loro_session_history_entries(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Vec<Value>> {
            if session_id != self.target_sid {
                return Ok(Vec::new());
            }
            Ok(vec![json!({
                "role": "user",
                "id": self.user_turn_id,
            })])
        }
    }

    struct CountingSyncHandle {
        pushes: Arc<AtomicUsize>,
        push_signal: tokio::sync::watch::Sender<u64>,
    }

    impl DataPlanePushSink for CountingSyncHandle {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    impl RemoteSyncHandle for CountingSyncHandle {
        fn shutdown(&self) {}
        fn machine_presence(&self, _: &str, _: &str) -> RemoteMachinePresence {
            RemoteMachinePresence::Online
        }
        fn refresh_workspace_meta(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn ensure_remote_machine_flock_synced(&self, _: &str, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn ensure_remote_session_synced(&self, _: &str, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn dispatch_remote_session_rooms(&self, _: &str, _: &str) -> PortResult<()> {
            self.pushes.fetch_add(1, Ordering::SeqCst);
            self.push_signal.send_modify(|n| *n = n.wrapping_add(1));
            Ok(())
        }
    }

    #[derive(Clone, Copy)]
    enum ExpireBehavior {
        SettleTimedOut,
        ErrUnavailable,
        LeaveActiveOkZero,
    }

    struct FaultyOpInbox {
        ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
        get_override: Mutex<Option<PortResult<Option<StoredOperationRecord>>>>,
        expire_behavior: Mutex<ExpireBehavior>,
    }

    impl FaultyOpInbox {
        fn new(op: StoredOperationRecord) -> Self {
            let mut ops = BTreeMap::new();
            ops.insert(
                (op.requester_session_id.clone(), op.operation_id.clone()),
                op,
            );
            Self {
                ops: Mutex::new(ops),
                get_override: Mutex::new(None),
                expire_behavior: Mutex::new(ExpireBehavior::SettleTimedOut),
            }
        }
    }

    impl InboxStorePort for FaultyOpInbox {
        fn store_name(&self) -> &'static str {
            "faulty-op-inbox"
        }
        fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
            Ok(AdmissionVerdict::Admitted)
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            Ok(None)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
        fn get_operation_for_requester(
            &self,
            requester_session_id: &str,
            operation_id: &str,
        ) -> PortResult<Option<StoredOperationRecord>> {
            if let Some(res) = self.get_override.lock().as_ref() {
                return res.clone();
            }
            Ok(self
                .ops
                .lock()
                .get(&(requester_session_id.to_string(), operation_id.to_string()))
                .cloned())
        }
        fn list_active_operations(&self) -> PortResult<Vec<StoredOperationRecord>> {
            Ok(self
                .ops
                .lock()
                .values()
                .filter(|op| op.state == OperationState::Active)
                .cloned()
                .collect())
        }
        fn expire_overdue_operations(&self, now_ms: i64) -> PortResult<usize> {
            match *self.expire_behavior.lock() {
                ExpireBehavior::ErrUnavailable => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "injected expire failure",
                )),
                ExpireBehavior::LeaveActiveOkZero => Ok(0),
                ExpireBehavior::SettleTimedOut => {
                    let mut count = 0usize;
                    let mut ops = self.ops.lock();
                    for op in ops.values_mut() {
                        if op.state == OperationState::Active
                            && parse_iso_ms(&op.deadline_at).is_some_and(|dl| now_ms >= dl)
                        {
                            for item in &mut op.items {
                                item.status = OperationItemStatus::TimedOut;
                            }
                            op.state = OperationState::Finished;
                            op.finished_at = Some(format_iso_millis(now_ms));
                            op.completion_json =
                                Some(build_operation_completion_value(&op.items).to_string());
                            count += 1;
                        }
                    }
                    Ok(count)
                }
            }
        }
    }

    fn sample_remote_op(created_ms: i64, deadline_ms: i64) -> StoredOperationRecord {
        StoredOperationRecord {
            workspace_id: "ws-test".to_string(),
            owner_machine_id: "machine-local".to_string(),
            requester_session_id: "sess-req-1".to_string(),
            requester_user_id: "user-1".to_string(),
            operation_id: "op-exp-1".to_string(),
            kind: OperationKind::SessionCreate,
            fingerprint: "fp-test".to_string(),
            canonical_command_json: json!({ "machineId": "machine-remote" }).to_string(),
            frozen_config_json: json!({ "targetMachineId": "machine-remote" }).to_string(),
            initiator_chain_depth: 0,
            created_at: format_iso_millis(created_ms),
            deadline_at: format_iso_millis(deadline_ms),
            state: OperationState::Active,
            items: vec![OperationItemRecord {
                index: 0,
                key: "0".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("sess-target-1".to_string()),
                user_turn_id: Some("turn-1".to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: true,
                input_durable: false,
            }],
            completion_json: None,
            finished_at: None,
        }
    }

    fn build_test_runtime(
        clock: Arc<VirtualClock>,
        inbox: Arc<FaultyOpInbox>,
        on_delegated_access: Option<Arc<dyn Fn() + Send + Sync>>,
        pushes: Arc<AtomicUsize>,
        push_signal: tokio::sync::watch::Sender<u64>,
    ) -> DaemonRuntime {
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(MaterializedRemoteDataPlane {
            target_machine_id: "machine-remote".to_string(),
            owner_user_id: "user-1".to_string(),
            target_sid: "sess-target-1".to_string(),
            user_turn_id: "turn-1".to_string(),
        });
        let backend: Arc<dyn BackendPort> =
            Arc::new(TestBackend::new("user-1", on_delegated_access));
        let local_mid = MachineId("machine-local".to_string());
        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id: local_mid.clone(),
            identity: Arc::new(StaticMachineIdentity(local_mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(PlaintextEngine),
            history: Arc::new(NoopHistory),
            inbox: inbox as Arc<dyn InboxStorePort>,
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(NoopWorktree),
            backend: Some(backend),
            clock,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .with_data_plane(dp);
        let sync_handle: Arc<dyn RemoteSyncHandle> = Arc::new(CountingSyncHandle {
            pushes,
            push_signal,
        });
        *runtime.remote_sync_handle.write() = Some(sync_handle);
        runtime
    }

    #[tokio::test]
    async fn expired_remote_op_stops_despite_expire_or_reload_failure_or_still_active() {
        let base_ms = 1_760_000_000_000i64;
        let deadline_ms = base_ms + 60_000;
        let op = sample_remote_op(base_ms, deadline_ms);
        let clock = Arc::new(VirtualClock::new(1_760_000_060_000u64));
        let inbox = Arc::new(FaultyOpInbox::new(op.clone()));
        let pushes = Arc::new(AtomicUsize::new(0));
        let (push_signal, _push_rx) = tokio::sync::watch::channel(0u64);
        let runtime = build_test_runtime(
            clock,
            Arc::clone(&inbox),
            None,
            Arc::clone(&pushes),
            push_signal,
        );

        // 1. expire_overdue_operations fails with transient Unavailable -> error, never pushes.
        *inbox.expire_behavior.lock() = ExpireBehavior::ErrUnavailable;
        let err_exp = runtime
            .recover_remote_active_operation(&op, true)
            .await
            .err();
        assert!(err_exp.as_ref().is_some_and(|e| e.retryable));
        assert_eq!(pushes.load(Ordering::SeqCst), 0);

        // 2. Both expire and get_operation_for_requester fail -> error, never pushes.
        *inbox.get_override.lock() = Some(Err(PortError::new(
            PortErrorKind::Unavailable,
            "injected read failure",
        )));
        let err_both = runtime
            .recover_remote_active_operation(&op, true)
            .await
            .err();
        assert!(err_both.as_ref().is_some_and(|e| e.retryable));
        assert_eq!(pushes.load(Ordering::SeqCst), 0);

        // 3. expire succeeds (0) but reload returns Ok(None) -> OPERATION_NOT_FOUND, never pushes.
        *inbox.expire_behavior.lock() = ExpireBehavior::LeaveActiveOkZero;
        *inbox.get_override.lock() = Some(Ok(None));
        let err_missing = runtime
            .recover_remote_active_operation(&op, true)
            .await
            .err();
        assert_eq!(
            err_missing.as_ref().map(|e| e.code.as_str()),
            Some("OPERATION_NOT_FOUND")
        );
        assert_eq!(pushes.load(Ordering::SeqCst), 0);

        // 4. expire succeeds (0) yet row still reads Active -> TIMEOUT, never pushes.
        *inbox.get_override.lock() = None;
        let err_active = runtime
            .recover_remote_active_operation(&op, true)
            .await
            .err();
        assert_eq!(
            err_active.as_ref().map(|e| e.code.as_str()),
            Some("TIMEOUT")
        );
        assert_eq!(pushes.load(Ordering::SeqCst), 0);

        // 5. Normal expire settles TimedOut -> returns Finished record, never pushes.
        *inbox.expire_behavior.lock() = ExpireBehavior::SettleTimedOut;
        let ok_settled = runtime
            .recover_remote_active_operation(&op, true)
            .await
            .expect("normal expire must succeed cleanly");
        assert_eq!(ok_settled.state, OperationState::Finished);
        assert_eq!(ok_settled.items[0].status, OperationItemStatus::TimedOut);
        assert_eq!(pushes.load(Ordering::SeqCst), 0);
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn recover_rechecks_clock_after_async_revalidation_and_stops_push() {
        let base_ms = 1_760_000_000_000i64;
        let deadline_ms = base_ms + 60_000;
        let op = sample_remote_op(base_ms, deadline_ms);
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000u64));
        let inbox = Arc::new(FaultyOpInbox::new(op.clone()));
        let pushes = Arc::new(AtomicUsize::new(0));
        let (push_signal, _push_rx) = tokio::sync::watch::channel(0u64);
        let (hook_tx, mut hook_rx) = tokio::sync::watch::channel(0u64);

        let clock_for_hook = Arc::clone(&clock);
        let hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            // Simulate crossing deadline while async revalidation is in flight.
            clock_for_hook.advance_ms(60_000);
            hook_tx.send_modify(|n| *n = n.wrapping_add(1));
        });

        let runtime = build_test_runtime(
            Arc::clone(&clock),
            Arc::clone(&inbox),
            Some(hook),
            Arc::clone(&pushes),
            push_signal,
        );

        let res = runtime.recover_remote_active_operation(&op, true).await;
        assert!(hook_rx.changed().await.is_ok());
        assert_eq!(clock.now_epoch_ms().as_i64(), deadline_ms);
        let settled = res.expect("post-revalidation clock recheck must succeed cleanly");
        assert_eq!(
            settled.state,
            OperationState::Finished,
            "post-revalidation clock recheck must settle overdue operation"
        );
        assert_eq!(settled.items[0].status, OperationItemStatus::TimedOut);
        assert_eq!(
            pushes.load(Ordering::SeqCst),
            0,
            "overdue operation must never push after async revalidation crosses deadline"
        );
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn startup_recovery_never_pushes_stale_snapshot_on_inbox_read_error() {
        let base_ms = 1_760_000_000_000i64;
        let deadline_ms = base_ms + 60_000;
        let op = sample_remote_op(base_ms, deadline_ms);
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000u64));
        let inbox = Arc::new(FaultyOpInbox::new(op.clone()));
        let pushes = Arc::new(AtomicUsize::new(0));
        let (push_signal, _push_rx) = tokio::sync::watch::channel(0u64);
        let runtime = build_test_runtime(
            clock,
            Arc::clone(&inbox),
            None,
            Arc::clone(&pushes),
            push_signal,
        );

        let key = (op.requester_session_id.clone(), op.operation_id.clone());

        // 1. Transient inbox read error -> does NOT push stale snapshot, preserves bounded retry.
        *inbox.get_override.lock() = Some(Err(PortError::new(
            PortErrorKind::Unavailable,
            "transient sqlite lock",
        )));
        runtime
            .recover_remote_active_operation_on_startup(&op)
            .await;
        assert_eq!(pushes.load(Ordering::SeqCst), 0);
        assert!(
            runtime.remote_retry_state.inflight.lock().contains(&key),
            "transient startup read error must preserve bounded recovery retry"
        );
        runtime.shutdown().await;

        // 2. Non-transient inbox read error -> does NOT push and does NOT schedule retry.
        let clock2 = Arc::new(VirtualClock::new(1_760_000_000_000u64));
        let inbox2 = Arc::new(FaultyOpInbox::new(op.clone()));
        *inbox2.get_override.lock() = Some(Err(PortError::new(
            PortErrorKind::InvalidInput,
            "corrupt row",
        )));
        let (push_signal2, _push_rx2) = tokio::sync::watch::channel(0u64);
        let runtime2 = build_test_runtime(clock2, inbox2, None, Arc::clone(&pushes), push_signal2);
        runtime2
            .recover_remote_active_operation_on_startup(&op)
            .await;
        assert_eq!(pushes.load(Ordering::SeqCst), 0);
        assert!(
            !runtime2.remote_retry_state.inflight.lock().contains(&key),
            "non-transient read error must not schedule retry"
        );
        runtime2.shutdown().await;
    }

    #[tokio::test]
    async fn dispatch_with_fence_stops_on_deadline_and_shutdown() {
        let base_ms = 1_760_000_000_000i64;
        let deadline_ms = base_ms + 60_000;
        let op = sample_remote_op(base_ms, deadline_ms);
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000u64));
        let inbox = Arc::new(FaultyOpInbox::new(op));
        let pushes = Arc::new(AtomicUsize::new(0));
        let (push_signal, _push_rx) = tokio::sync::watch::channel(0u64);
        let runtime = build_test_runtime(
            Arc::clone(&clock),
            inbox,
            None,
            Arc::clone(&pushes),
            push_signal,
        );
        let ws = WorkspaceId("ws-test".to_string());

        // 1. Before deadline and not cancelled -> pushes once.
        let ok_res = runtime
            .dispatch_remote_session_write_with_fence(&ws, "sess-target-1", Some(deadline_ms))
            .await;
        assert!(ok_res.is_ok());
        assert_eq!(pushes.load(Ordering::SeqCst), 1);

        // 2. Clock crosses deadline -> Timeout before transport, never pushes or settles delivered.
        clock.advance_ms(60_000);
        let timeout_res = runtime
            .dispatch_remote_session_write_with_fence(&ws, "sess-target-1", Some(deadline_ms))
            .await;
        assert_eq!(
            timeout_res.err().map(|e| e.kind()),
            Some(PortErrorKind::Timeout)
        );
        assert_eq!(pushes.load(Ordering::SeqCst), 1);

        // 3. Shutdown cancelled -> Unavailable even with future deadline, never pushes.
        runtime.root_cancel.cancel();
        let cancel_res = runtime
            .dispatch_remote_session_write_with_fence(
                &ws,
                "sess-target-1",
                Some(deadline_ms + 60_000),
            )
            .await;
        assert_eq!(
            cancel_res.err().map(|e| e.kind()),
            Some(PortErrorKind::Unavailable)
        );
        assert_eq!(pushes.load(Ordering::SeqCst), 1);
        runtime.shutdown().await;
    }
}
