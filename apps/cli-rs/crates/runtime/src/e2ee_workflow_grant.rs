//! Verification of signed declared workflow grants (`manage-workflow-grant`)
//! using the existing `content_v1` `RpcRequest` wire format and live ledger trust.

use crate::e2ee_gateway::{E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort};
use crate::plugin_worker::DeclaredWorkflowGrantCheck;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_core::e2ee::ledger_authority::AuthorityAccess;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee_core::content::{
    ContentError, ContentErrorKind, ContentPurpose, derive_content_key_v1, open_content_v1,
};
use serde_json::Value;

const MAX_DECLARED_GRANT_SIGNATURE_HEX_LEN: usize = 524_288;
const E2EE_RPC_MAX_FRAME_BYTES: usize = 262_144;
const MIN_PACKED_FRAME_BYTES: usize = 143;
const MAX_PACKED_FRAME_COUNT: usize = 128;

#[derive(Debug, Clone)]
pub struct VerifiedDeclaredWorkflowGrant {
    pub grant: Value,
    pub signer_device_id: [u8; 32],
    pub target_device: String,
}

/// Encodes sealed feature RPC frames using the exact TypeScript `packFrames` layout
/// (`[len: u32 BE][frame_bytes]...`).
pub fn pack_feature_frames(frames: &[&[u8]]) -> Vec<u8> {
    let total: usize = frames.iter().map(|f| 4 + f.len()).sum();
    let mut out = Vec::with_capacity(total);
    for frame in frames {
        out.extend_from_slice(&(frame.len() as u32).to_be_bytes());
        out.extend_from_slice(frame);
    }
    out
}

/// Decodes TypeScript `packFrames` bytes (`[len: u32 BE][frame_bytes]...`).
pub fn unpack_feature_frames(bytes: &[u8]) -> PortResult<Vec<&[u8]>> {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    while offset < bytes.len() {
        if offset + 4 > bytes.len() || frames.len() >= MAX_PACKED_FRAME_COUNT {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_frames",
            ));
        }
        let len = u32::from_be_bytes(
            bytes[offset..offset + 4]
                .try_into()
                .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_feature_frames"))?,
        ) as usize;
        offset += 4;
        if !(MIN_PACKED_FRAME_BYTES..=E2EE_RPC_MAX_FRAME_BYTES).contains(&len)
            || offset + len > bytes.len()
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_frames",
            ));
        }
        frames.push(&bytes[offset..offset + len]);
        offset += len;
    }
    if frames.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_frames",
        ));
    }
    Ok(frames)
}

