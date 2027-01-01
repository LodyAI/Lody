#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use lody_app_protocol::navigation::{
    NavigationGroupBy, NavigationList, NavigationPart, NavigationScope,
};
use lody_app_protocol::next::{
    MESSAGE_BYTES, MachineFlockRow, Page, PageRequest, Position, Query, Read, RowDetail, SessionId,
    Watch, Window, WorkspaceAttachResult, WorkspaceCatalogRow,
};
use lody_app_protocol::workspace_commands::{
    NavigationMoveSectionResult, NavigationMoveSessionResult, SessionBatchResult,
    SessionCreateTabResult, SessionRenameResult, SessionSetArchivedResult, SessionSetPinnedResult,
    SettingsChangeResult,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_AGENT_RENAME, METHOD_AUTOMATION_CANCEL, METHOD_CATALOG_CREATE, METHOD_INITIALIZE,
    METHOD_INITIALIZED, METHOD_NAVIGATION_MOVE_SECTION, METHOD_NAVIGATION_MOVE_SESSION,
    METHOD_PROJECT_ARCHIVE, METHOD_PROJECT_ENABLE, METHOD_PROJECT_STOP, METHOD_SESSION_BATCH,
    METHOD_SESSION_CREATE_TAB, METHOD_SESSION_DELETE, METHOD_SESSION_NEW_CHILD,
    METHOD_SESSION_RENAME, METHOD_SESSION_SET_ARCHIVED, METHOD_SESSION_SET_PINNED,
    METHOD_SETTINGS_CHANGE, METHOD_VIEW_CHANGED, METHOD_VIEW_READ, METHOD_VIEW_WATCH,
    METHOD_WORKSPACE_ATTACH, RequestId, WireFrame, WireFrameKind, WireFrameReassembler,
    error_codes, split_into_wire_chunks,
};
use lody_app_server::transport::start_uds_server;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_engine::LoroEngineHub;
use lody_env::{HostEnv, keys};
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort as _, MachineIdentityPort, SequentialIdGenerator,
    VirtualClock, WorkspaceId,
};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

struct Pipe {
    stream: UnixStream,
    buf: Vec<u8>,
    reassembler: WireFrameReassembler,
    seq: u32,
    ack: u32,
}

impl Pipe {
    async fn connect(path: &std::path::Path) -> Self {
        Self {
            stream: UnixStream::connect(path).await.expect("connect"),
            buf: Vec::with_capacity(8192),
            reassembler: WireFrameReassembler::new(),
            seq: 0,
            ack: 0,
        }
    }

    async fn send<T: serde::Serialize>(&mut self, msg: &T) {
        let payload = serde_json::to_vec(msg).expect("encode json");
        self.seq += 1;
        let seq = self.seq;
        let chunks = split_into_wire_chunks(
            WireFrameKind::RpcJson,
            0,
            1,
            self.ack,
            None,
            &payload,
            || seq,
        )
        .expect("chunk");
        for chunk in chunks {
            let bytes = chunk.encode().expect("encode frame");
            self.stream.write_all(&bytes).await.expect("write");
        }
        self.stream.flush().await.expect("flush");
    }

    async fn recv_json(&mut self) -> Value {
        let mut scratch = [0u8; 8192];
        loop {
            while let Some((frame, used)) =
                WireFrame::try_decode_prefix(&self.buf).expect("decode prefix")
            {
                self.buf.drain(..used);
                if frame.seq_id > self.ack {
                    self.ack = frame.seq_id;
                }
                if let Some(msg) = self.reassembler.push(frame).expect("push") {
                    if msg.kind == WireFrameKind::RpcJson {
                        return serde_json::from_slice(&msg.payload).expect("parse json");
                    }
                    if msg.kind == WireFrameKind::Ping {
                        let pong =
                            WireFrame::control(WireFrameKind::Pong, self.ack, None).expect("pong");
                        self.stream
                            .write_all(&pong.encode().expect("encode pong"))
                            .await
                            .expect("write pong");
                    }
                }
            }
            let n = tokio::time::timeout(Duration::from_secs(5), self.stream.read(&mut scratch))
                .await
                .expect("recv timeout")
                .expect("read");
            assert!(n > 0, "unexpected EOF");
            self.buf.extend_from_slice(&scratch[..n]);
        }
    }

    async fn request(&mut self, id: u32, method: &str, params: Value) -> Value {
        let req_id = RequestId::Number(i64::from(id));
        self.send(&JsonRpcRequest::new(req_id, method, Some(params)))
            .await;
        loop {
            let msg = self.recv_json().await;
            if msg.get("method").is_some() {
                continue;
            }
            assert_eq!(msg["id"], i64::from(id));
            return msg;
        }
    }

    async fn close(mut self) {
        let frame = WireFrame::control(WireFrameKind::Close, self.ack, None).expect("close");
        self.stream
            .write_all(&frame.encode().expect("encode close"))
            .await
            .expect("write close");
        self.stream.flush().await.expect("flush close");
    }
}

