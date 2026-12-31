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
    engine: Option<std::sync::Weak<dyn crate::e2ee::ClientE2eeEngine>>,
    server_id: RwLock<ServerId>,
    control_backend: RwLock<Arc<dyn LodyControlBackend>>,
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
            engine: None,
            server_id: RwLock::new(initial_server_id),
            control_backend: RwLock::new(control_backend),
            host_bridge,
            clock,
        }
    }

    pub(crate) fn with_security(mut self, engine: &Arc<dyn crate::e2ee::ClientE2eeEngine>) -> Self {
        self.engine = Some(Arc::downgrade(engine));
        self
    }

    /// Updates the active [`ServerId`] used when querying [`ClientHostBridge::current_auth_token`].
    pub fn set_server_id(&self, server_id: ServerId) {
        *self.server_id.write() = server_id;
    }

    /// Replaces the [`LodyControlBackend`] used to validate server IDs and mint Streams tokens.
    pub fn set_control_backend(&self, control_backend: Arc<dyn LodyControlBackend>) {
        *self.control_backend.write() = control_backend;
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
        let trimmed_namespace = namespace.trim();
        if trimmed_namespace.is_empty() {
            return Err(ClientError::Rejected(
                "workspace namespace must not be empty".to_string(),
            ));
        }

        let server_id = self.server_id.read().clone();
        let control_backend = Arc::clone(&self.control_backend.read());
        let backend_server_id = &control_backend.profile().server_id;
        if &server_id != backend_server_id {
            return Err(ClientError::Rejected(format!(
                "active server '{}' does not match control backend server '{}'",
                server_id.as_str(),
                backend_server_id.as_str()
            )));
        }

        let workspace_id = WorkspaceId(trimmed_namespace.to_string());
        // Allow one immediate re-mint if the first mint returns an already-expired sync token.
        for attempt in 0..2 {
            let host_token = self
                .host_bridge
                .current_auth_token(&server_id)
                .await
                .map_err(|err| ClientError::Rejected(format!("host auth token failed: {err}")))?;
            let active_host_token = Zeroizing::new(
                host_token
                    .map(|raw| raw.trim().to_string())
                    .filter(|token| !token.is_empty())
                    .ok_or_else(|| {
                        ClientError::Rejected(format!(
                            "no active host auth token for server '{}'",
                            server_id.as_str()
                        ))
                    })?,
            );

            let sync_token = match &self.engine {
                Some(weak) => {
                    let engine = weak
                        .upgrade()
                        .ok_or_else(|| ClientError::Rejected("security context closed".into()))?;
                    match engine.workspace_security_mode(&workspace_id) {
                        lody_ports::WorkspaceSecurityMode::Encrypted { genesis_hash } => Some(
                            engine
                                .content_grant(&workspace_id, &genesis_hash)
                                .await
                                .map_err(|_| {
                                    ClientError::Rejected("encrypted grant unavailable".into())
                                })?,
                        ),
                        lody_ports::WorkspaceSecurityMode::Plaintext => None,
                        lody_ports::WorkspaceSecurityMode::Unknown => {
                            return Err(ClientError::Rejected(
                                "unknown workspace security mode".into(),
                            ));
                        }
                    }
                }
                None => None,
            };
            let (sync_token, owner_prefix) = match sync_token {
                Some(grant) => (grant, "e2ee"),
                None => (
                    control_backend
                        .streams_tokens()
                        .mint_streams_sync_token_with_host_auth(&workspace_id, &active_host_token)
                        .await
                        .map_err(|err| {
                            ClientError::Rejected(format!("streams sync token mint failed: {err}"))
                        })?,
                    "ws",
                ),
            };
            control_backend
                .observe_streams_grant(&format!("{owner_prefix}:{}", workspace_id.0), &sync_token);

            let minted_token = Zeroizing::new(sync_token.token.trim().to_string());
            if minted_token.is_empty() {
                return Err(ClientError::Rejected(format!(
                    "streams sync token for workspace '{trimmed_namespace}' is empty"
                )));
            }
            if minted_token.as_str() == active_host_token.as_str() {
                return Err(ClientError::Rejected(format!(
                    "streams sync token for workspace '{trimmed_namespace}' must not reuse host auth token"
                )));
            }

            if rejected_token.is_some_and(|rejected| rejected == minted_token.as_str()) {
                return Err(ClientError::Rejected(format!(
                    "streams sync token for workspace '{trimmed_namespace}' was rejected"
                )));
            }

            let now_ms = self.clock.now_epoch_ms().as_u64();
            if sync_token.expires_at_epoch_ms <= now_ms {
                if attempt == 0 {
                    continue;
                }
                return Err(ClientError::Rejected(format!(
                    "streams sync token for workspace '{trimmed_namespace}' is already expired"
                )));
            }

            let remaining_ms = sync_token.expires_at_epoch_ms - now_ms;
            return Ok(AuthTokenGrant {
                token: minted_token,
                expires_in_ms: Some(remaining_ms),
            });
        }

        Err(ClientError::Rejected(format!(
            "streams sync token for workspace '{trimmed_namespace}' is already expired"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, ServerProfile, StreamsTokenPort,
        WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, MachineAccessCheck, MachineAccessDecision,
        MachineId, PortResult, StreamsSyncToken, UserId, VirtualClock,
    };
    use parking_lot::Mutex;
    use std::collections::VecDeque;

    struct StubHostBridge {
        tokens: Mutex<VecDeque<Option<String>>>,
        fallback: Mutex<Option<String>>,
    }

    impl StubHostBridge {
        fn fixed(token: Option<&str>) -> Self {
            Self {
                tokens: Mutex::new(VecDeque::new()),
                fallback: Mutex::new(token.map(str::to_string)),
            }
        }
    }

    #[async_trait]
    impl ClientHostBridge for StubHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            if let Some(next) = self.tokens.lock().pop_front() {
                return Ok(next);
            }
            Ok(self.fallback.lock().clone())
        }
    }

    struct StubAuthAccess;

    #[async_trait]
    impl AuthAndAccessPort for StubAuthAccess {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        async fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
        ) -> PortResult<()> {
            Ok(())
        }

        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u_auth_test".to_string())))
        }
    }

    struct StubStreamsTokens {
        responses: Mutex<VecDeque<StreamsSyncToken>>,
        seen_host_tokens: Mutex<Vec<String>>,
    }

    impl StubStreamsTokens {
        fn new(responses: Vec<StreamsSyncToken>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                seen_host_tokens: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl StreamsTokenPort for StubStreamsTokens {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Ok(self
                .responses
                .lock()
                .pop_front()
                .expect("unexpected extra mint call"))
        }

        async fn mint_streams_sync_token_with_host_auth(
            &self,
            workspace_id: &WorkspaceId,
            host_auth_token: &str,
        ) -> PortResult<StreamsSyncToken> {
            self.seen_host_tokens
                .lock()
                .push(host_auth_token.to_string());
            self.mint_streams_sync_token(workspace_id).await
        }
    }

    struct StubControlBackend {
        profile: ServerProfile,
        auth: StubAuthAccess,
        streams: StubStreamsTokens,
    }

    impl LodyControlBackend for StubControlBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }

        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            &self.auth
        }

        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            &self.streams
        }
    }

    fn test_profile() -> ServerProfile {
        ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-auth-test".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: Some("https://lody.ai".to_string()),
                auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
                streams_sync_url: Some("https://streams.invalid".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    #[tokio::test]
    async fn expired_sync_token_triggers_reissue_and_never_returns_none_expiry() {
        let now_ms = 1_760_000_000_000;
        let clock = Arc::new(VirtualClock::new(now_ms));

        // 1. Always-expired tokens (both < now and == now) are strictly rejected, never expires_in_ms: None.
        let expired_backend = Arc::new(StubControlBackend {
            profile: test_profile(),
            auth: StubAuthAccess,
            streams: StubStreamsTokens::new(vec![
                StreamsSyncToken {
                    token: "ws-expired-1".to_string(),
                    sync_url: "https://streams.invalid".to_string(),
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_at_epoch_ms: now_ms - 1,
                },
                StreamsSyncToken {
                    token: "ws-expired-2".to_string(),
                    sync_url: "https://streams.invalid".to_string(),
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_at_epoch_ms: now_ms,
                },
            ]),
        });
        let provider = LodyAuthTokenProvider::new(
            Arc::clone(&expired_backend) as Arc<dyn LodyControlBackend>,
            Arc::new(StubHostBridge::fixed(Some("host-tok-fresh"))),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        );
        let err = provider
            .fetch_token("ws_alpha", "origin", None)
            .await
            .expect_err("expired sync token must never succeed with expires_in_ms: None");
        assert!(matches!(err, ClientError::Rejected(_)));
        assert_eq!(
            expired_backend.streams.seen_host_tokens.lock().as_slice(),
            ["host-tok-fresh", "host-tok-fresh"]
        );

        // 2. First mint expired, second mint fresh -> self-heals with explicit positive expires_in_ms.
        let recovering_backend = Arc::new(StubControlBackend {
            profile: test_profile(),
            auth: StubAuthAccess,
            streams: StubStreamsTokens::new(vec![
                StreamsSyncToken {
                    token: "ws-stale".to_string(),
                    sync_url: "https://streams.invalid".to_string(),
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_at_epoch_ms: now_ms - 5_000,
                },
                StreamsSyncToken {
                    token: "ws-fresh".to_string(),
                    sync_url: "https://streams.invalid".to_string(),
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_at_epoch_ms: now_ms + 45_000,
                },
            ]),
        });
        let recovering = LodyAuthTokenProvider::new(
            Arc::clone(&recovering_backend) as Arc<dyn LodyControlBackend>,
            Arc::new(StubHostBridge::fixed(Some("host-tok-2"))),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        );
        let grant = recovering
            .fetch_token("ws_alpha", "origin", None)
            .await
            .expect("reissued token succeeds");
        assert_eq!(grant.token.as_str(), "ws-fresh");
        assert_eq!(grant.expires_in_ms, Some(45_000));
    }

    #[tokio::test]
    async fn enforces_host_token_separation_rejected_token_guard_and_server_binding() {
        let now_ms = 1_760_000_000_000;
        let clock = Arc::new(VirtualClock::new(now_ms));

        // 1. Generic host auth token echoed back as Streams Sync Token is strictly rejected.
        let echo_backend = Arc::new(StubControlBackend {
            profile: test_profile(),
            auth: StubAuthAccess,
            streams: StubStreamsTokens::new(vec![StreamsSyncToken {
                token: "host-secret-token".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_at_epoch_ms: now_ms + 60_000,
            }]),
        });
        let echo_provider = LodyAuthTokenProvider::new(
            echo_backend as Arc<dyn LodyControlBackend>,
            Arc::new(StubHostBridge::fixed(Some("host-secret-token"))),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        );
        assert!(matches!(
            echo_provider.fetch_token("ws_alpha", "origin", None).await,
            Err(ClientError::Rejected(_))
        ));

        // 2. Rejected token guard prevents returning the same rejected token again.
        let rejected_backend = Arc::new(StubControlBackend {
            profile: test_profile(),
            auth: StubAuthAccess,
            streams: StubStreamsTokens::new(vec![StreamsSyncToken {
                token: "ws-tok-rejected".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_at_epoch_ms: now_ms + 60_000,
            }]),
        });
        let rejected_provider = LodyAuthTokenProvider::new(
            rejected_backend as Arc<dyn LodyControlBackend>,
            Arc::new(StubHostBridge::fixed(Some("host-tok"))),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        );
        assert!(matches!(
            rejected_provider
                .fetch_token("ws_alpha", "origin", Some("ws-tok-rejected"))
                .await,
            Err(ClientError::Rejected(_))
        ));

        // 3. Blank host token and mismatched server ID are rejected before minting.
        let empty_host_backend = Arc::new(StubControlBackend {
            profile: test_profile(),
            auth: StubAuthAccess,
            streams: StubStreamsTokens::new(vec![]),
        });
        let empty_host_provider = LodyAuthTokenProvider::new(
            Arc::clone(&empty_host_backend) as Arc<dyn LodyControlBackend>,
            Arc::new(StubHostBridge::fixed(Some("   "))),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        );
        assert!(matches!(
            empty_host_provider
                .fetch_token("ws_alpha", "origin", None)
                .await,
            Err(ClientError::Rejected(_))
        ));

        let mismatch_provider = LodyAuthTokenProvider::new(
            empty_host_backend as Arc<dyn LodyControlBackend>,
            Arc::new(StubHostBridge::fixed(Some("host-tok"))),
            clock as Arc<dyn ClockPort>,
        );
        mismatch_provider.set_server_id(ServerId::from_origin("https://other.example").unwrap());
        assert!(matches!(
            mismatch_provider
                .fetch_token("ws_alpha", "origin", None)
                .await,
            Err(ClientError::Rejected(_))
        ));
    }
}
