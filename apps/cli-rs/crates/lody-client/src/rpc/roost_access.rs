//! Shared Roost session capability detection and fail-closed write admission gate.
//!
//! Enforces Invariant 6 across session creation and all Roost write entry points:
//! 1. E2EE terminal/locked states (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`)
//! 2. Workspace read-only role policy (`workspace_read_only`)
//! 3. Target machine protocol capabilities (`sessionHistory >= 5`, plus `e2eeRoostStreams >= 1`
//!    for encrypted workspaces -> `roost_input_unsupported`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use lody_mobile_projection::roost_history::{
    ProjectedRoostEntry, RawRoostTurn, RoostProjectionOptions,
    reconstruct_roost_entries_detailed_with_options, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{FlockRow, RoostHistorySyncState, doc_fields_from_meta};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind, TxId};
use loro_repo_client::{Namespace, ReadMode};
use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_APPROVAL, E2EE_REASON_AWAITING_KEYS,
    E2EE_REASON_PAIRING, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeStateV2,
};
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{machine_flock_id, session_doc, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    McTurnIndex, McTurnKind, ensure_client_roost_index_caught_up, load_suppressed_turn_ids,
    read_perm_turn_ids_for_assistants, read_state_turn_ids_for_primaries,
    resolve_authoritative_primary_turn_ids, scan_all_turn_entries, scan_turn_entries,
};
use crate::rpc::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, pull_room_strict_bounded, pull_room_strict_bounded_raw,
};
use crate::rpc::{read_machine_rows, read_session_doc_root};
use crate::runtime::LodyClientRuntime;
use crate::session_sync_roost::{
    RoostReadError, RoostVisiblePage, fetch_roost_turns_batch, read_visible_roost_page,
};

/// Minimum `protocolCapabilities.sessionHistory` version required for Roost session history.
pub(crate) const SESSION_HISTORY_ROOST_MIN_PROTOCOL_VERSION: u64 = 5;
/// Minimum `protocolCapabilities.e2eeRoostStreams` version required for encrypted Roost history.
pub(crate) const E2EE_ROOST_STREAMS_MIN_PROTOCOL_VERSION: u64 = 1;

/// Returns `true` when session metadata marks this session as backed by Roost streams.
pub(crate) fn is_roost_session(meta_fields: &BTreeMap<String, Value>) -> bool {
    meta_fields
        .get("historyBackend")
        .and_then(Value::as_str)
        .is_some_and(|v| v.trim() == "roost")
}

fn parse_positive_protocol_version(value: Option<&Value>) -> u64 {
    let Some(val) = value else {
        return 0;
    };
    if let Some(u) = val.as_u64() {
        return u;
    }
    if let Some(i) = val.as_i64() {
        return u64::try_from(i).unwrap_or(0);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f > 0.0
        && f.fract() == 0.0
    {
        return f as u64;
    }
    0
}

/// Returns `true` when `:meta` explicitly marks `doc_id` as soft-deleted (`["e", doc_id] = false`).
///
/// Matches `session_present` semantics: omitting `["e", doc_id]` returns `false` so unit tests
/// seeding only `["m", doc_id, ...]` rows remain valid, while production `mark_doc_deleted` /
/// `machineSettings(remove)` tombstones fail closed immediately.
pub(crate) fn is_doc_soft_deleted(meta_rows: &[FlockRow], doc_id: &str) -> bool {
    let mut e_val: Option<&Value> = None;
    for row in meta_rows {
        if row.key.len() == 2
            && row.key[0].as_str() == Some("e")
            && row.key[1].as_str() == Some(doc_id)
        {
            e_val = row.value.as_ref();
        }
    }
    e_val == Some(&Value::Bool(false))
}

pub(crate) fn machine_fields_from_rows(
    meta_rows: &[FlockRow],
    machine_id: &str,
) -> Option<BTreeMap<String, Value>> {
    let trimmed = machine_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let doc_id = format!("machine-{trimmed}");
    if is_doc_soft_deleted(meta_rows, &doc_id) {
        return None;
    }
    let fields: BTreeMap<String, Value> = doc_fields_from_meta(meta_rows, &doc_id)
        .into_iter()
        .collect();
    if !fields.is_empty() {
        return Some(fields);
    }
    // Also tolerate machine-scoped flock rows (`["protocolCapabilities", cap]` or
    // `["protocolCapabilities"]`, including explicit `Value::Null`) when callers pass a
    // machine flock snapshot directly (`REQ-WRITE-12`).
    let mut caps = serde_json::Map::new();
    let mut saw_direct = false;
    let mut direct_null = false;
    for row in meta_rows {
        let Some(val) = row.value.as_ref() else {
            continue;
        };
        if row.key.len() == 2
            && row.key[0].as_str() == Some("protocolCapabilities")
            && let Some(cap_name) = row.key[1].as_str()
        {
            caps.insert(cap_name.to_string(), val.clone());
            saw_direct = true;
            direct_null = false;
        } else if row.key.len() == 1 && row.key[0].as_str() == Some("protocolCapabilities") {
            if let Some(obj) = val.as_object() {
                caps.clear();
                for (k, v) in obj {
                    caps.insert(k.clone(), v.clone());
                }
                saw_direct = true;
                direct_null = false;
            } else if val.is_null() {
                caps.clear();
                saw_direct = true;
                direct_null = true;
            }
        }
    }
    if saw_direct {
        let mut out = BTreeMap::new();
        out.insert(
            "protocolCapabilities".to_string(),
            if direct_null {
                Value::Null
            } else {
                Value::Object(caps)
            },
        );
        Some(out)
    } else {
        None
    }
}

fn capability_supported_in_fields(
    machine_fields: &BTreeMap<String, Value>,
    cap_name: &str,
    min_version: u64,
) -> bool {
    let version = parse_positive_protocol_version(
        machine_fields
            .get("protocolCapabilities")
            .and_then(|caps| caps.get(cap_name)),
    );
    version >= min_version
}

/// Returns whether the machine metadata in `meta_rows` advertises `sessionHistory >= 5`.
///
/// - `Some(true)`: machine metadata exists and advertises `sessionHistory >= 5`.
/// - `Some(false)`: machine metadata exists and omits or advertises `sessionHistory < 5`.
/// - `None`: no metadata for `machine_id` is present in `meta_rows`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn machine_supports_session_history_v5(
    meta_rows: &[FlockRow],
    machine_id: &str,
) -> Option<bool> {
    let fields = machine_fields_from_rows(meta_rows, machine_id)?;
    Some(capability_supported_in_fields(
        &fields,
        "sessionHistory",
        SESSION_HISTORY_ROOST_MIN_PROTOCOL_VERSION,
    ))
}

/// Returns whether the machine metadata in `meta_rows` advertises `e2eeRoostStreams >= 1`.
///
/// - `Some(true)`: machine metadata exists and advertises `e2eeRoostStreams >= 1`.
/// - `Some(false)`: machine metadata exists and omits or advertises `e2eeRoostStreams < 1`.
/// - `None`: no metadata for `machine_id` is present in `meta_rows`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn machine_supports_e2ee_roost_streams(
    meta_rows: &[FlockRow],
    machine_id: &str,
) -> Option<bool> {
    let fields = machine_fields_from_rows(meta_rows, machine_id)?;
    Some(capability_supported_in_fields(
        &fields,
        "e2eeRoostStreams",
        E2EE_ROOST_STREAMS_MIN_PROTOCOL_VERSION,
    ))
}

/// Resolves the immutable `historyBackend` for a newly created session or tab.
///
/// Fails closed to `"loro"` whenever `prefer_roost` is `false`, machine metadata is missing,
/// `sessionHistory < 5`, or (`encrypted` && `e2eeRoostStreams < 1`).
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn resolve_new_session_history_backend(
    meta_rows: &[FlockRow],
    machine_id: &str,
    prefer_roost: bool,
    encrypted: bool,
) -> &'static str {
    if !prefer_roost {
        return "loro";
    }
    if machine_supports_session_history_v5(meta_rows, machine_id) != Some(true) {
        return "loro";
    }
    if encrypted && machine_supports_e2ee_roost_streams(meta_rows, machine_id) != Some(true) {
        return "loro";
    }
    "roost"
}

/// Unified fail-closed E2EE custody verdict (`REQ-E2EE-25`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CustodyVerdict {
    Plaintext,
    Active(E2eeStateV2),
    Terminal {
        reason: String,
        sync_state: RoostHistorySyncState,
        purge_cache: bool,
    },
}

fn refused_sync_state(http_status: Option<u16>) -> RoostHistorySyncState {
    RoostHistorySyncState {
        source: "streams".to_string(),
        phase: "refused".to_string(),
        http_status,
        write_blocked: Some(true),
    }
}

/// Recognizes explicit canonical E2EE custody codes and `E2EE_REASON_*` prefixes without
/// touching `PortError.message` directly (preserving `I-6 = 0`).
pub(crate) fn canonical_e2ee_prefix_reason(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed == "e2ee_upgrade_required" || trimmed.starts_with(E2EE_REASON_UPGRADE_REQUIRED) {
        return Some("e2ee_upgrade_required");
    }
    if trimmed == "e2ee_device_revoked"
        || trimmed.starts_with(E2EE_REASON_PENDING_WIPE)
        || trimmed.starts_with(E2EE_REASON_REVOKED)
    {
        return Some("e2ee_device_revoked");
    }
    if trimmed == "e2ee_sealing_held" || trimmed.starts_with(E2EE_REASON_SEALING_HELD) {
        return Some("e2ee_sealing_held");
    }
    if trimmed == "e2ee_workspace_locked"
        || trimmed.starts_with(E2EE_REASON_AWAITING_KEYS)
        || trimmed.starts_with(E2EE_REASON_PAIRING)
        || trimmed.starts_with(E2EE_REASON_AWAITING_APPROVAL)
    {
        return Some("e2ee_workspace_locked");
    }
    None
}

/// Classifies a canonical `E2EE_REASON_*` or E2EE error detail string into
/// `(canonical_reason, http_status, purge_cache)` (`REQ-E2EE-26`) without matching
/// directly on `PortError.message` (strictly preserving `I-6 = 0`).
pub(crate) fn classify_e2ee_reason_str(raw: &str) -> (&'static str, Option<u16>, bool) {
    if let Some(reason) = canonical_e2ee_prefix_reason(raw) {
        return match reason {
            "e2ee_upgrade_required" => ("e2ee_upgrade_required", None, false),
            "e2ee_device_revoked" => ("e2ee_device_revoked", Some(403), true),
            "e2ee_sealing_held" => ("e2ee_sealing_held", None, false),
            "e2ee_workspace_locked" => ("e2ee_workspace_locked", None, true),
            _ => ("e2ee_workspace_locked", None, true),
        };
    }
    let lower = raw.trim().to_ascii_lowercase();
    if lower.contains("upgrade_required") || lower.contains("upgrade required") {
        ("e2ee_upgrade_required", None, false)
    } else if lower.contains("pending_wipe") || lower.contains("revoked") || lower.contains("wiped")
    {
        ("e2ee_device_revoked", Some(403), true)
    } else if lower.contains("sealing_held") {
        ("e2ee_sealing_held", None, false)
    } else {
        ("e2ee_workspace_locked", None, true)
    }
}

pub(crate) fn classify_e2ee_error_details(err: &PortError) -> (&'static str, Option<u16>, bool) {
    let raw: &str = &err.message;
    classify_e2ee_reason_str(raw)
}

#[allow(dead_code)]
pub(crate) fn classify_e2ee_error_reason(err: &PortError) -> &'static str {
    classify_e2ee_error_details(err).0
}

