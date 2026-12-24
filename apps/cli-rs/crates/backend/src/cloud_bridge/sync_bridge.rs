use super::auth_reload::{
    InMemoryCredentialReloader, PrepareManagedUpgradeHook, ReadDaemonUpdateStatusHook,
    RecordUpgradePhaseHook, RemoteLifecycleState, RemoteRestartHook,
};
use super::{CloudCoordinator, CloudSessionRuntime, CloudSyncHandle};
use serde_json::Value;

pub(super) type WorkingPresenceHeartbeatCallback = Arc<dyn Fn() + Send + Sync>;

pub(super) fn is_working_session_presence_status(status: &Value) -> bool {
    matches!(
        status.get("type").and_then(Value::as_str),
        Some("running" | "initializing")
    )
}

pub(super) fn room_backoff_label(room: &lody_ports::DataPlaneRoom) -> String {
    match room {
        lody_ports::DataPlaneRoom::Meta => "meta".to_string(),
        lody_ports::DataPlaneRoom::Doc { doc_id } => format!("doc:{doc_id}"),
        lody_ports::DataPlaneRoom::FlockDoc { flock_doc_id } => format!("flock:{flock_doc_id}"),
        lody_ports::DataPlaneRoom::RoostStream { session_id } => format!("roost:{session_id}"),
    }
}
use crate::cloud_config::{CloudEnvConfig, CloudSessionConfig};
use crate::cloud_link::E2eeWorkspaceAccessProvider;
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::{ConvexAsyncClient, discover_cloud_catalog_with_e2ee_blocking};
use crate::loro_streams::StreamsHttpClient;
use lody_ports::{
    PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap, RemoteSyncBridge,
    RemoteSyncContext, RemoteSyncHandle,
};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_util::sync::CancellationToken;

pub struct CloudSyncBridge {
    env: CloudEnvConfig,
    cfg: Arc<RwLock<CloudSessionConfig>>,
    reload_lock: Arc<Mutex<()>>,
    api_base_url: String,
    convex_base_url: String,
    auth_base_url: String,
    fixed_profile: Option<lody_core::ServerProfile>,
    data_dir: PathBuf,
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    auth_revoked: Arc<AtomicBool>,
    e2ee_provider: Arc<RwLock<Option<Arc<dyn E2eeWorkspaceAccessProvider>>>>,
    active_roost: Mutex<Option<std::sync::Weak<crate::roost_transport::RoostTransportCoordinator>>>,
    pending_downgrade_conflicts: Arc<RwLock<Vec<String>>>,
    e2ee_workspace_roles: Arc<RwLock<BTreeMap<String, String>>>,
    on_working_presence_heartbeat: Arc<RwLock<Option<WorkingPresenceHeartbeatCallback>>>,
    paired: Option<(String, String)>,
    in_memory_credentials: bool,
    in_memory_reloader: Option<Arc<dyn InMemoryCredentialReloader>>,
    remote_lifecycle: Arc<RwLock<RemoteLifecycleState>>,
}

impl CloudSyncBridge {
    pub fn from_env_and_data_dir(env: CloudEnvConfig, data_dir: &Path) -> Option<Arc<Self>> {
        Self::from_env_with_ca(env, data_dir, None)
    }

