use super::*;
use crate::host_bridge::ClientHostBridge;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, StreamsTokenPort,
    WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport};
use serde_json::json;
use tokio::io::duplex;

struct DummyBackend {
    profile: ServerProfile,
}

#[async_trait]
impl AuthAndAccessPort for DummyBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("u-test".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for DummyBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for DummyBackend {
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

struct DummyBridge;

#[async_trait]
impl ClientHostBridge for DummyBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

#[test]
fn remote_security_config_selects_e2ee_bucket_and_fails_closed_on_unknown() {
    let ws = WorkspaceId("ws-bucket-check".to_string());
    let genesis = "ab".repeat(32);

    let (plain_enc, plain_bucket, plain_aad) =
        LodyClientRuntime::remote_security_config(&ws, &WorkspaceSecurityMode::Plaintext)
            .expect("plaintext config");
    assert!(!plain_enc);
    assert_eq!(plain_bucket, "lody");
    assert_eq!(plain_aad, None);

    let (e2ee_enc, e2ee_bucket, e2ee_aad) = LodyClientRuntime::remote_security_config(
        &ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis.clone(),
        },
    )
    .expect("encrypted config");
    assert!(e2ee_enc);
    assert_eq!(e2ee_bucket, "lody-ec");
    assert_eq!(
        e2ee_aad.as_deref(),
        Some(format!("lody-e2ee:{genesis}")).as_deref()
    );

    let err = LodyClientRuntime::remote_security_config(&ws, &WorkspaceSecurityMode::Unknown)
        .expect_err("unknown security mode must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
}

#[test]
fn runtime_rpc_access_class_covers_all_supported_methods_exhaustively() {
    for method in supported_methods().into_iter().chain(
        ["hello", "ping", "capabilities"]
            .into_iter()
            .map(str::to_string),
    ) {
        assert!(
            RuntimeRpcMethod::parse(&method).is_some(),
            "supported runtime method '{method}' must have an exhaustive RuntimeRpcMethod entry"
        );
    }

    assert_eq!(
        RuntimeRpcMethod::RestoreSessions.access_class(&json!({})),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::ForgetPendingInput.access_class(&json!({})),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::EditSession.access_class(&json!({ "action": "read" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::EditSession.access_class(&json!({ "action": "send" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::PromptShortcuts.access_class(&json!({ "action": "save" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::PromptShortcuts.access_class(&json!({ "action": "list" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::E2eeStatus.access_class(&json!({})),
        RuntimeRpcAccessClass::E2eeControl
    );
}

#[tokio::test]
async fn read_only_role_behaves_identically_online_and_offline() {
    let dir = std::env::temp_dir().join(format!("lody-r02-role-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-r02".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: Some("https://streams.lody.ai".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };

    for offline in [false, true] {
        let (client_io, _server_io) = duplex(8 * 1024);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let runtime = LodyClientRuntime::with_plaintext_stub(
            repo_client,
            Arc::new(DummyBackend {
                profile: profile.clone(),
            }),
            Arc::new(DummyBridge),
            Arc::new(VirtualClock::new(1_000)),
        );
        runtime
            .e2ee_engine()
            .verify_and_pin_mode(
                &WorkspaceId("ws-1".to_string()),
                &WorkspaceSecurityMode::Plaintext,
            )
            .expect("pin plaintext test workspace");
        runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
        runtime
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: offline,
            })
            .await
            .expect("start runtime");

        assert_eq!(runtime.role_policy(), WorkspaceRolePolicy::ReadOnlyRole);
        assert_eq!(runtime.connectivity_mode().is_offline(), offline);

        for (method, params) in [
            (
                "renameSession",
                json!({ "workspaceId": "ws-1", "sessionId": "s1", "title": "x" }),
            ),
            (
                "promptShortcuts",
                json!({ "workspaceId": "ws-1", "action": "save" }),
            ),
            (
                "localProjects",
                json!({ "workspaceId": "ws-1", "action": "add", "machineId": "m1", "path": "/a" }),
            ),
            (
                "createSession",
                json!({ "workspaceId": "ws-1", "title": "x" }),
            ),
        ] {
            let err = runtime
                .runtime_call(Some(&WorkspaceId("ws-1".to_string())), method, params)
                .await
                .expect_err("ReadOnlyRole must reject write in both connectivity modes");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "workspace_read_only");
        }
    }
    drop(std::fs::remove_dir_all(&dir));
}
