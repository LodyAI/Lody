#![forbid(unsafe_code)]

use super::*;
use async_trait::async_trait;
use lody_app_protocol::{ClientCommandDto, ClientReplyDto};
use lody_app_server::{AssembledLodyClientPort, build_server_state_with_data_dir_and_ports};
use lody_client::e2ee::{
    DesktopEncryptedMachineSharing, DesktopEncryptedWorkspaceState, E2eeStateV2,
    VerifiedWorkspaceRole,
};
use lody_client::{
    ClientE2eeEngine, ClientHostBridge, ClientReply, ClientStartConfig, LodyClientRuntime,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_engine::LoroEngineHub;
use lody_ports::{
    CapabilitySet, ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId,
    PlatformCapability, PortError, PortErrorKind, PortResult, SessionId, StreamsSyncToken, UserId,
    WorkspaceSecurityMode,
};
use loro_repo_client::ClientOptions;
use loro_repo_client::loro_repo_types::repo_meta::upsert_doc;
use loro_repo_client::loro_repo_types::{ClientRequest, RoomKey, WireValue};
use parking_lot::RwLock;
use std::collections::{BTreeMap, HashMap, HashSet};

const ALICE_USER: &str = "alice-user";
const BOB_USER: &str = "bob-user";

struct AuthTestBackend {
    profile: ServerProfile,
    current_user: RwLock<Option<UserId>>,
}

impl AuthTestBackend {
    fn new(user_id: &str) -> Self {
        Self {
            profile: ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_owned(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-ui-auth-e2e".to_owned(),
                    control_api_url: "https://api.lody.ai/api".to_owned(),
                    auth_issuer_url: "https://api.lody.ai".to_owned(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: BackendCapabilities {
                        features: CapabilitySet::new([PlatformCapability::CloudSync]),
                        rpc_secret_v2: false,
                    },
                },
                network: BackendNetworkPolicy::default(),
            },
            current_user: RwLock::new(Some(UserId(user_id.to_owned()))),
        }
    }

    fn set_user(&self, user_id: &str) {
        *self.current_user.write() = Some(UserId(user_id.to_owned()));
    }
}

#[async_trait]
impl AuthAndAccessPort for AuthTestBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.current_user.read().clone())
    }

    fn cached_user_id(&self) -> Option<UserId> {
        self.current_user.read().clone()
    }
}

#[async_trait]
impl StreamsTokenPort for AuthTestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for AuthTestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

struct AuthTestHostBridge;

#[async_trait]
impl ClientHostBridge for AuthTestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

struct AuthTestE2eeEngine {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    workspace_state: RwLock<DesktopEncryptedWorkspaceState>,
    views: RwLock<HashMap<String, DesktopEncryptedMachineSharing>>,
    verified_role: RwLock<Option<VerifiedWorkspaceRole>>,
}

impl AuthTestE2eeEngine {
    fn new(
        ws: &WorkspaceId,
        genesis_hash: String,
        membership_id: &str,
        ledger_head_hex: &str,
    ) -> Self {
        let mut modes = BTreeMap::new();
        modes.insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted { genesis_hash },
        );
        Self {
            modes: RwLock::new(modes),
            workspace_state: RwLock::new(DesktopEncryptedWorkspaceState {
                membership_id: Some(membership_id.to_owned()),
                may_write: true,
                upgrade_required: false,
                ledger_head_hex: Some(ledger_head_hex.to_owned()),
            }),
            views: RwLock::new(HashMap::new()),
            verified_role: RwLock::new(Some(VerifiedWorkspaceRole::Member)),
        }
    }

    fn set_identity(&self, membership_id: &str, may_write: bool, head_hex: &str) {
        *self.workspace_state.write() = DesktopEncryptedWorkspaceState {
            membership_id: Some(membership_id.to_owned()),
            may_write,
            upgrade_required: false,
            ledger_head_hex: Some(head_hex.to_owned()),
        };
    }

    fn set_view(&self, view: DesktopEncryptedMachineSharing) {
        self.views.write().insert(view.machine_id.clone(), view);
    }
}

