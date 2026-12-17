use async_trait::async_trait;
use lody_core::e2ee::machine_custody::{
    CustodyProtection, MACHINE_CUSTODY_PROVIDER_ID, MACHINE_KEYRING_SERVICE, MachineCustody,
    MachineCustodyConfig, MachineKekCustody, MachineKekCustodyError, OsKeyringDriver,
    SubprocessOsKeyringDriver, WrappedKekBlob,
};
use lody_core::e2ee::machine_pairing::{
    CHECKPOINT_INTERVAL, KeyBundle, LOCAL_E2EE_PAIRING_PATH, LOCAL_E2EE_RESET_PATH,
    LocalE2eeActivateRequestV2, LocalE2eeActivateResponse, LocalE2eeErrorCode,
    LocalE2eeFailureResponse, LocalE2eePairingRequestV2, LocalE2eePrepareReplyV2,
    LocalE2eePrepareRequestV2, LocalE2eePrepareResponseV2, LocalE2eePrepareSupersededResponse,
    LocalE2eeResetRequest, LocalE2eeResetResponse, MachineBootstrapV2, MachineKeyProtection,
    REMOTE_MACHINE_MAX_EVIDENCE_BYTES, RemoteMachineCommandV2, RemoteMachineOfferContext,
    RemoteMachineOfferV2, RemoteMachinePairingState, RemoteMachineStatusV2,
    UnsignedMachineBootstrapV2, UnsignedRemoteMachineOfferV2, encode_machine_possession_evidence,
    remote_machine_claim_mac_v1, verify_remote_machine_claim_mac_v1,
};
use lody_core::e2ee::retained_binding::{
    RETAINED_BINDING_MAX_BYTES, RetainedBinding, RetainedModeVerdict,
    assert_retained_e2ee_mode_allows_open, binding_path, classify_retained_e2ee_mode,
    delete_retained_binding, identity_directory, read_retained_binding, write_retained_binding,
};
use lody_ports::PortErrorKind;
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::pq_sig::{P384_PK_LEN, SignatureSeed};
use loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;
use zeroize::Zeroizing;

#[cfg(unix)]
use std::os::unix::fs::{PermissionsExt, symlink};

fn block_on_ready<F: Future>(fut: F) -> F::Output {
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    let mut pinned = std::pin::pin!(fut);
    match pinned.as_mut().poll(&mut cx) {
        Poll::Ready(val) => val,
        Poll::Pending => panic!("unexpected Pending future in synchronous test harness"),
    }
}

struct TestTempDir {
    path: PathBuf,
}

impl TestTempDir {
    fn new(prefix: &str) -> Self {
        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).expect("csprng");
        let path =
            std::env::temp_dir().join(format!("lody-core-test-{prefix}-{}", hex::encode(rnd)));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_dir_all(&self.path) {
            drop(err);
        }
    }
}

fn make_device_identity(seed_byte: u8) -> (SignatureSeed, KeyBundle, [u8; 32], [u8; P384_PK_LEN]) {
    let secrets = NodeDeviceSecrets {
        transport_seed: [seed_byte; 32],
        encryption_seed: [seed_byte.wrapping_add(1); 32],
        signature_seed: [seed_byte.wrapping_add(2); 32],
    };
    let id = secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive identity");
    let bundle = KeyBundle {
        control_public_key: id.control_public_key,
        signing_public_key: id.signing_public_key,
        encryption_public_key: id.encryption_public_key,
        transport_public_key: id.transport_public_key,
    };
    (
        SignatureSeed::from_bytes(secrets.signature_seed),
        bundle,
        id.device_id,
        id.signing_public_key,
    )
}

