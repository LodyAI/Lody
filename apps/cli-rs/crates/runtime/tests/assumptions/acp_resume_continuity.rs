use super::*;
use lody_agent::StdioAcpLauncher;
use lody_app::VerifiedPrincipal;
use lody_engine::LoroEngineHub;
use lody_env::keys;
use lody_ports::{
    AcpFailure, AcpSessionPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    LoroPendingUserTurn, PortError, PortErrorKind, SessionId, SteerVerdict,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

fn flock_put_entries(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &DataPlaneRoom,
    entries: &[(&[&str], Value)],
) {
    let mut flock =
        flock::Flock::create(flock::FormatConfig::v1(), "peer-resume-test").expect("create flock");
    for (path, val) in entries {
        let key = path.iter().map(|s| json!(*s)).collect::<Vec<_>>();
        flock.put(key, val.clone(), None).expect("flock put");
    }
    let bundle = serde_json::to_value(flock.export_json(None, None, None)).expect("export");
    hub.import_room_delta(ws, room, DataPlaneDelta::FlockJson { bundle })
        .expect("import flock");
}

#[allow(clippy::too_many_arguments)]
fn seed_session_meta(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    mid: &str,
    agent_config_id: Option<&str>,
    cli_type: &str,
    agent_type: &str,
    acp_session_id: Option<&str>,
    latest_user_msg_id: Option<&str>,
    last_handled_user_msg_id: Option<&str>,
) {
    let room_id = format!("session-{sid}");
    let mut rows: Vec<(&[&str], Value)> = Vec::new();
    let e_key = ["e", room_id.as_str()];
    let id_key = ["m", room_id.as_str(), "id"];
    let mid_key = ["m", room_id.as_str(), "machineId"];
    let uid_key = ["m", room_id.as_str(), "userId"];
    let cli_key = ["m", room_id.as_str(), "cliType"];
    let agent_key = ["m", room_id.as_str(), "agentType"];
    let arch_key = ["m", room_id.as_str(), "isArchived"];
    let hist_key = ["m", room_id.as_str(), "historyBackend"];
    let cfg_key = ["m", room_id.as_str(), "agentConfigId"];
    let acp_key = ["m", room_id.as_str(), "acpSessionId"];
    let latest_key = ["m", room_id.as_str(), "latestUserMsgId"];
    let handled_key = ["m", room_id.as_str(), "lastHandledUserMsgId"];
    rows.push((&e_key, json!(true)));
    rows.push((&id_key, json!(sid)));
    rows.push((&mid_key, json!(mid)));
    rows.push((&uid_key, json!("u_host")));
    rows.push((&cli_key, json!(cli_type)));
    rows.push((&agent_key, json!(agent_type)));
    rows.push((&arch_key, json!(false)));
    rows.push((&hist_key, json!("roost")));
    if let Some(cid) = agent_config_id {
        rows.push((&cfg_key, json!(cid)));
    }
    if let Some(acp) = acp_session_id {
        rows.push((&acp_key, json!(acp)));
    }
    if let Some(tid) = latest_user_msg_id {
        rows.push((&latest_key, json!(tid)));
    }
    if let Some(hid) = last_handled_user_msg_id {
        rows.push((&handled_key, json!(hid)));
    }
    flock_put_entries(hub, ws, &DataPlaneRoom::Meta, &rows);
}

fn append_roost_user_turn(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    prompt: &str,
    agent_config_id: Option<&str>,
) {
    let mut input_cfg = serde_json::Map::new();
    input_cfg.insert("prompt".to_string(), json!(prompt));
    if let Some(cid) = agent_config_id {
        input_cfg.insert("agentConfigId".to_string(), json!(cid));
    }
    hub.roost_upsert_raw_entry(
        ws,
        sid,
        &json!({
            "id": turn_id,
            "role": "user",
            "userId": "u_host",
            "status": "pending",
            "timestamp": "2026-01-01T00:00:00.000Z",
            "items": [{ "type": "text", "text": prompt }],
            "inputConfig": Value::Object(input_cfg),
        }),
    )
    .expect("upsert roost user turn");
}

struct ResumePushSink(Arc<WatchSignal>);
impl DataPlanePushSink for ResumePushSink {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
        self.0.signal();
    }
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

struct ScriptedArtifacts {
    script: PathBuf,
    log_dir: PathBuf,
}

impl ArtifactRegistryPort for ScriptedArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        let log_file = self.log_dir.join(format!("{}.jsonl", cfg.id));
        let mut env = cfg.env.clone();
        env.insert(
            "ACP_TEST_LOG".to_string(),
            log_file.to_string_lossy().into_owned(),
        );
        Ok(AcpSpawnSpec {
            adapter_id: format!("custom:{}:{}", cfg.cli_type, cfg.agent_type),
            command: PathBuf::from("node"),
            args: vec![self.script.to_string_lossy().into_owned()],
            cwd: cwd.to_path_buf(),
            env,
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }

    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "stub"))
    }
}

fn read_meta_handled_status(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
) -> Option<(String, String)> {
    let meta_bundle = hub
        .export_room_delta(ws, &DataPlaneRoom::Meta, None)
        .expect("export meta");
    let DataPlaneDelta::FlockJson { bundle } = meta_bundle.payload? else {
        return None;
    };
    let room_id = format!("session-{sid}");
    let entries = bundle.get("entries")?.as_object()?;
    let handled_key = serde_json::to_string(&["m", &room_id, "lastHandledUserMsgId"]).ok()?;
    let status_key = serde_json::to_string(&["m", &room_id, "status"]).ok()?;
    let handled = entries.get(&handled_key)?.get("d")?.as_str()?.to_string();
    let status = entries
        .get(&status_key)?
        .get("d")?
        .get("type")?
        .as_str()?
        .to_string();
    Some((handled, status))
}

async fn wait_for_turn_settled(
    hub: &LoroEngineHub,
    push_sig: &WatchSignal,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
) {
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut rx = push_sig.subscribe();
        loop {
            if let Some((handled, status)) = read_meta_handled_status(hub, ws, sid)
                && handled == turn_id
                && status == "idle"
            {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    })
    .await
    .expect("timed out waiting for turn to settle");
}

