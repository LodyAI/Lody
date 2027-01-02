use super::*;
use lody_app_protocol::next::{MachineId, WorkspaceId};
use lody_ports::{PortErrorKind, UserId};
use serde_json::json;

fn test_owner(ws: &str, user: &str, machine: &str) -> Owner {
    Owner {
        ws: WorkspaceId(ws.to_owned()),
        user: UserId(user.to_owned()),
        machine: MachineId(machine.to_owned()),
    }
}

#[test]
fn rejects_unknown_ops_null_optionals_bad_limits_and_bad_cursors() {
    let rejected = vec![
        json!({ "op": "list" }),
        json!({ "op": "run", "itemId": "w1" }),
        json!({ "op": "activities", "limit": 0 }),
        json!({ "op": "activities", "limit": MAX_ACTIVITY_LIMIT + 1 }),
        json!({ "op": "activities", "sessionId": null }),
        json!({ "op": "activities", "before": { "updatedAt": -1, "id": "r1" } }),
        json!({ "op": "activities", "before": { "updatedAt": 100, "id": " bad " } }),
        json!({ "op": "show", "itemId": "" }),
        json!({ "op": "settings", "sessionId": "s\n1" }),
    ];
    for raw in rejected {
        let parsed = serde_json::from_value::<AutomationRequest>(raw.clone());
        let valid = parsed.ok().and_then(|req| validate_request(&req).ok());
        assert!(valid.is_none(), "expected rejection for {raw}");
    }

    let ok_req: AutomationRequest = serde_json::from_value(json!({
        "op": "activities",
        "limit": 10,
        "before": { "updatedAt": 1234, "id": "rcpt_1" }
    }))
    .expect("valid activities req");
    assert_eq!(validate_request(&ok_req), Ok(()));
}

#[test]
fn project_wait_public_strips_scripts_commands_and_enforces_owner() {
    let owner = test_owner("lw_auto_1", "local:alice", "m_1");
    let raw = json!({
        "id": "w_1",
        "sessionId": "s_1",
        "workspaceId": "lw_auto_1",
        "ownerUserId": "local:alice",
        "ownerMachineId": "m_1",
        "reason": "wait for build",
        "intervalMs": 30_000,
        "createdAt": 100,
        "updatedAt": 200,
        "nextCheckAt": 230,
        "checks": 2,
        "consecutiveErrors": 0,
        "state": "waiting",
        "program": "export default () => secret()",
        "run": { "command": "/bin/sh", "args": ["-c", "env"], "cwd": "/private/tmp" },
        "causal": { "token": "secret" },
        "result": { "resumeText": "private" },
        "reads": ["/Users/alice/.env"],
        "evidence": [{ "path": "/secret" }],
        "extraSecret": "hidden",
        "invocationId": "r_1",
        "continuation": { "id": "r_1", "state": "accepted", "reason": "hidden" }
    });

    let safe = project_wait_public(&raw, &owner).expect("owned wait");
    assert_eq!(safe["id"], "w_1");
    assert_eq!(safe["reason"], "wait for build");
    assert_eq!(
        safe["continuation"],
        json!({ "id": "r_1", "state": "accepted" })
    );
    for forbidden in [
        "program",
        "run",
        "causal",
        "result",
        "reads",
        "evidence",
        "extraSecret",
    ] {
        assert!(safe.get(forbidden).is_none(), "leaked {forbidden}");
    }

    let foreign = test_owner("lw_auto_1", "local:bob", "m_1");
    assert_eq!(
        project_wait_public(&raw, &foreign),
        Err(Error::Unauthorized)
    );
    let other_machine = test_owner("lw_auto_1", "local:alice", "m_2");
    assert_eq!(
        project_wait_public(&raw, &other_machine),
        Err(Error::Unauthorized)
    );
}