    pub fn from_env_with_ca(
        env: CloudEnvConfig,
        data_dir: &Path,
        ca: Option<std::path::PathBuf>,
    ) -> Option<Arc<Self>> {
        let mut cfg = CloudSessionConfig::resolve(&env, data_dir)?;
        cfg.network.custom_ca_bundle_path = ca;
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).ok()?);
        let api_base_url = cfg.api_base_url.clone();
        let convex_base_url = cfg.convex_base_url.clone();
        let auth_base_url = cfg.auth_base_url.clone();
        Some(Arc::new(Self {
            env,
            cfg: Arc::new(RwLock::new(cfg)),
            reload_lock: Arc::new(Mutex::new(())),
            api_base_url,
            convex_base_url,
            auth_base_url,
            fixed_profile: None,
            data_dir: data_dir.to_path_buf(),
            convex: Arc::new(RwLock::new(convex)),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(RwLock::new(None)),
            active_roost: Mutex::new(None),
            pending_downgrade_conflicts: Arc::new(RwLock::new(Vec::new())),
            e2ee_workspace_roles: Arc::new(RwLock::new(BTreeMap::new())),
            on_working_presence_heartbeat: Arc::new(RwLock::new(None)),
            paired: None,
            in_memory_credentials: false,
            in_memory_reloader: None,
            remote_lifecycle: Arc::new(RwLock::new(RemoteLifecycleState::default())),
        }))
    }

    /// A mounted machine uses device grants only. It has no account catalog or bearer.
    pub(crate) fn for_paired_machine(
        env: CloudEnvConfig,
        profile: &lody_core::ServerProfile,
        data_dir: &Path,
        account: &str,
        workspace: &str,
    ) -> PortResult<Arc<Self>> {
        let cfg = CloudSessionConfig::from_profile_and_credentials(
            profile,
            &env,
            crate::cloud_config::CloudCredentials {
                token: String::new(),
                user_id: None,
                machine_id: None,
                machine_name: None,
            },
        )?;
        Self::in_memory(
            env,
            cfg,
            Some(profile.clone()),
            data_dir,
            None,
            Some((account.to_owned(), format!("{account}/{workspace}"))),
        )
    }

    /// Builds a [`CloudSyncBridge`] backed by in-memory credentials (for example supplied by
    /// `DesktopHost`'s `host/auth-token` reverse RPC) so `credentials.json` is never written to
    /// or read from disk.
    pub fn from_in_memory_session(
        env: CloudEnvConfig,
        cfg: CloudSessionConfig,
        fixed_profile: Option<lody_core::ServerProfile>,
        data_dir: &Path,
    ) -> PortResult<Arc<Self>> {
        Self::from_in_memory_session_with_reloader(env, cfg, fixed_profile, data_dir, None)
    }

    /// Like [`Self::from_in_memory_session`], with an optional DesktopHost credential reloader
    /// used by background auth reload instead of reading standalone CLI `credentials.json`.
    pub fn from_in_memory_session_with_reloader(
        env: CloudEnvConfig,
        cfg: CloudSessionConfig,
        fixed_profile: Option<lody_core::ServerProfile>,
        data_dir: &Path,
        reloader: Option<Arc<dyn InMemoryCredentialReloader>>,
    ) -> PortResult<Arc<Self>> {
        Self::in_memory(env, cfg, fixed_profile, data_dir, reloader, None)
    }

    fn in_memory(
        env: CloudEnvConfig,
        cfg: CloudSessionConfig,
        fixed_profile: Option<lody_core::ServerProfile>,
        data_dir: &Path,
        reloader: Option<Arc<dyn InMemoryCredentialReloader>>,
        paired: Option<(String, String)>,
    ) -> PortResult<Arc<Self>> {
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone())?);
        let api_base_url = cfg.api_base_url.clone();
        let convex_base_url = cfg.convex_base_url.clone();
        let auth_base_url = cfg.auth_base_url.clone();
        Ok(Arc::new(Self {
            env,
            cfg: Arc::new(RwLock::new(cfg)),
            reload_lock: Arc::new(Mutex::new(())),
            api_base_url,
            convex_base_url,
            auth_base_url,
            fixed_profile,
            data_dir: data_dir.to_path_buf(),
            convex: Arc::new(RwLock::new(convex)),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(RwLock::new(None)),
            active_roost: Mutex::new(None),
            pending_downgrade_conflicts: Arc::new(RwLock::new(Vec::new())),
            e2ee_workspace_roles: Arc::new(RwLock::new(BTreeMap::new())),
            on_working_presence_heartbeat: Arc::new(RwLock::new(None)),
            paired,
            in_memory_credentials: true,
            in_memory_reloader: reloader,
            remote_lifecycle: Arc::new(RwLock::new(RemoteLifecycleState::default())),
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
        let api_base_url = cfg.api_base_url.clone();
        let convex_base_url = cfg.convex_base_url.clone();
        let auth_base_url = cfg.auth_base_url.clone();
        Ok(Some(Arc::new(Self {
            env: env.clone(),
            cfg: Arc::new(RwLock::new(cfg)),
            reload_lock: Arc::new(Mutex::new(())),
            api_base_url,
            convex_base_url,
            auth_base_url,
            fixed_profile: Some(profile.clone()),
            data_dir: effective_data_dir.to_path_buf(),
            convex: Arc::new(RwLock::new(convex)),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(RwLock::new(None)),
            active_roost: Mutex::new(None),
            pending_downgrade_conflicts: Arc::new(RwLock::new(Vec::new())),
            e2ee_workspace_roles: Arc::new(RwLock::new(BTreeMap::new())),
            on_working_presence_heartbeat: Arc::new(RwLock::new(None)),
            paired: None,
            in_memory_credentials: false,
            in_memory_reloader: None,
            remote_lifecycle: Arc::new(RwLock::new(RemoteLifecycleState::default())),
        })))
    }

    pub fn set_remote_lifecycle(
        &self,
        launch_mode: impl Into<String>,
        on_restart: Option<RemoteRestartHook>,
    ) {
        let mut guard = self.remote_lifecycle.write();
        guard.launch_mode = launch_mode.into();
        guard.on_restart = on_restart;
    }

    pub fn set_remote_automation_hook(
        &self,
        hook: Option<super::automation_rpc::RemoteAutomationControlHook>,
    ) {
        self.remote_lifecycle.write().automation.hook = hook;
    }

    /// Must be set before `start`; without it the bridge uses its own room transport.
    pub fn set_engine_rooms(&self, engine: Arc<dyn super::EngineRoomSync>) {
        self.remote_lifecycle.write().engine_rooms = Some(engine);
    }

    pub fn set_workspace_online_hook(&self, hook: Option<super::auth_reload::WorkspaceOnlineHook>) {
        self.remote_lifecycle.write().on_workspace_online = hook;
    }

    #[doc(hidden)]
    pub fn has_remote_automation_hook(&self) -> bool {
        self.remote_lifecycle.read().automation.hook.is_some()
    }

    pub fn set_auth_revoked_hook(&self, on_auth_revoked: Option<super::AuthRevokedHook>) {
        self.remote_lifecycle.write().on_auth_revoked = on_auth_revoked;
    }

    pub fn set_remote_upgrade_hook(
        &self,
        hook: Option<PrepareManagedUpgradeHook>,
        cli_version: Option<String>,
    ) {
        let mut guard = self.remote_lifecycle.write();
        guard.prepare_upgrade = hook;
        guard.cli_version = cli_version;
    }

    pub fn set_remote_upgrade_status_hooks(
        &self,
        read_status: Option<ReadDaemonUpdateStatusHook>,
        record_phase: Option<RecordUpgradePhaseHook>,
    ) {
        let mut guard = self.remote_lifecycle.write();
        guard.read_upgrade_status = read_status;
        guard.record_upgrade_phase = record_phase;
    }

    /// Attaches an [`E2eeWorkspaceAccessProvider`] so encrypted workspaces route CRDT + Roost `:sh:`
    /// streams strictly onto the `"lody-ec"` bucket, mint tokens via `e2eeContent:contentStreamsToken`,
    /// and immediately halt remote pulls when mount safety states require it.
    pub fn set_e2ee_provider(&self, provider: Option<Arc<dyn E2eeWorkspaceAccessProvider>>) {
        if let Some(ref p) = provider {
            let pending: Vec<String> = {
                let mut guard = self.pending_downgrade_conflicts.write();
                std::mem::take(&mut *guard)
            };
            if !pending.is_empty() {
                p.record_catalog_downgrade_conflicts(&pending);
            }
        }
        *self.e2ee_provider.write() = provider.clone();
        if let Some(roost) = self
            .active_roost
            .lock()
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
        {
            roost.set_e2ee_provider(provider);
        }
    }

    #[cfg(test)]
    pub(crate) fn attach_active_roost_for_test(
        &self,
        roost: &Arc<crate::roost_transport::RoostTransportCoordinator>,
    ) {
        *self.active_roost.lock() = Some(Arc::downgrade(roost));
    }

    /// Builder-style convenience wrapper around [`Self::set_e2ee_provider`].
    #[must_use]
    pub fn with_e2ee_provider(
        self: Arc<Self>,
        provider: Arc<dyn E2eeWorkspaceAccessProvider>,
    ) -> Arc<Self> {
        self.set_e2ee_provider(Some(provider));
        self
    }

    /// Registers a callback invoked whenever this machine publishes or heartbeats
    /// a working (`running` / `initializing`) session presence update.
    pub fn set_on_working_presence_heartbeat(
        &self,
        callback: Option<WorkingPresenceHeartbeatCallback>,
    ) {
        *self.on_working_presence_heartbeat.write() = callback;
    }

    fn resolve_current_session(&self, data_dir: &Path) -> PortResult<Option<CloudSessionConfig>> {
        if self.in_memory_credentials {
            return Ok(Some(self.cfg.read().clone()));
        }
        let _guard = self.reload_lock.lock();
        let active_cfg = self.cfg.read().clone();
        let expectation = active_cfg.binding_expectation(
            self.fixed_profile.as_ref(),
            active_cfg.credentials.user_id.as_deref(),
            None,
            BTreeSet::new(),
        );
        let reloaded = active_cfg.reload_bound_credentials(
            data_dir,
            Some(&self.env),
            self.fixed_profile.as_ref(),
            &expectation,
        )?;
        if let Some(ref next_cfg) = reloaded
            && next_cfg.credentials.token != active_cfg.credentials.token
        {
            let next_convex = Arc::new(ConvexAsyncClient::new(next_cfg.clone())?);
            *self.cfg.write() = next_cfg.clone();
            *self.convex.write() = next_convex;
        }
        Ok(reloaded)
    }

    /// Returns the configured API/server origin for this sync bridge.
    pub fn api_base_url(&self) -> &str {
        &self.api_base_url
    }

    /// Returns the configured Convex control-plane URL for this sync bridge.
    pub fn convex_base_url(&self) -> &str {
        &self.convex_base_url
    }

    /// Returns the configured auth issuer URL for this sync bridge.
    pub fn auth_base_url(&self) -> &str {
        &self.auth_base_url
    }

    /// Spawns a non-blocking background server-clock calibration loop against
    /// `{api_base_url}/api/time` updating [`lody_ports::ServerClockCalibration::global`].
    pub fn spawn_server_clock_sync(
        &self,
        handle: &tokio::runtime::Handle,
        clock: Arc<dyn lody_ports::ClockPort>,
        cancel: tokio_util::sync::CancellationToken,
    ) {
        let cfg = self.cfg.read().clone();
        let Ok(http) = crate::convex_client::build_async_http_client(
            &cfg.network,
            Some(std::time::Duration::from_secs(5)),
        ) else {
            return;
        };
        crate::server_clock::spawn_server_clock_sync(
            handle,
            http,
            self.api_base_url.clone(),
            clock,
            lody_ports::ServerClockCalibration::global(),
            cancel,
        );
    }

    /// Builds a [`crate::cloud_attachments::CloudAttachmentClient`] sharing this bridge's live
    /// reloaded cloud credentials.
    pub fn attachment_client(&self) -> PortResult<crate::cloud_attachments::CloudAttachmentClient> {
        let cfg = self.cfg.read().clone();
        let client = match &self.fixed_profile {
            Some(profile) => crate::cloud_attachments::CloudAttachmentClient::from_profile(
                profile,
                Some(cfg.credentials.token),
            )?,
            None => crate::cloud_attachments::CloudAttachmentClient::new(
                &cfg.api_base_url,
                Some(cfg.credentials.token),
                &cfg.network,
            )?,
        };
        Ok(client.with_shared_convex(Arc::clone(&self.convex)))
    }

    /// Builds a [`lody_ports::BackendPort`] sharing this bridge's resolved cloud session,
    /// HTTP/Convex client connection, and live auth-revocation flag.
    pub fn backend_port(
        &self,
        clock: Arc<dyn lody_ports::ClockPort>,
    ) -> PortResult<Arc<dyn lody_ports::BackendPort>> {
        let control = match &self.fixed_profile {
            Some(profile) => {
                crate::control_backend::ConvexControlBackend::from_profile_and_shared_client(
                    profile.clone(),
                    Arc::clone(&self.convex),
                    clock,
                    Some(Arc::clone(&self.auth_revoked)),
                )?
            }
            None => {
                let cfg = self.cfg.read().clone();
                crate::control_backend::ConvexControlBackend::from_cloud_shared_client(
                    &cfg,
                    Arc::clone(&self.convex),
                    clock,
                    Some(Arc::clone(&self.auth_revoked)),
                )?
            }
        };
        Ok(Arc::new(
            crate::control_backend::ControlBackendPortAdapter::new(Arc::new(control)),
        ))
    }
}

impl RemoteSyncBridge for CloudSyncBridge {
    fn paired_workspace(&self) -> Option<&str> {
        self.paired
            .as_ref()
            .map(|(_, reference)| reference.as_str())
    }

    fn code_collab_streams_auth(
        &self,
        writes_enabled: bool,
    ) -> Option<Arc<dyn lody_ports::CodeCollabV3StreamsAuthPort>> {
        super::code_collab_v3_streams::cloud_verifier(
            Arc::clone(&self.convex),
            Arc::clone(&self.auth_revoked),
            writes_enabled,
        )
    }

    fn bootstrap_catalog(
        &self,
        data_dir: &Path,
        machine_id: &str,
    ) -> PortResult<Option<RemoteCatalogBootstrap>> {
        if let Some((account, _)) = &self.paired {
            // The authenticated machine provider supplies encrypted mounts separately.
            return Ok(Some(RemoteCatalogBootstrap {
                user_id: account.clone(),
                machine_name: None,
                workspaces: Vec::new(),
            }));
        }
        let Some(cfg) = self.resolve_current_session(data_dir)? else {
            return Ok(None);
        };
        match discover_cloud_catalog_with_e2ee_blocking(&cfg, Some((data_dir, machine_id))) {
            Ok(discovery) => {
                if !discovery.downgrade_conflicts.is_empty() {
                    let conflict_ids: Vec<String> = discovery
                        .downgrade_conflicts
                        .iter()
                        .map(|c| c.workspace_id.clone())
                        .collect();
                    if let Some(provider) = self.e2ee_provider.read().as_ref() {
                        provider.record_catalog_downgrade_conflicts(&conflict_ids);
                    } else {
                        *self.pending_downgrade_conflicts.write() = conflict_ids;
                    }
                }
                *self.e2ee_workspace_roles.write() = discovery
                    .e2ee_workspaces
                    .iter()
                    .map(|ws| (ws.workspace_id.clone(), ws.role.clone()))
                    .collect();
                let bootstrap = discovery.bootstrap;
                let expected_user_id = self.cfg.read().credentials.user_id.clone();
                if let Some(expected_user) = expected_user_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && !bootstrap.user_id.trim().is_empty()
                    && bootstrap.user_id.trim() != expected_user
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!(
                            "discovered catalog account '{}' does not match bound account '{}'",
                            bootstrap.user_id, expected_user
                        ),
                    ));
                }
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
            .resolve_current_session(&self.data_dir)?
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
        let convex = Arc::clone(&self.convex.read());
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
            .map(|workspace| (workspace.workspace_id.clone(), workspace.role.clone()))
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
        roost.set_e2ee_provider(self.e2ee_provider.read().clone());
        roost.set_engine_rooms(self.remote_lifecycle.read().engine_rooms.clone());
        *self.active_roost.lock() = Some(Arc::downgrade(&roost));
        let session = CloudSessionRuntime::from_shared(
            Arc::clone(&self.convex),
            Arc::clone(&self.cfg),
            Arc::clone(&self.reload_lock),
            Some(self.env.clone()),
            self.fixed_profile.clone(),
            self.data_dir.clone(),
            self.in_memory_credentials,
            self.in_memory_reloader.clone(),
            Arc::clone(&self.remote_lifecycle),
        );
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let coordinator = Arc::new(CloudCoordinator {
            ctx,
            session,
            streams,
            roost,
            monitor,
            presence_instance_id,
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::clone(&self.auth_revoked),
            e2ee_provider: Arc::clone(&self.e2ee_provider),
            cloud_user_id: Mutex::new(initial_cloud_user_id),
            workspace_links: Mutex::new(BTreeMap::new()),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            retained_observers: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(initial_workspaces),
            e2ee_workspace_roles: Arc::clone(&self.e2ee_workspace_roles),
            active_session_presence: Mutex::new(BTreeMap::new()),
            on_working_presence_heartbeat: Arc::clone(&self.on_working_presence_heartbeat),
            presence_states: Mutex::new(BTreeMap::new()),
            registration: super::registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
        });
        coordinator.bind_roost_token_refresher();
        let boot_coord = Arc::clone(&coordinator);
        rt.spawn(async move {
            boot_coord.bootstrap_all_workspaces().await;
        });
        let e2ee_watch_coord = Arc::clone(&coordinator);
        rt.spawn(async move {
            e2ee_watch_coord.watch_e2ee_state_loop().await;
        });
        if self.paired.is_none() {
            let refresh_coord = Arc::clone(&coordinator);
            rt.spawn(async move {
                refresh_coord.refresh_catalog_loop().await;
            });
        }
        let clock_sync_clock = Arc::clone(&coordinator.ctx.clock);
        let clock_sync_cancel = root_cancel.clone();
        self.spawn_server_clock_sync(&rt, clock_sync_clock, clock_sync_cancel);
        Ok(Arc::new(CloudSyncHandle {
            coordinator,
            root_cancel,
            rt,
        }))
    }
}

