#![forbid(unsafe_code)]

use super::navigation::{MoveTargetGroup, parse_target_group};
use super::{CommandContext, StepAction, WorkspaceDomain, plan_command, step_plan};
use lody_app_protocol::next::{Error as NextError, WorkspaceId};
use lody_app_protocol::{
    METHOD_AUTOMATION_CANCEL, METHOD_AUTOMATION_CONFIGURE, METHOD_CATALOG_CREATE,
    METHOD_PROJECT_ADD, METHOD_PROJECT_REMOVE, METHOD_SESSION_BATCH, METHOD_SESSION_CREATE_TAB,
    METHOD_SESSION_DELETE, METHOD_SESSION_NEW_CHILD, METHOD_SESSION_RENAME,
    METHOD_SESSION_SET_PINNED,
};
use serde_json::json;

fn test_ctx() -> CommandContext {
    CommandContext {
        ws: WorkspaceId("lw_test".to_owned()),
        machine_id: "m-1".to_owned(),
        session_revision: Some(5),
        schedule_record: None,
    }
}

#[test]
fn plan_command_rejects_cross_workspace_and_foreign_machine() {
    let ctx = test_ctx();
    let err = plan_command(
        METHOD_SESSION_RENAME,
        json!({
            "workspaceId": "lw_other",
            "sessionId": "s-1",
            "title": "Hi"
        }),
        &ctx,
    );
    assert!(matches!(err, Err(NextError::Unauthorized)));

    let err = plan_command(
        METHOD_PROJECT_REMOVE,
        json!({
            "workspaceId": "lw_test",
            "machineId": "m-foreign",
            "projectId": "p-1"
        }),
        &ctx,
    );
    assert!(matches!(err, Err(NextError::Unauthorized)));
}

#[test]
fn plan_command_maps_unsupported_local_commands_honestly() {
    let ctx = test_ctx();
    for (method, payload) in [
        (
            METHOD_SESSION_DELETE,
            json!({ "workspaceId": "lw_test", "sessionId": "s-1" }),
        ),
        (
            METHOD_SESSION_NEW_CHILD,
            json!({ "workspaceId": "lw_test", "parentSessionId": "s-1", "childSessionId": "s-2" }),
        ),
        (
            METHOD_SESSION_CREATE_TAB,
            json!({
                "workspaceId": "lw_test",
                "parentSessionId": "s-1",
                "tabSessionId": "s-2",
                "agentConfigId": "ag-override"
            }),
        ),
        (
            METHOD_SESSION_SET_PINNED,
            json!({ "workspaceId": "lw_test", "sessionId": "s-1", "pinned": true, "pinSectionId": "sec-1" }),
        ),
        (
            METHOD_SESSION_BATCH,
            json!({ "workspaceId": "lw_test", "op": "delete", "sessionIds": ["s-1"] }),
        ),
        (
            METHOD_PROJECT_ADD,
            json!({ "workspaceId": "lw_test", "machineId": "m-1" }),
        ),
        (
            METHOD_CATALOG_CREATE,
            json!({ "workspaceId": "lw_test", "kind": "pinSection", "id": "sec-1", "fields": { "label": "Work" } }),
        ),
    ] {
        let err = plan_command(method, payload, &ctx);
        assert!(
            matches!(err, Err(NextError::Unsupported)),
            "{method} must fail with Unsupported"
        );
    }
}

#[test]
fn plan_command_wires_session_create_tab_to_branch_domain() {
    let ctx = test_ctx();
    let mut plan = plan_command(
        METHOD_SESSION_CREATE_TAB,
        json!({
            "workspaceId": "lw_test",
            "parentSessionId": "s-1",
            "tabSessionId": "11111111-1111-4111-8111-111111111111"
        }),
        &ctx,
    )
    .expect("plan createTab");
    let StepAction::Call { domain, payload } = step_plan(&mut plan, None, &ctx).expect("step 0")
    else {
        panic!("expected Call");
    };
    assert_eq!(domain, WorkspaceDomain::Branch);
    assert_eq!(payload["op"], "createTab");
    assert_eq!(payload["parentSessionId"], "s-1");
    assert_eq!(payload["sessionId"], "11111111-1111-4111-8111-111111111111");
    assert_eq!(payload["title"], "New Tab");

    let StepAction::Done(out) = step_plan(&mut plan, Some(json!({})), &ctx).expect("step 1") else {
        panic!("expected Done");
    };
    assert_eq!(out["parentSessionId"], "s-1");
    assert_eq!(out["tabSessionId"], "11111111-1111-4111-8111-111111111111");
    assert_eq!(out["created"], true);
}

