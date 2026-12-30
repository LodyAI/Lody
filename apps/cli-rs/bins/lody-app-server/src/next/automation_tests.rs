use super::*;
use lody_app_protocol::next::{MachineId, WorkspaceId};
use lody_ports::UserId;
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
        "continuation": { "id": "r_1", "state": "pending", "attempts": 1 }
    });

    let safe = project_wait_public(&raw, &owner).expect("owned wait");
    assert_eq!(safe["id"], "w_1");
    assert_eq!(safe["reason"], "wait for build");
    assert_eq!(safe["continuation"]["id"], "r_1");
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
        map_automation_error(PortError::new(PortErrorKind::InvalidInput, "bad")),
        Error::InvalidRequest
    );
    assert_eq!(
        map_automation_error(PortError::new(PortErrorKind::Unavailable, "down")),
        Error::Busy
    );
}
