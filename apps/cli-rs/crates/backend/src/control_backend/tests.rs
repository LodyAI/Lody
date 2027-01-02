#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_ports::{SessionId, VirtualClock};
use tokio::net::TcpListener;

#[derive(Clone)]
struct MockConvexState {
    origin: String,
    expected_token: String,
}

async fn mock_well_known(State(st): State<Arc<MockConvexState>>) -> Json<Value> {
    Json(json!({
        "schemaVersion": 1,
        "instanceId": "convex-mock-1",
        "controlApiUrl": st.origin,
        "authIssuerUrl": st.origin,
        "siteOrigin": st.origin,
        "authMethods": [{ "kind": "personal_access_token" }],
        "streamsSyncUrl": format!("{}/streams", st.origin),
        "blobServiceUrl": st.origin,
        "previewTunnelUrl": st.origin,
        "irohRelays": {
            "urls": [format!("{}/relay", st.origin)],
            "bearer_token": "relay-tok"
        },
        "capabilities": {
            "features": {
                "capabilities": [
                    "cloudSync",
                    "billing",
                    "scmIntegration",
                    "remotePreview",
                    "teamSharing",
                    "notifications"
                ]
            },
            "rpcSecretV2": true
        }
    }))
}

async fn mock_convex_rpc(
    State(st): State<Arc<MockConvexState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    let tok = args
        .get("token")
        .or_else(|| args.get("cliToken"))
        .and_then(Value::as_str)
        .unwrap_or("");

    let value = match path {
        "github:associatePullRequestForCli" => {
            if tok != st.expected_token {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Unauthorized: invalid token"
                }));
            }
            let repo = args
                .get("repoFullName")
                .and_then(Value::as_str)
                .unwrap_or("");
            if repo == "unlinked/repo" {
                return Json(json!({
                    "status": "error",
                    "errorCode": "NOT_FOUND",
                    "errorMessage": "repository_not_linked"
                }));
            }
            json!({ "ok": true })
        }
        "deviceAuth:listMyWorkspacesForCliToken" => {
            if tok == st.expected_token {
                json!({
                    "valid": true,
                    "userId": "user_convex_1",
                    "workspaces": []
                })
            } else {
                json!({
                    "valid": false,
                    "userId": null,
                    "workspaces": []
                })
            }
        }
        "machines:canUseMachineFromCliToken" => {
            if tok != st.expected_token {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Unauthorized: invalid token"
                }));
            }
            let requester = args
                .get("requesterUserId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if requester == "blocked_user" {
                json!({ "allowed": false, "reason": "not_visible" })
            } else {
                json!({ "allowed": true })
            }
        }
        "machines:canDelegateMachineUseFromCliToken" => {
            if tok != st.expected_token {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Unauthorized: invalid token"
                }));
            }
            let machine = args.get("machineId").and_then(Value::as_str).unwrap_or("");
            let requester = args
                .get("requesterUserId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let project = args.get("localProjectId").and_then(Value::as_str);
            if machine == "legacy_backend_machine" {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Could not find public function for 'machines:canDelegateMachineUseFromCliToken'"
                }));
            }
            if machine == "backend_500_machine" {
                return Json(json!({
                    "status": "error",
                    "errorCode": "INTERNAL_ERROR",
                    "errorMessage": "backend outage"
                }));
            }
            if requester == "blocked_user" || project == Some("unshared_proj") {
                json!({ "allowed": false, "reason": "project_not_shared" })
            } else {
                json!({ "allowed": true })
            }
        }
        "machines:canRequestMachineFromCliToken" => {
            if tok != st.expected_token {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Unauthorized: invalid token"
                }));
            }
            let machine = args.get("machineId").and_then(Value::as_str).unwrap_or("");
            let project = args.get("localProjectId").and_then(Value::as_str);
            if machine == "cloud_denied" || project == Some("unshared_proj") {
                json!({ "allowed": false, "reason": "not_authorized" })
            } else {
                json!({ "allowed": true, "requesterUserId": "user_convex_1" })
            }
        }
        "cloudMachines:upsertScheduleAlarmForCli" => {
            if tok != st.expected_token {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Unauthorized: invalid token"
                }));
            }
            let schedule_id = args.get("scheduleId").and_then(Value::as_str).unwrap_or("");
            if schedule_id == "sched_unsynced" {
                json!({ "synced": false, "reason": "alarm_sync_rejected" })
            } else {
                let active_from = args.get("activeFrom").and_then(Value::as_i64).unwrap_or(0);
                json!({ "synced": true, "nextWakeAt": active_from + 60_000 })
            }
        }
        "cloudMachines:deleteScheduleAlarmForCli" => {
            if tok != st.expected_token {
                return Json(json!({
                    "status": "error",
                    "errorMessage": "Unauthorized: invalid token"
                }));
            }
            let schedule_id = args.get("scheduleId").and_then(Value::as_str).unwrap_or("");
            json!({ "deleted": schedule_id != "sched_missing_alarm" })
        }
        "machines:upsertMachineRegistrationFromCliToken" => {
            json!({ "success": true, "existing": false, "sharedWithTeam": false })
        }
        "e2eeContent:contentStreamsToken" => {
            json!({
                "token": "e2ee_stream_tok",
                "bucketId": crate::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID,
                "gatewayBaseUrl": format!("{}/e2ee-streams", st.origin),
                "expiresIn": 1200,
                "expiresAt": 1_760_001_200_000u64
            })
        }
        "github:getOperationAccessTokenByRepoNameForCli" => {
            let repo = args
                .get("repoFullName")
                .and_then(Value::as_str)
                .unwrap_or("");
            if repo == "missing/repo" {
                json!({
                    "success": false,
                    "errorCode": "repo_not_linked",
                    "errorMessage": "repository is not linked"
                })
            } else {
                json!({
                    "success": true,
                    "token": "ghs_write_secret",
                    "tokenSource": "app"
                })
            }
        }
        "auth:getWorkspaceUserProfileForCliToken" => {
            let uid = args.get("userId").and_then(Value::as_str).unwrap_or("");
            if uid == "user_alice" {
                json!({
                    "id": "user_alice",
                    "name": "Alice",
                    "email": "alice@example.com",
                    "githubLogin": "alice-gh",
                    "githubAccountId": "12345"
                })
            } else {
                Value::Null
            }
        }
        "deviceAuth:getWorkspaceBillingEntitlementForCliToken" => {
            let ws = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if tok != st.expected_token {
                json!({ "valid": false })
            } else if ws == "ws_grace" {
                json!({
                    "valid": true,
                    "effectivePlanTier": "plus",
                    "checkoutPending": true
                })
            } else if ws == "ws_free" {
                json!({
                    "valid": true,
                    "effectivePlanTier": "free",
                    "checkoutPending": false
                })
            } else {
                json!({
                    "valid": true,
                    "effectivePlanTier": "plus",
                    "checkoutPending": false
                })
            }
        }
        _ => Value::Null,
    };

    Json(json!({
        "status": "success",
        "value": value
    }))
}