#[test]
fn local_pairing_v2_json_roundtrip_evidence_binding_and_checkpoint_guards() {
    assert_eq!(LOCAL_E2EE_PAIRING_PATH, "/e2ee/pairing");
    assert_eq!(LOCAL_E2EE_RESET_PATH, "/e2ee/reset-identity");
    assert_eq!(CHECKPOINT_INTERVAL, 129);

    let (_approver_seed, _approver_bundle, approver_device_id, approver_pk) =
        make_device_identity(0x10);
    let (machine_seed, machine_bundle, machine_device_id, machine_pk) = make_device_identity(0x40);

    let genesis = [0x11u8; 32];
    let checkpoint_hash = [0x22u8; 32];
    let membership_id = [0x33u8; 16];
    let pairing_session_id = [0x44u8; 16];
    let credential_hash = [0x55u8; 32];

    // 1. LocalE2eePrepareRequestV2 JSON roundtrip (both non-zero checkpoint and checkpoint=0)
    let prep = LocalE2eePrepareRequestV2 {
        machine_id: "machine/ts-é".to_string(),
        account_id: "acct_01TEST".to_string(),
        workspace_id: "ws_01TEST".to_string(),
        genesis_hash: genesis,
        approver_device_id,
        approver_signing_public_key: approver_pk,
        checkpoint_position: 258,
        checkpoint_hash,
        membership_id,
        pairing_session_id,
    };
    let prep_json = serde_json::to_value(&prep).expect("serialize prepare req");
    assert_eq!(prep_json["version"], 2);
    assert_eq!(prep_json["type"], "prepare");
    let prep_rt: LocalE2eePrepareRequestV2 =
        serde_json::from_value(prep_json.clone()).expect("deserialize prepare req");
    assert_eq!(prep_rt, prep);
    let union_req: LocalE2eePairingRequestV2 =
        serde_json::from_value(prep_json.clone()).expect("union prepare");
    assert!(matches!(union_req, LocalE2eePairingRequestV2::Prepare(_)));

    // Checkpoint position 0 requires checkpointHash == genesisHash
    let at_genesis = LocalE2eePrepareRequestV2 {
        checkpoint_position: 0,
        checkpoint_hash: genesis,
        ..prep.clone()
    };
    let at_genesis_json = serde_json::to_value(&at_genesis).expect("serialize genesis checkpoint");
    assert_eq!(
        serde_json::from_value::<LocalE2eePrepareRequestV2>(at_genesis_json).expect("valid"),
        at_genesis
    );

    // Reject illegal checkpointPosition (not % 129, negative, > MAX_SAFE_INTEGER, or pos=0 mismatch)
    for bad_pos in [json!(1), json!(130), json!(-129), json!(1u64 << 53)] {
        let mut bad = prep_json.clone();
        bad["checkpointPosition"] = bad_pos;
        assert!(
            serde_json::from_value::<LocalE2eePrepareRequestV2>(bad).is_err(),
            "illegal checkpointPosition must be rejected"
        );
    }
    let mut bad_zero = prep_json.clone();
    bad_zero["checkpointPosition"] = json!(0);
    assert!(
        serde_json::from_value::<LocalE2eePrepareRequestV2>(bad_zero).is_err(),
        "checkpointPosition=0 with checkpointHash != genesisHash must be rejected"
    );

    // Reject invalid P-384 key (wrong length or non-curve bytes)
    let mut bad_pk = prep_json.clone();
    bad_pk["approverSigningPublicKey"] = json!("33".repeat(48));
    assert!(serde_json::from_value::<LocalE2eePrepareRequestV2>(bad_pk).is_err());

    // 2. Generate and verify possess/v3 evidence & bindingSignature
    let (evidence, _digest) = encode_machine_possession_evidence(
        genesis,
        membership_id,
        machine_bundle.clone(),
        "machine/ts-é".to_string(),
        &machine_seed,
        &ProtocolProfile::LODY_V1,
    )
    .expect("encode possess/v3");
    assert!(!evidence.is_empty() && evidence.len() <= REMOTE_MACHINE_MAX_EVIDENCE_BYTES);

    let resp = LocalE2eePrepareResponseV2::build_signed(
        "machine/ts-é".to_string(),
        genesis,
        membership_id,
        pairing_session_id,
        machine_bundle,
        credential_hash,
        MachineKeyProtection::OsKeystore,
        &machine_seed,
        &ProtocolProfile::LODY_V1,
    )
    .expect("build signed prepare response");
    assert_eq!(resp.device_id, machine_device_id);

    // JSON roundtrip
    let resp_json = serde_json::to_value(&resp).expect("serialize prepare resp");
    assert_eq!(resp_json["ok"], true);
    assert_eq!(resp_json["version"], 2);
    assert_eq!(resp_json["type"], "prepare");
    assert_eq!(resp_json["protection"], "os-keystore");
    let resp_rt: LocalE2eePrepareResponseV2 =
        serde_json::from_value(resp_json.clone()).expect("deserialize prepare resp");
    assert_eq!(resp_rt, resp);

    // Verify possession evidence & binding signature
    resp_rt
        .verify_possession_evidence(&ProtocolProfile::LODY_V1)
        .expect("valid possess/v3");
    resp_rt
        .verify_binding_signature(genesis, &machine_pk)
        .expect("valid bindingSignature");

    // Redacted Debug never leaks raw evidence or signature
    let debug_str = format!("{resp_rt:?}");
    assert!(debug_str.contains("[REDACTED"));
    assert!(!debug_str.contains(&hex::encode(resp_rt.binding_signature)));

    // Tamper possess/v3 -> rejected
    let mut tampered_ev = resp_rt.clone();
    let last = tampered_ev.possession_evidence.len() - 1;
    tampered_ev.possession_evidence[last] ^= 0xff;
    assert!(
        tampered_ev
            .verify_possession_evidence(&ProtocolProfile::LODY_V1)
            .is_err(),
        "tampered possess/v3 must fail"
    );

    // Reject oversized > 16 KiB possessionEvidenceHex on wire
    let mut oversize = resp_json;
    oversize["possessionEvidenceHex"] = json!("aa".repeat(REMOTE_MACHINE_MAX_EVIDENCE_BYTES + 1));
    assert!(serde_json::from_value::<LocalE2eePrepareResponseV2>(oversize).is_err());

    // Tamper bindingSignature or genesis or credentialHash -> rejected
    let mut tampered_sig = resp_rt.clone();
    tampered_sig.binding_signature[0] ^= 0x01;
    assert_eq!(
        tampered_sig
            .verify_binding_signature(genesis, &machine_pk)
            .expect_err("tampered bindingSignature must fail")
            .kind,
        PortErrorKind::Unauthorized
    );
    assert_eq!(
        resp_rt
            .verify_binding_signature([0x99u8; 32], &machine_pk)
            .expect_err("wrong genesis must fail")
            .kind,
        PortErrorKind::Unauthorized
    );

    // 3. Activate request anchor match & superseded response & reset request & error codes
    let activate = LocalE2eeActivateRequestV2 {
        machine_id: prep.machine_id.clone(),
        account_id: prep.account_id.clone(),
        workspace_id: prep.workspace_id.clone(),
        genesis_hash: prep.genesis_hash,
        approver_device_id: prep.approver_device_id,
        approver_signing_public_key: prep.approver_signing_public_key,
        checkpoint_position: prep.checkpoint_position,
        checkpoint_hash: prep.checkpoint_hash,
        pairing_session_id: prep.pairing_session_id,
        machine_device_id,
    };
    let act_json = serde_json::to_value(&activate).expect("serialize activate");
    let act_rt: LocalE2eeActivateRequestV2 =
        serde_json::from_value(act_json).expect("deserialize activate");
    act_rt
        .verify_matches_prepared(&prep, &machine_device_id)
        .expect("matching activate");

    let mut mismatched_act = act_rt.clone();
    mismatched_act.checkpoint_position = 387;
    assert_eq!(
        mismatched_act
            .verify_matches_prepared(&prep, &machine_device_id)
            .expect_err("checkpoint drift must fail")
            .kind,
        PortErrorKind::Conflict
    );

    let superseded = LocalE2eePrepareReplyV2::Superseded(LocalE2eePrepareSupersededResponse {
        machine_id: "machine-1".to_string(),
        pairing_session_id,
    });
    let sup_json = serde_json::to_value(&superseded).expect("serialize superseded");
    assert_eq!(sup_json["type"], "prepare-superseded");
    assert_eq!(
        serde_json::from_value::<LocalE2eePrepareReplyV2>(sup_json).expect("superseded rt"),
        superseded
    );

    let act_ok_json = serde_json::to_value(LocalE2eeActivateResponse).expect("activate ok");
    assert_eq!(act_ok_json, json!({ "ok": true, "type": "activate" }));

    let reset_req = LocalE2eeResetRequest {
        machine_id: "machine-1".to_string(),
        account_id: "acct_01TEST".to_string(),
        workspace_id: "ws_01TEST".to_string(),
        reset_id: "550e8400-e29b-41d4-a716-446655440000".to_string(),
    };
    let reset_json = serde_json::to_value(&reset_req).expect("reset req");
    assert_eq!(
        serde_json::from_value::<LocalE2eeResetRequest>(reset_json).expect("reset rt"),
        reset_req
    );
    let reset_resp = LocalE2eeResetResponse {
        reset_id: reset_req.reset_id.clone(),
        archive: Some("archive-01".to_string()),
    };
    assert_eq!(
        serde_json::from_value::<LocalE2eeResetResponse>(
            serde_json::to_value(&reset_resp).expect("ser")
        )
        .expect("de"),
        reset_resp
    );

    for (code, expected_wire) in [
        (LocalE2eeErrorCode::Permissions, "e2ee_permissions"),
        (LocalE2eeErrorCode::IdentityLost, "e2ee_identity-lost"),
        (LocalE2eeErrorCode::Corrupt, "e2ee_corrupt"),
        (LocalE2eeErrorCode::Conflict, "e2ee_conflict"),
        (LocalE2eeErrorCode::Unavailable, "e2ee_unavailable"),
        (LocalE2eeErrorCode::IdentityBusyHyphen, "e2ee_identity-busy"),
        (LocalE2eeErrorCode::BindingConflict, "e2ee_binding_conflict"),
        (LocalE2eeErrorCode::IdentityBusy, "e2ee_identity_busy"),
        (
            LocalE2eeErrorCode::AccountUnavailable,
            "e2ee_account_unavailable",
        ),
        (LocalE2eeErrorCode::DeviceRevoked, "e2ee_device_revoked"),
        (LocalE2eeErrorCode::MachineMismatch, "e2ee_machine_mismatch"),
        (LocalE2eeErrorCode::InvalidInput, "e2ee_invalid_input"),
        (LocalE2eeErrorCode::InvalidResponse, "e2ee_invalid_response"),
        (
            LocalE2eeErrorCode::PairingUnavailable,
            "e2ee_pairing_unavailable",
        ),
    ] {
        let failure = LocalE2eeFailureResponse { error: code };
        let val = serde_json::to_value(failure).expect("ser error");
        assert_eq!(val, json!({ "ok": false, "error": expected_wire }));
        let parsed: LocalE2eeFailureResponse = serde_json::from_value(val).expect("de error");
        assert_eq!(parsed.error, code);
    }
}

