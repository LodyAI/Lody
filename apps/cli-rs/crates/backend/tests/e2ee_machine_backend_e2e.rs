#![expect(clippy::disallowed_methods, reason = "test helper task")]
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_backend::cloud_config::{CloudCredentials, CloudSessionConfig};
use lody_backend::{
    E2eeDeviceAccessArgs, E2eeMachineBackend, E2eeMachineBackendConfig, E2eeMountEffect,
    E2eeMountEvent, E2eeWorkspaceEntitlementReply, E2eeWorkspaceMountState,
    MachineSharingCommitReply, MachineSharingCommitRequest, MachineSharingReadResult, SecretString,
    ServerProfile, discover_cloud_catalog_with_e2ee_blocking, transition_e2ee_mount,
};
use lody_core::e2ee::encrypted_attachment::{
    AttachmentContext, ENCRYPTED_ATTACHMENT_CHUNK_BYTES, ENCRYPTED_ATTACHMENT_TAG_BYTES,
    EncryptedAttachmentKind,
};
use lody_core::e2ee::machine_pairing::{
    E2eeMachineBootstrapReply, E2eeMachinePairingClaimRequest, KeyBundle,
    LocalE2eePrepareResponseV2, MachineKeyProtection, RemoteMachineCommandV2, RemoteMachineOfferV2,
    RemoteMachinePairingState, UnsignedRemoteMachineOfferV2,
};
use lody_core::e2ee::machine_sharing::{
    MACHINE_SHARING_V4_VERSION, MachineSharingHeadStatus, MachineSharingReadHeadReply,
    MachineSharingScope,
};
use lody_core::e2ee::retained_binding::{RetainedBinding, write_retained_binding};
use lody_ports::{BackendNetworkPolicy, ErrorCode, MachineId, WorkspaceId};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::pq_sig::{P384_PK_LEN, SignatureSeed};
use loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::io::Cursor;
use std::sync::Arc;
use tokio::net::TcpListener;

#[derive(Default)]
struct FaultEntry {
    status: u16,
    retry_after: Option<String>,
    body: Value,
}

#[derive(Default)]
struct MockE2eeCloudState {
    expected_auth_token: String,
    expected_cli_token: String,
    expected_credential: String,
    workspace_id: String,
    user_id: String,
    genesis_hash: String,
    pairing_sessions: BTreeMap<String, Value>,
    reject_include_bootstrap: bool,
    reject_include_version: bool,
    sharing_versions: BTreeMap<String, Vec<Value>>,
    attachments: BTreeMap<String, Vec<u8>>,
    fault_queue: VecDeque<(String, FaultEntry)>,
    recorded_calls: Vec<(String, String, Value)>,
    catalog_workspaces: Vec<Value>,
    content_streams_token_override: Option<Value>,
}

fn convex_ok(value: Value) -> (StatusCode, Json<Value>) {
    (
        StatusCode::OK,
        Json(json!({ "status": "success", "value": value })),
    )
}

fn convex_err(status: StatusCode, code: &str, msg: &str) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(json!({
            "status": "error",
            "errorMessage": msg,
            "errorData": { "code": code },
        })),
    )
}

fn check_fault(
    guard: &mut MockE2eeCloudState,
    key_match: &str,
) -> Option<Response<axum::body::Body>> {
    if let Some(pos) = guard
        .fault_queue
        .iter()
        .position(|(pat, _)| key_match.contains(pat))
    {
        let (_, fault) = guard.fault_queue.remove(pos).unwrap();
        let mut builder = Response::builder()
            .status(fault.status)
            .header("content-type", "application/json");
        if let Some(ra) = fault.retry_after {
            builder = builder.header("retry-after", ra);
        }
        return Some(
            builder
                .body(axum::body::Body::from(fault.body.to_string()))
                .unwrap(),
        );
    }
    None
}

