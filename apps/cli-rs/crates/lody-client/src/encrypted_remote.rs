use crate::auth::LodyAuthTokenProvider;
use crate::e2ee::{ClientE2eeEngine, SessionOpTicket};
use crate::error::map_client_err;
use crate::host_session::HostSessionGuard;
use lody_core::LodyControlBackend;
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    EncryptionPolicy, RemoteConfig, RepoError, RoomKind, RouteTail, StreamRouteRule,
    is_valid_bucket_id, is_valid_space_id,
};
use loro_repo_client::{AuthTokenGrant, ClientError, Namespace, NamespaceConfig, RepoClient};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

pub(crate) const DEFAULT_REMOTE_ID: &str = "origin";
pub(crate) const PLAINTEXT_BUCKET_ID: &str = "lody";
/// TS `e2ee-client` caps encrypted content token lifetime to 900s so device revocation bounds hold.
pub(crate) const MAX_ENCRYPTED_TOKEN_TTL_MS: u64 = 900_000;
const FILE_INDEX_TTL_SECONDS: u64 = 180 * 86_400;
const DOC_EXCLUDE_PREFIXES: [&str; 2] = ["session-comment-", "shortcut-working:"];
const FLOCK_EXCLUDE_PREFIXES: [&str; 2] = ["lody-migrations", "shortcut-local:"];
const ROOST_CAPABILITY_V04: &str = "roost_v04";
const ROOST_CAPABILITY_SYNC: &str = "roost_sync";

/// Maps a pinned [`WorkspaceSecurityMode`] to [`EncryptionPolicy`], failing closed on [`WorkspaceSecurityMode::Unknown`].
pub(crate) fn encryption_policy_for(mode: &WorkspaceSecurityMode) -> PortResult<EncryptionPolicy> {
    match mode {
        WorkspaceSecurityMode::Encrypted { .. } => Ok(EncryptionPolicy::Encrypted),
        WorkspaceSecurityMode::Plaintext => Ok(EncryptionPolicy::Plaintext),
        WorkspaceSecurityMode::Unknown => Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace security mode is unresolved; verify and pin workspace mode first",
        )),
    }
}

struct PendingEncryptedGrant {
    genesis_hash: String,
    credential_digest: [u8; 32],
    token: Zeroizing<String>,
    expires_at_epoch_ms: u64,
}

struct WorkspaceRemoteEntry {
    mode: WorkspaceSecurityMode,
    bucket_id: Option<String>,
    gateway_base_url: Option<String>,
    configured: bool,
    roost_route: Option<bool>,
    pending_grant: Option<PendingEncryptedGrant>,
}

/// Coordinates fail-closed Loro Streams remote configuration, bucket/gateway pinning,
/// and credential-bound token minting across `LodyClientRuntime`, `LodyAuthTokenProvider`,
/// and `LodyExternalDocBridge`.
pub(crate) struct EncryptedRemoteCoordinator {
    control_backend: Arc<dyn LodyControlBackend>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    clock: Arc<dyn ClockPort>,
    session_guard: Arc<HostSessionGuard>,
    read_only_offline: AtomicBool,
    cached_roost_support: Mutex<Option<bool>>,
    wildcard_auth_registered: AsyncMutex<bool>,
    auth_registered_namespaces: Mutex<BTreeSet<WorkspaceId>>,
    offline_paused_workspaces: Mutex<BTreeSet<WorkspaceId>>,
    last_configured_remotes: Mutex<BTreeMap<WorkspaceId, RemoteConfig>>,
    workspaces: Mutex<BTreeMap<WorkspaceId, WorkspaceRemoteEntry>>,
    per_ws_locks: Mutex<BTreeMap<WorkspaceId, Arc<AsyncMutex<()>>>>,
    per_ws_config_locks: Mutex<BTreeMap<WorkspaceId, Arc<AsyncMutex<()>>>>,
}