async fn mock_streams_token(
    State(st): State<Arc<MockConvexState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth != format!("Bearer {}", st.expected_token) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(Json(json!({
        "token": "streams_sync_tok",
        "expiresIn": 900,
        "gatewayBaseUrl": format!("{}/streams", st.origin),
    })))
}

async fn mock_preview_verify(
    State(st): State<Arc<MockConvexState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth != format!("Bearer {}", st.expected_token) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(Json(json!({ "userId": "preview_user_1" })))
}

async fn mock_session_preview_verify(
    State(st): State<Arc<MockConvexState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth != format!("Bearer {}", st.expected_token) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized CLI token" })),
        ));
    }
    match body.get("requestToken").and_then(Value::as_str) {
        Some("valid-proof") => {
            let requester = body
                .pointer("/intent/requesterUserId")
                .and_then(Value::as_str)
                .unwrap_or("user_convex_1");
            Ok(Json(json!({
                "requesterUserId": requester,
                "expiresAt": 1_800_000_120_000u64,
            })))
        }
        Some("malformed-response") => Ok(Json(json!({ "requesterUserId": "user_convex_1" }))),
        _ => Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Preview proof rejected by control plane" })),
        )),
    }
}

async fn mock_preview_ice(
    State(st): State<Arc<MockConvexState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth != format!("Bearer {}", st.expected_token) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(Json(json!({
        "ice_servers": [{ "urls": ["stun:stun.example.test:3478"], "username": null, "credential": null }]
    })))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn convex_control_backend_adapts_supported_ports_and_gates_missing_capabilities() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let state = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok_valid".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route("/api/query", post(mock_convex_rpc))
        .route("/api/mutation", post(mock_convex_rpc))
        .route("/api/action", post(mock_convex_rpc))
        .route("/api/loro-streams/token", post(mock_streams_token))
        .route("/v1/preview/verify-control", post(mock_preview_verify))
        .route(
            "/api/session-preview/verify",
            post(mock_session_preview_verify),
        )
        .route("/v1/preview/ice-servers", post(mock_preview_ice))
        .with_state(state);

    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    assert!(!profile.server_id.is_official_cloud());
    assert!(profile.discovery.capabilities.rpc_secret_v2);

    let backend = ConvexControlBackend::from_profile(
        profile.clone(),
        Some("cli_tok_valid".to_string()),
        clock.clone(),
    )
    .expect("construct backend");

    // AuthAndAccessPort
    let user = backend
        .auth_and_access()
        .current_user_id()
        .await
        .expect("current_user_id");
    assert_eq!(user, Some(UserId("user_convex_1".to_string())));

    let allowed = backend
        .auth_and_access()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_convex_1".to_string()),
            machine_id: Some(MachineId("m_1".to_string())),
            local_project_id: None,
        })
        .await
        .expect("verify access allowed");
    assert_eq!(allowed, MachineAccessDecision::Allowed);

    let denied = backend
        .auth_and_access()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("blocked_user".to_string()),
            machine_id: Some(MachineId("m_1".to_string())),
            local_project_id: None,
        })
        .await
        .expect("verify access denied");
    assert_eq!(
        denied,
        MachineAccessDecision::Denied {
            reason: "not_visible".to_string()
        }
    );

    backend
        .auth_and_access()
        .register_machine(
            &WorkspaceId("ws_1".to_string()),
            &MachineId("m_1".to_string()),
        )
        .await
        .expect("register machine");

    // StreamsTokenPort (deterministic clock)
    let stream_tok = backend
        .streams_tokens()
        .mint_streams_sync_token(&WorkspaceId("ws_1".to_string()))
        .await
        .expect("mint streams sync token");
    assert_eq!(stream_tok.token, "streams_sync_tok");
    assert_eq!(stream_tok.sync_url, format!("{origin}/streams"));
    assert_eq!(stream_tok.expires_at_epoch_ms, 1_760_000_900_000);

    // E2eeControlPort
    let e2ee = backend.e2ee_control().expect("e2ee port enabled");
    assert_eq!(
        e2ee.iroh_relays().expect("relays").urls,
        vec![format!("{origin}/relay")]
    );
    let e2ee_tok = e2ee
        .mint_encrypted_content_token(&WorkspaceId("ws_1".to_string()), "dev-cred")
        .await
        .expect("mint e2ee content token");
    assert_eq!(e2ee_tok.token, "e2ee_stream_tok");
    assert_eq!(e2ee_tok.sync_url, format!("{origin}/e2ee-streams"));

    // ScmControlPort
    let scm = backend.scm().expect("scm port enabled");
    let cred = scm
        .issue_repo_write_token(
            &WorkspaceId("ws_1".to_string()),
            "lodyai/lody",
            &UserId("user_convex_1".to_string()),
            &MachineId("m_1".to_string()),
        )
        .await
        .expect("issue repo write token");
    assert_eq!(cred.token, "ghs_write_secret");
    assert_eq!(
        scm.issue_repo_write_token(
            &WorkspaceId("ws_1".to_string()),
            "missing/repo",
            &UserId("user_convex_1".to_string()),
            &MachineId("m_1".to_string()),
        )
        .await
        .unwrap_err()
        .kind,
        PortErrorKind::NotFound
    );
    assert!(
        scm.associate_pull_request(&PullRequestAssociation {
            workspace_id: WorkspaceId("ws_1".to_string()),
            session_id: SessionId("sess_1".to_string()),
            repo_full_name: "lodyai/lody".to_string(),
            pr_number: 1,
            pr_url: "https://example.test/pr/1".to_string(),
            branch: "main".to_string(),
            status: "open".to_string(),
        })
        .await
        .expect("associate pull request")
    );
    assert!(
        scm.associate_pull_request(&PullRequestAssociation {
            workspace_id: WorkspaceId("ws_1".to_string()),
            session_id: SessionId("sess_1".to_string()),
            repo_full_name: "unlinked/repo".to_string(),
            pr_number: 2,
            pr_url: "https://example.test/pr/2".to_string(),
            branch: "feat/x".to_string(),
            status: "open".to_string(),
        })
        .await
        .is_err()
    );

    // PreviewTunnelPort
    let preview = backend.preview_tunnel().expect("preview port enabled");
    let preview_user = preview
        .verify_preview_control(
            &WorkspaceId("ws_1".to_string()),
            &MachineId("m_1".to_string()),
            "req_tok",
        )
        .await
        .expect("verify preview");
    assert_eq!(preview_user, UserId("preview_user_1".to_string()));
    let ice = preview
        .issue_ice_servers(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_convex_1".to_string()),
            machine_id: Some(MachineId("m_1".to_string())),
            local_project_id: None,
        })
        .await
        .expect("issue ice servers");
    assert_eq!(ice.len(), 1);

    // SessionSharingPort & NotificationPort return explicit CapabilityUnavailable (no fake success)
    assert_eq!(
        backend
            .session_sharing()
            .expect("session sharing enabled")
            .publish_session_share(&SessionSharePublishRequest {
                workspace_id: WorkspaceId("ws_1".to_string()),
                session_id: SessionId("sess_1".to_string()),
                title: None,
                expires_at_epoch_ms: None,
            })
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert_eq!(
        backend
            .notifications()
            .expect("notifications enabled")
            .register_push_device(&PushDeviceRegistration {
                platform: "ios".to_string(),
                device_token: "apns-tok".to_string(),
                machine_id: None,
            })
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );

    // EntitlementControlPort
    let ent = backend.entitlement().expect("entitlement enabled");
    assert_eq!(
        ent.workspace_entitlement(&WorkspaceId("ws_1".to_string()))
            .await
            .expect("active entitlement"),
        EntitlementStatus::Active
    );
    assert!(matches!(
        ent.workspace_entitlement(&WorkspaceId("ws_grace".to_string()))
            .await
            .expect("grace entitlement"),
        EntitlementStatus::GracePeriod { .. }
    ));
    assert!(
        ent.allows_large_file_download(&WorkspaceId("ws_1".to_string()))
            .await
            .expect("paid active entitlement allows large file download")
    );
    assert!(
        !ent.allows_large_file_download(&WorkspaceId("ws_grace".to_string()))
            .await
            .expect("checkout pending blocks large file download")
    );
    assert!(
        !ent.allows_large_file_download(&WorkspaceId("ws_free".to_string()))
            .await
            .expect("free plan blocks large file download")
    );

    // The official cloud is usually composed from the environment, with no
    // discovery document to list its features.
    let session = CloudSessionConfig {
        auth_base_url: origin.clone(),
        convex_base_url: profile.discovery.control_api_url.clone(),
        api_base_url: origin.clone(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: "cli_tok_valid".to_string(),
            user_id: None,
            machine_id: None,
            machine_name: None,
        },
        network: BackendNetworkPolicy::default(),
    };
    let composed = ConvexControlBackend::from_cloud_client(
        &session,
        Arc::new(ConvexAsyncClient::new(session.clone()).expect("client")),
        clock.clone(),
        None,
    )
    .expect("compose from the environment");
    assert!(
        composed
            .entitlement()
            .expect("an env-composed cloud daemon reads plans")
            .allows_large_file_download(&WorkspaceId("ws_1".to_string()))
            .await
            .expect("plan read"),
        "a paid plan downloads large files"
    );

    // Self-hosted profile with missing capabilities gates optional ports to None and rejects sync token.
    let minimal_profile = ServerProfile::from_discovery_json(
        "https://minimal.corp.internal",
        r#"{
                "schemaVersion": 1,
                "instanceId": "min-1",
                "controlApiUrl": "https://minimal.corp.internal/api",
                "authIssuerUrl": "https://minimal.corp.internal/auth"
            }"#,
        BackendNetworkPolicy::default(),
    )
    .unwrap();
    let minimal_backend = ConvexControlBackend::from_profile(
        minimal_profile,
        Some("cli_tok_valid".to_string()),
        clock,
    )
    .unwrap();
    assert!(minimal_backend.e2ee_control().is_none());
    assert!(minimal_backend.scm().is_none());
    assert!(minimal_backend.preview_tunnel().is_none());
    assert!(minimal_backend.session_sharing().is_none());
    assert!(minimal_backend.notifications().is_none());
    assert!(minimal_backend.entitlement().is_none());
    assert_eq!(
        minimal_backend
            .streams_tokens()
            .mint_streams_sync_token(&WorkspaceId("ws_1".to_string()))
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::CapabilityUnavailable
    );

    // Unauthenticated backend returns Ok(None) for current_user_id and Unauthorized for mutations.
    let unauth = ConvexControlBackend::from_profile(
        profile,
        None,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    )
    .unwrap();
    assert_eq!(
        unauth.auth_and_access().current_user_id().await.unwrap(),
        None
    );
    assert_eq!(
        unauth
            .auth_and_access()
            .register_machine(
                &WorkspaceId("ws_1".to_string()),
                &MachineId("m_1".to_string())
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Unauthorized
    );

    // Delegated machine access check (`canDelegateMachineUseFromCliToken` + legacy fallback + error propagation)
    let allowed_delegated = backend
        .auth_and_access()
        .verify_delegated_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_convex_1".to_string()),
            machine_id: Some(MachineId("remote_m_1".to_string())),
            local_project_id: Some(lody_ports::LocalProjectId("shared_proj".to_string())),
        })
        .await
        .expect("delegated allowed");
    assert_eq!(allowed_delegated, MachineAccessDecision::Allowed);

    let denied_delegated = backend
        .auth_and_access()
        .verify_delegated_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_convex_1".to_string()),
            machine_id: Some(MachineId("remote_m_1".to_string())),
            local_project_id: Some(lody_ports::LocalProjectId("unshared_proj".to_string())),
        })
        .await
        .expect("delegated denied");
    assert!(matches!(
        denied_delegated,
        MachineAccessDecision::Denied { .. }
    ));

    let legacy_fallback = backend
        .auth_and_access()
        .verify_delegated_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_convex_1".to_string()),
            machine_id: Some(MachineId("legacy_backend_machine".to_string())),
            local_project_id: None,
        })
        .await
        .expect("legacy fallback allowed");
    assert_eq!(legacy_fallback, MachineAccessDecision::Allowed);

    assert!(
        backend
            .auth_and_access()
            .verify_delegated_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("user_convex_1".to_string()),
                machine_id: Some(MachineId("backend_500_machine".to_string())),
                local_project_id: None,
            })
            .await
            .is_err()
    );

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verify_session_preview_control_calls_auth_endpoint_and_validates_response() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");
    let state = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok_valid".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route(
            "/api/session-preview/verify",
            post(mock_session_preview_verify),
        )
        .with_state(state);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let convex = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("cli_tok_valid".to_string()), clock)
            .expect("construct backend"),
    );

    let valid = convex
        .verify_session_preview_control(&json!({
            "intent": {
                "workspaceId": "ws_1",
                "machineId": "m_1",
                "sessionId": "sess_1",
                "requesterUserId": "user_teammate",
                "operation": { "action": "revoke", "stopProcess": true },
                "runtimeNonce": "nonce-1",
                "requestId": "req-1"
            },
            "requestToken": "valid-proof",
            "localProjectId": "proj_1"
        }))
        .await
        .expect("valid verify response");
    assert_eq!(valid["requesterUserId"], "user_teammate");
    assert_eq!(valid["expiresAt"], 1_800_000_120_000u64);

    let rejected = convex
        .verify_session_preview_control(&json!({
            "intent": { "requesterUserId": "user_teammate" },
            "requestToken": "bad-proof"
        }))
        .await
        .expect_err("403 rejected");
    assert_eq!(rejected.kind, PortErrorKind::Forbidden);
    assert!(rejected.message.contains("Preview proof rejected"));

    let malformed = convex
        .verify_session_preview_control(&json!({
            "intent": { "requesterUserId": "user_teammate" },
            "requestToken": "malformed-response"
        }))
        .await
        .expect_err("malformed payload rejected");
    assert_eq!(malformed.kind, PortErrorKind::Internal);

    server.abort();
}

