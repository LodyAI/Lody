//! Profile-scoped authentication for the connected desktop's Convex requests.

use async_trait::async_trait;
use lody_backend::convex_auth::post_convex_rpc;
use lody_backend::{ConvexAuthProvider, ConvexJwtBroker, with_convex_auth_retry};
use lody_client::{ClientHostBridge, E2eeCloudRpcPort, E2eeConvexEndpoint};
use lody_core::{ControlApiUrl, ServerId, ServerProfile};
use lody_ports::{ClockPort, PortError, PortResult};
use serde_json::Value;
use std::sync::Arc;

/// Shares one exchange cache across the control, workspace and blind E2EE ports.
pub(crate) struct ProfileE2eeCloudRpc {
    control_api_url: ControlApiUrl,
    server_id: ServerId,
    target_origin: Option<String>,
    broker: ConvexJwtBroker,
    host: Arc<dyn ClientHostBridge>,
    bearer_token: Option<String>,
}

impl ProfileE2eeCloudRpc {
    pub(crate) fn new(
        profile: &ServerProfile,
        bearer_token: Option<String>,
        host: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        let target_origin = profile.auth_target_origin();
        Ok(Self {
            control_api_url: profile.control_api_url()?,
            server_id: profile.server_id.clone(),
            target_origin,
            broker: ConvexJwtBroker::new(profile, clock)?,
            host,
            bearer_token,
        })
    }
}

#[async_trait]
impl ConvexAuthProvider for ProfileE2eeCloudRpc {
    async fn convex_bearer(&self) -> PortResult<Option<String>> {
        if let Some(token) = &self.bearer_token {
            return Ok(Some(token.clone()));
        }
        let session = self
            .host
            .current_auth_token_for_origin(&self.server_id, self.target_origin.as_deref())
            .await?
            .filter(|token| !token.trim().is_empty())
            .ok_or_else(|| PortError::auth_revoked("desktop host is signed out"))?;
        let jwt = self.broker.resolve_convex_token(&session).await?;
        // The broker also accepts pre-exchanged JWTs. DesktopHost supplies sessions only.
        if jwt == session.trim() {
            return Err(PortError::auth_revoked("expected an exchanged Convex JWT"));
        }
        Ok(Some(jwt))
    }

    async fn host_session_token(&self) -> PortResult<Option<String>> {
        if self.bearer_token.is_some() {
            return Ok(None);
        }
        let session = self
            .host
            .current_auth_token_for_origin(&self.server_id, self.target_origin.as_deref())
            .await?;
        Ok(session
            .map(|token| token.trim().to_string())
            .filter(|token| {
                !token.is_empty() && !lody_backend::convex_auth::is_three_segment_jwt(token)
            }))
    }

    fn cached_convex_bearer(&self) -> Option<String> {
        self.broker.cached_jwt()
    }

    fn invalidate(&self, rejected: &str) -> bool {
        self.broker.invalidate_if_matches(rejected)
    }

    fn clear_cache(&self) {
        self.broker.clear();
    }
}

#[async_trait]
impl E2eeCloudRpcPort for ProfileE2eeCloudRpc {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        let rpc_url = self
            .control_api_url
            .convex_rpc_url(endpoint.kind().as_str())?;
        let path = endpoint.path();
        let args = endpoint.into_args()?;
        let (url, args) = (&rpc_url, &args);
        with_convex_auth_retry(self, |bearer| async move {
            post_convex_rpc(
                self.broker.http_client(),
                url,
                path,
                args,
                bearer.as_deref(),
            )
            .await
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock_convex_server::{CapturedHttpRequest, MockConvexServer, MockHttpResponse};
    use lody_ports::{PortErrorKind, VirtualClock};
    use parking_lot::Mutex;
    use serde_json::json;

    struct Host {
        server: ServerId,
        session: Mutex<Option<String>>,
    }

    #[async_trait]
    impl ClientHostBridge for Host {
        async fn current_auth_token(&self, server: &ServerId) -> PortResult<Option<String>> {
            assert_eq!(server, &self.server);
            Ok(self.session.lock().clone())
        }
    }

    async fn desktop(
        responses: Vec<(u16, Value)>,
    ) -> (ProfileE2eeCloudRpc, Arc<Host>, MockConvexServer) {
        let server = MockConvexServer::from_responses(
            responses
                .into_iter()
                .map(|(status, body)| MockHttpResponse::json(status, "Test", body))
                .collect(),
        )
        .await;
        let origin = server.url().to_string();
        let profile = ServerProfile::from_discovery_json(
            &origin,
            &json!({
                "schemaVersion": 1,
                "instanceId": "desktop",
                "controlApiUrl": origin,
                "authIssuerUrl": origin
            })
            .to_string(),
            Default::default(),
        )
        .unwrap();
        let host = Arc::new(Host {
            server: profile.server_id.clone(),
            session: Mutex::new(Some("host-session".into())),
        });
        let rpc =
            ProfileE2eeCloudRpc::new(&profile, None, host.clone(), Arc::new(VirtualClock::new(0)))
                .unwrap();
        (rpc, host, server)
    }

    fn describe() -> E2eeConvexEndpoint {
        E2eeConvexEndpoint::E2eeWorkspacesDescribe {
            workspace_id: "vault".into(),
        }
    }

    fn assert_expected_requests(reqs: &[CapturedHttpRequest], expected_tokens: &[&str]) {
        assert_eq!(reqs.len(), expected_tokens.len(), "request count mismatch");
        for (req, token) in reqs.iter().zip(expected_tokens.iter()) {
            assert_eq!(
                req.header("authorization"),
                Some(format!("Bearer {token}").as_str())
            );
            if *token == "host-session" {
                assert_eq!(req.method, "GET");
                assert_eq!(req.path, "/api/auth/convex/token");
            } else {
                assert_eq!(req.method, "POST");
                assert_eq!(req.path, "/api/query");
                assert!(!req.body_str().contains("host-session"));
            }
        }
    }

    #[tokio::test]
    async fn host_session_is_exchanged_once_per_cached_jwt_and_sign_out_fails_closed() {
        let (rpc, host, server) = desktop(vec![
            (200, json!({"token":"jwt-a"})),
            (200, json!({"status":"success","value":"vault"})),
            (401, json!({})),
            (200, json!({"token":"jwt-b"})),
            (200, json!({"status":"success","value":"refreshed"})),
            (401, json!({})),
            (200, json!({"token":"jwt-c"})),
            (401, json!({})),
        ])
        .await;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            assert_eq!(rpc.call_e2ee_endpoint(describe()).await.unwrap(), "vault");
            assert_eq!(
                rpc.call_e2ee_endpoint(describe()).await.unwrap(),
                "refreshed"
            );
            assert_eq!(
                rpc.call_e2ee_endpoint(describe()).await.unwrap_err().kind,
                PortErrorKind::Unauthorized
            );
            *host.session.lock() = None;
            assert_eq!(
                rpc.call_e2ee_endpoint(describe()).await.unwrap_err().kind,
                PortErrorKind::Unauthorized
            );
        })
        .await
        .expect("unexpected exchange or retry sequence");
        assert_expected_requests(
            &server.requests(),
            &[
                "host-session",
                "jwt-a",
                "jwt-a",
                "host-session",
                "jwt-b",
                "jwt-b",
                "host-session",
                "jwt-c",
            ],
        );
    }

