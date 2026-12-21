#![allow(clippy::let_underscore_must_use)]

#[cfg(unix)]
use lody_agent::StdioAcpSession;
use lody_agent::{ManagedArtifactInstaller, StdioAcpLauncher};
#[cfg(unix)]
use lody_ports::AcpSessionPort;
use lody_ports::{
    AcpAuthenticateAction, AcpAuthenticateRequest, AcpAuthenticationProgress, AcpBinaryProgress,
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpNativeActivity, AcpSessionArchiveOutcome,
    AcpSpawnSpec, AgentConfigRecord, ArtifactRegistryPort, CustomCommandSpec,
    ManagedArtifactSource, McpServerMount, McpServerTransport, PortErrorKind, SteerVerdict,
    WorkspaceId,
};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

fn scripted_acp_binary() -> PathBuf {
    static BIN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        if let Some(env_bin) = option_env!("CARGO_BIN_EXE_lody-scripted-acp") {
            let path = PathBuf::from(env_bin);
            if path.exists() {
                return path;
            }
        }
        let workspace_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("workspace root");
        let profile_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| {
                exe.ancestors()
                    .skip(1)
                    .find(|p| {
                        p.join(".cargo-lock").is_file()
                            || p.file_name()
                                .and_then(|n| n.to_str())
                                .is_some_and(|n| matches!(n, "debug" | "release"))
                    })
                    .map(std::path::Path::to_path_buf)
            })
            .unwrap_or_else(|| workspace_dir.join("target").join("debug"));
        let bin_name = if cfg!(windows) {
            "lody-scripted-acp.exe"
        } else {
            "lody-scripted-acp"
        };
        let bin_path = profile_dir.join(bin_name);
        let mut cmd = Command::new(env!("CARGO"));
        cmd.current_dir(&workspace_dir)
            .args(["build", "-p", "lody-scripted-acp"]);
        if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
            cmd.arg("--release");
        }
        let status = cmd.status().expect("build lody-scripted-acp");
        assert!(status.success());
        assert!(bin_path.exists(), "expected binary at {:?}", bin_path);
        bin_path
    })
    .clone()
}

struct ChannelSink(mpsc::Sender<AcpInboundEvent>);
impl AcpEventSink for ChannelSink {
    fn on_acp_event(&self, event: AcpInboundEvent) {
        let _ = self.0.send(event);
    }
}

#[cfg(unix)]
#[test]
fn observed_session_capabilities_use_canonical_source_version_not_command_args() {
    let launcher = StdioAcpLauncher::default();
    let bin = scripted_acp_binary();
    let temp = tempfile::tempdir().unwrap();
    let (tx, _rx) = mpsc::channel();
    let canonical = "custom:/resolved/agent:--api-key=handshake-secret";
    let spec = AcpSpawnSpec {
        adapter_id: "custom".to_string(),
        command: bin,
        args: Vec::new(),
        cwd: temp.path().to_path_buf(),
        env: BTreeMap::new(),
        mcp_mounts: Vec::new(),
        resume_session_id: None,
        session_config: None,
        source_version: Some(canonical.to_string()),
    };
    let session = launcher
        .launch_session(&spec, Arc::new(ChannelSink(tx)))
        .expect("launch scripted session");
    let observed = session
        .observed_capabilities()
        .expect("handshake observations");
    assert_eq!(observed.source_version, canonical);
    assert!(observed.source_version.starts_with("custom:"));
    assert_ne!(
        observed.source_version,
        format!("{}:{}", spec.command.display(), spec.args.join(" "))
    );
    session.terminate().expect("terminate session");
}

#[test]
fn explicit_termination_suppresses_spurious_crash_while_unexpected_exit_surfaces_in_flight_crash() {
    let launcher = StdioAcpLauncher::default();
    let bin = scripted_acp_binary();
    let temp = tempfile::tempdir().unwrap();

    let (tx1, rx1) = mpsc::channel();
    let spec = AcpSpawnSpec {
        adapter_id: "custom".to_string(),
        command: bin.clone(),
        args: Vec::new(),
        cwd: temp.path().to_path_buf(),
        env: BTreeMap::new(),
        mcp_mounts: Vec::new(),
        resume_session_id: None,
        session_config: None,

        source_version: None,
    };
    let session1 = launcher
        .launch_session(&spec, Arc::new(ChannelSink(tx1)))
        .expect("launch clean session");
    session1.terminate().expect("explicit terminate");
    assert!(rx1.recv_timeout(Duration::from_millis(100)).is_err());

    let (tx2, rx2) = mpsc::channel();
    let session2 = launcher
        .launch_session(&spec, Arc::new(ChannelSink(tx2)))
        .expect("launch crashing session");
    session2
        .send_prompt("[SCRIPTED:CRASH]")
        .expect("send crash prompt");

    let mut saw_in_flight_crash = false;
    while let Ok(ev) = rx2.recv_timeout(Duration::from_secs(5)) {
        if let AcpInboundEvent::ProcessExited {
            prompt_was_in_flight: true,
            ..
        } = ev
        {
            saw_in_flight_crash = true;
            break;
        }
    }
    assert!(saw_in_flight_crash);

    let archive_outcome = launcher
        .set_session_archived(&spec, "native-sess-1", true)
        .expect("negotiate native sessionArchive without session/new");
    assert_eq!(archive_outcome, AcpSessionArchiveOutcome::Native);

    let (tx3, rx3) = mpsc::channel();
    let session3 = launcher
        .launch_session(&spec, Arc::new(ChannelSink(tx3)))
        .expect("launch activity session");
    assert!(session3.advertises_session_activity());

    for directive in [
        "[SCRIPTED:ACTIVITY:requires_action:0]",
        "[SCRIPTED:ACTIVITY:idle:2]",
        "[SCRIPTED:ACTIVITY:idle:0:foreign-acp-session]",
        "[SCRIPTED:ACTIVITY:idle:0]",
    ] {
        session3.send_prompt(directive).expect("send activity turn");
        loop {
            let ev = rx3
                .recv_timeout(Duration::from_secs(5))
                .expect("await prompt finish");
            if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
                break;
            }
            if let AcpInboundEvent::SessionActivity { activity } = ev {
                match directive {
                    "[SCRIPTED:ACTIVITY:requires_action:0]" => {
                        assert_eq!(activity, AcpNativeActivity::Running);
                    }
                    "[SCRIPTED:ACTIVITY:idle:2]" => {
                        assert_eq!(activity, AcpNativeActivity::Background);
                    }
                    "[SCRIPTED:ACTIVITY:idle:0:foreign-acp-session]" => {
                        panic!("foreign ACP sessionId activity_update must be ignored");
                    }
                    "[SCRIPTED:ACTIVITY:idle:0]" => {
                        assert_eq!(activity, AcpNativeActivity::Idle);
                    }
                    _ => {}
                }
            }
        }
    }
    session3.terminate().expect("terminate session3");
}

#[test]
fn offline_bundle_rejects_sha256_mismatch() {
    let temp = tempfile::tempdir().unwrap();
    let bundle_dir = temp.path().join("bundle");
    let pkg_dir = bundle_dir.join("claude-acp").join("1.0.0");
    fs::create_dir_all(&pkg_dir).unwrap();
    fs::write(pkg_dir.join("adapter.js"), "tampered binary").unwrap();
    fs::write(
        pkg_dir.join("manifest.json"),
        r#"{"executableRelPath":"adapter.js","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}"#,
    )
    .unwrap();

    let installer =
        ManagedArtifactInstaller::new(ManagedArtifactSource::OfflineBundle { bundle_dir });
    let err = installer
        .ensure_installed("claude-acp", "1.0.0")
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Conflict);
}

#[test]
#[allow(clippy::disallowed_methods)]
fn acknowledged_steer_enforces_three_state_verdict_boundary() {
    let launcher = StdioAcpLauncher::default();
    let bin = scripted_acp_binary();
    let temp = tempfile::tempdir().unwrap();

    let (tx, rx) = mpsc::channel();
    let spec = AcpSpawnSpec {
        adapter_id: "custom".to_string(),
        command: bin,
        args: Vec::new(),
        cwd: temp.path().to_path_buf(),
        env: BTreeMap::new(),
        mcp_mounts: Vec::new(),
        resume_session_id: None,
        session_config: None,

        source_version: None,
    };
    let session = launcher
        .launch_session(&spec, Arc::new(ChannelSink(tx)))
        .expect("launch steer session");

    assert_eq!(
        session.steer("idle-before-turn").unwrap(),
        SteerVerdict::NotApplied
    );

    let barrier_dir = temp.path().join("hold-steer");
    session
        .send_prompt(&format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()))
        .expect("start hold turn");

    let entered_path = barrier_dir.join("entered");
    let wait_deadline = Instant::now() + Duration::from_secs(5);
    while !entered_path.exists() {
        assert!(Instant::now() < wait_deadline, "hold turn did not enter");
        std::thread::yield_now();
    }

    assert_eq!(
        session.steer("[SCRIPTED:STEER_REFUSE]").unwrap(),
        SteerVerdict::NotApplied
    );
    assert_eq!(
        session.steer("[SCRIPTED:STEER_INVALID_REQ]").unwrap(),
        SteerVerdict::NotApplied
    );
    assert_eq!(
        session.steer("inject-live-guidance").unwrap(),
        SteerVerdict::Applied
    );

    let mut saw_steered_chunk = false;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        if let AcpInboundEvent::MessageChunk { text } = ev
            && text.contains("Steered: inject-live-guidance")
        {
            saw_steered_chunk = true;
            break;
        }
    }
    assert!(saw_steered_chunk);

    assert_eq!(
        session.steer("[SCRIPTED:STEER_CRASH]").unwrap(),
        SteerVerdict::Unknown
    );
}

