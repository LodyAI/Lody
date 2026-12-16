//! Wave `RT-1C` Red-Team E2E Regression Suite for iOS Native Rust Engine:
//! - P0-4 (`R06+R07+R08+R33+R39`): E2EE invites (v2 JSON keyPackage + member.ts MAC cross-language
//!   vector, KEK link secrets & pending join custody, cold-restart claim+unlock, R33 no pre-pin & no
//!   plaintext upgrade, shared safety numbers, full admit_member + e2eeMailbox:put delivery)
//! - P0-5 (`R10+R11`): Recovery Vault zero fake-success (`hasAccountVault {exists}` without swallowed
//!   errors, real `workspace_entry` sealing & `recoveryFileB64`, no orphan vault in `VaultSetPassword`,
//!   real restore vs `capability_unavailable` for unimplemented/cold replacement flows)
//! - P1 (`R34`): Machine Sharing real `content-v1` + `MachineSharingOuterEnvelope` encryption/verification
//! - P1 (`R09`): Dual-device Account Pairing (`lody://pair/<code>`, raw pairingCode preservation,
//!   shared safety numbers, requester account-level join)
//! - P1 (`R12+R14+R41+R43`): Machine re-admission (`replaces` + epoch rotation), deterministic mailbox ID,
//!   confirmation summary (`remote_machine_summary_v2`) check + location, 10-min default / 30-min cap TTL
//! - P2 (`R46+R47`): `genesis_hash` 64-lowercase-hex pin validation & isolated corrupt pin recovery.

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventKindV2, MobileClientEventV2,
    MobileEventListenerV2, MobileExternalDocUpdate, MobileKekCustodyBridge, MobileLodyClient,
    MobileProductionConfig, open_mobile_lody_client_production,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::decode_member_evidence;
use loro_e2ee::loro_e2ee_core::protocol::ledger::records::{Operation, RecordBody, decode_record};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{LedgerTip, hash_record_bytes};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    DeviceCredentialBinding, verify_device_credential_binding,
};
use loro_e2ee::loro_e2ee_core::protocol::vault::crypto::{open_recovery_file, sha256_bytes};
use loro_e2ee::{CoreLedgerVerifier, LedgerVerifier};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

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

#[derive(Default)]
struct NoopEventsV2;

impl MobileEventListenerV2 for NoopEventsV2 {
    fn on_client_event_v2(&self, _event: MobileClientEventV2) {}
    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

#[derive(Default)]
struct CaptureEventsV2 {
    events: Mutex<Vec<Value>>,
}

impl MobileEventListenerV2 for CaptureEventsV2 {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        if let MobileClientEventKindV2::Runtime { event_json } = event.kind
            && let Ok(v) = serde_json::from_str::<Value>(&event_json)
        {
            self.events.lock().expect("events lock").push(v);
        }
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
    invites: BTreeMap<String, Value>,
    join_requests: BTreeMap<String, Value>,
    pairings: BTreeMap<String, Value>,
    pairing_approvals: BTreeMap<String, Vec<Value>>,
    machine_offers: BTreeMap<String, Value>,
    sharing_heads: BTreeMap<String, Value>,
    sharing_versions: BTreeMap<String, Vec<Value>>,
    staged_groups: BTreeMap<String, Value>,
    mailbox_puts: Vec<Value>,
    vault_entries: BTreeMap<(String, String), Value>,
    vault_indices: BTreeMap<String, (u64, String, Value)>,
    vault_current: Option<String>,
    fail_has_account_vault: bool,
    fail_member_submit: bool,
    fail_history: bool,
    tamper_submit_workspace_id: Option<String>,
    omit_members_in_workspaces: bool,
    omit_inline_sharing_version: bool,
    called_paths: Vec<String>,
    called_with_kind: Vec<(String, String)>,
}

#[derive(Clone, Default)]
struct MockConvexServer {
    state: Arc<Mutex<MockConvexState>>,
}

fn bad_request(code: &str, msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "status": "error",
            "errorData": { "code": code, "message": msg.into() },
        })),
    )
}

fn check_exact_keys(
    obj: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
    context: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    for req in required {
        if !obj.contains_key(*req) {
            return Err(bad_request(
                "CONTRACT_MISSING_FIELD",
                format!("{context}: missing required field '{req}'"),
            ));
        }
    }
    for key in obj.keys() {
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            return Err(bad_request(
                "CONTRACT_EXTRA_FIELD",
                format!("{context}: unexpected extra field '{key}'"),
            ));
        }
    }
    Ok(())
}

fn decode_crockford_ledger_user_id(user_id: &[u8; 32]) -> Option<String> {
    const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let char_len = usize::from(user_id[0]);
    if char_len == 0 || char_len > 49 {
        return None;
    }
    let payload = &user_id[1..];
    let mut out = String::with_capacity(char_len);
    for index in 0..char_len {
        let mut digit = 0usize;
        for offset in 0..5 {
            let bit_idx = index * 5 + offset;
            let byte_idx = bit_idx / 8;
            let bit_in_byte = 7 - bit_idx % 8;
            digit = (digit << 1) | usize::from((payload[byte_idx] >> bit_in_byte) & 1);
        }
        out.push(char::from(ALPHABET[digit]));
    }
    Some(out)
}

fn expected_convex_method_kind(path: &str) -> Option<&'static str> {
    Some(match path {
        "e2eeWorkspaces:create"
        | "e2eeWorkspaces:history"
        | "e2eeWorkspaces:historyBatch"
        | "e2eeWorkspaces:appendRecord"
        | "e2eeWorkspaces:appendRecordsBatch"
        | "e2eeWorkspaces:deleteWorkspace"
        | "e2eeMachineSharing:readHead"
        | "e2eeMachineSharing:readVersion"
        | "e2eeMachineSharing:readRequest"
        | "e2eeMachineSharing:commit"
        | "e2eeContent:contentStreamsToken" => "action",
        "e2eeWorkspaces:describe"
        | "e2eeWorkspaces:ledgerHead"
        | "e2eeWorkspaces:memberProfiles"
        | "e2eeMembers:workspaces"
        | "e2eeMembers:preview"
        | "e2eeMembers:pending"
        | "e2eeMembers:read"
        | "e2eeMembers:claim"
        | "e2eeAccountPairing:pending"
        | "e2eeAccountPairing:read"
        | "e2eeAccountPairing:claim"
        | "e2eeAutomaticPairing:pending"
        | "e2eeAutomaticPairing:read"
        | "e2eeMachinePairing:inspect"
        | "e2eeMachinePairing:bootstrap"
        | "e2eeMachinePairing:workspaceEntitlement"
        | "e2eeMachineSharing:listVersions"
        | "e2eeEpochStaging:readGroup"
        | "e2eeMailbox:read"
        | "e2eeMailbox:fetch"
        | "e2eeMailbox:status"
        | "e2eeMailbox:batchStatus"
        | "e2eeRecoveryVault:hasAccountVault"
        | "e2eeRecoveryVault:replacementState"
        | "e2eeRecoveryVault:readEntry"
        | "e2eeRecoveryVault:readEntries"
        | "e2eeRecoveryVault:readIndex" => "query",
        "e2eeWorkspaces:reportDeviceProfile"
        | "e2eeMembers:createInvitation"
        | "e2eeMembers:submit"
        | "e2eeMembers:retire"
        | "e2eeMembers:reject"
        | "e2eeMembers:revoke"
        | "e2eeAccountPairing:submit"
        | "e2eeAccountPairing:decline"
        | "e2eeAccountPairing:publish"
        | "e2eeAutomaticPairing:exchange"
        | "e2eeMachinePairing:begin"
        | "e2eeMachinePairing:cancel"
        | "e2eeMachinePairing:authorizeExisting"
        | "e2eeMachinePairing:complete"
        | "e2eeEpochStaging:stageGroup"
        | "e2eeMailbox:put"
        | "e2eeMailbox:report"
        | "e2eeMailbox:repair"
        | "e2eeRecoveryVault:putImmutable"
        | "e2eeRecoveryVault:compareAndSwapIndex"
        | "e2eeRecoveryVault:reserveReplacementVault"
        | "e2eeRecoveryVault:finishReplacement"
        | "e2eeRecoveryVault:abandonReplacement"
        | "e2eeRecoveryVault:deleteUnreferenced" => "mutation",
        _ => return None,
    })
}

async fn handle_convex_token() -> (StatusCode, Json<Value>) {
    (
        StatusCode::OK,
        Json(json!({ "token": "eyJhbGciOiJub25lIn0.e30.sig" })),
    )
}

async fn handle_convex_query(
    State(srv): State<MockConvexServer>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    handle_convex_rpc(srv, "query", body).await
}

async fn handle_convex_mutation(
    State(srv): State<MockConvexServer>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    handle_convex_rpc(srv, "mutation", body).await
}

async fn handle_convex_action(
    State(srv): State<MockConvexServer>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    handle_convex_rpc(srv, "action", body).await
}

