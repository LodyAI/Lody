use super::*;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService as _, McpExecutionContextFilter,
    McpPullRequestFilter, McpSessionArchiveScope, McpSessionCancelOutcome, McpSessionHistoryQuery,
    McpSessionListQuery, McpSessionReadOutcome,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec,
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    ControlPlanePort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LocalProjectId,
    LocalProjectRecord, LoroSessionDocMutation, MachineAccessCheck, MachineAccessDecision,
    MachineId, PermissionDecision, PortResult, ProfileId, ProjectStorePort, SequentialIdGenerator,
    SteerVerdict, StorageLeaseMode, StreamsSyncToken, TurnId, UserId, VirtualClock,
    WellKnownDiscoveryDocument,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

struct LocalTestArtifacts(ManagedArtifactSource);
impl ArtifactRegistryPort for LocalTestArtifacts {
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

            source_version: None,
        })
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct LocalNoopProjects;
impl ProjectStorePort for LocalNoopProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_mcp".to_string()),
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

struct WatchSignal {
    tx: watch::Sender<u64>,
}

impl Default for WatchSignal {
    fn default() -> Self {
        Self {
            tx: watch::channel(0).0,
        }
    }
}

impl WatchSignal {
    fn signal(&self) {
        self.tx.send_modify(|n| *n += 1);
    }

    fn subscribe_next(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut rx = self.tx.subscribe();
        let target = *rx.borrow() + 1;
        async move {
            while *rx.borrow() < target {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }
}

#[derive(Default)]
struct LiveAcpState {
    launch_count: AtomicUsize,
    prompts_sent: Mutex<Vec<String>>,
    subagent_cancels: Mutex<Vec<String>>,
    sinks: Mutex<Vec<Arc<dyn AcpEventSink>>>,
    prompt_notify: WatchSignal,
}

struct LiveTestAcpSession {
    state: Arc<LiveAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for LiveTestAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp_mcp_read_live"
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts_sent
            .lock()
            .expect("prompts_sent lock")
            .push(prompt.to_string());
        self.state.prompt_notify.signal();
        Ok(())
    }

    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }

    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });
        Ok(())
    }

    fn cancel_subagent(&self, task_id: &str) -> PortResult<()> {
        self.state
            .subagent_cancels
            .lock()
            .expect("subagent_cancels lock")
            .push(task_id.to_string());
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct LiveTestAcpLauncher {
    state: Arc<LiveAcpState>,
}

impl AcpLauncherPort for LiveTestAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        2
    }

    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state.launch_count.fetch_add(1, Ordering::SeqCst);
        self.state
            .sinks
            .lock()
            .expect("sinks lock")
            .push(Arc::clone(&sink));
        Ok(Box::new(LiveTestAcpSession {
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

fn build_hub_runtime(
    machine_id: &str,
    now_ms: u64,
    acp_state: Arc<LiveAcpState>,
) -> (DaemonRuntime, Arc<LoroEngineHub>, Arc<VirtualClock>) {
    build_hub_runtime_with_backend(machine_id, now_ms, acp_state, None)
}

fn build_hub_runtime_with_backend(
    machine_id: &str,
    now_ms: u64,
    acp_state: Arc<LiveAcpState>,
    backend: Option<Arc<dyn BackendPort>>,
) -> (DaemonRuntime, Arc<LoroEngineHub>, Arc<VirtualClock>) {
    let mid = MachineId(machine_id.to_string());
    let clock = Arc::new(VirtualClock::new(now_ms));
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
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(LocalNoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LocalTestArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(LiveTestAcpLauncher { state: acp_state }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend,
            clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, hub, clock)
}

#[allow(clippy::too_many_arguments)]
fn seed_loro_user_turn(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    uid: &str,
    text: &str,
    ts: &str,
    completed: bool,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id: String::new(),
            continuation_turn_id: turn_id.to_string(),
            user_id: Some(uid.to_string()),
            text: text.to_string(),
            timestamp: ts.to_string(),
        },
    )
    .expect("append user entry to loro doc");
    if completed {
        hub.mutate_loro_session_doc(
            ws,
            sid,
            false,
            &LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: turn_id.to_string(),
                status: "completed".to_string(),
                mark_read: true,
            },
        )
        .expect("complete user turn");
    }
}

fn seed_loro_assistant_turn(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    assistant_id: &str,
    user_turn_id: &str,
    text: &str,
    ts: &str,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: assistant_id.to_string(),
            user_turn_id: user_turn_id.to_string(),
            timestamp: ts.to_string(),
            started_at: 1_760_000_000_000,
            model_info: None,
        },
    )
    .expect("ensure assistant turn");
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: assistant_id.to_string(),
            text: text.to_string(),
        },
    )
    .expect("append assistant text");
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: assistant_id.to_string(),
            ended_at: 1_760_000_001_000,
            error_text: None,
        },
    )
    .expect("finish assistant turn");
}

fn seed_loro_mq_draft(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    uid: &str,
    prompt_text: &str,
) {
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    let doc = loro::LoroDoc::new();
    let draft = doc
        .get_movable_list("mq")
        .push_container(loro::LoroMap::new())
        .expect("queue row");
    draft.insert("userTurnId", turn_id).expect("turn id");
    draft.insert("userId", uid).expect("author");
    draft.insert("task", prompt_text).expect("prompt");
    doc.commit();
    hub.import_room_delta(
        ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).expect("snapshot")),
        },
    )
    .expect("seed session queue");
}

fn seed_machine_agent_config(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    machine_id: &str,
    cfg_id: &str,
) {
    let cfg_val = json!({
        "id": cfg_id,
        "machineId": machine_id,
        "name": "Builtin Agent",
        "cliType": "builtin",
        "agentType": "ok",
        "env": {}
    });
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
        },
        &[(&["agentConfig", cfg_id], &cfg_val)],
    )
    .expect("seed machine agentConfig");
}

fn seed_meta_map(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str, pairs: Vec<(&str, Value)>) {
    let room_key = format!("session-{sid}");
    let alive = json!(true);
    hub.flock_put_batch(ws, &DataPlaneRoom::Meta, &[(&["e", &room_key], &alive)])
        .expect("mark session alive in Meta Flock");
    let mut fields = BTreeMap::new();
    for (k, v) in pairs {
        fields.insert(k.to_string(), v);
    }
    hub.update_loro_session_meta_fields(ws, sid, &fields)
        .expect("update loro session meta fields");
}

fn unwrap_mcp_json(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload }) => payload,
        other => panic!("expected McpSessionRead Json outcome, got {other:?}"),
    }
}

fn unwrap_mcp_text(resp: AppResponse) -> String {
    match resp {
        AppResponse::McpSessionRead(McpSessionReadOutcome::Text { text }) => text,
        other => panic!("expected McpSessionRead Text outcome, got {other:?}"),
    }
}

fn unwrap_mcp_err(resp: AppResponse) -> (String, String) {
    match resp {
        AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error }) => {
            (error.code, error.message)
        }
        other => panic!("expected McpSessionRead Error outcome, got {other:?}"),
    }
}

