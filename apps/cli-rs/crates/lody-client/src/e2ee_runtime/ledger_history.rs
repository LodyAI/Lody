//! Read-only `e2eeLedgerHistory` (local sparse retention and full-chain audit replay)
//! RPC projection on [`LoroE2eeRuntimeEngine`].

use super::LoroE2eeRuntimeEngine;
use super::lifecycle::map_runtime_err;
use super::ops::{decode_s5, encode_s5, fetch_member_profiles};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use lody_mobile_projection::{
    E2eeLedgerHistoryMode, E2eeLedgerHistoryParams, E2eeLedgerHistoryRecord,
    E2eeLedgerHistoryRecordField, E2eeLedgerHistoryResult,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, Role};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    LedgerErrorCode, LedgerTip, LedgerView, Operation, RecordBody, decode_record, hash_record_bytes,
};
use serde_json::Value;
use std::collections::BTreeMap;

fn role_wire_str(role: Role) -> &'static str {
    match role {
        Role::Owner => "owner",
        Role::Admin => "admin",
        Role::Member => "member",
        Role::Guest => "guest",
    }
}

fn device_kind_wire_str(kind: DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Personal => "personal",
        DeviceKind::Recovery => "recovery",
        DeviceKind::Machine => "machine",
    }
}

fn build_rust_record_fields(
    body: &RecordBody,
    profile: &ProtocolProfile,
) -> Vec<E2eeLedgerHistoryRecordField> {
    let mut fields = Vec::new();
    let mut push = |key: &str, value: String| {
        fields.push(E2eeLedgerHistoryRecordField {
            key: key.to_string(),
            value,
        });
    };
    match body {
        RecordBody::Genesis {
            signer,
            key_bundle,
            user_id,
            membership_id,
            epoch_commitment,
            ..
        } => {
            push("signer", hex::encode(signer));
            push("userId", hex::encode(user_id));
            push("membershipId", hex::encode(membership_id));
            push(
                "transportPublicKey",
                hex::encode(key_bundle.transport_public_key()),
            );
            push(
                "encryptionPublicKey",
                hex::encode(key_bundle.encryption_public_key()),
            );
            push("epochCommitment", hex::encode(epoch_commitment));
        }
        RecordBody::Ordinary {
            previous_hash,
            signer,
            operation,
        } => {
            push("signer", hex::encode(signer));
            push("previousHash", hex::encode(previous_hash));
            match operation {
                Operation::AdmitMember {
                    membership_id,
                    request,
                } => {
                    push("membershipId", hex::encode(membership_id));
                    push("userId", hex::encode(request.user_id));
                    push(
                        "deviceId",
                        hex::encode(request.key_bundle.device_id(profile)),
                    );
                    push(
                        "transportPublicKey",
                        hex::encode(request.key_bundle.transport_public_key()),
                    );
                    push(
                        "encryptionPublicKey",
                        hex::encode(request.key_bundle.encryption_public_key()),
                    );
                    push("possessionDigest", hex::encode(request.possession_digest));
                    push("requestId", hex::encode(request.request_id));
                    push(
                        "expiresAt",
                        request
                            .expires_at
                            .map(|ts| ts.to_string())
                            .unwrap_or_default(),
                    );
                }
                Operation::SetRole {
                    membership_id,
                    role,
                } => {
                    push("membershipId", hex::encode(membership_id));
                    push("role", role_wire_str(*role).to_string());
                }
                Operation::AdmitDevice {
                    kind,
                    key_bundle,
                    possession_digest,
                    ..
                } => {
                    push("kind", device_kind_wire_str(*kind).to_string());
                    push("deviceId", hex::encode(key_bundle.device_id(profile)));
                    push(
                        "transportPublicKey",
                        hex::encode(key_bundle.transport_public_key()),
                    );
                    push(
                        "encryptionPublicKey",
                        hex::encode(key_bundle.encryption_public_key()),
                    );
                    push("possessionDigest", hex::encode(possession_digest));
                }
                Operation::RevokeDevice { target } | Operation::RevokeCloudMachine { target } => {
                    push("target", hex::encode(target));
                }
                Operation::TransferOwner {
                    successor_membership_id,
                } => {
                    push(
                        "successorMembershipId",
                        hex::encode(successor_membership_id),
                    );
                }
                Operation::AbandonEpoch {
                    epoch,
                    commitment,
                    base_epoch,
                    ..
                } => {
                    push("epoch", epoch.to_string());
                    push("baseEpoch", base_epoch.to_string());
                    push("commitment", hex::encode(commitment));
                }
                Operation::PublishEpoch {
                    epoch, commitment, ..
                } => {
                    push("epoch", epoch.to_string());
                    push("commitment", hex::encode(commitment));
                }
                Operation::RemoveMember { membership_id } => {
                    push("membershipId", hex::encode(membership_id));
                }
                Operation::RemoveMemberAndPublishEpoch {
                    membership_id,
                    epoch,
                    commitment,
                    ..
                } => {
                    push("membershipId", hex::encode(membership_id));
                    push("epoch", epoch.to_string());
                    push("commitment", hex::encode(commitment));
                }
                Operation::DeclareCapabilities { capabilities } => {
                    let joined = capabilities
                        .iter()
                        .map(u32::to_string)
                        .collect::<Vec<_>>()
                        .join(", ");
                    push("capabilities", joined);
                }
                Operation::RevokeDeviceAndPublishEpoch {
                    target,
                    epoch,
                    commitment,
                    ..
                }
                | Operation::RevokeCloudMachineAndPublishEpoch {
                    target,
                    epoch,
                    commitment,
                    ..
                } => {
                    push("target", hex::encode(target));
                    push("epoch", epoch.to_string());
                    push("commitment", hex::encode(commitment));
                }
                Operation::AdmitCloudMachine {
                    key_bundle,
                    possession_digest,
                    machine_id,
                    replaces,
                } => {
                    push("cloudDeviceId", hex::encode(key_bundle.device_id(profile)));
                    push("machineId", machine_id.clone());
                    if let Some(rep) = replaces {
                        push("replaces", hex::encode(rep));
                    }
                    push(
                        "transportPublicKey",
                        hex::encode(key_bundle.transport_public_key()),
                    );
                    push("possessionDigest", hex::encode(possession_digest));
                }
                Operation::Checkpoint {
                    parent_position,
                    state_digest,
                } => {
                    push("parentPosition", parent_position.to_string());
                    push("stateDigest", hex::encode(state_digest));
                }
            }
        }
    }
    fields
}

