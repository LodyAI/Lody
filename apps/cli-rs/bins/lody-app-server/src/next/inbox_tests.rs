use super::*;
use lody_app::McpStructuredError;

#[test]
fn request_validation_rejects_unknown_ops_forged_scope_and_disallowed_actions() {
    let ok = |v: Value| parse::<InboxRequest>(v).and_then(InboxRequest::validate);
    assert!(ok(json!({"op":"operationsList","sessionId":"s-1"})).is_ok());
    assert!(
        ok(json!({
            "op": "operationsList",
            "sessionId": "s-1",
            "state": "active",
            "limit": 50,
            "cursor": "c1"
        }))
        .is_ok()
    );
    assert!(ok(json!({"op":"operationGet","sessionId":"s-1","operationId":"op-1"})).is_ok());
    assert!(ok(json!({"op":"operationCancel","sessionId":"s-1","operationId":"op-1"})).is_ok());
    assert!(
        ok(json!({"op":"activitiesList","limit":10,"before":{"updatedAt":123,"id":"a-1"}})).is_ok()
    );
    assert!(ok(json!({"op":"automationShow","itemId":"w-1"})).is_ok());
    assert!(ok(json!({"op":"automationSettings","sessionId":"s-1"})).is_ok());

    for bad in [
        // Disallowed, unpaginated, or removed non-CAS ops.
        json!({"op":"automationCancel","itemId":"w-1"}),
        json!({"op":"automationList"}),
        json!({"op":"automationRegister","sessionId":"s-1"}),
        json!({"op":"automationRun","sessionId":"s-1"}),
        json!({"op":"automationConfigure","sessionId":"s-1"}),
        // Forged scope / batchId / unknown fields.
        json!({"op":"operationsList","sessionId":"s-1","workspaceId":"lw_other"}),
        json!({"op":"operationsList","sessionId":"s-1","batchId":"b-1"}),
        json!({"op":"operationCancel","sessionId":"s-1","operationId":"op-1","userId":"attacker"}),
        json!({"op":"automationShow","itemId":"w-1","machineId":"m-other"}),
        // Bounds and control chars.
        json!({"op":"operationsList","sessionId":" s-1 "}),
        json!({"op":"operationsList","sessionId":"s\n1"}),
        json!({"op":"operationsList","sessionId":"s-1","limit":0}),
        json!({"op":"operationsList","sessionId":"s-1","limit":51}),
        json!({"op":"operationsList","sessionId":"s-1","state":"pending"}),
        json!({"op":"operationsList","sessionId":"s-1","cursor":"c".repeat(MAX_CURSOR_BYTES + 1)}),
        json!({"op":"operationGet","sessionId":"s-1","operationId":""}),
        json!({"op":"automationCancel","itemId":"x".repeat(MAX_ID_BYTES + 1)}),
        json!({"op":"activitiesList","before":{"updatedAt":1,"id":" bad "}}),
    ] {
        assert!(
            matches!(ok(bad.clone()), Err(Error::InvalidRequest)),
            "{bad}"
        );
    }
}