impl EncryptedRemoteCoordinator {
    pub(crate) fn new(
        control_backend: Arc<dyn LodyControlBackend>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        clock: Arc<dyn ClockPort>,
        session_guard: Arc<HostSessionGuard>,
    ) -> Self {
        Self {
            control_backend,
            e2ee_engine,
            clock,
            session_guard,
            read_only_offline: AtomicBool::new(false),
            cached_roost_support: Mutex::new(None),
            wildcard_auth_registered: AsyncMutex::new(false),
            auth_registered_namespaces: Mutex::new(BTreeSet::new()),
            offline_paused_workspaces: Mutex::new(BTreeSet::new()),
            last_configured_remotes: Mutex::new(BTreeMap::new()),
            workspaces: Mutex::new(BTreeMap::new()),
            per_ws_locks: Mutex::new(BTreeMap::new()),
            per_ws_config_locks: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn session_guard(&self) -> &Arc<HostSessionGuard> {
        &self.session_guard
    }

    pub(crate) fn set_read_only_offline(&self, read_only_offline: bool) {
        self.read_only_offline
            .store(read_only_offline, Ordering::Release);
        if !read_only_offline {
            self.offline_paused_workspaces.lock().clear();
        }
    }

    pub(crate) fn is_read_only_offline(&self) -> bool {
        self.read_only_offline.load(Ordering::Acquire)
    }

    fn is_offline_or_stopped(&self) -> bool {
        self.read_only_offline.load(Ordering::Acquire) || self.session_guard.is_network_blocked()
    }

    pub(crate) fn configured_workspace_ids(&self) -> Vec<WorkspaceId> {
        let mut ids: BTreeSet<WorkspaceId> = self.workspaces.lock().keys().cloned().collect();
        ids.extend(self.last_configured_remotes.lock().keys().cloned());
        ids.into_iter().collect()
    }

    pub(crate) fn clear_workspace(&self, workspace_id: &WorkspaceId) {
        self.workspaces.lock().remove(workspace_id);
        self.auth_registered_namespaces.lock().remove(workspace_id);
        self.offline_paused_workspaces.lock().remove(workspace_id);
    }

    fn clear_workspace_if_current(&self, workspace_id: &WorkspaceId, op_ticket: &SessionOpTicket) {
        if self.session_guard.is_ticket_current(op_ticket) {
            self.clear_workspace(workspace_id);
        }
    }

    pub(crate) fn clear_all(&self) {
        self.workspaces.lock().clear();
        self.auth_registered_namespaces.lock().clear();
        self.offline_paused_workspaces.lock().clear();
        // Keep per_ws_locks and per_ws_config_locks intact across resets so
        // in-flight old-generation calls and remote writes stay serialized per
        // workspace against restarted generations.
        *self.cached_roost_support.lock() = None;
    }

    fn record_last_remote(&self, workspace_id: &WorkspaceId, remote: &RemoteConfig) {
        let mut sanitized = remote.clone();
        sanitized.paused = false;
        sanitized.auth_token = None;
        self.last_configured_remotes
            .lock()
            .insert(workspace_id.clone(), sanitized);
    }

    /// Registers [`LodyAuthTokenProvider`] for wildcard namespaces and remotes so persisted
    /// `v2_remotes` rows on cold or offline startup cannot bypass the runtime network gate.
    pub(crate) async fn ensure_wildcard_auth_provider(
        &self,
        repo_client: &RepoClient,
        auth_provider: &Arc<LodyAuthTokenProvider>,
        ignore_closed: bool,
    ) -> PortResult<()> {
        let mut registered = self.wildcard_auth_registered.lock().await;
        if *registered {
            return Ok(());
        }
        let provider: Arc<dyn loro_repo_client::AuthTokenProvider> =
            Arc::clone(auth_provider) as Arc<dyn loro_repo_client::AuthTokenProvider>;
        match repo_client
            .namespace("*", NamespaceConfig::default())
            .register_auth_provider(vec!["*".to_string()], 10, provider)
            .await
        {
            Ok(()) => {
                *registered = true;
                Ok(())
            }
            Err(ClientError::Closed) if ignore_closed => Ok(()),
            Err(err) => Err(map_client_err(err)),
        }
    }

    async fn pause_single_remote(
        ns: &Namespace,
        remote: &RemoteConfig,
        ignore_closed: bool,
    ) -> PortResult<()> {
        let mut paused = remote.clone();
        paused.paused = true;
        paused.auth_token = None;
        match ns.configure_remote(paused).await {
            Ok(()) => Ok(()),
            Err(ClientError::Closed) if ignore_closed => Ok(()),
            Err(err) => Err(map_client_err(err)),
        }
    }

    async fn pause_saved_remote(
        &self,
        repo_client: &RepoClient,
        workspace_id: &WorkspaceId,
        ignore_closed: bool,
    ) -> PortResult<()> {
        let saved = self
            .last_configured_remotes
            .lock()
            .get(workspace_id)
            .cloned();
        if let Some(remote) = saved {
            let ns = repo_client.namespace(&workspace_id.0, NamespaceConfig::default());
            Self::pause_single_remote(&ns, &remote, ignore_closed).await?;
        }
        Ok(())
    }

    /// Pauses known configured remotes with identical stream routes and clears cached bearer
    /// tokens (`paused: true`, `auth_token: None`), keeping outbox queues, checkpoints, and Roost
    /// state intact for subsequent online resume.
    pub(crate) async fn pause_remotes(
        &self,
        repo_client: &RepoClient,
        workspace_ids: &[WorkspaceId],
        ignore_closed: bool,
    ) -> PortResult<()> {
        let mut unique: BTreeSet<WorkspaceId> = workspace_ids.iter().cloned().collect();
        unique.extend(self.last_configured_remotes.lock().keys().cloned());
        for workspace_id in unique {
            let cfg_lock = self.workspace_config_lock(&workspace_id);
            let _cfg_guard = cfg_lock.lock().await;
            self.pause_saved_remote(repo_client, &workspace_id, ignore_closed)
                .await?;
            self.workspaces.lock().remove(&workspace_id);
            self.auth_registered_namespaces.lock().remove(&workspace_id);
            if self.is_read_only_offline() {
                self.offline_paused_workspaces.lock().insert(workspace_id);
            }
        }
        Ok(())
    }

    async fn ensure_offline_remote_paused(
        &self,
        repo_client: &RepoClient,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        if self.offline_paused_workspaces.lock().contains(workspace_id) {
            return Ok(());
        }
        let cfg_lock = self.workspace_config_lock(workspace_id);
        let _cfg_guard = cfg_lock.lock().await;
        if !self.is_offline_or_stopped()
            || self.offline_paused_workspaces.lock().contains(workspace_id)
        {
            return Ok(());
        }
        self.pause_saved_remote(repo_client, workspace_id, false)
            .await?;
        self.workspaces.lock().remove(workspace_id);
        self.auth_registered_namespaces.lock().remove(workspace_id);
        if self.is_read_only_offline() {
            self.offline_paused_workspaces
                .lock()
                .insert(workspace_id.clone());
        }
        Ok(())
    }

    async fn finish_remote_op(
        &self,
        workspace_id: &WorkspaceId,
        op_ticket: &SessionOpTicket,
        require_online_token: bool,
    ) -> Result<(), ClientError> {
        if let Err(fence_err) = self
            .session_guard
            .finish_op(op_ticket, require_online_token)
            .await
        {
            if self.session_guard.is_ticket_current(op_ticket) {
                self.clear_workspace(workspace_id);
            }
            return Err(ClientError::Rejected(fence_err.to_string()));
        }
        Ok(())
    }

    async fn resolve_roost_support(&self, repo_client: &RepoClient) -> PortResult<bool> {
        if let Some(cached) = *self.cached_roost_support.lock() {
            return Ok(cached);
        }
        let supported = match repo_client.engine_info().await {
            Ok(identity) => {
                identity
                    .capabilities
                    .iter()
                    .any(|cap| cap == ROOST_CAPABILITY_V04)
                    && identity
                        .capabilities
                        .iter()
                        .any(|cap| cap == ROOST_CAPABILITY_SYNC)
            }
            Err(ClientError::Rpc(RepoError::Unsupported(_) | RepoError::Protocol(_))) => false,
            Err(err) => return Err(map_client_err(err)),
        };
        *self.cached_roost_support.lock() = Some(supported);
        Ok(supported)
    }

    pub(crate) fn namespace_config_for(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<NamespaceConfig> {
        let encryption = encryption_policy_for(mode)?;
        let writer = if matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
            self.e2ee_engine.writer_id_for_workspace(workspace_id)
        } else {
            None
        };
        let remote_id = self.remote_id_for(self.is_offline_or_stopped(), mode);
        Ok(NamespaceConfig {
            encryption,
            writer,
            remote_id,
            ..NamespaceConfig::default()
        })
    }

    /// Opens a [`Namespace`], registers [`LodyAuthTokenProvider`] when online, and configures the
    /// encrypted or plaintext `RemoteConfig` on `origin` before callers sync or subscribe.
    pub(crate) async fn open_configured_namespace(
        &self,
        repo_client: &RepoClient,
        auth_provider: &Arc<LodyAuthTokenProvider>,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
        strict_network: bool,
    ) -> PortResult<Namespace> {
        let offline = self.is_offline_or_stopped();
        let initial_config = self.namespace_config_for(workspace_id, mode)?;
        let writer = initial_config.writer.clone();
        let ns = repo_client.namespace(&workspace_id.0, initial_config);

        if offline {
            if matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
                self.session_guard
                    .ensure_encrypted_session_consistent(false, false)
                    .await?;
            }
            self.ensure_offline_remote_paused(repo_client, workspace_id)
                .await?;
            return Ok(ns);
        }

        let needs_auth_provider = self.remote_id_for(false, mode).is_some()
            && !self
                .auth_registered_namespaces
                .lock()
                .contains(workspace_id);

        match self
            .ensure_configured(repo_client, &ns, workspace_id, mode, strict_network)
            .await?
        {
            Some(_) => {
                if needs_auth_provider {
                    let provider: Arc<dyn loro_repo_client::AuthTokenProvider> =
                        Arc::clone(auth_provider) as Arc<dyn loro_repo_client::AuthTokenProvider>;
                    ns.register_auth_provider(vec!["*".to_string()], 10, provider)
                        .await
                        .map_err(map_client_err)?;
                    self.auth_registered_namespaces
                        .lock()
                        .insert(workspace_id.clone());
                }
                Ok(ns)
            }
            None => Ok(repo_client.namespace(
                &workspace_id.0,
                NamespaceConfig {
                    encryption: encryption_policy_for(mode)?,
                    writer,
                    remote_id: None,
                    ..NamespaceConfig::default()
                },
            )),
        }
    }

    pub(crate) fn remote_id_for(
        &self,
        read_only_offline: bool,
        mode: &WorkspaceSecurityMode,
    ) -> Option<String> {
        if read_only_offline {
            return None;
        }
        match mode {
            WorkspaceSecurityMode::Encrypted { .. } => self
                .control_backend
                .e2ee_control()
                .map(|_| DEFAULT_REMOTE_ID.to_string()),
            WorkspaceSecurityMode::Plaintext => self
                .control_backend
                .profile()
                .streams_sync_url()
                .map(|_| DEFAULT_REMOTE_ID.to_string()),
            WorkspaceSecurityMode::Unknown => None,
        }
    }

    fn workspace_lock(&self, workspace_id: &WorkspaceId) -> Arc<AsyncMutex<()>> {
        let mut locks = self.per_ws_locks.lock();
        Arc::clone(
            locks
                .entry(workspace_id.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    fn workspace_config_lock(&self, workspace_id: &WorkspaceId) -> Arc<AsyncMutex<()>> {
        let mut locks = self.per_ws_config_locks.lock();
        Arc::clone(
            locks
                .entry(workspace_id.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    /// Configures `origin` remote for `ns` according to verified `mode`.
    ///
    /// For encrypted workspaces, verifies live E2EE admission + installed keyring, mints an
    /// isolated-bucket content grant via `E2eeControlPort`, validates the gateway URL and
    /// `bucketId` (`!= "lody"`), and configures `RemoteConfig` with `lody-e2ee:{genesis}` AAD
    /// and canonical `UserSpace` routes.
    ///
    /// When `strict_network` is `false` and the local E2EE gate succeeds, transient control-plane
    /// network unavailability (`Timeout` / `Unavailable` / retryable) degrades cleanly to local
    /// `remote_id = None` without relaxing security or falling back to plaintext.
    pub(crate) async fn ensure_configured(
        &self,
        repo_client: &RepoClient,
        ns: &Namespace,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
        strict_network: bool,
    ) -> PortResult<Option<String>> {
        let ws_lock = self.workspace_lock(workspace_id);
        let _guard = ws_lock.lock().await;

        match mode {
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; remote configuration blocked",
                    workspace_id.0
                ),
            )),
            WorkspaceSecurityMode::Plaintext => {
                let Some(sync_url) = self.control_backend.profile().streams_sync_url() else {
                    return Ok(None);
                };
                let op_gen = self.session_guard.current_generation();
                let include_roost = self.resolve_roost_support(repo_client).await?;
                let cfg_lock = self.workspace_config_lock(workspace_id);
                let _cfg_guard = cfg_lock.lock().await;
                if self.session_guard.current_generation() != op_gen {
                    return Ok(None);
                }
                if self.is_offline_or_stopped() {
                    drop(
                        self.pause_saved_remote(repo_client, workspace_id, true)
                            .await,
                    );
                    self.workspaces.lock().remove(workspace_id);
                    return Ok(None);
                }
                if let Some(entry) = self.workspaces.lock().get(workspace_id)
                    && entry.configured
                {
                    if entry.mode == WorkspaceSecurityMode::Plaintext
                        && entry.roost_route == Some(include_roost)
                    {
                        return Ok(Some(DEFAULT_REMOTE_ID.to_string()));
                    }
                    if entry.mode != WorkspaceSecurityMode::Plaintext {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            format!(
                                "workspace '{}' cannot transition from encrypted remote to plaintext",
                                workspace_id.0
                            ),
                        ));
                    }
                }
                let remote = build_plaintext_remote_config(workspace_id, sync_url, include_roost)?;
                self.record_last_remote(workspace_id, &remote);
                ns.configure_remote(remote.clone())
                    .await
                    .map_err(map_client_err)?;
                if self.session_guard.current_generation() != op_gen {
                    return Ok(None);
                }
                if self.is_offline_or_stopped() {
                    drop(Self::pause_single_remote(ns, &remote, true).await);
                    self.workspaces.lock().remove(workspace_id);
                    return Ok(None);
                }
                self.workspaces.lock().insert(
                    workspace_id.clone(),
                    WorkspaceRemoteEntry {
                        mode: WorkspaceSecurityMode::Plaintext,
                        bucket_id: Some(PLAINTEXT_BUCKET_ID.to_string()),
                        gateway_base_url: Some(sync_url.to_string()),
                        configured: true,
                        roost_route: Some(include_roost),
                        pending_grant: None,
                    },
                );
                Ok(Some(DEFAULT_REMOTE_ID.to_string()))
            }
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                self.ensure_encrypted_configured(
                    repo_client,
                    ns,
                    workspace_id,
                    genesis_hash,
                    strict_network,
                )
                .await
            }
        }
    }

    async fn ensure_encrypted_configured(
        &self,
        repo_client: &RepoClient,
        ns: &Namespace,
        workspace_id: &WorkspaceId,
        genesis_hash: &str,
        strict_network: bool,
    ) -> PortResult<Option<String>> {
        let op_ticket = self
            .session_guard
            .begin_op(strict_network, strict_network)
            .await?;

        let auth = match self
            .e2ee_engine
            .authorize_encrypted_content(workspace_id, genesis_hash)
            .await
        {
            Ok(auth) => auth,
            Err(err) => {
                self.clear_workspace_if_current(workspace_id, &op_ticket);
                return Err(err);
            }
        };

        let include_roost = self.resolve_roost_support(repo_client).await?;
        let existing_pin = {
            let guard = self.workspaces.lock();
            if let Some(entry) = guard.get(workspace_id) {
                if !matches!(
                    &entry.mode,
                    WorkspaceSecurityMode::Encrypted { genesis_hash: pinned } if pinned == genesis_hash
                ) {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!(
                            "workspace '{}' security mode diverged from pinned remote state",
                            workspace_id.0
                        ),
                    ));
                }
                if entry.configured
                    && entry.roost_route == Some(include_roost)
                    && !self.is_offline_or_stopped()
                {
                    return Ok(Some(DEFAULT_REMOTE_ID.to_string()));
                }
                entry.bucket_id.clone()
            } else {
                None
            }
        };

