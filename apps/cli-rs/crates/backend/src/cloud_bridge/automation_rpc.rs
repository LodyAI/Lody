//! Remote plaintext Streams `machine/automation-control` and `session/automation-control`.
//! Encrypted workspaces withhold remote automation RPC and never advertise `remoteAutomationControl`.
use super::code_collab_envelope::OwnerEnvelopeCipher;
use super::{CloudCoordinator, WorkspaceCloudLink, WorkspaceId, WorkspaceStreamMode};
use lody_core::e2ee::rpc_secret::{
    RpcSecretPublicKeyV2, automation_response_secret_context, encrypt_rpc_secret_v2_with_max_chars,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

pub(super) const MACHINE_AUTOMATION_CONTROL_METHOD: &str = "machine/automation-control";
pub(super) const SESSION_AUTOMATION_CONTROL_METHOD: &str = "session/automation-control";
const MACHINE_RESPONSE_TYPE: &str = "machine/automation-control_response";
const SESSION_RESPONSE_TYPE: &str = "session/automation-control_response";
const SESSION_ENCRYPTED_TYPE: &str = "session/automation-control_encrypted";
const VERIFY_PATH: &str = "/api/session-automation/verify";
const VERIFY_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_SEALED_RESPONSE_CHARS: usize = 65_536;

pub type RemoteAutomationControlHook =
    Arc<dyn Fn(&WorkspaceId, &str, &str, &Value) -> Result<Value, String> + Send + Sync>;

pub(super) struct RemoteAutomationState {
    pub hook: Option<RemoteAutomationControlHook>,
    pub runtime_nonce: String,
    pub consumed: BTreeMap<String, u64>,
}

impl Default for RemoteAutomationState {
    fn default() -> Self {
        Self {
            hook: None,
            runtime_nonce: generate_uuid_v4(),
            consumed: BTreeMap::new(),
        }
    }
}

fn generate_uuid_v4() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        return "00000000-0000-4000-8000-000000000000".to_string();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{}-{}-{}-{}-{}",
        hex::encode(&b[0..4]),
        hex::encode(&b[4..6]),
        hex::encode(&b[6..8]),
        hex::encode(&b[8..10]),
        hex::encode(&b[10..16]),
    )
}

fn is_uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit())
}

fn is_automation_code(msg: &str) -> bool {
    msg.starts_with("AUTOMATION_")
        && msg.len() > "AUTOMATION_".len()
        && msg.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
}

fn sanitize_automation_error(msg: &str) -> &str {
    if is_automation_code(msg) {
        msg
    } else {
        "AUTOMATION_CONTROL_FAILED"
    }
}

fn validate_id(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 512)
}

fn validate_remote_operation(op: &Value) -> bool {
    let Some(obj) = op.as_object() else {
        return false;
    };
    match obj.get("type").and_then(Value::as_str) {
        Some("list") => {
            obj.keys().all(|k| k == "type" || k == "after")
                && obj
                    .get("after")
                    .is_none_or(|v| validate_id(Some(v)).is_some())
        }
        Some("settings") => obj.len() == 1,
        Some("configure") => obj.len() == 2 && obj.get("settings").is_some_and(Value::is_object),
        Some("cancel") => obj.len() == 2 && validate_id(obj.get("id")).is_some(),
        _ => false,
    }
}

struct ParsedSessionAutomation {
    session_id: String,
    requester_user_id: String,
    operation: Value,
    runtime_nonce: String,
    request_id: String,
    request_token: String,
    response_key: RpcSecretPublicKeyV2,
}