fn project_rust_ledger_history_records(
    view: &LedgerView,
    indexed_records: &[(u64, Vec<u8>, String)],
    member_profiles: &BTreeMap<String, (Option<String>, Option<String>)>,
    device_notes: &BTreeMap<String, (Option<String>, Option<i64>)>,
) -> Vec<E2eeLedgerHistoryRecord> {
    let profile = ProtocolProfile::LODY_V1;
    let snap = view.inspect_state();
    let mut membership_to_profile: BTreeMap<[u8; 16], String> = BTreeMap::new();
    for (mid, member) in &snap.members {
        if let Some(uid) = super::account_id_from_ledger_user_id(&member.user_id)
            && let Some((Some(name), _)) = member_profiles.get(&uid)
            && !name.trim().is_empty()
        {
            membership_to_profile.insert(*mid, name.trim().to_string());
        }
    }

    let mut ordinals: BTreeMap<[u8; 16], usize> = BTreeMap::new();
    let mut device_member: BTreeMap<[u8; 32], [u8; 16]> = BTreeMap::new();
    let mut contiguous_prefix = true;

    let label_for_member = |mid: Option<[u8; 16]>,
                            ordinals: &BTreeMap<[u8; 16], usize>,
                            profiles: &BTreeMap<[u8; 16], String>|
     -> Option<String> {
        let m = mid?;
        if let Some(name) = profiles.get(&m) {
            return Some(name.clone());
        }
        if let Some(ord) = ordinals.get(&m) {
            Some(format!("Member {ord}"))
        } else {
            let hex_mid = hex::encode(m);
            Some(format!("Member {}", hex_mid.get(..8).unwrap_or(&hex_mid)))
        }
    };

    let mut out = Vec::with_capacity(indexed_records.len());
    for (pos_idx, (index, bytes, raw_hex)) in indexed_records.iter().enumerate() {
        if *index != pos_idx as u64 {
            contiguous_prefix = false;
        }
        let Ok(decoded) = decode_record(bytes, &profile) else {
            continue;
        };
        let Ok(hash_bytes) = hash_record_bytes(bytes, &profile) else {
            continue;
        };
        let hash = hex::encode(hash_bytes);
        let fields = build_rust_record_fields(&decoded.body, &profile);

        match &decoded.body {
            RecordBody::Genesis {
                signer,
                membership_id,
                ..
            } => {
                if contiguous_prefix && !ordinals.contains_key(membership_id) {
                    let next = ordinals.len() + 1;
                    ordinals.insert(*membership_id, next);
                }
                device_member.insert(*signer, *membership_id);
                let signer_hex = hex::encode(signer);
                let note_label = device_notes.get(&signer_hex).and_then(|(n, _)| n.clone());
                out.push(E2eeLedgerHistoryRecord {
                    index: *index,
                    hash,
                    operation_type: "genesis".to_string(),
                    actor_label: label_for_member(
                        Some(*membership_id),
                        &ordinals,
                        &membership_to_profile,
                    ),
                    target_label: None,
                    device_id: Some(signer_hex),
                    device_label_from_note: note_label.as_ref().map(|_| true),
                    device_label: note_label,
                    role: None,
                    device_kind: None,
                    epoch: None,
                    base_epoch: None,
                    parent_position: None,
                    machine_id: None,
                    rekey: None,
                    capabilities: None,
                    approved_at: None,
                    fields,
                    raw_hex: Some(raw_hex.clone()),
                });
            }
            RecordBody::Ordinary {
                signer, operation, ..
            } => {
                let actor_mid = device_member
                    .get(signer)
                    .copied()
                    .or_else(|| view.historical_device(signer).map(|d| d.membership_id));
                let actor_label = label_for_member(actor_mid, &ordinals, &membership_to_profile);
                let mut target_label = None;
                let mut device_id = None;
                let mut role = None;
                let mut device_kind = None;
                let mut epoch = None;
                let mut base_epoch = None;
                let mut parent_position = None;
                let mut machine_id = None;
                let mut rekey = None;
                let mut capabilities = None;

                let (op_type, adds_device) = match operation {
                    Operation::AdmitMember {
                        membership_id,
                        request,
                    } => {
                        if contiguous_prefix && !ordinals.contains_key(membership_id) {
                            let next = ordinals.len() + 1;
                            ordinals.insert(*membership_id, next);
                        }
                        let did = request.key_bundle.device_id(&profile);
                        device_member.insert(did, *membership_id);
                        device_id = Some(hex::encode(did));
                        target_label = label_for_member(
                            Some(*membership_id),
                            &ordinals,
                            &membership_to_profile,
                        );
                        ("admitMember", true)
                    }
                    Operation::SetRole {
                        membership_id,
                        role: r,
                    } => {
                        target_label = label_for_member(
                            Some(*membership_id),
                            &ordinals,
                            &membership_to_profile,
                        );
                        role = Some(role_wire_str(*r).to_string());
                        ("setRole", false)
                    }
                    Operation::AdmitDevice {
                        kind, key_bundle, ..
                    } => {
                        let did = key_bundle.device_id(&profile);
                        if let Some(amid) = actor_mid {
                            device_member.insert(did, amid);
                        }
                        device_id = Some(hex::encode(did));
                        device_kind = Some(device_kind_wire_str(*kind).to_string());
                        ("admitDevice", true)
                    }
                    Operation::RevokeDevice { target } => {
                        device_id = Some(hex::encode(target));
                        let owner = device_member
                            .get(target)
                            .copied()
                            .or_else(|| view.historical_device(target).map(|d| d.membership_id));
                        target_label = label_for_member(owner, &ordinals, &membership_to_profile);
                        ("revokeDevice", false)
                    }
                    Operation::RevokeDeviceAndPublishEpoch {
                        target, epoch: ep, ..
                    } => {
                        device_id = Some(hex::encode(target));
                        let owner = device_member
                            .get(target)
                            .copied()
                            .or_else(|| view.historical_device(target).map(|d| d.membership_id));
                        target_label = label_for_member(owner, &ordinals, &membership_to_profile);
                        epoch = Some(*ep);
                        ("revokeDeviceAndPublishEpoch", false)
                    }
                    Operation::TransferOwner {
                        successor_membership_id,
                    } => {
                        target_label = label_for_member(
                            Some(*successor_membership_id),
                            &ordinals,
                            &membership_to_profile,
                        );
                        ("transferOwner", false)
                    }
                    Operation::AbandonEpoch {
                        epoch: ep,
                        base_epoch: base,
                        ..
                    } => {
                        epoch = Some(*ep);
                        base_epoch = Some(*base);
                        ("abandonEpoch", false)
                    }
                    Operation::PublishEpoch { epoch: ep, .. } => {
                        epoch = Some(*ep);
                        ("publishEpoch", false)
                    }
                    Operation::RemoveMember { membership_id } => {
                        target_label = label_for_member(
                            Some(*membership_id),
                            &ordinals,
                            &membership_to_profile,
                        );
                        ("removeMember", false)
                    }
                    Operation::RemoveMemberAndPublishEpoch {
                        membership_id,
                        epoch: ep,
                        ..
                    } => {
                        target_label = label_for_member(
                            Some(*membership_id),
                            &ordinals,
                            &membership_to_profile,
                        );
                        epoch = Some(*ep);
                        ("removeMemberAndPublishEpoch", false)
                    }
                    Operation::DeclareCapabilities { capabilities: caps } => {
                        capabilities = Some(
                            caps.iter()
                                .map(u32::to_string)
                                .collect::<Vec<_>>()
                                .join(", "),
                        );
                        ("declareCapabilities", false)
                    }
                    Operation::Checkpoint {
                        parent_position: pp,
                        ..
                    } => {
                        parent_position = Some(*pp);
                        ("checkpoint", false)
                    }
                    Operation::AdmitCloudMachine {
                        key_bundle,
                        machine_id: mid,
                        replaces,
                        ..
                    } => {
                        device_id = Some(hex::encode(key_bundle.device_id(&profile)));
                        machine_id = Some(mid.clone());
                        rekey = Some(replaces.is_some());
                        ("admitCloudMachine", true)
                    }
                    Operation::RevokeCloudMachine { target } => {
                        device_id = Some(hex::encode(target));
                        ("revokeCloudMachine", false)
                    }
                    Operation::RevokeCloudMachineAndPublishEpoch {
                        target, epoch: ep, ..
                    } => {
                        device_id = Some(hex::encode(target));
                        epoch = Some(*ep);
                        ("revokeCloudMachineAndPublishEpoch", false)
                    }
                };

                let (device_label, approved_at) = device_id
                    .as_deref()
                    .and_then(|did| device_notes.get(did))
                    .map(|(lbl, ts)| (lbl.clone(), if adds_device { *ts } else { None }))
                    .unwrap_or((None, None));

                out.push(E2eeLedgerHistoryRecord {
                    index: *index,
                    hash,
                    operation_type: op_type.to_string(),
                    actor_label,
                    target_label,
                    device_id,
                    device_label_from_note: device_label.as_ref().map(|_| true),
                    device_label,
                    role,
                    device_kind,
                    epoch,
                    base_epoch,
                    parent_position,
                    machine_id,
                    rekey,
                    capabilities,
                    approved_at,
                    fields,
                    raw_hex: Some(raw_hex.clone()),
                });
            }
        }
    }
    out
}

