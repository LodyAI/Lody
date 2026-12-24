use super::*;
use lody_app::{ApplicationService as _, McpSessionReadOutcome};
use lody_engine::{FlockProjectStore, LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpInboundEvent, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation,
    ProjectStorePort, PtyPort as _, SessionHistoryRpcPort, TerminalEventSink,
    TerminalOutboundEvent,
};
use lody_runtime::PortablePtyManager;
use lody_worktree::GitWorktreeManager;
use loro::{ExportMode, LoroDoc, LoroList, LoroMap};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use tokio::sync::watch;

struct StubNoticeArtifacts;

impl ArtifactRegistryPort for StubNoticeArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn ensure_installed(&self, _name: &str, _version: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "test noop"))
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        let (command, args) = match &cfg.custom_acp {
            Some(custom) => (custom.command.clone(), custom.args.clone()),
            None => (PathBuf::from("/bin/echo"), Vec::new()),
        };
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command,
            args,
            env: cfg.env.clone(),
            cwd: cwd.to_path_buf(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
}

#[derive(Clone)]
enum PromptBehavior {
    Normal,
    PartialCrash {
        text: String,
        path: String,
        error: String,
    },
}

#[derive(Default)]
struct CapturingAcpState {
    launch_seq: std::sync::atomic::AtomicUsize,
    prompt_behaviors: Mutex<std::collections::VecDeque<PromptBehavior>>,
    launch_specs: Mutex<Vec<AcpSpawnSpec>>,
    prompts: Mutex<Vec<String>>,
    prompt_seq_tx: watch::Sender<u64>,
}

struct CapturingAcpSession {
    acp_sid: String,
    state: Arc<CapturingAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for CapturingAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts
            .lock()
            .expect("prompts")
            .push(prompt.to_string());
        self.state.prompt_seq_tx.send_modify(|n| *n += 1);
        let behavior = self
            .state
            .prompt_behaviors
            .lock()
            .expect("prompt_behaviors")
            .pop_front()
            .unwrap_or(PromptBehavior::Normal);
        let sink = Arc::clone(&self.sink);
        let prompt_owned = prompt.to_string();
        tokio::spawn(async move {
            match behavior {
                PromptBehavior::Normal => {
                    sink.on_acp_event(AcpInboundEvent::MessageChunk {
                        text: format!("acp-ok:{prompt_owned}"),
                    });
                    sink.on_acp_event(AcpInboundEvent::PromptFinished {
                        stop_reason: "end_turn".to_string(),
                    });
                }
                PromptBehavior::PartialCrash { text, path, error } => {
                    sink.on_acp_event(AcpInboundEvent::ToolCallDetail {
                        tool_call_id: "tc-partial-1".to_string(),
                        title: Some(format!("Read {path}")),
                        status: "completed".to_string(),
                        kind: Some("read".to_string()),
                        raw_input: None,
                        raw_output: None,
                        content: None,
                        meta: None,
                        locations: vec![json!({ "path": path })],
                        tool_name: Some("Read".to_string()),
                    });
                    sink.on_acp_event(AcpInboundEvent::MessageChunk { text });
                    sink.on_acp_event(AcpInboundEvent::PromptFailed {
                        message: error,
                        failure: None,
                    });
                }
            }
        });
        Ok(())
    }

    fn steer(&self, _prompt: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }

    fn reply_permission(&self, _decision: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct CapturingAcpLauncher {
    state: Arc<CapturingAcpState>,
}

impl AcpLauncherPort for CapturingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        2
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        if let Some(title_session) = maybe_launch_test_title_session(spec, &sink) {
            return Ok(title_session);
        }
        self.state
            .launch_specs
            .lock()
            .expect("launch_specs")
            .push(spec.clone());
        let n = self
            .state
            .launch_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        Ok(Box::new(CapturingAcpSession {
            acp_sid: spec
                .resume_session_id
                .clone()
                .unwrap_or_else(|| format!("acp-chat-failed-{n}")),
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

struct NoopTerminalSink;

impl TerminalEventSink for NoopTerminalSink {
    fn on_terminal_event(&self, _event: TerminalOutboundEvent) {}
}

fn build_notice_runtime(
    hub: &Arc<LoroEngineHub>,
    data_dir: &Path,
    default_cwd: &Path,
    repos_root: &Path,
    machine_id: &str,
    acp_state: Arc<CapturingAcpState>,
) -> DaemonRuntime {
    let mid = MachineId(machine_id.to_string());
    let pty = PortablePtyManager::new();
    pty.register_sink(1, Arc::new(NoopTerminalSink));
    DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: default_cwd.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(hub))),
            history: Arc::new(lody_engine::RoostHistoryStore::new(Arc::clone(hub))),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FlockProjectStore::local(Arc::clone(hub))),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubNoticeArtifacts),
            acp: Arc::new(CapturingAcpLauncher { state: acp_state }),
            pty: Arc::new(pty),
            worktree: Arc::new(GitWorktreeManager::new(repos_root)),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(40),
    )
    .with_data_dir(data_dir.to_path_buf())
    .with_data_plane(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>)
}

fn seed_loro_session_meta(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    mid: &str,
    uid: &str,
    project: (&str, &Path),
    provider: (&str, &str, Option<&str>),
) {
    let (project_id, project_path) = project;
    let (cli_type, agent_type, default_agent_config_id) = provider;
    let meta_room_id = format!("session-{sid}");
    let mut meta_obj = json!({
        "id": sid,
        "machineId": mid,
        "userId": uid,
        "cliType": cli_type,
        "agentType": agent_type,
        "historyBackend": "loro",
        "project": {
            "kind": "local",
            "id": project_id,
            "localProjectId": project_id,
            "path": project_path.to_string_lossy(),
            "useWorktree": false,
        },
        "createdAt": "2026-12-12T09:00:00.000Z",
    });
    if let Some(cfg_id) = default_agent_config_id {
        meta_obj["agentConfigId"] = json!(cfg_id);
    }
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &meta_room_id], &json!(true)),
            (&["m", &meta_room_id], &meta_obj),
        ],
    )
    .expect("seed loro session meta");
}