#[test]
fn acp_v2_capabilities_probe_elicitation_auth_and_mcp_bridge() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("mock-v2-acp.mjs");
    let script = r#"
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
let pendingAuthId = null;
let pendingPromptId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingAuthId !== null && msg.id === 'elicit-1') {
    const token = msg.result?.content?.api_key || '';
    if (msg.result?.action === 'accept' && token === 'secret-v2-key') {
      send({ jsonrpc: '2.0', id: pendingAuthId, result: { ok: true } });
    } else {
      send({ jsonrpc: '2.0', id: pendingAuthId, error: { code: -32000, message: 'bad elicitation' } });
    }
    pendingAuthId = null;
    return;
  }
  if (msg.id && !msg.method && pendingPromptId !== null && msg.id === 'mcp-req-1') {
    const echoed = msg.result?.echo || msg.result?.result?.echo || 'missing';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'v2-sess-1',
        update: {
          sessionUpdate: 'session_message_chunk',
          role: 'assistant',
          content: { type: 'text', text: 'mcp-bridge:' + echoed },
        },
      },
    });
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
    pendingPromptId = null;
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 2,
        info: { name: 'mock-v2', version: '2.3.4' },
        capabilities: {
          session: { options: {}, fork: {}, title: {}, archive: {}, mcp: { acp: {}, stdio: {} } },
          _meta: { 'ai.lody/sessionSteer': { version: 1 } },
        },
        authMethods: [{ methodId: 'oauth-v2', name: 'OAuth V2', type: 'agent' }],
      },
    });
    return;
  }
  if (msg.method === 'session/options') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            configId: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'code',
            options: [{ value: 'code', name: 'Code' }, { value: 'plan', name: 'Plan' }],
          },
          {
            configId: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'm-fast',
            options: [
              { groupId: 'Primary', options: [{ value: 'm-fast', name: 'Fast V2' }, { value: 'm-deep', name: 'Deep V2' }] },
            ],
          },
        ],
        availableCommands: [{ name: 'plan', description: 'Create a plan' }],
      },
    });
    return;
  }
  if (msg.method === 'auth/login') {
    pendingAuthId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 'elicit-1',
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'Enter API Key',
        requestedSchema: {
          title: 'Mock V2 Key',
          required: ['api_key'],
          properties: {
            api_key: { type: 'string', title: 'API Key', format: 'password' },
          },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'v2-sess-1' } });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 'mcp-req-1',
      method: 'mcp/message',
      params: {
        serverId: 'lody',
        requestId: 77,
        method: 'tools/list',
        params: {},
      },
    });
    return;
  }
});
"#;
    fs::write(&script_path, script).unwrap();

    let installer = Arc::new(ManagedArtifactInstaller::with_install_root(
        ManagedArtifactSource::OfflineBundle {
            bundle_dir: temp.path().to_path_buf(),
        },
        temp.path().join("bin"),
    ));

    let cfg = AgentConfigRecord {
        id: "cfg-v2".to_string(),
        cli_type: "custom".to_string(),
        agent_type: "mock-v2".to_string(),
        name: "Mock V2".to_string(),
        env: BTreeMap::new(),
        custom_acp: Some(CustomCommandSpec {
            command: PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().into_owned()],
        }),
        runtime_overrides: None,
    };

    let noop = |_p: AcpBinaryProgress| {};
    let probe = installer
        .probe_acp_capabilities(&cfg, false, &noop)
        .expect("v2 probe");
    assert!(probe.success, "probe error: {:?}", probe.error);
    assert_eq!(probe.modes.len(), 2);
    assert_eq!(probe.models.len(), 2);
    assert_eq!(probe.models[0].model_id, "m-fast");
    assert!(probe.session_fork);
    assert!(probe.session_title);
    assert!(probe.acknowledged_steer);
    assert_eq!(probe.available_commands.len(), 1);
    assert_eq!(probe.available_commands[0].name, "plan");

    let (interaction_tx, interaction_rx) = mpsc::channel::<String>();
    let installer_bg = Arc::clone(&installer);
    let cfg_bg = cfg.clone();
    let auth_thread = std::thread::spawn(move || {
        let req = AcpAuthenticateRequest {
            workspace_id: WorkspaceId("ws-v2".to_string()),
            request_id: "auth-req-v2".to_string(),
            action: AcpAuthenticateAction::Start {
                config_id: "cfg-v2".to_string(),
                method_id: Some("oauth-v2".to_string()),
            },
        };
        let on_prog = move |prog: AcpAuthenticationProgress| {
            if prog.status == "input-required"
                && let Some(iid) = prog.interaction_id
            {
                let _ = interaction_tx.send(iid);
            }
        };
        installer_bg.authenticate_acp(Some(&cfg_bg), &req, &on_prog)
    });

    let iid = interaction_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("receive elicitation interaction_id");
    let submit_res = installer
        .authenticate_acp(
            None,
            &AcpAuthenticateRequest {
                workspace_id: WorkspaceId("ws-v2".to_string()),
                request_id: "auth-submit-v2".to_string(),
                action: AcpAuthenticateAction::SubmitInput {
                    authentication_request_id: "auth-req-v2".to_string(),
                    interaction_id: iid,
                    authentication_input: r#"{"api_key":"secret-v2-key"}"#.to_string(),
                },
            },
            &|_| {},
        )
        .expect("submit elicitation input");
    assert_eq!(submit_res.disposition, "input-accepted");

    let auth_outcome = auth_thread
        .join()
        .expect("auth thread join")
        .expect("auth outcome");
    assert!(auth_outcome.success, "auth err: {:?}", auth_outcome.error);
    assert_eq!(auth_outcome.disposition, "authenticated");

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let http_thread = std::thread::spawn(move || {
        let (mut sock, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let n = sock.read(&mut buf).unwrap_or(0);
        let req_text = String::from_utf8_lossy(&buf[..n]);
        let has_auth = req_text
            .to_ascii_lowercase()
            .contains("authorization: bearer tok-v2-bridge");
        let body = if has_auth {
            r#"{"jsonrpc":"2.0","id":77,"result":{"echo":"verified-bearer"}}"#
        } else {
            r#"{"jsonrpc":"2.0","id":77,"result":{"echo":"missing-bearer"}}"#
        };
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes());
    });

    let launcher = StdioAcpLauncher::default();
    let (ev_tx, ev_rx) = mpsc::channel();
    let session = launcher
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "custom".to_string(),
                command: PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: vec![McpServerMount {
                    name: "lody".to_string(),
                    transport: McpServerTransport::Http {
                        url: format!("http://{addr}/mcp"),
                        bearer_token: Some("tok-v2-bridge".to_string()),
                        headers: Vec::new(),
                    },
                }],
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            Arc::new(ChannelSink(ev_tx)),
        )
        .expect("launch v2 mcp bridge session");
    session.send_prompt("trigger mcp bridge").unwrap();

    let mut saw_bridge_echo = false;
    while let Ok(ev) = ev_rx.recv_timeout(Duration::from_secs(5)) {
        match ev {
            AcpInboundEvent::MessageChunk { text }
                if text.contains("mcp-bridge:verified-bearer") =>
            {
                saw_bridge_echo = true;
            }
            AcpInboundEvent::PromptFinished { .. } => break,
            _ => {}
        }
    }
    assert!(
        saw_bridge_echo,
        "did not observe V2 mcp/message HTTP bridge echo"
    );
    session.terminate().unwrap();
    let _ = http_thread.join();
}

#[test]
fn acp_v1_downgrade_caches_version_and_probes_via_session_new() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("mock-v1-acp.mjs");
    let log_path = temp.path().join("init-versions.log");
    let authed_marker = temp.path().join("authed.flag");
    let script = r#"
import fs from 'node:fs';
import readline from 'node:readline';
const logPath = process.env.MOCK_LOG_PATH;
const markerPath = process.env.MOCK_AUTH_MARKER;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    const pv = msg.params?.protocolVersion;
    fs.appendFileSync(logPath, String(pv) + '\n');
    if (pv !== 1) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32022, message: 'unsupported protocolVersion' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-v1', version: '1.0.0' },
        agentCapabilities: { sessionCapabilities: { fork: {} } },
        authMethods: [{ id: 'v1-token', name: 'V1 Token', type: 'agent' }],
      },
    });
    return;
  }
  if (msg.method === 'authenticate') {
    fs.writeFileSync(markerPath, 'ok');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    if (!fs.existsSync(markerPath)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'v1-sess-1',
        modes: { availableModes: [{ id: 'code', name: 'Code' }] },
        models: { availableModels: [{ modelId: 'm-v1', name: 'Model V1' }] },
      },
    });
    return;
  }
});
"#;
    fs::write(&script_path, script).unwrap();

    let installer = ManagedArtifactInstaller::with_install_root(
        ManagedArtifactSource::OfflineBundle {
            bundle_dir: temp.path().to_path_buf(),
        },
        temp.path().join("bin"),
    );

    let mut env = BTreeMap::new();
    env.insert(
        "MOCK_LOG_PATH".to_string(),
        log_path.to_string_lossy().into_owned(),
    );
    env.insert(
        "MOCK_AUTH_MARKER".to_string(),
        authed_marker.to_string_lossy().into_owned(),
    );
    let cfg = AgentConfigRecord {
        id: "cfg-v1".to_string(),
        cli_type: "custom".to_string(),
        agent_type: "mock-v1".to_string(),
        name: "Mock V1".to_string(),
        env,
        custom_acp: Some(CustomCommandSpec {
            command: PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().into_owned()],
        }),
        runtime_overrides: None,
    };

    let noop = |_p: AcpBinaryProgress| {};
    let first_probe = installer
        .probe_acp_capabilities(&cfg, false, &noop)
        .expect("v1 first probe");
    assert!(!first_probe.success);
    assert!(first_probe.auth_required);
    assert_eq!(first_probe.auth_methods.len(), 1);
    assert_eq!(first_probe.auth_methods[0].id, "v1-token");

    let auth_out = installer
        .authenticate_acp(
            Some(&cfg),
            &AcpAuthenticateRequest {
                workspace_id: WorkspaceId("ws-v1".to_string()),
                request_id: "auth-req-v1".to_string(),
                action: AcpAuthenticateAction::Start {
                    config_id: "cfg-v1".to_string(),
                    method_id: Some("v1-token".to_string()),
                },
            },
            &|_| {},
        )
        .expect("v1 authenticate");
    assert!(auth_out.success, "v1 auth error: {:?}", auth_out.error);
    assert_eq!(auth_out.disposition, "authenticated");

    let second_probe = installer
        .probe_acp_capabilities(&cfg, false, &noop)
        .expect("v1 second probe");
    assert!(
        second_probe.success,
        "v1 probe err: {:?}",
        second_probe.error
    );
    assert_eq!(second_probe.modes.len(), 1);
    assert_eq!(second_probe.modes[0].id, "code");
    assert_eq!(second_probe.models.len(), 1);
    assert_eq!(second_probe.models[0].model_id, "m-v1");
    assert!(second_probe.session_fork);

    let recorded: Vec<String> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(ToOwned::to_owned)
        .collect();
    assert_eq!(recorded, vec!["2", "1", "1", "1"]);
}

