use async_trait::async_trait;
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use lody_client::{
    ClientHostBridge, ClientStartConfig, LodyClientPort, LodyClientRuntime, RemoteFeatureRpcReply,
    RemoteMachineRpcPort, decrypt_attachment_bytes, encrypt_attachment_bytes,
};
use lody_core::e2ee::encrypted_attachment::EncryptedAttachmentKind;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, SessionSharePublishRequest, SessionShareRecord, SessionSharingPort,
    StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    RuntimeEventTopic, is_s5_supported_method, s5_supported_methods, supported_methods,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileClientEventKindV2,
    MobileClientEventV2, MobileEventListener, MobileEventListenerV2, MobileExternalDocUpdate,
    MobileKekCustodyBridge, MobileProductionConfig, MobileTodayCommand, MobileTodaySetTodoState,
    open_mobile_lody_client_production,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
    PortResult, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::MemE2eeStore;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, WirePatch, WireValue};
use loro_repo_client::{ClientOptions, EphemeralSetOpts, NamespaceConfig};
use loro_repo_engine::{OpenDirOptions, RepoEngine};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode wire value")
}

fn fresh_disk_dir(label: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir =
        std::env::temp_dir().join(format!("lody-s5-e2e-{label}-{}-{seq}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create test dir");
    dir
}

fn flock_put_val(key: &[&str], value: &Value) -> FlockOp {
    FlockOp::Put {
        key: key
            .iter()
            .map(|s| wire_val(&Value::String((*s).to_string())))
            .collect(),
        value: wire_val(value),
    }
}

struct StaticAuthBridge(String);

impl MobileAuthBridge for StaticAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some(self.0.clone()))
    }
}

struct MemoryKekBridge;

impl MobileKekCustodyBridge for MemoryKekBridge {
    fn wrap_kek(
        &self,
        _namespace: String,
        _key_id: String,
        plaintext_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError> {
        let mut framed = vec![0xA5];
        framed.extend_from_slice(&plaintext_kek);
        Ok(framed)
    }

    fn unwrap_kek(
        &self,
        _namespace: String,
        _key_id: String,
        wrapped_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError> {
        if wrapped_kek.first() != Some(&0xA5) {
            return Err(MobileClientError::invalid_input("invalid KEK wrapper byte"));
        }
        Ok(wrapped_kek[1..].to_vec())
    }

    fn delete_kek(&self, _namespace: String, _key_id: String) -> Result<(), MobileClientError> {
        Ok(())
    }
}

struct NoopListener;

impl MobileEventListener for NoopListener {
    fn on_client_event(&self, _event: MobileClientEvent) {}
    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

#[derive(Default)]
struct RecordingEventsV2 {
    events: Mutex<Vec<MobileClientEventV2>>,
    notify: std::sync::Condvar,
}

impl MobileEventListenerV2 for RecordingEventsV2 {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.events.lock().expect("events lock").push(event);
        self.notify.notify_all();
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

struct MockWorkspaceLedger {
    genesis_hash: String,
    records_hex: Vec<String>,
    record_hashes: Vec<String>,
}

#[derive(Default)]
struct MockConvexState {
    next_ws_seq: u64,
    next_req_seq: u64,
    workspaces: BTreeMap<String, MockWorkspaceLedger>,
    pairings: BTreeMap<String, Value>,
    invites: BTreeMap<String, Value>,
    join_requests: BTreeMap<String, Value>,
    machine_offers: BTreeMap<String, Value>,
    sharing_heads: BTreeMap<String, Value>,
    staged_groups: BTreeMap<String, Value>,
    called_paths: Vec<String>,
    fail_content_streams_token: bool,
    streams_gateway_url: Option<String>,
}

#[derive(Clone, Default)]
struct MockConvexServer {
    state: Arc<Mutex<MockConvexState>>,
}

async fn handle_convex_token() -> (StatusCode, Json<Value>) {
    (
        StatusCode::OK,
        Json(json!({ "token": "eyJhbGciOiJub25lIn0.e30.sig" })),
    )
}

async fn handle_convex_rpc(
    State(srv): State<MockConvexServer>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    let mut st = srv.state.lock().expect("mock convex state");
    st.called_paths.push(path.clone());

    let value: Value = match path.as_str() {
        "e2eeWorkspaces:create" => {
            st.next_ws_seq += 1;
            let ws_id = format!("ws-e2ee-created-{}", st.next_ws_seq);
            let rec_hex = args["genesisRecordHex"].as_str().unwrap_or("").to_string();
            let rec_bytes = loro_e2ee::from_hex(&rec_hex).unwrap_or_default();
            let profile = loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1;
            let genesis_hash = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &rec_bytes, &profile,
            )
            .map(|h| loro_e2ee::to_lower_hex(&h))
            .unwrap_or_else(|_| "00".repeat(32));
            st.workspaces.insert(
                ws_id.clone(),
                MockWorkspaceLedger {
                    genesis_hash: genesis_hash.clone(),
                    records_hex: if rec_hex.is_empty() {
                        Vec::new()
                    } else {
                        vec![rec_hex]
                    },
                    record_hashes: vec![genesis_hash],
                },
            );
            json!({ "workspaceId": ws_id })
        }
        "e2eeWorkspaces:history" => {
            let ws_id = args["workspaceId"].as_str().unwrap_or("").to_string();
            let Some(ws) = st.workspaces.get(&ws_id) else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "status": "error", "errorData": { "code": "NOT_FOUND" } })),
                );
            };
            let start = args
                .get("cursor")
                .and_then(Value::as_str)
                .and_then(|c| c.strip_prefix("cur:"))
                .and_then(|s| s.parse::<usize>().ok())
                .or_else(|| {
                    args.get("fromIndex")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize)
                })
                .unwrap_or(0);
            let total = ws.records_hex.len();
            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
            let slice = if start >= total {
                Vec::new()
            } else {
                ws.records_hex[start..total].to_vec()
            };
            json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": total },
                "startIndex": start,
                "recordsHex": slice,
                "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                "nextCursor": Value::Null,
            })
        }
        "e2eeWorkspaces:appendRecord" => {
            let ws_id = args["workspaceId"].as_str().unwrap_or("").to_string();
            let rec_hex = args["recordHex"].as_str().unwrap_or("").to_string();
            let rec_bytes = loro_e2ee::from_hex(&rec_hex).unwrap_or_default();
            let profile = loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1;
            let rec_hash = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &rec_bytes, &profile,
            )
            .map(|h| loro_e2ee::to_lower_hex(&h))
            .unwrap_or_else(|_| "00".repeat(32));
            let Some(ws) = st.workspaces.get_mut(&ws_id) else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "status": "error", "errorData": { "code": "NOT_FOUND" } })),
                );
            };
            let start_idx = ws.records_hex.len();
            ws.records_hex.push(rec_hex.clone());
            ws.record_hashes.push(rec_hash.clone());
            let total = ws.records_hex.len();
            let head_hash = rec_hash.clone();
            json!({
                "status": "committed",
                "recordHash": rec_hash,
                "historyPage": {
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": head_hash, "length": total },
                    "startIndex": start_idx,
                    "recordsHex": [rec_hex],
                    "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                    "nextCursor": Value::Null,
                }
            })
        }
        "e2eePairing:create" | "e2eeAccountPairing:submit" => {
            let lookup_id = args["lookupId"]
                .as_str()
                .or_else(|| args["channelId"].as_str())
                .unwrap_or("lookup-1")
                .to_string();
            let device_name = args["deviceName"]
                .as_str()
                .unwrap_or("Mobile Device")
                .to_string();
            let expires_at = args["expiresAt"].as_u64().unwrap_or(1_760_000_300_000);
            let rec = json!({
                "requestId": lookup_id,
                "lookupId": lookup_id,
                "status": "pending",
                "deviceName": device_name,
                "requestedAt": 1_760_000_000_000u64,
                "expiresAt": expires_at,
                "requestHex": args["requestHex"].as_str().unwrap_or(""),
                "requestTagHex": args["requestTagHex"].as_str().unwrap_or(""),
                "workspaces": args["workspaces"].as_array().cloned().unwrap_or_default(),
            });
            st.pairings.insert(lookup_id.clone(), rec.clone());
            rec
        }
        "e2eeAccountPairing:pending" => {
            let items: Vec<Value> = st
                .pairings
                .values()
                .filter(|v| v["status"].as_str() == Some("pending"))
                .cloned()
                .collect();
            Value::Array(items)
        }
        "e2eeAccountPairing:read" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("");
            st.pairings.get(lookup_id).cloned().unwrap_or(Value::Null)
        }
        "e2eeAccountPairing:claim" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("");
            let status = st
                .pairings
                .get(lookup_id)
                .and_then(|v| v["status"].as_str())
                .unwrap_or("pending");
            json!({ "status": status, "approvals": [] })
        }
        "e2eeAccountPairing:publish" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("");
            if let Some(entry) = st.pairings.get_mut(lookup_id) {
                entry["status"] = json!("approved");
            }
            json!({ "status": "approved", "deliveredWorkspaces": [] })
        }
        "e2eePairing:status" | "e2eeAccountPairing:status" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("");
            let req = st.pairings.get(lookup_id).cloned().unwrap_or(Value::Null);
            json!({ "status": req["status"].as_str().unwrap_or("pending"), "request": req })
        }
        "e2eePairing:listPending" | "e2eeAccountPairing:listPending" => {
            let items: Vec<Value> = st.pairings.values().cloned().collect();
            json!({ "requests": items })
        }
        "e2eePairing:approve" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            if let Some(entry) = st.pairings.get_mut(rid) {
                entry["status"] = json!("approved");
            }
            json!({ "ok": true, "status": "approved" })
        }
        "e2eePairing:decline" | "e2eeAccountPairing:decline" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            if let Some(entry) = st.pairings.get_mut(rid) {
                entry["status"] = json!("declined");
            }
            json!({ "status": "declined" })
        }
        "e2eeMembers:createInvitation" => {
            let tok = args["offer"]["token"].as_str().unwrap_or("tok").to_string();
            st.invites.insert(
                tok.clone(),
                json!({
                    "token": tok,
                    "offer": args["offer"],
                    "status": "available",
                }),
            );
            json!({ "ok": true })
        }
        "e2eeMembers:preview" => {
            let tok = args["token"].as_str().unwrap_or("");
            match st.invites.get(tok) {
                Some(inv) if inv["status"].as_str() == Some("available") => {
                    json!({ "status": "available", "offer": inv["offer"] })
                }
                _ => json!({ "status": "unavailable" }),
            }
        }
        "e2eeMembers:submit" => {
            st.next_req_seq += 1;
            let rid = format!("join-req-{}", st.next_req_seq);
            let tok = args["token"].as_str().unwrap_or("");
            let ws_id = st
                .invites
                .get(tok)
                .and_then(|inv| inv["offer"]["workspaceId"].as_str())
                .unwrap_or("")
                .to_string();
            let mut rec = json!({
                "id": rid,
                "requestId": rid,
                "workspaceId": ws_id,
                "accountId": "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
                "offer": { "token": tok },
                "keyPackageHex": args["keyPackageHex"],
                "state": "pending",
            });
            if let Some(mac) = args.get("requestMac") {
                rec["requestMac"] = mac.clone();
            }
            st.join_requests.insert(rid.clone(), rec.clone());
            rec
        }
        "e2eeMembers:pending" => {
            let ws_id = args["workspaceId"].as_str().unwrap_or("");
            let items: Vec<Value> = st
                .join_requests
                .values()
                .filter(|r| r["workspaceId"].as_str() == Some(ws_id))
                .cloned()
                .collect();
            json!({ "items": items })
        }
        "e2eeMembers:read" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            st.join_requests.get(rid).cloned().unwrap_or(Value::Null)
        }
        "e2eeMembers:reject" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            if let Some(r) = st.join_requests.get_mut(rid) {
                r["state"] = json!("rejected");
            }
            json!({ "ok": true, "status": "rejected" })
        }
        "e2eeMembers:revoke" => {
            let tok = args["token"].as_str().unwrap_or("");
            if let Some(inv) = st.invites.get_mut(tok) {
                inv["status"] = json!("revoked");
            }
            json!({ "ok": true })
        }
        "e2eeMembers:revokeInvitation" => {
            let tok = args["token"].as_str().unwrap_or("");
            if let Some(inv) = st.invites.get_mut(tok) {
                inv["status"] = json!("revoked");
            }
            json!({ "ok": true })
        }
        "e2eeMembers:retire" => {
            json!({ "ok": true, "epoch": 2 })
        }
        "e2eeMachinePairing:begin" => {
            let oid = args["offer"]["pairingSessionId"]
                .as_str()
                .unwrap_or("offer-1")
                .to_string();
            st.machine_offers.insert(
                oid.clone(),
                json!({
                    "status": "pending",
                    "workspaceId": args["workspaceId"],
                    "expiresAt": args["offer"]["expiresAt"],
                    "offer": args["offer"],
                }),
            );
            json!({ "ok": true, "pairingSessionId": oid })
        }
        "e2eeMachinePairing:inspect" => {
            let oid = args["pairingSessionId"].as_str().unwrap_or("");
            st.machine_offers
                .get(oid)
                .cloned()
                .unwrap_or_else(|| json!({ "status": "pending" }))
        }
        "e2eeMachinePairing:authorizeExisting" => {
            let oid = args["pairingSessionId"].as_str().unwrap_or("");
            if let Some(o) = st.machine_offers.get_mut(oid) {
                o["status"] = json!("admitted");
            }
            json!({ "ok": true, "status": "approved" })
        }
        "e2eeMachinePairing:cancel" => {
            let oid = args["pairingSessionId"].as_str().unwrap_or("");
            if let Some(o) = st.machine_offers.get_mut(oid) {
                o["status"] = json!("canceled");
            }
            json!({ "ok": true })
        }
        "e2eeMachineSharing:readHead" => {
            let key = format!(
                "{}:{}:{}",
                args["workspaceId"].as_str().unwrap_or(""),
                args["machineId"].as_str().unwrap_or(""),
                args["generation"].as_str().unwrap_or(""),
            );
            st.sharing_heads.get(&key).cloned().unwrap_or_else(|| {
                json!({
                    "head": { "revision": 0, "status": "active", "digest": Value::Null },
                    "policy": { "sharedWithTeam": false, "projects": [] }
                })
            })
        }
        "e2eeMachineSharing:commit" => {
            let key = format!(
                "{}:{}:{}",
                args["workspaceId"].as_str().unwrap_or(""),
                args["machineId"].as_str().unwrap_or(""),
                args["generation"].as_str().unwrap_or(""),
            );
            let rev = args["revision"].as_i64().unwrap_or(1);
            let digest = format!("digest-r{rev}");
            let entry = json!({
                "head": { "revision": rev, "status": "active", "digest": digest },
                "policy": {
                    "sharedWithTeam": args["sharedWithTeam"],
                    "projects": args["projects"],
                }
            });
            st.sharing_heads.insert(key, entry);
            json!({ "ok": true, "revision": rev, "digest": digest })
        }
        "e2eeMailbox:batchStatus" => {
            json!({ "installed": 1, "pending": 0, "needsRepair": 0 })
        }
        "e2eeEpochStaging:stageGroup" => {
            let group = args["group"].clone();
            let key = format!(
                "{}:{}:{}:{}",
                group["genesis"].as_str().unwrap_or(""),
                group["epoch"].as_u64().unwrap_or(0),
                group["commitment"].as_str().unwrap_or(""),
                group["recordHash"].as_str().unwrap_or("")
            );
            st.staged_groups.insert(key, group.clone());
            json!({ "ok": true, "group": group })
        }
        "e2eeEpochStaging:readGroup" => {
            let k = &args["key"];
            let key = format!(
                "{}:{}:{}:{}",
                k["genesis"].as_str().unwrap_or(""),
                k["epoch"].as_u64().unwrap_or(0),
                k["commitment"].as_str().unwrap_or(""),
                k["recordHash"].as_str().unwrap_or("")
            );
            st.staged_groups.get(&key).cloned().unwrap_or(Value::Null)
        }
        "e2eeEpochStaging:deleteGroup" => {
            json!({ "ok": true })
        }
        "e2eeMailbox:put" => {
            let frame_hex = args["frameHex"].as_str().unwrap_or("").to_string();
            let frame_bytes = loro_e2ee::from_hex(&frame_hex).unwrap_or_default();
            let (genesis_hex, epoch, recipient_hex) =
                loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(
                    &frame_bytes,
                )
                .map(|r| {
                    (
                        loro_e2ee::to_lower_hex(&r.genesis),
                        r.epoch,
                        loro_e2ee::to_lower_hex(&r.recipient_device_id),
                    )
                })
                .unwrap_or_else(|_| ("00".repeat(32), 1, "00".repeat(16)));
            json!({
                "frameHex": frame_hex,
                "slot": {
                    "genesis": genesis_hex,
                    "epoch": epoch,
                    "recipient": recipient_hex,
                    "revision": 1,
                    "status": "EnvelopeStored",
                }
            })
        }
        "e2eeContent:contentStreamsToken" => {
            if st.fail_content_streams_token {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "status": "error", "errorMessage": "offline simulated 503" })),
                );
            }
            let gw = st
                .streams_gateway_url
                .clone()
                .unwrap_or_else(|| "https://streams.invalid".to_string());
            json!({
                "token": "streams-tok-s5-1",
                "attachmentToken": "att-tok-s5-1",
                "bucketId": "lody-ec",
                "gatewayBaseUrl": gw,
                "expiresIn": 300,
                "expiresAt": 4_102_444_800_000u64,
            })
        }
        other => json!({ "ok": true, "unhandledPath": other }),
    };

    (
        StatusCode::OK,
        Json(json!({ "status": "success", "value": value })),
    )
}