/// Single fail-closed custody oracle replacing all error-swallowing `state_v2` fallbacks
/// across `lody-client` (`REQ-E2EE-25`).
///
/// - `Plaintext` -> `CustodyVerdict::Plaintext`
/// - `Unknown` -> ALWAYS fail-closed `Terminal("e2ee_workspace_locked", purge_cache: true)`
/// - `Encrypted` -> evaluates `state_v2`:
///   - `UpgradeRequired` -> `Terminal("e2ee_upgrade_required", purge_cache: false)`
///   - `PendingWipe | Wiped` -> `Terminal("e2ee_device_revoked", Some(403), purge_cache: true)`
///   - `Locked | AwaitingApproval | LocalDataIncompatible | Plaintext` ->
///     `Terminal("e2ee_workspace_locked", purge_cache: true)`
///   - `Unlocked | SealingHeld | AwaitingKeys` -> `CustodyVerdict::Active(state)`
///   - `Ok(None)` -> probes local `open_inbound_bytes(ws, &[])` (zero network IO); non-`InvalidInput`
///     error maps via `REQ-E2EE-26`, otherwise fail-closed `e2ee_workspace_locked`
///   - `Err(err)` -> maps via `REQ-E2EE-26` (NEVER degrades `CorruptCustody`/`StoreError` to healthy)
pub(crate) async fn resolve_e2ee_custody_state(
    e2ee: &dyn ClientE2eeEngine,
    ws: &WorkspaceId,
) -> CustodyVerdict {
    match e2ee.workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => CustodyVerdict::Plaintext,
        WorkspaceSecurityMode::Unknown => CustodyVerdict::Terminal {
            reason: "e2ee_workspace_locked".to_string(),
            sync_state: refused_sync_state(None),
            purge_cache: true,
        },
        WorkspaceSecurityMode::Encrypted { .. } => match e2ee.state_v2(ws).await {
            Ok(Some(E2eeStateV2::UpgradeRequired { .. })) => CustodyVerdict::Terminal {
                reason: "e2ee_upgrade_required".to_string(),
                sync_state: refused_sync_state(None),
                purge_cache: false,
            },
            Ok(Some(E2eeStateV2::PendingWipe { .. } | E2eeStateV2::Wiped { .. })) => {
                CustodyVerdict::Terminal {
                    reason: "e2ee_device_revoked".to_string(),
                    sync_state: refused_sync_state(Some(403)),
                    purge_cache: true,
                }
            }
            Ok(Some(
                E2eeStateV2::Locked { .. }
                | E2eeStateV2::AwaitingApproval { .. }
                | E2eeStateV2::LocalDataIncompatible { .. }
                | E2eeStateV2::Plaintext { .. },
            )) => CustodyVerdict::Terminal {
                reason: "e2ee_workspace_locked".to_string(),
                sync_state: refused_sync_state(None),
                purge_cache: true,
            },
            Ok(Some(
                state @ (E2eeStateV2::Unlocked { .. }
                | E2eeStateV2::SealingHeld { .. }
                | E2eeStateV2::AwaitingKeys { .. }),
            )) => CustodyVerdict::Active(state),
            Ok(None) => {
                if let Err(err) = e2ee.open_inbound_bytes(ws, &[]).await
                    && err.kind != PortErrorKind::InvalidInput
                {
                    let (reason, http_status, purge_cache) = classify_e2ee_error_details(&err);
                    return CustodyVerdict::Terminal {
                        reason: reason.to_string(),
                        sync_state: refused_sync_state(http_status),
                        purge_cache,
                    };
                }
                CustodyVerdict::Terminal {
                    reason: "e2ee_workspace_locked".to_string(),
                    sync_state: refused_sync_state(None),
                    purge_cache: true,
                }
            }
            Err(err) => {
                let (reason, http_status, purge_cache) = classify_e2ee_error_details(&err);
                CustodyVerdict::Terminal {
                    reason: reason.to_string(),
                    sync_state: refused_sync_state(http_status),
                    purge_cache,
                }
            }
        },
    }
}

/// Canonicalizes a `Forbidden` / HTTP 403 reason strictly via an exact-match allowlist
/// (`I-6 = 0`; zero substring matching), ensuring raw `loro-repo` protocol strings never leak
/// into user-facing RPC results (`REQ-WRITE-01`).
pub(crate) fn canonicalize_forbidden_code(raw: &str, is_http_403_or_read_only: bool) -> String {
    match raw.trim() {
        "workspace_read_only"
        | "e2ee_upgrade_required"
        | "e2ee_device_revoked"
        | "e2ee_workspace_locked"
        | "e2ee_sealing_held"
        | "roost_input_unsupported"
        | "e2ee_rpc_denied"
        | "remote_rpc_authority_invalid"
        | "permission_denied"
        | "unauthenticated"
        | "unauthorized"
        | "forbidden" => raw.trim().to_string(),
        _ if is_http_403_or_read_only => "workspace_read_only".to_string(),
        _ => "forbidden".to_string(),
    }
}

/// Resolves the canonical reason when a workspace is receive-halted, preserving higher-precedence
/// `CustodyVerdict::Terminal` reasons ahead of `"e2ee_upgrade_required"`.
pub(crate) async fn resolve_terminal_receive_halted_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> String {
    runtime.sync_workspace_receive_halted(ws);
    match resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws).await {
        CustodyVerdict::Terminal { reason, .. } => reason,
        _ => "e2ee_upgrade_required".to_string(),
    }
}

fn canonical_block_precedence(code: &str) -> u8 {
    match code {
        "e2ee_upgrade_required" => 5,
        "e2ee_device_revoked" => 4,
        "e2ee_workspace_locked" => 3,
        "workspace_read_only" => 2,
        "e2ee_sealing_held" => 1,
        _ => 0,
    }
}

fn pick_higher_precedence_reason<'a>(a: &'a str, b: &'a str) -> &'a str {
    if canonical_block_precedence(b) > canonical_block_precedence(a) {
        b
    } else {
        a
    }
}

/// Unified post-`.await` precedence resolver for `ReceiveHalted`, E2EE custody, role/offline
/// policy, and optional E2EE prefix strings (`#543` P1-3):
/// `ReceiveHalted` (`CustodyVerdict::Terminal` > `e2ee_upgrade_required`)
/// > `e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`
/// > `workspace_read_only` > `e2ee_sealing_held`.
pub(crate) async fn resolve_e2ee_and_role_block_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    raw_prefix_source: Option<&str>,
) -> Option<String> {
    let verdict = resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws).await;
    if runtime.is_workspace_receive_halted(ws) {
        runtime.sync_workspace_receive_halted(ws);
        return Some(match verdict {
            CustodyVerdict::Terminal { reason, .. } => reason,
            _ => "e2ee_upgrade_required".to_string(),
        });
    }
    let read_only = runtime.read_only_offline()
        || runtime.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole;
    let custody_reason: Option<String> = match verdict {
        CustodyVerdict::Terminal { reason, .. } => Some(reason),
        CustodyVerdict::Active(E2eeStateV2::AwaitingKeys { .. }) => {
            Some("e2ee_workspace_locked".to_string())
        }
        CustodyVerdict::Active(E2eeStateV2::SealingHeld { .. }) => Some(
            if read_only {
                "workspace_read_only"
            } else {
                "e2ee_sealing_held"
            }
            .to_string(),
        ),
        CustodyVerdict::Active(E2eeStateV2::Unlocked {
            can_seal_writes: false,
            ..
        }) => Some(
            if read_only {
                "workspace_read_only"
            } else {
                "e2ee_workspace_locked"
            }
            .to_string(),
        ),
        CustodyVerdict::Plaintext | CustodyVerdict::Active(_) => {
            read_only.then(|| "workspace_read_only".to_string())
        }
    };
    let prefix_reason = raw_prefix_source
        .and_then(canonical_e2ee_prefix_reason)
        .map(|reason| {
            if reason == "e2ee_sealing_held" && read_only {
                "workspace_read_only"
            } else {
                reason
            }
        });
    match (custody_reason, prefix_reason) {
        (Some(c), Some(p)) => Some(pick_higher_precedence_reason(&c, p).to_string()),
        (Some(c), None) => Some(c),
        (None, Some(p)) => Some(p.to_string()),
        (None, None) => None,
    }
}

/// Resolves the canonical error code for a `Forbidden` / HTTP 403 pull or upload error:
/// `ReceiveHalted` (`CustodyVerdict::Terminal` > `e2ee_upgrade_required`) -> E2EE custody halt
/// (`e2ee_upgrade_required` / `e2ee_device_revoked` / `e2ee_workspace_locked`) -> `AwaitingKeys`
/// (`e2ee_workspace_locked`) -> Guest/offline `workspace_read_only` vs non-guest
/// `e2ee_sealing_held` / `Unlocked { can_seal_writes: false }` (`e2ee_workspace_locked`) -> exact
/// canonical code allowlist -> HTTP 403 / read-only `"workspace_read_only"` -> `"forbidden"`.
pub(crate) async fn resolve_canonical_forbidden_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    raw_msg: &str,
    is_http_403: bool,
) -> String {
    if let Some(reason) = resolve_e2ee_and_role_block_reason(runtime, ws, Some(raw_msg)).await {
        return reason;
    }
    canonicalize_forbidden_code(raw_msg, is_http_403)
}

/// Returns `true` when `rows` explicitly carry a `"protocolCapabilities"` entry for `machine_id`.
pub(crate) fn machine_rows_declare_protocol_capabilities(
    rows: &[FlockRow],
    machine_id: &str,
) -> bool {
    machine_fields_from_rows(rows, machine_id)
        .is_some_and(|fields| fields.contains_key("protocolCapabilities"))
}

/// Resolves the `historyBackend` for a newly created session or tab from separate machine-flock
/// and `:meta` rows, letting fresher `machine_rows` capabilities override stale `:meta` rows
/// without resurrecting a machine omitted from non-empty `:meta`.
pub(crate) fn resolve_new_session_history_backend_from_sources(
    machine_rows: Option<&[FlockRow]>,
    meta_rows: &[FlockRow],
    machine_id: &str,
    prefer_roost: bool,
    encrypted: bool,
) -> &'static str {
    if !prefer_roost {
        return "loro";
    }
    let meta_present = !meta_rows.is_empty();
    let mut merged: Option<BTreeMap<String, Value>> = None;
    if let Some(fields) = machine_fields_from_rows(meta_rows, machine_id) {
        merge_machine_fields(&mut merged, fields, false);
    }
    if (!meta_present || merged.is_some())
        && let Some(mrows) = machine_rows
        && let Some(fields) = machine_fields_from_rows(mrows, machine_id)
    {
        merge_machine_fields(&mut merged, fields, true);
    }
    if fields_satisfy_roost_requirements(merged.as_ref(), encrypted) {
        "roost"
    } else {
        "loro"
    }
}

/// Pure admission decision helper enforcing exact error precedence:
/// `e2ee_upgrade_required` -> `e2ee_device_revoked` -> `e2ee_workspace_locked` ->
/// `workspace_read_only` -> `roost_input_unsupported`.
pub(crate) fn evaluate_roost_write_admission(
    security_mode: &WorkspaceSecurityMode,
    e2ee_state: Option<&E2eeStateV2>,
    role_policy: WorkspaceRolePolicy,
    machine_fields: Option<&BTreeMap<String, Value>>,
) -> PortResult<()> {
    let encrypted = match security_mode {
        WorkspaceSecurityMode::Plaintext => false,
        WorkspaceSecurityMode::Encrypted { .. } => true,
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
    };

    if encrypted && let Some(state) = e2ee_state {
        match state {
            E2eeStateV2::UpgradeRequired { .. } => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_upgrade_required",
                ));
            }
            E2eeStateV2::PendingWipe { .. } | E2eeStateV2::Wiped { .. } => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_device_revoked",
                ));
            }
            E2eeStateV2::Locked { .. }
            | E2eeStateV2::AwaitingApproval { .. }
            | E2eeStateV2::AwaitingKeys { .. }
            | E2eeStateV2::LocalDataIncompatible { .. }
            | E2eeStateV2::Plaintext { .. } => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_locked",
                ));
            }
            // Unlocked encrypted guests report `SealingHeld` / `can_seal_writes: false` because
            // `Role::Guest` has `may_seal = false` in `loro-e2ee-core`. Let `ReadOnlyRole` report
            // `workspace_read_only` before enforcing writer-only sealing holds.
            E2eeStateV2::SealingHeld { .. }
            | E2eeStateV2::Unlocked {
                can_seal_writes: false,
                ..
            }
            | E2eeStateV2::Unlocked {
                can_seal_writes: true,
                ..
            } => {}
        }
    }

    if role_policy == WorkspaceRolePolicy::ReadOnlyRole {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace_read_only",
        ));
    }

    if encrypted
        && matches!(
            e2ee_state,
            Some(
                E2eeStateV2::SealingHeld { .. }
                    | E2eeStateV2::Unlocked {
                        can_seal_writes: false,
                        ..
                    }
            )
        )
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        ));
    }

    if let Some(fields) = machine_fields {
        let v5_ok = capability_supported_in_fields(
            fields,
            "sessionHistory",
            SESSION_HISTORY_ROOST_MIN_PROTOCOL_VERSION,
        );
        if !v5_ok {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "roost_input_unsupported",
            ));
        }
        if encrypted
            && !capability_supported_in_fields(
                fields,
                "e2eeRoostStreams",
                E2EE_ROOST_STREAMS_MIN_PROTOCOL_VERSION,
            )
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "roost_input_unsupported",
            ));
        }
    }

    Ok(())
}

