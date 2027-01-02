#![cfg(feature = "dev-custody")]

use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_backend::cloud_link::E2eeWorkspaceAccessProvider;
use lody_backend::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID;
use lody_backend::{
    ControllerCustodyMode, E2eeInboundRpcFrame, E2eeKeyringBridgePort, E2eeMachineControllerConfig,
    E2eeMachineLifecycleController, E2eeOutboundRpcResponse, E2eeRpcEnvelope, E2eeRpcLiveMode,
    E2eeRpcRequestHandler, E2eeStreamsRpcTransport, E2eeWipeFencePort, E2eeWorkspaceMountState,
    LocalFsE2eeWipeFence, WorkspaceAccessRpcTokenSource, WorkspaceStreamMode,
    e2ee_rpc_req_stream_url, e2ee_rpc_res_stream_id,
};
use lody_core::e2ee::ledger_authority::{AuthorityAccess, AuthorityBasis};
use lody_core::e2ee::machine_pairing::{
    E2eeMachineBootstrapReply, E2eeMachineBootstrapWorkspace, E2eeMachinePairingCompleteReply,
    LocalE2eePrepareResponseV2, MachineBootstrapV2, REMOTE_MACHINE_OFFER_V2_VERSION,
    RemoteMachineCommandV2, RemoteMachineOfferV2, RemoteMachinePairingState, RemoteMachineStatusV2,
    remote_machine_claim_mac_v1,
};
use lody_core::e2ee::retained_binding::{identity_directory, read_retained_binding};
use lody_core::{BackendCapabilities, ServerId, ServerProfile, WellKnownDiscoveryDoc};
use lody_ports::{
    BackendNetworkPolicy, CapabilitySet, ClockPort, PlatformCapability, PortError, PortErrorKind,
    PortResult, VirtualClock, WorkspaceId,
};
use loro_e2ee::clock::{EPOCH_WRITE_GRACE_MS, OsCryptoRng, random_bytes};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::pq_sig::{P384_PK_LEN, SignatureSeed};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::epoch::history::{
    commit_epoch_key, seal_history_packet_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, DeviceStatus, KeyBundle as LedgerKeyBundle, MemberAdmission, Operation,
    sign_genesis_record_with_rnd, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    UnsignedMachineBootstrapV2, UnsignedRemoteMachineOfferV2, decode_and_verify_device_evidence,
};
use loro_e2ee::{NamespaceKeyringState, from_hex, to_lower_hex};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct StreamSlot {
    content_type: String,
    chunks: Vec<Vec<u8>>,
    total_bytes: usize,
}

#[derive(Default)]
struct MockCloudState {
    expected_auth_token: String,
    streams_token: String,
    content_bucket: Option<&'static str>,
    private_branch: Value,
    private_reads: usize,
    private_head: Value,
    private_policy: Value,
    gateway_origin: String,
    authenticated_date_header: String,
    authenticated_server_time_ms: u64,
    workspace_id: String,
    account_id: String,
    genesis_hash: String,
    records: Vec<Vec<u8>>,
    record_hashes: Vec<String>,
    hold_mail: bool,
    staged_group: Value,
    mailboxes: Vec<(u32, String, String, String)>,
    admitted_credential_hashes: Vec<[u8; 32]>,
    pairing_sessions: BTreeMap<String, MockPairingSession>,
    streams: BTreeMap<(String, String), StreamSlot>,
    stream_requests: Vec<(String, String, String)>,
    reject_plaintext_bucket: bool,
    sse_scripted_events: VecDeque<(String, String)>,
    /// Answers ledger reads with this status and body instead of the ledger.
    history_failure: Option<(StatusCode, Value)>,
    /// Pages the ledger by this many records.
    history_page_records: Option<usize>,
    /// Records that land one at a time while a read is between two pages.
    appended_between_pages: VecDeque<(Vec<u8>, String)>,
}

struct MockPairingSession {
    status: RemoteMachinePairingState,
    expires_at: u64,
    claim_secret: [u8; 32],
    claim_mac: Option<[u8; 32]>,
    material: Option<LocalE2eePrepareResponseV2>,
    claim_polls: usize,
    admit_on_poll: usize,
    owner_secrets: NodeDeviceSecrets,
    owner_device_id: [u8; 32],
    epoch_0_key: [u8; 32],
    epoch_0_commitment: [u8; 32],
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

fn check_bearer(headers: &HeaderMap, expected: &str) -> bool {
    !expected.is_empty()
        && headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|raw| raw == format!("Bearer {expected}"))
}

fn has_valid_credential(state: &MockCloudState, args: &Value) -> bool {
    let Some(cred) = args.get("credential").and_then(Value::as_str) else {
        return false;
    };
    let Ok(cred_bytes) = from_hex(cred) else {
        return false;
    };
    let cred_hash: [u8; 32] = Sha256::digest(&cred_bytes).into();
    state.admitted_credential_hashes.contains(&cred_hash)
}

async fn handle_convex_rpc(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath(_kind): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    let mut guard = st.lock();

    match path.as_str() {
        "e2eePrivateKeys:read" if has_valid_credential(&guard, &args) => {
            guard.private_reads += 1;
            convex_ok(guard.private_branch.clone())
        }
        "e2eePrivateKeys:directory" if has_valid_credential(&guard, &args) => {
            convex_ok(json!({"heads":[guard.private_head],"next":null}))
        }
        "e2eePrivateKeys:policy" if has_valid_credential(&guard, &args) => {
            convex_ok(json!({"policy":guard.private_policy,"grant":null}))
        }
        "e2eeWorkspaces:history" => {
            if !check_bearer(&headers, &guard.expected_auth_token)
                && !has_valid_credential(&guard, &args)
            {
                return convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if ws_id != guard.workspace_id {
                return convex_err(StatusCode::NOT_FOUND, "NOT_FOUND", "unknown workspace");
            }
            if let Some((status, body)) = guard.history_failure.clone() {
                return (status, Json(body));
            }
            let start = match args.get("cursor").and_then(Value::as_str) {
                Some(cursor) => cursor.parse().unwrap(),
                None => args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize,
            };
            let total = guard.records.len();
            let head_hash = guard.record_hashes.last().cloned().unwrap_or_default();
            if start >= total {
                return convex_ok(json!({
                    "workspaceId": ws_id,
                    "genesisHash": guard.genesis_hash,
                    "checkpoint": { "headHash": head_hash, "length": total },
                    "startIndex": start,
                    "recordsHex": [],
                    "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                    "nextCursor": null,
                }));
            }
            let end = guard
                .history_page_records
                .map_or(total, |page| total.min(start + page));
            let records_hex: Vec<String> = guard.records[start..end]
                .iter()
                .map(|r| to_lower_hex(r))
                .collect();
            if end < total
                && let Some((record, hash)) = guard.appended_between_pages.pop_front()
            {
                guard.records.push(record);
                guard.record_hashes.push(hash);
            }
            convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": guard.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": total },
                "startIndex": start,
                "recordsHex": records_hex,
                "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                "nextCursor": (end < total).then(|| end.to_string()),
            }))
        }
        "e2eeEpochStaging:readGroup" if has_valid_credential(&guard, &args) => {
            let staged = &guard.staged_group;
            let matches = ["genesis", "epoch", "commitment", "recordHash"]
                .iter()
                .all(|key| args["key"][key] == staged[key]);
            convex_ok(if matches { staged.clone() } else { Value::Null })
        }
        "e2eeMailbox:fetch" => {
            if !has_valid_credential(&guard, &args) {
                return convex_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "bad cred");
            }
            let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
            let items: Vec<Value> = guard
                .mailboxes
                .iter()
                .filter(|(ep, _, _, _)| !guard.hold_mail && *ep == epoch)
                .map(|(_, _, sender, frame_hex)| json!({ "sender": sender, "frameHex": frame_hex }))
                .collect();
            convex_ok(json!({ "items": items, "next": null }))
        }
        "e2eeContent:contentStreamsToken" => {
            if !has_valid_credential(&guard, &args) {
                return convex_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "bad cred");
            }
            convex_ok(json!({
                "token": guard.streams_token,
                "bucketId": guard.content_bucket.unwrap_or(LORO_STREAMS_E2EE_BUCKET_ID),
                "gatewayBaseUrl": guard.gateway_origin,
                "expiresIn": 300,
                "expiresAt": 1_700_000_300_000u64,
                "attachmentToken": "att-tok-1",
                "attachmentExpiresIn": 300,
            }))
        }
        "e2eeMachinePairing:complete" => {
            let psid = args
                .get("pairingSessionId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let ws_id = guard.workspace_id.clone();
            let acc_id = guard.account_id.clone();
            let genesis_hex = guard.genesis_hash.clone();
            let Some(sess) = guard.pairing_sessions.get_mut(&psid) else {
                return convex_err(
                    StatusCode::NOT_FOUND,
                    "e2ee_pairing_invalid_command",
                    "missing",
                );
            };
            sess.status = RemoteMachinePairingState::Ready;
            let psid_bytes: [u8; 16] = from_hex(&psid).unwrap().try_into().unwrap();
            let genesis_arr: [u8; 32] = from_hex(&genesis_hex).unwrap().try_into().unwrap();
            let complete = E2eeMachinePairingCompleteReply {
                status: RemoteMachineStatusV2 {
                    pairing_session_id: psid_bytes,
                    status: sess.status,
                    expires_at: sess.expires_at,
                    material: sess.material.clone(),
                    no_admission_reserved: None,
                    location: None,
                    claim_mac: sess.claim_mac,
                },
                bootstrap: Some(E2eeMachineBootstrapReply::Authorized {
                    user_id: acc_id,
                    workspaces: vec![E2eeMachineBootstrapWorkspace {
                        id: ws_id,
                        name: "Encrypted WS".to_string(),
                        slug: Some("encrypted-ws".to_string()),
                        role: "owner".to_string(),
                        genesis_hash: genesis_arr,
                    }],
                }),
            };
            convex_ok(serde_json::to_value(complete).unwrap())
        }
        other => convex_err(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            &format!("unknown rpc {other}"),
        ),
    }
}

async fn handle_pairing_describe(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    Json(body): Json<Value>,
) -> Response<axum::body::Body> {
    let guard = st.lock();
    let mut response = Response::builder();
    if let Some(bucket) = guard.content_bucket {
        response = response.header("X-Lody-E2EE-Content-Bucket", bucket);
    }
    response
        .body(axum::body::Body::from(
            json!({
                "pairingSessionId": body["pairingSessionId"],
                "accountEmail": null,
                "workspaceName": null,
            })
            .to_string(),
        ))
        .unwrap()
}