async fn handle_convex_rpc(
    State(st): State<Arc<Mutex<MockE2eeCloudState>>>,
    AxumPath(kind): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response<axum::body::Body> {
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or(Value::Null);

    let mut guard = st.lock();
    guard
        .recorded_calls
        .push((kind.clone(), path.clone(), args.clone()));
    if let Some(resp) = check_fault(&mut guard, &path) {
        return resp;
    }

    let check_access = |args: &Value| -> bool {
        let ws_ok = args.get("workspaceId").and_then(Value::as_str) == Some(&guard.workspace_id);
        let cred_ok =
            args.get("credential").and_then(Value::as_str) == Some(&guard.expected_credential);
        let cli_ok = args
            .get("cliToken")
            .and_then(Value::as_str)
            .is_none_or(|t| t == guard.expected_cli_token);
        ws_ok && cred_ok && cli_ok
    };

    let (status, json_body) = match (kind.as_str(), path.as_str()) {
        ("query", "e2eePrivateKeys:read") => {
            let v: Value = serde_json::from_str(include_str!(
                "../../../../../packages/e2ee-core/test/private-session-vector.json"
            ))
            .unwrap();
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else if args["membershipId"] != v["scope"]["member"] {
                convex_ok(Value::Null)
            } else {
                convex_ok(
                    json!({"version":v["scope"]["version"],"delivery":{"sender":v["sender"],"frameHex":v["envelope"]}}),
                )
            }
        }
        ("query", "deviceAuth:listMyWorkspacesForCliToken") => {
            if args.get("token").and_then(Value::as_str) != Some(&guard.expected_cli_token) {
                convex_ok(json!({ "valid": false, "userId": null, "workspaces": [] }))
            } else {
                convex_ok(json!({
                    "valid": true,
                    "userId": guard.user_id,
                    "workspaces": guard.catalog_workspaces,
                }))
            }
        }
        ("mutation", "e2eeMachinePairing:begin") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let offer = args.get("offer").cloned().unwrap_or(Value::Null);
                let psid = offer
                    .get("pairingSessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let expires_at = offer
                    .get("expiresAt")
                    .and_then(Value::as_u64)
                    .unwrap_or(1_900_000_000_000);
                let state = json!({
                    "pairingSessionId": psid,
                    "status": "pending",
                    "expiresAt": expires_at,
                    "material": null,
                    "location": null,
                });
                guard.pairing_sessions.insert(psid, state.clone());
                convex_ok(state)
            }
        }
        ("query", "e2eeMachinePairing:inspect") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let psid = args
                    .get("pairingSessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                match guard.pairing_sessions.get(psid) {
                    Some(st) => convex_ok(st.clone()),
                    None => convex_err(
                        StatusCode::NOT_FOUND,
                        "e2ee_not_found",
                        "pairing unavailable",
                    ),
                }
            }
        }
        ("mutation", "e2eeMachinePairing:authorizeExisting") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let psid = args
                    .get("pairingSessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(st) = guard.pairing_sessions.get_mut(&psid) {
                    st["status"] = json!("admitted");
                    convex_ok(st.clone())
                } else {
                    convex_err(
                        StatusCode::NOT_FOUND,
                        "e2ee_not_found",
                        "pairing unavailable",
                    )
                }
            }
        }
        ("mutation", "e2eeMachinePairing:cancel") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let psid = args
                    .get("pairingSessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(st) = guard.pairing_sessions.get_mut(&psid) {
                    st["status"] = json!("cancelled");
                    st["noAdmissionReserved"] = json!(true);
                    convex_ok(st.clone())
                } else {
                    convex_err(
                        StatusCode::NOT_FOUND,
                        "e2ee_not_found",
                        "pairing unavailable",
                    )
                }
            }
        }
        ("mutation", "e2eeMachinePairing:complete") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else if guard.reject_include_bootstrap && args.get("includeBootstrap").is_some() {
                convex_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "ArgumentValidationError: extra field includeBootstrap",
                )
            } else {
                let psid = args
                    .get("pairingSessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let include_boot = args
                    .get("includeBootstrap")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let user_id = guard.user_id.clone();
                let ws_id = guard.workspace_id.clone();
                let genesis = guard.genesis_hash.clone();
                if let Some(st) = guard.pairing_sessions.get_mut(&psid) {
                    st["status"] = json!("ready");
                    let mut reply = st.clone();
                    if include_boot {
                        reply["bootstrap"] = json!({
                            "status": "authorized",
                            "userId": user_id,
                            "workspaces": [{
                                "id": ws_id,
                                "name": "E2EE WS",
                                "slug": "e2ee-ws",
                                "role": "owner",
                                "contentMode": "e2ee",
                                "genesisHash": genesis,
                            }],
                        });
                    }
                    convex_ok(reply)
                } else {
                    convex_err(
                        StatusCode::NOT_FOUND,
                        "e2ee_not_found",
                        "pairing unavailable",
                    )
                }
            }
        }
        ("query", "e2eeMachinePairing:bootstrap") => {
            if !check_access(&args) {
                convex_ok(json!({
                    "status": "unauthorized",
                    "reason": "e2ee_device_revoked",
                }))
            } else {
                convex_ok(json!({
                    "status": "authorized",
                    "userId": guard.user_id,
                    "workspaces": [{
                        "id": guard.workspace_id,
                        "name": "E2EE WS",
                        "slug": "e2ee-ws",
                        "role": "owner",
                        "contentMode": "e2ee",
                        "genesisHash": guard.genesis_hash,
                    }],
                }))
            }
        }
        ("query", "e2eeMachinePairing:workspaceEntitlement") => {
            if !check_access(&args) {
                convex_ok(json!({ "valid": false, "reason": "unauthorized" }))
            } else {
                convex_ok(json!({
                    "valid": true,
                    "effectivePlanTier": "plus",
                    "checkoutPending": false,
                }))
            }
        }
        ("query", "e2eeMachineSharing:listVersions") => {
            let auth_ok = headers.get("authorization").and_then(|v| v.to_str().ok())
                == Some(&format!("Bearer {}", guard.expected_auth_token));
            if !auth_ok {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "UNAUTHORIZED",
                    "missing bearer token",
                )
            } else {
                let list: Vec<Value> = guard
                    .sharing_versions
                    .values()
                    .filter_map(|versions| {
                        versions.last().map(|v| {
                            json!({
                                "machineId": v["machineId"],
                                "generation": v["generation"],
                                "revision": v["revision"],
                            })
                        })
                    })
                    .collect();
                convex_ok(json!(list))
            }
        }
        ("action", "e2eeMachineSharing:readHead") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else if guard.reject_include_version && args.get("includeVersion").is_some() {
                convex_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "ArgumentValidationError: extra field includeVersion",
                )
            } else {
                let key = format!(
                    "{}:{}",
                    args["machineId"].as_str().unwrap_or(""),
                    args["generation"].as_str().unwrap_or("")
                );
                let include_version = args
                    .get("includeVersion")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(versions) = guard.sharing_versions.get(&key)
                    && let Some(latest) = versions.last()
                {
                    let mut head = json!({
                        "workspaceId": latest["workspaceId"],
                        "genesisHash": latest["genesisHash"],
                        "machineId": latest["machineId"],
                        "ownerMembershipId": latest["ownerMembershipId"],
                        "generation": latest["generation"],
                        "status": "active",
                        "revision": latest["revision"],
                        "digest": latest["digest"],
                    });
                    if include_version {
                        head["version"] = latest.clone();
                    }
                    convex_ok(head)
                } else {
                    convex_ok(Value::Null)
                }
            }
        }
        ("action", "e2eeMachineSharing:readVersion") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let key = format!(
                    "{}:{}",
                    args["machineId"].as_str().unwrap_or(""),
                    args["generation"].as_str().unwrap_or("")
                );
                let rev = args.get("revision").and_then(Value::as_u64).unwrap_or(0);
                let found = guard
                    .sharing_versions
                    .get(&key)
                    .and_then(|v| v.iter().find(|item| item["revision"].as_u64() == Some(rev)))
                    .cloned()
                    .unwrap_or(Value::Null);
                convex_ok(found)
            }
        }
        ("action", "e2eeMachineSharing:readRequest") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let key = format!(
                    "{}:{}",
                    args["machineId"].as_str().unwrap_or(""),
                    args["generation"].as_str().unwrap_or("")
                );
                let req_id = args.get("requestId").and_then(Value::as_str).unwrap_or("");
                let found = guard
                    .sharing_versions
                    .get(&key)
                    .and_then(|v| {
                        v.iter()
                            .find(|item| item["requestId"].as_str() == Some(req_id))
                    })
                    .cloned()
                    .unwrap_or(Value::Null);
                convex_ok(found)
            }
        }
        ("action", "e2eeMachineSharing:commit") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else {
                let key = format!(
                    "{}:{}",
                    args["machineId"].as_str().unwrap_or(""),
                    args["generation"].as_str().unwrap_or("")
                );
                let frame_hex = args["frameHex"].as_str().unwrap_or("");
                let frame_bytes = hex::decode(frame_hex).unwrap_or_default();
                let digest = hex::encode(Sha256::digest(&frame_bytes));
                let rev = args["revision"].as_u64().unwrap_or(0);
                let prev_digest = args.get("previousDigest").cloned().unwrap_or(Value::Null);
                let req_id = args["requestId"].as_str().unwrap_or("").to_string();
                let versions = guard.sharing_versions.entry(key).or_default();
                let expected_rev = versions.len() as u64 + 1;
                if rev != expected_rev {
                    let head = versions.last().map(|latest| {
                        json!({
                            "workspaceId": latest["workspaceId"],
                            "genesisHash": latest["genesisHash"],
                            "machineId": latest["machineId"],
                            "ownerMembershipId": latest["ownerMembershipId"],
                            "generation": latest["generation"],
                            "status": "active",
                            "revision": latest["revision"],
                            "digest": latest["digest"],
                        })
                    });
                    convex_ok(json!({ "status": "conflict", "head": head }))
                } else {
                    let version = json!({
                        "workspaceId": args["workspaceId"],
                        "genesisHash": args["genesisHash"],
                        "machineId": args["machineId"],
                        "ownerMembershipId": args["ownerMembershipId"],
                        "generation": args["generation"],
                        "requestId": req_id,
                        "revision": rev,
                        "previousDigest": prev_digest,
                        "frameHex": frame_hex,
                        "digest": digest,
                    });
                    versions.push(version.clone());
                    convex_ok(json!({ "status": "committed", "version": version }))
                }
            }
        }
        ("action", "e2eeContent:contentStreamsToken") => {
            if !check_access(&args) {
                convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                )
            } else if let Some(val) = guard.content_streams_token_override.clone() {
                convex_ok(val)
            } else {
                convex_ok(json!({
                    "token": "stream-token-secret",
                    "attachmentToken": "attachment-token-secret",
                    "bucketId": "lody-ec",
                    "gatewayBaseUrl": "https://gateway.example.test",
                    "expiresIn": 300,
                    "expiresAt": 1_900_000_300_000u64,
                }))
            }
        }
        _ => convex_err(StatusCode::NOT_FOUND, "NOT_FOUND", "unknown rpc"),
    };

    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(json_body.0.to_string()))
        .unwrap()
}