fn build_mock_acp_script(path: &Path) {
    let script = r#"
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const logFile = process.env.ACP_TEST_LOG;
const mode = process.env.ACP_MODE || "v2_ok";
const newSid = process.env.ACP_NEW_SID || "acp-new-default";
const replyPrefix = process.env.ACP_REPLY_PREFIX || "reply";

function record(obj) {
  if (logFile && process.env.LODY_TITLE_AGENT !== "1") {
    appendFileSync(logFile, JSON.stringify(obj) + "\n");
  }
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function fail(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ method: msg.method, params: msg.params ?? null });

  if (msg.method === "initialize") {
    record({
      method: "process_identity",
      session: process.env.LODY_SESSION_ID,
      workspaceSession: process.env.LODY_WORKSPACE_SESSION_ID,
      parent: process.env.LODY_PARENT_SESSION_ID,
      openedBy: process.env.LODY_OPENED_BY_SESSION_ID,
      role: process.env.LODY_AGENT_ROLE_ID,
    });
    const reqVer = msg.params?.protocolVersion ?? 1;
    if (mode.startsWith("v1_")) {
      if (reqVer === 2) {
        fail(msg.id, -32022, "unsupported version", { supported: [1] });
        return;
      }
      const loadSession = mode !== "v1_no_load";
      reply(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession },
        agentInfo: { name: "mock-v1", version: "1.0" },
      });
      return;
    }
    reply(msg.id, {
      protocolVersion: 2,
      info: { name: "mock-v2", version: "2.0" },
      capabilities: {
        session: { resume: true },
        mcpTransports: { stdio: true, http: true },
      },
    });
    return;
  }

  if (msg.method === "session/resume" || msg.method === "session/load") {
    const sid = msg.params?.sessionId;
    if (mode === "v2_ok" || mode === "v1_load_ok") {
      reply(msg.id, { sessionId: sid });
      return;
    }
    if (mode === "v2_32001" || mode === "v1_load_32001") {
      fail(msg.id, -32001, "Session not found");
      return;
    }
    if (mode === "v2_32603_not_found") {
      fail(msg.id, -32603, "Internal error", { details: "Session not found" });
      return;
    }
    if (mode === "v1_load_32603_not_found") {
      fail(msg.id, -32603, "Session not found");
      return;
    }
    if (mode === "v2_32601") {
      fail(msg.id, -32601, "session/resume method not found");
      return;
    }
    if (mode === "v2_auth_32000" || mode === "v1_auth_32000") {
      fail(msg.id, -32000, "Authentication Required");
      return;
    }
    if (mode === "v2_internal_32603") {
      fail(msg.id, -32603, "Internal error");
      return;
    }
    if (mode === "v2_oauth_32603") {
      fail(msg.id, -32603, "Internal error", { details: "OAuth session expired" });
      return;
    }
    fail(msg.id, -32601, "Method not found");
    return;
  }

  if (msg.method === "session/new") {
    reply(msg.id, { sessionId: newSid });
    return;
  }

  if (msg.method === "session/close") {
    reply(msg.id, {});
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = Array.isArray(msg.params?.content)
      ? msg.params.content.map((b) => b.text || "").join("\n")
      : Array.isArray(msg.params?.prompt)
        ? msg.params.prompt.map((b) => b.text || "").join("\n")
        : "";
    record({ method: "prompt_body", sessionId: sid, text });
    if (mode.startsWith("v1_")) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `${replyPrefix} [${sid}]` },
            },
          },
        }) + "\n"
      );
      reply(msg.id, { stopReason: "end_turn" });
    } else {
      reply(msg.id, { messageId: msg.params?.idempotencyKey || "u-v2" });
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "state_update", state: "running" },
          },
        }) + "\n"
      );
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `${replyPrefix} [${sid}]` },
            },
          },
        }) + "\n"
      );
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
          },
        }) + "\n"
      );
    }
    return;
  }
});
"#;
    fs::write(path, script).expect("write mock acp script");
}

fn read_rpc_log(log_file: &Path) -> Vec<Value> {
    fs::read_to_string(log_file)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid log json"))
        .collect()
}

fn assert_process_identity(log: &[Value], expected: Value) {
    let mut records = log
        .iter()
        .filter(|row| row["method"] == "process_identity")
        .peekable();
    assert!(records.peek().is_some(), "missing ACP process identity");
    for row in records {
        assert_eq!(row, &expected);
    }
}