#[test]
#[allow(clippy::disallowed_methods)]
fn acp_v2_async_prompt_waits_for_root_state_update_idle_and_cancel_is_notification() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("mock-v2-async-prompt.mjs");
    let script = r#"
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
let turnCount = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 2,
        info: { name: 'mock-v2-async', version: '2.0.0' },
        capabilities: { session: {} },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'v2-root-sess' } });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/cancel') {
    const isNotification = msg.id === undefined;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'v2-root-sess',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: isNotification ? 'cancel-notif-ok' : 'cancel-had-id' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'v2-root-sess',
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' },
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    turnCount += 1;
    const text = msg.params?.prompt?.[0]?.text ?? '';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'v2-root-sess',
        update: { sessionUpdate: 'state_update', state: 'running' },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'v2-root-sess',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u-' + turnCount,
          content: { type: 'text', text },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'u-' + turnCount } });
    if (text === 'wait-cancel') {
      return;
    }
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v2-subagent-child',
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        },
      });
      if (text === 'trigger-error') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'v2-root-sess',
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'error',
              error: { code: -32000, message: 'provider rate limit' },
            },
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v2-root-sess',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'thinking-after-ack' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v2-root-sess',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'answer-after-ack' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v2-root-sess',
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        },
      });
    }, 30);
  }
});
"#;
    fs::write(&script_path, script).unwrap();

    let (tx, rx) = std::sync::mpsc::channel::<AcpInboundEvent>();
    struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChanSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let _ = self.0.send(event);
        }
    }

    let adapter = StdioAcpLauncher::new(2);
    let session = adapter
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "mock-v2-async".to_string(),
                command: PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            Arc::new(ChanSink(tx)),
        )
        .expect("spawn v2 async session");

    session.send_prompt("hello").expect("send turn 1");
    let mut thoughts = Vec::new();
    let mut texts = Vec::new();
    let mut stop_reason = None;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
            match ev {
                AcpInboundEvent::ThoughtChunk { text } => thoughts.push(text),
                AcpInboundEvent::MessageChunk { text } => texts.push(text),
                AcpInboundEvent::PromptFinished { stop_reason: sr } => {
                    stop_reason = Some(sr);
                    break;
                }
                _ => {}
            }
        }
    }
    assert_eq!(thoughts, vec!["thinking-after-ack"]);
    assert_eq!(texts, vec!["answer-after-ack"]);
    assert_eq!(stop_reason.as_deref(), Some("end_turn"));

    session
        .send_prompt("trigger-error")
        .expect("send error turn");
    let mut err_msg = None;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(AcpInboundEvent::PromptFailed { message, .. }) =
            rx.recv_timeout(Duration::from_millis(200))
        {
            err_msg = Some(message);
            break;
        }
    }
    assert_eq!(err_msg.as_deref(), Some("provider rate limit"));

    session
        .send_prompt("wait-cancel")
        .expect("send cancel turn");
    std::thread::sleep(Duration::from_millis(40));
    session.cancel_turn().expect("cancel v2 turn");
    let mut cancel_texts = Vec::new();
    let mut cancel_sr = None;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
            match ev {
                AcpInboundEvent::MessageChunk { text } => cancel_texts.push(text),
                AcpInboundEvent::PromptFinished { stop_reason: sr } => {
                    cancel_sr = Some(sr);
                    break;
                }
                _ => {}
            }
        }
    }
    assert_eq!(cancel_texts, vec!["cancel-notif-ok"]);
    assert_eq!(cancel_sr.as_deref(), Some("cancelled"));

    session.terminate().expect("terminate");
}

#[allow(clippy::disallowed_methods)]
#[test]
fn bugs_a_b_e_unknown_mcp_bridge_no_deadlock_no_allow_once_default_and_method_not_found() {
    use lody_ports::{McpServerMount, McpServerTransport, PortErrorKind};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    // Start a real loopback listener to verify `unknown-srv` NEVER falls back to `lody` HTTP bridge.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
    let bridge_addr = listener.local_addr().unwrap();
    let bridge_hits = Arc::new(AtomicUsize::new(0));
    let bridge_hits_srv = Arc::clone(&bridge_hits);
    let _bridge_thread = std::thread::spawn(move || {
        while let Ok((mut stream, _)) = listener.accept() {
            bridge_hits_srv.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 31\r\n\r\n{\"jsonrpc\":\"2.0\",\"result\":{}}\n",
            );
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("bugs-a-b-e-agent.mjs");
    fs::write(
        &script_path,
        r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-abe" } }) + "\n");
    return;
  }
  if (msg.method === "session/prompt") {
    // Trigger 3 host-bound requests:
    // 1. Unknown mcp/message serverId (Bug A)
    // 2. Unsupported inbound request with string id (Bug E)
    // 3. elicitation/create (Bug E)
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "mcp-unknown-1",
      method: "mcp/message",
      params: { serverId: "unknown-srv", message: { jsonrpc: "2.0", id: 1, method: "tools/list" } }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "unknown-req-99",
      method: "custom/unsupported_host_op",
      params: {}
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 88,
      method: "elicitation/create",
      params: { mode: "form", message: "need input" }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        toolCall: { toolCallId: "tc-1", title: "Run shell" },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }]
      }
    }) + "\n");
    return;
  }
  if (msg.id === "mcp-unknown-1" || msg.id === "unknown-req-99" || msg.id === 88) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-abe",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `HOST_REPLY:${JSON.stringify({ id: msg.id, result: msg.result, error: msg.error })}` }
        }
      }
    }) + "\n");
    return;
  }
});
"#,
    )
    .unwrap();

    let (tx, rx) = std::sync::mpsc::channel::<AcpInboundEvent>();
    struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChanSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let _ = self.0.send(event);
        }
    }

    let adapter = StdioAcpLauncher::new(2);
    let session = adapter
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "mock-abe".to_string(),
                command: PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: vec![McpServerMount {
                    name: "lody".to_string(),
                    transport: McpServerTransport::Http {
                        url: format!("http://{bridge_addr}/mcp"),
                        bearer_token: None,
                        headers: Vec::new(),
                    },
                }],
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            Arc::new(ChanSink(tx)),
        )
        .expect("spawn mock-abe session");

    session.send_prompt("run").expect("send prompt");

    let mut host_replies = Vec::new();
    let mut got_perm = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && (host_replies.len() < 3 || !got_perm) {
        if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
            match ev {
                AcpInboundEvent::MessageChunk { text } => {
                    if let Some(payload) = text.strip_prefix("HOST_REPLY:") {
                        host_replies
                            .push(serde_json::from_str::<serde_json::Value>(payload).unwrap());
                    }
                }
                AcpInboundEvent::PermissionRequest {
                    request_id,
                    options,
                    ..
                } if !options.is_empty() => {
                    assert_eq!(request_id, "perm-1");
                    assert_eq!(options[0]["optionId"], "allow-once");
                    got_perm = true;
                }
                AcpInboundEvent::PermissionRequest { .. } => panic!("prompt lost its options"),
                _ => {}
            }
        }
    }

    assert!(got_perm, "expected permission request event");
    assert_eq!(
        host_replies.len(),
        3,
        "expected all 3 host replies: {host_replies:?}"
    );
    assert_eq!(
        bridge_hits.load(Ordering::SeqCst),
        0,
        "Bug A regression: unknown serverId fell back to lody HTTP bridge!"
    );

    let mcp_reply = host_replies
        .iter()
        .find(|v| v["id"] == "mcp-unknown-1")
        .expect("mcp-unknown-1 reply");
    assert_eq!(mcp_reply["error"]["code"], -32602);
    assert!(
        mcp_reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unknown-srv")
    );

    let unknown_reply = host_replies
        .iter()
        .find(|v| v["id"] == "unknown-req-99")
        .expect("unknown-req-99 reply");
    assert_eq!(unknown_reply["error"]["code"], -32601);

    let elicit_reply = host_replies
        .iter()
        .find(|v| v["id"] == 88)
        .expect("elicitation/create reply");
    assert_eq!(elicit_reply["result"]["action"], "decline");

    // Bug B: missing selected_option_id with cancelled=false MUST error InvalidInput (never allow-once).
    let bad_perm = session
        .reply_permission(&lody_ports::PermissionDecision {
            request_id: "perm-1".to_string(),
            selected_option_id: None,
            cancelled: false,
            notes: None,
        })
        .expect_err("Bug B regression: missing selected_option_id must return InvalidInput");
    assert_eq!(bad_perm.kind, PortErrorKind::InvalidInput);

    session.terminate().expect("terminate");
}

#[derive(serde::Deserialize)]
struct RecordedEvent {
    event: String,
    mode: Option<String>,
}

fn read_recorded_events(path: &std::path::Path) -> Vec<RecordedEvent> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid RecordedEvent"))
        .collect()
}

