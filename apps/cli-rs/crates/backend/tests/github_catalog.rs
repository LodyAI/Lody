use axum::{Json, Router, routing::post};
use lody_backend::{ControlBackendPortAdapter, ConvexControlBackend, ServerProfile};
use lody_ports::{BackendPort, PortErrorKind, UserId, VirtualClock, WorkspaceId};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::net::TcpListener;

async fn query(Json(body): Json<Value>) -> Json<Value> {
    let workspace = body["args"]["workspaceId"].as_str().unwrap();
    assert_eq!(
        body,
        json!({
            "format":"json", "path":"github:listWorkspaceRepositoriesForCliToken",
            "args":{"cliToken":"synthetic-token","workspaceId":workspace,
                "requesterUserId":"delegated","enabledOnly":true}
        })
    );
    let repo = |name: &str| {
        json!({"id": 42, "name":name,"private":true,
        "fullName":format!("Example/{name}"),"worktreeSetup":{"scripts":{"bash":"private-script"}}})
    };
    Json(match workspace {
        "denied" => {
            json!({"status":"error","errorCode":"FORBIDDEN","errorMessage":"private-message synthetic-token"})
        }
        "invalid" => json!({"status":"success","value":{"valid":false,"repositories":[]}}),
        "bad" => {
            json!({"status":"success","value":{"valid":true,"repositories":[{"fullName":"private-message"}]}})
        }
        "ws" => json!({"status":"success","value":{"valid":true,
            "repositories":[repo("unrelated"),repo("Tools"),repo("Tools-two")]}}),
        _ => panic!("unexpected workspace"),
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scoped_query_filters_before_limit_and_redacts_errors() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, Router::new().route("/api/query", post(query)))
            .await
            .unwrap();
    });
    let profile = ServerProfile::from_discovery_json(
        &url,
        &json!({
            "schemaVersion":1,"instanceId":"test","controlApiUrl":url,"authIssuerUrl":url,
            "authMethods":[{"kind":"browser_token_exchange"}],
            "capabilities":{"features":{"capabilities":["scmIntegration"]},"rpcSecretV2":false}
        })
        .to_string(),
        Default::default(),
    )
    .unwrap();
    let backend = ControlBackendPortAdapter::new(Arc::new(
        ConvexControlBackend::from_profile(
            profile,
            Some("synthetic-token".into()),
            Arc::new(VirtualClock::new(0)),
        )
        .unwrap(),
    ));
    let list = |ws: &str| {
        backend.list_github_repositories(
            &WorkspaceId(ws.into()),
            &UserId("delegated".into()),
            Some(" tOoLs "),
            Some(1),
        )
    };
    let rows = list("ws").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].full_name, "Example/Tools");
    assert_eq!(rows[0].default_branch, None);
    for (ws, kind) in [
        ("denied", PortErrorKind::Forbidden),
        ("invalid", PortErrorKind::Unauthorized),
        ("bad", PortErrorKind::Internal),
    ] {
        let err = list(ws).unwrap_err();
        assert_eq!(err.kind(), kind);
        assert!(!format!("{err:?}").contains("private-message"));
        assert!(!format!("{err:?}").contains("synthetic-token"));
    }
    server.abort();
}
