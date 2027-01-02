use super::*;
use lody_app_protocol::next::WorkspaceId;
use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;

#[derive(Default)]
struct StubGoalPort {
    goal_calls: Mutex<Vec<SessionGoalRequest>>,
    title_calls: Mutex<Vec<SessionGenerateTitleRequest>>,
    goal_reply: Mutex<Option<PortResult<SessionGoalOutcome>>>,
    title_reply: Mutex<Option<PortResult<SessionGenerateTitleOutcome>>>,
}

impl SessionTitleGoalPort for StubGoalPort {
    fn control_session_goal(&self, request: SessionGoalRequest) -> PortResult<SessionGoalOutcome> {
        self.goal_calls.lock().push(request.clone());
        self.goal_reply.lock().take().unwrap_or_else(|| {
            Ok(SessionGoalOutcome::with_disposition(
                request.session_id.0,
                request.action,
                SessionGoalDisposition::Applied,
                None,
            ))
        })
    }

    fn generate_session_title(
        &self,
        request: SessionGenerateTitleRequest,
    ) -> PortResult<SessionGenerateTitleOutcome> {
        self.title_calls.lock().push(request.clone());
        self.title_reply.lock().take().unwrap_or_else(|| {
            Ok(SessionGenerateTitleOutcome::ok(
                request.session_id.0,
                "Fix Router",
            ))
        })
    }
}

fn visible_meta(archived: bool, machine_id: &str) -> Map<String, Value> {
    json!({
        "userId": "local:owner",
        "machineId": machine_id,
        "historyBackend": "roost",
        "isArchived": archived,
        "status": { "type": "idle" },
    })
    .as_object()
    .expect("meta map")
    .clone()
}

fn ws() -> WorkspaceId {
    WorkspaceId("lw_test".to_owned())
}

fn caller(role: ClientRole, workspace_id: &WorkspaceId) -> GoalCaller<'_> {
    GoalCaller {
        role,
        ws: workspace_id,
        user_id: "local:owner",
        machine_id: "m-1",
    }
}

#[test]
fn request_validation_enforces_closed_ops_fields_and_bounds() {
    let parse_req = |v: Value| parse::<GoalRequest>(v).and_then(GoalRequest::validate);
    assert!(parse_req(json!({"op":"get","sessionId":"s-1"})).is_ok());
    assert!(parse_req(json!({"op":"generateTitle","sessionId":"s-1"})).is_ok());
    assert!(
        parse_req(json!({"op":"control","sessionId":"s-1","action":"set","objective":" Ship v2 "}))
            .is_ok()
    );
    assert!(parse_req(json!({"op":"control","sessionId":"s-1","action":"pause"})).is_ok());

    for bad in [
        json!({"op":"unknown","sessionId":"s-1"}),
        json!({"op":"get","sessionId":"s-1","workspaceId":"lw_other"}),
        json!({"op":"control","sessionId":"s-1","action":"pause","machineId":"m-other"}),
        json!({"op":"generateTitle","sessionId":"s-1","userId":"attacker"}),
        json!({"op":"get","sessionId":""}),
        json!({"op":"get","sessionId":" s-1 "}),
        json!({"op":"get","sessionId":"bad\nid"}),
        json!({"op":"get","sessionId":"x".repeat(MAX_SESSION_ID_BYTES + 1)}),
        json!({"op":"control","sessionId":"s-1","action":"set"}),
        json!({"op":"control","sessionId":"s-1","action":"set","objective":"   "}),
        json!({"op":"control","sessionId":"s-1","action":"set","objective":"a\0b"}),
        json!({
            "op": "control",
            "sessionId": "s-1",
            "action": "set",
            "objective": "a".repeat(MAX_OBJECTIVE_CHARS + 1)
        }),
        json!({
            "op": "control",
            "sessionId": "s-1",
            "action": "set",
            "objective": "好".repeat(MAX_OBJECTIVE_BYTES)
        }),
        json!({"op":"control","sessionId":"s-1","action":"clear","objective":"nope"}),
    ] {
        assert!(
            matches!(parse_req(bad.clone()), Err(Error::InvalidRequest)),
            "{bad}"
        );
    }
}

#[test]
fn goal_meta_projection_sanitizes_and_bounds_stored_snapshot() {
    let mut meta = visible_meta(false, "m-1");
    meta.insert(
        "latestGoal".to_owned(),
        json!({
            "type": "goal",
            "threadId": format!("acp-{}\n{}", "t".repeat(200), "tail"),
            "objective": "Ship\u{0000} S3\ngoals",
            "status": "limited",
            "tokenBudget": 10_000,
            "tokensUsed": 250,
            "timeUsedSeconds": 12,
            "createdAt": 1000,
            "updatedAt": 2000,
            "secret": "drop-me"
        }),
    );
    let projected = project_goal_snapshot(&meta).expect("goal projected");
    assert_eq!(projected["status"], json!("blocked"));
    assert_eq!(projected["objective"], json!("Ship S3\ngoals"));
    assert!(projected["threadId"].as_str().unwrap().len() <= MAX_THREAD_ID_BYTES);
    assert_eq!(projected["tokenBudget"], json!(10_000));
    assert!(projected.get("secret").is_none());

    for bad in [
        json!(null),
        json!("text"),
        json!({"status":"weird","objective":"x"}),
        json!({"status":"active","objective":"   "}),
    ] {
        meta.insert("latestGoal".to_owned(), bad);
        assert!(project_goal_snapshot(&meta).is_none());
    }
}