async fn handle_convex_rpc(
    srv: MockConvexServer,
    method_kind: &str,
    body: Value,
) -> (StatusCode, Json<Value>) {
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    if let Some(expected_kind) = expected_convex_method_kind(&path)
        && expected_kind != method_kind
    {
        return bad_request(
            "WRONG_CONVEX_METHOD_KIND",
            format!("{path} must be invoked as '{expected_kind}', got '{method_kind}'"),
        );
    }
    let mut st = srv.state.lock().expect("mock convex state");
    st.called_paths.push(path.clone());
    st.called_with_kind
        .push((method_kind.to_string(), path.clone()));

    let value: Value = match path.as_str() {
        "e2eeWorkspaces:create" => {
            st.next_ws_seq += 1;
            let ws_id = format!("ws-rt1c-{}", st.next_ws_seq);
            let rec_hex = args["genesisRecordHex"].as_str().unwrap_or("").to_string();
            let rec_bytes = loro_e2ee::from_hex(&rec_hex).unwrap_or_default();
            let profile = ProtocolProfile::LODY_V1;
            let genesis_hash = hash_record_bytes(&rec_bytes, &profile)
                .map(|h| loro_e2ee::to_lower_hex(&h))
                .unwrap_or_else(|_| "00".repeat(32));
            st.workspaces.insert(
                ws_id.clone(),
                MockWorkspaceLedger {
                    genesis_hash: genesis_hash.clone(),
                    records_hex: vec![rec_hex],
                    record_hashes: vec![genesis_hash],
                },
            );
            json!({ "workspaceId": ws_id })
        }
        "e2eeWorkspaces:history" => {
            if st.fail_history {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(
                        json!({ "status": "error", "errorData": { "code": "INJECTED_HISTORY_FAIL" } }),
                    ),
                );
            }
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
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(ws.records_hex.len());
            let end = (start + limit).min(ws.records_hex.len());
            let slice = if start >= ws.records_hex.len() {
                Vec::new()
            } else {
                ws.records_hex[start..end].to_vec()
            };
            let head_hash = ws
                .record_hashes
                .last()
                .cloned()
                .unwrap_or_else(|| ws.genesis_hash.clone());
            json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": ws.records_hex.len() },
                "startIndex": start,
                "recordsHex": slice,
                "position": format!("p1:{ws_id}:{}:{head_hash}", ws.records_hex.len()),
                "nextCursor": Value::Null,
            })
        }
        "e2eeWorkspaces:appendRecord" => {
            let ws_id = args["workspaceId"].as_str().unwrap_or("").to_string();
            let rec_hex = args["recordHex"].as_str().unwrap_or("").to_string();
            let rec_bytes = loro_e2ee::from_hex(&rec_hex).unwrap_or_default();
            let rec_hash = hash_record_bytes(&rec_bytes, &ProtocolProfile::LODY_V1)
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
            json!({
                "status": "committed",
                "recordHash": rec_hash,
                "historyPage": {
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": rec_hash, "length": total },
                    "startIndex": start_idx,
                    "recordsHex": [rec_hex],
                    "position": format!("p1:{ws_id}:{total}:{rec_hash}"),
                    "nextCursor": Value::Null,
                }
            })
        }
        "e2eeMembers:workspaces" => {
            let mut items = Vec::new();
            for (ws_id, ws) in &st.workspaces {
                let mut members = Vec::new();
                let rec_vecs: Vec<Vec<u8>> = ws
                    .records_hex
                    .iter()
                    .filter_map(|h| loro_e2ee::from_hex(h).ok())
                    .collect();
                let slices: Vec<&[u8]> = rec_vecs.iter().map(Vec::as_slice).collect();
                if !st.omit_members_in_workspaces
                    && let (Some(gid), Some(last_bytes)) = (
                        loro_e2ee::from_hex(&ws.genesis_hash)
                            .ok()
                            .and_then(|v| <[u8; 32]>::try_from(v).ok()),
                        rec_vecs.last(),
                    )
                    && let Ok(last_hash) = hash_record_bytes(last_bytes, &ProtocolProfile::LODY_V1)
                    && let Ok(view) = CoreLedgerVerifier::default().verify_ledger(
                        gid,
                        &slices,
                        LedgerTip {
                            head: last_hash,
                            length: rec_vecs.len() as u64,
                        },
                        &ProtocolProfile::LODY_V1,
                    )
                {
                    for (idx, (mid, member)) in view.inspect_state().members.iter().enumerate() {
                        let acct = decode_crockford_ledger_user_id(&member.user_id)
                            .unwrap_or_else(|| loro_e2ee::to_lower_hex(&member.user_id));
                        members.push(json!({
                            "id": format!("convex-member-doc-{idx}"),
                            "membershipId": loro_e2ee::to_lower_hex(mid),
                            "userId": acct,
                            "role": "owner",
                            "user": {
                                "id": acct,
                                "name": "Owner",
                                "email": "owner@lody.test",
                            },
                        }));
                    }
                }
                // Production `e2eeMembers:workspaces` omits top-level `membershipId`.
                items.push(json!({
                    "id": ws_id,
                    "name": ws_id,
                    "slug": ws_id,
                    "contentMode": "e2ee",
                    "contentModeVersion": 2,
                    "cryptoOrgId": format!("org-{ws_id}"),
                    "genesisHash": ws.genesis_hash,
                    "role": "owner",
                    "members": members,
                }));
            }
            Value::Array(items)
        }
        "e2eeMembers:createInvitation" => {
            let Some(args_obj) = args.as_object() else {
                return bad_request("BAD_ARGS", "createInvitation args must be an object");
            };
            if let Err(resp) = check_exact_keys(
                args_obj,
                &["workspaceId", "credential", "offer"],
                &["cliToken", "email"],
                "e2eeMembers:createInvitation",
            ) {
                return resp;
            }
            let Some(offer_obj) = args["offer"].as_object() else {
                return bad_request("BAD_ARGS", "createInvitation offer must be an object");
            };
            if let Err(resp) = check_exact_keys(
                offer_obj,
                &[
                    "version",
                    "workspaceId",
                    "genesisHash",
                    "endorser",
                    "token",
                    "mode",
                    "expiresAt",
                    "checkpointPosition",
                    "checkpointHash",
                ],
                &["genesisRecordHex", "signature"],
                "e2eeMembers:createInvitation.offer",
            ) {
                return resp;
            }
            let tok = args["offer"]["token"].as_str().unwrap_or("tok").to_string();
            st.invites.insert(
                tok.clone(),
                json!({
                    "token": tok,
                    "offer": args["offer"],
                    "status": "available",
                }),
            );
            json!({ "offer": args["offer"] })
        }
        "e2eeMembers:preview" => {
            let tok = args["token"].as_str().unwrap_or("");
            match st.invites.get(tok) {
                Some(inv) if inv["status"].as_str() == Some("available") => {
                    let ws_id = inv["offer"]["workspaceId"].as_str().unwrap_or("");
                    let genesis_rec = st
                        .workspaces
                        .get(ws_id)
                        .and_then(|w| w.records_hex.first().cloned());
                    let mut out = json!({
                        "status": "available",
                        "workspaceName": ws_id,
                        "workspaceSlug": Value::Null,
                        "offer": inv["offer"],
                        "recipientEmailMasked": Value::Null,
                        "matchesRecipient": Value::Null,
                    });
                    if let Some(g) = genesis_rec {
                        out["genesisRecordHex"] = json!(g);
                    }
                    out
                }
                _ => json!({ "status": "unavailable" }),
            }
        }
        "e2eeMembers:submit" => {
            let Some(args_obj) = args.as_object() else {
                return bad_request("BAD_ARGS", "submit args must be an object");
            };
            if let Err(resp) = check_exact_keys(
                args_obj,
                &["token", "keyPackageHex"],
                &["requestMac"],
                "e2eeMembers:submit",
            ) {
                return resp;
            }
            if st.fail_member_submit {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(
                        json!({ "status": "error", "errorData": { "code": "INJECTED_SUBMIT_FAIL" } }),
                    ),
                );
            }
            let tok = args["token"].as_str().unwrap_or("");
            let Some(inv) = st.invites.get(tok).cloned() else {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "status": "error", "errorData": { "code": "INVITE_NOT_FOUND" } })),
                );
            };
            let offer_ws_id = inv["offer"]["workspaceId"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let reply_ws_id = st
                .tamper_submit_workspace_id
                .clone()
                .unwrap_or_else(|| offer_ws_id.clone());
            st.next_req_seq += 1;
            let rid = format!("join-req-{}", st.next_req_seq);
            let pkg_raw = args["keyPackageHex"].as_str().unwrap_or("");
            let decoded_account = serde_json::from_str::<Value>(pkg_raw)
                .ok()
                .and_then(|v| v["evidenceHex"].as_str().map(ToOwned::to_owned))
                .and_then(|eh| loro_e2ee::from_hex(&eh).ok())
                .and_then(|eb| decode_member_evidence(&eb, &ProtocolProfile::LODY_V1).ok())
                .and_then(|(fields, _)| decode_crockford_ledger_user_id(&fields.user_id))
                .unwrap_or_else(|| "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj".to_string());
            let mut rec = json!({
                "id": rid,
                "requestId": rid,
                "workspaceId": reply_ws_id,
                "accountId": decoded_account,
                "offer": { "token": tok },
                "keyPackageHex": pkg_raw,
                "state": "pending",
            });
            if let Some(mac) = args.get("requestMac") {
                rec["requestMac"] = mac.clone();
            }
            if st.tamper_submit_workspace_id.is_none() {
                st.join_requests.insert(rid.clone(), rec.clone());
            }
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
        "e2eeMembers:claim" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            st.join_requests
                .get(rid)
                .cloned()
                .unwrap_or_else(|| json!({ "requestId": rid, "state": "pending" }))
        }
        "e2eeMembers:reject" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            if let Some(r) = st.join_requests.get_mut(rid) {
                r["state"] = json!("rejected");
            }
            json!({ "state": "rejected" })
        }
        "e2eeMembers:revoke" => {
            let tok = args["token"].as_str().unwrap_or("");
            if let Some(inv) = st.invites.get_mut(tok) {
                inv["status"] = json!("revoked");
            }
            json!({ "revoked": true })
        }
        "e2eeAccountPairing:submit" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("").to_string();
            let rec = json!({
                "requestId": lookup_id,
                "lookupId": lookup_id,
                "status": "pending",
                "deviceName": args["deviceName"].as_str().unwrap_or("Mobile Device"),
                "requestedAt": 1_760_000_000_000u64,
                "expiresAt": args["expiresAt"].as_u64().unwrap_or(1_760_000_300_000),
                "requestHex": args["requestHex"].as_str().unwrap_or(""),
                "requestTagHex": args["requestTagHex"].as_str().unwrap_or(""),
                "workspaces": args["workspaces"].as_array().cloned().unwrap_or_default(),
            });
            st.pairings.insert(lookup_id, rec.clone());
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
        "e2eeAccountPairing:publish" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("").to_string();
            if let Some(entry) = st.pairings.get_mut(&lookup_id) {
                entry["status"] = json!("approved");
            }
            let invs = args["invitations"].as_array().cloned().unwrap_or_default();
            let mut delivered_ws = Vec::new();
            let mut mapped_invs = Vec::new();
            for inv in invs {
                let ws_id = inv["workspaceId"].as_str().unwrap_or("").to_string();
                delivered_ws.push(ws_id.clone());
                let delivery = inv.get("delivery").cloned().unwrap_or(Value::Null);
                let frame_hex = delivery["frameHex"].as_str().unwrap_or("").to_string();
                let item_id = delivery["id"].as_str().unwrap_or("").to_string();
                let ep = inv["epoch"].as_u64().unwrap_or(0);
                let frame_bytes = loro_e2ee::from_hex(&frame_hex).unwrap_or_default();
                let sender_hex =
                    loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(
                        &frame_bytes,
                    )
                    .map(|r| loro_e2ee::to_lower_hex(&r.sender_device_id))
                    .unwrap_or_else(|_| {
                        inv["deviceId"]
                            .as_str()
                            .unwrap_or(&"00".repeat(32))
                            .to_string()
                    });
                if !frame_hex.is_empty() {
                    st.mailbox_puts.push(json!({
                        "workspaceId": ws_id,
                        "id": item_id,
                        "frameHex": frame_hex,
                    }));
                }
                mapped_invs.push(json!({
                    "workspaceId": ws_id,
                    "genesisHash": inv["genesisHash"],
                    "epoch": ep,
                    "admissionRecordHex": inv["admissionRecordHex"],
                    "mailboxPreview": {
                        "epoch": ep,
                        "items": [{ "sender": sender_hex, "frameHex": frame_hex }],
                    }
                }));
            }
            let approval = json!({
                "approvalHex": args["approvalHex"],
                "approvalTagHex": args["approvalTagHex"],
                "invitations": mapped_invs,
                "publishedAt": 1_760_000_001_000u64,
            });
            st.pairing_approvals
                .entry(lookup_id)
                .or_default()
                .push(approval);
            json!({ "status": "approved", "deliveredWorkspaces": delivered_ws })
        }
        "e2eeAccountPairing:claim" => {
            let lookup_id = args["lookupId"].as_str().unwrap_or("");
            let status = st
                .pairings
                .get(lookup_id)
                .and_then(|v| v["status"].as_str())
                .unwrap_or("pending")
                .to_string();
            let approvals = st
                .pairing_approvals
                .get(lookup_id)
                .cloned()
                .unwrap_or_default();
            json!({ "status": status, "approvals": approvals })
        }
        "e2eeAccountPairing:decline" => {
            let rid = args["requestId"].as_str().unwrap_or("");
            if let Some(entry) = st.pairings.get_mut(rid) {
                entry["status"] = json!("declined");
            }
            json!({ "status": "declined" })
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
        "e2eeMachineSharing:readHead" => {
            let key = format!(
                "{}:{}:{}",
                args["workspaceId"].as_str().unwrap_or(""),
                args["machineId"].as_str().unwrap_or(""),
                args["generation"].as_str().unwrap_or(""),
            );
            let mut head = st.sharing_heads.get(&key).cloned().unwrap_or(Value::Null);
            if !st.omit_inline_sharing_version
                && args["includeVersion"].as_bool() == Some(true)
                && !head.is_null()
                && let Some(versions) = st.sharing_versions.get(&key)
                && let Some(latest) = versions.last()
                && let Some(obj) = head.as_object_mut()
            {
                obj.insert("version".to_string(), latest.clone());
            }
            head
        }
        "e2eeMachineSharing:readVersion" => {
            let key = format!(
                "{}:{}:{}",
                args["workspaceId"].as_str().unwrap_or(""),
                args["machineId"].as_str().unwrap_or(""),
                args["generation"].as_str().unwrap_or(""),
            );
            let rev = args["revision"].as_u64().unwrap_or(0);
            st.sharing_versions
                .get(&key)
                .and_then(|v| v.iter().find(|item| item["revision"].as_u64() == Some(rev)))
                .cloned()
                .unwrap_or(Value::Null)
        }
        "e2eeMachineSharing:commit" => {
            let key = format!(
                "{}:{}:{}",
                args["workspaceId"].as_str().unwrap_or(""),
                args["machineId"].as_str().unwrap_or(""),
                args["generation"].as_str().unwrap_or(""),
            );
            let rev = args["revision"].as_u64().unwrap_or(1);
            let frame_hex = args["frameHex"].as_str().unwrap_or("").to_string();
            let frame_bytes = loro_e2ee::from_hex(&frame_hex).unwrap_or_default();
            let digest = loro_e2ee::to_lower_hex(&sha256_bytes(&frame_bytes));
            let ver = json!({
                "workspaceId": args["workspaceId"],
                "genesisHash": args["genesisHash"],
                "machineId": args["machineId"],
                "ownerMembershipId": args["ownerMembershipId"],
                "generation": args["generation"],
                "revision": rev,
                "digest": digest,
                "previousDigest": args["previousDigest"],
                "requestId": args["requestId"],
                "frameHex": frame_hex,
            });
            let head = json!({
                "workspaceId": args["workspaceId"],
                "genesisHash": args["genesisHash"],
                "machineId": args["machineId"],
                "ownerMembershipId": args["ownerMembershipId"],
                "generation": args["generation"],
                "status": "active",
                "revision": rev,
                "digest": digest,
            });
            st.sharing_heads.insert(key.clone(), head);
            st.sharing_versions
                .entry(key)
                .or_default()
                .push(ver.clone());
            json!({ "status": "committed", "version": ver })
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
        "e2eeMailbox:put" => {
            let Some(args_obj) = args.as_object() else {
                return bad_request("BAD_ARGS", "e2eeMailbox:put args must be an object");
            };
            if let Err(resp) = check_exact_keys(
                args_obj,
                &["workspaceId", "credential", "id", "frameHex"],
                &["cliToken", "includeReceipt"],
                "e2eeMailbox:put",
            ) {
                return resp;
            }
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
            let item = json!({
                "workspaceId": args["workspaceId"],
                "id": args["id"],
                "genesis": genesis_hex,
                "epoch": epoch,
                "recipient": recipient_hex,
                "frameHex": frame_hex,
            });
            st.mailbox_puts.push(item);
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
        "e2eeMailbox:fetch" => {
            let Some(args_obj) = args.as_object() else {
                return bad_request("BAD_ARGS", "e2eeMailbox:fetch args must be an object");
            };
            if let Err(resp) = check_exact_keys(
                args_obj,
                &["workspaceId", "credential", "epoch", "cursor", "limit"],
                &["cliToken", "includeSlot"],
                "e2eeMailbox:fetch",
            ) {
                return resp;
            }
            let ws_id = args["workspaceId"].as_str().unwrap_or("");
            let Some(req_epoch) = args["epoch"].as_u64() else {
                return bad_request("BAD_ARGS", "e2eeMailbox:fetch requires numeric epoch");
            };
            let Some(req_limit) = args["limit"].as_u64().filter(|n| *n > 0) else {
                return bad_request("BAD_ARGS", "e2eeMailbox:fetch requires positive limit");
            };
            if !(args["cursor"].is_null() || args["cursor"].is_string()) {
                return bad_request(
                    "BAD_ARGS",
                    "e2eeMailbox:fetch cursor must be string or null",
                );
            }
            let items: Vec<Value> = st
                .mailbox_puts
                .iter()
                .filter(|m| {
                    m["workspaceId"].as_str() == Some(ws_id)
                        && m["epoch"].as_u64() == Some(req_epoch)
                })
                .take(req_limit as usize)
                .cloned()
                .collect();
            json!({ "items": items, "next": Value::Null })
        }
        "e2eeMailbox:batchStatus" => json!({ "installed": 1, "pending": 0, "needsRepair": 0 }),
        "e2eeRecoveryVault:hasAccountVault" => {
            if st.fail_has_account_vault {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "status": "error", "errorData": { "code": "VAULT_QUERY_FAIL" } })),
                );
            }
            json!({ "exists": st.vault_current.is_some() })
        }
        "e2eeRecoveryVault:replacementState" => {
            json!({ "current": st.vault_current, "replacing": Value::Null })
        }
        "e2eeRecoveryVault:putImmutable" => {
            let vid = args["vaultId"].as_str().unwrap_or("").to_string();
            let entry = args["entry"].clone();
            let eid = entry["entryId"].as_str().unwrap_or("").to_string();
            st.vault_entries.insert((vid.clone(), eid), entry);
            if st.vault_current.is_none() {
                st.vault_current = Some(vid);
            }
            json!({ "ok": true })
        }
        "e2eeRecoveryVault:readEntry" => {
            let vid = args["vaultId"].as_str().unwrap_or("").to_string();
            let eid = args["entryId"].as_str().unwrap_or("").to_string();
            st.vault_entries
                .get(&(vid, eid))
                .cloned()
                .unwrap_or(Value::Null)
        }
        "e2eeRecoveryVault:readIndex" => {
            let vid = args["vaultId"].as_str().unwrap_or("");
            st.vault_indices
                .get(vid)
                .map(|(_, _, dto)| dto.clone())
                .unwrap_or(Value::Null)
        }
        "e2eeRecoveryVault:compareAndSwapIndex" => {
            let vid = args["vaultId"].as_str().unwrap_or("").to_string();
            let next = args["next"].clone();
            let next_rev = next["revision"].as_u64().unwrap_or(0);
            let next_dto: loro_e2ee::RecoveryVaultCiphertextDto =
                serde_json::from_value(next.clone()).expect("vault next dto");
            let digest = next_dto.digest_hex().expect("vault digest_hex");
            let expected = args.get("expected");
            let current = st.vault_indices.get(&vid).cloned();
            let conflict = match (expected.filter(|v| !v.is_null()), current) {
                (None, Some(_)) => true,
                (Some(_), None) => true,
                (Some(exp), Some((cur_rev, cur_dig, _))) => {
                    exp["revision"].as_u64() != Some(cur_rev)
                        || exp["digest"].as_str() != Some(cur_dig.as_str())
                }
                (None, None) => false,
            };
            if conflict {
                json!({ "outcome": "Conflict" })
            } else {
                st.vault_indices
                    .insert(vid.clone(), (next_rev, digest.clone(), next));
                if st.vault_current.is_none() {
                    st.vault_current = Some(vid);
                }
                json!({ "outcome": "Committed", "revision": next_rev, "digest": digest })
            }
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
        .route("/api/query", post(handle_convex_query))
        .route("/api/mutation", post(handle_convex_mutation))
        .route("/api/action", post(handle_convex_action))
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

fn open_and_start_client(
    data_dir: &std::path::Path,
    origin: &str,
    instance_id: &str,
    user_id: &str,
) -> Arc<MobileLodyClient> {
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-rt1c".to_string(),
        base_data_dir: data_dir.to_string_lossy().to_string(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: instance_id.to_string(),
        control_api_url: origin.to_string(),
        auth_issuer_url: origin.to_string(),
        streams_sync_url: None,
        user_id: Some(user_id.to_string()),
    })
    .expect("open prod client");
    client
        .start_v2(
            Box::new(StaticAuthBridge(format!("tok-{user_id}"))),
            Some(Box::new(MemoryKekBridge)),
            None,
            Box::new(NoopEventsV2),
        )
        .expect("start_v2 prod client");
    client
}