async fn handshake(pipe: &mut Pipe, token: &str) {
    let reply = pipe
        .request(
            1,
            METHOD_INITIALIZE,
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::UiClient,
                token: token.to_owned(),
                client_instance_id: "canon-p3e-ws-test".to_owned(),
                invocation_token: None,
                capabilities: vec!["raw-pipe-v1".to_owned()],
                client_name: Some("test".to_owned()),
                client_version: Some("0.1.0".to_owned()),
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("init params"),
        )
        .await;
    let resp: JsonRpcResponse = serde_json::from_value(reply).expect("init resp");
    assert!(resp.error.is_none(), "{resp:?}");
    let init: InitializeResult =
        serde_json::from_value(resp.result.expect("result")).expect("init result");
    assert_eq!(init.role, ClientRole::UiClient);
    pipe.send(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::UiClient,
            ))
            .expect("initialized"),
        ),
    ))
    .await;
}

async fn read_page(pipe: &mut Pipe, id: u32, query: Query, rows: u16, at: Position) -> Page {
    let resp = pipe
        .request(
            id,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query,
                window: Window {
                    at,
                    rows,
                    bytes: MESSAGE_BYTES,
                },
            }))
            .expect("encode read"),
        )
        .await;
    assert!(resp.get("error").is_none(), "view/read failed: {resp}");
    serde_json::from_value(resp["result"]["page"].clone()).expect("decode page")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn phase3e_workspace_views_and_29_commands_roundtrip_over_uds() {
    let tmp = tempfile::tempdir().expect("tmp");
    let dir = tmp.path().join("d");
    let env = HostEnv::from_lookup(|key| match key {
        keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
        keys::LODY_DATA_DIR => Some(dir.to_string_lossy().into_owned()),
        keys::LODY_PLATFORM => Some("local".to_owned()),
        keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
        keys::USER => Some("tester".to_owned()),
        _ => None,
    })
    .expect("env");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    fs::create_dir_all(&dir).expect("create data dir");
    let machine_id = LocalMachineIdentityStore::new(MachineIdentityConfig {
        data_dir: dir.clone(),
        is_default_data_dir: false,
        namespace: env.platform.namespace().to_string(),
        user_identity: env.user_identity.clone(),
        state_anchor_dir: env.state_anchor_dir.clone(),
        platform: HostEnv::os_platform_tag(),
    })
    .with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>)
    .get_or_create_machine_id()
    .expect("machine id");

    let ws = WorkspaceId("lw_p3e".to_owned());
    let sid = "s-p3e";
    let bot_id = format!("bot:primary:{}:local:owner", ws.0);

    {
        let hub = LoroEngineHub::open_dir(&dir, machine_id.clone()).expect("open hub");
        let machine_key = format!("machine-{}", machine_id.0);
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, machine_id.0),
        };
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["m", &machine_key, "ownerUserId"], &json!("local:owner"))],
        )
        .expect("seed machine owner");
        hub.flock_put_batch(
            &ws,
            &wf_room,
            &[
                (
                    &["pinSection", "sec-1"],
                    &json!({ "label": "Pinned Work", "orderKey": "a0", "collapsed": false, "revision": 2 }),
                ),
                (
                    &["pinSection", "sec-2"],
                    &json!({ "id": "sec-2", "name": "Second Work", "orderKey": "B0", "collapsed": false, "revision": 1 }),
                ),
                (
                    &["mcpServer", "mcp-1"],
                    &json!({
                        "name": "GitHub MCP",
                        "description": "Repo tools",
                        "enabledByDefault": true,
                        "env": { "GITHUB_TOKEN": "ghp_super_secret" },
                        "command": "/usr/local/bin/secret-mcp"
                    }),
                ),
                (
                    &["agentRole", "role-1"],
                    &json!({
                        "name": "Reviewer",
                        "visibility": "workspace",
                        "ownerUserId": "local:owner",
                        "targets": [{ "machineId": machine_id.0, "agentConfigId": "ag-1" }]
                    }),
                ),
                (
                    &["bot", &bot_id],
                    &json!({
                        "v": 1,
                        "id": bot_id,
                        "kind": "primary",
                        "visibility": "workspace",
                        "ownerUserId": "local:owner",
                        "machineId": machine_id.0,
                        "activeSessionId": "s-p3e-bot",
                        "name": "Lody Primary",
                        "updatedAt": 100
                    }),
                ),
                (
                    &["project", "grp-1"],
                    &json!({
                        "name": "Core Group",
                        "members": [{ "localProjectId": "lp-1", "rootPath": "/Users/secret/core" }]
                    }),
                ),
                (
                    &["gitId", "local:owner"],
                    &json!({ "m": "custom", "n": "Owner", "e": "owner@example.com", "u": 5 }),
                ),
                (
                    &["gitId", "other:user"],
                    &json!({ "m": "custom", "n": "Foreign", "e": "foreign@example.com", "u": 6 }),
                ),
            ],
        )
        .expect("seed workspace flock");
        hub.flock_put_batch(
            &ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "ag-1"],
                    &json!({
                        "id": "ag-1",
                        "machineId": machine_id.0,
                        "name": "Codex",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "enabled": true,
                        "env": { "OPENAI_API_KEY": "sk-never-emit" },
                        "command": "/opt/secret/codex"
                    }),
                ),
                (
                    &["localProject", "lp-1"],
                    &json!({
                        "id": "lp-1",
                        "name": "Lody Repo",
                        "rootPath": "/Users/secret/lody",
                        "repoFullName": "lodyai/lody",
                        "repoProvider": "github"
                    }),
                ),
                (&["dotlodyPath"], &json!("/Users/secret/.lody")),
                (
                    &["capability", "git"],
                    &json!({ "name": "git", "enabled": true, "version": "2.45" }),
                ),
                (
                    &["acpCapability", "cfg-1"],
                    &json!({
                        "cliType": "builtin",
                        "agentType": "codex",
                        "cacheVersion": 14,
                        "provenance": "runtime",
                        "sourceVersion": "builtin-codex@1.0.0",
                        "acknowledgedSteer": true,
                        "sessionFork": true,
                        "sessionTitle": true,
                        "goalActions": ["set", "pause"],
                        "modes": [
                            { "id": "auto", "name": "Auto", "description": "Auto mode" }
                        ],
                        "models": [
                            {
                                "modelId": "gpt-5.4",
                                "name": "GPT-5.4",
                                "description": "Flagship",
                                "_meta": { "internal": "meta-secret-never-emit" }
                            }
                        ],
                        "configOptions": [
                            {
                                "id": "reasoning_effort",
                                "name": "Reasoning effort",
                                "category": "thought_level",
                                "currentValue": "high",
                                "options": [
                                    { "value": "low", "name": "Low" },
                                    { "value": "high", "name": "High" }
                                ]
                            },
                            {
                                "id": "api_key_override",
                                "name": "API Key",
                                "currentValue": "sk-acp-secret-never-emit",
                                "options": [
                                    { "value": "sk-acp-choice-secret", "name": "Secret" }
                                ]
                            },
                            {
                                "id": "auth_token",
                                "name": "Auth Token",
                                "currentValue": "tok-acp-secret-never-emit"
                            }
                        ],
                        "availableCommands": [
                            { "name": "compact", "description": "Compact context" }
                        ],
                        "authMethods": [
                            { "type": "terminal", "id": "login", "args": ["--token", "auth-method-secret"] }
                        ],
                        "fetchedAt": 1_760_000_000_000u64,
                        "revision": 7
                    }),
                ),
                (
                    &["providerSetup", "setup-1"],
                    &json!({
                        "v": 1,
                        "id": "setup-1",
                        "machineId": machine_id.0,
                        "status": "awaiting-auth",
                        "config": {
                            "agentType": "claude",
                            "env": { "ANTHROPIC_API_KEY": "sk-setup-secret-never-emit" }
                        },
                        "updatedAt": 1_760_000_001_000u64
                    }),
                ),
                (
                    &["rateLimit", "cfg-1", "codex", "default"],
                    &json!({
                        "windows": [
                            {
                                "label": "5h",
                                "usedPercent": 100.0,
                                "resetsAtEpochSeconds": 1_760_003_600
                            }
                        ],
                        "updatedAt": 1_760_000_002_000u64
                    }),
                ),
            ],
        )
        .expect("seed machine flock");
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".to_owned(), json!(sid)),
                ("machineId".to_owned(), json!(machine_id.0)),
                ("userId".to_owned(), json!("local:owner")),
                ("historyBackend".to_owned(), json!("roost")),
                ("cliType".to_owned(), json!("builtin")),
                ("agentType".to_owned(), json!("codex")),
                ("agentConfigId".to_owned(), json!("ag-1")),
                ("status".to_owned(), json!({ "type": "idle" })),
                ("title".to_owned(), json!("Initial Title")),
                ("titleSource".to_owned(), json!("user")),
                (
                    "project".to_owned(),
                    json!({ "kind": "local", "localProjectId": "lp-1", "name": "Lody Repo", "rootPath": "/Users/secret/lody" }),
                ),
            ]),
        )
        .expect("seed session");
        hub.create_loro_session_meta(
            &ws,
            "s-p3e-bot",
            &BTreeMap::from([
                ("id".to_owned(), json!("s-p3e-bot")),
                ("machineId".to_owned(), json!(machine_id.0)),
                ("userId".to_owned(), json!("local:owner")),
                ("historyBackend".to_owned(), json!("roost")),
                ("cliType".to_owned(), json!("builtin")),
                ("agentType".to_owned(), json!("codex")),
                ("agentConfigId".to_owned(), json!("ag-1")),
                ("status".to_owned(), json!({ "type": "idle" })),
                ("title".to_owned(), json!("Lody Primary")),
                ("bot".to_owned(), json!({ "version": 1, "botId": bot_id })),
            ]),
        )
        .expect("seed bot session");
        hub.create_loro_session_meta(
            &ws,
            "s-p3e-2",
            &BTreeMap::from([
                ("id".to_owned(), json!("s-p3e-2")),
                ("machineId".to_owned(), json!(machine_id.0)),
                ("userId".to_owned(), json!("local:owner")),
                ("historyBackend".to_owned(), json!("roost")),
                ("cliType".to_owned(), json!("builtin")),
                ("agentType".to_owned(), json!("codex")),
                ("agentConfigId".to_owned(), json!("ag-1")),
                ("status".to_owned(), json!({ "type": "idle" })),
                ("title".to_owned(), json!("Second Session")),
                ("titleSource".to_owned(), json!("user")),
                (
                    "project".to_owned(),
                    json!({ "kind": "local", "localProjectId": "lp-1", "name": "Lody Repo", "rootPath": "/Users/secret/lody" }),
                ),
            ]),
        )
        .expect("seed second session");
        hub.suspend_storage().await.expect("suspend seed hub");
    }

    let mut cfg =
        AppServerAssemblyConfig::new(dir.clone(), "host-p3e".to_owned(), None, clock.clone(), ids);
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.host_env = Some(env);
    cfg.daemon_config.enable_local_ipc = false;
    let state = Box::pin(build_assembled_server_state(cfg))
        .await
        .expect("assemble");
    fs::write(
        dir.join("local-identity.json"),
        br#"{"userId":"local:owner"}"#,
    )
    .expect("identity");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_p3e","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("p3e.sock");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
    let (token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket).await;
    handshake(&mut ui, &token).await;

    let attach = ui
        .request(2, METHOD_WORKSPACE_ATTACH, json!({ "workspaceId": ws.0 }))
        .await;
    let attached: WorkspaceAttachResult =
        serde_json::from_value(attach["result"].clone()).expect("attach");
    assert_eq!(attached.workspace_id, ws);

    // 1. RuntimeState
    let rt_page = read_page(
        &mut ui,
        3,
        Query::RuntimeState {
            workspace_id: ws.clone(),
        },
        1,
        Position::Tail,
    )
    .await;
    assert_eq!(rt_page.items.len(), 1);
    assert!(matches!(
        rt_page.items[0].detail,
        Some(RowDetail::RuntimeState(_))
    ));

    // 2. Interactions (empty session)
    let int_page = read_page(
        &mut ui,
        4,
        Query::Interactions {
            workspace_id: ws.clone(),
            session_id: SessionId(sid.to_owned()),
        },
        16,
        Position::Head,
    )
    .await;
    assert!(int_page.items.is_empty());

    // 3. WorkspaceCatalog (redacts secrets & foreign gitId)
    let cat_page = read_page(
        &mut ui,
        5,
        Query::WorkspaceCatalog {
            workspace_id: ws.clone(),
        },
        32,
        Position::Head,
    )
    .await;
    assert_eq!(cat_page.items.len(), 7);
    let cat_wire = serde_json::to_string(&cat_page).expect("encode cat");
    for forbidden in [
        "ghp_super_secret",
        "secret-mcp",
        "/Users/secret",
        "foreign@example.com",
    ] {
        assert!(!cat_wire.contains(forbidden), "catalog leaked {forbidden}");
    }
    assert!(cat_page.items.iter().any(|r| matches!(
        r.detail.as_ref(),
        Some(RowDetail::WorkspaceCatalog(e)) if matches!(e.as_ref(), WorkspaceCatalogRow::McpServer { .. })
    )));

    // 4. MachineFlock (full + family filter, zero env secrets or raw paths)
    let mf_page = read_page(
        &mut ui,
        6,
        Query::MachineFlock {
            workspace_id: ws.clone(),
            machine_id: machine_id.clone(),
            families: None,
        },
        32,
        Position::Head,
    )
    .await;
    assert_eq!(mf_page.items.len(), 7);
    let mf_wire = serde_json::to_string(&mf_page).expect("encode mf");
    for forbidden in [
        "sk-never-emit",
        "sk-acp-secret",
        "sk-provider-setup-secret",
        "/opt/secret",
        "/Users/secret",
    ] {
        assert!(
            !mf_wire.contains(forbidden),
            "machine flock leaked {forbidden}"
        );
    }
    let mf_filtered = read_page(
        &mut ui,
        7,
        Query::MachineFlock {
            workspace_id: ws.clone(),
            machine_id: machine_id.clone(),
            families: Some(vec!["localProject".to_owned(), "dotlodyPath".to_owned()]),
        },
        32,
        Position::Head,
    )
    .await;
    assert_eq!(mf_filtered.items.len(), 2);
    assert!(matches!(
        mf_filtered.items[0].detail.as_ref(),
        Some(RowDetail::MachineFlock(e)) if matches!(e.as_ref(), MachineFlockRow::LocalProject { .. })
    ));

    // 4b. MachineFlock acpCapability projection (full steer/modes/models/safe configOptions, zero secrets)
    let acp_page = read_page(
        &mut ui,
        42,
        Query::MachineFlock {
            workspace_id: ws.clone(),
            machine_id: machine_id.clone(),
            families: Some(vec!["acpCapability".to_owned()]),
        },
        16,
        Position::Head,
    )
    .await;
    assert_eq!(acp_page.items.len(), 1);
    let acp_wire = serde_json::to_string(&acp_page).expect("encode acp");
    for forbidden in [
        "sk-acp-secret-never-emit",
        "sk-acp-choice-secret",
        "tok-acp-secret-never-emit",
        "auth-method-secret",
        "meta-secret-never-emit",
    ] {
        assert!(
            !acp_wire.contains(forbidden),
            "acpCapability leaked {forbidden}"
        );
    }
    match acp_page.items[0].detail.as_ref() {
        Some(RowDetail::MachineFlock(e)) => match e.as_ref() {
            MachineFlockRow::AcpCapability {
                id,
                acknowledged_steer,
                session_fork,
                session_title,
                goal_actions,
                modes,
                models,
                config_options,
                available_commands,
                ..
            } => {
                assert_eq!(id, "cfg-1");
                assert_eq!(*acknowledged_steer, Some(true));
                assert_eq!(*session_fork, Some(true));
                assert_eq!(*session_title, Some(true));
                assert_eq!(goal_actions, &["set", "pause"]);
                assert_eq!(modes.len(), 1);
                assert_eq!(modes[0].id, "auto");
                assert_eq!(models.len(), 1);
                assert_eq!(models[0].model_id, "gpt-5.4");
                assert_eq!(config_options.len(), 1);
                assert_eq!(config_options[0].id, "reasoning_effort");
                assert_eq!(config_options[0].current_value.as_deref(), Some("high"));
                assert_eq!(available_commands.len(), 1);
                assert_eq!(available_commands[0].name, "compact");
            }
            other => panic!("expected AcpCapability, got {other:?}"),
        },
        other => panic!("expected MachineFlock detail, got {other:?}"),
    }

    // 4c. MachineFlock providerSetup & rateLimit projection (secret-free)
    let setup_rl_page = read_page(
        &mut ui,
        43,
        Query::MachineFlock {
            workspace_id: ws.clone(),
            machine_id: machine_id.clone(),
            families: Some(vec!["providerSetup".to_owned(), "rateLimit".to_owned()]),
        },
        16,
        Position::Head,
    )
    .await;
    assert_eq!(setup_rl_page.items.len(), 2);
    let setup_rl_wire = serde_json::to_string(&setup_rl_page).expect("encode setup/rl");
    assert!(
        !setup_rl_wire.contains("sk-setup-secret-never-emit"),
        "providerSetup leaked secret"
    );
    assert!(setup_rl_page.items.iter().any(|r| matches!(
        r.detail.as_ref(),
        Some(RowDetail::MachineFlock(e)) if matches!(
            e.as_ref(),
            MachineFlockRow::ProviderSetup { id, provider, status, .. }
                if id == "setup-1" && provider == "claude" && status == "awaiting-auth"
        )
    )));
    assert!(setup_rl_page.items.iter().any(|r| matches!(
        r.detail.as_ref(),
        Some(RowDetail::MachineFlock(e)) if matches!(
            e.as_ref(),
            MachineFlockRow::RateLimit {
                agent_config_id: Some(cfg),
                cli_type: Some(cli),
                limit_id,
                status,
                reset_at_ms: Some(1_760_003_600_000),
                ..
            } if cfg == "cfg-1" && cli == "codex" && limit_id == "default" && status == "exhausted"
        )
    )));

    // 5. Schedules (empty)
    let sched_page = read_page(
        &mut ui,
        8,
        Query::Schedules {
            workspace_id: ws.clone(),
        },
        16,
        Position::Head,
    )
    .await;
    assert!(sched_page.items.is_empty());

    // 6. Bots
    let bot_page = read_page(
        &mut ui,
        9,
        Query::Bots {
            workspace_id: ws.clone(),
        },
        16,
        Position::Head,
    )
    .await;
    assert_eq!(bot_page.items.len(), 1);
    assert!(matches!(bot_page.items[0].detail, Some(RowDetail::Bot(_))));

    // Canonical commands: rename, pin, archive, batch, settings/change
    let rename = ui
        .request(
            10,
            METHOD_SESSION_RENAME,
            json!({ "workspaceId": ws.0, "sessionId": sid, "title": "Renamed Title" }),
        )
        .await;
    assert!(rename.get("error").is_none(), "{rename}");
    let renamed: SessionRenameResult =
        serde_json::from_value(rename["result"].clone()).expect("rename result");
    assert_eq!(renamed.title, "Renamed Title");

    let pin = ui
        .request(
            11,
            METHOD_SESSION_SET_PINNED,
            json!({ "workspaceId": ws.0, "sessionId": sid, "pinned": true }),
        )
        .await;
    assert!(pin.get("error").is_none(), "{pin}");
    let pinned: SessionSetPinnedResult =
        serde_json::from_value(pin["result"].clone()).expect("pin result");
    assert!(pinned.pinned);

    let archive = ui
        .request(
            12,
            METHOD_SESSION_SET_ARCHIVED,
            json!({ "workspaceId": ws.0, "sessionId": sid, "archived": true }),
        )
        .await;
    assert!(archive.get("error").is_none(), "{archive}");
    let archived: SessionSetArchivedResult =
        serde_json::from_value(archive["result"].clone()).expect("archive result");
    assert!(archived.archived);

    let batch = ui
        .request(
            13,
            METHOD_SESSION_BATCH,
            json!({ "workspaceId": ws.0, "op": "unarchive", "sessionIds": [sid] }),
        )
        .await;
    assert!(batch.get("error").is_none(), "{batch}");
    let batched: SessionBatchResult =
        serde_json::from_value(batch["result"].clone()).expect("batch result");
    assert_eq!(batched.outcomes.len(), 1);
    assert!(batched.outcomes[0].applied);

    let settings_no_cas = ui
        .request(
            14,
            METHOD_SETTINGS_CHANGE,
            json!({
                "workspaceId": ws.0,
                "scope": "session",
                "targetId": sid,
                "changes": { "session.title": "Via Settings" }
            }),
        )
        .await;
    assert_eq!(
        settings_no_cas["error"]["code"],
        error_codes::INVALID_PARAMS
    );

    let settings = ui
        .request(
            16,
            METHOD_SETTINGS_CHANGE,
            json!({
                "workspaceId": ws.0,
                "scope": "host",
                "changes": { "conversationSearch.enabled": true }
            }),
        )
        .await;
    assert!(settings.get("error").is_none(), "{settings}");
    let settings_res: SettingsChangeResult =
        serde_json::from_value(settings["result"].clone()).expect("settings result");
    assert!(settings_res.applied);

    // Cross-workspace rejection
    let cross = ui
        .request(
            15,
            METHOD_SESSION_RENAME,
            json!({ "workspaceId": "lw_foreign", "sessionId": sid, "title": "Nope" }),
        )
        .await;
    assert_eq!(cross["error"]["code"], error_codes::UNAUTHORIZED);

    // Real navigation/moveSection, navigation/moveSession, and session/createTab over UDS
    let nav_list = NavigationList::Active {
        scope: NavigationScope::Mine,
        owners: None,
        machines: None,
        projects: None,
        group_by: NavigationGroupBy::Status,
        zone: "UTC".to_owned(),
        search: None,
    };
    let groups_before = read_page(
        &mut ui,
        50,
        Query::Navigation {
            workspace_id: ws.clone(),
            list: Box::new(nav_list.clone()),
            part: Box::new(NavigationPart::Groups {}),
        },
        32,
        Position::Head,
    )
    .await;
    let sec_keys_before: Vec<String> = groups_before
        .items
        .iter()
        .filter_map(|r| match r.detail.as_ref() {
            Some(RowDetail::NavGroup(g)) if g.key.starts_with("pinSection:") => Some(g.key.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sec_keys_before,
        vec!["pinSection:sec-1", "pinSection:sec-2"]
    );
    let initial_layout_rev = u64::from(groups_before.revision.0);

    // Watch Query::Navigation Groups so we verify pinSection mutations push immediately
    // without touching any session row or waiting for a reconnect/5s poll.
    let nav_watch_resp = ui
        .request(
            501,
            METHOD_VIEW_WATCH,
            serde_json::to_value(Watch {
                query: Query::Navigation {
                    workspace_id: ws.clone(),
                    list: Box::new(nav_list.clone()),
                    part: Box::new(NavigationPart::Groups {}),
                },
                window: Window {
                    at: Position::Head,
                    rows: 32,
                    bytes: MESSAGE_BYTES,
                },
                push: None,
                replace: None,
            })
            .expect("watch json"),
        )
        .await;
    assert!(nav_watch_resp.get("error").is_none(), "{nav_watch_resp}");
    let nav_watch_id = 501_u64;
    let _nav_watch_scope = nav_watch_resp["result"]["scopeId"]
        .as_u64()
        .expect("scopeId");

    ui.send(&JsonRpcRequest::new(
        RequestId::Number(51),
        METHOD_NAVIGATION_MOVE_SECTION,
        Some(json!({
            "workspaceId": ws.0,
            "sectionId": "sec-2",
            "beforeSectionId": "sec-1",
            "expectedLayoutRevision": initial_layout_rev
        })),
    ))
    .await;
    let mut moved_sec_opt: Option<Value> = None;
    let mut saw_nav_push = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while (moved_sec_opt.is_none() || !saw_nav_push) && tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, ui.recv_json()).await {
            Ok(msg)
                if msg.get("method").and_then(Value::as_str) == Some(METHOD_VIEW_CHANGED)
                    && msg["params"]["watchId"].as_u64() == Some(nav_watch_id) =>
            {
                saw_nav_push = true;
            }
            Ok(msg) if msg.get("id").and_then(Value::as_i64) == Some(51) => {
                moved_sec_opt = Some(msg);
            }
            Ok(_) => continue,
            Err(_) => break,
        }
    }
    let moved_sec = moved_sec_opt.expect("moveSection response");
    assert!(moved_sec.get("error").is_none(), "{moved_sec}");
    let moved_sec_res: NavigationMoveSectionResult =
        serde_json::from_value(moved_sec["result"].clone()).expect("moveSection result");
    assert_eq!(moved_sec_res.section_id, "sec-2");
    let new_sec_key = moved_sec_res.order_key.expect("orderKey");
    assert_eq!(
        lody_mobile_projection::status_rules::compare_fractional_indices(&new_sec_key, "a0"),
        std::cmp::Ordering::Less
    );
    let after_sec_rev = moved_sec_res.layout_revision;
    assert!(
        saw_nav_push,
        "Query::Navigation watch {nav_watch_id} must push immediately after pinSection reorder"
    );

    let stale_sec = ui
        .request(
            52,
            METHOD_NAVIGATION_MOVE_SECTION,
            json!({
                "workspaceId": ws.0,
                "sectionId": "sec-1",
                "beforeSectionId": "sec-2",
                "expectedLayoutRevision": initial_layout_rev
            }),
        )
        .await;
    assert_eq!(stale_sec["error"]["data"]["code"], "stale", "{stale_sec}");

    let groups_after = read_page(
        &mut ui,
        53,
        Query::Navigation {
            workspace_id: ws.clone(),
            list: Box::new(nav_list.clone()),
            part: Box::new(NavigationPart::Groups {}),
        },
        32,
        Position::Head,
    )
    .await;
    let sec_keys_after: Vec<String> = groups_after
        .items
        .iter()
        .filter_map(|r| match r.detail.as_ref() {
            Some(RowDetail::NavGroup(g)) if g.key.starts_with("pinSection:") => Some(g.key.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(sec_keys_after, vec!["pinSection:sec-2", "pinSection:sec-1"]);

    let move_s1 = ui
        .request(
            54,
            METHOD_NAVIGATION_MOVE_SESSION,
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "targetGroup": "pinned:sec-2",
                "expectedLayoutRevision": after_sec_rev
            }),
        )
        .await;
    assert!(move_s1.get("error").is_none(), "{move_s1}");
    let move_s1_res: NavigationMoveSessionResult =
        serde_json::from_value(move_s1["result"].clone()).expect("moveSession s1");
    let s1_key = move_s1_res.order_key.expect("s1 orderKey");

    let stale_sess = ui
        .request(
            55,
            METHOD_NAVIGATION_MOVE_SESSION,
            json!({
                "workspaceId": ws.0,
                "sessionId": "s-p3e-2",
                "targetGroup": "pinned:sec-2",
                "expectedLayoutRevision": initial_layout_rev
            }),
        )
        .await;
    assert_eq!(stale_sess["error"]["data"]["code"], "stale", "{stale_sess}");

    let move_s2 = ui
        .request(
            56,
            METHOD_NAVIGATION_MOVE_SESSION,
            json!({
                "workspaceId": ws.0,
                "sessionId": "s-p3e-2",
                "targetGroup": "pinned:sec-2",
                "beforeSessionId": sid,
                "expectedLayoutRevision": move_s1_res.layout_revision
            }),
        )
        .await;
    assert!(move_s2.get("error").is_none(), "{move_s2}");
    let move_s2_res: NavigationMoveSessionResult =
        serde_json::from_value(move_s2["result"].clone()).expect("moveSession s2");
    let s2_key = move_s2_res.order_key.expect("s2 orderKey");
    assert_eq!(
        lody_mobile_projection::status_rules::compare_fractional_indices(&s2_key, &s1_key),
        std::cmp::Ordering::Less
    );

    let sec2_roots = read_page(
        &mut ui,
        57,
        Query::Navigation {
            workspace_id: ws.clone(),
            list: Box::new(nav_list.clone()),
            part: Box::new(NavigationPart::Roots {
                group: "pinSection:sec-2".to_owned(),
                layout: move_s2_res.layout_revision,
            }),
        },
        32,
        Position::Head,
    )
    .await;
    let sec2_ids: Vec<String> = sec2_roots
        .items
        .iter()
        .filter_map(|r| match r.detail.as_ref() {
            Some(RowDetail::NavSession(s)) => Some(s.id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(sec2_ids, vec!["s-p3e-2", sid]);

    let tab_id = "11111111-1111-4111-8111-111111111111";
    let create_tab = ui
        .request(
            58,
            METHOD_SESSION_CREATE_TAB,
            json!({
                "workspaceId": ws.0,
                "parentSessionId": sid,
                "tabSessionId": tab_id,
                "title": "Child Tab"
            }),
        )
        .await;
    assert!(create_tab.get("error").is_none(), "{create_tab}");
    let tab_res: SessionCreateTabResult =
        serde_json::from_value(create_tab["result"].clone()).expect("createTab result");
    assert_eq!(tab_res.parent_session_id, SessionId(sid.to_owned()));
    assert_eq!(tab_res.tab_session_id, SessionId(tab_id.to_owned()));
    assert!(tab_res.created);

    let groups_after_tab = read_page(
        &mut ui,
        59,
        Query::Navigation {
            workspace_id: ws.clone(),
            list: Box::new(nav_list.clone()),
            part: Box::new(NavigationPart::Groups {}),
        },
        32,
        Position::Head,
    )
    .await;
    let layout_with_tab = u64::from(groups_after_tab.revision.0);
    let tab_meta_page = read_page(
        &mut ui,
        60,
        Query::Session {
            workspace_id: ws.clone(),
            session_id: SessionId(tab_id.to_owned()),
        },
        1,
        Position::Tail,
    )
    .await;
    assert_eq!(tab_meta_page.items.len(), 1);
    assert_eq!(tab_meta_page.items[0].id.0, tab_id);
    assert_eq!(tab_meta_page.items[0].body, "Child Tab");
    assert!(matches!(
        tab_meta_page.items[0].detail,
        Some(RowDetail::Session { .. })
    ));

    let roots_with_tab = read_page(
        &mut ui,
        61,
        Query::Navigation {
            workspace_id: ws.clone(),
            list: Box::new(nav_list),
            part: Box::new(NavigationPart::Roots {
                group: "pinSection:sec-2".to_owned(),
                layout: layout_with_tab,
            }),
        },
        16,
        Position::Head,
    )
    .await;
    assert!(roots_with_tab.items.iter().any(|r| matches!(
        r.detail.as_ref(),
        Some(RowDetail::NavSession(s))
            if s.id == sid && s.tab_summary.is_some_and(|ts| ts.count == 1)
    )));

    // Honest unsupported local operations
    for (idx, (method, params)) in [
        (METHOD_SESSION_DELETE, json!({ "workspaceId": ws.0, "sessionId": sid })),
        (METHOD_SESSION_NEW_CHILD, json!({ "workspaceId": ws.0, "parentSessionId": sid, "childSessionId": "s-child" })),
        (METHOD_SESSION_CREATE_TAB, json!({ "workspaceId": ws.0, "parentSessionId": sid, "tabSessionId": "22222222-2222-4222-8222-222222222222", "agentConfigId": "ag-other" })),
        (METHOD_PROJECT_ARCHIVE, json!({ "workspaceId": ws.0, "machineId": machine_id.0, "projectId": "lp-1", "archived": true })),
        (METHOD_PROJECT_ENABLE, json!({ "workspaceId": ws.0, "machineId": machine_id.0, "projectId": "lp-1", "enabled": false })),
        (METHOD_PROJECT_STOP, json!({ "workspaceId": ws.0, "machineId": machine_id.0, "projectId": "lp-1" })),
        (METHOD_CATALOG_CREATE, json!({ "workspaceId": ws.0, "kind": "pinSection", "id": "sec-3", "fields": { "label": "X" } })),
    ]
    .into_iter()
    .enumerate()
    {
        let resp = ui.request(20 + idx as u32, method, params).await;
        assert!(resp.get("error").is_some(), "{method} must reject: {resp}");
        assert_eq!(resp["error"]["data"]["code"], "unsupported", "{method}: {resp}");
    }

    // Missing agent / missing automation wait fail with real JSON-RPC errors
    let missing_agent = ui
        .request(
            40,
            METHOD_AGENT_RENAME,
            json!({
                "workspaceId": ws.0,
                "machineId": machine_id.0,
                "agentConfigId": "ag-missing",
                "name": "Ghost"
            }),
        )
        .await;
    assert!(missing_agent.get("error").is_some(), "{missing_agent}");

    let missing_wait = ui
        .request(
            41,
            METHOD_AUTOMATION_CANCEL,
            json!({
                "workspaceId": ws.0,
                "waitId": "wait-missing"
            }),
        )
        .await;
    assert!(missing_wait.get("error").is_some(), "{missing_wait}");

    ui.close().await;
    server.shutdown().await;
    state.shutdown_storage().await;
}
