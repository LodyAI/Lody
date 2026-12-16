use super::lifecycle::{decode_hex_32, map_runtime_err};
use super::{LEGACY_TS_PHASE, LEGACY_TS_REASON, LoroE2eeRuntimeEngine};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_APPROVAL, E2EE_REASON_AWAITING_KEYS,
    E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeStateV2, VerifiedNamespaceEncryption,
};
use crate::port::E2eeState;
use crate::rooms::{device_notes_flock_id, json_from_wire_value};
use lody_mobile_projection::{E2eeStateEvent, E2eeWorkspaceStateKind};
use lody_ports::{PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::Role;
use loro_e2ee::{LedgerCheckpointPayload, RuntimeStatusSnapshot, WipeReason};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::FlockScanQuery;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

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

fn is_device_hex_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub(super) async fn load_device_notes(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    mode: &WorkspaceSecurityMode,
) -> BTreeMap<String, DecryptedDeviceNote> {
    let Ok(verified_enc) = VerifiedNamespaceEncryption::from_security_mode(workspace_id, mode)
    else {
        return BTreeMap::new();
    };
    if !matches!(verified_enc, VerifiedNamespaceEncryption::Encrypted { .. }) {
        return BTreeMap::new();
    }
    // Unlock and ledger verification precede registration of the new process's
    // grant. Never pull device notes with a stale persisted remote at startup.
    let online = engine.has_content_remote(workspace_id);
    let ns = engine.repo_client.namespace(
        &workspace_id.0,
        verified_enc
            .into_namespace_config(online.then(|| crate::rooms::DEFAULT_REMOTE_ID.to_string())),
    );
    let flock = ns.flock(device_notes_flock_id(workspace_id));
    let read_mode = if online {
        ReadMode::PullOnce
    } else {
        ReadMode::LocalOnly
    };
    let rows = match flock.scan(FlockScanQuery::default(), read_mode).await {
        Ok(rows) => rows,
        Err(_) if online => match flock
            .scan(FlockScanQuery::default(), ReadMode::LocalOnly)
            .await
        {
            Ok(rows) => rows,
            Err(_) => return BTreeMap::new(),
        },
        Err(_) => return BTreeMap::new(),
    };

    let mut notes: BTreeMap<String, DecryptedDeviceNote> = BTreeMap::new();
    for entry in rows {
        if entry.key.len() != 2 {
            continue;
        }
        let Ok(Value::String(family)) = json_from_wire_value(entry.key[0].clone()) else {
            continue;
        };
        let Ok(Value::String(device_id)) = json_from_wire_value(entry.key[1].clone()) else {
            continue;
        };
        if !is_device_hex_id(&device_id) {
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
    notes
}

pub(super) struct ProjectedSnapshot {
    v1_state: E2eeState,
    v2_state: E2eeStateV2,
    state_event: E2eeStateEvent,
    pub(super) json_state: Value,
    should_emit_v1_unlocked: bool,
    active_epoch: Option<u32>,
}

pub(super) fn format_safety_number_from_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut parts = Vec::with_capacity(6);
    for i in 0..6 {
        let val = ((u32::from(digest[i * 2]) << 8) | u32::from(digest[i * 2 + 1])) % 100_000;
        parts.push(format!("{val:05}"));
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

pub(super) async fn sample_runtime_and_project(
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

    let super::SlotSnapshotInfo {
        runtime: runtime_opt,
        unlocked: _slot_unlocked,
        revoked_reason: entry_revoked_reason,
        key_id,
        legacy_ts_marked: _legacy_ts_marked,
        pending_pairing,
    } = engine.slot_snapshot_info(workspace_id)?;
    let has_pending_pairing = pending_pairing.is_some();
    let pending_channel = pending_pairing
        .as_ref()
        .map(|p| p.session.channel_id.clone());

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
            should_emit_v1_unlocked: false,
            active_epoch: None,
        });
    }

    let Some(rt) = runtime else {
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

    let mut persisted_ckpt: Option<LedgerCheckpointPayload> = None;
    let mut pending_rotations: Vec<u32> = Vec::new();
    if snap.persisted_revision.is_some()
        && let Some(ref sc) = snap.scope
        && let Ok(Some(stored)) = engine.store.load(sc).await
    {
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
        && (snap.persisted_revision.is_some()
            || (!snap.locked && snap.scope.is_some())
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
    let receiving_held = local_data_incompatible
        || snap.locked
        || snap.pending_wipe.is_some()
        || effective_revoked.is_some()
        || snap.upgrade_required.is_some();

    let phase = if snap.pending_wipe.is_some() {
        "pending_wipe"
    } else if effective_revoked.is_some() {
        "revoked"
    } else if has_pending_pairing && (snap.locked || local_data_incompatible) {
        "awaiting_approval"
    } else if snap.upgrade_required.is_some() {
        "upgrade_required"
    } else if local_data_incompatible {
        LEGACY_TS_PHASE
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
        LEGACY_TS_PHASE => (
            E2eeState::Locked {
                workspace_id: workspace_id.clone(),
            },
            E2eeStateV2::LocalDataIncompatible {
                workspace_id: workspace_id.clone(),
                reason: LEGACY_TS_REASON.to_string(),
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
        load_device_notes(engine, workspace_id, &mode).await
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
    let active_devices: Vec<Value> = ledger_snap
        .as_ref()
        .map(|s| {
            s.devices
                .iter()
                .map(|(did, d)| {
                    let dev_hex = hex::encode(did);
                    let mut obj = Map::new();
                    obj.insert("deviceId".to_string(), json!(dev_hex));
                    obj.insert(
                        "membershipId".to_string(),
                        json!(hex::encode(d.membership_id)),
                    );
                    obj.insert("machineId".to_string(), json!(d.machine_id));
                    if let Some(note_entry) = notes.get(&dev_hex)
                        && let Some(ref text) = note_entry.label
                    {
                        obj.insert("note".to_string(), json!(text));
                        obj.insert("noteUnverified".to_string(), json!(true));
                        if let Some(by) = note_entry.label_by {
                            obj.insert("noteBy".to_string(), json!(by));
                        }
                        if let Some(at) = note_entry.approved_at {
                            obj.insert("approvedAt".to_string(), json!(at));
                        }
                    }
                    Value::Object(obj)
                })
                .collect()
        })
        .unwrap_or_default();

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

    let mut json_state = json!({
        "workspaceId": workspace_id.0,
        "e2eeMode": "loro_e2ee",
        "securityMode": mode,
        "phase": phase,
        "initialized": initialized,
        "locked": phase == "locked" || phase == LEGACY_TS_PHASE || snap.locked,
        "upgradeRequired": snap.upgrade_required.is_some(),
        "upgradeDetail": upgrade_detail,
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
        "persistedRevision": snap.persisted_revision,
        "genesisHash": genesis_hash,
        "deviceId": device_id,
        "memberId": member_id,
        "keyId": key_id,
        "epoch": snap.active_epoch,
        "activeEpoch": snap.active_epoch,
        "ledgerEpoch": ledger_epoch,
        "sealEpoch": seal_epoch,
        "installedEpochs": snap.installed_epochs,
        "ledgerLength": persisted_ckpt.as_ref().map(|c| c.length),
        "ledgerHead": persisted_ckpt.as_ref().map(|c| hex::encode(c.head)),
        "pendingRotations": pending_rotations,
        "activeMembers": active_members,
        "activeDevices": active_devices,
        "securityCode": security_code,
    });

    if phase == LEGACY_TS_PHASE {
        json_state["reason"] = json!(LEGACY_TS_REASON);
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
        LEGACY_TS_PHASE => (
            E2eeWorkspaceStateKind::Error,
            Some(LEGACY_TS_REASON.to_string()),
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
    pub(super) async fn refresh_and_emit_status(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let projected = sample_runtime_and_project(self, workspace_id).await?;
        let (_, epoch_changed) = self.record_epoch_transition(
            workspace_id,
            projected.should_emit_v1_unlocked,
            projected.active_epoch,
        );

        let v2 = (!matches!(projected.v2_state, E2eeStateV2::Plaintext { .. }) || epoch_changed)
            .then_some(projected.v2_state);
        self.emit_projection(Some(projected.v1_state), v2, &projected.state_event);
        Ok(projected.json_state)
    }
}
