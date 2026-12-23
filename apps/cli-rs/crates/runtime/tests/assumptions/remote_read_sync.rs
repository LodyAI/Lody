use super::*;
use lody_app::{
    ApplicationService as _, McpSessionHistoryQuery, McpSessionListQuery, McpSessionReadOutcome,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    ClockPort, ControlPlanePort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    LoroSessionDocMutation, MachineAccessCheck, MachineAccessDecision, OperationItemError,
    OperationItemRecord, OperationItemStatus, OperationKind, OperationState, ProfileId,
    SequentialIdGenerator, StoredOperationRecord, StreamsSyncToken, VirtualClock,
    WellKnownDiscoveryDocument,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::Duration;

struct NoopTestArtifacts(ManagedArtifactSource);
impl ArtifactRegistryPort for NoopTestArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        _mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.to_path_buf(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,
        })
    }

    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct NoopTestProjects;
impl ProjectStorePort for NoopTestProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_remote_sync".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }

    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }

    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

struct NoopAcpLauncher;
impl AcpLauncherPort for NoopAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        1
    }

    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        _sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop acp"))
    }
}

struct RemoteReadTestControlPlane {
    allowed_history_reads: BTreeSet<(String, String)>,
}

impl ControlPlanePort for RemoteReadTestControlPlane {
    fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused in test"))
    }

    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        session_id: &SessionId,
        request_token: &str,
    ) -> PortResult<bool> {
        Ok(self
            .allowed_history_reads
            .contains(&(session_id.0.clone(), request_token.to_string())))
    }
}

struct RemoteReadTestBackend {
    profile: BackendProfile,
    cp: RemoteReadTestControlPlane,
}

impl BackendPort for RemoteReadTestBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.cp
    }
}

fn build_test_backend(allowed_history_reads: BTreeSet<(String, String)>) -> Arc<dyn BackendPort> {
    Arc::new(RemoteReadTestBackend {
        profile: BackendProfile {
            profile_id: ProfileId("p_remote_sync".to_string()),
            server_origin: "https://api.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst_remote_sync".to_string(),
                control_api_url: "https://api.example.test".to_string(),
                auth_issuer_url: "https://api.example.test/auth".to_string(),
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
        cp: RemoteReadTestControlPlane {
            allowed_history_reads,
        },
    })
}

#[derive(Default)]
struct RemoteOpInbox {
    inner: MemoryInbox,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
}

impl RemoteOpInbox {
    fn insert_operation(&self, op: StoredOperationRecord) {
        self.ops.lock().expect("ops lock").insert(
            (op.requester_session_id.clone(), op.operation_id.clone()),
            op,
        );
    }
}

impl InboxStorePort for RemoteOpInbox {
    fn store_name(&self) -> &'static str {
        self.inner.store_name()
    }

    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        self.inner.admit_turn(input)
    }

    fn claim_next_runnable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        self.inner.claim_next_runnable(ws, sid)
    }

    fn update_submission_stage(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        self.inner.update_submission_stage(ws, sid, tid, stage)
    }

    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        self.inner.is_input_ended(ws, sid, tid)
    }

    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        self.inner.input_presence(ws, sid, tid)
    }

    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        self.inner.set_inbox_paused(ws, sid, paused)
    }

    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_inbox(ws)
    }

    fn get_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) -> PortResult<Option<StoredOperationRecord>> {
        Ok(self
            .ops
            .lock()
            .expect("ops lock")
            .get(&(requester_session_id.to_string(), operation_id.to_string()))
            .cloned())
    }

    fn settle_operation_direct(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        status: OperationItemStatus,
        target_session_id: Option<&str>,
        user_turn_id: Option<&str>,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        standalone: bool,
        _skip_receipt: bool,
        _now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        let mut ops = self.ops.lock().expect("ops lock");
        let Some(op) = ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
        else {
            return Ok(None);
        };
        if let Some(first) = op.items.first_mut() {
            first.status = status;
            if let Some(tid) = target_session_id {
                first.target_session_id = Some(tid.to_string());
            }
            if let Some(uid) = user_turn_id {
                first.user_turn_id = Some(uid.to_string());
            }
            first.assistant_turn_id = assistant_turn_id.map(ToOwned::to_owned);
            first.output_text = output_text.map(ToOwned::to_owned);
            first.error = error.cloned();
            first.standalone = standalone;
        }
        op.state = OperationState::Finished;
        op.finished_at = Some("2026-12-13T00:05:00.000Z".to_string());
        Ok(Some(op.clone()))
    }
}