        if self.is_offline_or_stopped() {
            if self.session_guard.is_ticket_current(&op_ticket) {
                let cfg_lock = self.workspace_config_lock(workspace_id);
                let _cfg_guard = cfg_lock.lock().await;
                if self.session_guard.is_ticket_current(&op_ticket) {
                    drop(
                        self.pause_saved_remote(repo_client, workspace_id, true)
                            .await,
                    );
                    self.workspaces.lock().remove(workspace_id);
                }
            }
            if strict_network {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "encrypted remote configuration blocked while offline or stopped",
                ));
            }
            return Ok(None);
        }
        let Some(e2ee_port) = self.control_backend.e2ee_control() else {
            return Err(PortError::capability_unavailable("e2ee_control"));
        };
        let mint_res = e2ee_port
            .mint_encrypted_content_grant(workspace_id, auth.credential.as_str(), None)
            .await;
        if let Err(fence_err) = self
            .session_guard
            .finish_op(&op_ticket, strict_network)
            .await
        {
            if self.session_guard.is_ticket_current(&op_ticket) {
                self.clear_workspace(workspace_id);
            }
            return Err(fence_err);
        }
        let grant = match mint_res {
            Ok(grant) => grant,
            Err(err) => {
                if !strict_network && is_transient_network_error(&err) {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        error_kind = ?err.kind,
                        "encrypted remote token mint transiently unavailable; staying local-only"
                    );
                    return Ok(None);
                }
                if matches!(
                    err.kind,
                    PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                ) {
                    self.clear_workspace_if_current(workspace_id, &op_ticket);
                }
                return Err(err);
            }
        };

        let validated = validate_encrypted_grant(
            workspace_id,
            genesis_hash,
            &grant,
            existing_pin.as_deref(),
            self.clock.now_epoch_ms().as_u64(),
            None,
        )?;
        let remote = build_encrypted_remote_config(
            workspace_id,
            genesis_hash,
            &validated.gateway_base_url,
            &validated.bucket_id,
            include_roost,
        )?;
        let cfg_lock = self.workspace_config_lock(workspace_id);
        {
            let _cfg_guard = cfg_lock.lock().await;
            if !self.session_guard.is_ticket_current(&op_ticket) {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "encrypted remote host session changed during grant validation",
                ));
            }
            if self.is_offline_or_stopped() {
                return Ok(None);
            }
            self.record_last_remote(workspace_id, &remote);
            ns.configure_remote(remote.clone())
                .await
                .map_err(map_client_err)?;
        }
        if let Err(fence_err) = self
            .session_guard
            .finish_op(&op_ticket, strict_network)
            .await
        {
            if self.session_guard.is_ticket_current(&op_ticket) {
                let _cfg_guard = cfg_lock.lock().await;
                if self.session_guard.is_ticket_current(&op_ticket) {
                    drop(Self::pause_single_remote(ns, &remote, true).await);
                    self.clear_workspace(workspace_id);
                }
            }
            return Err(fence_err);
        }
        let _cfg_guard = cfg_lock.lock().await;
        if self.is_offline_or_stopped() {
            if self.session_guard.is_ticket_current(&op_ticket) {
                drop(Self::pause_single_remote(ns, &remote, true).await);
                self.clear_workspace(workspace_id);
            }
            return Ok(None);
        }
        if !self.session_guard.is_ticket_current(&op_ticket) {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "encrypted remote host session changed before caching configured workspace",
            ));
        }

        self.workspaces.lock().insert(
            workspace_id.clone(),
            WorkspaceRemoteEntry {
                mode: WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis_hash.to_string(),
                },
                bucket_id: Some(validated.bucket_id),
                gateway_base_url: Some(validated.gateway_base_url),
                configured: true,
                roost_route: Some(include_roost),
                pending_grant: Some(PendingEncryptedGrant {
                    genesis_hash: genesis_hash.to_string(),
                    credential_digest: Sha256::digest(auth.credential.as_bytes()).into(),
                    token: Zeroizing::new(grant.token),
                    expires_at_epoch_ms: grant.expires_at_epoch_ms,
                }),
            },
        );
        Ok(Some(DEFAULT_REMOTE_ID.to_string()))
    }

    /// Resolves an `AuthTokenGrant` for `LodyAuthTokenProvider::fetch_token`.
    ///
    /// For encrypted workspaces, re-checks live E2EE admission + device credential, validates
    /// isolated `bucketId` and gateway URL consistency, forwards `rejected_token`, and
    /// propagates gateway URL updates to `repo_client` if migrated across token refresh.
    pub(crate) async fn fetch_encrypted_auth_token(
        &self,
        repo_client: Option<&RepoClient>,
        workspace_id: &WorkspaceId,
        remote_id: &str,
        genesis_hash: &str,
        rejected_token: Option<&str>,
    ) -> Result<AuthTokenGrant, ClientError> {
        if self.is_offline_or_stopped() {
            return Err(ClientError::Rejected(format!(
                "encrypted workspace '{}' streams auth blocked while offline or stopped",
                workspace_id.0
            )));
        }
        let op_ticket = self
            .session_guard
            .begin_op(true, true)
            .await
            .map_err(|err| {
                ClientError::Rejected(format!(
                    "encrypted workspace '{}' host session rejected: {err}",
                    workspace_id.0
                ))
            })?;

        let ws_lock = self.workspace_lock(workspace_id);
        let _guard = ws_lock.lock().await;
        if !self.session_guard.is_ticket_current(&op_ticket) || self.is_offline_or_stopped() {
            return Err(ClientError::Rejected(format!(
                "encrypted workspace '{}' streams auth blocked after session change or offline switch",
                workspace_id.0
            )));
        }

        let auth = match self
            .e2ee_engine
            .authorize_encrypted_content(workspace_id, genesis_hash)
            .await
        {
            Ok(auth) => auth,
            Err(err) => {
                self.clear_workspace_if_current(workspace_id, &op_ticket);
                return Err(ClientError::Rejected(format!(
                    "encrypted workspace '{}' authorization denied: {err}",
                    workspace_id.0
                )));
            }
        };

        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (pinned_bucket, prev_gateway, pending) = {
            let mut guard = self.workspaces.lock();
            if let Some(entry) = guard.get_mut(workspace_id) {
                if !matches!(
                    &entry.mode,
                    WorkspaceSecurityMode::Encrypted { genesis_hash: pinned } if pinned == genesis_hash
                ) {
                    return Err(ClientError::Rejected(format!(
                        "workspace '{}' remote mode mismatch",
                        workspace_id.0
                    )));
                }
                let taken = if rejected_token.is_none() {
                    entry.pending_grant.take()
                } else {
                    drop(entry.pending_grant.take());
                    None
                };
                (
                    entry.bucket_id.clone(),
                    entry.gateway_base_url.clone(),
                    taken,
                )
            } else {
                (None, None, None)
            }
        };

        let current_cred_digest: [u8; 32] = Sha256::digest(auth.credential.as_bytes()).into();
        if let Some(cached) = pending
            && cached.genesis_hash == genesis_hash
            && cached.credential_digest == current_cred_digest
            && cached.expires_at_epoch_ms > now_ms
        {
            self.finish_remote_op(workspace_id, &op_ticket, true)
                .await?;
            return Ok(AuthTokenGrant {
                token: cached.token,
                expires_in_ms: Some(cached.expires_at_epoch_ms - now_ms),
            });
        }

        if !self.session_guard.is_ticket_current(&op_ticket) || self.is_offline_or_stopped() {
            return Err(ClientError::Rejected(format!(
                "encrypted workspace '{}' streams auth blocked while offline or stopped",
                workspace_id.0
            )));
        }
        let Some(e2ee_port) = self.control_backend.e2ee_control() else {
            return Err(ClientError::Rejected(
                "e2ee_control capability unavailable for encrypted streams auth".to_string(),
            ));
        };
        let mint_res = e2ee_port
            .mint_encrypted_content_grant(workspace_id, auth.credential.as_str(), rejected_token)
            .await;
        self.finish_remote_op(workspace_id, &op_ticket, true)
            .await?;
        let grant = mint_res.map_err(|err| {
            if matches!(
                err.kind,
                PortErrorKind::Forbidden | PortErrorKind::Unauthorized
            ) && self.session_guard.is_ticket_current(&op_ticket)
            {
                self.clear_workspace(workspace_id);
            }
            ClientError::Rejected(format!(
                "encrypted content token mint failed for '{}': {err}",
                workspace_id.0
            ))
        })?;

        let validated = validate_encrypted_grant(
            workspace_id,
            genesis_hash,
            &grant,
            pinned_bucket.as_deref(),
            now_ms,
            rejected_token,
        )
        .map_err(|err| {
            self.clear_workspace_if_current(workspace_id, &op_ticket);
            ClientError::Rejected(err.to_string())
        })?;

        let gateway_changed = prev_gateway.as_deref() != Some(validated.gateway_base_url.as_str());
        let include_roost = if let Some(client) = repo_client {
            Some(
                self.resolve_roost_support(client)
                    .await
                    .map_err(|err| ClientError::Rejected(err.to_string()))?,
            )
        } else {
            self.workspaces
                .lock()
                .get(workspace_id)
                .and_then(|entry| entry.roost_route)
        };
        let cfg_lock = self.workspace_config_lock(workspace_id);
        if gateway_changed && let Some(client) = repo_client {
            let remote = build_encrypted_remote_config_with_id(
                workspace_id,
                remote_id,
                genesis_hash,
                &validated.gateway_base_url,
                &validated.bucket_id,
                include_roost.unwrap_or(false),
            )
            .map_err(|err| ClientError::Rejected(err.to_string()))?;
            let ns = client.namespace(
                &workspace_id.0,
                NamespaceConfig {
                    encryption: EncryptionPolicy::Encrypted,
                    writer: None,
                    remote_id: Some(remote_id.to_string()),
                    ..NamespaceConfig::default()
                },
            );
            let _cfg_guard = cfg_lock.lock().await;
            if !self.session_guard.is_ticket_current(&op_ticket) {
                return Err(ClientError::Rejected(format!(
                    "workspace '{}' host session changed before updating encrypted remote gateway",
                    workspace_id.0
                )));
            }
            if self.is_offline_or_stopped() {
                drop(self.pause_saved_remote(client, workspace_id, true).await);
                self.clear_workspace(workspace_id);
                return Err(ClientError::Rejected(format!(
                    "workspace '{}' switched to read_only_offline during encrypted remote auth",
                    workspace_id.0
                )));
            }
            self.record_last_remote(workspace_id, &remote);
            ns.configure_remote(remote).await?;
        }
        if let Err(fence_err) = self.session_guard.finish_op(&op_ticket, true).await {
            if self.session_guard.is_ticket_current(&op_ticket) {
                let _cfg_guard = cfg_lock.lock().await;
                if self.session_guard.is_ticket_current(&op_ticket) {
                    if let Some(client) = repo_client {
                        drop(self.pause_saved_remote(client, workspace_id, true).await);
                    }
                    self.clear_workspace(workspace_id);
                }
            }
            return Err(ClientError::Rejected(fence_err.to_string()));
        }
        let _cfg_guard = cfg_lock.lock().await;
        if self.is_offline_or_stopped() {
            if self.session_guard.is_ticket_current(&op_ticket) {
                if let Some(client) = repo_client {
                    drop(self.pause_saved_remote(client, workspace_id, true).await);
                }
                self.clear_workspace(workspace_id);
            }
            return Err(ClientError::Rejected(format!(
                "workspace '{}' went offline or stopped during encrypted streams auth",
                workspace_id.0
            )));
        }
        if !self.session_guard.is_ticket_current(&op_ticket) {
            return Err(ClientError::Rejected(format!(
                "workspace '{}' host session changed before caching encrypted grant",
                workspace_id.0
            )));
        }

        {
            let mut guard = self.workspaces.lock();
            let entry = guard
                .entry(workspace_id.clone())
                .or_insert_with(|| WorkspaceRemoteEntry {
                    mode: WorkspaceSecurityMode::Encrypted {
                        genesis_hash: genesis_hash.to_string(),
                    },
                    bucket_id: Some(validated.bucket_id.clone()),
                    gateway_base_url: Some(validated.gateway_base_url.clone()),
                    configured: repo_client.is_some(),
                    roost_route: include_roost,
                    pending_grant: None,
                });
            entry.bucket_id = Some(validated.bucket_id);
            entry.gateway_base_url = Some(validated.gateway_base_url);
            entry.roost_route = include_roost;
        }

        let expires_in_ms = grant.expires_at_epoch_ms.checked_sub(now_ms);
        Ok(AuthTokenGrant {
            token: Zeroizing::new(grant.token),
            expires_in_ms,
        })
    }
}