/// Non-monotonic authoritative machine-field merge (`REQ-WRITE-12`):
///
/// - When `prefer_incoming == true`, each key explicitly present in `incoming` wholesale-replaces
///   the corresponding key in `target` (including `"protocolCapabilities": {}` or `null`, with NO
///   monotonic `>=` max and NO key union).
/// - Crucially, if a higher source (such as real daemons' `{ws}:mf:{mid}`, which omits
///   `"protocolCapabilities"`) does NOT contain the `"protocolCapabilities"` key, `target`'s
///   `"protocolCapabilities"` from `:meta` is preserved untouched.
/// - When `prefer_incoming == false`, only keys missing from `target` are filled.
fn merge_machine_fields(
    target: &mut Option<BTreeMap<String, Value>>,
    incoming: BTreeMap<String, Value>,
    prefer_incoming: bool,
) {
    match target {
        Some(existing) => {
            for (k, v) in incoming {
                if prefer_incoming {
                    existing.insert(k, v);
                } else {
                    existing.entry(k).or_insert(v);
                }
            }
        }
        None => *target = Some(incoming),
    }
}

fn fields_satisfy_roost_requirements(
    fields: Option<&BTreeMap<String, Value>>,
    encrypted: bool,
) -> bool {
    let Some(fields) = fields else {
        return false;
    };
    let v5_ok = capability_supported_in_fields(
        fields,
        "sessionHistory",
        SESSION_HISTORY_ROOST_MIN_PROTOCOL_VERSION,
    );
    if !v5_ok {
        return false;
    }
    !encrypted
        || capability_supported_in_fields(
            fields,
            "e2eeRoostStreams",
            E2EE_ROOST_STREAMS_MIN_PROTOCOL_VERSION,
        )
}

/// Evaluates unified E2EE + role-policy write pre-gate directly against a [`ClientE2eeEngine`]
/// and [`WorkspaceRolePolicy`] (`Invariant 6`, `REQ-WRITE-24`).
///
/// Enforces exact precedence:
/// `e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`
/// > `workspace_read_only` > writer-only `SealingHeld` (`e2ee_workspace_locked`).
pub async fn check_e2ee_write_pregate_for_policy(
    e2ee: &dyn ClientE2eeEngine,
    ws: &WorkspaceId,
    role_policy: WorkspaceRolePolicy,
) -> PortResult<()> {
    let security_mode = e2ee.workspace_security_mode(ws);
    match security_mode {
        WorkspaceSecurityMode::Unknown => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
        WorkspaceSecurityMode::Plaintext => {
            if role_policy == WorkspaceRolePolicy::ReadOnlyRole {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace_read_only",
                ));
            }
            Ok(())
        }
        WorkspaceSecurityMode::Encrypted { .. } => match resolve_e2ee_custody_state(e2ee, ws).await
        {
            CustodyVerdict::Plaintext => {
                if role_policy == WorkspaceRolePolicy::ReadOnlyRole {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "workspace_read_only",
                    ));
                }
                Ok(())
            }
            CustodyVerdict::Terminal { reason, .. } => {
                Err(PortError::new(PortErrorKind::Forbidden, reason))
            }
            CustodyVerdict::Active(state) => {
                evaluate_roost_write_admission(&security_mode, Some(&state), role_policy, None)
            }
        },
    }
}

/// Evaluates canonical E2EE custody read pre-gate directly against a [`ClientE2eeEngine`]
/// (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`), while allowing
/// unlocked `SealingHeld` / guest readers.
pub async fn check_e2ee_read_pregate_for_engine(
    e2ee: &dyn ClientE2eeEngine,
    ws: &WorkspaceId,
) -> PortResult<()> {
    match resolve_e2ee_custody_state(e2ee, ws).await {
        CustodyVerdict::Plaintext => Ok(()),
        CustodyVerdict::Active(E2eeStateV2::Unlocked { .. } | E2eeStateV2::SealingHeld { .. }) => {
            Ok(())
        }
        CustodyVerdict::Active(_) => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
        CustodyVerdict::Terminal { reason, .. } => {
            Err(PortError::new(PortErrorKind::Forbidden, reason))
        }
    }
}

fn live_role_policy(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> WorkspaceRolePolicy {
    if runtime.read_only_offline() {
        WorkspaceRolePolicy::ReadOnlyRole
    } else {
        runtime.role_policy_for(ws)
    }
}

fn check_post_await_receive_halted(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    verdict: &CustodyVerdict,
) -> Option<String> {
    if runtime.is_workspace_receive_halted(ws) {
        runtime.sync_workspace_receive_halted(ws);
        return Some(match verdict {
            CustodyVerdict::Terminal { reason, .. } => reason.clone(),
            _ => "e2ee_upgrade_required".to_string(),
        });
    }
    None
}

fn evaluate_custody_write_verdict(
    security_mode: &WorkspaceSecurityMode,
    verdict: CustodyVerdict,
    role_policy: WorkspaceRolePolicy,
    enforce_plaintext_role: bool,
) -> PortResult<()> {
    match verdict {
        CustodyVerdict::Plaintext => {
            if enforce_plaintext_role && role_policy == WorkspaceRolePolicy::ReadOnlyRole {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace_read_only",
                ));
            }
            Ok(())
        }
        CustodyVerdict::Terminal { reason, .. } => {
            Err(PortError::new(PortErrorKind::Forbidden, reason))
        }
        CustodyVerdict::Active(state) => {
            let effective_mode = match security_mode {
                WorkspaceSecurityMode::Plaintext => WorkspaceSecurityMode::Encrypted {
                    genesis_hash: String::new(),
                },
                other => other.clone(),
            };
            evaluate_roost_write_admission(&effective_mode, Some(&state), role_policy, None)
        }
    }
}

/// Evaluates E2EE custody write readiness on an encrypted workspace (`Invariant 6`).
///
/// Enforces exact error precedence (sampling `ReceiveHalted`, `read_only_offline`, and
/// `role_policy_for` strictly post-`.await`):
/// 1. `ReceiveHalted` (`CustodyVerdict::Terminal` > `e2ee_upgrade_required`) and hard E2EE custody
///    states (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`)
/// 2. `WorkspaceRolePolicy::ReadOnlyRole` (`workspace_read_only`, including unlocked encrypted guests
///    whose ledger reports `SealingHeld` / `can_seal_writes: false`)
/// 3. Writer-only sealing holds (`SealingHeld` / `can_seal_writes: false`) for `ReadWrite` roles.
pub(crate) async fn check_encrypted_e2ee_write_gate(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<()> {
    let e2ee = runtime.e2ee_engine();
    let security_mode = e2ee.workspace_security_mode(ws);
    if !matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }) {
        if runtime.is_workspace_receive_halted(ws) {
            let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }
        return Ok(());
    }
    let verdict = resolve_e2ee_custody_state(e2ee.as_ref(), ws).await;
    if let Some(reason) = check_post_await_receive_halted(runtime, ws, &verdict) {
        return Err(PortError::new(PortErrorKind::Forbidden, reason));
    }
    let post_mode = e2ee.workspace_security_mode(ws);
    let role_policy = live_role_policy(runtime, ws);
    evaluate_custody_write_verdict(&post_mode, verdict, role_policy, false)
}

