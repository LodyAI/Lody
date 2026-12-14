#[cfg(test)]
mod cases {
    use super::super::*;
    use lody_app::McpOperationCancelRequest;
    use lody_ports::TurnId;
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
        AdmittedTurnInput, ArtifactRegistryPort, AuthMethodDescriptor, BackendNetworkPolicy,
        BackendPort, BackendProfile, CapabilitySet, ControlPlanePort, DataPlaneDelta,
        DataPlanePushSink, DataPlaneSyncResult, DiffCaptureScope, DiffStorePort, EnginePort,
        EpochKeyMaterial, HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact,
        LocalProjectId, LocalProjectRecord, MachineAccessCheck, MachineAccessDecision, MachineId,
        ManagedArtifactSource, ProfileId, ProjectStorePort, QueuedDraftItem, RemoteMachinePresence,
        RemoteSyncHandle, SequentialIdGenerator, SessionMetaSnapshot, StaticMachineIdentity,
        StorageLeaseMode, StoredOperationRecord, StreamsSyncToken, SubmissionStage,
        TurnDiffSummary, UnavailableAutomationSandbox, UnavailableAutomationStore,
        UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
        UnavailableScheduleLedger, UnavailableScheduleRepo, VirtualClock,
        WellKnownDiscoveryDocument, WorkspaceSecurityMode, WorktreeLease, WorktreePort,
        format_iso_millis,
    };
    use parking_lot::Mutex;
    use std::future::Future;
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

    struct AllowedControlPlane {
        auth_user: String,
    }

    impl ControlPlanePort for AllowedControlPlane {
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
        cp: AllowedControlPlane,
    }

    impl TestBackend {
        fn new(auth_user: &str) -> Self {
            Self {
                profile: BackendProfile {
                    profile_id: ProfileId("prof-cancel-test".to_string()),
                    server_origin: "https://example.invalid".to_string(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "inst-cancel-test".to_string(),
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
                cp: AllowedControlPlane {
                    auth_user: auth_user.to_string(),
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

    struct CancelTestDataPlane {
        sessions: BTreeMap<String, serde_json::Map<String, Value>>,
        turns: BTreeMap<String, String>,
        remote_machine_id: String,
    }

    impl CancelTestDataPlane {
        fn new() -> Self {
            let mut sessions = BTreeMap::new();
            let mut req_map = serde_json::Map::new();
            req_map.insert("machineId".to_string(), json!("machine-local"));
            req_map.insert("ownerUserId".to_string(), json!("user-1"));
            sessions.insert("sess-req-1".to_string(), req_map);

            for sid in ["sess-target-1", "sess-target-2"] {
                let mut map = serde_json::Map::new();
                map.insert("machineId".to_string(), json!("machine-remote"));
                map.insert("ownerUserId".to_string(), json!("user-1"));
                sessions.insert(sid.to_string(), map);
            }

            let mut turns = BTreeMap::new();
            turns.insert("sess-target-1".to_string(), "turn-1".to_string());
            turns.insert("sess-target-2".to_string(), "turn-2".to_string());

            Self {
                sessions,
                turns,
                remote_machine_id: "machine-remote".to_string(),
            }
        }
    }

    impl DataPlaneSyncPort for CancelTestDataPlane {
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
            let expected = format!("machine-{}", self.remote_machine_id);
            if *room == DataPlaneRoom::Meta && key == ["e", expected.as_str()] {
                return Ok(Some(json!(true)));
            }
            Ok(None)
        }
        fn list_workspace_session_meta_fields(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            Ok(self
                .sessions
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect())
        }
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            Ok(self.sessions.get(session_id).cloned())
        }
        fn read_loro_session_history_entries(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Vec<Value>> {
            if let Some(tid) = self.turns.get(session_id) {
                return Ok(vec![json!({
                    "role": "user",
                    "id": tid,
                })]);
            }
            Ok(Vec::new())
        }
    }

    struct BlockingPushGate {
        target_sid: String,
        entered_tx: tokio::sync::watch::Sender<u64>,
        release_rx: std::sync::mpsc::Receiver<()>,
    }

    struct GatedSyncHandle {
        pushes: Arc<AtomicUsize>,
        released_rooms: Mutex<Vec<DataPlaneRoom>>,
        gate: Mutex<Option<BlockingPushGate>>,
    }

    impl DataPlanePushSink for GatedSyncHandle {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
        fn release_room_observer(&self, _: &str, room: DataPlaneRoom) {
            self.released_rooms.lock().push(room);
        }
    }

    impl RemoteSyncHandle for GatedSyncHandle {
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
        fn dispatch_remote_session_rooms(&self, _: &str, session_id: &str) -> PortResult<()> {
            let taken_gate = {
                let mut guard = self.gate.lock();
                if guard.as_ref().is_some_and(|g| g.target_sid == session_id) {
                    guard.take()
                } else {
                    None
                }
            };
            if let Some(gate) = taken_gate {
                gate.entered_tx.send_modify(|n| *n = n.wrapping_add(1));
                if let Err(err) = gate.release_rx.recv() {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        format!("push gate closed: {err}"),
                    ));
                }
            }
            self.pushes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    struct MemoryOpInbox {
        ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
    }

    impl MemoryOpInbox {
        fn new(records: Vec<StoredOperationRecord>) -> Self {
            let mut ops = BTreeMap::new();
            for rec in records {
                ops.insert(
                    (rec.requester_session_id.clone(), rec.operation_id.clone()),
                    rec,
                );
            }
            Self {
                ops: Mutex::new(ops),
            }
        }
    }

    impl InboxStorePort for MemoryOpInbox {
        fn store_name(&self) -> &'static str {
            "cancel-race-memory-inbox"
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
        fn update_operation_item_target(
            &self,
            requester_session_id: &str,
            operation_id: &str,
            item_index: u32,
            target_session_id: Option<&str>,
            user_turn_id: Option<&str>,
            input_durable: bool,
            _now_ms: i64,
        ) -> PortResult<Option<StoredOperationRecord>> {
            let mut ops = self.ops.lock();
            let Some(op) =
                ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
            else {
                return Ok(None);
            };
            if op.state != OperationState::Active {
                return Ok(Some(op.clone()));
            }
            if let Some(item) = op.items.iter_mut().find(|it| it.index == item_index) {
                if let Some(sid) = target_session_id {
                    item.target_session_id = Some(sid.to_string());
                }
                if let Some(tid) = user_turn_id {
                    item.user_turn_id = Some(tid.to_string());
                }
                item.input_durable = input_durable;
            }
            Ok(Some(op.clone()))
        }
        fn cancel_operation_for_requester(
            &self,
            requester_session_id: &str,
            operation_id: &str,
            now_ms: i64,
        ) -> PortResult<Option<(StoredOperationRecord, bool)>> {
            let mut ops = self.ops.lock();
            let Some(op) =
                ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
            else {
                return Ok(None);
            };
            if op.state == OperationState::Finished {
                return Ok(Some((op.clone(), false)));
            }
            let partial_items: Vec<Value> = op
                .items
                .iter()
                .map(OperationItemRecord::to_public_json)
                .collect();
            for item in &mut op.items {
                if !item.status.is_terminal() {
                    item.status = OperationItemStatus::Cancelled;
                }
            }
            let completion_val = if partial_items.is_empty() {
                json!({ "type": "cancelled" })
            } else {
                json!({
                    "type": "cancelled",
                    "partial": { "items": partial_items },
                })
            };
            op.state = OperationState::Finished;
            op.finished_at = Some(format_iso_millis(now_ms));
            op.completion_json = Some(completion_val.to_string());
            Ok(Some((op.clone(), true)))
        }
    }

    fn make_remote_op(
        operation_id: &str,
        target_sid: &str,
        turn_id: &str,
        input_durable: bool,
        created_ms: i64,
        deadline_ms: i64,
    ) -> StoredOperationRecord {
        StoredOperationRecord {
            workspace_id: "ws-cancel-test".to_string(),
            owner_machine_id: "machine-local".to_string(),
            requester_session_id: "sess-req-1".to_string(),
            requester_user_id: "user-1".to_string(),
            operation_id: operation_id.to_string(),
            kind: OperationKind::SessionCreate,
            fingerprint: format!("fp-{operation_id}"),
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
                target_session_id: Some(target_sid.to_string()),
                user_turn_id: Some(turn_id.to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable,
            }],
            completion_json: None,
            finished_at: None,
        }
    }

    fn build_cancel_test_runtime(
        inbox: Arc<MemoryOpInbox>,
        sync_handle: Arc<GatedSyncHandle>,
    ) -> DaemonRuntime {
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(CancelTestDataPlane::new());
        let backend: Arc<dyn BackendPort> = Arc::new(TestBackend::new("user-1"));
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
            clock: Arc::new(VirtualClock::new(1_760_000_000_000u64)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .with_data_plane(dp);
        runtime.attach_data_plane_push_sink(Arc::clone(&sync_handle) as Arc<dyn DataPlanePushSink>);
        *runtime.remote_sync_handle.write() = Some(sync_handle as Arc<dyn RemoteSyncHandle>);
        runtime
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mcp_operation_cancel_serializes_with_retry_releases_only_target_watch_and_blocks_repushes()
     {
        let base_ms = 1_760_000_000_000i64;
        let deadline_ms = base_ms + 60_000;
        let stale_op = make_remote_op(
            "op-cancel-1",
            "sess-target-1",
            "turn-1",
            false,
            base_ms,
            deadline_ms,
        );
        let other_op = make_remote_op(
            "op-other-2",
            "sess-target-2",
            "turn-2",
            true,
            base_ms,
            deadline_ms,
        );
        let inbox = Arc::new(MemoryOpInbox::new(vec![stale_op.clone(), other_op]));
        let pushes = Arc::new(AtomicUsize::new(0));
        let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(0u64);
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let sync_handle = Arc::new(GatedSyncHandle {
            pushes: Arc::clone(&pushes),
            released_rooms: Mutex::new(Vec::new()),
            gate: Mutex::new(Some(BlockingPushGate {
                target_sid: "sess-target-1".to_string(),
                entered_tx,
                release_rx,
            })),
        });
        let runtime = build_cancel_test_runtime(inbox, Arc::clone(&sync_handle));
        let ws = WorkspaceId("ws-cancel-test".to_string());
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: Some(1),
            account_id: Some(UserId("user-1".to_string())),
        };

        // Both operations initially hold their delegated watches.
        runtime.retain_delegated_operation_watch("sess-req-1", "op-cancel-1", &ws, "sess-target-1");
        runtime.retain_delegated_operation_watch("sess-req-1", "op-other-2", &ws, "sess-target-2");
        assert!(runtime.has_live_delegated_operation_watch("sess-req-1", "op-cancel-1"));
        assert!(runtime.has_live_delegated_operation_watch("sess-req-1", "op-other-2"));

        // 1. Retry acquires op_guard first and blocks inside blocking transport dispatch.
        let rt_recover = runtime.clone();
        let op_recover = stale_op.clone();
        let recover_task = tokio::spawn(async move {
            rt_recover
                .recover_remote_active_operation_on_startup(&op_recover)
                .await;
        });
        assert!(entered_rx.changed().await.is_ok());

        // 2. Concurrent mcp_operation_cancel waits on the same op_guard until in-flight retry exits.
        let mut cancel_fut = Box::pin(runtime.mcp_operation_cancel(
            &caller,
            McpOperationCancelRequest {
                workspace_id: ws.clone(),
                invoking_session_id: SessionId("sess-req-1".to_string()),
                operation_id: "op-cancel-1".to_string(),
            },
        ));
        let first_poll =
            std::future::poll_fn(|cx| std::task::Poll::Ready(cancel_fut.as_mut().poll(cx))).await;
        assert!(
            first_poll.is_pending(),
            "cancel must serialize on op_guard behind active retry"
        );
        assert!(runtime.has_live_delegated_operation_watch("sess-req-1", "op-cancel-1"));

        // Release in-flight retry: retry finishes pushing once, then cancel acquires op_guard,
        // cancels operation, and releases only `op-cancel-1`'s watch.
        assert!(release_tx.send(()).is_ok());
        assert!(recover_task.await.is_ok());
        let cancel_resp = cancel_fut.await;
        let Ok(AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload })) =
            cancel_resp
        else {
            panic!("expected cancelled operation json response: {cancel_resp:?}");
        };
        assert_eq!(payload["state"], json!("finished"));
        assert_eq!(payload["completion"]["type"], json!("cancelled"));
        assert_eq!(pushes.load(Ordering::SeqCst), 1);

        assert!(
            !runtime.has_live_delegated_operation_watch("sess-req-1", "op-cancel-1"),
            "cancelled operation watch must be released immediately"
        );
        assert!(
            runtime.has_live_delegated_operation_watch("sess-req-1", "op-other-2"),
            "unrelated operation watch must remain untouched"
        );
        assert_eq!(
            sync_handle.released_rooms.lock().clone(),
            vec![DataPlaneRoom::Doc {
                doc_id: "session-sess-target-1".to_string(),
            }]
        );

        // 3. After cancel returns success, subsequent startup/retry attempts using the stale
        // Active snapshot must never push again.
        pushes.store(0, Ordering::SeqCst);
        runtime
            .recover_remote_active_operation_on_startup(&stale_op)
            .await;
        runtime
            .wait_for_bounded_remote_op_retry_exit_after("sess-req-1", "op-cancel-1", || {
                runtime.schedule_bounded_remote_op_retry("sess-req-1", "op-cancel-1");
            })
            .await;
        assert_eq!(
            pushes.load(Ordering::SeqCst),
            0,
            "no retry may push after mcp_operation_cancel succeeded"
        );

        runtime.shutdown().await;
    }
}
