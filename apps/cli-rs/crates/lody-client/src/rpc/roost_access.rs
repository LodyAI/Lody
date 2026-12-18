//! Shared Roost session capability detection and fail-closed write admission gate.
//!
//! Enforces Invariant 6 across session creation and all Roost write entry points:
//! 1. E2EE terminal/locked states (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`)
//! 2. Workspace read-only role policy (`workspace_read_only`)
//! 3. Target machine protocol capabilities (`sessionHistory >= 5`, plus `e2eeRoostStreams >= 1`
//!    for encrypted workspaces -> `roost_input_unsupported`).

use std::collections::BTreeMap;

use lody_mobile_projection::{FlockRow, doc_fields_from_meta};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use serde_json::Value;

use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::e2ee::E2eeStateV2;
use crate::port::WorkspaceRolePolicy;
use crate::rpc::read_machine_rows;
use crate::runtime::LodyClientRuntime;
use loro_repo_client::loro_repo_types::RoomKey;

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

fn machine_fields_from_rows(
    meta_rows: &[FlockRow],
    machine_id: &str,
) -> Option<BTreeMap<String, Value>> {
    let trimmed = machine_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let doc_id = format!("machine-{trimmed}");
    let fields: BTreeMap<String, Value> = doc_fields_from_meta(meta_rows, &doc_id)
        .into_iter()
        .collect();
    if !fields.is_empty() {
        return Some(fields);
    }
    // Also tolerate machine-scoped flock rows (`["protocolCapabilities", cap]` or
    // `["protocolCapabilities"]`) when callers pass a machine flock snapshot directly.
    let mut caps = serde_json::Map::new();
    let mut saw_direct = false;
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
        } else if row.key.len() == 1
            && row.key[0].as_str() == Some("protocolCapabilities")
            && let Some(obj) = val.as_object()
        {
            for (k, v) in obj {
                caps.insert(k.clone(), v.clone());
            }
            saw_direct = true;
        }
    }
    if saw_direct {
        let mut out = BTreeMap::new();
        out.insert("protocolCapabilities".to_string(), Value::Object(caps));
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

fn classify_e2ee_error_reason(err: &PortError) -> &'static str {
    let lower = err.message.to_ascii_lowercase();
    if lower.contains("upgrade_required") || lower.contains("upgrade required") {
        "e2ee_upgrade_required"
    } else if lower.contains("revoked") || lower.contains("pending_wipe") || lower.contains("wiped")
    {
        "e2ee_device_revoked"
    } else {
        "e2ee_workspace_locked"
    }
}

/// Resolves the `historyBackend` for a newly created session or tab from separate machine-flock
/// and `:meta` rows, letting fresher `machine_rows` capabilities override stale `:meta` rows.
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
    let mut merged: Option<BTreeMap<String, Value>> = None;
    if let Some(fields) = machine_fields_from_rows(meta_rows, machine_id) {
        merge_machine_fields(&mut merged, fields, false);
    }
    if let Some(mrows) = machine_rows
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

fn merge_machine_fields(
    target: &mut Option<BTreeMap<String, Value>>,
    incoming: BTreeMap<String, Value>,
    prefer_incoming: bool,
) {
    match target {
        Some(existing) => {
            for (k, v) in incoming {
                if k == "protocolCapabilities"
                    && let Value::Object(inc_caps) = &v
                    && let Some(Value::Object(ext_caps)) = existing.get_mut("protocolCapabilities")
                {
                    for (ck, cv) in inc_caps {
                        if prefer_incoming {
                            let inc_v = parse_positive_protocol_version(Some(cv));
                            let ext_v = parse_positive_protocol_version(ext_caps.get(ck));
                            if inc_v >= ext_v || !ext_caps.contains_key(ck) {
                                ext_caps.insert(ck.clone(), cv.clone());
                            }
                        } else {
                            ext_caps.entry(ck.clone()).or_insert_with(|| cv.clone());
                        }
                    }
                    continue;
                }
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

/// Evaluates E2EE custody write readiness on an encrypted workspace (`Invariant 6`).
///
/// Enforces exact error precedence:
/// 1. Hard E2EE custody states (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`)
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
        return Ok(());
    }
    let role_policy = if runtime.read_only_offline() {
        WorkspaceRolePolicy::ReadOnlyRole
    } else {
        runtime.role_policy()
    };
    let e2ee_state = match e2ee.state_v2(ws).await {
        Ok(Some(state)) => Some(state),
        Ok(None) => {
            if role_policy == WorkspaceRolePolicy::ReadOnlyRole {
                if let Err(err) = e2ee.open_inbound_bytes(ws, &[]).await
                    && err.kind != PortErrorKind::InvalidInput
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        classify_e2ee_error_reason(&err),
                    ));
                }
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace_read_only",
                ));
            }
            e2ee.seal_outbound_bytes(ws, &[]).await.map_err(|err| {
                PortError::new(PortErrorKind::Forbidden, classify_e2ee_error_reason(&err))
            })?;
            return Ok(());
        }
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                classify_e2ee_error_reason(&err),
            ));
        }
    };
    evaluate_roost_write_admission(&security_mode, e2ee_state.as_ref(), role_policy, None)
}

/// Pre-gate for write RPCs invoked BEFORE `resolve_s1_ctx` / `open_namespace` so production
/// `LoroE2eeRuntimeEngine::open_inbound_bytes` errors never leak unnormalized ahead of canonical
/// `e2ee_upgrade_required` / `e2ee_device_revoked` / `e2ee_workspace_locked` / `workspace_read_only`.
pub(crate) async fn check_workspace_e2ee_write_pregate(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<()> {
    match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Unknown => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
        WorkspaceSecurityMode::Encrypted { .. } => {
            check_encrypted_e2ee_write_gate(runtime, ws).await
        }
        WorkspaceSecurityMode::Plaintext => Ok(()),
    }
}

