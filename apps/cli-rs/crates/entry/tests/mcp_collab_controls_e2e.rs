//! Exercise the JSON-RPC → application boundary with a deterministic queue and
//! an interrupted first delivery. Storage-level status races live in runtime.
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, McpChatRequest, McpOrchestrationOutcome,
    McpSessionManageAction, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_entry::{McpDispatcher, McpRequestContext};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct State {
    withdrawn: bool,
    interrupted: bool,
    chat: Option<McpChatRequest>,
}

#[derive(Default)]
struct Service(Mutex<State>);

impl ApplicationService for Service {
    fn execute(&self, caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
        assert!(
            matches!(caller,VerifiedPrincipal::AgentSession{session_id,..} if session_id.0=="sender")
        );
        let mut state = self.0.lock().unwrap();
        let payload = match cmd {
            AppCommand::McpSessionManage { req } => {
                assert_eq!(req.invoking_session_id.0, "sender");
                match req.action {
                    McpSessionManageAction::WithdrawInput {
                        session_id,
                        user_turn_id,
                    } => {
                        assert_eq!(session_id, "targ");
                        let outcome = match user_turn_id.as_str() {
                            "pending" if state.withdrawn => "already_withdrawn",
                            "pending" => {
                                state.withdrawn = true;
                                "withdrawn"
                            }
                            other => other,
                        };
                        json!({"sessionId":"target-full","userTurnId":user_turn_id,"outcome":outcome})
                    }
                    McpSessionManageAction::Share {
                        request_id,
                        purpose,
                        session_ids,
                    } => json!({"requestId":request_id,"purpose":purpose,"sessionIds":session_ids}),
                    _ => panic!("unexpected action"),
                }
            }
            AppCommand::McpSessionChat { req } => {
                assert!(state.withdrawn);
                if state.interrupted {
                    state.interrupted = false;
                    return Err(PortError::new(PortErrorKind::Unavailable, "interrupted"));
                }
                let original = state.chat.get_or_insert_with(|| req.clone());
                assert_eq!(original, &req);
                json!({"operationId":req.operation_id,"sessionId":req.session_id,"prompt":req.prompt})
            }
            _ => panic!("unexpected command"),
        };
        Ok(AppResponse::McpOrchestration(
            McpOrchestrationOutcome::Json { payload },
        ))
    }
    fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
        panic!("unexpected query")
    }
}

async fn call(service: &Arc<Service>, name: &str, args: Value) -> Value {
    let ctx = McpRequestContext {
        workspace_id: WorkspaceId("ws".into()),
        session_id: SessionId("sender".into()),
        machine_id: "m".into(),
        workdir: "/tmp".into(),
        source_turn_id: Some(TurnId("source".into())),
    };
    let response = McpDispatcher::new(service.clone(), "test")
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args}
            }),
        )
        .await
        .unwrap();
    serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

fn replace(id: &str) -> Value {
    json!({"action":"replace","userTurnId":id,"sessionId":"targ","operationId":"retry.1","prompt":" replacement "})
}

#[tokio::test]
async fn replace_reuses_durable_chat_after_interruption_and_binds_source_and_target() {
    let service = Arc::new(Service::default());
    service.0.lock().unwrap().interrupted = true;
    let first = call(&service, "lody_session_queue", replace("pending")).await;
    assert_eq!(first["error"]["retryable"], true);
    let retry = call(&service, "lody_session_queue", replace("pending")).await;
    assert_eq!(retry["withdrawal"]["outcome"], "already_withdrawn");
    assert_eq!(
        retry["chat"],
        json!({"sessionId":"target-full","operationId":"retry.1","prompt":"replacement"})
    );
    assert_eq!(
        retry,
        call(&service, "lody_session_queue", replace("pending")).await
    );
    let state = service.0.lock().unwrap();
    let sent = state.chat.as_ref().unwrap();
    assert_eq!(sent.source_turn_id.as_ref().unwrap(), "source");
    assert_eq!(sent.invoking_session_id.0, "sender");
}

#[tokio::test]
async fn replace_validates_before_mutation_and_only_sends_for_confirmed_withdrawals() {
    let service = Arc::new(Service::default());
    for (key, value) in [
        ("operationId", json!("bad/id")),
        ("operationId", json!("a".repeat(65))),
        ("prompt", json!(" ")),
        ("sourceTurnId", json!("spoof")),
        ("userTurnId", Value::Null),
    ] {
        let mut args = replace("pending");
        args[key] = value;
        let reply = call(&service, "lody_session_queue", args).await;
        assert_eq!(reply["error"]["code"], "INVALID_INPUT");
    }
    for outcome in ["already_started", "not_found", "not_owner", "error"] {
        let reply = call(&service, "lody_session_queue", replace(outcome)).await;
        assert_eq!(reply["withdrawal"]["outcome"], outcome);
        assert!(reply.get("chat").is_none());
    }
    assert!(!service.0.lock().unwrap().withdrawn);
    let reply = call(&service, "lody_session_queue", replace("pending")).await;
    assert_eq!(reply["withdrawal"]["outcome"], "withdrawn");
    assert_eq!(reply["chat"]["operationId"], "retry.1");
}

#[tokio::test]
async fn share_always_includes_source_and_rejects_approval_or_identity_fields() {
    let service = Arc::new(Service::default());
    let mut args = json!({"action":"share","arguments":{"requestId":"request_1","purpose":" review ","sessionIds":["other","sender","other"]}});
    let reply = call(&service, "lody_session_manage", args.clone()).await;
    assert_eq!(
        reply,
        json!({"requestId":"request_1","purpose":"review","sessionIds":["sender","other"]})
    );
    for (key, value) in [
        ("approve", json!(true)),
        ("sourceTurnId", json!("other")),
        ("sessionIds", json!(vec!["id"; 32])),
        ("purpose", json!("🙂".repeat(141))),
        ("requestId", json!("a.b")),
    ] {
        let mut invalid = args.clone();
        invalid["arguments"][key] = value;
        let error = call(&service, "lody_session_manage", invalid).await;
        assert_eq!(error["error"]["code"], "INVALID_INPUT");
    }
    args["action"] = json!("withdraw_input");
    assert_eq!(
        call(&service, "lody_session_manage", args).await["error"]["code"],
        "INVALID_INPUT"
    );
}