#[tokio::test]
async fn cloud_schedule_alarm_and_requester_rpcs_work_over_convex() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");
    let state = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok_valid".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route("/api/query", post(mock_convex_rpc))
        .route("/api/mutation", post(mock_convex_rpc))
        .with_state(state);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let convex = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("cli_tok_valid".to_string()), clock)
            .expect("construct backend"),
    );

    let allowed = convex
        .verify_cloud_schedule_requester(&CloudScheduleRequesterCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            machine_id: MachineId("m_cloud".to_string()),
            requester_user_id: Some(UserId("user_convex_1".to_string())),
            local_project_id: None,
        })
        .await
        .expect("requester check");
    assert_eq!(allowed, MachineAccessDecision::Allowed);

    let denied_user = convex
        .verify_cloud_schedule_requester(&CloudScheduleRequesterCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            machine_id: MachineId("m_cloud".to_string()),
            requester_user_id: Some(UserId("user_other".to_string())),
            local_project_id: None,
        })
        .await
        .expect("requester mismatch check");
    assert!(matches!(denied_user, MachineAccessDecision::Denied { .. }));

    let denied_proj = convex
        .verify_cloud_schedule_requester(&CloudScheduleRequesterCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            machine_id: MachineId("m_cloud".to_string()),
            requester_user_id: Some(UserId("user_convex_1".to_string())),
            local_project_id: Some(lody_ports::LocalProjectId("unshared_proj".to_string())),
        })
        .await
        .expect("project access denied");
    assert!(matches!(denied_proj, MachineAccessDecision::Denied { .. }));

    let upserted = convex
        .upsert_cloud_schedule_alarm(&CloudScheduleAlarmUpsertRequest {
            workspace_id: WorkspaceId("ws_1".to_string()),
            machine_id: MachineId("m_cloud".to_string()),
            schedule_id: "sched_1".to_string(),
            enabled: true,
            trigger: json!({ "kind": "minutes", "every": 5 }),
            active_from: 1_760_000_000_000,
        })
        .await
        .expect("upsert alarm");
    assert!(upserted.synced);
    assert_eq!(upserted.next_wake_at, Some(1_760_000_060_000));

    let unsynced = convex
        .upsert_cloud_schedule_alarm(&CloudScheduleAlarmUpsertRequest {
            workspace_id: WorkspaceId("ws_1".to_string()),
            machine_id: MachineId("m_cloud".to_string()),
            schedule_id: "sched_unsynced".to_string(),
            enabled: true,
            trigger: json!({ "kind": "minutes", "every": 5 }),
            active_from: 1_760_000_000_000,
        })
        .await
        .expect("unsynced response");
    assert!(!unsynced.synced);
    assert_eq!(unsynced.reason.as_deref(), Some("alarm_sync_rejected"));

    let deleted = convex
        .delete_cloud_schedule_alarm(&CloudScheduleAlarmDeleteRequest {
            workspace_id: WorkspaceId("ws_1".to_string()),
            machine_id: MachineId("m_cloud".to_string()),
            schedule_id: "sched_1".to_string(),
        })
        .await
        .expect("delete alarm");
    assert!(deleted.deleted);

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ensure_cloud_machine_awake_contract_and_error_classification() {
    let recorded_requests: Arc<std::sync::Mutex<Vec<Value>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded_for_handler = Arc::clone(&recorded_requests);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    async fn mock_wake_mutation(
        State(recorded): State<Arc<std::sync::Mutex<Vec<Value>>>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        recorded.lock().unwrap().push(body.clone());
        let path = body.get("path").and_then(Value::as_str).unwrap_or("");
        assert_eq!(path, "cloudMachines:ensureAwakeForCli");
        let args = body.get("args").cloned().unwrap_or(Value::Null);
        let machine = args
            .get("lodyMachineId")
            .and_then(Value::as_str)
            .unwrap_or("");
        match machine {
            "cm_wakeable" => Json(json!({
                "status": "success",
                "value": {
                    "kind": "cloud_machine",
                    "wakeable": true,
                    "wakeScheduled": true,
                    "lifecycleState": "waking",
                    "powerState": "starting"
                }
            })),
            "personal_machine" => Json(json!({
                "status": "success",
                "value": {
                    "kind": "not_cloud_machine",
                    "wakeScheduled": false
                }
            })),
            "legacy_missing_fn" => Json(json!({
                "status": "error",
                "errorMessage": "Could not find public function for 'cloudMachines:ensureAwakeForCli'"
            })),
            "not_found_code" => Json(json!({
                "status": "error",
                "errorData": { "code": "NOT_FOUND" },
                "errorMessage": "function missing"
            })),
            "forbidden_not_authorized" => Json(json!({
                "status": "error",
                "errorData": { "code": "not_authorized" },
                "errorMessage": "caller is not authorized to wake machine"
            })),
            _ => Json(json!({
                "status": "error",
                "errorData": { "code": "INTERNAL_ERROR" },
                "errorMessage": "unexpected machine"
            })),
        }
    }

    let state_origin = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok_wake".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .with_state(state_origin)
        .route("/api/mutation", post(mock_wake_mutation))
        .with_state(recorded_for_handler);

    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let backend = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("cli_tok_wake".to_string()), clock)
            .expect("construct backend"),
    );

    // 1. Full request with optional fields + `cloud_machine` response.
    let decision = backend
        .auth_and_access()
        .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
            workspace_id: WorkspaceId("ws_wake".to_string()),
            machine_id: MachineId("cm_wakeable".to_string()),
            requester_user_id: Some(UserId("usr_req".to_string())),
            local_project_id: Some(lody_ports::LocalProjectId("proj_1".to_string())),
            caller_observed_offline: true,
        })
        .await
        .expect("wakeable cloud machine");
    assert_eq!(
        decision,
        CloudMachineWakeDecision::CloudMachine {
            wakeable: true,
            wake_scheduled: true,
            lifecycle_state: "waking".to_string(),
            power_state: "starting".to_string(),
        }
    );

    // 2. Minimal request omitting optional fields + `not_cloud_machine` response.
    let not_cloud = backend
        .auth_and_access()
        .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
            workspace_id: WorkspaceId("ws_wake".to_string()),
            machine_id: MachineId("personal_machine".to_string()),
            requester_user_id: None,
            local_project_id: None,
            caller_observed_offline: false,
        })
        .await
        .expect("personal machine");
    assert_eq!(not_cloud, CloudMachineWakeDecision::NotCloudMachine);

    // 3. Legacy missing-function and NotFound map to NotCloudMachine.
    let legacy_missing = backend
        .auth_and_access()
        .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
            workspace_id: WorkspaceId("ws_wake".to_string()),
            machine_id: MachineId("legacy_missing_fn".to_string()),
            requester_user_id: None,
            local_project_id: None,
            caller_observed_offline: true,
        })
        .await
        .expect("legacy missing fn maps to NotCloudMachine");
    assert_eq!(legacy_missing, CloudMachineWakeDecision::NotCloudMachine);

    let not_found = backend
        .auth_and_access()
        .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
            workspace_id: WorkspaceId("ws_wake".to_string()),
            machine_id: MachineId("not_found_code".to_string()),
            requester_user_id: None,
            local_project_id: None,
            caller_observed_offline: true,
        })
        .await
        .expect("NOT_FOUND maps to NotCloudMachine");
    assert_eq!(not_found, CloudMachineWakeDecision::NotCloudMachine);

    // 4. `not_authorized` maps to PortErrorKind::Forbidden.
    let forbidden_err = backend
        .auth_and_access()
        .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
            workspace_id: WorkspaceId("ws_wake".to_string()),
            machine_id: MachineId("forbidden_not_authorized".to_string()),
            requester_user_id: Some(UserId("usr_req".to_string())),
            local_project_id: None,
            caller_observed_offline: true,
        })
        .await
        .expect_err("not_authorized must fail with Forbidden");
    assert_eq!(forbidden_err.kind, PortErrorKind::Forbidden);

    // 5. Synchronous adapter delegation through ControlBackendPortAdapter.
    let sync_adapter = ControlBackendPortAdapter::new(Arc::clone(&backend));
    let adapter_decision = tokio::task::spawn_blocking(move || {
        sync_adapter
            .control_plane()
            .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                workspace_id: WorkspaceId("ws_wake".to_string()),
                machine_id: MachineId("cm_wakeable".to_string()),
                requester_user_id: None,
                local_project_id: None,
                caller_observed_offline: false,
            })
    })
    .await
    .unwrap()
    .expect("sync adapter wake");
    assert!(matches!(
        adapter_decision,
        CloudMachineWakeDecision::CloudMachine { wakeable: true, .. }
    ));

    let sent = recorded_requests.lock().unwrap().clone();
    assert_eq!(
        sent[0]["args"],
        json!({
            "cliToken": "cli_tok_wake",
            "workspaceId": "ws_wake",
            "lodyMachineId": "cm_wakeable",
            "requesterUserId": "usr_req",
            "localProjectId": "proj_1",
            "callerObservedOffline": true,
        })
    );
    assert_eq!(
        sent[1]["args"],
        json!({
            "cliToken": "cli_tok_wake",
            "workspaceId": "ws_wake",
            "lodyMachineId": "personal_machine",
            "callerObservedOffline": false,
        })
    );
    assert!(sent[1]["args"].get("requesterUserId").is_none());
    assert!(sent[1]["args"].get("localProjectId").is_none());

    server.abort();
}

