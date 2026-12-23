//! Machine-authored `ExecutionIntentV2` signing and synced-turn verification for
//! encrypted workspaces, matching TS `signMachineInput` (`workspace-legacy.ts`) and
//! `makeVerifiedExecutionIntent` (`execution-intent-verification.ts`).

use crate::e2ee_gateway::E2eeWorkspaceTrustPort;
use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
use lody_ports::{
    EnginePort, MachineId, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Computes the canonical SHA-256 execution-intent digest matching TS `turnExecutionDigest`.
pub(crate) fn turn_execution_digest(
    input_config: &Value,
    derived_from: Option<&Value>,
    schedule_run: Option<&Value>,
) -> PortResult<[u8; 32]> {
    let canonical = lody_core::turn_execution_content(input_config, derived_from, schedule_run)?;
    Ok(Sha256::digest(canonical.as_bytes()).into())
}

/// Signs a machine-authored user turn in an encrypted workspace using the TS
/// `turn_execution_content` digest (`inputConfig`, `derivedFrom`, `scheduleRun`).
///
/// - Preserves any non-empty `existing_intent` untouched (never overwrites a member signature).
/// - Returns `Ok(None)` in plaintext workspaces.
/// - Fails closed when the workspace security mode is `Unknown`, when targeting another machine,
///   or when the machine's E2EE signing key / verified ledger is unavailable.
#[allow(clippy::too_many_arguments)]
pub(crate) fn maybe_sign_machine_turn_input(
    engine: &dyn EnginePort,
    trust: &dyn E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    local_machine_id: &MachineId,
    target_machine_id: &str,
    session_id: &str,
    user_turn_id: &str,
    input_config: &Value,
    derived_from: Option<&Value>,
    schedule_run: Option<&Value>,
    existing_intent: Option<&str>,
) -> PortResult<Option<String>> {
    if let Some(existing) = existing_intent.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(existing.to_owned()));
    }
    match engine.read_workspace_security_mode(workspace_id)? {
        WorkspaceSecurityMode::Plaintext => Ok(None),
        WorkspaceSecurityMode::Unknown => Err(PortError::machine_signing_unavailable(
            "e2ee_signature_unavailable",
        )),
        WorkspaceSecurityMode::Encrypted { .. } => {
            if target_machine_id != local_machine_id.0 {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_machine_input_target_mismatch",
                ));
            }
            let digest = turn_execution_digest(input_config, derived_from, schedule_run)?;
            let encoded = trust.sign_machine_input(
                workspace_id,
                local_machine_id,
                session_id,
                user_turn_id,
                digest,
            )?;
            if encoded.trim().is_empty() {
                return Err(PortError::machine_signing_unavailable(
                    "e2ee_signature_unavailable",
                ));
            }
            Ok(Some(encoded))
        }
    }
}

