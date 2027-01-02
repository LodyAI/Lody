use super::lifecycle::{LEGACY_PHASE, LEGACY_REASON, WorkspaceE2eeSlot, map_runtime_err};
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_APPROVAL, E2EE_REASON_AWAITING_KEYS,
    E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeStateV2, ExportedNotificationKey, ListedDeviceEntry,
    VerifiedNamespaceEncryption,
};
use crate::port::E2eeState;
use crate::rooms::{device_notes_flock_id, flock_put, json_from_wire_value};
use crate::util::{
    decode_hex_32, is_lowercase_hex_64, open_guarded_namespace, optional_str, random_uuid_v4,
    require_str,
};
use lody_core::{
    RPC_SECRET_PUBLIC_KEY_V2_TYPE, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    agent_config_exchange_context, encrypt_rpc_secret_v2,
};
use lody_mobile_projection::{E2eeStateEvent, E2eeWorkspaceStateKind};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::Role;
use loro_e2ee::{LedgerCheckpointPayload, RuntimeStatusSnapshot, WipeReason};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::{FlockOp, FlockScanQuery};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) const DEVICE_LABEL_MAX_CHARS: usize = 128;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct DecryptedDeviceNote {
    pub(super) label: Option<String>,
    pub(super) label_by: Option<&'static str>,
    pub(super) approved_at: Option<u64>,
}

/// Sanitizes an untrusted decrypted device note label (`specs/e2ee/device-notes.md`),
/// stripping control/format/line-break characters and bounding length to 128 chars.
pub(super) fn clean_device_label(raw: &str) -> Option<String> {
    let mut normalized = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch == '\u{2028}' || ch == '\u{2029}' || ch.is_control() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
            continue;
        }
        // Filter bidirectional / format controls (\p{Cf}) and whitespace runs.
        if matches!(
            ch,
            '\u{061C}'
                | '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        ) {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
            continue;
        }
        prev_space = false;
        normalized.push(ch);
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(DEVICE_LABEL_MAX_CHARS).collect();
    let final_trimmed = bounded.trim();
    (!final_trimmed.is_empty()).then(|| final_trimmed.to_string())
}

const DEVICE_NOTES_PULL_COOLDOWN_MS: u64 = 30_000;

async fn load_device_notes(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    mode: &WorkspaceSecurityMode,
    caller: &'static str,
) -> BTreeMap<String, DecryptedDeviceNote> {
    if !matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
        return BTreeMap::new();
    }
    let start_ms = engine.clock.now_epoch_ms().as_i64();
    let now_u64 = u64::try_from(start_ms.max(0)).unwrap_or(0);
    // Unlock and ledger verification precede registration of the new process's
    // grant. Never pull device notes with a stale persisted remote at startup.
    let online = engine.has_content_remote(workspace_id);
    let should_pull = if !online {
        false
    } else if caller == "write_note" {
        engine
            .device_notes_last_pull_ms
            .write()
            .insert(workspace_id.clone(), now_u64);
        true
    } else {
        let mut last_pulls = engine.device_notes_last_pull_ms.write();
        let due = last_pulls
            .get(workspace_id)
            .is_none_or(|&prev| now_u64.saturating_sub(prev) >= DEVICE_NOTES_PULL_COOLDOWN_MS);
        if due {
            last_pulls.insert(workspace_id.clone(), now_u64);
        }
        due
    };
    let Ok(ns) = open_guarded_namespace(
        &engine.repo_client,
        workspace_id,
        mode,
        should_pull.then(|| crate::rooms::DEFAULT_REMOTE_ID.to_string()),
    ) else {
        return BTreeMap::new();
    };
    let flock = ns.flock(device_notes_flock_id(workspace_id));
    let read_mode = if should_pull {
        ReadMode::PullOnce
    } else {
        ReadMode::LocalOnly
    };
    let read_mode_label = if should_pull {
        "pull_once"
    } else {
        "local_only"
    };
    let mut fallback_local_only = false;
    let rows = match flock.scan(FlockScanQuery::default(), read_mode).await {
        Ok(rows) => rows,
        Err(_) if should_pull => {
            fallback_local_only = true;
            match flock
                .scan(FlockScanQuery::default(), ReadMode::LocalOnly)
                .await
            {
                Ok(rows) => rows,
                Err(_) => return BTreeMap::new(),
            }
        }
        Err(_) => return BTreeMap::new(),
    };
    let raw_rows = rows.len();

    let mut notes: BTreeMap<String, DecryptedDeviceNote> = BTreeMap::new();
    for entry in rows {
        let [k0, k1] = entry.key.as_slice() else {
            continue;
        };
        let Ok(Value::String(family)) = json_from_wire_value(k0.clone()) else {
            continue;
        };
        let Ok(Value::String(device_id)) = json_from_wire_value(k1.clone()) else {
            continue;
        };
        if !is_lowercase_hex_64(&device_id) {
            continue;
        }
        let Ok(val) = json_from_wire_value(entry.value) else {
            continue;
        };
        if val.get("v").and_then(Value::as_u64) != Some(1) {
            continue;
        }
        let cur = notes.entry(device_id).or_default();
        if family == "approved" {
            let Some(at) = val.get("at").and_then(Value::as_u64).filter(|&a| a > 0) else {
                continue;
            };
            if let Some(label) = val
                .get("label")
                .and_then(Value::as_str)
                .and_then(clean_device_label)
            {
                cur.label = Some(label);
                cur.label_by = Some("approver");
            }
            cur.approved_at = Some(at);
        } else if family == "self"
            && cur.label_by != Some("approver")
            && let Some(label) = val
                .get("label")
                .and_then(Value::as_str)
                .and_then(clean_device_label)
        {
            cur.label = Some(label);
            cur.label_by = Some("device");
        }
    }
    let duration_ms = u64::try_from(
        engine
            .clock
            .now_epoch_ms()
            .as_i64()
            .saturating_sub(start_ms)
            .max(0),
    )
    .unwrap_or(0);
    lody_telemetry::tracing::debug!(
        workspace_id = %workspace_id.0,
        caller,
        online,
        read_mode = read_mode_label,
        fallback_local_only,
        raw_rows,
        parsed_notes = notes.len(),
        duration_ms,
        "e2ee device notes loaded"
    );
    notes
}

struct ProjectedSnapshot {
    v1_state: E2eeState,
    v2_state: E2eeStateV2,
    state_event: E2eeStateEvent,
    json_state: Value,
    devices: Vec<ListedDeviceEntry>,
    should_emit_v1_unlocked: bool,
    active_epoch: Option<u32>,
}