#[derive(Clone, Debug)]
struct SyncReadCall {
    doc_id: String,
    timeout_ms: u64,
    retain_ms: u64,
    called_at_mono_ms: u64,
}

struct PendingRemoteCompletion {
    deliver_after_mono_ms: u64,
    user_turn_id: String,
    assistant_id: String,
    assistant_text: String,
}

struct RemoteSyncMockSink {
    clock: Arc<VirtualClock>,
    hub: Arc<LoroEngineHub>,
    calls: Mutex<Vec<SyncReadCall>>,
    lease_expires_at_mono_ms: Mutex<BTreeMap<(String, String), u64>>,
    pending_completions: Mutex<BTreeMap<(String, String), PendingRemoteCompletion>>,
}

impl RemoteSyncMockSink {
    fn new(clock: Arc<VirtualClock>, hub: Arc<LoroEngineHub>) -> Self {
        Self {
            clock,
            hub,
            calls: Mutex::new(Vec::new()),
            lease_expires_at_mono_ms: Mutex::new(BTreeMap::new()),
            pending_completions: Mutex::new(BTreeMap::new()),
        }
    }

    fn seed_lease_expiry(&self, ws: &WorkspaceId, sid: &str, expires_at_mono_ms: u64) {
        self.lease_expires_at_mono_ms
            .lock()
            .expect("lease lock")
            .insert((ws.0.clone(), format!("session-{sid}")), expires_at_mono_ms);
    }

    fn stage_remote_completion(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        deliver_after_mono_ms: u64,
        user_turn_id: &str,
        assistant_id: &str,
        assistant_text: &str,
    ) {
        self.pending_completions
            .lock()
            .expect("pending lock")
            .insert(
                (ws.0.clone(), format!("session-{sid}")),
                PendingRemoteCompletion {
                    deliver_after_mono_ms,
                    user_turn_id: user_turn_id.to_string(),
                    assistant_id: assistant_id.to_string(),
                    assistant_text: assistant_text.to_string(),
                },
            );
    }

    fn recorded_calls(&self) -> Vec<SyncReadCall> {
        self.calls.lock().expect("calls lock").clone()
    }
}

impl DataPlanePushSink for RemoteSyncMockSink {
    fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}

    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }

    fn sync_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        let DataPlaneRoom::Doc { doc_id } = room else {
            return Ok(());
        };
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        self.calls.lock().expect("calls lock").push(SyncReadCall {
            doc_id: doc_id.clone(),
            timeout_ms,
            retain_ms,
            called_at_mono_ms: now_mono,
        });
        self.lease_expires_at_mono_ms
            .lock()
            .expect("lease lock")
            .insert(
                (workspace_id.to_string(), doc_id.clone()),
                now_mono.saturating_add(retain_ms),
            );

        let pending = {
            let mut map = self.pending_completions.lock().expect("pending lock");
            let ready = map
                .get(&(workspace_id.to_string(), doc_id.clone()))
                .is_some_and(|p| now_mono >= p.deliver_after_mono_ms);
            if ready {
                map.remove(&(workspace_id.to_string(), doc_id.clone()))
            } else {
                None
            }
        };
        if let (Some(comp), Some(sid)) = (pending, doc_id.strip_prefix("session-")) {
            let ws = WorkspaceId(workspace_id.to_string());
            self.hub.mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: comp.user_turn_id.clone(),
                    status: "handled".to_string(),
                    mark_read: true,
                },
            )?;
            self.hub.mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: comp.assistant_id.clone(),
                    user_turn_id: comp.user_turn_id,
                    timestamp: "2026-12-13T00:02:10.000Z".to_string(),
                    started_at: 1_760_000_130_000,
                    model_info: None,
                },
            )?;
            self.hub.mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &LoroSessionDocMutation::AppendAssistantText {
                    assistant_id: comp.assistant_id.clone(),
                    text: comp.assistant_text,
                },
            )?;
            self.hub.mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: comp.assistant_id,
                    ended_at: 1_760_000_131_000,
                    error_text: None,
                },
            )?;
        }
        Ok(())
    }
}