fn hmac_sha256_independent(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k_pad = [0u8; 64];
    if key.len() > 64 {
        let h = sha256_bytes(key);
        k_pad[..32].copy_from_slice(&h);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }
    let mut i_key_pad = [0x36u8; 64];
    let mut o_key_pad = [0x5cu8; 64];
    for i in 0..64 {
        i_key_pad[i] ^= k_pad[i];
        o_key_pad[i] ^= k_pad[i];
    }
    let mut inner = Vec::with_capacity(64 + msg.len());
    inner.extend_from_slice(&i_key_pad);
    inner.extend_from_slice(msg);
    let inner_hash = sha256_bytes(&inner);

    let mut outer = Vec::with_capacity(64 + 32);
    outer.extend_from_slice(&o_key_pad);
    outer.extend_from_slice(&inner_hash);
    sha256_bytes(&outer)
}

#[test]
fn p0_4_invite_vectors_tamper_cold_restart_claim_and_r33_plaintext_guard() {
    let rt = tokio::runtime::Runtime::new().expect("tokio rt");
    let (addr, srv, handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    let _guard = handle;

    let admin_tmp = TempDir::new().expect("admin tmpdir");
    let joiner_tmp = TempDir::new().expect("joiner tmpdir");
    let admin_dir = admin_tmp.path().to_path_buf();
    let joiner_dir = joiner_tmp.path().to_path_buf();

    let admin = open_and_start_client(
        &admin_dir,
        &origin,
        "inst-admin",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    let created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeCreateWorkspace".to_string(),
                json!({ "name": "RT1C Invite Team", "recoveryPassword": "Strong-Password-123!" })
                    .to_string(),
            )
            .expect("create workspace"),
    )
    .expect("parse created");
    let ws_id = created["workspaceId"].as_str().expect("ws_id").to_string();
    let genesis_hash = created["genesisHash"].as_str().expect("gid").to_string();

    // 1. Admin creates link invite; link secret is persisted under KEK (`R39`).
    let inv: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteCreate".to_string(),
                json!({ "workspaceId": ws_id, "mode": "link", "role": "member" }).to_string(),
            )
            .expect("e2eeInviteCreate"),
    )
    .expect("parse inviteCreate");
    let token = inv["invitationId"]
        .as_str()
        .expect("invitationId")
        .to_string();
    let invite_url = inv["inviteUrl"].as_str().expect("inviteUrl").to_string();
    let share_secret = inv["shareSecret"]
        .as_str()
        .expect("shareSecret")
        .to_string();
    assert_eq!(share_secret.len(), 22);
    admin.stop().expect("stop admin before cold restart");

    // 2. R33: Plaintext workspace CANNOT be upgraded to Encrypted via invite link,
    // and failed submit MUST NOT pre-pin Encrypted on joiner!
    {
        let joiner_guard = open_and_start_client(
            &joiner_dir,
            &origin,
            "inst-joiner-guard",
            "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
        );
        let plain_ws = "ws-existing-plaintext";
        joiner_guard
            .verify_plaintext_workspace(plain_ws.to_string())
            .expect("pin plaintext");
        // Tamper server preview offer to point at plain_ws: must be refused without upgrading plain_ws!
        let malicious_tok = "malicious_tok_plain";
        srv.state.lock().unwrap().invites.insert(
            malicious_tok.to_string(),
            json!({
                "token": malicious_tok,
                "status": "available",
                "offer": {
                    "version": 2,
                    "workspaceId": plain_ws,
                    "genesisHash": genesis_hash,
                    "token": malicious_tok,
                    "mode": "link",
                    "expiresAt": 9_999_999_999_999u64,
                }
            }),
        );
        let upgrade_err = joiner_guard
            .runtime_call(
                "e2eeInviteJoin".to_string(),
                json!({ "inviteToken": malicious_tok }).to_string(),
            )
            .expect_err("R33: invite link must NEVER upgrade Plaintext workspace to Encrypted");
        assert!(matches!(
            upgrade_err,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));
        joiner_guard
            .verify_plaintext_workspace(plain_ws.to_string())
            .expect("plaintext pin must stay intact");

        // R33: Failed `e2eeMembers:submit` MUST NOT pre-pin ws_id!
        srv.state.lock().unwrap().fail_member_submit = true;
        let _submit_fail = joiner_guard
            .runtime_call(
                "e2eeInviteJoin".to_string(),
                json!({ "memberOffer": invite_url }).to_string(),
            )
            .expect_err("failed submit must fail");
        srv.state.lock().unwrap().fail_member_submit = false;
        let pin_path = joiner_dir
            .join("servers")
            .join("srv-rt1c")
            .join("workspace_mode_pins.json");
        let pins_text = std::fs::read_to_string(&pin_path).unwrap_or_default();
        assert!(
            !pins_text.contains(&ws_id),
            "R33: failed submit MUST NOT persist Encrypted pin for {ws_id}: {pins_text}"
        );

        // R33: Server-returned `submitted.workspaceId != offer.workspaceId` MUST fail closed before pin!
        srv.state.lock().unwrap().tamper_submit_workspace_id = Some(plain_ws.to_string());
        let mismatch_err = joiner_guard
            .runtime_call(
                "e2eeInviteJoin".to_string(),
                json!({ "memberOffer": invite_url }).to_string(),
            )
            .expect_err("R33: mismatched submitted.workspaceId MUST fail closed");
        srv.state.lock().unwrap().tamper_submit_workspace_id = None;
        assert!(matches!(
            mismatch_err,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));
        joiner_guard
            .verify_plaintext_workspace(plain_ws.to_string())
            .expect("R33: mismatched submit must not alter plaintext pin");
        let pins_after_mismatch = std::fs::read_to_string(&pin_path).unwrap_or_default();
        assert!(!pins_after_mismatch.contains(&ws_id));
        srv.state.lock().unwrap().join_requests.clear();
        joiner_guard.stop().expect("stop joiner_guard");
    }

    // 3. Real joiner submits join (including idempotent retry after failed submit) ->
    //    verify v2 JSON keyPackage + byte-exact member.ts MAC!
    let joiner_clean_tmp = TempDir::new().expect("joiner clean");
    let joiner_clean_dir = joiner_clean_tmp.path().to_path_buf();
    let joiner = open_and_start_client(
        &joiner_clean_dir,
        &origin,
        "inst-joiner",
        "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
    );
    srv.state.lock().unwrap().fail_member_submit = true;
    drop(
        joiner
            .runtime_call(
                "e2eeInviteJoin".to_string(),
                json!({ "memberOffer": invite_url }).to_string(),
            )
            .expect_err("first transient submit failure"),
    );
    srv.state.lock().unwrap().fail_member_submit = false;
    let join_res: Value = serde_json::from_str(
        &joiner
            .runtime_call(
                "e2eeInviteJoin".to_string(),
                json!({ "memberOffer": invite_url }).to_string(),
            )
            .expect("idempotent retry of e2eeInviteJoin"),
    )
    .expect("parse joinRes");
    assert_eq!(join_res["status"], "pending");
    let joiner_safety = join_res["safetyNumber"]
        .as_str()
        .expect("joiner safetyNumber")
        .to_string();
    let join_req_id = join_res["requestId"]
        .as_str()
        .expect("join requestId")
        .to_string();

    // Cross-language vector check against `packages/e2ee-client/src/member.ts`:
    let stored_req = srv.state.lock().unwrap().join_requests[&join_req_id].clone();
    let pkg_raw = stored_req["keyPackageHex"]
        .as_str()
        .expect("keyPackageHex string");
    let pkg_json: Value = serde_json::from_str(pkg_raw)
        .expect("P0-4: keyPackageHex MUST be strict pure JSON (not hex(JSON))");
    let obj = pkg_json.as_object().expect("json object");
    assert_eq!(obj.len(), 4);
    assert_eq!(obj["version"], json!(2));
    let ev_hex = obj["evidenceHex"].as_str().expect("evidenceHex");
    let cred_hash_hex = obj["credentialHash"].as_str().expect("credentialHash");
    let binding_sig_hex = obj["bindingSignature"].as_str().expect("bindingSignature");
    assert_eq!(cred_hash_hex.len(), 64);
    assert_eq!(binding_sig_hex.len(), 192);
    let ev_bytes = loro_e2ee::from_hex(ev_hex).expect("ev hex");
    let (ev_fields, _) = decode_member_evidence(&ev_bytes, &ProtocolProfile::LODY_V1)
        .expect("decode_member_evidence");
    let expected_cred_hash: [u8; 32] = loro_e2ee::from_hex(cred_hash_hex)
        .unwrap()
        .try_into()
        .unwrap();
    let binding_sig: [u8; 96] = loro_e2ee::from_hex(binding_sig_hex)
        .unwrap()
        .try_into()
        .unwrap();
    let dev_id = ev_fields.key_bundle.device_id(&ProtocolProfile::LODY_V1);
    verify_device_credential_binding(
        &DeviceCredentialBinding {
            genesis: ev_fields.genesis,
            pairing_session_id: ev_fields.request_id,
            device_id: dev_id,
            credential_hash: expected_cred_hash,
        },
        ev_fields.key_bundle.signing_public_key(),
        &binding_sig,
    )
    .expect("device credential binding signature must verify");

    // Recompute member.ts HMAC vector independently:
    let raw_secret = URL_SAFE_NO_PAD
        .decode(&share_secret)
        .expect("base64url decode 16B");
    let mut mac_msg = Vec::new();
    mac_msg.extend_from_slice(b"lody-e2ee/member-join-request-mac/v1\0");
    mac_msg.extend_from_slice(ws_id.as_bytes());
    mac_msg.push(0);
    mac_msg.extend_from_slice(genesis_hash.as_bytes());
    mac_msg.push(0);
    mac_msg.extend_from_slice(&sha256_bytes(token.as_bytes()));
    mac_msg.extend_from_slice(&sha256_bytes(pkg_raw.as_bytes()));
    let expected_mac = loro_e2ee::to_lower_hex(&hmac_sha256_independent(&raw_secret, &mac_msg));
    assert_eq!(
        stored_req["requestMac"].as_str(),
        Some(expected_mac.as_str()),
        "requestMac MUST match member.ts byte-for-byte"
    );

    joiner.stop().expect("stop joiner before approval");

    // 4. Cold-restarted Admin unlocks existing KEK custody, loads link secret from KEK (R39), verifies MAC & safety number!
    let admin = open_and_start_client(
        &admin_dir,
        &origin,
        "inst-admin-2",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    admin
        .execute_json(
            json!({
                "schemaVersion": 1,
                "command": {
                    "domain": "e2ee",
                    "action": "unlock",
                    "schema_version": 1,
                    "workspace_id": ws_id,
                    "payload": {}
                }
            })
            .to_string(),
        )
        .expect("admin unlock existing custody after cold restart");
    let admin_refreshed: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRefresh".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("admin refresh after unlock"),
    )
    .expect("parse admin refresh");
    assert_eq!(admin_refreshed["state"], "unlocked");
    let pending: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteListPending".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeInviteListPending after cold restart"),
    )
    .expect("parse pending");
    let reqs = pending["requests"].as_array().expect("requests array");
    assert_eq!(reqs.len(), 1);
    assert_eq!(
        reqs[0]["macStatus"], "verified",
        "R39: cold-restarted admin must still verify link MAC from KEK storage"
    );
    assert_eq!(
        reqs[0]["safetyNumber"].as_str(),
        Some(joiner_safety.as_str()),
        "joiner and admin safetyNumber must be identical"
    );

    // 5. Tampered MAC must be blocked on decide even with right safety number!
    {
        let mut st = srv.state.lock().unwrap();
        if let Some(r) = st.join_requests.get_mut(&join_req_id) {
            r["requestMac"] = json!("ff".repeat(32));
        }
    }
    let tampered_err = admin
        .runtime_call(
            "e2eeInviteDecide".to_string(),
            json!({
                "workspaceId": ws_id,
                "requestId": join_req_id,
                "approve": true,
                "confirmedSafetyNumber": joiner_safety,
            })
            .to_string(),
        )
        .expect_err("tampered MAC MUST block e2eeInviteDecide");
    assert!(matches!(
        tampered_err,
        MobileClientError::Failed { ref code, .. } if code == "forbidden"
    ));

    // Restore valid MAC; wrong confirmedSafetyNumber must fail; valid one must admit + deliver epoch.
    {
        let mut st = srv.state.lock().unwrap();
        if let Some(r) = st.join_requests.get_mut(&join_req_id) {
            r["requestMac"] = json!(expected_mac);
        }
    }
    drop(
        admin
            .runtime_call(
                "e2eeInviteDecide".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "requestId": join_req_id,
                    "approve": true,
                    "confirmedSafetyNumber": "00000 00000 00000 00000 00000 00000",
                })
                .to_string(),
            )
            .expect_err("wrong safety number must fail"),
    );

    srv.state.lock().unwrap().called_paths.clear();
    let approved: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeInviteDecide".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "requestId": join_req_id,
                    "approve": true,
                    "confirmedSafetyNumber": joiner_safety,
                })
                .to_string(),
            )
            .expect("e2eeInviteDecide approve"),
    )
    .expect("parse approve");
    assert_eq!(approved["ok"], true);
    assert_eq!(approved["status"], "approved");
    let called = srv.state.lock().unwrap().called_paths.clone();
    assert!(called.contains(&"e2eeMailbox:put".to_string()));
    assert!(called.contains(&"e2eeWorkspaces:appendRecord".to_string()));

    // 6. Cold-restarted Joiner recovers KEK pending custody, claims, verifies ledger, and unlocks!
    let joiner_restarted = open_and_start_client(
        &joiner_clean_dir,
        &origin,
        "inst-joiner-2",
        "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
    );
    let claimed_refresh: Value = serde_json::from_str(
        &joiner_restarted
            .runtime_call(
                "e2eeRefresh".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("joiner cold-restart refresh claim+unlock"),
    )
    .expect("parse refresh");
    assert_eq!(
        claimed_refresh["state"], "unlocked",
        "cold-restarted joiner must claim, verify ledger+mailbox, and unlock: {claimed_refresh:?}"
    );
    assert!(
        srv.state
            .lock()
            .unwrap()
            .called_paths
            .contains(&"e2eeMembers:claim".to_string())
    );

    // Cross-client encryption check: admin seals attachment, joiner opens it!
    let secret_payload = b"wave-rt1c-cross-member-e2ee-roundtrip-ok".to_vec();
    let sealed = admin
        .seal_encrypted_attachment(
            ws_id.clone(),
            "sess-inv-1".to_string(),
            "file".to_string(),
            "proof.txt".to_string(),
            "text/plain".to_string(),
            secret_payload.clone(),
        )
        .expect("admin seal attachment");
    let opened = joiner_restarted
        .open_encrypted_attachment(
            ws_id,
            "sess-inv-1".to_string(),
            sealed.manifest_json,
            sealed.chunks,
        )
        .expect("cold-restarted joiner decrypts admin attachment");
    assert_eq!(opened, secret_payload);

    admin.stop().expect("stop admin");
    joiner_restarted.stop().expect("stop joiner");
}