    #[tokio::test]
    async fn rejected_exchange_never_falls_back_to_the_host_session() {
        for (status, kind) in [
            (401, PortErrorKind::Unauthorized),
            (404, PortErrorKind::Unavailable),
        ] {
            let (rpc, _host, server) = desktop(vec![(status, json!({}))]).await;
            let result = rpc.call_e2ee_endpoint(describe()).await;
            assert_eq!(result.unwrap_err().kind, kind);
            assert_expected_requests(&server.requests(), &["host-session"]);
        }
    }

    #[tokio::test]
    async fn split_origin_profile_requests_auth_issuer_origin_not_web_site_origin() {
        struct SplitOriginHost {
            server: ServerId,
            auth_origin: String,
            control_origin: String,
            seen_origins: Mutex<Vec<Option<String>>>,
        }

        #[async_trait]
        impl ClientHostBridge for SplitOriginHost {
            async fn current_auth_token(&self, server: &ServerId) -> PortResult<Option<String>> {
                self.current_auth_token_for_origin(server, None).await
            }

            async fn current_auth_token_for_origin(
                &self,
                server: &ServerId,
                target_origin: Option<&str>,
            ) -> PortResult<Option<String>> {
                self.seen_origins
                    .lock()
                    .push(target_origin.map(str::to_string));
                let accepted = server == &self.server
                    && target_origin.is_some_and(|raw| {
                        let norm = lody_core::canonical_http_origin(raw);
                        norm.as_deref() == Some(self.auth_origin.as_str())
                            || norm.as_deref() == Some(self.control_origin.as_str())
                    });
                Ok(accepted.then(|| "host-session".to_string()))
            }
        }

        let control_server = MockConvexServer::from_responses(vec![MockHttpResponse::json(
            200,
            "Test",
            json!({"status":"success","value":"split-ok"}),
        )])
        .await;
        let control_origin = control_server.url().to_string();
        let auth_server = MockConvexServer::from_responses(vec![MockHttpResponse::json(
            200,
            "Test",
            json!({"token":"jwt-split"}),
        )])
        .await;
        let auth_origin = auth_server.url().to_string();
        let site_origin = "http://127.0.0.1:1".to_string();

        let profile = ServerProfile::from_discovery_json(
            &control_origin,
            &json!({
                "schemaVersion": 1,
                "instanceId": "split-desktop",
                "controlApiUrl": control_origin,
                "authIssuerUrl": auth_origin,
                "siteOrigin": site_origin
            })
            .to_string(),
            Default::default(),
        )
        .unwrap();
        let host = Arc::new(SplitOriginHost {
            server: profile.server_id.clone(),
            auth_origin: auth_origin.clone(),
            control_origin: control_origin.clone(),
            seen_origins: Mutex::new(Vec::new()),
        });
        let rpc =
            ProfileE2eeCloudRpc::new(&profile, None, host.clone(), Arc::new(VirtualClock::new(0)))
                .unwrap();

        assert_eq!(
            rpc.host_session_token().await.unwrap().as_deref(),
            Some("host-session")
        );
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            rpc.call_e2ee_endpoint(describe()),
        )
        .await
        .expect("split-origin exchange sequence");

        assert_eq!(result.unwrap(), "split-ok");
        assert_expected_requests(&auth_server.requests(), &["host-session"]);
        assert_expected_requests(&control_server.requests(), &["jwt-split"]);
        let seen = host.seen_origins.lock().clone();
        assert_eq!(
            seen,
            vec![Some(auth_origin.clone()), Some(auth_origin)],
            "host/auth-token must target authIssuerUrl, never the distinct web siteOrigin"
        );
    }
}