async fn spawn_mock_convex() -> (SocketAddr, MockConvexServer, tokio::task::JoinHandle<()>) {
    let srv = MockConvexServer::default();
    let app = Router::new()
        .route("/api/auth/convex/token", get(handle_convex_token))
        .route("/api/query", post(handle_convex_rpc))
        .route("/api/mutation", post(handle_convex_rpc))
        .route("/api/action", post(handle_convex_rpc))
        .with_state(srv.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let handle = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (addr, srv, handle)
}

#[test]
fn mode_pins_persist_on_disk_with_0600_and_block_downgrade_across_restarts() {
    let data_dir = fresh_disk_dir("pins-persist");
    let ws_id = "ws-pinned-1";
    let genesis = "11".repeat(32);

    // Boot 1: verify plaintext pin, then upgrade to encrypted genesis, verify 0o600 pin file on disk, then stop.
    {
        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-alpha".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: true,
            instance_id: "inst-1".to_string(),
            control_api_url: "https://control.invalid".to_string(),
            auth_issuer_url: "https://auth.invalid".to_string(),
            streams_sync_url: None,
            user_id: Some("user-1".to_string()),
        })
        .expect("open prod 1");

        client
            .start(
                Box::new(StaticAuthBridge("tok-1".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(NoopListener),
            )
            .expect("start prod 1");

        client
            .verify_plaintext_workspace(ws_id.to_string())
            .expect("initial plaintext pin");
        client
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "workspace",
                        "workspace_id": ws_id,
                        "action": "pin_security_mode",
                        "schema_version": 1,
                        "payload": { "mode": "encrypted", "genesis_hash": genesis }
                    }
                })
                .to_string(),
            )
            .expect("upgrade pin plaintext -> encrypted");

        let pin_file = data_dir
            .join("servers")
            .join("srv-alpha")
            .join("workspace_mode_pins.json");
        assert!(
            pin_file.exists(),
            "workspace_mode_pins.json must exist on disk"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&pin_file)
                .expect("pin metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "workspace_mode_pins.json must be 0o600");
        }
        client.stop().expect("stop prod 1");
    }

    // Boot 2: fresh MobileLodyClient on SAME base_data_dir & server_id must load pin and block downgrade to plaintext!
    {
        let client2 = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-alpha".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: true,
            instance_id: "inst-1".to_string(),
            control_api_url: "https://control.invalid".to_string(),
            auth_issuer_url: "https://auth.invalid".to_string(),
            streams_sync_url: None,
            user_id: Some("user-1".to_string()),
        })
        .expect("open prod 2");

        client2
            .start(
                Box::new(StaticAuthBridge("tok-1".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(NoopListener),
            )
            .expect("start prod 2");

        let downgrade_err = client2
            .verify_plaintext_workspace(ws_id.to_string())
            .expect_err("persisted encrypted pin MUST block plaintext downgrade after restart");
        assert!(
            matches!(downgrade_err, MobileClientError::Failed { ref code, .. } if code == "forbidden"),
            "expected forbidden on downgrade, got {downgrade_err:?}"
        );
        client2.stop().expect("stop prod 2");
    }

    // Boot 3: different server_id on the SAME base_data_dir is isolated and unaffected by srv-alpha's pin.
    {
        let client_beta = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-beta".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: true,
            instance_id: "inst-2".to_string(),
            control_api_url: "https://control.invalid".to_string(),
            auth_issuer_url: "https://auth.invalid".to_string(),
            streams_sync_url: None,
            user_id: Some("user-1".to_string()),
        })
        .expect("open beta");
        client_beta
            .start(
                Box::new(StaticAuthBridge("tok-1".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(NoopListener),
            )
            .expect("start beta");
        client_beta
            .verify_plaintext_workspace(ws_id.to_string())
            .expect("different server_id must isolate workspace mode pins");
        client_beta.stop().expect("stop beta");
    }

    drop(std::fs::remove_dir_all(&data_dir));
}

