//! Real-`RepoEngine` & production `MobileLodyClient` integration tests for entry gates,
//! stop/restart lifecycle recreation, and native `loro-repo` multi-connection `ReceiveHalted`.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use lody_client::host_bridge::ClientHostBridge;
use lody_client::{ClientStartConfig, LodyClientPort, LodyClientRuntime};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileProductionConfig, MobileTodayCommand, open_mobile_lody_client_production,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::ClientOptions;
use loro_repo_engine::RepoEngine;
use serde_json::json;

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-uniffi-gates-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn assert_forbidden_msg(err: MobileClientError, expected_msg: &str, ctx: &str) {
    assert!(
        matches!(
            err,
            MobileClientError::Failed { ref code, ref message }
                if code == "forbidden" && message == expected_msg
        ),
        "{ctx}: expected forbidden('{expected_msg}'), got {err:?}"
    );
}

struct MockAuthBridge;

impl MobileAuthBridge for MockAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some("test-token".to_string()))
    }
}

struct NoopEventListener;

impl MobileEventListener for NoopEventListener {
    fn on_client_event(&self, _event: MobileClientEvent) {}
}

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
        Ok(Some(UserId("u-gates".to_string())))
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

struct DummyHostBridge;

#[async_trait]
impl ClientHostBridge for DummyHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("test-token".to_string()))
    }
}

#[test]
fn p0_1_today_write_and_read_entry_points_enforce_offline() {
    let dir_off = make_temp_dir("today-offline");
    let client_off = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "selfhost-gates".to_string(),
        base_data_dir: dir_off.to_string_lossy().into_owned(),
        instance_id: "inst-off".to_string(),
        control_api_url: "http://127.0.0.1:9/api".to_string(),
        auth_issuer_url: "http://127.0.0.1:9/auth".to_string(),
        streams_sync_url: None,
        user_id: Some("u-off".to_string()),
        initial_workspace_id: Some("ws-off".to_string()),
        read_only_offline: true,
    })
    .expect("open production offline client");
    client_off
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("start offline client");
    client_off
        .verify_plaintext_workspace("ws-off".to_string())
        .expect("pin plaintext offline");

    // Read opens cleanly while read_only_offline = true.
    let opened = client_off
        .today_open_page(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("today_open_page allowed in read_only_offline");
    assert!(opened.is_empty);

    // Writes MUST fail with workspace_read_only and leave TodayManager unmutated.
    let cmd_err = client_off
        .today_command(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("offline mutation attempt".to_string()),
                parent_id: None,
            },
        )
        .expect_err("today_command must reject read_only_offline");
    assert_forbidden_msg(cmd_err, "workspace_read_only", "offline today_command");

    let append_err = client_off
        .today_append_session(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            "sess-1".to_string(),
            None,
        )
        .expect_err("today_append_session must reject read_only_offline");
    assert_forbidden_msg(
        append_err,
        "workspace_read_only",
        "offline today_append_session",
    );

    let after_off = client_off
        .today_open_page(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("reopen offline page");
    assert!(
        after_off.is_empty,
        "rejected offline Today writes must leave ZERO rows in TodayManager"
    );
    client_off.stop().expect("stop offline client");
    drop(std::fs::remove_dir_all(&dir_off));
}