#[allow(clippy::too_many_arguments)]
fn append_and_publish_loro_user_turn(
    hub: &LoroEngineHub,
    runtime: &DaemonRuntime,
    ws: &WorkspaceId,
    sid: &str,
    uid: &str,
    turn_id: &str,
    prompt: &str,
    cli_type: &str,
    agent_type: &str,
    agent_config_id: Option<&str>,
) {
    let doc_id = format!("session-{sid}");
    let room = DataPlaneRoom::Doc {
        doc_id: doc_id.clone(),
    };
    let doc = LoroDoc::new();
    if let Ok(existing) = hub.export_room_delta(ws, &room, None)
        && let Some(DataPlaneDelta::DocUpdate { data_base64 }) = existing.payload
    {
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data_base64)
            .expect("decode existing doc");
        doc.import(&bytes).expect("import existing doc");
    }
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let map = history.push_container(LoroMap::new()).expect("user map");
    map.insert("id", turn_id).unwrap();
    map.insert("role", "user").unwrap();
    map.insert("userId", uid).unwrap();
    map.insert("status", "pending").unwrap();
    map.insert("finished", true).unwrap();
    map.insert("read", false).unwrap();
    map.insert("timestamp", "2026-12-12T10:00:00.000Z").unwrap();
    map.insert_container("fileDiff", LoroList::new()).unwrap();
    let items = map.insert_container("items", LoroList::new()).unwrap();
    let item = items.push_container(LoroMap::new()).unwrap();
    item.insert("type", "text").unwrap();
    item.insert("text", prompt).unwrap();

    let mut input_cfg = json!({
        "prompt": prompt,
        "cliType": cli_type,
        "agentType": agent_type,
    });
    if let Some(cid) = agent_config_id {
        input_cfg["agentConfigId"] = json!(cid);
    }
    map.insert("inputConfig", serde_json_to_loro(&input_cfg))
        .unwrap();
    doc.commit();

    let delta = doc
        .export(ExportMode::updates(&before_vv))
        .expect("export user turn");
    hub.import_room_delta(
        ws,
        &room,
        DataPlaneDelta::DocUpdate {
            data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, delta),
        },
    )
    .expect("import user turn");

    hub.update_loro_session_meta_fields(
        ws,
        sid,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!(turn_id))]),
    )
    .expect("publish latestUserMsgId");
    runtime.notify_data_plane_room_changed(ws, &DataPlaneRoom::Doc { doc_id });
}

fn serde_json_to_loro(val: &Value) -> loro::LoroValue {
    match val {
        Value::Null => loro::LoroValue::Null,
        Value::Bool(b) => loro::LoroValue::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                loro::LoroValue::I64(i)
            } else {
                loro::LoroValue::Double(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => loro::LoroValue::String(s.clone().into()),
        Value::Array(arr) => loro::LoroValue::List(arr.iter().map(serde_json_to_loro).collect()),
        Value::Object(obj) => {
            let mut m = std::collections::HashMap::with_capacity(obj.len());
            for (k, v) in obj {
                m.insert(k.clone(), serde_json_to_loro(v));
            }
            loro::LoroValue::Map(m.into())
        }
    }
}

async fn wait_for_loro_turn_terminal(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
) -> String {
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if let Ok(Some(meta)) = hub.read_session_meta_entry(ws, sid)
                && meta.last_handled_user_msg_id.as_deref() == Some(turn_id)
                && meta.processing_user_msg_id.is_none()
                && let Ok(Some(status_val)) = hub.flock_get_value(
                    ws,
                    &DataPlaneRoom::Meta,
                    &["m", &format!("session-{sid}"), "status"],
                )
                && status_val.get("type").and_then(Value::as_str) == Some("idle")
                && let Ok(entries) = hub.read_loro_session_history_entries(ws, sid)
                && let Some(user_entry) = entries
                    .iter()
                    .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
                && let Some(status) = user_entry.get("status").and_then(Value::as_str)
                && matches!(status, "handled" | "failed" | "canceled")
            {
                return status.to_string();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        let meta = hub.read_session_meta_entry(ws, sid);
        let entries = hub.read_loro_session_history_entries(ws, sid);
        panic!(
            "timed out waiting for turn '{turn_id}' in '{sid}'; meta={meta:?}, entries={entries:?}"
        );
    })
}

fn turn_slice_entries<'a>(entries: &'a [Value], user_turn_id: &str) -> Vec<&'a Value> {
    let Some(start) = entries.iter().position(|e| {
        e.get("id").and_then(Value::as_str) == Some(user_turn_id)
            && e.get("role").and_then(Value::as_str) == Some("user")
    }) else {
        return Vec::new();
    };
    let mut out = vec![&entries[start]];
    for next in &entries[(start + 1)..] {
        if next.get("role").and_then(Value::as_str) == Some("user") {
            break;
        }
        out.push(next);
    }
    out
}