async fn handle_pairing_claim(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    Json(body): Json<Value>,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    let psid = body
        .get("pairingSessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let material: LocalE2eePrepareResponseV2 =
        serde_json::from_value(body.get("material").cloned().unwrap()).expect("material");
    let genesis_arr: [u8; 32] = from_hex(&guard.genesis_hash).unwrap().try_into().unwrap();
    let psid_arr: [u8; 16] = from_hex(&psid).unwrap().try_into().unwrap();
    let sess = guard
        .pairing_sessions
        .get_mut(&psid)
        .expect("known session");
    let mac = remote_machine_claim_mac_v1(&sess.claim_secret, &psid_arr, &genesis_arr, &material)
        .unwrap();
    assert_eq!(body["claimMac"], to_lower_hex(&mac));
    if let Some(previous) = &sess.material {
        assert_eq!(previous, &material);
        assert_eq!(sess.claim_mac, Some(mac));
    } else {
        sess.material = Some(material);
        sess.claim_mac = Some(mac);
        sess.status = RemoteMachinePairingState::Claimed;
    }
    let genesis_hex = guard.genesis_hash.clone();
    let prev_hash: [u8; 32] = from_hex(guard.record_hashes.last().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    struct PendingAdmitRecord {
        rec: Vec<u8>,
        rec_hash: String,
        epoch: u32,
        recip_hex: String,
        sender_hex: String,
        frame_hex: String,
        cred_hash: [u8; 32],
    }
    let mut admit_record: Option<PendingAdmitRecord> = None;
    let reply_opt = {
        if let Some(sess) = guard.pairing_sessions.get_mut(&psid) {
            sess.claim_polls += 1;
            if sess.status == RemoteMachinePairingState::Claimed
                && sess.claim_polls >= sess.admit_on_poll
            {
                let mat = sess.material.clone().expect("material after claim");
                let profile = ProtocolProfile::LODY_V1;
                let (ev_fields, ev_digest) =
                    decode_and_verify_device_evidence(&mat.possession_evidence)
                        .expect("verify machine evidence");
                let dev_id = mat.device_id;
                let mut rng = OsCryptoRng;
                let ledger_kb = LedgerKeyBundle::from_parts(
                    &ev_fields.key_bundle.control_public_key,
                    &ev_fields.key_bundle.signing_public_key,
                    &ev_fields.key_bundle.encryption_public_key,
                    &ev_fields.key_bundle.transport_public_key,
                )
                .expect("ledger key bundle");
                let op = Operation::AdmitDevice {
                    kind: DeviceKind::Machine,
                    key_bundle: ledger_kb,
                    possession_digest: ev_digest,
                    machine_id: Some(mat.machine_id.clone()),
                    replaces: None,
                };
                let (rec, rec_hash) = sign_ordinary_record_with_rng(
                    &sess.owner_secrets.signature_seed,
                    &sess.owner_device_id,
                    &prev_hash,
                    &op,
                    &mut rng,
                    &profile,
                )
                .expect("sign AdmitDevice");
                let ctx = EpochEnvelopeContext {
                    genesis: from_hex(&genesis_hex).unwrap().try_into().unwrap(),
                    epoch: 0,
                    sender_device_id: sess.owner_device_id,
                    recipient_device_id: dev_id,
                };
                let frame = seal_epoch_envelope_with_rng(
                    &ctx,
                    &profile,
                    &sess.owner_secrets.signature_seed,
                    &ev_fields.key_bundle.encryption_public_key,
                    &sess.epoch_0_key,
                    Some(&sess.epoch_0_commitment),
                    &mut rng,
                )
                .expect("seal epoch 0 envelope");
                sess.status = RemoteMachinePairingState::Admitted;
                admit_record = Some(PendingAdmitRecord {
                    rec,
                    rec_hash: to_lower_hex(&rec_hash),
                    epoch: 0,
                    recip_hex: to_lower_hex(&dev_id),
                    sender_hex: to_lower_hex(&sess.owner_device_id),
                    frame_hex: to_lower_hex(&frame),
                    cred_hash: mat.credential_hash,
                });
            }
            let psid_bytes: [u8; 16] = from_hex(&psid).unwrap().try_into().unwrap();
            Some(
                serde_json::to_value(RemoteMachineStatusV2 {
                    pairing_session_id: psid_bytes,
                    status: sess.status,
                    expires_at: sess.expires_at,
                    material: sess.material.clone(),
                    no_admission_reserved: None,
                    location: None,
                    claim_mac: sess.claim_mac,
                })
                .unwrap(),
            )
        } else {
            None
        }
    };
    if let Some(adm) = admit_record {
        guard.records.push(adm.rec);
        guard.record_hashes.push(adm.rec_hash);
        guard
            .mailboxes
            .push((adm.epoch, adm.recip_hex, adm.sender_hex, adm.frame_hex));
        guard.admitted_credential_hashes.push(adm.cred_hash);
    }
    let reply = reply_opt.expect("session status");
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(
            serde_json::to_string(&reply).unwrap(),
        ))
        .unwrap()
}

async fn handle_streams_put(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    guard
        .stream_requests
        .push(("PUT".to_string(), bucket.clone(), stream_id.clone()));
    if guard.reject_plaintext_bucket && bucket == "lody" {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(axum::body::Body::from("plaintext bucket forbidden"))
            .unwrap();
    }
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .unwrap();
    }
    let ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let key = (bucket, stream_id);
    if guard.streams.contains_key(&key) {
        return Response::builder()
            .status(StatusCode::CONFLICT)
            .body(axum::body::Body::empty())
            .unwrap();
    }
    guard.streams.insert(
        key,
        StreamSlot {
            content_type: ct,
            chunks: Vec::new(),
            total_bytes: 0,
        },
    );
    Response::builder()
        .status(StatusCode::CREATED)
        .body(axum::body::Body::empty())
        .unwrap()
}

async fn handle_streams_head(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    guard
        .stream_requests
        .push(("HEAD".to_string(), bucket.clone(), stream_id.clone()));
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .unwrap();
    }
    let Some(slot) = guard.streams.get(&(bucket, stream_id)) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(axum::body::Body::empty())
            .unwrap();
    };
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", slot.content_type.clone())
        .body(axum::body::Body::empty())
        .unwrap()
}

async fn handle_streams_post(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    guard
        .stream_requests
        .push(("POST".to_string(), bucket.clone(), stream_id.clone()));
    if guard.reject_plaintext_bucket && bucket == "lody" {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(axum::body::Body::from("plaintext bucket forbidden"))
            .unwrap();
    }
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .unwrap();
    }
    let key = (bucket, stream_id);
    let slot = guard.streams.entry(key).or_insert_with(|| StreamSlot {
        content_type: headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string(),
        chunks: Vec::new(),
        total_bytes: 0,
    });
    slot.total_bytes += body.len();
    slot.chunks.push(body.to_vec());
    let next = format!("{:020}", slot.total_bytes);
    Response::builder()
        .status(StatusCode::OK)
        .header("Stream-Next-Offset", next)
        .body(axum::body::Body::empty())
        .unwrap()
}

async fn handle_streams_get(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    Query(query): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    guard
        .stream_requests
        .push(("GET".to_string(), bucket.clone(), stream_id.clone()));
    if guard.reject_plaintext_bucket && bucket == "lody" {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(axum::body::Body::from("plaintext bucket forbidden"))
            .unwrap();
    }
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .unwrap();
    }
    let live = query.get("live").map(String::as_str).unwrap_or("");
    let Some(slot) = guard.streams.get(&(bucket, stream_id)) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(axum::body::Body::empty())
            .unwrap();
    };
    let next = format!("{:020}", slot.total_bytes);
    if live == "sse" {
        let mut sse_body = String::new();
        while let Some((ev_type, data)) = guard.sse_scripted_events.pop_front() {
            sse_body.push_str(&format!("event: {ev_type}\ndata: {data}\n\n"));
        }
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "text/event-stream")
            .header("Date", guard.authenticated_date_header.clone())
            .header(
                "Stream-Server-Time-Ms",
                guard.authenticated_server_time_ms.to_string(),
            )
            .header("Stream-Next-Offset", next)
            .body(axum::body::Body::from(sse_body))
            .unwrap();
    }
    if slot.content_type.contains("application/json") {
        let items: Vec<Value> = slot
            .chunks
            .iter()
            .filter_map(|c| serde_json::from_slice::<Value>(c).ok())
            .collect();
        let body_bytes = serde_json::to_vec(&items).unwrap();
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/json")
            .header("Date", guard.authenticated_date_header.clone())
            .header(
                "Stream-Server-Time-Ms",
                guard.authenticated_server_time_ms.to_string(),
            )
            .header("Stream-Next-Offset", next)
            .header("Stream-Up-To-Date", "true")
            .body(axum::body::Body::from(body_bytes))
            .unwrap();
    }
    let merged: Vec<u8> = slot.chunks.iter().flatten().copied().collect();
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", slot.content_type.clone())
        .header("Date", guard.authenticated_date_header.clone())
        .header("Stream-Next-Offset", next)
        .header("Stream-Up-To-Date", "true")
        .body(axum::body::Body::from(merged))
        .unwrap()
}

async fn spawn_mock_cloud(
    state: Arc<Mutex<MockCloudState>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route("/api/{kind}", post(handle_convex_rpc))
        .route(
            "/api/e2ee/machine-pairing/describe",
            post(handle_pairing_describe),
        )
        .route(
            "/api/e2ee/machine-pairing/claim",
            post(handle_pairing_claim),
        )
        .route(
            "/ds/{bucket}/{stream_id}",
            get(handle_streams_get)
                .put(handle_streams_put)
                .head(handle_streams_head)
                .post(handle_streams_post),
        )
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, app).await {
            eprintln!("mock e2ee cloud server error: {err}");
        }
    });
    (origin, handle)
}

fn build_test_profile(origin: &str) -> ServerProfile {
    let profile = ServerProfile {
        server_id: ServerId("loopback-e2ee".to_string()),
        server_origin: origin.to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "loopback-e2ee".to_string(),
            control_api_url: origin.to_string(),
            auth_issuer_url: origin.to_string(),
            site_origin: Some(origin.to_string()),
            auth_methods: Vec::new(),
            streams_sync_url: Some(origin.to_string()),
            blob_service_url: Some(origin.to_string()),
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([PlatformCapability::CloudSync]),
                rpc_secret_v2: true,
            },
        },
        network: BackendNetworkPolicy::default(),
    };
    profile.validate().unwrap();
    profile
}

#[derive(Default)]
struct RecordingKeyringBridge {
    applied: Mutex<BTreeMap<String, Vec<NamespaceKeyringState>>>,
    cleared: Mutex<Vec<String>>,
    dropped: Mutex<Vec<String>>,
    fail_next_drop: AtomicBool,
}

#[async_trait]
impl E2eeKeyringBridgePort for RecordingKeyringBridge {
    async fn apply_state(
        &self,
        workspace_id: &str,
        state: &NamespaceKeyringState,
    ) -> PortResult<()> {
        self.applied
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .push(state.clone());
        Ok(())
    }

    async fn clear_namespace(&self, workspace_id: &str) -> PortResult<()> {
        self.cleared.lock().push(workspace_id.to_string());
        Ok(())
    }

    async fn drop_namespace_fail_closed(&self, workspace_id: &str) -> PortResult<()> {
        if self.fail_next_drop.swap(false, Ordering::SeqCst) {
            return Err(PortError::retryable(
                "simulated transient sqlite busy during drop",
                None,
            ));
        }
        self.dropped.lock().push(workspace_id.to_string());
        Ok(())
    }

    async fn install_at_rest_key(
        &self,
        _workspace_id: &str,
        _key: zeroize::Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        Ok(())
    }

    fn forget_at_rest_key(&self, _workspace_id: &str) {}
}

struct OwnerGroupFixture {
    owner_secrets: NodeDeviceSecrets,
    owner_device_id: [u8; 32],
    membership_id: [u8; 16],
    genesis_hash: [u8; 32],
    records: Vec<Vec<u8>>,
    record_hashes: Vec<[u8; 32]>,
    epoch_keys: BTreeMap<u32, [u8; 32]>,
    epoch_commitments: BTreeMap<u32, [u8; 32]>,
}

fn new_owner_group(account_id: &str) -> OwnerGroupFixture {
    let profile = ProtocolProfile::LODY_V1;
    let owner_secrets = NodeDeviceSecrets {
        transport_seed: *random_bytes::<32>().unwrap(),
        encryption_seed: *random_bytes::<32>().unwrap(),
        signature_seed: *random_bytes::<32>().unwrap(),
    };
    let identity = owner_secrets.derive_identity(&profile).unwrap();
    let kb = LedgerKeyBundle::from_parts(
        &identity.control_public_key,
        &identity.signing_public_key,
        &identity.encryption_public_key,
        &identity.transport_public_key,
    )
    .unwrap();
    let membership_id = *random_bytes::<16>().unwrap();
    let user_id: [u8; 32] = Sha256::digest(account_id.as_bytes()).into();
    let ep0_key = *random_bytes::<32>().unwrap();
    let comm0 = commit_epoch_key(&[0u8; 32], 0, &ep0_key);
    let rnd = *random_bytes::<32>().unwrap();
    let (gen_rec, genesis_hash) = sign_genesis_record_with_rnd(
        &owner_secrets.signature_seed,
        &kb,
        &user_id,
        &membership_id,
        &comm0,
        &rnd,
        &profile,
    )
    .unwrap();
    let mut rng = OsCryptoRng;
    let (caps_rec, caps_hash) = sign_ordinary_record_with_rng(
        &owner_secrets.signature_seed,
        &identity.device_id,
        &genesis_hash,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2],
        },
        &mut rng,
        &profile,
    )
    .unwrap();

    let mut epoch_keys = BTreeMap::new();
    epoch_keys.insert(0, ep0_key);
    let mut epoch_commitments = BTreeMap::new();
    epoch_commitments.insert(0, comm0);

    OwnerGroupFixture {
        owner_secrets,
        owner_device_id: identity.device_id,
        membership_id,
        genesis_hash,
        records: vec![gen_rec, caps_rec],
        record_hashes: vec![genesis_hash, caps_hash],
        epoch_keys,
        epoch_commitments,
    }
}

