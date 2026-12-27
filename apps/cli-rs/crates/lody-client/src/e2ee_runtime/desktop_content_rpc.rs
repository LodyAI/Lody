//! Desktop full-mode E2EE content crypto (`contentStreamsToken`, `seal`, `openContent`)
//! and signed RPC / execution-intent handlers (`prepareDispatch`, `acceptDispatchResponse`,
//! `prepareFeatureRpc`, `acceptFeatureRpcResponse`, `signPermissionResponse`,
//! `signScheduleDeclaration`, `signForkClaimResolution`).
//!
//! Locking contract:
//! - Never holds any global or per-account lock across KEK unwrap or network calls.
//! - Retains sent dispatch/feature originals per workspace in memory so retries return
//!   identical originals and response verification checks `requestId`, `requestDigest`,
//!   `epoch`, and `targetSigner` (re-sealing automatically on epoch mismatch).

use super::desktop_lifecycle::{map_desktop_runtime_err, validate_workspace_id};
use super::desktop_private::pending;
use super::{LoroE2eeRuntimeEngine, REPLY_SCHEMA_VERSION};
use crate::e2ee::ClientE2eeEngine;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{decode_hex_32, optional_str, random_bytes, require_str};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD};
use lody_core::e2ee::private_session::{FrameScope, Keyring, PrivateError, private_resource};
use lody_core::e2ee::rpc_secret::{
    E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES, E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES,
    E2eeRpcLane, e2ee_code_collab_v3_sealed_envelope_bytes, e2ee_rpc_policy,
    is_code_collab_v3_e2ee_method,
};
use lody_core::{
    ExecutionIntentSubject, IntentKind, is_member_signable_input, permission_response_content,
    turn_execution_content,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::WipeReason;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::cbor::{CborLimits, CborValue, encode_bounded};
use loro_e2ee::loro_e2ee_core::content::{
    ContentError, ContentErrorKind, ContentPurpose, derive_content_key_v1, open_content_v1,
    parse_p384_signing_key, seal_content_v1_with_nonce, validate_snapshot_offset,
};
use loro_e2ee::loro_e2ee_core::pq_sig::{derive_device_p384_key, device_sign};
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, Role};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{ActiveDevice, LedgerStateSnapshot, LedgerView};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

const CONTENT_HEADER_UPDATE_BATCH: u8 = 3;
const CONTENT_HEADER_SNAPSHOT: u8 = 4;
const FORK_RESOLUTION_DOMAIN: &[u8] = b"lody-e2ee/fork-resolution/v1\0";
const FEATURE_PAGE_BYTES: usize = 196_608;
const FEATURE_MAX_PAGES: usize = 128;
const MAX_RPC_FRAME_BYTES: usize = 1024 * 1024;
const MAX_FEATURE_RESULT_BYTES: usize = 16 * 1024 * 1024;
const CLOCK_SKEW_TOLERANCE_MS: u64 = 10 * 60_000;

#[derive(Clone, Debug)]
pub(super) struct RetainedDispatchOriginal {
    pub(super) target_machine_id: String,
    pub(super) target_device_id: [u8; 32],
    pub(super) target_signing_pk: [u8; 97],
    pub(super) epoch: u32,
    pub(super) request_id: String,
    pub(super) request_digest: [u8; 32],
    pub(super) requester_device: String,
    pub(super) requester_device_id: String,
    pub(super) e2ee_intent: String,
    pub(super) args_canonical: String,
    pub(super) frame: Vec<u8>,
}

#[derive(Clone, Debug)]
pub(super) struct RetainedFeatureOriginal {
    pub(super) target_machine_id: String,
    pub(super) target_device_id: [u8; 32],
    pub(super) target_signing_pk: [u8; 97],
    pub(super) epoch: u32,
    pub(super) request_id: String,
    pub(super) request_digest: [u8; 32],
    pub(super) expires_at: u64,
    pub(super) requester_device: String,
    pub(super) requester_device_id: String,
    pub(super) input_canonical: String,
    pub(super) frames: Vec<Vec<u8>>,
    pub(super) response_pages: BTreeMap<u32, (u32, u32, Vec<u8>)>,
}

#[derive(Clone, Debug, Default)]
pub(super) struct DesktopRpcOriginals {
    pub(super) dispatches: BTreeMap<(String, String), RetainedDispatchOriginal>,
    pub(super) features: BTreeMap<String, RetainedFeatureOriginal>,
}

fn invalid_input(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn wipe_code(reason: WipeReason) -> &'static str {
    match reason {
        WipeReason::MemberRemoved => "e2ee_member_removed",
        WipeReason::DeviceRevoked => "e2ee_device_revoked",
    }
}

