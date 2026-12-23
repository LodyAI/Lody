//! Encrypted `machine/list-fork-conflicts` and `machine/resolve-fork-claim` handlers.
//!
//! Matches TS `apps/cli/src/lib/e2ee/workspace-legacy.ts` (`makeForkClaimFeatureHandler`),
//! `execution-authorization.ts`, and `packages/e2ee-core/src/internal/foundation/fork-resolution.ts`.
//! Rust does not yet record ledger fork claims on its own or persist `fork-claims.sqlite`;
//! this module provides the in-memory store interface, strict `ForkClaimResolutionV1` CBOR
//! decoding and P-384 verification matching `desktop_sign_fork_claim_resolution`, and both RPC
//! handlers behind the encrypted gateway.

use super::super::E2eeWorkspaceTrustPort;
use lody_app::{ApplicationService, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee_core::cbor::{CborLimits, CborValue, decode_bounded};
use loro_e2ee_core::pq_sig::device_verify;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const FORK_RESOLUTION_DOMAIN: &[u8] = b"lody-e2ee/fork-resolution/v1\0";
const MAX_WORKSPACE_ID_BYTES: usize = 128;
const P384_SIGNATURE_BYTES: usize = 96;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Exact conflict key matching the TS `fork_conflicts` primary key (`realtime-journal.ts`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ForkConflictKey {
    pub workspace_id: WorkspaceId,
    pub genesis: [u8; 32],
    pub conflict_signer_device_id: [u8; 32],
    pub conflict_position: u64,
    pub local_head: [u8; 32],
    pub claimed_head: [u8; 32],
}

/// Input to record a verified ledger fork conflict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkConflictInput {
    pub key: ForkConflictKey,
    pub owner_membership: bool,
    pub evidence: Vec<u8>,
    pub recorded_at: u64,
}

/// Resolution status of a recorded fork conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForkConflictStatus {
    Pending,
    Resolved,
}

/// Stored fork conflict entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkConflictRecord {
    pub key: ForkConflictKey,
    pub owner_membership: bool,
    pub status: ForkConflictStatus,
    pub evidence: Vec<u8>,
    pub resolution: Option<Vec<u8>>,
    pub recorded_at: u64,
    pub resolved_at: Option<u64>,
}

/// Outcome of resolving one exact owner-membership fork conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForkConflictResolveOutcome {
    Resolved,
    AlreadyResolved,
    NotFound,
}

impl ForkConflictResolveOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::Resolved => "resolved",
            Self::AlreadyResolved => "already-resolved",
            Self::NotFound => "not-found",
        }
    }
}

/// Result returned after applying a verified `ForkClaimResolutionV1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ForkConflictResolveResult {
    pub outcome: ForkConflictResolveOutcome,
    pub pending_owner_conflicts: usize,
}

/// Thread-safe store of recorded ledger fork conflicts.
#[derive(Default)]
pub struct ForkConflictStore {
    records: Mutex<BTreeMap<ForkConflictKey, ForkConflictRecord>>,
}

impl ForkConflictStore {
    /// Creates an empty fork-conflict store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Inserts a pending fork conflict, or upgrades `owner_membership` on an existing pending row.
    pub fn record(&self, input: ForkConflictInput) -> ForkConflictRecord {
        let mut records = self.records.lock();
        if let Some(existing) = records.get_mut(&input.key) {
            if existing.status == ForkConflictStatus::Pending
                && input.owner_membership
                && !existing.owner_membership
            {
                existing.owner_membership = true;
            }
            return existing.clone();
        }
        let record = ForkConflictRecord {
            key: input.key.clone(),
            owner_membership: input.owner_membership,
            status: ForkConflictStatus::Pending,
            evidence: input.evidence,
            resolution: None,
            recorded_at: input.recorded_at,
            resolved_at: None,
        };
        records.insert(input.key, record.clone());
        record
    }

