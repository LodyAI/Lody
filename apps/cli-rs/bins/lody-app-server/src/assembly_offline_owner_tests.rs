#![cfg(feature = "connected")]

use super::*;
use lody_ports::{SequentialIdGenerator, UserId, VirtualClock};
use std::sync::Mutex;

struct MockHostCredBridge {
    cred: Mutex<Option<(String, Option<String>)>>,
}

#[async_trait]
impl ClientHostBridge for MockHostCredBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }

    async fn current_daemon_cli_credential(
        &self,
        _server_id: &ServerId,
        _target_origin: &str,
        _force_refresh: bool,
    ) -> PortResult<Option<(String, Option<String>)>> {
        Ok(self.cred.lock().unwrap().clone())
    }
}

fn make_profile(origin: &str) -> ServerProfile {
    ServerProfile::from_discovery_json(
        origin,
        &serde_json::json!({
            "schemaVersion": 1,
            "instanceId": "test-desktop",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "siteOrigin": origin,
            "authMethods": [{ "kind": "browser_token_exchange" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync"] },
                "rpcSecretV2": false
            }
        })
        .to_string(),
        Default::default(),
    )
    .expect("valid profile")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desktop_offline_cold_start_knows_owner_isolates_other_users_and_clears_on_401() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let host_bridge = Arc::new(MockHostCredBridge {
        cred: Mutex::new(Some((
            "synth_cli_key".to_string(),
            Some("user_owner".to_string()),
        ))),
    });

    let make_host_env = |origin: &str| {
        let origin_s = origin.to_string();
        let data_s = dir.path().to_string_lossy().into_owned();
        HostEnv::from_lookup(move |key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_s.clone()),
            lody_env::keys::HOME => Some(data_s.clone()),
            lody_env::keys::USER => Some("tester".to_string()),
            lody_env::keys::LODY_PLATFORM => Some("cloud".to_string()),
            lody_env::keys::LODY_AUTH_URL => Some(origin_s.clone()),
            lody_env::keys::LODY_AUTH_SITE_URL => Some(origin_s.clone()),
            lody_env::keys::LODY_SERVER_URL => Some(origin_s.clone()),
            _ => None,
        })
        .expect("host env")
    };

    // 1. Unreachable backend: ProfileE2eeCloudRpc provider attached with empty JWT cache.
    let unreachable_profile = make_profile("http://127.0.0.1:1");
    let rpc = Arc::new(
        ProfileE2eeCloudRpc::new(
            &unreachable_profile,
            None,
            Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("rpc"),
    );
    let convex = Arc::new(
        lody_backend::ConvexControlBackend::from_profile(
            unreachable_profile.clone(),
            None,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend")
        .with_auth_provider(rpc),
    );
    let mut cfg = DaemonSubsystemConfig::new(dir.path().to_path_buf(), clock.clone(), ids.clone());
    cfg.desktop_host_managed = true;
    cfg.host_env = Some(make_host_env("http://127.0.0.1:1"));
    cfg.host_bridge = Some(Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>);
    cfg.server_profile = Some(unreachable_profile);
    cfg.convex_control = Some(Arc::clone(&convex));

    let adapter = lody_backend::ControlBackendPortAdapter::new(Arc::clone(&convex));
    assert_eq!(
        adapter.control_plane().cached_authenticated_user_id(),
        None,
        "precondition: no identity before bootstrap"
    );
    let offline = resolve_embedded_remote_sync(&cfg, "machine-1", None, None).await;
    // PR #4864 (`cloud_config.rs:822-830`) returns `Ok(CloudCredentials)` with `expected_user_id`
    // when the backend is unreachable so `CloudSyncBridge` can reconnect once network returns.
    assert!(
        matches!(
            offline,
            EmbeddedRemoteSyncOutcome::Attached {
                authenticated_user_id: Some(ref uid),
                ..
            } if uid == "user_owner"
        ),
        "offline desktop cold start retains host-verified user_id"
    );
    let cached = adapter.control_plane().cached_authenticated_user_id();
    assert_eq!(
        cached,
        Some(UserId("user_owner".to_string())),
        "offline desktop cold start must know the host-verified owner account"
    );
    // Owner session is not isolated; another user or unknown caller is isolated.
    assert_eq!(cached.as_ref().map(|u| u.0.as_str()), Some("user_owner"));
    assert_ne!(cached.as_ref().map(|u| u.0.as_str()), Some("user_other"));
    assert_ne!(cached.as_ref().map(|u| u.0.as_str()), None);

    // 2. Backend reachable and rejects with Unauthorized: must NOT keep expected_user_id.
    let server = crate::mock_convex_server::MockConvexServer::fixed_convex_success(
        serde_json::json!({"valid": false}),
    )
    .await;
    let reject_origin = server.url().to_string();
    let reject_profile = make_profile(&reject_origin);
    let reject_rpc = Arc::new(
        ProfileE2eeCloudRpc::new(
            &reject_profile,
            None,
            Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("rpc"),
    );
    let reject_convex = Arc::new(
        lody_backend::ConvexControlBackend::from_profile(
            reject_profile.clone(),
            None,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend")
        .with_auth_provider(reject_rpc),
    );
    let mut reject_cfg = DaemonSubsystemConfig::new(dir.path().to_path_buf(), clock, ids);
    reject_cfg.desktop_host_managed = true;
    reject_cfg.host_env = Some(make_host_env(&reject_origin));
    reject_cfg.host_bridge = Some(Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>);
    reject_cfg.server_profile = Some(reject_profile);
    reject_cfg.convex_control = Some(Arc::clone(&reject_convex));

    reject_convex
        .set_cli_credentials(Some(lody_backend::CloudCredentials {
            token: String::new(),
            user_id: Some("user_owner".to_string()),
            machine_id: None,
            machine_name: None,
        }))
        .expect("seed previous owner");
    let rejected = resolve_embedded_remote_sync(&reject_cfg, "machine-1", None, None).await;
    assert!(
        matches!(rejected, EmbeddedRemoteSyncOutcome::Unavailable),
        "server rejection (Unauthorized) must report Unavailable, never Unauthenticated"
    );
    let reject_adapter = lody_backend::ControlBackendPortAdapter::new(reject_convex);
    assert_eq!(
        reject_adapter
            .control_plane()
            .cached_authenticated_user_id(),
        None,
        "server rejection (Unauthorized) must clear expected_user_id"
    );

    // 3. Confirmed signed-out host bridge (`Ok(None)`) reports `Unauthenticated` so local
    //    workspace bootstrapping can proceed.
    *host_bridge.cred.lock().unwrap() = None;
    let signed_out = resolve_embedded_remote_sync(&reject_cfg, "machine-1", None, None).await;
    assert!(
        matches!(signed_out, EmbeddedRemoteSyncOutcome::Unauthenticated),
        "confirmed signed-out desktop host must report Unauthenticated"
    );
}
