//! Cloud push notification and permission inbox transport over Convex HTTP actions.
//!
//! Wire payloads match `apps/cli/src/lib/notifications/notification-service.ts`:
//! - `notifications:notifySessionCompleted` omits top-level `sessionTitle` and `pullRequests`.
//! - `notifications:notifyPermissionRequested` sends `deliveryVersion: 1` and omits
//!   `sessionTitle`, `toolTitle`, and `toolKind`.
//! - `notifications:recordPermissionRequested` sends optional `sessionTitle`, `toolTitle`,
//!   `toolKind`, and `requestKind`.
//! - `notifications:resolvePermissionRequested` clears the permission alert/inbox record.

use crate::convex_client::ConvexAsyncClient;
use lody_ports::{
    LiveActivitySummaryRequest, LiveActivitySyncResult, PermissionNotificationRequest,
    PermissionResolutionRequest, PortResult, TurnOutcomeNotificationRequest,
};
use serde_json::{Map, Value, json};

pub(crate) async fn notify_session_completed(
    convex: &ConvexAsyncClient,
    cli_token: &str,
    req: &TurnOutcomeNotificationRequest,
) -> PortResult<()> {
    let mut args = Map::new();
    args.insert("cliToken".to_string(), Value::String(cli_token.to_string()));
    args.insert(
        "sessionId".to_string(),
        Value::String(req.session_id.0.clone()),
    );
    args.insert(
        "occurrenceId".to_string(),
        Value::String(req.occurrence_id.clone()),
    );
    args.insert(
        "outcome".to_string(),
        Value::String(req.outcome.as_str().to_string()),
    );
    if let Some(presentation) = &req.presentation {
        args.insert("presentation".to_string(), json!(presentation));
    }
    args.insert(
        "workspaceId".to_string(),
        Value::String(req.workspace_id.0.clone()),
    );
    args.insert(
        "workspaceSlug".to_string(),
        Value::String(req.workspace_slug.clone()),
    );
    args.insert("userId".to_string(), Value::String(req.user_id.0.clone()));
    drop(
        convex
            .call_convex(
                "action",
                "notifications:notifySessionCompleted",
                Value::Object(args),
            )
            .await?,
    );
    Ok(())
}

pub(crate) async fn notify_permission_requested(
    convex: &ConvexAsyncClient,
    cli_token: &str,
    req: &PermissionNotificationRequest,
) -> PortResult<()> {
    let mut args = Map::new();
    args.insert("cliToken".to_string(), Value::String(cli_token.to_string()));
    args.insert("deliveryVersion".to_string(), json!(1));
    if let Some(presentation) = &req.presentation {
        args.insert("presentation".to_string(), json!(presentation));
    }
    args.insert(
        "sessionId".to_string(),
        Value::String(req.session_id.0.clone()),
    );
    args.insert(
        "requestId".to_string(),
        Value::String(req.request_id.clone()),
    );
    args.insert(
        "toolCallId".to_string(),
        Value::String(req.tool_call_id.clone()),
    );
    if let Some(request_kind) = &req.request_kind {
        args.insert(
            "requestKind".to_string(),
            Value::String(request_kind.clone()),
        );
    }
    args.insert(
        "workspaceId".to_string(),
        Value::String(req.workspace_id.0.clone()),
    );
    args.insert(
        "workspaceSlug".to_string(),
        Value::String(req.workspace_slug.clone()),
    );
    args.insert("userId".to_string(), Value::String(req.user_id.0.clone()));
    drop(
        convex
            .call_convex(
                "action",
                "notifications:notifyPermissionRequested",
                Value::Object(args),
            )
            .await?,
    );
    Ok(())
}