fn canonical_sorted_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonical_sorted_value).collect()),
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut out = serde_json::Map::new();
            for (k, v) in entries {
                out.insert(k.clone(), canonical_sorted_value(v));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn canonical_json_str(value: &Value) -> PortResult<String> {
    serde_json::to_string(&canonical_sorted_value(value))
        .map_err(|_| invalid_input("e2ee_invalid-input"))
}

fn decode_b64_field(payload: &Value, key: &str) -> PortResult<Vec<u8>> {
    let raw = payload
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
    B64_STD
        .decode(raw)
        .map_err(|_| invalid_input("e2ee_invalid-input"))
}

fn parse_content_room_and_purpose(
    workspace_id: &WorkspaceId,
    room: &Value,
    context: &Value,
) -> PortResult<(String, ContentPurpose, bool, Option<String>)> {
    let protocol = context
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let version = context.get("version").and_then(Value::as_u64);
    let kind_str = context
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if protocol != "loro-streams-crdt-payload-protection" || version != Some(2) {
        return Err(invalid_input("e2ee_invalid-input"));
    }
    let is_snapshot = match kind_str {
        "update_batch" => false,
        "snapshot" => true,
        _ => return Err(invalid_input("e2ee_invalid-input")),
    };
    let continuation_offset = context
        .get("continuationOffset")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    if is_snapshot && let Some(ref off) = continuation_offset {
        validate_snapshot_offset(off, true).map_err(|_| invalid_input("e2ee_invalid-input"))?;
    }

    let room_kind = room
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
    match room_kind {
        "meta" => {
            let purpose = if is_snapshot {
                ContentPurpose::FlockSnapshot
            } else {
                ContentPurpose::FlockUpdate
            };
            Ok((
                "meta".to_string(),
                purpose,
                is_snapshot,
                continuation_offset,
            ))
        }
        "doc" => {
            let doc_id = room
                .get("docId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 1000)
                .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
            let purpose = if is_snapshot {
                ContentPurpose::DocSnapshot
            } else {
                ContentPurpose::DocUpdate
            };
            Ok((
                format!("doc:{doc_id}"),
                purpose,
                is_snapshot,
                continuation_offset,
            ))
        }
        "flock" => {
            let flock_doc_id = room
                .get("flockDocId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 1000)
                .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
            // Enforce workspace ownership of flock doc IDs (`<ws>:...` or `machine:<ws>:...`).
            let ws_prefix = format!("{}:", workspace_id.0);
            let machine_prefix = format!("machine:{}:", workspace_id.0);
            let owns_flock = flock_doc_id.starts_with(&ws_prefix)
                || flock_doc_id.starts_with(&machine_prefix)
                || flock_doc_id == workspace_id.0;
            if !owns_flock {
                return Err(invalid_input("e2ee_invalid-input"));
            }
            let purpose = if is_snapshot {
                ContentPurpose::FlockSnapshot
            } else {
                ContentPurpose::FlockUpdate
            };
            Ok((
                format!("flock:{flock_doc_id}"),
                purpose,
                is_snapshot,
                continuation_offset,
            ))
        }
        "roost" => {
            if is_snapshot {
                return Err(invalid_input("e2ee_invalid-input"));
            }
            let stream_id = room
                .get("streamId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 1000)
                .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
            let expected_prefix = format!("{}:sh:", workspace_id.0);
            let Some(session_id) = stream_id.strip_prefix(&expected_prefix) else {
                return Err(invalid_input("e2ee_invalid-input"));
            };
            if session_id.is_empty() || session_id.contains(':') {
                return Err(invalid_input("e2ee_invalid-input"));
            }
            Ok((
                format!("roost:{}:sh:{session_id}", workspace_id.0),
                ContentPurpose::RoostUpdate,
                false,
                None,
            ))
        }
        _ => Err(invalid_input("e2ee_invalid-input")),
    }
}

fn find_target_machine<'a>(
    ledger: &'a LedgerStateSnapshot,
    machine_id: &str,
) -> PortResult<&'a ActiveDevice> {
    ledger
        .devices
        .values()
        .find(|d| d.kind == DeviceKind::Machine && d.machine_id.as_deref() == Some(machine_id))
        .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_machine_not_owned"))
}

fn device_signing_pk(dev: &ActiveDevice) -> PortResult<[u8; 97]> {
    <[u8; 97]>::try_from(dev.key_bundle.signing_public_key())
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger"))
}

fn require_non_guest_member(
    ledger: &LedgerStateSnapshot,
    device_id: &[u8; 32],
) -> PortResult<Role> {
    let dev = ledger
        .devices
        .get(device_id)
        .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"))?;
    if !matches!(dev.kind, DeviceKind::Personal | DeviceKind::Machine) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_unauthorized",
        ));
    }
    let member = ledger
        .members
        .get(&dev.membership_id)
        .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_member_removed"))?;
    if member.role == Role::Guest {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_unauthorized",
        ));
    }
    Ok(member.role)
}

fn schedule_definition_fingerprint(document: &Value) -> PortResult<([u8; 32], String, String)> {
    let def = document
        .get("definition")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
    let prompt = document
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
    let schedule_id = def
        .get("scheduleId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input("e2ee_invalid-input"))?
        .to_string();
    let machine_id = def
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input("e2ee_invalid-input"))?
        .to_string();

    let mut execution = def.clone();
    for cosmetic in ["title", "createdAt", "updatedAt", "createdBy"] {
        execution.remove(cosmetic);
    }
    execution
        .entry("destination".to_string())
        .or_insert_with(|| json!({ "kind": "new_session" }));

    let mut payload = serde_json::Map::new();
    payload.insert("definition".to_string(), Value::Object(execution));
    payload.insert("prompt".to_string(), Value::String(prompt.to_string()));
    if let Some(msg) = document.get("message").filter(|v| !v.is_null()) {
        payload.insert("message".to_string(), msg.clone());
    }
    let canonical = canonical_json_str(&Value::Object(payload))?;
    let digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
    Ok((digest, schedule_id, machine_id))
}

fn decode_hex_exact<const N: usize>(raw: &str) -> PortResult<[u8; N]> {
    if raw.len() != N * 2 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid_input("e2ee_invalid-input"));
    }
    let bytes = hex::decode(raw).map_err(|_| invalid_input("e2ee_invalid-input"))?;
    bytes
        .try_into()
        .map_err(|_| invalid_input("e2ee_invalid-input"))
}