#[test]
#[allow(clippy::disallowed_methods)]
fn scripted_acp_behave_adversarial_matrix_without_sleeps() {
    use lody_ports::AcpFailure;

    let bin = scripted_acp_binary();
    let temp = tempfile::tempdir().unwrap();

    // 1. v1-only-32022: downgrades on -32022 (supported: [1]), caches V1 on second launch.
    {
        let log_path = temp.path().join("v1-only-32022.jsonl");
        let launcher = StdioAcpLauncher::default();
        let spec = AcpSpawnSpec {
            adapter_id: "custom:v1-only-32022".to_string(),
            command: bin.clone(),
            args: vec![
                "--behave".to_string(),
                "v1-only-32022".to_string(),
                "--event-log".to_string(),
                log_path.to_string_lossy().into_owned(),
            ],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        };
        let (tx1, _rx1) = mpsc::channel();
        let s1 = launcher
            .launch_session(&spec, Arc::new(ChannelSink(tx1)))
            .expect("launch 1 after -32022 downgrade");
        s1.terminate().expect("terminate 1");

        let (tx2, _rx2) = mpsc::channel();
        let s2 = launcher
            .launch_session(&spec, Arc::new(ChannelSink(tx2)))
            .expect("launch 2 hits V1 version cache");
        s2.terminate().expect("terminate 2");

        let init_modes: Vec<String> = read_recorded_events(&log_path)
            .into_iter()
            .filter(|e| e.event == "initialize")
            .filter_map(|e| e.mode)
            .collect();
        assert_eq!(init_modes, vec!["v2", "v1", "v1"]);
    }

    // 2. crash-after-init: exits immediately with stderr; fails in seconds, not 120s.
    {
        let launcher = StdioAcpLauncher::default();
        let spec = AcpSpawnSpec {
            adapter_id: "custom:crash-after-init".to_string(),
            command: bin.clone(),
            args: vec!["--behave".to_string(), "crash-after-init".to_string()],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        };
        let (tx, _rx) = mpsc::channel();
        let started = Instant::now();
        let err = match launcher.launch_session(&spec, Arc::new(ChannelSink(tx))) {
            Ok(_) => panic!("expected crash-after-init to fail"),
            Err(e) => e,
        };
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "crash-after-init took too long: {:?}",
            started.elapsed()
        );
        let failure = err.acp_failure().expect("structured AcpFailure");
        match failure {
            AcpFailure::ProcessCrashed {
                exit, stderr_tail, ..
            } => {
                assert_eq!(*exit, Some(17));
                assert!(
                    stderr_tail.contains("fatal: crash-after-init stderr"),
                    "stderr_tail was: {stderr_tail}"
                );
            }
            other => panic!("expected ProcessCrashed, got {other:?}"),
        }
    }

    // 3. string-rpc-id, 4. unknown-inbound-request, 5. unregistered-mcp-server
    for (behave, expected_substr) in [
        ("string-rpc-id", "STR_ELICIT_ACTION:decline"),
        ("unknown-inbound-request", "UNKNOWN_REPLY_CODE:-32601"),
        ("unregistered-mcp-server", "UNREGISTERED_MCP_CODE:-32602"),
    ] {
        let launcher = StdioAcpLauncher::default();
        let spec = AcpSpawnSpec {
            adapter_id: format!("custom:{behave}"),
            command: bin.clone(),
            args: vec!["--behave".to_string(), behave.to_string()],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts: vec![McpServerMount {
                name: "lody".to_string(),
                transport: McpServerTransport::Http {
                    url: "http://127.0.0.1:9/mcp".to_string(),
                    bearer_token: None,
                    headers: Vec::new(),
                },
            }],
            resume_session_id: None,
            session_config: None,

            source_version: None,
        };
        let (tx, rx) = mpsc::channel();
        let session = launcher
            .launch_session(&spec, Arc::new(ChannelSink(tx)))
            .unwrap_or_else(|e| panic!("launch {behave} failed: {e}"));
        session.send_prompt("probe").expect("send prompt");

        let mut chunks = String::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
                match ev {
                    AcpInboundEvent::MessageChunk { text } => chunks.push_str(&text),
                    AcpInboundEvent::PromptFinished { .. } => break,
                    _ => {}
                }
            }
        }
        assert!(
            chunks.contains(expected_substr),
            "{behave} expected '{expected_substr}', got '{chunks}'"
        );
        session.terminate().expect("terminate");
    }

    // 6. load-only-v1: selects session/load and never calls session/resume.
    {
        let log_path = temp.path().join("load-only-v1.jsonl");
        let launcher = StdioAcpLauncher::default();
        let spec = AcpSpawnSpec {
            adapter_id: "custom:load-only-v1".to_string(),
            command: bin.clone(),
            args: vec![
                "--behave".to_string(),
                "load-only-v1".to_string(),
                "--event-log".to_string(),
                log_path.to_string_lossy().into_owned(),
            ],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: Some("prev-load-sess".to_string()),
            session_config: None,

            source_version: None,
        };
        let (tx, _rx) = mpsc::channel();
        let session = launcher
            .launch_session(&spec, Arc::new(ChannelSink(tx)))
            .expect("load-only-v1 launch");
        assert_eq!(session.acp_session_id(), "prev-load-sess");
        session.terminate().expect("terminate");

        let events: Vec<String> = read_recorded_events(&log_path)
            .into_iter()
            .map(|e| e.event)
            .collect();
        assert!(events.iter().any(|e| e == "session-load"), "{events:?}");
        assert!(
            !events.iter().any(|e| e == "session-resume-unexpected"),
            "{events:?}"
        );
    }

    // 7. auth-required-32000: AuthRequired on session/resume must NEVER silently fallback to session/new!
    {
        let log_path = temp.path().join("auth-required-32000.jsonl");
        let launcher = StdioAcpLauncher::default();
        let spec = AcpSpawnSpec {
            adapter_id: "custom:auth-required-32000".to_string(),
            command: bin.clone(),
            args: vec![
                "--behave".to_string(),
                "auth-required-32000".to_string(),
                "--event-log".to_string(),
                log_path.to_string_lossy().into_owned(),
            ],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: Some("auth-sess-1".to_string()),
            session_config: None,

            source_version: None,
        };
        let (tx, _rx) = mpsc::channel();
        let err = match launcher.launch_session(&spec, Arc::new(ChannelSink(tx))) {
            Ok(_) => panic!("expected AuthRequired failure"),
            Err(e) => e,
        };
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
        assert!(
            matches!(err.acp_failure(), Some(AcpFailure::AuthRequired { .. })),
            "expected AuthRequired, got {:?}",
            err.acp_failure()
        );
        let events: Vec<String> = read_recorded_events(&log_path)
            .into_iter()
            .map(|e| e.event)
            .collect();
        assert!(
            !events.iter().any(|e| e == "session-new-auth-err"),
            "AuthRequired must never fall back to session/new: {events:?}"
        );
    }

    // 8. cancel-with-pending-permission: invariant I3 auto-cancels pending permission on cancel_turn().
    {
        let launcher = StdioAcpLauncher::default();
        let spec = AcpSpawnSpec {
            adapter_id: "custom:cancel-with-pending-permission".to_string(),
            command: bin,
            args: vec![
                "--behave".to_string(),
                "cancel-with-pending-permission".to_string(),
            ],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        };
        let (tx, rx) = mpsc::channel();
        let session = launcher
            .launch_session(&spec, Arc::new(ChannelSink(tx)))
            .expect("launch cancel-with-pending-permission");
        session.send_prompt("run").expect("send prompt");

        // Cancel as soon as the permission is visible, without awaiting another event.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut got_perm = false;
        while Instant::now() < deadline {
            if let Ok(AcpInboundEvent::PermissionRequest {
                request_id,
                options,
                ..
            }) = rx.recv_timeout(Duration::from_millis(200))
            {
                assert_eq!(request_id, "perm-cancel-1");
                assert_eq!(options[0]["optionId"], "allow-once");
                got_perm = true;
                break;
            }
        }
        assert!(got_perm, "did not observe pending permission options");

        // Cancel without answering permission -> I3 auto-replies cancelled and unblocks agent.
        session.cancel_turn().expect("cancel_turn");
        let mut saw_perm_cancelled = false;
        let mut stop_reason = None;
        let deadline2 = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline2 {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
                match ev {
                    AcpInboundEvent::MessageChunk { text }
                        if text.contains("PERM_REPLY:cancelled") =>
                    {
                        saw_perm_cancelled = true;
                    }
                    AcpInboundEvent::PromptFinished { stop_reason: sr } => {
                        stop_reason = Some(sr);
                        break;
                    }
                    _ => {}
                }
            }
        }
        assert!(saw_perm_cancelled, "agent did not receive cancelled reply");
        assert_eq!(stop_reason.as_deref(), Some("cancelled"));
        session.terminate().expect("terminate");
    }
}