/// Verifies a synced encrypted user turn's stored `e2eeIntent` against its
/// `inputConfig` (+ optional `derivedFrom` and `scheduleRun`) and live verified ledger.
///
/// Accepts both `MemberInput` (from any active non-recovery device in the verified ledger)
/// and `MachineDerived` (strictly from this machine's own active device).
pub(crate) fn verify_synced_turn_intent(
    trust: &dyn E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    local_machine_id: &MachineId,
    session_id: &str,
    user_turn_id: &str,
    turn_entry: &Value,
) -> bool {
    let Some(encoded) = turn_entry
        .get("e2eeIntent")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let Ok(record) = ExecutionIntentV2::decode_base64url(encoded) else {
        return false;
    };
    if !matches!(
        record.kind,
        IntentKind::MemberMessage | IntentKind::MachineDerived
    ) {
        return false;
    }
    let Ok(Some(trust_state)) = trust.workspace_trust(workspace_id) else {
        return false;
    };
    if record.kind == IntentKind::MachineDerived
        && trust.local_machine_device_id(workspace_id).ok().flatten()
            != Some(record.signer_device_id)
    {
        return false;
    }
    let Ok(Some(device)) = trust.resolve_device(workspace_id, &record.signer_device_id) else {
        return false;
    };
    if device.revoked || device.is_recovery {
        return false;
    }
    if !trust
        .verify_ledger_position(workspace_id, record.ledger_position, &record.ledger_head)
        .unwrap_or(false)
    {
        return false;
    }
    let Some(input_config) = turn_entry.get("inputConfig").filter(|v| v.is_object()) else {
        return false;
    };
    let derived_from = turn_entry.get("derivedFrom").filter(|v| !v.is_null());
    let schedule_run = turn_entry.get("scheduleRun").filter(|v| !v.is_null());
    let Ok(content_digest) = turn_execution_digest(input_config, derived_from, schedule_run) else {
        return false;
    };
    let subject = ExecutionIntentSubject {
        kind: record.kind,
        genesis: trust_state.genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: local_machine_id.0.clone(),
        scope: session_id.to_owned(),
        message_id: user_turn_id.to_owned(),
        content_digest,
        ledger_position: record.ledger_position,
        ledger_head: record.ledger_head,
    };
    record.verify(&device.signing_public_key, &subject).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee_gateway::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use crate::ts_schedule_targets::materialize_prepared_session_with_backend;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{DataPlaneSyncPort, UserId};
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use serde_json::json;
    use std::sync::Arc;

    struct TestTrustBundle {
        trust: Arc<InMemoryE2eeWorkspaceTrust>,
        genesis: [u8; 32],
        member_device_id: [u8; 32],
        ledger_head: [u8; 32],
        member_scalar: [u8; 48],
    }

    fn setup_trust(ws: &WorkspaceId) -> TestTrustBundle {
        let genesis = [0x42u8; 32];
        let local_device_id = [0x11u8; 32];
        let member_device_id = [0x12u8; 32];
        let ledger_head = [0x33u8; 32];
        let owner_mem = hex::encode([0x22u8; 16]);
        let profile = ProtocolProfile::lody_v1();
        let machine_key = derive_device_p384_key(&[0x55u8; 32], &profile);
        let member_key = derive_device_p384_key(&[0x66u8; 32], &profile);

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: owner_mem.clone(),
            generation: hex::encode([0x77u8; 32]),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.set_local_machine_device_id(ws.clone(), local_device_id);
        trust.set_local_machine_signing_key(
            ws.clone(),
            *machine_key.private_scalar(),
            1,
            ledger_head,
        );
        trust.insert_ledger_head(ws.clone(), 1, ledger_head);
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: local_device_id,
                membership_id: owner_mem.clone(),
                user_id: UserId("user-1".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: machine_key.public_key().to_vec(),
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member_device_id,
                membership_id: owner_mem,
                user_id: UserId("user-1".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: member_key.public_key().to_vec(),
            },
        );
        TestTrustBundle {
            trust,
            genesis,
            member_device_id,
            ledger_head,
            member_scalar: *member_key.private_scalar(),
        }
    }

    #[test]
    fn scheduled_materialize_signs_machine_turn_and_preserves_existing_member_intent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = MachineId("m-sched".to_string());
        let ws = WorkspaceId("ws-sched-e2ee".to_string());
        let hub = LoroEngineHub::open_dir(dir.path().join("engine"), mid.clone()).expect("hub");
        let TestTrustBundle {
            trust,
            genesis,
            member_device_id,
            ledger_head,
            member_scalar,
        } = setup_trust(&ws);
        hub.configure_workspace_e2ee(&ws, genesis, [0x88u8; 32], &[])
            .expect("configure e2ee");
        let engine = RepoEngineClient::new(Arc::clone(&hub));
        let dp: Arc<dyn DataPlaneSyncPort> = hub.clone();

        // 1. Scheduled run without e2eeIntent gets machine-signed using exact turn_execution_content digest.
        let schedule_run = json!({
            "scheduleId": "sched-1",
            "runKey": "2026-12-23T00:00:00Z",
            "turnId": "sched-turn-1",
        });
        let input_config = json!({
            "prompt": "Run nightly report",
            "cliType": "builtin",
            "agentType": "claude",
            "mcpServerIds": ["docs-mcp"],
        });
        let prepared = json!({
            "sessionId": "sess-sched-1",
            "meta": {
                "id": "sess-sched-1",
                "machineId": mid.0,
                "userId": "user-1",
                "agentConfigId": "cfg-claude",
                "historyBackend": "loro",
            },
            "userTurn": {
                "id": "sched-turn-1",
                "role": "user",
                "status": "pending",
                "userId": "user-1",
                "inputConfig": input_config,
                "scheduleRun": schedule_run,
            }
        });
        materialize_prepared_session_with_backend(
            &dp,
            &ws,
            &prepared,
            Some((&engine, trust.as_ref(), &mid)),
            |dp, ws, sid, meta| {
                let map = meta.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                dp.create_loro_session_meta(ws, sid, &map)
            },
        )
        .expect("materialize scheduled run");

        let stored = dp
            .read_loro_session_history_entries(&ws, "sess-sched-1")
            .expect("read history")
            .into_iter()
            .find(|e| e["id"] == "sched-turn-1")
            .expect("stored sched-turn-1");
        assert!(verify_synced_turn_intent(
            trust.as_ref(),
            &ws,
            &mid,
            "sess-sched-1",
            "sched-turn-1",
            &stored,
        ));

        // Tampering with mcpServerIds invalidates verification.
        let mut tampered = stored.clone();
        tampered["inputConfig"]["mcpServerIds"] = json!(["evil-mcp"]);
        assert!(!verify_synced_turn_intent(
            trust.as_ref(),
            &ws,
            &mid,
            "sess-sched-1",
            "sched-turn-1",
            &tampered,
        ));

        // Unsigned turn fails verification.
        let mut unsigned = stored.clone();
        unsigned.as_object_mut().unwrap().remove("e2eeIntent");
        assert!(!verify_synced_turn_intent(
            trust.as_ref(),
            &ws,
            &mid,
            "sess-sched-1",
            "sched-turn-1",
            &unsigned,
        ));

        // 2. Existing member signature is preserved verbatim (never overwritten as MachineDerived).
        let member_input = json!({
            "prompt": "Human authored",
            "cliType": "builtin",
            "agentType": "claude",
            "mcpServerIds": ["docs-mcp"],
        });
        let member_digest = turn_execution_digest(&member_input, None, None).expect("digest");
        let member_subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "member-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        };
        let member_sig = member_subject
            .sign_with_p384_scalar(&member_scalar)
            .expect("sign member");
        let member_intent = ExecutionIntentV2::new(
            IntentKind::MemberMessage,
            member_device_id,
            1,
            ledger_head,
            member_sig,
        )
        .encode_base64url()
        .expect("encode member intent");

        let prepared_member = json!({
            "sessionId": "sess-member-1",
            "meta": {
                "id": "sess-member-1",
                "machineId": mid.0,
                "userId": "user-1",
                "agentConfigId": "cfg-claude",
                "historyBackend": "loro",
            },
            "userTurn": {
                "id": "member-turn-1",
                "role": "user",
                "status": "pending",
                "userId": "user-1",
                "inputConfig": member_input,
                "e2eeIntent": member_intent,
            }
        });
        materialize_prepared_session_with_backend(
            &dp,
            &ws,
            &prepared_member,
            Some((&engine, trust.as_ref(), &mid)),
            |dp, ws, sid, meta| {
                let map = meta.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                dp.create_loro_session_meta(ws, sid, &map)
            },
        )
        .expect("materialize member turn");

        let stored_member = dp
            .read_loro_session_history_entries(&ws, "sess-member-1")
            .expect("read member history")
            .into_iter()
            .find(|e| e["id"] == "member-turn-1")
            .expect("stored member-turn-1");
        assert_eq!(
            stored_member["e2eeIntent"].as_str(),
            Some(member_intent.as_str()),
            "existing member e2eeIntent must be preserved verbatim"
        );
        assert!(verify_synced_turn_intent(
            trust.as_ref(),
            &ws,
            &mid,
            "sess-member-1",
            "member-turn-1",
            &stored_member,
        ));

        // 3. MachineDerived signature from a foreign device is rejected, and signing for another
        // target machine is refused.
        let foreign_subject = ExecutionIntentSubject {
            kind: IntentKind::MachineDerived,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "foreign-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        };
        let foreign_sig = foreign_subject
            .sign_with_p384_scalar(&member_scalar)
            .expect("sign foreign machine derived");
        let foreign_intent = ExecutionIntentV2::new(
            IntentKind::MachineDerived,
            member_device_id,
            1,
            ledger_head,
            foreign_sig,
        )
        .encode_base64url()
        .expect("encode foreign intent");
        let foreign_entry = json!({
            "id": "foreign-turn-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "e2eeIntent": foreign_intent,
        });
        assert!(!verify_synced_turn_intent(
            trust.as_ref(),
            &ws,
            &mid,
            "sess-member-1",
            "foreign-turn-1",
            &foreign_entry,
        ));

        let mismatch_err = maybe_sign_machine_turn_input(
            &engine,
            trust.as_ref(),
            &ws,
            &mid,
            "other-machine",
            "sess-member-1",
            "t-other",
            &stored_member["inputConfig"],
            None,
            None,
            None,
        )
        .expect_err("target machine mismatch must be refused");
        assert_eq!(mismatch_err.kind, PortErrorKind::Forbidden);
    }
}
