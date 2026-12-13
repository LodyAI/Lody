use super::*;
use lody_app::{
    AppQuery, AppResponse, ApplicationService as _, McpExecutionContextFilter,
    McpPullRequestFilter, McpSessionArchiveScope, McpSessionHistoryQuery, McpSessionListQuery,
    McpSessionReadOutcome,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, DataPlaneDelta,
    DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, LocalProjectRecord, LoroSessionDocMutation,
    MachineId, PermissionDecision, PortResult, ProjectStorePort, SequentialIdGenerator,
    SteerVerdict, StorageLeaseMode, UserId, VirtualClock,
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
            backend: None,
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
async fn resolve_session_tool_invocation_context_enforces_account_parity_across_modes() {
    use lody_app::{ApplicationService, PortErrorKind, SessionToolAccountBinding};
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, BackendProfile, ControlPlanePort, MachineAccessCheck,
        MachineAccessDecision, ProfileId, StreamsSyncToken, WellKnownDiscoveryDocument,
    };
    use parking_lot::Mutex;
    use std::sync::atomic::AtomicBool;

    struct ToggleAuthControlPlane {
        authenticated: Arc<AtomicBool>,
        login_user: Arc<Mutex<Option<String>>>,
    }

    impl ControlPlanePort for ToggleAuthControlPlane {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
        ) -> PortResult<()> {
            Ok(())
        }

        fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }

        fn verify_session_history_read(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
            _session_id: &SessionId,
            _request_token: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }

        fn has_authenticated_session(&self) -> Option<bool> {
            Some(self.authenticated.load(Ordering::SeqCst))
        }

        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            if !self.authenticated.load(Ordering::SeqCst) {
                return Ok(None);
            }
            Ok(self.login_user.lock().clone().map(UserId))
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        cp: Arc<ToggleAuthControlPlane>,
    }

    impl BackendPort for StubBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }

        fn control_plane(&self) -> &dyn ControlPlanePort {
            self.cp.as_ref()
        }
    }

    let build_with_backend =
        |machine_id: &str, acp_state: Arc<LiveAcpState>, backend: Option<Arc<dyn BackendPort>>| {
            let mid = MachineId(machine_id.to_string());
            let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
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
            (runtime, hub)
        };

    // 1. Connected composition checks both authenticated login presence and caller parity.
    let acp_conn = Arc::new(LiveAcpState::default());
    let authenticated = Arc::new(AtomicBool::new(true));
    let login_user = Arc::new(Mutex::new(Some("u-owner".to_string())));
    let backend: Arc<dyn BackendPort> = Arc::new(StubBackend {
        profile: BackendProfile {
            profile_id: ProfileId("connected-test".to_string()),
            server_origin: "https://api.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "test".to_string(),
                control_api_url: "https://api.example.test/api".to_string(),
                auth_issuer_url: "https://api.example.test".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: lody_ports::CapabilitySet::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        },
        cp: Arc::new(ToggleAuthControlPlane {
            authenticated: Arc::clone(&authenticated),
            login_user: Arc::clone(&login_user),
        }),
    });
    let (conn_rt, _hub_conn) = build_with_backend("m-conn", Arc::clone(&acp_conn), Some(backend));
    let conn_ws = WorkspaceId("ws-conn".to_string());
    let conn_sid = SessionId("s-conn".to_string());
    let conn_tid = TurnId("t-conn".to_string());
    let owner = UserId("u-owner".to_string());
    let conn_prompt = acp_conn.prompt_notify.subscribe_next();
    conn_rt
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(owner.clone()),
            },
            AppCommand::CreateSession {
                workspace_id: conn_ws.clone(),
                session_id: conn_sid.clone(),
                turn_id: conn_tid,
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "connected turn".to_string(),
            },
        )
        .await
        .expect("create connected session");
    conn_prompt.await;

    let localhost_owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(owner.clone()),
    };
    let agent_owner = VerifiedPrincipal::AgentSession {
        workspace_id: conn_ws.clone(),
        session_id: conn_sid.clone(),
        machine_id: MachineId("m-conn".to_string()),
        account_id: Some(owner.clone()),
    };
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(&localhost_owner, &conn_ws, &conn_sid)
            .expect("connected LocalHost matching account must succeed")
            .requester_user_id,
        owner
    );
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(&agent_owner, &conn_ws, &conn_sid)
            .expect("connected AgentSession matching account must succeed")
            .requester_user_id,
        owner
    );

    // Mismatched caller fails closed on both LocalHost and AgentSession.
    let mismatch_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("u-other".to_string())),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("connected LocalHost mismatch must fail");
    assert_eq!(mismatch_err.kind, PortErrorKind::Forbidden);
    let agent_mismatch_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::AgentSession {
                workspace_id: conn_ws.clone(),
                session_id: conn_sid.clone(),
                machine_id: MachineId("m-conn".to_string()),
                account_id: Some(UserId("u-other".to_string())),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("connected AgentSession mismatch must fail");
    assert_eq!(agent_mismatch_err.kind, PortErrorKind::Forbidden);

    // Missing, blank, or local placeholder accounts must fail closed in connected mode.
    for bad_principal in [
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        },
        VerifiedPrincipal::AgentSession {
            workspace_id: conn_ws.clone(),
            session_id: conn_sid.clone(),
            machine_id: MachineId("m-conn".to_string()),
            account_id: None,
        },
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local-host".to_string())),
        },
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local:abc".to_string())),
        },
    ] {
        let err = conn_rt
            .resolve_session_tool_invocation_context(&bad_principal, &conn_ws, &conn_sid)
            .expect_err("unestablished/placeholder account must fail");
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
    }

    // Remote principal stays rejected.
    let remote_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: ProfileId("connected-test".to_string()),
                user_id: owner.clone(),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("remote principal must remain forbidden");
    assert_eq!(remote_err.kind, PortErrorKind::Forbidden);

    // Unauthenticated connected backend rejects even matching owner account.
    authenticated.store(false, Ordering::SeqCst);
    assert_eq!(
        conn_rt
            .resolve_session_tool_account_binding()
            .expect("unauthenticated binding"),
        SessionToolAccountBinding::Unauthenticated
    );
    let unauth_err = conn_rt
        .resolve_session_tool_invocation_context(&localhost_owner, &conn_ws, &conn_sid)
        .expect_err("unauthenticated backend must reject LocalHost");
    assert_eq!(unauth_err.kind, PortErrorKind::Unauthorized);
    let unauth_agent_err = conn_rt
        .resolve_session_tool_invocation_context(&agent_owner, &conn_ws, &conn_sid)
        .expect_err("unauthenticated backend must reject AgentSession");
    assert_eq!(unauth_agent_err.kind, PortErrorKind::Unauthorized);

    // Account switch A -> B: current login B replaces old owner A on connected host.
    authenticated.store(true, Ordering::SeqCst);
    let switched_uid = UserId("u-switched".to_string());
    *login_user.lock() = Some(switched_uid.0.clone());
    assert_eq!(
        conn_rt
            .resolve_session_tool_account_binding()
            .expect("switched binding"),
        SessionToolAccountBinding::Authenticated(switched_uid.clone())
    );
    let switched_sid = SessionId("s-switched".to_string());
    let switched_prompt = acp_conn.prompt_notify.subscribe_next();
    conn_rt
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(switched_uid.clone()),
            },
            AppCommand::CreateSession {
                workspace_id: conn_ws.clone(),
                session_id: switched_sid.clone(),
                turn_id: TurnId("t-switched".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "switched turn".to_string(),
            },
        )
        .await
        .expect("create switched session");
    switched_prompt.await;
    // Stale account A caller or turn under account A must fail under login B.
    let stale_caller_err = conn_rt
        .resolve_session_tool_invocation_context(&localhost_owner, &conn_ws, &switched_sid)
        .expect_err("stale owner caller A must fail under login B");
    assert_eq!(stale_caller_err.kind, PortErrorKind::Forbidden);
    let old_turn_err = conn_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(switched_uid.clone()),
            },
            &conn_ws,
            &conn_sid,
        )
        .expect_err("login B must not invoke account A active turn");
    assert_eq!(old_turn_err.kind, PortErrorKind::Forbidden);
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(switched_uid.clone()),
                },
                &conn_ws,
                &switched_sid,
            )
            .expect("login B LocalHost on login B turn must succeed")
            .requester_user_id,
        switched_uid
    );
    assert_eq!(
        conn_rt
            .resolve_session_tool_invocation_context(
                &VerifiedPrincipal::AgentSession {
                    workspace_id: conn_ws.clone(),
                    session_id: switched_sid.clone(),
                    machine_id: MachineId("m-conn".to_string()),
                    account_id: Some(switched_uid.clone()),
                },
                &conn_ws,
                &switched_sid,
            )
            .expect("login B AgentSession on login B turn must succeed")
            .requester_user_id,
        switched_uid
    );

    // 2. Local-only composition rejects missing account and active-turn mismatch.
    let acp_local = Arc::new(LiveAcpState::default());
    let (local_rt, _hub_local) = build_with_backend("m-local", Arc::clone(&acp_local), None);
    let local_ws = WorkspaceId("local".to_string());
    let local_sid = SessionId("s-local".to_string());
    let local_owner = UserId("local:owner-1".to_string());
    let local_prompt = acp_local.prompt_notify.subscribe_next();
    local_rt
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(local_owner.clone()),
            },
            AppCommand::CreateSession {
                workspace_id: local_ws.clone(),
                session_id: local_sid.clone(),
                turn_id: TurnId("t-local".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "claude".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "local turn".to_string(),
            },
        )
        .await
        .expect("create local session");
    local_prompt.await;

    assert_eq!(
        local_rt
            .resolve_session_tool_invocation_context(
                &VerifiedPrincipal::AgentSession {
                    workspace_id: local_ws.clone(),
                    session_id: local_sid.clone(),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: Some(local_owner.clone()),
                },
                &local_ws,
                &local_sid,
            )
            .expect("local AgentSession matching account must succeed")
            .requester_user_id,
        local_owner
    );
    let local_missing = local_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::AgentSession {
                workspace_id: local_ws.clone(),
                session_id: local_sid.clone(),
                machine_id: MachineId("m-local".to_string()),
                account_id: None,
            },
            &local_ws,
            &local_sid,
        )
        .expect_err("local AgentSession without account must fail");
    assert_eq!(local_missing.kind, PortErrorKind::Unauthorized);
    let local_mismatch = local_rt
        .resolve_session_tool_invocation_context(
            &VerifiedPrincipal::AgentSession {
                workspace_id: local_ws.clone(),
                session_id: local_sid.clone(),
                machine_id: MachineId("m-local".to_string()),
                account_id: Some(UserId("local-host".to_string())),
            },
            &local_ws,
            &local_sid,
        )
        .expect_err("local AgentSession account mismatch must fail");
    assert_eq!(local_mismatch.kind, PortErrorKind::Forbidden);
}