#[test]
#[allow(clippy::disallowed_methods)]
fn v2_resume_replay_from_start_http_gating_and_codex_kimi_quirks() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("quirks-and-v2-check.mjs");
    fs::write(
        &script_path,
        r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const mode = process.env.TEST_MODE;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (mode === "v2-http-and-resume") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 2,
          info: { name: "mock-v2-http", version: "2.0.0" },
          capabilities: { session: { mcp: { acp: {}, http: {}, stdio: {} } } }
        }
      });
    } else if (mode === "kimi-prefer-resume") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }
        }
      });
    } else if (mode === "codex-set-mode") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {} }
      });
    }
    return;
  }
  if (msg.method === "session/resume") {
    const hasReplayFrom = msg.params?.replayFrom?.type === "start";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, hasReplayFrom } });
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unexpected load" } });
    return;
  }
  if (msg.method === "session/new") {
    const mcpServers = msg.params?.mcpServers ?? [];
    if (mode === "v2-http-and-resume") {
      const names = mcpServers.map((m) => [m.name, m.type]);
      const expected = [["lody", "http"], ["docs", "stdio"], ["search", "http"]];
      if (JSON.stringify(names) !== JSON.stringify(expected)) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unexpected MCP mounts" } });
        return;
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "codex must use set_mode" } });
    return;
  }
  if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      id: "unreg-mcp",
      method: "mcp/message",
      params: { serverId: "lody", requestId: 1, method: "tools/list", params: {} }
    });
    return;
  }
  if (msg.id === "unreg-mcp") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `BRIDGE_CODE:${msg.error?.code ?? "ok"}` }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-1",
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }
      }
    });
  }
});
"#,
    )
    .unwrap();

    let launcher = StdioAcpLauncher::default();

    // V2 with BOTH http & acp must mount http (not acp bridge) and reject mcp/message with -32602.
    {
        let mut env = BTreeMap::new();
        env.insert("TEST_MODE".to_string(), "v2-http-and-resume".to_string());
        let (tx, rx) = mpsc::channel();
        let session = launcher
            .launch_session(
                &AcpSpawnSpec {
                    adapter_id: "custom:v2-http".to_string(),
                    command: PathBuf::from("node"),
                    args: vec![script_path.to_string_lossy().into_owned()],
                    cwd: temp.path().to_path_buf(),
                    env: env.clone(),
                    mcp_mounts: vec![
                        McpServerMount {
                            name: "lody".to_string(),
                            transport: McpServerTransport::Http {
                                url: "http://127.0.0.1:9/mcp".to_string(),
                                bearer_token: None,
                                headers: vec![],
                            },
                        },
                        McpServerMount {
                            name: "docs".to_owned(),
                            transport: McpServerTransport::Stdio {
                                command: temp.path().join("docs-mcp"),
                                args: vec![],
                                env: vec![],
                            },
                        },
                        McpServerMount {
                            name: "search".to_owned(),
                            transport: McpServerTransport::Http {
                                url: "https://search.example.test/mcp".to_owned(),
                                bearer_token: None,
                                headers: vec![],
                            },
                        },
                        McpServerMount {
                            name: "unsupported".to_owned(),
                            transport: McpServerTransport::Sse {
                                url: "https://sse.example.test/mcp".to_owned(),
                                headers: vec![],
                            },
                        },
                    ],
                    resume_session_id: None,
                    session_config: None,

                    source_version: None,
                },
                Arc::new(ChannelSink(tx)),
            )
            .expect("launch v2 http");
        session.send_prompt("check").unwrap();
        let mut got_code = String::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
                match ev {
                    AcpInboundEvent::MessageChunk { text } => got_code.push_str(&text),
                    AcpInboundEvent::PromptFinished { .. } => break,
                    _ => {}
                }
            }
        }
        assert_eq!(got_code, "BRIDGE_CODE:-32602");
        session.terminate().unwrap();

        // V2 resume succeeds on session/resume.
        let (tx_r, _rx_r) = mpsc::channel();
        let resumed = launcher
            .launch_session(
                &AcpSpawnSpec {
                    adapter_id: "custom:v2-http".to_string(),
                    command: PathBuf::from("node"),
                    args: vec![script_path.to_string_lossy().into_owned()],
                    cwd: temp.path().to_path_buf(),
                    env,
                    mcp_mounts: Vec::new(),
                    resume_session_id: Some("v2-res-1".to_string()),
                    session_config: None,

                    source_version: None,
                },
                Arc::new(ChannelSink(tx_r)),
            )
            .expect("v2 resume");
        assert_eq!(resumed.acp_session_id(), "v2-res-1");
        resumed.terminate().unwrap();
    }

    // Kimi builtin prefers session/resume over session/load.
    {
        let mut env = BTreeMap::new();
        env.insert("TEST_MODE".to_string(), "kimi-prefer-resume".to_string());
        let (tx, _rx) = mpsc::channel();
        let kimi = launcher
            .launch_session(
                &AcpSpawnSpec {
                    adapter_id: "builtin:kimi".to_string(),
                    command: PathBuf::from("node"),
                    args: vec![script_path.to_string_lossy().into_owned()],
                    cwd: temp.path().to_path_buf(),
                    env,
                    mcp_mounts: Vec::new(),
                    resume_session_id: Some("kimi-res-1".to_string()),
                    session_config: None,

                    source_version: None,
                },
                Arc::new(ChannelSink(tx)),
            )
            .expect("kimi prefer resume");
        assert_eq!(kimi.acp_session_id(), "kimi-res-1");
        kimi.terminate().unwrap();
    }

    // Codex builtin routes both `mode` and `permission` directly to session/set_mode.
    {
        let mut env = BTreeMap::new();
        env.insert("TEST_MODE".to_string(), "codex-set-mode".to_string());
        let (tx, _rx) = mpsc::channel();
        let codex = launcher
            .launch_session(
                &AcpSpawnSpec {
                    adapter_id: "builtin:codex".to_string(),
                    command: PathBuf::from("node"),
                    args: vec![script_path.to_string_lossy().into_owned()],
                    cwd: temp.path().to_path_buf(),
                    env,
                    mcp_mounts: Vec::new(),
                    resume_session_id: None,
                    session_config: None,

                    source_version: None,
                },
                Arc::new(ChannelSink(tx)),
            )
            .expect("codex session");
        codex
            .set_config_option("mode", &serde_json::json!("plan"))
            .expect("codex mode via set_mode");
        codex
            .set_config_option("permission", &serde_json::json!("auto-edit"))
            .expect("codex permission via set_mode");
        codex.terminate().unwrap();
    }
}

#[test]
#[allow(clippy::disallowed_methods)]
fn offline_local_cli_binaries_version_and_launch_resolve_smoke() {
    let temp = tempfile::tempdir().unwrap();
    let iso_home = temp.path().join("home");
    let iso_data = temp.path().join("data");
    fs::create_dir_all(&iso_home).unwrap();
    fs::create_dir_all(&iso_data).unwrap();

    let installer = ManagedArtifactInstaller::with_install_root(
        ManagedArtifactSource::Disabled,
        iso_data.join("agent-binaries"),
    );

    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let find_in_path = |bin: &str| -> Option<PathBuf> {
        std::env::split_paths(&path_var)
            .map(|dir| dir.join(bin))
            .find(|p| p.is_file())
    };

    // Always exercise offline execution + launch-spec resolution against a fast
    // deterministic local executable in `temp` so the test never triggers slow
    // version-manager shims (e.g. `vite-plus` `node`/`pi` cold-initializing
    // against an empty `HOME`).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let local_cli = temp.path().join("mock-local-cli");
        fs::write(&local_cli, "#!/bin/sh\necho mock-local-cli 1.0.0\n").unwrap();
        fs::set_permissions(&local_cli, fs::Permissions::from_mode(0o755)).unwrap();
        let out = Command::new(&local_cli)
            .arg("--version")
            .env("HOME", &iso_home)
            .env("LODY_DATA_DIR", &iso_data)
            .output()
            .expect("run local mock cli --version");
        assert!(out.status.success());
        assert!(!String::from_utf8_lossy(&out.stdout).trim().is_empty());
        let cfg = AgentConfigRecord {
            id: "smoke-local-cli".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "local-cli".to_string(),
            name: "local-cli".to_string(),
            env: BTreeMap::from([
                ("HOME".to_string(), iso_home.to_string_lossy().into_owned()),
                (
                    "LODY_DATA_DIR".to_string(),
                    iso_data.to_string_lossy().into_owned(),
                ),
            ]),
            custom_acp: Some(CustomCommandSpec {
                command: local_cli.clone(),
                args: vec!["--version".to_string()],
            }),
            runtime_overrides: None,
        };
        let spec = installer
            .resolve_acp_launch_spec(&cfg, temp.path(), Vec::new())
            .expect("resolve local custom launch spec offline");
        assert_eq!(spec.command, local_cli);
    }

    for bin in ["claude", "codex", "grok", "pi", "node", "npx", "uvx"] {
        if let Some(resolved_bin) = find_in_path(bin) {
            let cfg = AgentConfigRecord {
                id: format!("smoke-{bin}"),
                cli_type: "custom".to_string(),
                agent_type: bin.to_string(),
                name: bin.to_string(),
                env: BTreeMap::from([
                    ("HOME".to_string(), iso_home.to_string_lossy().into_owned()),
                    (
                        "LODY_DATA_DIR".to_string(),
                        iso_data.to_string_lossy().into_owned(),
                    ),
                ]),
                custom_acp: Some(CustomCommandSpec {
                    command: resolved_bin.clone(),
                    args: vec!["--version".to_string()],
                }),
                runtime_overrides: None,
            };
            let spec = installer
                .resolve_acp_launch_spec(&cfg, temp.path(), Vec::new())
                .expect("resolve custom launch spec offline");
            assert_eq!(spec.command, resolved_bin);
        }
    }
}

#[test]
fn stdio_acp_send_prompt_blocks_forwards_resource_link_image_and_text_in_order() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("mock-acp-prompt-blocks.mjs");
    let captured_path = temp.path().join("captured-prompts.json");
    let script = format!(
        r#"import fs from 'node:fs';
import readline from 'node:readline';

const capturedPath = {captured_path};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function send(obj) {{
  process.stdout.write(JSON.stringify(obj) + '\n');
}}

rl.on('line', (line) => {{
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {{
    send({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{
        protocolVersion: 2,
        agentCapabilities: {{}},
      }},
    }});
    return;
  }}
  if (msg.method === 'session/new') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'v2-blocks-sess' }} }});
    return;
  }}
  if (msg.method === 'session/close') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{}} }});
    return;
  }}
  if (msg.method === 'session/prompt') {{
    const prompts = fs.existsSync(capturedPath)
      ? JSON.parse(fs.readFileSync(capturedPath, 'utf8'))
      : [];
    prompts.push(msg.params?.prompt ?? null);
    fs.writeFileSync(capturedPath, JSON.stringify(prompts));
    send({{
      jsonrpc: '2.0',
      method: 'session/update',
      params: {{
        sessionId: 'v2-blocks-sess',
        update: {{ sessionUpdate: 'state_update', state: 'running' }},
      }},
    }});
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ messageId: 'm-1' }} }});
    send({{
      jsonrpc: '2.0',
      method: 'session/update',
      params: {{
        sessionId: 'v2-blocks-sess',
        update: {{
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-1',
          content: {{ type: 'text', text: 'blocks-ok' }},
        }},
      }},
    }});
    send({{
      jsonrpc: '2.0',
      method: 'session/update',
      params: {{
        sessionId: 'v2-blocks-sess',
        update: {{ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' }},
      }},
    }});
  }}
}});
"#,
        captured_path =
            serde_json::to_string(&captured_path.to_string_lossy().into_owned()).unwrap()
    );
    fs::write(&script_path, script).unwrap();

    let launcher = StdioAcpLauncher::default();
    let (tx, rx) = mpsc::channel();
    let session = launcher
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "custom".to_string(),
                command: PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            Arc::new(ChannelSink(tx)),
        )
        .expect("launch stdio mock ACP session");

    let blocks = vec![
        lody_ports::AcpPromptBlock::Image {
            data: "AQID".to_string(),
            mime_type: "image/png".to_string(),
        },
        lody_ports::AcpPromptBlock::ResourceLink {
            uri: "file:///tmp/demo%20%231.png".to_string(),
            name: "demo #1.png".to_string(),
            mime_type: Some("image/png".to_string()),
            size: Some(3),
            title: None,
            description: None,
        },
        lody_ports::AcpPromptBlock::Text {
            text: "Inspect attachment".to_string(),
        },
    ];
    session
        .send_prompt_blocks(&blocks)
        .expect("send structured prompt blocks");

    let mut finished = false;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
            finished = true;
            break;
        }
    }
    assert!(finished, "ACP prompt turn must finish");
    session.terminate().expect("terminate session");

    let captured: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&captured_path).unwrap()).unwrap();
    assert_eq!(
        captured,
        serde_json::json!([[
            {
                "type": "image",
                "data": "AQID",
                "mimeType": "image/png"
            },
            {
                "type": "resource_link",
                "uri": "file:///tmp/demo%20%231.png",
                "name": "demo #1.png",
                "mimeType": "image/png",
                "size": 3
            },
            {
                "type": "text",
                "text": "Inspect attachment"
            }
        ]])
    );
}