pub(crate) async fn record_permission_requested(
    convex: &ConvexAsyncClient,
    cli_token: &str,
    req: &PermissionNotificationRequest,
) -> PortResult<()> {
    let mut args = Map::new();
    args.insert("cliToken".to_string(), Value::String(cli_token.to_string()));
    args.insert(
        "sessionId".to_string(),
        Value::String(req.session_id.0.clone()),
    );
    args.insert(
        "requestId".to_string(),
        Value::String(req.request_id.clone()),
    );
    args.insert(
        "toolCallId".to_string(),
        Value::String(req.tool_call_id.clone()),
    );
    if let Some(tool_title) = &req.tool_title {
        args.insert("toolTitle".to_string(), Value::String(tool_title.clone()));
    }
    if let Some(tool_kind) = &req.tool_kind {
        args.insert("toolKind".to_string(), Value::String(tool_kind.clone()));
    }
    if let Some(request_kind) = &req.request_kind {
        args.insert(
            "requestKind".to_string(),
            Value::String(request_kind.clone()),
        );
    }
    if let Some(session_title) = &req.session_title {
        args.insert(
            "sessionTitle".to_string(),
            Value::String(session_title.clone()),
        );
    }
    args.insert(
        "workspaceId".to_string(),
        Value::String(req.workspace_id.0.clone()),
    );
    args.insert(
        "workspaceSlug".to_string(),
        Value::String(req.workspace_slug.clone()),
    );
    args.insert("userId".to_string(), Value::String(req.user_id.0.clone()));
    drop(
        convex
            .call_convex(
                "action",
                "notifications:recordPermissionRequested",
                Value::Object(args),
            )
            .await?,
    );
    Ok(())
}

pub(crate) async fn resolve_permission_requested(
    convex: &ConvexAsyncClient,
    cli_token: &str,
    req: &PermissionResolutionRequest,
) -> PortResult<()> {
    let args = json!({
        "cliToken": cli_token,
        "sessionId": req.session_id.0,
        "requestId": req.request_id,
        "toolCallId": req.tool_call_id,
        "workspaceId": req.workspace_id.0,
        "userId": req.user_id.0,
    });
    drop(
        convex
            .call_convex("action", "notifications:resolvePermissionRequested", args)
            .await?,
    );
    Ok(())
}