#[test]
fn remote_pairing_v2_claim_mac_offer_command_and_bootstrap_roundtrip_and_tamper_rejection() {
    let (approver_seed, _approver_bundle, approver_device_id, _approver_pk) =
        make_device_identity(0x10);
    let (machine_seed, machine_bundle, machine_device_id, machine_pk) = make_device_identity(0x40);

    let genesis_hash = [0xaa; 32];
    let membership_id = [0xbb; 16];
    let checkpoint_hash = [0xdd; 32];
    let pairing_session_id = [0xee; 16];
    let token = [0x12; 32];
    let claim_secret = [0xcd; 32];
    let credential_hash = [0x77; 32];

    let offer = RemoteMachineOfferV2::sign(
        UnsignedRemoteMachineOfferV2 {
            version: 2,
            account_id: "acct_01REMOTE".to_string(),
            workspace_id: "ws_01REMOTE".to_string(),
            genesis_hash,
            membership_id,
            approver_device_id,
            approver_signing_public_key: _approver_pk,
            checkpoint_position: 258,
            checkpoint_hash,
            pairing_session_id,
            deployment_url: "https://api.lody.test".to_string(),
            ingress_url: "https://streams.lody.test".to_string(),
            expires_at: 1_900_000_000_000,
            token,
        },
        &approver_seed,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign remote offer");

    let cmd = RemoteMachineCommandV2 {
        offer: offer.clone(),
        claim_secret: Some(claim_secret),
    };
    let encoded = cmd.encode_payload().expect("encode command");
    let decoded = RemoteMachineCommandV2::decode_payload(&encoded).expect("decode command");
    assert_eq!(decoded, cmd);

    offer
        .verify_for_context(&RemoteMachineOfferContext {
            expected_account_id: Some("acct_01REMOTE"),
            expected_workspace_id: Some("ws_01REMOTE"),
            pinned_genesis_hash: Some(genesis_hash),
            now_epoch_ms: offer.expires_at - 1,
        })
        .expect("offer valid in context");
    assert_eq!(
        offer
            .verify_for_context(&RemoteMachineOfferContext {
                expected_account_id: Some("acct_01REMOTE"),
                expected_workspace_id: Some("ws_01REMOTE"),
                pinned_genesis_hash: Some([0xff; 32]),
                now_epoch_ms: offer.expires_at - 1,
            })
            .expect_err("pinned genesis mismatch")
            .kind,
        PortErrorKind::Conflict
    );

    let material = LocalE2eePrepareResponseV2::build_signed(
        "machine/remote-1".to_string(),
        genesis_hash,
        membership_id,
        pairing_session_id,
        machine_bundle,
        credential_hash,
        MachineKeyProtection::File,
        &machine_seed,
        &ProtocolProfile::LODY_V1,
    )
    .expect("build material");

    let mac =
        remote_machine_claim_mac_v1(&claim_secret, &pairing_session_id, &genesis_hash, &material)
            .expect("compute claimMac");
    assert!(
        verify_remote_machine_claim_mac_v1(
            &claim_secret,
            &pairing_session_id,
            &genesis_hash,
            &material,
            &mac,
        )
        .expect("verify claimMac")
    );

    // Reject tampered MAC, wrong claimSecret, wrong genesisHash, or tampered material
    let mut bad_mac = mac;
    bad_mac[0] ^= 0xff;
    assert!(
        !verify_remote_machine_claim_mac_v1(
            &claim_secret,
            &pairing_session_id,
            &genesis_hash,
            &material,
            &bad_mac,
        )
        .expect("tampered mac")
    );
    assert!(
        !verify_remote_machine_claim_mac_v1(
            &[0x00; 32],
            &pairing_session_id,
            &genesis_hash,
            &material,
            &mac,
        )
        .expect("wrong secret")
    );
    assert!(
        !verify_remote_machine_claim_mac_v1(
            &claim_secret,
            &pairing_session_id,
            &[0x99; 32],
            &material,
            &mac,
        )
        .expect("wrong genesis")
    );
    let mut tampered_material = material.clone();
    tampered_material.machine_id = "machine/evil".to_string();
    assert!(
        !verify_remote_machine_claim_mac_v1(
            &claim_secret,
            &pairing_session_id,
            &genesis_hash,
            &tampered_material,
            &mac,
        )
        .expect("tampered material")
    );

    // RemoteMachineStatusV2 claimMac verification
    let status = RemoteMachineStatusV2 {
        pairing_session_id,
        status: RemoteMachinePairingState::Claimed,
        expires_at: 1_900_000_000_000,
        material: Some(material.clone()),
        no_admission_reserved: Some(false),
        location: None,
        claim_mac: Some(mac),
    };
    status
        .verify_claim_mac(&claim_secret, &genesis_hash)
        .expect("status claimMac verifies");
    assert_eq!(
        status
            .verify_claim_mac(&claim_secret, &[0x01; 32])
            .expect_err("wrong genesis")
            .kind,
        PortErrorKind::Unauthorized
    );

    // Confirmation summary matches 8 groups of 8 hex chars
    let summary = offer.summary(&material).expect("summary");
    let groups: Vec<&str> = summary.split(' ').collect();
    assert_eq!(groups.len(), 8);
    assert!(groups.iter().all(|g| g.len() == 8));

    // MachineBootstrapV2 sign, JSON roundtrip, and tamper rejection
    let bootstrap = MachineBootstrapV2::sign(
        UnsignedMachineBootstrapV2 {
            account_id: "acct_01REMOTE".to_string(),
            workspace_id: "ws_01REMOTE".to_string(),
            genesis_hash,
            device_id: machine_device_id,
            machine_id: "machine/remote-1".to_string(),
            deployment_url: "https://api.lody.test".to_string(),
            ingress_url: Some("https://streams.lody.test".to_string()),
        },
        &machine_seed,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign bootstrap");
    let boot_json = serde_json::to_value(&bootstrap).expect("ser bootstrap");
    let boot_rt = MachineBootstrapV2::verify_from_json_value(boot_json.clone(), &machine_pk)
        .expect("verify bootstrap");
    assert_eq!(boot_rt, bootstrap);

    let mut tampered_boot = boot_json;
    tampered_boot["deploymentUrl"] = json!("https://attacker.test");
    assert!(MachineBootstrapV2::verify_from_json_value(tampered_boot, &machine_pk).is_err());
}

#[test]
fn retained_binding_covers_all_four_states_permissions_traversal_and_symlinks() {
    let dir = TestTempDir::new("retained-binding");
    let account_id = "acct_01BIND";
    let workspace_id = "ws_01BIND";
    let genesis_hex = "ab".repeat(32);

    // Path traversal rejection
    for bad_ws in ["../escape", "ws/sub", "ws\\sub", "", "a.b"] {
        assert_eq!(
            identity_directory(dir.path(), account_id, bad_ws)
                .expect_err("traversal must be rejected")
                .kind,
            PortErrorKind::InvalidInput
        );
    }
    assert_eq!(
        binding_path(dir.path(), "", workspace_id)
            .expect_err("empty account_id must be rejected")
            .kind,
        PortErrorKind::InvalidInput
    );

    // State 1: NoBinding
    assert_eq!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None
        ),
        RetainedModeVerdict::NoBinding
    );
    assert_retained_e2ee_mode_allows_open(
        dir.path(),
        account_id,
        workspace_id,
        Some("plaintext"),
        None,
    )
    .expect("no binding allows plaintext");

    // Atomic write & layout verification
    let expected_path = binding_path(dir.path(), account_id, workspace_id).expect("path");
    let expected_acct_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    assert_eq!(
        expected_path,
        dir.path()
            .join("e2ee")
            .join(&expected_acct_hash)
            .join(workspace_id)
            .join("binding.json")
    );
    let binding = RetainedBinding {
        workspace_id: workspace_id.to_string(),
        genesis_hash: genesis_hex.clone(),
        genesis_record_hex: None,
    };
    write_retained_binding(dir.path(), account_id, &binding).expect("write binding");

    #[cfg(unix)]
    {
        let dir_mode = fs::metadata(expected_path.parent().expect("ws dir"))
            .expect("stat dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
        let file_mode = fs::metadata(&expected_path)
            .expect("stat file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o600);
    }

    assert_eq!(
        read_retained_binding(dir.path(), account_id, workspace_id).expect("read"),
        Some(binding)
    );

    // State 2: Consistent
    assert_eq!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("e2ee"),
            Some(&genesis_hex),
        ),
        RetainedModeVerdict::Consistent
    );
    assert_retained_e2ee_mode_allows_open(
        dir.path(),
        account_id,
        workspace_id,
        Some("e2ee"),
        Some(&genesis_hex),
    )
    .expect("consistent allows open");

    // State 3: Conflict (cloud downgrade to plaintext OR different genesis OR missing mode)
    assert_eq!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None,
        ),
        RetainedModeVerdict::Conflict {
            retained_genesis: genesis_hex.clone(),
            listed_mode: Some("plaintext".to_string()),
            listed_genesis: None,
        }
    );
    assert_eq!(
        assert_retained_e2ee_mode_allows_open(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None,
        )
        .expect_err("downgrade blocked")
        .kind,
        PortErrorKind::Conflict
    );
    let other_genesis = "cd".repeat(32);
    assert_eq!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("e2ee"),
            Some(&other_genesis),
        ),
        RetainedModeVerdict::Conflict {
            retained_genesis: genesis_hex,
            listed_mode: Some("e2ee".to_string()),
            listed_genesis: Some(other_genesis),
        }
    );

    // State 4a: Unreadable (corrupt JSON)
    fs::write(&expected_path, b"{not json").expect("corrupt write");
    assert!(matches!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None
        ),
        RetainedModeVerdict::Unreadable { .. }
    ));
    assert!(
        assert_retained_e2ee_mode_allows_open(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None,
        )
        .is_err()
    );

    // State 4b: Unreadable (> 18,000 byte limit)
    let oversized = format!(
        "{{\"workspaceId\":\"{workspace_id}\",\"genesisHash\":\"{}\",\"pad\":\"{}\"}}",
        "ab".repeat(32),
        "x".repeat(RETAINED_BINDING_MAX_BYTES)
    );
    fs::write(&expected_path, oversized.as_bytes()).expect("oversized write");
    assert!(matches!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None
        ),
        RetainedModeVerdict::Unreadable { .. }
    ));

    // Safe delete & symlink rejection
    assert!(delete_retained_binding(dir.path(), account_id, workspace_id).expect("delete"));
    assert!(!delete_retained_binding(dir.path(), account_id, workspace_id).expect("idempotent"));
    assert_eq!(
        classify_retained_e2ee_mode(
            dir.path(),
            account_id,
            workspace_id,
            Some("plaintext"),
            None
        ),
        RetainedModeVerdict::NoBinding
    );

    #[cfg(unix)]
    {
        let decoy = dir.path().join("decoy-binding.json");
        fs::write(
            &decoy,
            format!(
                "{{\"workspaceId\":\"{workspace_id}\",\"genesisHash\":\"{}\"}}",
                "ab".repeat(32)
            ),
        )
        .expect("decoy");
        symlink(&decoy, &expected_path).expect("create symlink");
        assert!(matches!(
            classify_retained_e2ee_mode(
                dir.path(),
                account_id,
                workspace_id,
                Some("plaintext"),
                None,
            ),
            RetainedModeVerdict::Unreadable { .. }
        ));
        assert!(
            read_retained_binding(dir.path(), account_id, workspace_id).is_err(),
            "read must reject symlink"
        );
        assert!(
            delete_retained_binding(dir.path(), account_id, workspace_id).is_err(),
            "delete must refuse symlink"
        );
        fs::remove_file(&expected_path).expect("unlink symlink");
    }
}