struct ValidatedEncryptedGrant {
    gateway_base_url: String,
    bucket_id: String,
}

fn validate_encrypted_grant(
    workspace_id: &WorkspaceId,
    genesis_hash: &str,
    grant: &lody_core::EncryptedContentTokenGrant,
    pinned_bucket: Option<&str>,
    now_ms: u64,
    rejected_token: Option<&str>,
) -> PortResult<ValidatedEncryptedGrant> {
    let trimmed_tok = grant.token.trim();
    if trimmed_tok.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "e2ee_content_configuration: empty encrypted token for '{}'",
                workspace_id.0
            ),
        ));
    }
    if rejected_token.is_some_and(|rejected| rejected == grant.token) {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            format!(
                "encrypted content token for '{}' was rejected by gateway",
                workspace_id.0
            ),
        ));
    }
    if grant.expires_at_epoch_ms == 0 || grant.expires_at_epoch_ms <= now_ms {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "e2ee_content_configuration: missing or expired encrypted content token for '{}'",
                workspace_id.0
            ),
        ));
    }
    if grant.expires_at_epoch_ms - now_ms > MAX_ENCRYPTED_TOKEN_TTL_MS {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "e2ee_content_configuration: encrypted content token TTL exceeds 900s for '{}'",
                workspace_id.0
            ),
        ));
    }
    drop(validate_encrypted_aad_domain(genesis_hash)?);
    let gateway_base_url = validate_gateway_base_url(&grant.gateway_base_url)?;
    let bucket_id = validate_encrypted_bucket_id(grant.bucket_id.as_deref())?;
    if let Some(prev) = pinned_bucket
        && prev != bucket_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "e2ee_content_configuration: bucketId changed mid-session for '{}'",
                workspace_id.0
            ),
        ));
    }
    Ok(ValidatedEncryptedGrant {
        gateway_base_url,
        bucket_id,
    })
}