impl OwnerGroupFixture {
    fn sign_op(&mut self, op: Operation) -> ([u8; 32], Vec<u8>) {
        let mut rng = OsCryptoRng;
        let prev_hash = *self.record_hashes.last().unwrap();
        let (rec, hash) = sign_ordinary_record_with_rng(
            &self.owner_secrets.signature_seed,
            &self.owner_device_id,
            &prev_hash,
            &op,
            &mut rng,
            &ProtocolProfile::LODY_V1,
        )
        .unwrap();
        self.records.push(rec.clone());
        self.record_hashes.push(hash);
        (hash, rec)
    }

    fn admit_prepared_machine(
        &mut self,
        prep: &LocalE2eePrepareResponseV2,
        cloud: &mut MockCloudState,
    ) -> ([u8; 32], Vec<u8>) {
        self.admit_prepared_machine_replacing(prep, None, cloud)
    }

    fn admit_prepared_machine_replacing(
        &mut self,
        prep: &LocalE2eePrepareResponseV2,
        replaces: Option<[u8; 32]>,
        cloud: &mut MockCloudState,
    ) -> ([u8; 32], Vec<u8>) {
        let (ev_fields, ev_digest) =
            decode_and_verify_device_evidence(&prep.possession_evidence).unwrap();
        let ledger_kb = LedgerKeyBundle::from_parts(
            &ev_fields.key_bundle.control_public_key,
            &ev_fields.key_bundle.signing_public_key,
            &ev_fields.key_bundle.encryption_public_key,
            &ev_fields.key_bundle.transport_public_key,
        )
        .unwrap();
        cloud.admitted_credential_hashes.push(prep.credential_hash);
        self.sign_op(Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: ledger_kb,
            possession_digest: ev_digest,
            machine_id: Some(prep.machine_id.clone()),
            replaces,
        })
    }

    fn mail_epoch_to_machine(
        &self,
        epoch: u32,
        prep: &LocalE2eePrepareResponseV2,
    ) -> (u32, String, String, String) {
        let profile = ProtocolProfile::LODY_V1;
        let (ev_fields, _) = decode_and_verify_device_evidence(&prep.possession_evidence).unwrap();
        let mut rng = OsCryptoRng;
        let ctx = EpochEnvelopeContext {
            genesis: self.genesis_hash,
            epoch,
            sender_device_id: self.owner_device_id,
            recipient_device_id: prep.device_id,
        };
        let frame = seal_epoch_envelope_with_rng(
            &ctx,
            &profile,
            &self.owner_secrets.signature_seed,
            &ev_fields.key_bundle.encryption_public_key,
            &self.epoch_keys[&epoch],
            Some(&self.epoch_commitments[&epoch]),
            &mut rng,
        )
        .unwrap();
        (
            epoch,
            to_lower_hex(&prep.device_id),
            to_lower_hex(&self.owner_device_id),
            to_lower_hex(&frame),
        )
    }

    fn rotate_epoch(&mut self, next_epoch: u32) -> (Vec<u8>, String) {
        self.publish_epoch(next_epoch, None)
    }

    fn publish_epoch(&mut self, next_epoch: u32, remove: Option<[u8; 16]>) -> (Vec<u8>, String) {
        let prev_epoch = next_epoch - 1;
        let prev_key = self.epoch_keys[&prev_epoch];
        let next_key = *random_bytes::<32>().unwrap();
        let next_comm = commit_epoch_key(&self.genesis_hash, next_epoch, &next_key);
        let mut rng = OsCryptoRng;
        let pkt = seal_history_packet_with_rng(
            &self.genesis_hash,
            next_epoch,
            None,
            &next_key,
            &prev_key,
            &mut rng,
        )
        .unwrap();
        self.epoch_keys.insert(next_epoch, next_key);
        self.epoch_commitments.insert(next_epoch, next_comm);
        let (hash, rec) = self.sign_op(match remove {
            Some(membership_id) => Operation::RemoveMemberAndPublishEpoch {
                membership_id,
                epoch: next_epoch,
                commitment: next_comm,
                previous_epoch_key: pkt,
            },
            None => Operation::PublishEpoch {
                epoch: next_epoch,
                commitment: next_comm,
                previous_epoch_key: pkt,
            },
        });
        (rec, to_lower_hex(&hash))
    }

    fn sync_into_cloud(&self, cloud: &mut MockCloudState) {
        cloud.records = self.records.clone();
        cloud.record_hashes = self.record_hashes.iter().map(|h| to_lower_hex(h)).collect();
    }

    fn owner_signing_pk(&self) -> [u8; P384_PK_LEN] {
        self.owner_secrets
            .derive_identity(&ProtocolProfile::LODY_V1)
            .unwrap()
            .signing_public_key
    }

    fn latest_checkpoint(&self) -> (u64, [u8; 32]) {
        (0, self.genesis_hash)
    }
}

fn prepare_request_json(
    machine_id: &str,
    account_id: &str,
    workspace_id: &str,
    owner: &OwnerGroupFixture,
    psid: [u8; 16],
) -> Value {
    let (ckpt_pos, ckpt_hash) = owner.latest_checkpoint();
    json!({
        "version": 2,
        "type": "prepare",
        "machineId": machine_id,
        "accountId": account_id,
        "workspaceId": workspace_id,
        "genesisHash": to_lower_hex(&owner.genesis_hash),
        "approverDeviceId": to_lower_hex(&owner.owner_device_id),
        "approverSigningPublicKey": hex::encode(owner.owner_signing_pk()),
        "checkpointPosition": ckpt_pos,
        "checkpointHash": to_lower_hex(&ckpt_hash),
        "membershipId": hex::encode(owner.membership_id),
        "pairingSessionId": hex::encode(psid),
    })
}

fn activate_request_json(
    machine_id: &str,
    account_id: &str,
    workspace_id: &str,
    owner: &OwnerGroupFixture,
    psid: [u8; 16],
    machine_device_id: [u8; 32],
) -> Value {
    let (ckpt_pos, ckpt_hash) = owner.latest_checkpoint();
    json!({
        "version": 2,
        "type": "activate",
        "machineId": machine_id,
        "accountId": account_id,
        "workspaceId": workspace_id,
        "genesisHash": to_lower_hex(&owner.genesis_hash),
        "approverDeviceId": to_lower_hex(&owner.owner_device_id),
        "approverSigningPublicKey": hex::encode(owner.owner_signing_pk()),
        "checkpointPosition": ckpt_pos,
        "checkpointHash": to_lower_hex(&ckpt_hash),
        "pairingSessionId": hex::encode(psid),
        "machineDeviceId": to_lower_hex(&machine_device_id),
    })
}

