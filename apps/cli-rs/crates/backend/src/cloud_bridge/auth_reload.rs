use super::CloudCoordinator;
use crate::cloud_config::{
    CloudCredentials, CloudEnvConfig, CloudSessionConfig, ExplicitCredentialRevocation,
};
use crate::cloud_link::StreamBackoff;
use crate::convex_client::{
    ConvexAsyncClient, LoroStreamsAuthToken, RegistrationCompatibility,
    discover_cloud_catalog_with_e2ee_blocking,
};
use lody_core::ServerProfile;
use lody_ports::{ErrorDisposition, MachineAccessDecision, PortError, PortErrorKind, PortResult};
use parking_lot::{Mutex, RwLock};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

pub(super) type RemoteRestartHook = Arc<dyn Fn() + Send + Sync>;
pub type AuthRevokedHook = Arc<dyn Fn(ExplicitCredentialRevocation) + Send + Sync>;
pub type PrepareManagedUpgradeHook =
    Arc<dyn Fn(super::daemon_upgrade::PreparedManagedUpgrade) -> Result<(), String> + Send + Sync>;
pub type ReadDaemonUpdateStatusHook =
    Arc<dyn Fn(&str, &str) -> Option<Option<serde_json::Value>> + Send + Sync>;
pub type RecordUpgradePhaseHook =
    Arc<dyn Fn(&str, &str, &str, Option<String>) -> Result<(), String> + Send + Sync>;

pub type WorkspaceOnlineHook = Arc<dyn Fn(lody_ports::WorkspaceId) + Send + Sync>;

pub(super) struct RemoteLifecycleState {
    pub launch_mode: String,
    pub on_restart: Option<RemoteRestartHook>,
    pub on_auth_revoked: Option<AuthRevokedHook>,
    pub on_workspace_online: Option<WorkspaceOnlineHook>,
    pub pending_restart: Arc<AtomicBool>,
    pub automation: super::automation_rpc::RemoteAutomationState,
    pub prepare_upgrade: Option<PrepareManagedUpgradeHook>,
    pub read_upgrade_status: Option<ReadDaemonUpdateStatusHook>,
    pub record_upgrade_phase: Option<RecordUpgradePhaseHook>,
    pub cli_version: Option<String>,
    pub upgrade_base_url: Option<String>,
    #[cfg(test)]
    pub allow_insecure_loopback_upgrade: bool,
}

impl Default for RemoteLifecycleState {
    fn default() -> Self {
        Self {
            launch_mode: "unknown".to_string(),
            on_restart: None,
            on_auth_revoked: None,
            on_workspace_online: None,
            pending_restart: Arc::new(AtomicBool::new(false)),
            automation: super::automation_rpc::RemoteAutomationState::default(),
            prepare_upgrade: None,
            read_upgrade_status: None,
            record_upgrade_phase: None,
            cli_version: None,
            upgrade_base_url: None,
            #[cfg(test)]
            allow_insecure_loopback_upgrade: false,
        }
    }
}

/// Host-supplied credential refresher for DesktopHost-managed in-memory sessions so background
/// auth reload never reads standalone CLI `credentials.json` from disk.
#[async_trait::async_trait]
pub trait InMemoryCredentialReloader: Send + Sync {
    async fn reload_credentials(&self, force_refresh: bool)
    -> PortResult<Option<CloudCredentials>>;
}

pub(super) struct CloudSessionRuntime {
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    cfg: Arc<RwLock<CloudSessionConfig>>,
    env: Option<CloudEnvConfig>,
    fixed_profile: Option<ServerProfile>,
    data_dir: PathBuf,
    reload_lock: Arc<Mutex<()>>,
    in_memory_credentials: bool,
    in_memory_reloader: Option<Arc<dyn InMemoryCredentialReloader>>,
    remote_lifecycle: Arc<RwLock<RemoteLifecycleState>>,
}

impl CloudSessionRuntime {
    pub(super) fn notify_auth_revoked(&self, revocation: ExplicitCredentialRevocation) {
        let hook = self.remote_lifecycle.read().on_auth_revoked.clone();
        if let Some(cb) = hook {
            cb(revocation);
        }
    }

