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
    use lody_ports::{PortErrorKind, VirtualClock};
    use parking_lot::Mutex;
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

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

    async fn desktop() -> (ProfileE2eeCloudRpc, Arc<Host>, TcpListener) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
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
        (rpc, host, listener)
    }

    fn describe() -> E2eeConvexEndpoint {
        E2eeConvexEndpoint::E2eeWorkspacesDescribe {
            workspace_id: "vault".into(),
        }
    }

    async fn respond(listener: &TcpListener, token: &str, status: u16, body: Value) {
        let mut stream = BufReader::new(listener.accept().await.unwrap().0);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert_ne!(stream.read_line(&mut headers).await.unwrap(), 0);
        }
        let headers = headers.to_lowercase();
        assert!(
            headers
                .lines()
                .any(|line| line == format!("authorization: bearer {token}"))
        );
        if token == "host-session" {
            assert!(headers.starts_with("get /api/auth/convex/token "));
        } else {
            assert!(headers.starts_with("post /api/query "));
            let size = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut bytes = vec![0; size];
            stream.read_exact(&mut bytes).await.unwrap();
            assert!(!String::from_utf8(bytes).unwrap().contains("host-session"));
        }
        let body = body.to_string();
        let response = format!(
            "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream
            .get_mut()
            .write_all(response.as_bytes())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn host_session_is_exchanged_once_per_cached_jwt_and_sign_out_fails_closed() {
        let (rpc, host, listener) = desktop().await;
        let requests = async {
            respond(&listener, "host-session", 200, json!({"token":"jwt-a"})).await;
            respond(
                &listener,
                "jwt-a",
                200,
                json!({"status":"success","value":"vault"}),
            )
            .await;
            respond(&listener, "jwt-a", 401, json!({})).await;
            respond(&listener, "host-session", 200, json!({"token":"jwt-b"})).await;
            respond(
                &listener,
                "jwt-b",
                200,
                json!({"status":"success","value":"refreshed"}),
            )
            .await;
            respond(&listener, "jwt-b", 401, json!({})).await;
            respond(&listener, "host-session", 200, json!({"token":"jwt-c"})).await;
            respond(&listener, "jwt-c", 401, json!({})).await;
        };
        let calls = async {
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
        };
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(requests, calls);
        })
        .await
        .expect("unexpected exchange or retry sequence");
    }

    #[tokio::test]
    async fn rejected_exchange_never_falls_back_to_the_host_session() {
        for (status, kind) in [
            (401, PortErrorKind::Unauthorized),
            (404, PortErrorKind::Unavailable),
        ] {
            let (rpc, _host, listener) = desktop().await;
            let ((), result) = tokio::join!(
                respond(&listener, "host-session", status, json!({})),
                rpc.call_e2ee_endpoint(describe())
            );
            assert_eq!(result.unwrap_err().kind, kind);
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

        let control_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let control_origin = format!("http://{}", control_listener.local_addr().unwrap());
        let auth_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let auth_origin = format!("http://{}", auth_listener.local_addr().unwrap());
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
        let auth_req = respond(
            &auth_listener,
            "host-session",
            200,
            json!({"token":"jwt-split"}),
        );
        let control_req = respond(
            &control_listener,
            "jwt-split",
            200,
            json!({"status":"success","value":"split-ok"}),
        );
        let ((), (), result) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(auth_req, control_req, rpc.call_e2ee_endpoint(describe()))
        })
        .await
        .expect("split-origin exchange sequence");

        assert_eq!(result.unwrap(), "split-ok");
        let seen = host.seen_origins.lock().clone();
        assert_eq!(
            seen,
            vec![Some(auth_origin.clone()), Some(auth_origin)],
            "host/auth-token must target authIssuerUrl, never the distinct web siteOrigin"
        );
    }
}