#[test]
fn today_repo_meta_and_session_title_resolver_persist_across_cold_restart() {
    let data_dir = fresh_disk_dir("today-persist");
    let ws = "ws-today-disk";
    let user = "user-today";
    let date = "2026-12-16";
    let sess_id = "sess-today-1";
    let expected_title = "Ship Rust S5 Persistence Layer";

    // Boot 1: write real session title into {ws}:meta, create Today page, edit block, append session, flush to RepoEngine.
    {
        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-today".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: Some(ws.to_string()),
            read_only_offline: true,
            instance_id: "inst-today".to_string(),
            control_api_url: "https://control.invalid".to_string(),
            auth_issuer_url: "https://auth.invalid".to_string(),
            streams_sync_url: None,
            user_id: Some(user.to_string()),
        })
        .expect("open today prod 1");

        client
            .start(
                Box::new(StaticAuthBridge("tok".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(NoopListener),
            )
            .expect("start today 1");
        client
            .verify_plaintext_workspace(ws.to_string())
            .expect("pin plaintext");

        // Seed session title into the SAME on-disk RepoEngine `{ws}:meta` Flock via a sibling in-process client or RepoClient.
        // We use `createSession` / meta write indirectly or open a short-lived RepoClient BEFORE stopping? Actually we can create the session via runtime_call `createSession` OR verify MetaSessionTitleResolver resolves after meta write.
        // Here we seed `{ws}:meta` after closing? Wait — RepoEngine locks the directory! Let's create a real session through `runtime_call` or seed via `today_open_page` + another check!
        let _open = client
            .today_open_page(ws.to_string(), user.to_string(), date.to_string(), None)
            .expect("open today page 1");

        let inserted = client
            .today_command(
                ws.to_string(),
                user.to_string(),
                date.to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("Review SQLite checkpoints".to_string()),
                    parent_id: None,
                },
            )
            .expect("insert root block");
        assert!(inserted.changed);
        let root_id = inserted.page.visible[0].id.clone();
        client
            .today_command(
                ws.to_string(),
                user.to_string(),
                date.to_string(),
                MobileTodayCommand::SetTodo {
                    ids: vec![root_id.clone()],
                    state: MobileTodaySetTodoState::Done,
                },
            )
            .expect("mark done");

        let dates_1 = client
            .today_list_dates(ws.to_string(), user.to_string())
            .expect("list dates 1");
        assert!(
            dates_1.dates.iter().any(|d| d == date),
            "created date must appear in today_list_dates: {:?}",
            dates_1.dates
        );

        client.stop().expect("stop today 1");
    }

    // Between restarts, write a real session record `session-{sess_id}` -> `title = expected_title` into `{ws}:meta` on disk
    // to prove `MetaSessionTitleResolver` resolves real session titles directly from persisted `:meta` Flock!
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio");
        let repo_dir = data_dir.join("repo");
        let engine = RepoEngine::open_dir_with(&repo_dir, OpenDirOptions::default())
            .expect("open engine between restarts");
        let rc = rt.block_on(async { engine.connect_in_process(ClientOptions::default()) });
        rt.block_on(async {
            let ns = rc.namespace(ws, NamespaceConfig::default());
            let doc_id = format!("session-{sess_id}");
            ns.meta()
                .batch(
                    vec![
                        flock_put_val(&["e", &doc_id], &Value::Bool(true)),
                        set_doc_meta_field(&doc_id, "title", wire_val(&json!(expected_title))),
                    ],
                    None,
                )
                .await
                .expect("write session title to :meta");
        });
        drop(rc);
        drop(engine);
    }

    // Boot 2: cold restart -> `today_list_dates` MUST immediately return persisted date BEFORE opening any page,
    // `today_open_page` without cached snapshot must restore persisted nodes/todos, and `today_append_session`
    // must resolve `expected_title` from `{ws}:meta`!
    {
        let client2 = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-today".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: Some(ws.to_string()),
            read_only_offline: true,
            instance_id: "inst-today".to_string(),
            control_api_url: "https://control.invalid".to_string(),
            auth_issuer_url: "https://auth.invalid".to_string(),
            streams_sync_url: None,
            user_id: Some(user.to_string()),
        })
        .expect("open today prod 2");

        client2
            .start(
                Box::new(StaticAuthBridge("tok".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(NoopListener),
            )
            .expect("start today 2");
        client2
            .verify_plaintext_workspace(ws.to_string())
            .expect("pin plaintext 2");

        let dates_2 = client2
            .today_list_dates(ws.to_string(), user.to_string())
            .expect("list dates after cold restart");
        assert!(
            dates_2.dates.iter().any(|d| d == date),
            "persisted date MUST survive cold restart in :meta: {:?}",
            dates_2.dates
        );

        let reopened = client2
            .today_open_page(ws.to_string(), user.to_string(), date.to_string(), None)
            .expect("reopen today page without cache");
        assert!(
            reopened
                .visible
                .iter()
                .any(|n| n.text.contains("Review SQLite checkpoints")),
            "persisted Today outline node missing after cold restart: {:?}",
            reopened.visible
        );

        let appended = client2
            .today_append_session(
                ws.to_string(),
                user.to_string(),
                date.to_string(),
                sess_id.to_string(),
                None,
            )
            .expect("append session");
        let after_append = client2
            .today_open_page(ws.to_string(), user.to_string(), date.to_string(), None)
            .expect("read page after append");
        assert!(
            after_append.visible.iter().any(|n| n
                .mentions
                .iter()
                .any(|m| m.id == sess_id && m.kind == "session")),
            "appended session mention missing in reloaded page: {:?}",
            after_append.visible
        );

        let extracted = client2
            .today_extract(
                ws.to_string(),
                user.to_string(),
                date.to_string(),
                vec![appended.node_id],
                false,
            )
            .expect("extract");
        assert!(extracted.markdown.contains(expected_title));

        client2.stop().expect("stop today 2");
    }

    drop(std::fs::remove_dir_all(&data_dir));
}