async fn handle_pairing_claim(
    State(st): State<Arc<Mutex<MockE2eeCloudState>>>,
    Json(body): Json<Value>,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    guard.recorded_calls.push((
        "http_post".to_string(),
        "/api/e2ee/machine-pairing/claim".to_string(),
        body.clone(),
    ));
    if let Some(resp) = check_fault(&mut guard, "/api/e2ee/machine-pairing/claim") {
        return resp;
    }
    let psid = body
        .get("pairingSessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if let Some(session) = guard.pairing_sessions.get_mut(&psid) {
        session["status"] = json!("claimed");
        session["material"] = body.get("material").cloned().unwrap_or(Value::Null);
        if let Some(mac) = body.get("claimMac") {
            session["claimMac"] = mac.clone();
        }
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(session.to_string()))
            .unwrap();
    }
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(
            json!({ "code": "e2ee_pairing_unavailable" }).to_string(),
        ))
        .unwrap()
}

async fn handle_attachment_upload(
    State(st): State<Arc<Mutex<MockE2eeCloudState>>>,
    AxumPath((ws_id, kind)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    let route = format!("/api/workspaces/{ws_id}/{kind}/upload");
    guard.recorded_calls.push((
        "http_post".to_string(),
        route.clone(),
        json!({
            "x-file-name": headers.get("x-file-name").and_then(|v| v.to_str().ok()),
            "x-file-mime-type": headers.get("x-file-mime-type").and_then(|v| v.to_str().ok()),
            "x-file-text-preview": headers.get("x-file-text-preview").and_then(|v| v.to_str().ok()),
            "x-session-id": headers.get("x-session-id").and_then(|v| v.to_str().ok()),
            "size": body.len(),
        }),
    ));
    if let Some(resp) = check_fault(&mut guard, &route) {
        return resp;
    }
    if headers.get("authorization").and_then(|v| v.to_str().ok())
        != Some("Bearer attachment-token-secret")
    {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::from(
                json!({ "error": "unauthorized" }).to_string(),
            ))
            .unwrap();
    }
    if body.len() > ENCRYPTED_ATTACHMENT_CHUNK_BYTES + ENCRYPTED_ATTACHMENT_TAG_BYTES {
        return Response::builder()
            .status(StatusCode::PAYLOAD_TOO_LARGE)
            .body(axum::body::Body::from(
                json!({ "error": "chunk_too_large" }).to_string(),
            ))
            .unwrap();
    }
    let file_id = hex::encode(Sha256::digest(&body));
    guard.attachments.insert(file_id.clone(), body.to_vec());
    let receipt = json!({
        "file": {
            "type": "file",
            "fileId": file_id,
            "fileName": "attachment.bin",
            "mimeType": "application/octet-stream",
            "sizeBytes": body.len(),
            "sha256": file_id,
            "textPreview": false,
            "transport": "r2",
            "uploadedAt": 1_760_000_000_000u64,
        }
    });
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(receipt.to_string()))
        .unwrap()
}

async fn handle_attachment_download(
    State(st): State<Arc<Mutex<MockE2eeCloudState>>>,
    AxumPath((ws_id, kind, session_id, file_id)): AxumPath<(String, String, String, String)>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    let route = format!("/api/workspaces/{ws_id}/{kind}/{session_id}/{file_id}");
    guard
        .recorded_calls
        .push(("http_get".to_string(), route.clone(), Value::Null));
    if let Some(resp) = check_fault(&mut guard, &route) {
        return resp;
    }
    if headers.get("authorization").and_then(|v| v.to_str().ok())
        != Some("Bearer attachment-token-secret")
    {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::from(
                json!({ "error": "unauthorized" }).to_string(),
            ))
            .unwrap();
    }
    match guard.attachments.get(&file_id) {
        Some(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/octet-stream")
            .header("content-length", bytes.len())
            .body(axum::body::Body::from(bytes.clone()))
            .unwrap(),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(axum::body::Body::from(
                json!({ "error": "not_found" }).to_string(),
            ))
            .unwrap(),
    }
}

async fn spawn_mock_server(
    state: Arc<Mutex<MockE2eeCloudState>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route("/api/{kind}", post(handle_convex_rpc))
        .route(
            "/api/e2ee/machine-pairing/claim",
            post(handle_pairing_claim),
        )
        .route(
            "/api/workspaces/{ws_id}/{kind}/upload",
            post(handle_attachment_upload),
        )
        .route(
            "/api/workspaces/{ws_id}/{kind}/{session_id}/{file_id}",
            get(handle_attachment_download),
        )
        .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let handle = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (origin, handle)
}