#[tokio::test]
async fn e2ee_controller_local_pairing_grace_upgrade_revocation_and_reset() {
    let tmp = tempfile::tempdir().unwrap();
    let account_id = "acc-e2ee-1";
    let ws_id = "ws_e2ee_1";
    let machine_id = "machine-e2ee-1";
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let mut owner = new_owner_group(account_id);
    let cloud = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "clerk-tok-1".to_string(),
        streams_token: "ec-tok-1".to_string(),
        workspace_id: ws_id.to_string(),
        account_id: account_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    let (origin, _srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();

    let bridge = Arc::new(RecordingKeyringBridge::default());
    let wipe_fence = Arc::new(LocalFsE2eeWipeFence::new(tmp.path()));

    let mut cfg = E2eeMachineControllerConfig::new(
        build_test_profile(&origin),
        tmp.path().to_path_buf(),
        machine_id,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    );
    cfg.custody_mode = ControllerCustodyMode::DeterministicDev;
    cfg.auth_token = Some("clerk-tok-1".to_string());
    cfg.keyring_bridge = Arc::clone(&bridge) as Arc<dyn E2eeKeyringBridgePort>;
    cfg.wipe_fence = Arc::clone(&wipe_fence) as Arc<dyn E2eeWipeFencePort>;
    let controller = Arc::new(E2eeMachineLifecycleController::new(cfg).unwrap());

    // 1. Prepare v2 + idempotent repeat + supersede old unpublished pairing session.
    let psid_old = [0x11u8; 16];
    let psid_new = [0x22u8; 16];
    let prep_old_req = prepare_request_json(machine_id, account_id, ws_id, &owner, psid_old);
    let prep_old_1 = controller
        .handle_local_pairing(prep_old_req.clone())
        .await
        .unwrap();
    let prep_old_2 = controller
        .handle_local_pairing(prep_old_req.clone())
        .await
        .unwrap();
    assert_eq!(prep_old_1, prep_old_2);
    assert_eq!(prep_old_1["type"], "prepare");

    let prep_new_req = prepare_request_json(machine_id, account_id, ws_id, &owner, psid_new);
    let prep_new_val = controller.handle_local_pairing(prep_new_req).await.unwrap();
    let prep_new: LocalE2eePrepareResponseV2 =
        serde_json::from_value(prep_new_val.clone()).unwrap();

    // Older session now yields prepare-superseded and refuses activate.
    let old_superseded = controller.handle_local_pairing(prep_old_req).await.unwrap();
    assert_eq!(old_superseded["type"], "prepare-superseded");
    assert_eq!(old_superseded["pairingSessionId"], hex::encode(psid_old));

    // 2. Owner admits machine device and delivers epoch 0 key, then activate.
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep_new, &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep_new));
    }
    let act_req = activate_request_json(
        machine_id,
        account_id,
        ws_id,
        &owner,
        psid_new,
        prep_new.device_id,
    );
    let act_res = controller.handle_local_pairing(act_req).await.unwrap();
    assert_eq!(act_res, json!({ "ok": true, "type": "activate" }));

    assert!(matches!(
        controller.mount_state(ws_id),
        E2eeWorkspaceMountState::Unlocked {
            active_epoch: 0,
            sealing_held: false,
            ..
        }
    ));
    controller
        .verify_machine_registration(ws_id, machine_id)
        .await
        .unwrap();
    assert!(
        controller
            .verify_machine_registration(ws_id, "other-host")
            .await
            .is_err()
    );
    let retained = read_retained_binding(tmp.path(), account_id, ws_id)
        .unwrap()
        .expect("binding.json persisted");
    assert_eq!(retained.genesis_hash, to_lower_hex(&owner.genesis_hash));

    // Verify Keyring bridge received Unlocked state with epoch 0.
    {
        let applied_states = bridge.applied.lock();
        let last_keyring = applied_states[ws_id].last().expect("keyring applied");
        assert_eq!(last_keyring.epoch_keys.len(), 1);
        assert_eq!(last_keyring.epoch_keys[0].0.0, 0);
        assert!(!last_keyring.sealing_held);
        assert!(!last_keyring.receiving_held);
    }

    // Verify verified_ledger_snapshot and doctor_summary (zero secrets!).
    let snap = controller
        .verified_ledger_snapshot(ws_id)
        .await
        .unwrap()
        .expect("verified ledger snapshot");
    assert_eq!(snap.ledger.epoch, 0);
    assert!(snap.can_seal_writes);
    let doctor = controller.doctor_summary();
    let doctor_str = doctor.to_string();
    assert!(!doctor_str.contains(&to_lower_hex(&owner.epoch_keys[&0])));
    assert!(!doctor_str.contains(&hex::encode(owner.owner_secrets.signature_seed)));

    // 3. Epoch rotation without epoch 1 envelope -> 15m write grace -> sealing_held -> restored!
    owner.rotate_epoch(1);
    owner.sync_into_cloud(&mut cloud.lock());
    let grace_active = controller.sync_workspace_e2ee(ws_id).await.unwrap();
    assert_eq!(
        grace_active,
        E2eeWorkspaceMountState::Unlocked {
            genesis_hash: owner.genesis_hash,
            active_epoch: 1,
            sealing_held: false,
        }
    );

    // Advance deterministic clock past 15-minute write grace (NO sleep!).
    clock.advance_ms(EPOCH_WRITE_GRACE_MS + 1);
    let grace_expired = controller.sync_workspace_e2ee(ws_id).await.unwrap();
    assert_eq!(
        grace_expired,
        E2eeWorkspaceMountState::Unlocked {
            genesis_hash: owner.genesis_hash,
            active_epoch: 1,
            sealing_held: true,
        }
    );
    assert!(controller.allows_remote_pulls(ws_id).unwrap());
    assert!(bridge.applied.lock()[ws_id].last().unwrap().sealing_held);

    // Deliver epoch 1 envelope -> sealing_held clears!
    cloud
        .lock()
        .mailboxes
        .push(owner.mail_epoch_to_machine(1, &prep_new));
    let restored = controller.sync_workspace_e2ee(ws_id).await.unwrap();
    assert_eq!(
        restored,
        E2eeWorkspaceMountState::Unlocked {
            genesis_hash: owner.genesis_hash,
            active_epoch: 1,
            sealing_held: false,
        }
    );

    // 4. Local reset-identity after LocalDataIncompatible clears binding & restores Unpaired -> re-pair.
    let incompat = controller
        .mark_local_data_incompatible(account_id, ws_id)
        .unwrap();
    assert!(matches!(
        incompat,
        E2eeWorkspaceMountState::LocalDataIncompatible { .. }
    ));
    assert!(!controller.allows_remote_pulls(ws_id).unwrap());
    assert!(
        controller
            .verify_machine_registration(ws_id, machine_id)
            .await
            .is_err()
    );

    let reset_id = "11111111-2222-4333-8444-555566667777";
    let reset_res = controller
        .handle_local_reset_identity(json!({
            "machineId": machine_id,
            "accountId": account_id,
            "workspaceId": ws_id,
            "resetId": reset_id,
        }))
        .await
        .unwrap();
    assert_eq!(reset_res["ok"], true);
    assert!(reset_res["archive"].as_str().is_some());
    assert!(
        read_retained_binding(tmp.path(), account_id, ws_id)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        controller.mount_state(ws_id),
        E2eeWorkspaceMountState::Unpaired
    );

    // Re-pair after reset -> cleanly reaches Unlocked!
    let psid_re = [0x33u8; 16];
    let prep_re_val = controller
        .handle_local_pairing(prepare_request_json(
            machine_id, account_id, ws_id, &owner, psid_re,
        ))
        .await
        .unwrap();
    let prep_re: LocalE2eePrepareResponseV2 = serde_json::from_value(prep_re_val).unwrap();
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine_replacing(&prep_re, Some(prep_new.device_id), &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(1, &prep_re));
    }
    controller
        .handle_local_pairing(activate_request_json(
            machine_id,
            account_id,
            ws_id,
            &owner,
            psid_re,
            prep_re.device_id,
        ))
        .await
        .unwrap();
    assert!(matches!(
        controller.mount_state(ws_id),
        E2eeWorkspaceMountState::Unlocked {
            active_epoch: 1,
            sealing_held: false,
            ..
        }
    ));

    // 5. Unsupported capability -> UpgradeRequired halts pulls & evicts keyring.
    owner.sign_op(Operation::DeclareCapabilities {
        capabilities: vec![99],
    });
    owner.sync_into_cloud(&mut cloud.lock());
    let upgraded_halt = controller.sync_workspace_e2ee(ws_id).await.unwrap();
    assert!(matches!(
        upgraded_halt,
        E2eeWorkspaceMountState::UpgradeRequired { .. }
    ));
    assert!(!controller.allows_remote_pulls(ws_id).unwrap());

    // 6. Test fail-closed revocation erasure + drop failure retry -> removed.json!
    let ws_revoke = "ws_e2ee_revoke";
    let mut owner_rev = new_owner_group(account_id);
    let psid_rev = [0x44u8; 16];
    let cloud_rev = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "clerk-tok-1".to_string(),
        streams_token: "ec-tok-1".to_string(),
        workspace_id: ws_revoke.to_string(),
        account_id: account_id.to_string(),
        genesis_hash: to_lower_hex(&owner_rev.genesis_hash),
        ..Default::default()
    }));
    owner_rev.sync_into_cloud(&mut cloud_rev.lock());
    let (origin_rev, _srv_rev) = spawn_mock_cloud(Arc::clone(&cloud_rev)).await;
    cloud_rev.lock().gateway_origin = origin_rev.clone();

    let mut cfg_rev = E2eeMachineControllerConfig::new(
        build_test_profile(&origin_rev),
        tmp.path().to_path_buf(),
        machine_id,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    );
    cfg_rev.custody_mode = ControllerCustodyMode::DeterministicDev;
    cfg_rev.auth_token = Some("clerk-tok-1".to_string());
    cfg_rev.keyring_bridge = Arc::clone(&bridge) as Arc<dyn E2eeKeyringBridgePort>;
    cfg_rev.wipe_fence = Arc::clone(&wipe_fence) as Arc<dyn E2eeWipeFencePort>;
    let ctrl_rev = E2eeMachineLifecycleController::new(cfg_rev).unwrap();

    let prep_rev: LocalE2eePrepareResponseV2 = serde_json::from_value(
        ctrl_rev
            .handle_local_pairing(prepare_request_json(
                machine_id, account_id, ws_revoke, &owner_rev, psid_rev,
            ))
            .await
            .unwrap(),
    )
    .unwrap();
    {
        let mut g = cloud_rev.lock();
        owner_rev.admit_prepared_machine(&prep_rev, &mut g);
        owner_rev.sync_into_cloud(&mut g);
        g.mailboxes
            .push(owner_rev.mail_epoch_to_machine(0, &prep_rev));
    }
    ctrl_rev
        .handle_local_pairing(activate_request_json(
            machine_id,
            account_id,
            ws_revoke,
            &owner_rev,
            psid_rev,
            prep_rev.device_id,
        ))
        .await
        .unwrap();

    // Revoke device on ledger & fail first drop_namespace_fail_closed -> pending_wipe persists, removed.json absent!
    let ep1_key = *random_bytes::<32>().unwrap();
    let comm1 = commit_epoch_key(&owner_rev.genesis_hash, 1, &ep1_key);
    let mut rng = OsCryptoRng;
    let pkt1 = seal_history_packet_with_rng(
        &owner_rev.genesis_hash,
        1,
        None,
        &ep1_key,
        &owner_rev.epoch_keys[&0],
        &mut rng,
    )
    .unwrap();
    owner_rev.sign_op(Operation::RevokeDeviceAndPublishEpoch {
        target: prep_rev.device_id,
        epoch: 1,
        commitment: comm1,
        previous_epoch_key: pkt1,
    });
    owner_rev.sync_into_cloud(&mut cloud_rev.lock());

    bridge.fail_next_drop.store(true, Ordering::SeqCst);
    let wipe_err = ctrl_rev.sync_workspace_e2ee(ws_revoke).await.unwrap_err();
    assert_eq!(wipe_err.kind, PortErrorKind::Unavailable);
    // Drop failed -> pending_wipe stays intact for retry, removed.json NOT created yet!
    let pending_list = wipe_fence.list_pending_wipes().await;
    assert!(
        pending_list
            .iter()
            .any(|entry| matches!(entry, Ok(p) if p.workspace_id == ws_revoke))
    );
    assert!(!wipe_fence.is_removed(account_id, ws_revoke).await.unwrap());
    assert!(!ctrl_rev.allows_remote_pulls(ws_revoke).unwrap());

    // Retry via resume_pending_wipes() -> finishes drop, deletes custody/binding, writes removed.json!
    let resumed = ctrl_rev.resume_pending_wipes().await;
    assert_eq!(resumed, vec![ws_revoke.to_string()]);
    assert!(wipe_fence.list_pending_wipes().await.is_empty());
    assert!(wipe_fence.is_removed(account_id, ws_revoke).await.unwrap());
    assert!(
        read_retained_binding(tmp.path(), account_id, ws_revoke)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        ctrl_rev.mount_state(ws_revoke),
        E2eeWorkspaceMountState::Removed
    );
}

/// A paired machine whose ledger reads can be made to fail.
struct LedgerReadFixture {
    tmp: tempfile::TempDir,
    clock: Arc<VirtualClock>,
    cloud: Arc<Mutex<MockCloudState>>,
    origin: String,
    owner: OwnerGroupFixture,
    prepared: LocalE2eePrepareResponseV2,
    controller: Arc<E2eeMachineLifecycleController>,
}

const LEDGER_READ_WS: &str = "ws_e2ee_reads";

impl LedgerReadFixture {
    async fn new() -> Self {
        Self::with_profile(|_, _| {}).await
    }