/// Pre-gate for read RPCs invoked BEFORE `resolve_s1_ctx` / `open_namespace` so canonical
/// E2EE custody codes (`e2ee_upgrade_required` / `e2ee_device_revoked` / `e2ee_workspace_locked`)
/// are returned instead of raw `open_inbound_bytes` errors (while still allowing unlocked
/// `SealingHeld` / guest readers).
pub(crate) async fn check_workspace_e2ee_read_pregate(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<()> {
    let e2ee = runtime.e2ee_engine();
    match e2ee.workspace_security_mode(ws) {
        WorkspaceSecurityMode::Unknown => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
        WorkspaceSecurityMode::Plaintext => Ok(()),
        WorkspaceSecurityMode::Encrypted { .. } => match e2ee.state_v2(ws).await {
            Ok(Some(state)) => match state {
                E2eeStateV2::UpgradeRequired { .. } => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_upgrade_required",
                )),
                E2eeStateV2::PendingWipe { .. } | E2eeStateV2::Wiped { .. } => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_device_revoked",
                )),
                E2eeStateV2::Locked { .. }
                | E2eeStateV2::AwaitingApproval { .. }
                | E2eeStateV2::AwaitingKeys { .. }
                | E2eeStateV2::LocalDataIncompatible { .. }
                | E2eeStateV2::Plaintext { .. } => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_locked",
                )),
                E2eeStateV2::SealingHeld { .. } | E2eeStateV2::Unlocked { .. } => Ok(()),
            },
            Ok(None) => {
                if let Err(err) = e2ee.open_inbound_bytes(ws, &[]).await
                    && err.kind != PortErrorKind::InvalidInput
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        classify_e2ee_error_reason(&err),
                    ));
                }
                Ok(())
            }
            Err(err) => Err(PortError::new(
                PortErrorKind::Forbidden,
                classify_e2ee_error_reason(&err),
            )),
        },
    }
}

/// Single fail-closed write admission gate for all Roost session mutations.
///
/// Checks E2EE custody state first (guaranteeing `e2ee_upgrade_required` is never downgraded to
/// `workspace_read_only`), then `WorkspaceRolePolicy::ReadOnlyRole`, then target machine
/// `protocolCapabilities` (`sessionHistory >= 5`, and `e2eeRoostStreams >= 1` when encrypted).
pub(crate) async fn assert_roost_write_allowed(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    meta_fields: &BTreeMap<String, Value>,
    meta_rows: Option<&[FlockRow]>,
) -> PortResult<()> {
    let e2ee = runtime.e2ee_engine();
    let security_mode = e2ee.workspace_security_mode(ws);
    let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
    if encrypted {
        check_encrypted_e2ee_write_gate(runtime, ws).await?;
    } else if matches!(security_mode, WorkspaceSecurityMode::Unknown) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        ));
    }

    let effective_role = if runtime.read_only_offline() {
        WorkspaceRolePolicy::ReadOnlyRole
    } else {
        runtime.role_policy()
    };
    if effective_role == WorkspaceRolePolicy::ReadOnlyRole {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace_read_only",
        ));
    }

    let machine_id = meta_fields
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut resolved_machine_fields: Option<BTreeMap<String, Value>> = None;
    if let Some(mid) = machine_id {
        if let Some(rows) = meta_rows
            && let Some(fields) = machine_fields_from_rows(rows, mid)
        {
            merge_machine_fields(&mut resolved_machine_fields, fields, false);
        }
        // Always consult fresher catalog machine_rows / live machine flock whenever
        // required capabilities are missing or stale in cached rows.
        if !fields_satisfy_roost_requirements(resolved_machine_fields.as_ref(), encrypted)
            && let Some(cat) = runtime.catalog_sync().get_workspace(ws)
        {
            let snap = cat.snapshot();
            if let Some(fields) = machine_fields_from_rows(&snap.meta_rows, mid) {
                merge_machine_fields(&mut resolved_machine_fields, fields, true);
            }
            if let Some(mrows) = snap.machine_rows.get(mid) {
                if let Some(fields) = machine_fields_from_rows(mrows, mid) {
                    merge_machine_fields(&mut resolved_machine_fields, fields, true);
                } else if !mrows.is_empty() && resolved_machine_fields.is_none() {
                    resolved_machine_fields = Some(BTreeMap::new());
                }
            }
        }
        if !fields_satisfy_roost_requirements(resolved_machine_fields.as_ref(), encrypted)
            && meta_rows.is_none()
            && let Ok(scan) = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await
        {
            let live_meta = map_to_flock_rows(&scan.rows);
            if let Some(fields) = machine_fields_from_rows(&live_meta, mid) {
                merge_machine_fields(&mut resolved_machine_fields, fields, true);
            }
        }
        if !fields_satisfy_roost_requirements(resolved_machine_fields.as_ref(), encrypted)
            && let Some(rows) = read_machine_rows(runtime, ws, mid).await
        {
            if let Some(fields) = machine_fields_from_rows(&rows, mid) {
                merge_machine_fields(&mut resolved_machine_fields, fields, true);
            } else if !rows.is_empty() && resolved_machine_fields.is_none() {
                resolved_machine_fields = Some(BTreeMap::new());
            }
        }
    }

    // Fail closed when target machine metadata is absent or missing `machineId`.
    let empty_fields = BTreeMap::new();
    evaluate_roost_write_admission(
        &security_mode,
        None,
        effective_role,
        Some(resolved_machine_fields.as_ref().unwrap_or(&empty_fields)),
    )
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
}