#[derive(Default)]
struct MockKeyringState {
    entries: Mutex<BTreeMap<(String, String), Zeroizing<String>>>,
    fail_get: Mutex<bool>,
    fail_set: Mutex<bool>,
    get_calls: AtomicUsize,
    set_calls: AtomicUsize,
    delete_calls: AtomicUsize,
}

struct MockOsKeyringDriver {
    state: Arc<MockKeyringState>,
}

impl MockOsKeyringDriver {
    fn new() -> (Self, Arc<MockKeyringState>) {
        let state = Arc::new(MockKeyringState::default());
        (
            Self {
                state: Arc::clone(&state),
            },
            state,
        )
    }

    fn from_state(state: Arc<MockKeyringState>) -> Self {
        Self { state }
    }
}

#[async_trait]
impl OsKeyringDriver for MockOsKeyringDriver {
    async fn get_password(
        &self,
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<String>>, MachineKekCustodyError> {
        self.state.get_calls.fetch_add(1, Ordering::SeqCst);
        if *self.state.fail_get.lock().expect("lock") {
            return Err(MachineKekCustodyError::Unavailable(
                "mock OS keychain locked".to_string(),
            ));
        }
        let entries = self.state.entries.lock().expect("lock");
        Ok(entries
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    async fn set_password(
        &self,
        service: &str,
        account: &str,
        secret: &str,
    ) -> Result<(), MachineKekCustodyError> {
        self.state.set_calls.fetch_add(1, Ordering::SeqCst);
        if *self.state.fail_set.lock().expect("lock") {
            return Err(MachineKekCustodyError::Unavailable(
                "mock OS keychain write denied".to_string(),
            ));
        }
        let mut entries = self.state.entries.lock().expect("lock");
        entries.insert(
            (service.to_string(), account.to_string()),
            Zeroizing::new(secret.to_string()),
        );
        Ok(())
    }

    async fn delete_password(
        &self,
        service: &str,
        account: &str,
    ) -> Result<(), MachineKekCustodyError> {
        self.state.delete_calls.fetch_add(1, Ordering::SeqCst);
        let mut entries = self.state.entries.lock().expect("lock");
        entries.remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

#[cfg(target_os = "macos")]
#[test]
fn e2ee_macos_keychain_reopens_and_fails_closed_after_entry_loss() {
    use std::process::{Command, Stdio};

    struct Keychain(PathBuf);

    impl Drop for Keychain {
        fn drop(&mut self) {
            let deleted = Command::new("/usr/bin/security")
                .arg("delete-keychain")
                .arg(&self.0)
                .stdin(Stdio::null())
                .output();
            if !deleted.is_ok_and(|out| out.status.success()) && !std::thread::panicking() {
                panic!("could not delete temporary keychain");
            }
        }
    }

    let temp = TestTempDir::new("keychain");
    let path = temp.path().join("isolated machine.keychain");
    let driver = Arc::new(SubprocessOsKeyringDriver::with_keychain(&path).unwrap());
    let created = Command::new("/usr/bin/security")
        .args(["create-keychain", "-p", "synthetic-test-only"])
        .arg(&path)
        .stdin(Stdio::null())
        .output()
        .expect("run security create-keychain");
    assert!(
        created.status.success(),
        "create isolated keychain: {}",
        String::from_utf8_lossy(&created.stderr)
    );
    let _keychain = Keychain(path);

    let directory = temp.path().join("custody");
    let open = || {
        MachineCustody::new(MachineCustodyConfig {
            directory: directory.clone(),
            require_os_protection: false,
            remember_keyring: false,
            driver: driver.clone(),
        })
    };
    let aad = b"server|group|device";
    let key = [0x5a; 32];
    let wrapped = temp.path().join("wrapped");
    {
        let custody = open();
        let blob = block_on_ready(custody.wrap_kek("key", aad, &key)).expect("wrap");
        assert_eq!(
            custody.cached_protection(),
            Some(CustodyProtection::OsKeystore)
        );
        fs::write(&wrapped, blob.ciphertext).expect("persist wrapped bytes");
    }
    let blob = WrappedKekBlob {
        provider_id: MACHINE_CUSTODY_PROVIDER_ID.into(),
        ciphertext: fs::read(wrapped).unwrap(),
    };
    let account = hex::encode(Sha256::digest(directory.as_os_str().as_encoded_bytes()));
    // A duplicate add must leave the original wrapping key usable.
    assert!(
        block_on_ready(driver.set_password(MACHINE_KEYRING_SERVICE, &account, &"00".repeat(32)))
            .is_err()
    );
    {
        let reopened = open();
        let restored = block_on_ready(reopened.unwrap_kek("key", aad, &blob)).expect("cold unwrap");
        assert_eq!(*restored, key);
        assert_eq!(
            reopened.cached_protection(),
            Some(CustodyProtection::OsKeystore)
        );
    }

    let master = fs::read(directory.join("kek.safe-storage")).unwrap();
    block_on_ready(driver.delete_password(MACHINE_KEYRING_SERVICE, &account)).unwrap();
    assert!(matches!(
        block_on_ready(open().unwrap_kek("key", aad, &blob)),
        Err(MachineKekCustodyError::IdentityLost(_))
    ));
    assert!(
        block_on_ready(driver.get_password(MACHINE_KEYRING_SERVICE, &account))
            .unwrap()
            .is_none()
    );
    assert_eq!(
        fs::read(directory.join("protection")).unwrap(),
        b"os-keystore"
    );
    assert_eq!(
        fs::read(directory.join("kek.safe-storage")).unwrap(),
        master
    );
}

#[test]
fn machine_custody_lazy_init_permanent_os_protection_no_silent_downgrade_and_wrap_unwrap() {
    let temp = TestTempDir::new("custody-os");
    let custody_dir = temp.path().join("custody");
    let (driver, state) = MockOsKeyringDriver::new();

    // 1. Lazy construction: 0 keyring calls, 0 disk files created
    let custody = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir.clone(),
        require_os_protection: false,
        remember_keyring: false,
        driver: Arc::new(driver),
    });
    assert_eq!(custody.cached_protection(), None);
    assert_eq!(state.get_calls.load(Ordering::SeqCst), 0);
    assert_eq!(state.set_calls.load(Ordering::SeqCst), 0);
    assert!(!custody_dir.exists());

    // 2. First use fixes OsKeystore permanently
    let dek = [0x5a; 32];
    let aad = b"srv|grp|dev";
    let blob =
        block_on_ready(custody.wrap_kek("key-v1", aad, &dek)).expect("wrap under os-keystore");
    assert_eq!(blob.provider_id, MACHINE_CUSTODY_PROVIDER_ID);
    assert_eq!(
        custody.cached_protection(),
        Some(CustodyProtection::OsKeystore)
    );
    assert_eq!(
        fs::read_to_string(custody_dir.join("protection")).expect("read protection"),
        "os-keystore"
    );
    assert_eq!(state.set_calls.load(Ordering::SeqCst), 1);

    // Reopen when OS keyring fails temporarily -> MUST error and NEVER downgrade to File!
    *state.fail_get.lock().expect("lock") = true;
    let custody_reopen_fail = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir.clone(),
        require_os_protection: false,
        remember_keyring: false,
        driver: Arc::new(MockOsKeyringDriver::from_state(Arc::clone(&state))),
    });
    assert!(matches!(
        block_on_ready(custody_reopen_fail.unwrap_kek("key-v1", aad, &blob)),
        Err(MachineKekCustodyError::Unavailable(_))
    ));
    assert_eq!(
        fs::read_to_string(custody_dir.join("protection")).expect("protection untouched"),
        "os-keystore"
    );

    // Recover OS keyring -> reopen succeeds and unwraps original DEK
    *state.fail_get.lock().expect("lock") = false;
    let custody_reopen_ok = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir.clone(),
        require_os_protection: false,
        remember_keyring: false,
        driver: Arc::new(MockOsKeyringDriver::from_state(Arc::clone(&state))),
    });
    let unwrapped = block_on_ready(custody_reopen_ok.unwrap_kek("key-v1", aad, &blob))
        .expect("unwrap after recovery");
    assert_eq!(*unwrapped, dek);

    // Wrong AAD fails authentication
    assert!(matches!(
        block_on_ready(custody_reopen_ok.unwrap_kek("key-v1", b"wrong-aad", &blob)),
        Err(MachineKekCustodyError::UnwrapFailed(_))
    ));

    // Wrap a second key_id, delete first key_id -> second remains usable, first is NotFound
    let dek2 = [0x99; 32];
    let blob2 = block_on_ready(custody_reopen_ok.wrap_kek("key-v2", aad, &dek2)).expect("wrap v2");
    block_on_ready(custody_reopen_ok.delete_kek("key-v1")).expect("delete v1");
    assert!(matches!(
        block_on_ready(custody_reopen_ok.unwrap_kek("key-v1", aad, &blob)),
        Err(MachineKekCustodyError::NotFound)
    ));
    assert_eq!(
        *block_on_ready(custody_reopen_ok.unwrap_kek("key-v2", aad, &blob2)).expect("v2 intact"),
        dek2
    );

    // Verify no silent replacement if OS keyring entry disappears while kek.safe-storage exists
    let account_hash = hex::encode(Sha256::digest(custody_dir.as_os_str().as_encoded_bytes()));
    state
        .entries
        .lock()
        .expect("lock")
        .remove(&(MACHINE_KEYRING_SERVICE.to_string(), account_hash));
    let custody_lost = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir,
        require_os_protection: false,
        remember_keyring: false,
        driver: Arc::new(MockOsKeyringDriver::from_state(Arc::clone(&state))),
    });
    assert!(matches!(
        block_on_ready(custody_lost.protection()),
        Err(MachineKekCustodyError::IdentityLost(_))
    ));
}