    async fn with_profile(seed: impl FnOnce(&std::path::Path, &OwnerGroupFixture)) -> Self {
        let account_id = "acc-e2ee-reads";
        let machine_id = "machine-e2ee-reads";
        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let mut owner = new_owner_group(account_id);
        let cloud = Arc::new(Mutex::new(MockCloudState {
            expected_auth_token: "clerk-tok-1".to_string(),
            workspace_id: LEDGER_READ_WS.to_string(),
            account_id: account_id.to_string(),
            genesis_hash: to_lower_hex(&owner.genesis_hash),
            ..Default::default()
        }));
        owner.sync_into_cloud(&mut cloud.lock());
        let (origin, _srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
        let dir = identity_directory(tmp.path(), account_id, LEDGER_READ_WS).unwrap();
        seed(&dir, &owner);
        let controller = Self::start_controller(&tmp, &clock, &origin);
        let psid = [0x44u8; 16];
        let prepared = controller
            .handle_local_pairing(prepare_request_json(
                machine_id,
                account_id,
                LEDGER_READ_WS,
                &owner,
                psid,
            ))
            .await
            .unwrap();
        let prepared: LocalE2eePrepareResponseV2 = serde_json::from_value(prepared).unwrap();
        {
            let mut cloud = cloud.lock();
            owner.admit_prepared_machine(&prepared, &mut cloud);
            owner.sync_into_cloud(&mut cloud);
            cloud
                .mailboxes
                .push(owner.mail_epoch_to_machine(0, &prepared));
        }
        controller
            .handle_local_pairing(activate_request_json(
                machine_id,
                account_id,
                LEDGER_READ_WS,
                &owner,
                psid,
                prepared.device_id,
            ))
            .await
            .unwrap();
        controller
            .sync_workspace_e2ee(LEDGER_READ_WS)
            .await
            .unwrap();
        Self {
            tmp,
            clock,
            cloud,
            origin,
            owner,
            prepared,
            controller,
        }
    }

    fn start_controller(
        tmp: &tempfile::TempDir,
        clock: &Arc<VirtualClock>,
        origin: &str,
    ) -> Arc<E2eeMachineLifecycleController> {
        let mut cfg = E2eeMachineControllerConfig::new(
            build_test_profile(origin),
            tmp.path().to_path_buf(),
            "machine-e2ee-reads",
            Arc::clone(clock) as Arc<dyn ClockPort>,
        );
        cfg.custody_mode = ControllerCustodyMode::DeterministicDev;
        cfg.auth_token = Some("clerk-tok-1".to_string());
        Arc::new(E2eeMachineLifecycleController::new(cfg).unwrap())
    }

    fn finished_reads(&self) -> u64 {
        self.controller
            .ledger_authority()
            .finished_reads(&WorkspaceId(LEDGER_READ_WS.into()), self.owner.genesis_hash)
    }

    fn basis(&self) -> Option<AuthorityBasis> {
        self.controller
            .ledger_authority()
            .basis_after_read(&WorkspaceId(LEDGER_READ_WS.into()), self.owner.genesis_hash)
    }

    /// Reads the latest ledger. `Some(true)` means work goes on under the old ledger.
    async fn read(&self) -> Option<bool> {
        self.controller.read_latest_ledger(LEDGER_READ_WS).await;
        self.basis().map(|basis| basis.is_relaxed())
    }

    fn fail_history(&self, status: StatusCode, body: Value) {
        self.cloud.lock().history_failure = Some((status, body));
    }

    fn outage(&self) {
        self.fail_history(StatusCode::SERVICE_UNAVAILABLE, json!("upstream down"));
    }
}

fn ts_originals(
    id_dir: &std::path::Path,
    account_id: &str,
    ws_id: &str,
    machine_id: &str,
    owner: &OwnerGroupFixture,
) -> [(std::path::PathBuf, Vec<u8>); 4] {
    let genesis = hex::encode(owner.genesis_hash);
    let ts_boot = MachineBootstrapV2::sign(
        UnsignedMachineBootstrapV2 {
            account_id: account_id.into(),
            workspace_id: ws_id.into(),
            genesis_hash: owner.genesis_hash,
            device_id: owner.owner_device_id,
            machine_id: machine_id.into(),
            deployment_url: "https://convex.lody.invalid".into(),
            ingress_url: Some("https://app.lody.invalid".into()),
        },
        &SignatureSeed::from_bytes(owner.owner_secrets.signature_seed),
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();
    let binding = json!({"workspaceId":ws_id, "genesisHash":genesis});
    let activation = json!({
        "genesisHash":genesis,
        "signingPublicKey":hex::encode(owner.owner_secrets.derive_identity(&ProtocolProfile::LODY_V1).unwrap().control_public_key),
    });
    [
        (
            id_dir.join("remote-bootstrap.json"),
            serde_json::to_vec(&ts_boot).unwrap(),
        ),
        (
            id_dir.join("binding.json"),
            serde_json::to_vec(&binding).unwrap(),
        ),
        (
            id_dir.join("activation.json"),
            serde_json::to_vec(&activation).unwrap(),
        ),
        (
            id_dir.join(format!("custody/{genesis}.machine.device")),
            b"opaque TS original".to_vec(),
        ),
    ]
}

#[tokio::test]
async fn local_pairing_after_ts_restores_the_rust_device_and_preserves_ts_files() {
    let machine = "machine-e2ee-reads";
    let account = "acc-e2ee-reads";
    let mut originals = Vec::new();
    let fx = LedgerReadFixture::with_profile(|dir, owner| {
        std::fs::create_dir_all(dir.join("custody")).unwrap();
        originals = ts_originals(dir, account, LEDGER_READ_WS, machine, owner).into();
        for (path, bytes) in &originals {
            std::fs::write(path, bytes).unwrap();
        }
    })
    .await;
    fx.controller
        .verify_machine_registration(LEDGER_READ_WS, machine)
        .await
        .unwrap();
    drop(fx.controller);
    let restart = || LedgerReadFixture::start_controller(&fx.tmp, &fx.clock, &fx.origin);
    let restored = restart();
    assert_eq!(
        restored.restore_persisted_workspaces().await,
        [LEDGER_READ_WS]
    );
    assert_eq!(
        restored.workspace_device_id(LEDGER_READ_WS),
        Some(fx.prepared.device_id)
    );
    restored
        .verify_machine_registration(LEDGER_READ_WS, machine)
        .await
        .unwrap();
    for (path, bytes) in originals {
        assert_eq!(std::fs::read(&path).unwrap(), bytes, "overwrote {path:?}");
    }
    let dir = identity_directory(fx.tmp.path(), account, LEDGER_READ_WS).unwrap();
    let receipt = dir.join("rust-activation.json");
    let mut activation: Value = serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
    activation["deviceId"] = json!(hex::encode(fx.owner.owner_device_id));
    std::fs::write(&receipt, activation.to_string()).unwrap();
    assert!(
        restored
            .verify_machine_registration(LEDGER_READ_WS, machine)
            .await
            .is_err()
    );
    assert!(restart().restore_persisted_workspaces().await.is_empty());
}

#[tokio::test]
async fn pre_upgrade_local_activation_with_ts_custody_needs_no_remote_bootstrap() {
    let fx = LedgerReadFixture::new().await;
    drop(fx.controller);
    let dir = identity_directory(fx.tmp.path(), "acc-e2ee-reads", LEDGER_READ_WS).unwrap();
    let index = fx.tmp.path().join("e2ee/controller-index.json");
    let mut old: Value = serde_json::from_slice(&std::fs::read(&index).unwrap()).unwrap();
    old["workspaces"][LEDGER_READ_WS]
        .as_object_mut()
        .unwrap()
        .remove("pairingProof");
    std::fs::write(index, old.to_string()).unwrap();
    let genesis = hex::encode(fx.owner.genesis_hash);
    std::fs::write(dir.join(format!("custody/{genesis}.machine.device")), b"TS").unwrap();
    let restarted = LedgerReadFixture::start_controller(&fx.tmp, &fx.clock, &fx.origin);
    assert_eq!(
        restarted.restore_persisted_workspaces().await,
        [LEDGER_READ_WS]
    );
    restarted
        .verify_machine_registration(LEDGER_READ_WS, "machine-e2ee-reads")
        .await
        .unwrap();
}

#[tokio::test]
async fn machine_receives_a_committed_removal_epoch_before_mailbox_delivery() {
    let mut fx = LedgerReadFixture::new().await;
    let ws = LEDGER_READ_WS;
    let member = new_owner_group("departing-member");
    let identity = member
        .owner_secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .unwrap();
    fx.owner.sign_op(Operation::AdmitMember {
        membership_id: member.membership_id,
        request: MemberAdmission {
            request_id: [0x44; 16],
            user_id: [0x45; 32],
            key_bundle: LedgerKeyBundle::from_parts(
                &identity.control_public_key,
                &identity.signing_public_key,
                &identity.encryption_public_key,
                &identity.transport_public_key,
            )
            .unwrap(),
            expires_at: None,
            possession_digest: [0x46; 32],
        },
    });
    fx.owner.sync_into_cloud(&mut fx.cloud.lock());
    fx.controller.sync_workspace_e2ee(ws).await.unwrap();

    let (record, hash) = fx.owner.publish_epoch(1, Some(member.membership_id));
    let (_, recipient, _, frame) = fx.owner.mail_epoch_to_machine(1, &fx.prepared);
    let staged = json!({
        "genesis": hex::encode(fx.owner.genesis_hash), "epoch": 1,
        "commitment": hex::encode(fx.owner.epoch_commitments[&1]),
        "recordHash": hash, "recordHex": hex::encode(record),
        "envelopes": [{"recipient": recipient, "frameHex": frame}],
    });
    // Staging precedes publication. It cannot by itself install a key.
    fx.cloud.lock().staged_group = staged.clone();
    fx.controller.sync_workspace_e2ee(ws).await.unwrap();
    assert!(fx.controller.workspace_epoch_key(ws, 1).unwrap().is_none());

    // A second row with a mismatched recipient invalidates the group, even when
    // the machine's row would open. The verified removal still takes effect.
    fx.cloud.lock().staged_group["envelopes"]
        .as_array_mut()
        .unwrap()
        .push(json!({"recipient": hex::encode(fx.owner.owner_device_id), "frameHex": frame}));
    fx.owner.sync_into_cloud(&mut fx.cloud.lock());
    fx.controller.sync_workspace_e2ee(ws).await.unwrap();
    let grace = &fx.controller.doctor_summary()["workspaces"][0];
    assert_eq!(grace["activeEpoch"], 1);
    assert_eq!(grace["allowsWrites"], true);
    assert_eq!(grace["installedEpochs"], json!([0]));
    assert!(grace["writeGraceDeadlineMs"].is_number());
    assert_eq!(grace["currentKeyPending"], true);

    fx.cloud.lock().staged_group = staged;
    fx.controller.sync_workspace_e2ee(ws).await.unwrap();
    let doctor = fx.controller.doctor_summary();
    let status = &doctor["workspaces"][0];
    assert_eq!(status["activeEpoch"], 1);
    assert_eq!(status["allowsWrites"], true);
    assert_eq!(
        status["installedEpochs"],
        json!([0, 1]),
        "active epoch alone can mean old-key grace"
    );
    assert_eq!(status["writeGraceDeadlineMs"], Value::Null);
    assert_eq!(status["currentKeyPending"], false);
    let view = fx
        .controller
        .verified_ledger_snapshot_sync(ws)
        .unwrap()
        .unwrap()
        .ledger_view
        .unwrap();
    assert_eq!(
        view.classify_device(&identity.device_id),
        DeviceStatus::MemberRemoved
    );
    assert!(
        view.historical_device_signing_key(&identity.device_id)
            .is_some()
    );
    assert_eq!(
        view.classify_device(&fx.prepared.device_id),
        DeviceStatus::Active
    );
    for epoch in [0, 1] {
        assert!(
            *fx.controller
                .workspace_epoch_key(ws, epoch)
                .unwrap()
                .unwrap()
                == fx.owner.epoch_keys[&epoch]
        );
    }
}

#[tokio::test]
async fn e2ee_controller_tells_an_unanswered_ledger_read_from_a_refused_one() {
    let mut fx = LedgerReadFixture::new().await;
    assert_eq!(fx.read().await, Some(false), "the ledger was read in full");

    fx.outage();
    assert_eq!(fx.read().await, Some(true));
    let ws = WorkspaceId(LEDGER_READ_WS.into());
    let unconfirmed = |fx: &LedgerReadFixture| {
        fx.controller.doctor_summary()["workspaces"][0]["accessUnconfirmed"] == true
    };
    assert!(!unconfirmed(&fx), "nobody has used the window yet");
    let owner_grant = fx.controller.ledger_authority().admit(
        &ws,
        fx.owner.genesis_hash,
        &fx.owner.owner_device_id,
        fx.basis().unwrap(),
        true,
        AuthorityAccess::Execute,
    );
    assert!(owner_grant.is_some() && unconfirmed(&fx));

    // The regular sync cycle confirms access too, and picks up new records.
    fx.cloud.lock().history_failure = None;
    fx.owner.rotate_epoch(1);
    fx.owner.sync_into_cloud(&mut fx.cloud.lock());
    fx.controller
        .sync_workspace_e2ee(LEDGER_READ_WS)
        .await
        .unwrap();
    assert_eq!(fx.basis().map(|basis| basis.is_relaxed()), Some(false));
    assert!(!unconfirmed(&fx));

    let refusal = json!({ "status": "error", "errorMessage": "no", "errorData": { "code": "e2ee_unauthorized" } });
    fx.fail_history(StatusCode::OK, refusal);
    assert_eq!(fx.read().await, None);
    fx.outage();
    assert_eq!(fx.read().await, None, "an outage cannot follow a refusal");
}

#[tokio::test]
async fn e2ee_controller_does_not_confirm_a_ledger_that_moved_back_or_forked() {
    for head_only in [false, true] {
        let fx = LedgerReadFixture::new().await;
        assert_eq!(fx.read().await, Some(false));
        {
            let mut cloud = fx.cloud.lock();
            cloud.record_hashes.pop();
            if head_only {
                cloud.record_hashes.push("ab".repeat(32));
            } else {
                cloud.records.pop();
            }
        }
        assert_eq!(fx.read().await, None, "head_only={head_only}");
    }
}

#[tokio::test]
async fn e2ee_controller_restarts_a_ledger_read_that_new_records_interrupt() {
    let mut fx = LedgerReadFixture::new().await;
    let known = fx.owner.records.len();
    for epoch in 1..=20 {
        fx.owner.rotate_epoch(epoch);
    }
    let appended = |fx: &LedgerReadFixture, range: std::ops::Range<usize>| {
        range
            .map(|i| {
                (
                    fx.owner.records[i].clone(),
                    to_lower_hex(&fx.owner.record_hashes[i]),
                )
            })
            .collect::<VecDeque<_>>()
    };
    let start = |fx: &LedgerReadFixture, visible: usize, end: usize| {
        let later = appended(fx, visible..end);
        let mut cloud = fx.cloud.lock();
        fx.owner.sync_into_cloud(&mut cloud);
        cloud.records.truncate(visible);
        cloud.record_hashes.truncate(visible);
        cloud.history_page_records = Some(1);
        cloud.appended_between_pages = later;
    };

    // It grows at every page of every attempt: the read fails, but says nothing about access.
    start(&fx, known + 2, known + 20);
    assert_eq!(fx.read().await, None);
    fx.outage();
    assert_eq!(fx.read().await, Some(true), "the window did not end");

    // It grows once: the second attempt reads it in full.
    fx.cloud.lock().history_failure = None;
    start(&fx, known + 2, known + 3);
    assert_eq!(fx.read().await, Some(false));
}

#[tokio::test]
async fn e2ee_controller_joins_concurrent_ledger_reads_and_forgets_them_on_restart() {
    let fx = LedgerReadFixture::new().await;
    let before = fx.finished_reads();
    tokio::join!(
        fx.controller.read_latest_ledger(LEDGER_READ_WS),
        fx.controller.read_latest_ledger(LEDGER_READ_WS),
    );
    assert_eq!(fx.finished_reads(), before + 1);

    fx.outage();
    let restarted = LedgerReadFixture {
        controller: LedgerReadFixture::start_controller(&fx.tmp, &fx.clock, &fx.origin),
        ..fx
    };
    restarted.controller.restore_persisted_workspaces().await;
    assert!(
        restarted
            .controller
            .verified_ledger_snapshot_sync(LEDGER_READ_WS)
            .unwrap()
            .is_some(),
        "the verified ledger is still on disk"
    );
    assert_eq!(restarted.read().await, None);
    restarted.cloud.lock().history_failure = None;
    assert_eq!(restarted.read().await, Some(false));
}

/// A daemon that restarts with a halt an older version recorded stays halted, without treating its
/// data as damaged, until it reads the ledger; then the workspace works again.
#[tokio::test]
async fn e2ee_controller_leaves_an_older_versions_upgrade_halt_after_a_restart() {
    let mut fx = LedgerReadFixture::new().await;
    fx.owner.rotate_epoch(1);
    fx.owner.sync_into_cloud(&mut fx.cloud.lock());
    let position = fx.owner.records.len() - 1;
    let state_file = find_file(fx.tmp.path(), "runtime-state.json").expect("runtime state");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    state["upgradeRequired"] = json!(true);
    state["safetyFlags"]["upgradeHalts"] = json!([{
        "position": position,
        "headHex": to_lower_hex(&fx.owner.record_hashes[position]),
        "requiredVersion": null,
        "requiredCapabilities": [99],
        "detail": "written by an older version",
    }]);
    std::fs::write(&state_file, serde_json::to_vec(&state).unwrap()).unwrap();

    let restarted = LedgerReadFixture::start_controller(&fx.tmp, &fx.clock, &fx.origin);
    restarted.restore_persisted_workspaces().await;
    assert!(
        matches!(
            restarted.mount_state(LEDGER_READ_WS),
            E2eeWorkspaceMountState::UpgradeRequired { .. }
        ),
        "{:?}",
        restarted.mount_state(LEDGER_READ_WS)
    );
    assert!(!restarted.allows_remote_pulls(LEDGER_READ_WS).unwrap());

    assert!(restarted.mount_state(LEDGER_READ_WS).wants_periodic_sync());
    restarted.sync_workspace_e2ee(LEDGER_READ_WS).await.unwrap();
    assert!(
        restarted.allows_remote_pulls(LEDGER_READ_WS).unwrap(),
        "{:?}",
        restarted.mount_state(LEDGER_READ_WS)
    );
}

fn find_file(dir: &std::path::Path, name: &str) -> Option<std::path::PathBuf> {
    std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
        let path = entry.path();
        if path.is_dir() {
            find_file(&path, name)
        } else {
            (entry.file_name() == name).then_some(path)
        }
    })
}

