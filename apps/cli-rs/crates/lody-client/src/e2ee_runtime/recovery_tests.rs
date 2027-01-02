use super::super::recovery_core::{
    AccountE2eeWorkspaceRow, CloudVaultOpenError, VaultCreateSpec, VaultCredBundle,
    VaultUnlockCred, cloud_has_account_vault, cloud_replacement_state,
    create_and_upload_recovery_file, create_and_upload_vault, encode_cred_id_b64,
    list_account_e2ee_workspaces, open_cloud_vault, parse_account_security_events,
    probe_cloud_vault_slots, unavail, vault_remove_slot_and_cas, vault_set_password_and_upload,
    verify_enrolled_passkey_parts, verify_passkey_prf_bytes,
};
use super::*;
use crate::e2ee::E2eeCloudRpcPort;
use async_trait::async_trait;
use lody_ports::{PortError, PortErrorKind};
use loro_e2ee::loro_e2ee_core::protocol::vault::VaultError;
use parking_lot::Mutex as SyncMutex;
use std::collections::HashMap;
use std::sync::Arc;

#[test]
fn recovery_parsers_and_rp_id_contracts() {
    let (h, d) = ("aa".repeat(32), "bb".repeat(32));
    let p1 = parse_checkpoint_anchor(&format!("7:{h}")).unwrap();
    assert_eq!((p1.0, p1.1, p1.2), (7, [0xaa; 32], None));
    let j = format!(r#"{{"position":3,"head":"{h}","stateDigest":"{d}"}}"#);
    let p2 = parse_checkpoint_anchor(&j).unwrap();
    assert_eq!((p2.0, p2.2), (3, Some([0xbb; 32])));
    let bad = format!(r#"{{"position":1,"head":"{h}","stateDigest":"bad"}}"#);
    assert!(parse_checkpoint_anchor(&bad).is_none());
    assert!(parse_checkpoint_anchor("not-an-anchor").is_none());
    assert_eq!(strip_pairing_uri_prefix("LODY://PAIR/abc-123 "), "abc-123");
    let u = "lody://e2ee/pair?x=1&code=xyz";
    assert_eq!(strip_pairing_uri_prefix(u), "xyz");
    assert_eq!(strip_pairing_uri_prefix("raw"), "raw");
    // Multi-byte UTF-8 straddling ASCII prefix byte length must not panic.
    let utf8_boundary = "lody://pai\u{00e9}/abc";
    assert_eq!(strip_pairing_uri_prefix(utf8_boundary), utf8_boundary);
    assert_eq!(
        strip_pairing_uri_prefix("lody://e2ee/pai\u{4e2d}"),
        "lody://e2ee/pai\u{4e2d}"
    );
    let rp = rp_id_from_locator("HTTPS://Lody.Example:8443/v").unwrap();
    assert_eq!(rp, "lody.example");
    assert!(rp_id_from_locator("not-a-url").is_err());
    let kdf = parse_kdf_params(&json!({})).unwrap();
    assert_eq!((kdf.m_cost_kib, kdf.t_cost, kdf.p_cost), (65_536, 3, 1));
}

#[test]
fn recovery_bundle_v2_roundtrip_and_failure_contracts() {
    let (gh, dev, pw) = ("11".repeat(32), "22".repeat(32), "correct horse battery");
    let payload = json!({
        "workspaceId": "ws", "genesisHash": gh, "deviceId": dev,
        "deviceCredential": "33".repeat(32),
        "epochKeys": [{"epoch": 0, "keyHex": "44".repeat(32)}],
    });
    for bad_pw in [None, Some(""), Some("   "), Some("too-short")] {
        let err = seal_recovery_bundle_json("ws", &gh, &dev, &payload, bad_pw).unwrap_err();
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert!(err.message.contains("invalid_params"));
    }
    let (b, fname) = seal_recovery_bundle_json("ws", &gh, &dev, &payload, Some(pw)).unwrap();
    assert_eq!(fname, "lody-recovery-ws.json");
    let opened = open_recovery_bundle_json(&b, pw).unwrap();
    assert_eq!(opened["deviceCredential"], json!("33".repeat(32)));
    assert_eq!(opened["epochKeys"][0]["keyHex"], json!("44".repeat(32)));
    assert_eq!(
        open_recovery_bundle_json(&b, "bad").unwrap_err().kind,
        PortErrorKind::Forbidden
    );
    let mut weak: Value = serde_json::from_str(&b).unwrap();
    weak["kdf"]["iterations"] = json!(5000);
    assert!(
        open_recovery_bundle_json(&weak.to_string(), pw)
            .unwrap_err()
            .message
            .contains("weak_kdf")
    );
    let mut expensive: Value = serde_json::from_str(&b).unwrap();
    expensive["kdf"]["iterations"] = json!(MAX_RECOVERY_PBKDF2_ITERATIONS + 1);
    let exp_err = open_recovery_bundle_json(&expensive.to_string(), pw).unwrap_err();
    assert_eq!(exp_err.kind, PortErrorKind::InvalidInput);
    assert!(exp_err.message.contains("kdf_too_expensive"));
    let mut tampered: Value = serde_json::from_str(&b).unwrap();
    tampered["workspaceId"] = json!("other");
    let err = open_recovery_bundle_json(&tampered.to_string(), pw).unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Forbidden);
}

#[derive(Default)]
struct InMemoryVaultState {
    entries: HashMap<(String, String), Value>,
    indexes: HashMap<String, (u64, Value)>,
    current: Option<String>,
    replacing: Option<String>,
    workspaces_reply: Value,
}

struct InMemoryVaultCloud {
    state: SyncMutex<InMemoryVaultState>,
}

#[async_trait]
impl E2eeCloudRpcPort for InMemoryVaultCloud {
    async fn call_e2ee_endpoint(&self, endpoint: Ep) -> PortResult<Value> {
        let mut st = self.state.lock();
        match endpoint {
            Ep::E2eeRecoveryVaultHasAccountVault => Ok(json!({ "exists": st.current.is_some() })),
            Ep::E2eeRecoveryVaultReplacementState => Ok(json!({
                "current": st.current,
                "replacing": st.replacing,
            })),
            Ep::E2eeRecoveryVaultReserveReplacementVault { vault_id } => {
                st.replacing = Some(vault_id);
                Ok(json!({ "ok": true }))
            }
            Ep::E2eeRecoveryVaultPutImmutable { vault_id, entry } => {
                let id = entry.entry_id.clone();
                let val = serde_json::to_value(entry).unwrap();
                st.entries.insert((vault_id.clone(), id), val);
                if st.current.is_none() && st.replacing.as_deref() != Some(vault_id.as_str()) {
                    st.current = Some(vault_id);
                }
                Ok(json!({ "ok": true }))
            }
            Ep::E2eeRecoveryVaultCompareAndSwapIndex {
                vault_id,
                expected,
                next,
                ..
            } => {
                let cur_rev = st.indexes.get(&vault_id).map(|(rev, _)| *rev);
                let exp_rev = expected.map(|p| p.revision);
                if cur_rev != exp_rev {
                    return Ok(json!({ "outcome": "conflict" }));
                }
                let next_rev = next.revision;
                let val = serde_json::to_value(next).unwrap();
                st.indexes.insert(vault_id, (next_rev, val));
                Ok(json!({ "outcome": "committed" }))
            }
            Ep::E2eeRecoveryVaultReadEntry { vault_id, entry_id } => Ok(st
                .entries
                .get(&(vault_id, entry_id))
                .cloned()
                .unwrap_or(Value::Null)),
            Ep::E2eeRecoveryVaultReadIndex { vault_id } => Ok(st
                .indexes
                .get(&vault_id)
                .map(|(_, v)| v.clone())
                .unwrap_or(Value::Null)),
            Ep::E2eeRecoveryVaultDeleteUnreferenced {
                vault_id, entry_id, ..
            } => {
                st.entries.remove(&(vault_id, entry_id));
                Ok(json!({ "ok": true }))
            }
            Ep::E2eeRecoveryVaultFinishReplacement { new_vault_id, .. } => {
                st.current = Some(new_vault_id);
                st.replacing = None;
                Ok(json!({ "ok": true }))
            }
            Ep::E2eeMembersWorkspaces => Ok(st.workspaces_reply.clone()),
            other => Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("unexpected test endpoint: {other:?}"),
            )),
        }
    }
}