/// Pre-gate for write RPCs invoked BEFORE `resolve_s1_ctx` / `open_namespace` so production
/// `LoroE2eeRuntimeEngine::open_inbound_bytes` errors never leak unnormalized ahead of canonical
/// `e2ee_upgrade_required` / `e2ee_device_revoked` / `e2ee_workspace_locked` / `workspace_read_only`.
pub(crate) async fn check_workspace_e2ee_write_pregate(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<()> {
    let e2ee = runtime.e2ee_engine();
    let verdict = resolve_e2ee_custody_state(e2ee.as_ref(), ws).await;
    if let Some(reason) = check_post_await_receive_halted(runtime, ws, &verdict) {
        return Err(PortError::new(PortErrorKind::Forbidden, reason));
    }
    let security_mode = e2ee.workspace_security_mode(ws);
    let role_policy = live_role_policy(runtime, ws);
    evaluate_custody_write_verdict(&security_mode, verdict, role_policy, false)
}

/// Checks whether a mid-call local write/rollback in Branch (c2)/`PreSend` recovery is still
/// permitted under both E2EE write custody and runtime offline read-only state (`#498` P1-1/P1-2).
pub(crate) async fn check_mid_call_local_write_block_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> Option<String> {
    pregate_workspace_write(runtime, ws)
        .await
        .err()
        .map(|err| err.message)
}

/// Unified workspace write pre-gate (`REQ-WRITE-24`): awaits E2EE custody state first, then
/// samples `ReceiveHalted`, `read_only_offline`, and `role_policy_for` post-`.await`.
pub(crate) async fn pregate_workspace_write(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<()> {
    let e2ee = runtime.e2ee_engine();
    let verdict = resolve_e2ee_custody_state(e2ee.as_ref(), ws).await;
    if let Some(reason) = check_post_await_receive_halted(runtime, ws, &verdict) {
        return Err(PortError::new(PortErrorKind::Forbidden, reason));
    }
    let security_mode = e2ee.workspace_security_mode(ws);
    let role_policy = live_role_policy(runtime, ws);
    evaluate_custody_write_verdict(&security_mode, verdict, role_policy, true)
}

/// Pre-gate for read RPCs invoked BEFORE `resolve_s1_ctx` / `open_namespace` so canonical
/// E2EE custody codes (`e2ee_upgrade_required` / `e2ee_device_revoked` / `e2ee_workspace_locked`)
/// are returned instead of raw `open_inbound_bytes` errors (while still allowing unlocked
/// `SealingHeld` / guest readers).
pub(crate) async fn check_workspace_e2ee_read_pregate(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<()> {
    let verdict = resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws).await;
    if let Some(reason) = check_post_await_receive_halted(runtime, ws, &verdict) {
        return Err(PortError::new(PortErrorKind::Forbidden, reason));
    }
    match verdict {
        CustodyVerdict::Plaintext => Ok(()),
        CustodyVerdict::Active(E2eeStateV2::Unlocked { .. } | E2eeStateV2::SealingHeld { .. }) => {
            Ok(())
        }
        CustodyVerdict::Active(_) => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
        CustodyVerdict::Terminal { reason, .. } => {
            Err(PortError::new(PortErrorKind::Forbidden, reason))
        }
    }
}

const META_CAPABILITY_SYNC_TIMEOUT_MS: u64 = 2_500;

/// Single fail-closed write admission gate for all Roost session mutations (`REQ-WRITE-12`).
///
/// Checks E2EE custody state first (guaranteeing `e2ee_upgrade_required` is never downgraded to
/// `workspace_read_only`), then per-workspace `WorkspaceRolePolicy::ReadOnlyRole`, then target
/// machine `protocolCapabilities` (`sessionHistory >= 5`, and `e2eeRoostStreams >= 1` when
/// encrypted) using non-monotonic authoritative precedence:
/// live `{ws}:mf:{mid}` (only when explicitly containing `"protocolCapabilities"`)
/// > live `:meta` (strictly synced when online; wholesale-replaces stale caches including deletion)
/// > catalog `machine_rows[mid]` (only when explicitly containing `"protocolCapabilities"`)
/// > catalog `meta_rows`
/// > caller cached `meta_rows`.
pub(crate) async fn assert_roost_write_allowed(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    meta_fields: &BTreeMap<String, Value>,
    meta_rows: Option<&[FlockRow]>,
) -> PortResult<()> {
    assert_roost_write_allowed_inner(runtime, ws, meta_fields, meta_rows, true).await
}

pub(crate) async fn assert_roost_write_allowed_local(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    meta_fields: &BTreeMap<String, Value>,
    meta_rows: Option<&[FlockRow]>,
) -> PortResult<()> {
    assert_roost_write_allowed_inner(runtime, ws, meta_fields, meta_rows, false).await
}

async fn assert_roost_write_allowed_inner(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    meta_fields: &BTreeMap<String, Value>,
    meta_rows: Option<&[FlockRow]>,
    sync_meta_remote: bool,
) -> PortResult<()> {
    let e2ee = runtime.e2ee_engine();
    pregate_workspace_write(runtime, ws).await?;
    let security_mode = e2ee.workspace_security_mode(ws);
    let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });

    let machine_id = meta_fields
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut resolved_machine_fields: Option<BTreeMap<String, Value>> = None;
    if let Some(mid) = machine_id {
        // 1. Lowest `:meta` authority: caller-supplied cached `:meta` rows.
        if let Some(rows) = meta_rows
            && let Some(fields) = machine_fields_from_rows(rows, mid)
        {
            resolved_machine_fields = Some(fields);
        }

        // 2. Catalog snapshot `:meta` rows (wholesale-replaces cached `:meta` for this machine,
        //    including `None` when non-empty catalog `:meta` omits `machine-{mid}`).
        let catalog_snap = runtime
            .catalog_sync()
            .get_workspace(ws)
            .map(|cat| cat.snapshot());
        if let Some(ref snap) = catalog_snap
            && !snap.meta_rows.is_empty()
        {
            resolved_machine_fields = machine_fields_from_rows(&snap.meta_rows, mid);
        }

        // 3. Catalog snapshot `machine_rows[mid]` (cached `:mf:` fallback strictly below live `:meta`
        //    so stale catalog machine rows NEVER resurrect a machine omitted from `:meta` or
        //    override freshly synced live `:meta`).
        if let Some(ref snap) = catalog_snap
            && (snap.meta_rows.is_empty() || resolved_machine_fields.is_some())
            && let Some(mrows) = snap.machine_rows.get(mid)
            && let Some(fields) = machine_fields_from_rows(mrows, mid)
        {
            merge_machine_fields(&mut resolved_machine_fields, fields, true);
        }

        // 4. Live `:meta` room: when online with a configured remote, run strict bounded pull of
        //    `RoomKey::meta()` (failing closed on `ReceiveHalted` / `Forbidden` / `blocked_rooms` /
        //    `Unavailable` / timeout so remote downgrades or 403/503 never pass on stale cache).
        let online_remote =
            sync_meta_remote && require_attached_remote_if_cloud_online(runtime, ws)?;
        let meta_ns = if online_remote {
            let ns = runtime.open_namespace(ws).await?;
            let meta_sid = SessionId(format!("meta-cap-{mid}"));
            pull_room_strict_bounded(
                runtime,
                &ns,
                ws,
                &meta_sid,
                RoomKey::meta(),
                encrypted,
                META_CAPABILITY_SYNC_TIMEOUT_MS,
                "meta_capability_sync_timeout",
            )
            .await?;
            Some(ns)
        } else {
            None
        };
        let mut live_meta_present = false;
        if let Ok(scan) = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await
            && !scan.rows.is_empty()
        {
            live_meta_present = true;
            let live_meta = map_to_flock_rows(&scan.rows);
            // Authoritative non-empty live `:meta` replaces older `:meta` and stale catalog
            // `machine_rows` caches wholesale, including `None` when `machine-{mid}` was removed
            // from `:meta` (`REQ-WRITE-12`).
            resolved_machine_fields = machine_fields_from_rows(&live_meta, mid);
        }

        // 5. Highest authority: live `{ws}:mf:{mid}` (overrides `"protocolCapabilities"` ONLY when
        //    explicitly present, wholesale-replacing `:meta` capabilities if downgraded/cleared).
        //    - If non-empty live `:meta` omitted `machine-{mid}`, skip Step 5 so stale local
        //      `{ws}:mf:{mid}` CANNOT resurrect a deleted machine (`REQ-WRITE-12`).
        //    - When online with a remote AND local `{ws}:mf:{mid}` carries `"protocolCapabilities"`,
        //      strictly pull `{ws}:mf:{mid}` before re-scanning so stale local `:mf:` cannot
        //      override a live `:meta` downgrade (0 extra HTTP calls for standard daemons whose
        //      `:mf:` omits `"protocolCapabilities"`).
        if !(live_meta_present && resolved_machine_fields.is_none())
            && let Some(local_rows) = read_machine_rows(runtime, ws, mid).await
            && let Some(local_fields) = machine_fields_from_rows(&local_rows, mid)
        {
            let effective_fields =
                if online_remote && local_fields.contains_key("protocolCapabilities") {
                    let ns = match meta_ns {
                        Some(ns) => ns,
                        None => runtime.open_namespace(ws).await?,
                    };
                    let mf_sid = SessionId(format!("mf-cap-{mid}"));
                    let mf_room = RoomKey::flock(machine_flock_id(ws, &MachineId(mid.to_string())));
                    pull_room_strict_bounded(
                        runtime,
                        &ns,
                        ws,
                        &mf_sid,
                        mf_room,
                        encrypted,
                        META_CAPABILITY_SYNC_TIMEOUT_MS,
                        "meta_capability_sync_timeout",
                    )
                    .await?;
                    read_machine_rows(runtime, ws, mid)
                        .await
                        .and_then(|rows| machine_fields_from_rows(&rows, mid))
                } else {
                    Some(local_fields)
                };
            if let Some(fields) = effective_fields {
                merge_machine_fields(&mut resolved_machine_fields, fields, true);
            }
        }
    }

    // Re-check live `ReceiveHalted`, E2EE custody, and role/offline policy after any `:meta`/`:mf:`
    // pulls/scans so a concurrent halt or role flip cannot pass on stale pre-pull state.
    if machine_id.is_some() {
        pregate_workspace_write(runtime, ws).await?;
    }
    let final_security_mode = e2ee.workspace_security_mode(ws);
    let final_role = live_role_policy(runtime, ws);

    // Fail closed when target machine metadata is absent or missing `machineId`.
    let empty_fields = BTreeMap::new();
    evaluate_roost_write_admission(
        &final_security_mode,
        None,
        final_role,
        Some(resolved_machine_fields.as_ref().unwrap_or(&empty_fields)),
    )
}

// ---------------------------------------------------------------------------
// 5 Explicit Roost Read APIs (`REQ-CONS-01..08`, Foundation for Stage 2)
// ---------------------------------------------------------------------------

/// Strict pull strategy for Roost and cold session-doc consumers (`REQ-CONS-01..06`).
///
/// Replaces `ReadMode::PullOnce` (`cold_pull_once`), which swallows HTTP 503/403/network errors
/// into empty local SQLite reads and caches `cold_pulled` skipping subsequent remote pulls.
#[derive(Clone, Copy)]
pub(crate) enum RoostReadSync<'a> {
    LocalOnly,
    StrictOnline(&'a LodyClientRuntime),
}

/// Resolves a post-commit local/Roost error to a canonical reason string so `Forbidden`
/// errors are always canonicalized (`e2ee_device_revoked`, `workspace_read_only`, etc.)
/// while non-`Forbidden` errors preserve their message.
pub(crate) async fn resolve_post_commit_error_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    err: &PortError,
) -> String {
    if err.kind == PortErrorKind::Forbidden {
        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await
    } else {
        err.message.clone()
    }
}

/// Returns `Ok(true)` when `ws` has an attached remote while online, `Ok(false)` when offline
/// or standalone local-only, and fails closed with `Unavailable("workspace_remote_degraded")`
/// when online cloud-synced (`remote_streams_configured`) without an attached remote.
pub(crate) fn require_attached_remote_if_cloud_online(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<bool> {
    if runtime.read_only_offline() {
        return Ok(false);
    }
    if runtime.namespace_has_remote(ws) {
        return Ok(true);
    }
    if runtime.remote_streams_configured() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "workspace_remote_degraded",
        ));
    }
    Ok(false)
}

/// Returns `StrictOnline(runtime)` whenever online with an attached remote or online
/// cloud-synced (so `WorkspaceRemoteState::Degraded` fails closed inside
/// `sync_roost_before_index_read`), else `LocalOnly`.
pub(crate) fn roost_read_sync<'a>(
    runtime: &'a LodyClientRuntime,
    ws: &WorkspaceId,
) -> RoostReadSync<'a> {
    if !runtime.read_only_offline()
        && (runtime.namespace_has_remote(ws) || runtime.remote_streams_configured())
    {
        RoostReadSync::StrictOnline(runtime)
    } else {
        RoostReadSync::LocalOnly
    }
}

/// Performs a bounded strict remote pull of `{ws}:sh:{sid}` when `sync_mode` is `StrictOnline`,
/// surfacing HTTP 503/403/timeout/paused/`ReceiveHalted`/`workspace_remote_degraded` failures
/// instead of reading empty local SQLite, while allowing Guests (`ReadAllowedWriteBlocked`).
pub(crate) async fn sync_roost_before_index_read(
    sync_mode: RoostReadSync<'_>,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> Result<(), RoostReadError> {
    match sync_mode {
        RoostReadSync::LocalOnly => Ok(()),
        RoostReadSync::StrictOnline(runtime) => {
            if !require_attached_remote_if_cloud_online(runtime, ws)? {
                return Ok(());
            }
            let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
            pull_room_strict_bounded_raw(
                runtime,
                ns,
                ws,
                sid,
                roost_room,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                "roost_sync_timeout",
            )
            .await
        }
    }
}

/// Reads the root JSON of `:s:<sid>` after a bounded strict pull when online with a remote,
/// failing closed on `WorkspaceRemoteState::Degraded` instead of silently downgrading to local.
pub(crate) async fn read_session_doc_root_strict(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(TxId, Value)> {
    if require_attached_remote_if_cloud_online(runtime, ws)? {
        pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            RoomKey::doc(session_doc_id(sid)),
            false,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "session_doc_sync_timeout",
        )
        .await?;
    }
    let doc = session_doc(ns, sid);
    read_session_doc_root(&doc, ReadMode::LocalOnly).await
}

/// API 1: Reads a visible UI page of `{ws}:sh:{sid}` with full-stream cross-page anti-hijack
/// (`REQ-E2EE-22`), cross-page `state:*` + `permission_response` hydration, and `lody_mc_supp_v1`.
#[allow(clippy::too_many_arguments, dead_code)]
pub(crate) async fn read_roost_ui_window(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    before: Option<String>,
    target_visible: usize,
    read_mode: ReadMode,
    encrypted: bool,
    local_owner_hex: Option<String>,
    seed_superseded: &HashSet<String>,
    seed_business_ids: &HashSet<String>,
) -> Result<RoostVisiblePage, RoostReadError> {
    read_visible_roost_page(
        ns,
        ws,
        sid,
        before,
        target_visible,
        read_mode,
        encrypted,
        local_owner_hex,
        seed_superseded,
        seed_business_ids,
    )
    .await
}

/// Reconstructed Roost edit context returned by [`read_roost_tail_for_edit`] (`REQ-CONS-06`).
#[derive(Debug, Clone, Default)]
pub(crate) struct RoostEditContext {
    /// Chronological projected entries containing the preceding user/assistant turn (if any),
    /// the latest authoritative user turn, and any newer/intervening goal-bearing non-user turn.
    pub entries: Vec<Value>,
    /// Latest reconstructed `"goal"` item across the entire Roost stream (if any).
    pub latest_goal: Option<Value>,
}