#[test]
fn e2ee_all_21_rpcs_events_and_4mib_attachment_roundtrip() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio");
    let (addr, srv, srv_handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");

    let admin_dir = fresh_disk_dir("e2ee-admin");
    let joiner_dir = fresh_disk_dir("e2ee-joiner");

    let events_capture = Arc::new(RecordingEventsV2::default());
    let admin = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-e2ee-s5".to_string(),
        base_data_dir: admin_dir.to_string_lossy().to_string(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-e2ee-s5".to_string(),
        control_api_url: origin.clone(),
        auth_issuer_url: origin.clone(),
        streams_sync_url: None,
        user_id: Some("2w8hg7s65mt3pgj9a1bnwsbcedx48wr".to_string()),
    })
    .expect("open admin prod");
    admin
        .start_v2(
            Box::new(StaticAuthBridge("sess-tok-admin".to_string())),
            Some(Box::new(MemoryKekBridge)),
            None,
            Box::new(RecordingEventsV2Proxy(Arc::clone(&events_capture))),
        )
        .expect("start admin v2");

    // 1. e2eeCreateWorkspace + verify e2eeStateChanged emitted
    let created_json = admin
        .runtime_call(
            "e2eeCreateWorkspace".to_string(),
            json!({
                "name": "Vault Alpha",
                "recoveryPassword": "Strong-Password-123!",
            })
            .to_string(),
        )
        .expect("e2eeCreateWorkspace");
    let created: Value = serde_json::from_str(&created_json).expect("parse created");
    let ws_id = created["workspaceId"]
        .as_str()
        .expect("workspaceId")
        .to_string();
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    assert_eq!(genesis_hash.len(), 64);
    assert!(created["recoveryBundleJson"].as_str().is_some());

    // 2. e2eeStatus + e2eeRefresh
    let st_val: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeStatus".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeStatus"),
    )
    .expect("parse status");
    assert_eq!(st_val["state"], "unlocked");

    let ref_val: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRefresh".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeRefresh"),
    )
    .expect("parse refresh");
    assert_eq!(ref_val["state"], "unlocked");

    // Verify at least one RuntimeContract.Event.e2eeStateChanged was emitted onto ClientEventBus -> MobileEventListenerV2!
    let runtime_events: Vec<Value> = events_capture
        .events
        .lock()
        .expect("events")
        .iter()
        .filter_map(|e| match &e.kind {
            MobileClientEventKindV2::Runtime { event_json } => {
                serde_json::from_str::<Value>(event_json).ok()
            }
            _ => None,
        })
        .collect();
    assert!(
        runtime_events.iter().any(
            |v| v["method"] == RuntimeEventTopic::E2eeStateChanged.as_str()
                && v["payload"]["workspaceId"] == ws_id
                && v["payload"]["state"] == "unlocked"
        ),
        "expected RuntimeContract e2eeStateChanged event for unlocked workspace, got {runtime_events:?}"
    );

    // 3. Pairing flow: initiator start/poll + approver listPending/approve + e2eeAutoPair
    let pair_start: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eePairStart".to_string(),
                json!({ "workspaceId": ws_id, "mode": "requester" }).to_string(),
            )
            .expect("e2eePairStart requester"),
    )
    .expect("parse pairStart");
    let pairing_session_id = pair_start["pairingSessionId"]
        .as_str()
        .expect("pairingSessionId")
        .to_string();
    assert!(pair_start["pairingCode"].as_str().is_some());

    let pair_pending: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eePairListPending".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eePairListPending"),
    )
    .expect("parse listPending");
    assert!(
        !pair_pending["requests"]
            .as_array()
            .expect("requests")
            .is_empty()
    );

    let pair_poll: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eePairPoll".to_string(),
                json!({ "workspaceId": ws_id, "pairingSessionId": pairing_session_id }).to_string(),
            )
            .expect("e2eePairPoll"),
    )
    .expect("parse pairPoll");
    assert_eq!(pair_poll["status"], "pending");

    let pair_decline: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eePairApprove".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "pairingSessionId": pairing_session_id,
                    "approve": false,
                })
                .to_string(),
            )
            .expect("e2eePairApprove decline"),
    )
    .expect("parse pairApprove");
    assert_eq!(pair_decline["status"], "declined");

    let auto_create: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeAutoPair".to_string(),
                json!({
                    "operation": "announce",
                    "workspaceId": ws_id,
                    "genesisHash": genesis_hash,
                    "deviceName": "iPhone S5",
                })
                .to_string(),
            )
            .expect("e2eeAutoPair announce"),
    )
    .expect("parse autoPair create");
    assert_eq!(auto_create["state"], "pending");

    // 4. Member invite flow: e2eeInviteCreate -> peer e2eeInviteJoin -> admin e2eeInviteListPending -> e2eeInviteDecide -> e2eeInviteRevoke
    let invite_created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteCreate".to_string(),
                json!({ "workspaceId": ws_id, "mode": "link", "role": "member" }).to_string(),
            )
            .expect("e2eeInviteCreate"),
    )
    .expect("parse inviteCreate");
    let invitation_id = invite_created["invitationId"]
        .as_str()
        .expect("invitationId")
        .to_string();
    let invite_url = invite_created["inviteUrl"]
        .as_str()
        .expect("inviteUrl")
        .to_string();

    let joiner_events = Arc::new(RecordingEventsV2::default());
    let joiner = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-e2ee-joiner".to_string(),
        base_data_dir: joiner_dir.to_string_lossy().to_string(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-joiner".to_string(),
        control_api_url: origin.clone(),
        auth_issuer_url: origin.clone(),
        streams_sync_url: None,
        user_id: Some("zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj".to_string()),
    })
    .expect("open joiner");
    joiner
        .start_v2(
            Box::new(StaticAuthBridge("sess-tok-joiner".to_string())),
            Some(Box::new(MemoryKekBridge)),
            None,
            Box::new(RecordingEventsV2Proxy(Arc::clone(&joiner_events))),
        )
        .expect("start joiner");

    let join_res: Value = serde_json::from_str(
        &joiner
            .runtime_call(
                "e2eeInviteJoin".to_string(),
                json!({ "memberOffer": invite_url }).to_string(),
            )
            .expect("e2eeInviteJoin"),
    )
    .expect("parse inviteJoin");
    assert_eq!(join_res["workspaceId"], ws_id);
    assert_eq!(join_res["status"], "pending");
    assert!(
        srv.state
            .lock()
            .expect("state")
            .called_paths
            .contains(&"e2eeMembers:submit".to_string()),
        "e2eeInviteJoin MUST hit e2eeMembers:submit, not sync_envelopes"
    );

    let pending_invites: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteListPending".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeInviteListPending"),
    )
    .expect("parse inviteListPending");
    let reqs = pending_invites["requests"].as_array().expect("requests");
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0]["macStatus"], "verified");
    let join_req_id = reqs[0]["requestId"]
        .as_str()
        .expect("requestId")
        .to_string();

    let declined_join: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteDecide".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "requestId": join_req_id,
                    "approve": false,
                })
                .to_string(),
            )
            .expect("e2eeInviteDecide decline"),
    )
    .expect("parse inviteDecide");
    assert_eq!(declined_join["status"], "rejected");

    let revoked_inv: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteRevoke".to_string(),
                json!({ "workspaceId": ws_id, "token": invitation_id }).to_string(),
            )
            .expect("e2eeInviteRevoke"),
    )
    .expect("parse inviteRevoke");
    assert_eq!(revoked_inv["ok"], true);
    joiner.stop().expect("stop joiner");

    // 5. e2eeMachineOffer:
    //    - `create` issues 30-min offer with `expiresAt` + `offer` + `cliCommand` (`autoApproved: false`)
    //    - `poll` is strictly read-only (`status: "claimed"`, NEVER auto-approves / calls authorizeExisting)
    //    - explicit `approve` signs a new device admission and delivers the epoch
    //    - pending `approve` fails closed, and `cancel` marks cancelled
    let base_event_ts = runtime_events
        .first()
        .and_then(|ev| ev["timestampMs"].as_u64())
        .expect("initial event timestampMs");
    let offer_created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "create",
                    "workspaceId": ws_id,
                    "ttlMs": 1_800_000,
                    "deploymentUrl": "https://api.lody.test",
                    "ingressUrl": "https://streams.lody.test",
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer create"),
    )
    .expect("parse machineOffer create");
    let offer_id = offer_created["offerId"]
        .as_str()
        .expect("offerId")
        .to_string();
    let expires_at = offer_created["expiresAt"]
        .as_u64()
        .expect("create must return numeric expiresAt");
    let raw_offer_token = offer_created["offer"]
        .as_str()
        .expect("create must return raw offer token string");
    let decoded_cmd =
        lody_core::e2ee::machine_pairing::RemoteMachineCommandV2::decode_payload(raw_offer_token)
            .expect("decode raw offer token");
    assert_eq!(decoded_cmd.offer.expires_at, expires_at);
    assert!(
        expires_at >= base_event_ts + 29 * 60 * 1_000
            && expires_at <= base_event_ts + 31 * 60 * 1_000,
        "offer expiresAt ({expires_at}) must be ~30m past {base_event_ts}"
    );
    assert_ne!(offer_created["autoApproved"], json!(true));
    let cli_cmd = offer_created["cliCommand"].as_str().expect("cliCommand");
    assert_eq!(
        cli_cmd,
        format!("lody machine pair --e2ee-offer {raw_offer_token}"),
        "cliCommand must embed exact offer token"
    );
    let claim_secret_hex = offer_created["claimSecret"].as_str().expect("claimSecret");
    assert_eq!(claim_secret_hex.len(), 64);

    let offer_pending_poll: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "poll",
                    "workspaceId": ws_id,
                    "offerId": offer_id,
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer pending poll"),
    )
    .expect("parse pending poll");
    assert_eq!(offer_pending_poll["status"], "pending");
    assert_eq!(offer_pending_poll["offerId"], offer_id);
    assert_eq!(offer_pending_poll["autoApproved"], false);
    assert_eq!(offer_pending_poll["expiresAt"].as_u64(), Some(expires_at));

    let psid_arr: [u8; 16] = loro_e2ee::from_hex(&offer_id)
        .expect("offerId hex")
        .try_into()
        .expect("16-byte psid");
    let gid_arr: [u8; 32] = loro_e2ee::from_hex(&genesis_hash)
        .expect("genesis hex")
        .try_into()
        .expect("32-byte gid");
    let secret_arr: [u8; 32] = loro_e2ee::from_hex(claim_secret_hex)
        .expect("claimSecret hex")
        .try_into()
        .expect("32-byte secret");
    use loro_e2ee::loro_e2ee_core::{
        ProtocolProfile as Profile,
        pq_sig::SignatureSeed,
        protocol::{epoch::custody::NodeDeviceSecrets, pairing::KeyBundle},
    };
    let secrets = NodeDeviceSecrets {
        transport_seed: [33; 32],
        encryption_seed: [44; 32],
        signature_seed: [55; 32],
    };
    let identity = secrets.derive_identity(&Profile::LODY_V1).unwrap();
    let membership = srv.state.lock().unwrap().machine_offers[&offer_id]["offer"]["membershipId"]
        .as_str()
        .unwrap()
        .to_owned();
    let claimed_material =
        lody_core::e2ee::machine_pairing::LocalE2eePrepareResponseV2::build_signed(
            "mach-cloud-1".to_string(),
            gid_arr,
            loro_e2ee::from_hex(&membership)
                .unwrap()
                .try_into()
                .unwrap(),
            psid_arr,
            KeyBundle {
                control_public_key: identity.control_public_key,
                signing_public_key: identity.signing_public_key,
                encryption_public_key: identity.encryption_public_key,
                transport_public_key: identity.transport_public_key,
            },
            [0x33; 32],
            lody_core::e2ee::machine_pairing::MachineKeyProtection::OsKeystore,
            &SignatureSeed::from_bytes(secrets.signature_seed),
            &Profile::LODY_V1,
        )
        .unwrap();
    let valid_claim_mac = lody_core::e2ee::machine_pairing::remote_machine_claim_mac_v1(
        &secret_arr,
        &psid_arr,
        &gid_arr,
        &claimed_material,
    )
    .expect("compute remoteMachineClaimMacV1");

    // Claimed with mismatched claimMac must return mac_mismatch and NEVER authorizeExisting.
    {
        let mut st = srv.state.lock().expect("state");
        if let Some(entry) = st.machine_offers.get_mut(&offer_id) {
            entry["status"] = json!("claimed");
            entry["machineId"] = json!("mach-cloud-1");
            entry["material"] = serde_json::to_value(&claimed_material).expect("material json");
            entry["claimMac"] = json!("00".repeat(32));
        }
    }
    let offer_bad_mac: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "poll",
                    "workspaceId": ws_id,
                    "offerId": offer_id,
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer mac mismatch poll"),
    )
    .expect("parse mac_mismatch poll");
    assert_eq!(offer_bad_mac["status"], "mac_mismatch");
    assert_eq!(offer_bad_mac["autoApproved"], false);
    assert!(
        !srv.state
            .lock()
            .expect("state")
            .called_paths
            .contains(&"e2eeMachinePairing:authorizeExisting".to_string()),
        "poll MUST NEVER call authorizeExisting on mac_mismatch"
    );

    // Valid claimed offer: poll MUST stay read-only (`status: "claimed"`, NO authorizeExisting, `autoApproved: false`).
    {
        let mut st = srv.state.lock().expect("state");
        if let Some(entry) = st.machine_offers.get_mut(&offer_id) {
            entry["claimMac"] = json!(loro_e2ee::to_lower_hex(&valid_claim_mac));
        }
    }
    let offer_claimed_poll: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "poll",
                    "workspaceId": ws_id,
                    "offerId": offer_id,
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer claimed poll"),
    )
    .expect("parse claimed poll");
    assert_eq!(offer_claimed_poll["status"], "claimed");
    assert_eq!(offer_claimed_poll["offerId"], offer_id);
    assert_eq!(offer_claimed_poll["machineId"], "mach-cloud-1");
    assert_eq!(offer_claimed_poll["expiresAt"].as_u64(), Some(expires_at));
    assert_eq!(offer_claimed_poll["autoApproved"], false);
    assert!(
        !srv.state
            .lock()
            .expect("state")
            .called_paths
            .contains(&"e2eeMachinePairing:authorizeExisting".to_string()),
        "poll MUST be strictly read-only and never auto-approve claimed machine"
    );

    // Only the explicit approval may append the admission and deliver the epoch.
    srv.state.lock().unwrap().called_paths.clear();
    let offer_approved: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "approve",
                    "workspaceId": ws_id,
                    "offerId": offer_id,
                    "machineId": "mach-cloud-1",
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer explicit approve"),
    )
    .expect("parse machineOffer approve");
    assert_eq!(offer_approved["status"], "approved");
    assert_eq!(offer_approved["offerId"], offer_id);
    assert_eq!(offer_approved["machineId"], "mach-cloud-1");
    assert_eq!(offer_approved["expiresAt"].as_u64(), Some(expires_at));
    assert_eq!(offer_approved["autoApproved"], false);
    let calls = srv.state.lock().unwrap().called_paths.clone();
    assert!(calls.contains(&"e2eeWorkspaces:appendRecord".to_string()));
    assert!(calls.contains(&"e2eeMailbox:put".to_string()));
    assert!(!calls.contains(&"e2eeMachinePairing:authorizeExisting".to_string()));

    // Second offer: approving before claim fails closed; cancel marks cancelled.
    let offer2_created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "create",
                    "workspaceId": ws_id,
                    "deploymentUrl": "https://api.lody.test",
                    "ingressUrl": "https://streams.lody.test",
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer create 2"),
    )
    .expect("parse create 2");
    let offer2_id = offer2_created["offerId"]
        .as_str()
        .expect("offer2_id")
        .to_string();
    let premature_approve = admin
        .runtime_call(
            "e2eeMachineOffer".to_string(),
            json!({
                "operation": "approve",
                "workspaceId": ws_id,
                "offerId": offer2_id,
            })
            .to_string(),
        )
        .expect_err("approving pending offer before claim must fail closed");
    assert!(matches!(
        premature_approve,
        MobileClientError::Failed { .. }
    ));

    let offer_cancel: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "cancel",
                    "workspaceId": ws_id,
                    "offerId": offer2_id,
                })
                .to_string(),
            )
            .expect("e2eeMachineOffer cancel"),
    )
    .expect("parse machineOffer cancel");
    assert_eq!(offer_cancel["status"], "cancelled");
    assert_eq!(offer_cancel["offerId"], offer2_id);

    // 6. e2eeMachineSharingList, e2eeManageList, e2eeManageAction, e2eeMemberRetire, e2eeRecovery, e2eeReplaceCheckpoint
    let sharing_list: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineSharingList".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeMachineSharingList"),
    )
    .expect("parse sharingList");
    assert!(sharing_list["policies"].is_array());

    // e2eeMachineSharingUpdate errors clearly with not_found if machine isn't admitted yet (no fake writes!)
    let sharing_err = admin
        .runtime_call(
            "e2eeMachineSharingUpdate".to_string(),
            json!({
                "workspaceId": ws_id,
                "machineId": "nonexistent-machine",
                "sharedWithTeam": true,
            })
            .to_string(),
        )
        .expect_err("nonexistent machine must fail closed");
    assert!(matches!(
        sharing_err,
        MobileClientError::Failed { ref code, .. } if code == "not_found"
    ));

    let manage_list: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeManageList".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeManageList"),
    )
    .expect("parse manageList");
    assert_eq!(manage_list["genesisHash"], genesis_hash);

    let rotated: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeManageAction".to_string(),
                json!({ "workspaceId": ws_id, "action": "rotate_epoch" }).to_string(),
            )
            .expect("e2eeManageAction rotateEpoch"),
    )
    .expect("parse rotateEpoch");
    assert_eq!(rotated["ok"], true);

    let rec_export: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({
                    "operation": "export",
                    "workspaceId": ws_id,
                    "password": "Another-Password-456!",
                })
                .to_string(),
            )
            .expect("e2eeRecovery export"),
    )
    .expect("parse recovery export");
    let rec_bundle_json = rec_export["bundleJson"]
        .as_str()
        .expect("bundleJson")
        .to_string();

    let rec_open: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({
                    "operation": "verify",
                    "workspaceId": ws_id,
                    "bundleJson": rec_bundle_json,
                    "password": "Another-Password-456!",
                })
                .to_string(),
            )
            .expect("e2eeRecovery importFile"),
    )
    .expect("parse recovery import");
    assert_eq!(rec_open["ok"], true);

    let repl: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeReplaceCheckpoint".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "recoveryBundleJson": created["recoveryBundleJson"],
                    "password": "Strong-Password-123!",
                })
                .to_string(),
            )
            .expect("e2eeReplaceCheckpoint"),
    )
    .expect("parse replaceCheckpoint");
    assert_eq!(repl["ok"], true);

    // 7. 4 MiB+ AES-256-GCM encrypted attachment byte-exact roundtrip via both lody-mobile-uniffi & lody-client!
    let payload_len = 4 * 1024 * 1024 + 131_072; // 4 MiB + 128 KiB -> 2 chunks
    let mut big_plaintext = Vec::with_capacity(payload_len);
    for i in 0..payload_len {
        big_plaintext.push(((i * 31 + 7) % 251) as u8);
    }

    let sealed = admin
        .seal_encrypted_attachment(
            ws_id.clone(),
            "sess-att-1".to_string(),
            "file".to_string(),
            "large-trace.bin".to_string(),
            "application/octet-stream".to_string(),
            big_plaintext.clone(),
        )
        .expect("seal >4 MiB attachment via UniFFI");
    assert_eq!(
        sealed.chunks.len(),
        2,
        "must chunk >4 MiB into 2 AES-GCM parts"
    );

    let opened_bytes = admin
        .open_encrypted_attachment(
            ws_id.clone(),
            "sess-att-1".to_string(),
            sealed.manifest_json.clone(),
            sealed.chunks.clone(),
        )
        .expect("open >4 MiB attachment via UniFFI");
    assert_eq!(opened_bytes, big_plaintext);

    // Wrong session AAD MUST fail authentication.
    let aad_err = admin
        .open_encrypted_attachment(
            ws_id.clone(),
            "wrong-session".to_string(),
            sealed.manifest_json.clone(),
            sealed.chunks.clone(),
        )
        .expect_err("wrong session AAD must fail closed");
    assert!(matches!(
        aad_err,
        MobileClientError::Failed { ref code, .. } if code == "unauthorized"
    ));

    // Tampered ciphertext byte MUST fail AES-GCM tag verification.
    let mut tampered = sealed.chunks.clone();
    tampered[0].ciphertext[0] ^= 0xFF;
    admin
        .open_encrypted_attachment(
            ws_id.clone(),
            "sess-att-1".to_string(),
            sealed.manifest_json,
            tampered,
        )
        .expect_err("tampered ciphertext must fail authentication");

    // Also verify lody-client direct `encrypt_attachment_bytes` / `decrypt_attachment_bytes`.
    let pkg = encrypt_attachment_bytes(
        &ws_id,
        "sess-att-2",
        EncryptedAttachmentKind::Image,
        "photo.png",
        "image/png",
        &big_plaintext[..100_000],
    )
    .expect("direct encrypt");
    let dec = decrypt_attachment_bytes(&ws_id, "sess-att-2", &pkg.manifest, &pkg.chunks)
        .expect("direct decrypt");
    assert_eq!(dec, big_plaintext[..100_000]);

    // 8. Self-retire emits `e2eeStateChanged` with `revoked` state and locks workspace.
    let retired: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMemberRetire".to_string(),
                json!({ "workspaceId": ws_id, "token": "member-to-retire" }).to_string(),
            )
            .expect("e2eeMemberRetire"),
    )
    .expect("parse memberRetire");
    assert_eq!(retired["ok"], true);

    let state_events: Vec<Value> = {
        let parse_events = |evs: &[MobileClientEventV2]| -> Vec<Value> {
            evs.iter()
                .filter_map(|e| match &e.kind {
                    MobileClientEventKindV2::Runtime { event_json } => {
                        serde_json::from_str::<Value>(event_json).ok()
                    }
                    _ => None,
                })
                .collect()
        };
        let guard = events_capture.events.lock().expect("events");
        let (guard, _) = events_capture
            .notify
            .wait_timeout_while(guard, std::time::Duration::from_secs(2), |evs| {
                !parse_events(evs).iter().any(|ev| {
                    ev["method"] == RuntimeEventTopic::E2eeStateChanged.as_str()
                        && ev["payload"]["workspaceId"] == ws_id
                        && ev["payload"]["state"] == "revoked"
                })
            })
            .expect("wait condvar");
        parse_events(&guard)
    };
    assert!(
        state_events.iter().any(|ev| {
            ev["method"] == RuntimeEventTopic::E2eeStateChanged.as_str()
                && ev["payload"]["workspaceId"] == ws_id
                && ev["payload"]["state"] == "revoked"
        }),
        "expected revoked e2eeStateChanged event: {state_events:?}"
    );

    admin.stop().expect("stop admin");
    srv_handle.abort();
    drop(rt);
    drop(std::fs::remove_dir_all(&admin_dir));
    drop(std::fs::remove_dir_all(&joiner_dir));
}