fn assert_turn_rejected_with_single_chat_failed_notice(
    rpc: &dyn SessionHistoryRpcPort,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
    forbidden_substrings: &[&str],
) {
    let read_all = rpc
        .read_history(ws, sid, &json!({ "kind": "readAll" }))
        .expect("readAll");
    let entries = read_all.result.as_array().expect("readAll array");
    let slice = turn_slice_entries(entries, turn_id);
    assert!(
        !slice.is_empty(),
        "user turn '{turn_id}' missing from session/history-read readAll"
    );
    assert_eq!(slice[0]["status"], "failed");
    assert_eq!(slice[0]["finished"], true);
    assert_eq!(slice[0]["read"], true);
    assert!(
        !slice
            .iter()
            .any(|e| e.get("role").and_then(Value::as_str) == Some("assistant")),
        "rejected pre-prompt turn '{turn_id}' must not create fake or active assistant entry: {slice:?}"
    );
    let notices: Vec<&&Value> = slice
        .iter()
        .filter(|e| {
            e.get("role").and_then(Value::as_str) == Some("system")
                && e.pointer("/items/0/type").and_then(Value::as_str) == Some("system_notice")
                && e.pointer("/items/0/name").and_then(Value::as_str) == Some("chat_failed")
        })
        .collect();
    assert_eq!(
        notices.len(),
        1,
        "rejected turn '{turn_id}' must have exactly one chat_failed notice in slice: {slice:?}"
    );
    let notice = notices[0];
    assert_eq!(notice["userTurnId"], turn_id);
    assert_eq!(
        notice["items"][0]["meta"]["reason"],
        "turn_pre_prompt_failed"
    );
    let msg = notice["items"][0]["meta"]["message"]
        .as_str()
        .expect("chat_failed message");
    assert!(
        msg.contains("Agent configuration could not be resolved; this turn was not started."),
        "unexpected chat_failed message for '{turn_id}': {msg}"
    );

    let turn_output = rpc
        .read_history(
            ws,
            sid,
            &json!({ "kind": "readTurnOutput", "userTurnId": turn_id }),
        )
        .expect("readTurnOutput");
    let out_rows = turn_output.result.as_array().expect("readTurnOutput array");
    assert!(
        out_rows.iter().any(|e| {
            e.get("role").and_then(Value::as_str) == Some("system")
                && e.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
                && e.pointer("/items/0/name").and_then(Value::as_str) == Some("chat_failed")
        }),
        "readTurnOutput for '{turn_id}' must surface durable chat_failed notice: {out_rows:?}"
    );

    let serialized = serde_json::to_string(entries).expect("serialize history");
    for secret in forbidden_substrings {
        assert!(
            !serialized.contains(secret),
            "history JSON leaked sensitive fragment '{secret}': {serialized}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_config_rejections_persist_visible_chat_failed_without_secrets_or_context_leak() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let repos_root = temp.path().join("repos");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();

    let ws = WorkspaceId("ws_chat_failed".to_string());
    let ws_corrupt = WorkspaceId("ws_chat_failed_corrupt".to_string());
    let mid = MachineId("m_chat_failed".to_string());
    let uid = "u_owner";
    let sid_str = "11111111-1111-4111-8111-111111111111";
    let sid = SessionId(sid_str.to_string());
    let sid_corrupt_str = "22222222-2222-4222-8222-222222222222";
    let sid_corrupt = SessionId(sid_corrupt_str.to_string());

    let private_cmd = "/opt/private-bin/secret-acp";
    let secret_key_name = "SECRET_LAUNCH_TOKEN";
    let secret_key_val = "sk-live-secret-99999999";

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
    // The first Machine Flock sync has completed.
    lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    )
    .expect("mark first sync");
    let project = FlockProjectStore::local(Arc::clone(&hub))
        .register_project("chat-failed-proj", &project_dir)
        .expect("register project");

    // 1. Valid custom config with private command & secret env (used only in follow-up valid turn)
    let saved_valid = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "31111111-1111-4111-8111-111111111111",
                "config": {
                    "id": "cfg-valid",
                    "machineId": mid.0,
                    "name": "Valid Secret Custom",
                    "cliType": "custom",
                    "agentType": "custom-chat",
                    "customAcp": {
                        "command": private_cmd,
                        "args": ["--acp-secret"],
                    },
                    "env": {
                        (secret_key_name): secret_key_val,
                    },
                },
            }),
        )
        .expect("save cfg-valid");
    assert_eq!(saved_valid["ok"], true);

    // 2. Deleted config
    let saved_del = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "31111111-1111-4111-8111-111111111112",
                "config": {
                    "id": "cfg-deleted",
                    "machineId": mid.0,
                    "name": "To Delete",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "env": { (secret_key_name): secret_key_val },
                },
            }),
        )
        .expect("save cfg-deleted");
    assert_eq!(saved_del["ok"], true);
    let listed = hub
        .control_machine_agents(&ws, json!({ "action": "list" }))
        .expect("list after save");
    let del_rev = listed["configs"]
        .as_array()
        .expect("configs")
        .iter()
        .find(|c| c["id"] == "cfg-deleted")
        .expect("cfg-deleted listed")["revision"]
        .clone();
    let del_ok = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "delete",
                "id": "cfg-deleted",
                "expectedRevision": del_rev,
                "operationId": "31111111-1111-4111-8111-111111111113",
            }),
        )
        .expect("delete cfg-deleted");
    assert_eq!(del_ok["ok"], true, "delete must succeed: {del_ok}");

    // 3. Ambiguous pair on custom/custom-ambig
    for (idx, cfg_id) in [(4u32, "cfg-ambig-1"), (5u32, "cfg-ambig-2")] {
        let res = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "save",
                    "expectedRevision": Value::Null,
                    "operationId": format!("31111111-1111-4111-8111-11111111111{idx}"),
                    "config": {
                        "id": cfg_id,
                        "machineId": mid.0,
                        "name": format!("Ambig {idx}"),
                        "cliType": "custom",
                        "agentType": "custom-ambig",
                        "customAcp": { "command": private_cmd, "args": [] },
                        "env": {},
                    },
                }),
            )
            .expect("save ambiguous");
        assert_eq!(res["ok"], true, "ambig save must succeed: {res}");
    }

    // 4. Shared Flock needsReview: true row and stale shared-only row (must never be resolved)
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
        &[
            (
                &["agentConfig", "cfg-needs-review"],
                &json!({
                    "id": "cfg-needs-review",
                    "machineId": mid.0,
                    "name": "Needs Review",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "needsReview": true,
                }),
            ),
            (
                &["agentConfig", "cfg-stale-flock"],
                &json!({
                    "id": "cfg-stale-flock",
                    "machineId": mid.0,
                    "name": "Stale Shared",
                    "cliType": "builtin",
                    "agentType": "codex",
                }),
            ),
        ],
    )
    .expect("seed shared flock rows");

    seed_loro_session_meta(
        &hub,
        &ws,
        sid_str,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("custom", "custom-chat", None),
    );

    // 5. Workspace with corrupt machine-agents.json
    let corrupt_file_key = hex::encode(Sha256::digest(
        format!(r#"["ordinary","{}"]"#, ws_corrupt.0).as_bytes(),
    ));
    let agent_configs_dir = data_dir.join("agent-configs");
    std::fs::create_dir_all(&agent_configs_dir).unwrap();
    std::fs::write(
        agent_configs_dir.join(format!("{corrupt_file_key}.json")),
        b"{not valid json",
    )
    .unwrap();
    seed_loro_session_meta(
        &hub,
        &ws_corrupt,
        sid_corrupt_str,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("builtin", "codex", Some("cfg-any")),
    );

    let acp_state = Arc::new(CapturingAcpState::default());
    let runtime = build_notice_runtime(
        &hub,
        &data_dir,
        &project_dir,
        &repos_root,
        &mid.0,
        Arc::clone(&acp_state),
    );
    let rpc = runtime.session_history_rpc().expect("session_history_rpc");

    let cases = [
        ("u_missing", "custom", "custom-chat", Some("cfg-missing")),
        ("u_deleted", "builtin", "codex", Some("cfg-deleted")),
        (
            "u_needs_review",
            "builtin",
            "codex",
            Some("cfg-needs-review"),
        ),
        ("u_stale_flock", "builtin", "codex", Some("cfg-stale-flock")),
        ("u_type_mismatch", "builtin", "codex", Some("cfg-valid")),
        ("u_ambiguous", "custom", "custom-ambig", None),
    ];

    let data_dir_str = data_dir.to_string_lossy().to_string();
    let temp_str = temp.path().to_string_lossy().to_string();
    let forbidden = [
        secret_key_val,
        secret_key_name,
        private_cmd,
        data_dir_str.as_str(),
        temp_str.as_str(),
    ];

    for (tid, cli, agent, cfg_id) in cases {
        append_and_publish_loro_user_turn(
            &hub,
            &runtime,
            &ws,
            sid_str,
            uid,
            tid,
            &format!("rejected prompt {tid}"),
            cli,
            agent,
            cfg_id,
        );
        assert_eq!(
            wait_for_loro_turn_terminal(&hub, &ws, sid_str, tid).await,
            "failed",
            "expected turn '{tid}' to fail (launched_specs={:?})",
            acp_state.launch_specs.lock().unwrap()
        );
        assert_turn_rejected_with_single_chat_failed_notice(
            rpc.as_ref(),
            &ws,
            &sid,
            tid,
            &forbidden,
        );
    }

    // Corrupt store rejection also persists chat_failed without leaking disk path.
    append_and_publish_loro_user_turn(
        &hub,
        &runtime,
        &ws_corrupt,
        sid_corrupt_str,
        uid,
        "u_corrupt",
        "rejected corrupt store",
        "builtin",
        "codex",
        Some("cfg-any"),
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws_corrupt, sid_corrupt_str, "u_corrupt").await,
        "failed",
        "expected u_corrupt to fail"
    );
    assert_turn_rejected_with_single_chat_failed_notice(
        rpc.as_ref(),
        &ws_corrupt,
        &sid_corrupt,
        "u_corrupt",
        &forbidden,
    );

    // Zero ACP launches on rejected turns.
    assert!(acp_state.launch_specs.lock().unwrap().is_empty());

    // Duplicate UpsertTurnSystemNotice for an already-failed turn must remain deduplicated.
    let dup_res = hub
        .mutate_loro_session_doc(
            &ws,
            sid_str,
            false,
            &LoroSessionDocMutation::UpsertTurnSystemNotice {
                notice_id: "duplicate-fallback-u_missing".to_string(),
                user_turn_id: Some("u_missing".to_string()),
                timestamp: "2026-12-12T10:05:00.000Z".to_string(),
                name: "chat_failed".to_string(),
                meta: json!({
                    "reason": "turn_pre_prompt_failed",
                    "message": "should not duplicate",
                }),
            },
        )
        .expect("dedup mutation");
    assert_eq!(dup_res, None);

    // MCP session_status surfaces lastTurnFailure reason/detail cleanly.
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let status_res = runtime
        .query_async(
            &caller,
            AppQuery::McpGetSessionStatuses {
                workspace_id: ws.clone(),
                session_ids: vec![sid_str.to_string()],
            },
        )
        .await
        .expect("mcp status query");
    let lody_app::AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
        payload: status_json,
    }) = status_res
    else {
        panic!("expected McpSessionRead Json");
    };
    let status_item = &status_json["items"][0]["value"];
    assert_eq!(status_item["execution"]["executionState"], "idle");
    assert!(
        status_item["execution"].get("activeTurnId").is_none(),
        "failed pre-prompt turn must leave no active turn: {status_item}"
    );
    assert_eq!(
        status_item["lastTurnFailure"]["reason"], "agent_crash",
        "unexpected status payload: {status_item}"
    );
    assert!(
        status_item["lastTurnFailure"]["detail"]
            .as_str()
            .is_some_and(|s| s.contains("Agent configuration could not be resolved"))
    );

    // Close and reopen hub + runtime: chat_failed notices survive restart in session/history-read.
    runtime.shutdown().await;
    drop(rpc);
    drop(runtime);
    hub.suspend_storage().await.expect("suspend hub");
    drop(hub);

    let reopened_hub = reopen_hub(&data_dir, mid.clone()).await;
    let reopened_acp = Arc::new(CapturingAcpState::default());
    let reopened_runtime = build_notice_runtime(
        &reopened_hub,
        &data_dir,
        &project_dir,
        &repos_root,
        &mid.0,
        Arc::clone(&reopened_acp),
    );
    let reopened_rpc = reopened_runtime
        .session_history_rpc()
        .expect("reopened rpc");
    for (tid, _, _, _) in cases {
        assert_turn_rejected_with_single_chat_failed_notice(
            reopened_rpc.as_ref(),
            &ws,
            &sid,
            tid,
            &forbidden,
        );
    }

    // Subsequent valid turn starts normally and does not inject chat_failed notice into ACP prompt.
    let prompt_rx = reopened_acp.prompt_seq_tx.subscribe();
    let _ = prompt_rx;
    append_and_publish_loro_user_turn(
        &reopened_hub,
        &reopened_runtime,
        &ws,
        sid_str,
        uid,
        "u_valid_after_fail",
        "run with valid private config",
        "custom",
        "custom-chat",
        Some("cfg-valid"),
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&reopened_hub, &ws, sid_str, "u_valid_after_fail").await,
        "handled"
    );

    let specs = reopened_acp.launch_specs.lock().unwrap().clone();
    assert_eq!(specs.len(), 1);
    assert_eq!(specs[0].command, PathBuf::from(private_cmd));
    assert_eq!(
        specs[0].env.get(secret_key_name).map(String::as_str),
        Some(secret_key_val)
    );
    let prompts = reopened_acp.prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    let prompt = &prompts[0];
    assert!(
        prompt.ends_with("=== Current Request ===\nrun with valid private config"),
        "expected switch handover prompt ending with current request, got: {prompt}"
    );
    assert_eq!(prompt.matches("run with valid private config").count(), 1);
    let (history_part, current_part) = prompt
        .split_once("=== Current Request ===")
        .expect("handover separator");
    assert!(
        history_part.contains("=== Previous Conversation Context ==="),
        "{history_part}"
    );
    assert!(
        history_part.contains("=== End of Previous Context ==="),
        "{history_part}"
    );
    assert!(
        !history_part.contains("[Assistant]"),
        "pre-prompt rejected turns without assistant output must not emit [Assistant]: {history_part}"
    );
    for (tid, _, _, _) in cases {
        let expected_user = format!("[User]\nrejected prompt {tid}");
        assert_eq!(
            history_part.matches(&expected_user).count(),
            1,
            "each visible session user turn must replay once as [User] background: {history_part}"
        );
    }
    assert_eq!(current_part.trim(), "run with valid private config");

    for marker in [
        "chat_failed",
        "turn_pre_prompt_failed",
        "Agent configuration could not be resolved",
        "Private Agent store unavailable",
        "cfg-",
    ] {
        assert!(
            !prompt.contains(marker),
            "handover prompt leaked forbidden diagnostic '{marker}': {prompt}"
        );
    }
    for secret in forbidden {
        assert!(
            !prompt.contains(secret),
            "handover prompt leaked sensitive value '{secret}': {prompt}"
        );
    }

    // Bound session parity with TS 3878436 (hasPriorCreateHistory / buildCreateHistoryReplay):
    // when session meta already binds cfg-valid without an acpSessionId yet, a prior rejected
    // turn (u_bound_reject) leaves lastHandledUserMsgId set while acpSessionId stays empty. The
    // next turn on the prebound cfg-valid (non-switch) replays prior visible user context once,
    // emits no agent_switched / resume_from_external_chat_history notice, leaks no diagnostics,
    // and follow-up turns on the established ACP session do not repeat the replay.
    let sid_bound_str = "55555555-5555-4555-8555-555555555555";
    seed_loro_session_meta(
        &reopened_hub,
        &ws,
        sid_bound_str,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("custom", "custom-chat", Some("cfg-valid")),
    );
    append_and_publish_loro_user_turn(
        &reopened_hub,
        &reopened_runtime,
        &ws,
        sid_bound_str,
        uid,
        "u_bound_reject",
        "rejected prompt on bound session",
        "custom",
        "custom-chat",
        Some("cfg-missing"),
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&reopened_hub, &ws, sid_bound_str, "u_bound_reject").await,
        "failed"
    );
    let bound_meta_after_reject = reopened_hub
        .read_session_meta_entry(&ws, sid_bound_str)
        .expect("read bound meta after reject")
        .expect("bound meta present");
    assert_eq!(
        bound_meta_after_reject.last_handled_user_msg_id.as_deref(),
        Some("u_bound_reject")
    );
    assert!(bound_meta_after_reject.acp_session_id.is_none());
    assert_eq!(reopened_acp.prompts.lock().unwrap().len(), 1);

    append_and_publish_loro_user_turn(
        &reopened_hub,
        &reopened_runtime,
        &ws,
        sid_bound_str,
        uid,
        "u_bound_valid",
        "run on prebound config without switch",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&reopened_hub, &ws, sid_bound_str, "u_bound_valid").await,
        "handled"
    );
    {
        let all_prompts = reopened_acp.prompts.lock().unwrap().clone();
        assert_eq!(all_prompts.len(), 2);
        let bound_prompt = &all_prompts[1];
        assert!(
            bound_prompt
                .ends_with("=== Current Request ===\nrun on prebound config without switch"),
            "expected create-history replay ending with current request, got: {bound_prompt}"
        );
        assert_eq!(
            bound_prompt
                .matches("run on prebound config without switch")
                .count(),
            1
        );
        let (bound_history, bound_current) = bound_prompt
            .split_once("=== Current Request ===")
            .expect("bound create replay separator");
        assert!(
            bound_history.contains("=== Previous Conversation Context ==="),
            "{bound_history}"
        );
        assert!(
            bound_history.contains("=== End of Previous Context ==="),
            "{bound_history}"
        );
        assert_eq!(
            bound_history
                .matches("[User]\nrejected prompt on bound session")
                .count(),
            1,
            "prior rejected user turn must replay once as visible [User] history: {bound_history}"
        );
        assert!(
            !bound_history.contains("[Assistant]"),
            "pre-prompt rejected turn without assistant output must not emit [Assistant]: {bound_history}"
        );
        assert_eq!(
            bound_current.trim(),
            "run on prebound config without switch"
        );
        for marker in [
            "chat_failed",
            "turn_pre_prompt_failed",
            "Agent configuration could not be resolved",
            "Private Agent store unavailable",
            "cfg-",
        ] {
            assert!(
                !bound_prompt.contains(marker),
                "bound create replay leaked diagnostic '{marker}': {bound_prompt}"
            );
        }
        for secret in forbidden {
            assert!(
                !bound_prompt.contains(secret),
                "bound create replay leaked private secret '{secret}': {bound_prompt}"
            );
        }
    }

    let bound_entries = reopened_hub
        .read_loro_session_history_entries(&ws, sid_bound_str)
        .expect("read bound session history");
    assert!(
        !bound_entries.iter().any(|e| {
            matches!(
                e.pointer("/items/0/name").and_then(Value::as_str),
                Some("agent_switched" | "resume_from_external_chat_history")
            )
        }),
        "non-switch prebound create replay must not emit agent_switched or resume_from_external_chat_history: {bound_entries:?}"
    );
    assert_eq!(
        bound_entries
            .iter()
            .filter(|e| e.pointer("/items/0/name").and_then(Value::as_str) == Some("chat_failed"))
            .count(),
        1
    );

    // Follow-up turn on the established bound session reuses the ACP session without repeating history.
    append_and_publish_loro_user_turn(
        &reopened_hub,
        &reopened_runtime,
        &ws,
        sid_bound_str,
        uid,
        "u_bound_followup",
        "follow up on prebound session",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&reopened_hub, &ws, sid_bound_str, "u_bound_followup").await,
        "handled"
    );
    let all_prompts = reopened_acp.prompts.lock().unwrap().clone();
    assert_eq!(all_prompts.len(), 3);
    assert_eq!(all_prompts[2], "follow up on prebound session");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn create_history_replay_preserves_first_turn_queue_and_non_duplicate_boundaries() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let repos_root = temp.path().join("repos");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();

    let ws = WorkspaceId("ws_create_replay_bounds".to_string());
    let mid = MachineId("m_create_replay_bounds".to_string());
    let uid = "u_bounds";

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
    let project = FlockProjectStore::local(Arc::clone(&hub))
        .register_project("bounds-proj", &project_dir)
        .expect("register project");

    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "32222222-2222-4222-8222-222222222201",
                "config": {
                    "id": "cfg-bound",
                    "machineId": mid.0,
                    "name": "Bound Config",
                    "cliType": "custom",
                    "agentType": "custom-chat",
                    "customAcp": { "command": "/opt/private/acp", "args": [] },
                    "env": {},
                },
            }),
        )
        .expect("save cfg-bound");
    assert_eq!(saved["ok"], true);

    let acp_state = Arc::new(CapturingAcpState::default());
    let runtime = build_notice_runtime(
        &hub,
        &data_dir,
        &project_dir,
        &repos_root,
        &mid.0,
        Arc::clone(&acp_state),
    );
    // Long timeout verifies fast paths never block normal fresh sessions or queued first turns.
    runtime.set_history_sync_timeout(Duration::from_secs(60));

    // 1. Truly first turn on a brand new session completes immediately without replay or notices.
    let sid_fresh = "66666666-6666-4666-8666-666666666601";
    seed_loro_session_meta(
        &hub,
        &ws,
        sid_fresh,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("custom", "custom-chat", Some("cfg-bound")),
    );
    append_and_publish_loro_user_turn(
        &hub,
        &runtime,
        &ws,
        sid_fresh,
        uid,
        "u_fresh_1",
        "truly first turn",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws, sid_fresh, "u_fresh_1").await,
        "handled"
    );
    assert_eq!(
        acp_state.prompts.lock().unwrap().as_slice(),
        ["truly first turn"]
    );

    // 2. Multi-request [u_m1, u_m2] + un-dispatched queued item q3 before first turn runs:
    //    must start u_m1 immediately without 60s sync wait and never replay u_m2/q3 into u_m1.
    let sid_multi = "66666666-6666-4666-8666-666666666602";
    seed_loro_session_meta(
        &hub,
        &ws,
        sid_multi,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("custom", "custom-chat", Some("cfg-bound")),
    );
    {
        let doc_id = format!("session-{sid_multi}");
        let room = DataPlaneRoom::Doc {
            doc_id: doc_id.clone(),
        };
        let doc = LoroDoc::new();
        let before_vv = doc.oplog_vv();
        let history = doc.get_list("history");
        for (tid, text) in [("u_m1", "multi request one"), ("u_m2", "multi request two")] {
            let map = history.push_container(LoroMap::new()).unwrap();
            map.insert("id", tid).unwrap();
            map.insert("role", "user").unwrap();
            map.insert("userId", uid).unwrap();
            map.insert("status", "pending").unwrap();
            map.insert("finished", true).unwrap();
            map.insert("read", false).unwrap();
            map.insert("timestamp", "2026-12-12T10:00:00.000Z").unwrap();
            map.insert_container("fileDiff", LoroList::new()).unwrap();
            let items = map.insert_container("items", LoroList::new()).unwrap();
            let item = items.push_container(LoroMap::new()).unwrap();
            item.insert("type", "text").unwrap();
            item.insert("text", text).unwrap();
            map.insert(
                "inputConfig",
                serde_json_to_loro(&json!({
                    "prompt": text,
                    "cliType": "custom",
                    "agentType": "custom-chat",
                })),
            )
            .unwrap();
        }
        let mq = doc.get_movable_list("mq");
        let q_item = mq.push_container(LoroMap::new()).unwrap();
        q_item.insert("task", "queued draft three").unwrap();
        q_item.insert("userTurnId", "q3").unwrap();
        q_item.insert("userId", uid).unwrap();
        doc.commit();
        let delta = doc.export(ExportMode::updates(&before_vv)).unwrap();
        hub.import_room_delta(
            &ws,
            &room,
            DataPlaneDelta::DocUpdate {
                data_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    delta,
                ),
            },
        )
        .unwrap();
        hub.update_loro_session_meta_fields(
            &ws,
            sid_multi,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!("u_m2")),
                (
                    "messageQueueUpdatedAt".to_string(),
                    json!(1_760_000_000_001_u64),
                ),
            ]),
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Doc { doc_id });
    }
    // The three turns run back to back, so only the last one is certain to be observed as the
    // last handled turn; the earlier two are checked in the history below.
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws, sid_multi, "q3").await,
        "handled"
    );
    let multi_prompts: Vec<String> = acp_state.prompts.lock().unwrap()[1..].to_vec();
    assert_eq!(
        multi_prompts,
        vec![
            "multi request one".to_string(),
            "multi request two".to_string(),
            "queued draft three".to_string(),
        ]
    );
    let multi_entries = hub
        .read_loro_session_history_entries(&ws, sid_multi)
        .expect("read multi entries");
    for turn_id in ["u_m1", "u_m2"] {
        assert!(
            multi_entries
                .iter()
                .any(|e| e["id"] == turn_id && e["status"] == "handled"),
            "{turn_id} must be handled: {multi_entries:?}"
        );
    }
    assert!(
        !multi_entries.iter().any(|e| {
            matches!(
                e.pointer("/items/0/name").and_then(Value::as_str),
                Some("agent_switched" | "resume_from_external_chat_history")
            )
        }),
        "fresh multi-request/queued flow must emit no handover/resume notice: {multi_entries:?}"
    );

    // 3. Prebound ID-less create with non-replayable prior handled signal proceeds best-effort.
    runtime.set_history_sync_timeout(Duration::from_millis(20));
    let sid_best_effort = "66666666-6666-4666-8666-666666666603";
    seed_loro_session_meta(
        &hub,
        &ws,
        sid_best_effort,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("custom", "custom-chat", Some("cfg-bound")),
    );
    hub.update_loro_session_meta_fields(
        &ws,
        sid_best_effort,
        &BTreeMap::from([(
            "lastHandledUserMsgId".to_string(),
            json!("u_unreplayable_prior"),
        )]),
    )
    .unwrap();
    append_and_publish_loro_user_turn(
        &hub,
        &runtime,
        &ws,
        sid_best_effort,
        uid,
        "u_best_effort",
        "best effort start without history",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws, sid_best_effort, "u_best_effort").await,
        "handled"
    );
    assert_eq!(
        acp_state.prompts.lock().unwrap().last().map(String::as_str),
        Some("best effort start without history")
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_config_rejection_preserves_existing_chat_failed_notice() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let repos_root = temp.path().join("repos");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();

    let ws = WorkspaceId("ws_roost_cf".to_string());
    let mid = MachineId("m_roost_cf".to_string());
    let sid = "33333333-3333-4333-8333-333333333333";

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
    let project = FlockProjectStore::local(Arc::clone(&hub))
        .register_project("roost-proj", &project_dir)
        .expect("register project");
    let meta_room_id = format!("session-{sid}");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &meta_room_id], &json!(true)),
            (
                &["m", &meta_room_id],
                &json!({
                    "id": sid,
                    "machineId": mid.0,
                    "userId": "u_roost",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "agentConfigId": "cfg-roost-missing",
                    "historyBackend": "roost",
                    "project": {
                        "kind": "local",
                        "id": project.project_id.0,
                        "localProjectId": project.project_id.0,
                        "path": project_dir.to_string_lossy(),
                        "useWorktree": false,
                    },
                }),
            ),
        ],
    )
    .expect("seed roost meta");
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "u_roost_1",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "roost fail turn" }],
        }),
    )
    .expect("seed roost turn");

    let runtime = build_notice_runtime(
        &hub,
        &data_dir,
        &project_dir,
        &repos_root,
        &mid.0,
        Arc::new(CapturingAcpState::default()),
    );
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: meta_room_id,
        },
    );

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(Some(meta)) = hub.read_session_meta_entry(&ws, sid)
                && meta.last_handled_user_msg_id.as_deref() == Some("u_roost_1")
                && let Ok(entries) = hub.roost_read_raw_entries(&ws, sid)
                && entries.iter().any(|e| {
                    e.pointer("/items/0/name").and_then(Value::as_str) == Some("chat_failed")
                })
            {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("roost turn must persist chat_failed notice");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_handover_replays_ts_visible_user_and_delivered_history_across_restarts() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let project_dir = temp.path().join("project");
    let repos_root = temp.path().join("repos");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();

    let ws = WorkspaceId("ws_handover_mixed".to_string());
    let mid = MachineId("m_handover_mixed".to_string());
    let uid = "u_owner";
    let sid = "44444444-4444-4444-8444-444444444444";

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
    let project = FlockProjectStore::local(Arc::clone(&hub))
        .register_project("handover-proj", &project_dir)
        .expect("register project");

    for (op_idx, cfg_id, name, cmd, secret) in [
        (1u32, "cfg-a", "Agent A", "/opt/private-bin/acp-a", "sec-a"),
        (2u32, "cfg-b", "Agent B", "/opt/private-bin/acp-b", "sec-b"),
    ] {
        let res = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "save",
                    "expectedRevision": Value::Null,
                    "operationId": format!("41111111-1111-4111-8111-11111111111{op_idx}"),
                    "config": {
                        "id": cfg_id,
                        "machineId": mid.0,
                        "name": name,
                        "cliType": "custom",
                        "agentType": "custom-chat",
                        "customAcp": { "command": cmd, "args": [] },
                        "env": { "AGENT_SECRET": secret },
                    },
                }),
            )
            .expect("save agent");
        assert_eq!(res["ok"], true);
    }

    seed_loro_session_meta(
        &hub,
        &ws,
        sid,
        &mid.0,
        uid,
        (&project.project_id.0, &project_dir),
        ("custom", "custom-chat", Some("cfg-a")),
    );

    let acp1 = Arc::new(CapturingAcpState::default());
    let rt1 = build_notice_runtime(
        &hub,
        &data_dir,
        &project_dir,
        &repos_root,
        &mid.0,
        Arc::clone(&acp1),
    );

    // 1. Delivered turn on cfg-a.
    append_and_publish_loro_user_turn(
        &hub,
        &rt1,
        &ws,
        sid,
        uid,
        "t_ok_1",
        "delivered turn on A",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws, sid, "t_ok_1").await,
        "handled"
    );

    // 2. Rejected turn before prompt (missing agentConfigId).
    append_and_publish_loro_user_turn(
        &hub,
        &rt1,
        &ws,
        sid,
        uid,
        "t_pre_reject",
        "rejected missing config input",
        "custom",
        "custom-chat",
        Some("cfg-deleted"),
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws, sid, "t_pre_reject").await,
        "failed"
    );

    // 3. Turn delivered to cfg-a that emits tool + partial reply before crashing mid-stream.
    acp1.prompt_behaviors
        .lock()
        .expect("behaviors")
        .push_back(PromptBehavior::PartialCrash {
            text: "partial A insight".to_string(),
            path: "src/real.rs".to_string(),
            error: "stream reset".to_string(),
        });
    append_and_publish_loro_user_turn(
        &hub,
        &rt1,
        &ws,
        sid,
        uid,
        "t_partial_crash",
        "partial work before stream crash",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub, &ws, sid, "t_partial_crash").await,
        "failed"
    );

    // Restart #1, then switch to cfg-b: preserves delivered Turn 1 & Turn 3 dialogue plus
    // visible user turn from Turn 2 without leaking notices, config ids, or secrets.
    rt1.shutdown().await;
    drop(rt1);
    hub.suspend_storage().await.expect("suspend hub");
    drop(hub);

    let hub2 = reopen_hub(&data_dir, mid.clone()).await;
    let acp2 = Arc::new(CapturingAcpState::default());
    let rt2 = build_notice_runtime(
        &hub2,
        &data_dir,
        &project_dir,
        &repos_root,
        &mid.0,
        Arc::clone(&acp2),
    );

    append_and_publish_loro_user_turn(
        &hub2,
        &rt2,
        &ws,
        sid,
        uid,
        "t_switch_b",
        "switch to cfg-b",
        "custom",
        "custom-chat",
        Some("cfg-b"),
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub2, &ws, sid, "t_switch_b").await,
        "handled"
    );

    {
        let specs2 = acp2.launch_specs.lock().unwrap().clone();
        assert_eq!(specs2.len(), 1);
        assert_eq!(specs2[0].command, PathBuf::from("/opt/private-bin/acp-b"));
        assert_eq!(
            specs2[0].env.get("AGENT_SECRET").map(String::as_str),
            Some("sec-b")
        );
        assert_eq!(specs2[0].resume_session_id, None);

        let prompts2 = acp2.prompts.lock().unwrap().clone();
        assert_eq!(prompts2.len(), 1);
        let p = &prompts2[0];
        let (history_part, current_part) =
            p.split_once("=== Current Request ===").expect("separator");
        assert!(
            history_part.contains("=== Previous Conversation Context ==="),
            "{history_part}"
        );
        assert!(
            history_part.contains("delivered turn on A"),
            "{history_part}"
        );
        assert!(
            history_part.contains("acp-ok:delivered turn on A"),
            "{history_part}"
        );
        assert_eq!(
            history_part
                .matches("[User]\nrejected missing config input")
                .count(),
            1,
            "{history_part}"
        );
        assert!(
            history_part.contains("partial work before stream crash"),
            "{history_part}"
        );
        assert!(history_part.contains("partial A insight"), "{history_part}");
        assert!(history_part.contains("[Tool: Read]"), "{history_part}");
        assert!(history_part.contains("src/real.rs"), "{history_part}");
        assert_eq!(current_part.trim(), "switch to cfg-b");

        for forbidden in [
            "chat_failed",
            "turn_pre_prompt_failed",
            "Agent configuration could not be resolved",
            "cfg-",
            "/opt/private-bin/acp-a",
            "sec-a",
        ] {
            assert!(
                !history_part.contains(forbidden),
                "leaked '{forbidden}' in history: {history_part}"
            );
        }
    }

    let entries2 = hub2
        .read_loro_session_history_entries(&ws, sid)
        .expect("read history after switch");
    let switch_notices: Vec<&Value> = entries2
        .iter()
        .filter(|e| e.pointer("/items/0/name").and_then(Value::as_str) == Some("agent_switched"))
        .collect();
    assert_eq!(switch_notices.len(), 1);
    assert_eq!(switch_notices[0]["id"], "agent-switched:t_switch_b");
    assert_eq!(switch_notices[0]["items"][0]["meta"]["messagesIncluded"], 5);

    // Restart #2, then continue on cfg-b: resumes ACP cleanly without duplicating handover replay.
    rt2.shutdown().await;
    drop(rt2);
    hub2.suspend_storage().await.expect("suspend hub2");
    drop(hub2);

    let hub3 = reopen_hub(&data_dir, mid).await;
    let acp3 = Arc::new(CapturingAcpState::default());
    let rt3 = build_notice_runtime(
        &hub3,
        &data_dir,
        &project_dir,
        &repos_root,
        "m_handover_mixed",
        Arc::clone(&acp3),
    );
    append_and_publish_loro_user_turn(
        &hub3,
        &rt3,
        &ws,
        sid,
        uid,
        "t_after_reopen",
        "continue after second restart",
        "custom",
        "custom-chat",
        None,
    );
    assert_eq!(
        wait_for_loro_turn_terminal(&hub3, &ws, sid, "t_after_reopen").await,
        "handled"
    );

    let specs3 = acp3.launch_specs.lock().unwrap().clone();
    assert_eq!(specs3.len(), 1);
    assert_eq!(specs3[0].command, PathBuf::from("/opt/private-bin/acp-b"));
    assert!(
        specs3[0].resume_session_id.is_some(),
        "post-switch restart must resume cfg-b ACP session"
    );
    let prompts3 = acp3.prompts.lock().unwrap().clone();
    assert_eq!(prompts3, vec!["continue after second restart".to_string()]);
}
