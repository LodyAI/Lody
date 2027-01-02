use super::*;
use crate::assembly::{AppServerAssemblyConfig, build_assembled_server_state};
use crate::queue::{OutboundQueue, OutboundQueueConfig, QueuedOutboundAction};
use crate::router::{ConnectionDirective, ConnectionSession};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, METHOD_CATALOG, METHOD_INITIALIZE, METHOD_INITIALIZED,
    NEXT_HOST_CAPABILITY, error_codes, is_next_host_method,
};
use lody_env::{HostEnv, keys};
use lody_ports::SequentialIdGenerator;
use lody_runtime::SystemClock;

const HOST: &str = "synthetic-test-host";

pub(crate) async fn server(dir: &tempfile::TempDir) -> Arc<AppServerState> {
    let home = dir.path().canonicalize().unwrap();
    let data = home.join("data");
    let mut config = AppServerAssemblyConfig::new(
        data.clone(),
        HOST.to_owned(),
        None,
        Arc::new(SystemClock::new()),
        Arc::new(SequentialIdGenerator::new(1)),
    );
    config.initial_agent_subsystem_enabled = false;
    config.spawned_desktop_host = true;
    config.desktop_host_managed = true;
    config.daemon_config.desktop_host_managed = true;
    config.daemon_config.host_env = Some(
        HostEnv::from_lookup(|name| match name {
            keys::LODY_DATA_DIR => Some(data.to_string_lossy().into_owned()),
            keys::HOME => Some(home.to_string_lossy().into_owned()),
            keys::USER => Some("test".into()),
            keys::LODY_MCP_HTTP_DISABLED => Some("1".into()),
            keys::LODY_PLATFORM => Some("local".into()),
            _ => None,
        })
        .unwrap(),
    );
    Box::pin(build_assembled_server_state(config))
        .await
        .unwrap()
}

pub(crate) struct Peer {
    session: ConnectionSession,
    queue: Arc<OutboundQueue>,
    pub(crate) init: Value,
    serial: i64,
}