pub(super) fn format_safety_number_from_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut parts = Vec::with_capacity(6);
    for pair in digest.chunks_exact(2).take(6) {
        if let [hi, lo] = *pair {
            let val = ((u32::from(hi) << 8) | u32::from(lo)) % 100_000;
            parts.push(format!("{val:05}"));
        }
    }
    parts.join(" ")
}

pub(super) fn safety_number_from_hex(hex_str: &str) -> Option<String> {
    let bytes = hex::decode(hex_str).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(format_safety_number_from_bytes(&bytes))
}

pub(super) async fn verified_encrypted_member_role(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
) -> Option<crate::e2ee::VerifiedWorkspaceRole> {
    let mode = engine.workspace_security_mode(workspace_id);
    let pinned_gid = match &mode {
        WorkspaceSecurityMode::Encrypted { genesis_hash } => {
            decode_hex_32(genesis_hash, "genesis_hash").ok()?
        }
        _ => return None,
    };

    let (runtime_opt, entry_revoked_reason) = {
        let guard = engine.workspaces.read();
        match guard.get(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(slot)) => {
                (Some(Arc::clone(&slot.runtime)), slot.revoked_reason)
            }
            _ => (None, None),
        }
    };
    if entry_revoked_reason.is_some() {
        return None;
    }

    let rt = match runtime_opt {
        Some(rt) => rt,
        None => engine
            .resolve_runtime_for_command(workspace_id, Some(pinned_gid))
            .await
            .ok()?,
    };

    let snap = rt.status_snapshot().await.ok()?;
    if snap.locked
        || !snap.can_seal_writes
        || snap.upgrade_required.is_some()
        || snap.pending_wipe.is_some()
        || snap.wiped_reason.is_some()
        || engine.local_data_incompatible(workspace_id, &snap)
    {
        return None;
    }

    if let Some(ref sc) = snap.scope
        && let Ok(Some(stored)) = engine.store.load(sc).await
        && (stored.safety_flags.effective_wipe_reason().is_some()
            || stored.upgrade_required
            || !stored.safety_flags.upgrade_halts.is_empty())
    {
        return None;
    }

    let ledger_snap = rt.inspect_verified_ledger().await.ok()?;
    if !snap.installed_epochs.contains(&ledger_snap.epoch) {
        return None;
    }
    let device_id = rt.device_id().await?;
    let own_device = ledger_snap.devices.get(&device_id)?;
    let member = ledger_snap.members.get(&own_device.membership_id)?;
    Some(match member.role {
        Role::Owner => crate::e2ee::VerifiedWorkspaceRole::Owner,
        Role::Admin => crate::e2ee::VerifiedWorkspaceRole::Admin,
        Role::Member => crate::e2ee::VerifiedWorkspaceRole::Member,
        Role::Guest => crate::e2ee::VerifiedWorkspaceRole::Guest,
    })
}