/// Helper for `editSession` (`REQ-CONS-06`): performs a full-stream `lody_mc_turn_v1` scan
/// (zero 128-turn cap) locating:
/// 1. The latest authoritative non-suppressed `role == "user"` primary + its immediately
///    preceding authoritative `role ∈ {"user", "assistant"}` primary (with `lody_mc_st_v1` patches).
/// 2. The latest `"goal"` item across the entire stream (tracked via `McTurnIndex::has_goal`,
///    incurring zero extra turn reads for non-goal sessions).
pub(crate) async fn read_roost_tail_for_edit(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    sync_mode: RoostReadSync<'_>,
    encrypted: bool,
    local_owner_hex: Option<String>,
) -> Result<RoostEditContext, RoostReadError> {
    sync_roost_before_index_read(sync_mode, ns, ws, sid).await?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted).await?;
    let suppressed = load_suppressed_turn_ids(&roost).await?;
    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };

    let all_turns = scan_all_turn_entries(&roost).await?;
    if all_turns.is_empty() {
        return Ok(RoostEditContext::default());
    }

    let mut by_tid: HashMap<String, McTurnIndex> = HashMap::with_capacity(all_turns.len());
    let mut goal_primary_tids: BTreeSet<String> = BTreeSet::new();
    let mut candidates_rev: Vec<(String, String, Option<String>)> = Vec::new();

    for (tid, info) in &all_turns {
        if info.kind == McTurnKind::Primary
            && info.has_goal
            && !info.superseded
            && !suppressed.contains(tid)
        {
            goal_primary_tids.insert(tid.clone());
        } else if info.kind == McTurnKind::State
            && info.has_goal
            && !info.superseded
            && !suppressed.contains(tid)
            && let Some(ref p_tid) = info.state_primary_turn_id
        {
            let lower = p_tid.to_ascii_lowercase();
            if !suppressed.contains(&lower) {
                goal_primary_tids.insert(lower);
            }
        }
        by_tid.insert(tid.clone(), info.clone());
    }

    for (tid, info) in all_turns.iter().rev() {
        if info.kind == McTurnKind::Primary
            && !info.superseded
            && !suppressed.contains(tid)
            && let Some(role) = info.role.as_deref()
            && matches!(role, "user" | "assistant")
        {
            candidates_rev.push((tid.clone(), role.to_string(), info.business_id.clone()));
        }
    }

    let mut latest_user: Option<(String, Option<String>)> = None;
    let mut preceding_turn: Option<(String, Option<String>)> = None;
    let empty_loaded = HashMap::new();

    'find_pair: for chunk in candidates_rev.chunks(32) {
        let mut chunk_biz: HashSet<String> = HashSet::new();
        for (_, _, biz_opt) in chunk {
            if let Some(biz) = biz_opt {
                chunk_biz.insert(biz.clone());
            }
        }
        let resolved =
            resolve_authoritative_primary_turn_ids(&roost, &chunk_biz, &empty_loaded, &proj_opts)
                .await?;
        for (tid, role, biz_opt) in chunk {
            if resolved.superseded_turn_ids.contains(tid) {
                continue;
            }
            if let Some(biz) = biz_opt {
                if resolved.eliminated_business_ids.contains(biz) {
                    continue;
                }
                if let Some(auth_tid) = resolved.authoritative.get(biz)
                    && !auth_tid.eq_ignore_ascii_case(tid)
                {
                    continue;
                }
            }
            if latest_user.is_none() {
                if role == "user" {
                    latest_user = Some((tid.clone(), biz_opt.clone()));
                }
            } else {
                preceding_turn = Some((tid.clone(), biz_opt.clone()));
                break 'find_pair;
            }
        }
    }

    let Some((user_tid, user_biz)) = latest_user else {
        return Ok(RoostEditContext::default());
    };

    // Locate the latest `"goal"` item across the entire stream (zero extra reads when no turn
    // in the session carries `has_goal == true`).
    let mut latest_goal_hit: Option<(String, Value, Value)> = None;
    if !goal_primary_tids.is_empty() {
        let mut live_goal_tids: Vec<(String, Option<String>)> = Vec::new();
        let mut goal_biz: HashSet<String> = HashSet::new();
        for p_tid in goal_primary_tids.iter().rev() {
            if let Some(info) = by_tid.get(p_tid)
                && info.kind == McTurnKind::Primary
                && !info.superseded
                && !suppressed.contains(p_tid)
            {
                if let Some(ref biz) = info.business_id {
                    goal_biz.insert(biz.clone());
                }
                live_goal_tids.push((p_tid.clone(), info.business_id.clone()));
            }
        }
        if !live_goal_tids.is_empty() {
            let resolved_goals = resolve_authoritative_primary_turn_ids(
                &roost,
                &goal_biz,
                &empty_loaded,
                &proj_opts,
            )
            .await?;
            for (g_tid, g_biz) in live_goal_tids {
                if resolved_goals.superseded_turn_ids.contains(&g_tid) {
                    continue;
                }
                if let Some(ref biz) = g_biz {
                    if resolved_goals.eliminated_business_ids.contains(biz) {
                        continue;
                    }
                    if let Some(auth_tid) = resolved_goals.authoritative.get(biz)
                        && !auth_tid.eq_ignore_ascii_case(&g_tid)
                    {
                        continue;
                    }
                }
                let st_map =
                    read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&g_tid)).await?;
                let mut fetch_ids = vec![g_tid.clone()];
                if let Some(st_ids) = st_map.get(&g_tid) {
                    for st_id in st_ids {
                        let lower = st_id.to_ascii_lowercase();
                        if !suppressed.contains(&lower) {
                            fetch_ids.push(lower);
                        }
                    }
                }
                let fetched =
                    fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await?;
                let mut ordered: Vec<RawRoostTurn> = fetched.into_values().collect();
                ordered.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                let mut recon_opts = proj_opts.clone();
                if let Some(biz) = g_biz {
                    recon_opts.authoritative_primary_by_business_id =
                        Some(HashMap::from([(biz, g_tid.clone())]));
                }
                let recon = reconstruct_roost_entries_with_options(&ordered, &recon_opts);
                if let Some(entry) = recon.into_iter().next_back()
                    && let Some(goal_item) = entry
                        .get("items")
                        .and_then(Value::as_array)
                        .and_then(|items| {
                            items.iter().rfind(|item| {
                                item.get("type").and_then(Value::as_str) == Some("goal")
                            })
                        })
                        .cloned()
                {
                    latest_goal_hit = Some((g_tid, entry, goal_item));
                    break;
                }
            }
        }
    }

    // Reconstruct `[preceding_turn?, latest_user]` with all their `lody_mc_st_v1` patches.
    let mut target_primaries: Vec<String> = Vec::with_capacity(2);
    let mut auth_map: HashMap<String, String> = HashMap::new();
    let preceding_tid = preceding_turn.as_ref().map(|(tid, _)| tid.clone());
    if let Some((ref p_tid, ref p_biz)) = preceding_turn {
        target_primaries.push(p_tid.clone());
        if let Some(biz) = p_biz {
            auth_map.insert(biz.clone(), p_tid.clone());
        }
    }
    target_primaries.push(user_tid.clone());
    if let Some(ref biz) = user_biz {
        auth_map.insert(biz.clone(), user_tid.clone());
    }

    let state_map = read_state_turn_ids_for_primaries(&roost, &target_primaries).await?;
    let mut fetch_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for tid in &target_primaries {
        if seen.insert(tid.clone()) {
            fetch_ids.push(tid.clone());
        }
    }
    for st_ids in state_map.into_values() {
        for st_id in st_ids {
            let lower = st_id.to_ascii_lowercase();
            if !suppressed.contains(&lower) && seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }
    let fetched = fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await?;
    let mut ordered: Vec<RawRoostTurn> = fetched.into_values().collect();
    ordered.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));

    let recon_opts = RoostProjectionOptions {
        encrypted: proj_opts.encrypted,
        local_owner_hex: proj_opts.local_owner_hex,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: (!auth_map.is_empty()).then_some(auth_map),
    };
    let mut entries = reconstruct_roost_entries_with_options(&ordered, &recon_opts);

    let mut latest_goal: Option<Value> = None;
    if let Some((g_tid, g_entry, goal_item)) = latest_goal_hit {
        latest_goal = Some(goal_item);
        let already_present = g_tid == user_tid || preceding_tid.as_deref() == Some(g_tid.as_str());
        if !already_present {
            if g_tid > user_tid {
                // Newer non-user turn after `latest_user` (e.g. assistant completing an active goal).
                entries.push(g_entry);
            } else if preceding_tid.as_deref().is_some_and(|p| g_tid.as_str() > p)
                && !entries.is_empty()
            {
                // System turn between `preceding_turn` and `latest_user` updating the goal.
                let insert_pos = entries.len().saturating_sub(1);
                entries.insert(insert_pos, g_entry);
            }
        }
    }

    Ok(RoostEditContext {
        entries,
        latest_goal,
    })
}

/// API 2: Finds the newest visible authoritative `role == "user"` projected entry in `{ws}:sh:{sid}`
/// via reverse `lody_mc_turn_v1` index scan + `resolve_authoritative_primary_turn_ids` +
/// `lody_mc_st_v1` hydration (`REQ-CONS-01`, `REQ-CONS-05`, `REQ-CONS-08`).
pub(crate) async fn find_latest_roost_user_turn(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    sync_mode: RoostReadSync<'_>,
    encrypted: bool,
    local_owner_hex: Option<String>,
) -> Result<Option<Value>, RoostReadError> {
    sync_roost_before_index_read(sync_mode, ns, ws, sid).await?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted).await?;
    let suppressed = load_suppressed_turn_ids(&roost).await?;
    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };

    let mut cursor: Option<String> = None;
    loop {
        let (rows, used_limit) = scan_turn_entries(&roost, true, 64, cursor.as_deref()).await?;
        if rows.is_empty() {
            return Ok(None);
        }
        let next_cursor = rows.last().map(|(tid, _)| tid.clone());

        let mut candidates: Vec<(String, Option<String>)> = Vec::new();
        let mut biz_ids: HashSet<String> = HashSet::new();
        for (tid, info) in &rows {
            if info.kind == McTurnKind::Primary
                && info.role.as_deref() == Some("user")
                && !info.superseded
                && !suppressed.contains(tid)
            {
                if let Some(ref biz) = info.business_id {
                    biz_ids.insert(biz.clone());
                }
                candidates.push((tid.clone(), info.business_id.clone()));
            }
        }

        if !candidates.is_empty() {
            let empty_loaded = HashMap::new();
            let resolved =
                resolve_authoritative_primary_turn_ids(&roost, &biz_ids, &empty_loaded, &proj_opts)
                    .await?;

            for (tid, biz_opt) in candidates {
                if resolved.superseded_turn_ids.contains(&tid) {
                    continue;
                }
                if let Some(ref biz) = biz_opt {
                    if resolved.eliminated_business_ids.contains(biz) {
                        continue;
                    }
                    if let Some(auth_tid) = resolved.authoritative.get(biz)
                        && !auth_tid.eq_ignore_ascii_case(&tid)
                    {
                        continue;
                    }
                }
                let state_map =
                    read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&tid)).await?;
                let mut fetch_ids = vec![tid.clone()];
                if let Some(st_ids) = state_map.get(&tid) {
                    for st_id in st_ids {
                        let lower = st_id.to_ascii_lowercase();
                        if !suppressed.contains(&lower) {
                            fetch_ids.push(lower);
                        }
                    }
                }
                let fetched =
                    fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await?;
                let mut ordered: Vec<RawRoostTurn> = fetched.into_values().collect();
                ordered.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                let mut recon_opts = proj_opts.clone();
                if let Some(biz) = biz_opt {
                    recon_opts.authoritative_primary_by_business_id =
                        Some(HashMap::from([(biz, tid.clone())]));
                }
                let entries = reconstruct_roost_entries_with_options(&ordered, &recon_opts);
                if let Some(user_entry) = entries
                    .into_iter()
                    .rev()
                    .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
                {
                    return Ok(Some(user_entry));
                }
            }
        }

        if rows.len() < used_limit || next_cursor == cursor {
            return Ok(None);
        }
        cursor = next_cursor;
    }
}