pub(super) async fn s5_ledger_history(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeLedgerHistoryParams = decode_s5("e2eeLedgerHistory", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let rt = engine.resolve_runtime_for_command(&ws, None).await?;
    let snap = rt
        .inspect_verified_ledger()
        .await
        .map_err(|e| map_runtime_err(&e))?;
    let scope = engine.custody_scope(snap.genesis);
    let stored = engine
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
    let ckpt = loro_e2ee::LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
        .map_err(|e| map_runtime_err(&e))?;
    if ckpt.length == 0 {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "e2ee_invalid-ledger",
        ));
    }
    let local_view = engine.restore_retained_runtime(&ckpt)?;

    let genesis_hash = hex::encode(ckpt.genesis);
    let head_hash = hex::encode(ckpt.head);
    let expected_state_digest = hex::encode(ckpt.state_digest);

    let member_profiles = fetch_member_profiles(engine, &p.workspace_id).await;
    let device_notes: BTreeMap<String, (Option<String>, Option<i64>)> = engine
        .list_devices_typed(&ws)
        .await
        .map(|(listed, _)| {
            listed
                .into_iter()
                .map(|d| {
                    let note = d
                        .note
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    let approved_at = d.approved_at.and_then(|ms| i64::try_from(ms).ok());
                    (d.device_id.to_lowercase(), (note, approved_at))
                })
                .collect()
        })
        .unwrap_or_default();

    if p.mode == Some(E2eeLedgerHistoryMode::Audit) {
        let cloud = engine.require_cloud_rpc()?;
        // A device audit must not silently switch to account-only access on custody failure.
        let credential = engine
            .unseal_workspace_custody_checked_uncached(&ws, Some(&genesis_hash), false)
            .await?
            .credential_hex;
        let mut cursor: Option<String> = None;
        let mut all_records: Vec<(u64, Vec<u8>, String)> = Vec::new();

        for _page in 0..256 {
            let reply = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesHistoryAudit {
                    workspace_id: p.workspace_id.clone(),
                    credential: Some(credential.clone()),
                    checkpoint_length: ckpt.length,
                    checkpoint_head_hash: head_hash.clone(),
                    cursor: cursor.clone(),
                })
                .await?;
            let page_genesis = reply
                .get("genesisHash")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let page_ckpt_len = reply
                .get("checkpoint")
                .and_then(|v| v.get("length"))
                .and_then(serde_json::Value::as_u64);
            let page_ckpt_head = reply
                .get("checkpoint")
                .and_then(|v| v.get("headHash"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if !page_genesis.eq_ignore_ascii_case(&genesis_hash)
                || page_ckpt_len != Some(ckpt.length)
                || !page_ckpt_head.eq_ignore_ascii_case(&head_hash)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_audit_endpoint_conflict",
                ));
            }
            let batch = reply
                .get("recordsHex")
                .unwrap_or(&serde_json::Value::Null)
                .as_array()
                .filter(|arr| !arr.is_empty())
                .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_audit_empty_page"))?;
            for hex_val in batch {
                let raw_hex = hex_val.as_str().ok_or_else(|| {
                    PortError::new(PortErrorKind::Forbidden, "e2ee_audit_verify_failed")
                })?;
                let bytes = hex::decode(raw_hex).map_err(|_| {
                    PortError::new(PortErrorKind::Forbidden, "e2ee_audit_verify_failed")
                })?;
                let idx = all_records.len() as u64;
                all_records.push((idx, bytes, raw_hex.to_string()));
            }
            match reply.get("nextCursor").and_then(serde_json::Value::as_str) {
                None => break,
                Some(next) if Some(next) == cursor.as_deref() => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_audit_cursor_conflict",
                    ));
                }
                Some(next) => cursor = Some(next.to_string()),
            }
        }

        if all_records.len() as u64 != ckpt.length {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_audit_endpoint_conflict",
            ));
        }
        let Some((_, tip_bytes, _)) = all_records.last() else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_audit_endpoint_conflict",
            ));
        };
        let prof = ProtocolProfile::LODY_V1;
        let last_hash = hash_record_bytes(tip_bytes, &prof)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_audit_verify_failed"))?;
        if last_hash != ckpt.head {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_audit_endpoint_conflict",
            ));
        }
        let slices: Vec<&[u8]> = all_records.iter().map(|(_, b, _)| b.as_slice()).collect();
        let audited_view = engine
            .verifier
            .verify_ledger(
                ckpt.genesis,
                &slices,
                LedgerTip {
                    head: ckpt.head,
                    length: ckpt.length,
                },
                &prof,
            )
            .map_err(|err| {
                let code = if err.code == LedgerErrorCode::UpgradeRequired {
                    "e2ee_audit_upgrade_required"
                } else {
                    "e2ee_audit_verify_failed"
                };
                PortError::new(PortErrorKind::Forbidden, code)
            })?;
        let audited_digest = audited_view
            .state_digest()
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_audit_state_conflict"))?;
        if audited_digest != ckpt.state_digest {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_audit_state_conflict",
            ));
        }

        let records = project_rust_ledger_history_records(
            &audited_view,
            &all_records,
            &member_profiles,
            &device_notes,
        );
        return encode_s5(
            "e2eeLedgerHistory",
            E2eeLedgerHistoryResult {
                workspace_id: p.workspace_id,
                genesis_hash,
                head_hash,
                total_length: ckpt.length,
                records,
                audited_full_history: Some(true),
                state_digest: Some(expected_state_digest),
            },
        );
    }

    // Local mode: return locally retained verified records with their exact sparse indices.
    let (local_map, _) = engine.load_workspace_records_and_position(&ws);
    let mut indexed_records: Vec<(u64, Vec<u8>, String)> = Vec::with_capacity(local_map.len());
    for (pos, raw_hex) in local_map {
        if pos >= ckpt.length {
            continue;
        }
        if let Ok(bytes) = hex::decode(&raw_hex) {
            indexed_records.push((pos, bytes, raw_hex));
        }
    }
    let records = project_rust_ledger_history_records(
        &local_view,
        &indexed_records,
        &member_profiles,
        &device_notes,
    );
    let audited_full = records.len() as u64 >= ckpt.length && ckpt.length > 0;
    encode_s5(
        "e2eeLedgerHistory",
        E2eeLedgerHistoryResult {
            workspace_id: p.workspace_id,
            genesis_hash,
            head_hash,
            total_length: ckpt.length,
            records,
            audited_full_history: Some(audited_full),
            state_digest: Some(expected_state_digest),
        },
    )
}