fn agent_caller(ws: &WorkspaceId, sid: &str, mid: &str, uid: &str) -> VerifiedPrincipal {
    VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId(sid.to_string()),
        machine_id: MachineId(mid.to_string()),
        account_id: Some(UserId(uid.to_string())),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_read_empty_workspace_and_live_loro_runner_turn_lifecycle() {
    let mid = "m_mcp_live";
    let uid = "u_owner";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime(mid, 1_760_000_000_000, Arc::clone(&acp_state));
    let ws = WorkspaceId("ws_live_mcp".to_string());
    let sid = "sess-live-loro-1";
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(42),
        account_id: Some(UserId(uid.to_string())),
    };

    // 1. Empty workspace must return items=[] and SESSION_NOT_FOUND cleanly.
    let empty_list = unwrap_mcp_json(
        runtime
            .query_async(
                &host_caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery::default(),
                },
            )
            .await
            .expect("empty list query"),
    );
    assert_eq!(empty_list["items"].as_array().expect("items").len(), 0);
    assert!(empty_list.get("nextCursor").is_none());

    let missing_statuses = unwrap_mcp_json(
        runtime
            .query_async(
                &host_caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec!["does-not-exist".to_string()],
                },
            )
            .await
            .expect("missing status query"),
    );
    assert_eq!(missing_statuses["items"][0]["ok"], false);
    assert_eq!(
        missing_statuses["items"][0]["error"]["code"],
        "SESSION_NOT_FOUND"
    );

    // 2. Seed a Loro session with an additional mq item + pending turn and trigger runner execution.
    seed_machine_agent_config(&hub, &ws, mid, "cfg-builtin");
    seed_loro_mq_draft(&hub, &ws, sid, "q_follow_1", uid, "queued follow-up");
    seed_loro_user_turn(
        &hub,
        &ws,
        sid,
        "u_live_1",
        uid,
        "investigate daemon read bug",
        "2026-12-12T10:00:00.000Z",
        false,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid,
        vec![
            ("title", json!("Live Loro Debug Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("createdAt", json!("2026-12-12T09:59:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T10:00:00.000Z")),
            ("latestUserMsgId", json!("u_live_1")),
        ],
    );

    let prompt_entered = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), prompt_entered)
        .await
        .expect("LoroSessionRunner must enter send_prompt");

    // Emit live streaming assistant output while the turn is still running.
    let sink = {
        let guard = acp_state.sinks.lock().expect("sinks lock");
        Arc::clone(&guard[0])
    };
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "inspecting runtime runner".to_string(),
    });
    // Wait deterministically for the LoroDoc mutation from EnsureAssistantTurn/AppendAssistantText.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(Some(snap)) = hub.read_session_doc_snapshot_fields(&ws, sid)
                && snap.history.iter().any(|entry| {
                    entry.get("role").and_then(Value::as_str) == Some("assistant")
                        && entry
                            .get("items")
                            .and_then(Value::as_array)
                            .is_some_and(|items| {
                                items.iter().any(|it| {
                                    it.get("text")
                                        .and_then(Value::as_str)
                                        .is_some_and(|t| t.contains("inspecting runtime runner"))
                                })
                            })
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("streaming assistant output must land in LoroDoc");

    let caller = agent_caller(&ws, sid, mid, uid);

    // 3. While running: session_list finds it as busy/live; idle filter excludes it.
    let live_list = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        execution_state: Some("busy".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("live list busy"),
    );
    assert_eq!(live_list["items"].as_array().unwrap().len(), 1);
    assert_eq!(live_list["items"][0]["id"], sid);
    assert_eq!(live_list["items"][0]["executionState"], "busy");
    assert_eq!(live_list["items"][0]["live"]["working"], true);
    assert_eq!(live_list["items"][0]["live"]["status"], "running");

    let idle_filtered = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        execution_state: Some("idle".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("live list idle"),
    );
    assert_eq!(idle_filtered["items"].as_array().unwrap().len(), 0);

    // 4. While running: session_status_many reports busy/running + activeTurnId + queuedTurnCount.
    let live_status = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![sid.to_string()],
                },
            )
            .await
            .expect("live status many"),
    );
    let item = &live_status["items"][0];
    assert_eq!(item["ok"], true);
    assert_eq!(item["value"]["summary"]["live"]["working"], true);
    assert_eq!(item["value"]["execution"]["executionState"], "busy");
    assert_eq!(item["value"]["execution"]["phase"], "running");
    assert_eq!(item["value"]["execution"]["liveStatus"], "running");
    assert_eq!(item["value"]["execution"]["liveSource"], "rpc");
    assert_eq!(item["value"]["execution"]["queuedTurnCount"], 1);
    assert_eq!(item["value"]["execution"]["activity"]["queuedInputs"], 1);
    assert!(
        item["value"]["execution"]["activeTurnId"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "activeTurnId must be populated while running"
    );

    // 5. While running: session_history ("current") sees BOTH current user input AND live assistant output.
    let live_history = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some("current".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("live history query"),
    );
    assert_eq!(live_history["sessionId"], sid);
    let turns = live_history["items"].as_array().expect("items array");
    assert!(
        turns.iter().any(|t| {
            t["role"] == "user"
                && t["text"]
                    .as_str()
                    .is_some_and(|s| s.contains("investigate daemon read bug"))
        }),
        "live history must contain current user input: {turns:?}"
    );
    assert!(
        turns.iter().any(|t| {
            t["role"] == "assistant"
                && t["text"]
                    .as_str()
                    .is_some_and(|s| s.contains("inspecting runtime runner"))
        }),
        "live history must contain in-progress assistant reply: {turns:?}"
    );

    // 6. The runner promotes the queued draft after the first prompt. Only
    // finishing both prompts gives the session a stable idle state.
    let follow_up = acp_state.prompt_notify.subscribe_next();
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        follow_up.await;
        assert_eq!(
            acp_state.prompts_sent.lock().expect("prompts").as_slice(),
            ["investigate daemon read bug", "queued follow-up"]
        );
        let follow_up_sink = acp_state
            .sinks
            .lock()
            .expect("sinks")
            .last()
            .expect("follow-up ACP session")
            .clone();
        follow_up_sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "answered follow-up".to_string(),
        });
        follow_up_sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
        loop {
            let s = unwrap_mcp_json(
                runtime
                    .query_async(
                        &caller,
                        AppQuery::McpGetSessionStatuses {
                            workspace_id: ws.clone(),
                            session_ids: vec![sid.to_string()],
                        },
                    )
                    .await
                    .expect("poll status"),
            );
            let execution = &s["items"][0]["value"]["execution"];
            if execution["executionState"] == "idle" {
                assert_eq!(execution["queuedTurnCount"], 0);
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("session must run its queued follow-up and return to idle after PromptFinished");

    let compact = unwrap_mcp_text(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws,
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid.to_string()),
                        format: Some("compact".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("compact history query"),
    );
    assert!(compact.contains("investigate daemon read bug"));
    assert!(compact.contains("inspecting runtime runner"));
    assert!(compact.contains("queued follow-up"));
    assert!(compact.contains("answered follow-up"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_read_roost_and_loro_filters_pagination_truncation_and_failures() {
    let mid = "m_mcp_filter";
    let uid = "u_alice";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime(mid, 1_760_000_050_000, acp_state);
    let ws = WorkspaceId("ws_filters".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(7),
        account_id: Some(UserId(uid.to_string())),
    };

    // Session A: Roost-backed with rich metadata, operation completion, verbose tool call, and failure notice.
    let sid_roost = "11111111-1111-4111-8111-111111111111";
    seed_meta_map(
        &hub,
        &ws,
        sid_roost,
        vec![
            ("title", json!("PR Fix & Audit")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("agentConfigId", json!("cfg-claude")),
            ("agentRoleId", json!("role-reviewer")),
            ("parentSessionId", json!("parent-session-0")),
            ("openedBySessionId", json!("opener-session-0")),
            ("historyBackend", json!("roost")),
            ("branchName", json!("fix/daemon-mcp")),
            (
                "project",
                json!({ "kind": "github", "repo": "lodyai/lody" }),
            ),
            (
                "linkedPullRequests",
                json!([{ "url": "https://github.com/lodyai/lody/pull/42", "status": "open" }]),
            ),
            ("createdAt", json!("2026-12-10T01:00:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T12:00:00.000Z")),
        ],
    );
    for entry in [
        json!({
            "id": "u_r_1",
            "role": "user",
            "userId": uid,
            "status": "completed",
            "timestamp": "2026-12-12T11:50:00.000Z",
            "inputConfig": { "prompt": "check pull request 42" }
        }),
        json!({
            "id": "a_r_1",
            "role": "assistant",
            "userTurnId": "u_r_1",
            "status": "completed",
            "timestamp": "2026-12-12T11:51:00.000Z",
            "items": [
                {
                    "type": "tool_call",
                    "toolName": "grep_search",
                    "status": "completed",
                    "rawInput": { "pattern": "mcp_http" },
                    "rawOutput": "matched 1 line"
                },
                {
                    "type": "operation_completion",
                    "operationId": "op_sub_1",
                    "operationKind": "wait",
                    "completion": {
                        "type": "completed",
                        "items": [{ "status": "succeeded", "target": { "sessionId": "sub_1" } }]
                    }
                },
                { "type": "text", "text": "All routes checked." }
            ]
        }),
        json!({
            "id": "sys_op_1",
            "role": "system",
            "timestamp": "2026-12-12T11:51:30.000Z",
            "items": [{
                "type": "operation_completion",
                "operationId": "op_sub_1",
                "operationKind": "wait",
                "completion": {
                    "type": "completed",
                    "items": [{ "status": "succeeded", "target": { "sessionId": "sub_1" } }]
                }
            }]
        }),
        json!({
            "id":"checkout-failure","role":"user","userId":uid,"status":"failed",
            "timestamp":"2026-12-12T11:58:00.000Z","items":[{"type":"text","text":"first checkout"}]
        }),
        json!({
            "id":"checkout-notice","role":"system","timestamp":"2026-12-12T11:58:01.000Z",
            "items":[{"type":"system_notice","name":"chat_failed","meta":{
                "reason":"workdir_resolution_failed","message":"GitHub access denied. private-test-sentinel"
            }}]
        }),
        json!({
            "id": "u_r_2",
            "role": "user",
            "userId": uid,
            "status": "failed",
            "timestamp": "2026-12-12T11:59:00.000Z",
            "items": [{ "type": "text", "text": "apply patch now" }]
        }),
        json!({
            "id": "a_r_2",
            "role": "assistant",
            "userTurnId": "u_r_2",
            "status": "error",
            "timestamp": "2026-12-12T12:00:00.000Z",
            "error": "rate limit exceeded (429)"
        }),
        json!({
            "id": "n_r_2",
            "role": "system",
            "timestamp": "2026-12-12T12:00:01.000Z",
            "items": [{
                "type": "system_notice",
                "name": "chat_failed",
                "meta": {
                    "reason": "usage_limit",
                    "message": "rate limit exceeded (429)",
                    "resetAt": "2026-12-12T13:00:00.000Z"
                }
            }]
        }),
    ] {
        hub.roost_append_raw_entry(&ws, sid_roost, &entry)
            .expect("append roost entry");
    }

    // Session B: Loro-backed session with 6 turns for pagination + truncation + turnId/offset.
    let sid_loro = "22222222-2222-4222-8222-222222222222";
    seed_meta_map(
        &hub,
        &ws,
        sid_loro,
        vec![
            ("title", json!("Multi-turn Loro History")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("agentConfigId", json!("cfg-codex")),
            ("createdAt", json!("2026-12-11T00:00:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T11:00:00.000Z")),
        ],
    );
    let long_body = "abcdefghij".repeat(60); // 600 chars
    for i in 1..=6 {
        let tid = format!("t_{i}");
        let ts = format!("2026-12-12T10:0{i}:00.000Z");
        if i % 2 == 1 {
            seed_loro_user_turn(
                &hub,
                &ws,
                sid_loro,
                &tid,
                uid,
                &format!("turn-{i}-body"),
                &ts,
                true,
            );
        } else {
            let text = if i == 6 {
                format!("FINAL_HEAD_{long_body}_FINAL_TAIL")
            } else {
                format!("turn-{i}-body")
            };
            seed_loro_assistant_turn(
                &hub,
                &ws,
                sid_loro,
                &tid,
                &format!("t_{}", i - 1),
                &text,
                &ts,
            );
        }
    }

    // Session C: Archived session.
    let sid_archived = "33333333-3333-4333-8333-333333333333";
    seed_meta_map(
        &hub,
        &ws,
        sid_archived,
        vec![
            ("title", json!("Archived Audit")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("isArchived", json!(true)),
            ("createdAt", json!("2026-12-09T00:00:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T10:00:00.000Z")),
        ],
    );

    // List filters & keyset pagination
    let page1 = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        limit: Some(1),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("list page1"),
    );
    assert_eq!(page1["items"].as_array().unwrap().len(), 1);
    assert_eq!(page1["items"][0]["id"], sid_roost);
    let cursor = page1["nextCursor"]
        .as_str()
        .expect("nextCursor")
        .to_string();

    let page2 = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        limit: Some(1),
                        cursor: Some(cursor),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("list page2"),
    );
    assert_eq!(page2["items"].as_array().unwrap().len(), 1);
    assert_eq!(page2["items"][0]["id"], sid_loro);
    assert!(page2.get("nextCursor").is_none());

    // Archive scopes
    let archived_only = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        archive: Some(McpSessionArchiveScope::Archived),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("archived scope"),
    );
    assert_eq!(archived_only["items"].as_array().unwrap().len(), 1);
    assert_eq!(archived_only["items"][0]["id"], sid_archived);

    // Rich filters match Session A only
    let pr_filtered = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        query: Some("audit".to_string()),
                        created_by: Some("me".to_string()),
                        parent: Some("parent-session-0".to_string()),
                        agent_role_id: Some("role-reviewer".to_string()),
                        execution_context: Some(McpExecutionContextFilter::Github {
                            repo: "lodyai/lody".to_string(),
                        }),
                        pull_request: Some(McpPullRequestFilter {
                            number: Some(42),
                            state: Some("open".to_string()),
                            ..Default::default()
                        }),
                        updated_after: Some("2026-12-12T11:30:00.000Z".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("rich filters"),
    );
    assert_eq!(pr_filtered["items"].as_array().unwrap().len(), 1);
    assert_eq!(pr_filtered["items"][0]["id"], sid_roost);

    // Invalid cursor yields CURSOR_INVALID
    let (code, _) = unwrap_mcp_err(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessions {
                    workspace_id: ws.clone(),
                    params: McpSessionListQuery {
                        cursor: Some("not-valid-base64!".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("invalid list cursor"),
    );
    assert_eq!(code, "CURSOR_INVALID");

    // Status many surfaces Roost lastTurnFailure, observation, and actions
    let statuses = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![sid_roost.to_string()],
                },
            )
            .await
            .expect("roost statuses"),
    );
    let s0 = &statuses["items"][0]["value"];
    assert_eq!(s0["execution"]["executionState"], "idle");
    assert_eq!(s0["lastTurnFailure"]["reason"], "usage_limit");
    assert_eq!(s0["actions"]["chat"], "allowed");

    // Roost history includes inputConfig.prompt, assistant final text, and system operation_completion
    let roost_hist = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_roost.to_string()),
                        verbose: Some(true),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("roost verbose history"),
    );
    assert_eq!(roost_hist["items"][0]["text"], "check pull request 42");
    assert_eq!(roost_hist["items"][1]["text"], "All routes checked.");
    assert!(
        roost_hist["items"][2]["text"]
            .as_str()
            .is_some_and(|t| t.contains("operation_completion op_sub_1"))
    );

    let denied = roost_hist["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "checkout-failure")
        .unwrap();
    assert_eq!(denied["errorReason"], "permission_denied");
    assert!(
        denied["errorDetail"]
            .as_str()
            .unwrap()
            .contains("GitHub access denied")
    );
    assert!(!denied.to_string().contains("private-test-sentinel"));

    // Backward & forward pagination on Session B
    let h_page1 = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_loro.to_string()),
                        limit: Some(2),
                        direction: Some("backward".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("history backward p1"),
    );
    assert_eq!(h_page1["items"].as_array().unwrap().len(), 2);
    assert_eq!(h_page1["items"][0]["id"], "t_5");
    assert_eq!(h_page1["items"][1]["id"], "t_6");
    let h_cur = h_page1["nextCursor"].as_str().unwrap().to_string();

    let h_page2 = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_loro.to_string()),
                        limit: Some(2),
                        direction: Some("backward".to_string()),
                        cursor: Some(h_cur),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("history backward p2"),
    );
    assert_eq!(h_page2["items"][0]["id"], "t_3");
    assert_eq!(h_page2["items"][1]["id"], "t_4");

    // Role filter & maxChars truncation + turnId/offset inspect
    let capped = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_loro.to_string()),
                        role: Some("assistant".to_string()),
                        max_chars: Some(120),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("capped history"),
    );
    assert!(
        capped["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["role"] == "assistant")
    );
    assert!(
        capped["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["truncated"] == true)
    );

    let slice = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws,
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_loro.to_string()),
                        turn_id: Some("t_6".to_string()),
                        offset: Some(11),
                        max_chars: Some(150),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("turnId offset"),
    );
    assert_eq!(slice["item"]["id"], "t_6");
    assert_eq!(slice["item"]["offset"], 11);
    assert_eq!(slice["item"]["nextOffset"], 161);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_list_uses_local_ready_drafts_and_remote_published_queues() {
    let (runtime, hub, _clock) = build_hub_runtime(
        "machine",
        1_760_000_050_000,
        Arc::new(LiveAcpState::default()),
    );
    let ws = WorkspaceId("list-queue".into());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(7),
        account_id: Some(UserId("alice".into())),
    };
    for sid in ["queued", "done", "remote", "stale", "legacy"] {
        let local = !matches!(sid, "remote" | "stale");
        seed_meta_map(
            &hub,
            &ws,
            sid,
            vec![
                ("userId", json!("alice")),
                ("machineId", json!(if local { "machine" } else { "other" })),
                ("queuedCount", json!(u64::from(sid == "remote"))),
                (
                    "messageQueueUpdatedAt",
                    if sid == "legacy" {
                        json!(1_760_000_040_000u64)
                    } else {
                        Value::Null
                    },
                ),
                (
                    "historyBackend",
                    json!(if sid == "queued" || sid == "done" {
                        "roost"
                    } else {
                        "loro"
                    }),
                ),
                ("latestUserMsgId", json!("turn-1")),
                ("lastHandledUserMsgId", json!("turn-1")),
            ],
        );
    }
    seed_loro_mq_draft(&hub, &ws, "queued", "turn-2", "alice", "follow up");
    seed_loro_mq_draft(&hub, &ws, "legacy", "turn-l", "alice", "waiting");
    seed_loro_mq_draft(
        &hub,
        &ws,
        "stale",
        "turn-s",
        "alice",
        "obsolete cached draft",
    );
    for (state, expected) in [
        ("busy", vec!["legacy", "queued", "remote"]),
        ("idle", vec!["done", "stale"]),
    ] {
        let list = unwrap_mcp_json(
            runtime
                .query_async(
                    &caller,
                    AppQuery::McpListSessions {
                        workspace_id: ws.clone(),
                        params: McpSessionListQuery {
                            execution_state: Some(state.to_owned()),
                            ..Default::default()
                        },
                    },
                )
                .await
                .expect("filtered list"),
        );
        let mut ids = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(ids, expected);
    }
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_read_enforces_owner_machine_workspace_and_selector_boundaries() {
    let mid = "m_mcp_auth";
    let uid_alice = "u_alice";
    let uid_bob = "u_bob";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime(mid, 1_760_000_100_000, acp_state);
    let ws = WorkspaceId("ws_auth".to_string());

    let sid_caller = "aaaa0000-0000-4000-8000-000000000001";
    let sid_alice_same = "aaaa1111-0000-4000-8000-000000000002";
    let sid_bob_other_owner = "bbbb2222-0000-4000-8000-000000000003";
    let sid_alice_other_machine = "cccc3333-0000-4000-8000-000000000004";
    let sid_archived = "dddd4444-0000-4000-8000-000000000005";

    seed_meta_map(
        &hub,
        &ws,
        sid_caller,
        vec![
            ("title", json!("Caller Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("lastMessageAt", json!("2026-12-12T10:00:00.000Z")),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_alice_same,
        vec![
            ("title", json!("Alice Target")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("lastMessageAt", json!("2026-12-12T10:01:00.000Z")),
        ],
    );
    seed_loro_user_turn(
        &hub,
        &ws,
        sid_alice_same,
        "u_ok",
        uid_alice,
        "allowed secret",
        "2026-12-12T10:01:00.000Z",
        true,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_bob_other_owner,
        vec![
            ("title", json!("Bob Private")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_bob)),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "p_bob" }),
            ),
            ("lastMessageAt", json!("2026-12-12T10:02:00.000Z")),
        ],
    );
    seed_loro_user_turn(
        &hub,
        &ws,
        sid_bob_other_owner,
        "u_bob_secret",
        uid_bob,
        "TOP_SECRET_BOB",
        "2026-12-12T10:02:00.000Z",
        true,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_alice_other_machine,
        vec![
            ("title", json!("Remote Machine Session")),
            ("machineId", json!("m_other_box")),
            ("userId", json!(uid_alice)),
            ("lastMessageAt", json!("2026-12-12T10:03:00.000Z")),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_archived,
        vec![
            ("title", json!("Archived Candidate")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("isArchived", json!(true)),
            ("lastMessageAt", json!("2026-12-12T10:04:00.000Z")),
        ],
    );

    let caller = agent_caller(&ws, sid_caller, mid, uid_alice);

    // 1. Cross-owner history read denied without leaking content.
    let (denied_owner, _) = unwrap_mcp_err(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_bob_other_owner.to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("denied owner query"),
    );
    assert_eq!(denied_owner, "SESSION_HISTORY_DENIED");

    // 2. Cross-machine history read denied when no sharing control plane grants it.
    let (denied_machine, _) = unwrap_mcp_err(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_alice_other_machine.to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("denied machine query"),
    );
    assert_eq!(denied_machine, "SESSION_HISTORY_DENIED");

    // 3. Cross-workspace AgentSession principal rejected.
    let foreign_caller = agent_caller(
        &WorkspaceId("ws_foreign".to_string()),
        sid_caller,
        mid,
        uid_alice,
    );
    let err = runtime
        .query_async(
            &foreign_caller,
            AppQuery::McpListSessions {
                workspace_id: ws.clone(),
                params: McpSessionListQuery::default(),
            },
        )
        .await
        .expect_err("foreign workspace caller must fail");
    assert_eq!(err.kind, lody_ports::PortErrorKind::Forbidden);

    // 4. Cross-workspace lody:// URI rejected, same-workspace URI + title resolution succeed.
    let (cross_uri_code, _) = unwrap_mcp_err(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(format!(
                            "lody://session/{sid_alice_same}?workspace=ws_foreign"
                        )),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("cross workspace URI query"),
    );
    assert_eq!(cross_uri_code, "INVALID_INPUT");

    let same_uri = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(format!(
                            "lody://session/{sid_alice_same}?workspace={}",
                            ws.0
                        )),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("same workspace URI query"),
    );
    assert_eq!(same_uri["sessionId"], sid_alice_same);

    let by_short_id = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some("aaaa1111".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("resolve by unique shortId/prefix"),
    );
    assert_eq!(by_short_id["sessionId"], sid_alice_same);
    assert_eq!(by_short_id["items"][0]["text"], "allowed secret");

    // 5. Ambiguous hex prefix ("aaaa") yields SESSION_ID_AMBIGUOUS.
    let (ambig_code, _) = unwrap_mcp_err(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some("aaaa".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("ambiguous hex prefix"),
    );
    assert_eq!(ambig_code, "SESSION_ID_AMBIGUOUS");

    // 6. Missing selector yields SESSION_NOT_FOUND without surfacing archived sessions.
    let (nf_code, nf_msg) = unwrap_mcp_err(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws,
                    params: McpSessionHistoryQuery {
                        session_id: Some("nonexistent-target".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("not found"),
    );
    assert_eq!(nf_code, "SESSION_NOT_FOUND");
    assert!(!nf_msg.contains("Archived Candidate"));
    assert!(!nf_msg.contains("Bob Private"));
    assert!(!nf_msg.contains("TOP_SECRET_BOB"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_read_tracks_roost_upsert_permission_wait_options_and_crash_recovery() {
    let mid = "m_mcp_batch1";
    let uid = "u_alice";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime(mid, 1_760_000_200_000, Arc::clone(&acp_state));
    let ws = WorkspaceId("ws_batch1_compat".to_string());
    seed_machine_agent_config(&hub, &ws, mid, "cfg-builtin");

    // 1. Live session waiting on PermissionRequest with real options (80c20c1a6).
    let sid_perm = "sess-perm-wait";
    seed_loro_user_turn(
        &hub,
        &ws,
        sid_perm,
        "u_perm_1",
        uid,
        "run permission gated action",
        "2026-12-12T10:10:00.000Z",
        false,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_perm,
        vec![
            ("title", json!("Permission Wait Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("createdAt", json!("2026-12-12T10:09:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T10:10:00.000Z")),
            ("latestUserMsgId", json!("u_perm_1")),
        ],
    );

    let prompt_entered = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), prompt_entered)
        .await
        .expect("runner enters send_prompt");

    let sink = {
        let guard = acp_state.sinks.lock().expect("sinks");
        Arc::clone(&guard[0])
    };
    sink.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "req_perm_1".to_string(),
        tool_call_id: "tc_perm_1".to_string(),
        title: "Confirm edit".to_string(),
        options: vec![
            json!({ "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }),
            json!({ "optionId": "reject_once", "name": "Reject once", "kind": "reject_once" }),
        ],
    });

    let caller = agent_caller(&ws, sid_perm, mid, uid);
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let st = unwrap_mcp_json(
                runtime
                    .query_async(
                        &caller,
                        AppQuery::McpGetSessionStatuses {
                            workspace_id: ws.clone(),
                            session_ids: vec![sid_perm.to_string()],
                        },
                    )
                    .await
                    .expect("status query"),
            );
            let has_allow_option = hub
                .read_loro_session_history_entry(&ws, sid_perm, "assistant-u_perm_1")
                .ok()
                .flatten()
                .and_then(|entry| entry["items"].as_array().cloned())
                .is_some_and(|items| {
                    items.iter().any(|it| {
                        it["permissionRequest"]["options"]
                            .as_array()
                            .is_some_and(|opts| opts.iter().any(|o| o["optionId"] == "allow_once"))
                    })
                });
            if st["items"][0]["value"]["execution"]["phase"] == "waiting" && has_allow_option {
                assert_eq!(
                    st["items"][0]["value"]["execution"]["executionState"],
                    "busy"
                );
                assert_eq!(
                    st["items"][0]["value"]["execution"]["liveStatus"],
                    "requestPermission"
                );
                assert_eq!(
                    st["items"][0]["value"]["summary"]["live"]["status"],
                    "requestPermission"
                );
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("status must reflect waiting/requestPermission with persisted options");

    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let st = unwrap_mcp_json(
                runtime
                    .query_async(
                        &caller,
                        AppQuery::McpGetSessionStatuses {
                            workspace_id: ws.clone(),
                            session_ids: vec![sid_perm.to_string()],
                        },
                    )
                    .await
                    .expect("poll idle"),
            );
            if st["items"][0]["value"]["execution"]["executionState"] == "idle" {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("session settles back to idle");

    // 2. Roost upsert/edit + read records compatibility (5c3b0493d).
    let sid_roost_edit = "sess-roost-edit";
    seed_meta_map(
        &hub,
        &ws,
        sid_roost_edit,
        vec![
            ("title", json!("Roost Edit Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("historyBackend", json!("roost")),
            ("createdAt", json!("2026-12-12T10:15:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T10:16:00.000Z")),
        ],
    );
    hub.roost_append_raw_entry(
        &ws,
        sid_roost_edit,
        &json!({
            "id": "u_re_1",
            "role": "user",
            "userId": uid,
            "status": "pending",
            "timestamp": "2026-12-12T10:16:00.000Z",
            "items": [{ "type": "text", "text": "initial prompt" }],
        }),
    )
    .expect("append initial roost entry");
    hub.roost_upsert_raw_entry(
        &ws,
        sid_roost_edit,
        &json!({
            "id": "u_re_1",
            "role": "user",
            "userId": uid,
            "status": "handled",
            "timestamp": "2026-12-12T10:16:00.000Z",
            "items": [{ "type": "text", "text": "updated prompt" }],
        }),
    )
    .expect("upsert roost entry");

    let records = hub
        .roost_read_raw_entry_records(&ws, sid_roost_edit)
        .expect("read roost records");
    assert_eq!(records.len(), 1);
    let roost_hist = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_roost_edit.to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("read updated roost history"),
    );
    assert_eq!(roost_hist["items"].as_array().unwrap().len(), 1);
    assert_eq!(roost_hist["items"][0]["text"], "updated prompt");

    // 3. Settled restart-recovery state compatibility (dc1779646).
    let sid_recovered = "sess-crash-recovered";
    seed_meta_map(
        &hub,
        &ws,
        sid_recovered,
        vec![
            ("title", json!("Recovered Roost Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("historyBackend", json!("roost")),
            ("latestUserMsgId", json!("u_crash_1")),
            ("lastHandledUserMsgId", json!("u_crash_1")),
            ("createdAt", json!("2026-12-12T10:20:00.000Z")),
            ("lastMessageAt", json!("2026-12-12T10:21:00.000Z")),
        ],
    );
    for entry in [
        json!({
            "id": "u_crash_1",
            "role": "user",
            "userId": uid,
            "status": "canceled",
            "timestamp": "2026-12-12T10:20:30.000Z",
            "items": [{ "type": "text", "text": "interrupted task" }],
        }),
        json!({
            "id": "assistant-u_crash_1",
            "userTurnId": "u_crash_1",
            "role": "assistant",
            "timestamp": "2026-12-12T10:20:31.000Z",
            "endedAt": 1_760_000_232_000i64,
            "items": [{ "type": "text", "text": "partial before crash" }],
        }),
    ] {
        hub.roost_append_raw_entry(&ws, sid_recovered, &entry)
            .expect("append recovered roost entries");
    }

    let recovered_st = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![sid_recovered.to_string()],
                },
            )
            .await
            .expect("status on recovered session"),
    );
    assert_eq!(
        recovered_st["items"][0]["value"]["execution"]["executionState"],
        "idle"
    );
    assert!(
        recovered_st["items"][0]["value"]["execution"]
            .get("activeTurnId")
            .is_none()
    );
    assert!(
        recovered_st["items"][0]["value"]
            .get("lastTurnFailure")
            .is_none()
    );

    let recovered_hist = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws,
                    params: McpSessionHistoryQuery {
                        session_id: Some(sid_recovered.to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("history on recovered session"),
    );
    assert_eq!(recovered_hist["items"].as_array().unwrap().len(), 2);
    assert_eq!(recovered_hist["items"][0]["text"], "interrupted task");
    assert_eq!(recovered_hist["items"][1]["text"], "partial before crash");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_session_status_many_preserves_settled_config_options_across_turn_completion() {
    let mid = "m_mcp_status_cfg_opts";
    let uid = "u_status_cfg";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime(mid, 1_760_000_400_000, Arc::clone(&acp_state));
    let ws = WorkspaceId("ws_mcp_status_cfg_opts".to_string());
    seed_machine_agent_config(&hub, &ws, mid, "cfg-builtin");

    let sid_parent = "sess-status-cfg-parent";
    let sid_child = "sess-status-cfg-child";
    seed_meta_map(
        &hub,
        &ws,
        sid_parent,
        vec![("machineId", json!(mid)), ("userId", json!(uid))],
    );
    seed_loro_user_turn(
        &hub,
        &ws,
        sid_child,
        "turn-cfg-1",
        uid,
        "switch config",
        "2026-12-15T12:00:00.000Z",
        false,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_child,
        vec![
            ("machineId", json!(mid)),
            ("userId", json!(uid)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("createdAt", json!("2026-12-15T11:59:00.000Z")),
            ("lastMessageAt", json!("2026-12-15T12:00:00.000Z")),
            ("latestUserMsgId", json!("turn-cfg-1")),
        ],
    );

    let prompt_wait = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), prompt_wait)
        .await
        .expect("prompt dispatched");

    let expected_opts = vec![
        json!({
            "id": "model",
            "category": "model",
            "type": "select",
            "currentValue": "gpt-6.2-sol"
        }),
        json!({
            "id": "reasoning_effort",
            "category": "thought_level",
            "type": "select",
            "currentValue": "low"
        }),
    ];
    let sink = acp_state
        .sinks
        .lock()
        .expect("sinks lock")
        .last()
        .cloned()
        .expect("live acp sink");
    sink.on_acp_event(AcpInboundEvent::ConfigOptionsUpdated {
        config_options: expected_opts.clone(),
    });
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    let caller = agent_caller(&ws, sid_parent, mid, uid);
    wait_until_mcp_execution_state(&runtime, &caller, &ws, sid_child, "idle").await;

    let settled_st = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![sid_child.to_string()],
                },
            )
            .await
            .expect("settled status many"),
    );
    let item = &settled_st["items"][0];
    assert_eq!(item["ok"], true, "{settled_st}");
    assert_eq!(item["value"]["execution"]["executionState"], "idle");
    assert_eq!(item["value"]["configOptions"], json!(expected_opts));

    runtime.shutdown().await;
}

fn unwrap_mcp_cancel_json(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpSessionCancel(McpSessionCancelOutcome::Json { payload }) => payload,
        other => panic!("expected McpSessionCancel Json outcome, got {other:?}"),
    }
}

fn unwrap_mcp_cancel_err(resp: AppResponse) -> (String, String) {
    match resp {
        AppResponse::McpSessionCancel(McpSessionCancelOutcome::Error { error }) => {
            (error.code, error.message)
        }
        other => panic!("expected McpSessionCancel Error outcome, got {other:?}"),
    }
}

async fn wait_until_mcp_execution_state(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    sid: &str,
    expected_state: &str,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let st = unwrap_mcp_json(
                runtime
                    .query_async(
                        caller,
                        AppQuery::McpGetSessionStatuses {
                            workspace_id: ws.clone(),
                            session_ids: vec![sid.to_string()],
                        },
                    )
                    .await
                    .expect("query status"),
            );
            let exec = &st["items"][0]["value"]["execution"];
            let ready = if expected_state == "busy" {
                exec["executionState"] == "busy"
                    && exec["liveSource"] == "rpc"
                    && exec["phase"] == "running"
            } else {
                exec["executionState"] == expected_state
            };
            if ready {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("session {sid} did not reach executionState={expected_state}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_cancel_resolves_current_slug_prefix_uri_and_rejects_missing_ambiguous_or_inactive() {
    let mid = "m_mcp_cancel_sel";
    let uid_alice = "u_alice";
    let uid_bob = "u_bob";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime(mid, 1_760_000_300_000, Arc::clone(&acp_state));
    let ws = WorkspaceId("ws_mcp_cancel_sel".to_string());
    seed_machine_agent_config(&hub, &ws, mid, "cfg-builtin");

    let sid_cur = "sess-cur-loro";
    let sid_design = "aaaa1111-1111-4111-8111-111111111111";
    let sid_dup1 = "aaaa2222-2222-4222-8222-222222222222";
    let sid_dup2 = "bbbb3333-3333-4333-8333-333333333333";
    let sid_archived = "sess-archived-loro";
    let sid_bob_local = "sess-bob-local";

    // Seed running current session + running @Design-Sync session.
    seed_loro_user_turn(
        &hub,
        &ws,
        sid_cur,
        "u_cur_1",
        uid_alice,
        "work on current",
        "2026-12-12T11:00:00.000Z",
        false,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_cur,
        vec![
            ("title", json!("Current Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("latestUserMsgId", json!("u_cur_1")),
        ],
    );
    seed_loro_user_turn(
        &hub,
        &ws,
        sid_design,
        "u_des_1",
        uid_alice,
        "work on design",
        "2026-12-12T11:00:01.000Z",
        false,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_design,
        vec![
            ("title", json!("Design Sync")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("latestUserMsgId", json!("u_des_1")),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_dup1,
        vec![
            ("title", json!("Duplicate Title")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_dup2,
        vec![
            ("title", json!("Duplicate Title")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_archived,
        vec![
            ("title", json!("Archived Secret")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("isArchived", json!(true)),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_bob_local,
        vec![
            ("title", json!("Bob Secret")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_bob)),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "p_bob" }),
            ),
        ],
    );

    let caller = agent_caller(&ws, sid_cur, mid, uid_alice);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_mcp_execution_state(&runtime, &caller, &ws, sid_cur, "busy").await;
    wait_until_mcp_execution_state(&runtime, &caller, &ws, sid_design, "busy").await;

    // 1. Input validation failures.
    let (empty_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "   ".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("empty sessionId"),
    );
    assert_eq!(empty_code, "INVALID_INPUT");

    let host_alice = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId(uid_alice.to_string())),
    };
    let (no_ctx_cur_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &host_alice,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "current".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("current without context"),
    );
    assert_eq!(no_ctx_cur_code, "INVALID_INPUT");

    let (cross_ws_uri_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: format!("lody://session/{sid_design}?workspace=ws_other"),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("cross-workspace URI"),
    );
    assert_eq!(cross_ws_uri_code, "INVALID_INPUT");

    let (tab_uri_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: format!("lody://session/{sid_cur}?tab={sid_design}"),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("tab query URI"),
    );
    assert_eq!(tab_uri_code, "INVALID_INPUT");

    // 2. Nonexistent ID returns SESSION_NOT_FOUND (never ok:true) without leaking archived/Bob private.
    let (nf_code, nf_msg) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "random-nonexistent-id".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("missing session"),
    );
    assert_eq!(nf_code, "SESSION_NOT_FOUND");
    assert!(!nf_msg.contains("Archived Secret"));
    assert!(!nf_msg.contains("Bob Secret"));

    // 3. Ambiguous prefix and ambiguous @slug return SESSION_ID_AMBIGUOUS.
    let (ambig_pre_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "aaaa".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("ambiguous prefix"),
    );
    assert_eq!(ambig_pre_code, "SESSION_ID_AMBIGUOUS");

    let (ambig_slug_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "@Duplicate-Title".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("ambiguous slug"),
    );
    assert_eq!(ambig_slug_code, "SESSION_ID_AMBIGUOUS");

    // 4. Cancelling "current" stops sid_cur (applied: true) while sid_design stays busy.
    let cur_res = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "current".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("cancel current"),
    );
    assert_eq!(cur_res["ok"], true);
    assert_eq!(cur_res["sessionId"], sid_cur);
    assert_eq!(cur_res["applied"], true);
    wait_until_mcp_execution_state(&runtime, &caller, &ws, sid_cur, "idle").await;

    // 5. Re-cancelling "current" when idle returns alreadyStopped: true, applied: false.
    let cur_idle_res = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "current".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("cancel idle current"),
    );
    assert_eq!(cur_idle_res["ok"], true);
    assert_eq!(cur_idle_res["sessionId"], sid_cur);
    assert_eq!(cur_idle_res["applied"], false);
    assert_eq!(cur_idle_res["alreadyStopped"], true);

    // 6. Cancelling sid_design via @Design-Sync cancels it and transitions it to idle.
    let slug_res = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "@Design-Sync".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("cancel via @slug"),
    );
    assert_eq!(slug_res["ok"], true);
    assert_eq!(slug_res["sessionId"], sid_design);
    assert_eq!(slug_res["applied"], true);
    wait_until_mcp_execution_state(&runtime, &caller, &ws, sid_design, "idle").await;

    // 7. Short prefix, lody:// URI, and Markdown mention all resolve to sid_design (alreadyStopped).
    for sel in [
        "aaaa1111".to_string(),
        format!("lody://session/{sid_design}?workspace={}", ws.0),
        format!("[@Design Sync](lody://session/{sid_design})"),
    ] {
        let r = unwrap_mcp_cancel_json(
            runtime
                .execute_async(
                    &caller,
                    AppCommand::McpCancelSession {
                        workspace_id: ws.clone(),
                        invoking_session_id: None,
                        session_id: sel,
                        turn_id: None,
                        subagent_task_id: None,
                    },
                )
                .await
                .expect("selector resolution"),
        );
        assert_eq!(r["sessionId"], sid_design);
        assert_eq!(r["alreadyStopped"], true);
    }

    // 8. Archived session: @slug is SESSION_NOT_FOUND, exact ID is alreadyStopped without error.
    let (arch_slug_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "@Archived-Secret".to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("archived slug"),
    );
    assert_eq!(arch_slug_code, "SESSION_NOT_FOUND");

    let arch_exact = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws,
                    invoking_session_id: None,
                    session_id: sid_archived.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("archived exact"),
    );
    assert_eq!(arch_exact["ok"], true);
    assert_eq!(arch_exact["applied"], false);
    assert_eq!(arch_exact["alreadyStopped"], true);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_cancel_enforces_ownership_machine_stale_turn_subagent_and_stop_protection() {
    struct PolicyTestControlPlane;
    impl ControlPlanePort for PolicyTestControlPlane {
        fn verify_machine_access(
            &self,
            check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            if check.requester_user_id.0 == "u_charlie" {
                Ok(MachineAccessDecision::Allowed)
            } else {
                Ok(MachineAccessDecision::Denied {
                    reason: "read-only or unshared".to_string(),
                })
            }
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
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            // Read-only grant exists for Alice on Bob's session, but MUST NOT permit cancel.
            Ok(true)
        }
    }
    struct PolicyTestBackend {
        profile: BackendProfile,
        cp: PolicyTestControlPlane,
    }
    impl BackendPort for PolicyTestBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
    }

    let backend = Arc::new(PolicyTestBackend {
        profile: BackendProfile {
            profile_id: ProfileId("p_policy".to_string()),
            server_origin: "https://api.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst_policy".to_string(),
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
        cp: PolicyTestControlPlane,
    });

    let mid = "m_mcp_cancel_sec";
    let uid_alice = "u_alice";
    let uid_bob = "u_bob";
    let uid_charlie = "u_charlie";
    let acp_state = Arc::new(LiveAcpState::default());
    let (runtime, hub, _clock) = build_hub_runtime_with_backend(
        mid,
        1_760_000_400_000,
        Arc::clone(&acp_state),
        Some(backend),
    );
    let ws = WorkspaceId("ws_mcp_cancel_sec".to_string());
    seed_machine_agent_config(&hub, &ws, mid, "cfg-builtin");

    let sid_alice = "sess-alice-1";
    let sid_bob = "sess-bob-1";
    let sid_charlie = "sess-charlie-1";
    let sid_remote = "sess-alice-remote";
    let sid_tab_child = "sess-alice-tab";
    let sid_local_unowned = "sess-local-unowned";

    seed_loro_user_turn(
        &hub,
        &ws,
        sid_alice,
        "u_alice_turn1",
        uid_alice,
        "alice active turn",
        "2026-12-12T12:00:00.000Z",
        false,
    );
    seed_loro_mq_draft(
        &hub,
        &ws,
        sid_alice,
        "q_alice_follow",
        uid_alice,
        "queued after stop",
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_alice,
        vec![
            ("title", json!("Alice Main")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_alice)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("latestUserMsgId", json!("u_alice_turn1")),
        ],
    );

    seed_loro_user_turn(
        &hub,
        &ws,
        sid_bob,
        "u_bob_turn1",
        uid_bob,
        "bob active turn",
        "2026-12-12T12:00:01.000Z",
        false,
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_bob,
        vec![
            ("title", json!("Bob Active")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_bob)),
            ("agentConfigId", json!("cfg-builtin")),
            ("cliType", json!("builtin")),
            ("agentType", json!("ok")),
            ("latestUserMsgId", json!("u_bob_turn1")),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_charlie,
        vec![
            ("title", json!("Charlie Session")),
            ("machineId", json!(mid)),
            ("userId", json!(uid_charlie)),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_remote,
        vec![
            ("title", json!("Alice Remote")),
            ("machineId", json!("m_other_box")),
            ("userId", json!(uid_alice)),
        ],
    );
    // Contained child Tab inheriting owner from sid_alice (no explicit userId on child).
    seed_meta_map(
        &hub,
        &ws,
        sid_tab_child,
        vec![
            ("title", json!("Alice Tab")),
            ("machineId", json!(mid)),
            ("parentSessionId", json!(sid_alice)),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        sid_local_unowned,
        vec![
            ("title", json!("Local Host Unowned")),
            ("machineId", json!(mid)),
        ],
    );

    let caller_alice = agent_caller(&ws, sid_alice, mid, uid_alice);
    let caller_charlie = agent_caller(&ws, sid_charlie, mid, uid_charlie);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_mcp_execution_state(&runtime, &caller_alice, &ws, sid_alice, "busy").await;
    wait_until_mcp_execution_state(&runtime, &caller_alice, &ws, sid_bob, "busy").await;

    // 1. Cross-workspace, cross-machine, spoofed account, and phantom caller session are Forbidden.
    for bad_caller in [
        agent_caller(
            &WorkspaceId("ws_other".to_string()),
            sid_alice,
            mid,
            uid_alice,
        ),
        agent_caller(&ws, sid_alice, "m_other_caller", uid_alice),
        agent_caller(&ws, sid_alice, mid, uid_bob),
        agent_caller(&ws, "sess-phantom-caller", mid, "local-host"),
    ] {
        let target = if matches!(
            &bad_caller,
            VerifiedPrincipal::AgentSession { session_id, .. } if session_id.0 == "sess-phantom-caller"
        ) {
            sid_local_unowned
        } else {
            sid_alice
        };
        let err = runtime
            .execute_async(
                &bad_caller,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: target.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect_err("unauthorized caller must fail");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }

    // 2. Cross-owner denied even though verify_session_history_read=true (read grant != cancel).
    let (cross_owner_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller_alice,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: sid_bob.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("cross-owner denial"),
    );
    assert_eq!(cross_owner_code, "SESSION_MANAGEMENT_DENIED");
    // Bob's session must still be running.
    let bob_st = unwrap_mcp_json(
        runtime
            .query_async(
                &agent_caller(&ws, sid_bob, mid, uid_bob),
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![sid_bob.to_string()],
                },
            )
            .await
            .expect("bob status"),
    );
    assert_eq!(
        bob_st["items"][0]["value"]["execution"]["executionState"],
        "busy"
    );

    // Contained Tab inherits Alice's ownership: Bob cannot cancel Alice's Tab, Alice can.
    let (tab_bob_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &agent_caller(&ws, sid_bob, mid, uid_bob),
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: sid_tab_child.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("bob denied alice tab"),
    );
    assert_eq!(tab_bob_code, "SESSION_MANAGEMENT_DENIED");
    let tab_alice_ok = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller_alice,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: sid_tab_child.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("alice allowed on contained tab"),
    );
    assert_eq!(tab_alice_ok["ok"], true);
    assert_eq!(tab_alice_ok["alreadyStopped"], true);

    // 3. Cross-machine target denied without machine edit grant.
    let (cross_mach_code, _) = unwrap_mcp_cancel_err(
        runtime
            .execute_async(
                &caller_alice,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: sid_remote.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("cross-machine denial"),
    );
    assert_eq!(cross_mach_code, "SESSION_MANAGEMENT_DENIED");

    // 4. Shared machine edit access (Charlie) can cancel Bob's running session.
    let shared_cancel = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller_charlie,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: sid_bob.to_string(),
                    turn_id: None,
                    subagent_task_id: None,
                },
            )
            .await
            .expect("shared machine edit cancel"),
    );
    assert_eq!(shared_cancel["ok"], true);
    assert_eq!(shared_cancel["applied"], true);
    wait_until_mcp_execution_state(&runtime, &caller_charlie, &ws, sid_bob, "idle").await;

    // 5. Subagent task cancel on active parent turn vs inactive session.
    let sub_ok = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller_alice,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "current".to_string(),
                    turn_id: None,
                    subagent_task_id: Some("sub-task-1".to_string()),
                },
            )
            .await
            .expect("active parent subagent cancel"),
    );
    assert_eq!(sub_ok["ok"], true);
    assert_eq!(sub_ok["applied"], true);
    assert_eq!(
        acp_state
            .subagent_cancels
            .lock()
            .expect("subagent_cancels")
            .as_slice(),
        ["sub-task-1"]
    );

    let sub_inactive_err = runtime
        .execute_async(
            &caller_charlie,
            AppCommand::McpCancelSession {
                workspace_id: ws.clone(),
                invoking_session_id: None,
                session_id: sid_bob.to_string(),
                turn_id: None,
                subagent_task_id: Some("sub-task-2".to_string()),
            },
        )
        .await
        .expect_err("inactive parent turn must reject subagent cancel");
    assert_eq!(sub_inactive_err.kind, PortErrorKind::Conflict);

    // 6. Stale turnId on active Loro session must NOT interrupt u_alice_turn1 and reports alreadyStopped.
    let stale_res = unwrap_mcp_cancel_json(
        runtime
            .execute_async(
                &caller_alice,
                AppCommand::McpCancelSession {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    session_id: "current".to_string(),
                    turn_id: Some(TurnId("u_stale_0".to_string())),
                    subagent_task_id: None,
                },
            )
            .await
            .expect("stale turnId cancel"),
    );
    assert_eq!(stale_res["ok"], true);
    assert_eq!(stale_res["applied"], false);
    assert_eq!(stale_res["alreadyStopped"], true);
    assert_eq!(stale_res["expectedTurnId"], "u_stale_0");
    assert!(stale_res.get("activeTurnId").is_some());

    // #4290 stop protection: CancelSession with pause_inbox=true stops u_alice_turn1, reports applied=true,
    // and keeps the queued mq draft paused instead of promoting it.
    let prompts_before_stop = acp_state.prompts_sent.lock().expect("prompts").len();
    let stop_resp = runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: Some(1),
                account_id: Some(UserId(uid_alice.to_string())),
            },
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: SessionId(sid_alice.to_string()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("stop-protect-1".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("host stop with pause_inbox");
    assert_eq!(
        stop_resp,
        AppResponse::SessionCancelled {
            session_id: SessionId(sid_alice.to_string()),
            applied: true,
        }
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let st = unwrap_mcp_json(
                runtime
                    .query_async(
                        &caller_alice,
                        AppQuery::McpGetSessionStatuses {
                            workspace_id: ws.clone(),
                            session_ids: vec![sid_alice.to_string()],
                        },
                    )
                    .await
                    .expect("query alice stopped status"),
            );
            let item = &st["items"][0]["value"];
            if item["summary"]["live"]["working"] == false
                && item["execution"]["phase"] == "queued"
                && item["execution"]["queuedTurnCount"] == 1
                && item["execution"].get("activeTurnId").is_none()
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("session must stop running while retaining queued draft under pause_inbox");
    assert_eq!(
        acp_state.prompts_sent.lock().expect("prompts").len(),
        prompts_before_stop,
        "#4290 stop protection must not promote queued mq draft after pause_inbox=true"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_list_session_queue_and_unread_ack_on_history_read() {
    use lody_ports::{OperationItemStatus, UnreadCompletedItemSummary};

    struct UnreadTrackingInbox {
        unread: Mutex<Vec<UnreadCompletedItemSummary>>,
    }
    impl InboxStorePort for UnreadTrackingInbox {
        fn store_name(&self) -> &'static str {
            "unread-tracking"
        }
        fn admit_turn(&self, _input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
            Ok(AdmissionVerdict::Admitted)
        }
        fn claim_next_runnable(
            &self,
            _ws: &WorkspaceId,
            _sid: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            Ok(None)
        }
        fn update_submission_stage(
            &self,
            _ws: &WorkspaceId,
            _sid: &SessionId,
            _tid: &TurnId,
            _stage: SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn set_inbox_paused(
            &self,
            _ws: &WorkspaceId,
            _sid: &SessionId,
            _paused: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn list_unread_completed_items(
            &self,
            _ws: &WorkspaceId,
            _req: &SessionId,
            _uid: &UserId,
            _limit: usize,
        ) -> PortResult<Vec<UnreadCompletedItemSummary>> {
            Ok(self.unread.lock().unwrap().clone())
        }
        fn acknowledge_read_assistant_turns(
            &self,
            _ws: &WorkspaceId,
            _req: &SessionId,
            _uid: &UserId,
            target_session_id: &str,
            assistant_turn_ids: &[String],
            _now_ms: i64,
        ) -> PortResult<Vec<String>> {
            let mut list = self.unread.lock().unwrap();
            let mut acked = Vec::new();
            list.retain(|item| {
                let matched = item.target_session_id == target_session_id
                    && item
                        .assistant_turn_id
                        .as_deref()
                        .is_some_and(|aid| assistant_turn_ids.iter().any(|id| id == aid));
                if matched {
                    acked.push(item.operation_id.clone());
                    false
                } else {
                    true
                }
            });
            Ok(acked)
        }
    }

    let acp_state = Arc::new(LiveAcpState::default());
    let mid = MachineId("m_queue_unread".to_string());
    let uid = "u_queue_unread";
    let ws = WorkspaceId("ws_queue_unread".to_string());
    let parent_sid = "sess_parent_q";
    let child_sid = "sess_child_q";
    let hub = LoroEngineHub::in_memory(mid.clone());
    let inbox = Arc::new(UnreadTrackingInbox {
        unread: Mutex::new(vec![UnreadCompletedItemSummary {
            operation_id: "op_ack_1".to_string(),
            target_session_id: child_sid.to_string(),
            status: OperationItemStatus::Succeeded,
            assistant_turn_id: Some("asst_ack_1".to_string()),
            completed_at: Some("2026-12-12T12:00:05.000Z".to_string()),
        }]),
    });
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox,
            projects: Arc::new(LocalNoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LocalTestArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(LiveTestAcpLauncher { state: acp_state }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(VirtualClock::new(1_760_000_500_000)),
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    seed_meta_map(
        &hub,
        &ws,
        parent_sid,
        vec![
            ("id", json!(parent_sid)),
            ("userId", json!(uid)),
            ("machineId", json!(mid.0)),
            ("createdAt", json!("2026-12-12T12:00:00.000Z")),
        ],
    );
    seed_meta_map(
        &hub,
        &ws,
        child_sid,
        vec![
            ("id", json!(child_sid)),
            ("userId", json!(uid)),
            ("machineId", json!(mid.0)),
            ("parentSessionId", json!(parent_sid)),
            ("createdAt", json!("2026-12-12T12:00:00.000Z")),
        ],
    );
    // Completed turn + two queued inputs (one pending history turn owned by parent, one mq draft).
    seed_loro_user_turn(
        &hub,
        &ws,
        child_sid,
        "u_done_1",
        uid,
        "first task",
        "2026-12-12T12:00:01.000Z",
        true,
    );
    seed_loro_assistant_turn(
        &hub,
        &ws,
        child_sid,
        "asst_ack_1",
        "u_done_1",
        "very long assistant reply payload",
        "2026-12-12T12:00:05.000Z",
    );
    hub.mutate_loro_session_doc(
        &ws,
        child_sid,
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "u_queued_hist".to_string(),
            user_id: uid.to_string(),
            author: Some(json!({ "kind": "agent", "sessionId": parent_sid })),
            status: "pending".to_string(),
            text: "queued history task".to_string(),
            items: None,
            input_config: json!({ "prompt": "queued history task" }),
            timestamp: "2026-12-12T12:00:06.000Z".to_string(),
        },
    )
    .expect("append queued pending history turn");
    seed_loro_mq_draft(&hub, &ws, child_sid, "u_queued_mq", uid, "queued mq task");

    let caller = agent_caller(&ws, parent_sid, &mid.0, uid);

    // 1. McpListSessionQueue returns both queued history turn and mq draft.
    let listed = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessionQueue {
                    workspace_id: ws.clone(),
                    invoking_session_id: SessionId(parent_sid.to_string()),
                    session_id: child_sid.to_string(),
                },
            )
            .await
            .expect("list session queue"),
    );
    assert_eq!(listed["sessionId"], child_sid);
    let q_items = listed["items"].as_array().expect("queue items array");
    assert_eq!(q_items.len(), 2);
    assert_eq!(q_items[0]["userTurnId"], "u_queued_hist");
    assert_eq!(q_items[0]["own"], true);
    assert_eq!(q_items[0]["sender"]["sessionId"], parent_sid);
    assert_eq!(q_items[1]["userTurnId"], "u_queued_mq");

    // 2. Status reports unreadCompletedOperations before reading assistant turn.
    let st_before = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![child_sid.to_string()],
                },
            )
            .await
            .expect("status before"),
    );
    assert_eq!(
        st_before["items"][0]["value"]["unreadCompletedOperations"][0]["operationId"],
        "op_ack_1"
    );
    assert_eq!(
        st_before["items"][0]["value"]["unreadCompletedOperations"][0]["assistantTurnId"],
        "asst_ack_1"
    );

    // 3. Truncated history read must NOT acknowledge the unread operation.
    let _trunc = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(child_sid.to_string()),
                        cursor: None,
                        limit: None,
                        direction: None,
                        role: Some("assistant".to_string()),
                        since: None,
                        max_chars: Some(4),
                        max_tokens: None,
                        format: None,
                        turn_id: None,
                        offset: None,
                        verbose: None,
                    },
                },
            )
            .await
            .expect("truncated history read"),
    );
    let st_mid = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![child_sid.to_string()],
                },
            )
            .await
            .expect("status mid"),
    );
    assert!(
        st_mid["items"][0]["value"]
            .get("unreadCompletedOperations")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.len() == 1),
        "truncated read must preserve unreadCompletedOperations"
    );

    // 4. Complete history read clears unreadCompletedOperations.
    let _full = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionHistory {
                    workspace_id: ws.clone(),
                    params: McpSessionHistoryQuery {
                        session_id: Some(child_sid.to_string()),
                        cursor: None,
                        limit: Some(10),
                        direction: None,
                        role: Some("assistant".to_string()),
                        since: None,
                        max_chars: None,
                        max_tokens: None,
                        format: None,
                        turn_id: None,
                        offset: None,
                        verbose: None,
                    },
                },
            )
            .await
            .expect("full history read"),
    );
    let st_after = unwrap_mcp_json(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: ws.clone(),
                    session_ids: vec![child_sid.to_string()],
                },
            )
            .await
            .expect("status after"),
    );
    assert!(
        st_after["items"][0]["value"]
            .get("unreadCompletedOperations")
            .is_none(),
        "full read must acknowledge and clear unreadCompletedOperations: {st_after}"
    );
    runtime.shutdown().await;
}

#[path = "session_tool_invocation.rs"]
mod session_tool_invocation;