#[tokio::test]
async fn resolves_workspace_user_profile_and_returns_none_for_unknown_user() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let st = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok_profile".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route("/api/query", post(mock_convex_rpc))
        .with_state(st);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let backend = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("cli_tok_profile".to_string()), clock)
            .expect("construct backend"),
    );
    let found = backend
        .resolve_workspace_user_profile(
            &WorkspaceId("ws_1".to_string()),
            &UserId("user_alice".to_string()),
        )
        .await
        .unwrap()
        .expect("alice profile");
    assert_eq!(found.id, "user_alice");
    assert_eq!(found.name.as_deref(), Some("Alice"));
    assert_eq!(found.email.as_deref(), Some("alice@example.com"));
    assert_eq!(found.github_login.as_deref(), Some("alice-gh"));
    assert_eq!(found.github_account_id.as_deref(), Some("12345"));

    let missing = backend
        .resolve_workspace_user_profile(
            &WorkspaceId("ws_1".to_string()),
            &UserId("user_missing".to_string()),
        )
        .await
        .unwrap();
    assert!(missing.is_none());

    server.abort();
}

#[test]
fn cached_user_id_returns_stored_account_id_for_opaque_cli_token_without_network() {
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let session = CloudSessionConfig {
        auth_base_url: "http://127.0.0.1:1".to_string(),
        convex_base_url: "http://127.0.0.1:1".to_string(),
        api_base_url: "http://127.0.0.1:1".to_string(),
        ws_enabled: false,
        credentials: crate::cloud_config::CloudCredentials {
            token: "opaque-non-jwt-cli-token".to_string(),
            user_id: Some("user_stored_owner".to_string()),
            machine_id: None,
            machine_name: None,
        },
        network: BackendNetworkPolicy::default(),
    };
    let profile = build_cloud_env_server_profile(&session).unwrap();
    let backend = Arc::new(ConvexControlBackend::new(profile, session, clock).unwrap());
    let adapter = ControlBackendPortAdapter::new(backend);
    assert_eq!(
        adapter.control_plane().cached_authenticated_user_id(),
        Some(UserId("user_stored_owner".to_string()))
    );
}