fn build_test_profile(origin: &str) -> ServerProfile {
    let doc = json!({
        "schemaVersion": 1,
        "instanceId": "inst-e2ee-test",
        "controlApiUrl": origin,
        "authIssuerUrl": origin,
        "blobServiceUrl": origin,
        "capabilities": { "features": { "capabilities": ["cloudSync"] } }
    })
    .to_string();
    ServerProfile::from_discovery_json(origin, &doc, BackendNetworkPolicy::default()).unwrap()
}

fn synthetic_device_keys(seed_byte: u8) -> (SignatureSeed, KeyBundle, [u8; 32], [u8; P384_PK_LEN]) {
    let secrets = NodeDeviceSecrets {
        transport_seed: [seed_byte; 32],
        encryption_seed: [seed_byte.wrapping_add(1); 32],
        signature_seed: [seed_byte.wrapping_add(2); 32],
    };
    let id = secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive identity");
    let bundle = KeyBundle {
        control_public_key: id.control_public_key,
        signing_public_key: id.signing_public_key,
        encryption_public_key: id.encryption_public_key,
        transport_public_key: id.transport_public_key,
    };
    (
        SignatureSeed::from_bytes(secrets.signature_seed),
        bundle,
        id.device_id,
        id.signing_public_key,
    )
}

