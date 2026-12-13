use crate::e2ee::{ClientE2eeEngine, ClientSessionGate, PlaintextStubE2eeEngine};
use crate::encrypted_remote::EncryptedRemoteCoordinator;
use crate::host_bridge::ClientHostBridge;
use crate::host_session::HostSessionGuard;
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerId};
use lody_ports::{ClockPort, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::{AuthTokenGrant, AuthTokenProvider, ClientError, RepoClient};
use parking_lot::RwLock;
use std::sync::{Arc, Weak};
use zeroize::Zeroizing;

/// [`AuthTokenProvider`] bridging [`ClientHostBridge::current_auth_token`] and
/// [`LodyControlBackend`] (plaintext Streams tokens and fail-closed encrypted E2EE grants)
/// for [`loro_repo_client::RepoClient`].
pub struct LodyAuthTokenProvider {
    server_id: RwLock<ServerId>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    clock: Arc<dyn ClockPort>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    remote_coordinator: Arc<EncryptedRemoteCoordinator>,
    repo_client: Option<Weak<RepoClient>>,
}

impl LodyAuthTokenProvider {
    /// Creates an auth-token provider bound to `control_backend`, `host_bridge`, and `clock`.
    ///
    /// Standalone instances default to [`PlaintextStubE2eeEngine`], failing closed on any
    /// encrypted or unverified workspace.
    pub fn new(
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let initial_server_id = control_backend.profile().server_id.clone();
        let e2ee_engine: Arc<dyn ClientE2eeEngine> = Arc::new(PlaintextStubE2eeEngine::new());
        let session_guard = Arc::new(HostSessionGuard::new(
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
        ));
        let remote_coordinator = Arc::new(EncryptedRemoteCoordinator::new(
            Arc::clone(&control_backend),
            Arc::clone(&e2ee_engine),
            Arc::clone(&clock),
            Arc::clone(&session_guard),
        ));
        session_guard.attach_coordinator(&remote_coordinator);
        Self {
            server_id: RwLock::new(initial_server_id),
            control_backend,
            host_bridge,
            clock,
            e2ee_engine,
            remote_coordinator,
            repo_client: None,
        }
    }

    pub(crate) fn with_encrypted_remote(
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        remote_coordinator: Arc<EncryptedRemoteCoordinator>,
        repo_client: Weak<RepoClient>,
    ) -> Self {
        let initial_server_id = control_backend.profile().server_id.clone();
        Self {
            server_id: RwLock::new(initial_server_id),
            control_backend,
            host_bridge,
            clock,
            e2ee_engine,
            remote_coordinator,
            repo_client: Some(repo_client),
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
        remote_id: &str,
        rejected_token: Option<&str>,
    ) -> Result<AuthTokenGrant, ClientError> {
        let ws_id = WorkspaceId(namespace.to_string());
        let session_guard = self.remote_coordinator.session_guard();
        if session_guard.is_network_blocked() {
            return Err(ClientError::Rejected(format!(
                "streams token request blocked while offline or stopped for '{}'",
                ws_id.0
            )));
        }
        match self.e2ee_engine.workspace_security_mode(&ws_id) {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                let repo_client = self.repo_client.as_ref().and_then(Weak::upgrade);
                return self
                    .remote_coordinator
                    .fetch_encrypted_auth_token(
                        repo_client.as_deref(),
                        &ws_id,
                        remote_id,
                        &genesis_hash,
                        rejected_token,
                    )
                    .await;
            }
            WorkspaceSecurityMode::Unknown => {
                return Err(ClientError::Rejected(format!(
                    "workspace '{}' security mode is unverified; streams auth blocked",
                    ws_id.0
                )));
            }
            WorkspaceSecurityMode::Plaintext => {}
        }

        let streams_port = self.control_backend.streams_tokens();
        let before_server_id = self.server_id.read().clone();
        let before_host_connected = self.host_bridge.is_host_connected();
        let before_generation = session_guard.current_generation();
        if session_guard.is_network_blocked() {
            return Err(ClientError::Rejected(format!(
                "plaintext streams token request blocked while offline or stopped for '{}'",
                ws_id.0
            )));
        }
        session_guard
            .reject_if_fenced()
            .map_err(|err| ClientError::Rejected(err.to_string()))?;

        let (sync_token, expected_host_token, before_local_digest) = if before_host_connected {
            let host_token = self
                .host_bridge
                .current_auth_token(&before_server_id)
                .await
                .map_err(|err| ClientError::Rejected(format!("host auth token failed: {err}")))?;
            if session_guard.current_generation() != before_generation
                || session_guard.is_network_blocked()
                || self.server_id.read().clone() != before_server_id
                || !self.host_bridge.is_host_connected()
                || !matches!(
                    self.e2ee_engine.workspace_security_mode(&ws_id),
                    WorkspaceSecurityMode::Plaintext
                )
            {
                return Err(ClientError::Rejected(format!(
                    "session context changed during plaintext streams token request for '{}'",
                    ws_id.0
                )));
            }
            let Some(active_host_token) = host_token
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
            else {
                return Err(ClientError::Rejected(format!(
                    "no active host auth token for server '{}'",
                    before_server_id.as_str()
                )));
            };
            let token = streams_port
                .mint_streams_sync_token_with_bearer(&ws_id, &active_host_token)
                .await
                .map_err(|err| {
                    ClientError::Rejected(format!("streams sync token mint failed: {err}"))
                })?;
            (token, Some(active_host_token), None)
        } else {
            let before_digest = self
                .control_backend
                .auth_and_access()
                .local_auth_credential_digest();
            let token = streams_port
                .mint_streams_sync_token(&ws_id)
                .await
                .map_err(|err| {
                    ClientError::Rejected(format!("streams sync token mint failed: {err}"))
                })?;
            (token, None, before_digest)
        };

        if !matches!(
            self.e2ee_engine.workspace_security_mode(&ws_id),
            WorkspaceSecurityMode::Plaintext
        ) {
            return Err(ClientError::Rejected(format!(
                "workspace '{}' security mode changed during streams auth",
                ws_id.0
            )));
        }
        session_guard
            .reject_if_fenced()
            .map_err(|err| ClientError::Rejected(err.to_string()))?;
        if session_guard.current_generation() != before_generation
            || session_guard.is_network_blocked()
            || self.server_id.read().clone() != before_server_id
            || self.host_bridge.is_host_connected() != before_host_connected
        {
            return Err(ClientError::Rejected(format!(
                "host session lifecycle changed during plaintext streams token request for '{}'",
                ws_id.0
            )));
        }
        if let Some(expected_tok) = expected_host_token {
            let after_host_token = self
                .host_bridge
                .current_auth_token(&before_server_id)
                .await
                .map_err(|err| ClientError::Rejected(format!("host auth token failed: {err}")))?;
            if session_guard.current_generation() != before_generation
                || session_guard.is_network_blocked()
                || self.server_id.read().clone() != before_server_id
                || !self.host_bridge.is_host_connected()
                || after_host_token
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    != Some(expected_tok.as_str())
            {
                return Err(ClientError::Rejected(format!(
                    "host auth token changed or signed out during plaintext streams token request for '{}'",
                    ws_id.0
                )));
            }
        } else if self
            .control_backend
            .auth_and_access()
            .local_auth_credential_digest()
            != before_local_digest
        {
            return Err(ClientError::Rejected(format!(
                "local auth credential changed during standalone plaintext streams token request for '{}'",
                ws_id.0
            )));
        }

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