fn register_config(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    (cfg_id, agent_type, mode, new_sid, reply_prefix): (&str, &str, &str, &str, &str),
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid),
    };
    flock_put_entries(
        hub,
        ws,
        &mf_room,
        &[(
            &["agentConfig", cfg_id],
            json!({
                "id": cfg_id,
                "machineId": mid,
                "name": cfg_id,
                "cliType": "custom",
                "agentType": agent_type,
                "env": {
                    "LODY_WORKSPACE_SESSION_ID": "stale-config-owner",
                    "LODY_PARENT_SESSION_ID": "stale-config-parent",
                    "ACP_MODE": mode,
                    "ACP_NEW_SID": new_sid,
                    "ACP_REPLY_PREFIX": reply_prefix,
                }
            }),
        )],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acp_restart_fallback_matrix_across_v1_v2_auth_internal_and_hot_switch() {
    let temp = tempfile::tempdir().expect("temp dir");
    let script = temp.path().join("mock-acp.mjs");
    let log_dir = temp.path().join("rpc-logs");
    fs::create_dir_all(&log_dir).expect("create log dir");
    build_mock_acp_script(&script);

    let proj_dir = temp.path().join("project");
    fs::create_dir_all(&proj_dir).expect("proj dir");
    fs::write(proj_dir.join("README.md"), "hello\n").expect("readme");

    let mid = MachineId("m_resume_stdio".to_string());
    let ws = WorkspaceId("ws_resume_stdio".to_string());
    let hub =
        LoroEngineHub::open_dir(temp.path().join("engine"), mid.clone()).expect("open engine hub");
    let push_sig = Arc::new(WatchSignal::default());

    flock_put_entries(
        &hub,
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
        &[(
            &["localProject", "proj-1", "path"],
            json!(proj_dir.to_string_lossy()),
        )],
    );

    let configs = [
        ("cfg-v2-ok", "cfg-v2-ok", "v2_ok", "acp-v2-unused", "v2ok"),
        (
            "cfg-v1-load-ok",
            "cfg-v1-load-ok",
            "v1_load_ok",
            "acp-v1-unused",
            "v1ok",
        ),
        (
            "cfg-v1-noload",
            "cfg-v1-noload",
            "v1_no_load",
            "acp-v1-noload-new",
            "v1noload",
        ),
        (
            "cfg-v1-32001",
            "cfg-v1-32001",
            "v1_load_32001",
            "acp-v1-32001-new",
            "v1_32001",
        ),
        (
            "cfg-v2-32001",
            "cfg-v2-32001",
            "v2_32001",
            "acp-v2-32001-new",
            "v2_32001",
        ),
        (
            "cfg-v2-32601",
            "cfg-v2-32601",
            "v2_32601",
            "acp-v2-32601-new",
            "v2_32601",
        ),
        (
            "cfg-auth-32000",
            "cfg-auth-32000",
            "v2_auth_32000",
            "acp-never-new",
            "never",
        ),
        (
            "cfg-v1-auth-32000",
            "cfg-v1-auth-32000",
            "v1_auth_32000",
            "acp-never-new-v1",
            "never",
        ),
        (
            "cfg-int-32603",
            "cfg-int-32603",
            "v2_internal_32603",
            "acp-never-new",
            "never",
        ),
        (
            "cfg-oauth-32603",
            "cfg-oauth-32603",
            "v2_oauth_32603",
            "acp-never-new-oauth",
            "never",
        ),
        (
            "cfg-v2-32603-nf",
            "cfg-v2-32603-nf",
            "v2_32603_not_found",
            "acp-v2-32603-nf-new",
            "v2_32603_nf",
        ),
        (
            "cfg-v1-32603-nf",
            "cfg-v1-32603-nf",
            "v1_load_32603_not_found",
            "acp-v1-32603-nf-new",
            "v1_32603_nf",
        ),
        (
            "cfg-switch-b",
            "cfg-v2-32001",
            "v2_32001",
            "acp-b-1",
            "switchB",
        ),
    ];
    for spec in configs {
        register_config(&hub, &ws, &mid.0, spec);
    }

    // Simulate a daemon started from another Session without changing the test process.
    let host_env = BTreeMap::from([
        (
            keys::PATH.to_string(),
            lody_env::env_var_trimmed(keys::PATH).expect("node PATH"),
        ),
        (
            keys::HOME.to_string(),
            temp.path().to_string_lossy().into_owned(),
        ),
        (
            keys::LODY_SESSION_ID.to_string(),
            "host-session".to_string(),
        ),
        (
            keys::LODY_OPENED_BY_SESSION_ID.to_string(),
            "host-opener".to_string(),
        ),
        (
            keys::LODY_AGENT_ROLE_ID.to_string(),
            "host-role".to_string(),
        ),
    ]);
    let agent_env_builder = move |_: &Path| host_env.clone();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: proj_dir.clone(),
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(RecordingInbox::default()),
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(ScriptedArtifacts {
                script: script.clone(),
                log_dir: log_dir.clone(),
            }),
            acp: Arc::new(StdioAcpLauncher::default()),
            agent_env_builder: Arc::new(agent_env_builder.clone()),
            worktree: Arc::new(RecordingWorktree::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_data_plane_push_sink(Arc::new(ResumePushSink(Arc::clone(&push_sig))));

    let drive_turn = |sid: &str, tid: &str, prompt: &str, cfg_id: Option<&str>| {
        append_roost_user_turn(&hub, &ws, sid, tid, prompt, cfg_id);
        hub.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("latestUserMsgId".to_string(), json!(tid))]),
        )
        .expect("update latest");
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    };

    // 1. Existing ACP found & resume (V2) / load (V1) succeeds: keep old ID and send ONLY current prompt.
    for (sid, cfg_id, old_acp) in [
        ("s-v2-ok", "cfg-v2-ok", "acp-keep-v2"),
        ("s-v1-ok", "cfg-v1-load-ok", "acp-keep-v1"),
    ] {
        seed_session_meta(
            &hub,
            &ws,
            sid,
            &mid.0,
            Some(cfg_id),
            "custom",
            cfg_id,
            Some(old_acp),
            None,
            Some("t0"),
        );
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({ "id": "t0", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "prior u0" }] }),
        )
        .expect("u0");
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({ "id": "assistant-t0", "role": "assistant", "finished": true, "items": [{ "type": "text", "text": "prior a0" }] }),
        )
        .expect("a0");

        if sid == "s-v1-ok" {
            hub.update_loro_session_meta_fields(
                &ws,
                sid,
                &BTreeMap::from([
                    ("parentSessionId".to_string(), json!("s-v2-ok")),
                    ("openedBySessionId".to_string(), json!("other-opener")),
                    ("agentRoleId".to_string(), json!("role-1")),
                ]),
            )
            .unwrap();
        }
        drive_turn(sid, "t1", "turn 1 only", None);
        wait_for_turn_settled(&hub, &push_sig, &ws, sid, "t1").await;

        let meta = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
        assert_eq!(meta.acp_session_id.as_deref(), Some(old_acp));
        let history = hub.roost_read_raw_entries(&ws, sid).unwrap();
        assert!(
            !history.iter().any(|e| {
                e["items"][0]["name"].as_str() == Some("resume_from_external_chat_history")
            }),
            "successful resume/load must not write fallback notice"
        );
        let log = read_rpc_log(&log_dir.join(format!("{cfg_id}.jsonl")));
        let expected = if sid == "s-v1-ok" {
            json!({"method":"process_identity", "session":sid, "workspaceSession":"s-v2-ok",
                   "parent":"s-v2-ok", "openedBy":"other-opener", "role":"role-1"})
        } else {
            json!({"method":"process_identity", "session":sid, "workspaceSession":sid})
        };
        assert_process_identity(&log, expected);
        let prompts: Vec<&str> = log
            .iter()
            .filter(|v| v["method"] == "prompt_body")
            .filter_map(|v| v["text"].as_str())
            .collect();
        assert_eq!(prompts, vec!["turn 1 only"]);
        assert!(!log.iter().any(|v| v["method"] == "session/new"));
    }

    // The same machine and config can start an unrelated Session in another workspace.
    let other = WorkspaceId("ws-other".to_string());
    let other_sid = "s-other";
    let shared_log = log_dir.join("cfg-v2-ok.jsonl");
    let prior = read_rpc_log(&shared_log).len();
    register_config(&hub, &other, &mid.0, configs[0]);
    seed_session_meta(
        &hub,
        &other,
        other_sid,
        &mid.0,
        Some("cfg-v2-ok"),
        "custom",
        "cfg-v2-ok",
        None,
        None,
        None,
    );
    append_roost_user_turn(&hub, &other, other_sid, "first", "other workspace", None);
    hub.update_loro_session_meta_fields(
        &other,
        other_sid,
        &BTreeMap::from([
            ("latestUserMsgId".to_string(), json!("first")),
            ("openedBySessionId".to_string(), json!("opener-only")),
        ]),
    )
    .unwrap();
    runtime.notify_data_plane_room_changed(&other, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &other, other_sid, "first").await;
    assert_process_identity(
        &read_rpc_log(&shared_log)[prior..],
        json!({
            "method":"process_identity", "session":other_sid, "workspaceSession":other_sid,
            "openedBy":"opener-only"
        }),
    );

    // 2. Fallback to new ACP session on v1 no-load, v1 -32001, v2 -32001, v2 -32601,
    //    and definitive "Session not found" -32603 (v1/v2).
    for (sid, cfg_id, old_acp, expected_new_acp) in [
        (
            "s-v1-noload",
            "cfg-v1-noload",
            "acp-old-noload",
            "acp-v1-noload-new",
        ),
        (
            "s-v1-32001",
            "cfg-v1-32001",
            "acp-old-v1-32001",
            "acp-v1-32001-new",
        ),
        (
            "s-v2-32001",
            "cfg-v2-32001",
            "acp-old-v2-32001",
            "acp-v2-32001-new",
        ),
        (
            "s-v2-32601",
            "cfg-v2-32601",
            "acp-old-v2-32601",
            "acp-v2-32601-new",
        ),
        (
            "s-v2-32603-nf",
            "cfg-v2-32603-nf",
            "acp-old-v2-32603-nf",
            "acp-v2-32603-nf-new",
        ),
        (
            "s-v1-32603-nf",
            "cfg-v1-32603-nf",
            "acp-old-v1-32603-nf",
            "acp-v1-32603-nf-new",
        ),
    ] {
        seed_session_meta(
            &hub,
            &ws,
            sid,
            &mid.0,
            Some(cfg_id),
            "custom",
            cfg_id,
            Some(old_acp),
            None,
            Some("t1"),
        );
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({ "id": "t1", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "question one" }] }),
        )
        .expect("u1");
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({
                "id": "assistant-t1",
                "role": "assistant",
                "finished": true,
                "items": [
                    { "type": "thought", "text": "invisible thought secret" },
                    { "type": "text", "text": "answer one" },
                    {
                        "type": "tool_call",
                        "toolName": "stale_tool",
                        "status": "waiting_permission",
                        "permissionRequest": { "requestId": "perm-stale" }
                    },
                    {
                        "type": "tool_call",
                        "toolName": "bash",
                        "kind": "edit",
                        "status": "completed",
                        "rawInput": { "cmd": "secret-cmd" },
                        "rawOutput": { "stdout": "raw-output" },
                        "locations": [{ "path": "src/main.rs" }]
                    }
                ]
            }),
        )
        .expect("a1");

        drive_turn(sid, "t2", "turn 2 new question", None);
        wait_for_turn_settled(&hub, &push_sig, &ws, sid, "t2").await;

        let meta = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
        assert_eq!(meta.acp_session_id.as_deref(), Some(expected_new_acp));

        let entries = hub.roost_read_raw_entries(&ws, sid).unwrap();
        let notices: Vec<&Value> = entries
            .iter()
            .filter(|e| {
                e["role"] == "system"
                    && e["items"][0]["type"] == "system_notice"
                    && e["items"][0]["name"] == "resume_from_external_chat_history"
            })
            .collect();
        assert_eq!(
            notices.len(),
            1,
            "{cfg_id} fallback must write resume_from_external_chat_history notice: {entries:?}"
        );
        assert_eq!(notices[0]["items"][0]["meta"]["thinkingOmitted"], true);
        assert_eq!(notices[0]["items"][0]["meta"]["terminalOmitted"], true);

        let log = read_rpc_log(&log_dir.join(format!("{cfg_id}.jsonl")));
        let prompts: Vec<&str> = log
            .iter()
            .filter(|v| v["method"] == "prompt_body")
            .filter_map(|v| v["text"].as_str())
            .collect();
        assert_eq!(prompts.len(), 1);
        let first_prompt = prompts[0];
        let (replay_section, current_section) = first_prompt
            .split_once("=== Current Request ===")
            .expect("replay separator on fallback prompt");
        assert!(
            replay_section.contains("question one")
                && replay_section.contains("answer one")
                && !replay_section.contains("turn 2 new question")
                && !replay_section.contains("invisible thought secret")
                && !replay_section.contains("stale_tool")
                && !replay_section.contains("perm-stale")
                && !replay_section.contains("raw-output"),
            "{cfg_id} replay violated boundaries: {replay_section}"
        );
        assert_eq!(current_section.trim(), "turn 2 new question");

        // Turn 3 reusing same new ACP ID must send only Turn 3 and keep single resume notice.
        drive_turn(sid, "t3", "turn 3 reuse new", None);
        wait_for_turn_settled(&hub, &push_sig, &ws, sid, "t3").await;
        let log3 = read_rpc_log(&log_dir.join(format!("{cfg_id}.jsonl")));
        let prompts3: Vec<&str> = log3
            .iter()
            .filter(|v| v["method"] == "prompt_body")
            .filter_map(|v| v["text"].as_str())
            .collect();
        assert_eq!(prompts3.len(), 2);
        assert_eq!(prompts3[1], "turn 3 reuse new");
    }

    // 3. -32000 AuthRequired and internal/auth -32603 errors MUST NEVER call session/new, keep old ID, fail turn.
    for (sid, cfg_id, old_acp) in [
        ("s-auth-32000", "cfg-auth-32000", "acp-keep-auth"),
        ("s-v1-auth-32000", "cfg-v1-auth-32000", "acp-keep-v1-auth"),
        ("s-int-32603", "cfg-int-32603", "acp-keep-internal"),
        ("s-oauth-32603", "cfg-oauth-32603", "acp-keep-oauth-32603"),
    ] {
        seed_session_meta(
            &hub,
            &ws,
            sid,
            &mid.0,
            Some(cfg_id),
            "custom",
            cfg_id,
            Some(old_acp),
            None,
            Some("t0"),
        );
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({ "id": "t0", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "prior u0" }] }),
        )
        .expect("u0");
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({ "id": "assistant-t0", "role": "assistant", "finished": true, "items": [{ "type": "text", "text": "prior a0" }] }),
        )
        .expect("a0");

        drive_turn(sid, "t1", "must fail closed", None);
        wait_for_turn_settled(&hub, &push_sig, &ws, sid, "t1").await;

        let meta = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
        assert_eq!(meta.acp_session_id.as_deref(), Some(old_acp));
        let log = read_rpc_log(&log_dir.join(format!("{cfg_id}.jsonl")));
        assert!(
            !log.iter().any(|v| v["method"] == "session/new"),
            "{cfg_id} must NEVER open session/new: {log:?}"
        );
        let entries = hub.roost_read_raw_entries(&ws, sid).unwrap();
        let t1 = entries.iter().find(|e| e["id"] == "t1").unwrap();
        assert_eq!(t1["status"], "failed");
        assert!(!entries.iter().any(|e| {
            e["items"][0]["name"].as_str() == Some("resume_from_external_chat_history")
        }));
    }

    // 4. Cross-interaction: v2 -32001 restart fallback -> hot switch A->B -> restart fallback after switch.
    let entries_cross_before = read_rpc_log(&log_dir.join("cfg-switch-b.jsonl")).len();
    assert_eq!(entries_cross_before, 0);
    drive_turn(
        "s-v2-32001",
        "t4-switch-b",
        "hot switch to B after resume fallback",
        Some("cfg-switch-b"),
    );
    wait_for_turn_settled(&hub, &push_sig, &ws, "s-v2-32001", "t4-switch-b").await;
    let cross_meta = hub
        .read_session_meta_entry(&ws, "s-v2-32001")
        .unwrap()
        .unwrap();
    assert_eq!(cross_meta.agent_config_id.as_deref(), Some("cfg-switch-b"));
    assert_eq!(cross_meta.acp_session_id.as_deref(), Some("acp-b-1"));
    let cross_log = read_rpc_log(&log_dir.join("cfg-switch-b.jsonl"));
    assert!(!cross_log.iter().any(|v| v["method"] == "session/resume"));
    let cross_prompt = cross_log
        .iter()
        .find(|v| v["method"] == "prompt_body")
        .and_then(|v| v["text"].as_str())
        .expect("switch B prompt");
    assert!(
        cross_prompt.contains("question one")
            && cross_prompt.contains("answer one")
            && cross_prompt.contains("turn 2 new question")
            && cross_prompt.contains("turn 3 reuse new")
            && cross_prompt.contains("hot switch to B after resume fallback"),
        "hot switch after resume fallback must carry full prior conversation: {cross_prompt}"
    );
    let cross_entries = hub.roost_read_raw_entries(&ws, "s-v2-32001").unwrap();
    assert!(
        cross_entries
            .iter()
            .any(|e| e["id"] == "agent-switched:t4-switch-b"
                && e["items"][0]["name"] == "agent_switched")
    );
    assert_eq!(
        cross_entries
            .iter()
            .filter(|e| e["items"][0]["name"] == "resume_from_external_chat_history")
            .count(),
        1
    );

    // Simulate restart after hot switch: archive/evict warm B slot via restart recovery & switch B config to fail -32001 on acp-b-1,
    // instead drive another session after hot switch -> simulate fresh daemon runtime on same data dir!
    runtime.shutdown().await;

    let runtime2 = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: proj_dir.clone(),
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(RecordingInbox::default()),
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(ScriptedArtifacts {
                script: script.clone(),
                log_dir: log_dir.clone(),
            }),
            acp: Arc::new(StdioAcpLauncher::default()),
            agent_env_builder: Arc::new(agent_env_builder.clone()),
            worktree: Arc::new(RecordingWorktree::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime2.set_data_plane_push_sink(Arc::new(ResumePushSink(Arc::clone(&push_sig))));

    // Turn 5 on runtime2 restarts ACP for cfg-switch-b (acp-b-1 returns -32001 -> new session acp-b-1 with replay!).
    register_config(
        &hub,
        &ws,
        &mid.0,
        (
            "cfg-switch-b",
            "cfg-v2-32001",
            "v2_32001",
            "acp-b-2-after-restart",
            "switchB2",
        ),
    );
    append_roost_user_turn(
        &hub,
        &ws,
        "s-v2-32001",
        "t5-post-switch-restart",
        "turn 5 after switch restart",
        None,
    );
    hub.update_loro_session_meta_fields(
        &ws,
        "s-v2-32001",
        &BTreeMap::from([(
            "latestUserMsgId".to_string(),
            json!("t5-post-switch-restart"),
        )]),
    )
    .expect("update latest t5");
    runtime2.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &ws, "s-v2-32001", "t5-post-switch-restart").await;

    let meta5 = hub
        .read_session_meta_entry(&ws, "s-v2-32001")
        .unwrap()
        .unwrap();
    assert_eq!(meta5.agent_config_id.as_deref(), Some("cfg-switch-b"));
    assert_eq!(
        meta5.acp_session_id.as_deref(),
        Some("acp-b-2-after-restart")
    );
    let entries5 = hub.roost_read_raw_entries(&ws, "s-v2-32001").unwrap();
    assert_eq!(
        entries5
            .iter()
            .filter(|e| e["items"][0]["name"] == "resume_from_external_chat_history")
            .count(),
        2,
        "restart fallback after hot switch must write resume_from_external_chat_history notice: {entries5:?}"
    );
    assert_eq!(
        entries5
            .iter()
            .filter(|e| e["items"][0]["name"] == "agent_switched")
            .count(),
        1
    );
    let log_b5 = read_rpc_log(&log_dir.join("cfg-switch-b.jsonl"));
    assert_process_identity(
        &log_b5,
        json!({
            "method":"process_identity", "session":"s-v2-32001", "workspaceSession":"s-v2-32001"
        }),
    );
    let prompts_b5: Vec<&str> = log_b5
        .iter()
        .filter(|v| v["method"] == "prompt_body")
        .filter_map(|v| v["text"].as_str())
        .collect();
    assert_eq!(prompts_b5.len(), 2);
    assert!(
        prompts_b5[1].contains("hot switch to B after resume fallback")
            && prompts_b5[1].contains("turn 5 after switch restart")
            && !prompts_b5[1].contains("invisible thought secret")
            && !prompts_b5[1].contains("stale_tool"),
        "post-switch restart replay must preserve prior turns without leaks: {}",
        prompts_b5[1]
    );

    runtime2.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn completed_synced_inputs_survive_rust_restart_and_node_rollback() {
    use lody_sqlite::{SqliteDataLayout, SqliteStore};

    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("mock-acp.mjs");
    build_mock_acp_script(&script);
    let mid = MachineId("machine-rollback".into());
    let ws = WorkspaceId("workspace-rollback".into());
    let sid = SessionId("session-rollback".into());
    let layout = SqliteDataLayout::with_machine_id(temp.path(), &mid.0);
    let hub = LoroEngineHub::open_dir(temp.path().join("engine"), mid.clone()).unwrap();
    let cfg = "cfg-rollback";
    register_config(
        &hub,
        &ws,
        &mid.0,
        (cfg, cfg, "v2_ok", "acp-rollback", "answer"),
    );
    seed_session_meta(
        &hub,
        &ws,
        &sid.0,
        &mid.0,
        Some(cfg),
        "custom",
        cfg,
        None,
        None,
        None,
    );
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([("historyBackend".into(), json!("loro"))]),
    )
    .unwrap();

    for tid in ["first", "second"] {
        let push = Arc::new(WatchSignal::default());
        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd: temp.path().to_owned(),
                engine: Arc::new(TestEngine::default()),
                history: Arc::new(MemoryHistory::default()),
                inbox: Arc::new(SqliteStore::open(layout.clone()).unwrap()),
                projects: Arc::new(FixedProjects),
                diff_store: Arc::new(RecordingDiff::default()),
                artifacts: Arc::new(ScriptedArtifacts {
                    script: script.clone(),
                    log_dir: temp.path().to_owned(),
                }),
                acp: Arc::new(StdioAcpLauncher::default()),
                worktree: Arc::new(RecordingWorktree::default()),
                ..crate::support::noop_deps(mid.clone())
            },
            Duration::from_millis(50),
        )
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        runtime.set_data_plane_push_sink(Arc::new(ResumePushSink(Arc::clone(&push))));
        hub.mutate_loro_session_doc(
            &ws,
            &sid.0,
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: tid.into(),
                user_id: "u_host".into(),
                author: None,
                status: "pending".into(),
                text: tid.into(),
                items: None,
                input_config: json!({"prompt": tid}),
                timestamp: "2026-01-01T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        hub.update_loro_session_meta_fields(
            &ws,
            &sid.0,
            &BTreeMap::from([("latestUserMsgId".into(), json!(tid))]),
        )
        .unwrap();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
        wait_for_turn_settled(&hub, &push, &ws, &sid.0, tid).await;
        let history = hub.read_history_entries(&ws, &sid.0, false).unwrap();
        assert!(
            history
                .iter()
                .any(|e| e["id"] == tid && e["status"] == "handled")
        );
        let answer = history
            .iter()
            .find(|e| e["userTurnId"] == tid && e["endedAt"].is_number())
            .unwrap();
        // The exact release must already be readable by another connection at idle.
        let db = rusqlite::Connection::open(layout.operations_db()).unwrap();
        let release: String = db
            .query_row(
                "SELECT outcome FROM inbox_releases WHERE workspace_id=?1 AND session_id=?2
                 AND user_id='u_host' AND execution_id=?3",
                [
                    ws.0.as_str(),
                    sid.0.as_str(),
                    answer["id"].as_str().unwrap(),
                ],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(release, "normal");
        runtime.shutdown().await;
    }

    let log = read_rpc_log(&temp.path().join("cfg-rollback.jsonl"));
    let prompts: Vec<_> = log
        .iter()
        .filter(|row| row["method"] == "prompt_body")
        .map(|row| row["text"].as_str().unwrap())
        .collect();
    assert_eq!(prompts, ["first", "second"]);
    // Node can observe the first pending row before its history updates. Its
    // inputEnded check must still reject it after lastHandled advances.
    let db = rusqlite::Connection::open(layout.operations_db()).unwrap();
    let mut query = db
        .prepare(
            "SELECT input_id FROM inbox_inputs WHERE workspace_id=? AND session_id=?
             AND user_id='u_host' AND finished=1 AND canceled=0 ORDER BY input_id",
        )
        .unwrap();
    let ended = query
        .query_map([&ws.0, &sid.0], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(ended, ["first", "second"]);
}