#[test]
fn p0_5_recovery_vault_zero_fake_success_and_real_seal_restore() {
    let rt = tokio::runtime::Runtime::new().expect("tokio rt");
    let (addr, srv, handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    let _guard = handle;

    let admin_tmp = TempDir::new().expect("admin tmpdir");
    let admin = open_and_start_client(
        admin_tmp.path(),
        &origin,
        "inst-vault-admin",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    let created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeCreateWorkspace".to_string(),
                json!({ "name": "Vault Team" }).to_string(),
            )
            .expect("create workspace"),
    )
    .expect("parse create");
    let ws_id = created["workspaceId"].as_str().expect("ws_id").to_string();

    // 1. `VaultPlan` MUST NOT swallow hasAccountVault RPC errors!
    srv.state.lock().unwrap().fail_has_account_vault = true;
    drop(
        admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({ "operation": "vaultPlan" }).to_string(),
            )
            .expect_err("VaultPlan must surface RPC failure instead of faking hasVault: false"),
    );
    srv.state.lock().unwrap().fail_has_account_vault = false;

    // 2. `VaultPlan` reads `{exists: false}` accurately.
    let plan0: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({ "operation": "vaultPlan" }).to_string(),
            )
            .expect("vault_plan initial"),
    )
    .expect("parse plan0");
    assert_eq!(plan0["vaultPlan"]["hasVault"], false);

    // 3. `VaultSetPassword` without an existing vault MUST NOT create an orphan vault!
    let orphan_err = admin
        .runtime_call(
            "e2eeRecovery".to_string(),
            json!({
                "operation": "vaultSetPassword",
                "newPassword": "Very-Strong-Password-123!",
            })
            .to_string(),
        )
        .expect_err("VaultSetPassword must NEVER create an orphan vault when none exists");
    assert!(matches!(
        orphan_err,
        MobileClientError::Failed { ref code, .. } if code == "not_found"
    ));

    // 4. `VaultSetup(method: "file")` creates vault, seals workspace_entry, returns real `recoveryFileB64`.
    let setup_file: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({ "operation": "vaultSetup", "method": "file" }).to_string(),
            )
            .expect("vault_setup file"),
    )
    .expect("parse setup_file");
    let vault_id = setup_file["vaultId"].as_str().expect("vaultId").to_string();
    let rec_file_b64 = setup_file["recoveryFileB64"]
        .as_str()
        .expect("recoveryFileB64 must be returned, never discarded")
        .to_string();
    assert_eq!(setup_file["backedUpWorkspaceIds"], json!([ws_id]));
    let rec_bytes = BASE64_STANDARD
        .decode(&rec_file_b64)
        .expect("decode file b64");
    let locator = format!("http://{addr}")
        .trim_end_matches('/')
        .replace("http://", "https://");
    let parsed_file = open_recovery_file(&rec_bytes, &locator)
        .or_else(|_| open_recovery_file(&rec_bytes, &origin));
    assert!(
        parsed_file.as_ref().is_ok_and(|f| f.vault_id() == vault_id),
        "returned recoveryFileB64 must decode cleanly and match vaultId"
    );

    // `VaultPlan` now reports `{ exists: true }`, `hasFile: true`, and `workspaces[0].backedUp: true`.
    let plan1: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({ "operation": "vaultPlan" }).to_string(),
            )
            .expect("vault_plan after setup"),
    )
    .expect("parse plan1");
    assert_eq!(plan1["vaultPlan"]["hasVault"], true);
    assert_eq!(plan1["vaultPlan"]["vaultId"], vault_id);
    assert_eq!(plan1["vaultPlan"]["hasFile"], true);
    assert_eq!(plan1["vaultPlan"]["workspaces"][0]["backedUp"], true);

    // 4b. Calling `vaultSetup` again when an account vault already exists MUST fail cleanly
    // without creating an orphan vault!
    let puts_before_dup = srv
        .state
        .lock()
        .unwrap()
        .called_paths
        .iter()
        .filter(|p| p.as_str() == "e2eeRecoveryVault:putImmutable")
        .count();
    let dup_setup_err = admin
        .runtime_call(
            "e2eeRecovery".to_string(),
            json!({ "operation": "vaultSetup" }).to_string(),
        )
        .expect_err("vaultSetup MUST NOT create orphan vault when vault already exists");
    assert!(matches!(
        dup_setup_err,
        MobileClientError::Failed { ref code, .. } if code == "conflict"
    ));
    let puts_after_dup = srv
        .state
        .lock()
        .unwrap()
        .called_paths
        .iter()
        .filter(|p| p.as_str() == "e2eeRecoveryVault:putImmutable")
        .count();
    assert_eq!(puts_after_dup, puts_before_dup);
    assert!(
        srv.state
            .lock()
            .unwrap()
            .called_with_kind
            .contains(&("action".to_string(), "e2eeWorkspaces:history".to_string())),
        "P0-1: e2eeWorkspaces:history MUST be invoked as Convex action"
    );

    // 5. `VaultSetPassword` on existing vault adds password slot on the SAME `vaultId`!
    let set_pw: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({
                    "operation": "vaultSetPassword",
                    "fileBase64": rec_file_b64,
                    "newPassword": "Recovery-Password-Added-123!",
                })
                .to_string(),
            )
            .expect("vault_set_password"),
    )
    .expect("parse set_pw");
    assert_eq!(set_pw["vaultId"], vault_id);

    // Wrong password in `VaultRestore` MUST fail closed; valid password succeeds!
    drop(
        admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({
                    "operation": "vaultRestore",
                    "workspaceId": ws_id,
                    "password": "Wrong-Password-XYZ-123!",
                })
                .to_string(),
            )
            .expect_err("wrong password must fail"),
    );
    let restored: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({
                    "operation": "vaultRestore",
                    "workspaceId": ws_id,
                    "password": "Recovery-Password-Added-123!",
                })
                .to_string(),
            )
            .expect("vault_restore with valid password"),
    )
    .expect("parse restore");
    assert_eq!(restored["restoredWorkspaceIds"], json!([ws_id]));

    // 6. Replacement / cold restore without mailbox epochs return `capability_unavailable` (ZERO fake ok!).
    for op in [
        "vaultReplace",
        "vaultContinueReplacement",
        "vaultAbandonReplacement",
    ] {
        let err = admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({ "operation": op }).to_string(),
            )
            .expect_err(
                "replacement ops without complete ceremony must return capability_unavailable",
            );
        assert!(matches!(
            err,
            MobileClientError::Failed { ref code, .. } if code == "capability_unavailable"
        ));
    }

    let cold_tmp = TempDir::new().expect("cold tmp");
    let cold = open_and_start_client(
        cold_tmp.path(),
        &origin,
        "inst-cold-vault",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    let puts_before_fail_hist = srv
        .state
        .lock()
        .unwrap()
        .called_paths
        .iter()
        .filter(|p| p.as_str() == "e2eeRecoveryVault:putImmutable")
        .count();
    srv.state.lock().unwrap().fail_history = true;
    // Also remove existing vault temporarily so vaultSetup reaches history prefetch rather than early-conflict.
    let saved_vault_current = srv.state.lock().unwrap().vault_current.take();
    drop(
        admin
            .runtime_call(
                "e2eeRecovery".to_string(),
                json!({ "operation": "vaultSetup" }).to_string(),
            )
            .expect_err("vaultSetup MUST fail if e2eeWorkspaces:history fails"),
    );
    let puts_after_fail_hist = srv
        .state
        .lock()
        .unwrap()
        .called_paths
        .iter()
        .filter(|p| p.as_str() == "e2eeRecoveryVault:putImmutable")
        .count();
    assert_eq!(
        puts_after_fail_hist, puts_before_fail_hist,
        "P0-1: vaultSetup MUST NOT write putImmutable if history prefetch failed"
    );
    srv.state.lock().unwrap().fail_history = false;
    srv.state.lock().unwrap().vault_current = saved_vault_current;
    let cold_err = cold
        .runtime_call(
            "e2eeRecovery".to_string(),
            json!({
                "operation": "vaultRestore",
                "workspaceId": ws_id,
                "fileBase64": rec_file_b64,
            })
            .to_string(),
        )
        .expect_err("cold restore without mailbox epochs must return capability_unavailable, never mark_unlocked");
    assert!(matches!(
        cold_err,
        MobileClientError::Failed { ref code, .. } if code == "capability_unavailable"
    ));

    admin.stop().expect("stop admin");
    cold.stop().expect("stop cold");
}