fn build_remote_sync_runtime(
    machine_id: &str,
    initial_epoch_ms: u64,
    inbox: Arc<RemoteOpInbox>,
    backend: Option<Arc<dyn BackendPort>>,
) -> (DaemonRuntime, Arc<LoroEngineHub>, Arc<VirtualClock>) {
    let mid = MachineId(machine_id.to_string());
    let clock = Arc::new(VirtualClock::new(initial_epoch_ms));
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history: Arc::new(MemoryHistory::default()),
            inbox,
            projects: Arc::new(NoopTestProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopTestArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcpLauncher),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, hub, clock)
}

fn seed_session_meta_entry(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    machine_id: &str,
    owner_user_id: &str,
    history_backend: Option<&str>,
) {
    let room_key = format!("session-{sid}");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(&["e", &room_key], &json!(true))],
    )
    .expect("mark session alive in Meta Flock");
    let mut fields = BTreeMap::new();
    fields.insert("machineId".to_string(), json!(machine_id));
    fields.insert("ownerUserId".to_string(), json!(owner_user_id));
    if let Some(backend) = history_backend {
        fields.insert("historyBackend".to_string(), json!(backend));
    }
    hub.update_loro_session_meta_fields(ws, sid, &fields)
        .expect("update loro session meta fields");
}

fn seed_pending_user_turn(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    uid: &str,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id: String::new(),
            continuation_turn_id: turn_id.to_string(),
            user_id: Some(uid.to_string()),
            text: "run remote task".to_string(),
            timestamp: "2026-12-13T00:00:00.000Z".to_string(),
        },
    )
    .expect("seed pending user turn");
}