#[test]
fn recovery_core_error_passkey_and_event_contracts() {
    assert_eq!(
        CloudVaultOpenError::MissingFileSlot.into_s5_err().kind,
        PortErrorKind::NotFound
    );
    assert_eq!(
        CloudVaultOpenError::MissingIndex.into_s5_err().kind,
        PortErrorKind::NotFound
    );
    assert_eq!(
        CloudVaultOpenError::MissingPasskeyWrap.into_s5_err().kind,
        PortErrorKind::NotFound
    );
    assert_eq!(
        CloudVaultOpenError::Vault(VaultError::AuthenticationFailed)
            .into_s5_err()
            .kind,
        PortErrorKind::Forbidden
    );
    let passthrough = CloudVaultOpenError::Cloud(unavail("network down")).into_s5_err();
    assert_eq!(passthrough.kind, PortErrorKind::Unavailable);
    assert_eq!(passthrough.message, "network down");

    let cred_raw = b"passkey-cred-id-bytes";
    assert_eq!(encode_cred_id_b64(cred_raw), "cGFzc2tleS1jcmVkLWlkLWJ5dGVz");
    let (cred_b64, reg, prf_opt) =
        verify_enrolled_passkey_parts(cred_raw, true, true, Some([9u8; 32]), map_vault_err)
            .unwrap();
    assert_eq!(reg.credential_id(), cred_b64);
    assert_eq!(prf_opt.unwrap().credential_id(), cred_b64);
    let (_b64, _reg, missing_prf) =
        verify_enrolled_passkey_parts(cred_raw, true, true, None, map_vault_err).unwrap();
    assert!(missing_prf.is_none());
    assert_eq!(
        verify_enrolled_passkey_parts(cred_raw, false, true, Some([9u8; 32]), map_vault_err)
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );
    assert!(verify_passkey_prf_bytes(&cred_b64, false, [1u8; 32]).is_err());

    let events = parse_account_security_events(&json!({
        "events": [
            { "id": "ev-1", "kind": "vault_replacement_reserved", "occurredAt": 1234 },
            { "kind": "personal_device_recovered" },
            { "missingKind": true }
        ]
    }));
    assert_eq!(
        events,
        vec![
            ("ev-1".into(), "vault_replacement_reserved".into(), 1234),
            (
                "personal_device_recovered:0:1".into(),
                "personal_device_recovered".into(),
                0
            ),
        ]
    );
    assert!(parse_account_security_events(&json!({})).is_empty());

    let valid_row = AccountE2eeWorkspaceRow {
        id: "w1".into(),
        name: "W1".into(),
        genesis_hash: Some("ab".repeat(32)),
        member_id_hint: None,
    };
    assert!(valid_row.parsed_genesis().is_some());
    let invalid_row = AccountE2eeWorkspaceRow {
        genesis_hash: Some("not-hex".into()),
        ..valid_row
    };
    assert!(invalid_row.parsed_genesis().is_none());
}