#[test]
fn operation_projection_preserves_unknown_statuses_and_bounds_payloads() {
    let raw = json!({
        "operations": [
            {
                "id": "op-1",
                "kind": "session_chat",
                "state": "future_state_v9",
                "createdAt": "2026-12-30T00:00:00.000Z",
                "deadlineAt": "2026-12-30T01:00:00.000Z",
                "secret": "drop-me",
                "items": [
                    {
                        "status": "awaiting_external_v2",
                        "target": { "sessionId": "s-2", "userTurnId": "t-2", "extra": "drop" },
                        "inputDurable": true,
                        "output": { "text": "x".repeat(MAX_TEXT_BYTES + 500) },
                        "error": {
                            "code": "RATE_LIMIT",
                            "message": format!("boom\n{}", "e".repeat(400)),
                            "retryable": false
                        }
                    }
                ]
            }
        ],
        "nextCursor": "next-1"
    });
    let out = project_orchestration_response(
        "operationsList",
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload: raw }),
    )
    .unwrap();
    assert_eq!(out["ok"], json!(true));
    assert_eq!(out["nextCursor"], json!("next-1"));
    let op = &out["operations"][0];
    assert_eq!(op["state"], json!("future_state_v9"));
    assert!(op.get("secret").is_none());
    let item = &op["items"][0];
    assert_eq!(item["status"], json!("awaiting_external_v2"));
    assert!(item["target"].get("extra").is_none());
    assert!(item["output"]["text"].as_str().unwrap().len() <= MAX_TEXT_BYTES);
    let err_msg = item["error"]["message"].as_str().unwrap();
    assert!(err_msg.len() <= MAX_ERROR_BYTES);
    assert!(!err_msg.contains('\n'));

    let err_out = project_orchestration_response(
        "operationCancel",
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error {
            error: McpStructuredError::new(
                "OPERATION_NOT_FOUND",
                format!("missing\n{}", "z".repeat(400)),
                false,
            ),
        }),
    )
    .unwrap();
    assert_eq!(err_out["ok"], json!(false));
    assert_eq!(err_out["errorCode"], json!("OPERATION_NOT_FOUND"));
    assert!(err_out["error"].as_str().unwrap().len() <= MAX_ERROR_BYTES);
}