#[tokio::test]
async fn e2ee_machine_pairing_sharing_and_attachment_routes_align_with_ts_wire_contract() {
    let genesis = [0x11u8; 32];
    let genesis_hex = hex::encode(genesis);
    let membership_id = [0x22u8; 16];
    let psid = [0x33u8; 16];
    let offer_token = [0x44u8; 32];
    let claim_secret = [0x55u8; 32];
    let cred_secret = "aa".repeat(32);

    let (approver_seed, _approver_bundle, approver_device_id, approver_pk) =
        synthetic_device_keys(0x10);
    let (machine_seed, machine_bundle, machine_device_id, _machine_pk) =
        synthetic_device_keys(0x40);

    let state = Arc::new(Mutex::new(MockE2eeCloudState {
        expected_auth_token: "auth-bearer-secret-999".to_string(),
        expected_cli_token: "cli-token-secret-888".to_string(),
        expected_credential: cred_secret.clone(),
        workspace_id: "ws-e2ee-1".to_string(),
        user_id: "user-1".to_string(),
        genesis_hash: genesis_hex.clone(),
        ..Default::default()
    }));
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let profile = build_test_profile(&origin);
    let client = E2eeMachineBackend::new(E2eeMachineBackendConfig {
        profile,
        auth_token: Some("auth-bearer-secret-999".to_string()),
        cli_token: Some("cli-token-secret-888".to_string()),
        request_timeout: None,
    })
    .unwrap();

    // Debug redaction check on client + access args.
    let access = E2eeDeviceAccessArgs::new("ws-e2ee-1", SecretString::new(cred_secret.clone()));
    let client_dbg = format!("{client:?}");
    assert!(!client_dbg.contains("auth-bearer-secret-999"));
    assert!(!client_dbg.contains("cli-token-secret-888"));
    assert!(client_dbg.contains("[REDACTED]"));
    let access_dbg = format!("{access:?}");
    assert!(!access_dbg.contains(&cred_secret));
    assert!(access_dbg.contains("[REDACTED]"));

    // A shared machine fetches one signed original by the session owner's
    // membership. Missing and mismatched versions must remain distinguishable.
    let original = client
        .private_branch_original(&access, &[0xb1; 16], &[0x22; 16])
        .await
        .unwrap()
        .unwrap();
    let vector: Value = serde_json::from_str(include_str!(
        "../../../../../packages/e2ee-core/test/private-session-vector.json"
    ))
    .unwrap();
    assert_eq!(hex::encode(original), vector["envelope"]);
    assert!(
        client
            .private_branch_original(&access, &[0x33; 16], &[0x22; 16])
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        client
            .private_branch_original(&access, &[0xb1; 16], &[0x44; 16])
            .await
            .is_err()
    );

    // 1. Machine Pairing v2: begin (mutation) -> claim (POST) -> inspect (query) -> authorizeExisting (mutation) -> complete (mutation + fallback) -> bootstrap/workspaceEntitlement (query) -> cancel (mutation)
    let offer = RemoteMachineOfferV2::sign(
        UnsignedRemoteMachineOfferV2 {
            version: 2,
            account_id: "user-1".to_string(),
            workspace_id: "ws-e2ee-1".to_string(),
            genesis_hash: genesis,
            membership_id,
            approver_device_id,
            approver_signing_public_key: approver_pk,
            checkpoint_position: 0,
            checkpoint_hash: genesis,
            pairing_session_id: psid,
            deployment_url: "https://deploy.example.test".to_string(),
            ingress_url: "https://ingress.example.test".to_string(),
            expires_at: 1_900_000_000_000,
            token: offer_token,
        },
        &approver_seed,
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();

    let begun = client.pairing_begin(&access, &offer).await.unwrap();
    assert_eq!(begun.status, RemoteMachinePairingState::Pending);

    let material = LocalE2eePrepareResponseV2::build_signed(
        "machine-1".to_string(),
        genesis,
        membership_id,
        psid,
        machine_bundle,
        [0x66u8; 32],
        MachineKeyProtection::OsKeystore,
        &machine_seed,
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();
    let command = RemoteMachineCommandV2 {
        offer: offer.clone(),
        claim_secret: Some(claim_secret),
    };
    let claim_req = E2eeMachinePairingClaimRequest::from_command(&command, material).unwrap();
    let claimed = client.pairing_claim(&origin, &claim_req).await.unwrap();
    assert_eq!(claimed.status, RemoteMachinePairingState::Claimed);
    claimed.verify_claim_mac(&claim_secret, &genesis).unwrap();

    let inspected = client.pairing_inspect(&access, psid).await.unwrap();
    assert_eq!(inspected.status, RemoteMachinePairingState::Claimed);

    let admitted = client
        .pairing_authorize_existing(&access, psid)
        .await
        .unwrap();
    assert_eq!(admitted.status, RemoteMachinePairingState::Admitted);

    let completed = client.pairing_complete(&access, psid, true).await.unwrap();
    assert_eq!(completed.status.status, RemoteMachinePairingState::Ready);
    let verified_ws = completed
        .verify_complete_authorized("user-1", "ws-e2ee-1", genesis, psid)
        .unwrap();
    assert_eq!(verified_ws.id, "ws-e2ee-1");

    // Fallback when server rejects `includeBootstrap` with ArgumentValidationError.
    state.lock().reject_include_bootstrap = true;
    let completed_fallback = client.pairing_complete(&access, psid, true).await.unwrap();
    assert!(completed_fallback.bootstrap.is_none());
    state.lock().reject_include_bootstrap = false;

    let boot = client
        .pairing_bootstrap(
            "ws-e2ee-1",
            &SecretString::new(cred_secret.clone()),
            "machine-1",
        )
        .await
        .unwrap();
    assert!(matches!(boot, E2eeMachineBootstrapReply::Authorized { .. }));

    let ent = client
        .pairing_workspace_entitlement(
            "ws-e2ee-1",
            &SecretString::new(cred_secret.clone()),
            "machine-1",
        )
        .await
        .unwrap();
    assert_eq!(
        ent,
        E2eeWorkspaceEntitlementReply::Valid {
            effective_plan_tier: "plus".to_string(),
            checkout_pending: false,
        }
    );

    let cancelled = client.pairing_cancel(&access, psid).await.unwrap();
    assert_eq!(cancelled.status, RemoteMachinePairingState::Cancelled);

    // 2. Machine Sharing v4: readHead (Absent) -> commit (Committed + Conflict) -> readHead (inline + fallback) -> readVersion/readRequest -> listVersions
    let scope = MachineSharingScope {
        workspace_id: WorkspaceId("ws-e2ee-1".to_string()),
        genesis_hash: genesis_hex.clone(),
        machine_id: MachineId("machine-1".to_string()),
        owner_membership_id: hex::encode(membership_id),
        generation: hex::encode([0x77u8; 32]),
    };
    assert_eq!(
        client
            .sharing_read_head(&access, &scope, true)
            .await
            .unwrap(),
        MachineSharingReadHeadReply::Absent
    );

    let frame1 = vec![0xA1u8; 256];
    let frame1_hex = hex::encode(&frame1);
    let req_id_1 = hex::encode([0x88u8; 16]);
    let commit1 = client
        .sharing_commit(
            &access,
            &MachineSharingCommitRequest {
                scope: scope.clone(),
                expected_head: None,
                revision: 1,
                previous_digest: None,
                request_id: req_id_1.clone(),
                frame_hex: frame1_hex.clone(),
            },
        )
        .await
        .unwrap();
    let v1 = match commit1 {
        MachineSharingCommitReply::Committed(v) => v,
        other => panic!("expected Committed, got {other:?}"),
    };
    assert_eq!(v1.revision, 1);

    // Conflict on stale revision.
    let conflict = client
        .sharing_commit(
            &access,
            &MachineSharingCommitRequest {
                scope: scope.clone(),
                expected_head: None,
                revision: 1,
                previous_digest: None,
                request_id: hex::encode([0x89u8; 16]),
                frame_hex: frame1_hex,
            },
        )
        .await
        .unwrap();
    assert!(
        matches!(conflict, MachineSharingCommitReply::Conflict(Some(h)) if h.status == MachineSharingHeadStatus::Active && h.revision == 1)
    );

    // Inline readHead + fallback when `includeVersion` rejected.
    let head_inline = client
        .sharing_read_head(&access, &scope, true)
        .await
        .unwrap();
    assert!(matches!(
        head_inline,
        MachineSharingReadHeadReply::Active {
            revision: 1,
            inline_version: Some(_),
            ..
        }
    ));
    state.lock().reject_include_version = true;
    let head_fallback = client
        .sharing_read_head(&access, &scope, true)
        .await
        .unwrap();
    assert!(matches!(
        head_fallback,
        MachineSharingReadHeadReply::Active {
            revision: 1,
            inline_version: None,
            ..
        }
    ));

    assert_eq!(
        client
            .sharing_read_version(&access, &scope, 1)
            .await
            .unwrap(),
        MachineSharingReadResult::Version(v1.clone())
    );
    assert_eq!(
        client
            .sharing_read_request(&access, &scope, &req_id_1)
            .await
            .unwrap(),
        MachineSharingReadResult::Version(v1.clone())
    );
    let hints = client.sharing_list_versions("ws-e2ee-1").await.unwrap();
    assert_eq!(hints.len(), 1);
    assert_eq!(hints[0].revision, 1);
    let _ = (machine_device_id, MACHINE_SHARING_V4_VERSION, v1);

    // 3. Encrypted Attachments: contentStreamsToken + 4 MiB + 16 B boundary streaming upload & download
    let tok_reply = client
        .content_streams_token(&access, None, false)
        .await
        .unwrap();
    let tok_dbg = format!("{tok_reply:?}");
    assert!(!tok_dbg.contains("stream-token-secret"));
    assert!(!tok_dbg.contains("attachment-token-secret"));
    let att_tok = tok_reply.attachment_token.expect("attachment token");

    // Payload = 4 MiB + 512 B => 2 parts; part 0 ciphertext is EXACTLY 4 MiB + 16 B (4_194_320 B)!
    let mut payload = vec![0x5Au8; ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 512];
    payload[0..12].copy_from_slice(b"canary-head!");
    payload[ENCRYPTED_ATTACHMENT_CHUNK_BYTES..ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 12]
        .copy_from_slice(b"canary-tail!");
    let ctx = AttachmentContext {
        workspace_id: "ws-e2ee-1".to_string(),
        session_id: "sess-1".to_string(),
    };
    let mut cursor = Cursor::new(&payload);
    let (manifest, plain_sha) = client
        .upload_encrypted_attachment_from_reader(
            &origin,
            &att_tok,
            ctx.clone(),
            EncryptedAttachmentKind::File,
            "secret-doc.bin",
            "application/octet-stream",
            payload.len() as u64,
            &mut cursor,
        )
        .await
        .unwrap();
    assert_eq!(manifest.parts.len(), 2);
    assert_eq!(plain_sha, hex::encode(Sha256::digest(&payload)));

    let mut restored = Vec::new();
    client
        .download_encrypted_attachment_to_writer(&origin, &att_tok, ctx, &manifest, &mut restored)
        .await
        .unwrap();
    assert_eq!(restored, payload);

    // Image route URL verification.
    let img_url = E2eeMachineBackend::attachment_upload_url(
        &origin,
        "ws-e2ee-1",
        EncryptedAttachmentKind::Image,
    )
    .unwrap();
    assert!(img_url.ends_with("/api/workspaces/ws-e2ee-1/session-encrypted-images/upload"));

    // Oversized ciphertext (> 4 MiB + 16 B) rejected before network.
    let oversized =
        vec![0u8; ENCRYPTED_ATTACHMENT_CHUNK_BYTES + ENCRYPTED_ATTACHMENT_TAG_BYTES + 1];
    let oversize_err = client
        .upload_encrypted_attachment_chunk(
            &origin,
            &att_tok,
            "ws-e2ee-1",
            "sess-1",
            EncryptedAttachmentKind::File,
            &oversized,
        )
        .await
        .unwrap_err();
    assert_eq!(oversize_err.code, ErrorCode::InvalidInput);

    // 4. Error classification: 401 / 403 / 429 Retry-After / 503 + exact Convex kind verification.
    {
        let mut guard = state.lock();
        guard.fault_queue.push_back((
            "e2eeMachinePairing:inspect".to_string(),
            FaultEntry {
                status: 401,
                retry_after: None,
                body: json!({ "error": "unauthorized" }),
            },
        ));
        guard.fault_queue.push_back((
            "e2eeMachinePairing:inspect".to_string(),
            FaultEntry {
                status: 403,
                retry_after: None,
                body: json!({ "error": "forbidden" }),
            },
        ));
        guard.fault_queue.push_back((
            "e2eeMachinePairing:inspect".to_string(),
            FaultEntry {
                status: 429,
                retry_after: Some("7".to_string()),
                body: json!({ "error": "rate_limited" }),
            },
        ));
        guard.fault_queue.push_back((
            "e2eeMachinePairing:inspect".to_string(),
            FaultEntry {
                status: 503,
                retry_after: Some("3".to_string()),
                body: json!({ "error": "unavailable" }),
            },
        ));
    }
    let e401 = client.pairing_inspect(&access, psid).await.unwrap_err();
    assert_eq!(e401.code, ErrorCode::Unauthorized);
    let e403 = client.pairing_inspect(&access, psid).await.unwrap_err();
    assert_eq!(e403.code, ErrorCode::Forbidden);
    let e429 = client.pairing_inspect(&access, psid).await.unwrap_err();
    assert_eq!(e429.code, ErrorCode::RateLimited);
    assert_eq!(e429.retry_after_ms(), Some(7_000));
    let e503 = client.pairing_inspect(&access, psid).await.unwrap_err();
    assert_eq!(e503.code, ErrorCode::UpstreamUnavailable);
    assert!(e503.disposition().is_retryable());
    assert_eq!(e503.retry_after_ms(), Some(3_000));

    // Verify exact Convex RPC HTTP paths (query vs mutation vs action).
    let calls = state.lock().recorded_calls.clone();
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "mutation" && p == "e2eeMachinePairing:begin")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "query" && p == "e2eeMachinePairing:inspect")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "mutation" && p == "e2eeMachinePairing:authorizeExisting")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "mutation" && p == "e2eeMachinePairing:complete")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "mutation" && p == "e2eeMachinePairing:cancel")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "query" && p == "e2eeMachinePairing:bootstrap")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "query" && p == "e2eeMachinePairing:workspaceEntitlement")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "query" && p == "e2eeMachineSharing:listVersions")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "action" && p == "e2eeMachineSharing:readHead")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "action" && p == "e2eeMachineSharing:commit")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "action" && p == "e2eeMachineSharing:readVersion")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "action" && p == "e2eeMachineSharing:readRequest")
    );
    assert!(
        calls
            .iter()
            .any(|(k, p, _)| k == "action" && p == "e2eeContent:contentStreamsToken")
    );

    // Verify opaque upload metadata headers never expose real file name.
    let upload_call = calls
        .iter()
        .find(|(k, p, _)| k == "http_post" && p.ends_with("/session-encrypted-files/upload"))
        .expect("upload call recorded");
    assert_eq!(upload_call.2["x-file-name"], "attachment.bin");
    assert_eq!(
        upload_call.2["x-file-mime-type"],
        "application/octet-stream"
    );
    assert_eq!(upload_call.2["x-file-text-preview"], "false");
    assert_eq!(
        upload_call.2["size"],
        ENCRYPTED_ATTACHMENT_CHUNK_BYTES + ENCRYPTED_ATTACHMENT_TAG_BYTES
    );

    server.abort();
}