#[test]
fn machine_custody_file_fallback_enforces_0600_and_rejects_symlinks() {
    let temp = TestTempDir::new("custody-file");
    let custody_dir = temp.path().join("custody");
    let (driver, state) = MockOsKeyringDriver::new();
    *state.fail_get.lock().expect("lock") = true;

    // require_os_protection=true refuses file fallback
    let strict_custody = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir.clone(),
        require_os_protection: true,
        remember_keyring: false,
        driver: Arc::new(driver),
    });
    assert!(matches!(
        block_on_ready(strict_custody.protection()),
        Err(MachineKekCustodyError::Unavailable(_))
    ));
    assert!(!custody_dir.join("protection").exists());

    // require_os_protection=false permanently selects File fallback
    let file_custody = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir.clone(),
        require_os_protection: false,
        remember_keyring: false,
        driver: Arc::new(MockOsKeyringDriver::from_state(Arc::clone(&state))),
    });
    assert_eq!(
        block_on_ready(file_custody.protection()).expect("file fallback"),
        CustodyProtection::File
    );
    let dek = [0x33; 32];
    let blob = block_on_ready(file_custody.wrap_kek("k1", b"aad", &dek)).expect("wrap file");

    // Subsequent reopen with healthy keyring MUST NOT re-probe or switch to OsKeystore
    *state.fail_get.lock().expect("lock") = false;
    let gets_before = state.get_calls.load(Ordering::SeqCst);
    let reopen_file = MachineCustody::new(MachineCustodyConfig {
        directory: custody_dir.clone(),
        require_os_protection: false,
        remember_keyring: false,
        driver: Arc::new(MockOsKeyringDriver::from_state(Arc::clone(&state))),
    });
    assert_eq!(
        block_on_ready(reopen_file.protection()).expect("stays file"),
        CustodyProtection::File
    );
    assert_eq!(
        state.get_calls.load(Ordering::SeqCst),
        gets_before,
        "reopen of file custody must never probe OS keyring"
    );
    assert_eq!(
        *block_on_ready(reopen_file.unwrap_kek("k1", b"aad", &blob)).expect("unwrap"),
        dek
    );

    #[cfg(unix)]
    {
        for rel in ["protection", "kek.safe-storage"] {
            let mode = fs::metadata(custody_dir.join(rel))
                .expect("stat")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "{rel} must be 0600");
        }
        let dir_mode = fs::metadata(&custody_dir)
            .expect("stat dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);

        // Relaxing protection file to 0644 must be rejected with Permissions
        fs::set_permissions(
            custody_dir.join("protection"),
            fs::Permissions::from_mode(0o644),
        )
        .expect("chmod 0644");
        let bad_perms = MachineCustody::new(MachineCustodyConfig {
            directory: custody_dir.clone(),
            require_os_protection: false,
            remember_keyring: false,
            driver: Arc::new(MockOsKeyringDriver::new().0),
        });
        assert!(matches!(
            block_on_ready(bad_perms.protection()),
            Err(MachineKekCustodyError::Permissions(_))
        ));
        fs::set_permissions(
            custody_dir.join("protection"),
            fs::Permissions::from_mode(0o600),
        )
        .expect("restore 0600");

        // Replacing kek.safe-storage with a symlink must be rejected
        let decoy = temp.path().join("decoy-kek");
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&decoy)
            .expect("create decoy");
        f.write_all(&[0x77; 32]).expect("write decoy");
        fs::set_permissions(&decoy, fs::Permissions::from_mode(0o600)).expect("chmod decoy");
        fs::remove_file(custody_dir.join("kek.safe-storage")).expect("remove real kek");
        symlink(&decoy, custody_dir.join("kek.safe-storage")).expect("symlink kek");

        let sym_custody = MachineCustody::new(MachineCustodyConfig {
            directory: custody_dir,
            require_os_protection: false,
            remember_keyring: false,
            driver: Arc::new(MockOsKeyringDriver::new().0),
        });
        assert!(matches!(
            block_on_ready(sym_custody.protection()),
            Err(MachineKekCustodyError::Corrupt(_))
        ));
    }
}