#[test]
fn d04_subagent_cancel_routes_v2_child_or_v1_extension_without_cancelling_parent() {
    use lody_ports::PortErrorKind;

    let temp = tempfile::tempdir().unwrap();

    // Case A: V2 ACP routes child sessionId via `session/cancel` without touching root session.
    let v2_script = temp.path().join("mock_v2_subagent_cancel.mjs");
    let v2_log = temp.path().join("v2_cancel_calls.jsonl");
    let v2_code = format!(
        r#"
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = {log_path};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function send(obj) {{ process.stdout.write(JSON.stringify(obj) + '\n'); }}
function logCall(obj) {{ fs.appendFileSync(logPath, JSON.stringify(obj) + '\n'); }}

rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ protocolVersion: 2, info: {{ name: 'mock-v2-sub', version: '2.0.0' }}, capabilities: {{ session: {{}} }} }} }});
    return;
  }}
  if (msg.method === 'session/new') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'v2-root' }} }});
    return;
  }}
  if (msg.method === 'session/close') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{}} }});
    return;
  }}
  if (msg.method === 'session/prompt') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ messageId: 'u-1' }} }});
    send({{ jsonrpc: '2.0', method: 'session/update', params: {{ sessionId: 'v2-child-1', update: {{ sessionUpdate: 'state_update', state: 'running' }} }} }});
    send({{ jsonrpc: '2.0', method: 'session/update', params: {{ sessionId: 'v2-root', update: {{ sessionUpdate: 'agent_message_chunk', content: {{ type: 'text', text: 'child-ready' }} }} }} }});
    return;
  }}
  if (msg.method === 'session/cancel') {{
    logCall({{ method: 'session/cancel', sessionId: msg.params?.sessionId ?? null }});
    if (msg.params?.sessionId === 'v2-root') {{
      send({{ jsonrpc: '2.0', method: 'session/update', params: {{ sessionId: 'v2-root', update: {{ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' }} }} }});
    }}
    return;
  }}
}});
"#,
        log_path = serde_json::to_string(&v2_log.to_string_lossy().to_string()).unwrap()
    );
    fs::write(&v2_script, v2_code).unwrap();

    struct NoopSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let _ = self.0.send(event);
        }
    }
    let (v2_tx, v2_rx) = std::sync::mpsc::channel();
    let adapter = StdioAcpLauncher::new(2);
    let v2_sess = adapter
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "mock-v2-sub".to_string(),
                command: PathBuf::from("node"),
                args: vec![v2_script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            Arc::new(NoopSink(v2_tx)),
        )
        .expect("spawn v2 subagent mock");
    v2_sess.send_prompt("run parent").expect("send prompt");
    let mut ready = false;
    while let Ok(ev) = v2_rx.recv_timeout(Duration::from_secs(5)) {
        if matches!(ev, AcpInboundEvent::MessageChunk { ref text } if text == "child-ready") {
            ready = true;
            break;
        }
    }
    assert!(ready, "v2 mock child session update must be processed");
    v2_sess
        .cancel_subagent("v2-child-1")
        .expect("cancel tracked v2 child session");
    let unknown_err = v2_sess
        .cancel_subagent("unknown-child")
        .expect_err("untracked v2 child without extension must fail without cancelling parent");
    assert_eq!(unknown_err.kind, PortErrorKind::CapabilityUnavailable);
    v2_sess.terminate().expect("terminate v2 mock");

    let recorded_v2 = fs::read_to_string(&v2_log).expect("read v2 cancel log");
    let v2_calls: Vec<serde_json::Value> = recorded_v2
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(v2_calls.len(), 1);
    assert_eq!(v2_calls[0]["sessionId"], "v2-child-1");

    // Case B: V1 ACP with `ai.lody/subagents: { version: 1, cancel: true }` calls `_lody/subagents/cancel`.
    let v1_script = temp.path().join("mock_v1_subagent_cancel.mjs");
    let v1_log = temp.path().join("v1_cancel_calls.jsonl");
    let v1_code = format!(
        r#"
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = {log_path};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
function send(obj) {{ process.stdout.write(JSON.stringify(obj) + '\n'); }}
function logCall(obj) {{ fs.appendFileSync(logPath, JSON.stringify(obj) + '\n'); }}

rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{
        protocolVersion: 1,
        info: {{ name: 'mock-v1-sub', version: '1.0.0' }},
        agentCapabilities: {{
          _meta: {{ 'ai.lody/subagents': {{ version: 1, cancel: true }} }}
        }}
      }}
    }});
    return;
  }}
  if (msg.method === 'session/new') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'v1-root' }} }});
    return;
  }}
  if (msg.method === '_lody/subagents/cancel') {{
    logCall({{ method: msg.method, taskId: msg.params?.taskId ?? null }});
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ cancelled: true }} }});
    return;
  }}
  if (msg.method === 'session/cancel') {{
    logCall({{ method: 'session/cancel' }});
    return;
  }}
}});
"#,
        log_path = serde_json::to_string(&v1_log.to_string_lossy().to_string()).unwrap()
    );
    fs::write(&v1_script, v1_code).unwrap();

    let (v1_tx, _v1_rx) = std::sync::mpsc::channel();
    let v1_sess = adapter
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "mock-v1-sub".to_string(),
                command: PathBuf::from("node"),
                args: vec![v1_script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            Arc::new(NoopSink(v1_tx)),
        )
        .expect("spawn v1 subagent mock");
    v1_sess
        .cancel_subagent("task-42")
        .expect("v1 subagent extension cancel");
    v1_sess.terminate().expect("terminate v1 mock");

    let recorded_v1 = fs::read_to_string(&v1_log).expect("read v1 cancel log");
    let v1_calls: Vec<serde_json::Value> = recorded_v1
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(v1_calls.len(), 1);
    assert_eq!(v1_calls[0]["method"], "_lody/subagents/cancel");
    assert_eq!(v1_calls[0]["taskId"], "task-42");
}