#[derive(Default)]
struct SyncBarrierAcpState {
    strict_resumes: Mutex<Vec<String>>,
    new_launches: AtomicUsize,
    prompts: Mutex<Vec<(String, String)>>,
    strict_resume_hit: WatchSignal,
    /// Monotonic clock reads, and their count when each strict resume was attempted.
    mono_reads: OnceLock<tokio::sync::watch::Receiver<u64>>,
    reads_at_resume: Mutex<Vec<u64>>,
}

struct SyncBarrierAcpSession {
    acp_sid: String,
    state: Arc<SyncBarrierAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for SyncBarrierAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }
    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts
            .lock()
            .expect("prompts")
            .push((self.acp_sid.clone(), prompt.to_string()));
        self.sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "synced ok".to_string(),
        });
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct SyncBarrierAcpLauncher {
    state: Arc<SyncBarrierAcpState>,
}

impl AcpLauncherPort for SyncBarrierAcpLauncher {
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
        assert!(
            spec.resume_session_id.is_none(),
            "fresh fallback launch must clear resume_session_id"
        );
        let n = self.state.new_launches.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(Box::new(SyncBarrierAcpSession {
            acp_sid: format!("acp-fresh-{n}"),
            state: Arc::clone(&self.state),
            sink,
        }))
    }

    fn launch_session_strict_resume(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        if let Some(sid) = spec.resume_session_id.clone() {
            if let Some(reads) = self.state.mono_reads.get() {
                self.state
                    .reads_at_resume
                    .lock()
                    .expect("reads")
                    .push(*reads.borrow());
            }
            self.state
                .strict_resumes
                .lock()
                .expect("strict")
                .push(sid.clone());
            self.state.strict_resume_hit.signal();
            if sid == "acp-old-timeout-32603" {
                return Err(
                    PortError::new(PortErrorKind::Internal, "-32603").with_acp_failure(
                        AcpFailure::AgentRpc {
                            method: "session/load".to_string(),
                            code: -32603,
                            message: "Internal error".to_string(),
                            data: Some(json!({ "details": "Session not found" })),
                        },
                    ),
                );
            }
            return Err(PortError::new(PortErrorKind::NotFound, "session not found")
                .with_acp_failure(AcpFailure::SessionNotFound {
                    session_id: sid,
                    detail: "session missing on disk".to_string(),
                }));
        }
        self.launch_session(spec, sink)
    }
}

