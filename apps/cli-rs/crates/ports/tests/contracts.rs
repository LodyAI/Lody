use lody_ports::{
    BackendNetworkPolicy, BackendProfile, CANONICAL_LODY_CLOUD_ORIGIN, CapabilitySet,
    EntitlementStatus, MAX_MACHINE_ID_LENGTH, OperationItemError, OperationItemRecord,
    OperationItemStatus, OperationKind, OperationState, PlatformCapability, PortErrorKind,
    ProfileId, StoredOperationRecord, WellKnownDiscoveryDocument, WorkspaceSecurityMode,
    build_operation_completion_value, parse_machine_id,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::Path;

#[test]
fn workspace_security_mode_forbids_unknown_egress_and_encrypted_downgrade() {
    assert!(!WorkspaceSecurityMode::Unknown.allows_plaintext_network_egress());
    assert!(WorkspaceSecurityMode::Plaintext.allows_plaintext_network_egress());

    let local_caps = CapabilitySet::local_only();
    assert!(!local_caps.has(PlatformCapability::Telemetry));
    assert!(!local_caps.has(PlatformCapability::UsageAnalytics));

    let encrypted = WorkspaceSecurityMode::Encrypted {
        genesis_hash: "genesis_a".to_string(),
    };
    assert!(!encrypted.allows_plaintext_network_egress());
    assert!(
        encrypted
            .validate_transition(&WorkspaceSecurityMode::Plaintext)
            .is_err()
    );
    assert!(
        encrypted
            .validate_transition(&WorkspaceSecurityMode::Unknown)
            .is_err()
    );
    assert!(
        encrypted
            .validate_transition(&WorkspaceSecurityMode::Encrypted {
                genesis_hash: "genesis_b".to_string(),
            })
            .is_err()
    );
}

#[test]
fn self_hosted_profiles_isolate_state_bind_canonical_recovery_locator_and_enforce_machine_id_bounds()
 {
    let make_profile = |id: &str, origin: &str, site_origin: Option<&str>| BackendProfile {
        profile_id: ProfileId(id.to_string()),
        server_origin: origin.to_string(),
        discovery: WellKnownDiscoveryDocument {
            schema_version: 1,
            instance_id: id.to_string(),
            control_api_url: format!("{origin}/api"),
            auth_issuer_url: format!("{origin}/auth"),
            site_origin: site_origin.map(ToOwned::to_owned),
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: CapabilitySet::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };

    let root = Path::new("/tmp/lody-root");
    let p_cloud = make_profile("cloud", "https://app.lody.ai/v1/", None);
    let p_self = make_profile(
        "corp",
        "https://api.corp.internal",
        Some("https://lody.corp.internal/app"),
    );
    assert_ne!(
        p_cloud.isolated_data_dir(root),
        p_self.isolated_data_dir(root)
    );
    assert_eq!(
        p_cloud.recovery_service_locator(),
        CANONICAL_LODY_CLOUD_ORIGIN
    );
    assert_eq!(
        p_self.recovery_service_locator(),
        "https://lody.corp.internal"
    );
    assert!(
        p_cloud
            .verify_recovery_vault_locator("https://lody.ai")
            .is_ok()
    );
    assert_eq!(
        p_cloud
            .verify_recovery_vault_locator("https://lody.corp.internal")
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    assert!(parse_machine_id("").is_err());
    assert!(parse_machine_id(&"a".repeat(MAX_MACHINE_ID_LENGTH + 1)).is_err());
    assert!(parse_machine_id("bad/path").is_err());
    assert!(parse_machine_id("valid-machine_01:host.local").is_ok());

    let expired = EntitlementStatus::ExpiredReadOnly {
        reason: "expired".to_string(),
    };
    assert!(!expired.allows_remote_collaboration_dispatch());
    assert!(expired.allows_local_read_and_export());
}

fn json_keys(val: &Value) -> BTreeSet<&str> {
    val.as_object()
        .expect("json object")
        .keys()
        .map(String::as_str)
        .collect()
}

fn make_op_record(state: OperationState, items: Vec<OperationItemRecord>) -> StoredOperationRecord {
    let completion_json = (state == OperationState::Finished).then(|| {
        serde_json::to_string(&build_operation_completion_value(&items)).expect("completion json")
    });
    StoredOperationRecord {
        workspace_id: "ws-wire-1".to_string(),
        owner_machine_id: "machine-caller".to_string(),
        requester_session_id: "sess-caller".to_string(),
        requester_user_id: "user-1".to_string(),
        operation_id: "op-wire-1".to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: "fp-wire-1".to_string(),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at: "2026-12-13T10:00:00.000Z".to_string(),
        deadline_at: "2026-12-13T10:05:00.000Z".to_string(),
        state,
        items,
        completion_json,
        finished_at: (state == OperationState::Finished)
            .then(|| "2026-12-13T10:01:00.000Z".to_string()),
    }
}

#[test]
fn operation_item_public_json_matches_ts_strict_wire_contract_and_keeps_internal_serde() {
    // 1. Active items: public wire maps Accepted -> "active" with explicit bool inputDurable (false & true).
    for durable in [false, true] {
        let rec = OperationItemRecord {
            index: 0,
            key: "target-0".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some("child-1".to_string()),
            user_turn_id: Some("turn-1".to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone: false,
            input_durable: durable,
        };
        let pub_item = rec.to_public_json();
        assert_eq!(pub_item["status"], json!("active"));
        assert_eq!(pub_item["inputDurable"], json!(durable));
        assert_eq!(
            json_keys(&pub_item),
            BTreeSet::from(["status", "target", "inputDurable"])
        );
        assert_eq!(
            json_keys(&pub_item["target"]),
            BTreeSet::from(["sessionId", "userTurnId"])
        );

        let snap = make_op_record(OperationState::Active, vec![rec.clone()]).to_snapshot_json();
        assert_eq!(snap["state"], json!("active"));
        assert_eq!(snap["items"][0], pub_item);

        // Internal disk serde serialization preserves internal enum and fields unchanged.
        let disk = serde_json::to_value(&rec).expect("disk serialize");
        assert_eq!(disk["status"], json!("accepted"));
        assert_eq!(disk["key"], json!("target-0"));
        assert_eq!(disk["index"], json!(0));
        if !durable {
            assert!(disk.get("inputDurable").is_none());
        } else {
            assert_eq!(disk["inputDurable"], json!(true));
        }
    }

    // 2. Succeeded non-standalone: strict keys, nested output.text, no inputDurable/standalone.
    let ok_rec = OperationItemRecord {
        index: 0,
        key: "target-ok".to_string(),
        status: OperationItemStatus::Succeeded,
        target_session_id: Some("child-ok".to_string()),
        user_turn_id: Some("turn-ok".to_string()),
        assistant_turn_id: Some("asst-ok".to_string()),
        output_text: Some("done text".to_string()),
        error: None,
        standalone: false,
        input_durable: true,
    };
    let ok_pub = ok_rec.to_public_json();
    assert_eq!(ok_pub["status"], json!("succeeded"));
    assert_eq!(ok_pub["output"]["text"], json!("done text"));
    assert_eq!(
        json_keys(&ok_pub),
        BTreeSet::from(["status", "target", "assistantTurnId", "output"])
    );
    assert_eq!(json_keys(&ok_pub["output"]), BTreeSet::from(["text"]));
    assert!(ok_pub.get("inputDurable").is_none());
    assert!(ok_pub.get("outputText").is_none());

    // 3. Succeeded standalone: strict keys, no assistantTurnId/output/inputDurable.
    let sa_rec = OperationItemRecord {
        index: 0,
        key: "target-sa".to_string(),
        status: OperationItemStatus::Succeeded,
        target_session_id: Some("child-sa".to_string()),
        user_turn_id: Some("turn-sa".to_string()),
        assistant_turn_id: Some("ignored".to_string()),
        output_text: Some("ignored".to_string()),
        error: None,
        standalone: true,
        input_durable: true,
    };
    let sa_pub = sa_rec.to_public_json();
    assert_eq!(
        json_keys(&sa_pub),
        BTreeSet::from(["status", "target", "standalone"])
    );
    assert_eq!(sa_pub["standalone"], json!(true));

    // 4. TimedOut maps publicly to failed/TARGET_TIMEOUT/retryable=false while keeping internal TimedOut serde.
    let timeout_rec = OperationItemRecord {
        index: 0,
        key: "target-to".to_string(),
        status: OperationItemStatus::TimedOut,
        target_session_id: Some("child-to".to_string()),
        user_turn_id: Some("turn-to".to_string()),
        assistant_turn_id: None,
        output_text: None,
        error: Some(OperationItemError {
            code: "OPERATION_TIMED_OUT".to_string(),
            message: "Operation timed out before target turn completed".to_string(),
            retryable: true,
        }),
        standalone: false,
        input_durable: false,
    };
    let to_snap =
        make_op_record(OperationState::Finished, vec![timeout_rec.clone()]).to_snapshot_json();
    let to_pub = &to_snap["completion"]["value"]["items"][0];
    assert_eq!(to_pub["status"], json!("failed"));
    assert_eq!(
        json_keys(to_pub),
        BTreeSet::from(["status", "target", "error"])
    );
    assert_eq!(to_pub["error"]["code"], json!("TARGET_TIMEOUT"));
    assert_eq!(to_pub["error"]["retryable"], json!(false));
    assert_eq!(
        json_keys(&to_pub["error"]),
        BTreeSet::from(["code", "message", "retryable"])
    );
    let to_disk = serde_json::to_value(&timeout_rec).expect("timeout disk serde");
    assert_eq!(to_disk["status"], json!("timed_out"));

    // 5. Failed & Cancelled strict terminal keys, omitting inputDurable.
    let fail_rec = OperationItemRecord {
        index: 0,
        key: "target-fail".to_string(),
        status: OperationItemStatus::Failed,
        target_session_id: Some("child-fail".to_string()),
        user_turn_id: Some("turn-fail".to_string()),
        assistant_turn_id: None,
        output_text: None,
        error: Some(OperationItemError {
            code: "TURN_FAILED".to_string(),
            message: "boom".to_string(),
            retryable: false,
        }),
        standalone: false,
        input_durable: true,
    };
    let fail_pub = fail_rec.to_public_json();
    assert_eq!(
        json_keys(&fail_pub),
        BTreeSet::from(["status", "target", "error"])
    );

    let cancel_rec = OperationItemRecord {
        index: 0,
        key: "target-cancel".to_string(),
        status: OperationItemStatus::Cancelled,
        target_session_id: Some("child-cancel".to_string()),
        user_turn_id: Some("turn-cancel".to_string()),
        assistant_turn_id: None,
        output_text: None,
        error: None,
        standalone: false,
        input_durable: true,
    };
    let cancel_pub = cancel_rec.to_public_json();
    assert_eq!(cancel_pub["status"], json!("cancelled"));
    assert_eq!(json_keys(&cancel_pub), BTreeSet::from(["status", "target"]));
}
