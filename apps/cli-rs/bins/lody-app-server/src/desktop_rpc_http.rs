//! Profile-configured HTTP transport for Desktop Durable Streams JSON RPCs.

use async_trait::async_trait;
use lody_backend::convex_client::build_async_http_client;
use lody_client::streams_remote_rpc::RpcStreamsHttp;
use lody_core::ServerProfile;
use lody_ports::{PortError, PortErrorKind, PortResult, encode_uri_component};
use std::time::Duration;

const MAX_RPC_BATCH_BYTES: usize = 40 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(65);

/// Implements [`RpcStreamsHttp`] using the server profile's network policy
/// (custom CA bundle, proxy settings, connect timeouts).
pub(crate) struct DesktopRpcStreamsHttp {
    client: reqwest::Client,
}

impl DesktopRpcStreamsHttp {
    pub(crate) fn new(profile: &ServerProfile) -> PortResult<Self> {
        let client = build_async_http_client(&profile.network, Some(REQUEST_TIMEOUT))?;
        Ok(Self { client })
    }

    fn validate_url(raw: &str) -> PortResult<()> {
        let parsed = url::Url::parse(raw)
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
        let kind = match code {
            401 => PortErrorKind::Unauthorized,
            403 => PortErrorKind::Forbidden,
            404 => PortErrorKind::NotFound,
            410 => PortErrorKind::Conflict,
            408 | 504 => PortErrorKind::Timeout,
            _ => PortErrorKind::Unavailable,
        };
        Err(PortError::new(kind, format!("rpc_stream_http_{code}")))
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
    PortError::new(kind, "rpc_stream_transport_error")
}

#[async_trait]
impl RpcStreamsHttp for DesktopRpcStreamsHttp {
    async fn ensure(&self, url: &str, token: &str) -> PortResult<()> {
        Self::validate_url(url)?;
        let response = Self::perform(
            self.client
                .put(url)
                .bearer_auth(token)
                .header("content-type", "application/json")
                .header("stream-ttl", "86400"),
            true,
        )
        .await?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            drop(self.tail(url, token).await?);
        }
        Ok(())
    }

    async fn tail(&self, url: &str, token: &str) -> PortResult<String> {
        Self::validate_url(url)?;
        let response = Self::perform(self.client.head(url).bearer_auth(token), false).await?;
        if response
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .is_none_or(|typ| {
                typ.split(';').next().map(str::trim) != Some("application/json")
            })
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "rpc_stream_not_json",
            ));
        }
        Self::offset(&response)
    }

    async fn append(&self, url: &str, token: &str, body: Vec<u8>) -> PortResult<()> {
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
    }

    async fn read(&self, url: &str, token: &str, offset: &str) -> PortResult<(String, Vec<u8>)> {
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
    }
}