fn is_transient_network_error(err: &PortError) -> bool {
    err.disposition.is_retryable()
        || matches!(
            err.kind,
            PortErrorKind::Timeout | PortErrorKind::Unavailable
        )
}

/// Formats and validates the stable LSCE context AAD domain (`lody-e2ee:{genesis_hash}`).
pub(crate) fn validate_encrypted_aad_domain(genesis_hash: &str) -> PortResult<String> {
    let valid = genesis_hash.len() == 64
        && genesis_hash
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'));
    if !valid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_invalid_genesis: genesis_hash must be 64 lowercase hex characters",
        ));
    }
    Ok(format!("lody-e2ee:{genesis_hash}"))
}

/// Validates that an encrypted content bucket is present, syntactically valid, and distinct
/// from the plaintext default `"lody"` bucket.
pub(crate) fn validate_encrypted_bucket_id(bucket_id: Option<&str>) -> PortResult<String> {
    let trimmed = bucket_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_content_configuration: encrypted content token missing isolated bucketId",
            )
        })?;
    if trimmed == PLAINTEXT_BUCKET_ID {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration: encrypted workspace must not use plaintext 'lody' bucket",
        ));
    }
    if !is_valid_bucket_id(trimmed) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration: invalid encrypted bucketId",
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a content-gateway base URL (`https://` or loopback `http://127.0.0.1` / `localhost`
/// / `[::1]` only), stripping trailing slashes and rejecting userinfo/query/fragment injection.
pub(crate) fn validate_gateway_base_url(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains(['?', '#', '\0'])
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration: invalid gateway URL",
        ));
    }
    let (is_https, rest) = if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("https://") {
        (true, &trimmed[8..])
    } else if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("http://") {
        (false, &trimmed[7..])
    } else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration: gateway URL must use https:// or loopback http://",
        ));
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration: gateway URL authority is invalid",
        ));
    }
    if !is_https && !is_loopback_authority(authority) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration: non-loopback http:// gateway URL rejected",
        ));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