struct DummyArtifacts;
impl ArtifactRegistryPort for DummyArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: format!("custom:{}:{}", cfg.cli_type, cfg.agent_type),
            command: PathBuf::from("/bin/echo"),
            args: Vec::new(),
            cwd: cwd.to_path_buf(),
            env: cfg.env.clone(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "stub"))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acp_resume_waits_on_history_barrier_and_refuses_context_free_fallback_on_timeout() {
    let temp = tempfile::tempdir().expect("temp dir");
    let mid = MachineId("m_sync_wait".to_string());
    let ws = WorkspaceId("ws_sync_wait".to_string());
    let hub =
        LoroEngineHub::open_dir(temp.path().join("engine"), mid.clone()).expect("open engine");
    let push_sig = Arc::new(WatchSignal::default());
    let acp_state = Arc::new(SyncBarrierAcpState::default());
    struct NotifyingVirtualClock {
        inner: lody_ports::VirtualClock,
        mono_reads_tx: tokio::sync::watch::Sender<u64>,
    }

    impl NotifyingVirtualClock {
        fn new(initial_epoch_ms: u64) -> (Self, tokio::sync::watch::Receiver<u64>) {
            let (mono_reads_tx, mono_reads_rx) = tokio::sync::watch::channel(0u64);
            (
                Self {
                    inner: lody_ports::VirtualClock::new(initial_epoch_ms),
                    mono_reads_tx,
                },
                mono_reads_rx,
            )
        }

        fn advance_ms(&self, delta_ms: u64) {
            self.inner.advance_ms(delta_ms);
        }
    }

    impl lody_ports::ClockPort for NotifyingVirtualClock {
        fn now_epoch_ms(&self) -> lody_ports::EpochMs {
            self.inner.now_epoch_ms()
        }

        fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
            let next = self.mono_reads_tx.borrow().saturating_add(1);
            let _ok = self.mono_reads_tx.send(next).is_ok();
            self.inner.now_monotonic_ms()
        }

        fn now_iso_utc(&self) -> String {
            self.inner.now_iso_utc()
        }
    }

    let (vclock, mut mono_reads_rx) = NotifyingVirtualClock::new(1_760_000_000_000);
    let vclock = Arc::new(vclock);
    assert!(acp_state.mono_reads.set(mono_reads_rx.clone()).is_ok());

    register_config(
        &hub,
        &ws,
        &mid.0,
        ("cfg-sync", "cfg-sync", "v2_32001", "acp-unused", "sync"),
    );

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(RecordingInbox::default()),
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(DummyArtifacts),
            acp: Arc::new(SyncBarrierAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            clock: Arc::clone(&vclock) as Arc<dyn lody_ports::ClockPort>,
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_data_plane_push_sink(Arc::new(ResumePushSink(Arc::clone(&push_sig))));

    // 1. Timeout case: advance VirtualClock + signal sync wakeup (no real sleep in test).
    let sid_timeout = "s-sync-timeout";
    seed_session_meta(
        &hub,
        &ws,
        sid_timeout,
        &mid.0,
        Some("cfg-sync"),
        "custom",
        "cfg-sync",
        Some("acp-old-timeout"),
        Some("t2"),
        Some("t1"),
    );
    append_roost_user_turn(&hub, &ws, sid_timeout, "t2", "turn 2 without history", None);
    // Trailing steer/pending row after t2 must NOT bypass empty-history timeout or unblock restore.
    hub.roost_upsert_raw_entry(
        &ws,
        sid_timeout,
        &json!({
            "id": "t3",
            "role": "user",
            "userId": "u_host",
            "status": "pending_apply",
            "timestamp": "2026-01-01T00:00:01.000Z",
            "items": [{ "type": "text", "text": "trailing steer after t2 must not unblock" }],
        }),
    )
    .expect("trailing t3 steer row");
    let mut resume_rx = acp_state.strict_resume_hit.subscribe();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), async {
        while acp_state.strict_resumes.lock().expect("strict").is_empty() {
            resume_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("strict resume hit");
    // Wait until `wait_for_replayable_history` has armed its deadline and subscribed
    // to `history_sync_tx` (it performs 2 monotonic clock reads before entering select!),
    // then advance the virtual clock past the 5s sync timeout with zero real-time wait.
    // Those reads can happen before this task runs again, so count from the resume attempt.
    let target_reads_after_resume = acp_state.reads_at_resume.lock().expect("reads")[0] + 2;
    tokio::time::timeout(Duration::from_secs(3), async {
        while *mono_reads_rx.borrow_and_update() < target_reads_after_resume {
            mono_reads_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("history barrier armed");

    assert_eq!(
        acp_state.new_launches.load(Ordering::SeqCst),
        0,
        "must NOT open session/new before history wait completes"
    );
    vclock.advance_ms(6_000);
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_timeout}"),
        },
    );
    wait_for_turn_settled(&hub, &push_sig, &ws, sid_timeout, "t2").await;

    assert_eq!(
        acp_state.new_launches.load(Ordering::SeqCst),
        0,
        "context-free fallback must NEVER call session/new on sync timeout"
    );
    let meta_timeout = hub
        .read_session_meta_entry(&ws, sid_timeout)
        .unwrap()
        .unwrap();
    assert_eq!(
        meta_timeout.acp_session_id.as_deref(),
        Some("acp-old-timeout"),
        "context-free refusal must preserve prior acpSessionId"
    );
    let timeout_entries = hub.roost_read_raw_entries(&ws, sid_timeout).unwrap();
    assert_eq!(
        timeout_entries
            .iter()
            .find(|e| e["id"] == "t2")
            .and_then(|e| e["status"].as_str()),
        Some("failed")
    );
    assert!(
        timeout_entries
            .iter()
            .any(|e| e["items"][0]["name"] == "chat_failed"
                && e["items"][0]["meta"]["reason"] == "session_restore_failed"),
        "timeout refusal must record session_restore_failed notice: {timeout_entries:?}"
    );
    assert!(
        !timeout_entries
            .iter()
            .any(|e| e["items"][0]["name"] == "resume_from_external_chat_history")
    );

    // 1b. Timeout refusal also holds when -32603 explicitly reports "Session not found" without prior history.
    let sid_timeout_32603 = "s-sync-timeout-32603";
    seed_session_meta(
        &hub,
        &ws,
        sid_timeout_32603,
        &mid.0,
        Some("cfg-sync"),
        "custom",
        "cfg-sync",
        Some("acp-old-timeout-32603"),
        Some("t2"),
        Some("t1"),
    );
    append_roost_user_turn(
        &hub,
        &ws,
        sid_timeout_32603,
        "t2",
        "turn 2 32603 without history",
        None,
    );
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), async {
        while acp_state.strict_resumes.lock().expect("strict").len() < 2 {
            resume_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("strict resume hit for 32603 timeout");
    let target_reads_32603 = acp_state.reads_at_resume.lock().expect("reads")[1] + 2;
    tokio::time::timeout(Duration::from_secs(3), async {
        while *mono_reads_rx.borrow_and_update() < target_reads_32603 {
            mono_reads_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("history barrier armed for 32603 timeout");
    assert_eq!(acp_state.new_launches.load(Ordering::SeqCst), 0);
    vclock.advance_ms(6_000);
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_timeout_32603}"),
        },
    );
    wait_for_turn_settled(&hub, &push_sig, &ws, sid_timeout_32603, "t2").await;
    assert_eq!(acp_state.new_launches.load(Ordering::SeqCst), 0);
    assert_eq!(
        hub.read_session_meta_entry(&ws, sid_timeout_32603)
            .unwrap()
            .unwrap()
            .acp_session_id
            .as_deref(),
        Some("acp-old-timeout-32603")
    );

    // 2. Arrival-barrier case: t2 arrives via RPC before history syncs; runner waits on barrier,
    //    test syncs [t1, assistant-t1, t2, t3] in order and wakes Doc room. t2 must replay only t1/a1
    //    (never trailing t3), then t3 runs cleanly as its own follow-up turn.
    runtime.set_history_sync_timeout(Duration::from_secs(60));
    let sid_arrive = "s-sync-arrive";
    seed_session_meta(
        &hub,
        &ws,
        sid_arrive,
        &mid.0,
        Some("cfg-sync"),
        "custom",
        "cfg-sync",
        Some("acp-old-arrive"),
        Some("t2"),
        Some("t1"),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let dispatch_res = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &SessionId(sid_arrive.to_string()),
            LoroPendingUserTurn {
                turn_id: "t2".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn 2 after sync".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                agent_config_id: None,
                cli_type: Some("custom".to_string()),
                agent_type: Some("cfg-sync".to_string()),
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("offer rpc turn t2");
    assert_eq!(dispatch_res, "accepted");
    let mut resume_rx2 = acp_state.strict_resume_hit.subscribe();
    tokio::time::timeout(Duration::from_secs(3), async {
        while acp_state.strict_resumes.lock().expect("strict").len() < 3 {
            resume_rx2.changed().await.unwrap();
        }
    })
    .await
    .expect("strict resume hit for arrival test");

    assert_eq!(
        acp_state.new_launches.load(Ordering::SeqCst),
        0,
        "must wait on barrier before launching session/new"
    );

    // Now simulate delayed history sync arriving in order [t1, assistant-t1, t2] plus trailing t3!
    hub.roost_upsert_raw_entry(
        &ws,
        sid_arrive,
        &json!({ "id": "t1", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "synced u1" }] }),
    )
    .expect("u1");
    hub.roost_upsert_raw_entry(
        &ws,
        sid_arrive,
        &json!({ "id": "assistant-t1", "role": "assistant", "finished": true, "items": [{ "type": "text", "text": "synced a1" }] }),
    )
    .expect("a1");
    append_roost_user_turn(&hub, &ws, sid_arrive, "t2", "turn 2 after sync", None);
    append_roost_user_turn(
        &hub,
        &ws,
        sid_arrive,
        "t3",
        "trailing t3 must not leak into t2",
        None,
    );
    hub.update_loro_session_meta_fields(
        &ws,
        sid_arrive,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t3"))]),
    )
    .expect("publish latestUserMsgId t3");
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_arrive}"),
        },
    );

    wait_for_turn_settled(&hub, &push_sig, &ws, sid_arrive, "t2").await;
    wait_for_turn_settled(&hub, &push_sig, &ws, sid_arrive, "t3").await;
    assert_eq!(acp_state.new_launches.load(Ordering::SeqCst), 1);
    let meta_arrive = hub
        .read_session_meta_entry(&ws, sid_arrive)
        .unwrap()
        .unwrap();
    assert_eq!(meta_arrive.acp_session_id.as_deref(), Some("acp-fresh-1"));
    {
        let prompts = acp_state.prompts.lock().expect("prompts");
        assert_eq!(prompts.len(), 2);
        assert!(
            prompts[0].1.contains("synced u1")
                && prompts[0].1.contains("synced a1")
                && prompts[0].1.contains("turn 2 after sync")
                && !prompts[0].1.contains("trailing t3 must not leak into t2"),
            "t2 replay must exclude trailing t3: {}",
            prompts[0].1
        );
        assert_eq!(prompts[1].1, "trailing t3 must not leak into t2");
    }
    let arrive_entries = hub.roost_read_raw_entries(&ws, sid_arrive).unwrap();
    assert_eq!(
        arrive_entries
            .iter()
            .filter(|e| e["items"][0]["name"] == "resume_from_external_chat_history")
            .count(),
        1
    );

    runtime.shutdown().await;
}
