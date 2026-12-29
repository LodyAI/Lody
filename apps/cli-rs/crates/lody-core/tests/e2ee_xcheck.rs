#![forbid(unsafe_code)]

use lody_core::e2ee::machine_pairing::{
    LOCAL_E2EE_PAIRING_PATH, LOCAL_E2EE_RESET_PATH, LocalE2eeErrorCode, LocalE2eePrepareResponseV2,
    MachineKeyProtection, RemoteMachineOfferV2, remote_machine_claim_mac_v1,
    remote_machine_summary_v2,
};
use lody_core::{E2EE_LOCAL_ONLY_METHODS, E2EE_RPC_POLICIES};
use loro_e2ee_core::content::ContentPurpose;
use serde_json::json;

#[test]
fn rust_wire_tables_have_unique_methods_and_emit_all_purpose_tags() {
    let methods = E2EE_LOCAL_ONLY_METHODS.map(|method| method.as_str());
    let local: std::collections::BTreeSet<_> = methods.into_iter().collect();
    let admitted: std::collections::BTreeSet<_> =
        E2EE_RPC_POLICIES.iter().map(|(name, _)| *name).collect();
    assert_eq!(local.len(), methods.len());
    assert_eq!(admitted.len(), E2EE_RPC_POLICIES.len());
    assert!(local.is_disjoint(&admitted));

    // The JSONL example walks through the contiguous tags. Catch a tag moved
    // above that range or a hole that would leave one language unchecked.
    let tags: Vec<_> = (u8::MIN..=u8::MAX)
        .filter(|tag| ContentPurpose::from_u8(*tag).is_some())
        .collect();
    assert_eq!(tags, (1..=11).collect::<Vec<_>>());
}

#[test]
fn local_pairing_manifest() {
    // A new production variant must be included here before the test can compile.
    macro_rules! wire_error_codes {
        ($($code:ident),+ $(,)?) => {{
            let check_coverage = |code| match code {
                $(LocalE2eeErrorCode::$code)|+ => {}
            };
            [$(LocalE2eeErrorCode::$code),+].map(|code| {
                check_coverage(code);
                assert_eq!(code.as_str().parse::<LocalE2eeErrorCode>().unwrap(), code);
                assert_eq!(serde_json::to_value(code).unwrap(), json!(code.as_str()));
                code.as_str()
            })
        }};
    }
    let error_codes = wire_error_codes!(
        Permissions,
        IdentityLost,
        Corrupt,
        Conflict,
        Unavailable,
        IdentityBusyHyphen,
        BindingConflict,
        IdentityBusy,
        AccountUnavailable,
        DeviceRevoked,
        MachineMismatch,
        InvalidInput,
        InvalidResponse,
        PairingUnavailable,
    );

    // These inputs exercise the digest encoding. The helpers consume public
    // material and do not verify an offer signature or ledger admission here.
    let offer = RemoteMachineOfferV2 {
        account_id: "acct_xcheck".into(),
        workspace_id: "ws_xcheck".into(),
        genesis_hash: [0xab; 32],
        membership_id: [0x12; 16],
        approver_device_id: [0x34; 32],
        approver_signing_public_key: [0x04; 97],
        checkpoint_position: 0,
        checkpoint_hash: [0xab; 32],
        pairing_session_id: [0x56; 16],
        deployment_url: "https://api.lody.test".into(),
        ingress_url: "https://ingress.lody.test".into(),
        expires_at: 1_900_000_000_000,
        token: [0x78; 32],
        signature: [0x9a; 96],
    };
    let material = LocalE2eePrepareResponseV2 {
        machine_id: "machine/配对/🦀/\"quoted\"\\path".into(),
        pairing_session_id: offer.pairing_session_id,
        device_id: [0xbc; 32],
        possession_evidence: vec![0, 255, 129, 1, 10],
        credential_hash: [0xde; 32],
        binding_signature: [0xf0; 96],
        protection: MachineKeyProtection::File,
    };
    let claim_secret = [0x23; 32];
    let claim_mac = remote_machine_claim_mac_v1(
        &claim_secret,
        &offer.pairing_session_id,
        &offer.genesis_hash,
        &material,
    )
    .expect("calculate claim MAC");
    let summary = remote_machine_summary_v2(&offer, &material).expect("calculate summary");
    // Both values come from the TypeScript remoteMachineSummaryV2 for this UTF-8 fixture.
    assert_eq!(
        summary,
        "bd2d520c d651d76b 90c30c3e 98930a2d 64109b44 e7ba7c87 d751b076 057eafce"
    );
    let mut os_material = material.clone();
    os_material.protection = MachineKeyProtection::OsKeystore;
    assert_eq!(
        offer.summary(&os_material).unwrap(),
        "83e8dcc8 f1381483 0f0c058d 039265b4 746f7072 cce838c4 82b095be 9089dd09"
    );

    // Captured by libtest during ordinary runs. The TS parity suite selects this
    // test and reads the single marked JSON line with --nocapture.
    println!(
        "E2EE_LOCAL_PAIRING_MANIFEST {}",
        json!({
            "pairingPath": LOCAL_E2EE_PAIRING_PATH,
            "resetPath": LOCAL_E2EE_RESET_PATH,
            "errorCodes": error_codes,
            "offer": offer,
            "material": material,
            "claimSecret": hex::encode(claim_secret),
            "claimMac": hex::encode(claim_mac),
            "summary": summary,
        })
    );
}