struct RecordingEventsV2Proxy(Arc<RecordingEventsV2>);

impl MobileEventListenerV2 for RecordingEventsV2Proxy {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.0.on_client_event_v2(event);
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

struct OpsBackendAuth;

#[async_trait]
impl AuthAndAccessPort for OpsBackendAuth {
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
        Ok(Some(UserId("user-1".to_string())))
    }
}

struct OpsBackendStreams;

#[async_trait]
impl StreamsTokenPort for OpsBackendStreams {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "ops-streams-tok".to_string(),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_000_060_000,
        })
    }
}

struct OpsSharingPort {
    published_shares: Mutex<Vec<SessionSharePublishRequest>>,
}

impl OpsSharingPort {
    fn new() -> Self {
        Self {
            published_shares: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl SessionSharingPort for OpsSharingPort {
    async fn publish_session_share(
        &self,
        req: &SessionSharePublishRequest,
    ) -> PortResult<SessionShareRecord> {
        self.published_shares
            .lock()
            .expect("shares lock")
            .push(req.clone());
        Ok(SessionShareRecord {
            share_id: "share-s5-1".to_string(),
            share_url: "https://lody.ai/share/share-s5-1".to_string(),
            created_at_epoch_ms: 1_760_000_000_000,
        })
    }

    async fn revoke_session_share(
        &self,
        _workspace_id: &WorkspaceId,
        _share_id: &str,
    ) -> PortResult<()> {
        Ok(())
    }
}

struct OpsControlBackend {
    profile: ServerProfile,
    auth: OpsBackendAuth,
    streams: OpsBackendStreams,
    sharing: OpsSharingPort,
}

impl OpsControlBackend {
    fn new(profile: ServerProfile) -> Self {
        Self {
            profile,
            auth: OpsBackendAuth,
            streams: OpsBackendStreams,
            sharing: OpsSharingPort::new(),
        }
    }
}

impl LodyControlBackend for OpsControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }

    fn session_sharing(&self) -> Option<&dyn SessionSharingPort> {
        Some(&self.sharing)
    }
}

struct MockRemoteRpc {
    calls: Mutex<Vec<(String, Value)>>,
    enabled: bool,
}

#[async_trait]
impl RemoteMachineRpcPort for MockRemoteRpc {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        payload: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        if !self.enabled {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "upstream_unavailable: machine offline",
            ));
        }
        self.calls
            .lock()
            .expect("calls")
            .push((method.to_string(), payload.clone()));

        let resp = match method {
            "session/dir/list" | "file/list-dir" | "local-project/list-dir" => json!({
                "status": "ok",
                "entries": [
                    { "name": "src", "type": "directory", "sizeBytes": 0 },
                    { "name": "Cargo.toml", "type": "file", "sizeBytes": 420 }
                ],
                "truncated": false
            }),
            "local-project/control" if payload["request"]["type"] == "local-project/list-dir" => {
                json!({
                    "status": "ok",
                    "entries": [
                        { "name": "src", "type": "directory", "sizeBytes": 0 },
                        { "name": "Cargo.toml", "type": "file", "sizeBytes": 420 }
                    ],
                    "truncated": false
                })
            }
            "file/preview" => json!({
                "status": "ok",
                "kind": "text",
                "sizeBytes": 12,
                "content": { "encoding": "plain", "text": "fn main() {}" },
            }),
            "file/download-chunk" => json!({
                "status": "ok",
                "path": payload["path"],
                "revision": "rev-1",
                "sizeBytes": 10,
                "offset": 0,
                "data": "Y2h1bmstZGF0YQ==",
            }),
            "code-collab/open-current-diff" => json!({
                "status": "ok",
                "path": "src/main.rs",
                "oldSnapshot": { "kind": "text", "text": { "encoding": "plain", "text": "a" } },
                "newSnapshot": { "kind": "text", "text": { "encoding": "plain", "text": "b" } },
                "add": 1,
                "del": 1,
            }),
            "code-collab/open-all-changes-diff" => json!({
                "status": "ok",
                "base": "HEAD",
                "entries": [{
                    "path": "src/main.rs",
                    "status": "ok",
                    "oldSnapshot": { "kind": "text", "text": { "encoding": "plain", "text": "a" } },
                    "newSnapshot": { "kind": "text", "text": { "encoding": "plain", "text": "b" } },
                    "add": 1,
                    "del": 1,
                }]
            }),
            "code-collab/open-turn-diff" => json!({
                "status": "ok",
                "path": "src/main.rs",
                "oldSnapshot": { "kind": "text", "text": { "encoding": "plain", "text": "x" } },
                "newSnapshot": { "kind": "text", "text": { "encoding": "plain", "text": "y" } },
                "add": 1,
                "del": 1,
            }),
            _ => json!({ "status": "ok", "items": [] }),
        };
        Ok(RemoteFeatureRpcReply {
            responder_device_id: "dev-m-1".to_string(),
            result: resp,
        })
    }
}

