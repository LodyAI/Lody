//! Unified profile-configured `reqwest` transport for Durable Streams JSON RPCs.

use lody_ports::{
    BackendNetworkPolicy, PortError, PortErrorKind, PortResult, RpcStreamHttpError, RpcStreamsHttp,
    RpcStreamsHttpFuture, encode_uri_component,
};
use std::time::Duration;

const MAX_RPC_BATCH_BYTES: usize = 40 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(65);

/// Gateways can reject a bodyless PUT without an explicit length (HTTP 411).
/// Reopening an RPC stream must not append a placeholder JSON record.
pub(crate) fn json_stream_put(
    client: &reqwest::Client,
    url: &str,
    token: &str,
) -> reqwest::RequestBuilder {
    client
        .put(url)
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::CONTENT_LENGTH, 0)
}

/// Implements [`RpcStreamsHttp`] over `reqwest` with redirect-free, retry-free
/// semantics, URL scheme/userinfo/fragment validation, and profile [`BackendNetworkPolicy`]
/// (custom CA bundle, proxy configuration, and connect timeouts).
pub struct ReqwestRpcStreamsHttp {
    client: reqwest::Client,
}

impl ReqwestRpcStreamsHttp {
    /// Builds a profile-configured Streams HTTP client with redirects and automatic retries disabled.
    pub fn new(network: &BackendNetworkPolicy) -> PortResult<Self> {
        let connect_timeout = Duration::from_millis(
            network
                .connect_timeout_ms
                .unwrap_or(10_000)
                .clamp(500, 60_000),
        );
        let mut builder = reqwest::Client::builder()
            .connect_timeout(connect_timeout)
            .timeout(REQUEST_TIMEOUT)
            .user_agent("lody-cli-rs")
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .proxy(crate::convex_client::build_http_proxy(network)?);
        for cert in crate::convex_client::load_custom_ca_certificates(network)? {
            builder = builder.add_root_certificate(cert);
        }
        let client = builder.build().map_err(|e| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("rpc_stream_http_client: {e}"),
            )
        })?;
        Ok(Self { client })
    }

    /// Exposes the underlying no-redirect, no-retry `reqwest::Client` for sibling controls.
    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    /// Validates that `raw` is an `https://` URL (or loopback `http://`) without userinfo or fragment.
    pub fn validate_url(raw: &str) -> PortResult<()> {
        let parsed = reqwest::Url::parse(raw)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "rpc_stream_invalid_url"))?;
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.fragment().is_some()
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "rpc_stream_invalid_url",
            ));
        }
        let allowed_scheme = parsed.scheme() == "https"
            || (parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
        if !allowed_scheme {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "rpc_stream_invalid_url",
            ));
        }
        Ok(())
    }

    async fn perform(
        request: reqwest::RequestBuilder,
        creating: bool,
    ) -> PortResult<reqwest::Response> {
        let response = request.send().await.map_err(http_failure)?;
        let code = response.status().as_u16();
        if response.status().is_success() || (creating && code == 409) {
            return Ok(response);
        }
        Err(RpcStreamHttpError::new(code).into_port_error())
    }

    fn offset(response: &reqwest::Response) -> PortResult<String> {
        response
            .headers()
            .get("stream-next-offset")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "rpc_stream_missing_offset"))
    }
}

fn http_failure(err: reqwest::Error) -> PortError {
    let kind = if err.is_timeout() {
        PortErrorKind::Timeout
    } else {
        PortErrorKind::Unavailable
    };
    PortError::new(kind, "rpc_stream_transport_error").with_source(err)
}