#[tokio::test]
async fn recovery_core_cloud_vault_lifecycle_and_password_wrap_contracts() {
    let cloud: Arc<dyn E2eeCloudRpcPort> = Arc::new(InMemoryVaultCloud {
        state: SyncMutex::new(InMemoryVaultState {
            workspaces_reply: json!({
                "workspaces": [
                    {
                        "id": "ws-e2ee",
                        "contentMode": "e2ee",
                        "genesisHash": "11".repeat(32),
                        "members": [
                            { "userId": "u-other", "membershipId": "22".repeat(16) },
                            { "user": { "id": "u-me" }, "id": "33".repeat(16) }
                        ]
                    },
                    {
                        "id": "ws-plain",
                        "name": "Plain",
                        "contentMode": "plaintext"
                    }
                ]
            }),
            ..Default::default()
        }),
    });
    let locator = "https://lody.example/recovery";
    let pw = Zeroizing::new("correct-horse-battery-staple".to_string());

    let rows = list_account_e2ee_workspaces(&cloud, Some("u-me"))
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "ws-e2ee");
    assert_eq!(rows[0].name, "ws-e2ee");
    assert_eq!(rows[0].member_id_hint, Some([0x33u8; 16]));

    assert!(!cloud_has_account_vault(&cloud).await.unwrap());
    let mut bundle = create_and_upload_vault(
        &cloud,
        locator,
        VaultCreateSpec::Password(pw.clone()),
        false,
        |_| Ok(()),
    )
    .await
    .map_err(CloudVaultOpenError::into_s5_err)
    .unwrap();
    assert!(matches!(
        bundle.as_cred(),
        Some(VaultUnlockCred::Password(_))
    ));
    assert!(cloud_has_account_vault(&cloud).await.unwrap());
    assert_eq!(
        cloud_replacement_state(&cloud).await.unwrap(),
        (Some(bundle.vault_id.clone()), None)
    );
    assert_eq!(
        probe_cloud_vault_slots(&cloud, &bundle.vault_id, true, true)
            .await
            .unwrap(),
        (false, true)
    );

    let wrong = open_cloud_vault(
        &cloud,
        &bundle.vault_id,
        locator,
        &VaultUnlockCred::Password("wrong-password-long-enough"),
    )
    .await;
    assert!(matches!(
        wrong,
        Err(CloudVaultOpenError::Vault(VaultError::AuthenticationFailed))
    ));
    let missing_file = open_cloud_vault(
        &cloud,
        &bundle.vault_id,
        locator,
        &VaultUnlockCred::File(b"not-present"),
    )
    .await;
    assert!(matches!(
        missing_file,
        Err(CloudVaultOpenError::MissingFileSlot)
    ));
    let missing_vault = open_cloud_vault(
        &cloud,
        "missing-vault",
        locator,
        &VaultUnlockCred::Password(&pw),
    )
    .await;
    assert!(matches!(
        missing_vault,
        Err(CloudVaultOpenError::MissingIndex)
    ));

    // Only password method exists -> removing password fails with LastMethod.
    let last_err = vault_remove_slot_and_cas(&cloud, &mut bundle.vault, None).await;
    assert!(matches!(
        last_err,
        Err(CloudVaultOpenError::Vault(VaultError::LastMethod))
    ));

    // Add recovery file, update password (bumping password wrap generation), then remove password.
    let mut persisted_file = Vec::new();
    let file_bytes = create_and_upload_recovery_file(&cloud, &mut bundle.vault, |bytes| {
        persisted_file = bytes.to_vec();
        Ok(())
    })
    .await
    .map_err(CloudVaultOpenError::into_s5_err)
    .unwrap();
    assert_eq!(persisted_file, file_bytes.as_slice());

    let new_pw = "second-correct-horse-battery-staple";
    vault_set_password_and_upload(&cloud, &mut bundle.vault, new_pw)
        .await
        .map_err(CloudVaultOpenError::into_s5_err)
        .unwrap();
    let opened_pw = open_cloud_vault(
        &cloud,
        &bundle.vault_id,
        locator,
        &VaultUnlockCred::Password(new_pw),
    )
    .await
    .map_err(CloudVaultOpenError::into_s5_err)
    .unwrap();
    assert!(opened_pw.has_recovery_file());
    let reopened_by_file = open_cloud_vault(
        &cloud,
        &bundle.vault_id,
        locator,
        &VaultUnlockCred::File(&file_bytes),
    )
    .await
    .map_err(CloudVaultOpenError::into_s5_err)
    .unwrap();
    assert_eq!(reopened_by_file.vault_id(), bundle.vault_id);

    drop(
        vault_remove_slot_and_cas(&cloud, &mut bundle.vault, None)
            .await
            .map_err(CloudVaultOpenError::into_s5_err)
            .unwrap(),
    );
    let _bundle_ref = VaultCredBundle {
        vault_id: bundle.vault_id.clone(),
        vault: reopened_by_file,
        file: Some(file_bytes),
        password: None,
        prf: None,
    };
}