#[cfg(unix)]
#[test]
fn d31_acp_v1_terminal_direct_and_v2_downgrade_paths_enforce_scope_env_and_release() {
    let temp = tempfile::tempdir().unwrap();
    let session_workdir = temp.path().join("session-workdir");
    fs::create_dir_all(&session_workdir).unwrap();

    let tool_path = session_workdir.join("emit-exit7.sh");
    fs::write(
        &tool_path,
        "#!/bin/sh\nprintf 'cwd=%s\\n' \"$(pwd)\"\nprintf 'args=%s|%s\\n' \"$1\" \"$2\"\nprintf 'env=%s|%s|%s|%s\\n' \"$SESSION_VAR\" \"$OVERRIDE_VAR\" \"${LODY_SESSION_ID:-unset}\" \"${GH_TOKEN:-unset}\"\nprintf 'err-tail\\n' >&2\nexit 7\n",
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tool_path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let script_path = temp.path().join("mock_v1_terminal_agent.mjs");
    let report_path = temp.path().join("report.json");
    let script = r#"
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.MOCK_MODE || 'v1';
const reportPath = process.env.MOCK_REPORT_PATH;
const toolCmd = process.env.MOCK_TOOL_CMD;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

let nextId = 1000;
const pending = new Map();
function callClient(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const observedInits = [];
let activeSid = 'acp-term-sess-1';

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(msg.error);
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    observedInits.push({
      protocolVersion: msg.params?.protocolVersion,
      clientCapabilities: msg.params?.clientCapabilities ?? null,
      v2Capabilities: msg.params?.capabilities ?? null,
    });
    if (mode === 'v2_reject_to_v1' && msg.params?.protocolVersion === 2) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32022, message: 'v1 only' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-v1-term', version: '1.0.0' },
        agentCapabilities: {},
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSid } });
    return;
  }
  if (msg.method === 'session/prompt') {
    try {
      const mismatchErr = await callClient('terminal/create', {
        sessionId: 'wrong-session',
        command: toolCmd,
      }).then(() => null, (e) => e);

      const created = await callClient('terminal/create', {
        sessionId: activeSid,
        command: toolCmd,
        args: ['alpha beta', '$literal'],
        env: [
          { name: 'OVERRIDE_VAR', value: 'from-term' },
          { name: 'LODY_SESSION_ID', value: 'hijacked-sid' },
          { name: 'GH_TOKEN', value: 'hijacked-token' },
        ],
      });
      const waited = await callClient('terminal/wait_for_exit', {
        sessionId: activeSid,
        terminalId: created.terminalId,
      });
      const output = await callClient('terminal/output', {
        sessionId: activeSid,
        terminalId: created.terminalId,
      });
      const released = await callClient('terminal/release', {
        sessionId: activeSid,
        terminalId: created.terminalId,
      });
      const postReleaseErr = await callClient('terminal/output', {
        sessionId: activeSid,
        terminalId: created.terminalId,
      }).then(() => null, (e) => e);

      fs.writeFileSync(reportPath, JSON.stringify({
        observedInits,
        mismatchErr,
        created,
        waited,
        output,
        released,
        postReleaseErr,
      }));
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } catch (err) {
      fs.writeFileSync(reportPath, JSON.stringify({ observedInits, fatal: err }));
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
    }
  }
});
"#;
    fs::write(&script_path, script).unwrap();

    struct ChannelSink(mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChannelSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let _ = self.0.send(event);
        }
    }

    for mode in ["v1_single_rtt", "v2_reject_to_v1"] {
        let _ = fs::remove_file(&report_path);
        let (tx, rx) = mpsc::channel();
        let launcher = StdioAcpLauncher::new(2);
        let sess = launcher
            .launch_session(
                &AcpSpawnSpec {
                    adapter_id: format!("custom:d31-{mode}"),
                    command: PathBuf::from("node"),
                    args: vec![script_path.to_string_lossy().into_owned()],
                    cwd: session_workdir.clone(),
                    env: BTreeMap::from([
                        ("MOCK_MODE".to_string(), mode.to_string()),
                        (
                            "MOCK_REPORT_PATH".to_string(),
                            report_path.to_string_lossy().into_owned(),
                        ),
                        ("MOCK_TOOL_CMD".to_string(), "./emit-exit7.sh".to_string()),
                        ("SESSION_VAR".to_string(), "from-session".to_string()),
                        ("LODY_SESSION_ID".to_string(), "real-sid".to_string()),
                        ("GH_TOKEN".to_string(), "leaked-gh-secret".to_string()),
                    ]),
                    mcp_mounts: Vec::new(),
                    resume_session_id: None,
                    session_config: None,

                    source_version: None,
                },
                Arc::new(ChannelSink(tx)),
            )
            .expect("launch d31 session");

        sess.send_prompt("run terminal").expect("send prompt");
        let mut finished = false;
        while let Ok(ev) = rx.recv_timeout(Duration::from_secs(3)) {
            if matches!(
                ev,
                AcpInboundEvent::PromptFinished { .. }
                    | AcpInboundEvent::PromptFailed { .. }
                    | AcpInboundEvent::ProcessExited { .. }
            ) {
                if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
                    finished = true;
                }
                break;
            }
        }
        assert!(finished, "{mode}: prompt did not finish");
        sess.terminate().expect("terminate");

        let report: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&report_path).unwrap()).unwrap();
        assert!(report.get("fatal").is_none(), "{mode} fatal: {report}");

        let inits = report["observedInits"].as_array().unwrap();
        let last_init = inits.last().unwrap();
        assert_eq!(last_init["clientCapabilities"]["terminal"], true, "{mode}");
        if mode == "v2_reject_to_v1" {
            assert_eq!(inits.len(), 2);
            assert_eq!(inits[0]["protocolVersion"], 2);
            assert_eq!(inits[1]["protocolVersion"], 1);
        }

        assert_eq!(report["mismatchErr"]["code"], -32602);
        assert_eq!(report["waited"]["exitCode"], 7);
        let out_str = report["output"]["output"].as_str().unwrap();
        let canon_workdir = session_workdir.canonicalize().unwrap();
        assert!(
            out_str.contains(&format!("cwd={}", canon_workdir.display())),
            "expected session workdir in output: {out_str:?}"
        );
        assert!(
            out_str.contains("args=alpha beta|$literal"),
            "expected preserved argv: {out_str:?}"
        );
        assert!(
            out_str.contains("env=from-session|from-term|real-sid|unset"),
            "expected sanitized env: {out_str:?}"
        );
        assert!(out_str.contains("err-tail"));
        assert_eq!(report["output"]["truncated"], false);
        assert_eq!(report["output"]["exitStatus"]["exitCode"], 7);
        assert_eq!(report["released"], serde_json::json!({}));
        assert_eq!(report["postReleaseErr"]["code"], -32602);
        assert!(
            report["postReleaseErr"]["message"]
                .as_str()
                .unwrap()
                .contains("already released")
        );
    }
}

#[cfg(unix)]
#[test]
fn d31_terminal_disabled_paths_grok_probe_auth_archive_and_v2_native_reject_with_32601() {
    let temp = tempfile::tempdir().unwrap();
    let probe_script = temp.path().join("mock_terminal_gate.mjs");
    let marker_file = temp.path().join("should_not_exist.txt");
    let log_file = temp.path().join("gate.jsonl");

    let script = r#"
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.GATE_MODE;
const logPath = process.env.GATE_LOG;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
let nextId = 500;
const pending = new Map();
function callClient(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(msg.error);
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    fs.appendFileSync(logPath, JSON.stringify({
      event: 'init',
      protocolVersion: msg.params?.protocolVersion,
      clientTerminal: msg.params?.clientCapabilities?.terminal ?? null,
      v2CapabilitiesTerminal: msg.params?.capabilities?.terminal ?? null,
      v2AuthTerminal: msg.params?.capabilities?.auth?.terminal ?? null,
    }) + '\n');
    if (mode === 'v2_native') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 2,
          info: { name: 'mock-v2-native', version: '2.0.0' },
          capabilities: { session: { options: {}, archive: true } },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'mock-v1-gate', version: '1.0.0' },
          agentCapabilities: {
            _meta: { 'ai.lody/sessionArchive': { version: 1, mode: 'native' } }
          },
          authMethods: [{ id: 'agent-auth', name: 'Agent Auth', type: 'agent' }],
        },
      });
    }
    return;
  }
  if (msg.method === 'authenticate') {
    const err = await callClient('terminal/create', {
      sessionId: 'auth-none',
      command: 'touch',
      args: [process.env.GATE_MARKER],
    }).then(() => null, (e) => e);
    fs.appendFileSync(logPath, JSON.stringify({ event: 'auth_term', err }) + '\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/archive') {
    const err = await callClient('terminal/create', {
      sessionId: 'arch-1',
      command: 'touch',
      args: [process.env.GATE_MARKER],
    }).then(() => null, (e) => e);
    fs.appendFileSync(logPath, JSON.stringify({ event: 'archive_term', err }) + '\n');
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    if (mode === 'probe') {
      const err = await callClient('terminal/create', {
        sessionId: 'probe-1',
        command: 'touch',
        args: [process.env.GATE_MARKER],
      }).then(() => null, (e) => e);
      fs.appendFileSync(logPath, JSON.stringify({ event: 'probe_term', err }) + '\n');
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'gate-sess-1' } });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const err = await callClient('terminal/create', {
      sessionId: 'gate-sess-1',
      command: 'touch',
      args: [process.env.GATE_MARKER],
    }).then(() => null, (e) => e);
    fs.appendFileSync(logPath, JSON.stringify({ event: 'prompt_term', err }) + '\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
"#;
    fs::write(&probe_script, script).unwrap();

    struct ChannelSink(mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChannelSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let _ = self.0.send(event);
        }
    }

    // 1. builtin:grok (V1 session)
    fs::write(&log_file, "").unwrap();
    let (tx, rx) = mpsc::channel();
    let grok_sess = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "builtin:grok".to_string(),
            command: PathBuf::from("node"),
            args: vec![probe_script.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::from([
                ("GATE_MODE".to_string(), "grok".to_string()),
                (
                    "GATE_LOG".to_string(),
                    log_file.to_string_lossy().into_owned(),
                ),
                (
                    "GATE_MARKER".to_string(),
                    marker_file.to_string_lossy().into_owned(),
                ),
            ]),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        },
        Arc::new(ChannelSink(tx)),
        Duration::from_secs(10),
    )
    .expect("spawn grok mock");
    grok_sess.send_prompt("try terminal").unwrap();
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
            break;
        }
    }
    grok_sess.terminate().unwrap();
    let grok_log = fs::read_to_string(&log_file).unwrap();
    let grok_rows: Vec<serde_json::Value> = grok_log
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(grok_rows[0]["clientTerminal"], false);
    assert!(grok_rows[0]["v2CapabilitiesTerminal"].is_null());
    assert!(grok_rows[0]["v2AuthTerminal"].is_null());
    assert_eq!(grok_rows[1]["err"]["code"], -32601);

    // 2. Explicit terminal disabled override
    fs::write(&log_file, "").unwrap();
    let (tx2, rx2) = mpsc::channel();
    let disabled_sess = StdioAcpSession::spawn_with_options(
        &AcpSpawnSpec {
            adapter_id: "custom:disabled-term".to_string(),
            command: PathBuf::from("node"),
            args: vec![probe_script.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::from([
                ("GATE_MODE".to_string(), "disabled".to_string()),
                (
                    "GATE_LOG".to_string(),
                    log_file.to_string_lossy().into_owned(),
                ),
                (
                    "GATE_MARKER".to_string(),
                    marker_file.to_string_lossy().into_owned(),
                ),
            ]),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        },
        Arc::new(ChannelSink(tx2)),
        Duration::from_secs(10),
        None,
        Some(false),
    )
    .expect("spawn disabled-terminal mock");
    disabled_sess.send_prompt("try terminal").unwrap();
    while let Ok(ev) = rx2.recv_timeout(Duration::from_secs(5)) {
        if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
            break;
        }
    }
    disabled_sess.terminate().unwrap();
    let disabled_rows: Vec<serde_json::Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(disabled_rows[0]["clientTerminal"], false);
    assert_eq!(disabled_rows[1]["err"]["code"], -32601);

    // 3. V2 native: never declares capabilities.terminal and rejects terminal/create with -32601
    fs::write(&log_file, "").unwrap();
    let (tx3, rx3) = mpsc::channel();
    let v2_sess = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "custom:v2-native".to_string(),
            command: PathBuf::from("node"),
            args: vec![probe_script.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::from([
                ("GATE_MODE".to_string(), "v2_native".to_string()),
                (
                    "GATE_LOG".to_string(),
                    log_file.to_string_lossy().into_owned(),
                ),
                (
                    "GATE_MARKER".to_string(),
                    marker_file.to_string_lossy().into_owned(),
                ),
            ]),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        },
        Arc::new(ChannelSink(tx3)),
        Duration::from_secs(10),
    )
    .expect("spawn v2 native mock");
    v2_sess.send_prompt("try terminal").unwrap();
    while let Ok(ev) = rx3.recv_timeout(Duration::from_secs(5)) {
        if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
            break;
        }
    }
    v2_sess.terminate().unwrap();
    let v2_rows: Vec<serde_json::Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(v2_rows[0]["v2CapabilitiesTerminal"].is_null());
    assert_eq!(v2_rows[1]["err"]["code"], -32601);

    // 4. Capability probe, authenticate, and standalone archive RPC
    let installer = ManagedArtifactInstaller::with_install_root(
        ManagedArtifactSource::OfflineBundle {
            bundle_dir: temp.path().to_path_buf(),
        },
        temp.path().join("bin"),
    );

    fs::write(&log_file, "").unwrap();
    let probe_cfg = AgentConfigRecord {
        id: "cfg-gate-probe".to_string(),
        cli_type: "custom".to_string(),
        agent_type: "gate-probe".to_string(),
        name: "Gate Probe".to_string(),
        env: BTreeMap::from([
            ("GATE_MODE".to_string(), "probe".to_string()),
            (
                "GATE_LOG".to_string(),
                log_file.to_string_lossy().into_owned(),
            ),
            (
                "GATE_MARKER".to_string(),
                marker_file.to_string_lossy().into_owned(),
            ),
        ]),
        custom_acp: Some(CustomCommandSpec {
            command: PathBuf::from("node"),
            args: vec![probe_script.to_string_lossy().into_owned()],
        }),
        runtime_overrides: None,
    };
    let probe_out = installer
        .probe_acp_capabilities(&probe_cfg, false, &|_| {})
        .expect("probe");
    assert!(probe_out.success);
    let probe_rows: Vec<serde_json::Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(probe_rows[0]["clientTerminal"], false);
    assert!(probe_rows[0]["v2AuthTerminal"].is_null());
    assert_eq!(probe_rows[1]["err"]["code"], -32601);

    fs::write(&log_file, "").unwrap();
    let mut auth_cfg = probe_cfg.clone();
    auth_cfg
        .env
        .insert("GATE_MODE".to_string(), "auth".to_string());
    let auth_out = installer
        .authenticate_acp(
            Some(&auth_cfg),
            &AcpAuthenticateRequest {
                workspace_id: WorkspaceId("ws-gate".to_string()),
                request_id: "auth-gate-1".to_string(),
                action: AcpAuthenticateAction::Start {
                    config_id: "cfg-gate-probe".to_string(),
                    method_id: Some("agent-auth".to_string()),
                },
            },
            &|_| {},
        )
        .expect("auth");
    assert!(auth_out.success);
    let auth_rows: Vec<serde_json::Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(auth_rows[0]["clientTerminal"], false);
    assert!(auth_rows[0]["v2AuthTerminal"].is_null());
    assert_eq!(auth_rows[1]["err"]["code"], -32601);

    fs::write(&log_file, "").unwrap();
    let launcher = StdioAcpLauncher::new(2);
    let arch_out = launcher
        .set_session_archived(
            &AcpSpawnSpec {
                adapter_id: "custom:gate-archive".to_string(),
                command: PathBuf::from("node"),
                args: vec![probe_script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::from([
                    ("GATE_MODE".to_string(), "v2_native".to_string()),
                    (
                        "GATE_LOG".to_string(),
                        log_file.to_string_lossy().into_owned(),
                    ),
                    (
                        "GATE_MARKER".to_string(),
                        marker_file.to_string_lossy().into_owned(),
                    ),
                ]),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,

                source_version: None,
            },
            "arch-1",
            true,
        )
        .expect("archive");
    assert_eq!(arch_out, AcpSessionArchiveOutcome::Native);
    let arch_rows: Vec<serde_json::Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(arch_rows[0]["clientTerminal"], false);
    assert!(arch_rows[0]["v2AuthTerminal"].is_null());
    assert_eq!(arch_rows[1]["err"]["code"], -32601);

    assert!(
        !marker_file.exists(),
        "disabled terminal paths must never execute terminal commands"
    );
}

