use super::*;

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
