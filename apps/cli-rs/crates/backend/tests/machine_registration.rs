#![expect(clippy::disallowed_methods, reason = "test helper task")]
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Router, extract::State};
use lody_backend::cloud_config::{CloudCredentials, CloudSessionConfig};
use lody_backend::convex_client::ConvexAsyncClient;
use lody_ports::{BackendNetworkPolicy, ErrorCode};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU16, Ordering};
use tokio::net::TcpListener;

const CLI_TOKEN: &str = "registration-test-secret";

#[derive(Clone, Debug)]
struct CapturedRequest {
    method: String,
    path: String,
    headers: HeaderMap,
    body: Value,
}

#[derive(Clone, Default)]
struct MockState {
    status: Arc<AtomicU16>,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
}

async fn registration_handler(State(state): State<MockState>, request: Request<Body>) -> Response {
    let method = request.method().to_string();
    let path = request.uri().path().to_string();
    let headers = request.headers().clone();
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .expect("request body")
        .to_vec();
    let body: Value = serde_json::from_slice(&body).expect("JSON request");
    state
        .requests
        .lock()
        .expect("requests lock")
        .push(CapturedRequest {
            method,
            path,
            headers,
            body,
        });

    let status =
        StatusCode::from_u16(state.status.load(Ordering::SeqCst)).unwrap_or(StatusCode::OK);
    if status.is_success() {
        (
            status,
            axum::Json(json!({
                "status": "success",
                "value": {
                    "success": true,
                    "existing": false,
                    "sharedWithTeam": false,
                }
            })),
        )
            .into_response()
    } else {
        (
            status,
            axum::Json(json!({
                "status": "error",
                "errorMessage": format!("machine registration rejected; token={CLI_TOKEN}"),
            })),
        )
            .into_response()
    }
}

fn client(origin: &str) -> ConvexAsyncClient {
    ConvexAsyncClient::new(CloudSessionConfig {
        auth_base_url: origin.to_string(),
        convex_base_url: origin.to_string(),
        api_base_url: origin.to_string(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: CLI_TOKEN.to_string(),
            user_id: Some("user-test".to_string()),
            machine_id: Some("machine-test".to_string()),
            machine_name: Some("machine name is not sent".to_string()),
        },
        network: BackendNetworkPolicy::default(),
    })
    .expect("client")
}

async fn start_mock_server(state: MockState) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
    let origin = format!("http://{}", listener.local_addr().expect("local address"));
    let app = Router::new()
        .fallback(any(registration_handler))
        .with_state(state);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (origin, server)
}

#[tokio::test]
async fn machine_registration_matches_cloud_api_request_and_validates_responses() {
    let state = MockState::default();
    let (origin, server) = start_mock_server(state.clone()).await;
    let client = client(&origin);

    client
        .upsert_machine_registration(
            "workspace-test",
            "machine-test",
            "ignored machine name",
            "ignored os",
            "ignored version",
        )
        .await
        .expect("registration succeeds");

    let first = state
        .requests
        .lock()
        .expect("requests lock")
        .first()
        .cloned()
        .expect("captured registration request");
    assert_eq!(first.method, "POST");
    assert_eq!(first.path, "/api/mutation");
    assert_eq!(
        first
            .headers
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    assert!(
        !first
            .headers
            .contains_key(axum::http::header::AUTHORIZATION)
    );
    assert_eq!(
        first.body,
        json!({
            "path": "machines:upsertMachineRegistrationFromCliToken",
            "args": {
                "cliToken": CLI_TOKEN,
                "workspaceId": "workspace-test",
                "machineId": "machine-test",
            },
            "format": "json",
        })
    );

    for (status, code) in [
        (StatusCode::BAD_REQUEST, ErrorCode::InvalidInput),
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::UpstreamUnavailable,
        ),
    ] {
        state.status.store(status.as_u16(), Ordering::SeqCst);
        let error = client
            .upsert_machine_registration(
                "workspace-test",
                "machine-test",
                "ignored machine name",
                "ignored os",
                "ignored version",
            )
            .await
            .expect_err("non-2xx registration fails");
        assert_eq!(error.code(), code);
        assert!(error.message().contains(&format!("HTTP {status}")));
        assert!(error.message().contains("machine registration rejected"));
        assert!(!error.message().contains(CLI_TOKEN));
    }

    server.abort();
}