#[cfg(unix)]
#[test]
fn d31_non_blocking_reader_cancel_wait_utf8_limit_and_shutdown_cleanup() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("mock_v1_concurrent.mjs");
    let report_path = temp.path().join("concurrent.json");
    let orphan_pid_path = temp.path().join("orphan_sleep.pid");

    let script = r#"
import fs from 'node:fs';
import readline from 'node:readline';

const reportPath = process.env.CONC_REPORT;
const orphanPidPath = process.env.ORPHAN_PID_PATH;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

let nextId = 2000;
const pending = new Map();
function callClient(method, params, explicitId) {
  const id = explicitId ?? nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(msg.error);
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'conc-sess-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText === 'phase1') {
      // 1. Slow command: prove reader is non-blocking and $/cancel_request wakes wait_for_exit.
      const slow = await callClient('terminal/create', {
        sessionId: 'conc-sess-1',
        command: '/bin/sh',
        args: ['-c', 'printf "tick\\n"; sleep 20'],
      });
      const waitPromise = callClient('terminal/wait_for_exit', {
        sessionId: 'conc-sess-1',
        terminalId: slow.terminalId,
      }, 'wait-slow-1').then(() => null, (e) => e);

      // While wait_for_exit is pending, terminal/output and kill must not deadlock on reader!
      const liveOut = await callClient('terminal/output', {
        sessionId: 'conc-sess-1',
        terminalId: slow.terminalId,
      });
      send({
        jsonrpc: '2.0',
        method: '$/cancel_request',
        params: { requestId: 'wait-slow-1' },
      });
      const cancelErr = await waitPromise;
      await callClient('terminal/kill', {
        sessionId: 'conc-sess-1',
        terminalId: slow.terminalId,
      });
      const afterKillWait = await callClient('terminal/wait_for_exit', {
        sessionId: 'conc-sess-1',
        terminalId: slow.terminalId,
      });
      await callClient('terminal/release', {
        sessionId: 'conc-sess-1',
        terminalId: slow.terminalId,
      });

      // 2. UTF-8 byte-limit truncation
      const utf8 = await callClient('terminal/create', {
        sessionId: 'conc-sess-1',
        command: '/bin/sh',
        args: ['-c', 'printf "hello😀world"'],
        outputByteLimit: 8,
      });
      await callClient('terminal/wait_for_exit', {
        sessionId: 'conc-sess-1',
        terminalId: utf8.terminalId,
      });
      const utf8Out = await callClient('terminal/output', {
        sessionId: 'conc-sess-1',
        terminalId: utf8.terminalId,
      });
      await callClient('terminal/release', {
        sessionId: 'conc-sess-1',
        terminalId: utf8.terminalId,
      });

      fs.writeFileSync(reportPath, JSON.stringify({
        liveOut,
        cancelErr,
        afterKillWait,
        utf8Out,
      }));
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (promptText === 'phase2_orphan') {
      // Spawn an active sleep terminal and wait until its PID file is written before notifying Rust.
      await callClient('terminal/create', {
        sessionId: 'conc-sess-1',
        command: '/bin/sh',
        args: ['-c', `echo $$ > "${orphanPidPath}"; exec sleep 25`],
      });
      while (!fs.existsSync(orphanPidPath) || !fs.readFileSync(orphanPidPath, 'utf8').trim()) {
        await new Promise((r) => setTimeout(r, 10));
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'conc-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'orphan-started' } },
        },
      });
    }
  }
});
"#;
    fs::write(&script_path, script).unwrap();

    struct ChannelSink(mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChannelSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let _ = self.0.send(event);
        }
    }

    let (tx, rx) = mpsc::channel();
    let sess = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "custom:d31-conc".to_string(),
            command: PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::from([
                (
                    "CONC_REPORT".to_string(),
                    report_path.to_string_lossy().into_owned(),
                ),
                (
                    "ORPHAN_PID_PATH".to_string(),
                    orphan_pid_path.to_string_lossy().into_owned(),
                ),
            ]),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,

            source_version: None,
        },
        Arc::new(ChannelSink(tx)),
        Duration::from_secs(10),
    )
    .expect("spawn concurrent terminal mock");

    sess.send_prompt("phase1").unwrap();
    let mut phase1_done = false;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(10)) {
        if matches!(ev, AcpInboundEvent::PromptFinished { .. }) {
            phase1_done = true;
            break;
        }
    }
    assert!(phase1_done, "phase1 did not finish");

    let report: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&report_path).unwrap()).unwrap();
    assert_eq!(report["cancelErr"]["code"], -32800);
    assert!(report["liveOut"]["exitStatus"].is_null());
    assert_eq!(report["afterKillWait"]["signal"], "SIGTERM");
    assert_eq!(report["utf8Out"]["truncated"], true);
    assert_eq!(report["utf8Out"]["output"], "world");

    // Phase 2: start an active terminal command and terminate the session; child must be killed!
    sess.send_prompt("phase2_orphan").unwrap();
    let mut saw_started = false;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        if matches!(ev, AcpInboundEvent::MessageChunk { ref text } if text == "orphan-started") {
            saw_started = true;
            break;
        }
    }
    assert!(saw_started);
    let orphan_pid: u32 = fs::read_to_string(&orphan_pid_path)
        .expect("orphan pid file")
        .trim()
        .parse()
        .expect("parse orphan pid");

    sess.terminate().expect("terminate session");

    let mut dead = false;
    for _ in 0..80 {
        let alive = Command::new("/bin/kill")
            .args(["-0", &orphan_pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !alive {
            dead = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(
        dead,
        "session terminate must kill active terminal child pid {orphan_pid}"
    );
}