#[test]
fn automation_page_preserves_receipt_cursor_but_only_links_the_matching_wait() {
    let raw = json!({
        "items": [
            {
                "id": "receipt-1",
                "sessionId": "s-1",
                "state": "interrupted_unknown_v3",
                "scope": {"sessionId":"s-1", "workspaceId":"lw_docs"},
                "ruleId":"w-1",
                "event":{"id":"w-1","type":"automation.condition.completed"},
                "intent":{
                    "action":{"kind":"agent.invoke","parameters":{"input":{"resumeText":"private"}}},
                    "condition":{"kind":"automation.wait.ready","parameters":{"waitId":"w-1"}}
                }
            }
        ],
        "nextCursor": { "updatedAt": 999, "id": "receipt-1" }
    });
    let mut mismatch = raw["items"][0].clone();
    let resp = AppResponse::AutomationResult { payload: raw };
    let projected = project_automation_response("activitiesList", None, resp).unwrap();
    assert_eq!(
        projected["items"][0]["state"],
        json!("interrupted_unknown_v3")
    );
    assert_eq!(projected["items"][0]["id"], "receipt-1");
    assert_eq!(projected["items"][0]["waitId"], "w-1");
    assert_eq!(projected["items"][0]["intent"], "agent.invoke");
    assert_eq!(
        projected["nextCursor"],
        json!({ "updatedAt": 999, "id": "receipt-1" })
    );
    mismatch["scope"]["sessionId"] = json!("other");
    assert!(
        crate::next::automation::activity_summary(&mismatch)
            .get("waitId")
            .is_none()
    );
    mismatch["scope"]["sessionId"] = json!("s-1");
    mismatch["intent"]["condition"]["parameters"]["waitId"] = json!("other");
    assert!(
        crate::next::automation::activity_summary(&mismatch)
            .get("waitId")
            .is_none()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn wait_inspection_is_read_only_and_cancel_requires_the_inspected_session_and_version() {
    use crate::next::{
        DesktopNextAction::{Automation, Inbox},
        test_support::{Window, seed_session, server},
    };
    use lody_ports::{
        AutomationRegistrationInput, AutomationStorePort as _, AutomationWaitState,
        AutomationWorkspaceScope, MachineId, UserId,
    };
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let home = tempfile::tempdir().unwrap();
    let state = server(home.path()).await;
    let sid = "watched";
    let scope = AutomationWorkspaceScope {
        workspace_id: seed_session(&state, sid),
        machine_id: MachineId(state.agent_subsystem.active_machine_id().unwrap()),
    };
    seed_session(&state, "other");
    let store = SqliteAutomationStore::new(SqliteDataLayout::with_machine_id(
        &state.data_dir,
        scope.machine_id.0.clone(),
    ));
    // Due after the fixture's frozen clock so only explicit cancellations run.
    let register = |key: &str| {
        store
            .register_wait(
                &scope,
                &SessionId(sid.into()),
                &UserId("local:owner".into()),
                &AutomationRegistrationInput {
                    program: "async () => false".into(),
                    key: Some(key.into()),
                    interval_ms: 60_000,
                    reason: Some("fixture".into()),
                    expires_at: None,
                },
                1_760_000_060_000,
            )
            .unwrap()
    };
    let wait = register("inspect");
    let left = Window::attach(&state, "inbox-left").await;
    let right = Window::attach(&state, "inbox-right").await;
    let old = left
        .request(Inbox, json!({"op":"automationShow","itemId":wait.id}))
        .await;
    let current = right
        .request(Automation, json!({"op":"show","itemId":wait.id}))
        .await;
    let item = &current["value"]["item"];
    assert_eq!(item["id"], wait.id, "{current}");
    assert_eq!(item["sessionId"], sid);
    assert_eq!(item["state"], "waiting");
    assert_eq!(item["updatedAt"], wait.updated_at);
    assert!(item.get("program").is_none());
    assert_eq!(
        old["value"],
        json!({"op":"automationShow","item":item}),
        "{old}"
    );

    let legacy = left
        .request(Inbox, json!({"op":"automationCancel","itemId":wait.id}))
        .await;
    assert_eq!(legacy["error"], "invalidRequest", "{legacy}");
    let mcp = left
        .request(
            Inbox,
            json!({
                "op":"operationCancel","operationId":wait.id,"sessionId":sid
            }),
        )
        .await;
    assert_eq!(mcp["value"]["ok"], false, "{mcp}");
    let cancel = json!({
        "op":"cancel", "itemId":item["id"], "sessionId":item["sessionId"],
        "expectedState":item["state"], "expectedUpdatedAt":item["updatedAt"]
    });
    let mut wrong = cancel.clone();
    wrong["sessionId"] = json!("other");
    assert_eq!(
        left.request(Automation, wrong).await["error"],
        "unauthorized"
    );
    let mut stale = cancel.clone();
    stale["expectedUpdatedAt"] = json!(wait.updated_at - 1);
    assert_eq!(left.request(Automation, stale).await["error"], "stale");
    assert_eq!(
        store.get_wait(&scope, &wait.id).unwrap(),
        Some(wait.clone())
    );

    let saved = right.request(Automation, cancel.clone()).await;
    assert_eq!(saved["value"]["item"]["state"], "cancelled", "{saved}");
    assert_eq!(
        left.request(Automation, cancel.clone()).await["error"],
        "stale"
    );
    assert_eq!(
        store.get_wait(&scope, &wait.id).unwrap().unwrap().state,
        AutomationWaitState::Cancelled
    );
    let pending = register("preserve");
    let mut revoked = cancel;
    revoked["itemId"] = json!(pending.id);
    std::fs::write(
        state.data_dir.join("local-identity.json"),
        br#"{"userId":"local:other"}"#,
    )
    .unwrap();
    assert_eq!(
        right.request(Automation, revoked).await["error"],
        "unauthorized"
    );
    assert_eq!(store.get_wait(&scope, &pending.id).unwrap(), Some(pending));
    drop((left, right, store));
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[test]
fn writable_check_rejects_foreign_machine_and_archived_sessions() {
    let ok = json!({
        "userId": "local:owner",
        "machineId": "m-1",
        "isArchived": false,
        "status": { "type": "idle" }
    })
    .as_object()
    .unwrap()
    .clone();
    assert_eq!(check_session_writable(&ok, "m-1"), Ok(()));
    assert_eq!(
        check_session_writable(&ok, "m-other"),
        Err(Error::Unauthorized)
    );

    let mut archived = ok;
    archived.insert("isArchived".to_owned(), json!(true));
    assert_eq!(
        check_session_writable(&archived, "m-1"),
        Err(Error::InvalidRequest)
    );
}