fn parse_session_automation_payload(
    payload: &Value,
) -> Result<ParsedSessionAutomation, &'static str> {
    let obj = payload.as_object().ok_or("AUTOMATION_CONTROL_FAILED")?;
    let session_id = validate_id(obj.get("sessionId"))
        .ok_or("AUTOMATION_CONTROL_FAILED")?
        .to_string();
    let requester_user_id = validate_id(obj.get("requesterUserId"))
        .ok_or("AUTOMATION_CONTROL_FAILED")?
        .to_string();
    let operation = obj
        .get("operation")
        .filter(|v| validate_remote_operation(v))
        .cloned()
        .ok_or("AUTOMATION_CONTROL_FAILED")?;
    let proof = obj
        .get("proof")
        .and_then(Value::as_object)
        .ok_or("AUTOMATION_CONTROL_FAILED")?;
    let runtime_nonce = proof
        .get("runtimeNonce")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))
        .ok_or("AUTOMATION_CONTROL_FAILED")?
        .to_string();
    let request_id = proof
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))
        .ok_or("AUTOMATION_CONTROL_FAILED")?
        .to_string();
    let request_token = proof
        .get("requestToken")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 8_192)
        .ok_or("AUTOMATION_CONTROL_FAILED")?
        .to_string();
    let response_key: RpcSecretPublicKeyV2 = obj
        .get("responseKey")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .ok_or("AUTOMATION_CONTROL_FAILED")?;
    response_key
        .validate()
        .map_err(|_| "AUTOMATION_CONTROL_FAILED")?;
    Ok(ParsedSessionAutomation {
        session_id,
        requester_user_id,
        operation,
        runtime_nonce,
        request_id,
        request_token,
        response_key,
    })
}

impl CloudCoordinator {
    pub(super) fn handle_machine_automation_control(&self, link: &WorkspaceCloudLink) -> Value {
        let mid = &self.ctx.machine_id;
        if self.workspace_stream_mode(&link.workspace_id) != WorkspaceStreamMode::Plaintext {
            return json!({
                "type": MACHINE_RESPONSE_TYPE,
                "machineId": mid,
                "success": false,
                "error": "AUTOMATION_REMOTE_AUTH_UNAVAILABLE",
            });
        }
        let (has_hook, runtime_nonce) = self.session.remote_automation_handshake();
        if !has_hook {
            return json!({
                "type": MACHINE_RESPONSE_TYPE,
                "machineId": mid,
                "success": false,
                "error": "AUTOMATION_REMOTE_AUTH_UNAVAILABLE",
            });
        }
        json!({
            "type": MACHINE_RESPONSE_TYPE,
            "machineId": mid,
            "success": true,
            "runtimeNonce": runtime_nonce,
        })
    }