#[tokio::test]
async fn e2ee_controller_pair_remote_offer_end_to_end() {
    Box::pin(check_remote_offer(false, false)).await;
}

#[tokio::test]
async fn pair_remote_offer_after_ts_preserves_rollback_and_restores_only_rust() {
    Box::pin(check_remote_offer(true, false)).await;
}

#[tokio::test]
async fn pair_remote_offer_after_ts_resumes_before_key_delivery() {
    Box::pin(check_remote_offer(true, true)).await;
}

async fn check_remote_offer(upgrade: bool, hold_mail: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let account_id = "acc-remote-1";
    let ws_id = "ws_remote_1";
    let machine_id = "machine-remote-1";
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let owner = new_owner_group(account_id);
    let psid = [0x55u8; 16];
    let claim_secret = [0x77u8; 32];
    let offer_token = [0x88u8; 32];
    let (ckpt_pos, ckpt_hash) = owner.latest_checkpoint();

    let cloud = Arc::new(Mutex::new(MockCloudState {
        hold_mail,
        expected_auth_token: String::new(), // headless!
        streams_token: "ec-tok-remote".to_string(),
        workspace_id: ws_id.to_string(),
        account_id: account_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    cloud.lock().pairing_sessions.insert(
        hex::encode(psid),
        MockPairingSession {
            status: RemoteMachinePairingState::Pending,
            expires_at: 1_700_000_600_000,
            claim_secret,
            claim_mac: None,
            material: None,
            claim_polls: 0,
            admit_on_poll: 2,
            owner_secrets: owner.owner_secrets.clone(),
            owner_device_id: owner.owner_device_id,
            epoch_0_key: owner.epoch_keys[&0],
            epoch_0_commitment: owner.epoch_commitments[&0],
        },
    );
    let (origin, _srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();

    let owner_seed = SignatureSeed::from_bytes(owner.owner_secrets.signature_seed);
    let offer = RemoteMachineOfferV2::sign(
        UnsignedRemoteMachineOfferV2 {
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            account_id: account_id.to_string(),
            workspace_id: ws_id.to_string(),
            genesis_hash: owner.genesis_hash,
            membership_id: owner.membership_id,
            approver_device_id: owner.owner_device_id,
            approver_signing_public_key: owner.owner_signing_pk(),
            checkpoint_position: ckpt_pos,
            checkpoint_hash: ckpt_hash,
            pairing_session_id: psid,
            deployment_url: "https://convex.lody.invalid".to_string(),
            ingress_url: "https://app.lody.invalid".to_string(),
            expires_at: 1_700_000_600_000,
            token: offer_token,
        },
        &owner_seed,
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();
    let command = RemoteMachineCommandV2 {
        offer,
        claim_secret: Some(claim_secret),
    };
    let encoded_cmd = command.encode_payload().unwrap();

    let bridge = Arc::new(RecordingKeyringBridge::default());
    let mut cfg = E2eeMachineControllerConfig::new(
        build_test_profile(&origin),
        tmp.path().to_path_buf(),
        machine_id,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    );
    cfg.custody_mode = ControllerCustodyMode::DeterministicDev;
    cfg.keyring_bridge = Arc::clone(&bridge) as Arc<dyn E2eeKeyringBridgePort>;
    cfg.remote_pair_poll_interval_ms = 0; // deterministic zero-sleep polling in tests!
    cfg.remote_pair_max_polls = 5;
    let id_dir = identity_directory(tmp.path(), account_id, ws_id).unwrap();
    let originals = ts_originals(&id_dir, account_id, ws_id, machine_id, &owner);
    let restart = || E2eeMachineLifecycleController::new(cfg.clone()).unwrap();
    let restore = async |controller: &E2eeMachineLifecycleController| {
        controller
            .restore_selected_workspaces(Some((account_id, ws_id)))
            .await
    };
    if upgrade {
        std::fs::create_dir_all(id_dir.join("custody")).unwrap();
        for (path, bytes) in &originals {
            std::fs::write(path, bytes).unwrap();
        }
        assert!(restore(&restart()).await.is_empty());
        if !hold_mail {
            let history = cloud.lock().records.clone();
            let old_credential = [0x36u8; 32];
            cloud
                .lock()
                .admitted_credential_hashes
                .push(Sha256::digest(old_credential).into());
            for (bucket, expected) in [
                (
                    Some("lody-e2ee-content"),
                    "e2ee_pairing_storage_incompatible",
                ),
                (None, "e2ee_pairing_storage_unconfirmed"),
            ] {
                cloud.lock().content_bucket = bucket;
                let err = Box::pin(restart().pair_remote_offer(&encoded_cmd))
                    .await
                    .unwrap_err();
                assert_eq!(err.message(), expected);
                let state = cloud.lock();
                let session = &state.pairing_sessions[&hex::encode(psid)];
                assert_eq!(session.status, RemoteMachinePairingState::Pending);
                assert!(session.material.is_none());
                assert_eq!(state.records, history);
                assert!(has_valid_credential(
                    &state,
                    &json!({"credential":hex::encode(old_credential)})
                ));
                assert!(!id_dir.join("prepared").exists());
                for (path, bytes) in &originals {
                    assert!(std::fs::read(path).unwrap() == *bytes, "changed {path:?}");
                }
                assert!(!id_dir.join("rust-remote-bootstrap.json").exists());
                assert!(!tmp.path().join("e2ee/controller-index.json").exists());
            }
        }
        cloud.lock().content_bucket = Some(LORO_STREAMS_E2EE_BUCKET_ID);
    }
    if hold_mail {
        // Fail the final index publish after signed admission, then retry the same offer.
        let index = tmp.path().join("e2ee/controller-index.json");
        std::fs::create_dir(&index).unwrap();
        assert!(
            Box::pin(restart().pair_remote_offer(&encoded_cmd))
                .await
                .is_err()
        );
        assert!(id_dir.join("rust-remote-bootstrap.json").is_file());
        std::fs::remove_dir(index).unwrap();
        let interrupted = restart();
        assert!(restore(&interrupted).await.is_empty());
        assert_eq!(
            interrupted.workspace_stream_mode(ws_id),
            WorkspaceStreamMode::Encrypted
        );
        assert!(!interrupted.allows_remote_pulls(ws_id).unwrap());
    }
    let controller = restart();

    let mut displayed = None;
    let receipt = Box::pin(
        controller.pair_remote_offer_with_progress(&encoded_cmd, |progress| {
            // The first claim can immediately be approved. It must not race ahead of display.
            if !hold_mail {
                assert!(
                    cloud.lock().pairing_sessions[&hex::encode(psid)]
                        .material
                        .is_none()
                );
            }
            assert_eq!(progress.workspace_id, ws_id);
            assert_eq!(progress.machine_id, machine_id);
            displayed = Some((
                progress.confirmation_summary.to_owned(),
                progress.protection,
            ));
            Ok(())
        }),
    )
    .await
    .unwrap();
    let (summary, protection) = displayed.expect("pre-claim confirmation");
    {
        let state = cloud.lock();
        let material = state.pairing_sessions[&hex::encode(psid)]
            .material
            .as_ref()
            .unwrap();
        assert_eq!(summary, command.offer.summary(material).unwrap());
        assert_eq!(json!(protection), json!(material.protection));
    }
    assert_eq!(receipt["confirmationSummary"], summary);
    assert_eq!(receipt["protection"], protection);
    assert!(receipt.get("claimMac").is_none());
    assert!(receipt.get("token").is_none());
    assert_eq!(receipt["ok"], true);
    assert_eq!(receipt["reference"], format!("{account_id}/{ws_id}"));
    assert_eq!(receipt["keyInstalled"], !hold_mail);
    if hold_mail {
        assert!(receipt["activeEpoch"].is_null());
        assert!(matches!(
            controller.mount_state(ws_id),
            E2eeWorkspaceMountState::AwaitingKeyInstall { .. }
        ));
    } else {
        assert_eq!(receipt["activeEpoch"], 0);
        assert!(matches!(
            controller.mount_state(ws_id),
            E2eeWorkspaceMountState::Unlocked {
                active_epoch: 0,
                sealing_held: false,
                ..
            }
        ));
    }

    if upgrade && !hold_mail {
        // A preflight is never authority to use a later grant for a different bucket.
        cloud.lock().content_bucket = Some("lody-e2ee-content");
        let err = controller
            .fetch_e2ee_content_streams_token(ws_id)
            .await
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message(), "invalid encrypted content bucket");
        cloud.lock().content_bucket = Some(LORO_STREAMS_E2EE_BUCKET_ID);
        assert!(
            controller
                .fetch_e2ee_content_streams_token(ws_id)
                .await
                .is_ok()
        );
    }
    let boot_path = id_dir.join(if upgrade {
        "rust-remote-bootstrap.json"
    } else {
        "remote-bootstrap.json"
    });
    if upgrade {
        for (path, bytes) in &originals {
            assert!(std::fs::read(path).unwrap() == *bytes, "overwrote {path:?}");
        }
    }
    let boot_json: Value = serde_json::from_slice(&std::fs::read(&boot_path).unwrap()).unwrap();
    let dev_id_bytes: [u8; 32] = from_hex(receipt["deviceId"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let verified = controller
        .verified_ledger_snapshot(ws_id)
        .await
        .unwrap()
        .unwrap();
    let pk = verified
        .ledger_view
        .unwrap()
        .historical_device_signing_key(&dev_id_bytes)
        .unwrap()
        .to_vec();
    let boot = MachineBootstrapV2::verify_from_json_value(boot_json, &pk).unwrap();
    assert_eq!(boot.data.workspace_id, ws_id);
    assert_eq!(boot.data.machine_id, machine_id);
    drop(controller);
    let restarted = restart();
    assert_eq!(restore(&restarted).await, [ws_id]);
    assert_eq!(restarted.workspace_device_id(ws_id), Some(dev_id_bytes));
    if hold_mail {
        cloud.lock().hold_mail = false;
        restarted.sync_workspace_e2ee(ws_id).await.unwrap();
    }
    assert!(matches!(
        restarted.mount_state(ws_id),
        E2eeWorkspaceMountState::Unlocked {
            active_epoch: 0,
            ..
        }
    ));
    assert_eq!(
        bridge.applied.lock()[ws_id].last().unwrap().epoch_keys[0]
            .0
            .0,
        0
    );
    if upgrade {
        let signed = std::fs::read(&boot_path).unwrap();
        std::fs::write(&boot_path, &originals[0].1).unwrap();
        assert!(restore(&restart()).await.is_empty());
        std::fs::write(&boot_path, &signed).unwrap();
        let marker = id_dir.with_extension("require-os");
        std::fs::write(&marker, b"").unwrap();
        assert!(restore(&restart()).await.is_empty());
        std::fs::remove_file(marker).unwrap();
        assert_eq!(restore(&restart()).await, [ws_id]);

        // Pre-fix Rust already wrote its own signed record over the TS file.
        std::fs::remove_file(&boot_path).unwrap();
        assert!(restore(&restart()).await.is_empty());
        std::fs::write(&originals[0].0, signed).unwrap();
        assert_eq!(restore(&restart()).await, [ws_id]);
    } else {
        // A remote device cannot switch to local registration by losing its bootstrap.
        std::fs::remove_file(&boot_path).unwrap();
        let receipt = json!({
            "machineId": machine_id, "accountId": account_id, "workspaceId": ws_id,
            "deviceId": hex::encode(dev_id_bytes), "genesisHash": hex::encode(owner.genesis_hash)
        });
        std::fs::write(id_dir.join("activation.json"), receipt.to_string()).unwrap();
        assert!(restore(&restart()).await.is_empty());
    }
}

struct EchoCiphertextRpcHandler {
    observed_frames: Mutex<Vec<(String, Option<u64>, String)>>,
    requester_device_id: String,
    response_frame_hex: String,
}

#[async_trait]
impl E2eeRpcRequestHandler for EchoCiphertextRpcHandler {
    async fn handle_encrypted_frame(
        &self,
        inbound: E2eeInboundRpcFrame,
    ) -> PortResult<Option<E2eeOutboundRpcResponse>> {
        self.observed_frames.lock().push((
            inbound.envelope.id.clone(),
            inbound.authenticated_now_ms,
            inbound.stream_offset.clone(),
        ));
        Ok(Some(E2eeOutboundRpcResponse {
            requester_device_id: self.requester_device_id.clone(),
            envelope: E2eeRpcEnvelope {
                id: inbound.envelope.id,
                frame: self.response_frame_hex.clone(),
            },
        }))
    }
}

// A paired machine should fetch one encrypted branch across rooms and sessions,
// continue offline and stop using a published history key after a verified cut.
async fn check_private_rooms(
    controller: &E2eeMachineLifecycleController,
    owner: &OwnerGroupFixture,
    cloud: &Mutex<MockCloudState>,
    ws: &str,
) {
    use lody_core::e2ee::private_session::{
        FrameScope, MachineBranch, PairScope, Personal, Policy,
    };
    use lody_ports::{PrivateFrame, PrivateRoomKeys};
    use loro_e2ee_core::content::ContentPurpose;
    let snapshot = controller
        .verified_ledger_snapshot_sync(ws)
        .unwrap()
        .unwrap();
    let view = snapshot.ledger_view.unwrap();
    let machine = snapshot.device_id.unwrap();
    let author = Personal {
        view: &view,
        device: &owner.owner_device_id,
        signature: &owner.owner_secrets.signature_seed,
        encryption: &owner.owner_secrets.encryption_seed,
    };
    let scope = PairScope {
        genesis: owner.genesis_hash,
        member: owner.membership_id,
        machine,
        version: [9; 16],
    };
    let branch = MachineBranch::derive_for_owner(scope, &[7; 32]).unwrap();
    let id = scope.new_session().unwrap();
    let workspace = WorkspaceId(ws.to_owned());
    let (history, control) = (format!("roost:{ws}:sh:{id}"), format!("doc:{ws}:s:{id}"));
    let epoch_key = [0x5a; 32];
    let frame = |resource| PrivateFrame {
        workspace_id: &workspace,
        session_id: &id,
        resource,
        snapshot: false,
        genesis: &owner.genesis_hash,
        epoch: 0,
        epoch_key: &epoch_key,
    };
    let seal = |resource| controller.seal(&frame(resource), b"private");
    let open = |resource, author: &[u8; 32], sealed: &[u8]| {
        controller.open(&frame(resource), author, sealed)
    };
    assert!(seal(&history).is_err());

    // One fetch serves every session of the pair, also while the server has nothing more to give.
    cloud.lock().private_branch = json!({
        "version": hex::encode(scope.version),
        "delivery": {
            "sender": hex::encode(author.device),
            "frameHex": hex::encode(author.send_machine(&branch).unwrap())
        }
    });
    controller.load(&workspace, &id).await.unwrap();
    cloud.lock().private_branch = Value::Null;
    let sibling = scope.new_session().unwrap();
    controller.load(&workspace, &sibling).await.unwrap();
    assert_eq!(cloud.lock().private_reads, 1);

    let in_control = seal(&control).unwrap();
    assert_eq!(open(&control, &machine, &in_control).unwrap(), b"private");
    assert!(open(&history, &machine, &in_control).is_err());

    let policy = |previous: Option<&Policy>, readers| {
        Policy::prepare(
            &view,
            &id,
            previous,
            readers,
            author.device,
            author.signature,
        )
        .unwrap()
    };
    let published = policy(None, vec!["workspace".into()]);
    let revoked = policy(Some(&published), vec![]);
    let publish = |p: &Policy| {
        let mut g = cloud.lock();
        g.private_head = json!({"session":id,"request":p.request});
        g.private_policy = json!(p);
    };
    let history_scope = FrameScope {
        genesis: &owner.genesis_hash,
        epoch: 0,
        resource: &history,
        purpose: ContentPurpose::RoostUpdate,
    };
    let shared = branch.history(&id, Some(&published)).unwrap();
    let current = branch.history(&id, Some(&revoked)).unwrap();

    publish(&published);
    controller.load(&workspace, &id).await.unwrap();
    let before = seal(&history).unwrap();
    let read = shared.open(history_scope, &epoch_key, &before).unwrap();
    assert_eq!(&*read, b"private");

    // Once sharing ends, an old policy the server repeats does not bring it back.
    for served in [&revoked, &published] {
        publish(served);
        controller.load(&workspace, &id).await.unwrap();
    }
    let after = seal(&history).unwrap();
    assert!(shared.open(history_scope, &epoch_key, &after).is_err());
    let read = current.open(history_scope, &epoch_key, &after).unwrap();
    assert_eq!(&*read, b"private");
    assert_eq!(open(&history, &machine, &before).unwrap(), b"private");

    let from_owner = current.seal(history_scope, &epoch_key, b"private").unwrap();
    assert_eq!(
        open(&history, author.device, &from_owner).unwrap(),
        b"private"
    );
    assert!(open(&history, &[0xee; 32], &from_owner).is_err());
    assert_eq!(cloud.lock().private_reads, 1);
}

#[tokio::test]
async fn e2ee_rpc_stays_in_the_encrypted_bucket_and_halts_on_upgrade() {
    let tmp = tempfile::tempdir().unwrap();
    let account_id = "acc-streams-1";
    let ws_id = "ws_streams_1";
    let machine_id = "machine-streams-1";
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let mut owner = new_owner_group(account_id);
    let cloud = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "clerk-tok-streams".to_string(),
        streams_token: "ec-tok-streams".to_string(),
        authenticated_date_header: "Wed, 21 Oct 2015 07:28:00 GMT".to_string(),
        authenticated_server_time_ms: 1_700_000_123_456,
        workspace_id: ws_id.to_string(),
        account_id: account_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        reject_plaintext_bucket: true, // ANY plaintext /ds/lody/ call fails 403!
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    let (origin, _srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();

    let bridge = Arc::new(RecordingKeyringBridge::default());
    let profile = build_test_profile(&origin);
    let mut cfg = E2eeMachineControllerConfig::new(
        profile.clone(),
        tmp.path().to_path_buf(),
        machine_id,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    );
    cfg.custody_mode = ControllerCustodyMode::DeterministicDev;
    cfg.auth_token = Some("clerk-tok-streams".to_string());
    cfg.keyring_bridge = Arc::clone(&bridge) as Arc<dyn E2eeKeyringBridgePort>;
    let controller = Arc::new(E2eeMachineLifecycleController::new(cfg).unwrap());

    // Pair & activate workspace so it enters Unlocked with e2eeContent:contentStreamsToken minting.
    let psid = [0x66u8; 16];
    let prep: LocalE2eePrepareResponseV2 = serde_json::from_value(
        controller
            .handle_local_pairing(prepare_request_json(
                machine_id, account_id, ws_id, &owner, psid,
            ))
            .await
            .unwrap(),
    )
    .unwrap();
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep, &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep));
    }
    controller
        .handle_local_pairing(activate_request_json(
            machine_id,
            account_id,
            ws_id,
            &owner,
            psid,
            prep.device_id,
        ))
        .await
        .unwrap();
    assert_eq!(
        controller.workspace_stream_mode(ws_id),
        WorkspaceStreamMode::Encrypted
    );
    assert!(controller.allows_remote_pulls(ws_id).unwrap());

    check_private_rooms(&controller, &owner, &cloud, ws_id).await;

    // 1. E2eeStreamsRpcTransport on lody-ec (LongPoll + authenticated server timestamp + ciphertext reply).
    let requester_dev_hex = "c".repeat(64);
    let res_stream_id = e2ee_rpc_res_stream_id(ws_id, &requester_dev_hex).unwrap();
    let req_url = e2ee_rpc_req_stream_url(&origin, ws_id, machine_id).unwrap();
    let req_env_id = "0123456789abcdef0123456789abcdef".to_string();
    let req_frame_hex = "ab".repeat(160);
    let res_frame_hex = "cd".repeat(160);

    let token_source = Arc::new(WorkspaceAccessRpcTokenSource(
        Arc::clone(&controller) as Arc<dyn E2eeWorkspaceAccessProvider>
    ));
    let rpc_transport = Arc::new(
        E2eeStreamsRpcTransport::new(
            &profile.network,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            token_source,
        )
        .unwrap(),
    );
    let req_env = E2eeRpcEnvelope {
        id: req_env_id.clone(),
        frame: req_frame_hex.clone(),
    };
    rpc_transport
        .append_json_envelope(ws_id, &req_url, &req_env)
        .await
        .unwrap();

    let rpc_handler_impl = Arc::new(EchoCiphertextRpcHandler {
        observed_frames: Mutex::new(Vec::new()),
        requester_device_id: requester_dev_hex.clone(),
        response_frame_hex: res_frame_hex.clone(),
    });
    let rpc_handler: Arc<dyn E2eeRpcRequestHandler> = rpc_handler_impl.clone();
    let processed = rpc_transport
        .poll_once(ws_id, machine_id, &rpc_handler)
        .await
        .unwrap();
    assert_eq!(processed, 1);

    {
        let observed = rpc_handler_impl.observed_frames.lock();
        assert_eq!(observed.len(), 1);
        assert_eq!(observed[0].0, req_env_id);
        assert_eq!(observed[0].1, Some(1_700_000_123_456));
    }

    // Response envelope written back verbatim as ciphertext JSON into lody-ec res stream!
    {
        let g = cloud.lock();
        let res_slot = g
            .streams
            .get(&(
                LORO_STREAMS_E2EE_BUCKET_ID.to_string(),
                res_stream_id.clone(),
            ))
            .expect("lody-ec response stream written");
        assert_eq!(res_slot.chunks.len(), 1);
        let written: Value = serde_json::from_slice(&res_slot.chunks[0]).unwrap();
        assert_eq!(written["id"], req_env_id);
        assert_eq!(written["frame"], res_frame_hex);
        assert!(!g.stream_requests.iter().any(|(_, b, _)| b == "lody"));
    }

    // 2. E2eeStreamsRpcTransport SSE path also extracts authenticated server timestamp & replies.
    let sse_req_id = "fedcba9876543210fedcba9876543210".to_string();
    let sse_frame_hex = "ef".repeat(160);
    {
        let mut g = cloud.lock();
        g.sse_scripted_events.push_back((
            "data".to_string(),
            json!([{ "id": sse_req_id, "frame": sse_frame_hex }]).to_string(),
        ));
        g.sse_scripted_events.push_back((
            "control".to_string(),
            json!({ "streamNextOffset": "00000000000000009999", "upToDate": true }).to_string(),
        ));
    }
    let cancel_sse = CancellationToken::new();
    let cancel_cb = cancel_sse.clone();
    struct StopAfterOneSseHandler(Arc<EchoCiphertextRpcHandler>, CancellationToken);
    #[async_trait]
    impl E2eeRpcRequestHandler for StopAfterOneSseHandler {
        async fn handle_encrypted_frame(
            &self,
            inbound: E2eeInboundRpcFrame,
        ) -> PortResult<Option<E2eeOutboundRpcResponse>> {
            let out = self.0.handle_encrypted_frame(inbound).await?;
            self.1.cancel();
            Ok(out)
        }
    }
    let sse_handler: Arc<dyn E2eeRpcRequestHandler> =
        Arc::new(StopAfterOneSseHandler(rpc_handler_impl.clone(), cancel_cb));
    rpc_transport
        .run_loop(
            ws_id,
            machine_id,
            E2eeRpcLiveMode::Sse,
            sse_handler,
            cancel_sse,
        )
        .await
        .unwrap();
    assert_eq!(rpc_handler_impl.observed_frames.lock().len(), 2);
    assert_eq!(
        rpc_handler_impl.observed_frames.lock()[1].1,
        Some(1_700_000_123_456)
    );

    // 3. UpgradeRequired halts RPC pulls without hitting the gateway.
    owner.sign_op(Operation::DeclareCapabilities {
        capabilities: vec![99],
    });
    owner.sync_into_cloud(&mut cloud.lock());
    let halt_state = controller.sync_workspace_e2ee(ws_id).await.unwrap();
    assert!(matches!(
        halt_state,
        E2eeWorkspaceMountState::UpgradeRequired { .. }
    ));

    let reqs_before = cloud.lock().stream_requests.len();
    let rpc_err = rpc_transport
        .poll_once(
            ws_id,
            machine_id,
            &(rpc_handler_impl as Arc<dyn E2eeRpcRequestHandler>),
        )
        .await
        .unwrap_err();
    assert_eq!(rpc_err.kind, PortErrorKind::CapabilityUnavailable);

    assert_eq!(
        cloud.lock().stream_requests.len(),
        reqs_before,
        "halted workspace must not issue any remote stream requests"
    );
}

#[tokio::test]
async fn e2ee_controller_local_activate_maps_e2ee_not_authenticated_to_account_unavailable() {
    let tmp = tempfile::tempdir().unwrap();
    let account_id = "acc-e2ee-auth";
    let ws_id = "ws_e2ee_auth";
    let machine_id = "machine-e2ee-auth";
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let mut owner = new_owner_group(account_id);
    let cloud = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "cli-tok-1".to_string(),
        streams_token: "ec-tok-auth".to_string(),
        workspace_id: ws_id.to_string(),
        account_id: account_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    let (origin, _srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();

    let bridge = Arc::new(RecordingKeyringBridge::default());
    let wipe_fence = Arc::new(LocalFsE2eeWipeFence::new(tmp.path()));

    let mut cfg = E2eeMachineControllerConfig::new(
        build_test_profile(&origin),
        tmp.path().to_path_buf(),
        machine_id,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    );
    cfg.custody_mode = ControllerCustodyMode::DeterministicDev;
    cfg.auth_token = None;
    cfg.cli_token = None;
    cfg.keyring_bridge = Arc::clone(&bridge) as Arc<dyn E2eeKeyringBridgePort>;
    cfg.wipe_fence = Arc::clone(&wipe_fence) as Arc<dyn E2eeWipeFencePort>;
    let controller = Arc::new(E2eeMachineLifecycleController::new(cfg).unwrap());

    let psid = [0x44u8; 16];
    let prep_val = controller
        .handle_local_pairing(prepare_request_json(
            machine_id, account_id, ws_id, &owner, psid,
        ))
        .await
        .unwrap();
    let prep: LocalE2eePrepareResponseV2 = serde_json::from_value(prep_val).unwrap();
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep, &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep));
    }
    let act_req =
        activate_request_json(machine_id, account_id, ws_id, &owner, psid, prep.device_id);

    // 1. Backend e2ee_not_authenticated flows through fetch_and_verify_ledger_for_join
    //    -> JoinLedgerNotAuthenticated -> handle_activate -> e2ee_account_unavailable.
    cloud.lock().history_failure = Some((
        StatusCode::OK,
        json!({
            "status": "error",
            "errorMessage": "e2ee_not_authenticated",
            "errorData": { "code": "e2ee_not_authenticated" },
        }),
    ));
    let err = controller
        .handle_local_pairing(act_req.clone())
        .await
        .expect_err("e2ee_not_authenticated must fail activate");
    assert_eq!(err.kind, PortErrorKind::Unauthorized);
    assert_eq!(err.message(), "e2ee_account_unavailable");

    // 2. Other Unauthorized codes stay Unauthorized without mapping to e2ee_account_unavailable.
    cloud.lock().history_failure = Some((
        StatusCode::OK,
        json!({
            "status": "error",
            "errorMessage": "e2ee_unauthorized",
            "errorData": { "code": "e2ee_unauthorized" },
        }),
    ));
    let other_err = controller
        .handle_local_pairing(act_req.clone())
        .await
        .expect_err("e2ee_unauthorized must fail activate");
    assert_eq!(other_err.kind, PortErrorKind::Unauthorized);
    assert_ne!(other_err.message(), "e2ee_account_unavailable");

    // 3. Clearing the failure and setting cli_token lets activate succeed and unlock epoch 0.
    cloud.lock().history_failure = None;
    controller.set_cli_token(Some("cli-tok-1".to_string()));
    let act_res = controller.handle_local_pairing(act_req).await.unwrap();
    assert_eq!(act_res, json!({ "ok": true, "type": "activate" }));
    assert!(matches!(
        controller.mount_state(ws_id),
        E2eeWorkspaceMountState::Unlocked {
            active_epoch: 0,
            sealing_held: false,
            ..
        }
    ));
}

#[tokio::test]
async fn restore_isolates_corrupt_pending_wipe_and_failed_drop_while_mounting_healthy_workspace() {
    let fx = LedgerReadFixture::new().await;
    drop(fx.controller);
    let account_id = "acc-e2ee-reads";
    let ws_corrupt = "ws_corrupt_pending";
    let ws_drop_fail = "ws_drop_fail_pending";

    // Plant a corrupt pending_wipe.json marker and an index entry for ws_corrupt.
    let corrupt_dir = identity_directory(fx.tmp.path(), account_id, ws_corrupt).unwrap();
    std::fs::create_dir_all(&corrupt_dir).unwrap();
    std::fs::write(corrupt_dir.join("pending_wipe.json"), b"{corrupt").unwrap();

    // Plant a valid pending_wipe.json marker for ws_drop_fail whose namespace drop fails.
    let drop_fail_dir = identity_directory(fx.tmp.path(), account_id, ws_drop_fail).unwrap();
    std::fs::create_dir_all(&drop_fail_dir).unwrap();
    let wipe_fence = LocalFsE2eeWipeFence::new(fx.tmp.path());
    wipe_fence
        .mark_pending_wipe(
            account_id,
            ws_drop_fail,
            "device_revoked",
            None,
            None,
            None,
            1_700_000_000_123,
        )
        .await
        .unwrap();

    // Add both failing workspaces into controller-index.json alongside the healthy workspace.
    let index_path = fx.tmp.path().join("e2ee/controller-index.json");
    let mut index: Value = serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
    let template = index["workspaces"][LEDGER_READ_WS].clone();
    for ws in [ws_corrupt, ws_drop_fail] {
        let mut entry = template.clone();
        entry["workspaceId"] = json!(ws);
        index["workspaces"][ws] = entry;
    }
    std::fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();

    let bridge = Arc::new(RecordingKeyringBridge::default());
    bridge.fail_next_drop.store(true, Ordering::SeqCst);
    let mut cfg = E2eeMachineControllerConfig::new(
        build_test_profile(&fx.origin),
        fx.tmp.path().to_path_buf(),
        "machine-e2ee-reads",
        Arc::clone(&fx.clock) as Arc<dyn ClockPort>,
    );
    cfg.custody_mode = ControllerCustodyMode::DeterministicDev;
    cfg.auth_token = Some("clerk-tok-1".to_string());
    cfg.keyring_bridge = Arc::clone(&bridge) as Arc<dyn E2eeKeyringBridgePort>;
    let restarted = E2eeMachineLifecycleController::new(cfg).unwrap();

    let restored = restarted.restore_persisted_workspaces().await;
    assert_eq!(restored, vec![LEDGER_READ_WS.to_string()]);

    let summary = restarted.doctor_summary();
    let workspaces = summary["workspaces"].as_array().unwrap();
    for (ws, expected_state) in [
        (ws_corrupt, "pending_wipe_unreadable"),
        (ws_drop_fail, "pending_wipe_failed"),
    ] {
        let entry = workspaces
            .iter()
            .find(|item| item["workspaceId"] == ws)
            .expect("bad workspace must be recorded in doctor summary");
        assert_eq!(entry["state"], expected_state);
        assert_eq!(entry["isFailClosed"], true);
        assert_eq!(entry["allowsReads"], false);
        assert_eq!(entry["allowsWrites"], false);
    }
}