/// Regression: production `MobileLodyClient::stop()` MUST tear down its runtime, clear
/// `client_runtime`, scrub `AtRestKeyRing`, and close the old in-process `RepoClient` so a
/// subsequent `start()` cleanly connects a fresh `RepoClient` and runtime.
#[test]
fn production_stop_recreates_in_process_repo_client() {
    let dir = make_temp_dir("prod-stop-restart");
    let ws = WorkspaceId("ws-prod-restart".to_string());

    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "official-cloud".to_string(),
        instance_id: "inst-restart".to_string(),
        control_api_url: "https://api.lody.ai/api".to_string(),
        auth_issuer_url: "https://api.lody.ai".to_string(),
        streams_sync_url: None,
        base_data_dir: dir.to_string_lossy().to_string(),
        initial_workspace_id: None,
        user_id: Some("u-restart".to_string()),
        read_only_offline: false,
    })
    .expect("open production client");

    // 1. First start -> execute_json succeeds with schemaVersion=1.
    client
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("first start");
    let pin_cmd = json!({
        "schemaVersion": 1,
        "command": {
            "domain": "workspace",
            "action": "pin_security_mode",
            "workspace_id": ws.0,
            "payload": { "mode": "plaintext" }
        }
    })
    .to_string();
    let pin_reply = client
        .execute_json(pin_cmd.clone())
        .expect("pin plaintext on first start");
    assert!(pin_reply.contains("\"accepted\""), "got {pin_reply}");

    // Seed a Today page before `stop()` so `RepoTodayMetaStore` persists date registration to `:meta`.
    client
        .today_open_page(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-21".to_string(),
            None,
        )
        .expect("open Today page before stop");
    client
        .today_command(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-21".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("before stop".to_string()),
                parent_id: None,
            },
        )
        .expect("write Today item before stop");
    assert_eq!(
        client
            .today_list_dates(ws.0.clone(), "u-restart".to_string())
            .expect("list dates before stop")
            .dates,
        vec!["2026-12-21".to_string()],
    );

    // 2. Stop -> second start must cleanly rebuild `LodyClientRuntime` AND rebind
    //    `RepoTodayMetaStore` / `MetaSessionTitleResolver` onto the fresh in-process `RepoClient`.
    client.stop().expect("first stop");
    client
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("second start after stop");
    let hello_reply = client
        .runtime_call("hello".to_string(), "{}".to_string())
        .expect("hello after restart");
    assert!(
        hello_reply.contains("protocolVersion"),
        "restarted runtime must serve hello: {hello_reply}"
    );
    let pin_reply_2 = client
        .execute_json(pin_cmd)
        .expect("execute_json must work cleanly after stop -> start");
    assert!(pin_reply_2.contains("\"accepted\""), "got {pin_reply_2}");
    assert_eq!(
        client
            .today_list_dates(ws.0.clone(), "u-restart".to_string())
            .expect("today_list_dates must read persisted dates via fresh RepoClient after restart")
            .dates,
        vec!["2026-12-21".to_string()],
    );
    client
        .today_open_page(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-22".to_string(),
            None,
        )
        .expect("open second Today page after restart");
    client
        .today_command(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-22".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("after restart".to_string()),
                parent_id: None,
            },
        )
        .expect("write second Today date after restart");
    assert_eq!(
        client
            .today_list_dates(ws.0.clone(), "u-restart".to_string())
            .expect("today_list_dates must include newly registered date after restart")
            .dates,
        vec!["2026-12-22".to_string(), "2026-12-21".to_string()],
    );

    client.stop().expect("final stop");
    drop(std::fs::remove_dir_all(&dir));
}