    pub(super) async fn handle_session_automation_control(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        raw_params: &Value,
    ) -> Result<Value, String> {
        let ws = &link.workspace_id;
        let mid = &self.ctx.machine_id;
        if self.workspace_stream_mode(ws) != WorkspaceStreamMode::Plaintext {
            return Err("AUTOMATION_REMOTE_AUTH_UNAVAILABLE".to_string());
        }
        let owner_sid = raw_params["ownerSessionId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "remote_rpc_authority_invalid".to_string())?;
        let cipher = OwnerEnvelopeCipher::new(owner_sid).map_err(|e| e.message)?;
        let plain = cipher.open(raw_params).map_err(|e| e.message)?;
        let parsed = parse_session_automation_payload(&plain).map_err(str::to_string)?;
        if parsed.session_id != cipher.owner() {
            return Err("Automation Session mismatch".to_string());
        }

        let response = self.execute_verified_remote_automation(ws, &parsed).await;

        let ctx =
            automation_response_secret_context(ws, mid, &parsed.session_id, &parsed.request_id)
                .map_err(|e| e.message)?;
        let body = serde_json::to_string(&response)
            .map_err(|_| "AUTOMATION_CONTROL_FAILED".to_string())?;
        let sealed = encrypt_rpc_secret_v2_with_max_chars(
            &parsed.response_key,
            &body,
            &ctx,
            MAX_SEALED_RESPONSE_CHARS,
        )
        .map_err(|_| "AUTOMATION_CONTROL_FAILED".to_string())?;
        let wrapped = json!({
            "type": SESSION_ENCRYPTED_TYPE,
            "payload": sealed,
        });
        cipher.seal(&wrapped).map_err(|e| e.message)
    }

    async fn execute_verified_remote_automation(
        self: &Arc<Self>,
        ws: &str,
        parsed: &ParsedSessionAutomation,
    ) -> Value {
        let fail = |code: &str| {
            json!({
                "type": SESSION_RESPONSE_TYPE,
                "sessionId": parsed.session_id,
                "success": false,
                "error": sanitize_automation_error(code),
            })
        };
        let Some((hook, expected_nonce)) = self.session.remote_automation_hook_and_nonce() else {
            return fail("AUTOMATION_REMOTE_AUTH_UNAVAILABLE");
        };
        if parsed.runtime_nonce != expected_nonce {
            return fail("AUTOMATION_RUNTIME_CHANGED");
        }
        let now = self.ctx.clock.now_epoch_ms().as_u64();
        if self
            .session
            .automation_request_consumed(&parsed.request_id, now)
        {
            return fail("AUTOMATION_REQUEST_USED");
        }
        let ws_id = WorkspaceId(ws.to_string());
        let session_live = matches!(
            self.ctx
                .sync_port
                .read_session_meta_entry(&ws_id, &parsed.session_id),
            Ok(Some(meta))
                if meta.machine_id == self.ctx.machine_id
                    && !meta.is_deleted
                    && !meta.is_archived
        );
        if !session_live {
            return fail("AUTOMATION_SESSION_UNAVAILABLE");
        }

        let intent = json!({
            "workspaceId": ws,
            "machineId": self.ctx.machine_id,
            "sessionId": parsed.session_id,
            "requesterUserId": parsed.requester_user_id,
            "runtimeNonce": expected_nonce,
            "requestId": parsed.request_id,
            "responseKey": parsed.response_key,
            "operation": parsed.operation,
        });
        let cfg = self.session.current_config();
        let url = format!("{}{VERIFY_PATH}", cfg.auth_base_url.trim_end_matches('/'));
        let resp = match self
            .current_convex()
            .http_client()
            .post(url)
            .bearer_auth(&cfg.credentials.token)
            .json(&json!({
                "intent": intent,
                "requestToken": parsed.request_token,
            }))
            .timeout(VERIFY_TIMEOUT)
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => return fail("AUTOMATION_PERMISSION_DENIED"),
        };
        if !resp.status().is_success() {
            return fail("AUTOMATION_PERMISSION_DENIED");
        }
        let Ok(verified) = resp.json::<Value>().await else {
            return fail("AUTOMATION_PERMISSION_DENIED");
        };
        let verified_uid = verified["requesterUserId"].as_str().unwrap_or("");
        let expires_at = verified["expiresAt"].as_u64().unwrap_or(0);
        let check_now = self.ctx.clock.now_epoch_ms().as_u64();
        if verified_uid != parsed.requester_user_id || expires_at <= check_now {
            return fail("AUTOMATION_PERMISSION_DENIED");
        }
        if !self
            .session
            .consume_automation_request(&parsed.request_id, expires_at, check_now)
        {
            return fail("AUTOMATION_REQUEST_USED");
        }

        let sid = parsed.session_id.clone();
        let uid = verified_uid.to_string();
        let op = parsed.operation.clone();
        let outcome = tokio::task::spawn_blocking(move || hook(&ws_id, &sid, &uid, &op)).await;
        match outcome {
            Ok(Ok(result)) => json!({
                "type": SESSION_RESPONSE_TYPE,
                "sessionId": parsed.session_id,
                "success": true,
                "result": result,
            }),
            Ok(Err(err)) => fail(&err),
            Err(_) => fail("AUTOMATION_CONTROL_FAILED"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud_bridge::{CloudMachineMonitor, CloudSessionRuntime};
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use crate::roost_transport::RoostTransportCoordinator;
    use axum::routing::post;
    use axum::{Json, Router, http::StatusCode};
    use lody_core::e2ee::rpc_secret::RpcSecretRecipientV2;
    use lody_ports::{
        BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom,
        DataPlaneSyncPort, DataPlaneSyncResult, LoroMetaSessionInfo, PortResult,
        RemoteCatalogBootstrap, RemoteSyncContext, RoomChangedNotifier, SequentialIdGenerator,
        VirtualClock,
    };
    use parking_lot::Mutex;
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    struct LiveSessionSync;
    impl DataPlaneSyncPort for LiveSessionSync {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_entry(
            &self,
            _: &WorkspaceId,
            sid: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Ok((sid == "sess_1").then(|| {
                serde_json::from_value(json!({
                    "sessionId": sid,
                    "machineId": "m_1",
                    "ownerUserId": "u_owner",
                    "cliType": "acp",
                    "agentType": "codex",
                    "isArchived": false,
                    "isDeleted": false,
                }))
                .unwrap()
            }))
        }
    }

    struct NoopSink;
    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn make_coord(origin: String, now: u64) -> (Arc<CloudCoordinator>, Arc<WorkspaceCloudLink>) {
        let cfg = CloudSessionConfig {
            auth_base_url: origin.clone(),
            convex_base_url: origin.clone(),
            api_base_url: origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok".into(),
                user_id: Some("u_owner".into()),
                machine_id: Some("m_1".into()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync: Arc<dyn DataPlaneSyncPort> = Arc::new(LiveSessionSync);
        let clock = Arc::new(VirtualClock::new(now));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let roost = Arc::new(
            RoostTransportCoordinator::new(
                Arc::clone(&sync),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                notifier.clone(),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m_1".into(),
            )
            .unwrap(),
        );
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let coord = Arc::new(CloudCoordinator {
            ctx: RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-automation-rpc-test"),
                machine_id: "m_1".into(),
                default_machine_name: "Host".into(),
                cli_version: "0.125.0".into(),
                os: "linux".into(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_owner".into(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port: sync,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            session: CloudSessionRuntime::new(
                convex,
                cfg,
                None,
                None,
                PathBuf::from("/nonexistent-automation-rpc-test"),
            ),
            streams,
            roost,
            monitor: CloudMachineMonitor::new(
                "m_1".into(),
                None,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
            ),
            presence_instance_id: "inst_1".into(),
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
            cloud_user_id: Mutex::new("u_owner".into()),
            workspace_links: Mutex::new(BTreeMap::new()),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            retained_observers: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(BTreeMap::new()),
            e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
            active_session_presence: Mutex::new(BTreeMap::new()),
            on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
            presence_states: Mutex::new(BTreeMap::new()),
            registration: crate::cloud_bridge::registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
            on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
        });
        let link = WorkspaceCloudLink::new(
            "ws_1",
            TokenSnapshot {
                token: SecretString::new("tok"),
                gateway_base_url: format!("{origin}/gw"),
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );
        (coord, link)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn automation_rpc_verifies_proof_blocks_replay_and_seals_response() {
        let now = 1_800_000_000_000u64;
        let verify_mode = Arc::new(Mutex::new("allow".to_string()));
        let verify_mode_srv = Arc::clone(&verify_mode);
        let app = Router::new().route(
            VERIFY_PATH,
            post(move |Json(body): Json<Value>| {
                let mode = verify_mode_srv.lock().clone();
                async move {
                    match mode.as_str() {
                        "allow" => (
                            StatusCode::OK,
                            Json(json!({
                                "requesterUserId": body["intent"]["requesterUserId"],
                                "expiresAt": now + 60_000,
                            })),
                        ),
                        "wrong-user" => (
                            StatusCode::OK,
                            Json(json!({
                                "requesterUserId": "u_impostor",
                                "expiresAt": now + 60_000,
                            })),
                        ),
                        "expired" => (
                            StatusCode::OK,
                            Json(json!({
                                "requesterUserId": body["intent"]["requesterUserId"],
                                "expiresAt": now - 1,
                            })),
                        ),
                        _ => (StatusCode::FORBIDDEN, Json(json!({ "error": "denied" }))),
                    }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });
        let (coord, link) = make_coord(format!("http://{addr}"), now);

        // Without hook, handshake refuses and capability is withheld.
        let unavail = coord.handle_machine_automation_control(&link);
        assert_eq!(unavail["success"], false);
        assert_eq!(unavail["error"], "AUTOMATION_REMOTE_AUTH_UNAVAILABLE");
        assert!(
            !coord
                .published_agent_capabilities_for_workspace("ws_1")
                .contains(&"remoteAutomationControl")
        );

        let calls = Arc::new(Mutex::new(Vec::<(String, String, Value)>::new()));
        let calls_cb = Arc::clone(&calls);
        coord
            .session
            .set_remote_automation_hook_for_test(Some(Arc::new(move |_ws, sid, uid, op| {
                calls_cb
                    .lock()
                    .push((sid.to_string(), uid.to_string(), op.clone()));
                if uid == "u_denied" {
                    return Err("AUTOMATION_PERMISSION_DENIED".to_string());
                }
                Ok(json!({ "type": "list", "waits": [] }))
            })));
        assert!(
            coord
                .published_agent_capabilities_for_workspace("ws_1")
                .contains(&"remoteAutomationControl")
        );

        let hs = coord.handle_machine_automation_control(&link);
        assert_eq!(hs["success"], true);
        let nonce = hs["runtimeNonce"].as_str().unwrap().to_string();
        assert!(is_uuid(&nonce));

        let cipher = OwnerEnvelopeCipher::new("sess_1").unwrap();
        let call_session = |req_id: String, nonce_val: String, uid: &str, op: Value| {
            let coord = Arc::clone(&coord);
            let link = Arc::clone(&link);
            let recipient = RpcSecretRecipientV2::generate().unwrap();
            let pub_key = recipient.public_key().clone();
            let plain = json!({
                "sessionId": "sess_1",
                "requesterUserId": uid,
                "operation": op,
                "proof": {
                    "runtimeNonce": nonce_val,
                    "requestId": req_id,
                    "requestToken": "tok_proof",
                },
                "responseKey": pub_key,
            });
            let sealed_req = cipher.seal(&plain).unwrap();
            let owner_cipher = OwnerEnvelopeCipher::new("sess_1").unwrap();
            async move {
                let outer = coord
                    .handle_session_automation_control(&link, &sealed_req)
                    .await
                    .expect("outer ok");
                let opened = owner_cipher.open(&outer).expect("open outer");
                assert_eq!(opened["type"], SESSION_ENCRYPTED_TYPE);
                let env = serde_json::from_value(opened["payload"].clone()).unwrap();
                let ctx =
                    automation_response_secret_context("ws_1", "m_1", "sess_1", &req_id).unwrap();
                let decrypted = recipient
                    .decrypt_with_max_chars(&env, &ctx, MAX_SEALED_RESPONSE_CHARS)
                    .expect("decrypt inner");
                serde_json::from_str::<Value>(&decrypted).unwrap()
            }
        };

        // 1. Valid request succeeds and seals response to caller key.
        let r1 = "11111111-1111-4111-8111-111111111111".to_string();
        let ok = call_session(
            r1.clone(),
            nonce.clone(),
            "u_member",
            json!({ "type": "list" }),
        )
        .await;
        assert_eq!(ok["success"], true);
        assert_eq!(ok["result"]["type"], "list");

        // 2. Replayed requestId is refused.
        let replay = call_session(r1, nonce.clone(), "u_member", json!({ "type": "list" })).await;
        assert_eq!(replay["success"], false);
        assert_eq!(replay["error"], "AUTOMATION_REQUEST_USED");

        // 3. Wrong runtimeNonce is refused.
        let wrong_nonce = call_session(
            "22222222-2222-4222-8222-222222222222".to_string(),
            "99999999-9999-4999-8999-999999999999".to_string(),
            "u_member",
            json!({ "type": "list" }),
        )
        .await;
        assert_eq!(wrong_nonce["success"], false);
        assert_eq!(wrong_nonce["error"], "AUTOMATION_RUNTIME_CHANGED");

        // 4. Denied / mismatched / expired backend verifier refuses.
        for (mode, req_id) in [
            ("deny", "33333333-3333-4333-8333-333333333333"),
            ("wrong-user", "44444444-4444-4444-8444-444444444444"),
            ("expired", "55555555-5555-4555-8555-555555555555"),
        ] {
            *verify_mode.lock() = mode.to_string();
            let denied = call_session(
                req_id.to_string(),
                nonce.clone(),
                "u_member",
                json!({ "type": "list" }),
            )
            .await;
            assert_eq!(denied["success"], false);
            assert_eq!(denied["error"], "AUTOMATION_PERMISSION_DENIED");
        }

        // 5. Caller without access refused by hook preserves AUTOMATION_PERMISSION_DENIED.
        *verify_mode.lock() = "allow".to_string();
        let no_access = call_session(
            "66666666-6666-4666-8666-666666666666".to_string(),
            nonce.clone(),
            "u_denied",
            json!({ "type": "list" }),
        )
        .await;
        assert_eq!(no_access["success"], false);
        assert_eq!(no_access["error"], "AUTOMATION_PERMISSION_DENIED");

        // 6. Arbitrary program (register) and ownerSessionId mismatch are rejected.
        let bad_op = cipher
            .seal(&json!({
                "sessionId": "sess_1",
                "requesterUserId": "u_member",
                "operation": { "type": "register", "program": "return true" },
                "proof": {
                    "runtimeNonce": nonce,
                    "requestId": "77777777-7777-4777-8777-777777777777",
                    "requestToken": "tok_proof",
                },
                "responseKey": RpcSecretRecipientV2::generate().unwrap().public_key(),
            }))
            .unwrap();
        assert!(
            coord
                .handle_session_automation_control(&link, &bad_op)
                .await
                .is_err()
        );

        server.abort();
    }
}