#[tokio::test]
async fn cli_token_fetch_ordinary_workspace_role_binds_workspace_and_user() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let st = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok_roles".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route(
            "/api/query",
            post(
                |State(st): State<Arc<MockConvexState>>, Json(body): Json<Value>| async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    let tok = body
                        .get("args")
                        .and_then(|a| a.get("token"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if path == "deviceAuth:listMyWorkspacesForCliToken" && tok == st.expected_token
                    {
                        Json(json!({
                            "status": "success",
                            "value": {
                                "valid": true,
                                "userId": "user_cli_1",
                                "workspaces": [
                                    { "id": "ws_owner", "role": "owner" },
                                    { "id": "ws_multi", "role": "member, admin" },
                                    { "id": "ws_no_role" }
                                ]
                            }
                        }))
                    } else {
                        Json(json!({
                            "status": "success",
                            "value": { "valid": false, "userId": null, "workspaces": [] }
                        }))
                    }
                },
            ),
        )
        .with_state(st);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let backend = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("cli_tok_roles".to_string()), clock)
            .expect("construct backend"),
    );

    assert_eq!(
        backend
            .fetch_ordinary_workspace_role(
                &WorkspaceId("ws_owner".to_string()),
                &UserId("user_cli_1".to_string()),
            )
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );
    assert_eq!(
        backend
            .fetch_ordinary_workspace_role(
                &WorkspaceId("ws_multi".to_string()),
                &UserId("user_cli_1".to_string()),
            )
            .await
            .unwrap()
            .as_deref(),
        Some("member, admin")
    );
    // Missing role field or unknown workspace -> Ok(None) (unknown role)
    assert_eq!(
        backend
            .fetch_ordinary_workspace_role(
                &WorkspaceId("ws_no_role".to_string()),
                &UserId("user_cli_1".to_string()),
            )
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        backend
            .fetch_ordinary_workspace_role(
                &WorkspaceId("ws_other".to_string()),
                &UserId("user_cli_1".to_string()),
            )
            .await
            .unwrap(),
        None
    );
    // Bound to expected signed-in user: mismatched userId -> Ok(None)
    assert_eq!(
        backend
            .fetch_ordinary_workspace_role(
                &WorkspaceId("ws_owner".to_string()),
                &UserId("user_someone_else".to_string()),
            )
            .await
            .unwrap(),
        None
    );

    server.abort();
}