pub(crate) async fn sync_live_activity_summary(
    convex: &ConvexAsyncClient,
    cli_token: &str,
    req: &LiveActivitySummaryRequest,
) -> PortResult<LiveActivitySyncResult> {
    let args = json!({
        "cliToken": cli_token,
        "workspaceId": req.workspace_id.0,
        "userId": req.user_id.0,
        "activityId": req.activity_id,
        "totalCount": req.total_count,
        "statusCounts": req.status_counts,
        "items": req.items,
        "updatedAt": req.updated_at,
    });
    let value = convex
        .call_convex("action", "notifications:syncLiveActivitySummary", args)
        .await?;
    let sent = value.get("sent").and_then(Value::as_bool).unwrap_or(false);
    if sent {
        let ended = value.get("ended").and_then(Value::as_bool).unwrap_or(false);
        Ok(LiveActivitySyncResult::sent(ended))
    } else {
        let reason = value
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        Ok(LiveActivitySyncResult::not_sent(reason))
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::control_backend::{ControlBackendPortAdapter, ConvexControlBackend};
    use axum::extract::State;
    use axum::routing::post;
    use axum::{Json, Router};
    use lody_core::ServerProfile;
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, NotificationOutcome, NotificationPresentation,
        SessionId, UserId, VirtualClock, WorkspaceId,
    };
    use parking_lot::Mutex;
    use std::sync::Arc;
    use tokio::net::TcpListener;

    #[derive(Clone, Default)]
    struct RecordedActions {
        bodies: Arc<Mutex<Vec<Value>>>,
    }

    async fn mock_action(
        State(state): State<RecordedActions>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        state.bodies.lock().push(body);
        Json(json!({ "status": "success", "value": null }))
    }

    fn test_profile(control_api_url: &str, with_notifications: bool) -> ServerProfile {
        let caps = if with_notifications {
            json!(["cloudSync", "notifications"])
        } else {
            json!(["cloudSync"])
        };
        let doc = json!({
            "schemaVersion": 1,
            "instanceId": "notif-test",
            "controlApiUrl": control_api_url,
            "authIssuerUrl": control_api_url,
            "capabilities": {
                "capabilities": caps
            }
        });
        ServerProfile::from_discovery_json(
            control_api_url,
            &doc.to_string(),
            BackendNetworkPolicy::default(),
        )
        .expect("discovery profile")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn convex_notification_actions_match_ts_wire_contract() {
        let state = RecordedActions::default();
        let app = Router::new()
            .route("/api/action", post(mock_action))
            .with_state(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_700_000_000_000));

        // Without PlatformCapability::Notifications, BackendPort::notifications() is None.
        let disabled_backend = ConvexControlBackend::from_profile(
            test_profile(&origin, false),
            Some("cli_tok_notif".to_string()),
            Arc::clone(&clock),
        )
        .expect("disabled backend");
        let disabled_adapter = ControlBackendPortAdapter::new(Arc::new(disabled_backend));
        assert!(disabled_adapter.notifications().is_none());

        // With PlatformCapability::Notifications, all 4 actions send the exact TS wire payload.
        let backend = ConvexControlBackend::from_profile(
            test_profile(&origin, true),
            Some("cli_tok_notif".to_string()),
            Arc::clone(&clock),
        )
        .expect("backend");
        let adapter = ControlBackendPortAdapter::new(Arc::new(backend));
        let port = adapter.notifications().expect("notifications port");

        let presentation = NotificationPresentation {
            kind: "schedule".to_string(),
            conversation_title: Some("Dep check".to_string()),
            schedule_name: Some("Daily check".to_string()),
            project_name: Some("lody".to_string()),
            pull_request_number: Some(42),
            reply_preview: Some("All green".to_string()),
        };

        port.notify_session_completed(&TurnOutcomeNotificationRequest {
            workspace_id: WorkspaceId("ws-1".to_string()),
            workspace_slug: "ws-1".to_string(),
            session_id: SessionId("sess-1".to_string()),
            user_id: UserId("user-1".to_string()),
            occurrence_id: "turn-1".to_string(),
            outcome: NotificationOutcome::Failed,
            presentation: Some(presentation.clone()),
        })
        .expect("notify_session_completed");

        let perm_req = PermissionNotificationRequest {
            workspace_id: WorkspaceId("ws-1".to_string()),
            workspace_slug: "ws-1".to_string(),
            session_id: SessionId("sess-1".to_string()),
            user_id: UserId("user-1".to_string()),
            request_id: "req-1".to_string(),
            tool_call_id: "tc-1".to_string(),
            request_kind: Some("ask_user_question".to_string()),
            session_title: Some("Private title".to_string()),
            tool_title: Some("/private/path".to_string()),
            tool_kind: Some("execute".to_string()),
            presentation: Some(presentation),
        };
        port.record_permission_requested(&perm_req)
            .expect("record_permission_requested");
        port.notify_permission_requested(&perm_req)
            .expect("notify_permission_requested");
        port.resolve_permission_requested(&PermissionResolutionRequest {
            workspace_id: WorkspaceId("ws-1".to_string()),
            session_id: SessionId("sess-1".to_string()),
            user_id: UserId("user-1".to_string()),
            request_id: "req-1".to_string(),
            tool_call_id: "tc-1".to_string(),
        })
        .expect("resolve_permission_requested");

        let bodies = state.bodies.lock().clone();
        assert_eq!(bodies.len(), 4);

        // 1. notifySessionCompleted: no top-level sessionTitle / pullRequests.
        assert_eq!(bodies[0]["path"], "notifications:notifySessionCompleted");
        let a0 = &bodies[0]["args"];
        assert_eq!(a0["cliToken"], "cli_tok_notif");
        assert_eq!(a0["outcome"], "failed");
        assert_eq!(a0["occurrenceId"], "turn-1");
        assert_eq!(a0["presentation"]["kind"], "schedule");
        assert_eq!(a0["presentation"]["replyPreview"], "All green");
        assert!(a0.get("sessionTitle").is_none());
        assert!(a0.get("pullRequests").is_none());

        // 2. recordPermissionRequested: carries optional titles for inbox record.
        assert_eq!(bodies[1]["path"], "notifications:recordPermissionRequested");
        let a1 = &bodies[1]["args"];
        assert_eq!(a1["requestId"], "req-1");
        assert_eq!(a1["requestKind"], "ask_user_question");
        assert_eq!(a1["sessionTitle"], "Private title");
        assert_eq!(a1["toolTitle"], "/private/path");

        // 3. notifyPermissionRequested: deliveryVersion 1, NEVER sends sessionTitle/toolTitle/toolKind.
        assert_eq!(bodies[2]["path"], "notifications:notifyPermissionRequested");
        let a2 = &bodies[2]["args"];
        assert_eq!(a2["deliveryVersion"], 1);
        assert_eq!(a2["requestId"], "req-1");
        assert_eq!(a2["requestKind"], "ask_user_question");
        assert!(a2.get("sessionTitle").is_none());
        assert!(a2.get("toolTitle").is_none());
        assert!(a2.get("toolKind").is_none());

        // 4. resolvePermissionRequested.
        assert_eq!(
            bodies[3]["path"],
            "notifications:resolvePermissionRequested"
        );
        let a3 = &bodies[3]["args"];
        assert_eq!(a3["requestId"], "req-1");
        assert_eq!(a3["toolCallId"], "tc-1");

        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_live_activity_summary_wire_contract_matches_ts() {
        let state = RecordedActions::default();
        let app = Router::new()
            .route(
                "/api/action",
                post(
                    |State(state): State<RecordedActions>, Json(body): Json<Value>| async move {
                        state.bodies.lock().push(body);
                        Json(json!({ "status": "success", "value": { "sent": true, "ended": false } }))
                    },
                ),
            )
            .with_state(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let profile = test_profile(&origin, true);
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let control = Arc::new(
            ConvexControlBackend::from_profile(profile, Some("cli_tok_la".to_string()), clock)
                .expect("convex backend"),
        );
        let adapter = ControlBackendPortAdapter::from(control);
        let port = adapter.notifications().expect("notifications capability");

        let result = port
            .sync_live_activity_summary(&lody_ports::LiveActivitySummaryRequest {
                workspace_id: WorkspaceId("ws-1".into()),
                user_id: UserId("user-1".into()),
                activity_id: "lody-conversations:v5:ws-1:user-1".into(),
                total_count: 1,
                status_counts: lody_ports::LiveActivityStatusCounts {
                    permission: 0,
                    question: 0,
                    running: 1,
                    unread: 0,
                },
                items: vec![lody_ports::LiveActivityConversationItem {
                    id: "sess-1".into(),
                    status: lody_ports::LiveActivityConversationStatus::Running,
                    status_label: "Running".into(),
                    permission_request_id: None,
                    permission_command: None,
                    agent_logo_kind: "claude".into(),
                    agent_logo_text: "CC".into(),
                    title: "Fix build".into(),
                    updated_at: 1_700_000_000_000,
                    updated_at_label: "now".into(),
                }],
                updated_at: 1_700_000_000_000,
            })
            .expect("sync_live_activity_summary");
        assert!(result.sent);
        assert!(!result.ended);

        let bodies = state.bodies.lock();
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[0]["path"], "notifications:syncLiveActivitySummary");
        let args = &bodies[0]["args"];
        assert_eq!(args["cliToken"], "cli_tok_la");
        assert_eq!(args["workspaceId"], "ws-1");
        assert_eq!(args["userId"], "user-1");
        assert_eq!(args["activityId"], "lody-conversations:v5:ws-1:user-1");
        assert_eq!(args["totalCount"], 1);
        assert_eq!(args["statusCounts"]["running"], 1);
        assert_eq!(args["items"][0]["id"], "sess-1");
        assert_eq!(args["items"][0]["agentLogoKind"], "claude");
        assert!(args["items"][0].get("permissionRequestId").is_none());
        assert!(args.get("permissionAlert").is_none());

        server.abort();
    }
}