fn prepare_claimed_machine(
    secrets: &NodeDeviceSecrets,
    machine_id: &str,
    gid: [u8; 32],
    srv: &MockConvexServer,
    offer_id: &str,
    claim_secret_hex: &str,
    location: Option<&str>,
) -> lody_core::e2ee::machine_pairing::LocalE2eePrepareResponseV2 {
    let profile = ProtocolProfile::LODY_V1;
    let identity = secrets.derive_identity(&profile).unwrap();
    let offer_json = srv.state.lock().unwrap().machine_offers[offer_id]["offer"].clone();
    let ws_id = offer_json["workspaceId"].as_str().unwrap().to_string();
    let membership: [u8; 16] = loro_e2ee::from_hex(offer_json["membershipId"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let psid: [u8; 16] = loro_e2ee::from_hex(offer_id).unwrap().try_into().unwrap();
    let claim_secret: [u8; 32] = loro_e2ee::from_hex(claim_secret_hex)
        .unwrap()
        .try_into()
        .unwrap();
    let material = lody_core::e2ee::machine_pairing::LocalE2eePrepareResponseV2::build_signed(
        machine_id.to_string(),
        gid,
        membership,
        psid,
        loro_e2ee::loro_e2ee_core::protocol::pairing::KeyBundle {
            control_public_key: identity.control_public_key,
            signing_public_key: identity.signing_public_key,
            encryption_public_key: identity.encryption_public_key,
            transport_public_key: identity.transport_public_key,
        },
        [0x42; 32],
        lody_core::e2ee::machine_pairing::MachineKeyProtection::OsKeystore,
        &SignatureSeed::from_bytes(secrets.signature_seed),
        &profile,
    )
    .expect("build signed prepare material");
    let mac = lody_core::e2ee::machine_pairing::remote_machine_claim_mac_v1(
        &claim_secret,
        &psid,
        &gid,
        &material,
    )
    .expect("claim mac");

    let mut st = srv.state.lock().unwrap();
    if let Some(entry) = st.machine_offers.get_mut(offer_id) {
        entry["status"] = json!("claimed");
        entry["workspaceId"] = json!(ws_id);
        entry["machineId"] = json!(machine_id);
        entry["material"] = serde_json::to_value(&material).unwrap();
        entry["claimMac"] = json!(loro_e2ee::to_lower_hex(&mac));
        if let Some(loc) = location {
            entry["approximateLocation"] = json!(loc);
        }
    }
    material
}

#[test]
fn p1_machine_sharing_r34_and_re_admission_r14_r43_r12_r41() {
    let rt = tokio::runtime::Runtime::new().expect("tokio rt");
    let (addr, srv, handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    let _guard = handle;

    let admin_tmp = TempDir::new().expect("admin tmpdir");
    let events = Arc::new(CaptureEventsV2::default());
    let admin = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-rt1c".to_string(),
        base_data_dir: admin_tmp.path().to_string_lossy().to_string(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-mach".to_string(),
        control_api_url: origin.clone(),
        auth_issuer_url: origin,
        streams_sync_url: None,
        user_id: Some("2w8hg7s65mt3pgj9a1bnwsbcedx48wr".to_string()),
    })
    .expect("open admin");
    admin
        .start_v2(
            Box::new(StaticAuthBridge("tok-admin".to_string())),
            Some(Box::new(MemoryKekBridge)),
            None,
            Box::new(RecordingEventsProxy(Arc::clone(&events))),
        )
        .expect("start admin");

    let created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeCreateWorkspace".to_string(),
                json!({ "name": "Machine Team" }).to_string(),
            )
            .expect("create ws"),
    )
    .expect("parse created");
    let ws_id = created["workspaceId"].as_str().unwrap().to_string();
    let genesis_hash = created["genesisHash"].as_str().unwrap().to_string();
    let gid: [u8; 32] = loro_e2ee::from_hex(&genesis_hash)
        .unwrap()
        .try_into()
        .unwrap();
    let base_ts = events
        .events
        .lock()
        .unwrap()
        .first()
        .and_then(|v| v["timestampMs"].as_u64())
        .unwrap_or_else(|| {
            let probe_offer: Value = serde_json::from_str(
                &admin
                    .runtime_call(
                        "e2eeMachineOffer".to_string(),
                        json!({
                            "operation": "create",
                            "workspaceId": ws_id,
                            "deploymentUrl": "https://api.lody.test",
                            "ingressUrl": "https://streams.lody.test",
                            "ttlMs": 1_000,
                        })
                        .to_string(),
                    )
                    .expect("probe offer create"),
            )
            .expect("parse probe offer");
            probe_offer["expiresAt"]
                .as_u64()
                .expect("probe expiresAt")
                .saturating_sub(1_000)
        });

    // 1. R41: Default machine offer TTL MUST be 10 minutes (600_000 ms), NOT 30 min.
    let default_offer: Value = serde_json::from_str(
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
            .expect("default offer create"),
    )
    .expect("parse default offer");
    let default_exp = default_offer["expiresAt"].as_u64().expect("expiresAt");
    assert!(
        default_exp >= base_ts + 9 * 60 * 1_000 && default_exp <= base_ts + 11 * 60 * 1_000,
        "R41: default TTL must be ~10m (got exp={default_exp}, base={base_ts})"
    );
    let offer_id_1 = default_offer["offerId"].as_str().unwrap().to_string();
    let claim_secret_1 = default_offer["claimSecret"].as_str().unwrap().to_string();

    let secrets_1 = NodeDeviceSecrets {
        transport_seed: [11; 32],
        encryption_seed: [12; 32],
        signature_seed: [13; 32],
    };
    let material_1 = prepare_claimed_machine(
        &secrets_1,
        "mach-rt1c-1",
        gid,
        &srv,
        &offer_id_1,
        &claim_secret_1,
        Some("Tokyo, JP"),
    );

    // 2. R12: Poll returns confirmationSummary & machineLocation; wrong summary fails Approve!
    let polled_1: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "poll",
                    "workspaceId": ws_id,
                    "offerId": offer_id_1,
                })
                .to_string(),
            )
            .expect("poll offer 1"),
    )
    .expect("parse poll 1");
    let summary_1 = polled_1["confirmationSummary"]
        .as_str()
        .expect("R12: poll must return confirmationSummary")
        .to_string();
    assert_eq!(polled_1["machineLocation"], "Tokyo, JP");
    let offer_v2_1 =
        serde_json::from_value::<lody_core::e2ee::machine_pairing::RemoteMachineOfferV2>(
            srv.state.lock().unwrap().machine_offers[&offer_id_1]["offer"].clone(),
        )
        .unwrap();
    assert_eq!(
        summary_1,
        lody_core::e2ee::machine_pairing::remote_machine_summary_v2(&offer_v2_1, &material_1)
            .unwrap()
    );

    let wrong_sum_err = admin
        .runtime_call(
            "e2eeMachineOffer".to_string(),
            json!({
                "operation": "approve",
                "workspaceId": ws_id,
                "offerId": offer_id_1,
                "machineId": "mach-rt1c-1",
                "confirmationSummary": "deadbeef deadbeef deadbeef deadbeef deadbeef deadbeef deadbeef deadbeef",
            })
            .to_string(),
        )
        .expect_err("mismatched confirmationSummary MUST fail");
    assert!(matches!(
        wrong_sum_err,
        MobileClientError::Failed { ref code, .. } if code == "forbidden"
    ));

    let approved_1: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "approve",
                    "workspaceId": ws_id,
                    "offerId": offer_id_1,
                    "machineId": "mach-rt1c-1",
                    "confirmationSummary": summary_1,
                })
                .to_string(),
            )
            .expect("approve offer 1"),
    )
    .expect("parse approved 1");
    assert_eq!(approved_1["status"], "approved");

    // 3. R43: Verify mailbox put ID matches deterministic sha256(session, device_id, epoch).
    let put_1 = srv
        .state
        .lock()
        .unwrap()
        .mailbox_puts
        .last()
        .unwrap()
        .clone();
    let epoch_1 = put_1["epoch"].as_u64().unwrap() as u32;
    let mut id_in_1 = Vec::new();
    id_in_1.extend_from_slice(b"lody-e2ee/machine-mailbox-id/v1\0");
    id_in_1.extend_from_slice(offer_id_1.as_bytes());
    id_in_1.push(0);
    id_in_1.extend_from_slice(&material_1.device_id);
    id_in_1.extend_from_slice(&epoch_1.to_be_bytes());
    let expected_mbox_id_1 = loro_e2ee::to_lower_hex(&sha256_bytes(&id_in_1)[..16]);
    assert_eq!(put_1["id"], expected_mbox_id_1);

    // 4. R34: Machine sharing update MUST emit real encrypted CBOR frameHex (NO plaintext JSON!) and list decrypts it.
    let updated_sharing: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineSharingUpdate".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "machineId": "mach-rt1c-1",
                    "sharedWithTeam": true,
                    "projects": ["proj-alpha", "proj-beta"],
                })
                .to_string(),
            )
            .expect("e2eeMachineSharingUpdate"),
    )
    .expect("parse updated_sharing");
    assert_eq!(updated_sharing["ok"], true);
    let stored_ver = srv
        .state
        .lock()
        .unwrap()
        .sharing_versions
        .values()
        .next()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    let frame_hex = stored_ver["frameHex"].as_str().expect("frameHex");
    let frame_bytes = loro_e2ee::from_hex(frame_hex).expect("hex decode frame");
    let frame_text_lossy = String::from_utf8_lossy(&frame_bytes);
    assert!(
        !frame_text_lossy.contains("sharedWithTeam") && !frame_text_lossy.contains("proj-alpha"),
        "R34: frameHex MUST be encrypted content-v1 ciphertext, not plaintext JSON"
    );

    let listed_sharing: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineSharingList".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eeMachineSharingList"),
    )
    .expect("parse listed sharing");
    let pol = &listed_sharing["policies"][0];
    assert_eq!(pol["machineId"], "mach-rt1c-1");
    assert_eq!(pol["sharedWithTeam"], true);
    assert_eq!(pol["projects"], json!(["proj-alpha", "proj-beta"]));

    // Tampered machine sharing frameHex MUST fail closed! (Save/restore so subsequent R14 tests keep working.)
    let saved_sharing_frame = {
        let mut st = srv.state.lock().unwrap();
        let ver_list = st.sharing_versions.values_mut().next().unwrap();
        let orig = ver_list[0]["frameHex"].clone();
        let mut corrupted = loro_e2ee::from_hex(orig.as_str().unwrap()).unwrap();
        let last_idx = corrupted.len() - 1;
        corrupted[last_idx] ^= 0x5A;
        ver_list[0]["frameHex"] = json!(loro_e2ee::to_lower_hex(&corrupted));
        orig
    };
    drop(
        admin
            .runtime_call(
                "e2eeMachineSharingList".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect_err("R34: tampered machine sharing frameHex MUST fail verification"),
    );
    {
        let mut st = srv.state.lock().unwrap();
        let ver_list = st.sharing_versions.values_mut().next().unwrap();
        ver_list[0]["frameHex"] = saved_sharing_frame;
    }

    // 5. R14: Re-admit SAME `mach-rt1c-1` with new keys -> `replaces: Some(prev_device_id)` & epoch rotates!
    let offer_2: Value = serde_json::from_str(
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
            .expect("create offer 2"),
    )
    .expect("parse offer 2");
    let offer_id_2 = offer_2["offerId"].as_str().unwrap().to_string();
    let claim_secret_2 = offer_2["claimSecret"].as_str().unwrap().to_string();
    let secrets_2 = NodeDeviceSecrets {
        transport_seed: [21; 32],
        encryption_seed: [22; 32],
        signature_seed: [23; 32],
    };
    let material_2 = prepare_claimed_machine(
        &secrets_2,
        "mach-rt1c-1",
        gid,
        &srv,
        &offer_id_2,
        &claim_secret_2,
        None,
    );
    drop(
        admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "poll",
                    "workspaceId": ws_id,
                    "offerId": offer_id_2,
                })
                .to_string(),
            )
            .expect("poll offer 2"),
    );
    let rec_count_before = srv.state.lock().unwrap().workspaces[&ws_id]
        .records_hex
        .len();
    drop(
        admin
            .runtime_call(
                "e2eeMachineOffer".to_string(),
                json!({
                    "operation": "approve",
                    "workspaceId": ws_id,
                    "offerId": offer_id_2,
                    "machineId": "mach-rt1c-1",
                })
                .to_string(),
            )
            .expect("approve offer 2 (re-admission)"),
    );
    let records_after = srv.state.lock().unwrap().workspaces[&ws_id]
        .records_hex
        .clone();
    let admit_rec_bytes = loro_e2ee::from_hex(&records_after[rec_count_before]).unwrap();
    let decoded_rec = decode_record(&admit_rec_bytes, &ProtocolProfile::LODY_V1).unwrap();
    match decoded_rec.body {
        RecordBody::Ordinary {
            operation: Operation::AdmitDevice { replaces, .. },
            ..
        } => {
            assert_eq!(
                replaces,
                Some(material_1.device_id),
                "R14: re-admission must set replaces: Some(prev_device_id)"
            );
        }
        other => panic!("expected AdmitDevice record, got {other:?}"),
    }
    let put_2 = srv
        .state
        .lock()
        .unwrap()
        .mailbox_puts
        .last()
        .unwrap()
        .clone();
    let epoch_2 = put_2["epoch"].as_u64().unwrap() as u32;
    assert!(
        epoch_2 > epoch_1,
        "R14: re-admission MUST rotate epoch before mailbox put (epoch_1={epoch_1}, epoch_2={epoch_2})"
    );
    let mut id_in_2 = Vec::new();
    id_in_2.extend_from_slice(b"lody-e2ee/machine-mailbox-id/v1\0");
    id_in_2.extend_from_slice(offer_id_2.as_bytes());
    id_in_2.push(0);
    id_in_2.extend_from_slice(&material_2.device_id);
    id_in_2.extend_from_slice(&epoch_2.to_be_bytes());
    let expected_mbox_id_2 = loro_e2ee::to_lower_hex(&sha256_bytes(&id_in_2)[..16]);
    assert_eq!(put_2["id"], expected_mbox_id_2);

    // R14: After re-admitting `mach-rt1c-1` (`replaces: Some(prev_device_id)`),
    // e2eeMachineSharingList & e2eeMachineSharingUpdate MUST still resolve historical generation!
    let listed_after_replace: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineSharingList".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("R14: e2eeMachineSharingList after machine replacement"),
    )
    .expect("parse listed_after_replace");
    assert_eq!(
        listed_after_replace["policies"][0]["machineId"],
        "mach-rt1c-1"
    );
    assert_eq!(listed_after_replace["policies"][0]["sharedWithTeam"], true);
    assert_eq!(
        listed_after_replace["policies"][0]["projects"],
        json!(["proj-alpha", "proj-beta"])
    );
    let updated_after_replace: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineSharingUpdate".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "machineId": "mach-rt1c-1",
                    "sharedWithTeam": true,
                    "projects": ["proj-gamma"],
                })
                .to_string(),
            )
            .expect("R14: e2eeMachineSharingUpdate after machine replacement"),
    )
    .expect("parse updated_after_replace");
    assert_eq!(updated_after_replace["ok"], true);
    srv.state.lock().unwrap().omit_inline_sharing_version = true;
    let listed_v2: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeMachineSharingList".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("R14: list updated policy after replacement"),
    )
    .expect("parse listed_v2");
    assert_eq!(listed_v2["policies"][0]["projects"], json!(["proj-gamma"]));
    {
        let st = srv.state.lock().unwrap();
        assert!(st.called_with_kind.contains(&(
            "action".to_string(),
            "e2eeMachineSharing:readHead".to_string()
        )));
        assert!(st.called_with_kind.contains(&(
            "action".to_string(),
            "e2eeMachineSharing:readVersion".to_string()
        )));
    }

    admin.stop().expect("stop admin");
}