struct OpsHostBridge {
    remote: Option<Arc<MockRemoteRpc>>,
}

#[async_trait]
impl ClientHostBridge for OpsHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("ops-tok".to_string()))
    }

    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        self.remote
            .as_ref()
            .map(|r| r.as_ref() as &dyn RemoteMachineRpcPort)
    }
}

#[tokio::test]
async fn s5_collab_discovery_settings_schedules_and_code_collab_rpcs() {
    let dir = fresh_disk_dir("ops-s5");
    let engine = RepoEngine::open_dir_with(dir.join("repo"), OpenDirOptions::default())
        .expect("open repo engine");
    let rc = engine.connect_in_process(ClientOptions::default());
    let rc_seed = Arc::clone(&rc);

    let profile = ServerProfile {
        server_id: ServerId::new("srv-ops").expect("srv"),
        server_origin: "https://ops.example.test".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-ops".to_string(),
            control_api_url: "https://ops.example.test".to_string(),
            auth_issuer_url: "https://ops.example.test".to_string(),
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
    let backend = Arc::new(OpsControlBackend::new(profile.clone()));
    let remote_rpc = Arc::new(MockRemoteRpc {
        calls: Mutex::new(Vec::new()),
        enabled: true,
    });
    let host_bridge = Arc::new(OpsHostBridge {
        remote: Some(Arc::clone(&remote_rpc)),
    });
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let store = Arc::new(MemE2eeStore::new());

    let runtime = LodyClientRuntime::with_e2ee_runtime(
        rc,
        backend,
        host_bridge,
        store,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");

    let ws = WorkspaceId("ws-ops-1".to_string());
    runtime
        .e2ee_engine()
        .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");

    // Seed machine + session + role into repo for discovery, settings, and file collab tests.
    let ns = rc_seed.namespace(&ws.0, NamespaceConfig::default());
    ns.meta()
        .batch(
            vec![
                flock_put_val(&["e", "session-s1"], &Value::Bool(true)),
                set_doc_meta_field("session-s1", "title", wire_val(&json!("Parent S5 Session"))),
                set_doc_meta_field("session-s1", "machineId", wire_val(&json!("m-ops-1"))),
                set_doc_meta_field("session-s1", "userId", wire_val(&json!("user-1"))),
                set_doc_meta_field(
                    "session-s1",
                    "project",
                    wire_val(&json!({ "kind": "local", "localProjectId": "proj-1" })),
                ),
                flock_put_val(&["e", "machine-m-ops-1"], &Value::Bool(true)),
                set_doc_meta_field("machine-m-ops-1", "name", wire_val(&json!("MacBook Pro"))),
            ],
            None,
        )
        .await
        .expect("seed meta");

    // Seed localProject rootPath + acpCapability availableCommands in machine flock + online presence for m-ops-1
    ns.flock("ws-ops-1:mf:m-ops-1")
        .batch(
            vec![
                flock_put_val(
                    &["localProject", "proj-1"],
                    &json!({ "rootPath": "/Users/dev/project" }),
                ),
                flock_put_val(
                    &["acpCapability", "cfg-1"],
                    &json!({
                        "cliType": "builtin",
                        "agentType": "claude",
                        "fetchedAt": 1000.0,
                        "availableCommands": [
                            { "name": "plan", "description": "Create plan" }
                        ]
                    }),
                ),
            ],
            None,
        )
        .await
        .expect("seed machine flock");
    ns.ephemeral(RoomKey::meta(), "presence")
        .set(
            "machine:m-ops-1",
            Some(
                wire_val(&json!({
                    "kind": "machine",
                    "machineId": "m-ops-1",
                    "instanceId": "inst-m-ops-1",
                    "updatedAt": 1_760_000_000_000.0,
                }))
                .0,
            ),
            EphemeralSetOpts {
                connection_bound: false,
                ttl_ms: 90_000,
            },
        )
        .await
        .expect("seed machine presence");

    // Seed one history message in session doc for conversationMarkdown & conversationShareMessages
    let sdoc = ns.doc("session-s1", None);
    let patch: WirePatch = serde_json::from_value(json!([
        { "op": "set", "path": ["history"], "value": [
            { "id": "u1", "role": "user", "text": "Hello S5", "ts": 1000.0 },
            { "id": "a1", "role": "assistant", "text": "Done.", "finished": true, "ts": 2000.0 }
        ]}
    ]))
    .expect("patch");
    sdoc.apply_patch(patch.0, None)
        .await
        .expect("apply history patch");

    // 1. Collab & Discovery RPCs
    let parents = runtime
        .runtime_call(
            Some(&ws),
            "parentConversationCandidates",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1" }),
        )
        .await
        .expect("parentConversationCandidates");
    assert!(parents["ids"].is_array());

    let mentions = runtime
        .runtime_call(
            Some(&ws),
            "mentionCatalog",
            json!({ "workspaceId": "ws-ops-1", "category": "session", "userId": "user-1" }),
        )
        .await
        .expect("mentionCatalog");
    assert!(mentions["items"].is_array());

    let sc_created = runtime
        .runtime_call(
            Some(&ws),
            "promptShortcuts",
            json!({
                "action": "save",
                "workspaceId": "ws-ops-1",
                "userId": "user-1",
                "bodyDocId": "sc-1",
                "value": {
                    "v": 1,
                    "id": "sc-1",
                    "workspaceId": "ws-ops-1",
                    "ownerUserId": "user-1",
                    "name": "Review Diff",
                    "slug": "review-diff",
                    "scope": {},
                    "revision": "1",
                    "createdAt": 1000,
                    "updatedAt": 1000,
                    "prompt": "Review carefully.",
                    "mentions": [],
                }
            }),
        )
        .await
        .expect("promptShortcuts save");
    assert_eq!(sc_created["action"], "save");

    let sc_list = runtime
        .runtime_call(
            Some(&ws),
            "promptShortcuts",
            json!({ "action": "list", "workspaceId": "ws-ops-1", "userId": "user-1" }),
        )
        .await
        .expect("promptShortcuts list");
    assert_eq!(sc_list["action"], "list");
    assert!(!sc_list["entries"].as_array().expect("entries").is_empty());

    // mentionCatalog(cmd): shortcut uses `/shortcut:{slug}` prefix and merges machine `availableCommands`.
    let cmd_mentions_machine = runtime
        .runtime_call(
            Some(&ws),
            "mentionCatalog",
            json!({
                "workspaceId": "ws-ops-1",
                "category": "cmd",
                "userId": "user-1",
                "machineId": "m-ops-1",
                "agentConfigId": "cfg-1",
            }),
        )
        .await
        .expect("mentionCatalog cmd with machine commands");
    let machine_cmds = cmd_mentions_machine["items"]
        .as_array()
        .expect("cmd items array");
    assert!(
        machine_cmds
            .iter()
            .any(|it| it["insertText"] == "/shortcut:review-diff"),
        "prompt shortcut must use /shortcut:{{slug}} insertText: {machine_cmds:?}"
    );
    assert!(
        machine_cmds.iter().any(|it| it["insertText"] == "/plan"),
        "machine acpCapability availableCommands must be merged: {machine_cmds:?}"
    );

    // When session doc reports `acpRuntimeConfig.availableCommands`, session commands override machine preview.
    let cmd_patch: WirePatch = serde_json::from_value(json!([
        {
            "op": "set",
            "path": ["acpRuntimeConfig"],
            "value": {
                "availableCommands": [
                    { "name": "/review", "description": "Review code" }
                ]
            }
        }
    ]))
    .expect("acpRuntimeConfig patch");
    sdoc.apply_patch(cmd_patch.0, None)
        .await
        .expect("apply acpRuntimeConfig patch");
    let cmd_mentions_session = runtime
        .runtime_call(
            Some(&ws),
            "mentionCatalog",
            json!({
                "workspaceId": "ws-ops-1",
                "category": "cmd",
                "userId": "user-1",
                "sessionId": "s1",
                "machineId": "m-ops-1",
                "agentConfigId": "cfg-1",
            }),
        )
        .await
        .expect("mentionCatalog cmd with session commands");
    let session_cmds = cmd_mentions_session["items"]
        .as_array()
        .expect("session cmd items array");
    assert!(
        session_cmds
            .iter()
            .any(|it| it["insertText"] == "/shortcut:review-diff")
            && session_cmds.iter().any(|it| it["insertText"] == "/review")
            && !session_cmds.iter().any(|it| it["insertText"] == "/plan"),
        "session acpRuntimeConfig.availableCommands must merge with /shortcut: and override machine preview: {session_cmds:?}"
    );

    let md = runtime
        .runtime_call(
            Some(&ws),
            "conversationMarkdown",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "participants": {},
                "incompleteNotice": "partial",
            }),
        )
        .await
        .expect("conversationMarkdown");
    assert_eq!(md["state"], "ready");

    let share_msgs = runtime
        .runtime_call(
            Some(&ws),
            "conversationShareMessages",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1" }),
        )
        .await
        .expect("conversationShareMessages");
    assert!(share_msgs["messages"].is_array());

    let sharing = runtime
        .runtime_call(
            Some(&ws),
            "sessionSharing",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "editorId": "user-1",
                "action": "publish",
            }),
        )
        .await
        .expect("sessionSharing publish");
    assert_eq!(sharing["outcome"], "state");

    let ws_path = runtime
        .runtime_call(
            Some(&ws),
            "sessionWorkspacePath",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1" }),
        )
        .await
        .expect("sessionWorkspacePath");
    assert_eq!(ws_path["path"], "/Users/dev/project");

    let unlink = runtime
        .runtime_call(
            Some(&ws),
            "unlinkPullRequest",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "url": "https://github.com/org/repo/pull/1",
            }),
        )
        .await
        .expect("unlinkPullRequest");
    assert!(unlink.is_object());

    // 2. Settings & Schedules RPCs
    let sched_err = runtime
        .runtime_call(
            Some(&ws),
            "scheduleCommand",
            json!({
                "workspaceId": "ws-ops-1",
                "scheduleId": "sch-1",
                "requestId": "req-sch-1",
                "action": "create",
                "draft": {
                    "title": "Nightly Build Check",
                    "machineId": "m-ops-1",
                    "prompt": "cargo check"
                }
            }),
        )
        .await
        .expect_err("scheduleCommand must fail closed without daemon-owned definition");
    assert_eq!(sched_err.kind, PortErrorKind::CapabilityUnavailable);
    assert_eq!(sched_err.message, "unsupported_method: scheduleCommand");

    // Seed daemon-owned schedule registry row & schedule doc for read projections (`schedules` / `scheduleDetail`).
    ns.flock("ws-ops-1:sr")
        .batch(
            vec![flock_put_val(
                &["schedule", "sch-1"],
                &json!({
                    "scheduleId": "sch-1",
                    "title": "Nightly Build Check",
                    "ownerId": "user-1",
                    "machineId": "m-ops-1",
                    "enabled": true,
                    "trigger": { "kind": "manual" },
                    "destination": { "kind": "new_session" },
                    "activationId": "act-1",
                    "definitionFingerprint": "fp-1",
                    "createdAt": 1_760_000_000_000.0,
                    "updatedAt": 1_760_000_000_000.0,
                }),
            )],
            None,
        )
        .await
        .expect("seed schedule registry row");
    let sched_doc = ns.doc("schedule-sch-1", None);
    let sched_patch: WirePatch = serde_json::from_value(json!([
        { "op": "set", "path": ["prompt"], "value": "cargo check" }
    ]))
    .expect("schedule patch");
    sched_doc
        .apply_patch(sched_patch.0, None)
        .await
        .expect("seed schedule doc");

    let schedules = runtime
        .runtime_call(Some(&ws), "schedules", json!({ "workspaceId": "ws-ops-1" }))
        .await
        .expect("schedules");
    assert_eq!(schedules["items"].as_array().expect("items").len(), 1);

    let sched_detail = runtime
        .runtime_call(
            Some(&ws),
            "scheduleDetail",
            json!({ "workspaceId": "ws-ops-1", "scheduleId": "sch-1" }),
        )
        .await
        .expect("scheduleDetail");
    assert_eq!(sched_detail["item"]["title"], "Nightly Build Check");
    assert_eq!(sched_detail["prompt"], "cargo check");

    let mach_settings = runtime
        .runtime_call(
            Some(&ws),
            "machineSettings",
            json!({ "workspaceId": "ws-ops-1", "userId": "user-1", "action": "list" }),
        )
        .await
        .expect("machineSettings list");
    assert!(
        !mach_settings["machines"]
            .as_array()
            .expect("machines")
            .is_empty()
    );

    let proj_saved = runtime
        .runtime_call(
            Some(&ws),
            "projectSettings",
            json!({
                "workspaceId": "ws-ops-1",
                "userId": "user-1",
                "action": "setWorktree",
                "machineId": "m-ops-1",
                "localProjectId": "proj-1",
                "phase": "setup",
                "config": { "command": "pnpm test" }
            }),
        )
        .await
        .expect("projectSettings");
    assert_eq!(proj_saved["outcome"], "worktreeSaved");

    let rem_settings = runtime
        .runtime_call(
            Some(&ws),
            "remoteSettings",
            json!({ "workspaceId": "ws-ops-1", "userId": "user-1", "kind": "machine" }),
        )
        .await
        .expect("remoteSettings read");
    assert!(rem_settings["settings"].is_array());

    let snooze = runtime
        .runtime_call(Some(&ws), "snoozePresets", json!({}))
        .await
        .expect("snoozePresets");
    assert!(!snooze["presets"].as_array().expect("presets").is_empty());

    let sv = runtime
        .runtime_call(
            Some(&ws),
            "statusViewCommand",
            json!({
                "workspaceId": "ws-ops-1",
                "command": { "type": "setPinned", "sessionId": "s1", "pinned": true }
            }),
        )
        .await
        .expect("statusViewCommand");
    assert!(sv["writes"].as_u64().unwrap_or(0) >= 1);

    // 3. Code Collab RPCs (path traversal rejection + real RPC responses + offline fail-closed)
    let traversal = runtime
        .runtime_call(
            Some(&ws),
            "readFile",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "path": "../../etc/passwd"
            }),
        )
        .await
        .expect_err("path traversal MUST be rejected");
    assert_eq!(traversal.kind, PortErrorKind::InvalidInput);

    let dir_res = runtime
        .runtime_call(
            Some(&ws),
            "listDir",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "relativePath": "",
                "userId": "user-1",
            }),
        )
        .await
        .expect("listDir");
    assert!(!dir_res["entries"].as_array().expect("entries").is_empty());

    let file_res = runtime
        .runtime_call(
            Some(&ws),
            "readFile",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1", "path": "src/main.rs" }),
        )
        .await
        .expect("readFile");
    assert_eq!(file_res["status"], "ok");
    assert_eq!(file_res["text"], "fn main() {}");

    let chunk_res = runtime
        .runtime_call(
            Some(&ws),
            "readFileChunk",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "path": "src/main.rs",
                "offset": 0,
            }),
        )
        .await
        .expect("readFileChunk");
    assert_eq!(chunk_res["status"], "ok");

    let diff_res = runtime
        .runtime_call(
            Some(&ws),
            "fileDiff",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1", "path": "src/main.rs" }),
        )
        .await
        .expect("fileDiff");
    assert_eq!(diff_res["status"], "ok");

    let changes_res = runtime
        .runtime_call(
            Some(&ws),
            "workspaceChanges",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1" }),
        )
        .await
        .expect("workspaceChanges");
    assert_eq!(changes_res["status"], "ok");

    let turn_diff = runtime
        .runtime_call(
            Some(&ws),
            "turnDiff",
            json!({
                "workspaceId": "ws-ops-1",
                "sessionId": "s1",
                "entryId": "turn-1",
                "path": "src/main.rs",
            }),
        )
        .await
        .expect("turnDiff");
    assert_eq!(turn_diff["status"], "ok");

    // 4. Honest `supported_methods()` verification against all 45 S5 methods
    let all_methods: BTreeSet<String> = supported_methods().into_iter().collect();
    for m in s5_supported_methods() {
        assert!(all_methods.contains(&m), "missing S5 method {m}");
        assert!(is_s5_supported_method(&m));
    }
    assert!(!all_methods.contains("androidEmulatorControl"));
    assert!(!all_methods.contains("iosSimulatorControl"));

    runtime.stop().await.expect("stop ops runtime");

    // 5. Explicit `upstream_unavailable` when remote machine RPC transport is absent!
    let rc2 = engine.connect_in_process(ClientOptions::default());
    let runtime_no_rpc = LodyClientRuntime::with_e2ee_runtime(
        rc2,
        Arc::new(OpsControlBackend::new(profile.clone())),
        Arc::new(OpsHostBridge { remote: None }),
        Arc::new(MemE2eeStore::new()),
        clock as Arc<dyn ClockPort>,
    );
    runtime_no_rpc
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: fresh_disk_dir("ops-no-rpc"),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime_no_rpc");
    runtime_no_rpc
        .e2ee_engine()
        .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext 2");
    let no_rpc_err = runtime_no_rpc
        .runtime_call(
            Some(&ws),
            "readFile",
            json!({ "workspaceId": "ws-ops-1", "sessionId": "s1", "path": "src/main.rs" }),
        )
        .await
        .expect_err("missing remote RPC must fail with upstream_unavailable");
    assert_eq!(no_rpc_err.kind, PortErrorKind::Unavailable);
    assert!(
        no_rpc_err.message.contains("upstream_unavailable")
            || no_rpc_err.message.contains("unavailable"),
        "unexpected error message: {}",
        no_rpc_err.message
    );
    runtime_no_rpc.stop().await.expect("stop no rpc");
    drop(std::fs::remove_dir_all(&dir));
}