#[test]
fn dispatch_rechecks_role_owner_archive_cancel_and_runtime_before_port_call() {
    let stub = StubGoalPort::default();
    let sid = SessionId("s-1".to_owned());
    let workspace_id = ws();
    let run = |role, recheck: Box<dyn FnOnce() -> Result<Map<String, Value>, Error>>| {
        dispatch_port_blocking(
            caller(role, &workspace_id),
            &sid,
            ValidatedGoalOp::Control {
                action: GoalAction::Set,
                objective: Some("Deliver S3".to_owned()),
            },
            &stub,
            recheck,
        )
    };

    assert_eq!(
        run(
            ClientRole::AgentRunner,
            Box::new(|| Ok(visible_meta(false, "m-1")))
        ),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        run(ClientRole::UiClient, Box::new(|| Err(Error::Closed))),
        Err(Error::Closed)
    );
    assert_eq!(
        run(ClientRole::UiClient, Box::new(|| Err(Error::Unauthorized))),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        run(
            ClientRole::UiClient,
            Box::new(|| Ok(visible_meta(false, "m-other")))
        ),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        run(
            ClientRole::UiClient,
            Box::new(|| Ok(visible_meta(true, "m-1")))
        ),
        Err(Error::InvalidRequest)
    );
    assert!(stub.goal_calls.lock().is_empty());

    let ok = run(
        ClientRole::UiClient,
        Box::new(|| Ok(visible_meta(false, "m-1"))),
    )
    .unwrap();
    assert_eq!(
        ok,
        json!({
            "op": "control",
            "sessionId": "s-1",
            "action": "set",
            "accepted": true,
            "disposition": "applied",
        })
    );
    let calls = stub.goal_calls.lock();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].user_id, "local:owner");
    assert_eq!(calls[0].objective.as_deref(), Some("Deliver S3"));
}

#[test]
fn dispatch_bounds_errors_and_titles_and_isolates_port_failures() {
    let stub = StubGoalPort::default();
    let sid = SessionId("s-1".to_owned());
    let workspace_id = ws();
    let ui_caller = || caller(ClientRole::UiClient, &workspace_id);
    let meta = || Ok(visible_meta(false, "m-1"));

    *stub.goal_reply.lock() = Some(Ok(SessionGoalOutcome::with_disposition(
        "s-1",
        "pause",
        SessionGoalDisposition::Error,
        Some(format!("bad\n\t{}\nend", "e".repeat(400))),
    )));
    let res = dispatch_port_blocking(
        ui_caller(),
        &sid,
        ValidatedGoalOp::Control {
            action: GoalAction::Pause,
            objective: None,
        },
        &stub,
        meta,
    )
    .unwrap();
    assert_eq!(res["accepted"], json!(false));
    assert_eq!(res["disposition"], json!("error"));
    let err_msg = res["error"].as_str().unwrap();
    assert!(err_msg.len() <= MAX_ERROR_BYTES);
    assert!(!err_msg.contains('\n'));

    *stub.goal_reply.lock() = Some(Err(PortError::new(PortErrorKind::Unavailable, "down")));
    assert_eq!(
        dispatch_port_blocking(
            ui_caller(),
            &sid,
            ValidatedGoalOp::Control {
                action: GoalAction::Clear,
                objective: None,
            },
            &stub,
            meta,
        ),
        Err(Error::Unconfirmed)
    );

    *stub.title_reply.lock() = Some(Ok(SessionGenerateTitleOutcome::ok("s-1", "   \n\t  ")));
    let blank_title = dispatch_port_blocking(
        ui_caller(),
        &sid,
        ValidatedGoalOp::GenerateTitle,
        &stub,
        meta,
    )
    .unwrap();
    assert_eq!(blank_title["success"], json!(false));
    assert_eq!(blank_title["errorCode"], json!("GENERATION_FAILED"));

    *stub.title_reply.lock() = Some(Ok(SessionGenerateTitleOutcome::err(
        "s-1",
        SessionGenerateTitleErrorCode::EmptyHistory,
        format!("empty\n{}", "m".repeat(400)),
    )));
    let title_err = dispatch_port_blocking(
        ui_caller(),
        &sid,
        ValidatedGoalOp::GenerateTitle,
        &stub,
        meta,
    )
    .unwrap();
    assert_eq!(title_err["success"], json!(false));
    assert_eq!(title_err["errorCode"], json!("EMPTY_HISTORY"));
    assert!(title_err["error"].as_str().unwrap().len() <= MAX_ERROR_BYTES);

    *stub.title_reply.lock() = Some(Err(PortError::new(PortErrorKind::Forbidden, "denied")));
    assert_eq!(
        dispatch_port_blocking(
            ui_caller(),
            &sid,
            ValidatedGoalOp::GenerateTitle,
            &stub,
            meta,
        ),
        Err(Error::Unauthorized)
    );
}