#[test]
fn p1_account_pairing_r09_dual_device_roundtrip() {
    let rt = tokio::runtime::Runtime::new().expect("tokio rt");
    let (addr, srv, handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    let _guard = handle;

    let admin_tmp = TempDir::new().expect("admin tmpdir");
    let peer_tmp = TempDir::new().expect("peer tmpdir");
    let admin = open_and_start_client(
        admin_tmp.path(),
        &origin,
        "inst-pair-admin",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    let created: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eeCreateWorkspace".to_string(),
                json!({ "name": "Pairing Workspace" }).to_string(),
            )
            .expect("create ws"),
    )
    .expect("parse create");
    let ws_id = created["workspaceId"].as_str().unwrap().to_string();

    // Brand-new second device `peer` has NO pinned workspaces yet; initiates account-level pairing!
    let peer = open_and_start_client(
        peer_tmp.path(),
        &origin,
        "inst-pair-peer",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    let req_start: Value = serde_json::from_str(
        &peer
            .runtime_call(
                "e2eePairStart".to_string(),
                json!({ "mode": "requester", "deviceLabel": "iPhone-Second" }).to_string(),
            )
            .expect("account-level e2eePairStart requester without pre-pinned workspaceId"),
    )
    .expect("parse req_start");
    let session_id = req_start["pairingSessionId"]
        .as_str()
        .expect("pairingSessionId")
        .to_string();
    let qr_payload = req_start["qrPayload"]
        .as_str()
        .expect("qrPayload")
        .to_string();
    assert!(
        qr_payload.starts_with("lody://pair/"),
        "R09: QR payload must use lody://pair/<code>, got {qr_payload}"
    );
    let req_safety = req_start["safetyNumber"]
        .as_str()
        .expect("requester safetyNumber")
        .to_string();

    // Approving with ONLY lookupId without inspecting pairingCode MUST fail!
    drop(
        admin
            .runtime_call(
                "e2eePairApprove".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "pairingSessionId": session_id,
                    "approve": true,
                })
                .to_string(),
            )
            .expect_err("R09: lookupId alone MUST NOT approve without raw pairingCode"),
    );

    // Approver scans QR payload -> identical safety number & preserves raw pairingCode!
    let app_start: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eePairStart".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "mode": "approver",
                    "pairingCode": qr_payload,
                })
                .to_string(),
            )
            .expect("e2eePairStart approver"),
    )
    .expect("parse app_start");
    assert_eq!(app_start["pairingSessionId"], session_id);
    assert_eq!(
        app_start["safetyNumber"].as_str(),
        Some(req_safety.as_str()),
        "R09: requester and approver safety numbers must be identical"
    );

    let approved: Value = serde_json::from_str(
        &admin
            .runtime_call(
                "e2eePairApprove".to_string(),
                json!({
                    "workspaceId": ws_id,
                    "pairingSessionId": session_id,
                    "approve": true,
                })
                .to_string(),
            )
            .expect("e2eePairApprove using preserved raw pairingCode"),
    )
    .expect("parse approved");
    assert_eq!(approved["ok"], true);
    assert_eq!(approved["status"], "approved");

    // Requester polls (without workspaceId!) -> unlocks & shares keys with admin!
    let polled: Value = serde_json::from_str(
        &peer
            .runtime_call(
                "e2eePairPoll".to_string(),
                json!({ "pairingSessionId": session_id }).to_string(),
            )
            .expect("e2eePairPoll requester"),
    )
    .expect("parse polled");
    assert_eq!(polled["status"], "approved", "polled={polled:?}");
    assert_eq!(polled["completedWorkspaceId"], ws_id);
    assert_eq!(polled["safetyNumber"].as_str(), Some(req_safety.as_str()));

    let msg = b"dual-device-paired-e2ee-secret".to_vec();
    let sealed = admin
        .seal_encrypted_attachment(
            ws_id.clone(),
            "sess-pair".to_string(),
            "file".to_string(),
            "pair.bin".to_string(),
            "application/octet-stream".to_string(),
            msg.clone(),
        )
        .expect("admin seal");
    let decrypted = peer
        .open_encrypted_attachment(
            ws_id,
            "sess-pair".to_string(),
            sealed.manifest_json,
            sealed.chunks,
        )
        .expect("paired peer must decrypt admin attachment");
    assert_eq!(decrypted, msg);

    admin.stop().expect("stop admin");
    peer.stop().expect("stop peer");

    // R09 ledger fallback: when `e2eeMembers:workspaces` omits BOTH top-level `membershipId`
    // AND `members[]`, requester resolves `memberId` from verified `e2eeWorkspaces:history`!
    srv.state.lock().unwrap().omit_members_in_workspaces = true;
    let peer_fb_tmp = TempDir::new().expect("peer fallback tmpdir");
    let peer_fb = open_and_start_client(
        peer_fb_tmp.path(),
        &origin,
        "inst-pair-peer-fb",
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
    );
    let fb_start: Value = serde_json::from_str(
        &peer_fb
            .runtime_call(
                "e2eePairStart".to_string(),
                json!({ "mode": "requester", "deviceLabel": "iPad-Fallback" }).to_string(),
            )
            .expect(
                "R09: requester MUST resolve memberId via ledger history when members[] is absent",
            ),
    )
    .expect("parse fb_start");
    assert!(fb_start["pairingSessionId"].as_str().is_some());
    peer_fb.stop().expect("stop peer_fb");
}

