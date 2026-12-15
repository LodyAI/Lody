use super::CloudCoordinator;
use crate::cloud_config::{CloudEnvConfig, CloudSessionConfig};
use crate::convex_client::{
    ConvexAsyncClient, LoroStreamsAuthToken, discover_cloud_catalog_with_e2ee_blocking,
};
use lody_core::ServerProfile;
use lody_ports::{ErrorDisposition, PortError, PortErrorKind, PortResult};
use parking_lot::{Mutex, RwLock};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};

pub(super) struct CloudSessionRuntime {
    convex: RwLock<Arc<ConvexAsyncClient>>,
    cfg: RwLock<CloudSessionConfig>,
    env: Option<CloudEnvConfig>,
    fixed_profile: Option<ServerProfile>,
    data_dir: PathBuf,
    reload_lock: Mutex<()>,
}

impl CloudSessionRuntime {
    pub(super) fn new(
        convex: Arc<ConvexAsyncClient>,
        cfg: CloudSessionConfig,
        env: Option<CloudEnvConfig>,
        fixed_profile: Option<ServerProfile>,
        data_dir: PathBuf,
    ) -> Self {
        Self {
            convex: RwLock::new(convex),
            cfg: RwLock::new(cfg),
            env,
            fixed_profile,
            data_dir,
            reload_lock: Mutex::new(()),
        }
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
    StopRevoked,
}

pub(super) struct WeakCoordinatorTokenRefresher(pub(super) Weak<CloudCoordinator>);

#[async_trait::async_trait]
impl crate::cloud_link::WorkspaceTokenRefresher for WeakCoordinatorTokenRefresher {
    async fn fetch_workspace_token(&self, workspace_id: &str) -> PortResult<LoroStreamsAuthToken> {
        let Some(coord) = self.0.upgrade() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud coordinator shut down before workspace token refresh",
            ));
        };
        coord.fetch_workspace_token_with_reload(workspace_id).await
    }
}

impl CloudCoordinator {
    pub(super) fn bind_roost_token_refresher(self: &Arc<Self>) {
        self.roost
            .set_token_refresher(Arc::new(WeakCoordinatorTokenRefresher(Arc::downgrade(
                self,
            ))));
    }

    pub(super) fn current_convex(&self) -> Arc<ConvexAsyncClient> {
        self.session.current_convex()
    }

