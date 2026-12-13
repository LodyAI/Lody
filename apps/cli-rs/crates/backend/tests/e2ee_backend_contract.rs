use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use lody_ports::{BackendNetworkPolicy, ClockPort, VirtualClock};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::net::TcpListener;

#[derive(Default)]
struct MockConvexE2eeState {
    expected_bearer: String,
    expected_credential: String,
    workspace_credentials: std::collections::BTreeMap<String, String>,
    published_invitation_credentials: Vec<(String, String)>,
    server_time_ms: u64,
    workspaces: std::collections::BTreeMap<String, MockE2eeWorkspace>,
    account_pairings: std::collections::BTreeMap<String, MockAccountPairing>,
    vaults: std::collections::BTreeMap<String, MockVault>,
    staged_groups: std::collections::BTreeMap<String, Value>,
    mailboxes: std::collections::BTreeMap<(String, u32, String), Vec<MockMailboxItem>>,
    seen_append_requests: std::collections::BTreeMap<(String, String), (Vec<u8>, String)>,
    append_calls: usize,
    history_calls: usize,
    stage_calls: usize,
    mailbox_put_calls: usize,
    inject_revoked_once: bool,
}

fn check_mock_workspace_cred(
    state: &MockConvexE2eeState,
    workspace_id: &str,
    supplied: Option<&str>,
) -> bool {
    let expected = state
        .workspace_credentials
        .get(workspace_id)
        .map(String::as_str)
        .unwrap_or(state.expected_credential.as_str());
    !expected.is_empty() && supplied == Some(expected)
}

struct MockE2eeWorkspace {
    genesis_hash: String,
    records: Vec<Vec<u8>>,
    record_hashes: Vec<String>,
}

struct MockAccountPairing {
    request_id: String,
    status: String,
    device_name: String,
    requested_at: u64,
    expires_at: u64,
    lookup_id: String,
    request_hex: String,
    request_tag_hex: String,
    workspaces: Value,
    approvals: Vec<Value>,
}

#[derive(Default)]
struct MockVault {
    entries: std::collections::BTreeMap<String, Value>,
    index: Option<(u64, String, Value)>,
}

#[derive(Clone)]
struct MockMailboxItem {
    id: String,
    sender: String,
    frame_hex: String,
}

fn mock_convex_ok(value: Value) -> (StatusCode, Json<Value>) {
    (
        StatusCode::OK,
        Json(json!({ "status": "success", "value": value })),
    )
}

fn mock_convex_e2ee_err(status: StatusCode, code: &str, msg: &str) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(json!({
            "status": "error",
            "errorMessage": msg,
            "errorData": { "code": code },
        })),
    )
}

fn check_mock_bearer(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| raw == format!("Bearer {expected}"))
}