#[test]
fn subprocess_keyring_driver_rejects_control_chars_and_quotes() {
    let driver = SubprocessOsKeyringDriver::with_timeout(Duration::from_secs(10));
    assert!(matches!(
        block_on_ready(driver.set_password("svc\ninjection", "acct", "deadbeef")),
        Err(MachineKekCustodyError::InvalidInput(_))
    ));
    assert!(matches!(
        block_on_ready(driver.get_password("svc", "acct\"quote")),
        Err(MachineKekCustodyError::InvalidInput(_))
    ));
}

#[test]
fn port_error_conversion_preserves_failure_categories() {
    let err: lody_ports::PortError = MachineKekCustodyError::Permissions("bad mode".into()).into();
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    let err: lody_ports::PortError = MachineKekCustodyError::NotFound.into();
    assert_eq!(err.kind, PortErrorKind::NotFound);
}

#[test]
fn wrapped_kek_blob_debug_redacts_ciphertext() {
    let blob = WrappedKekBlob {
        provider_id: MACHINE_CUSTODY_PROVIDER_ID.to_string(),
        ciphertext: vec![0xab; 72],
    };
    let dbg = format!("{blob:?}");
    assert!(dbg.contains("[REDACTED; 72 bytes]"));
    assert!(!dbg.contains("171"));
}

#[cfg(feature = "dev-custody")]
#[test]
fn deterministic_dev_custody_feature_roundtrips_across_restarts_and_isolates_workspaces() {
    use lody_core::e2ee::DeterministicDevCustody;

    let temp = TestTempDir::new("dev-custody");
    let dek = [0x88; 32];
    let aad = b"dev-server|dev-group|dev-device";

    let c1 = DeterministicDevCustody::new(temp.path().to_path_buf(), "ws_dev_one");
    let blob = block_on_ready(c1.wrap_kek("kek-dev", aad, &dek)).expect("wrap");

    let c2 = DeterministicDevCustody::new(temp.path().to_path_buf(), "ws_dev_one");
    assert_eq!(
        *block_on_ready(c2.unwrap_kek("kek-dev", aad, &blob)).expect("unwrap after restart"),
        dek
    );

    let c_other_ws = DeterministicDevCustody::new(temp.path().to_path_buf(), "ws_dev_two");
    assert!(matches!(
        block_on_ready(c_other_ws.unwrap_kek("kek-dev", aad, &blob)),
        Err(MachineKekCustodyError::UnwrapFailed(_))
    ));
}
