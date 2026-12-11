use crate::host_bridge::ClientHostBridge;
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerId};
use lody_ports::{ClockPort, WorkspaceId};
use loro_repo_client::{AuthTokenGrant, AuthTokenProvider, ClientError};
use parking_lot::RwLock;
use std::sync::Arc;
use zeroize::Zeroizing;

/// [`AuthTokenProvider`] bridging [`ClientHostBridge::current_auth_token`] and
/// [`LodyControlBackend::streams_tokens`] for [`loro_repo_client::RepoClient`].
pub struct LodyAuthTokenProvider {
    server_id: RwLock<ServerId>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    clock: Arc<dyn ClockPort>,
}

impl LodyAuthTokenProvider {
    /// Creates an auth-token provider bound to `control_backend`, `host_bridge`, and `clock`.
    pub fn new(
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let initial_server_id = control_backend.profile().server_id.clone();
        Self {
            server_id: RwLock::new(initial_server_id),
            control_backend,
            host_bridge,
            clock,
        }
    }

    /// Updates the active [`ServerId`] used when querying [`ClientHostBridge::current_auth_token`].
    pub fn set_server_id(&self, server_id: ServerId) {
        *self.server_id.write() = server_id;
    }
}

#[async_trait]
impl AuthTokenProvider for LodyAuthTokenProvider {
    async fn fetch_token(
        &self,
        namespace: &str,
        _remote_id: &str,
        rejected_token: Option<&str>,
    ) -> Result<AuthTokenGrant, ClientError> {
        let server_id = self.server_id.read().clone();
        let host_token = self
            .host_bridge
            .current_auth_token(&server_id)
            .await
            .map_err(|err| ClientError::Rejected(format!("host auth token failed: {err}")))?;
        let Some(_active_host_token) = host_token else {
            return Err(ClientError::Rejected(format!(
                "no active host auth token for server '{}'",
                server_id.as_str()
            )));
        };

        let sync_token = self
            .control_backend
            .streams_tokens()
            .mint_streams_sync_token(&WorkspaceId(namespace.to_string()))
            .await
            .map_err(|err| {
                ClientError::Rejected(format!("streams sync token mint failed: {err}"))
            })?;

        if rejected_token.is_some_and(|rejected| rejected == sync_token.token) {
            return Err(ClientError::Rejected(format!(
                "streams sync token for workspace '{namespace}' was rejected"
            )));
        }

        let now_ms = self.clock.now_epoch_ms().as_u64();
        let expires_in_ms = sync_token.expires_at_epoch_ms.checked_sub(now_ms);
        Ok(AuthTokenGrant {
            token: Zeroizing::new(sync_token.token),
            expires_in_ms,
        })
    }
}