    #[cfg(test)]
    pub(super) fn new(
        convex: Arc<ConvexAsyncClient>,
        cfg: CloudSessionConfig,
        env: Option<CloudEnvConfig>,
        fixed_profile: Option<ServerProfile>,
        data_dir: PathBuf,
    ) -> Self {
        Self {
            convex: Arc::new(RwLock::new(convex)),
            cfg: Arc::new(RwLock::new(cfg)),
            env,
            fixed_profile,
            data_dir,
            reload_lock: Arc::new(Mutex::new(())),
            in_memory_credentials: false,
            in_memory_reloader: None,
            remote_lifecycle: Arc::new(RwLock::new(RemoteLifecycleState::default())),
        }
    }

    #[cfg(test)]
    pub(super) fn new_in_memory(
        convex: Arc<ConvexAsyncClient>,
        cfg: CloudSessionConfig,
        env: Option<CloudEnvConfig>,
        fixed_profile: Option<ServerProfile>,
        data_dir: PathBuf,
        reloader: Option<Arc<dyn InMemoryCredentialReloader>>,
    ) -> Self {
        Self {
            convex: Arc::new(RwLock::new(convex)),
            cfg: Arc::new(RwLock::new(cfg)),
            env,
            fixed_profile,
            data_dir,
            reload_lock: Arc::new(Mutex::new(())),
            in_memory_credentials: true,
            in_memory_reloader: reloader,
            remote_lifecycle: Arc::new(RwLock::new(RemoteLifecycleState::default())),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn from_shared(
        convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
        cfg: Arc<RwLock<CloudSessionConfig>>,
        reload_lock: Arc<Mutex<()>>,
        env: Option<CloudEnvConfig>,
        fixed_profile: Option<ServerProfile>,
        data_dir: PathBuf,
        in_memory_credentials: bool,
        in_memory_reloader: Option<Arc<dyn InMemoryCredentialReloader>>,
        remote_lifecycle: Arc<RwLock<RemoteLifecycleState>>,
    ) -> Self {
        Self {
            convex,
            cfg,
            env,
            fixed_profile,
            data_dir,
            reload_lock,
            in_memory_credentials,
            in_memory_reloader,
            remote_lifecycle,
        }
    }

    pub(super) fn remote_lifecycle(&self) -> (String, Option<RemoteRestartHook>, Arc<AtomicBool>) {
        let guard = self.remote_lifecycle.read();
        (
            guard.launch_mode.clone(),
            guard.on_restart.clone(),
            Arc::clone(&guard.pending_restart),
        )
    }

    pub(super) fn remote_upgrade_config(
        &self,
    ) -> (
        String,
        Option<PrepareManagedUpgradeHook>,
        Option<String>,
        String,
        Arc<AtomicBool>,
        bool,
    ) {
        let guard = self.remote_lifecycle.read();
        let base_url = guard.upgrade_base_url.clone().unwrap_or_else(|| {
            super::daemon_upgrade::DEFAULT_RUNTIME_ARTIFACTS_BASE_URL.to_string()
        });
        #[cfg(test)]
        let allow_insecure = guard.allow_insecure_loopback_upgrade;
        #[cfg(not(test))]
        let allow_insecure = false;
        (
            guard.launch_mode.clone(),
            guard.prepare_upgrade.clone(),
            guard.cli_version.clone(),
            base_url,
            Arc::clone(&guard.pending_restart),
            allow_insecure,
        )
    }

    pub(super) fn remote_upgrade_status_hooks(
        &self,
    ) -> (
        Option<ReadDaemonUpdateStatusHook>,
        Option<RecordUpgradePhaseHook>,
        Option<String>,
    ) {
        let guard = self.remote_lifecycle.read();
        (
            guard.read_upgrade_status.clone(),
            guard.record_upgrade_phase.clone(),
            guard.cli_version.clone(),
        )
    }

    #[cfg(test)]
    pub(super) fn set_remote_upgrade_status_hooks_for_test(
        &self,
        read_status: Option<ReadDaemonUpdateStatusHook>,
        record_phase: Option<RecordUpgradePhaseHook>,
    ) {
        let mut guard = self.remote_lifecycle.write();
        guard.read_upgrade_status = read_status;
        guard.record_upgrade_phase = record_phase;
    }

    #[cfg(test)]
    pub(super) fn set_remote_upgrade_hook_for_test(
        &self,
        hook: Option<PrepareManagedUpgradeHook>,
        cli_version: Option<String>,
        base_url: Option<String>,
        allow_insecure_loopback: bool,
    ) {
        let mut guard = self.remote_lifecycle.write();
        guard.prepare_upgrade = hook;
        guard.cli_version = cli_version;
        guard.upgrade_base_url = base_url;
        guard.allow_insecure_loopback_upgrade = allow_insecure_loopback;
    }

    #[cfg(test)]
    pub(super) fn set_remote_lifecycle(
        &self,
        launch_mode: impl Into<String>,
        on_restart: Option<RemoteRestartHook>,
    ) {
        let mut guard = self.remote_lifecycle.write();
        guard.launch_mode = launch_mode.into();
        guard.on_restart = on_restart;
    }

    pub(super) fn remote_automation_handshake(&self) -> (bool, String) {
        let guard = self.remote_lifecycle.read();
        (
            guard.automation.hook.is_some(),
            guard.automation.runtime_nonce.clone(),
        )
    }

    pub(super) fn remote_automation_hook_and_nonce(
        &self,
    ) -> Option<(super::automation_rpc::RemoteAutomationControlHook, String)> {
        let guard = self.remote_lifecycle.read();
        let hook = guard.automation.hook.clone()?;
        Some((hook, guard.automation.runtime_nonce.clone()))
    }

    pub(super) fn workspace_online_hook(&self) -> Option<WorkspaceOnlineHook> {
        self.remote_lifecycle.read().on_workspace_online.clone()
    }

    pub(super) fn automation_request_consumed(&self, request_id: &str, now_ms: u64) -> bool {
        let mut guard = self.remote_lifecycle.write();
        guard.automation.consumed.retain(|_, exp| *exp > now_ms);
        guard.automation.consumed.contains_key(request_id)
    }

    pub(super) fn consume_automation_request(
        &self,
        request_id: &str,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> bool {
        let mut guard = self.remote_lifecycle.write();
        guard.automation.consumed.retain(|_, exp| *exp > now_ms);
        if guard.automation.consumed.contains_key(request_id) {
            return false;
        }
        guard
            .automation
            .consumed
            .insert(request_id.to_string(), expires_at_ms);
        true
    }

    #[cfg(test)]
    pub(super) fn set_remote_automation_hook_for_test(
        &self,
        hook: Option<super::automation_rpc::RemoteAutomationControlHook>,
    ) {
        self.remote_lifecycle.write().automation.hook = hook;
    }

    pub(super) fn current_convex(&self) -> Arc<ConvexAsyncClient> {
        Arc::clone(&self.convex.read())
    }

    pub(super) fn current_config(&self) -> CloudSessionConfig {
        self.cfg.read().clone()
    }

    pub(super) fn data_dir(&self) -> PathBuf {
        self.data_dir.clone()
    }
}

pub(super) enum CredentialReloadOutcome {
    Updated(CloudSessionConfig, Arc<ConvexAsyncClient>),
    Unchanged,
    Rejected(PortError),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum CatalogRefreshStep {
    Ok,
    Retry { retry_after_ms: Option<u64> },
    StopRevoked(ExplicitCredentialRevocation),
}

const PLAIN_401_RETRY_BASE_MS: u64 = 5_000;
const PLAIN_401_RETRY_MAX_MS: u64 = 60_000;

fn plain_401_retry_delay_ms(consecutive_unauthorized: u32) -> u64 {
    let exp = consecutive_unauthorized.saturating_sub(1).min(8);
    let factor = 1u64.checked_shl(exp).unwrap_or(u64::MAX);
    PLAIN_401_RETRY_BASE_MS
        .saturating_mul(factor)
        .min(PLAIN_401_RETRY_MAX_MS)
}

impl CloudCoordinator {
    pub(super) fn current_convex(&self) -> Arc<ConvexAsyncClient> {
        self.session.current_convex()
    }

    pub(super) fn try_reload_bound_credentials(
        &self,
        target_workspace: Option<&str>,
    ) -> CredentialReloadOutcome {
        if self.session.in_memory_credentials {
            // DesktopHost-managed sessions never fall back to standalone CLI credentials.json on disk.
            return CredentialReloadOutcome::Unchanged;
        }
        let _reload_guard = self.session.reload_lock.lock();
        let active_cfg = self.session.current_config();
        let active_user_id = self.cloud_user_id.lock().clone();
        let bound_workspaces = self.known_cloud_workspaces.lock().keys().cloned().collect();
        let expectation = active_cfg.binding_expectation(
            self.session.fixed_profile.as_ref(),
            Some(&active_user_id),
            target_workspace,
            bound_workspaces,
        );
        match active_cfg.reload_bound_credentials(
            &self.session.data_dir,
            self.session.env.as_ref(),
            self.session.fixed_profile.as_ref(),
            &expectation,
        ) {
            Ok(Some(reloaded_cfg)) => {
                if reloaded_cfg.credentials.token == active_cfg.credentials.token {
                    return CredentialReloadOutcome::Unchanged;
                }
                match ConvexAsyncClient::new(reloaded_cfg.clone()) {
                    Ok(new_client) => {
                        let new_arc = Arc::new(new_client);
                        *self.session.cfg.write() = reloaded_cfg.clone();
                        *self.session.convex.write() = Arc::clone(&new_arc);
                        CredentialReloadOutcome::Updated(reloaded_cfg, new_arc)
                    }
                    Err(err) => CredentialReloadOutcome::Rejected(err),
                }
            }
            Ok(None) => CredentialReloadOutcome::Unchanged,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    target_workspace = ?target_workspace,
                    error_code = err.code.as_str(),
                    error = %err,
                    "rejecting reloaded cloud credentials due to binding mismatch"
                );
                CredentialReloadOutcome::Rejected(err)
            }
        }
    }

    pub(super) async fn try_reload_bound_credentials_async(
        &self,
        target_workspace: Option<&str>,
        force_refresh: bool,
    ) -> CredentialReloadOutcome {
        if !self.session.in_memory_credentials {
            return self.try_reload_bound_credentials(target_workspace);
        }
        let Some(ref reloader) = self.session.in_memory_reloader else {
            return CredentialReloadOutcome::Unchanged;
        };
        let active_user_id = self.cloud_user_id.lock().clone();
        match reloader.reload_credentials(force_refresh).await {
            Ok(Some(next_creds)) => {
                if let Some(ref next_uid) = next_creds.user_id
                    && !next_uid.trim().is_empty()
                    && !active_user_id.trim().is_empty()
                    && next_uid != &active_user_id
                {
                    return CredentialReloadOutcome::Rejected(PortError::new(
                        PortErrorKind::Forbidden,
                        "DesktopHost credential reload account mismatch",
                    ));
                }
                let _reload_guard = self.session.reload_lock.lock();
                let active_cfg = self.session.current_config();
                if next_creds.token == active_cfg.credentials.token {
                    return CredentialReloadOutcome::Unchanged;
                }
                let mut reloaded_cfg = active_cfg;
                reloaded_cfg.credentials = next_creds;
                match ConvexAsyncClient::new(reloaded_cfg.clone()) {
                    Ok(new_client) => {
                        let new_arc = Arc::new(new_client);
                        *self.session.cfg.write() = reloaded_cfg.clone();
                        *self.session.convex.write() = Arc::clone(&new_arc);
                        CredentialReloadOutcome::Updated(reloaded_cfg, new_arc)
                    }
                    Err(err) => CredentialReloadOutcome::Rejected(err),
                }
            }
            Ok(None) => CredentialReloadOutcome::Unchanged,
            Err(err) => CredentialReloadOutcome::Rejected(err),
        }
    }

    pub(super) async fn fetch_workspace_token_with_reload(
        &self,
        workspace_id: &str,
    ) -> PortResult<LoroStreamsAuthToken> {
        let provider = self.e2ee_provider.read().clone();
        if let Some(provider) = provider
            && provider.workspace_stream_mode(workspace_id)
                == crate::cloud_link::WorkspaceStreamMode::Encrypted
        {
            return provider
                .fetch_e2ee_content_streams_token(workspace_id)
                .await;
        }
        let convex = self.current_convex();
        match convex
            .fetch_loro_streams_token(workspace_id, &self.ctx.machine_id)
            .await
        {
            Ok(tok) => Ok(tok),
            Err(err) if err.kind == PortErrorKind::Unauthorized => {
                match self
                    .try_reload_bound_credentials_async(Some(workspace_id), true)
                    .await
                {
                    CredentialReloadOutcome::Updated(_, new_convex) => {
                        new_convex
                            .fetch_loro_streams_token(workspace_id, &self.ctx.machine_id)
                            .await
                    }
                    CredentialReloadOutcome::Rejected(binding_err) => Err(binding_err),
                    CredentialReloadOutcome::Unchanged => Err(err),
                }
            }
            Err(err) => Err(err),
        }
    }

    pub(super) async fn probe_local_machine_can_use(
        &self,
        workspace_id: &str,
    ) -> PortResult<MachineAccessDecision> {
        let requester_user_id = self.cloud_user_id.lock().clone();
        let convex = self.current_convex();
        match convex
            .can_use_machine(workspace_id, &self.ctx.machine_id, &requester_user_id)
            .await
        {
            Ok(decision) => Ok(decision),
            Err(err) if err.kind == PortErrorKind::Unauthorized => {
                match self
                    .try_reload_bound_credentials_async(Some(workspace_id), true)
                    .await
                {
                    CredentialReloadOutcome::Updated(_, new_convex) => {
                        new_convex
                            .can_use_machine(workspace_id, &self.ctx.machine_id, &requester_user_id)
                            .await
                    }
                    CredentialReloadOutcome::Rejected(binding_err) => Err(binding_err),
                    CredentialReloadOutcome::Unchanged => Err(err),
                }
            }
            Err(err) => Err(err),
        }
    }

    async fn register_machine_with_context(
        &self,
        convex: &ConvexAsyncClient,
        workspace_id: &str,
    ) -> PortResult<()> {
        self.registration
            .streams_read_contexts
            .lock()
            .remove(workspace_id);
        if let Some(snapshot) = self.code_collab_v3_streams_context(workspace_id) {
            let mut candidate = snapshot.clone();
            loop {
                match convex
                    .register_machine(workspace_id, &self.ctx.machine_id, Some(&candidate))
                    .await
                {
                    Ok(()) => {
                        if self.code_collab_v3_streams_context(workspace_id).as_ref()
                            == Some(&snapshot)
                        {
                            self.registration
                                .streams_read_contexts
                                .lock()
                                .insert(workspace_id.to_owned(), candidate);
                        }
                        return Ok(());
                    }
                    // Legacy workspaces have no descriptor and cannot register
                    // either snapshot. Only an old validator may still accept reads.
                    Err(err)
                        if RegistrationCompatibility::from_error(&err)
                            == Some(RegistrationCompatibility::UnclassifiedWorkspace) =>
                    {
                        break;
                    }
                    Err(err)
                        if RegistrationCompatibility::from_error(&err)
                            == Some(RegistrationCompatibility::OlderValidator) =>
                    {
                        if candidate
                            .capabilities
                            .code_collab_v3_streams_save
                            .take()
                            .is_none()
                        {
                            break;
                        }
                    }
                    Err(err) => return Err(err),
                }
            }
        }
        convex
            .register_machine(workspace_id, &self.ctx.machine_id, None)
            .await
    }

    pub(super) async fn upsert_machine_registration_with_reload(
        &self,
        workspace_id: &str,
    ) -> PortResult<()> {
        let provider = self.e2ee_provider.read().clone();
        if let Some(provider) = provider
            && provider.workspace_stream_mode(workspace_id)
                == crate::cloud_link::WorkspaceStreamMode::Encrypted
        {
            return provider
                .verify_machine_registration(workspace_id, &self.ctx.machine_id)
                .await;
        }
        let convex = self.current_convex();
        match self
            .register_machine_with_context(&convex, workspace_id)
            .await
        {
            Ok(()) => Ok(()),
            Err(err) => {
                let is_unauth = err.kind == PortErrorKind::Unauthorized;
                match self
                    .try_reload_bound_credentials_async(Some(workspace_id), is_unauth)
                    .await
                {
                    CredentialReloadOutcome::Updated(_, new_convex) => {
                        self.register_machine_with_context(&new_convex, workspace_id)
                            .await
                    }
                    CredentialReloadOutcome::Rejected(binding_err) if is_unauth => Err(binding_err),
                    CredentialReloadOutcome::Rejected(_) | CredentialReloadOutcome::Unchanged => {
                        Err(err)
                    }
                }
            }
        }
    }

    async fn query_catalog_once(
        &self,
        cfg: CloudSessionConfig,
    ) -> Result<PortResult<lody_ports::RemoteCatalogBootstrap>, tokio::task::JoinError> {
        let data_dir = self.session.data_dir();
        let machine_id = self.ctx.machine_id.clone();
        let e2ee_provider = Arc::clone(&self.e2ee_provider);
        let e2ee_workspace_roles = Arc::clone(&self.e2ee_workspace_roles);
        tokio::task::spawn_blocking(move || {
            let discovery =
                discover_cloud_catalog_with_e2ee_blocking(&cfg, Some((&data_dir, &machine_id)))?;
            *e2ee_workspace_roles.write() = discovery
                .e2ee_workspaces
                .iter()
                .map(|ws| (ws.workspace_id.clone(), ws.role.clone()))
                .collect();
            if !discovery.downgrade_conflicts.is_empty()
                && let Some(provider) = e2ee_provider.read().as_ref()
            {
                let ids: Vec<String> = discovery
                    .downgrade_conflicts
                    .iter()
                    .map(|c| c.workspace_id.clone())
                    .collect();
                provider.record_catalog_downgrade_conflicts(&ids);
            }
            Ok(discovery.bootstrap)
        })
        .await
    }

    pub(super) async fn refresh_catalog_once(
        self: &Arc<Self>,
        consecutive_unauthorized: &mut u32,
    ) -> CatalogRefreshStep {
        // Pick up rotated bound credentials before querying, while refusing mismatched ones.
        let (active_cfg, reloaded_before_query) =
            match self.try_reload_bound_credentials_async(None, false).await {
                CredentialReloadOutcome::Updated(cfg, _) => (cfg, true),
                CredentialReloadOutcome::Unchanged | CredentialReloadOutcome::Rejected(_) => {
                    (self.session.current_config(), false)
                }
            };

        let active_token = active_cfg.credentials.token.clone();
        match self.query_catalog_once(active_cfg).await {
            Ok(Ok(bootstrap)) => {
                self.record_catalog_refresh_ok();
                if self.reconcile_cloud_catalog(bootstrap).await {
                    *consecutive_unauthorized = 0;
                    if reloaded_before_query {
                        self.notify_registration_wakeup();
                    }
                    CatalogRefreshStep::Ok
                } else {
                    CatalogRefreshStep::Retry {
                        retry_after_ms: None,
                    }
                }
            }
            Ok(Err(err)) if err.kind == PortErrorKind::Forbidden => {
                self.record_catalog_refresh_err(&err);
                // Strict fail-closed: never reconcile or mutate workspace state on 403, and
                // never terminate catalog discovery or tear down healthy sibling workspaces.
                lody_telemetry::tracing::warn!(
                    error_code = err.code.as_str(),
                    error = %err,
                    "cloud catalog refresh returned 403 forbidden; failing closed without terminating discovery"
                );
                CatalogRefreshStep::Retry {
                    retry_after_ms: err.retry_after_ms(),
                }
            }
            Ok(Err(err)) if err.kind == PortErrorKind::Unauthorized => {
                let reload_outcome = if reloaded_before_query {
                    CredentialReloadOutcome::Unchanged
                } else {
                    self.try_reload_bound_credentials_async(None, true).await
                };
                match reload_outcome {
                    CredentialReloadOutcome::Updated(reloaded_cfg, _) => {
                        let reloaded_token = reloaded_cfg.credentials.token.clone();
                        match self.query_catalog_once(reloaded_cfg).await {
                            Ok(Ok(bootstrap)) => {
                                self.record_catalog_refresh_ok();
                                if self.reconcile_cloud_catalog(bootstrap).await {
                                    *consecutive_unauthorized = 0;
                                    self.notify_registration_wakeup();
                                    CatalogRefreshStep::Ok
                                } else {
                                    CatalogRefreshStep::Retry {
                                        retry_after_ms: None,
                                    }
                                }
                            }
                            Ok(Err(retry_err)) if retry_err.kind == PortErrorKind::Unauthorized => {
                                self.record_catalog_refresh_err(&retry_err);
                                if let Some(proof) = ExplicitCredentialRevocation::from_port_error(
                                    reloaded_token,
                                    &retry_err,
                                ) {
                                    self.auth_revoked.store(true, Ordering::SeqCst);
                                    lody_telemetry::tracing::warn!(
                                        error_code = retry_err.code.as_str(),
                                        reason = %proof.reason(),
                                        error = %retry_err,
                                        "cloud catalog refresh explicitly revoked after reload; stopping catalog discovery"
                                    );
                                    self.session.notify_auth_revoked(proof.clone());
                                    CatalogRefreshStep::StopRevoked(proof)
                                } else {
                                    *consecutive_unauthorized =
                                        consecutive_unauthorized.saturating_add(1);
                                    let delay_ms =
                                        retry_err.retry_after_ms().unwrap_or_else(|| {
                                            plain_401_retry_delay_ms(*consecutive_unauthorized)
                                        });
                                    lody_telemetry::tracing::warn!(
                                        error_code = retry_err.code.as_str(),
                                        consecutive_unauthorized = *consecutive_unauthorized,
                                        retry_after_ms = delay_ms,
                                        error = %retry_err,
                                        "cloud catalog refresh hit plain 401 after reload; retrying slowly without revoking"
                                    );
                                    CatalogRefreshStep::Retry {
                                        retry_after_ms: Some(delay_ms),
                                    }
                                }
                            }
                            Ok(Err(retry_err)) if retry_err.kind == PortErrorKind::Forbidden => {
                                self.record_catalog_refresh_err(&retry_err);
                                lody_telemetry::tracing::warn!(
                                    error_code = retry_err.code.as_str(),
                                    error = %retry_err,
                                    "cloud catalog refresh returned 403 after reload; failing closed without terminating discovery"
                                );
                                CatalogRefreshStep::Retry {
                                    retry_after_ms: retry_err.retry_after_ms(),
                                }
                            }
                            Ok(Err(retry_err)) => {
                                self.record_catalog_refresh_err(&retry_err);
                                let retry_after_ms = match retry_err.disposition {
                                    ErrorDisposition::Retryable { retry_after_ms } => {
                                        retry_after_ms
                                    }
                                    _ => retry_err.retry_after_ms(),
                                };
                                CatalogRefreshStep::Retry { retry_after_ms }
                            }
                            Err(join_err) => {
                                lody_telemetry::tracing::warn!(
                                    error = %join_err,
                                    "cloud catalog reload retry task failed"
                                );
                                CatalogRefreshStep::Retry {
                                    retry_after_ms: None,
                                }
                            }
                        }
                    }
                    CredentialReloadOutcome::Rejected(_) | CredentialReloadOutcome::Unchanged => {
                        self.record_catalog_refresh_err(&err);
                        if let Some(proof) =
                            ExplicitCredentialRevocation::from_port_error(active_token, &err)
                        {
                            self.auth_revoked.store(true, Ordering::SeqCst);
                            lody_telemetry::tracing::warn!(
                                error_code = err.code.as_str(),
                                reason = %proof.reason(),
                                error = %err,
                                "cloud catalog refresh explicitly revoked; stopping catalog discovery"
                            );
                            self.session.notify_auth_revoked(proof.clone());
                            CatalogRefreshStep::StopRevoked(proof)
                        } else {
                            *consecutive_unauthorized = consecutive_unauthorized.saturating_add(1);
                            let delay_ms = err.retry_after_ms().unwrap_or_else(|| {
                                plain_401_retry_delay_ms(*consecutive_unauthorized)
                            });
                            lody_telemetry::tracing::warn!(
                                error_code = err.code.as_str(),
                                consecutive_unauthorized = *consecutive_unauthorized,
                                retry_after_ms = delay_ms,
                                error = %err,
                                "cloud catalog refresh hit plain 401 expiry; retrying slowly with capped backoff"
                            );
                            CatalogRefreshStep::Retry {
                                retry_after_ms: Some(delay_ms),
                            }
                        }
                    }
                }
            }
            Ok(Err(err)) => {
                self.record_catalog_refresh_err(&err);
                let retry_after_ms = match err.disposition {
                    ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                    _ => err.retry_after_ms(),
                };
                lody_telemetry::tracing::debug!(
                    error_code = err.code.as_str(),
                    error = %err,
                    "cloud catalog refresh failed transiently; retrying with backoff"
                );
                CatalogRefreshStep::Retry { retry_after_ms }
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "cloud catalog refresh task failed"
                );
                CatalogRefreshStep::Retry {
                    retry_after_ms: None,
                }
            }
        }
    }

    pub(super) fn handle_auth_revoked(&self, _revocation: &ExplicitCredentialRevocation) {
        let active_workspace_ids: Vec<String> = {
            let mut ids: std::collections::BTreeSet<String> =
                self.workspace_links.lock().keys().cloned().collect();
            ids.extend(self.known_cloud_workspaces.lock().keys().cloned());
            ids.into_iter().collect()
        };
        for workspace_id in active_workspace_ids {
            self.remove_workspace(&workspace_id);
            self.notify_workspace_access_revoked(&workspace_id);
        }
    }

    pub(super) async fn refresh_catalog_loop(self: &Arc<Self>) {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
        ticker.tick().await;
        let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x4341_5441_4C4F_4752,
            &[&self.ctx.machine_id],
        ));
        let mut consecutive_unauthorized = 0u32;
        let mut outage_tracker = super::recovery::ControlPlaneOutageTracker::new(
            self.ctx.clock.now_monotonic_ms().as_u64(),
        );
        let mut catalog_rx = self.catalog_wakeup_tx.subscribe();
        let mut needs_initial_catchup = self.ctx.bootstrap.workspaces.is_empty();
        let mut probe_immediately = false;
        if needs_initial_catchup {
            tokio::select! {
                _ = self.root_cancel.cancelled() => return,
                _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {}
                changed = catalog_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
            }
        }
        loop {
            if !needs_initial_catchup && !probe_immediately {
                tokio::select! {
                    _ = self.root_cancel.cancelled() => return,
                    _ = ticker.tick() => {}
                    changed = catalog_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                }
            }
            probe_immediately = false;
            match self
                .refresh_catalog_once(&mut consecutive_unauthorized)
                .await
            {
                CatalogRefreshStep::Ok => {
                    needs_initial_catchup = false;
                    let was_revoked = self.auth_revoked.swap(false, Ordering::SeqCst);
                    if was_revoked {
                        self.spawn_missing_workspace_bootstraps();
                    }
                    outage_tracker.on_catalog_ok(self.ctx.clock.now_monotonic_ms().as_u64());
                    backoff = StreamBackoff::new(StreamBackoff::seed_for(
                        0x4341_5441_4C4F_4752,
                        &[&self.ctx.machine_id],
                    ));
                }
                CatalogRefreshStep::StopRevoked(ref revocation) => {
                    self.handle_auth_revoked(revocation);
                    tokio::select! {
                        _ = self.root_cancel.cancelled() => return,
                        changed = catalog_rx.changed() => {
                            if changed.is_err() {
                                return;
                            }
                            // Always probe once on manual recheck / wakeup, even when
                            // auth_revoked is still set (e.g. in-memory sessions or
                            // backend recovery without disk credential rotation).
                            consecutive_unauthorized = 0;
                            backoff = StreamBackoff::new(StreamBackoff::seed_for(
                                0x4341_5441_4C4F_4752,
                                &[&self.ctx.machine_id],
                            ));
                            probe_immediately = true;
                        }
                    }
                }
                CatalogRefreshStep::Retry { retry_after_ms } => {
                    self.enforce_control_plane_outage(&mut outage_tracker);
                    let now_mono = self.ctx.clock.now_monotonic_ms().as_u64();
                    let delay = backoff.on_connection_closed(None, now_mono, retry_after_ms);
                    if !delay.is_zero() {
                        tokio::select! {
                            _ = self.root_cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                            changed = catalog_rx.changed() => {
                                if changed.is_err() {
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "auth_reload_tests.rs"]
mod tests;
