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
use crate::streams_remote_rpc::e2ee_wire::{
    FeatureResponseReassembler, MAX_RPC_FRAME_BYTES, OpenedResponseFrame, ResponseOpenFailure,
    RpcAuthRejection, RpcSealError, authorize_rpc_ledger_peers, open_and_verify_response_frame,
    rpc_resource_id, seal_dispatch_request_frame, seal_feature_request_frames,
};
use crate::util::{decode_hex_32, optional_str, random_bytes, require_str};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64_STD;
use lody_core::e2ee::private_session::{FrameScope, Keyring, PrivateError, private_resource};
use lody_core::e2ee::rpc_secret::{
    E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES, E2eeRpcLane, e2ee_rpc_policy,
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
const CLOCK_SKEW_TOLERANCE_MS: u64 = 10 * 60_000;
#[cfg_attr(not(test), allow(dead_code))]
pub(super) const DISPATCH_UNACKED_TTL_MS: u64 = 30 * 60_000;
#[cfg_attr(not(test), allow(dead_code))]
pub(super) const MAX_RETAINED_ACKED_DISPATCH_ORIGINALS: usize = 256;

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
    pub(super) acknowledged: bool,
    pub(super) created_at_ms: u64,
    pub(super) last_touched_seq: u64,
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
    pub(super) response_pages: FeatureResponseReassembler,
    pub(super) created_at_ms: u64,
}

#[derive(Clone, Debug, Default)]
pub(super) struct DesktopRpcOriginals {
    next_seq: u64,
    pub(super) dispatches: BTreeMap<(String, String), RetainedDispatchOriginal>,
    pub(super) features: BTreeMap<String, RetainedFeatureOriginal>,
}

impl DesktopRpcOriginals {
    fn alloc_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.wrapping_add(1);
        self.next_seq
    }

    pub(super) fn prune_dispatches(&mut self, now_ms: u64) {
        // Prune abandoned unacknowledged dispatches past TTL, never fresh in-flight ones.
        self.dispatches.retain(|_, entry| {
            entry.acknowledged
                || now_ms <= entry.created_at_ms.saturating_add(DISPATCH_UNACKED_TTL_MS)
        });
        let mut acked_count = self.dispatches.values().filter(|e| e.acknowledged).count();
        while acked_count > MAX_RETAINED_ACKED_DISPATCH_ORIGINALS {
            let Some(oldest_acked_key) = self
                .dispatches
                .iter()
                .filter(|(_, v)| v.acknowledged)
                .min_by_key(|(_, v)| v.last_touched_seq)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.dispatches.remove(&oldest_acked_key);
            acked_count -= 1;
        }
    }

    pub(super) fn touch_dispatch(&mut self, key: &(String, String)) {
        let seq = self.alloc_seq();
        if let Some(entry) = self.dispatches.get_mut(key) {
            entry.last_touched_seq = seq;
        }
    }

    pub(super) fn mark_dispatch_acknowledged(
        &mut self,
        key: &(String, String),
        request_id: &str,
        now_ms: u64,
    ) {
        let seq = self.alloc_seq();
        if let Some(entry) = self.dispatches.get_mut(key)
            && entry.request_id == request_id
        {
            entry.acknowledged = true;
            entry.last_touched_seq = seq;
        }
        self.prune_dispatches(now_ms);
    }

    pub(super) fn insert_dispatch(
        &mut self,
        key: (String, String),
        mut retained: RetainedDispatchOriginal,
        epoch: u32,
        now_ms: u64,
    ) -> RetainedDispatchOriginal {
        self.prune_dispatches(now_ms);
        if let Some(existing) = self.dispatches.get_mut(&key)
            && existing.epoch == epoch
        {
            self.next_seq = self.next_seq.wrapping_add(1);
            existing.last_touched_seq = self.next_seq;
            return existing.clone();
        }
        retained.acknowledged = false;
        retained.created_at_ms = now_ms;
        retained.last_touched_seq = self.alloc_seq();
        let out = retained.clone();
        self.dispatches.insert(key, retained);
        self.prune_dispatches(now_ms);
        out
    }

    pub(super) fn prune_expired_features(&mut self, now_ms: u64) {
        self.features.retain(|_, entry| {
            let deadline = if entry.expires_at > 0 {
                entry.expires_at.saturating_add(CLOCK_SKEW_TOLERANCE_MS)
            } else {
                entry.created_at_ms.saturating_add(CLOCK_SKEW_TOLERANCE_MS)
            };
            now_ms <= deadline
        });
    }

    pub(super) fn insert_feature(
        &mut self,
        request_id: String,
        mut retained: RetainedFeatureOriginal,
        epoch: u32,
        now_ms: u64,
    ) -> RetainedFeatureOriginal {
        self.prune_expired_features(now_ms);
        if let Some(existing) = self.features.get(&request_id)
            && existing.epoch == epoch
        {
            return existing.clone();
        }
        retained.created_at_ms = now_ms;
        let out = retained.clone();
        self.features.insert(request_id, retained);
        out
    }
}