#[test]
fn parse_target_group_matches_electron_and_nav_group_keys() {
    assert_eq!(parse_target_group(None).unwrap(), MoveTargetGroup::Focus);
    assert_eq!(
        parse_target_group(Some("focus")).unwrap(),
        MoveTargetGroup::Focus
    );
    assert_eq!(
        parse_target_group(Some("pinned")).unwrap(),
        MoveTargetGroup::Pinned { section_id: None }
    );
    assert_eq!(
        parse_target_group(Some("pinned:sec-1")).unwrap(),
        MoveTargetGroup::Pinned {
            section_id: Some("sec-1".to_owned())
        }
    );
    assert_eq!(
        parse_target_group(Some("pinSection:sec-2")).unwrap(),
        MoveTargetGroup::Pinned {
            section_id: Some("sec-2".to_owned())
        }
    );
    for bad in ["", "later", "settled", "pinned:", "pinned: bad", "other:x"] {
        assert!(
            matches!(
                parse_target_group(Some(bad)),
                Err(NextError::InvalidRequest)
            ),
            "must reject {bad:?}"
        );
    }
}

#[test]
fn plan_command_enforces_expected_revision_on_session_rename() {
    let ctx = test_ctx();
    let err = plan_command(
        METHOD_SESSION_RENAME,
        json!({
            "workspaceId": "lw_test",
            "sessionId": "s-1",
            "title": "New",
            "expectedRevision": 99
        }),
        &ctx,
    );
    assert!(matches!(err, Err(NextError::Stale)));
    let ok = plan_command(
        METHOD_SESSION_RENAME,
        json!({
            "workspaceId": "lw_test",
            "sessionId": "s-1",
            "title": "New",
            "expectedRevision": 5
        }),
        &ctx,
    );
    assert!(ok.is_ok());
}

#[test]
fn automation_configure_and_cancel_state_machines_roundtrip() {
    let ctx = test_ctx();
    let mut cfg_plan = plan_command(
        METHOD_AUTOMATION_CONFIGURE,
        json!({
            "workspaceId": "lw_test",
            "sessionId": "s-1",
            "optionKey": "recoverCapacity",
            "value": true,
            "expectedRevision": 3
        }),
        &ctx,
    )
    .expect("plan configure");
    assert!(matches!(
        step_plan(&mut cfg_plan, None, &ctx).expect("step 0"),
        StepAction::Call {
            domain: WorkspaceDomain::Automation,
            ..
        }
    ));
    assert!(matches!(
        step_plan(
            &mut cfg_plan,
            Some(json!({ "settings": { "recoverCapacity": false }, "revisions": { "recoverCapacity": 3 } })),
            &ctx
        )
        .expect("step 1"),
        StepAction::Call { domain: WorkspaceDomain::Automation, .. }
    ));
    let StepAction::Done(out) = step_plan(
        &mut cfg_plan,
        Some(json!({ "revisions": { "recoverCapacity": 4 } })),
        &ctx,
    )
    .expect("step 2") else {
        panic!("expected Done");
    };
    assert_eq!(out["revision"], 4);

    let mut cancel_plan = plan_command(
        METHOD_AUTOMATION_CANCEL,
        json!({
            "workspaceId": "lw_test",
            "waitId": "w-1",
            "sessionId": "s-1"
        }),
        &ctx,
    )
    .expect("plan cancel");
    assert!(matches!(
        step_plan(&mut cancel_plan, None, &ctx).expect("step 0"),
        StepAction::Call {
            domain: WorkspaceDomain::Automation,
            ..
        }
    ));
    let err = step_plan(
        &mut cancel_plan,
        Some(json!({ "item": { "sessionId": "s-other", "state": "waiting", "updatedAt": 10 } })),
        &ctx,
    );
    assert!(matches!(err, Err(NextError::Unauthorized)));
}