    /// Lists pending owner-membership conflicts for `(workspace_id, genesis)` in TS sort order.
    pub fn list_pending_owner_conflicts(
        &self,
        workspace_id: &WorkspaceId,
        genesis: &[u8; 32],
    ) -> Vec<ForkConflictRecord> {
        let records = self.records.lock();
        let mut rows: Vec<ForkConflictRecord> = records
            .values()
            .filter(|row| {
                &row.key.workspace_id == workspace_id
                    && &row.key.genesis == genesis
                    && row.owner_membership
                    && row.status == ForkConflictStatus::Pending
            })
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            a.key
                .conflict_position
                .cmp(&b.key.conflict_position)
                .then_with(|| {
                    a.key
                        .conflict_signer_device_id
                        .cmp(&b.key.conflict_signer_device_id)
                })
                .then_with(|| a.key.claimed_head.cmp(&b.key.claimed_head))
        });
        rows
    }

    /// Marks an exact owner-membership conflict resolved, preserving the first resolution bytes.
    pub fn resolve(
        &self,
        key: &ForkConflictKey,
        resolution: Vec<u8>,
        resolved_at: u64,
    ) -> ForkConflictResolveResult {
        let mut records = self.records.lock();
        let outcome = match records.get_mut(key) {
            Some(row) if row.owner_membership => {
                if row.status == ForkConflictStatus::Resolved {
                    ForkConflictResolveOutcome::AlreadyResolved
                } else {
                    row.status = ForkConflictStatus::Resolved;
                    row.resolution = Some(resolution);
                    row.resolved_at = Some(resolved_at);
                    ForkConflictResolveOutcome::Resolved
                }
            }
            _ => ForkConflictResolveOutcome::NotFound,
        };
        let pending_owner_conflicts = records
            .values()
            .filter(|row| {
                row.key.workspace_id == key.workspace_id
                    && row.key.genesis == key.genesis
                    && row.owner_membership
                    && row.status == ForkConflictStatus::Pending
            })
            .count();
        ForkConflictResolveResult {
            outcome,
            pending_owner_conflicts,
        }
    }
}

struct ForkClaimResolutionBody {
    workspace_id: String,
    genesis: [u8; 32],
    target_machine_device_id: [u8; 32],
    resolver_device_id: [u8; 32],
    conflict_signer_device_id: [u8; 32],
    conflict_position: u64,
    local_head: [u8; 32],
    claimed_head: [u8; 32],
    _request_id: [u8; 16],
}

struct DecodedForkClaimResolution {
    body: ForkClaimResolutionBody,
    body_bytes: Vec<u8>,
    signature: [u8; P384_SIGNATURE_BYTES],
}

fn decode_lowercase_hex_bytes(raw: &str) -> Option<Vec<u8>> {
    if raw.is_empty() || !raw.len().is_multiple_of(2) {
        return None;
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return None;
    }
    hex::decode(raw).ok()
}

fn take_fixed_bytes<const N: usize>(value: CborValue) -> Option<[u8; N]> {
    let CborValue::Bytes(bytes) = value else {
        return None;
    };
    bytes.try_into().ok()
}

fn decode_fork_claim_resolution(envelope_bytes: &[u8]) -> Option<DecodedForkClaimResolution> {
    if envelope_bytes.is_empty() {
        return None;
    }
    let outer = decode_bounded(envelope_bytes, &CborLimits::default()).ok()?;
    let CborValue::Array(outer_items) = outer else {
        return None;
    };
    let [CborValue::Bytes(body_bytes), CborValue::Bytes(sig_bytes)] =
        <[CborValue; 2]>::try_from(outer_items).ok()?
    else {
        return None;
    };
    let signature: [u8; P384_SIGNATURE_BYTES] = sig_bytes.try_into().ok()?;

    let inner = decode_bounded(&body_bytes, &CborLimits::default()).ok()?;
    let CborValue::Array(items) = inner else {
        return None;
    };
    let [
        version,
        ws_val,
        genesis_val,
        target_machine_val,
        resolver_val,
        conflict_signer_val,
        position_val,
        local_head_val,
        claimed_head_val,
        request_id_val,
    ] = <[CborValue; 10]>::try_from(items).ok()?;

    if version != CborValue::Unsigned(1) {
        return None;
    }
    let CborValue::Bytes(ws_bytes) = ws_val else {
        return None;
    };
    if ws_bytes.is_empty() || ws_bytes.len() > MAX_WORKSPACE_ID_BYTES {
        return None;
    }
    let workspace_id = String::from_utf8(ws_bytes).ok()?;
    let CborValue::Unsigned(conflict_position) = position_val else {
        return None;
    };
    if conflict_position > MAX_SAFE_INTEGER {
        return None;
    }

    Some(DecodedForkClaimResolution {
        body: ForkClaimResolutionBody {
            workspace_id,
            genesis: take_fixed_bytes(genesis_val)?,
            target_machine_device_id: take_fixed_bytes(target_machine_val)?,
            resolver_device_id: take_fixed_bytes(resolver_val)?,
            conflict_signer_device_id: take_fixed_bytes(conflict_signer_val)?,
            conflict_position,
            local_head: take_fixed_bytes(local_head_val)?,
            claimed_head: take_fixed_bytes(claimed_head_val)?,
            _request_id: take_fixed_bytes(request_id_val)?,
        },
        body_bytes,
        signature,
    })
}