struct StaticAuthProvider;

#[async_trait]
impl ConvexAuthProvider for StaticAuthProvider {
    async fn convex_bearer(&self) -> PortResult<Option<String>> {
        Ok(Some("jwt-test-token".to_string()))
    }

    fn invalidate(&self, _rejected: &str) -> bool {
        false
    }
}

#[tokio::test]
async fn mint_encrypted_content_token_enforces_lody_ec_bucket_on_both_auth_paths() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let st = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "cli_tok".to_string(),
    });
    let reply_override = Arc::new(parking_lot::Mutex::new(json!({
        "token": "e2ee_stream_tok",
        "bucketId": crate::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID,
        "gatewayBaseUrl": format!("{origin}/e2ee-streams"),
        "expiresIn": 300,
        "expiresAt": 1_760_000_300_000u64
    })));
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route(
            "/api/action",
            post({
                let reply_override = Arc::clone(&reply_override);
                move |Json(_body): Json<Value>| {
                    let reply_override = Arc::clone(&reply_override);
                    async move {
                        let val = reply_override.lock().clone();
                        Json(json!({ "status": "success", "value": val }))
                    }
                }
            }),
        )
        .with_state(st);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let fallback_backend = ConvexControlBackend::from_profile(
        profile.clone(),
        Some("cli_tok".to_string()),
        clock.clone(),
    )
    .expect("construct fallback backend");
    let auth_backend = ConvexControlBackend::from_profile(profile, None, clock)
        .expect("construct auth_provider backend")
        .with_auth_provider(Arc::new(StaticAuthProvider));

    let ws = WorkspaceId("ws_bucket_check".to_string());
    let base_ok = json!({
        "token": "e2ee_stream_tok",
        "bucketId": crate::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID,
        "gatewayBaseUrl": format!("{origin}/e2ee-streams"),
        "expiresIn": 300,
        "expiresAt": 1_760_000_300_000u64
    });

    for (label, backend) in [
        ("fallback", &fallback_backend),
        ("auth_provider", &auth_backend),
    ] {
        *reply_override.lock() = base_ok.clone();
        let ok = backend
            .mint_encrypted_content_token(&ws, "dev-cred")
            .await
            .unwrap_or_else(|e| panic!("{label}: lody-ec must succeed: {e:?}"));
        assert_eq!(ok.token, "e2ee_stream_tok", "{label}");

        let invalid_cases = vec![
            ("legacy", json!("lody-e2ee-content")),
            ("plaintext", json!("lody")),
            ("empty", json!("")),
            ("null", Value::Null),
            ("number", json!(123)),
        ];
        for (case, bad_bucket) in invalid_cases {
            let mut bad = base_ok.clone();
            bad["bucketId"] = bad_bucket;
            *reply_override.lock() = bad;
            let err = backend
                .mint_encrypted_content_token(&ws, "dev-cred")
                .await
                .expect_err("invalid bucketId must fail closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}/{case}");
            assert_eq!(
                err.message, "invalid encrypted content bucket",
                "{label}/{case}"
            );
        }

        let mut missing = base_ok.clone();
        missing.as_object_mut().unwrap().remove("bucketId");
        *reply_override.lock() = missing;
        let err = backend
            .mint_encrypted_content_token(&ws, "dev-cred")
            .await
            .expect_err("missing bucketId must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}/missing");
        assert_eq!(
            err.message, "invalid encrypted content bucket",
            "{label}/missing"
        );
    }

    server.abort();
}

struct SequenceAuthProvider {
    tokens: parking_lot::Mutex<std::collections::VecDeque<Option<String>>>,
    fallback: Option<String>,
}

#[async_trait]
impl ConvexAuthProvider for SequenceAuthProvider {
    async fn convex_bearer(&self) -> PortResult<Option<String>> {
        let mut queue = self.tokens.lock();
        Ok(queue.pop_front().unwrap_or_else(|| self.fallback.clone()))
    }

    fn invalidate(&self, _rejected: &str) -> bool {
        false
    }
}

fn test_jwt_for_sub(sub: &str) -> String {
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"{sub}"}}"#).as_bytes());
    format!("{header}.{payload}.sig")
}

