#![expect(clippy::disallowed_methods, reason = "test helper task")]
use axum::{Json, Router, routing::post};
use lody_backend::{ControlBackendPortAdapter, ConvexControlBackend, ServerProfile};
use lody_ports::{PortErrorKind, UserId, VirtualClock, WorkspaceId};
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
        "revoked" | "ws" => json!({"status":"success","value":{"valid":true,
            "repositories":[repo("unrelated"),repo("Tools"),repo("Tools-two")]}}),
        _ => panic!("unexpected workspace"),
    })
}

async fn read_token(Json(body): Json<Value>) -> Json<Value> {
    let workspace = body["args"]["workspaceId"].as_str().unwrap();
    assert_eq!(
        body,
        json!({"format":"json","path":"github:getAccessTokenByRepoNameForCli",
        "args":{"workspaceId":workspace,"repoFullName":"Example/Tools","cliToken":"synthetic-token"}})
    );
    let value = match workspace {
        "ws" => json!({"success":true,"token":"checkout-only","expiresAt":"2030-01-01T00:00:00Z"}),
        "revoked" => {
            json!({"success":false,"errorCode":"repo_not_authorized","errorMessage":"private-message synthetic-token"})
        }
        _ => panic!("must not mint for other workspaces"),
    };
    Json(json!({"status":"success","value":value}))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scoped_query_filters_before_limit_and_redacts_errors() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/api/query", post(query))
                .route("/api/action", post(read_token)),
        )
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
    // Mirror the connected daemon's upload adapter. It must preserve checkout authorization.
    let uploader =
        lody_backend::CloudAttachmentClient::from_profile(&profile, Some("synthetic-token".into()))
            .unwrap();
    let backend = ControlBackendPortAdapter::new(Arc::new(
        ConvexControlBackend::from_profile(
            profile,
            Some("synthetic-token".into()),
            Arc::new(VirtualClock::new(0)),
        )
        .unwrap(),
    ));
    let backend = lody_backend::attach_cloud_uploader(Arc::new(backend), Arc::new(uploader));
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
    let auth = |ws: &str, repo: &str| {
        backend.authorize_github_checkout(
            &WorkspaceId(ws.into()),
            &UserId("delegated".into()),
            repo,
        )
    };
    let credential = auth("ws", "example/tools").unwrap().unwrap();
    assert_eq!(credential.repository, "Example/Tools");
    assert_eq!(credential.token, "checkout-only");
    for (ws, repo) in [
        ("ws", "example/tool"),
        ("revoked", "example/tools"),
        ("denied", "example/tools"),
    ] {
        let err = auth(ws, repo).err().expect("must not use host credentials");
        assert_eq!(err.kind(), PortErrorKind::Forbidden);
        assert!(!format!("{err:?}").contains("synthetic-token"));
    }
    let script = |repo: &str, phase: &str| {
        backend
            .github_worktree_script(
                &WorkspaceId("ws".into()),
                &UserId("delegated".into()),
                repo,
                phase,
            )
            .unwrap()
    };
    assert_eq!(
        script("example/tools", "setup"),
        Some(json!({"scripts":{"bash":"private-script"}}))
    );
    assert_eq!(script("example/tools", "cleanup"), None);
    assert_eq!(script("example/tool", "setup"), None);
    server.abort();
}