async fn mock_e2ee_convex_rpc(
    State(st): State<Arc<parking_lot::Mutex<MockConvexE2eeState>>>,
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
    if guard.inject_revoked_once {
        guard.inject_revoked_once = false;
        return mock_convex_e2ee_err(
            StatusCode::from_u16(560).unwrap_or(StatusCode::BAD_GATEWAY),
            "e2ee_device_revoked",
            "device revoked",
        );
    }

    let expected_bearer = guard.expected_bearer.clone();

    match path.as_str() {
        "e2eeWorkspaces:create" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("ws")
                .to_string();
            let slug = args
                .get("slug")
                .and_then(Value::as_str)
                .unwrap_or("ws")
                .to_string();
            let genesis_hex = args
                .get("genesisRecordHex")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Ok(genesis_bytes) = loro_e2ee::from_hex(genesis_hex) else {
                return mock_convex_e2ee_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "bad genesis hex",
                );
            };
            let Ok(hash_bytes) = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &genesis_bytes,
                &loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1,
            ) else {
                return mock_convex_e2ee_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "bad genesis record",
                );
            };
            let hash = loro_e2ee::to_lower_hex(&hash_bytes);
            let ws_id = "ws-cloud-1".to_string();
            guard.workspaces.insert(
                ws_id.clone(),
                MockE2eeWorkspace {
                    genesis_hash: hash.clone(),
                    records: vec![genesis_bytes],
                    record_hashes: vec![hash.clone()],
                },
            );
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": hash,
                "genesisHash": hash,
                "activation": "control-only",
                "name": name,
                "slug": slug,
            }))
        }
        "e2eeWorkspaces:describe" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(ws) = guard.workspaces.get(ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": ws.genesis_hash,
                "genesisHash": ws.genesis_hash,
                "activation": "control-only",
            }))
        }
        "e2eeWorkspaces:ledgerHead" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(ws) = guard.workspaces.get(ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": ws.records.len() },
            }))
        }
        "e2eeWorkspaces:history" => {
            guard.history_calls += 1;
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let has_cred = check_mock_workspace_cred(
                &guard,
                ws_id,
                args.get("credential").and_then(Value::as_str),
            );
            if !check_mock_bearer(&headers, &expected_bearer) && !has_cred {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let Some(ws) = guard.workspaces.get(ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            let start = if let Some(cur) = args.get("cursor").and_then(Value::as_str) {
                cur.strip_prefix("cur:")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(0)
            } else {
                args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize
            };
            let limit =
                (args.get("limit").and_then(Value::as_u64).unwrap_or(129) as usize).clamp(1, 129);
            let total = ws.records.len();
            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
            if start >= total {
                return mock_convex_ok(json!({
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": head_hash, "length": total },
                    "startIndex": start,
                    "recordsHex": [],
                    "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                    "nextCursor": null,
                }));
            }
            let end = total.min(start + limit);
            let records_hex: Vec<String> = ws.records[start..end]
                .iter()
                .map(|r| loro_e2ee::to_lower_hex(r))
                .collect();
            let next_cursor = (end < total).then(|| format!("cur:{end}"));
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": total },
                "startIndex": start,
                "recordsHex": records_hex,
                "position": format!("p1:{ws_id}:{end}:{head_hash}"),
                "nextCursor": next_cursor,
            }))
        }
        "e2eeWorkspaces:appendRecord" => {
            guard.append_calls += 1;
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let req_id = args
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let rec_hex = args.get("recordHex").and_then(Value::as_str).unwrap_or("");
            let Ok(rec_bytes) = loro_e2ee::from_hex(rec_hex) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad hex");
            };
            let profile = loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1;
            let Ok(decoded) =
                loro_e2ee::loro_e2ee_core::protocol::ledger::decode_record(&rec_bytes, &profile)
            else {
                return mock_convex_e2ee_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "bad record",
                );
            };
            let Ok(rec_hash_bytes) = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &rec_bytes, &profile,
            ) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad hash");
            };
            let rec_hash = loro_e2ee::to_lower_hex(&rec_hash_bytes);
            if rec_hash != req_id {
                return mock_convex_e2ee_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "requestId mismatch",
                );
            }
            if let Some((prev_bytes, prev_hash)) = guard
                .seen_append_requests
                .get(&(ws_id.clone(), req_id.clone()))
            {
                if prev_bytes == &rec_bytes {
                    let ws = guard.workspaces.get(&ws_id).expect("ws exists");
                    return mock_convex_ok(json!({
                        "status": "committed",
                        "recordHash": prev_hash,
                        "historyPage": {
                            "workspaceId": ws_id,
                            "genesisHash": ws.genesis_hash,
                            "checkpoint": { "headHash": ws.record_hashes.last().cloned().unwrap_or_default(), "length": ws.records.len() },
                            "startIndex": ws.records.len().saturating_sub(1),
                            "recordsHex": [rec_hex],
                            "position": format!("p1:{ws_id}:{}", ws.records.len()),
                            "nextCursor": null,
                        }
                    }));
                }
                return mock_convex_e2ee_err(
                    StatusCode::CONFLICT,
                    "e2ee_ledger_conflict",
                    "idempotency conflict",
                );
            }
            let (prev_hash, op) = match decoded.body {
                loro_e2ee::loro_e2ee_core::protocol::ledger::RecordBody::Genesis { .. } => {
                    return mock_convex_e2ee_err(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "appendRecord forbids genesis",
                    );
                }
                loro_e2ee::loro_e2ee_core::protocol::ledger::RecordBody::Ordinary {
                    previous_hash,
                    operation,
                    ..
                } => (loro_e2ee::to_lower_hex(&previous_hash), operation),
            };
            if let loro_e2ee::loro_e2ee_core::protocol::ledger::Operation::AdmitDevice {
                possession_digest: expected_digest,
                ..
            } = op
            {
                let ev_hex = args
                    .get("evidenceHex")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let cred_hash = args
                    .get("credentialHash")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let Ok(ev_bytes) = loro_e2ee::from_hex(ev_hex) else {
                    return mock_convex_e2ee_err(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "missing evidenceHex for AdmitDevice",
                    );
                };
                if cred_hash.len() != 64 {
                    return mock_convex_e2ee_err(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "missing credentialHash for AdmitDevice",
                    );
                }
                if loro_e2ee::loro_e2ee_core::protocol::ledger::possession_digest(
                    &ev_bytes, &profile,
                ) != expected_digest
                {
                    return mock_convex_e2ee_err(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "evidence digest mismatch",
                    );
                }
            }
            let Some(ws) = guard.workspaces.get_mut(&ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            if ws.record_hashes.last().map(String::as_str) != Some(prev_hash.as_str()) {
                return mock_convex_ok(json!({ "status": "conflict", "recordHash": rec_hash }));
            }
            let start_idx = ws.records.len();
            ws.records.push(rec_bytes.clone());
            ws.record_hashes.push(rec_hash.clone());
            let genesis_hash = ws.genesis_hash.clone();
            let total_len = ws.records.len();
            guard
                .seen_append_requests
                .insert((ws_id.clone(), req_id), (rec_bytes, rec_hash.clone()));
            mock_convex_ok(json!({
                "status": "committed",
                "recordHash": rec_hash,
                "historyPage": {
                    "workspaceId": ws_id,
                    "genesisHash": genesis_hash,
                    "checkpoint": { "headHash": rec_hash, "length": total_len },
                    "startIndex": start_idx,
                    "recordsHex": [rec_hex],
                    "position": format!("p1:{ws_id}:{total_len}"),
                    "nextCursor": null,
                }
            }))
        }
        "e2eeAccountPairing:submit" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let lookup_id = args
                .get("lookupId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let req_id = format!("pair-req-{}", guard.account_pairings.len() + 1);
            let now = guard.server_time_ms;
            let entry = MockAccountPairing {
                request_id: req_id.clone(),
                status: "pending".to_string(),
                device_name: args
                    .get("deviceName")
                    .and_then(Value::as_str)
                    .unwrap_or("device")
                    .to_string(),
                requested_at: now,
                expires_at: args.get("expiresAt").and_then(Value::as_u64).unwrap_or(now),
                lookup_id: lookup_id.clone(),
                request_hex: args
                    .get("requestHex")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                request_tag_hex: args
                    .get("requestTagHex")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                workspaces: args.get("workspaces").cloned().unwrap_or_else(|| json!([])),
                approvals: Vec::new(),
            };
            let reply = json!({
                "requestId": entry.request_id,
                "status": entry.status,
                "deviceName": entry.device_name,
                "approximateLocation": null,
                "requestedAt": entry.requested_at,
                "expiresAt": entry.expires_at,
            });
            guard.account_pairings.insert(lookup_id, entry);
            mock_convex_ok(reply)
        }
        "e2eeAccountPairing:pending" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let list: Vec<Value> = guard
                .account_pairings
                .values()
                .filter(|p| p.status == "pending")
                .map(|p| {
                    json!({
                        "requestId": p.request_id,
                        "status": p.status,
                        "deviceName": p.device_name,
                        "approximateLocation": null,
                        "requestedAt": p.requested_at,
                        "expiresAt": p.expires_at,
                    })
                })
                .collect();
            mock_convex_ok(Value::Array(list))
        }
        "e2eeAccountPairing:read" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
            let Some(p) = guard.account_pairings.get(lookup_id) else {
                return mock_convex_ok(Value::Null);
            };
            mock_convex_ok(json!({
                "requestId": p.request_id,
                "status": p.status,
                "deviceName": p.device_name,
                "approximateLocation": null,
                "requestedAt": p.requested_at,
                "expiresAt": p.expires_at,
                "lookupId": p.lookup_id,
                "requestHex": p.request_hex,
                "requestTagHex": p.request_tag_hex,
                "workspaces": p.workspaces,
            }))
        }
        "e2eeAccountPairing:decline" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let req_id = args.get("requestId").and_then(Value::as_str).unwrap_or("");
            if let Some(p) = guard
                .account_pairings
                .values_mut()
                .find(|p| p.request_id == req_id)
            {
                p.status = "declined".to_string();
                mock_convex_ok(json!({ "status": "declined" }))
            } else {
                mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing request")
            }
        }
        "e2eeAccountPairing:publish" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
            let invs = args
                .get("invitations")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut recorded_creds = Vec::with_capacity(invs.len());
            for inv in &invs {
                let ws_id = inv.get("workspaceId").and_then(Value::as_str).unwrap_or("");
                let supplied_cred = inv.get("credential").and_then(Value::as_str);
                if !check_mock_workspace_cred(&guard, ws_id, supplied_cred) {
                    return mock_convex_e2ee_err(
                        StatusCode::UNAUTHORIZED,
                        "e2ee_invalid_credential",
                        "bad invitation credential",
                    );
                }
                if inv.get("deviceId").is_some() || inv.get("epoch").is_some() {
                    return mock_convex_e2ee_err(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "ArgumentValidationError: unexpected deviceId/epoch",
                    );
                }
                recorded_creds.push((
                    ws_id.to_string(),
                    supplied_cred.unwrap_or_default().to_string(),
                ));
            }
            guard
                .published_invitation_credentials
                .extend(recorded_creds);
            let now = guard.server_time_ms;
            let Some(p) = guard.account_pairings.get_mut(lookup_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing request");
            };
            p.status = "approved".to_string();
            let mut delivered = Vec::new();
            let approval_invs: Vec<Value> = invs
                .iter()
                .map(|inv| {
                    let ws_id = inv.get("workspaceId").and_then(Value::as_str).unwrap_or("").to_string();
                    let genesis = inv.get("genesisHash").and_then(Value::as_str).unwrap_or("").to_string();
                    let mailbox_preview = inv.get("delivery").map(|d| {
                        delivered.push(ws_id.clone());
                        let frame_hex = d.get("frameHex").and_then(Value::as_str).unwrap_or("").to_string();
                        let sender = loro_e2ee::from_hex(&frame_hex)
                            .ok()
                            .and_then(|raw| loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(&raw).ok())
                            .map(|r| loro_e2ee::to_lower_hex(&r.sender_device_id))
                            .unwrap_or_default();
                        json!({
                            "epoch": 0,
                            "items": [{ "sender": sender, "frameHex": frame_hex }],
                            "next": null,
                            "slot": { "genesis": genesis, "epoch": 0, "recipient": "00".repeat(32), "revision": 1, "status": "EnvelopeStored" },
                        })
                    });
                    json!({
                        "workspaceId": ws_id,
                        "genesisHash": genesis,
                        "admissionRecordHex": inv.get("admissionRecordHex"),
                        "mailboxPreview": mailbox_preview,
                    })
                })
                .collect();
            p.approvals.push(json!({
                "approvalHex": args.get("approvalHex"),
                "approvalTagHex": args.get("approvalTagHex"),
                "invitations": approval_invs,
                "publishedAt": now,
            }));
            mock_convex_ok(json!({ "status": "published", "deliveredWorkspaces": delivered }))
        }
        "e2eeAccountPairing:claim" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
            let Some(p) = guard.account_pairings.get(lookup_id) else {
                return mock_convex_ok(Value::Null);
            };
            mock_convex_ok(json!({ "status": p.status, "approvals": p.approvals }))
        }
        "e2eeEpochStaging:stageGroup" => {
            guard.stage_calls += 1;
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !check_mock_workspace_cred(
                &guard,
                ws_id,
                args.get("credential").and_then(Value::as_str),
            ) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_invalid_credential",
                    "bad credential",
                );
            }
            let group = args.get("group").cloned().unwrap_or(Value::Null);
            let key = format!(
                "{}:{}:{}:{}",
                group.get("genesis").and_then(Value::as_str).unwrap_or(""),
                group.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                group
                    .get("commitment")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                group
                    .get("recordHash")
                    .and_then(Value::as_str)
                    .unwrap_or("")
            );
            guard.staged_groups.insert(key, group.clone());
            mock_convex_ok(json!({ "ok": true, "group": group }))
        }
        "e2eeEpochStaging:readGroup" => {
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !check_mock_workspace_cred(
                &guard,
                ws_id,
                args.get("credential").and_then(Value::as_str),
            ) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_invalid_credential",
                    "bad credential",
                );
            }
            let k = args.get("key").cloned().unwrap_or(Value::Null);
            let key = format!(
                "{}:{}:{}:{}",
                k.get("genesis").and_then(Value::as_str).unwrap_or(""),
                k.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                k.get("commitment").and_then(Value::as_str).unwrap_or(""),
                k.get("recordHash").and_then(Value::as_str).unwrap_or("")
            );
            mock_convex_ok(
                guard
                    .staged_groups
                    .get(&key)
                    .cloned()
                    .unwrap_or(Value::Null),
            )
        }
        "e2eeMailbox:put" => {
            guard.mailbox_put_calls += 1;
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !check_mock_workspace_cred(
                &guard,
                ws_id,
                args.get("credential").and_then(Value::as_str),
            ) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_invalid_credential",
                    "bad credential",
                );
            }
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let frame_hex = args
                .get("frameHex")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let frame_bytes = loro_e2ee::from_hex(&frame_hex).expect("frame hex");
            let routing = loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(
                &frame_bytes,
            )
            .expect("routing");
            let genesis_hex = loro_e2ee::to_lower_hex(&routing.genesis);
            let sender_hex = loro_e2ee::to_lower_hex(&routing.sender_device_id);
            let recipient_hex = loro_e2ee::to_lower_hex(&routing.recipient_device_id);
            let bucket = guard
                .mailboxes
                .entry((genesis_hex.clone(), routing.epoch, recipient_hex.clone()))
                .or_default();
            if !bucket.iter().any(|item| item.id == id) {
                bucket.push(MockMailboxItem {
                    id,
                    sender: sender_hex,
                    frame_hex: frame_hex.clone(),
                });
            }
            mock_convex_ok(json!({
                "frameHex": frame_hex,
                "slot": { "genesis": genesis_hex, "epoch": routing.epoch, "recipient": recipient_hex, "revision": 1, "status": "EnvelopeStored" }
            }))
        }
        "e2eeMailbox:fetch" => {
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !check_mock_workspace_cred(
                &guard,
                ws_id,
                args.get("credential").and_then(Value::as_str),
            ) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_invalid_credential",
                    "bad credential",
                );
            }
            let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let genesis_hex = guard
                .workspaces
                .get(ws_id)
                .map(|w| w.genesis_hash.clone())
                .unwrap_or_default();
            let items: Vec<Value> = guard
                .mailboxes
                .iter()
                .filter(|((g, ep, _), _)| g == &genesis_hex && *ep == epoch)
                .flat_map(|(_, list)| list.iter())
                .map(|item| json!({ "sender": item.sender, "frameHex": item.frame_hex }))
                .collect();
            mock_convex_ok(json!({ "items": items, "next": null }))
        }
        "e2eeRecoveryVault:putImmutable" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let vault_id = args
                .get("vaultId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let entry = args.get("entry").cloned().unwrap_or(Value::Null);
            let Ok(entry_dto) =
                serde_json::from_value::<loro_e2ee::RecoveryVaultCiphertextDto>(entry.clone())
            else {
                return mock_convex_e2ee_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "bad vault entry dto",
                );
            };
            if entry_dto.to_core().is_err() {
                return mock_convex_e2ee_err(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "invalid vault ciphertext",
                );
            }
            let entry_id = entry_dto.entry_id;
            guard
                .vaults
                .entry(vault_id)
                .or_default()
                .entries
                .insert(entry_id, entry);
            mock_convex_ok(json!({ "ok": true }))
        }
        "e2eeRecoveryVault:readEntry" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("");
            let entry_id = args.get("entryId").and_then(Value::as_str).unwrap_or("");
            mock_convex_ok(
                guard
                    .vaults
                    .get(vault_id)
                    .and_then(|v| v.entries.get(entry_id))
                    .cloned()
                    .unwrap_or(Value::Null),
            )
        }
        "e2eeRecoveryVault:readIndex" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("");
            mock_convex_ok(
                guard
                    .vaults
                    .get(vault_id)
                    .and_then(|v| v.index.as_ref().map(|(_, _, idx)| idx.clone()))
                    .unwrap_or(Value::Null),
            )
        }
        "e2eeRecoveryVault:compareAndSwapIndex" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let vault_id = args
                .get("vaultId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let expected = args.get("expected").cloned().unwrap_or(Value::Null);
            let next = args.get("next").cloned().unwrap_or(Value::Null);
            let next_rev = next.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let next_dto: loro_e2ee::RecoveryVaultCiphertextDto =
                serde_json::from_value(next.clone()).expect("vault dto");
            let next_digest = next_dto.digest_hex().expect("digest");
            let ref_ids: Vec<String> = args
                .get("referencedEntryIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let vault = guard.vaults.entry(vault_id).or_default();
            if ref_ids.iter().any(|id| !vault.entries.contains_key(id)) {
                return mock_convex_e2ee_err(
                    StatusCode::NOT_FOUND,
                    "NOT_FOUND",
                    "referenced vault entry missing",
                );
            }
            let matches = match (&vault.index, expected.is_null()) {
                (None, true) => true,
                (Some((rev, dig, _)), false) => {
                    expected.get("revision").and_then(Value::as_u64) == Some(*rev)
                        && expected.get("digest").and_then(Value::as_str) == Some(dig.as_str())
                }
                _ => false,
            };
            if !matches {
                return mock_convex_ok(json!({ "outcome": "Conflict" }));
            }
            vault.index = Some((next_rev, next_digest, next));
            mock_convex_ok(json!({ "outcome": "Committed" }))
        }
        "e2eeRecoveryVault:deleteUnreferenced" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("");
            let entry_id = args.get("entryId").and_then(Value::as_str).unwrap_or("");
            let expected_idx = args.get("expectedIndex").cloned().unwrap_or(Value::Null);
            let Some(vault) = guard.vaults.get_mut(vault_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing vault");
            };
            let Some((cur_rev, cur_dig, _)) = &vault.index else {
                return mock_convex_e2ee_err(StatusCode::CONFLICT, "CONFLICT", "missing index");
            };
            if expected_idx.get("revision").and_then(Value::as_u64) != Some(*cur_rev)
                || expected_idx.get("digest").and_then(Value::as_str) != Some(cur_dig.as_str())
            {
                return mock_convex_e2ee_err(
                    StatusCode::CONFLICT,
                    "CONFLICT",
                    "stale expectedIndex",
                );
            }
            vault.entries.remove(entry_id);
            mock_convex_ok(json!({ "ok": true }))
        }
        other => mock_convex_e2ee_err(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            &format!("unknown {other}"),
        ),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn convex_e2ee_backend_pairing_ledger_staging_mailbox_and_fail_closed_contracts() {
    use lody_backend::ConvexE2eeBackend;
    use lody_backend::e2ee_backend::E2eeWorkspaceCreateRequestDto;
    use lody_core::{BackendCapabilities, ServerId, ServerProfile, WellKnownDiscoveryDoc};
    use lody_ports::CapabilitySet;
    use loro_e2ee::{
        BackendError, DirectKeyringSync, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, E2eeStore,
        MemE2eeStore, MemKekCustody, MockE2eeClock, RecoveryVaultCasOutcome,
        RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto, RotationKind,
        SignedSnapshotRecord, SimControlCloud, StageToken,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let device_cred = "ab".repeat(32);

    let state = Arc::new(parking_lot::Mutex::new(MockConvexE2eeState {
        expected_bearer: "bearer-acct-1".to_string(),
        expected_credential: device_cred.clone(),
        server_time_ms: 1_760_000_000_000,
        ..MockConvexE2eeState::default()
    }));
    let app = Router::new()
        .route("/api/query", post(mock_e2ee_convex_rpc))
        .route("/api/mutation", post(mock_e2ee_convex_rpc))
        .route("/api/action", post(mock_e2ee_convex_rpc))
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let profile = ServerProfile {
        server_id: ServerId("test-e2ee-cloud".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-e2ee-cloud".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            site_origin: Some(origin.clone()),
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: true,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ws_id = "ws-cloud-1".to_string();

    // Seed Peer A custody + signed genesis/capabilities via core, then publish via Convex HTTP.
    let setup_cloud = Arc::new(SimControlCloud::default());
    let store_a = Arc::new(MemE2eeStore::new());
    let kek_a = Arc::new(MemKekCustody::new("test-kek-a"));
    let keyring_a = Arc::new(DirectKeyringSync::new());
    let e2ee_clock = Arc::new(MockE2eeClock::new(1_760_000_000_000));
    let mut setup_cfg = E2eeRuntimeConfig::new(
        profile.server_id.as_str(),
        ws_id.clone(),
        Arc::clone(&setup_cloud) as Arc<dyn E2eeBackend>,
        Arc::clone(&store_a) as Arc<dyn E2eeStore>,
        Arc::clone(&kek_a) as Arc<dyn loro_e2ee::KekCustody>,
        Arc::clone(&keyring_a) as Arc<dyn loro_e2ee::KeyringSync>,
    );
    setup_cfg.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
    let setup_rt = E2eeRuntime::new(setup_cfg);
    let user_id = [0x11u8; 32];
    let member_id = [0x22u8; 16];
    let group_id = Box::pin(setup_rt.create_group(user_id, member_id))
        .await
        .expect("create_group");
    let setup_page = setup_cloud
        .fetch_ledger_events(&group_id, 0, 10)
        .await
        .expect("setup ledger");
    let genesis_cbor = setup_page.events[0].signed_event_cbor.clone();
    let caps_cbor = setup_page.events[1].signed_event_cbor.clone();

    let backend_a = Arc::new(
        ConvexE2eeBackend::from_profile(
            profile.clone(),
            ws_id.clone(),
            Some("bearer-acct-1".to_string()),
            Some(device_cred.clone()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend_a"),
    );

    let debug_str = format!("{backend_a:?}");
    assert!(!debug_str.contains("bearer-acct-1"));
    assert!(!debug_str.contains(&device_cred));

    assert!(matches!(
        backend_a
            .append_ledger_event(&group_id, 0, genesis_cbor.clone())
            .await,
        Err(BackendError::Unsupported(_))
    ));

    let create_res = backend_a
        .create_workspace(&E2eeWorkspaceCreateRequestDto {
            account_id: "acct-1".to_string(),
            name: "Cloud E2EE".to_string(),
            slug: "cloud-e2ee".to_string(),
            request_id: "req-create-1".to_string(),
            genesis_record_hex: loro_e2ee::to_lower_hex(&genesis_cbor),
            device_credential_hash: "cd".repeat(32),
            developer_mode: true,
        })
        .await
        .expect("create_workspace");
    assert_eq!(create_res.workspace_id, ws_id);

    let caps_receipt = backend_a
        .append_ledger_event(&group_id, 1, caps_cbor.clone())
        .await
        .expect("append caps");
    assert_eq!(caps_receipt.seq, 2);
    // Idempotent retry of same requestId + recordBytes must succeed.
    assert_eq!(
        backend_a
            .append_ledger_event(&group_id, 1, caps_cbor)
            .await
            .expect("idempotent retry")
            .seq,
        2
    );
    assert_eq!(
        backend_a.describe_workspace().await.expect("describe")["contentMode"],
        "e2ee"
    );
    assert_eq!(
        backend_a
            .ledger_head()
            .await
            .expect("ledgerHead")
            .checkpoint
            .length,
        2
    );

    let mut cfg_a = E2eeRuntimeConfig::new(
        profile.server_id.as_str(),
        ws_id.clone(),
        Arc::clone(&backend_a) as Arc<dyn E2eeBackend>,
        Arc::clone(&store_a) as Arc<dyn E2eeStore>,
        Arc::clone(&kek_a) as Arc<dyn loro_e2ee::KekCustody>,
        Arc::clone(&keyring_a) as Arc<dyn loro_e2ee::KeyringSync>,
    );
    cfg_a.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
    let rt_a = E2eeRuntime::for_group(cfg_a, group_id);
    rt_a.unlock().await.expect("unlock Peer A");

    let backend_b = Arc::new(
        ConvexE2eeBackend::from_profile(
            profile.clone(),
            ws_id.clone(),
            Some("bearer-acct-1".to_string()),
            Some(device_cred.clone()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend_b"),
    );
    let keyring_b = Arc::new(DirectKeyringSync::new());
    let mut cfg_b = E2eeRuntimeConfig::new(
        profile.server_id.as_str(),
        ws_id.clone(),
        Arc::clone(&backend_b) as Arc<dyn E2eeBackend>,
        Arc::new(MemE2eeStore::new()),
        Arc::new(MemKekCustody::new("test-kek-b")),
        Arc::clone(&keyring_b) as Arc<dyn loro_e2ee::KeyringSync>,
    );
    cfg_b.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
    let rt_b = E2eeRuntime::for_group(cfg_b, group_id);

    // Account pairing: initiate -> list_pending -> approve (AdmitDevice + evidenceHex + publish) -> complete.
    let pending_session = rt_b
        .initiate_pairing("acct-1", "Peer-B", member_id, 300_000)
        .await
        .expect("initiate_pairing");
    let pending_list = rt_a
        .list_pending_pairings()
        .await
        .expect("list_pending_pairings");
    assert_eq!(pending_list.len(), 1);
    let admitted_dev_id = rt_a
        .approve_pairing(&pending_session.pairing_code)
        .await
        .expect("approve_pairing");
    assert_eq!(admitted_dev_id, pending_session.device_id);

    let completed_snap = Box::pin(rt_b.complete_pairing(&pending_session, user_id, member_id))
        .await
        .expect("complete_pairing");
    assert_eq!(completed_snap.epoch, 0);
    assert_eq!(completed_snap.devices.len(), 2);

    // Multi-page cursor pagination (`limit = 1` exercises `history_cursors`).
    let p1 = backend_b
        .fetch_ledger_events(&group_id, 0, 1)
        .await
        .expect("page 1");
    assert!(p1.has_more);
    assert_eq!(p1.events.len(), 1);
    let p2 = backend_b
        .fetch_ledger_events(&group_id, 1, 1)
        .await
        .expect("page 2");
    assert!(p2.has_more);
    assert_eq!(p2.events[0].seq, 2);

    // Epoch rotation -> stageGroup + appendRecord + mailbox:put -> Peer B sync_ledger + sync_envelopes (with non-deleting mailbox ack -> Ok and keyring applied).
    let new_epoch = Box::pin(rt_a.rotate_epoch(RotationKind::PublishEpoch))
        .await
        .expect("rotate_epoch");
    assert_eq!(new_epoch, 1);
    let b_snap = rt_b.sync_ledger().await.expect("Peer B sync_ledger");
    assert_eq!(b_snap.epoch, 1);

    let sync_report = rt_b
        .sync_envelopes()
        .await
        .expect("Peer B sync_envelopes must succeed with non-deleting mailbox ack");
    assert_eq!(sync_report.installed_epochs, vec![1]);
    assert!(!sync_report.acked_ids.is_empty());

    let sealed_ep1 = keyring_a
        .seal(
            &ws_id,
            "doc-1",
            loro_e2ee::loro_e2ee_core::content::ContentPurpose::DocSnapshot,
            Some("default"),
            Some("0-0"),
            b"aad-ep1",
            b"secret-epoch-1-payload",
        )
        .expect("Peer A seals under applied epoch 1 keyring");
    let (opened_ep1, meta_ep1) = keyring_b
        .open(
            &ws_id,
            "doc-1",
            loro_e2ee::loro_e2ee_core::content::ContentPurpose::DocSnapshot,
            Some("0-0"),
            b"aad-ep1",
            &sealed_ep1,
        )
        .expect("Peer B sync_envelopes must apply epoch 1 key to KeyringSync");
    assert_eq!(meta_ep1.epoch, 1);
    assert_eq!(meta_ep1.continuation_offset.as_deref(), Some("0-0"));
    assert_eq!(opened_ep1, b"secret-epoch-1-payload");

    // Re-running sync_envelopes against retained mailbox remains idempotent.
    let second_sync = rt_b
        .sync_envelopes()
        .await
        .expect("idempotent second sync_envelopes");
    assert!(!second_sync.acked_ids.is_empty());

    let mut env_cursor = None;
    let mut fetched_envelopes = Vec::new();
    loop {
        let page = backend_b
            .fetch_envelopes(&group_id, &admitted_dev_id, env_cursor.as_deref())
            .await
            .expect("fetch_envelopes");
        fetched_envelopes.extend(page.envelopes);
        match page.next_cursor {
            Some(c) => env_cursor = Some(c),
            None => break,
        }
    }
    assert!(fetched_envelopes.iter().any(|e| e.epoch == 1));

    // Recovery Vault v1 CAS contract using authentic sealed vault entries and indices.
    let kdf = loro_e2ee::loro_e2ee_core::kdf::Argon2idParams::owasp_default();
    let (mut vault, pw_ct_1, idx_upd_1) =
        loro_e2ee::loro_e2ee_core::protocol::vault::RecoveryVault::create_with_password(
            "https://api.test.lody",
            "correct-horse-battery-staple",
            &kdf,
            &mut loro_e2ee::OsCryptoRng,
        )
        .expect("create vault");
    let vault_id = vault.vault_id().to_string();
    let entry_dto = RecoveryVaultCiphertextDto::from_core(&pw_ct_1);
    backend_a
        .vault_put_entry(&vault_id, entry_dto.clone())
        .await
        .expect("vault_put_entry");
    assert_eq!(
        backend_a
            .vault_read_entry(&vault_id, &entry_dto.entry_id)
            .await
            .expect("read_entry"),
        Some(entry_dto.clone())
    );
    let idx1 = RecoveryVaultCiphertextDto::from_core(&idx_upd_1.ciphertext);
    let idx1_digest = idx1.digest_hex().expect("idx1 digest");
    assert_eq!(
        backend_a
            .vault_cas_index(
                &vault_id,
                None,
                idx1.clone(),
                idx_upd_1.referenced_entry_ids
            )
            .await
            .expect("cas1"),
        RecoveryVaultCasOutcome::Committed
    );
    assert_eq!(
        backend_a
            .vault_read_index(&vault_id)
            .await
            .expect("read_index"),
        Some(idx1.clone())
    );

    let (pw_ct_2, idx_upd_2) = vault
        .set_password(
            "another-strong-password-2",
            &kdf,
            &mut loro_e2ee::OsCryptoRng,
        )
        .expect("rotate vault password slot");
    let entry2_dto = RecoveryVaultCiphertextDto::from_core(&pw_ct_2);
    backend_a
        .vault_put_entry(&vault_id, entry2_dto)
        .await
        .expect("put rotated slot");
    let idx2 = RecoveryVaultCiphertextDto::from_core(&idx_upd_2.ciphertext);
    assert_eq!(
        backend_a
            .vault_cas_index(
                &vault_id,
                None,
                idx2.clone(),
                idx_upd_2.referenced_entry_ids.clone()
            )
            .await
            .expect("cas stale"),
        RecoveryVaultCasOutcome::Conflict
    );
    assert_eq!(
        backend_a
            .vault_cas_index(
                &vault_id,
                Some(RecoveryVaultIndexVersionDto {
                    revision: idx1.revision,
                    digest: idx1_digest,
                }),
                idx2.clone(),
                idx_upd_2.referenced_entry_ids,
            )
            .await
            .expect("cas2"),
        RecoveryVaultCasOutcome::Committed
    );
    let idx2_digest = idx2.digest_hex().expect("idx2 digest");
    assert!(matches!(
        backend_a
            .vault_delete_entry(
                &vault_id,
                &entry_dto.entry_id,
                RecoveryVaultIndexVersionDto {
                    revision: idx1.revision,
                    digest: idx1.digest_hex().expect("idx1 stale digest"),
                },
            )
            .await,
        Err(BackendError::Conflict)
    ));
    backend_a
        .vault_delete_entry(
            &vault_id,
            &entry_dto.entry_id,
            RecoveryVaultIndexVersionDto {
                revision: idx2.revision,
                digest: idx2_digest,
            },
        )
        .await
        .expect("delete_entry");
    assert_eq!(
        backend_a
            .vault_read_entry(&vault_id, &entry_dto.entry_id)
            .await
            .expect("deleted"),
        None
    );

    // Client-side fail-closed rejection of invalid vault DTOs without relaxing validation bounds.
    assert!(matches!(
        backend_a
            .vault_put_entry(
                &vault_id,
                RecoveryVaultCiphertextDto {
                    entry_id: "entry-1".to_string(),
                    revision: 1,
                    ciphertext: "deadbeef".to_string(),
                },
            )
            .await,
        Err(BackendError::Protocol(_))
    ));
    assert!(matches!(
        backend_a
            .vault_cas_index(
                &vault_id,
                None,
                RecoveryVaultCiphertextDto {
                    entry_id: "index".to_string(),
                    revision: 0,
                    ciphertext: "cafebabe".to_string(),
                },
                Vec::new(),
            )
            .await,
        Err(BackendError::Protocol(_))
    ));

    // Non-deleting mailbox ack succeeds; remaining unsupported upstream gaps fail closed.
    backend_a
        .ack_envelopes(&group_id, &admitted_dev_id, &["e1".to_string()])
        .await
        .expect("non-deleting ack");
    assert!(matches!(
        backend_a.fetch_latest_snapshot(&group_id).await,
        Err(BackendError::Unsupported(_))
    ));
    assert!(matches!(
        backend_a
            .publish_snapshot(
                &group_id,
                SignedSnapshotRecord {
                    seq: 1,
                    snapshot_cbor: vec![1]
                }
            )
            .await,
        Err(BackendError::Unsupported(_))
    ));
    assert!(matches!(
        backend_a
            .abort_staged_epoch(&group_id, &StageToken("t".to_string()))
            .await,
        Err(BackendError::Unsupported(_))
    ));
    assert!(matches!(
        backend_a.pairing_withdraw("lookup-1").await,
        Err(BackendError::Unsupported(_))
    ));

    let unauth = ConvexE2eeBackend::from_profile(
        profile,
        ws_id,
        None,
        None,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    )
    .expect("unauth");
    assert!(matches!(
        unauth.pairing_list_pending().await,
        Err(BackendError::Unauthorized(_))
    ));
    assert!(matches!(
        unauth
            .fetch_envelopes(&group_id, &admitted_dev_id, None)
            .await,
        Err(BackendError::Unauthorized(_))
    ));

    state.lock().inject_revoked_once = true;
    assert!(matches!(
        backend_a.fetch_ledger_events(&group_id, 0, 10).await,
        Err(BackendError::Unauthorized(_))
    ));

    {
        let guard = state.lock();
        assert!(guard.append_calls >= 3);
        assert!(guard.history_calls >= 4);
        assert_eq!(guard.stage_calls, 1);
        assert!(guard.mailbox_put_calls >= 2);
    }

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn convex_e2ee_backend_pairing_publish_uses_per_workspace_credentials() {
    use lody_backend::{ConvexE2eeBackend, DeviceCredentialResolver, SecretString};
    use lody_core::{BackendCapabilities, ServerId, ServerProfile, WellKnownDiscoveryDoc};
    use lody_ports::CapabilitySet;
    use loro_e2ee::{
        AccountPairingInvitationDto, AccountPairingPublishRequest, AccountPairingSubmitRequest,
        BackendError, E2eeBackend,
    };

    struct MapCredentialResolver {
        creds: Arc<parking_lot::RwLock<std::collections::BTreeMap<String, String>>>,
    }

    #[async_trait::async_trait]
    impl DeviceCredentialResolver for MapCredentialResolver {
        async fn resolve_device_credential(
            &self,
            workspace_id: &str,
            _genesis_hash: Option<&str>,
        ) -> Result<SecretString, BackendError> {
            self.creds
                .read()
                .get(workspace_id)
                .cloned()
                .map(SecretString::new)
                .ok_or(BackendError::NotFound)
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let cred_a = "11".repeat(32);
    let cred_b = "22".repeat(32);

    let mut ws_creds = std::collections::BTreeMap::new();
    ws_creds.insert("ws-1".to_string(), cred_a.clone());
    ws_creds.insert("ws-2".to_string(), cred_b.clone());

    let state = Arc::new(parking_lot::Mutex::new(MockConvexE2eeState {
        expected_bearer: "bearer-multi-ws".to_string(),
        workspace_credentials: ws_creds.clone(),
        server_time_ms: 1_760_000_000_000,
        ..MockConvexE2eeState::default()
    }));
    let app = Router::new()
        .route("/api/query", post(mock_e2ee_convex_rpc))
        .route("/api/mutation", post(mock_e2ee_convex_rpc))
        .route("/api/action", post(mock_e2ee_convex_rpc))
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let profile = ServerProfile {
        server_id: ServerId("test-multi-ws".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-multi-ws".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: false,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let resolver_creds = Arc::new(parking_lot::RwLock::new(ws_creds));
    let resolver = Arc::new(MapCredentialResolver {
        creds: Arc::clone(&resolver_creds),
    });
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let backend = ConvexE2eeBackend::from_profile_with_resolver(
        profile,
        "ws-1",
        Some("bearer-multi-ws".to_string()),
        resolver,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    )
    .expect("backend");

    backend
        .pairing_submit(AccountPairingSubmitRequest {
            lookup_id: "lookup-multi-1".to_string(),
            request_hex: "aa".repeat(32),
            request_tag_hex: "bb".repeat(32),
            direction: loro_e2ee::AccountPairingDirection::RequesterShows,
            device_name: "MultiWsDev".to_string(),
            expires_at: 1_760_000_300_000,
            workspaces: vec![
                loro_e2ee::AccountPairingWorkspaceDto {
                    workspace_id: "ws-1".to_string(),
                    genesis_hash: "aa".repeat(32),
                },
                loro_e2ee::AccountPairingWorkspaceDto {
                    workspace_id: "ws-2".to_string(),
                    genesis_hash: "bb".repeat(32),
                },
            ],
        })
        .await
        .expect("pairing_submit");

    let req = AccountPairingPublishRequest {
        lookup_id: "lookup-multi-1".to_string(),
        approval_hex: "cc".repeat(32),
        approval_tag_hex: "dd".repeat(32),
        invitations: vec![
            AccountPairingInvitationDto {
                workspace_id: "ws-1".to_string(),
                device_id: None,
                epoch: None,
                genesis_hash: "aa".repeat(32),
                admission_record_hex: None,
                delivery: None,
            },
            AccountPairingInvitationDto {
                workspace_id: "ws-2".to_string(),
                device_id: None,
                epoch: None,
                genesis_hash: "bb".repeat(32),
                admission_record_hex: None,
                delivery: None,
            },
        ],
    };
    backend
        .pairing_publish(req.clone())
        .await
        .expect("multi-workspace pairing_publish");
    assert_eq!(
        state.lock().published_invitation_credentials,
        vec![("ws-1".to_string(), cred_a), ("ws-2".to_string(), cred_b)]
    );

    // Removing ws-2 credential must fail closed instead of falling back to ws-1's credential.
    resolver_creds.write().remove("ws-2");
    assert!(matches!(
        backend.pairing_publish(req).await,
        Err(BackendError::Unauthorized(_))
    ));

    server.abort();
}

#[tokio::test]
async fn convex_control_backend_lists_e2ee_workspaces_and_describes_admission() {
    use lody_backend::ConvexControlBackend;
    use lody_core::{
        BackendCapabilities, E2eeWorkspaceAdmissionDescriptor, LodyControlBackend, ServerId,
        ServerProfile, WellKnownDiscoveryDoc,
    };
    use lody_ports::{CapabilitySet, WorkspaceId};

    let gid = "ab".repeat(32);
    let mid = "cd".repeat(16);
    let expected_bearer = "bearer-discovery-1".to_string();
    let expected_for_handler = expected_bearer.clone();
    let gid_for_handler = gid.clone();
    let mid_for_handler = mid.clone();

    let app = Router::new().route(
        "/api/query",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let expected = expected_for_handler.clone();
            let gid = gid_for_handler.clone();
            let mid = mid_for_handler.clone();
            async move {
                if !check_mock_bearer(&headers, &expected) {
                    return mock_convex_e2ee_err(
                        StatusCode::UNAUTHORIZED,
                        "e2ee_unauthorized",
                        "missing or wrong bearer",
                    );
                }
                let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                let args = body.get("args").cloned().unwrap_or(Value::Null);
                match path {
                    "e2eeMembers:workspaces" => mock_convex_ok(json!([
                        {
                            "id": "ws-e2ee-1",
                            "name": "Encrypted Alpha",
                            "slug": "encrypted-alpha",
                            "contentMode": "e2ee",
                            "contentModeVersion": 1,
                            "cryptoOrgId": gid,
                            "genesisHash": gid,
                            "membershipId": mid,
                            "role": "owner"
                        }
                    ])),
                    "e2eeWorkspaces:describe" => {
                        let ws = args
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        match ws {
                            "ws-e2ee-1" => mock_convex_ok(json!({
                                "workspaceId": "ws-e2ee-1",
                                "contentMode": "e2ee",
                                "contentModeVersion": 1,
                                "cryptoOrgId": gid,
                                "genesisHash": gid,
                                "activation": "control-only"
                            })),
                            "ws-plain-1" => mock_convex_ok(json!({
                                "workspaceId": "ws-plain-1",
                                "contentMode": "plaintext",
                                "contentModeVersion": 1
                            })),
                            "ws-legacy-1" => mock_convex_ok(json!({
                                "workspaceId": "ws-legacy-1",
                                "admission": "legacy-unclassified"
                            })),
                            _ => mock_convex_ok(json!({
                                "workspaceId": ws,
                                "contentMode": "e2ee",
                                "contentModeVersion": 99,
                                "cryptoOrgId": gid,
                                "genesisHash": gid,
                                "activation": "control-only"
                            })),
                        }
                    }
                    other => mock_convex_e2ee_err(
                        StatusCode::NOT_FOUND,
                        "NOT_FOUND",
                        &format!("unexpected path {other}"),
                    ),
                }
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    let origin = format!("http://{addr}");

    let profile = ServerProfile {
        server_id: ServerId("test-discovery-profile".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-discovery-profile".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin,
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: false,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let control = ConvexControlBackend::from_profile(
        profile.clone(),
        Some(expected_bearer),
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    )
    .expect("control backend");
    let e2ee_ctrl = control.e2ee_control().expect("e2ee_control enabled");

    let listed = e2ee_ctrl
        .list_e2ee_workspaces()
        .await
        .expect("list_e2ee_workspaces");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].workspace_id.0, "ws-e2ee-1");
    assert_eq!(listed[0].genesis_hash, gid);
    assert_eq!(listed[0].membership_id.as_deref(), Some(mid.as_str()));

    assert_eq!(
        e2ee_ctrl
            .describe_workspace_admission(&WorkspaceId("ws-e2ee-1".to_string()))
            .await
            .expect("describe encrypted"),
        E2eeWorkspaceAdmissionDescriptor::Encrypted {
            workspace_id: WorkspaceId("ws-e2ee-1".to_string()),
            crypto_org_id: gid.clone(),
            genesis_hash: gid.clone(),
            activation: "control-only".to_string(),
        }
    );
    assert_eq!(
        e2ee_ctrl
            .describe_workspace_admission(&WorkspaceId("ws-plain-1".to_string()))
            .await
            .expect("describe plaintext"),
        E2eeWorkspaceAdmissionDescriptor::Plaintext {
            workspace_id: WorkspaceId("ws-plain-1".to_string()),
        }
    );
    assert_eq!(
        e2ee_ctrl
            .describe_workspace_admission(&WorkspaceId("ws-legacy-1".to_string()))
            .await
            .expect("describe legacy"),
        E2eeWorkspaceAdmissionDescriptor::LegacyUnclassified {
            workspace_id: WorkspaceId("ws-legacy-1".to_string()),
        }
    );

    let upgrade_err = e2ee_ctrl
        .describe_workspace_admission(&WorkspaceId("ws-future-1".to_string()))
        .await
        .expect_err("contentModeVersion > 1 must fail closed");
    assert_eq!(upgrade_err.kind, lody_ports::PortErrorKind::Forbidden);

    let unauth = ConvexControlBackend::from_profile(
        profile,
        Some("wrong-bearer".to_string()),
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    )
    .expect("wrong-bearer backend");
    let unauth_err = unauth
        .e2ee_control()
        .expect("e2ee_control")
        .list_e2ee_workspaces()
        .await
        .expect_err("wrong bearer must fail unauthorized");
    assert_eq!(unauth_err.kind, lody_ports::PortErrorKind::Unauthorized);

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_machine_pairing_port_and_cloud_contract() {
    use lody_backend::ConvexE2eeBackend;
    use lody_core::{
        BackendCapabilities, E2eeMachineBootstrapReply, RemoteMachineCommandV2,
        RemoteMachinePairingPort, RemoteMachinePairingState, ServerId, ServerProfile,
        WellKnownDiscoveryDoc,
    };
    use lody_ports::{CapabilitySet, ErrorCode, MachineId, WorkspaceId};

    #[derive(Default)]
    struct RemotePairingMockState {
        calls: Vec<(String, HeaderMap, Value)>,
        reject_include_bootstrap: bool,
        multi_workspace_bootstrap: bool,
        revoked: bool,
        key_revoked_refusal_once: bool,
        gateway_502_once: bool,
    }

    async fn mock_remote_pairing_rpc(
        State(st): State<Arc<parking_lot::Mutex<RemotePairingMockState>>>,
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
        guard
            .calls
            .push((path.clone(), headers.clone(), args.clone()));

        if guard.gateway_502_once {
            guard.gateway_502_once = false;
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "bad gateway" })),
            );
        }
        if guard.key_revoked_refusal_once {
            guard.key_revoked_refusal_once = false;
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "e2ee_pairing_key_revoked" })),
            );
        }

        let psid = args
            .get("pairingSessionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let cred_ok =
            args.get("credential").and_then(Value::as_str) == Some("de".repeat(32).as_str());
        if !cred_ok {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "status": "error",
                    "errorData": { "code": "e2ee_device_revoked" },
                    "errorMessage": "e2ee_device_revoked"
                })),
            );
        }

        match path.as_str() {
            "e2eeMachinePairing:inspect" | "e2eeMachinePairing:authorizeExisting" => (
                StatusCode::OK,
                Json(json!({
                    "status": "success",
                    "value": {
                        "pairingSessionId": psid,
                        "status": "admitted",
                        "expiresAt": 1_900_000_000_000u64,
                        "material": null,
                        "location": { "country": "SG", "city": null }
                    }
                })),
            ),
            "e2eeMachinePairing:cancel" => (
                StatusCode::OK,
                Json(json!({
                    "status": "success",
                    "value": {
                        "pairingSessionId": psid,
                        "status": "cancelled",
                        "expiresAt": 1_900_000_000_000u64,
                        "material": null,
                        "noAdmissionReserved": true,
                        "location": null
                    }
                })),
            ),
            "e2eeMachinePairing:complete" => {
                if guard.reject_include_bootstrap && args.get("includeBootstrap").is_some() {
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "status": "error",
                            "errorMessage": "ArgumentValidationError: Object contains extra field `includeBootstrap` that is not in the validator."
                        })),
                    );
                }
                let mut val = json!({
                    "pairingSessionId": psid,
                    "status": "ready",
                    "expiresAt": 1_900_000_000_000u64,
                    "material": null,
                    "location": null
                });
                if args.get("includeBootstrap").and_then(Value::as_bool) == Some(true) {
                    val["bootstrap"] = json!({
                        "status": "authorized",
                        "userId": "acct_01TSVECT",
                        "workspaces": [{
                            "id": "ws_01TSVECT",
                            "name": "TS Vector WS",
                            "slug": null,
                            "role": "member",
                            "contentMode": "e2ee",
                            "genesisHash": "aa".repeat(32)
                        }]
                    });
                }
                (
                    StatusCode::OK,
                    Json(json!({ "status": "success", "value": val })),
                )
            }
            "e2eeMachinePairing:bootstrap" => {
                if guard.revoked {
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "status": "success",
                            "value": {
                                "status": "unauthorized",
                                "reason": "revoked"
                            }
                        })),
                    );
                }
                let mut workspaces = vec![json!({
                    "id": "ws_01TSVECT",
                    "name": "TS Vector WS",
                    "slug": null,
                    "role": "member",
                    "contentMode": "e2ee",
                    "genesisHash": "aa".repeat(32)
                })];
                if guard.multi_workspace_bootstrap {
                    workspaces.push(json!({
                        "id": "ws_extra",
                        "name": "Extra WS",
                        "slug": null,
                        "role": "member",
                        "contentMode": "e2ee",
                        "genesisHash": "bb".repeat(32)
                    }));
                }
                (
                    StatusCode::OK,
                    Json(json!({
                        "status": "success",
                        "value": {
                            "status": "authorized",
                            "userId": "acct_01TSVECT",
                            "workspaces": workspaces
                        }
                    })),
                )
            }
            _ => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "status": "error", "errorMessage": "unknown endpoint" })),
            ),
        }
    }

    let ts_raw = include_str!("../../lody-core/tests/fixtures/remote-pairing-v2-ts-vector.json");
    let ts_vec: Value = serde_json::from_str(ts_raw).expect("parse ts vector");
    let cmd = RemoteMachineCommandV2::decode_payload(
        ts_vec["encodedCommandWithSecret"]
            .as_str()
            .expect("encodedCommandWithSecret"),
    )
    .expect("decode command");
    let material = serde_json::from_value(ts_vec["material"].clone()).expect("material");

    let state = Arc::new(parking_lot::Mutex::new(RemotePairingMockState::default()));
    let app = Router::new()
        .route("/api/query", post(mock_remote_pairing_rpc))
        .route("/api/mutation", post(mock_remote_pairing_rpc))
        .with_state(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let origin = format!("http://{}", listener.local_addr().expect("addr"));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let profile = ServerProfile {
        server_id: ServerId("test-remote-pairing".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-remote-pairing".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            site_origin: Some(origin.clone()),
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: true,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let clock = Arc::new(VirtualClock::new(cmd.offer.expires_at - 10_000));
    let cred = "de".repeat(32);
    let backend = Arc::new(
        ConvexE2eeBackend::from_profile(
            profile,
            "ws_01TSVECT",
            Some("approver-bearer-secret".to_string()),
            Some(cred.clone()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend"),
    );
    let port: Arc<dyn RemoteMachinePairingPort> = backend.clone();
    let ws = WorkspaceId("ws_01TSVECT".to_string());
    let wrong_ws = WorkspaceId("ws_wrong".to_string());

    // 1. Origin mismatch & workspace mismatch fail BEFORE making any HTTP calls.
    let origin_err = port
        .begin(&ws, &cmd.offer)
        .await
        .expect_err("untrusted https vs http profile must fail before network");
    assert_eq!(origin_err.code, ErrorCode::Forbidden);
    let claim_origin_err = port
        .claim(&ws, &cmd, &material)
        .await
        .expect_err("untrusted claim origin must fail before network");
    assert_eq!(claim_origin_err.code, ErrorCode::Forbidden);
    let ws_err = port
        .inspect(&wrong_ws, cmd.offer.pairing_session_id)
        .await
        .expect_err("wrong workspace must fail closed");
    assert_eq!(ws_err.code, ErrorCode::Conflict);
    assert_eq!(
        state.lock().calls.len(),
        0,
        "origin/workspace guards must prevent network dispatch"
    );

    // 2. Approver inspect, authorizeExisting, cancel, and key-revoked refusal (without retry).
    let inspected = port
        .inspect(&ws, cmd.offer.pairing_session_id)
        .await
        .expect("inspect");
    assert_eq!(inspected.status, RemoteMachinePairingState::Admitted);
    let authorized = port
        .authorize_existing(&ws, cmd.offer.pairing_session_id)
        .await
        .expect("authorizeExisting");
    assert_eq!(authorized.status, RemoteMachinePairingState::Admitted);
    let cancelled = port
        .cancel(&ws, cmd.offer.pairing_session_id)
        .await
        .expect("cancel");
    assert_eq!(cancelled.status, RemoteMachinePairingState::Cancelled);

    state.lock().key_revoked_refusal_once = true;
    let calls_before_refusal = state.lock().calls.len();
    let revoked_err = port
        .inspect(&ws, cmd.offer.pairing_session_id)
        .await
        .expect_err("e2ee_pairing_key_revoked in 503 body must not retry");
    assert_eq!(revoked_err.code, ErrorCode::Unauthorized);
    assert_eq!(state.lock().calls.len(), calls_before_refusal + 1);
    assert!(!revoked_err.to_string().contains(&cred));
    assert!(!revoked_err.to_string().contains("approver-bearer-secret"));

    // 3. Machine complete (works without account bearer token!) + 502 gateway recovery + legacy fallback.
    backend.set_auth_token(None);
    state.lock().gateway_502_once = true;
    let inline_reply = port
        .complete(&ws, cmd.offer.pairing_session_id)
        .await
        .expect("complete after 502 retry");
    assert_eq!(inline_reply.status.status, RemoteMachinePairingState::Ready);
    assert!(matches!(
        inline_reply.bootstrap,
        Some(E2eeMachineBootstrapReply::Authorized { .. })
    ));
    inline_reply
        .verify_complete_authorized(
            "acct_01TSVECT",
            "ws_01TSVECT",
            cmd.offer.genesis_hash,
            cmd.offer.pairing_session_id,
        )
        .expect("ready inline complete verifies single-workspace scope");
    assert_eq!(
        inline_reply
            .verify_complete_authorized(
                "acct_other",
                "ws_01TSVECT",
                cmd.offer.genesis_hash,
                cmd.offer.pairing_session_id,
            )
            .expect_err("account mismatch must fail complete scope check")
            .kind,
        lody_ports::PortErrorKind::Unauthorized
    );

    state.lock().reject_include_bootstrap = true;
    let legacy_reply = port
        .complete(&ws, cmd.offer.pairing_session_id)
        .await
        .expect("complete legacy fallback");
    assert!(legacy_reply.bootstrap.is_none());

    // 4. Bootstrap authorized, multi-workspace conflict, and unauthorized replies.
    let machine_id = MachineId("machine/ts-é".to_string());
    let boot_ok = port
        .bootstrap(&ws, &machine_id)
        .await
        .expect("bootstrap authorized");
    boot_ok
        .verify_workspace_scope(
            Some("acct_01TSVECT"),
            "ws_01TSVECT",
            Some(cmd.offer.genesis_hash),
        )
        .expect("authorized bootstrap workspace scope");
    let verified_ws = port
        .bootstrap_verified(&ws, "acct_01TSVECT", cmd.offer.genesis_hash, &machine_id)
        .await
        .expect("bootstrap_verified succeeds");
    assert_eq!(verified_ws.id, "ws_01TSVECT");
    assert_eq!(
        port.bootstrap_verified(&ws, "acct_other", cmd.offer.genesis_hash, &machine_id)
            .await
            .expect_err("wrong userId must fail bootstrap_verified")
            .kind,
        lody_ports::PortErrorKind::Unauthorized
    );

    state.lock().multi_workspace_bootstrap = true;
    let multi_err = port
        .bootstrap(&ws, &machine_id)
        .await
        .expect_err("multi-workspace bootstrap must fail closed");
    assert_eq!(multi_err.code, ErrorCode::Conflict);
    state.lock().multi_workspace_bootstrap = false;

    state.lock().revoked = true;
    let boot_revoked = port
        .bootstrap(&ws, &machine_id)
        .await
        .expect("bootstrap unauthorized reply");
    assert!(matches!(
        boot_revoked,
        E2eeMachineBootstrapReply::Unauthorized { .. }
    ));
    assert_eq!(
        port.bootstrap_verified(&ws, "acct_01TSVECT", cmd.offer.genesis_hash, &machine_id)
            .await
            .expect_err("unauthorized bootstrap must fail bootstrap_verified")
            .kind,
        lody_ports::PortErrorKind::Unauthorized
    );
    let scope_err = boot_revoked
        .verify_workspace_scope(Some("acct_01TSVECT"), "ws_01TSVECT", None)
        .expect_err("unauthorized bootstrap must fail scope check");
    assert!(
        scope_err
            .to_string()
            .contains("e2ee_machine_service_revoked_pair_again")
    );

    server.abort();
}