#[test]
fn completed_wait_is_discoverable_by_receipt_without_shipping_its_payload() {
    use lody_ports::{
        AutomationMatchResult, AutomationRegistrationInput, AutomationStorePort as _,
        AutomationWaitCompletion, AutomationWorkspaceScope,
    };
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let dir = tempfile::tempdir().unwrap();
    let owner = test_owner("lw_local", "local:alice", "desktop");
    let store = SqliteAutomationStore::new(SqliteDataLayout::with_machine_id(
        dir.path(),
        &owner.machine.0,
    ));
    let scope = AutomationWorkspaceScope {
        machine_id: owner.machine,
        workspace_id: owner.ws,
    };
    let wait = store
        .register_wait(
            &scope,
            &SessionId("s-1".into()),
            &owner.user,
            &AutomationRegistrationInput {
                program: "async () => false".into(),
                key: None,
                interval_ms: 60_000,
                reason: None,
                expires_at: None,
            },
            100,
        )
        .unwrap();
    let receipt = store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait.id.clone(),
                reads: vec![],
                evidence: vec![],
                now_ms: 200,
            },
            &AutomationMatchResult {
                resume_text: "private response".into(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    let page = store
        .list_activities(&scope, Some(&owner.user), None, 1, None)
        .unwrap();
    let item = activity_summary(&page.items[0]);
    assert_eq!(item["id"], receipt.id);
    assert_eq!(item["waitId"], wait.id);
    assert_eq!(item["sessionId"], "s-1");
    assert_eq!(item["event"], "automation.condition.completed");
    assert_eq!(item["intent"], "agent.invoke");
    assert!(!item.to_string().contains("private response"));
}

#[test]
fn maps_port_errors_without_leaking_internals() {
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::Forbidden, "denied")),
        Error::Unauthorized
    );
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::NotFound, "missing")),
        Error::Stale
    );
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::Conflict, "changed")),
        Error::Stale
    );
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::Internal, "unknown")),
        Error::Internal
    );
    assert_eq!(
        map_automation_write_error(PortError::new(PortErrorKind::Internal, "unknown")),
        Error::Unconfirmed
    );
    assert_eq!(
        map_automation_write_error(PortError::new(PortErrorKind::Timeout, "timed out")),
        Error::Unconfirmed
    );
    assert_eq!(
        map_automation_read_error(PortError::new(PortErrorKind::Timeout, "timed out")),
        Error::Busy
    );
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::InvalidInput, "bad")),
        Error::InvalidRequest
    );
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::Unavailable, "down")),
        Error::Busy
    );
    assert_eq!(
        map_automation_error(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "no cas"
        )),
        Error::Unsupported
    );
}

#[test]
fn cancel_request_requires_cancellable_state_valid_ids_and_timestamp() {
    for bad in [
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "matched", "expectedUpdatedAt": 1 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "cancelled", "expectedUpdatedAt": 1 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": -1 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": 9_007_199_254_740_992_i64 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "checking", "expectedUpdatedAt": 42, "expectedInvocationId": null }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": 42, "expectedInvocationId": "inv-1" }),
        json!({ "op": "cancel", "itemId": "", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": 1 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": " s1 ", "expectedState": "waiting", "expectedUpdatedAt": 1 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": 1, "expectedInvocationId": " " }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": 1, "workspaceId": "lw_evil" }),
    ] {
        let parsed = serde_json::from_value::<AutomationRequest>(bad.clone());
        let valid = parsed.ok().and_then(|req| validate_request(&req).ok());
        assert!(valid.is_none(), "expected rejection for {bad}");
    }

    for ok in [
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "waiting", "expectedUpdatedAt": 0 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "checking", "expectedUpdatedAt": 42 }),
        json!({ "op": "cancel", "itemId": "w1", "sessionId": "s1", "expectedState": "matched", "expectedUpdatedAt": 42, "expectedInvocationId": "inv-1" }),
    ] {
        let parsed: AutomationRequest = serde_json::from_value(ok.clone()).expect("parse cancel");
        assert_eq!(validate_request(&parsed), Ok(()), "expected ok for {ok}");
    }
}