/// API 3: Finds one specific logical `business_id` across the ENTIRE Roost stream (no depth
/// truncation) and applies all `lody_mc_st_v1` state patches + `lody_mc_perm_v1` permission
/// overlays so patch-written fields like `finished`/`acpTurnId` are always visible (`REQ-CONS-04`).
pub(crate) async fn find_roost_turn_by_id(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    business_id: &str,
    sync_mode: RoostReadSync<'_>,
    encrypted: bool,
    local_owner_hex: Option<String>,
) -> Result<Option<ProjectedRoostEntry>, RoostReadError> {
    let target = business_id.trim();
    if target.is_empty() {
        return Ok(None);
    }
    sync_roost_before_index_read(sync_mode, ns, ws, sid).await?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted).await?;
    let suppressed = load_suppressed_turn_ids(&roost).await?;
    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };

    let biz_set = HashSet::from([target.to_string()]);
    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &biz_set, &empty_loaded, &proj_opts).await?;
    let Some(primary_tid) = resolved.authoritative.get(target).cloned() else {
        return Ok(None);
    };

    let state_map =
        read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&primary_tid)).await?;
    let perm_map = read_perm_turn_ids_for_assistants(&roost, &[target.to_string()]).await?;

    let mut fetch_ids = vec![primary_tid.clone()];
    let mut seen = HashSet::from([primary_tid.clone()]);
    if let Some(st_ids) = state_map.get(&primary_tid) {
        for st_id in st_ids {
            let lower = st_id.to_ascii_lowercase();
            if !suppressed.contains(&lower) && seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }
    if let Some(pm_ids) = perm_map.get(target) {
        for pm_id in pm_ids {
            let lower = pm_id.to_ascii_lowercase();
            if !suppressed.contains(&lower) && seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }

    let fetched = fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await?;
    let mut ordered: Vec<RawRoostTurn> = fetched.into_values().collect();
    ordered.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));

    let recon_opts = RoostProjectionOptions {
        encrypted: proj_opts.encrypted,
        local_owner_hex: proj_opts.local_owner_hex,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: Some(resolved.authoritative),
    };
    let (entries, _) = reconstruct_roost_entries_detailed_with_options(&ordered, &recon_opts);
    Ok(entries.into_iter().find(|e| {
        e.business_id.as_deref() == Some(target)
            || e.entry.get("id").and_then(Value::as_str) == Some(target)
    }))
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct BillableCountCacheKey {
    session_id: String,
    encrypted: bool,
    local_owner_hex: Option<String>,
    index_generation: u64,
    event_cursor: u64,
    suppressed_digest: [u8; 32],
}

const MAX_BILLABLE_COUNT_CACHE_ENTRIES_PER_WS: usize = 256;

/// Runtime-scoped, per-workspace billable-turn count cache cleared on `evict_workspace`,
/// `detach_workspace`, and `stop()`, keyed by persistent `McIndexMeta::generation` so room
/// resets and `drop_namespace` + re-pair can never return stale counts (`REQ-CONS-02`, `REQ-SYNC-07`).
#[derive(Default)]
pub(crate) struct RoostBillableCountCache {
    by_workspace: Mutex<BTreeMap<WorkspaceId, BTreeMap<BillableCountCacheKey, usize>>>,
}

impl RoostBillableCountCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn get(&self, ws: &WorkspaceId, key: &BillableCountCacheKey) -> Option<usize> {
        self.by_workspace
            .lock()
            .get(ws)
            .and_then(|entries| entries.get(key).copied())
    }

    pub(crate) fn insert(&self, ws: &WorkspaceId, key: BillableCountCacheKey, count: usize) {
        let mut map = self.by_workspace.lock();
        let entries = map.entry(ws.clone()).or_default();
        if entries.len() >= MAX_BILLABLE_COUNT_CACHE_ENTRIES_PER_WS {
            entries.clear();
        }
        entries.insert(key, count);
    }

    pub(crate) fn evict_workspace(&self, ws: &WorkspaceId) {
        drop(self.by_workspace.lock().remove(ws));
    }

    pub(crate) fn clear_all(&self) {
        self.by_workspace.lock().clear();
    }

    #[cfg(test)]
    pub(crate) fn workspace_entry_count(&self, ws: &WorkspaceId) -> usize {
        self.by_workspace.lock().get(ws).map_or(0, BTreeMap::len)
    }
}

fn digest_suppressed_set(suppressed: &HashSet<String>) -> [u8; 32] {
    let mut sorted: Vec<&str> = suppressed.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    let mut hasher = Sha256::new();
    for item in sorted {
        hasher.update(item.as_bytes());
        hasher.update([0u8]);
    }
    hasher.finalize().into()
}

/// API 4: Counts ALL visible authoritative `role == "user"` primaries across the full Roost stream
/// excluding `supersession`, `suppressed`, `__proto__`, `abandoned`, and unverified sealed turns,
/// cached in the runtime-owned per-workspace [`RoostBillableCountCache`] keyed by
/// `(sid, encrypted, local_owner_hex, index_generation, event_cursor, suppressed_digest)`
/// (`REQ-CONS-02`, `REQ-SYNC-07`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn count_roost_billable_user_turns(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    sync_mode: RoostReadSync<'_>,
    encrypted: bool,
    local_owner_hex: Option<String>,
    cache: Option<&RoostBillableCountCache>,
) -> Result<usize, RoostReadError> {
    sync_roost_before_index_read(sync_mode, ns, ws, sid).await?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let meta = ensure_client_roost_index_caught_up(&roost, encrypted).await?;
    let suppressed = load_suppressed_turn_ids(&roost).await?;
    let local_owner_lower = local_owner_hex.as_deref().map(str::to_ascii_lowercase);
    let cache_key = BillableCountCacheKey {
        session_id: sid.0.clone(),
        encrypted,
        local_owner_hex: local_owner_lower.clone(),
        index_generation: meta.generation,
        event_cursor: meta.event_cursor,
        suppressed_digest: digest_suppressed_set(&suppressed),
    };
    if let Some(cached) = cache.and_then(|c| c.get(ws, &cache_key)) {
        return Ok(cached);
    }

    let all_turns = scan_all_turn_entries(&roost).await?;
    let mut by_turn_id: HashMap<String, McTurnIndex> = HashMap::with_capacity(all_turns.len());
    let mut user_biz_ids: HashSet<String> = HashSet::new();
    let mut anonymous_user_count = 0usize;

    for (tid, info) in all_turns {
        if info.kind == McTurnKind::Primary && !info.superseded && !suppressed.contains(&tid) {
            match &info.business_id {
                Some(biz) => {
                    if info.role.as_deref() == Some("user") {
                        user_biz_ids.insert(biz.clone());
                    }
                }
                None => {
                    if info.role.as_deref() == Some("user") && !info.abandoned {
                        anonymous_user_count = anonymous_user_count.saturating_add(1);
                    }
                }
            }
        }
        by_turn_id.insert(tid, info);
    }

    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &user_biz_ids, &empty_loaded, &proj_opts)
            .await?;

    let mut total = anonymous_user_count;
    for winner_tid in resolved.authoritative.values() {
        if let Some(info) = by_turn_id.get(winner_tid)
            && info.kind == McTurnKind::Primary
            && !info.superseded
            && info.role.as_deref() == Some("user")
            && !info.abandoned
        {
            total = total.saturating_add(1);
        }
    }

    if let Some(c) = cache {
        c.insert(ws, cache_key, total);
    }
    Ok(total)
}