impl RpcStreamsHttp for ReqwestRpcStreamsHttp {
    fn ensure<'a>(&'a self, url: &'a str, token: &'a str) -> RpcStreamsHttpFuture<'a, ()> {
        Box::pin(async move {
            Self::validate_url(url)?;
            let response = Self::perform(
                json_stream_put(&self.client, url, token).header("stream-ttl", "86400"),
                true,
            )
            .await?;
            if response.status() == reqwest::StatusCode::CONFLICT {
                drop(self.tail(url, token).await?);
            }
            Ok(())
        })
    }

    fn tail<'a>(&'a self, url: &'a str, token: &'a str) -> RpcStreamsHttpFuture<'a, String> {
        Box::pin(async move {
            Self::validate_url(url)?;
            let response = Self::perform(self.client.head(url).bearer_auth(token), false).await?;
            if response
                .headers()
                .get("content-type")
                .and_then(|h| h.to_str().ok())
                .is_none_or(|typ| typ.split(';').next().map(str::trim) != Some("application/json"))
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "rpc_stream_not_json",
                ));
            }
            Self::offset(&response)
        })
    }

    fn append<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
        body: Vec<u8>,
    ) -> RpcStreamsHttpFuture<'a, ()> {
        Box::pin(async move {
            Self::validate_url(url)?;
            drop(
                Self::perform(
                    self.client
                        .post(url)
                        .bearer_auth(token)
                        .header("content-type", "application/json")
                        .body(body),
                    false,
                )
                .await?,
            );
            Ok(())
        })
    }

    fn read<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
        offset: &'a str,
    ) -> RpcStreamsHttpFuture<'a, (String, Vec<u8>)> {
        Box::pin(async move {
            Self::validate_url(url)?;
            let mut response = Self::perform(
                self.client
                    .get(format!(
                        "{url}?offset={}&live=long-poll",
                        encode_uri_component(offset)
                    ))
                    .bearer_auth(token),
                false,
            )
            .await?;
            let next = if response.status() == reqwest::StatusCode::NO_CONTENT {
                response
                    .headers()
                    .get("stream-next-offset")
                    .and_then(|v| v.to_str().ok())
                    .filter(|s| !s.is_empty())
                    .map_or_else(|| offset.to_owned(), str::to_owned)
            } else {
                Self::offset(&response)?
            };
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(http_failure)? {
                if bytes.len() + chunk.len() > MAX_RPC_BATCH_BYTES {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "rpc_batch_too_large",
                    ));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok((next, bytes))
        })
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    #[test]
    fn validate_url_enforces_https_or_loopback_and_rejects_userinfo_or_fragment() {
        assert!(ReqwestRpcStreamsHttp::validate_url("https://streams.example/ds/lody/x").is_ok());
        assert!(ReqwestRpcStreamsHttp::validate_url("http://127.0.0.1:8080/ds/lody/x").is_ok());
        assert!(ReqwestRpcStreamsHttp::validate_url("http://localhost:8080/ds/lody/x").is_ok());
        assert!(ReqwestRpcStreamsHttp::validate_url("http://[::1]:8080/ds/lody/x").is_ok());

        for bad in [
            "http://streams.example/ds/lody/x",
            "https://user:pass@streams.example/ds/lody/x",
            "https://user@streams.example/ds/lody/x",
            "https://streams.example/ds/lody/x#frag",
            "ftp://streams.example/ds/lody/x",
            "not-a-url",
        ] {
            let err =
                ReqwestRpcStreamsHttp::validate_url(bad).expect_err("unsafe URL must be rejected");
            assert_eq!(err.kind, PortErrorKind::InvalidInput, "url={bad}");
            assert_eq!(err.message, "rpc_stream_invalid_url", "url={bad}");
        }
    }

    #[tokio::test]
    async fn reopens_existing_rpc_stream_through_a_length_requiring_gateway() {
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::put;

        let app = axum::Router::new().route(
            "/ds/lody/replies",
            put(|headers: HeaderMap| async move {
                if headers.get("content-length").is_none_or(|v| v != "0") {
                    return StatusCode::LENGTH_REQUIRED;
                }
                StatusCode::CONFLICT
            })
            .head(|| async {
                [
                    ("content-type", "application/json"),
                    ("stream-next-offset", "42"),
                ]
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/ds/lody/replies", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = ReqwestRpcStreamsHttp::new(&BackendNetworkPolicy::default()).unwrap();
        let result = http.ensure(&url, "tok").await;
        server.abort();
        result.expect("an existing compatible JSON stream remains usable on reconnect");
    }

    #[tokio::test]
    async fn reqwest_rpc_streams_http_blocks_redirects_and_emits_typed_http_status() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for response_head in [
                "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 410 Gone\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nStream-Next-Offset: 5\r\nContent-Length: 0\r\n\r\n",
            ] {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await.unwrap();
                sock.write_all(response_head.as_bytes()).await.unwrap();
            }
        });

        let http = ReqwestRpcStreamsHttp::new(&BackendNetworkPolicy::default()).unwrap();
        let url = format!("http://{addr}/ds/lody/s1");

        // 1. Redirect is never followed and carries typed 302 status.
        let redirect_err = http.append(&url, "tok", b"{}".to_vec()).await.unwrap_err();
        assert_eq!(
            RpcStreamHttpError::status_from_port_error(&redirect_err),
            Some(302)
        );

        // 2. 410 carries typed 410 status with Conflict kind (not NotFound).
        let gone_err = http.read(&url, "tok", "0").await.unwrap_err();
        assert_eq!(gone_err.kind, PortErrorKind::Conflict);
        assert_eq!(
            RpcStreamHttpError::status_from_port_error(&gone_err),
            Some(410)
        );

        // 3. 204 No Content preserves caller offset when stream-next-offset is omitted.
        let (next, body) = http.read(&url, "tok", "42").await.unwrap();
        assert_eq!(next, "42");
        assert!(body.is_empty());

        // 4. tail rejects non-JSON content-type.
        let not_json_err = http.tail(&url, "tok").await.unwrap_err();
        assert_eq!(not_json_err.kind, PortErrorKind::Conflict);
        assert_eq!(not_json_err.message, "rpc_stream_not_json");

        server.await.unwrap();
    }
}
