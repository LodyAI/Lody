use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_backend::{
    ConnectedBackend, clear_backend_profile, discover_backend_profile, save_backend_profile,
};
use lody_ports::{
    BackendNetworkPolicy, BackendPort, MachineAccessCheck, MachineAccessDecision, MachineId,
    PortErrorKind, SessionId, UserId, WorkspaceId,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::net::TcpListener;

#[derive(Clone)]
struct MockServerState {
    expected_token: String,
    origin: String,
}

async fn well_known_handler(State(st): State<Arc<MockServerState>>) -> Json<Value> {
    Json(json!({
        "schema_version": 1,
        "instance_id": "inst_local_test",
        "control_api_url": st.origin,
        "auth_issuer_url": format!("{}/auth", st.origin),
        "site_origin": st.origin,
        "auth_methods": [{ "kind": "personal_access_token" }],
        "streams_sync_url": format!("{}/sync", st.origin),
        "blob_service_url": null,
        "artifact_mirror_url": format!("{}/artifacts", st.origin),
        "preview_tunnel_url": null,
        "iroh_relays": null,
        "capabilities": { "capabilities": [] }
    }))
}

fn check_bearer(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<Value>)> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth == format!("Bearer {expected}") {
        Ok(())
    } else if auth == "Bearer forbidden-tok" {
        Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "workspace access denied" })),
        ))
    } else {
        Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid bearer token" })),
        ))
    }
}

async fn verify_access_handler(
    State(st): State<Arc<MockServerState>>,
    headers: HeaderMap,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_bearer(&headers, &st.expected_token)?;
    Ok(Json(json!({ "status": "allowed" })))
}

async fn register_machine_handler(
    State(st): State<Arc<MockServerState>>,
    headers: HeaderMap,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_bearer(&headers, &st.expected_token)?;
    Ok(Json(json!({ "ok": true })))
}

async fn sync_token_handler(
    State(st): State<Arc<MockServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_bearer(&headers, &st.expected_token)?;
    Ok(Json(json!({
        "token": "sync_tok_live",
        "sync_url": format!("{}/sync", st.origin),
        "expires_at_epoch_ms": 1_700_000_300_000u64,
    })))
}

async fn verify_history_handler(
    State(st): State<Arc<MockServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_bearer(&headers, &st.expected_token)?;
    Ok(Json(json!({ "allowed": true })))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_control_plane_discovers_profile_persists_atomically_and_maps_auth_status() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let state = Arc::new(MockServerState {
        expected_token: "valid-tok".to_string(),
        origin: origin.clone(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(well_known_handler))
        .route("/v1/machines/verify-access", post(verify_access_handler))
        .route("/v1/machines/register", post(register_machine_handler))
        .route("/v1/streams/sync-token", post(sync_token_handler))
        .route(
            "/v1/sessions/verify-history-read",
            post(verify_history_handler),
        )
        .with_state(state);

    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let origin_for_blocking = origin.clone();
    let temp = tempfile::tempdir().unwrap();
    let base_dir = temp.path().to_path_buf();

    tokio::task::spawn_blocking(move || {
        let profile =
            discover_backend_profile(&origin_for_blocking, BackendNetworkPolicy::default())
                .expect("discover profile");
        assert_eq!(profile.server_origin, origin_for_blocking);
        assert_eq!(profile.discovery.control_api_url, origin_for_blocking);
        assert!(profile.discovery.artifact_mirror_url.is_some());

        save_backend_profile(&base_dir, &profile).expect("save profile");
        let saved_path = base_dir.join("backend-profile.json");
        assert!(saved_path.exists());
        assert_ne!(profile.isolated_data_dir(&base_dir), base_dir);

        let check = MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_1".to_string()),
            machine_id: Some(MachineId("m_1".to_string())),
            local_project_id: None,
        };

        let unauth_backend = ConnectedBackend::new(profile.clone());
        let unauth_err = unauth_backend
            .control_plane()
            .verify_machine_access(&check)
            .unwrap_err();
        assert_eq!(unauth_err.kind, PortErrorKind::Unauthorized);

        let forbidden_backend = ConnectedBackend::new(profile.clone())
            .with_bearer_token(Some("forbidden-tok".to_string()));
        let forbidden_err = forbidden_backend
            .control_plane()
            .verify_machine_access(&check)
            .unwrap_err();
        assert_eq!(forbidden_err.kind, PortErrorKind::Forbidden);

        let authed_backend =
            ConnectedBackend::new(profile).with_bearer_token(Some("valid-tok".to_string()));
        let cp = authed_backend.control_plane();
        let decision = cp
            .verify_machine_access(&check)
            .expect("verify machine access");
        assert_eq!(decision, MachineAccessDecision::Allowed);

        cp.register_machine(
            &WorkspaceId("ws_1".to_string()),
            &MachineId("m_1".to_string()),
        )
        .expect("register machine");

        let sync = cp
            .mint_streams_sync_token(&WorkspaceId("ws_1".to_string()))
            .expect("mint sync token");
        assert_eq!(sync.token, "sync_tok_live");

        let allowed = cp
            .verify_session_history_read(
                &WorkspaceId("ws_1".to_string()),
                &MachineId("m_1".to_string()),
                &SessionId("sess_1".to_string()),
                "req_tok_1",
            )
            .expect("verify history read");
        assert!(allowed);

        assert!(clear_backend_profile(&base_dir).expect("clear profile"));
        assert!(!clear_backend_profile(&base_dir).expect("clear twice"));
    })
    .await
    .unwrap();

    server.abort();
}