#[test]
fn e2ee_encrypted_workspace_today_persists_across_cold_restart_without_writer_not_bound() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio");
    let (addr, _srv, srv_handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    let data_dir = fresh_disk_dir("e2ee-today-persist");
    let user = "owner-today-e2ee";
    let date = "2026-12-16";

    let ws_id = {
        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-e2ee-today".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-e2ee-today".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            streams_sync_url: None,
            user_id: Some(user.to_string()),
        })
        .expect("open e2ee today client 1");
        client
            .start_v2(
                Box::new(StaticAuthBridge("tok-e2ee-today".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(RecordingEventsV2::default()),
            )
            .expect("start e2ee today 1");

        let created: Value = serde_json::from_str(
            &client
                .runtime_call(
                    "e2eeCreateWorkspace".to_string(),
                    json!({
                        "name": "Encrypted Today Vault",
                        "recoveryPassword": "Today-Strong-Password-1!",
                    })
                    .to_string(),
                )
                .expect("e2eeCreateWorkspace"),
        )
        .expect("parse created");
        let ws_id = created["workspaceId"].as_str().expect("ws_id").to_string();

        let _opened = client
            .today_open_page(ws_id.clone(), user.to_string(), date.to_string(), None)
            .expect("today_open_page on unlocked E2EE workspace");

        let inserted = client
            .today_command(
                ws_id.clone(),
                user.to_string(),
                date.to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("Encrypted Today Persistence Check".to_string()),
                    parent_id: None,
                },
            )
            .expect("today_command write on encrypted workspace must NOT fail with WriterNotBound");
        assert!(inserted.changed);
        assert!(
            inserted
                .page
                .visible
                .iter()
                .any(|row| row.text == "Encrypted Today Persistence Check")
        );

        let dates_1 = client
            .today_list_dates(ws_id.clone(), user.to_string())
            .expect("today_list_dates in encrypted workspace");
        assert!(dates_1.dates.iter().any(|d| d == date));

        client.stop().expect("stop e2ee today 1");
        ws_id
    };

    // Cold restart client on SAME data_dir, unlock E2EE workspace, and read back persisted Today entry.
    {
        let client2 = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-e2ee-today".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-e2ee-today".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin,
            streams_sync_url: None,
            user_id: Some(user.to_string()),
        })
        .expect("open e2ee today client 2");
        client2
            .start_v2(
                Box::new(StaticAuthBridge("tok-e2ee-today".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(RecordingEventsV2::default()),
            )
            .expect("start e2ee today 2");

        client2
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "e2ee",
                        "workspace_id": ws_id,
                        "action": "unlock",
                        "payload": {}
                    }
                })
                .to_string(),
            )
            .expect("unlock E2EE workspace after cold restart");

        let dates_2 = client2
            .today_list_dates(ws_id.clone(), user.to_string())
            .expect("today_list_dates after cold restart");
        assert!(
            dates_2.dates.iter().any(|d| d == date),
            "persisted Today date missing from encrypted :meta Flock after cold restart: {:?}",
            dates_2.dates
        );

        let reopened = client2
            .today_open_page(ws_id, user.to_string(), date.to_string(), None)
            .expect("reopen encrypted Today page without cache");
        assert!(
            reopened
                .visible
                .iter()
                .any(|row| row.text == "Encrypted Today Persistence Check"),
            "encrypted Today entry must persist across cold restart: {:?}",
            reopened.visible
        );

        client2.stop().expect("stop e2ee today 2");
    }

    srv_handle.abort();
    drop(std::fs::remove_dir_all(&data_dir));
}