impl CloudCoordinator {
    pub(super) fn notify_working_presence_heartbeat(&self) {
        let cb = self.on_working_presence_heartbeat.read().clone();
        if let Some(cb) = cb {
            cb();
        }
    }

    pub(super) fn e2ee_unlocked_workspace_ids(&self) -> Vec<String> {
        self.e2ee_provider
            .read()
            .as_ref()
            .map(|provider| provider.list_unlocked_e2ee_workspace_ids())
            .unwrap_or_default()
    }

    pub(super) async fn watch_e2ee_state_loop(self: Arc<Self>) {
        let mut rx = loop {
            if self.root_cancel.is_cancelled() {
                return;
            }
            if let Some(rx) = self
                .e2ee_provider
                .read()
                .as_ref()
                .and_then(|provider| provider.subscribe_state_changes())
            {
                break rx;
            }
            tokio::select! {
                () = self.root_cancel.cancelled() => return,
                () = tokio::time::sleep(std::time::Duration::from_millis(200)) => {}
            }
        };

        let mut mounted_e2ee_devices: std::collections::BTreeMap<String, Option<[u8; 32]>> =
            std::collections::BTreeMap::new();
        loop {
            let provider = self.e2ee_provider.read().clone();
            if let Some(provider) = provider {
                let unlocked = provider.list_unlocked_e2ee_workspace_ids();
                let next_devices: std::collections::BTreeMap<String, Option<[u8; 32]>> = unlocked
                    .iter()
                    .map(|ws_id| (ws_id.clone(), provider.workspace_device_id(ws_id)))
                    .collect();
                for (ws_id, prev_device_id) in &mounted_e2ee_devices {
                    let current_device_id = next_devices.get(ws_id);
                    if current_device_id.is_none() || current_device_id != Some(prev_device_id) {
                        self.remove_workspace(ws_id);
                    }
                }
                mounted_e2ee_devices = next_devices;

                for ws_id in unlocked {
                    let existing = self.workspace_link_for(&ws_id);
                    if existing
                        .as_ref()
                        .is_some_and(|link| link.cancel.is_cancelled() || link.auth.is_revoked())
                    {
                        self.remove_workspace(&ws_id);
                    }
                    if self.workspace_link_for(&ws_id).is_none()
                        && self.reserve_workspace_bootstrap(&ws_id)
                    {
                        let coord = Arc::clone(&self);
                        tokio::spawn(async move {
                            coord.bootstrap_workspace_reserved(ws_id).await;
                        });
                    }
                }
                let linked_ws: Vec<String> = self.workspace_links.lock().keys().cloned().collect();
                for ws_id in linked_ws {
                    if provider.is_e2ee_workspace_removed(&ws_id) {
                        self.remove_workspace(&ws_id);
                    }
                }
            }
            tokio::select! {
                () = self.root_cancel.cancelled() => return,
                changed = rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
            }
        }
    }

