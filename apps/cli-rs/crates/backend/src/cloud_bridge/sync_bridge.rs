use super::{CloudCoordinator, CloudSyncHandle};
use crate::cloud_config::{CloudEnvConfig, CloudSessionConfig, read_cloud_credentials};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::{
    CloudCatalogDiscovery, ConvexAsyncClient, discover_cloud_catalog_blocking_for_data_dir,
    discover_cloud_catalog_with_e2ee_blocking_for_data_dir,
};
use crate::loro_streams::StreamsHttpClient;
use lody_ports::{
    PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap, RemoteSyncBridge,
    RemoteSyncContext, RemoteSyncHandle,
};
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_util::sync::CancellationToken;

pub struct CloudSyncBridge {
    env: CloudEnvConfig,
    cfg: CloudSessionConfig,
    fixed_profile: Option<lody_core::ServerProfile>,
    data_dir: PathBuf,
    convex: Arc<ConvexAsyncClient>,
    auth_revoked: Arc<AtomicBool>,
}

impl CloudSyncBridge {
    pub fn from_env_and_data_dir(env: CloudEnvConfig, data_dir: &Path) -> Option<Arc<Self>> {
        let cfg = CloudSessionConfig::resolve(&env, data_dir)?;
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).ok()?);
        Some(Arc::new(Self {
            env,
            cfg,
            fixed_profile: None,
            data_dir: data_dir.to_path_buf(),
            convex,
            auth_revoked: Arc::new(AtomicBool::new(false)),
        }))
    }

    /// Builds a [`CloudSyncBridge`] pinned strictly to an explicit persisted [`lody_core::ServerProfile`],
    /// rejecting any conflicting `HostEnv` URLs instead of connecting to an unintended backend.
    pub fn from_profile_and_env(
        profile: &lody_core::ServerProfile,
        env: &CloudEnvConfig,
        effective_data_dir: &Path,
    ) -> PortResult<Option<Arc<Self>>> {
        let Some(cfg) = CloudSessionConfig::resolve_from_profile(profile, env, effective_data_dir)?
        else {
            return Ok(None);
        };
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone())?);
        Ok(Some(Arc::new(Self {
            env: env.clone(),
            cfg,
            fixed_profile: Some(profile.clone()),
            data_dir: effective_data_dir.to_path_buf(),
            convex,
            auth_revoked: Arc::new(AtomicBool::new(false)),
        })))
    }

    fn resolve_current_session(&self, data_dir: &Path) -> Option<CloudSessionConfig> {
        if let Some(profile) = &self.fixed_profile {
            return CloudSessionConfig::resolve_from_profile(profile, &self.env, data_dir)
                .ok()
                .flatten()
                .or_else(|| {
                    self.env
                        .is_cloud_platform
                        .then(|| {
                            read_cloud_credentials(data_dir).map(|c| self.cfg.with_credentials(c))
                        })
                        .flatten()
                });
        }
        CloudSessionConfig::resolve(&self.env, data_dir)
    }

    /// Returns the configured API/server origin for this sync bridge.
    pub fn api_base_url(&self) -> &str {
        &self.cfg.api_base_url
    }

    /// Returns the configured Convex control-plane URL for this sync bridge.
    pub fn convex_base_url(&self) -> &str {
        &self.cfg.convex_base_url
    }

    /// Returns the configured auth issuer URL for this sync bridge.
    pub fn auth_base_url(&self) -> &str {
        &self.cfg.auth_base_url
    }

    /// Builds a [`lody_ports::BackendPort`] sharing this bridge's resolved cloud session,
    /// HTTP/Convex client connection, and live auth-revocation flag.
    pub fn backend_port(
        &self,
        clock: Arc<dyn lody_ports::ClockPort>,
    ) -> PortResult<Arc<dyn lody_ports::BackendPort>> {
        let control = match &self.fixed_profile {
            Some(profile) => crate::control_backend::ConvexControlBackend::from_profile_and_client(
                profile.clone(),
                Arc::clone(&self.convex),
                clock,
                Some(Arc::clone(&self.auth_revoked)),
            )?,
            None => crate::control_backend::ConvexControlBackend::from_cloud_client(
                &self.cfg,
                Arc::clone(&self.convex),
                clock,
                Some(Arc::clone(&self.auth_revoked)),
            )?,
        };
        Ok(Arc::new(
            crate::control_backend::ControlBackendPortAdapter::new(Arc::new(control)),
        ))
    }

    /// Discovers plaintext mounts alongside unverified E2EE pairing candidates and any
    /// local-vs-server mode conflicts using the active cloud session configuration.
    pub fn discover_catalog_with_e2ee(
        &self,
        data_dir: &Path,
        machine_id: &str,
    ) -> PortResult<Option<CloudCatalogDiscovery>> {
        let Some(cfg) = self.resolve_current_session(data_dir) else {
            return Ok(None);
        };
        match discover_cloud_catalog_with_e2ee_blocking_for_data_dir(&cfg, data_dir, machine_id) {
            Ok(discovery) => {
                self.auth_revoked.store(false, Ordering::SeqCst);
                Ok(Some(discovery))
            }
            Err(err) => {
                if err.disposition.is_auth_revoked() {
                    self.auth_revoked.store(true, Ordering::SeqCst);
                }
                Err(err)
            }
        }
    }
}

