use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
use crate::encrypted_remote::EncryptedRemoteCoordinator;
use crate::host_bridge::ClientHostBridge;
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerId};
use lody_ports::{ClockPort, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::{AuthTokenGrant, AuthTokenProvider, ClientError, RepoClient};
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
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
    host_token_digest: Mutex<Option<[u8; 32]>>,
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
        let remote_coordinator = Arc::new(EncryptedRemoteCoordinator::new(
            Arc::clone(&control_backend),
            Arc::clone(&e2ee_engine),
            Arc::clone(&clock),
        ));
        Self {
            server_id: RwLock::new(initial_server_id),
            control_backend,
            host_bridge,
            clock,
            e2ee_engine,
            remote_coordinator,
            repo_client: None,
            host_token_digest: Mutex::new(None),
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
            host_token_digest: Mutex::new(None),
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
        let server_id = self.server_id.read().clone();
        let host_token = self
            .host_bridge
            .current_auth_token(&server_id)
            .await
            .map_err(|err| ClientError::Rejected(format!("host auth token failed: {err}")))?;
        let Some(active_host_token) = host_token else {
            *self.host_token_digest.lock() = None;
            self.remote_coordinator.clear_all();
            return Err(ClientError::Rejected(format!(
                "no active host auth token for server '{}'",
                server_id.as_str()
            )));
        };
        let current_digest: [u8; 32] = Sha256::digest(active_host_token.as_bytes()).into();
        {
            let mut prev = self.host_token_digest.lock();
            if prev.is_some_and(|old| old != current_digest) {
                self.remote_coordinator.clear_all();
            }
            *prev = Some(current_digest);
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

        let sync_token = self
            .control_backend
            .streams_tokens()
            .mint_streams_sync_token(&ws_id)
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