/// API 5: Reads and reconstructs the ENTIRE Roost history in chronological order without mutating
/// or inflating the session's 40-turn UI window (`REQ-CONS-03`).
pub(crate) async fn read_full_roost_history(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    sync_mode: RoostReadSync<'_>,
    encrypted: bool,
    local_owner_hex: Option<String>,
) -> Result<Vec<Value>, RoostReadError> {
    sync_roost_before_index_read(sync_mode, ns, ws, sid).await?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted).await?;
    let suppressed = load_suppressed_turn_ids(&roost).await?;
    let proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };

    let all_turns = scan_all_turn_entries(&roost).await?;
    let mut biz_ids: HashSet<String> = HashSet::new();
    let mut anonymous_primaries: Vec<String> = Vec::new();
    let mut assistant_biz_ids: Vec<String> = Vec::new();

    for (tid, info) in &all_turns {
        if info.kind == McTurnKind::Primary && !info.superseded && !suppressed.contains(tid) {
            match &info.business_id {
                Some(biz) => {
                    biz_ids.insert(biz.clone());
                    if info.role.as_deref() == Some("assistant") {
                        assistant_biz_ids.push(biz.clone());
                    }
                }
                None => anonymous_primaries.push(tid.clone()),
            }
        }
    }

    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &biz_ids, &empty_loaded, &proj_opts).await?;

    let mut primary_tids: Vec<String> = resolved.authoritative.values().cloned().collect();
    primary_tids.extend(anonymous_primaries);
    primary_tids.sort();
    primary_tids.dedup();

    if primary_tids.is_empty() {
        return Ok(Vec::new());
    }

    let state_map = read_state_turn_ids_for_primaries(&roost, &primary_tids).await?;
    let perm_map = read_perm_turn_ids_for_assistants(&roost, &assistant_biz_ids).await?;

    let mut fetch_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for tid in &primary_tids {
        if seen.insert(tid.clone()) {
            fetch_ids.push(tid.clone());
        }
    }
    for state_ids in state_map.into_values() {
        for st_id in state_ids {
            let lower = st_id.to_ascii_lowercase();
            if !suppressed.contains(&lower) && seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }
    for perm_ids in perm_map.into_values() {
        for pm_id in perm_ids {
            let lower = pm_id.to_ascii_lowercase();
            if !suppressed.contains(&lower) && seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }

    let fetched = fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await?;
    let mut ordered: Vec<RawRoostTurn> = fetched.into_values().collect();
    ordered.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));

    let recon_opts = RoostProjectionOptions {
        encrypted: proj_opts.encrypted,
        local_owner_hex: proj_opts.local_owner_hex,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: Some(resolved.authoritative),
    };
    Ok(reconstruct_roost_entries_with_options(
        &ordered,
        &recon_opts,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn machine_row(machine_id: &str, field: &str, value: Value) -> FlockRow {
        FlockRow {
            key: vec![
                json!("m"),
                json!(format!("machine-{machine_id}")),
                json!(field),
            ],
            value: Some(value),
        }
    }

    #[test]
    fn resolve_new_session_history_backend_covers_all_capability_combinations() {
        let rows_v4 = vec![machine_row(
            "m-v4",
            "protocolCapabilities",
            json!({ "sessionHistory": 4 }),
        )];
        let rows_v5_plain = vec![machine_row(
            "m-v5",
            "protocolCapabilities",
            json!({ "sessionHistory": 5 }),
        )];
        let rows_v5_e2ee = vec![machine_row(
            "m-e2ee",
            "protocolCapabilities",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )];
        let rows_legacy_no_caps = vec![machine_row("m-old", "name", json!("Old Mac"))];

        // prefer_roost == false always yields loro
        assert_eq!(
            resolve_new_session_history_backend(&rows_v5_e2ee, "m-e2ee", false, false),
            "loro"
        );
        assert_eq!(
            resolve_new_session_history_backend(&rows_v5_e2ee, "m-e2ee", false, true),
            "loro"
        );

        // Unknown machine fails closed to loro
        assert_eq!(
            resolve_new_session_history_backend(&[], "m-missing", true, false),
            "loro"
        );
        assert_eq!(machine_supports_session_history_v5(&[], "m-missing"), None);
        assert_eq!(machine_supports_e2ee_roost_streams(&[], "m-missing"), None);

        // Pre-v5 or missing protocolCapabilities -> Some(false) and fallback to loro
        assert_eq!(
            machine_supports_session_history_v5(&rows_v4, "m-v4"),
            Some(false)
        );
        assert_eq!(
            resolve_new_session_history_backend(&rows_v4, "m-v4", true, false),
            "loro"
        );
        assert_eq!(
            machine_supports_session_history_v5(&rows_legacy_no_caps, "m-old"),
            Some(false)
        );
        assert_eq!(
            machine_supports_e2ee_roost_streams(&rows_legacy_no_caps, "m-old"),
            Some(false)
        );

        // Plaintext v5 without e2eeRoostStreams -> roost in plaintext, loro in encrypted
        assert_eq!(
            machine_supports_session_history_v5(&rows_v5_plain, "m-v5"),
            Some(true)
        );
        assert_eq!(
            machine_supports_e2ee_roost_streams(&rows_v5_plain, "m-v5"),
            Some(false)
        );
        assert_eq!(
            resolve_new_session_history_backend(&rows_v5_plain, "m-v5", true, false),
            "roost"
        );
        assert_eq!(
            resolve_new_session_history_backend(&rows_v5_plain, "m-v5", true, true),
            "loro"
        );

        // v5 + e2eeRoostStreams: 1 -> roost in both plaintext and encrypted
        assert_eq!(
            machine_supports_e2ee_roost_streams(&rows_v5_e2ee, "m-e2ee"),
            Some(true)
        );
        assert_eq!(
            resolve_new_session_history_backend(&rows_v5_e2ee, "m-e2ee", true, false),
            "roost"
        );
        assert_eq!(
            resolve_new_session_history_backend(&rows_v5_e2ee, "m-e2ee", true, true),
            "roost"
        );

        // Machine-scoped direct flock rows (`["protocolCapabilities", cap]`) are also supported.
        let direct_flock_rows = vec![
            FlockRow {
                key: vec![json!("protocolCapabilities"), json!("sessionHistory")],
                value: Some(json!(5)),
            },
            FlockRow {
                key: vec![json!("protocolCapabilities"), json!("e2eeRoostStreams")],
                value: Some(json!(1)),
            },
        ];
        assert_eq!(
            resolve_new_session_history_backend(&direct_flock_rows, "m-direct", true, true),
            "roost"
        );
    }

    #[test]
    fn evaluate_roost_write_admission_enforces_exact_error_precedence() {
        let ws = WorkspaceId("ws-enc".to_string());
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        };
        let old_machine = BTreeMap::from([(
            "protocolCapabilities".to_string(),
            json!({ "sessionHistory": 5 }),
        )]);
        let capable_machine = BTreeMap::from([(
            "protocolCapabilities".to_string(),
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )]);

        // 1. upgrade_required MUST win over ReadOnlyRole and roost_input_unsupported
        let err = evaluate_roost_write_admission(
            &enc_mode,
            Some(&E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "protocol v99".to_string(),
            }),
            WorkspaceRolePolicy::ReadOnlyRole,
            Some(&old_machine),
        )
        .expect_err("upgrade_required must fail");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "e2ee_upgrade_required");

        // 2. revoked/wiped MUST win over ReadOnlyRole
        let err = evaluate_roost_write_admission(
            &enc_mode,
            Some(&E2eeStateV2::Wiped {
                workspace_id: ws.clone(),
                wiped_reason: "revoked".to_string(),
            }),
            WorkspaceRolePolicy::ReadOnlyRole,
            Some(&old_machine),
        )
        .expect_err("wiped must fail");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "e2ee_device_revoked");

        // 3. Hard custody states (locked / awaiting_keys / plaintext-downgrade) MUST win over ReadOnlyRole.
        for state in [
            E2eeStateV2::Locked {
                workspace_id: ws.clone(),
                genesis_hash: None,
            },
            E2eeStateV2::AwaitingKeys {
                workspace_id: ws.clone(),
                epoch: Some(2),
            },
            E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            },
        ] {
            let err = evaluate_roost_write_admission(
                &enc_mode,
                Some(&state),
                WorkspaceRolePolicy::ReadOnlyRole,
                Some(&old_machine),
            )
            .expect_err("hard custody E2EE state must fail before ReadOnlyRole");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "e2ee_workspace_locked");
        }

        // 3b. Unlocked encrypted guests report `SealingHeld` / `can_seal_writes: false` because
        // `Role::Guest` has `may_seal = false`. For `ReadOnlyRole` they MUST return
        // `workspace_read_only`, while for `ReadWrite` writers they MUST fail closed as
        // `e2ee_workspace_locked`.
        for state in [
            E2eeStateV2::SealingHeld {
                workspace_id: ws.clone(),
                epoch: Some(1),
            },
            E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: "a".repeat(64),
                epoch: Some(1),
                can_seal_writes: false,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            },
        ] {
            let guest_err = evaluate_roost_write_admission(
                &enc_mode,
                Some(&state),
                WorkspaceRolePolicy::ReadOnlyRole,
                Some(&old_machine),
            )
            .expect_err("unlocked encrypted guest must report workspace_read_only");
            assert_eq!(guest_err.kind, PortErrorKind::Forbidden);
            assert_eq!(guest_err.message, "workspace_read_only");

            let writer_err = evaluate_roost_write_admission(
                &enc_mode,
                Some(&state),
                WorkspaceRolePolicy::ReadWrite,
                Some(&capable_machine),
            )
            .expect_err("ReadWrite writer with sealing held must fail closed");
            assert_eq!(writer_err.kind, PortErrorKind::Forbidden);
            assert_eq!(writer_err.message, "e2ee_workspace_locked");
        }

        let unlocked = E2eeStateV2::Unlocked {
            workspace_id: ws,
            genesis_hash: "a".repeat(64),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![0, 1],
            write_grace_deadline_ms: None,
        };

        // 4. ReadOnlyRole wins over roost_input_unsupported
        let err = evaluate_roost_write_admission(
            &enc_mode,
            Some(&unlocked),
            WorkspaceRolePolicy::ReadOnlyRole,
            Some(&old_machine),
        )
        .expect_err("read-only must fail");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "workspace_read_only");

        // 5. Missing e2eeRoostStreams on encrypted workspace -> roost_input_unsupported
        let err = evaluate_roost_write_admission(
            &enc_mode,
            Some(&unlocked),
            WorkspaceRolePolicy::ReadWrite,
            Some(&old_machine),
        )
        .expect_err("missing e2eeRoostStreams must fail");
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(err.message, "roost_input_unsupported");

        // 6. Unlocked + ReadWrite + capable machine -> Ok(())
        evaluate_roost_write_admission(
            &enc_mode,
            Some(&unlocked),
            WorkspaceRolePolicy::ReadWrite,
            Some(&capable_machine),
        )
        .expect("capable encrypted Roost write must succeed");

        // 7. Plaintext workspace with sessionHistory >= 5 succeeds without e2eeRoostStreams
        evaluate_roost_write_admission(
            &WorkspaceSecurityMode::Plaintext,
            None,
            WorkspaceRolePolicy::ReadWrite,
            Some(&old_machine),
        )
        .expect("plaintext v5 Roost write must succeed");

        // 8. Unknown security mode fails closed
        let err = evaluate_roost_write_admission(
            &WorkspaceSecurityMode::Unknown,
            None,
            WorkspaceRolePolicy::ReadWrite,
            Some(&capable_machine),
        )
        .expect_err("unknown security mode must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "e2ee_workspace_locked");
    }

    #[test]
    fn is_roost_session_detects_history_backend_roost() {
        let mut fields = BTreeMap::new();
        assert!(!is_roost_session(&fields));
        fields.insert("historyBackend".to_string(), json!("loro"));
        assert!(!is_roost_session(&fields));
        fields.insert("historyBackend".to_string(), json!("roost"));
        assert!(is_roost_session(&fields));
    }

    #[test]
    fn merge_machine_fields_combines_meta_and_machine_flock_capabilities() {
        let mut combined: Option<BTreeMap<String, Value>> = None;
        let meta_part = BTreeMap::from([
            ("name".to_string(), json!("Studio")),
            (
                "protocolCapabilities".to_string(),
                json!({ "sessionHistory": 5 }),
            ),
        ]);
        let flock_part = BTreeMap::from([(
            "protocolCapabilities".to_string(),
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )]);
        merge_machine_fields(&mut combined, meta_part, false);
        merge_machine_fields(&mut combined, flock_part, true);
        let merged = combined.expect("merged fields");
        assert!(capability_supported_in_fields(
            &merged,
            "sessionHistory",
            SESSION_HISTORY_ROOST_MIN_PROTOCOL_VERSION
        ));
        assert!(capability_supported_in_fields(
            &merged,
            "e2eeRoostStreams",
            E2EE_ROOST_STREAMS_MIN_PROTOCOL_VERSION
        ));
        assert_eq!(
            classify_e2ee_error_reason(&PortError::new(
                PortErrorKind::Forbidden,
                "upgrade_required: v99"
            )),
            "e2ee_upgrade_required"
        );
        assert_eq!(
            classify_e2ee_error_reason(&PortError::new(
                PortErrorKind::Forbidden,
                "pending_wipe: revoked"
            )),
            "e2ee_device_revoked"
        );
        assert_eq!(
            classify_e2ee_error_reason(&PortError::new(PortErrorKind::Forbidden, "locked")),
            "e2ee_workspace_locked"
        );
    }

    #[tokio::test]
    async fn assert_roost_write_allowed_enforces_runtime_e2ee_role_and_capability_gates() {
        use std::sync::Arc;

        use async_trait::async_trait;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend,
            ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::duplex;

        use crate::e2ee::PlaintextStubE2eeEngine;
        use crate::host_bridge::ClientHostBridge;
        use crate::port::{ClientStartConfig, LodyClientPort};

        struct TestBackend(ServerProfile);

        #[async_trait]
        impl AuthAndAccessPort for TestBackend {
            async fn verify_machine_access(
                &self,
                _check: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn verify_delegated_machine_access(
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
                Ok(Some(UserId("u-test".to_string())))
            }
        }

        #[async_trait]
        impl StreamsTokenPort for TestBackend {
            async fn mint_streams_sync_token(
                &self,
                _workspace_id: &WorkspaceId,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
            async fn mint_streams_sync_token_with_host_auth(
                &self,
                _workspace_id: &WorkspaceId,
                _host_auth_token: &str,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
        }

        impl LodyControlBackend for TestBackend {
            fn profile(&self) -> &ServerProfile {
                &self.0
            }
            fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
                self
            }
            fn streams_tokens(&self) -> &dyn StreamsTokenPort {
                self
            }
        }

        struct TestBridge;

        #[async_trait]
        impl ClientHostBridge for TestBridge {
            async fn current_auth_token(
                &self,
                _server_id: &ServerId,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-roost-access".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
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

        let (client_io, server_io) = duplex(8 * 1024);
        // Close server half so fallback `read_machine_rows` fails fast instead of hanging.
        drop(server_io);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        let runtime = LodyClientRuntime::new(
            repo_client,
            Arc::new(TestBackend(profile.clone())),
            Arc::new(TestBridge),
            Arc::clone(&e2ee) as Arc<dyn crate::e2ee::ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_000)),
        );

        let dir = std::env::temp_dir().join(format!(
            "lody-roost-access-gate-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        runtime
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start online runtime");

        let ws = WorkspaceId("ws-access".to_string());
        let meta_fields = BTreeMap::from([
            ("historyBackend".to_string(), json!("roost")),
            ("machineId".to_string(), json!("m-1")),
        ]);
        let v5_rows = vec![machine_row(
            "m-1",
            "protocolCapabilities",
            json!({ "sessionHistory": 5 }),
        )];
        let v4_rows = vec![machine_row(
            "m-1",
            "protocolCapabilities",
            json!({ "sessionHistory": 4 }),
        )];

        // 1. Unpinned security mode -> fail closed with e2ee_workspace_locked
        let err = assert_roost_write_allowed(&runtime, &ws, &meta_fields, Some(&v5_rows))
            .await
            .expect_err("unpinned mode must fail closed");
        assert_eq!(err.message, "e2ee_workspace_locked");

        // 2. Pin plaintext + ReadOnlyRole -> workspace_read_only
        e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
            .expect("seed plaintext pin");
        runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
        let err = assert_roost_write_allowed(&runtime, &ws, &meta_fields, Some(&v5_rows))
            .await
            .expect_err("read-only role must fail");
        assert_eq!(err.message, "workspace_read_only");

        // 3. ReadWrite + pre-v5 machine -> roost_input_unsupported
        runtime.set_role_policy(WorkspaceRolePolicy::ReadWrite);
        let err = assert_roost_write_allowed(&runtime, &ws, &meta_fields, Some(&v4_rows))
            .await
            .expect_err("pre-v5 machine must fail");
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(err.message, "roost_input_unsupported");

        // 4. ReadWrite + v5 plaintext machine -> allowed
        assert_roost_write_allowed(&runtime, &ws, &meta_fields, Some(&v5_rows))
            .await
            .expect("v5 plaintext machine should be allowed");

        // 5. read_only_offline mode -> workspace_read_only even before pre-v5 roost_input_unsupported
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: true,
            })
            .await
            .expect("restart runtime in read_only_offline mode");
        let err = assert_roost_write_allowed(&runtime, &ws, &meta_fields, Some(&v4_rows))
            .await
            .expect_err("read_only_offline must fail before capability check");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "workspace_read_only");

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn resolve_e2ee_custody_state_fails_closed_on_unknown_errors_and_revocation() {
        struct MockCustodyEngine {
            mode: WorkspaceSecurityMode,
            state_res: Mutex<Option<PortResult<Option<E2eeStateV2>>>>,
            inbound_res: Mutex<Option<PortResult<Vec<u8>>>>,
        }

        #[async_trait::async_trait]
        impl ClientE2eeEngine for MockCustodyEngine {
            fn pinned_mode(&self, _ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
                match self.mode {
                    WorkspaceSecurityMode::Unknown => None,
                    ref other => Some(other.clone()),
                }
            }
            fn verify_and_pin_mode(
                &self,
                _ws: &WorkspaceId,
                _mode: &WorkspaceSecurityMode,
            ) -> PortResult<()> {
                Ok(())
            }
            fn workspace_security_mode(&self, _ws: &WorkspaceId) -> WorkspaceSecurityMode {
                self.mode.clone()
            }
            async fn open_inbound_bytes(
                &self,
                _ws: &WorkspaceId,
                bytes: &[u8],
            ) -> PortResult<Vec<u8>> {
                self.inbound_res
                    .lock()
                    .clone()
                    .unwrap_or_else(|| Ok(bytes.to_vec()))
            }
            async fn seal_outbound_bytes(
                &self,
                _ws: &WorkspaceId,
                bytes: &[u8],
            ) -> PortResult<Vec<u8>> {
                Ok(bytes.to_vec())
            }
            async fn state_v2(&self, _ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
                self.state_res.lock().clone().unwrap_or(Ok(None))
            }
        }

        let ws = WorkspaceId("ws-custody".to_string());
        let g = "a".repeat(64);

        // 1. Unknown ALWAYS fails closed, even on PlaintextStubE2eeEngine.
        let stub = crate::e2ee::PlaintextStubE2eeEngine::new();
        assert!(matches!(
            resolve_e2ee_custody_state(&stub, &ws).await,
            CustodyVerdict::Terminal { ref reason, purge_cache: true, .. }
            if reason == "e2ee_workspace_locked"
        ));

        // 2. CorruptCustody / StoreError Err -> Terminal locked (never degrades to healthy).
        let corrupt = MockCustodyEngine {
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Mutex::new(Some(Err(PortError::new(
                PortErrorKind::Internal,
                "corrupt_custody_store",
            )))),
            inbound_res: Mutex::new(None),
        };
        assert!(matches!(
            resolve_e2ee_custody_state(&corrupt, &ws).await,
            CustodyVerdict::Terminal { ref reason, purge_cache: true, .. }
            if reason == "e2ee_workspace_locked"
        ));

        // 3. PendingWipe -> Terminal e2ee_device_revoked with HTTP 403 & purge_cache=true.
        let pending_wipe = MockCustodyEngine {
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Mutex::new(Some(Ok(Some(E2eeStateV2::PendingWipe {
                workspace_id: ws.clone(),
                wiped_reason: "revoked_by_admin".to_string(),
            })))),
            inbound_res: Mutex::new(None),
        };
        assert!(matches!(
            resolve_e2ee_custody_state(&pending_wipe, &ws).await,
            CustodyVerdict::Terminal { ref reason, ref sync_state, purge_cache: true }
            if reason == "e2ee_device_revoked" && sync_state.http_status == Some(403)
        ));

        // 4. UpgradeRequired -> Terminal e2ee_upgrade_required with purge_cache=false.
        let upgrade = MockCustodyEngine {
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Mutex::new(Some(Ok(Some(E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "format_v99".to_string(),
            })))),
            inbound_res: Mutex::new(None),
        };
        assert!(matches!(
            resolve_e2ee_custody_state(&upgrade, &ws).await,
            CustodyVerdict::Terminal { ref reason, ref sync_state, purge_cache: false }
            if reason == "e2ee_upgrade_required" && sync_state.http_status.is_none()
        ));

        // 5. Ok(None) probes open_inbound_bytes and maps normalized E2EE_REASON_* prefixes.
        let probe_upgrade = MockCustodyEngine {
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Mutex::new(Some(Ok(None))),
            inbound_res: Mutex::new(Some(Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{E2EE_REASON_UPGRADE_REQUIRED}: schema_v9"),
            )))),
        };
        assert!(matches!(
            resolve_e2ee_custody_state(&probe_upgrade, &ws).await,
            CustodyVerdict::Terminal { ref reason, purge_cache: false, .. }
            if reason == "e2ee_upgrade_required"
        ));

        // 6. classify_e2ee_error_reason maps normalized canonical reasons without message matching.
        assert_eq!(
            classify_e2ee_error_reason(&PortError::new(
                PortErrorKind::Forbidden,
                format!("{E2EE_REASON_REVOKED}: device_removed"),
            )),
            "e2ee_device_revoked"
        );
        assert_eq!(
            classify_e2ee_error_reason(&PortError::new(
                PortErrorKind::Forbidden,
                format!("{E2EE_REASON_PENDING_WIPE}: wipe_pending"),
            )),
            "e2ee_device_revoked"
        );
    }

    #[test]
    fn merge_machine_fields_is_non_monotonic_while_preserving_meta_when_mf_omits_caps() {
        // Real daemons write protocolCapabilities ONLY to :meta; {ws}:mf:{mid} holds agentConfig/etc.
        let meta_fields = BTreeMap::from([(
            "protocolCapabilities".to_string(),
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )]);
        let mf_without_caps = BTreeMap::from([("agentConfig".to_string(), json!({ "ok": true }))]);

        // 1. Empty/non-capability :mf: MUST preserve :meta's protocolCapabilities.
        let mut merged = Some(meta_fields.clone());
        merge_machine_fields(&mut merged, mf_without_caps, true);
        assert!(
            fields_satisfy_roost_requirements(merged.as_ref(), true),
            ":mf: omitting protocolCapabilities must NOT wipe :meta capabilities"
        );

        // 2. Higher source explicitly reporting downgraded protocolCapabilities wholesale-replaces
        // (NO monotonic max and NO key union keeping old e2eeRoostStreams).
        let downgraded_caps = BTreeMap::from([(
            "protocolCapabilities".to_string(),
            json!({ "sessionHistory": 4 }),
        )]);
        merge_machine_fields(&mut merged, downgraded_caps, true);
        assert!(
            !fields_satisfy_roost_requirements(merged.as_ref(), false),
            "downgraded sessionHistory=4 must replace stale sessionHistory=5"
        );
        assert!(
            !fields_satisfy_roost_requirements(merged.as_ref(), true),
            "omitted e2eeRoostStreams in explicit protocolCapabilities must NOT union-retain old key"
        );

        // 3. Explicit empty protocolCapabilities {} or null wholesale-replaces and blocks Roost.
        let mut merged_empty = Some(meta_fields);
        merge_machine_fields(
            &mut merged_empty,
            BTreeMap::from([("protocolCapabilities".to_string(), json!({}))]),
            true,
        );
        assert!(!fields_satisfy_roost_requirements(
            merged_empty.as_ref(),
            false
        ));

        // 4. resolve_new_session_history_backend_from_sources respects downgrade in machine_rows.
        let meta_rows = vec![machine_row(
            "m-1",
            "protocolCapabilities",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )];
        let machine_rows_downgraded = vec![FlockRow {
            key: vec![json!("protocolCapabilities")],
            value: Some(json!({ "sessionHistory": 4 })),
        }];
        let machine_rows_no_caps = vec![FlockRow {
            key: vec![json!("agentConfig"), json!("c1")],
            value: Some(json!({ "name": "codex" })),
        }];
        assert_eq!(
            resolve_new_session_history_backend_from_sources(
                Some(&machine_rows_no_caps),
                &meta_rows,
                "m-1",
                true,
                true,
            ),
            "roost"
        );
        assert_eq!(
            resolve_new_session_history_backend_from_sources(
                Some(&machine_rows_downgraded),
                &meta_rows,
                "m-1",
                true,
                true,
            ),
            "loro"
        );

        // 5. Explicit `Value::Null` on `["protocolCapabilities"]` in `:mf:` wholesale-replaces
        // `:meta`'s stale capabilities and blocks Roost (`REQ-WRITE-12`).
        let machine_rows_null_caps = vec![FlockRow {
            key: vec![json!("protocolCapabilities")],
            value: Some(Value::Null),
        }];
        let mf_null = machine_fields_from_rows(&machine_rows_null_caps, "m-1")
            .expect("explicit null protocolCapabilities must be recognized");
        assert_eq!(mf_null.get("protocolCapabilities"), Some(&Value::Null));
        assert_eq!(
            resolve_new_session_history_backend_from_sources(
                Some(&machine_rows_null_caps),
                &meta_rows,
                "m-1",
                true,
                true,
            ),
            "loro"
        );

        // 6. Non-empty `:meta` omitting `machine-{mid}` MUST NOT be resurrected by stale `:mf:`.
        let other_machine_meta = vec![machine_row(
            "m-other",
            "protocolCapabilities",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )];
        let stale_mf_v5 = vec![FlockRow {
            key: vec![json!("protocolCapabilities")],
            value: Some(json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
        }];
        assert_eq!(
            resolve_new_session_history_backend_from_sources(
                Some(&stale_mf_v5),
                &other_machine_meta,
                "m-deleted",
                true,
                true,
            ),
            "loro"
        );

        // 7. Production soft-delete (`["e", "machine-{mid}"] = false`) with surviving
        //    `["m", "machine-{mid}", "protocolCapabilities"]` fails closed (`None`) and cannot be
        //    resurrected by stale `:mf:`, while omitting `["e", ...]` preserves test compatibility.
        let soft_deleted_meta = vec![
            FlockRow {
                key: vec![json!("e"), json!("machine-m-tomb")],
                value: Some(Value::Bool(false)),
            },
            machine_row(
                "m-tomb",
                "protocolCapabilities",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            ),
        ];
        assert!(is_doc_soft_deleted(&soft_deleted_meta, "machine-m-tomb"));
        assert!(machine_fields_from_rows(&soft_deleted_meta, "m-tomb").is_none());
        assert_eq!(
            resolve_new_session_history_backend_from_sources(
                Some(&stale_mf_v5),
                &soft_deleted_meta,
                "m-tomb",
                true,
                true,
            ),
            "loro"
        );
    }

    #[test]
    fn roost_billable_count_cache_is_workspace_scoped_and_evicted() {
        let cache = RoostBillableCountCache::new();
        let ws_a = WorkspaceId("ws-a".to_string());
        let ws_b = WorkspaceId("ws-b".to_string());
        let key_a = BillableCountCacheKey {
            session_id: "s-1".to_string(),
            encrypted: false,
            local_owner_hex: None,
            index_generation: 101,
            event_cursor: 30,
            suppressed_digest: [0u8; 32],
        };
        let key_a_reset = BillableCountCacheKey {
            index_generation: 202,
            ..key_a.clone()
        };

        cache.insert(&ws_a, key_a.clone(), 15);
        cache.insert(&ws_b, key_a.clone(), 29);
        assert_eq!(cache.get(&ws_a, &key_a), Some(15));
        assert_eq!(cache.get(&ws_a, &key_a_reset), None);
        assert_eq!(cache.workspace_entry_count(&ws_a), 1);
        assert_eq!(cache.workspace_entry_count(&ws_b), 1);

        cache.evict_workspace(&ws_a);
        assert_eq!(cache.workspace_entry_count(&ws_a), 0);
        assert_eq!(cache.get(&ws_a, &key_a), None);
        assert_eq!(cache.get(&ws_b, &key_a), Some(29));

        cache.clear_all();
        assert_eq!(cache.workspace_entry_count(&ws_b), 0);
    }

    #[test]
    fn canonicalize_forbidden_code_never_leaks_raw_protocol_strings() {
        assert_eq!(
            canonicalize_forbidden_code(
                "durable streams rejected the write: status 403 Forbidden",
                true,
            ),
            "workspace_read_only"
        );
        assert_eq!(
            canonicalize_forbidden_code(
                "durable streams rejected the write: status 403 Forbidden",
                false,
            ),
            "forbidden"
        );
        for code in [
            "workspace_read_only",
            "e2ee_upgrade_required",
            "e2ee_device_revoked",
            "e2ee_workspace_locked",
            "e2ee_sealing_held",
            "roost_input_unsupported",
            "forbidden",
            "unauthorized",
        ] {
            assert_eq!(canonicalize_forbidden_code(code, false), code);
            assert_eq!(canonicalize_forbidden_code(code, true), code);
        }
    }
}