#[async_trait]
impl ClientE2eeEngine for AuthTestE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .write()
            .insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(payload.to_vec())
    }

    async fn execute_e2ee_command(
        &self,
        _workspace_id: &WorkspaceId,
        action: &str,
        _payload: Value,
    ) -> PortResult<ClientReply> {
        if action == "desktop_private" {
            return Err(PortError::new(PortErrorKind::Conflict, "no private key"));
        }
        Ok(ClientReply::Accepted)
    }

    async fn desktop_encrypted_workspace_state(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<DesktopEncryptedWorkspaceState> {
        Ok(self.workspace_state.read().clone())
    }

    async fn desktop_read_machine_sharing_cached(
        &self,
        _workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<DesktopEncryptedMachineSharing> {
        Ok(self
            .views
            .read()
            .get(machine_id)
            .cloned()
            .unwrap_or_else(|| DesktopEncryptedMachineSharing {
                machine_id: machine_id.to_owned(),
                owner_membership_id: String::new(),
                shared_with_team: false,
                projects: Vec::new(),
                sessions: Vec::new(),
                denied_reason: Some("e2ee_machine_not_shared".to_owned()),
                removed: false,
                unavailable: false,
            }))
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        match self.modes.read().get(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                Ok(Some(E2eeStateV2::Unlocked {
                    workspace_id: workspace_id.clone(),
                    genesis_hash: genesis_hash.clone(),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                }))
            }
            Some(WorkspaceSecurityMode::Plaintext) => Ok(Some(E2eeStateV2::Plaintext {
                workspace_id: workspace_id.clone(),
            })),
            _ => Ok(None),
        }
    }

    async fn verified_encrypted_member_role(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> Option<VerifiedWorkspaceRole> {
        *self.verified_role.read()
    }
}

async fn ui_exec(
    client: &mut RawPipeClient,
    req_id: i64,
    command: ClientCommandDto,
) -> JsonRpcResponse {
    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            METHOD_CLIENT_EXECUTE,
            Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser exec")),
        ))
        .await;
    serde_json::from_value(client.recv_text_json().await).expect("decode exec resp")
}

fn unwrap_json_reply(resp: JsonRpcResponse) -> Value {
    assert!(
        resp.error.is_none(),
        "unexpected RPC error: {:?}",
        resp.error
    );
    let exec_res: lody_app_protocol::ClientExecuteResult =
        serde_json::from_value(resp.result.expect("exec result")).expect("decode result");
    match exec_res.reply {
        ClientReplyDto::Json { data, .. } => data,
        other => panic!("expected json reply, got {other:?}"),
    }
}

fn assert_forbidden(resp: &JsonRpcResponse, expected_msg: &str, label: &str) {
    let err = resp
        .error
        .as_ref()
        .unwrap_or_else(|| panic!("{label}: expected Forbidden error, got {:?}", resp.result));
    assert_eq!(err.code, error_codes::FORBIDDEN, "{label}: {err:?}");
    assert_eq!(err.message, expected_msg, "{label}: {err:?}");
}

async fn connect_ui(
    sock_path: &std::path::Path,
    state: &Arc<AppServerState>,
    instance_id: &str,
) -> RawPipeClient {
    let (ui_token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        Some(instance_id.to_owned()),
        Some(60_000),
    );
    let mut ui = RawPipeClient::connect(sock_path).await;
    pipe_handshake(&mut ui, ClientRole::UiClient, &ui_token, None, instance_id).await;
    ui
}

