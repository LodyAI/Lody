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
    assert!(ok(json!({"op":"automationCancel","itemId":"w-1"})).is_ok());
    assert!(ok(json!({"op":"automationSettings","sessionId":"s-1"})).is_ok());

    for bad in [
        // Disallowed or unpaginated ops.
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
fn automation_projection_preserves_unknown_states_and_extracts_session_for_recheck() {
    let raw = json!({
        "items": [
            {
                "id": "w-1",
                "sessionId": "s-1",
                "state": "interrupted_unknown_v3",
                "note": "line1\nline2",
                "nested": { "a": { "b": { "c": { "d": { "e": { "f": "deep" } } } } } }
            }
        ],
        "nextCursor": { "updatedAt": 999, "id": "w-1" }
    });
    let resp = AppResponse::AutomationResult { payload: raw };
    let projected = project_automation_response("activitiesList", None, resp).unwrap();
    assert_eq!(
        projected["items"][0]["state"],
        json!("interrupted_unknown_v3")
    );
    assert_eq!(projected["items"][0]["note"], json!("line1 line2"));
    assert_eq!(
        projected["nextCursor"],
        json!({ "updatedAt": 999, "id": "w-1" })
    );

    let show = AppResponse::AutomationResult {
        payload: json!({ "id": "w-1", "sessionId": "s-secret", "state": "waiting" }),
    };
    assert_eq!(
        extract_returned_session_id(&show),
        Some(SessionId("s-secret".to_owned()))
    );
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