impl Peer {
    pub(crate) async fn host(server: &Arc<AppServerState>, id: &str) -> Self {
        let peer = Self::open(server, id, ClientRole::DesktopHost, HOST, true).await;
        assert!(
            peer.init["serverInstanceId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        );
        assert!(
            peer.init["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!(NEXT_HOST_CAPABILITY))
        );
        peer
    }

    async fn open(
        server: &Arc<AppServerState>,
        id: &str,
        role: ClientRole,
        token: &str,
        next: bool,
    ) -> Self {
        let queue = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
        let session = ConnectionSession::new(server.clone(), id.to_owned(), true, queue.clone());
        let mut peer = Self {
            session,
            queue,
            init: Value::Null,
            serial: 0,
        };
        let capabilities = if next {
            vec![NEXT_HOST_CAPABILITY]
        } else {
            vec![]
        };
        let reply = peer
            .rpc(
                METHOD_INITIALIZE,
                json!({
                    "protocolVersion":APP_PROTOCOL_VERSION, "role":role, "token":token,
                    "clientInstanceId":id, "capabilities":capabilities
                }),
            )
            .await;
        assert!(reply.get("error").is_none(), "handshake denied");
        peer.init = reply["result"].clone();
        let ready = json!({"jsonrpc":"2.0","method":METHOD_INITIALIZED,
            "params":{"role":role,"protocolVersion":APP_PROTOCOL_VERSION}});
        assert_eq!(
            peer.session.handle_text(&ready.to_string()).await,
            ConnectionDirective::Continue
        );
        peer
    }

    pub(crate) fn params(&self, method: &str, mut fields: Value) -> Value {
        let key = if method.starts_with("runtime/") {
            "instanceId"
        } else {
            "serverInstanceId"
        };
        fields[key] = self.init["serverInstanceId"].clone();
        fields["connectionEpoch"] = self.init["connectionEpoch"].clone();
        fields
    }

    pub(crate) async fn call(&mut self, method: &str, fields: Value) -> Value {
        self.rpc(method, self.params(method, fields)).await
    }

    pub(crate) async fn rpc(&mut self, method: &str, params: Value) -> Value {
        self.serial += 1;
        let req = json!({"jsonrpc":"2.0","id":self.serial,"method":method,"params":params});
        assert_eq!(
            self.session.handle_text(&req.to_string()).await,
            ConnectionDirective::Continue
        );
        while let Some((action, _, _)) = self.queue.pop_next_action() {
            if let QueuedOutboundAction::Wire(frame) = action {
                let response: Value = serde_json::from_slice(&frame.payload).unwrap();
                if response["id"] == self.serial {
                    return response;
                }
            }
        }
        panic!("missing control reply");
    }
}

#[tokio::test]
async fn only_negotiated_host_can_control_the_instance_and_epoch() {
    let tmp = tempfile::tempdir().unwrap();
    let legacy = server(&tmp).await;
    let mut ordinary = Peer::open(&legacy, "ordinary", ClientRole::DesktopHost, HOST, false).await;
    assert!(ordinary.init.get("serverInstanceId").is_none());
    let request = json!({"connectionEpoch":ordinary.init["connectionEpoch"],
        "serverInstanceId":legacy.agent_subsystem.server_instance_id(),"seq":1});
    assert_eq!(
        ordinary.rpc("agent/start", request).await["error"]["code"],
        error_codes::FORBIDDEN
    );
    let mut attempt = ConnectionSession::new(
        legacy.clone(),
        "other".to_owned(),
        true,
        Arc::new(OutboundQueue::new(OutboundQueueConfig::default())),
    );
    let takeover = json!({"jsonrpc":"2.0","id":1,"method":METHOD_INITIALIZE,"params":{
        "protocolVersion":APP_PROTOCOL_VERSION, "role":"desktop_host", "token":HOST,
        "clientInstanceId":"other","capabilities":[NEXT_HOST_CAPABILITY]
    }});
    assert_eq!(
        attempt.handle_text(&takeover.to_string()).await,
        ConnectionDirective::CloseSilently
    );
    assert_eq!(
        legacy.coordinator.active_epoch(),
        ordinary.init["connectionEpoch"].as_u64()
    );
    drop(attempt);
    drop(ordinary);
    legacy.agent_subsystem.shutdown().await;
    legacy.shutdown_storage().await;
    drop(legacy);
    let fresh = tempfile::tempdir().unwrap();
    let server = server(&fresh).await;
    let mut host = Peer::host(&server, "host").await;
    let ids = server.ports.ids.as_ref();
    let clock = server.ports.clock.as_ref();
    let (ui, _) = server.tokens.mint_ui_token(ids, clock, None, None);
    let (runner, _, _) = server.tokens.mint_runner_token(ids, clock, None, None);
    for (role, token) in [
        (ClientRole::UiClient, ui),
        (ClientRole::AgentRunner, runner),
    ] {
        let mut peer = Peer::open(&server, role.as_str(), role, &token, true).await;
        assert!(peer.init.get("serverInstanceId").is_none());
        for desc in METHOD_CATALOG
            .iter()
            .filter(|desc| is_next_host_method(desc.method))
        {
            let params = host.params(desc.method, json!({"seq":1}));
            let reply = peer.rpc(desc.method, params).await;
            assert_eq!(reply["error"]["code"], error_codes::FORBIDDEN);
        }
        let reply = host
            .call(
                "runtime/suspend",
                json!({
                    "seq":if role == ClientRole::UiClient { 1 } else { 3 }, "budgetMs":5000
                }),
            )
            .await;
        assert_eq!(reply["error"]["code"], error_codes::CONFLICT);
        let wake = host
            .call(
                "runtime/resume",
                json!({
                    "seq":if role == ClientRole::UiClient { 2 } else { 4 }
                }),
            )
            .await;
        assert_eq!(wake["result"]["alreadyRunning"], true);
        assert!(wake["result"].get("permissionsVerified").is_none());
    }
    let hint = json!({"version":1,"online":false});
    let bound = host.params("runtime/networkChanged", hint.clone());
    assert_eq!(
        host.rpc("runtime/networkChanged", bound.clone()).await["result"]["accepted"],
        true
    );
    assert_eq!(
        host.call("runtime/networkChanged", hint.clone()).await["error"]["code"],
        error_codes::CONFLICT
    );
    let mut next = Peer::host(&server, "new-owner").await;
    assert_eq!(next.init["serverInstanceId"], host.init["serverInstanceId"]);
    assert_ne!(next.init["connectionEpoch"], host.init["connectionEpoch"]);
    assert_eq!(
        next.rpc("runtime/networkChanged", bound).await["error"]["code"],
        error_codes::CONFLICT
    );
    assert_eq!(
        next.call("runtime/networkChanged", hint).await["result"]["accepted"],
        true
    );
    assert!(!server.agent_subsystem.is_enabled());
    drop(next);
    drop(host);
    server.agent_subsystem.shutdown().await;
    server.shutdown_storage().await;
}

#[tokio::test]
async fn real_pause_resume_requires_both_stores_and_continuous_local_authority() {
    let tmp = tempfile::tempdir().unwrap();
    let server = server(&tmp).await;
    let hub = server.owned_engine_hub.as_ref().unwrap();
    let mut host = Peer::host(&server, "first").await;
    let bad = host
        .call("runtime/trimMemory", json!({"seq":1,"maxRooms":0}))
        .await;
    assert_eq!(bad["error"]["code"], error_codes::INVALID_PARAMS);
    let trim = host
        .call("runtime/trimMemory", json!({"seq":1,"maxRooms":1}))
        .await;
    assert_eq!(trim["result"]["pendingWritesPreserved"], true);
    let paused = host
        .call("runtime/suspend", json!({"seq":2,"budgetMs":5000}))
        .await;
    assert_eq!(
        paused["result"]["connectionEpoch"],
        host.init["connectionEpoch"]
    );
    assert_eq!(paused["result"]["documentLockReleased"], true);
    assert_eq!(paused["result"]["encryptedLockReleased"], true);
    assert_eq!(
        hub.storage_lifecycle_state(),
        StorageLifecycleState::Suspended
    );
    assert!(
        server
            .host_lifecycle
            .as_ref()
            .unwrap()
            .admit_observer()
            .is_err()
    );
    assert_eq!(
        host.call("agent/start", json!({"seq":1})).await["error"]["code"],
        error_codes::CONFLICT
    );
    assert_eq!(
        host.rpc("daemon/start", json!({})).await["error"]["code"],
        error_codes::CONFLICT
    );
    assert_eq!(
        host.call("runtime/resume", json!({"seq":2})).await["error"]["code"],
        error_codes::CONFLICT
    );
    drop(host);
    let mut host = Peer::host(&server, "second").await;
    let catalog = server.data_dir.join("workspace-catalog.json");
    assert!(!catalog.exists());
    std::fs::write(&catalog, b"{}").unwrap();
    let denied = host.call("runtime/resume", json!({"seq":1})).await;
    assert_eq!(denied["error"]["code"], error_codes::CONFLICT);
    assert!(
        server
            .host_lifecycle
            .as_ref()
            .unwrap()
            .admit_observer()
            .is_err()
    );
    std::fs::remove_file(&catalog).unwrap();
    let resumed = host.call("runtime/resume", json!({"seq":2})).await;
    for key in [
        "resumed",
        "identityVerified",
        "permissionsVerified",
        "observationsVerified",
    ] {
        assert_eq!(resumed["result"][key], true);
    }
    assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Active);
    assert!(
        server
            .host_lifecycle
            .as_ref()
            .unwrap()
            .admit_observer()
            .is_ok()
    );
    drop(host);
    server.agent_subsystem.shutdown().await;
    server.shutdown_storage().await;
    assert_eq!(hub.storage_lifecycle_state(), StorageLifecycleState::Closed);
}

#[tokio::test]
async fn item57_resume_and_network_online_invoke_same_cloud_reconnect_hook_and_respect_boundaries()
{
    use lody_app::ApplicationService;
    use lody_ports::{DataPlanePushSink, DataPlaneRoom, RemoteSyncHandle};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingRemoteSync {
        reconnects: AtomicUsize,
    }
    impl DataPlanePushSink for CountingRemoteSync {
        fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(
            &self,
            _workspace_id: &str,
            _session_id: &str,
            _status: Option<Value>,
        ) {
        }
    }
    impl RemoteSyncHandle for CountingRemoteSync {
        fn shutdown(&self) {}
        fn reconnect_cloud_now(&self) -> bool {
            self.reconnects.fetch_add(1, Ordering::SeqCst);
            true
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let server = server(&tmp).await;
    let mut host = Peer::host(&server, "host-item57").await;

    // 1. With agent subsystem disabled, going online must NOT start the offline agent subsystem.
    assert!(!server.agent_subsystem.is_enabled());
    let online_while_disabled = host
        .call(
            "runtime/networkChanged",
            json!({"version": 1, "online": true}),
        )
        .await;
    assert_eq!(online_while_disabled["result"]["accepted"], true);
    assert!(
        !server.agent_subsystem.is_enabled(),
        "networkChanged(online=true) must never enable an offline agent subsystem"
    );

    // 2. Start the client daemon and agent subsystem, then attach a recording RemoteSyncHandle
    // to verify all three paths (networkChanged->online, runtime/resume, and OS wake) trigger the
    // same reconnect hook.
    let daemon = host.rpc("daemon/start", json!({})).await;
    assert!(
        daemon.get("error").is_none(),
        "daemon/start should succeed: {daemon}"
    );
    let started = host.call("agent/start", json!({"seq": 1})).await;
    assert!(
        started.get("error").is_none(),
        "agent/start should succeed: {started}"
    );
    let runtime = server
        .agent_subsystem
        .active_runtime()
        .expect("active daemon runtime");
    let sync_handle = Arc::new(CountingRemoteSync {
        reconnects: AtomicUsize::new(0),
    });
    ApplicationService::set_remote_sync_handle(
        runtime.as_ref(),
        Arc::clone(&sync_handle) as Arc<dyn RemoteSyncHandle>,
    );

    // Offline transition must NOT trigger reconnect.
    let offline = host
        .call(
            "runtime/networkChanged",
            json!({"version": 2, "online": false}),
        )
        .await;
    assert_eq!(offline["result"]["accepted"], true);
    assert_eq!(
        sync_handle.reconnects.load(Ordering::SeqCst),
        0,
        "going offline must not trigger cloud reconnect"
    );

    // Transitioning back online MUST trigger the cloud reconnect hook.
    let back_online = host
        .call(
            "runtime/networkChanged",
            json!({"version": 3, "online": true}),
        )
        .await;
    assert_eq!(back_online["result"]["accepted"], true);
    assert_eq!(
        sync_handle.reconnects.load(Ordering::SeqCst),
        1,
        "networkChanged transitioning to online must trigger cloud reconnect"
    );

    // Redundant online hint (already online) must not churn live connections.
    let redundant_online = host
        .call(
            "runtime/networkChanged",
            json!({"version": 4, "online": true}),
        )
        .await;
    assert_eq!(redundant_online["result"]["accepted"], true);
    assert_eq!(
        sync_handle.reconnects.load(Ordering::SeqCst),
        1,
        "redundant online hint must not needlessly drop healthy connections"
    );

    // runtime/resume (even when alreadyRunning after OS wake) MUST trigger the same hook.
    let resume = host.call("runtime/resume", json!({"seq": 1})).await;
    assert_eq!(resume["result"]["alreadyRunning"], true);
    assert_eq!(
        sync_handle.reconnects.load(Ordering::SeqCst),
        2,
        "runtime/resume must trigger cloud reconnect"
    );

    // Permission reverse check: UiClient and stale epoch cannot trigger reconnect.
    let (ui_token, _) = server.tokens.mint_ui_token(
        server.ports.ids.as_ref(),
        server.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Peer::open(&server, "ui-unauth", ClientRole::UiClient, &ui_token, true).await;
    let denied_net = ui
        .rpc(
            "runtime/networkChanged",
            host.params(
                "runtime/networkChanged",
                json!({"version": 5, "online": true}),
            ),
        )
        .await;
    assert_eq!(denied_net["error"]["code"], error_codes::FORBIDDEN);
    let denied_resume = ui
        .rpc(
            "runtime/resume",
            host.params("runtime/resume", json!({"seq": 2})),
        )
        .await;
    assert_eq!(denied_resume["error"]["code"], error_codes::FORBIDDEN);
    assert_eq!(
        sync_handle.reconnects.load(Ordering::SeqCst),
        2,
        "unauthorized peers must never trigger reconnect"
    );

    drop(ui);
    drop(host);
    server.agent_subsystem.shutdown().await;
    server.shutdown_storage().await;
}