fn is_loopback_authority(authority: &str) -> bool {
    if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((host, tail)) = after_bracket.split_once(']') else {
            return false;
        };
        let valid_port = tail.is_empty()
            || tail
                .strip_prefix(':')
                .is_some_and(|p| p.parse::<u16>().is_ok());
        return valid_port && host == "::1";
    }
    let host = match authority.split_once(':') {
        Some((h, port)) => {
            if port.parse::<u16>().is_err() {
                return false;
            }
            h
        }
        None => authority,
    };
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1"
}

/// Builds the canonical Lody workspace Durable Streams route table matching TS
/// `@lody/shared/node/native-encrypted-workspace.ts` (`createLodyWorkspaceRoutes` +
/// local-only exclusions + `withNativeRoostRoute`).
pub(crate) fn lody_workspace_routes(
    workspace_id: &WorkspaceId,
    include_roost: bool,
) -> Vec<StreamRouteRule> {
    let ws = &workspace_id.0;
    let mut routes = Vec::with_capacity(19);
    routes.push(StreamRouteRule {
        kind: RoomKind::Meta,
        match_exact: None,
        strip_prefix: None,
        stream_id: format!("{ws}:meta"),
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    });
    for prefix in DOC_EXCLUDE_PREFIXES {
        routes.push(StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: Some(prefix.to_string()),
            stream_id: String::new(),
            ttl_seconds: None,
            bucket: None,
            skip: true,
            tail: None,
            reject_rest_contains: None,
        });
    }
    routes.extend([
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: Some("session-".to_string()),
            stream_id: format!("{ws}:s:{{rest}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: Some("schedule-".to_string()),
            stream_id: format!("{ws}:schedule:{{rest}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: Some("preview-comment-".to_string()),
            stream_id: format!("{ws}:pc:{{rest}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: Some("today-".to_string()),
            stream_id: format!("{ws}:td:{{head}}:{{tail}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: Some(RouteTail {
                len: 10,
                sep: "-".to_string(),
            }),
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: None,
            stream_id: "{id}".to_string(),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
    ]);
    for prefix in FLOCK_EXCLUDE_PREFIXES {
        routes.push(StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: Some(prefix.to_string()),
            stream_id: String::new(),
            ttl_seconds: None,
            bucket: None,
            skip: true,
            tail: None,
            reject_rest_contains: None,
        });
    }
    routes.extend([
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: Some(format!("{ws}:fi:")),
            stream_id: format!("{ws}:fi:{{rest}}"),
            ttl_seconds: Some(FILE_INDEX_TTL_SECONDS),
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: Some(format!("{ws}:fis:")),
            stream_id: format!("{ws}:fis:{{rest}}"),
            ttl_seconds: Some(FILE_INDEX_TTL_SECONDS),
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: Some("scheduleRegistry".to_string()),
            strip_prefix: None,
            stream_id: format!("{ws}:sr"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: Some("workspace".to_string()),
            strip_prefix: None,
            stream_id: format!("{ws}:wf:workspace"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: Some("mf:".to_string()),
            stream_id: format!("{ws}:mf:{{rest}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: Some("fi:".to_string()),
            stream_id: format!("{ws}:fi:{{rest}}"),
            ttl_seconds: Some(FILE_INDEX_TTL_SECONDS),
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: Some("fis:".to_string()),
            stream_id: format!("{ws}:fis:{{rest}}"),
            ttl_seconds: Some(FILE_INDEX_TTL_SECONDS),
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: None,
            stream_id: "{id}".to_string(),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
    ]);
    if include_roost {
        routes.push(StreamRouteRule {
            kind: RoomKind::RoostStream,
            match_exact: None,
            strip_prefix: Some(format!("{ws}:sh:")),
            stream_id: format!("{ws}:sh:{{rest}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: Some(":".to_string()),
        });
    }
    routes
}

pub(crate) fn build_plaintext_remote_config(
    workspace_id: &WorkspaceId,
    sync_url: &str,
    include_roost: bool,
) -> PortResult<RemoteConfig> {
    if !is_valid_space_id(&workspace_id.0) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "invalid workspace id for streams routing: '{}'",
                workspace_id.0
            ),
        ));
    }
    Ok(RemoteConfig {
        remote_id: DEFAULT_REMOTE_ID.to_string(),
        base_url: sync_url.trim().trim_end_matches('/').to_string(),
        encrypted: false,
        bucket: Some(PLAINTEXT_BUCKET_ID.to_string()),
        space: Some(workspace_id.0.clone()),
        snapshot_zstd: true,
        paused: false,
        auth_token: None,
        routes: lody_workspace_routes(workspace_id, include_roost),
        shard_urls: None,
        aad_domain: None,
    })
}