fn map_content_open_err(err: ContentError) -> PortError {
    match err.kind {
        ContentErrorKind::UnknownKey
        | ContentErrorKind::MissingProvider
        | ContentErrorKind::Unauthorized => {
            PortError::new(PortErrorKind::Unavailable, "e2ee_key-pending")
        }
        ContentErrorKind::Unsupported => PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_unsupported-streams-header",
        ),
        ContentErrorKind::CryptoAuthFailed
        | ContentErrorKind::PolicyMismatch
        | ContentErrorKind::Protocol => {
            PortError::new(PortErrorKind::Forbidden, "e2ee_crypto-auth-failed")
        }
    }
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn require_open_desktop_reader(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        let has_reader = self
            .desktop_readers
            .read()
            .get(workspace_id)
            .is_some_and(|m| !m.is_empty());
        if has_reader {
            return Ok(());
        }
        if let Some(lody_ports::WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.pinned_mode(workspace_id)
            && let Ok(gid) = decode_hex_32(&genesis_hash, "genesisHash")
            && let Ok(Some(stored)) = self.store.load(&self.custody_scope(gid)).await
            && let Some(wipe) = stored.safety_flags.effective_wipe_reason()
        {
            return Err(PortError::new(PortErrorKind::Forbidden, wipe_code(wipe)));
        }
        Err(PortError::new(PortErrorKind::Forbidden, "e2ee_not_open"))
    }

    pub(super) async fn load_verified_ledger_for_desktop(
        &self,
        workspace_id: &WorkspaceId,
        gid: [u8; 32],
    ) -> PortResult<(LedgerStateSnapshot, u64, [u8; 32])> {
        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let status = rt
            .status_snapshot()
            .await
            .map_err(|e| map_desktop_runtime_err(&e))?;
        if let Some(wipe) = status.wiped_reason.or(status.pending_wipe) {
            return Err(PortError::new(PortErrorKind::Forbidden, wipe_code(wipe)));
        }
        if status.upgrade_required.is_some() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_upgrade-required",
            ));
        }
        let ledger = rt
            .inspect_verified_ledger()
            .await
            .map_err(|e| map_desktop_runtime_err(&e))?;
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(PortError::new(PortErrorKind::Forbidden, wipe_code(wipe)));
        }
        if stored.upgrade_required || !stored.safety_flags.upgrade_halts.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_upgrade-required",
            ));
        }
        let ckpt = loro_e2ee::LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
            .map_err(|e| map_desktop_runtime_err(&e))?;
        if ckpt.length == 0 {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "e2ee_invalid-ledger",
            ));
        }
        Ok((ledger, ckpt.length - 1, ckpt.head))
    }

    pub(super) async fn load_verified_ledger_view_for_desktop(
        &self,
        workspace_id: &WorkspaceId,
        gid: [u8; 32],
    ) -> PortResult<LedgerView> {
        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let status = rt
            .status_snapshot()
            .await
            .map_err(|e| map_desktop_runtime_err(&e))?;
        if let Some(wipe) = status.wiped_reason.or(status.pending_wipe) {
            return Err(PortError::new(PortErrorKind::Forbidden, wipe_code(wipe)));
        }
        if status.upgrade_required.is_some() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_upgrade-required",
            ));
        }
        self.load_retained_ledger_view(gid).await
    }

    pub(super) async fn load_retained_ledger_view(&self, gid: [u8; 32]) -> PortResult<LedgerView> {
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(PortError::new(PortErrorKind::Forbidden, wipe_code(wipe)));
        }
        if stored.upgrade_required || !stored.safety_flags.upgrade_halts.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_upgrade-required",
            ));
        }
        let ckpt = loro_e2ee::LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
            .map_err(|e| map_desktop_runtime_err(&e))?;
        if ckpt.length == 0 {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "e2ee_invalid-ledger",
            ));
        }
        let expected = RetainedStateExpectation {
            genesis: ckpt.genesis,
            position: ckpt.length.saturating_sub(1),
            head: ckpt.head,
            state_digest: Some(ckpt.state_digest),
            supported_capabilities: None,
        };
        self.verifier
            .restore_retained_state(
                &ckpt.retained_state_v7,
                &expected,
                &ProtocolProfile::LODY_V1,
            )
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    }

    pub(super) async fn handle_desktop_content_streams_token(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let custody = self
            .unseal_workspace_custody_checked(workspace_id, None, false)
            .await?;
        let cloud = self.require_cloud_rpc()?;
        let rejected_token = optional_str(payload, "rejectedToken").map(ToOwned::to_owned);
        let rpc_only = payload.get("rpcOnly").and_then(Value::as_bool);
        let credential_hex = custody.credential_hex;
        let reply = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeContentStreamsToken {
                workspace_id: workspace_id.0.clone(),
                credential: credential_hex.clone(),
                rejected_token,
                rpc_only,
            })
            .await?;
        if reply.get("bucketId").and_then(Value::as_str)
            != Some(crate::rooms::LODY_E2EE_STREAMS_BUCKET_ID)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invalid encrypted content bucket",
            ));
        }
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let expires_at_epoch_ms = reply
            .get("expiresAt")
            .and_then(Value::as_u64)
            .or_else(|| {
                reply
                    .get("expiresIn")
                    .and_then(Value::as_u64)
                    .filter(|&secs| secs > 0)
                    .map(|secs| now_ms.saturating_add(secs.saturating_mul(1_000)))
            })
            .unwrap_or(0);
        let grant = lody_ports::StreamsSyncToken {
            token: reply
                .get("token")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            sync_url: reply
                .get("gatewayBaseUrl")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            expires_at_epoch_ms,
        };
        if !super::is_usable_content_grant(&grant, credential_hex.as_str(), now_ms) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invalid encrypted content grant",
            ));
        }
        Ok(reply)
    }

    pub(super) async fn handle_desktop_seal(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let min_epoch = payload
            .get("epoch")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let room = payload
            .get("room")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let context = payload
            .get("context")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let (resource, purpose, is_snapshot, continuation_offset) =
            parse_content_room_and_purpose(workspace_id, room, context)?;
        let plaintext = Zeroizing::new(decode_b64_field(payload, "plaintextB64")?);
        let additional_data = decode_b64_field(payload, "additionalDataB64")?;

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, _, _) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let _role = require_non_guest_member(&ledger, &custody.device_id)?;

        if ledger.rotation_required {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_key-update-required",
            ));
        }
        if min_epoch > ledger.epoch {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_key-update-required",
            ));
        }
        let epoch = ledger.epoch;
        let epoch_key = custody
            .open_installed_epoch(epoch, &ledger.epoch_commitment)?
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required"))?;
        let content_key = Zeroizing::new(
            derive_content_key_v1(&epoch_key, &genesis, epoch, &resource, purpose)
                .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?,
        );
        let p384 =
            derive_device_p384_key(&custody.secrets.signature_seed, &ProtocolProfile::LODY_V1);
        let (signer, _) = parse_p384_signing_key(p384.private_scalar())
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
        let nonce = random_bytes::<24>()?;
        let plaintext = if let Some((id, control)) = private_resource(&resource) {
            let view = self
                .load_verified_ledger_view_for_desktop(workspace_id, genesis)
                .await?;
            let keys = self.private_ring(workspace_id, &custody, &view, id, control, true)?;
            keys.authorize_author(&view, &custody.device_id)
                .map_err(|_| pending())?;
            Zeroizing::new(
                keys.seal(
                    FrameScope {
                        genesis: &genesis,
                        epoch,
                        resource: &resource,
                        purpose,
                    },
                    &epoch_key,
                    &plaintext,
                )
                .map_err(|_| pending())?,
            )
        } else {
            plaintext
        };
        let sealed = seal_content_v1_with_nonce(
            &content_key,
            &genesis,
            epoch,
            &resource,
            purpose,
            if is_snapshot {
                continuation_offset.as_deref()
            } else {
                None
            },
            &custody.device_id,
            &signer,
            &additional_data,
            &plaintext,
            &nonce,
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;

        let header = [if is_snapshot {
            CONTENT_HEADER_SNAPSHOT
        } else {
            CONTENT_HEADER_UPDATE_BATCH
        }];
        Ok(json!({
            "headerB64": B64_STD.encode(header),
            "sealedB64": B64_STD.encode(sealed),
        }))
    }

    pub(super) async fn handle_desktop_open_content(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let room = payload
            .get("room")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let context = payload
            .get("context")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let (resource, purpose, is_snapshot, continuation_offset) =
            parse_content_room_and_purpose(workspace_id, room, context)?;
        let header = decode_b64_field(payload, "headerB64")?;
        let expected_hdr = if is_snapshot {
            CONTENT_HEADER_SNAPSHOT
        } else {
            CONTENT_HEADER_UPDATE_BATCH
        };
        if header.as_slice() != [expected_hdr] {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_unsupported-streams-header",
            ));
        }
        let sealed = decode_b64_field(payload, "sealedB64")?;
        let additional_data = decode_b64_field(payload, "additionalDataB64")?;

        let custody = self
            .unseal_workspace_custody_checked(
                workspace_id,
                None,
                private_resource(&resource).is_some(),
            )
            .await?;
        let genesis = custody.scope.group_id;
        let ledger_view = self
            .load_verified_ledger_view_for_desktop(workspace_id, genesis)
            .await?;

        let private = private_resource(&resource)
            .map(|(id, control)| {
                self.private_ring(workspace_id, &custody, &ledger_view, id, control, false)
            })
            .transpose()?;
        let (plaintext, meta) = open_content_v1(
            &sealed,
            &genesis,
            &resource,
            purpose,
            if is_snapshot {
                continuation_offset.as_deref()
            } else {
                None
            },
            &additional_data,
            |_epoch, signer_device_id| {
                if let Some(keys) = &private
                    && (keys
                        .authorize_author(&ledger_view, signer_device_id)
                        .is_err()
                        || is_snapshot && !ledger_view.content_permissions(signer_device_id).0)
                {
                    return Err(ContentError {
                        kind: ContentErrorKind::Unauthorized,
                        message: "unauthorized private author".into(),
                    });
                }
                let signing_pk = ledger_view
                    .historical_device_signing_key(signer_device_id)
                    .ok_or_else(|| ContentError {
                        kind: ContentErrorKind::UnknownKey,
                        message: "unknown signer device".to_string(),
                    })?;
                <[u8; 97]>::try_from(signing_pk).map_err(|_| ContentError {
                    kind: ContentErrorKind::CryptoAuthFailed,
                    message: "invalid signer key".to_string(),
                })
            },
            |epoch| {
                let epoch_key = custody
                    .open_epoch_by_number(epoch)
                    .map_err(|_| ContentError {
                        kind: ContentErrorKind::UnknownKey,
                        message: "epoch unwrap failed".to_string(),
                    })?
                    .ok_or_else(|| ContentError {
                        kind: ContentErrorKind::UnknownKey,
                        message: format!("missing epoch key {epoch}"),
                    })?;
                derive_content_key_v1(&epoch_key, &genesis, epoch, &resource, purpose)
            },
        )
        .map_err(map_content_open_err)?;
        let plaintext = if let Some(keys) = private {
            let epoch_key = custody
                .open_epoch_by_number(meta.epoch)?
                .ok_or_else(pending)?;
            let open = |keys: &Keyring| {
                keys.open(
                    FrameScope {
                        genesis: &genesis,
                        epoch: meta.epoch,
                        resource: &resource,
                        purpose,
                    },
                    &epoch_key,
                    &plaintext,
                )
            };
            match open(&keys) {
                Err(PrivateError::MissingKey) => {
                    let Some((id, false)) = private_resource(&resource) else {
                        return Err(pending());
                    };
                    let refreshed = self
                        .refresh_private_ring(workspace_id, &custody, &ledger_view, id)
                        .await?;
                    open(&refreshed).map_err(|_| pending())?
                }
                result => result.map_err(|_| pending())?,
            }
        } else {
            Zeroizing::new(plaintext)
        };
        Ok(json!({
            "plaintextB64": B64_STD.encode(&*plaintext),
        }))
    }

    pub(super) async fn handle_desktop_prepare_dispatch(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let target_machine_id = require_str(payload, "targetMachineId")
            .map_err(|_| invalid_input("e2ee_invalid-input"))?
            .to_string();
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let session_id = require_str(input, "sessionId")
            .map_err(|_| invalid_input("e2ee_invalid-input"))?
            .to_string();
        let user_turn_id = require_str(input, "userTurnId")
            .map_err(|_| invalid_input("e2ee_invalid-input"))?
            .to_string();
        let user_id = require_str(input, "userId")
            .map_err(|_| invalid_input("e2ee_invalid-input"))?
            .to_string();
        let timestamp = require_str(input, "timestamp")
            .map_err(|_| invalid_input("e2ee_invalid-input"))?
            .to_string();
        let input_config = input
            .get("inputConfig")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?
            .clone();
        if !is_member_signable_input(&input_config) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_rpc_invalid",
            ));
        }

        let normalized_args = json!({
            "sessionId": session_id,
            "userTurnId": user_turn_id,
            "userId": user_id,
            "timestamp": timestamp,
            "inputConfig": input_config,
        });
        let args_canonical = canonical_json_str(&normalized_args)?;

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, ledger_pos, ledger_head) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let _role = require_non_guest_member(&ledger, &custody.device_id)?;
        if ledger.rotation_required {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_key-update-required",
            ));
        }
        let target = find_target_machine(&ledger, &target_machine_id)?;
        let target_device_id = target.device_id;
        let target_signing_pk = device_signing_pk(target)?;
        let epoch = ledger.epoch;
        let own_device = ledger
            .devices
            .get(&custody.device_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"))?;
        let requester_device = hex::encode(own_device.key_bundle.transport_public_key());
        let requester_device_id = hex::encode(custody.device_id);

        let key = (session_id.clone(), user_turn_id.clone());
        if let Some(existing) = self
            .desktop_rpc_originals
            .read()
            .get(workspace_id)
            .and_then(|o| o.dispatches.get(&key))
            .cloned()
        {
            if existing.target_machine_id != target_machine_id
                || existing.target_device_id != target_device_id
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_rpc_target_changed",
                ));
            }
            if existing.args_canonical != args_canonical
                || existing.requester_device != requester_device
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_rpc_intent_conflict",
                ));
            }
            if existing.epoch == epoch {
                return Ok(json!({
                    "requestId": existing.request_id,
                    "targetMachineId": existing.target_machine_id,
                    "frameHex": hex::encode(&existing.frame),
                    "requesterDevice": existing.requester_device,
                    "requesterDeviceId": existing.requester_device_id,
                    "expiresAt": 0,
                    "e2eeIntent": existing.e2ee_intent,
                }));
            }
        }

        let content = turn_execution_content(&input_config, None, None)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_rpc_invalid"))?;
        let content_digest: [u8; 32] = Sha256::digest(content.as_bytes()).into();
        let subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: workspace_id.0.clone(),
            target_machine_id: target_machine_id.clone(),
            scope: session_id.clone(),
            message_id: user_turn_id.clone(),
            content_digest,
            ledger_position: ledger_pos,
            ledger_head,
        };
        let profile = ProtocolProfile::LODY_V1;
        let intent_record = subject.sign_record_with_device_seed(
            &custody.secrets.signature_seed,
            custody.device_id,
            &profile,
        )?;
        let e2ee_intent = intent_record.encode_base64url()?;

        let epoch_key = custody
            .open_installed_epoch(epoch, &ledger.epoch_commitment)?
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required"))?;
        let resource = format!(
            "rpc:{}",
            URL_SAFE_NO_PAD.encode(target_machine_id.as_bytes())
        );
        let req_key = Zeroizing::new(
            derive_content_key_v1(
                &epoch_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::RpcRequest,
            )
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?,
        );
        let p384 = derive_device_p384_key(&custody.secrets.signature_seed, &profile);
        let (signer, _) = parse_p384_signing_key(p384.private_scalar())
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;

        let req_id_bytes = random_bytes::<16>()?;
        let request_id = hex::encode(req_id_bytes);
        let method = "session/dispatch-turn";
        let params_bytes = Zeroizing::new(
            serde_json::to_vec(&json!({
                "sessionId": session_id,
                "userTurnId": user_turn_id,
                "userId": user_id,
                "timestamp": timestamp,
                "inputConfig": input_config,
                "e2eeIntent": e2ee_intent,
            }))
            .map_err(|_| invalid_input("e2ee_rpc_invalid"))?,
        );
        let mut body = Zeroizing::new(vec![0u8]);
        body.extend_from_slice(&req_id_bytes);
        body.extend_from_slice(&0u64.to_be_bytes());
        body.extend_from_slice(&(method.len() as u16).to_be_bytes());
        body.extend_from_slice(method.as_bytes());
        body.extend_from_slice(&(params_bytes.len() as u32).to_be_bytes());
        body.extend_from_slice(&params_bytes);

        let frame = seal_content_v1_with_nonce(
            &req_key,
            &genesis,
            epoch,
            &resource,
            ContentPurpose::RpcRequest,
            None,
            &custody.device_id,
            &signer,
            &[],
            &body,
            &random_bytes::<24>()?,
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
        let request_digest: [u8; 32] = Sha256::digest(&frame).into();

        let retained = RetainedDispatchOriginal {
            target_machine_id: target_machine_id.clone(),
            target_device_id,
            target_signing_pk,
            epoch,
            request_id: request_id.clone(),
            request_digest,
            requester_device: requester_device.clone(),
            requester_device_id: requester_device_id.clone(),
            e2ee_intent: e2ee_intent.clone(),
            args_canonical,
            frame: frame.clone(),
        };
        let mut guard = self.desktop_rpc_originals.write();
        let entry = guard
            .entry(workspace_id.clone())
            .or_default()
            .dispatches
            .entry(key)
            .or_insert(retained.clone());
        if entry.epoch != epoch {
            *entry = retained;
        }
        let final_entry = entry.clone();
        drop(guard);

        Ok(json!({
            "requestId": final_entry.request_id,
            "targetMachineId": final_entry.target_machine_id,
            "frameHex": hex::encode(&final_entry.frame),
            "requesterDevice": final_entry.requester_device,
            "requesterDeviceId": final_entry.requester_device_id,
            "expiresAt": 0,
            "e2eeIntent": final_entry.e2ee_intent,
        }))
    }

    pub(super) async fn handle_desktop_accept_dispatch_response(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let target_machine_id = require_str(payload, "targetMachineId")
            .map_err(|_| invalid_input("e2ee_invalid-input"))?;
        let frame_hex =
            require_str(payload, "frameHex").map_err(|_| invalid_input("e2ee_invalid-input"))?;
        if frame_hex.len() > MAX_RPC_FRAME_BYTES * 2 {
            return Err(invalid_input("e2ee_rpc_response_binding"));
        }
        let frame =
            hex::decode(frame_hex).map_err(|_| invalid_input("e2ee_rpc_response_binding"))?;
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let session_id =
            require_str(input, "sessionId").map_err(|_| invalid_input("e2ee_invalid-input"))?;
        let user_turn_id =
            require_str(input, "userTurnId").map_err(|_| invalid_input("e2ee_invalid-input"))?;
        let user_id =
            require_str(input, "userId").map_err(|_| invalid_input("e2ee_invalid-input"))?;
        let timestamp =
            require_str(input, "timestamp").map_err(|_| invalid_input("e2ee_invalid-input"))?;
        let input_config = input
            .get("inputConfig")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let args_canonical = canonical_json_str(&json!({
            "sessionId": session_id,
            "userTurnId": user_turn_id,
            "userId": user_id,
            "timestamp": timestamp,
            "inputConfig": input_config,
        }))?;

        let key = (session_id.to_string(), user_turn_id.to_string());
        let saved = self
            .desktop_rpc_originals
            .read()
            .get(workspace_id)
            .and_then(|o| o.dispatches.get(&key))
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_rpc_original_missing"))?;
        if saved.target_machine_id != target_machine_id {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_rpc_original_missing",
            ));
        }
        if saved.args_canonical != args_canonical {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_intent_conflict",
            ));
        }

        let custody = self
            .unseal_workspace_custody_checked(workspace_id, None, false)
            .await?;
        let genesis = custody.scope.group_id;
        let (ledger, _, _) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let live_target = find_target_machine(&ledger, target_machine_id)?;
        if live_target.device_id != saved.target_device_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_original_missing",
            ));
        }

        let epoch_key = custody
            .open_epoch_by_number(saved.epoch)?
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_key-pending"))?;
        let resource = format!(
            "rpc:{}",
            URL_SAFE_NO_PAD.encode(target_machine_id.as_bytes())
        );
        let resp_key = Zeroizing::new(
            derive_content_key_v1(
                &epoch_key,
                &genesis,
                saved.epoch,
                &resource,
                ContentPurpose::RpcResponse,
            )
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?,
        );
        let (plain, _) = open_content_v1(
            &frame,
            &genesis,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &[],
            |ep, signer| {
                if ep == saved.epoch && *signer == saved.target_device_id {
                    Ok(saved.target_signing_pk)
                } else {
                    Err(ContentError {
                        kind: ContentErrorKind::Unauthorized,
                        message: "wrong RPC signer".to_string(),
                    })
                }
            },
            |_| Ok((*resp_key).clone()),
        )
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_response_binding"))?;
        let bytes = Zeroizing::new(plain);
        if bytes.len() < 58 || bytes[0] != 0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_rpc_response_binding",
            ));
        }
        if hex::encode(&bytes[1..17]) != saved.request_id || bytes[17..49] != saved.request_digest {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_rpc_response_binding",
            ));
        }
        let kind = bytes[49];
        let seq = u32::from_be_bytes([bytes[50], bytes[51], bytes[52], bytes[53]]);
        let payload_len = u32::from_be_bytes([bytes[54], bytes[55], bytes[56], bytes[57]]) as usize;
        if kind != 0 || seq != 0 || payload_len != bytes.len().saturating_sub(58) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_rpc_response_binding",
            ));
        }
        let ack: Value = serde_json::from_slice(&bytes[58..])
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_response_binding"))?;
        let ack_ok = ack.get("type").and_then(Value::as_str)
            == Some("session/dispatch-turn_response")
            && ack.get("sessionId").and_then(Value::as_str) == Some(session_id)
            && ack.get("userTurnId").and_then(Value::as_str) == Some(user_turn_id)
            && ack.get("accepted").and_then(Value::as_bool).is_some()
            && matches!(
                ack.get("disposition").and_then(Value::as_str),
                Some("accepted" | "duplicate" | "already-terminal" | "not-owned" | "error")
            );
        if !ack_ok {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_rpc_response_binding",
            ));
        }
        Ok(ack)
    }

    pub(super) async fn handle_desktop_prepare_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_feature_invalid"))?;
        let request_id = require_str(input, "requestId")
            .map_err(|_| invalid_input("e2ee_feature_invalid"))?
            .to_string();
        let req_id_bytes = decode_hex_exact::<16>(&request_id)
            .map_err(|_| invalid_input("e2ee_feature_invalid"))?;
        let request = input
            .get("request")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_feature_invalid"))?;
        let req_ws = require_str(request, "workspaceId")
            .map_err(|_| invalid_input("e2ee_feature_invalid"))?;
        if req_ws != workspace_id.0 {
            return Err(invalid_input("e2ee_feature_invalid"));
        }
        let target_machine_id = require_str(request, "machineId")
            .map_err(|_| invalid_input("e2ee_feature_invalid"))?
            .to_string();
        let method = require_str(request, "method")
            .map_err(|_| invalid_input("e2ee_feature_invalid"))?
            .to_string();
        let Some(policy) = e2ee_rpc_policy(&method) else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_feature_method",
            ));
        };
        let input_canonical = canonical_json_str(input)?;

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, _, _) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let own_dev = ledger
            .devices
            .get(&custody.device_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"))?;
        let own_member = ledger
            .members
            .get(&own_dev.membership_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_member_removed"))?;
        if policy.lane == E2eeRpcLane::Write && own_member.role == Role::Guest {
            return Err(PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_denied"));
        }
        if ledger.rotation_required {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_key-update-required",
            ));
        }
        let target = find_target_machine(&ledger, &target_machine_id)?;
        if policy.owner_only && target.membership_id != own_dev.membership_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_not_owned",
            ));
        }
        let target_device_id = target.device_id;
        let target_signing_pk = device_signing_pk(target)?;
        let epoch = ledger.epoch;
        let requester_device = hex::encode(own_dev.key_bundle.transport_public_key());
        let requester_device_id = hex::encode(custody.device_id);

        if let Some(existing) = self
            .desktop_rpc_originals
            .read()
            .get(workspace_id)
            .and_then(|o| o.features.get(&request_id))
            .cloned()
        {
            if existing.target_machine_id != target_machine_id
                || existing.target_device_id != target_device_id
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_rpc_target_changed",
                ));
            }
            if existing.input_canonical != input_canonical
                || existing.requester_device != requester_device
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_rpc_intent_conflict",
                ));
            }
            if existing.epoch == epoch {
                let frames_hex: Vec<String> = existing.frames.iter().map(hex::encode).collect();
                return Ok(json!({
                    "requestId": existing.request_id,
                    "targetMachineId": existing.target_machine_id,
                    "frameHex": frames_hex.first().cloned().unwrap_or_default(),
                    "frames": frames_hex,
                    "requesterDevice": existing.requester_device,
                    "requesterDeviceId": existing.requester_device_id,
                    "expiresAt": existing.expires_at,
                }));
            }
        }

        let mut req_obj = request.clone();
        if method.starts_with("sorbet/") {
            let params_val = req_obj.get("params").cloned().unwrap_or_else(|| json!({}));
            if let Some(intent) = self
                .sign_rpc_intent(
                    workspace_id,
                    &target_machine_id,
                    &request_id,
                    &method,
                    &params_val,
                )
                .await?
                && let Some(params_map) = req_obj.get_mut("params").and_then(Value::as_object_mut)
            {
                params_map.insert("e2eeIntent".to_string(), json!(intent));
            }
        }

        let wire_bytes = Zeroizing::new(
            serde_json::to_vec(&json!({
                "requestId": request_id,
                "request": req_obj,
            }))
            .map_err(|_| invalid_input("e2ee_feature_invalid"))?,
        );
        let is_v3 = is_code_collab_v3_e2ee_method(&method);
        let count = wire_bytes.len().div_ceil(FEATURE_PAGE_BYTES).max(1);
        if count > FEATURE_MAX_PAGES || (is_v3 && count != 1) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_feature_size",
            ));
        }

        let ttl_ms = if policy.lane == E2eeRpcLane::Read {
            60_000 + CLOCK_SKEW_TOLERANCE_MS
        } else {
            900_000 + CLOCK_SKEW_TOLERANCE_MS
        };
        let expires_at = self.clock.now_epoch_ms().as_u64().saturating_add(ttl_ms);

        let epoch_key = custody
            .open_installed_epoch(epoch, &ledger.epoch_commitment)?
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required"))?;
        let resource = format!(
            "rpc:{}",
            URL_SAFE_NO_PAD.encode(target_machine_id.as_bytes())
        );
        let req_key = Zeroizing::new(
            derive_content_key_v1(
                &epoch_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::RpcRequest,
            )
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?,
        );
        let profile = ProtocolProfile::LODY_V1;
        let p384 = derive_device_p384_key(&custody.secrets.signature_seed, &profile);
        let (signer, _) = parse_p384_signing_key(p384.private_scalar())
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;

        let mut frames = Vec::with_capacity(count);
        let mut digest = Sha256::new();
        for (idx, chunk) in wire_bytes.chunks(FEATURE_PAGE_BYTES).enumerate() {
            let mut body = Zeroizing::new(vec![0u8]);
            body.extend_from_slice(&req_id_bytes);
            body.extend_from_slice(&expires_at.to_be_bytes());
            body.extend_from_slice(&(method.len() as u16).to_be_bytes());
            body.extend_from_slice(method.as_bytes());
            body.extend_from_slice(&((8 + chunk.len()) as u32).to_be_bytes());
            body.extend_from_slice(&(idx as u32).to_be_bytes());
            body.extend_from_slice(&(count as u32).to_be_bytes());
            body.extend_from_slice(chunk);

            let frame = seal_content_v1_with_nonce(
                &req_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::RpcRequest,
                None,
                &custody.device_id,
                &signer,
                &[],
                &body,
                &random_bytes::<24>()?,
            )
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
            if is_v3
                && e2ee_code_collab_v3_sealed_envelope_bytes(frame.len())
                    .is_none_or(|n| n > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_feature_size",
                ));
            }
            digest.update((frame.len() as u32).to_be_bytes());
            digest.update(&frame);
            frames.push(frame);
        }
        let request_digest: [u8; 32] = digest.finalize().into();

        let retained = RetainedFeatureOriginal {
            target_machine_id: target_machine_id.clone(),
            target_device_id,
            target_signing_pk,
            epoch,
            request_id: request_id.clone(),
            request_digest,
            expires_at,
            requester_device: requester_device.clone(),
            requester_device_id: requester_device_id.clone(),
            input_canonical,
            frames,
            response_pages: BTreeMap::new(),
        };
        let mut guard = self.desktop_rpc_originals.write();
        let entry = guard
            .entry(workspace_id.clone())
            .or_default()
            .features
            .entry(request_id)
            .or_insert(retained.clone());
        if entry.epoch != epoch {
            *entry = retained;
        }
        let final_entry = entry.clone();
        drop(guard);

        let frames_hex: Vec<String> = final_entry.frames.iter().map(hex::encode).collect();
        Ok(json!({
            "requestId": final_entry.request_id,
            "targetMachineId": final_entry.target_machine_id,
            "frameHex": frames_hex.first().cloned().unwrap_or_default(),
            "frames": frames_hex,
            "requesterDevice": final_entry.requester_device,
            "requesterDeviceId": final_entry.requester_device_id,
            "expiresAt": final_entry.expires_at,
        }))
    }

    pub(super) async fn handle_desktop_accept_feature_rpc_response(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_feature_invalid"))?;
        let request_id =
            require_str(input, "requestId").map_err(|_| invalid_input("e2ee_feature_invalid"))?;
        let request = input
            .get("request")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_feature_invalid"))?;
        let target_machine_id =
            require_str(request, "machineId").map_err(|_| invalid_input("e2ee_feature_invalid"))?;
        let method =
            require_str(request, "method").map_err(|_| invalid_input("e2ee_feature_invalid"))?;
        let frame_hex =
            require_str(payload, "frameHex").map_err(|_| invalid_input("e2ee_feature_invalid"))?;
        let is_v3 = is_code_collab_v3_e2ee_method(method);
        let max_frame_bytes = if is_v3 {
            E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES
        } else {
            MAX_RPC_FRAME_BYTES
        };
        if frame_hex.len() < 286 || frame_hex.len() > max_frame_bytes * 2 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_page",
            ));
        }
        let frame = hex::decode(frame_hex)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_feature_page"))?;
        let input_canonical = canonical_json_str(input)?;

        let saved = self
            .desktop_rpc_originals
            .read()
            .get(workspace_id)
            .and_then(|o| o.features.get(request_id))
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_rpc_original_missing"))?;
        if saved.target_machine_id != target_machine_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_original_missing",
            ));
        }
        if saved.input_canonical != input_canonical {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_intent_conflict",
            ));
        }

        let custody = self
            .unseal_workspace_custody_checked(workspace_id, None, false)
            .await?;
        let genesis = custody.scope.group_id;
        let (ledger, _, _) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let live_target = find_target_machine(&ledger, target_machine_id)?;
        if live_target.device_id != saved.target_device_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_original_missing",
            ));
        }

        let epoch_key = custody
            .open_epoch_by_number(saved.epoch)?
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_key-pending"))?;
        let resource = format!(
            "rpc:{}",
            URL_SAFE_NO_PAD.encode(target_machine_id.as_bytes())
        );
        let resp_key = Zeroizing::new(
            derive_content_key_v1(
                &epoch_key,
                &genesis,
                saved.epoch,
                &resource,
                ContentPurpose::RpcResponse,
            )
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?,
        );
        let (plain, _) = open_content_v1(
            &frame,
            &genesis,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &[],
            |ep, signer| {
                if ep == saved.epoch && *signer == saved.target_device_id {
                    Ok(saved.target_signing_pk)
                } else {
                    Err(ContentError {
                        kind: ContentErrorKind::Unauthorized,
                        message: "wrong feature RPC signer".to_string(),
                    })
                }
            },
            |_| Ok((*resp_key).clone()),
        )
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_response_binding"))?;
        let bytes = Zeroizing::new(plain);
        if bytes.len() < 58 || bytes[0] != 0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_page",
            ));
        }
        if hex::encode(&bytes[1..17]) != saved.request_id || bytes[17..49] != saved.request_digest {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_rpc_response_binding",
            ));
        }
        let kind = bytes[49];
        let sequence = u32::from_be_bytes([bytes[50], bytes[51], bytes[52], bytes[53]]);
        let payload_len = u32::from_be_bytes([bytes[54], bytes[55], bytes[56], bytes[57]]) as usize;
        if payload_len != bytes.len().saturating_sub(58) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_page",
            ));
        }
        let page_payload = &bytes[58..];
        if kind == 2 {
            // Authenticated error frame from machine (`[code_len(2), code, msg_len(4), msg]`)
            if page_payload.len() < 2 {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_feature_page",
                ));
            }
            let code_len = u16::from_be_bytes([page_payload[0], page_payload[1]]) as usize;
            let end = 2usize.saturating_add(code_len);
            let code = page_payload
                .get(2..end)
                .and_then(|s| std::str::from_utf8(s).ok())
                .unwrap_or("e2ee_rpc_error");
            let msg_len = page_payload
                .get(end..end + 4)
                .and_then(|s| s.try_into().ok())
                .map(u32::from_be_bytes)
                .unwrap_or(0) as usize;
            let message = page_payload
                .get(end + 4..end + 4 + msg_len)
                .and_then(|s| std::str::from_utf8(s).ok())
                .unwrap_or(code);
            let mut guard = self.desktop_rpc_originals.write();
            if let Some(ws_originals) = guard.get_mut(workspace_id) {
                ws_originals.features.remove(request_id);
            }
            return Ok(json!({
                "response": {
                    "ok": false,
                    "error": {
                        "code": code,
                        "message": message,
                    }
                }
            }));
        }
        if !matches!(kind, 0 | 1) || page_payload.len() < 8 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_page",
            ));
        }
        let total_pages = u32::from_be_bytes([
            page_payload[0],
            page_payload[1],
            page_payload[2],
            page_payload[3],
        ]);
        let total_bytes = u32::from_be_bytes([
            page_payload[4],
            page_payload[5],
            page_payload[6],
            page_payload[7],
        ]);
        if total_pages == 0
            || total_pages as usize > FEATURE_MAX_PAGES
            || sequence >= total_pages
            || total_bytes as usize > MAX_FEATURE_RESULT_BYTES
            || (is_v3 && (sequence != 0 || kind != 1 || total_pages != 1))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_page",
            ));
        }
        let chunk = page_payload[8..].to_vec();

        let assembled: Option<Vec<u8>> = {
            let mut guard = self.desktop_rpc_originals.write();
            let entry = guard
                .get_mut(workspace_id)
                .and_then(|o| o.features.get_mut(request_id))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::NotFound, "e2ee_rpc_original_missing")
                })?;
            entry
                .response_pages
                .entry(sequence)
                .or_insert((total_pages, total_bytes, chunk));
            if entry.response_pages.len() == total_pages as usize {
                let mut combined = Vec::with_capacity(total_bytes as usize);
                for seq in 0..total_pages {
                    let Some((tp, tb, data)) = entry.response_pages.get(&seq) else {
                        return Ok(json!({ "response": Value::Null }));
                    };
                    if *tp != total_pages || *tb != total_bytes {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "e2ee_feature_page",
                        ));
                    }
                    combined.extend_from_slice(data);
                }
                if combined.len() != total_bytes as usize {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_feature_page",
                    ));
                }
                if let Some(ws_originals) = guard.get_mut(workspace_id) {
                    ws_originals.features.remove(request_id);
                }
                Some(combined)
            } else {
                None
            }
        };

        let Some(combined) = assembled else {
            return Ok(json!({ "response": Value::Null }));
        };
        let combined = Zeroizing::new(combined);
        let mut outcome: Value = serde_json::from_slice(&combined)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_feature_invalid"))?;
        if method == "code-collab/open-text"
            && outcome.get("ok").and_then(Value::as_bool) == Some(true)
            && outcome
                .get("result")
                .and_then(|r| r.get("ok"))
                .and_then(Value::as_bool)
                == Some(true)
            && outcome
                .get("result")
                .and_then(|r| r.get("result"))
                .is_some()
        {
            outcome = outcome["result"].clone();
        }
        Ok(json!({ "response": outcome }))
    }

    pub(super) async fn handle_desktop_sign_permission_response(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .unwrap_or(payload);
        let target_machine_id = require_str(input, "targetMachineId")
            .map_err(|_| invalid_input("e2ee_permission_response_invalid"))?
            .to_string();
        let session_id = require_str(input, "sessionId")
            .map_err(|_| invalid_input("e2ee_permission_response_invalid"))?
            .to_string();
        let request_id = require_str(input, "requestId")
            .map_err(|_| invalid_input("e2ee_permission_response_invalid"))?
            .to_string();
        let outcome = input
            .get("outcome")
            .ok_or_else(|| invalid_input("e2ee_permission_response_invalid"))?;
        let prompt = input
            .get("prompt")
            .ok_or_else(|| invalid_input("e2ee_permission_response_invalid"))?;

        let content = permission_response_content(outcome, prompt)
            .map_err(|_| invalid_input("e2ee_permission_response_invalid"))?;
        let content_digest: [u8; 32] = Sha256::digest(content.as_bytes()).into();

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, ledger_pos, ledger_head) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let _role = require_non_guest_member(&ledger, &custody.device_id)?;

        let subject = ExecutionIntentSubject {
            kind: IntentKind::PermissionResponse,
            genesis,
            workspace_id: workspace_id.0.clone(),
            target_machine_id,
            scope: session_id,
            message_id: request_id,
            content_digest,
            ledger_position: ledger_pos,
            ledger_head,
        };
        let record = subject.sign_record_with_device_seed(
            &custody.secrets.signature_seed,
            custody.device_id,
            &ProtocolProfile::LODY_V1,
        )?;
        Ok(json!({
            "schemaVersion": REPLY_SCHEMA_VERSION,
            "e2eeIntent": record.encode_base64url()?,
        }))
    }

    pub(super) async fn handle_desktop_sign_schedule_declaration(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let document = payload
            .get("document")
            .filter(|v| v.is_object())
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let manual_run_key = optional_str(payload, "manualRunKey");
        let (content_digest, schedule_id, target_machine_id) =
            schedule_definition_fingerprint(document)?;
        let message_id = match manual_run_key {
            Some(key) => format!("manual:{key}"),
            None => "definition".to_string(),
        };

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, ledger_pos, ledger_head) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let _role = require_non_guest_member(&ledger, &custody.device_id)?;

        let subject = ExecutionIntentSubject {
            kind: IntentKind::ScheduleDeclaration,
            genesis,
            workspace_id: workspace_id.0.clone(),
            target_machine_id,
            scope: schedule_id,
            message_id,
            content_digest,
            ledger_position: ledger_pos,
            ledger_head,
        };
        let record = subject.sign_record_with_device_seed(
            &custody.secrets.signature_seed,
            custody.device_id,
            &ProtocolProfile::LODY_V1,
        )?;
        Ok(json!({
            "schemaVersion": REPLY_SCHEMA_VERSION,
            "e2eeIntent": record.encode_base64url()?,
        }))
    }

    pub(super) async fn handle_desktop_sign_fork_claim_resolution(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .unwrap_or(payload);
        let target_machine_device_id =
            decode_hex_exact::<32>(require_str(input, "targetMachineDeviceIdHex")?)?;
        let conflict_signer_device_id =
            decode_hex_exact::<32>(require_str(input, "conflictSignerDeviceIdHex")?)?;
        let conflict_position = input
            .get("conflictPosition")
            .and_then(Value::as_u64)
            .ok_or_else(|| invalid_input("e2ee_invalid-input"))?;
        let local_head = decode_hex_exact::<32>(require_str(input, "localHeadHex")?)?;
        let claimed_head = decode_hex_exact::<32>(require_str(input, "claimedHeadHex")?)?;
        let request_id = match optional_str(input, "requestIdHex") {
            Some(raw) => decode_hex_exact::<16>(raw)?,
            None => random_bytes::<16>()?,
        };

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, _, _) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        if !ledger.devices.contains_key(&custody.device_id) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_device_revoked",
            ));
        }

        let body_value = CborValue::Array(vec![
            CborValue::Unsigned(1),
            CborValue::Bytes(workspace_id.0.as_bytes().to_vec()),
            CborValue::Bytes(genesis.to_vec()),
            CborValue::Bytes(target_machine_device_id.to_vec()),
            CborValue::Bytes(custody.device_id.to_vec()),
            CborValue::Bytes(conflict_signer_device_id.to_vec()),
            CborValue::Unsigned(conflict_position),
            CborValue::Bytes(local_head.to_vec()),
            CborValue::Bytes(claimed_head.to_vec()),
            CborValue::Bytes(request_id.to_vec()),
        ]);
        let body_bytes = encode_bounded(&body_value, &CborLimits::default())
            .map_err(|_| invalid_input("e2ee_invalid-input"))?;
        let sig = device_sign(
            &custody.secrets.signature_seed,
            &ProtocolProfile::LODY_V1,
            FORK_RESOLUTION_DOMAIN,
            &body_bytes,
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
        let envelope = CborValue::Array(vec![
            CborValue::Bytes(body_bytes),
            CborValue::Bytes(sig.to_vec()),
        ]);
        let envelope_bytes = encode_bounded(&envelope, &CborLimits::default())
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;

        Ok(json!({
            "envelopeHex": hex::encode(envelope_bytes),
        }))
    }
}