    /// Registers a room the user asked to upload, so the push below reaches the server.
    pub(super) fn open_room_for_push(
        &self,
        workspace_id: &str,
        room: &lody_ports::DataPlaneRoom,
    ) -> PortResult<()> {
        if let Some(link) = self.workspace_link_for(workspace_id)
            && let Ok(snap) = link.auth.current()
            && let Some((url, is_flock)) =
                self.bundle_room_url(&snap.gateway_base_url, workspace_id, room)?
        {
            let entry = self.register_room_entry(workspace_id, room.clone(), url, is_flock, false);
            // The daemon only reads the workspace catalog, except when the user asks it to write
            // there: an import or an MCP server change.
            if matches!(room, lody_ports::DataPlaneRoom::FlockDoc { flock_doc_id }
                if *flock_doc_id == format!("{workspace_id}:wf:workspace"))
            {
                entry
                    .read_only
                    .store(false, std::sync::atomic::Ordering::SeqCst);
            }
        }
        Ok(())
    }

    pub(super) fn push_room_blocking_on(
        self: &Arc<Self>,
        rt: &tokio::runtime::Handle,
        workspace_id: &str,
        room: lody_ports::DataPlaneRoom,
        timeout_ms: u64,
    ) -> PortResult<()> {
        let pending = || {
            PortError::new(
                PortErrorKind::Unavailable,
                "Remote workspace synchronization is pending",
            )
        };
        let coord = Arc::clone(self);
        let ws_owned = workspace_id.to_string();
        if let lody_ports::DataPlaneRoom::RoostStream { session_id } = room {
            let link = self.workspace_link_for(workspace_id).ok_or_else(pending)?;
            return wait_for_push(rt, timeout_ms, async move {
                coord
                    .roost
                    .push_session_confirmed(&ws_owned, &session_id, &link)
                    .await
            });
        }
        self.open_room_for_push(workspace_id, &room)?;
        let (link, entry) = self
            .mark_room_dirty(workspace_id, &room)
            .ok_or_else(pending)?;
        wait_for_push(rt, timeout_ms, async move {
            let res = {
                let _guard = entry.lock.lock().await;
                if link.cancel.is_cancelled() || link.auth.is_revoked() {
                    Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Remote workspace link is unavailable",
                    ))
                } else {
                    coord
                        .push_room_delta_locked(&ws_owned, &room, &entry, &link)
                        .await
                }
            };
            if let Err(ref err) = res {
                coord.maybe_schedule_room_push_retry(&ws_owned, &room, &entry, &link, err);
            }
            res
        })
    }

    pub(super) fn is_session_deleted_in_meta(&self, workspace_id: &str, session_id: &str) -> bool {
        let doc_id = format!("session-{session_id}");
        self.ctx
            .sync_port
            .is_meta_doc_deleted(&lody_ports::WorkspaceId(workspace_id.to_string()), &doc_id)
            .unwrap_or(false)
    }

    /// The stream a workspace-bundle room lives in, and whether it is a Flock. `None` for Roost
    /// history, which has its own transport.
    fn bundle_room_url(
        &self,
        base: &str,
        workspace_id: &str,
        room: &lody_ports::DataPlaneRoom,
    ) -> PortResult<Option<(String, bool)>> {
        let target = match room {
            lody_ports::DataPlaneRoom::Meta => {
                (self.meta_url_for_workspace(base, workspace_id), true)
            }
            lody_ports::DataPlaneRoom::Doc { doc_id } => {
                let url = if let Some(sid) = doc_id.strip_prefix("session-")
                    && !doc_id.starts_with("session-comment-")
                {
                    self.session_doc_url_for_workspace(base, workspace_id, sid)
                } else if let Some(sched_id) = doc_id.strip_prefix("schedule-") {
                    self.schedule_doc_url_for_workspace(base, workspace_id, sched_id)
                } else if doc_id.starts_with("today-") {
                    self.today_doc_url(base, workspace_id, doc_id)?
                } else {
                    let bucket = self.workspace_bucket_id(workspace_id);
                    let stream_id = if let Some(tid) = doc_id.strip_prefix("task-") {
                        format!("{workspace_id}:t:{tid}")
                    } else if let Some(pid) = doc_id.strip_prefix("preview-comment-") {
                        format!("{workspace_id}:pc:{pid}")
                    } else {
                        doc_id.clone()
                    };
                    crate::loro_streams::durable_stream_url_in_bucket(base, bucket, &stream_id)?
                };
                (url, false)
            }
            lody_ports::DataPlaneRoom::FlockDoc { flock_doc_id } => {
                let url = if let Some(mid) = flock_doc_id
                    .strip_prefix(&format!("{workspace_id}:mf:"))
                    .filter(|s| !s.is_empty())
                {
                    self.machine_flock_url_for_workspace(base, workspace_id, mid)
                } else if *flock_doc_id == format!("{workspace_id}:sr") {
                    self.schedule_registry_url_for_workspace(base, workspace_id)
                } else {
                    let bucket = self.workspace_bucket_id(workspace_id);
                    crate::loro_streams::durable_stream_url_in_bucket(base, bucket, flock_doc_id)?
                };
                (url, true)
            }
            lody_ports::DataPlaneRoom::RoostStream { .. } => return Ok(None),
        };
        Ok(Some(target))
    }

    pub(super) fn sync_bundle_room_for_read_blocking_on(
        self: &Arc<Self>,
        rt: &tokio::runtime::Handle,
        workspace_id: &str,
        room: lody_ports::DataPlaneRoom,
        timeout_ms: u64,
    ) -> PortResult<()> {
        let Some(link) = self.workspace_link_for(workspace_id) else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Remote workspace link is unavailable",
            ));
        };
        let snap = link.auth.current()?;
        let Some((url, is_flock)) =
            self.bundle_room_url(&snap.gateway_base_url, workspace_id, &room)?
        else {
            return Ok(());
        };
        let entry = self.register_room_entry(workspace_id, room.clone(), url, is_flock, false);
        let done = Arc::new((
            Mutex::new(None::<PortResult<()>>),
            parking_lot::Condvar::new(),
        ));
        let done_cb = Arc::clone(&done);
        let coord = Arc::clone(self);
        let ws_owned = workspace_id.to_string();
        rt.spawn(async move {
            let res = coord
                .bootstrap_room_from_remote(&ws_owned, &room, &entry, &link)
                .await
                .map(|_| ());
            let mut g = done_cb.0.lock();
            *g = Some(res);
            done_cb.1.notify_all();
        });
        let mut guard = done.0.lock();
        if guard.is_none()
            && done
                .1
                .wait_for(&mut guard, std::time::Duration::from_millis(timeout_ms))
                .timed_out()
        {
            return Err(PortError::retryable(
                "Timed out waiting for room sync before export",
                None,
            ));
        }
        guard.take().unwrap_or(Ok(()))
    }
}

fn wait_for_push(
    rt: &tokio::runtime::Handle,
    timeout_ms: u64,
    push: impl Future<Output = PortResult<()>> + Send + 'static,
) -> PortResult<()> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    rt.spawn(async move { drop(tx.send(push.await)) });
    rx.recv_timeout(std::time::Duration::from_millis(timeout_ms))
        .unwrap_or_else(|_| {
            Err(PortError::retryable(
                "Timed out waiting for workspace synchronization",
                None,
            ))
        })
}
