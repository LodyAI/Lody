#![expect(clippy::disallowed_methods, reason = "test helper task")]
use axum::{Json, Router, routing::post};
use lody_backend::{ControlBackendPortAdapter, ConvexControlBackend, ServerProfile};
use lody_ports::{
    ControlPlanePort, GithubCredentialCandidate, MachineId, PortErrorKind, UserId, VirtualClock,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::net::TcpListener;

async fn action_handler(Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(
        body["path"],
        "github:getOperationAccessTokenByRepoNameForCli"
    );
    let args = &body["args"];
    assert_eq!(args["cliToken"], "synthetic-cli-token");
    assert_eq!(args["operation"], "write");
    assert_eq!(args["machineId"], "m1");
    assert_eq!(args["requesterUserId"], "u_owner");
    let repo = args["repoFullName"].as_str().unwrap();
    let source = args["credentialSource"].as_str().unwrap();
    let value = match (repo, source) {
        ("org/available", "personal") => {
            assert_eq!(args["invalidatedPersonalToken"], "old_synth_tok");
            json!({
                "success": true,
                "token": "synth_personal_tok",
                "tokenSource": "personal",
                "expiresAt": "2030-01-01T00:00:00Z"
            })
        }
        ("org/unlinked", "app") => json!({
            "success": false,
            "errorCode": "repo_not_linked",
            "errorMessage": "Repository is not linked"
        }),
        ("org/no-personal", "personal") => json!({
            "success": false,
            "errorCode": "personal_unavailable",
            "errorMessage": "personal_auth_missing"
        }),
        ("org/source-mismatch", "personal") => json!({
            "success": true,
            "token": "synth_app_tok",
            "tokenSource": "app"
        }),
        ("org/revoked", "app") => json!({
            "success": false,
            "errorCode": "unauthorized",
            "errorMessage": "token rejected"
        }),
        _ => panic!("unexpected repo/source: {repo}/{source}"),
    };
    Json(json!({ "status": "success", "value": value }))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn issue_github_credential_candidate_handles_sources_and_errors() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route("/api/action", post(action_handler)),
        )
        .await
        .unwrap();
    });
    let profile = ServerProfile::from_discovery_json(
        &url,
        &json!({
            "schemaVersion": 1,
            "instanceId": "test",
            "controlApiUrl": url,
            "authIssuerUrl": url,
            "authMethods": [{ "kind": "browser_token_exchange" }],
            "capabilities": {
                "features": { "capabilities": ["scmIntegration"] },
                "rpcSecretV2": false
            }
        })
        .to_string(),
        Default::default(),
    )
    .unwrap();
    let backend = ControlBackendPortAdapter::new(Arc::new(
        ConvexControlBackend::from_profile(
            profile,
            Some("synthetic-cli-token".into()),
            Arc::new(VirtualClock::new(0)),
        )
        .unwrap(),
    ));
    let ws = WorkspaceId("ws_test".into());
    let user = UserId("u_owner".into());
    let machine = MachineId("m1".into());

    let avail = backend
        .issue_github_credential_candidate(
            &ws,
            "org/available",
            &user,
            &machine,
            "personal",
            Some("old_synth_tok"),
        )
        .unwrap();
    assert_eq!(
        avail,
        GithubCredentialCandidate::Available {
            token: "synth_personal_tok".to_string(),
            token_source: "personal".to_string(),
            expires_at_ms: Some(1_893_456_000_000),
        }
    );

    let unlinked = backend
        .issue_github_credential_candidate(&ws, "org/unlinked", &user, &machine, "app", None)
        .unwrap();
    assert_eq!(unlinked, GithubCredentialCandidate::RepoNotLinked);

    let no_personal = backend
        .issue_github_credential_candidate(
            &ws,
            "org/no-personal",
            &user,
            &machine,
            "personal",
            None,
        )
        .unwrap();
    assert_eq!(
        no_personal,
        GithubCredentialCandidate::Unavailable {
            reason: "personal_auth_missing".to_string(),
        }
    );

    let mismatch = backend
        .issue_github_credential_candidate(
            &ws,
            "org/source-mismatch",
            &user,
            &machine,
            "personal",
            None,
        )
        .unwrap_err();
    assert_eq!(mismatch.kind(), PortErrorKind::Internal);
    assert!(!format!("{mismatch:?}").contains("synth_app_tok"));

    let invalid = backend
        .issue_github_credential_candidate(&ws, "org/available", &user, &machine, "bogus", None)
        .unwrap_err();
    assert_eq!(invalid.kind(), PortErrorKind::InvalidInput);

    let unauth = backend
        .issue_github_credential_candidate(&ws, "org/revoked", &user, &machine, "app", None)
        .unwrap_err();
    assert_eq!(unauth.kind(), PortErrorKind::Unauthorized);
    assert!(!format!("{unauth:?}").contains("synthetic-cli-token"));

    server.abort();
}