pub(super) fn handle_machine_list_fork_conflicts(
    store: &ForkConflictStore,
    trust: Option<&Arc<dyn E2eeWorkspaceTrustPort>>,
    caller_is_owner: bool,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ListForkConflictsParams {}

    let _: ListForkConflictsParams = serde_json::from_value(params.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid machine/list-fork-conflicts params: {err}"),
        )
    })?;
    if !caller_is_owner {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_machine_not_owned",
        ));
    }
    let trust = trust
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "e2ee_workspace_unavailable"))?;
    let trust_state = trust
        .workspace_trust(workspace_id)?
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "e2ee_workspace_unavailable"))?;
    let target_machine_device_id = trust
        .local_machine_device_id(workspace_id)?
        .map(hex::encode)
        .unwrap_or_default();
    let conflicts: Vec<Value> = store
        .list_pending_owner_conflicts(workspace_id, &trust_state.genesis)
        .into_iter()
        .map(|row| {
            json!({
                "conflictSignerDeviceId": hex::encode(row.key.conflict_signer_device_id),
                "conflictPosition": row.key.conflict_position,
                "localHead": hex::encode(row.key.local_head),
                "claimedHead": hex::encode(row.key.claimed_head),
                "recordedAt": row.recorded_at,
            })
        })
        .collect();
    Ok(json!({
        "type": "machine/list-fork-conflicts",
        "workspaceId": workspace_id.0,
        "genesis": hex::encode(trust_state.genesis),
        "targetMachineDeviceId": target_machine_device_id,
        "conflicts": conflicts,
    }))
}

pub(super) fn handle_machine_resolve_fork_claim(
    service: &Arc<dyn ApplicationService>,
    store: &ForkConflictStore,
    trust: Option<&Arc<dyn E2eeWorkspaceTrustPort>>,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ResolveForkClaimParams {
        envelope_hex: String,
    }

    let p: ResolveForkClaimParams = serde_json::from_value(params.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid machine/resolve-fork-claim params: {err}"),
        )
    })?;
    let envelope_bytes = decode_lowercase_hex_bytes(&p.envelope_hex)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid-format"))?;
    let decoded = decode_fork_claim_resolution(&envelope_bytes)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid-format"))?;
    let trust = trust.ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "unavailable"))?;
    let trust_state = trust
        .workspace_trust(workspace_id)?
        .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "unavailable"))?;

    if decoded.body.workspace_id != workspace_id.0 || decoded.body.genesis != trust_state.genesis {
        return Err(PortError::new(PortErrorKind::Forbidden, "target-mismatch"));
    }
    let Some(own_machine_device_id) = trust.local_machine_device_id(workspace_id)? else {
        return Err(PortError::new(PortErrorKind::Forbidden, "target-mismatch"));
    };
    if decoded.body.target_machine_device_id != own_machine_device_id {
        return Err(PortError::new(PortErrorKind::Forbidden, "target-mismatch"));
    }

    let Some(resolver) = trust.resolve_device(workspace_id, &decoded.body.resolver_device_id)?
    else {
        return Err(PortError::new(PortErrorKind::Forbidden, "not-authorized"));
    };
    if !resolver.is_owner
        || resolver.is_recovery
        || resolver.revoked
        || resolver.membership_id != trust_state.owner_membership_id
    {
        return Err(PortError::new(PortErrorKind::Forbidden, "not-authorized"));
    }

    device_verify(
        &resolver.signing_public_key,
        FORK_RESOLUTION_DOMAIN,
        &decoded.body_bytes,
        &decoded.signature,
    )
    .map_err(|_| PortError::new(PortErrorKind::Unauthorized, "invalid-signature"))?;

    let key = ForkConflictKey {
        workspace_id: workspace_id.clone(),
        genesis: trust_state.genesis,
        conflict_signer_device_id: decoded.body.conflict_signer_device_id,
        conflict_position: decoded.body.conflict_position,
        local_head: decoded.body.local_head,
        claimed_head: decoded.body.claimed_head,
    };
    let resolved_at = service.clock().now_epoch_ms().as_u64();
    let result = store.resolve(&key, envelope_bytes, resolved_at);
    Ok(json!({
        "type": "machine/resolve-fork-claim",
        "outcome": result.outcome.as_str(),
        "pendingOwnerConflicts": result.pending_owner_conflicts,
        "resumed": result.outcome == ForkConflictResolveOutcome::Resolved
            && result.pending_owner_conflicts == 0,
    }))
}