    pub(super) fn try_reload_bound_credentials(
        &self,
        target_workspace: Option<&str>,
    ) -> CredentialReloadOutcome {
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
                match self.try_reload_bound_credentials(Some(workspace_id)) {
                    CredentialReloadOutcome::Updated(_, new_convex) => {
                        match new_convex
                            .fetch_loro_streams_token(workspace_id, &self.ctx.machine_id)
                            .await
                        {
                            Ok(tok) => Ok(tok),
                            Err(retry_err) if retry_err.kind == PortErrorKind::Unauthorized => {
                                Err(PortError::auth_revoked(retry_err.message))
                            }
                            Err(retry_err) => Err(retry_err),
                        }
                    }
                    CredentialReloadOutcome::Rejected(binding_err) => Err(PortError::auth_revoked(
                        format!("reloaded credentials rejected: {}", binding_err.message),
                    )),
                    CredentialReloadOutcome::Unchanged => Err(err),
                }
            }
            Err(err) => Err(err),
        }
    }

    pub(super) async fn upsert_machine_registration_with_reload(
        &self,
        workspace_id: &str,
    ) -> PortResult<()> {
        let convex = self.current_convex();
        match convex
            .upsert_machine_registration(
                workspace_id,
                &self.ctx.machine_id,
                &self.ctx.default_machine_name,
                &self.ctx.os,
                &self.ctx.cli_version,
            )
            .await
        {
            Ok(()) => Ok(()),
            Err(err) if err.kind == PortErrorKind::Unauthorized => {
                match self.try_reload_bound_credentials(Some(workspace_id)) {
                    CredentialReloadOutcome::Updated(_, new_convex) => {
                        match new_convex
                            .upsert_machine_registration(
                                workspace_id,
                                &self.ctx.machine_id,
                                &self.ctx.default_machine_name,
                                &self.ctx.os,
                                &self.ctx.cli_version,
                            )
                            .await
                        {
                            Ok(()) => Ok(()),
                            Err(retry_err) if retry_err.kind == PortErrorKind::Unauthorized => {
                                Err(PortError::auth_revoked(retry_err.message))
                            }
                            Err(retry_err) => Err(retry_err),
                        }
                    }
                    CredentialReloadOutcome::Rejected(binding_err) => Err(PortError::auth_revoked(
                        format!("reloaded credentials rejected: {}", binding_err.message),
                    )),
                    CredentialReloadOutcome::Unchanged => Err(err),
                }
            }
            Err(err) => Err(err),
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
        let (active_cfg, reloaded_before_query) = match self.try_reload_bound_credentials(None) {
            CredentialReloadOutcome::Updated(cfg, _) => (cfg, true),
            CredentialReloadOutcome::Unchanged | CredentialReloadOutcome::Rejected(_) => {
                (self.session.current_config(), false)
            }
        };

        match self.query_catalog_once(active_cfg).await {
            Ok(Ok(bootstrap)) => {
                if self.reconcile_cloud_catalog(bootstrap).await {
                    *consecutive_unauthorized = 0;
                    CatalogRefreshStep::Ok
                } else {
                    CatalogRefreshStep::Retry {
                        retry_after_ms: None,
                    }
                }
            }
            Ok(Err(err)) if err.kind == PortErrorKind::Forbidden => {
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
                let is_explicit_revocation = err.disposition.is_auth_revoked();
                let reload_outcome = if reloaded_before_query {
                    CredentialReloadOutcome::Unchanged
                } else {
                    self.try_reload_bound_credentials(None)
                };
                match reload_outcome {
                    CredentialReloadOutcome::Updated(reloaded_cfg, _) => {
                        match self.query_catalog_once(reloaded_cfg).await {
                            Ok(Ok(bootstrap)) => {
                                if self.reconcile_cloud_catalog(bootstrap).await {
                                    *consecutive_unauthorized = 0;
                                    CatalogRefreshStep::Ok
                                } else {
                                    CatalogRefreshStep::Retry {
                                        retry_after_ms: None,
                                    }
                                }
                            }
                            Ok(Err(retry_err)) if retry_err.kind == PortErrorKind::Unauthorized => {
                                self.auth_revoked.store(true, Ordering::SeqCst);
                                lody_telemetry::tracing::warn!(
                                    error_code = retry_err.code.as_str(),
                                    error = %retry_err,
                                    "cloud catalog refresh refused; stopping catalog discovery"
                                );
                                CatalogRefreshStep::StopRevoked
                            }
                            Ok(Err(retry_err)) if retry_err.kind == PortErrorKind::Forbidden => {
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
                        *consecutive_unauthorized = consecutive_unauthorized.saturating_add(1);
                        if is_explicit_revocation
                            || reloaded_before_query
                            || *consecutive_unauthorized >= 2
                        {
                            self.auth_revoked.store(true, Ordering::SeqCst);
                            lody_telemetry::tracing::warn!(
                                error_code = err.code.as_str(),
                                error = %err,
                                "cloud catalog refresh refused; stopping catalog discovery"
                            );
                            CatalogRefreshStep::StopRevoked
                        } else {
                            lody_telemetry::tracing::warn!(
                                error_code = err.code.as_str(),
                                error = %err,
                                "cloud catalog refresh hit transient 401 expiry; scheduling controlled retry with credential reload"
                            );
                            CatalogRefreshStep::Retry {
                                retry_after_ms: None,
                            }
                        }
                    }
                }
            }
            Ok(Err(err)) => {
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
}

#[cfg(test)]
#[path = "auth_reload_tests.rs"]
mod tests;