async fn sample_runtime_and_project(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
) -> PortResult<ProjectedSnapshot> {
    let mode = engine.workspace_security_mode(workspace_id);
    let pinned_gid = match &mode {
        WorkspaceSecurityMode::Encrypted { genesis_hash } => {
            Some(decode_hex_32(genesis_hash, "genesis_hash")?)
        }
        _ => None,
    };

    let (runtime_opt, has_pending_pairing, pending_channel, entry_revoked_reason, key_id) = {
        let guard = engine.workspaces.read();
        match guard.get(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(slot)) => (
                Some(Arc::clone(&slot.runtime)),
                slot.pending_pairing.is_some(),
                slot.pending_pairing
                    .as_ref()
                    .map(|p| p.session.channel_id.clone()),
                slot.revoked_reason,
                slot.key_id.clone(),
            ),
            _ => (None, false, None, None, DEFAULT_KEK_ID.to_string()),
        }
    };

    // Cold-start encrypted pin fix: when the workspace has a pinned Encrypted mode but no in-memory
    // entry yet, resolve the runtime now so status_snapshot() loads persisted SQLite custody.
    let runtime = match runtime_opt {
        Some(rt) => Some(rt),
        None if pinned_gid.is_some() => Some(
            engine
                .resolve_runtime_for_command(workspace_id, pinned_gid)
                .await?,
        ),
        None => None,
    };

    if matches!(mode, WorkspaceSecurityMode::Plaintext) {
        let v1_state = E2eeState::Locked {
            workspace_id: workspace_id.clone(),
        };
        let v2_state = E2eeStateV2::Plaintext {
            workspace_id: workspace_id.clone(),
        };
        let json_state = json!({
            "workspaceId": workspace_id.0,
            "e2eeMode": "loro_e2ee",
            "securityMode": mode,
            "phase": "plaintext",
            "initialized": false,
            "locked": false,
            "upgradeRequired": false,
            "pendingWipe": false,
            "wipeReason": null,
            "revoked": false,
            "sealingHeld": false,
            "receivingHeld": false,
            "awaitingApproval": false,
            "awaitingKeys": false,
            "canSealWrites": true,
            "writeGraceDeadlineMs": null,
            "genesisHash": null,
            "deviceId": null,
            "memberId": null,
            "keyId": key_id,
            "epoch": null,
            "activeEpoch": null,
            "installedEpochs": [],
            "activeMembers": [],
            "activeDevices": [],
        });
        let state_event = E2eeStateEvent {
            workspace_id: workspace_id.0.clone(),
            state: E2eeWorkspaceStateKind::Plaintext,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: None,
            requires_recovery: None,
        };
        return Ok(ProjectedSnapshot {
            v1_state,
            v2_state,
            state_event,
            json_state,
            devices: Vec::new(),
            should_emit_v1_unlocked: false,
            active_epoch: None,
        });
    }

    let Some(rt) = runtime else {
        if engine.has_legacy_ts_marker(workspace_id) {
            let v1_state = E2eeState::Locked {
                workspace_id: workspace_id.clone(),
            };
            let v2_state = E2eeStateV2::LocalDataIncompatible {
                workspace_id: workspace_id.clone(),
                reason: LEGACY_REASON.to_string(),
            };
            let json_state = json!({
                "workspaceId": workspace_id.0,
                "e2eeMode": "loro_e2ee",
                "securityMode": mode,
                "phase": LEGACY_PHASE,
                "reason": LEGACY_REASON,
                "initialized": false,
                "locked": true,
                "upgradeRequired": false,
                "pendingWipe": false,
                "wipeReason": null,
                "revoked": false,
                "sealingHeld": true,
                "receivingHeld": true,
                "awaitingApproval": false,
                "awaitingKeys": false,
                "canSealWrites": false,
                "writeGraceDeadlineMs": null,
                "genesisHash": null,
                "deviceId": null,
                "memberId": null,
                "keyId": key_id,
                "epoch": null,
                "activeEpoch": null,
                "installedEpochs": [],
                "activeMembers": [],
                "activeDevices": [],
            });
            let state_event = E2eeStateEvent {
                workspace_id: workspace_id.0.clone(),
                state: E2eeWorkspaceStateKind::Error,
                genesis_hash: None,
                epoch: None,
                device_id: None,
                safety_number: None,
                reason: Some(LEGACY_REASON.to_string()),
                requires_recovery: Some(true),
            };
            return Ok(ProjectedSnapshot {
                v1_state,
                v2_state,
                state_event,
                json_state,
                devices: Vec::new(),
                should_emit_v1_unlocked: false,
                active_epoch: None,
            });
        }
        let v1_state = E2eeState::Locked {
            workspace_id: workspace_id.clone(),
        };
        let v2_state = E2eeStateV2::Locked {
            workspace_id: workspace_id.clone(),
            genesis_hash: None,
        };
        let json_state = json!({
            "workspaceId": workspace_id.0,
            "e2eeMode": "loro_e2ee",
            "securityMode": mode,
            "phase": "uninitialized",
            "initialized": false,
            "locked": true,
            "upgradeRequired": false,
            "pendingWipe": false,
            "wipeReason": null,
            "revoked": false,
            "sealingHeld": true,
            "receivingHeld": true,
            "awaitingApproval": false,
            "awaitingKeys": false,
            "canSealWrites": false,
            "writeGraceDeadlineMs": null,
            "genesisHash": null,
            "deviceId": null,
            "memberId": null,
            "keyId": key_id,
            "epoch": null,
            "activeEpoch": null,
            "installedEpochs": [],
            "activeMembers": [],
            "activeDevices": [],
        });
        let state_event = E2eeStateEvent {
            workspace_id: workspace_id.0.clone(),
            state: E2eeWorkspaceStateKind::Locked,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: Some("setup_required".to_string()),
            requires_recovery: None,
        };
        return Ok(ProjectedSnapshot {
            v1_state,
            v2_state,
            state_event,
            json_state,
            devices: Vec::new(),
            should_emit_v1_unlocked: false,
            active_epoch: None,
        });
    };

    // Single oracle: consume RuntimeStatusSnapshot directly instead of maintaining cached shadow flags.
    let snap: RuntimeStatusSnapshot = rt
        .status_snapshot()
        .await
        .map_err(|e| map_runtime_err(&e))?;
    let device_id = rt.device_id().await.map(hex::encode);
    let member_id = rt.member_id().await.map(hex::encode);
    let genesis_hash = snap
        .scope
        .as_ref()
        .map(|s| hex::encode(s.group_id))
        .or_else(|| match &mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => Some(genesis_hash.clone()),
            _ => None,
        });

    let local_data_incompatible = engine.local_data_incompatible(workspace_id, &snap);
    let ledger_snap = if local_data_incompatible {
        None
    } else {
        rt.inspect_verified_ledger().await.ok()
    };

    let mut has_custody = false;
    let mut persisted_ckpt: Option<LedgerCheckpointPayload> = None;
    let mut pending_rotations: Vec<u32> = Vec::new();
    if snap.persisted_revision.is_some()
        && let Some(ref sc) = snap.scope
        && let Ok(Some(stored)) = engine.store.load(sc).await
    {
        has_custody = !stored.custody_blob.is_empty();
        pending_rotations = stored
            .safety_flags
            .staged_candidates
            .iter()
            .map(|c| c.epoch)
            .collect();
        if !stored.ledger_checkpoint_cbor.is_empty() {
            persisted_ckpt = match LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor) {
                Ok(ckpt) => Some(ckpt),
                Err(err) => {
                    drop(err);
                    None
                }
            };
        }
    }

    let initialized = !local_data_incompatible
        && (has_custody
            || (!snap.locked && (ledger_snap.is_some() || !snap.installed_epochs.is_empty()))
            || persisted_ckpt.is_some());
    let effective_revoked = snap.wiped_reason.or(entry_revoked_reason);
    let upgrade_detail = snap.upgrade_required.as_ref().map(|halt| {
        format!(
            "pos={}:head={}:{}",
            halt.position,
            hex::encode(halt.head),
            halt.detail
        )
    });
    let ledger_epoch = ledger_snap.as_ref().map(|s| s.epoch).or(snap.active_epoch);
    let awaiting_keys = ledger_epoch.is_some_and(|e| !snap.installed_epochs.contains(&e));
    let sealing_held = !snap.can_seal_writes;
    let receiving_held = !initialized
        || snap.locked
        || snap.pending_wipe.is_some()
        || effective_revoked.is_some()
        || snap.upgrade_required.is_some();

    let phase = if snap.pending_wipe.is_some() {
        "pending_wipe"
    } else if effective_revoked.is_some() {
        "revoked"
    } else if has_pending_pairing && (snap.locked || !initialized) {
        "awaiting_approval"
    } else if snap.upgrade_required.is_some() {
        "upgrade_required"
    } else if local_data_incompatible {
        LEGACY_PHASE
    } else if !initialized && genesis_hash.is_none() {
        "uninitialized"
    } else if !initialized || snap.locked {
        // Fail closed: an encrypted pin without initialized/unlocked runtime custody MUST stay locked.
        "locked"
    } else if awaiting_keys && snap.write_grace_deadline_ms.is_some() && snap.can_seal_writes {
        "awaiting_keys"
    } else if sealing_held {
        if awaiting_keys {
            "awaiting_keys"
        } else {
            "sealing_held"
        }
    } else {
        "unlocked"
    };

    let (v1_state, v2_state, should_emit_v1_unlocked) = match phase {
        "pending_wipe" => {
            let reason = snap
                .pending_wipe
                .map(WipeReason::as_str)
                .unwrap_or("device_revoked")
                .to_string();
            (
                E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_PENDING_WIPE}{reason}"),
                },
                E2eeStateV2::PendingWipe {
                    workspace_id: workspace_id.clone(),
                    wiped_reason: reason,
                },
                false,
            )
        }
        "revoked" => {
            let reason = effective_revoked
                .map(WipeReason::as_str)
                .unwrap_or("device_revoked")
                .to_string();
            (
                E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_REVOKED}{reason}"),
                },
                E2eeStateV2::Wiped {
                    workspace_id: workspace_id.clone(),
                    wiped_reason: reason,
                },
                false,
            )
        }
        "upgrade_required" => {
            let detail = upgrade_detail
                .clone()
                .unwrap_or_else(|| "upgrade required".to_string());
            (
                E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_UPGRADE_REQUIRED}{detail}"),
                },
                E2eeStateV2::UpgradeRequired {
                    workspace_id: workspace_id.clone(),
                    upgrade_required: detail,
                },
                false,
            )
        }
        "awaiting_approval" => {
            let channel = pending_channel.clone().unwrap_or_default();
            (
                E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_AWAITING_APPROVAL}{channel}"),
                },
                E2eeStateV2::AwaitingApproval {
                    workspace_id: workspace_id.clone(),
                    channel_id: channel,
                },
                false,
            )
        }
        "sealing_held" => {
            let ep = ledger_epoch.unwrap_or(0);
            (
                E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_SEALING_HELD}epoch={ep}"),
                },
                E2eeStateV2::SealingHeld {
                    workspace_id: workspace_id.clone(),
                    epoch: ledger_epoch,
                },
                false,
            )
        }
        "awaiting_keys" => {
            let ep = ledger_epoch.unwrap_or(0);
            (
                E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_AWAITING_KEYS}epoch={ep}"),
                },
                E2eeStateV2::AwaitingKeys {
                    workspace_id: workspace_id.clone(),
                    epoch: ledger_epoch,
                },
                false,
            )
        }
        LEGACY_PHASE => (
            E2eeState::Locked {
                workspace_id: workspace_id.clone(),
            },
            E2eeStateV2::LocalDataIncompatible {
                workspace_id: workspace_id.clone(),
                reason: LEGACY_REASON.to_string(),
            },
            false,
        ),
        "unlocked" => {
            let gh = genesis_hash.clone().unwrap_or_default();
            (
                E2eeState::Unlocked {
                    workspace_id: workspace_id.clone(),
                    genesis_hash: gh.clone(),
                },
                E2eeStateV2::Unlocked {
                    workspace_id: workspace_id.clone(),
                    genesis_hash: gh,
                    epoch: snap.active_epoch,
                    can_seal_writes: snap.can_seal_writes,
                    installed_epochs: snap.installed_epochs.clone(),
                    write_grace_deadline_ms: snap.write_grace_deadline_ms,
                },
                true,
            )
        }
        _ => (
            E2eeState::Locked {
                workspace_id: workspace_id.clone(),
            },
            E2eeStateV2::Locked {
                workspace_id: workspace_id.clone(),
                genesis_hash: genesis_hash.clone(),
            },
            false,
        ),
    };

    let notes = if !receiving_held && initialized {
        load_device_notes(engine, workspace_id, &mode, "project_state").await
    } else {
        BTreeMap::new()
    };

    let active_members: Vec<Value> = ledger_snap
        .as_ref()
        .map(|s| {
            s.members
                .iter()
                .map(|(mid, m)| {
                    json!({
                        "membershipId": hex::encode(mid),
                        "userId": hex::encode(m.user_id),
                        "role": match m.role {
                            Role::Owner => "owner",
                            Role::Admin => "admin",
                            Role::Member => "member",
                            Role::Guest => "guest",
                        },
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let active_devices: Vec<ListedDeviceEntry> = ledger_snap
        .as_ref()
        .map(|s| {
            s.devices
                .iter()
                .map(|(did, d)| {
                    let dev_hex = hex::encode(did);
                    let note_entry = notes.get(&dev_hex);
                    let note = note_entry.and_then(|e| e.label.clone());
                    let has_note = note.is_some();
                    ListedDeviceEntry {
                        device_id: dev_hex,
                        membership_id: hex::encode(d.membership_id),
                        machine_id: d.machine_id.clone(),
                        note,
                        note_unverified: has_note,
                        note_by: if has_note {
                            note_entry.and_then(|e| e.label_by.map(ToOwned::to_owned))
                        } else {
                            None
                        },
                        approved_at: if has_note {
                            note_entry.and_then(|e| e.approved_at)
                        } else {
                            None
                        },
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let active_devices_json = serde_json::to_value(&active_devices).unwrap_or(Value::Array(vec![]));

    let security_code = persisted_ckpt.as_ref().map(|ckpt| {
        let head_hex = hex::encode(ckpt.head);
        let digest_hex = hex::encode(ckpt.state_digest);
        let payload = format!("lody-ledger:1:{}:{head_hex}:{digest_hex}", ckpt.length);
        json!({
            "version": ckpt.length,
            "headHash": head_hex,
            "stateDigest": digest_hex,
            "payload": payload,
        })
    });

    let now_wall = engine.clock.now_epoch_ms().as_u64();
    let grace_remaining_ms = snap
        .write_grace_deadline_ms
        .map(|dl| dl.saturating_sub(now_wall));
    let seal_epoch = if snap.can_seal_writes {
        ledger_epoch
            .filter(|e| snap.installed_epochs.contains(e))
            .or_else(|| snap.installed_epochs.last().copied())
    } else {
        None
    };

    let own_device = device_id
        .as_deref()
        .and_then(|hex_id| decode_hex_32(hex_id, "deviceId").ok())
        .and_then(|did| ledger_snap.as_ref().and_then(|s| s.devices.get(&did)));
    let signing_public_key = own_device
        .map(|d| hex::encode(d.key_bundle.transport_public_key()))
        .filter(|s| s.len() == 64);
    let own_membership_id = own_device
        .map(|d| hex::encode(d.membership_id))
        .or_else(|| member_id.clone());
    let own_member_role = own_device.and_then(|d| {
        ledger_snap
            .as_ref()
            .and_then(|s| s.members.get(&d.membership_id))
            .map(|m| match m.role {
                Role::Owner => "owner",
                Role::Admin => "admin",
                Role::Member => "member",
                Role::Guest => "guest",
            })
    });
    let own_device_kind = own_device.map(|d| d.kind.as_str());
    let has_current_key = ledger_epoch.is_some_and(|e| snap.installed_epochs.contains(&e));
    let rotation_required = ledger_snap.as_ref().is_some_and(|s| s.rotation_required);
    let upgrade_required_at = snap.upgrade_required.as_ref().map(|h| h.position);

    let mut json_state = json!({
        "workspaceId": workspace_id.0,
        "e2eeMode": "loro_e2ee",
        "securityMode": mode,
        "phase": phase,
        "initialized": initialized,
        "locked": phase == "locked" || phase == LEGACY_PHASE || snap.locked,
        "upgradeRequired": snap.upgrade_required.is_some(),
        "upgradeDetail": upgrade_detail,
        "upgradeRequiredAt": upgrade_required_at,
        "pendingWipe": snap.pending_wipe.is_some(),
        "wipeReason": snap.pending_wipe.or(effective_revoked).map(WipeReason::as_str),
        "revoked": snap.pending_wipe.is_some() || effective_revoked.is_some(),
        "sealingHeld": sealing_held,
        "receivingHeld": receiving_held,
        "awaitingApproval": has_pending_pairing,
        "awaitingKeys": awaiting_keys,
        "canSealWrites": snap.can_seal_writes,
        "inWriteGrace": snap.write_grace_deadline_ms.is_some() && snap.can_seal_writes,
        "graceRemainingMs": grace_remaining_ms,
        "writeGraceDeadlineMs": snap.write_grace_deadline_ms,
        "supportsRevokedReset": true,
        "persistedRevision": snap.persisted_revision,
        "genesisHash": genesis_hash,
        "deviceId": device_id,
        "signingPublicKey": signing_public_key,
        "memberId": member_id,
        "membershipId": own_membership_id,
        "memberRole": own_member_role,
        "deviceKind": own_device_kind,
        "keyId": key_id,
        "epoch": snap.active_epoch,
        "activeEpoch": snap.active_epoch,
        "ledgerEpoch": ledger_epoch,
        "sealEpoch": seal_epoch,
        "writeEpoch": seal_epoch,
        "hasCurrentKey": has_current_key,
        "rotationRequired": rotation_required,
        "continuityPending": false,
        "installedEpochs": snap.installed_epochs,
        "length": persisted_ckpt.as_ref().map(|c| c.length),
        "headHash": persisted_ckpt.as_ref().map(|c| hex::encode(c.head)),
        "stateDigest": persisted_ckpt.as_ref().map(|c| hex::encode(c.state_digest)),
        "ledgerLength": persisted_ckpt.as_ref().map(|c| c.length),
        "ledgerHead": persisted_ckpt.as_ref().map(|c| hex::encode(c.head)),
        "pendingRotations": pending_rotations,
        "activeMembers": active_members,
        "activeDevices": active_devices_json,
        "securityCode": security_code,
    });

    if phase == LEGACY_PHASE {
        crate::util::json_set(&mut json_state, "reason", json!(LEGACY_REASON))?;
    }

    let safety_number = device_id.as_deref().and_then(safety_number_from_hex);
    let state_event = build_e2ee_state_event(
        workspace_id,
        phase,
        genesis_hash,
        snap.active_epoch,
        device_id,
        safety_number,
        effective_revoked
            .or(snap.pending_wipe)
            .map(WipeReason::as_str),
        upgrade_detail.as_deref(),
        &mode,
    );

    Ok(ProjectedSnapshot {
        v1_state,
        v2_state,
        state_event,
        json_state,
        devices: active_devices,
        should_emit_v1_unlocked,
        active_epoch: snap.active_epoch,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_e2ee_state_event(
    workspace_id: &WorkspaceId,
    phase: &str,
    genesis_hash: Option<String>,
    epoch: Option<u32>,
    device_id: Option<String>,
    safety_number: Option<String>,
    wiped_reason: Option<&str>,
    upgrade_detail: Option<&str>,
    mode: &WorkspaceSecurityMode,
) -> E2eeStateEvent {
    let (state, reason, requires_recovery) = match phase {
        "plaintext" => (E2eeWorkspaceStateKind::Plaintext, None, None),
        "unlocked" => (E2eeWorkspaceStateKind::Unlocked, None, None),
        "awaiting_approval" => (
            E2eeWorkspaceStateKind::AwaitingApproval,
            Some("pairing_required".to_string()),
            None,
        ),
        "awaiting_keys" => (E2eeWorkspaceStateKind::AwaitingKeys, None, None),
        "sealing_held" => (
            E2eeWorkspaceStateKind::AwaitingKeys,
            Some("sealing_held".to_string()),
            None,
        ),
        "revoked" | "pending_wipe" => (
            E2eeWorkspaceStateKind::Revoked,
            wiped_reason.map(ToOwned::to_owned),
            Some(true),
        ),
        "upgrade_required" => (
            E2eeWorkspaceStateKind::UpgradeRequired,
            upgrade_detail.map(ToOwned::to_owned),
            None,
        ),
        LEGACY_PHASE => (
            E2eeWorkspaceStateKind::Error,
            Some(LEGACY_REASON.to_string()),
            Some(true),
        ),
        "uninitialized" => (
            E2eeWorkspaceStateKind::Locked,
            Some(if matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
                "pairing_required".to_string()
            } else {
                "setup_required".to_string()
            }),
            None,
        ),
        _ => (E2eeWorkspaceStateKind::Locked, None, None),
    };
    E2eeStateEvent {
        workspace_id: workspace_id.0.clone(),
        state,
        genesis_hash,
        epoch: epoch.map(i64::from),
        device_id,
        safety_number,
        reason,
        requires_recovery,
    }
}

pub(super) async fn sample_state_v2(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
) -> PortResult<E2eeStateV2> {
    Ok(sample_runtime_and_project(engine, workspace_id)
        .await?
        .v2_state)
}

pub(super) async fn sample_state_event(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
) -> PortResult<E2eeStateEvent> {
    Ok(sample_runtime_and_project(engine, workspace_id)
        .await?
        .state_event)
}

impl LoroE2eeRuntimeEngine {
    pub(super) fn emit_state(&self, state: E2eeState) {
        if let Some(sink) = self.event_sink.read().clone() {
            sink(state);
        }
    }

    pub(super) fn emit_state_v2(&self, state: E2eeStateV2) {
        if let Some(sink) = self.event_sink_v2.read().clone() {
            sink(state);
        }
    }

    pub(super) fn emit_runtime_state_event(&self, event: E2eeStateEvent) {
        if let Some(sink) = self.runtime_event_sink.read().clone() {
            sink(event);
        }
    }

    pub(super) async fn refresh_and_emit_status(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let projected = sample_runtime_and_project(self, workspace_id).await?;
        let epoch_changed = {
            let mut epochs = self.last_unlocked_epoch.write();
            let prev = epochs.get(workspace_id).copied();
            if projected.should_emit_v1_unlocked {
                let changed = prev != Some(projected.active_epoch);
                epochs.insert(workspace_id.clone(), projected.active_epoch);
                changed
            } else {
                epochs.remove(workspace_id);
                false
            }
        };

        self.emit_state(projected.v1_state);
        let should_emit_v2 =
            !matches!(projected.v2_state, E2eeStateV2::Plaintext { .. }) || epoch_changed;
        if should_emit_v2 {
            self.emit_state_v2(projected.v2_state);
        }
        self.emit_runtime_state_event(projected.state_event);
        Ok(projected.json_state)
    }

    pub(super) async fn export_notification_keys_typed(
        &self,
        workspace_id: &WorkspaceId,
        max_count: usize,
    ) -> PortResult<(Vec<ExportedNotificationKey>, Value)> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let keys = rt
            .derive_recent_notification_keys(max_count)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let typed = keys
            .into_iter()
            .map(|k| {
                let subkey = Zeroizing::new(k.subkey);
                ExportedNotificationKey {
                    epoch: k.epoch,
                    subkey_hex: hex::encode(*subkey),
                }
            })
            .collect();
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok((typed, state))
    }

    /// Exports `notification-v1` derived subkeys for recent installed epochs (`export_notification_keys`).
    pub(super) async fn handle_export_notification_keys(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let max_count = payload
            .get("maxCount")
            .and_then(Value::as_u64)
            .map(|n| usize::try_from(n).unwrap_or(3))
            .unwrap_or(3);
        let (typed, state) = self
            .export_notification_keys_typed(workspace_id, max_count)
            .await?;
        let entries: Vec<Value> = typed
            .into_iter()
            .map(|k| json!({ "epoch": k.epoch, "subkeyHex": k.subkey_hex }))
            .collect();
        Ok(json!({
            "workspaceId": workspace_id.0,
            "keys": entries,
            "state": state,
        }))
    }

    pub(super) async fn list_devices_typed(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(Vec<ListedDeviceEntry>, Value)> {
        let projected = sample_runtime_and_project(self, workspace_id).await?;
        let devices = projected.devices;
        let state = projected.json_state;
        self.emit_state(projected.v1_state);
        self.emit_state_v2(projected.v2_state);
        self.emit_runtime_state_event(projected.state_event);
        Ok((devices, state))
    }

    /// Lists devices from the verified ledger enriched with decrypted `${workspaceId}:dn` notes
    /// carrying `note` and explicit `noteUnverified: true`.
    pub(super) async fn handle_list_devices(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let (devices, state) = self.list_devices_typed(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "devices": devices,
            "state": state,
        }))
    }

    pub(super) async fn write_device_note_typed(
        &self,
        workspace_id: &WorkspaceId,
        raw_device_id: &str,
        raw_label: Option<&str>,
        by: &str,
        explicit_at: Option<u64>,
    ) -> PortResult<(String, Option<String>, bool, Option<Value>)> {
        let device_id = raw_device_id.trim().to_ascii_lowercase();
        if !is_lowercase_hex_64(&device_id) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "payload.deviceId must be 64 lowercase hex characters",
            ));
        }
        let cleaned_label = raw_label.and_then(clean_device_label);
        let mode = self.workspace_security_mode(workspace_id);
        let verified_enc = VerifiedNamespaceEncryption::from_security_mode(workspace_id, &mode)?;
        if matches!(verified_enc, VerifiedNamespaceEncryption::Encrypted { .. }) {
            drop(self.seal_outbound_bytes(workspace_id, &[]).await?);
        }
        let existing = load_device_notes(self, workspace_id, &mode, "write_note").await;

        let op: FlockOp = match by {
            "approver" => {
                if existing
                    .get(&device_id)
                    .is_some_and(|n| n.approved_at.is_some())
                {
                    return Ok((device_id, cleaned_label, false, None));
                }
                let at = explicit_at
                    .filter(|&v| v > 0)
                    .unwrap_or_else(|| self.clock.now_epoch_ms().as_u64());
                let mut val = json!({ "v": 1, "at": at });
                if let Some(ref lbl) = cleaned_label
                    && let Some(obj) = val.as_object_mut()
                {
                    obj.insert("label".to_string(), json!(lbl));
                }
                flock_put(&["approved", &device_id], &val)?
            }
            "device" => {
                let Some(ref lbl) = cleaned_label else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "payload.label must produce a non-empty device label",
                    ));
                };
                if existing.get(&device_id).is_some_and(|n| n.label.is_some()) {
                    return Ok((device_id, cleaned_label, false, None));
                }
                flock_put(&["self", &device_id], &json!({ "v": 1, "label": lbl }))?
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported device note author kind '{other}'"),
                ));
            }
        };

        let remote_id = match &verified_enc {
            VerifiedNamespaceEncryption::Encrypted { .. } => self
                .has_content_remote(workspace_id)
                .then(|| crate::rooms::DEFAULT_REMOTE_ID.to_string()),
            VerifiedNamespaceEncryption::Plaintext => self
                .control_backend()
                .profile()
                .typed_streams_sync_url()?
                .map(|_| crate::rooms::DEFAULT_REMOTE_ID.to_string()),
        };
        let ns = open_guarded_namespace(&self.repo_client, workspace_id, &mode, remote_id)?;
        let flock = ns.flock(device_notes_flock_id(workspace_id));
        flock
            .batch(vec![op], None)
            .await
            .map_err(crate::error::map_client_err)?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok((device_id, cleaned_label, true, Some(state)))
    }

    /// Writes a single-write device note into the encrypted `${workspaceId}:dn` Flock document.
    pub(super) async fn handle_write_device_note(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let raw_device_id = require_str(payload, "deviceId")?;
        let by = optional_str(payload, "by").unwrap_or("approver");
        let (device_id, cleaned_label, written, state) = self
            .write_device_note_typed(
                workspace_id,
                raw_device_id,
                optional_str(payload, "label"),
                by,
                payload.get("at").and_then(Value::as_u64),
            )
            .await?;
        if !written {
            return Ok(json!({ "workspaceId": workspace_id.0, "written": false }));
        }
        Ok(json!({
            "workspaceId": workspace_id.0,
            "deviceId": device_id,
            "written": true,
            "note": cleaned_label,
            "noteUnverified": cleaned_label.is_some(),
            "state": state,
        }))
    }

    fn ensure_v2_peer_supported(&self, payload: &Value) -> PortResult<()> {
        if !self
            .control_backend()
            .profile()
            .discovery
            .capabilities
            .rpc_secret_v2
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "rpc_secret_peer_unsupported: active server profile does not support rpc-secret v2",
            ));
        }
        if payload
            .get("peerCapabilities")
            .and_then(|c| c.get("rpcSecretV2"))
            .and_then(Value::as_bool)
            == Some(false)
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "rpc_secret_peer_unsupported: peer machine does not advertise rpc-secret v2",
            ));
        }
        Ok(())
    }

    pub(super) async fn rpc_secret_send_typed(
        &self,
        workspace_id: &WorkspaceId,
        raw_machine_id: &str,
        raw_method: &str,
        raw_secret: &str,
        payload: &Value,
    ) -> PortResult<Value> {
        let machine_id_trimmed = raw_machine_id.trim();
        let method = raw_method.trim();
        let secret_trimmed = raw_secret.trim();
        if machine_id_trimmed.is_empty() || method.is_empty() || secret_trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machineId, method, and secret must be non-empty strings",
            ));
        }
        self.ensure_v2_peer_supported(payload)?;
        let machine_id = MachineId(machine_id_trimmed.to_string());
        let secret = Zeroizing::new(secret_trimmed.to_string());
        let secret_field = optional_str(payload, "secretField").unwrap_or("apiKey");
        let request_id = match optional_str(payload, "requestId") {
            Some(s) => s.to_string(),
            None => random_uuid_v4()?,
        };
        let prepare_method =
            optional_str(payload, "prepareMethod").unwrap_or("machine/prepare-rpc-secret");
        let remote_rpc = self.active_remote_rpc()?;

        let prepare_intent = optional_str(payload, "prepareIntent").map(ToOwned::to_owned);
        let prepared = remote_rpc
            .send_feature_rpc(
                workspace_id,
                &machine_id,
                &format!("{request_id}:prepare"),
                prepare_method,
                json!({ "method": method, "requestId": request_id }),
                prepare_intent,
            )
            .await?;

        let raw_pk = prepared
            .result
            .get("publicKey")
            .or_else(|| prepared.result.get("operationKey"))
            .unwrap_or(&prepared.result);
        let pk_type = raw_pk.get("type").and_then(Value::as_str);
        if pk_type != Some(RPC_SECRET_PUBLIC_KEY_V2_TYPE) {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "rpc_secret_peer_unsupported: peer returned unsupported key type {:?}",
                    pk_type.unwrap_or("missing")
                ),
            ));
        }
        let recipient_pk: RpcSecretPublicKeyV2 =
            serde_json::from_value(raw_pk.clone()).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("rpc_secret_peer_unsupported: invalid v2 key: {err}"),
                )
            })?;
        let _validated_pk = recipient_pk.validate()?;

        let context = if let Some(explicit) = optional_str(payload, "context") {
            explicit.to_string()
        } else {
            serde_json::to_string(&(method, &workspace_id.0, &machine_id.0, &request_id))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        };
        let envelope = encrypt_rpc_secret_v2(&recipient_pk, &secret, &context)?;

        let mut params = payload.get("params").cloned().unwrap_or_else(|| json!({}));
        let Some(params_obj) = params.as_object_mut() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "payload.params must be a JSON object",
            ));
        };
        params_obj.insert(
            secret_field.to_string(),
            serde_json::to_value(&envelope)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        );

        let execute_intent = optional_str(payload, "e2eeIntent").map(ToOwned::to_owned);
        let reply = remote_rpc
            .send_feature_rpc(
                workspace_id,
                &machine_id,
                &request_id,
                method,
                params,
                execute_intent,
            )
            .await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "machineId": machine_id.0,
            "requestId": request_id,
            "method": method,
            "responderDevice": reply.responder_device_id,
            "result": reply.result,
        }))
    }

    pub(super) async fn handle_rpc_secret_send(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let machine_id = require_str(payload, "machineId")?;
        let method = require_str(payload, "method")?;
        let secret = require_str(payload, "secret")?;
        self.rpc_secret_send_typed(workspace_id, machine_id, method, secret, payload)
            .await
    }

    pub(super) async fn agent_config_rpc_typed(
        &self,
        workspace_id: &WorkspaceId,
        raw_machine_id: &str,
        raw_op: &str,
        payload: &Value,
    ) -> PortResult<Value> {
        let machine_trimmed = raw_machine_id.trim();
        let op_trimmed = raw_op.trim();
        if machine_trimmed.is_empty() || op_trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machineId and operation must be non-empty strings",
            ));
        }
        let machine_id = MachineId(machine_trimmed.to_string());
        let is_owner = payload
            .get("isOwner")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let snap = sample_runtime_and_project(self, workspace_id).await?;
        let peer_owns_agent_config = payload
            .get("peerCapabilities")
            .and_then(|c| c.get("machineOwnsAgentConfig"))
            .and_then(Value::as_bool)
            .unwrap_or(true);

        if let Some(block) = resolve_agent_block(
            is_owner,
            self.control_backend()
                .profile()
                .discovery
                .capabilities
                .rpc_secret_v2
                && payload
                    .get("peerCapabilities")
                    .and_then(|c| c.get("rpcSecretV2"))
                    .and_then(Value::as_bool)
                    != Some(false)
                && peer_owns_agent_config,
            &snap.json_state,
        ) {
            return Ok(json!({
                "workspaceId": workspace_id.0,
                "machineId": machine_id.0,
                "agentBlock": block,
                "blocked": true,
            }));
        }

        let op_canonical = match op_trimmed {
            "setup_retry" => "setup-retry",
            "setup_cancel" => "setup-cancel",
            other => other,
        };
        let operation_id = match optional_str(payload, "operationId") {
            Some(s) => s.to_string(),
            None => random_uuid_v4()?,
        };
        let operation = build_agent_config_operation(op_canonical, &operation_id, payload)?;

        let remote_rpc = self.active_remote_rpc()?;
        let outcome = match self
            .run_agent_config_exchange(workspace_id, &machine_id, &operation, payload, remote_rpc)
            .await
        {
            Ok(ok) => ok,
            Err(err) if err.disposition.is_retryable() => {
                self.run_agent_config_exchange(
                    workspace_id,
                    &machine_id,
                    &operation,
                    payload,
                    remote_rpc,
                )
                .await?
            }
            Err(err) => return Err(err),
        };

        Ok(json!({
            "workspaceId": workspace_id.0,
            "machineId": machine_id.0,
            "agentBlock": Value::Null,
            "operationId": operation_id,
            "outcome": outcome,
        }))
    }

    pub(super) async fn handle_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let machine_id = require_str(payload, "machineId")?;
        let op_raw = require_str(payload, "operation")?;
        self.agent_config_rpc_typed(workspace_id, machine_id, op_raw, payload)
            .await
    }

    async fn run_agent_config_exchange(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        operation: &Value,
        payload: &Value,
        remote_rpc: &dyn crate::host_bridge::RemoteMachineRpcPort,
    ) -> PortResult<Value> {
        let exchange_id = random_uuid_v4()?;
        let prepare_req_id = format!("{exchange_id}:prepare");
        let execute_req_id = format!("{exchange_id}:execute");

        let prepare_reply = remote_rpc
            .send_feature_rpc(
                workspace_id,
                machine_id,
                &prepare_req_id,
                "machine/agent-config",
                json!({
                    "action": "prepare",
                    "exchangeId": exchange_id,
                }),
                optional_str(payload, "prepareIntent").map(ToOwned::to_owned),
            )
            .await?;

        let raw_op_key = prepare_reply.result.get("operationKey").ok_or_else(|| {
            PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "rpc_secret_peer_unsupported: machine/agent-config prepare missing operationKey",
            )
        })?;
        let key_type = raw_op_key.get("type").and_then(Value::as_str);
        if key_type != Some(RPC_SECRET_PUBLIC_KEY_V2_TYPE) {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "rpc_secret_peer_unsupported: machine/agent-config requires v2 key, got {:?}",
                    key_type.unwrap_or("missing")
                ),
            ));
        }
        let op_key: RpcSecretPublicKeyV2 =
            serde_json::from_value(raw_op_key.clone()).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("rpc_secret_peer_unsupported: invalid v2 operationKey: {err}"),
                )
            })?;
        let _validated_op_key = op_key.validate()?;

        let op_context = agent_config_exchange_context(
            "operation",
            &workspace_id.0,
            &machine_id.0,
            &prepare_reply.responder_device_id,
            &exchange_id,
        )?;
        let op_json = Zeroizing::new(
            serde_json::to_string(operation)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        );
        let op_envelope = encrypt_rpc_secret_v2(&op_key, &op_json, &op_context)?;

        let mut recipient = RpcSecretRecipientV2::generate()?;
        let res = remote_rpc
            .send_feature_rpc(
                workspace_id,
                machine_id,
                &execute_req_id,
                "machine/agent-config",
                json!({
                    "action": "execute",
                    "exchangeId": exchange_id,
                    "operationEnvelope": op_envelope,
                    "responseKey": recipient.public_key(),
                }),
                optional_str(payload, "executeIntent").map(ToOwned::to_owned),
            )
            .await;
        let reply = match res {
            Ok(r) => r,
            Err(err) => {
                recipient.dispose();
                return Err(err);
            }
        };

        if reply.responder_device_id != prepare_reply.responder_device_id {
            recipient.dispose();
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "machine/agent-config responder device changed between prepare and execute",
            ));
        }
        let raw_outcome_env = reply
            .result
            .get("outcomeEnvelope")
            .ok_or_else(|| {
                recipient.dispose();
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "machine/agent-config execute missing outcomeEnvelope",
                )
            })?
            .clone();
        let outcome_env: lody_core::RpcSecretEnvelopeV2 = serde_json::from_value(raw_outcome_env)
            .map_err(|e| {
            recipient.dispose();
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid outcomeEnvelope: {e}"),
            )
        })?;
        let out_context = agent_config_exchange_context(
            "outcome",
            &workspace_id.0,
            &machine_id.0,
            &prepare_reply.responder_device_id,
            &exchange_id,
        )?;
        let opened = recipient.decrypt(&outcome_env, &out_context);
        recipient.dispose();
        let outcome_str = opened?;
        let outcome: Value = serde_json::from_str(&outcome_str).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid machine/agent-config outcome JSON: {e}"),
            )
        })?;
        Ok(outcome)
    }
}