/// Real-`RepoEngine` integration test verifying `loro-repo@abedba0` native behavior inside
/// `LodyClientRuntime` with zero Lody shadow state:
/// 1. Peer connection holds `KeyringHoldReceiving` -> `primary` calling `KeyringReleaseReceiving`
///    receives `Ack { receiving_held: true }` and fans out `is_receive_halted() == true` across
///    ALL live `Namespace` handles (including `AttachedWorkspace.ns` with 0 sessions open),
///    blocking both `pregate_workspace_write` and `check_workspace_e2ee_read_pregate` with
///    `e2ee_upgrade_required`.
/// 2. Peer releases hold -> `primary` `KeyringReleaseReceiving` receives
///    `Ack { receiving_held: false }` and clears `is_receive_halted()` natively across all live
///    handles -> reads and writes immediately succeed again.
/// 3. Active `Observation` + `drop_namespace` drains cleanly and resets `is_receive_halted()`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_loro_repo_multi_conn_receive_halted_recovery_and_drop_namespace_drain() {
    use lody_client::e2ee::ClientE2eeEngine;
    use lody_client::{check_workspace_e2ee_read_pregate, pregate_workspace_write};
    use loro_repo_client::Observed;
    use loro_repo_client::loro_repo_types::ClientRequest;
    use std::time::Duration;

    let dir = make_temp_dir("native-abedba0-multi-conn");
    let repo_dir = dir.join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    let engine = RepoEngine::open_dir(&repo_dir).expect("open RepoEngine");

    let primary_client = engine.connect_in_process(ClientOptions::default());
    let peer_client = engine.connect_in_process(ClientOptions::default());

    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-native".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let ws = WorkspaceId("ws-native-multi-conn".to_string());
    let e2ee = Arc::new(lody_client::PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");

    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&primary_client),
        Arc::new(DummyBackend {
            profile: profile.clone(),
        }),
        Arc::new(DummyHostBridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    check_workspace_e2ee_read_pregate(&runtime, &ws)
        .await
        .expect("initial read pregate");
    pregate_workspace_write(&runtime, &ws)
        .await
        .expect("initial write pregate");

    let primary_ns = primary_client.namespace(&ws.0, Default::default());
    let mut obs = primary_ns
        .flock("native-drain-room")
        .observe_state(Vec::new());
    tokio::time::timeout(Duration::from_secs(2), obs.ready())
        .await
        .expect("obs ready timeout")
        .expect("obs ready ok");
    let first_ev = tokio::time::timeout(Duration::from_secs(2), obs.next())
        .await
        .expect("obs baseline timeout")
        .expect("obs baseline event");
    assert!(matches!(first_ev, Observed::Snapshot(_)));

    // 1. Peer holds receiving -> primary `KeyringReleaseReceiving` fans out `receive_halted = true`.
    peer_client
        .raw_call(ClientRequest::KeyringHoldReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("peer KeyringHoldReceiving");
    primary_client
        .raw_call(ClientRequest::KeyringReleaseReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("primary KeyringReleaseReceiving while peer holds");

    assert!(
        primary_ns.is_receive_halted(),
        "Ack {{ receiving_held: true }} must natively preserve/set receive_halted across all live handles"
    );

    let read_err = check_workspace_e2ee_read_pregate(&runtime, &ws)
        .await
        .expect_err("read pregate must fail closed under peer ReceiveHalted");
    assert_eq!(read_err.kind, PortErrorKind::Forbidden);
    assert_eq!(read_err.message, "e2ee_upgrade_required");
    let write_err = pregate_workspace_write(&runtime, &ws)
        .await
        .expect_err("write pregate must fail closed under peer ReceiveHalted");
    assert_eq!(write_err.kind, PortErrorKind::Forbidden);
    assert_eq!(write_err.message, "e2ee_upgrade_required");

    // 2. Peer releases hold -> primary `KeyringReleaseReceiving` clears all live Namespace handles.
    peer_client
        .raw_call(ClientRequest::KeyringReleaseReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("peer KeyringReleaseReceiving");
    primary_client
        .raw_call(ClientRequest::KeyringReleaseReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("primary KeyringReleaseReceiving after peer release");

    assert!(
        !primary_ns.is_receive_halted(),
        "Ack {{ receiving_held: false }} must natively clear primary_ns.is_receive_halted()"
    );
    check_workspace_e2ee_read_pregate(&runtime, &ws)
        .await
        .expect("read pregate must recover immediately after peer hold releases");
    pregate_workspace_write(&runtime, &ws)
        .await
        .expect("write pregate must recover immediately after peer hold releases");

    // 3. Re-halt, then drop_namespace -> natively drains active Observation & clears receive_halted.
    primary_client
        .raw_call(ClientRequest::KeyringHoldReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("primary re-hold");
    assert!(primary_ns.is_receive_halted());

    let drop_res =
        tokio::time::timeout(Duration::from_secs(5), primary_client.drop_namespace(&ws.0))
            .await
            .expect("drop_namespace must not hang with active observation");
    assert!(
        drop_res.is_ok(),
        "drop_namespace must succeed cleanly: {drop_res:?}"
    );
    assert!(
        !primary_ns.is_receive_halted(),
        "drop_namespace must natively reset receive_halted on live handles"
    );
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(2), obs.next())
        .await
        .expect("obs.next() must not hang after drop_namespace")
    {
        assert!(matches!(ev, Observed::Invalidated | Observed::Snapshot(_)));
    }

    runtime.stop().await.expect("stop runtime");
    drop(peer_client.close().await);
    drop(primary_client.close().await);
    drop(engine);
    drop(std::fs::remove_dir_all(&dir));
}
