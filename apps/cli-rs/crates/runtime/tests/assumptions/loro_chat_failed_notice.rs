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
        })
    }
}

#[derive(Default)]
struct CapturingAcpState {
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
        let sink = Arc::clone(&self.sink);
        let reply = format!("acp-ok:{prompt}");
        tokio::spawn(async move {
            sink.on_acp_event(AcpInboundEvent::MessageChunk { text: reply });
            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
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
        self.state
            .launch_specs
            .lock()
            .expect("launch_specs")
            .push(spec.clone());
        Ok(Box::new(CapturingAcpSession {
            acp_sid: spec
                .resume_session_id
                .clone()
                .unwrap_or_else(|| "acp-chat-failed-1".to_string()),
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
    drop(rpc);
    drop(runtime);
    drop(hub);

    let reopened_hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("reopen");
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
    assert_eq!(prompts, vec!["run with valid private config".to_string()]);
    assert!(!prompts[0].contains("chat_failed"));
    assert!(!prompts[0].contains("Agent configuration could not be resolved"));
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