fn resolve_agent_block(
    is_owner: bool,
    supports_agent_config_v2: bool,
    json_state: &Value,
) -> Option<&'static str> {
    if !is_owner {
        return Some("not-owner");
    }
    if !supports_agent_config_v2 {
        return Some("outdated");
    }
    let phase = json_state
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(phase, "unlocked" | "plaintext") {
        return Some("encrypted");
    }
    None
}

fn build_agent_config_operation(
    action: &str,
    operation_id: &str,
    payload: &Value,
) -> PortResult<Value> {
    match action {
        "list" | "approvals" => Ok(json!({ "action": action })),
        "save" => {
            let expected_revision = payload
                .get("expectedRevision")
                .cloned()
                .unwrap_or(Value::Null);
            if !expected_revision.is_null()
                && expected_revision.as_u64().filter(|&r| r > 0).is_none()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config save expectedRevision must be null or positive integer",
                ));
            }
            let config = payload.get("config").cloned().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config save requires payload.config",
                )
            })?;
            let mut op = json!({
                "action": "save",
                "operationId": operation_id,
                "expectedRevision": expected_revision,
                "config": config,
            });
            if let Some(setup) = payload.get("setup").and_then(Value::as_bool)
                && let Some(obj) = op.as_object_mut()
            {
                obj.insert("setup".to_string(), json!(setup));
            }
            Ok(op)
        }
        "delete" => {
            let id = require_str(payload, "id")?;
            let expected_revision = payload
                .get("expectedRevision")
                .and_then(Value::as_u64)
                .filter(|&r| r > 0)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent_config delete requires positive expectedRevision",
                    )
                })?;
            Ok(json!({
                "action": "delete",
                "operationId": operation_id,
                "id": id,
                "expectedRevision": expected_revision,
            }))
        }
        "setup-retry" | "setup-cancel" => {
            let id = require_str(payload, "id")?;
            Ok(json!({
                "action": action,
                "operationId": operation_id,
                "id": id,
            }))
        }
        "review" => {
            let id = require_str(payload, "id")?;
            let expected_revision = payload
                .get("expectedRevision")
                .and_then(Value::as_u64)
                .filter(|&r| r > 0)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent_config review requires positive expectedRevision",
                    )
                })?;
            let decision = require_str(payload, "decision")?;
            if !matches!(decision, "keep" | "remove") {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config review decision must be 'keep' or 'remove'",
                ));
            }
            Ok(json!({
                "action": "review",
                "operationId": operation_id,
                "id": id,
                "expectedRevision": expected_revision,
                "decision": decision,
            }))
        }
        "approve" | "revoke" => {
            let hash = require_str(payload, "hash")?;
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config approve/revoke hash must be 64-char hex",
                ));
            }
            Ok(json!({
                "action": action,
                "operationId": operation_id,
                "hash": hash,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported agent_config operation '{other}'"),
        )),
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::host_bridge::ClientHostBridge;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_e2ee::MemE2eeStore;
    use loro_repo_client::loro_repo_types::{ClientEnvelope, decode_json_body};
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, duplex};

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
        async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(None)
        }
    }

    #[async_trait]
    impl StreamsTokenPort for TestBackend {
        async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _w: &WorkspaceId,
            _tok: &str,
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
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    #[tokio::test]
    async fn write_device_note_rejects_unknown_security_mode_fail_closed() {
        let (client_io, server_io) = duplex(16 * 1024);
        let wire_requests = Arc::new(AtomicUsize::new(0));
        let wire_requests_srv = Arc::clone(&wire_requests);
        let srv = tokio::spawn(async move {
            let (mut reader, _writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut buf = vec![0u8; len];
                if reader.read_exact(&mut buf).await.is_err() {
                    break;
                }
                if decode_json_body::<ClientEnvelope>(&buf).is_ok() {
                    wire_requests_srv.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-dn".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: Some("https://streams.lody.ai".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(TestBackend(profile)),
            Arc::new(TestBridge),
            Arc::new(MemE2eeStore::new()),
            Arc::new(VirtualClock::new(1_000)),
        );
        let ws = WorkspaceId("ws-unknown-dn".to_string());
        assert_eq!(
            engine.workspace_security_mode(&ws),
            WorkspaceSecurityMode::Unknown
        );

        let err = engine
            .handle_write_device_note(
                &ws,
                &json!({
                    "deviceId": "11".repeat(32),
                    "by": "approver",
                    "label": "iPhone"
                }),
            )
            .await
            .expect_err("Unknown security mode must fail closed before opening namespace");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(wire_requests.load(Ordering::SeqCst), 0);
        srv.abort();
    }
}