#[test]
fn decode_session_entitlement_reply_fails_closed_on_malformed_and_mismatch() {
    let valid_plus = decode_session_entitlement_reply(
        "ws_1",
        json!({
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": null,
            "checkoutPending": false
        }),
    )
    .expect("valid plus");
    assert!(valid_plus.valid);
    assert!(!valid_plus.checkout_pending);
    assert_eq!(valid_plus.effective_plan_tier.as_deref(), Some("plus"));

    assert_eq!(
        decode_session_entitlement_reply("ws_1", Value::Null)
            .unwrap_err()
            .kind,
        PortErrorKind::Unauthorized
    );
    assert_eq!(
        decode_session_entitlement_reply(
            "ws_1",
            json!({
                "workspaceId": "ws_other",
                "planTier": "plus",
                "effectivePlanTier": "plus",
                "entitlementSource": "stripe",
                "promotionalEntitlementEndsAt": null,
                "checkoutPending": false
            }),
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );
    for bad in [
        json!("not-an-object"),
        json!({
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": null
        }),
        json!({
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "checkoutPending": false
        }),
        json!({
            "planTier": "unknown",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": null,
            "checkoutPending": false
        }),
        json!({
            "planTier": "plus",
            "effectivePlanTier": "unknown",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": null,
            "checkoutPending": false
        }),
        json!({
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "unknown",
            "promotionalEntitlementEndsAt": null,
            "checkoutPending": false
        }),
        json!({
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": -1,
            "checkoutPending": false
        }),
        json!({
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": "2026-01-01",
            "checkoutPending": false
        }),
    ] {
        assert_eq!(
            decode_session_entitlement_reply("ws_1", bad)
                .unwrap_err()
                .kind,
            PortErrorKind::Internal
        );
    }
}

#[tokio::test]
async fn session_billing_entitlement_uses_personal_rpc_without_cli_token() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let alice_jwt = test_jwt_for_sub("alice");
    let bob_jwt = test_jwt_for_sub("bob");
    let seen = Arc::new(parking_lot::Mutex::new(Vec::<(
        String,
        Option<String>,
        Value,
    )>::new()));
    let reply_override = Arc::new(parking_lot::Mutex::new((
        StatusCode::OK,
        json!({
            "status": "success",
            "value": {
                "planTier": "plus",
                "effectivePlanTier": "plus",
                "entitlementSource": "stripe",
                "promotionalEntitlementEndsAt": null,
                "checkoutPending": false
            }
        }),
    )));
    let st = Arc::new(MockConvexState {
        origin: origin.clone(),
        expected_token: "unused-cli-token".to_string(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(mock_well_known))
        .route(
            "/api/query",
            post({
                let seen = Arc::clone(&seen);
                let reply_override = Arc::clone(&reply_override);
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let seen = Arc::clone(&seen);
                    let reply_override = Arc::clone(&reply_override);
                    async move {
                        let path = body
                            .get("path")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(ToOwned::to_owned);
                        let args = body.get("args").cloned().unwrap_or(Value::Null);
                        seen.lock().push((path, auth, args));
                        let (status, payload) = reply_override.lock().clone();
                        (status, Json(payload))
                    }
                }
            }),
        )
        .with_state(st);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
        .await
        .expect("discover profile");
    let backend = ConvexControlBackend::from_profile(profile.clone(), None, clock.clone())
        .expect("construct personal backend")
        .with_auth_provider(Arc::new(SequenceAuthProvider {
            tokens: parking_lot::Mutex::new(std::collections::VecDeque::new()),
            fallback: Some(alice_jwt.clone()),
        }));
    let ent = backend.entitlement().expect("billing enabled");
    let ws = WorkspaceId("ws_personal".to_string());

    // Plus active
    assert_eq!(
        ent.workspace_entitlement(&ws).await.expect("plus active"),
        EntitlementStatus::Active
    );
    assert!(
        ent.allows_large_file_download(&ws)
            .await
            .expect("plus paid")
    );

    // Free effective tier (even if planTier says plus): active for send, false for paid gate
    *reply_override.lock() = (
        StatusCode::OK,
        json!({
            "status": "success",
            "value": {
                "planTier": "plus",
                "effectivePlanTier": "free",
                "entitlementSource": "free",
                "promotionalEntitlementEndsAt": null,
                "checkoutPending": false
            }
        }),
    );
    assert_eq!(
        ent.workspace_entitlement(&ws).await.expect("free active"),
        EntitlementStatus::Active
    );
    assert!(
        !ent.allows_large_file_download(&ws)
            .await
            .expect("free not paid")
    );

    // Enterprise active
    *reply_override.lock() = (
        StatusCode::OK,
        json!({
            "status": "success",
            "value": {
                "planTier": "enterprise",
                "effectivePlanTier": "enterprise",
                "entitlementSource": "enterprise",
                "promotionalEntitlementEndsAt": 1_800_000_000_000u64,
                "checkoutPending": false
            }
        }),
    );
    assert_eq!(
        ent.workspace_entitlement(&ws)
            .await
            .expect("enterprise active"),
        EntitlementStatus::Active
    );
    assert!(
        ent.allows_large_file_download(&ws)
            .await
            .expect("enterprise paid")
    );

    // checkoutPending blocks send and paid gate
    *reply_override.lock() = (
        StatusCode::OK,
        json!({
            "status": "success",
            "value": {
                "planTier": "plus",
                "effectivePlanTier": "plus",
                "entitlementSource": "stripe",
                "promotionalEntitlementEndsAt": null,
                "checkoutPending": true
            }
        }),
    );
    assert_eq!(
        ent.workspace_entitlement(&ws)
            .await
            .expect("checkout pending"),
        EntitlementStatus::GracePeriod {
            remaining_secs: 0,
            notice: "workspace checkout pending".to_string(),
        }
    );
    assert!(
        !ent.allows_large_file_download(&ws)
            .await
            .expect("checkout pending not paid")
    );

    // Null / unauthorized HTTP reply must fail closed
    *reply_override.lock() = (
        StatusCode::OK,
        json!({ "status": "success", "value": null }),
    );
    assert_eq!(
        ent.workspace_entitlement(&ws).await.unwrap_err().kind,
        PortErrorKind::Unauthorized
    );
    *reply_override.lock() = (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" }));
    assert!(ent.workspace_entitlement(&ws).await.is_err());

    // Ensure every RPC used the personal session endpoint and bearer JWT, never CLI endpoint
    let calls = seen.lock().clone();
    assert!(!calls.is_empty());
    for (path, auth, args) in calls {
        assert_eq!(path, "billing:getWorkspaceBillingEntitlement");
        assert_eq!(
            auth.as_deref(),
            Some(format!("Bearer {alice_jwt}").as_str())
        );
        assert_eq!(args, json!({ "workspaceId": "ws_personal" }));
    }

    // Account switch mid-request fails closed
    *reply_override.lock() = (
        StatusCode::OK,
        json!({
            "status": "success",
            "value": {
                "planTier": "plus",
                "effectivePlanTier": "plus",
                "entitlementSource": "stripe",
                "promotionalEntitlementEndsAt": null,
                "checkoutPending": false
            }
        }),
    );
    let switched = ConvexControlBackend::from_profile(profile, None, clock)
        .expect("construct switched backend")
        .with_auth_provider(Arc::new(SequenceAuthProvider {
            tokens: parking_lot::Mutex::new(std::collections::VecDeque::from([
                Some(alice_jwt),
                Some(bob_jwt),
            ])),
            fallback: None,
        }));
    assert_eq!(
        switched
            .entitlement()
            .expect("billing enabled")
            .workspace_entitlement(&ws)
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Unauthorized
    );

    server.abort();
}

#[tokio::test]
async fn managed_github_poll_token_parses_fields_maps_errors_and_fires_purge_hook() {
    use lody_ports::{ManagedGithubTokenErrorCode, ManagedGithubTokenOutcome};
    use std::sync::atomic::{AtomicUsize, Ordering};

    let seen_args: Arc<parking_lot::Mutex<Vec<Value>>> =
        Arc::new(parking_lot::Mutex::new(Vec::new()));
    let next_reply: Arc<parking_lot::Mutex<Value>> = Arc::new(parking_lot::Mutex::new(json!({
        "success": true,
        "token": "ghs_managed_app_99",
        "expiresAt": "2027-01-02T05:00:00.000Z",
        "tokenSource": "app",
        "rateLimitScope": "github:installation:99"
    })));
    let seen_c = Arc::clone(&seen_args);
    let reply_c = Arc::clone(&next_reply);
    let app = Router::new().route(
        "/api/action",
        post(move |Json(body): Json<Value>| {
            let seen_c = Arc::clone(&seen_c);
            let reply_c = Arc::clone(&reply_c);
            async move {
                assert_eq!(
                    body["path"],
                    "github:getOperationAccessTokenByRepoNameForCli"
                );
                seen_c.lock().push(body["args"].clone());
                (
                    StatusCode::OK,
                    Json(json!({ "status": "success", "value": reply_c.lock().clone() })),
                )
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let profile = ServerProfile::from_discovery_json(
        &origin,
        &json!({
            "schemaVersion": 1,
            "instanceId": "test-gh-poll",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "authMethods": [{ "kind": "personal_access_token" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync", "scmIntegration"] },
                "rpcSecretV2": false
            }
        })
        .to_string(),
        Default::default(),
    )
    .unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let backend = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("cli_tok_user_a".to_string()), clock)
            .unwrap(),
    );
    backend
        .set_cli_credentials(Some(CloudCredentials {
            token: "cli_tok_user_a".to_string(),
            user_id: Some("user_a".to_string()),
            machine_id: Some("m_1".to_string()),
            machine_name: None,
        }))
        .unwrap();

    let purge_count = Arc::new(AtomicUsize::new(0));
    let purge_c = Arc::clone(&purge_count);
    backend.set_credential_change_hook(Some(Arc::new(move || {
        purge_c.fetch_add(1, Ordering::SeqCst);
    })));

    let scm = backend.scm().expect("scm enabled");
    let issued = scm
        .issue_managed_github_poll_token(
            &WorkspaceId("ws_1".to_string()),
            "acme/private",
            &UserId("user_a".to_string()),
            &MachineId("m_1".to_string()),
            Some("gho_revoked_personal"),
        )
        .await
        .expect("issued poll token");
    match issued {
        ManagedGithubTokenOutcome::Issued(tok) => {
            assert_eq!(tok.token(), "ghs_managed_app_99");
            assert_eq!(tok.token_source, "app");
            assert_eq!(
                tok.rate_limit_scope.as_deref(),
                Some("github:installation:99")
            );
            assert!(tok.expires_at_ms.is_some());
            assert!(!format!("{tok:?}").contains("ghs_managed_app_99"));
        }
        other => panic!("expected Issued, got {other:?}"),
    }
    let req0 = seen_args.lock()[0].clone();
    assert_eq!(req0["workspaceId"], "ws_1");
    assert_eq!(req0["repoFullName"], "acme/private");
    assert_eq!(req0["operation"], "write");
    assert_eq!(req0["requesterUserId"], "user_a");
    assert_eq!(req0["machineId"], "m_1");
    assert_eq!(req0["invalidatedPersonalToken"], "gho_revoked_personal");

    // Typed error mapping matches Stable errorCode values.
    *next_reply.lock() = json!({
        "success": false,
        "errorCode": "repo_not_linked",
        "errorMessage": "not linked"
    });
    let rejected = scm
        .issue_managed_github_poll_token(
            &WorkspaceId("ws_1".to_string()),
            "acme/unlinked",
            &UserId("user_a".to_string()),
            &MachineId("m_1".to_string()),
            None,
        )
        .await
        .expect("typed rejection");
    assert!(matches!(
        rejected,
        ManagedGithubTokenOutcome::Rejected {
            code: ManagedGithubTokenErrorCode::RepoNotLinked,
            ..
        }
    ));

    // Same-user token refresh does NOT trigger purge hook; account switch and logout DO.
    backend
        .set_cli_credentials(Some(CloudCredentials {
            token: "cli_tok_user_a_2".to_string(),
            user_id: Some("user_a".to_string()),
            machine_id: Some("m_1".to_string()),
            machine_name: None,
        }))
        .unwrap();
    assert_eq!(purge_count.load(Ordering::SeqCst), 0);

    backend
        .set_cli_credentials(Some(CloudCredentials {
            token: "cli_tok_user_b".to_string(),
            user_id: Some("user_b".to_string()),
            machine_id: Some("m_1".to_string()),
            machine_name: None,
        }))
        .unwrap();
    assert_eq!(purge_count.load(Ordering::SeqCst), 1);

    backend.set_cli_credentials(None).unwrap();
    assert_eq!(purge_count.load(Ordering::SeqCst), 2);

    // Logged out backend rejects immediately as Unauthorized without making network RPCs.
    let before_calls = seen_args.lock().len();
    let unauth = scm
        .issue_managed_github_poll_token(
            &WorkspaceId("ws_1".to_string()),
            "acme/private",
            &UserId("user_b".to_string()),
            &MachineId("m_1".to_string()),
            None,
        )
        .await
        .expect("logged out returns Rejected::Unauthorized");
    assert!(matches!(
        unauth,
        ManagedGithubTokenOutcome::Rejected {
            code: ManagedGithubTokenErrorCode::Unauthorized,
            ..
        }
    ));
    assert_eq!(seen_args.lock().len(), before_calls);

    server.abort();
}