fn unwrap_read_json(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload }) => payload,
        other => panic!("expected McpSessionRead Json outcome, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_session_history_and_status_pull_after_120s_lease_expiry() {
    let uid = "u_alice";
    let sid_caller = "sess-caller-a";
    let sid_remote_hist = "sess-remote-hist";
    let sid_remote_op = "sess-remote-op";
    let backend = build_test_backend(BTreeSet::from([(
        sid_remote_hist.to_string(),
        uid.to_string(),
    )]));

    let inbox = Arc::new(RemoteOpInbox::default());
    let (runtime, hub, clock) = build_remote_sync_runtime(
        "m_caller",
        1_760_000_000_000,
        Arc::clone(&inbox),
        Some(backend),
    );
    let sink = Arc::new(RemoteSyncMockSink::new(
        Arc::clone(&clock),
        Arc::clone(&hub),
    ));
    runtime.set_data_plane_push_sink(sink.clone());

    let ws = WorkspaceId("ws_cloud_remote_sync".to_string());
    seed_session_meta_entry(&hub, &ws, sid_caller, "m_caller", uid, None);
    seed_session_meta_entry(&hub, &ws, sid_remote_hist, "m_remote", uid, None);
    seed_session_meta_entry(&hub, &ws, sid_remote_op, "m_remote", uid, None);
    seed_pending_user_turn(&hub, &ws, sid_remote_hist, "turn-hist-1", uid);
    seed_pending_user_turn(&hub, &ws, sid_remote_op, "turn-op-1", uid);

    inbox.insert_operation(StoredOperationRecord {
        workspace_id: ws.0.clone(),
        owner_machine_id: "m_caller".to_string(),
        requester_session_id: sid_caller.to_string(),
        requester_user_id: uid.to_string(),
        operation_id: "op-remote-1".to_string(),
        kind: OperationKind::SessionChat,
        fingerprint: "fp-op-remote-1".to_string(),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at: "2026-12-13T00:00:00.000Z".to_string(),
        deadline_at: "2026-12-13T00:10:00.000Z".to_string(),
        state: OperationState::Active,
        items: vec![OperationItemRecord {
            index: 0,
            key: "session".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some(sid_remote_op.to_string()),
            user_turn_id: Some("turn-op-1".to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone: false,
            input_durable: true,
        }],
        completion_json: None,
        finished_at: None,
    });

    // Simulate initial 120s post-push transient lease expiring at t = 120_000 ms.
    sink.seed_lease_expiry(&ws, sid_remote_hist, 120_000);
    sink.seed_lease_expiry(&ws, sid_remote_op, 120_000);

    // Stage completed remote turns deliverable only once virtual clock > 120s.
    sink.stage_remote_completion(
        &ws,
        sid_remote_hist,
        121_000,
        "turn-hist-1",
        "assistant-turn-hist-1",
        "remote history reply after 120s",
    );
    sink.stage_remote_completion(
        &ws,
        sid_remote_op,
        121_000,
        "turn-op-1",
        "assistant-turn-op-1",
        "remote operation finished after 120s",
    );

    let caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId(sid_caller.to_string()),
        machine_id: MachineId("m_caller".to_string()),
        account_id: Some(UserId(uid.to_string())),
    };

    // 1. Listing sessions stays local-replica-only and triggers 0 remote pulls.
    drop(unwrap_read_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery::default(),
                },
            )
            .await
            .expect("list sessions"),
    ));
    assert!(
        sink.recorded_calls().is_empty(),
        "McpListSessions must never bulk-pull remote session docs"
    );

    // 2. Time passes while the remote turns run (t = 60s). `lody_operation(get)` is read-only,
    //    so the operation's transient lease is not renewed here.
    clock.advance_ms(60_000);

    // 3. Advance clock past the 120s leases (60_000 + 125_000 = 185_000).
    // Remote peer finished after 120s; subsequent MCP history and status reads must pull and see it.
    clock.advance_ms(125_000);

    let hist = unwrap_read_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_remote_hist.to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("remote session history"),
    );
    let items = hist["items"].as_array().expect("history items array");
    assert!(
        items.iter().any(|item| {
            item["role"] == "assistant"
                && item
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.contains("remote history reply after 120s"))
        }),
        "McpGetSessionHistory must pull and observe remote assistant completion after >120s"
    );

    let st = unwrap_read_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![sid_remote_hist.to_string()],
                },
            )
            .await
            .expect("remote session status"),
    );
    assert_eq!(
        st["items"][0]["value"]["execution"]["executionState"],
        "idle"
    );

    let calls = sink.recorded_calls();
    assert!(
        calls
            .iter()
            .all(|c| c.timeout_ms > 0 && c.timeout_ms <= 8_000 && c.retain_ms == 120_000),
        "all remote sync calls must use bounded timeout and 120s retain: {calls:?}"
    );
    assert!(calls.iter().any(|c| {
        c.doc_id == format!("session-{sid_remote_hist}") && c.called_at_mono_ms == 185_000
    }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_session_sync_validates_auth_and_preserves_local_offline_and_roost() {
    let backend = build_test_backend(BTreeSet::from([(
        "sess-offline-remote".to_string(),
        "u_alice".to_string(),
    )]));
    let inbox = Arc::new(RemoteOpInbox::default());
    let (runtime, hub, clock) = build_remote_sync_runtime(
        "m_caller",
        1_760_000_000_000,
        Arc::clone(&inbox),
        Some(Arc::clone(&backend)),
    );
    let sink = Arc::new(RemoteSyncMockSink::new(
        Arc::clone(&clock),
        Arc::clone(&hub),
    ));
    runtime.set_data_plane_push_sink(sink.clone());

    let ws_cloud = WorkspaceId("ws_cloud_auth".to_string());
    let ws_local = WorkspaceId("local".to_string());
    let ws_lw = WorkspaceId("lw_local_only".to_string());

    seed_session_meta_entry(&hub, &ws_cloud, "sess-caller", "m_caller", "u_alice", None);
    seed_session_meta_entry(&hub, &ws_cloud, "sess-local-m", "m_caller", "u_alice", None);
    seed_session_meta_entry(
        &hub,
        &ws_cloud,
        "sess-bob-remote",
        "m_remote",
        "u_bob",
        None,
    );
    seed_session_meta_entry(
        &hub,
        &ws_cloud,
        "sess-roost-remote",
        "m_remote",
        "u_alice",
        Some("roost"),
    );
    seed_pending_user_turn(&hub, &ws_cloud, "sess-local-m", "t-loc", "u_alice");

    seed_session_meta_entry(
        &hub,
        &ws_local,
        "sess-ws-local",
        "m_remote",
        "u_alice",
        None,
    );
    seed_session_meta_entry(&hub, &ws_lw, "sess-ws-lw", "m_remote", "u_alice", None);

    let alice_cloud = VerifiedPrincipal::AgentSession {
        workspace_id: ws_cloud.clone(),
        session_id: SessionId("sess-caller".to_string()),
        machine_id: MachineId("m_caller".to_string()),
        account_id: Some(UserId("u_alice".to_string())),
    };

    // Denied remote session must fail authorization BEFORE any remote read sync fires.
    let denied = runtime
        .query_async(
            &alice_cloud,
            AppQuery::McpGetSessionHistory {
                workspace_id: ws_cloud.clone(),
                params: McpSessionHistoryQuery {
                    session_id: Some("sess-bob-remote".to_string()),
                    ..Default::default()
                },
            },
        )
        .await
        .expect("denied outcome");
    assert!(matches!(
        denied,
        AppResponse::McpSessionRead(McpSessionReadOutcome::Error { .. })
    ));

    // Local machine, roost backend, and local/lw_ workspaces must never trigger remote pull.
    drop(
        runtime
            .query_async(
                &alice_cloud,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws_cloud.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some("sess-local-m".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("local machine history"),
    );
    drop(
        runtime
            .query_async(
                &alice_cloud,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws_cloud.clone(),
                    session_ids: vec!["sess-local-m".to_string(), "sess-roost-remote".to_string()],
                },
            )
            .await
            .expect("local and roost statuses"),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_alice".to_string())),
    };
    drop(
        runtime
            .query_async(
                &host_caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws_local,
                    session_ids: vec!["sess-ws-local".to_string()],
                },
            )
            .await
            .expect("local workspace status"),
    );
    drop(
        runtime
            .query_async(
                &host_caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws_lw,
                    session_ids: vec!["sess-ws-lw".to_string()],
                },
            )
            .await
            .expect("lw workspace status"),
    );

    assert!(
        sink.recorded_calls().is_empty(),
        "unauthorized, same-machine, roost, and local/lw workspaces must make 0 remote sync calls"
    );

    // Offline runtime (no push sink attached) reads existing local replica without failing.
    let offline_inbox = Arc::new(RemoteOpInbox::default());
    let (offline_rt, offline_hub, _offline_clock) =
        build_remote_sync_runtime("m_caller", 1_760_000_000_000, offline_inbox, Some(backend));
    seed_session_meta_entry(
        &offline_hub,
        &ws_cloud,
        "sess-caller",
        "m_caller",
        "u_alice",
        None,
    );
    seed_session_meta_entry(
        &offline_hub,
        &ws_cloud,
        "sess-offline-remote",
        "m_remote",
        "u_alice",
        None,
    );
    seed_pending_user_turn(
        &offline_hub,
        &ws_cloud,
        "sess-offline-remote",
        "t-off-1",
        "u_alice",
    );

    let offline_hist = unwrap_read_json(
        offline_rt
            .query_async(
                &alice_cloud,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws_cloud,
                    params: McpSessionHistoryQuery {
                        session_id: Some("sess-offline-remote".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("offline history"),
    );
    assert_eq!(offline_hist["items"].as_array().expect("items").len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_roost_session_history_syncs_on_demand_and_skips_local_workspace() {
    struct RoostOnDemandSink {
        hub: Arc<LoroEngineHub>,
        synced_roost_sessions: Mutex<Vec<(String, String, u64)>>,
        remote_frame_to_deliver: Mutex<Option<Vec<u8>>>,
    }

    impl DataPlanePushSink for RoostOnDemandSink {
        fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(&self, _ws: &str, _sid: &str, _status: Option<Value>) {}
        fn sync_room_for_read_blocking(
            &self,
            workspace_id: &str,
            room: DataPlaneRoom,
            _timeout_ms: u64,
            retain_ms: u64,
        ) -> PortResult<()> {
            if let DataPlaneRoom::RoostStream { session_id } = room {
                self.synced_roost_sessions.lock().expect("synced").push((
                    workspace_id.to_string(),
                    session_id.clone(),
                    retain_ms,
                ));
                if let Some(frame) = self.remote_frame_to_deliver.lock().expect("frame").take() {
                    let ws = WorkspaceId(workspace_id.to_string());
                    self.hub.roost_import_remote_frames(
                        lody_ports::RoostSyncScope::Plaintext(&ws),
                        &session_id,
                        &[frame],
                    )?;
                }
            }
            Ok(())
        }
    }

    let ws_cloud = WorkspaceId("ws_roost_read_1".to_string());
    let ws_local = WorkspaceId("local".to_string());

    // Build peer frame on isolated hub via official Roost write -> export.
    let peer_hub = LoroEngineHub::in_memory(MachineId("m_peer".to_string()));
    peer_hub
        .roost_append_raw_entry(
            &ws_cloud,
            "sess-roost-remote-1",
            &json!({
                "id": "turn-roost-remote-1",
                "role": "user",
                "userId": "u_alice",
                "status": "handled",
                "read": true,
                "timestamp": "2026-12-13T01:00:00.000Z",
                "inputConfig": {
                    "prompt": "question synced from roost cloud",
                    "content": [{ "type": "text", "text": "question synced from roost cloud" }],
                },
                "items": [{ "type": "text", "text": "question synced from roost cloud" }],
                "fileDiff": [],
            }),
        )
        .unwrap();
    let exported = peer_hub
        .roost_export_local_frames(
            lody_ports::RoostSyncScope::Plaintext(&ws_cloud),
            "sess-roost-remote-1",
            0,
            256 * 1024,
        )
        .unwrap();
    assert_eq!(exported.frames.len(), 1);

    let backend = build_test_backend(BTreeSet::from([(
        "sess-roost-remote-1".to_string(),
        "u_alice".to_string(),
    )]));
    let inbox = Arc::new(RemoteOpInbox::default());
    let (runtime, hub, _clock) =
        build_remote_sync_runtime("m_caller", 1_760_000_000_000, inbox, Some(backend));
    let sink = Arc::new(RoostOnDemandSink {
        hub: Arc::clone(&hub),
        synced_roost_sessions: Mutex::new(Vec::new()),
        remote_frame_to_deliver: Mutex::new(Some(exported.frames[0].clone())),
    });
    runtime.set_data_plane_push_sink(Arc::clone(&sink) as Arc<dyn DataPlanePushSink>);

    seed_session_meta_entry(
        &hub,
        &ws_cloud,
        "sess-caller-r",
        "m_caller",
        "u_alice",
        Some("roost"),
    );
    seed_session_meta_entry(
        &hub,
        &ws_cloud,
        "sess-roost-remote-1",
        "m_peer",
        "u_alice",
        Some("roost"),
    );
    seed_session_meta_entry(
        &hub,
        &ws_local,
        "sess-roost-local-1",
        "m_caller",
        "u_alice",
        Some("roost"),
    );
    hub.roost_append_raw_entry(
        &ws_local,
        "sess-roost-local-1",
        &json!({
            "id": "turn-roost-local-1",
            "role": "user",
            "userId": "u_alice",
            "status": "handled",
            "read": true,
            "timestamp": "2026-12-13T01:05:00.000Z",
            "inputConfig": {
                "prompt": "local roost question",
                "content": [{ "type": "text", "text": "local roost question" }],
            },
            "items": [{ "type": "text", "text": "local roost question" }],
            "fileDiff": [],
        }),
    )
    .unwrap();

    let caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws_cloud.clone(),
        session_id: SessionId("sess-caller-r".to_string()),
        machine_id: MachineId("m_caller".to_string()),
        account_id: Some(UserId("u_alice".to_string())),
    };
    let hist = unwrap_read_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws_cloud.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some("sess-roost-remote-1".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("cloud roost history"),
    );
    assert_eq!(hist["sessionId"], json!("sess-roost-remote-1"));
    let items = hist["items"].as_array().expect("items");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], json!("turn-roost-remote-1"));
    assert_eq!(items[0]["role"], json!("user"));
    assert_eq!(items[0]["timestamp"], json!("2026-12-13T01:00:00.000Z"));
    assert_eq!(items[0]["text"], json!("question synced from roost cloud"));
    assert_eq!(
        sink.synced_roost_sessions
            .lock()
            .expect("synced")
            .as_slice(),
        &[(
            ws_cloud.0.clone(),
            "sess-roost-remote-1".to_string(),
            300_000
        )]
    );

    // Local workspace Roost read must NOT invoke remote push sink.
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_alice".to_string())),
    };
    let local_hist = unwrap_read_json(
        runtime
            .query_async(
                &host_caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws_local,
                    params: McpSessionHistoryQuery {
                        session_id: Some("sess-roost-local-1".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("local roost history"),
    );
    assert_eq!(local_hist["sessionId"], json!("sess-roost-local-1"));
    let local_items = local_hist["items"].as_array().expect("local items");
    assert_eq!(local_items.len(), 1);
    assert_eq!(local_items[0]["id"], json!("turn-roost-local-1"));
    assert_eq!(local_items[0]["role"], json!("user"));
    assert_eq!(local_items[0]["text"], json!("local roost question"));
    assert_eq!(
        sink.synced_roost_sessions.lock().expect("synced").len(),
        1,
        "local workspace roost reads must not issue remote catchup calls"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn human_cli_send_chat_lands_in_local_roost_history_and_persists_model_override() {
    // Regression: an MCP-created Roost session owned by *this* machine must accept a human
    // CLI `session chat` turn through the shared data plane (not the legacy SQLite inbox), so
    // `session history` observes it and the `--model`/`--mode` overrides are persisted.
    let uid = "u_tonbo";
    let sid = "sess-roost-human-chat";
    let ws = WorkspaceId("ws_roost_human_chat".to_string());
    let inbox = Arc::new(RemoteOpInbox::default());
    let (runtime, hub, _clock) =
        build_remote_sync_runtime("m_tonbo", 1_760_000_000_000, Arc::clone(&inbox), None);

    seed_session_meta_entry(&hub, &ws, sid, "m_tonbo", uid, Some("roost"));

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId(uid.to_string())),
    };
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                turn_id: TurnId("turn-roost-human-1".to_string()),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "hello from human cli".to_string(),
                mode_id: Some("fast".to_string()),
                model_id: Some("gpt-test".to_string()),
            },
        )
        .await
        .expect("human SendChat accepted");

    let hist = unwrap_read_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid.to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("history"),
    );
    let items = hist["items"].as_array().expect("history items array");
    let user_turn = items
        .iter()
        .find(|item| item["role"] == "user" && item["id"] == "turn-roost-human-1")
        .expect("human user turn present in roost history");
    let text = user_turn
        .get("text")
        .and_then(Value::as_str)
        .or_else(|| user_turn.pointer("/items/0/text").and_then(Value::as_str))
        .unwrap_or("");
    assert!(
        text.contains("hello from human cli"),
        "human CLI prompt must appear in roost history, got {user_turn}"
    );

    let raw = hub
        .roost_read_raw_entries(&ws, sid)
        .expect("roost raw entries");
    let entry = raw
        .iter()
        .find(|e| e["id"] == "turn-roost-human-1")
        .expect("raw human user entry");
    assert_eq!(entry["inputConfig"]["modelId"], "gpt-test");
    assert_eq!(entry["inputConfig"]["modeId"], "fast");
}