#[tokio::test]
async fn catalog_discovery_classifies_e2ee_and_blocks_downgrade_conflicts_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let genesis_a = "aa".repeat(32);
    let genesis_b = "bb".repeat(32);
    let genesis_c = "cc".repeat(32);
    let genesis_tampered = "dd".repeat(32);

    // ws-consistent: binding matches cloud e2ee listing
    write_retained_binding(
        dir.path(),
        "user-cat",
        &RetainedBinding {
            workspace_id: "ws-consistent".to_string(),
            genesis_hash: genesis_a.clone(),
            genesis_record_hex: None,
        },
    )
    .unwrap();
    // ws-downgrade: binding exists, cloud claims plaintext!
    write_retained_binding(
        dir.path(),
        "user-cat",
        &RetainedBinding {
            workspace_id: "ws-downgrade".to_string(),
            genesis_hash: genesis_b.clone(),
            genesis_record_hex: None,
        },
    )
    .unwrap();
    // ws-tampered: binding exists, cloud lists different genesisHash!
    write_retained_binding(
        dir.path(),
        "user-cat",
        &RetainedBinding {
            workspace_id: "ws-tampered".to_string(),
            genesis_hash: genesis_c,
            genesis_record_hex: None,
        },
    )
    .unwrap();
    // ws-symlink: symlinked binding.json -> fail-closed Unreadable conflict!
    #[cfg(unix)]
    {
        let symlink_dir = lody_core::e2ee::retained_binding::identity_directory(
            dir.path(),
            "user-cat",
            "ws-symlink",
        )
        .unwrap();
        std::fs::create_dir_all(&symlink_dir).unwrap();
        std::os::unix::fs::symlink("missing-target", symlink_dir.join("binding.json")).unwrap();
    }

    let state = Arc::new(Mutex::new(MockE2eeCloudState {
        expected_cli_token: "cli-tok-cat".to_string(),
        user_id: "user-cat".to_string(),
        catalog_workspaces: vec![
            json!({ "id": "ws-plain", "name": "Plain", "slug": "plain", "role": "owner", "contentMode": "plaintext", "contentModeVersion": 1 }),
            json!({ "id": "ws-consistent", "name": "Consistent E2EE", "slug": "cons", "role": "owner", "contentMode": "e2ee", "contentModeVersion": 1, "genesisHash": genesis_a }),
            json!({ "id": "ws-fresh-e2ee", "name": "Fresh E2EE", "slug": "fresh", "role": "member", "contentMode": "e2ee", "genesisHash": genesis_b }),
            json!({ "id": "ws-downgrade", "name": "Downgrade Lie", "slug": "lie", "role": "owner", "contentMode": "plaintext", "contentModeVersion": 1 }),
            json!({ "id": "ws-tampered", "name": "Tampered E2EE", "slug": "tamp", "role": "owner", "contentMode": "e2ee", "genesisHash": genesis_tampered }),
            json!({ "id": "ws-symlink", "name": "Symlink", "slug": "sym", "role": "owner", "contentMode": "plaintext" }),
            json!({ "id": "ws-unknown", "name": "Unknown Mode", "slug": "unk", "role": "owner", "contentMode": "future_v9" }),
            json!({ "id": "ws-activation", "name": "Partial Activation", "slug": "act", "role": "owner", "contentMode": "plaintext", "activation": "control-only" }),
        ],
        ..Default::default()
    }));
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let cfg = CloudSessionConfig {
        convex_base_url: origin.clone(),
        api_base_url: origin.clone(),
        auth_base_url: origin,
        ws_enabled: false,
        credentials: CloudCredentials {
            token: "cli-tok-cat".to_string(),
            user_id: Some("user-cat".to_string()),
            machine_name: Some("dev-mac".to_string()),
            machine_id: Some("m-1".to_string()),
        },
        network: BackendNetworkPolicy::default(),
    };

    let data_dir = dir.path().to_path_buf();
    let discovery = tokio::task::spawn_blocking(move || {
        discover_cloud_catalog_with_e2ee_blocking(&cfg, Some((&data_dir, "m-1")))
    })
    .await
    .unwrap()
    .unwrap();

    // Plaintext bootstrap strictly contains ONLY `ws-plain`.
    let plain_ids: Vec<&str> = discovery
        .bootstrap
        .workspaces
        .iter()
        .map(|w| w.workspace_id.as_str())
        .collect();
    assert_eq!(plain_ids, vec!["ws-plain"]);

    // Verified E2EE workspaces contain `ws-consistent` (bound) and `ws-fresh-e2ee` (unbound).
    assert_eq!(discovery.e2ee_workspaces.len(), 2);
    assert_eq!(discovery.e2ee_workspaces[0].workspace_id, "ws-consistent");
    assert!(discovery.e2ee_workspaces[0].has_retained_binding);
    assert_eq!(discovery.e2ee_workspaces[0].content_mode_version, Some(1));
    assert_eq!(discovery.e2ee_workspaces[1].workspace_id, "ws-fresh-e2ee");
    assert!(!discovery.e2ee_workspaces[1].has_retained_binding);
    assert_eq!(discovery.e2ee_workspaces[1].content_mode_version, None);

    // Conflicts contain `ws-downgrade`, `ws-tampered`, and `ws-symlink` (on unix).
    let conflict_ids: Vec<&str> = discovery
        .downgrade_conflicts
        .iter()
        .map(|c| c.workspace_id.as_str())
        .collect();
    assert!(conflict_ids.contains(&"ws-downgrade"));
    assert!(conflict_ids.contains(&"ws-tampered"));
    #[cfg(unix)]
    assert!(conflict_ids.contains(&"ws-symlink"));

    server.abort();
}