fn is_valid_signature_hex(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_DECLARED_GRANT_SIGNATURE_HEX_LEN
        && raw.len().is_multiple_of(2)
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn rpc_resource_id(machine_id: &str) -> String {
    format!("rpc:{}", URL_SAFE_NO_PAD.encode(machine_id.as_bytes()))
}

fn decode_feature_grant_body(
    plaintext: &[u8],
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<Value> {
    let invalid = || PortError::new(PortErrorKind::Forbidden, "Invalid signed grant");
    if plaintext.len() < 1 + 16 + 8 + 2 + 4 || plaintext[0] != 0 {
        return Err(invalid());
    }
    let request_id_hex = hex::encode(&plaintext[1..17]);
    let method_len = usize::from(u16::from_be_bytes(
        plaintext[25..27].try_into().map_err(|_| invalid())?,
    ));
    let method_end = 27 + method_len;
    if plaintext.len() < method_end + 4 {
        return Err(invalid());
    }
    let method = std::str::from_utf8(&plaintext[27..method_end]).map_err(|_| invalid())?;
    if method != "plugin/control" {
        return Err(invalid());
    }
    let params_len = u32::from_be_bytes(
        plaintext[method_end..method_end + 4]
            .try_into()
            .map_err(|_| invalid())?,
    ) as usize;
    let params_start = method_end + 4;
    if plaintext.len() != params_start + params_len {
        return Err(invalid());
    }
    let params_raw = &plaintext[params_start..];
    // Plugin feature requests must be a single chunk: index = 0, count = 1.
    if !params_raw.starts_with(&[0, 0, 0, 0, 0, 0, 0, 1]) {
        return Err(invalid());
    }
    let input: Value = serde_json::from_slice(&params_raw[8..]).map_err(|_| invalid())?;
    if input.get("requestId").and_then(Value::as_str) != Some(request_id_hex.as_str()) {
        return Err(invalid());
    }
    let request = input.get("request").ok_or_else(invalid)?;
    if request.get("workspaceId").and_then(Value::as_str) != Some(workspace_id.0.as_str())
        || request.get("machineId").and_then(Value::as_str) != Some(machine_id)
        || request.get("method").and_then(Value::as_str) != Some("plugin/control")
    {
        return Err(invalid());
    }
    let params = request.get("params").ok_or_else(invalid)?;
    if params.get("action").and_then(Value::as_str) != Some("manage-workflow-grant") {
        return Err(invalid());
    }
    let grant = params
        .get("grant")
        .filter(|v| v.is_object())
        .ok_or_else(invalid)?;
    Ok(grant.clone())
}

/// Opens a stored `DeclaredGrantSignature` using existing `content_v1` decryption and
/// verifies the signer and `targetDevice` against the current live ledger snapshot.
/// Never caches positive results and never trusts a `targetDevice` supplied by the caller.
pub fn open_and_verify_declared_workflow_grant(
    trust: &dyn E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    signature_hex: &str,
) -> PortResult<VerifiedDeclaredWorkflowGrant> {
    let forbidden = |msg: &str| PortError::new(PortErrorKind::Forbidden, msg);
    if !is_valid_signature_hex(signature_hex) {
        return Err(forbidden("Invalid signed grant"));
    }
    let packed = hex::decode(signature_hex).map_err(|_| forbidden("Invalid signed grant"))?;
    let frames = unpack_feature_frames(&packed)?;
    if frames.len() != 1 {
        return Err(forbidden("e2ee_feature_part"));
    }
    let frame = frames[0];

    let trust_state = trust
        .workspace_trust(workspace_id)?
        .ok_or_else(|| forbidden("Workflow approval unavailable"))?;
    if trust.rotation_required(workspace_id)? {
        return Err(forbidden("Workflow approval forbidden"));
    }
    let local_device_id = trust
        .local_machine_device_id(workspace_id)?
        .ok_or_else(|| forbidden("Workflow approval unavailable"))?;
    let local_transport_key_hex = trust
        .resolve_device_transport_key_hex(workspace_id, &local_device_id)?
        .ok_or_else(|| forbidden("Workflow approval unavailable"))?;

    let resource = rpc_resource_id(machine_id);
    let genesis = trust_state.genesis;
    let owner_membership_id = trust_state.owner_membership_id;

    let (plaintext, meta) = open_content_v1(
        frame,
        &genesis,
        &resource,
        ContentPurpose::RpcRequest,
        None,
        &[],
        |_epoch, signer_device_id| {
            let dev = trust
                .resolve_device(workspace_id, signer_device_id)
                .map_err(|_| ContentError {
                    kind: ContentErrorKind::CryptoAuthFailed,
                    message: "signer lookup failed".to_string(),
                })?
                .ok_or_else(|| ContentError {
                    kind: ContentErrorKind::CryptoAuthFailed,
                    message: "unknown signer device".to_string(),
                })?;
            // `LedgerE2eeWorkspaceTrust` sets `is_owner` iff the device is an active
            // `DeviceKind::Personal` device belonging to the machine owner's non-Guest membership.
            if dev.revoked
                || dev.is_recovery
                || !dev.is_owner
                || dev.membership_id != owner_membership_id
            {
                return Err(ContentError {
                    kind: ContentErrorKind::CryptoAuthFailed,
                    message: "signer is not an active personal owner device".to_string(),
                });
            }
            <[u8; 97]>::try_from(dev.signing_public_key.as_slice()).map_err(|_| ContentError {
                kind: ContentErrorKind::CryptoAuthFailed,
                message: "invalid signer public key length".to_string(),
            })
        },
        |epoch| {
            let epoch_key = trust
                .workspace_epoch_key(workspace_id, epoch)
                .map_err(|_| ContentError {
                    kind: ContentErrorKind::UnknownKey,
                    message: "epoch key lookup failed".to_string(),
                })?
                .ok_or_else(|| ContentError {
                    kind: ContentErrorKind::UnknownKey,
                    message: "missing workspace epoch key".to_string(),
                })?;
            derive_content_key_v1(
                &epoch_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::RpcRequest,
            )
        },
    )
    .map_err(|_| forbidden("Workflow approval forbidden"))?;

    let grant = decode_feature_grant_body(&plaintext, workspace_id, machine_id)?;
    if grant.get("targetDevice").and_then(Value::as_str) != Some(local_transport_key_hex.as_str())
        || grant.get("workspace_id").and_then(Value::as_str) != Some(workspace_id.0.as_str())
        || grant.get("machine_id").and_then(Value::as_str) != Some(machine_id)
    {
        return Err(forbidden("Workflow approval mismatch"));
    }

    Ok(VerifiedDeclaredWorkflowGrant {
        grant,
        signer_device_id: meta.signer_pubkey,
        target_device: local_transport_key_hex,
    })
}

fn scope_allows(scope: Option<&Value>, expected: &str) -> bool {
    match scope {
        Some(Value::String(s)) => s == "*",
        Some(Value::Array(items)) => items.iter().any(|v| v.as_str() == Some(expected)),
        _ => false,
    }
}

/// The stored grant, when it covers every field checked by TypeScript `workflowSessionAuthority`
/// (`apps/cli/src/lib/lody.ts:484-510`) against the live ledger snapshot.
fn matching_grant(
    trust: &dyn E2eeWorkspaceTrustPort,
    check: &DeclaredWorkflowGrantCheck<'_>,
) -> Option<VerifiedDeclaredWorkflowGrant> {
    let verified = open_and_verify_declared_workflow_grant(
        trust,
        check.workspace_id,
        check.machine_id,
        check.signature,
    )
    .ok()?;
    let a = &verified.grant;
    let allows_create = a
        .get("allowed_ops")
        .and_then(Value::as_array)
        .is_some_and(|ops| ops.iter().any(|op| op.as_str() == Some("sessions.create")));
    let ok = a.get("action").and_then(Value::as_str) == Some("grant")
        && allows_create
        && a.get("plugin_id").and_then(Value::as_str) == Some(check.plugin_id)
        && a.get("machineDigest").and_then(Value::as_str) == Some(check.machine_digest)
        && a.get("targetDevice").and_then(Value::as_str) == Some(verified.target_device.as_str())
        && scope_allows(a.get("allowed_role_ids"), check.role_id)
        && scope_allows(a.get("allowed_project_ids"), check.project_id);
    ok.then_some(verified)
}

/// Whether a stored workflow grant may be used now. Like every plugin request it needs a recent
/// ledger read and gets no outage window. Fails closed unless the workspace security mode is
/// explicitly `WorkspaceSecurityMode::Encrypted`.
pub async fn verify_declared_workflow_grant_via_gateway(
    gateway: &E2eeRemoteRpcGateway,
    check: &DeclaredWorkflowGrantCheck<'_>,
) -> PortResult<bool> {
    let mode = match gateway.workspace_security_mode(check.workspace_id) {
        Ok(mode) => mode,
        Err(_) => return Ok(false),
    };
    if !matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
        return Ok(false);
    }
    let trust = gateway.trust_port();
    let Some(verified) = matching_grant(trust.as_ref(), check) else {
        return Ok(false);
    };
    let Ok(Some(trust_state)) = trust.workspace_trust(check.workspace_id) else {
        return Ok(false);
    };
    let admitted = gateway
        .admit_remote_device(
            check.workspace_id,
            &hex::encode(trust_state.genesis),
            &verified.signer_device_id,
            AuthorityAccess::Fresh,
        )
        .await;
    // The read may have brought in a revocation or a key rotation.
    Ok(admitted.is_ok() && matching_grant(trust.as_ref(), check).is_some())
}

#[cfg(test)]
#[path = "e2ee_workflow_grant_tests.rs"]
mod tests;