#[tokio::test]
async fn bug_041_ui_client_enforces_session_and_workspace_auth_over_uds() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("ui-auth.sock");
    let ws = WorkspaceId("ws-bug-041".to_owned());
    let alice_member = "a".repeat(32);
    let bob_member = "b".repeat(32);
    let private_sid = format!("ps1_{alice_member}-secret");

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let hub =
        LoroEngineHub::open_dir(dir.path(), MachineId("m-host".to_owned())).expect("open hub");
    let repo_client = Arc::new(hub.engine().connect_in_process(ClientOptions::default()));
    let backend = Arc::new(AuthTestBackend::new(ALICE_USER));
    let e2ee = Arc::new(AuthTestE2eeEngine::new(
        &ws,
        "c".repeat(64),
        &alice_member,
        "head-a1",
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        machine_id: "machine-alice".to_owned(),
        owner_membership_id: alice_member.clone(),
        shared_with_team: false,
        projects: Vec::new(),
        sessions: Vec::new(),
        denied_reason: None,
        removed: false,
        unavailable: false,
    });
    e2ee.set_view(DesktopEncryptedMachineSharing {
        machine_id: "machine-shared".to_owned(),
        owner_membership_id: alice_member.clone(),
        shared_with_team: true,
        projects: Vec::new(),
        sessions: Vec::new(),
        denied_reason: None,
        removed: false,
        unavailable: false,
    });
    e2ee.set_view(DesktopEncryptedMachineSharing {
        machine_id: "machine-bob".to_owned(),
        owner_membership_id: bob_member.clone(),
        shared_with_team: false,
        projects: Vec::new(),
        sessions: Vec::new(),
        denied_reason: None,
        removed: false,
        unavailable: false,
    });

    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&repo_client),
        backend.clone(),
        Arc::new(AuthTestHostBridge),
        e2ee.clone(),
        clock.clone() as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: backend.profile().clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start client runtime");

    let client_port: Arc<dyn LodyClientPort> = Arc::new(AssembledLodyClientPort::with_repo_client(
        Arc::clone(&runtime),
        Arc::clone(&repo_client),
        clock.clone() as Arc<dyn ClockPort>,
    ));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(StubAgentRunnerPort::new(dir.path().to_path_buf())),
        clock,
        ids,
    });
    let state = build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-bug-041".to_owned(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build server state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start UDS server");

    // Alice attaches via workspace/attach (NOT desktopWorkspace.available) and creates sessions.
    let mut alice = connect_ui(&sock_path, &state, "ui-alice").await;
    let attach = ui_exec(
        &mut alice,
        10,
        ClientCommandDto::Workspace {
            action: "attach".to_owned(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        },
    )
    .await;
    assert!(attach.error.is_none(), "attach err: {:?}", attach.error);

    for (req_id, sid, payload) in [
        (
            11,
            "alice-unshared",
            json!({ "title": "Alice secret", "machineId": "machine-alice", "userId": ALICE_USER }),
        ),
        (
            12,
            "alice-shared",
            json!({ "title": "Shared chat", "machineId": "machine-shared", "userId": ALICE_USER }),
        ),
        (
            13,
            private_sid.as_str(),
            json!({ "title": "Alice private", "machineId": "machine-alice", "userId": ALICE_USER }),
        ),
        (14, "alice-unbound", json!({ "title": "Unbound chat" })),
    ] {
        let created = ui_exec(
            &mut alice,
            req_id,
            ClientCommandDto::Session {
                action: "create".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId(sid.to_owned())),
                turn_id: None,
                payload,
            },
        )
        .await;
        assert!(
            created.error.is_none(),
            "create {sid} err: {:?}",
            created.error
        );
    }

    // Seed `machine-{machine_id}` in Meta so from_encrypted_views admits `machine-shared` for Bob.
    let _ = repo_client
        .raw_call(ClientRequest::FlockBatch {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            ops: upsert_doc(
                "machine-machine-shared",
                vec![(
                    "id".to_owned(),
                    serde_json::from_value::<WireValue>(json!("machine-shared")).expect("wire"),
                )],
                std::iter::empty::<String>(),
            ),
            precondition: None,
            writer: None,
        })
        .await
        .expect("seed machine-shared");

    // Positive control for Alice: send_message, get, history/read, session/list, private read/write.
    let sent = ui_exec(
        &mut alice,
        20,
        ClientCommandDto::Session {
            action: "send_message".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("alice-unshared".to_owned())),
            turn_id: Some(lody_ports::TurnId("turn-a1".to_owned())),
            payload: json!({ "prompt": "top secret" }),
        },
    )
    .await;
    assert!(sent.error.is_none(), "alice send err: {:?}", sent.error);
    let sent_unbound = ui_exec(
        &mut alice,
        21,
        ClientCommandDto::Session {
            action: "send_message".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("alice-unbound".to_owned())),
            turn_id: Some(lody_ports::TurnId("turn-u1".to_owned())),
            payload: json!({ "prompt": "unbound ok" }),
        },
    )
    .await;
    assert!(
        sent_unbound.error.is_none(),
        "alice unbound send err: {:?}",
        sent_unbound.error
    );
    let got = ui_exec(
        &mut alice,
        22,
        ClientCommandDto::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("alice-unshared".to_owned())),
            turn_id: None,
            payload: json!({}),
        },
    )
    .await;
    assert!(got.error.is_none(), "alice get err: {:?}", got.error);
    let hist = ui_exec(
        &mut alice,
        23,
        ClientCommandDto::History {
            action: "read".to_owned(),
            workspace_id: ws.clone(),
            session_id: SessionId("alice-unshared".to_owned()),
            payload: json!({}),
        },
    )
    .await;
    assert!(
        hist.error.is_none(),
        "alice history/read err: {:?}",
        hist.error
    );
    let priv_write = ui_exec(
        &mut alice,
        24,
        ClientCommandDto::Session {
            action: "rename".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_sid.clone())),
            turn_id: None,
            payload: json!({ "title": "Alice private updated" }),
        },
    )
    .await;
    assert!(
        priv_write.error.is_none(),
        "alice private write err: {:?}",
        priv_write.error
    );
    let alice_list = unwrap_json_reply(
        ui_exec(
            &mut alice,
            25,
            ClientCommandDto::Session {
                action: "list".to_owned(),
                workspace_id: ws.clone(),
                session_id: None,
                turn_id: None,
                payload: json!({}),
            },
        )
        .await,
    );
    let alice_ids: HashSet<String> = alice_list["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .filter_map(|s| s["id"].as_str().map(ToOwned::to_owned))
        .collect();
    assert!(alice_ids.contains("alice-unshared"));
    assert!(alice_ids.contains(&private_sid));
    assert!(alice_ids.contains("alice-unbound"));

    // Switch identity to Bob (Member B, owns machine-bob, does NOT own machine-alice).
    backend.set_user(BOB_USER);
    e2ee.set_identity(&bob_member, true, "head-b1");
    let mut bob = connect_ui(&sock_path, &state, "ui-bob").await;

    let bob_created = ui_exec(
        &mut bob,
        30,
        ClientCommandDto::Session {
            action: "create".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("bob-own".to_owned())),
            turn_id: None,
            payload: json!({ "title": "Bob chat", "machineId": "machine-bob", "userId": BOB_USER }),
        },
    )
    .await;
    assert!(
        bob_created.error.is_none(),
        "bob create err: {:?}",
        bob_created.error
    );

    // 1. Bob denied reads on Alice's unshared session.
    for (req_id, cmd, label) in [
        (
            31,
            ClientCommandDto::Session {
                action: "get".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("alice-unshared".to_owned())),
                turn_id: None,
                payload: json!({}),
            },
            "bob session/get",
        ),
        (
            32,
            ClientCommandDto::Session {
                action: "read_meta".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("alice-unshared".to_owned())),
                turn_id: None,
                payload: json!({}),
            },
            "bob session/read_meta",
        ),
        (
            33,
            ClientCommandDto::History {
                action: "read".to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("alice-unshared".to_owned()),
                payload: json!({}),
            },
            "bob history/read",
        ),
        (
            34,
            ClientCommandDto::History {
                action: "read_turn".to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("alice-unshared".to_owned()),
                payload: json!({ "turnId": "turn-a1" }),
            },
            "bob history/read_turn",
        ),
        (
            35,
            ClientCommandDto::History {
                action: "search".to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("alice-unshared".to_owned()),
                payload: json!({ "query": "secret" }),
            },
            "bob history/search",
        ),
    ] {
        let resp = ui_exec(&mut bob, req_id, cmd).await;
        assert_forbidden(&resp, "native_doc_read_denied", label);
    }

    // 2. Bob denied writes on Alice's unshared session.
    for (req_id, cmd, label) in [
        (
            41,
            ClientCommandDto::Session {
                action: "send_message".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("alice-unshared".to_owned())),
                turn_id: Some(lody_ports::TurnId("turn-b1".to_owned())),
                payload: json!({ "prompt": "injected" }),
            },
            "bob session/send_message",
        ),
        (
            42,
            ClientCommandDto::Session {
                action: "rename".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("alice-unshared".to_owned())),
                turn_id: None,
                payload: json!({ "title": "pwned" }),
            },
            "bob session/rename",
        ),
        (
            43,
            ClientCommandDto::Session {
                action: "archive".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("alice-unshared".to_owned())),
                turn_id: None,
                payload: json!({ "archived": true }),
            },
            "bob session/archive",
        ),
        (
            44,
            ClientCommandDto::History {
                action: "append_turn".to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("alice-unshared".to_owned()),
                payload: json!({ "ownerB64": "AAAA", "content": { "text": "x" } }),
            },
            "bob history/append_turn",
        ),
    ] {
        let resp = ui_exec(&mut bob, req_id, cmd).await;
        assert_forbidden(&resp, "native_doc_write_denied", label);
    }

    // 3. Bob's session/list and workspace/list_catalog filter out Alice's unshared & private sessions.
    for (req_id, cmd) in [
        (
            50,
            ClientCommandDto::Session {
                action: "list".to_owned(),
                workspace_id: ws.clone(),
                session_id: None,
                turn_id: None,
                payload: json!({}),
            },
        ),
        (
            51,
            ClientCommandDto::Workspace {
                action: "list_catalog".to_owned(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            },
        ),
    ] {
        let data = unwrap_json_reply(ui_exec(&mut bob, req_id, cmd).await);
        let ids: HashSet<String> = data["sessions"]
            .as_array()
            .expect("sessions")
            .iter()
            .filter_map(|s| s["id"].as_str().map(ToOwned::to_owned))
            .collect();
        assert!(!ids.contains("alice-unshared"), "leaked unshared: {ids:?}");
        assert!(!ids.contains(&private_sid), "leaked private: {ids:?}");
        assert!(ids.contains("bob-own"), "missing bob own: {ids:?}");
        assert!(ids.contains("alice-shared"), "missing shared: {ids:?}");
    }

    // 4. doc-bridge/open and doc-bridge/subscribe-updates reject session-* and preview-comment-*.
    for (req_id, method, doc_id) in [
        (60, METHOD_DOC_BRIDGE_OPEN, "session-alice-unshared"),
        (61, METHOD_DOC_BRIDGE_OPEN, "preview-comment-alice-unshared"),
        (
            62,
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
            "session-alice-unshared",
        ),
    ] {
        bob.send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            method,
            Some(json!({ "workspaceId": ws.0, "docId": doc_id })),
        ))
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(bob.recv_text_json().await).expect("doc bridge resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "{method} {doc_id}: {:?}",
            resp
        );
    }

    // 5. Private session denied to Bob for read & write via session/* and history/*.
    let priv_get = ui_exec(
        &mut bob,
        70,
        ClientCommandDto::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_sid.clone())),
            turn_id: None,
            payload: json!({}),
        },
    )
    .await;
    assert_forbidden(
        &priv_get,
        "native_doc_read_denied",
        "bob private session/get",
    );
    let priv_hist = ui_exec(
        &mut bob,
        71,
        ClientCommandDto::History {
            action: "read".to_owned(),
            workspace_id: ws.clone(),
            session_id: SessionId(private_sid.clone()),
            payload: json!({}),
        },
    )
    .await;
    assert_forbidden(
        &priv_hist,
        "native_doc_read_denied",
        "bob private history/read",
    );
    let priv_write = ui_exec(
        &mut bob,
        72,
        ClientCommandDto::Session {
            action: "rename".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_sid.clone())),
            turn_id: None,
            payload: json!({ "title": "x" }),
        },
    )
    .await;
    assert_forbidden(&priv_write, "native_doc_write_denied", "bob private rename");
    let priv_append = ui_exec(
        &mut bob,
        73,
        ClientCommandDto::History {
            action: "append_turn".to_owned(),
            workspace_id: ws.clone(),
            session_id: SessionId(private_sid),
            payload: json!({ "ownerB64": "AAAA", "content": {} }),
        },
    )
    .await;
    assert_forbidden(
        &priv_append,
        "native_doc_write_denied",
        "bob private append",
    );

    // 7. Shared-machine positive control for Bob: get & send_message on alice-shared succeed.
    let shared_get = ui_exec(
        &mut bob,
        74,
        ClientCommandDto::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("alice-shared".to_owned())),
            turn_id: None,
            payload: json!({}),
        },
    )
    .await;
    assert!(
        shared_get.error.is_none(),
        "bob shared get err: {:?}",
        shared_get.error
    );
    let shared_send = ui_exec(
        &mut bob,
        75,
        ClientCommandDto::Session {
            action: "send_message".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("alice-shared".to_owned())),
            turn_id: Some(lody_ports::TurnId("turn-shared-1".to_owned())),
            payload: json!({ "prompt": "shared reply" }),
        },
    )
    .await;
    assert!(
        shared_send.error.is_none(),
        "bob shared send err: {:?}",
        shared_send.error
    );

    // 6. Read-only Guest member denied session/create, history/append_turn,
    // workspace/set_pin_section, doc-bridge/apply-local-update, and binary DocLocalUpdate.
    e2ee.set_identity(&bob_member, false, "head-b-guest");
    let mut guest = connect_ui(&sock_path, &state, "ui-guest").await;
    for (req_id, cmd, label) in [
        (
            80,
            ClientCommandDto::Session {
                action: "create".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("guest-new".to_owned())),
                turn_id: None,
                payload: json!({}),
            },
            "guest session/create",
        ),
        (
            81,
            ClientCommandDto::History {
                action: "append_turn".to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("bob-own".to_owned()),
                payload: json!({ "ownerB64": "AAAA", "content": {} }),
            },
            "guest history/append_turn",
        ),
        (
            82,
            ClientCommandDto::Workspace {
                action: "set_pin_section".to_owned(),
                workspace_id: Some(ws.clone()),
                payload: json!({ "sectionId": "pin-1", "title": "x" }),
            },
            "guest workspace/set_pin_section",
        ),
    ] {
        let resp = ui_exec(&mut guest, req_id, cmd).await;
        assert_forbidden(&resp, "native_doc_write_denied", label);
    }

    guest
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(83),
            lody_app_protocol::METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
            Some(json!({
                "workspaceId": ws.0,
                "docId": "today-2026-12-26",
                "expectedBytes": 4
            })),
        ))
        .await;
    let apply_resp: JsonRpcResponse =
        serde_json::from_value(guest.recv_text_json().await).expect("apply local update resp");
    assert_forbidden(
        &apply_resp,
        "native_doc_write_denied",
        "guest doc-bridge/apply-local-update",
    );

    let seq = guest.alloc_seq();
    let bin = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        seq,
        guest.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("guest-bin-upd".to_owned()),
            workspace_id: Some(ws.0.clone()),
            stream_key: Some("today-2026-12-26".to_owned()),
            ..HybridFrameHeader::default()
        }),
        vec![1, 2, 3, 4],
    );
    guest.send_frame(&bin).await;
    let bin_resp: JsonRpcResponse =
        serde_json::from_value(guest.recv_text_json().await).expect("binary update resp");
    assert_forbidden(
        &bin_resp,
        "native_doc_write_denied",
        "guest binary DocLocalUpdate",
    );

    server.shutdown().await;
}