impl RemoteSyncBridge for CloudSyncBridge {
    fn bootstrap_catalog(
        &self,
        data_dir: &Path,
        machine_id: &str,
    ) -> PortResult<Option<RemoteCatalogBootstrap>> {
        let Some(cfg) = self.resolve_current_session(data_dir) else {
            return Ok(None);
        };
        match discover_cloud_catalog_blocking_for_data_dir(&cfg, data_dir, machine_id) {
            Ok(bootstrap) => {
                self.auth_revoked.store(false, Ordering::SeqCst);
                Ok(Some(bootstrap))
            }
            Err(err) => {
                if err.disposition.is_auth_revoked() {
                    self.auth_revoked.store(true, Ordering::SeqCst);
                }
                Err(err)
            }
        }
    }

    fn start(&self, ctx: RemoteSyncContext) -> PortResult<Arc<dyn RemoteSyncHandle>> {
        let cfg = self
            .resolve_current_session(&self.data_dir)
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "cloud credentials missing when starting cloud sync bridge",
                )
            })?;
        let rt = tokio::runtime::Handle::try_current().map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("cloud bridge requires tokio runtime: {e}"),
            )
        })?;
        let convex = Arc::clone(&self.convex);
        let streams = StreamsHttpClient::new(&cfg.network)?;
        let root_cancel = CancellationToken::new();
        let monitor = CloudMachineMonitor::new(
            ctx.machine_id.clone(),
            ctx.machine_monitor_sampler.clone(),
            Arc::clone(&ctx.clock),
            streams.clone(),
        );
        let presence_instance_id = ctx.ids.next_uuid();
        let initial_cloud_user_id = cfg
            .credentials
            .user_id
            .clone()
            .filter(|user_id| !user_id.trim().is_empty())
            .unwrap_or_else(|| ctx.bootstrap.user_id.clone());
        let initial_workspaces = ctx
            .bootstrap
            .workspaces
            .iter()
            .map(|workspace| workspace.workspace_id.clone())
            .collect();
        let roost = Arc::new(crate::roost_transport::RoostTransportCoordinator::new(
            Arc::clone(&ctx.sync_port),
            Arc::clone(&ctx.clock),
            ctx.room_changed_notifier.clone(),
            Arc::clone(&ctx.local_push_sink),
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            ctx.machine_id.clone(),
        )?);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let coordinator = Arc::new(CloudCoordinator {
            ctx,
            convex,
            streams,
            roost,
            monitor,
            presence_instance_id,
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::clone(&self.auth_revoked),
            cloud_user_id: Mutex::new(initial_cloud_user_id),
            workspace_links: Mutex::new(BTreeMap::new()),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(initial_workspaces),
            active_session_presence: Mutex::new(BTreeMap::new()),
            presence_states: Mutex::new(BTreeMap::new()),
            link_ready_tx,
            _link_ready_rx,
        });
        let boot_coord = Arc::clone(&coordinator);
        rt.spawn(async move {
            boot_coord.bootstrap_all_workspaces().await;
        });
        let refresh_coord = Arc::clone(&coordinator);
        let refresh_data_dir = self.data_dir.clone();
        rt.spawn(async move {
            refresh_coord
                .refresh_catalog_loop(cfg, refresh_data_dir)
                .await;
        });
        Ok(Arc::new(CloudSyncHandle {
            coordinator,
            root_cancel,
            rt,
        }))
    }
}