fn invalid_input(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn wipe_err(reason: WipeReason) -> PortError {
    match reason {
        WipeReason::MemberRemoved => PortError::with_code(
            lody_ports::ErrorCode::E2eeMemberRemoved,
            "e2ee_member_removed",
        ),
        WipeReason::DeviceRevoked => PortError::with_code(
            lody_ports::ErrorCode::E2eeDeviceRevoked,
            "e2ee_device_revoked",
        ),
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

fn map_rpc_auth_rejection(err: RpcAuthRejection) -> PortError {
    match err {
        RpcAuthRejection::DeviceRevoked => PortError::with_code(
            lody_ports::ErrorCode::E2eeDeviceRevoked,
            "e2ee_device_revoked",
        ),
        RpcAuthRejection::MemberRemoved => PortError::with_code(
            lody_ports::ErrorCode::E2eeMemberRemoved,
            "e2ee_member_removed",
        ),
        RpcAuthRejection::GuestDenied => {
            PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_denied")
        }
        RpcAuthRejection::RotationRequired => {
            PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required")
        }
        RpcAuthRejection::MachineNotOwned => {
            PortError::new(PortErrorKind::Forbidden, "e2ee_machine_not_owned")
        }
        RpcAuthRejection::InvalidLedger => {
            PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger")
        }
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

fn require_non_guest_member(
    ledger: &LedgerStateSnapshot,
    device_id: &[u8; 32],
) -> PortResult<Role> {
    let dev = ledger.devices.get(device_id).ok_or_else(|| {
        PortError::with_code(
            lody_ports::ErrorCode::E2eeDeviceRevoked,
            "e2ee_device_revoked",
        )
    })?;
    if !matches!(dev.kind, DeviceKind::Personal | DeviceKind::Machine) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_unauthorized",
        ));
    }
    let member = ledger.members.get(&dev.membership_id).ok_or_else(|| {
        PortError::with_code(
            lody_ports::ErrorCode::E2eeMemberRemoved,
            "e2ee_member_removed",
        )
    })?;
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
    pub(super) fn prune_expired_feature_originals(&self, workspace_id: &WorkspaceId) {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let mut guard = self.desktop_rpc_originals.write();
        if let Some(ws_originals) = guard.get_mut(workspace_id) {
            ws_originals.prune_expired_features(now_ms);
            if ws_originals.dispatches.is_empty() && ws_originals.features.is_empty() {
                guard.remove(workspace_id);
            }
        }
    }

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
            return Err(wipe_err(wipe));
        }
        Err(PortError::with_code(
            lody_ports::ErrorCode::E2eeNotOpen,
            "e2ee_not_open",
        ))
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
            return Err(wipe_err(wipe));
        }
        if status.upgrade_required.is_some() {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeUpgradeRequired,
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
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(wipe_err(wipe));
        }
        if stored.upgrade_required || !stored.safety_flags.upgrade_halts.is_empty() {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeUpgradeRequired,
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
            return Err(wipe_err(wipe));
        }
        if status.upgrade_required.is_some() {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeUpgradeRequired,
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
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(wipe_err(wipe));
        }
        if stored.upgrade_required || !stored.safety_flags.upgrade_halts.is_empty() {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeUpgradeRequired,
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
        self.restore_retained_runtime(&ckpt)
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
            .get("expiresIn")
            .and_then(Value::as_u64)
            .map(|secs| now_ms.saturating_add(secs.saturating_mul(1_000)))
            .or_else(|| reply.get("expiresAt").and_then(Value::as_u64))
            .unwrap_or(0);
        let shard_host_suffix = reply
            .get("shardHostSuffix")
            .and_then(Value::as_str)
            .and_then(lody_ports::normalize_streams_shard_host_suffix);
        let route_candidates = lody_ports::sanitize_streams_route_candidates(
            reply
                .get("routeCandidates")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                }),
        );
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
            shard_host_suffix,
            route_candidates,
        };
        if !super::is_usable_content_grant(&grant, credential_hex.as_str(), now_ms) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invalid encrypted content grant",
            ));
        }
        self.control_backend()
            .observe_streams_grant(&format!("e2ee:{}", workspace_id.0), &grant);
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
        let method = "session/dispatch-turn";
        let peers = authorize_rpc_ledger_peers(
            &ledger,
            &custody.device_id,
            &target_machine_id,
            method,
            &normalized_args,
            None,
        )
        .map_err(map_rpc_auth_rejection)?;
        let target_device_id = peers.target_device_id;
        let target_signing_pk = peers.target_signing_pk;
        let epoch = ledger.epoch;
        let requester_device = hex::encode(&peers.requester_transport_pk);
        let requester_device_id = hex::encode(custody.device_id);

        let key = (session_id.clone(), user_turn_id.clone());
        let existing_dispatch = self
            .desktop_rpc_originals
            .read()
            .get(workspace_id)
            .and_then(|o| o.dispatches.get(&key))
            .cloned();
        if let Some(existing) = existing_dispatch {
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
                if let Some(ws_originals) = self.desktop_rpc_originals.write().get_mut(workspace_id)
                {
                    ws_originals.touch_dispatch(&key);
                }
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
        let resource = rpc_resource_id(&target_machine_id);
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

        let req_id_bytes = random_bytes::<16>()?;
        let request_id = hex::encode(req_id_bytes);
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
        let nonce = random_bytes::<24>()?;
        let (frame, request_digest) = seal_dispatch_request_frame(
            &req_key,
            &genesis,
            epoch,
            &resource,
            &custody.device_id,
            p384.private_scalar(),
            &req_id_bytes,
            method,
            &params_bytes,
            &nonce,
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;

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
            acknowledged: false,
            created_at_ms: 0,
            last_touched_seq: 0,
        };
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let mut guard = self.desktop_rpc_originals.write();
        let final_entry = guard
            .entry(workspace_id.clone())
            .or_default()
            .insert_dispatch(key, retained, epoch, now_ms);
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
        let resource = rpc_resource_id(target_machine_id);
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
        let req_id_bytes = decode_hex_exact::<16>(&saved.request_id)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_response_binding"))?;
        match open_and_verify_response_frame(
            &frame,
            &genesis,
            &resource,
            saved.epoch,
            &saved.target_device_id,
            &saved.target_signing_pk,
            &resp_key,
            &req_id_bytes,
            &saved.request_digest,
            true,
            Some((session_id, user_turn_id)),
            false,
            None,
        ) {
            Ok(OpenedResponseFrame::DispatchAck(ack)) => {
                let now_ms = self.clock.now_epoch_ms().as_u64();
                if let Some(ws_originals) = self.desktop_rpc_originals.write().get_mut(workspace_id)
                {
                    ws_originals.mark_dispatch_acknowledged(&key, &saved.request_id, now_ms);
                }
                Ok(ack)
            }
            _ => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_rpc_response_binding",
            )),
        }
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

        let req_params = request.get("params").unwrap_or(&Value::Null);
        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let genesis = custody.scope.group_id;
        let (ledger, _, _) = self
            .load_verified_ledger_for_desktop(workspace_id, genesis)
            .await?;
        let peers = authorize_rpc_ledger_peers(
            &ledger,
            &custody.device_id,
            &target_machine_id,
            &method,
            req_params,
            Some(policy),
        )
        .map_err(map_rpc_auth_rejection)?;
        let target_device_id = peers.target_device_id;
        let target_signing_pk = peers.target_signing_pk;
        let epoch = ledger.epoch;
        let requester_device = hex::encode(&peers.requester_transport_pk);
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

        let ttl_ms = if policy.lane == E2eeRpcLane::Read {
            60_000 + CLOCK_SKEW_TOLERANCE_MS
        } else {
            900_000 + CLOCK_SKEW_TOLERANCE_MS
        };
        let expires_at = self.clock.now_epoch_ms().as_u64().saturating_add(ttl_ms);

        let epoch_key = custody
            .open_installed_epoch(epoch, &ledger.epoch_commitment)?
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required"))?;
        let resource = rpc_resource_id(&target_machine_id);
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

        let (frames, request_digest) = seal_feature_request_frames(
            &req_key,
            &genesis,
            epoch,
            &resource,
            &custody.device_id,
            p384.private_scalar(),
            &req_id_bytes,
            &method,
            &wire_bytes,
            FEATURE_PAGE_BYTES,
            expires_at,
            is_v3,
            random_bytes::<24>,
        )?
        .map_err(|err| match err {
            RpcSealError::SizeExceeded => {
                PortError::new(PortErrorKind::InvalidInput, "e2ee_feature_size")
            }
            RpcSealError::CryptoFailed => {
                PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed")
            }
        })?;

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
            response_pages: FeatureResponseReassembler::default(),
            created_at_ms: 0,
        };
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let mut guard = self.desktop_rpc_originals.write();
        let final_entry = guard
            .entry(workspace_id.clone())
            .or_default()
            .insert_feature(request_id, retained, epoch, now_ms);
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
        let resource = rpc_resource_id(target_machine_id);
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
        let req_id_bytes = decode_hex_exact::<16>(&saved.request_id)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_response_binding"))?;
        let opened = open_and_verify_response_frame(
            &frame,
            &genesis,
            &resource,
            saved.epoch,
            &saved.target_device_id,
            &saved.target_signing_pk,
            &resp_key,
            &req_id_bytes,
            &saved.request_digest,
            false,
            None,
            is_v3,
            None,
        )
        .map_err(|err| match err {
            ResponseOpenFailure::CryptoBinding => {
                PortError::new(PortErrorKind::Forbidden, "e2ee_rpc_response_binding")
            }
            ResponseOpenFailure::FrameFormat => {
                PortError::new(PortErrorKind::Forbidden, "e2ee_feature_page")
            }
        })?;

        let (sequence, total_pages, total_bytes, chunk) = match opened {
            OpenedResponseFrame::AuthenticatedError { code, message } => {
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
            OpenedResponseFrame::FeaturePage {
                seq,
                total_pages,
                total_bytes,
                chunk,
            } => (seq, total_pages, total_bytes, chunk),
            OpenedResponseFrame::DispatchAck(_) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_feature_page",
                ));
            }
        };

        let assembled: Option<Zeroizing<Vec<u8>>> = {
            let mut guard = self.desktop_rpc_originals.write();
            let entry = guard
                .get_mut(workspace_id)
                .and_then(|o| o.features.get_mut(request_id))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::NotFound, "e2ee_rpc_original_missing")
                })?;
            let maybe_combined = entry
                .response_pages
                .push_page(sequence, total_pages, total_bytes, chunk)
                .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_feature_page"))?;
            if maybe_combined.is_some()
                && let Some(ws_originals) = guard.get_mut(workspace_id)
            {
                ws_originals.features.remove(request_id);
            }
            maybe_combined
        };

        let Some(combined) = assembled else {
            return Ok(json!({ "response": Value::Null }));
        };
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
            outcome = outcome
                .get("result")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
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