#[test]
fn workspace_read_only_allows_e2ee_unlock_and_sync_while_blocking_writes() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio");
    let (addr, srv, srv_handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    srv.state.lock().expect("state").streams_gateway_url = Some(format!("{origin}/streams"));
    let data_dir = fresh_disk_dir("e2ee-viewer-ro");
    let user = "viewer-user-1";

    // Boot 1 (owner): create encrypted workspace so local device custody exists on disk.
    let ws_id = {
        let owner = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-ro-test".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-ro".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            streams_sync_url: Some(format!("{origin}/streams")),
            user_id: Some(user.to_string()),
        })
        .expect("open owner");
        owner
            .start_v2(
                Box::new(StaticAuthBridge("tok-ro".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(RecordingEventsV2::default()),
            )
            .expect("start owner");
        let created: Value = serde_json::from_str(
            &owner
                .runtime_call(
                    "e2eeCreateWorkspace".to_string(),
                    json!({ "name": "Viewer Vault", "recoveryPassword": "Viewer-Password-1!" })
                        .to_string(),
                )
                .expect("create workspace"),
        )
        .expect("parse");
        let ws = created["workspaceId"].as_str().expect("ws").to_string();
        owner.stop().expect("stop owner");
        ws
    };

    // Boot 2 (viewer / guest): set_workspace_read_only(true) with read_only_offline: false!
    // Must allow E2EE unlock, contentStreamsToken / attachment token, and read RPCs,
    // while rejecting workspace writes with Forbidden("workspace_read_only").
    {
        let viewer = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-ro-test".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-ro".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            streams_sync_url: Some(format!("{origin}/streams")),
            user_id: Some(user.to_string()),
        })
        .expect("open viewer");
        viewer
            .set_workspace_read_only(true)
            .expect("set workspace_read_only");
        assert!(viewer.workspace_read_only());

        viewer
            .start_v2(
                Box::new(StaticAuthBridge("tok-ro".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(RecordingEventsV2::default()),
            )
            .expect("start viewer");

        viewer
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "e2ee",
                        "workspace_id": ws_id,
                        "action": "unlock",
                        "payload": {}
                    }
                })
                .to_string(),
            )
            .expect("viewer MUST be able to unlock E2EE workspace");

        viewer
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "workspace",
                        "workspace_id": ws_id,
                        "action": "set_active",
                        "payload": {}
                    }
                })
                .to_string(),
            )
            .expect("viewer set_active must mint content_grant and attach remote");

        let att = viewer
            .e2ee_attachment_token(ws_id.clone())
            .expect("viewer can mint attachment token for downloads");
        assert_eq!(att, "att-tok-s5-1");

        let _opened = viewer
            .today_open_page(
                ws_id.clone(),
                user.to_string(),
                "2026-12-16".to_string(),
                None,
            )
            .expect("viewer can open Today read-only");

        let today_write_err = viewer
            .today_command(
                ws_id.clone(),
                user.to_string(),
                "2026-12-16".to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("Should be blocked".to_string()),
                    parent_id: None,
                },
            )
            .expect_err("viewer Today write must be rejected");
        assert!(
            matches!(today_write_err, MobileClientError::Failed { ref code, .. } if code == "forbidden"),
            "expected forbidden for viewer today_command, got {today_write_err:?}"
        );

        let create_err = viewer
            .runtime_call(
                "createSession".to_string(),
                json!({ "workspaceId": ws_id, "title": "Blocked" }).to_string(),
            )
            .expect_err("viewer createSession must be rejected");
        assert!(
            matches!(create_err, MobileClientError::Failed { ref code, .. } if code == "forbidden"),
            "expected forbidden for viewer createSession, got {create_err:?}"
        );

        viewer.stop().expect("stop viewer");
    }

    srv_handle.abort();
    drop(std::fs::remove_dir_all(&data_dir));
}

#[test]
fn offline_cold_start_unlocked_e2ee_workspace_opens_local_and_recovers_remote_on_reconnect() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio");
    let (addr, srv, srv_handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    srv.state.lock().expect("state").streams_gateway_url = Some(format!("{origin}/streams"));
    let data_dir = fresh_disk_dir("e2ee-offline-r18");
    let user = "offline-user-1";
    let date = "2026-12-16";

    // Boot 1 (online): create encrypted workspace + seed Today entry.
    let ws_id = {
        let client1 = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-r18".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-r18".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            streams_sync_url: Some(format!("{origin}/streams")),
            user_id: Some(user.to_string()),
        })
        .expect("open r18 1");
        client1
            .start_v2(
                Box::new(StaticAuthBridge("tok-r18".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(RecordingEventsV2::default()),
            )
            .expect("start r18 1");
        let created: Value = serde_json::from_str(
            &client1
                .runtime_call(
                    "e2eeCreateWorkspace".to_string(),
                    json!({ "name": "Offline E2EE", "recoveryPassword": "Offline-Password-1!" })
                        .to_string(),
                )
                .expect("create ws"),
        )
        .expect("parse");
        let ws = created["workspaceId"].as_str().expect("ws").to_string();
        client1
            .today_open_page(ws.clone(), user.to_string(), date.to_string(), None)
            .expect("open today 1");
        client1
            .today_command(
                ws.clone(),
                user.to_string(),
                date.to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("Offline readable local note".to_string()),
                    parent_id: None,
                },
            )
            .expect("insert today 1");
        client1.stop().expect("stop 1");
        ws
    };

    // Boot 2 (offline cold start): contentStreamsToken fails with 503 Unavailable,
    // yet locally unlocked E2EE workspace MUST still open via set_active, serve local catalog/Today,
    // and recover remote grant once network returns!
    {
        srv.state.lock().expect("state").fail_content_streams_token = true;
        let client2 = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "srv-r18".to_string(),
            base_data_dir: data_dir.to_string_lossy().to_string(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-r18".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin,
            streams_sync_url: Some("http://127.0.0.1:9/streams".to_string()),
            user_id: Some(user.to_string()),
        })
        .expect("open r18 2");
        client2
            .start_v2(
                Box::new(StaticAuthBridge("tok-r18".to_string())),
                Some(Box::new(MemoryKekBridge)),
                None,
                Box::new(RecordingEventsV2::default()),
            )
            .expect("start r18 2");

        client2
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "e2ee",
                        "workspace_id": ws_id,
                        "action": "unlock",
                        "payload": {}
                    }
                })
                .to_string(),
            )
            .expect("unlock locally while contentStreamsToken is unavailable");

        // R18: set_active MUST NOT fail when content_grant hits transient network unavailability.
        client2
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "workspace",
                        "workspace_id": ws_id,
                        "action": "set_active",
                        "payload": {}
                    }
                })
                .to_string(),
            )
            .expect("set_active succeeds offline with remote_ready=false");

        let cat_res = client2
            .runtime_call(
                "requestCatalog".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("local catalog stays readable when remote_ready=false");
        assert_eq!(cat_res, "{}");

        let today_page = client2
            .today_open_page(ws_id.clone(), user.to_string(), date.to_string(), None)
            .expect("local Today page stays readable offline");
        assert!(
            today_page
                .visible
                .iter()
                .any(|row| row.text == "Offline readable local note")
        );

        // Network recovers: next requestCatalog promotes degraded remote and fetches content_grant!
        let grant_calls_before = srv
            .state
            .lock()
            .expect("state")
            .called_paths
            .iter()
            .filter(|p| p.as_str() == "e2eeContent:contentStreamsToken")
            .count();
        srv.state.lock().expect("state").fail_content_streams_token = false;
        client2
            .runtime_call(
                "requestCatalog".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("requestCatalog promotes remote after network recovery");
        let grant_calls_after = srv
            .state
            .lock()
            .expect("state")
            .called_paths
            .iter()
            .filter(|p| p.as_str() == "e2eeContent:contentStreamsToken")
            .count();
        assert!(
            grant_calls_after > grant_calls_before,
            "reconnect/refresh must re-fetch contentStreamsToken once network recovers"
        );

        client2.stop().expect("stop 2");
    }

    srv_handle.abort();
    drop(std::fs::remove_dir_all(&data_dir));
}
