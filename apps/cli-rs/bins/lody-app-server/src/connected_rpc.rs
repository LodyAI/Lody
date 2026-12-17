//! User-authenticated E2EE Convex RPC (`e2eeWorkspaces:create`, pairing, invites, recovery)
//! for the `connected` app-server, sent with the profile's persisted bearer.

use async_trait::async_trait;
use lody_backend::ConvexJwtBroker;
use lody_backend::convex_auth::post_convex_rpc;
use lody_client::{E2eeCloudRpcPort, E2eeConvexEndpoint};
use lody_core::{ControlApiUrl, ServerProfile};
use lody_ports::{ClockPort, PortResult};
use serde_json::Value;
use std::sync::Arc;

/// [`E2eeCloudRpcPort`] posting typed endpoints to the profile's Convex control API.
pub(crate) struct ProfileE2eeCloudRpc {
    control_api_url: ControlApiUrl,
    // Only its HTTP client is used: it honors the profile's CA bundle and proxy policy.
    http: ConvexJwtBroker,
    bearer_token: Option<String>,
}

impl ProfileE2eeCloudRpc {
    pub(crate) fn new(
        profile: &ServerProfile,
        bearer_token: Option<String>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        Ok(Self {
            control_api_url: profile.control_api_url()?,
            http: ConvexJwtBroker::new(profile, clock)?,
            bearer_token,
        })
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
        post_convex_rpc(
            self.http.http_client(),
            &rpc_url,
            path,
            &args,
            self.bearer_token.as_deref(),
        )
        .await
    }
}