#[test]
fn configure_request_only_allows_two_boolean_flags_with_flip_and_no_passthrough() {
    for bad in [
        json!({ "op": "configure", "sessionId": "s1", "key": "compactWhenIdle", "expected": false, "enabled": true, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "autoDeliver", "expected": false, "enabled": true, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recover_capacity", "expected": false, "enabled": true, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": false, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "archiveAfterMerge", "expected": true, "enabled": true, "expectedRevision": 1 }),
        json!({ "op": "configure", "sessionId": "", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": " s1 ", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": null, "enabled": true, "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": "true", "expectedRevision": 0 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": null }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": -1 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": 1.5 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": "1" }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": 9_007_199_254_740_992_u64 }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": 0, "settings": { "recoverCapacity": true } }),
        json!({ "op": "configure", "sessionId": "s1", "key": "recoverCapacity", "expected": false, "enabled": true, "expectedRevision": 0, "workspaceId": "lw_evil" }),
    ] {
        let parsed = serde_json::from_value::<AutomationRequest>(bad.clone());
        let valid = parsed.ok().and_then(|req| validate_request(&req).ok());
        assert!(valid.is_none(), "expected rejection for {bad}");
    }

    for (key, expected, enabled, expected_revision) in [
        ("recoverCapacity", false, true, 0_u64),
        ("recoverCapacity", true, false, 1_u64),
        ("archiveAfterMerge", false, true, 0_u64),
        ("archiveAfterMerge", true, false, MAX_JS_SAFE_INT),
    ] {
        let req: AutomationRequest = serde_json::from_value(json!({
            "op": "configure",
            "sessionId": "s1",
            "key": key,
            "expected": expected,
            "enabled": enabled,
            "expectedRevision": expected_revision,
        }))
        .expect("parse configure");
        assert_eq!(validate_request(&req), Ok(()));
    }
}