#[test]
fn p2_pins_r46_r47_genesis_validation_and_corrupt_pin_isolation() {
    let tmp = TempDir::new().expect("pins tmpdir");
    let data_dir = tmp.path().to_path_buf();
    let valid_gid = "ab".repeat(32);

    // 1. R47: Reject invalid genesis_hash formats (short, uppercase, non-hex) before persisting.
    {
        let client = open_and_start_client(&data_dir, "https://control.invalid", "inst-r47", "u1");
        for bad in ["not-hex", &"AB".repeat(32), &"11".repeat(31)] {
            let err = client
                .execute_json(
                    json!({
                        "schemaVersion": 1,
                        "command": {
                            "domain": "workspace",
                            "workspace_id": "ws-bad-gid",
                            "action": "pin_security_mode",
                            "schema_version": 1,
                            "payload": { "mode": "encrypted", "genesis_hash": bad }
                        }
                    })
                    .to_string(),
                )
                .expect_err("R47: invalid genesis_hash must be rejected");
            assert!(matches!(
                err,
                MobileClientError::Failed { ref code, .. } if code == "invalid_input"
            ));
        }

        // Write valid encrypted + plaintext pins cleanly.
        client
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "workspace",
                        "workspace_id": "ws-enc-ok",
                        "action": "pin_security_mode",
                        "schema_version": 1,
                        "payload": { "mode": "encrypted", "genesis_hash": valid_gid }
                    }
                })
                .to_string(),
            )
            .expect("pin valid encrypted");
        client
            .verify_plaintext_workspace("ws-plain-ok".to_string())
            .expect("pin valid plaintext");
        client.stop().expect("stop r47 client");
    }

    // 2. R46 Scenario A: Inject single corrupt entry into workspace_mode_pins.json ->
    //    must preserve valid encrypted pins AND raw corrupt entry, NEVER block plaintext!
    let pin_file = data_dir
        .join("servers")
        .join("srv-rt1c")
        .join("workspace_mode_pins.json");
    let mut disk_doc: Value =
        serde_json::from_slice(&std::fs::read(&pin_file).expect("read pin file")).unwrap();
    disk_doc["pins"]["ws-corrupt-entry"] = json!({ "corrupt": true });
    std::fs::write(&pin_file, serde_json::to_vec_pretty(&disk_doc).unwrap()).unwrap();

    {
        let client = open_and_start_client(&data_dir, "https://control.invalid", "inst-r46a", "u1");
        // Plaintext workspace access continues working!
        client
            .verify_plaintext_workspace("ws-plain-ok".to_string())
            .expect("R46: plaintext workspace must NOT be locked out by single corrupt entry");
        client
            .verify_plaintext_workspace("ws-plain-new".to_string())
            .expect("R46: new plaintext workspace write must succeed");
        // Valid encrypted workspace still blocks downgrade!
        drop(
            client
                .verify_plaintext_workspace("ws-enc-ok".to_string())
                .expect_err("valid encrypted pin must still block downgrade"),
        );
        // Corrupt entry itself is isolated and fails closed!
        let iso_err = client
            .verify_plaintext_workspace("ws-corrupt-entry".to_string())
            .expect_err("corrupt pin entry must fail closed");
        assert!(iso_err.to_string().contains("pin_entry_isolated"));
        client.stop().expect("stop r46a");

        // Verify corrupt entry was NOT silently wiped from disk!
        let persisted_after: Value =
            serde_json::from_slice(&std::fs::read(&pin_file).unwrap()).unwrap();
        assert_eq!(
            persisted_after["pins"]["ws-corrupt-entry"],
            json!({ "corrupt": true })
        );
        assert!(persisted_after["pins"]["ws-enc-ok"].is_object());
    }

    // 3. P2: Corrupt entire workspace_mode_pins.json MUST fail closed (NOT silently fail open
    //    to Plaintext!) AND bad file MUST NOT be silently wiped!
    let raw_corrupt_bytes = b"{not valid json!!!";
    std::fs::write(&pin_file, raw_corrupt_bytes).unwrap();
    {
        let client = open_and_start_client(&data_dir, "https://control.invalid", "inst-r46b", "u1");
        let plain_err = client
            .verify_plaintext_workspace("ws-plain-ok".to_string())
            .expect_err("P2: corrupt whole pin file MUST NOT silently fail open to Plaintext");
        assert!(plain_err.to_string().contains("pin_store_isolated"));
        let enc_err = client
            .execute_json(
                json!({
                    "schemaVersion": 1,
                    "command": {
                        "domain": "workspace",
                        "workspace_id": "ws-enc-ok",
                        "action": "pin_security_mode",
                        "schema_version": 1,
                        "payload": { "mode": "encrypted", "genesis_hash": valid_gid }
                    }
                })
                .to_string(),
            )
            .expect_err("corrupt whole pin store must isolate encrypted mode writes");
        assert!(enc_err.to_string().contains("pin_store_isolated"));
        client.stop().expect("stop r46b");
        assert_eq!(
            std::fs::read(&pin_file).unwrap(),
            raw_corrupt_bytes,
            "R46: corrupt pin file MUST NOT be silently wiped on disk"
        );
    }
}