#[test]
fn e2ee_mount_fsm_enforces_all_red_line_invariants() {
    let genesis = [0xAAu8; 32];
    let other_genesis = [0xBBu8; 32];
    let psid = [0x11u8; 16];

    // 1. Happy path: Unpaired -> PairingPrepared -> AwaitingKeyInstall -> Unlocked
    let (s, fx) = transition_e2ee_mount(
        E2eeWorkspaceMountState::Unpaired,
        E2eeMountEvent::PreparePairing {
            pairing_session_id: psid,
        },
    );
    assert_eq!(
        s,
        E2eeWorkspaceMountState::PairingPrepared {
            pairing_session_id: psid
        }
    );
    assert!(fx.is_empty());

    let (s, _) = transition_e2ee_mount(
        s,
        E2eeMountEvent::PairingAdmitted {
            genesis_hash: genesis,
        },
    );
    assert_eq!(
        s,
        E2eeWorkspaceMountState::AwaitingKeyInstall {
            genesis_hash: genesis
        }
    );

    let (s, fx) = transition_e2ee_mount(
        s,
        E2eeMountEvent::KeyInstalled {
            genesis_hash: genesis,
            active_epoch: 3,
        },
    );
    assert_eq!(
        s,
        E2eeWorkspaceMountState::Unlocked {
            genesis_hash: genesis,
            active_epoch: 3,
            sealing_held: false,
        }
    );
    assert_eq!(
        fx,
        vec![
            E2eeMountEffect::ReleaseReceiving,
            E2eeMountEffect::SetSealingHeld(false)
        ]
    );
    assert!(s.allows_reads() && s.allows_writes() && s.allows_sync_pulls());
    assert!(!s.allows_plaintext_mount());

    // 2. WriteGraceExpired sets sealing_held = true while keeping reads enabled.
    let (held, fx) = transition_e2ee_mount(s.clone(), E2eeMountEvent::WriteGraceExpired);
    assert_eq!(
        held,
        E2eeWorkspaceMountState::Unlocked {
            genesis_hash: genesis,
            active_epoch: 3,
            sealing_held: true,
        }
    );
    assert_eq!(fx, vec![E2eeMountEffect::SetSealingHeld(true)]);
    assert!(held.allows_reads());
    assert!(!held.allows_writes());
    assert!(held.allows_sync_pulls());

    // 3. UpgradeRequired immediately holds receiving, clears keyring under hold, and stops writes/pulls.
    let (upg, fx) = transition_e2ee_mount(
        s.clone(),
        E2eeMountEvent::UpgradeRequired {
            required_version: 2,
        },
    );
    assert_eq!(
        upg,
        E2eeWorkspaceMountState::UpgradeRequired {
            genesis_hash: genesis,
            required_version: 2,
        }
    );
    assert_eq!(
        fx,
        vec![
            E2eeMountEffect::HoldReceiving,
            E2eeMountEffect::ClearKeyringUnderHold,
            E2eeMountEffect::SetSealingHeld(true),
        ]
    );
    assert!(!upg.allows_reads() && !upg.allows_writes() && !upg.allows_sync_pulls());
    // KeyInstalled cannot resurrect an UpgradeRequired mount.
    let (upg_after_key, _) = transition_e2ee_mount(
        upg,
        E2eeMountEvent::KeyInstalled {
            genesis_hash: genesis,
            active_epoch: 4,
        },
    );
    assert!(matches!(
        upg_after_key,
        E2eeWorkspaceMountState::UpgradeRequired { .. }
    ));

    // 4. DowngradeBlocked and LocalDataIncompatible never degrade to plaintext or unlock.
    let (blocked, fx) = transition_e2ee_mount(
        s.clone(),
        E2eeMountEvent::KeyInstalled {
            genesis_hash: other_genesis,
            active_epoch: 1,
        },
    );
    assert_eq!(
        blocked,
        E2eeWorkspaceMountState::DowngradeBlocked {
            retained_genesis: genesis
        }
    );
    assert!(fx.contains(&E2eeMountEffect::BlockPlaintextFallback));
    assert!(!blocked.allows_plaintext_mount());
    let (blocked_retry, _) = transition_e2ee_mount(
        blocked,
        E2eeMountEvent::KeyInstalled {
            genesis_hash: genesis,
            active_epoch: 1,
        },
    );
    assert!(matches!(
        blocked_retry,
        E2eeWorkspaceMountState::DowngradeBlocked { .. }
    ));

    let (incompat, fx) = transition_e2ee_mount(
        E2eeWorkspaceMountState::Unpaired,
        E2eeMountEvent::IncompatibleLocalData {
            workspace_id: "ws-1".to_string(),
        },
    );
    assert_eq!(
        incompat,
        E2eeWorkspaceMountState::LocalDataIncompatible {
            workspace_id: "ws-1".to_string()
        }
    );
    assert!(fx.contains(&E2eeMountEffect::BlockPlaintextFallback));
    assert!(!incompat.allows_plaintext_mount());

    // 5. DeviceRevoked -> ordered wipe effects -> DropWorkspaceFailed stays in RevokedWiping -> ResumeWipe -> DropWorkspaceSucceeded -> Removed
    let (wiping, fx) = transition_e2ee_mount(s, E2eeMountEvent::DeviceRevoked);
    assert_eq!(
        wiping,
        E2eeWorkspaceMountState::RevokedWiping {
            genesis_hash: genesis,
            pending_wipe_persisted: false,
        }
    );
    assert_eq!(
        fx,
        vec![
            E2eeMountEffect::ScrubMemoryAndHoldReceiving,
            E2eeMountEffect::PersistPendingWipe {
                genesis_hash: genesis
            },
            E2eeMountEffect::DropWorkspaceFailClosed,
            E2eeMountEffect::DeleteCustodyAndBinding,
            E2eeMountEffect::WriteRemovedTombstone,
        ]
    );

    let (wiping_persisted, _) = transition_e2ee_mount(wiping, E2eeMountEvent::PendingWipePersisted);
    assert_eq!(
        wiping_persisted,
        E2eeWorkspaceMountState::RevokedWiping {
            genesis_hash: genesis,
            pending_wipe_persisted: true,
        }
    );

    // Failed drop keeps state in RevokedWiping (must NOT advance to Removed).
    let (still_wiping, _) = transition_e2ee_mount(
        wiping_persisted,
        E2eeMountEvent::DropWorkspaceFailed {
            reason: "disk busy".to_string(),
        },
    );
    assert_eq!(
        still_wiping,
        E2eeWorkspaceMountState::RevokedWiping {
            genesis_hash: genesis,
            pending_wipe_persisted: true,
        }
    );

    // Restart resumes wipe without re-persisting marker, then succeeds -> Removed.
    let (resumed, resume_fx) = transition_e2ee_mount(still_wiping, E2eeMountEvent::ResumeWipe);
    assert_eq!(
        resume_fx,
        vec![
            E2eeMountEffect::ScrubMemoryAndHoldReceiving,
            E2eeMountEffect::DropWorkspaceFailClosed,
            E2eeMountEffect::DeleteCustodyAndBinding,
            E2eeMountEffect::WriteRemovedTombstone,
        ]
    );
    let (removed, _) = transition_e2ee_mount(resumed, E2eeMountEvent::DropWorkspaceSucceeded);
    assert_eq!(removed, E2eeWorkspaceMountState::Removed);

    // DropWorkspaceSucceeded outside RevokedWiping never jumps to Removed.
    let (not_removed, _) = transition_e2ee_mount(
        E2eeWorkspaceMountState::Unpaired,
        E2eeMountEvent::DropWorkspaceSucceeded,
    );
    assert_eq!(not_removed, E2eeWorkspaceMountState::Unpaired);
}