pub(crate) fn build_encrypted_remote_config(
    workspace_id: &WorkspaceId,
    genesis_hash: &str,
    gateway_base_url: &str,
    bucket_id: &str,
    include_roost: bool,
) -> PortResult<RemoteConfig> {
    build_encrypted_remote_config_with_id(
        workspace_id,
        DEFAULT_REMOTE_ID,
        genesis_hash,
        gateway_base_url,
        bucket_id,
        include_roost,
    )
}

pub(crate) fn build_encrypted_remote_config_with_id(
    workspace_id: &WorkspaceId,
    remote_id: &str,
    genesis_hash: &str,
    gateway_base_url: &str,
    bucket_id: &str,
    include_roost: bool,
) -> PortResult<RemoteConfig> {
    if !is_valid_space_id(&workspace_id.0) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "invalid workspace id for encrypted streams: '{}'",
                workspace_id.0
            ),
        ));
    }
    let aad_domain = validate_encrypted_aad_domain(genesis_hash)?;
    let base_url = validate_gateway_base_url(gateway_base_url)?;
    let bucket = validate_encrypted_bucket_id(Some(bucket_id))?;
    Ok(RemoteConfig {
        remote_id: remote_id.to_string(),
        base_url,
        encrypted: true,
        bucket: Some(bucket),
        space: Some(workspace_id.0.clone()),
        snapshot_zstd: true,
        paused: false,
        auth_token: None,
        routes: lody_workspace_routes(workspace_id, include_roost),
        shard_urls: None,
        aad_domain: Some(aad_domain),
    })
}