#[test]
fn p0_static_scan_convex_action_kinds_and_crockford_vectors() {
    use lody_client::{ConvexMethodKind, E2eeConvexEndpoint};
    use zeroize::Zeroizing;

    // 1. Static drift guard: confirm `e2ee_runtime/**` uses ONLY strongly-typed
    //    `call_e2ee_endpoint` (zero raw `call_convex(` calls) AND verify `E2eeConvexEndpoint`
    //    binds every required Convex `action` endpoint to `ConvexMethodKind::Action`.
    let runtime_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../lody-client/src/e2ee_runtime");
    let mut endpoint_calls = 0usize;
    for entry in std::fs::read_dir(&runtime_dir).expect("read e2ee_runtime dir") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|s| s.to_str()) != Some("rs") {
            continue;
        }
        let src = std::fs::read_to_string(&path).expect("read rs file");
        assert!(
            !src.contains("call_convex("),
            "raw call_convex() must not appear in {}; use call_e2ee_endpoint(E2eeConvexEndpoint)",
            path.display()
        );
        endpoint_calls += src.matches("call_e2ee_endpoint(").count();
    }
    assert!(endpoint_calls > 0, "expected call_e2ee_endpoint calls");

    let dummy_cred = Zeroizing::new("0".repeat(64));
    for (ep, expected_path) in [
        (
            E2eeConvexEndpoint::E2eeWorkspacesHistory {
                workspace_id: "w".into(),
                from_index: 0,
                limit: None,
            },
            "e2eeWorkspaces:history",
        ),
        (
            E2eeConvexEndpoint::E2eeWorkspacesDeleteWorkspace {
                workspace_id: "w".into(),
            },
            "e2eeWorkspaces:deleteWorkspace",
        ),
        (
            E2eeConvexEndpoint::E2eeContentStreamsToken {
                workspace_id: "w".into(),
                credential: dummy_cred.clone(),
            },
            "e2eeContent:contentStreamsToken",
        ),
        (
            E2eeConvexEndpoint::E2eeMachineSharingReadHead {
                workspace_id: "w".into(),
                credential: dummy_cred.clone(),
                machine_id: "m".into(),
                owner_membership_id: "o".into(),
                generation: "g".into(),
                include_version: Some(true),
            },
            "e2eeMachineSharing:readHead",
        ),
        (
            E2eeConvexEndpoint::E2eeMachineSharingReadVersion {
                workspace_id: "w".into(),
                credential: dummy_cred,
                machine_id: "m".into(),
                owner_membership_id: "o".into(),
                generation: "g".into(),
                revision: 1,
            },
            "e2eeMachineSharing:readVersion",
        ),
    ] {
        assert_eq!(ep.kind(), ConvexMethodKind::Action);
        assert_eq!(ep.path(), expected_path);
    }

    // 2. Cross-language Crockford vector guard (`packages/e2ee-core/test/foundation.test.ts`):
    //    Verify real ledger records created for the two frozen TS Crockford test vectors
    //    encode the exact 32-byte userId bytes in genesis & membership records!
    let rt = tokio::runtime::Runtime::new().expect("tokio rt");
    let (addr, srv, handle) = rt.block_on(spawn_mock_convex());
    let origin = format!("http://{addr}");
    let _guard = handle;

    let vectors = [
        (
            "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
            "1f1711181f262d343b424950575e656c737a4473000000000000000000000000",
        ),
        (
            "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
            "25ffffffff07a5acb3bac1c8cfd6dde4ebf2f900070e1ca90000000000000000",
        ),
    ];
    for (idx, (account_id, expected_uid_hex)) in vectors.into_iter().enumerate() {
        let tmp = TempDir::new().expect("vec tmp");
        let client =
            open_and_start_client(tmp.path(), &origin, &format!("inst-vec-{idx}"), account_id);
        let created: Value = serde_json::from_str(
            &client
                .runtime_call(
                    "e2eeCreateWorkspace".to_string(),
                    json!({ "name": format!("Vec WS {idx}") }).to_string(),
                )
                .expect("create vec ws"),
        )
        .expect("parse create");
        let ws_id = created["workspaceId"].as_str().unwrap().to_string();
        let creator_uid_hex = {
            let st = srv.state.lock().unwrap();
            let rec0_hex = &st.workspaces[&ws_id].records_hex[0];
            let rec_bytes = loro_e2ee::from_hex(rec0_hex).unwrap();
            let decoded =
                decode_record(&rec_bytes, &ProtocolProfile::LODY_V1).expect("decode genesis");
            let RecordBody::Genesis { user_id, .. } = decoded.body else {
                panic!("expected genesis record");
            };
            loro_e2ee::to_lower_hex(&user_id)
        };
        assert_eq!(
            creator_uid_hex, expected_uid_hex,
            "P0-2: ledger userId for Crockford account {account_id} MUST match TS e2ee-core byte-for-byte"
        );
        client.stop().expect("stop vec client");
    }
}

struct RecordingEventsProxy(Arc<CaptureEventsV2>);

impl MobileEventListenerV2 for RecordingEventsProxy {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.0.on_client_event_v2(event);
    }
    fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
        self.0.on_external_doc_update(update);
    }
}