#[tokio::test]
async fn content_streams_token_enforces_lody_ec_bucket() {
    let cred_secret = "bb".repeat(32);
    let state = Arc::new(Mutex::new(MockE2eeCloudState {
        expected_auth_token: "auth-bearer-bucket".to_string(),
        expected_cli_token: "cli-token-bucket".to_string(),
        expected_credential: cred_secret.clone(),
        workspace_id: "ws-e2ee-bucket".to_string(),
        user_id: "user-1".to_string(),
        genesis_hash: "11".repeat(32),
        ..Default::default()
    }));
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let client = E2eeMachineBackend::new(E2eeMachineBackendConfig {
        profile: build_test_profile(&origin),
        auth_token: Some("auth-bearer-bucket".to_string()),
        cli_token: Some("cli-token-bucket".to_string()),
        request_timeout: None,
    })
    .unwrap();
    let access = E2eeDeviceAccessArgs::new("ws-e2ee-bucket", SecretString::new(cred_secret));

    let base_ok = json!({
        "token": "stream-token-secret",
        "attachmentToken": "attachment-token-secret",
        "bucketId": "lody-ec",
        "gatewayBaseUrl": "https://gateway.example.test",
        "expiresIn": 300,
        "expiresAt": 1_900_000_300_000u64,
    });

    state.lock().content_streams_token_override = Some(base_ok.clone());
    let ok = client
        .content_streams_token(&access, None, false)
        .await
        .expect("lody-ec must succeed");
    assert_eq!(ok.bucket_id, "lody-ec");

    let invalid_cases = vec![
        ("legacy", json!("lody-e2ee-content")),
        ("plaintext", json!("lody")),
        ("empty", json!("")),
        ("null", Value::Null),
        ("number", json!(123)),
    ];
    for (case, bad_bucket) in invalid_cases {
        let mut bad = base_ok.clone();
        bad["bucketId"] = bad_bucket;
        state.lock().content_streams_token_override = Some(bad);
        let err = client
            .content_streams_token(&access, None, false)
            .await
            .expect_err("invalid bucketId must fail closed");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Forbidden, "{case}");
        assert_eq!(err.message, "invalid encrypted content bucket", "{case}");
    }

    let mut missing = base_ok;
    missing.as_object_mut().unwrap().remove("bucketId");
    state.lock().content_streams_token_override = Some(missing);
    let err = client
        .content_streams_token(&access, None, false)
        .await
        .expect_err("missing bucketId must fail closed");
    assert_eq!(err.kind, lody_ports::PortErrorKind::Forbidden, "missing");
    assert_eq!(err.message, "invalid encrypted content bucket", "missing");

    server.abort();
}