#[test]
fn configure_target_requires_active_writable_non_legacy_owned_roost_session() {
    let owner = test_owner("lw_auto_1", "local:alice", "m_1");
    let sid = SessionId("s-1".to_owned());
    let make_meta = |backend: Option<&str>, archived: bool, status: Value| {
        let mut obj = json!({
            "userId": "local:alice",
            "machineId": "m_1",
            "status": status,
            "isArchived": archived,
        })
        .as_object()
        .expect("meta obj")
        .clone();
        if let Some(b) = backend {
            obj.insert("historyBackend".to_owned(), json!(b));
        }
        obj
    };

    assert_eq!(
        check_configure_target(
            &sid,
            &make_meta(Some("roost"), false, json!({ "type": "idle" })),
            &owner
        ),
        Ok(())
    );
    assert_eq!(
        check_configure_target(
            &sid,
            &make_meta(Some("roost"), true, json!({ "type": "idle" })),
            &owner
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        check_configure_target(
            &sid,
            &make_meta(Some("roost"), false, json!("archived")),
            &owner
        ),
        Err(Error::InvalidRequest)
    );
    for denied in [
        make_meta(Some("loro"), false, json!({ "type": "idle" })),
        make_meta(None, false, json!({ "type": "idle" })),
        make_meta(Some("roost"), false, json!("deleted")),
    ] {
        assert_eq!(
            check_configure_target(&sid, &denied, &owner),
            Err(Error::Unauthorized)
        );
    }
    let valid_roost = make_meta(Some("roost"), false, json!({ "type": "idle" }));
    assert_eq!(
        check_configure_target(
            &sid,
            &valid_roost,
            &test_owner("lw_auto_1", "local:bob", "m_1")
        ),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        check_configure_target(
            &sid,
            &valid_roost,
            &test_owner("lw_auto_1", "local:alice", "m_2")
        ),
        Err(Error::Unauthorized)
    );
}

#[test]
fn project_configured_settings_preserves_shape_and_rejects_unconfirmed_value() {
    let sid = SessionId("s-1".to_owned());
    let payload = json!({
        "recoverCapacity": true,
        "archiveAfterMerge": false,
        "compactWhenIdle": { "cacheTtlMs": 60_000 },
        "autoDeliver": false,
        "unknownSetting": { "kept": true },
        "revisions": {
            "recoverCapacity": 1,
            "archiveAfterMerge": 0,
        },
    });
    let expected_settings = json!({
        "recoverCapacity": true,
        "archiveAfterMerge": false,
        "compactWhenIdle": { "cacheTtlMs": 60_000 },
        "autoDeliver": false,
        "unknownSetting": { "kept": true },
    });
    let (settings_wire, recover_rev, archive_rev) =
        project_settings_response(&sid, payload.clone()).expect("settings wire");
    assert_eq!((recover_rev, archive_rev), (1, 0));
    assert_eq!(
        settings_wire,
        json!({
            "op": "settings",
            "sessionId": "s-1",
            "settings": expected_settings,
            "revisions": {
                "recoverCapacity": 1,
                "archiveAfterMerge": 0,
            },
        })
    );
    assert!(settings_wire["settings"].get("revisions").is_none());

    assert_eq!(
        project_configured_settings(
            &sid,
            AutomationFlagKey::RecoverCapacity,
            true,
            0,
            payload.clone()
        ),
        Ok(settings_wire.clone())
    );
    // ABA / unbumped revision echo must be rejected as Unconfirmed.
    assert_eq!(
        project_configured_settings(&sid, AutomationFlagKey::RecoverCapacity, true, 1, payload),
        Err(Error::Unconfirmed)
    );
    // Independent sibling revision: toggling archiveAfterMerge from rev 0 -> 1 succeeds
    // even while recoverCapacity already sits at rev 2 after an ABA round-trip.
    let aba_after_sibling = json!({
        "recoverCapacity": false,
        "archiveAfterMerge": true,
        "compactWhenIdle": { "cacheTtlMs": 60_000 },
        "autoDeliver": false,
        "revisions": {
            "recoverCapacity": 2,
            "archiveAfterMerge": 1,
        },
    });
    assert_eq!(
        project_configured_settings(
            &sid,
            AutomationFlagKey::ArchiveAfterMerge,
            true,
            0,
            aba_after_sibling,
        )
        .expect("sibling toggle stays independent"),
        json!({
            "op": "settings",
            "sessionId": "s-1",
            "settings": {
                "recoverCapacity": false,
                "archiveAfterMerge": true,
                "compactWhenIdle": { "cacheTtlMs": 60_000 },
                "autoDeliver": false,
            },
            "revisions": {
                "recoverCapacity": 2,
                "archiveAfterMerge": 1,
            },
        })
    );

    for bad in [
        json!({ "recoverCapacity": false, "revisions": { "recoverCapacity": 1, "archiveAfterMerge": 0 } }),
        json!({ "archiveAfterMerge": true, "revisions": { "recoverCapacity": 1, "archiveAfterMerge": 0 } }),
        json!({ "recoverCapacity": "true", "revisions": { "recoverCapacity": 1, "archiveAfterMerge": 0 } }),
        json!({ "recoverCapacity": true }),
        json!({ "recoverCapacity": true, "revisions": null }),
        json!({ "recoverCapacity": true, "revisions": { "recoverCapacity": 1 } }),
        json!({ "recoverCapacity": true, "revisions": { "recoverCapacity": 1, "archiveAfterMerge": 0, "extra": 0 } }),
        json!({ "recoverCapacity": true, "revisions": { "recoverCapacity": -1, "archiveAfterMerge": 0 } }),
        json!({ "recoverCapacity": true, "revisions": { "recoverCapacity": 1.0, "archiveAfterMerge": 0 } }),
        json!({ "recoverCapacity": true, "revisions": { "recoverCapacity": "1", "archiveAfterMerge": 0 } }),
        json!({ "recoverCapacity": true, "revisions": { "recoverCapacity": 9_007_199_254_740_992_u64, "archiveAfterMerge": 0 } }),
        json!(null),
    ] {
        assert_eq!(
            project_configured_settings(&sid, AutomationFlagKey::RecoverCapacity, true, 0, bad),
            Err(Error::Unconfirmed)
        );
    }
    // Missing or malformed revisions are also rejected on read-only settings.
    for bad_read in [
        json!({ "recoverCapacity": false, "archiveAfterMerge": false }),
        json!({ "recoverCapacity": false, "archiveAfterMerge": false, "revisions": { "recoverCapacity": 0 } }),
    ] {
        assert_eq!(
            project_settings_response(&sid, bad_read),
            Err(Error::Unconfirmed)
        );
    }
}
