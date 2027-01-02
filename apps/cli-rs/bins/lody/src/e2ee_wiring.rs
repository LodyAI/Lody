//! Host composition & wiring for connected E2EE daemon lifecycle, keyrings,
//! Red Line 5 SQLite wipe fence / journal / derivation quota, and encrypted `lody-ec` RPCs.

#![forbid(unsafe_code)]

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_app::{ApplicationService, LocalE2eeControlPort, RemoteE2eeRpcEnvelope};
use lody_backend::{
    BadPendingWipeMarker, CloudSyncBridge, ControllerCustodyMode, E2eeKeyringBridgePort,
    E2eeMachineControllerConfig, E2eeMachineLifecycleController, E2eePendingWipeRecord,
    E2eePluginCustodyHook, E2eeRemovedTombstone, E2eeRpcEnvelope, E2eeRpcLiveMode,
    E2eeRpcRequestHandler, E2eeRpcTokenSource, E2eeStreamsRpcTransport, E2eeWipeFencePort,
    E2eeWorkspaceAccessProvider, LocalFsE2eeWipeFence, ServerProfile,
    WorkspaceAccessRpcTokenSource, load_server_bearer_token,
    load_server_bearer_token_for_flat_layout, load_server_profile,
};
use lody_core::e2ee::ledger_authority::LedgerAuthority;
use lody_core::e2ee::rpc_secret::{
    E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES, E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES,
    E2eeRpcLane, e2ee_code_collab_v3_response_envelope_bytes,
    e2ee_code_collab_v3_sealed_envelope_bytes, e2ee_rpc_policy, is_code_collab_v3_e2ee_method,
};
use lody_core::{MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4};
use lody_engine::LoroEngineHub;
use lody_engine::e2ee_keyring::{
    HubKeyringAdapter, HubKeyringSigner, HubKeyringState, KeyringOwner,
};
use lody_env::HostEnv;
use lody_ports::{
    BackendNetworkPolicy, CANONICAL_LODY_CLOUD_ORIGIN, ClockPort, MachineId, PortError,
    PortErrorKind, PortResult, WorkspaceId,
};
use lody_runtime::e2ee_gateway::{
    ContinuationSourceTurn, DaemonE2eeBusinessRpcExecutor, E2eeBusinessRpcExecutor,
    E2eeLocalProjectControlPort, HumanExecutionRoot, JournaledRpc, LedgerE2eeWorkspaceTrust,
    MachineKeyProvider, MachineSharingReadPort, MemberDerivationReservation,
    REALTIME_CLOCK_SKEW_LIMIT_MS, RealtimeClaimPermit, RealtimeClaimResult, RealtimeJournalRecord,
    RealtimeJournalRequest, RealtimeJournalState, RealtimeRequestKey, VerifiedLedgerSnapshot,
    VerifiedLedgerSnapshotSource, VerifiedWorkspaceLifecycle,
};
use lody_runtime::{
    ContinuationProvenancePort, DaemonRuntime, E2eeWorkspaceTrustPort, MemberDerivationQuota,
    MemberDerivationQuotaStorePort, RealtimeJournal, RealtimeJournalStorePort,
};
use lody_sqlite::{
    E2eeWipeFenceStore, MemberDerivationQuotaReservation, MemberDerivationScope,
    RealtimeJournalClaimOutcome, RealtimeJournalClaimRequest, RealtimeJournalEntry,
    RealtimeJournalEntryState, RealtimeJournalKey, RemovedTombstone,
    SqliteMemberDerivationQuotaStore, SqliteRealtimeJournalStore,
};
use lody_telemetry::ResultObserveExt as _;
use lody_telemetry::serde_json::{self, Value, json};
use loro_e2ee::NamespaceKeyringState;
use loro_e2ee::loro_e2ee_core::content::{
    CONTENT_NONCE_BYTES, ContentError, ContentErrorKind, ContentPurpose, derive_content_key_v1,
    open_content_v1, parse_p384_signing_key, seal_content_v1_with_nonce,
};
use loro_e2ee_core::protocol::ledger::Role;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

#[cfg(all(feature = "dev-custody", not(debug_assertions)))]
compile_error!("dev-custody must never be enabled in release builds");

const E2EE_REALTIME_JOURNAL_DB: &str = "e2ee-realtime-journal.db";
const E2EE_DERIVATION_QUOTA_DB: &str = "e2ee-derivation-quota.db";

/// Holds all wired E2EE components for a composed [`DaemonRuntime`].
pub struct WiredE2eeBundle {
    pub controller: Arc<E2eeMachineLifecycleController>,
    pub keyring_bridge: Arc<HubKeyringBridgeAdapter>,
    pub trust: Arc<dyn E2eeWorkspaceTrustPort>,
    pub realtime_journal: Arc<RealtimeJournal>,
    pub quota: Arc<MemberDerivationQuota>,
    pub local_control: Arc<dyn LocalE2eeControlPort>,
    network: BackendNetworkPolicy,
    machine_id: String,
    daemon_data_dir: PathBuf,
    home_dir: String,
    business_rpc_executor: Mutex<Option<Arc<dyn E2eeBusinessRpcExecutor>>>,
    clock: Arc<dyn ClockPort>,
}

struct ControllerEncryptedPluginRootResolver {
    controller: Arc<E2eeMachineLifecycleController>,
    gateway: Arc<lody_runtime::e2ee_gateway::E2eeRemoteRpcGateway>,
    tokio: tokio::runtime::Handle,
}

impl lody_runtime::EncryptedPluginRootResolver for ControllerEncryptedPluginRootResolver {
    fn encrypted_plugin_root(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<std::path::PathBuf>> {
        self.controller
            .active_encrypted_plugin_root(&workspace_id.0)
    }

    fn verify_declared_workflow_grant(
        &self,
        check: &lody_runtime::DeclaredWorkflowGrantCheck<'_>,
    ) -> PortResult<bool> {
        self.tokio.block_on(
            lody_runtime::e2ee_workflow_grant::verify_declared_workflow_grant_via_gateway(
                &self.gateway,
                check,
            ),
        )
    }
}

struct RuntimePluginCustodyHook {
    runtime: Weak<DaemonRuntime>,
}

impl E2eePluginCustodyHook for RuntimePluginCustodyHook {
    fn on_workspace_stopped(&self, workspace_id: &str) {
        if let Some(runtime) = self.runtime.upgrade() {
            runtime.stop_encrypted_workspace_plugins(&WorkspaceId(workspace_id.to_string()));
        }
    }

    fn on_workspace_erased(&self, workspace_id: &str, plugin_root: &std::path::Path) {
        if let Some(runtime) = self.runtime.upgrade() {
            drop(runtime.erase_encrypted_workspace_plugins(
                &WorkspaceId(workspace_id.to_string()),
                plugin_root,
            ));
        }
    }
}

struct EntryLocalProjectControlAdapter {
    host: lody_entry::ProjectControlHost,
}

impl E2eeLocalProjectControlPort for EntryLocalProjectControlAdapter {
    fn execute_encrypted_project_control(
        &self,
        caller: &lody_ports::VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: &serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        let host = self.host.clone();
        let caller = caller.clone();
        let ws = workspace_id.clone();
        let payload = params.clone();
        block_on_controller_fut(async move {
            lody_entry::execute_encrypted_project_control(host, caller, &ws, &payload).await
        })
    }
}

impl WiredE2eeBundle {
    /// Creates all connected E2EE adapters before `open_standard_daemon_host!` so `LedgerE2eeWorkspaceTrust`
    /// and `e2ee_remote_control_enabled: true` are injected directly into [`DaemonRuntime`] at construction.
    pub fn prepare(
        host_env: &HostEnv,
        effective_data_dir: &Path,
        machine_id: impl Into<String>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        let network = build_network_policy(host_env);
        let (profile, has_persisted_profile) = resolve_profile_with_source(host_env, &network)?;
        let cli_token = load_daemon_cli_token(
            &host_env.data_dir,
            effective_data_dir,
            &profile,
            host_env.platform == lody_env::InstallationPlatform::Cloud,
            has_persisted_profile,
        );
        Self::prepare_with_profile_and_token(
            host_env,
            effective_data_dir,
            machine_id,
            profile,
            cli_token,
            clock,
        )
    }

    /// An explicit pairing only uses the device grant, even if a CLI login exists.
    pub fn prepare_paired(
        host_env: &HostEnv,
        effective_data_dir: &Path,
        machine_id: impl Into<String>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        let profile = resolve_profile(host_env, &build_network_policy(host_env))?;
        Self::prepare_with_profile_and_token(
            host_env,
            effective_data_dir,
            machine_id,
            profile,
            None,
            clock,
        )
    }

    /// Creates all connected E2EE adapters using an explicit [`ServerProfile`] and optional
    /// CLI API key (without reading persisted `server-profile.json` or `credentials.json`).
    pub fn prepare_with_profile_and_token(
        host_env: &HostEnv,
        effective_data_dir: &Path,
        machine_id: impl Into<String>,
        mut profile: ServerProfile,
        cli_token: Option<String>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        let machine_id = machine_id.into();
        let env_network = build_network_policy(host_env);
        if profile
            .network
            .custom_ca_bundle_path
            .as_ref()
            .is_none_or(|p| p.as_os_str().is_empty())
        {
            profile.network.custom_ca_bundle_path = env_network.custom_ca_bundle_path.clone();
        }
        if profile.network.https_proxy.is_none() {
            profile.network.https_proxy = env_network.https_proxy.clone();
        }
        if profile.network.no_proxy.is_empty() {
            profile.network.no_proxy = env_network.no_proxy.clone();
        }
        let network = profile.network.clone();
        let custody_mode = resolve_custody_mode(host_env);

        let keyring_bridge = Arc::new(HubKeyringBridgeAdapter::deferred(
            LocalFsE2eeWipeFence::new(effective_data_dir),
        ));
        let wipe_fence_store = Arc::new(E2eeWipeFenceStore::new(effective_data_dir));
        let wipe_fence: Arc<dyn E2eeWipeFencePort> =
            Arc::new(SqliteWipeFenceAdapter::new(wipe_fence_store));

        let mut cfg = E2eeMachineControllerConfig::new(
            profile,
            effective_data_dir.to_path_buf(),
            machine_id.clone(),
            Arc::clone(&clock),
        );
        cfg.custody_mode = custody_mode;
        cfg.cli_token = cli_token;
        cfg.keyring_bridge = Arc::clone(&keyring_bridge) as Arc<dyn E2eeKeyringBridgePort>;
        cfg.wipe_fence = wipe_fence;
        if host_env.e2ee_dev_custody {
            cfg.e2ee_wiping_barrier_file = host_env.e2ee_wiping_barrier_file.clone();
        }

        let controller = Arc::new(E2eeMachineLifecycleController::new(cfg)?);
        let trust_adapter = Arc::new(ControllerLedgerTrustAdapter::new(Arc::clone(&controller)));
        let trust: Arc<dyn E2eeWorkspaceTrustPort> = Arc::new(LedgerE2eeWorkspaceTrust::new(
            MachineId(machine_id.clone()),
            Arc::clone(&trust_adapter) as Arc<dyn VerifiedLedgerSnapshotSource>,
            Arc::clone(&trust_adapter) as Arc<dyn MachineKeyProvider>,
            Some(Arc::clone(&trust_adapter) as Arc<dyn MachineSharingReadPort>),
        ));

        let journal_store = Arc::new(SqliteJournalPortAdapter::open(
            effective_data_dir.join(E2EE_REALTIME_JOURNAL_DB),
        )?);
        let realtime_journal = Arc::new(RealtimeJournal::new(journal_store));

        let quota_store = Arc::new(SqliteQuotaPortAdapter::open(
            effective_data_dir.join(E2EE_DERIVATION_QUOTA_DB),
        )?);
        let provenance = Arc::new(ControllerProvenanceAdapter::new(
            Arc::clone(&controller),
            Arc::clone(&trust),
            Arc::clone(&keyring_bridge),
            MachineId(machine_id.clone()),
        ));
        let quota = Arc::new(MemberDerivationQuota::new(
            MachineId(machine_id.clone()),
            quota_store,
            provenance,
        ));

        let local_control: Arc<dyn LocalE2eeControlPort> = Arc::new(
            ControllerLocalControlAdapter::new(Arc::clone(&controller), Arc::clone(&clock)),
        );

        let daemon_data_dir = host_env.data_dir.clone();
        let home_dir = host_env
            .home_dir
            .clone()
            .unwrap_or_else(|| daemon_data_dir.clone())
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            controller,
            keyring_bridge,
            trust,
            realtime_journal,
            quota,
            local_control,
            network,
            machine_id,
            daemon_data_dir,
            home_dir,
            business_rpc_executor: Mutex::new(None),
            clock,
        })
    }

    /// Completes post-runtime binding (`HubKeyringAdapter`, `LocalE2eeControlPort`, `RealtimeJournal`,
    /// `MemberDerivationQuota`, `CloudSyncBridge`), restores persisted E2EE workspaces (running
    /// `resume_pending_wipes()` first), and enables remote control.
    pub async fn bind_and_restore(
        &self,
        runtime: &Arc<DaemonRuntime>,
        engine_hub: Arc<LoroEngineHub>,
        cloud_bridge: Option<&Arc<CloudSyncBridge>>,
    ) -> Vec<String> {
        self.bind_and_restore_selected(runtime, engine_hub, cloud_bridge, None)
            .await
    }

    pub async fn bind_and_restore_selected(
        &self,
        runtime: &Arc<DaemonRuntime>,
        engine_hub: Arc<LoroEngineHub>,
        cloud_bridge: Option<&Arc<CloudSyncBridge>>,
        selected: Option<(&str, &str)>,
    ) -> Vec<String> {
        let private_keys: Arc<dyn lody_ports::PrivateRoomKeys> = Arc::clone(&self.controller) as _;
        engine_hub.set_private_room_keys(KeyringOwner::Machine, &private_keys);
        self.keyring_bridge.attach_hub(engine_hub);
        self.keyring_bridge.attach_runtime(runtime);
        let service = Arc::clone(runtime) as Arc<dyn ApplicationService>;
        let project_control: Arc<dyn E2eeLocalProjectControlPort> =
            Arc::new(EntryLocalProjectControlAdapter {
                host: lody_entry::ProjectControlHost {
                    service: Arc::clone(&service),
                    data_dir: self.daemon_data_dir.clone(),
                    home_dir: self.home_dir.clone(),
                    machine_id: self.machine_id.clone(),
                },
            });
        let executor: Arc<dyn E2eeBusinessRpcExecutor> = Arc::new(
            DaemonE2eeBusinessRpcExecutor::new(
                service,
                runtime.code_collab_rpc(),
                MachineId(self.machine_id.clone()),
                Some(self.daemon_data_dir.clone()),
            )
            .with_local_project_control(project_control),
        );
        runtime
            .e2ee_gateway()
            .set_business_rpc_executor(Arc::clone(&executor));
        *self.business_rpc_executor.lock() = Some(executor);
        runtime.set_encrypted_plugin_root_resolver(Arc::new(
            ControllerEncryptedPluginRootResolver {
                controller: Arc::clone(&self.controller),
                gateway: runtime.e2ee_gateway(),
                tokio: tokio::runtime::Handle::current(),
            },
        ));
        self.controller
            .set_plugin_custody_hook(Arc::new(RuntimePluginCustodyHook {
                runtime: Arc::downgrade(runtime),
            }));
        runtime.set_local_e2ee_control(Arc::clone(&self.local_control));
        runtime.set_realtime_journal(Arc::clone(&self.realtime_journal));
        runtime.set_member_derivation_quota(Arc::clone(&self.quota));
        runtime.set_e2ee_remote_control_enabled(true);
        if let Some(bridge) = cloud_bridge {
            let provider = Arc::clone(&self.controller) as Arc<dyn E2eeWorkspaceAccessProvider>;
            bridge.set_e2ee_provider(Some(provider));
        }
        self.controller.restore_selected_workspaces(selected).await
    }

    /// Synchronous counterpart to [`Self::bind_and_restore`] for `StorageOnly` oneshots (e.g. `lody pair --offer`).
    pub fn bind_and_restore_sync(
        &self,
        runtime: &Arc<DaemonRuntime>,
        engine_hub: Arc<LoroEngineHub>,
        cloud_bridge: Option<&Arc<CloudSyncBridge>>,
    ) -> PortResult<Vec<String>> {
        block_on_controller_fut(async move {
            Ok(self
                .bind_and_restore(runtime, engine_hub, cloud_bridge)
                .await)
        })
    }

    /// Spawns a cancellation-coupled background supervisor running `E2eeStreamsRpcTransport` loops
    /// on `lody-ec` for every active unlocked E2EE workspace, draining all workers on `shutdown`.
    pub fn start_streams_rpc_supervisor(
        &self,
        runtime: Arc<DaemonRuntime>,
        live_mode: E2eeRpcLiveMode,
        shutdown: CancellationToken,
    ) -> PortResult<JoinHandle<()>> {
        let access_provider = Arc::clone(&self.controller) as Arc<dyn E2eeWorkspaceAccessProvider>;
        let token_source: Arc<dyn E2eeRpcTokenSource> =
            Arc::new(WorkspaceAccessRpcTokenSource(access_provider));
        let transport = Arc::new(E2eeStreamsRpcTransport::new(
            &self.network,
            Arc::clone(&self.clock),
            token_source,
        )?);
        let e2ee_v3_snapshot = runtime.e2ee_code_collab_v3_context_snapshot();
        let publisher_runtime = Arc::clone(&runtime);
        let handler: Arc<dyn E2eeRpcRequestHandler> = Arc::new(RealtimeRpcStreamHandler {
            controller: Arc::clone(&self.controller),
            runtime,
            journal: Arc::clone(&self.realtime_journal),
            clock: Arc::clone(&self.clock),
        });
        let controller = Arc::clone(&self.controller);
        let keyring_bridge = Arc::clone(&self.keyring_bridge);
        let sync_controller = Arc::clone(&self.controller);
        let sync_shutdown = shutdown.clone();
        let clock = Arc::clone(&self.clock);
        let machine_id = self.machine_id.clone();

        Ok(lody_task_scope::spawn_tracked_named(
            "lody.e2ee_supervisor",
            async move {
                let private_controller = Arc::clone(&controller);
                let private_shutdown = sync_shutdown.clone();
                let private_handle = lody_task_scope::spawn_tracked_named(
                    "lody.e2ee_private_refresh",
                    async move {
                        let mut ticks = tokio::time::interval(std::time::Duration::from_secs(60));
                        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                        loop {
                            tokio::select! {
                                () = private_shutdown.cancelled() => break,
                                _ = ticks.tick() => {
                                    for ws in private_controller.list_managed_workspace_ids() {
                                        let result = tokio::time::timeout(
                                            std::time::Duration::from_secs(30),
                                            private_controller.refresh_private_rooms(&ws),
                                        ).await;
                                        if !matches!(result, Ok(Ok(()))) {
                                            lody_telemetry::tracing::debug!("private sharing refresh pending");
                                        }
                                    }
                                }
                            }
                        }
                    },
                );
                let sync_handle = lody_task_scope::spawn_tracked_named(
                    "lody.e2ee_periodic_sync",
                    async move {
                        let mut interval =
                            tokio::time::interval(std::time::Duration::from_millis(1500));
                        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                        loop {
                            tokio::select! {
                                () = sync_shutdown.cancelled() => break,
                                _ = interval.tick() => {
                                    let ws_ids = sync_controller.list_managed_workspace_ids();
                                    for ws_id in ws_ids {
                                        if sync_shutdown.is_cancelled() {
                                            break;
                                        }
                                        let state = sync_controller.mount_state(&ws_id);
                                        if state.wants_periodic_sync()
                                            && let Err(sync_err) = sync_controller.sync_workspace_e2ee(&ws_id).await
                                        {
                                            lody_telemetry::tracing::debug!(workspace_id = %ws_id, error = %sync_err, "e2ee periodic workspace sync failed");
                                        }
                                    }
                                }
                            }
                        }
                    },
                );
                run_streams_supervisor(
                    controller,
                    CodeCollabV3Publisher {
                        bridge: keyring_bridge,
                        snapshot: e2ee_v3_snapshot,
                        runtime: publisher_runtime,
                    },
                    transport,
                    handler,
                    clock,
                    machine_id,
                    live_mode,
                    shutdown,
                )
                .await;
                private_handle.abort();
                if let Err(join_err) = sync_handle.await {
                    lody_telemetry::tracing::debug!(error = %join_err, "e2ee workspace sync supervisor join failed");
                }
            },
        ))
    }
}

/// Resolves custody mode strictly: `DeterministicDev` only when compiled with `dev-custody` AND
/// `host_env.e2ee_dev_custody == true`; otherwise production [`ControllerCustodyMode::OsOrFile`].
pub fn resolve_custody_mode(host_env: &HostEnv) -> ControllerCustodyMode {
    #[cfg(feature = "dev-custody")]
    if host_env.e2ee_dev_custody {
        return ControllerCustodyMode::DeterministicDev;
    }
    let _flag = host_env.e2ee_dev_custody;
    ControllerCustodyMode::OsOrFile
}

pub(crate) fn build_network_policy(host_env: &HostEnv) -> BackendNetworkPolicy {
    BackendNetworkPolicy {
        custom_ca_bundle_path: crate::env_ca_bundle_path(host_env),
        https_proxy: host_env.https_proxy.clone(),
        no_proxy: host_env.no_proxy.clone(),
        ..BackendNetworkPolicy::default()
    }
}

fn same_data_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn load_daemon_cli_token(
    base_data_dir: &Path,
    effective_data_dir: &Path,
    profile: &ServerProfile,
    is_cloud_platform: bool,
    has_persisted_profile: bool,
) -> Option<String> {
    if is_cloud_platform
        && !has_persisted_profile
        && same_data_dir(base_data_dir, effective_data_dir)
    {
        load_server_bearer_token_for_flat_layout(base_data_dir, profile)
    } else {
        load_server_bearer_token(base_data_dir, profile)
    }
}

fn resolve_profile(
    host_env: &HostEnv,
    network: &BackendNetworkPolicy,
) -> PortResult<ServerProfile> {
    resolve_profile_with_source(host_env, network).map(|(profile, _)| profile)
}

fn resolve_profile_with_source(
    host_env: &HostEnv,
    network: &BackendNetworkPolicy,
) -> PortResult<(ServerProfile, bool)> {
    if let Some(mut profile) = load_server_profile(&host_env.data_dir)? {
        if profile.network.custom_ca_bundle_path.is_none() {
            profile.network.custom_ca_bundle_path = network.custom_ca_bundle_path.clone();
        }
        return Ok((profile, true));
    }
    let profile = resolve_profile_from_env_or_canonical(host_env, network)?;
    Ok((profile, false))
}

pub(crate) fn resolve_profile_from_env_or_canonical(
    host_env: &HostEnv,
    network: &BackendNetworkPolicy,
) -> PortResult<ServerProfile> {
    fn trim_opt(opt: &Option<String>) -> Option<&str> {
        opt.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }
    let server_url = trim_opt(&host_env.server_url);
    let auth_url = trim_opt(&host_env.auth_url);
    let auth_site_url = trim_opt(&host_env.auth_site_url);
    let streams_url = trim_opt(&host_env.loro_streams_base_url);

    let origin = server_url
        .or(auth_url)
        .or(auth_site_url)
        .unwrap_or(CANONICAL_LODY_CLOUD_ORIGIN);
    let control_origin = auth_url.unwrap_or(origin);
    let auth_origin = auth_site_url.unwrap_or(control_origin);
    let streams_origin = streams_url.unwrap_or(origin);
    let streams_is_http = streams_origin.split_once("://").is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
    });
    let blob_origin = server_url.filter(|url| {
        url.trim_end_matches('/') != control_origin.trim_end_matches('/') || !streams_is_http
    });
    let mut discovery = json!({
        "schemaVersion": 1,
        "instanceId": "default",
        "controlApiUrl": control_origin,
        "streamsSyncUrl": streams_origin,
        "authIssuerUrl": auth_origin
    });
    if let Some(blob_origin) = blob_origin {
        discovery["blobServiceUrl"] = json!(blob_origin);
    }
    let discovery_json = discovery.to_string();
    ServerProfile::from_discovery_json(origin, &discovery_json, network.clone())
}

// ---------------------------------------------------------------------------
// 1. HubKeyringBridgeAdapter (`LoroEngineHub` + `HubKeyringAdapter` -> `E2eeKeyringBridgePort`)
// ---------------------------------------------------------------------------

/// Bridges the lifecycle controller to the hub keyring and legacy migration keys.
pub struct HubKeyringBridgeAdapter {
    adapter: OnceLock<(Arc<LoroEngineHub>, HubKeyringAdapter)>,
    runtime: OnceLock<Weak<DaemonRuntime>>,
    _fallback_fence: LocalFsE2eeWipeFence,
}

impl HubKeyringBridgeAdapter {
    pub fn new(hub: Arc<LoroEngineHub>, fallback_fence: LocalFsE2eeWipeFence) -> Self {
        let bridge = Self::deferred(fallback_fence);
        bridge.attach_hub(hub);
        bridge
    }

    pub fn deferred(fallback_fence: LocalFsE2eeWipeFence) -> Self {
        Self {
            adapter: OnceLock::new(),
            runtime: OnceLock::new(),
            _fallback_fence: fallback_fence,
        }
    }

    pub fn attach_runtime(&self, runtime: &Arc<DaemonRuntime>) {
        if self.runtime.set(Arc::downgrade(runtime)).is_err() {
            lody_telemetry::tracing::debug!("HubKeyringBridgeAdapter runtime already attached");
        }
    }

    fn require_hub(&self) -> PortResult<&Arc<LoroEngineHub>> {
        self.adapter
            .get()
            .map(|(hub, _)| hub)
            .ok_or_else(|| PortError::capability_unavailable("engine keyring hub not attached"))
    }

    pub fn attach_hub(&self, hub: Arc<LoroEngineHub>) {
        let keyring = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Machine);
        if self.adapter.set((hub, keyring)).is_err() {
            lody_telemetry::tracing::debug!("HubKeyringBridgeAdapter hub already attached");
        }
    }

    pub fn engine_hub(&self) -> Option<Arc<LoroEngineHub>> {
        self.adapter.get().map(|(hub, _)| Arc::clone(hub))
    }

    fn require_adapter(&self) -> PortResult<&HubKeyringAdapter> {
        self.adapter
            .get()
            .map(|(_, a)| a)
            .ok_or_else(|| PortError::capability_unavailable("engine keyring hub not attached"))
    }
}

#[async_trait]
impl E2eeKeyringBridgePort for HubKeyringBridgeAdapter {
    async fn apply_state(
        &self,
        workspace_id: &str,
        state: &NamespaceKeyringState,
    ) -> PortResult<()> {
        let adapter = self.require_adapter()?;
        let hub_state = HubKeyringState {
            genesis: state.genesis,
            content_version: state.content_version,
            admitted_writers: BTreeSet::new(),
            admitted_devices: state.admitted_devices.clone(),
            epoch_keys: state
                .epoch_keys
                .iter()
                .map(|(ep, key)| (u32::from(*ep), **key))
                .collect(),
            seal_epoch: state.seal_epoch.map(u32::from),
            local_signer: state.local_signer.as_ref().map(|s| HubKeyringSigner {
                writer: s.writer.clone(),
                device_id: s.device_id,
                signing_key: s.p384_private_key.to_vec(),
            }),
            sealing_held: state.sealing_held,
            receiving_held: state.receiving_held,
        };
        let ws = WorkspaceId(workspace_id.to_string());
        adapter.apply_state(&ws, &hub_state)?;
        if !state.receiving_held
            && !state.epoch_keys.is_empty()
            && let Some(rt) = self.runtime.get().and_then(Weak::upgrade)
        {
            rt.notify_e2ee_workspace_unlocked(&ws);
        }
        Ok(())
    }

    async fn clear_namespace(&self, workspace_id: &str) -> PortResult<()> {
        self.forget_at_rest_key(workspace_id);
        match self.adapter.get() {
            Some((_, adapter)) => adapter.clear_namespace(&WorkspaceId(workspace_id.to_string())),
            None => Ok(()),
        }
    }

    async fn drop_namespace_fail_closed(&self, workspace_id: &str) -> PortResult<()> {
        self.forget_at_rest_key(workspace_id);
        let adapter = self.require_adapter()?;
        adapter
            .drop_namespace_async(&WorkspaceId(workspace_id.to_string()))
            .await
    }

    async fn install_at_rest_key(
        &self,
        workspace_id: &str,
        key: Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        let hub = self.require_hub()?;
        hub.install_workspace_at_rest_key(
            &WorkspaceId(workspace_id.to_string()),
            lody_engine::hub::AtRestKey::from_zeroizing(key),
        )
    }

    fn forget_at_rest_key(&self, workspace_id: &str) {
        if let Some((hub, _)) = self.adapter.get() {
            hub.forget_workspace_at_rest_key(&WorkspaceId(workspace_id.to_string()));
        }
    }
}

// ---------------------------------------------------------------------------
// 2. SqliteWipeFenceAdapter (`lody-sqlite::E2eeWipeFenceStore` -> `E2eeWipeFencePort`)
// ---------------------------------------------------------------------------

pub struct SqliteWipeFenceAdapter {
    store: Arc<E2eeWipeFenceStore>,
}

impl SqliteWipeFenceAdapter {
    pub fn new(store: Arc<E2eeWipeFenceStore>) -> Self {
        Self { store }
    }
}

#[async_trait]
impl E2eeWipeFencePort for SqliteWipeFenceAdapter {
    async fn mark_pending_wipe(
        &self,
        account_id: &str,
        workspace_id: &str,
        reason: &str,
        genesis_hash: Option<&str>,
        signing_public_key: Option<&str>,
        membership_id: Option<&str>,
        marked_at_ms: u64,
    ) -> PortResult<()> {
        self.store
            .mark_pending_wipe_with_identity(
                account_id,
                &WorkspaceId(workspace_id.to_string()),
                reason,
                genesis_hash.map(ToOwned::to_owned),
                signing_public_key.map(ToOwned::to_owned),
                membership_id.map(ToOwned::to_owned),
                marked_at_ms,
            )
            .map(|_| ())
    }

    async fn list_pending_wipes(&self) -> Vec<Result<E2eePendingWipeRecord, BadPendingWipeMarker>> {
        let rows = match self.store.list_pending_wipes() {
            Ok(rows) => rows,
            Err(err) => {
                return vec![Err(BadPendingWipeMarker {
                    account_hash: None,
                    workspace_id: None,
                    error: err.message,
                })];
            }
        };
        rows.into_iter()
            .map(|entry| match entry {
                Ok(r) => Ok(E2eePendingWipeRecord {
                    account_hash: r.account_hash,
                    workspace_id: r.workspace_id.0,
                    reason: r.reason,
                    genesis_hash: r.genesis_hash,
                    signing_public_key: r.signing_public_key,
                    membership_id: r.membership_id,
                    marked_at_ms: r.marked_at_ms,
                }),
                Err(bad) => Err(BadPendingWipeMarker {
                    account_hash: bad.account_hash,
                    workspace_id: bad.workspace_id,
                    error: bad.error,
                }),
            })
            .collect()
    }

    async fn finalize_removed_tombstone(
        &self,
        account_id: &str,
        workspace_id: &str,
        tombstone: &E2eeRemovedTombstone,
    ) -> PortResult<()> {
        let converted = RemovedTombstone {
            genesis_hash: tombstone.genesis_hash.clone(),
            signing_public_key: tombstone.signing_public_key.clone(),
            membership_id: tombstone.membership_id.clone(),
            reason: tombstone.reason.clone(),
            removed_at_ms: tombstone.removed_at_ms,
        };
        self.store.finalize_removed_tombstone(
            account_id,
            &WorkspaceId(workspace_id.to_string()),
            &converted,
        )
    }

    async fn is_removed(&self, account_id: &str, workspace_id: &str) -> PortResult<bool> {
        self.store
            .is_removed(account_id, &WorkspaceId(workspace_id.to_string()))
    }

    async fn clear_removed_for_repair(
        &self,
        account_id: &str,
        workspace_id: &str,
    ) -> PortResult<bool> {
        self.store
            .clear_removed_for_repair(account_id, &WorkspaceId(workspace_id.to_string()))
    }
}

// ---------------------------------------------------------------------------
// 3. SqliteJournalPortAdapter (`SqliteRealtimeJournalStore` -> `RealtimeJournalStorePort`)
// ---------------------------------------------------------------------------

pub struct SqliteJournalPortAdapter {
    store: Arc<SqliteRealtimeJournalStore>,
    live_claims: Mutex<BTreeMap<RealtimeRequestKey, (RealtimeClaimPermit, String)>>,
}

impl SqliteJournalPortAdapter {
    pub fn open(db_path: impl AsRef<Path>) -> PortResult<Self> {
        Ok(Self {
            store: Arc::new(SqliteRealtimeJournalStore::open(db_path)?),
            live_claims: Mutex::new(BTreeMap::new()),
        })
    }

    pub fn from_store(store: Arc<SqliteRealtimeJournalStore>) -> Self {
        Self {
            store,
            live_claims: Mutex::new(BTreeMap::new()),
        }
    }

    fn to_sql_key(key: &RealtimeRequestKey) -> RealtimeJournalKey {
        RealtimeJournalKey::from_genesis_bytes(
            key.workspace_id.clone(),
            &key.genesis,
            key.target_machine_id.clone(),
            key.request_id.clone(),
        )
    }

    fn to_record(entry: RealtimeJournalEntry) -> PortResult<RealtimeJournalRecord> {
        let genesis_vec = hex::decode(&entry.key.genesis_hex).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("corrupt genesis hex: {err}"),
            )
        })?;
        let genesis: [u8; 32] = genesis_vec
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "corrupt genesis byte length"))?;
        let req_dev_vec = hex::decode(&entry.requester_device_id).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("corrupt requester_device_id hex: {err}"),
            )
        })?;
        let requester_device_id: [u8; 32] = req_dev_vec.try_into().map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "corrupt requester_device_id byte length",
            )
        })?;
        let request_digest: [u8; 32] = Sha256::digest(&entry.sealed_request_bytes).into();
        let state = match entry.state {
            RealtimeJournalEntryState::Received => RealtimeJournalState::Received,
            // Across restarts or outside live claimant, SQLite `Pending` maps to `Uncertain`.
            RealtimeJournalEntryState::Pending => RealtimeJournalState::Uncertain,
            RealtimeJournalEntryState::Completed => RealtimeJournalState::Completed {
                encrypted_outcome: entry.sealed_response_bytes.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "completed realtime journal row missing response bytes",
                    )
                })?,
            },
        };
        Ok(RealtimeJournalRecord {
            request: RealtimeJournalRequest {
                key: RealtimeRequestKey {
                    genesis,
                    workspace_id: entry.key.workspace_id,
                    target_machine_id: entry.key.target_machine_id,
                    request_id: entry.key.request_id,
                },
                requester_device_id,
                expires_at_ms: entry.expires_at_ms,
                encrypted_frame: entry.sealed_request_bytes,
            },
            request_digest,
            state,
        })
    }
}

impl RealtimeJournalStorePort for SqliteJournalPortAdapter {
    fn receive(&self, request: RealtimeJournalRequest) -> PortResult<RealtimeJournalRecord> {
        let sql_req = RealtimeJournalClaimRequest {
            key: Self::to_sql_key(&request.key),
            requester_device_id: hex::encode(request.requester_device_id),
            sealed_request_bytes: request.encrypted_frame,
            created_at_ms: request.expires_at_ms,
            expires_at_ms: request.expires_at_ms,
        };
        let entry = self.store.receive(&sql_req)?;
        Self::to_record(entry)
    }

    fn claim(
        &self,
        key: &RealtimeRequestKey,
        claim_id: String,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
    ) -> PortResult<RealtimeClaimResult> {
        let sql_key = Self::to_sql_key(key);
        match self
            .store
            .claim_received(&sql_key, &claim_id, local_now_ms, authenticated_now_ms)?
        {
            RealtimeJournalClaimOutcome::Claimed(_) => {
                let permit = RealtimeClaimPermit::new(key.clone(), claim_id.clone());
                self.live_claims
                    .lock()
                    .insert(key.clone(), (permit.clone(), claim_id));
                Ok(RealtimeClaimResult::Claimed(permit))
            }
            RealtimeJournalClaimOutcome::Pending(entry)
            | RealtimeJournalClaimOutcome::Completed(entry) => {
                Ok(RealtimeClaimResult::Existing(Self::to_record(entry)?))
            }
            RealtimeJournalClaimOutcome::Expired(entry) => {
                Ok(RealtimeClaimResult::Expired(Self::to_record(entry)?))
            }
        }
    }

    fn finish(
        &self,
        permit: &RealtimeClaimPermit,
        encrypted_outcome: Vec<u8>,
    ) -> PortResult<RealtimeJournalRecord> {
        let claim_id = self
            .live_claims
            .lock()
            .get(permit.key())
            .and_then(|(expected, id)| (expected == permit).then(|| id.clone()))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_permit_invalid: only the original live claimant may finish",
                )
            })?;
        let sql_key = Self::to_sql_key(permit.key());
        let completed = self
            .store
            .complete_with_claim(&sql_key, &claim_id, &encrypted_outcome)?;
        {
            let mut claims = self.live_claims.lock();
            if claims
                .get(permit.key())
                .is_some_and(|(expected, _)| expected == permit)
            {
                claims.remove(permit.key());
            }
        }
        Self::to_record(completed)
    }

    fn read(&self, key: &RealtimeRequestKey) -> PortResult<Option<RealtimeJournalRecord>> {
        let sql_key = Self::to_sql_key(key);
        match self.store.load(&sql_key)? {
            Some(entry) => Ok(Some(Self::to_record(entry)?)),
            None => Ok(None),
        }
    }
}

// ---------------------------------------------------------------------------
// 4. SqliteQuotaPortAdapter (`SqliteMemberDerivationQuotaStore` -> `MemberDerivationQuotaStorePort`)
// ---------------------------------------------------------------------------

pub struct SqliteQuotaPortAdapter {
    store: Arc<SqliteMemberDerivationQuotaStore>,
}

impl SqliteQuotaPortAdapter {
    pub fn open(db_path: impl AsRef<Path>) -> PortResult<Self> {
        Ok(Self {
            store: Arc::new(SqliteMemberDerivationQuotaStore::open(db_path)?),
        })
    }

    pub fn from_store(store: Arc<SqliteMemberDerivationQuotaStore>) -> Self {
        Self { store }
    }

    fn to_scope(res: &MemberDerivationReservation) -> MemberDerivationScope {
        // Composite root_turn_id includes session_id so distinct session buckets stay separate
        // while keeping SqliteMemberDerivationQuotaStore keys compact and deterministic.
        let scoped_turn = format!("{}:{}", res.root.session_id, res.root.turn_id);
        MemberDerivationScope::from_genesis_bytes(
            res.root.workspace_id.clone(),
            &res.root.genesis,
            scoped_turn,
            res.target_machine_id.0.clone(),
        )
    }
}

impl MemberDerivationQuotaStorePort for SqliteQuotaPortAdapter {
    fn reserve_many(
        &self,
        reservations: &[MemberDerivationReservation],
        limit: usize,
    ) -> PortResult<()> {
        let converted: Vec<MemberDerivationQuotaReservation> = reservations
            .iter()
            .map(|r| {
                MemberDerivationQuotaReservation::new(Self::to_scope(r), r.input_id.clone(), 1)
                    .with_root_session_id(r.root.session_id.clone())
                    .with_target_machine_id(r.target_machine_id.0.clone())
            })
            .collect();
        self.store.reserve_many(&converted, limit)
    }

    fn release(&self, reservation: &MemberDerivationReservation) -> PortResult<bool> {
        self.store
            .release(&Self::to_scope(reservation), &reservation.input_id)
    }
}

pub struct ControllerProvenanceAdapter {
    controller: Arc<E2eeMachineLifecycleController>,
    trust: Arc<dyn E2eeWorkspaceTrustPort>,
    keyring_bridge: Arc<HubKeyringBridgeAdapter>,
    machine_id: MachineId,
}

impl ControllerProvenanceAdapter {
    pub fn new(
        controller: Arc<E2eeMachineLifecycleController>,
        trust: Arc<dyn E2eeWorkspaceTrustPort>,
        keyring_bridge: Arc<HubKeyringBridgeAdapter>,
        machine_id: MachineId,
    ) -> Self {
        Self {
            controller,
            trust,
            keyring_bridge,
            machine_id,
        }
    }

    fn verify_stored_turn_intent(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        session_id: &str,
        turn_id: &str,
        entry: &Value,
        require_member_message: bool,
    ) -> PortResult<Option<lody_runtime::E2eeLedgerDeviceRecord>> {
        Ok(lody_runtime::verify_stored_turn_intent(
            self.trust.as_ref(),
            workspace_id,
            genesis,
            &self.machine_id,
            session_id,
            turn_id,
            entry,
            require_member_message,
        )?
        .map(|verified| verified.device))
    }
}

const MAX_DERIVED_PROVENANCE_HOPS: usize = 32;

impl ContinuationProvenancePort for ControllerProvenanceAdapter {
    fn resolve_human_root(
        &self,
        workspace_id: &WorkspaceId,
        source: &ContinuationSourceTurn,
    ) -> PortResult<Option<HumanExecutionRoot>> {
        let Some(snap) = self
            .controller
            .verified_ledger_snapshot_sync(&workspace_id.0)?
        else {
            return Ok(None);
        };
        if !snap.mount_state.allows_reads() {
            return Ok(None);
        }
        let Some(hub) = self.keyring_bridge.engine_hub() else {
            return Ok(None);
        };
        let mut current_session = source.session_id.clone();
        let mut current_turn = source.turn_id.clone();
        let mut visited = BTreeSet::new();

        for _ in 0..MAX_DERIVED_PROVENANCE_HOPS {
            if !visited.insert((current_session.clone(), current_turn.clone())) {
                return Ok(None);
            }
            let Some(entry) = hub.find_session_turn_provenance_entry(
                workspace_id,
                &current_session,
                &current_turn,
            )?
            else {
                return Ok(None);
            };
            if let Some(derived) = entry.get("derivedFrom").filter(|v| v.is_object()) {
                if self
                    .verify_stored_turn_intent(
                        workspace_id,
                        snap.ledger.genesis,
                        &current_session,
                        &current_turn,
                        &entry,
                        false,
                    )?
                    .is_none()
                {
                    return Ok(None);
                }
                let Some(next_turn) = derived
                    .get("userTurnId")
                    .or_else(|| derived.get("turnId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Ok(None);
                };
                let next_session = derived
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&current_session);
                current_session = next_session.to_string();
                current_turn = next_turn.to_string();
                continue;
            }

            let Some(device) = self.verify_stored_turn_intent(
                workspace_id,
                snap.ledger.genesis,
                &current_session,
                &current_turn,
                &entry,
                true,
            )?
            else {
                return Ok(None);
            };
            return Ok(Some(HumanExecutionRoot {
                workspace_id: workspace_id.clone(),
                genesis: snap.ledger.genesis,
                session_id: current_session,
                turn_id: current_turn,
                requester: device.user_id,
                target_machine_id: self.machine_id.clone(),
                owner: device.is_owner,
            }));
        }
        Ok(None)
    }

    fn authorize_local_project(
        &self,
        root: &HumanExecutionRoot,
        _local_project_id: Option<&str>,
    ) -> PortResult<bool> {
        let Some(snap) = self
            .controller
            .verified_ledger_snapshot_sync(&root.workspace_id.0)?
        else {
            return Ok(false);
        };
        Ok(snap.mount_state.allows_reads() && snap.ledger.genesis == root.genesis)
    }
}

// ---------------------------------------------------------------------------
// 5. ControllerLedgerTrustAdapter & ControllerLocalControlAdapter
// ---------------------------------------------------------------------------

pub struct ControllerLedgerTrustAdapter {
    controller: Arc<E2eeMachineLifecycleController>,
}

impl ControllerLedgerTrustAdapter {
    pub fn new(controller: Arc<E2eeMachineLifecycleController>) -> Self {
        Self { controller }
    }
}

#[async_trait]
impl VerifiedLedgerSnapshotSource for ControllerLedgerTrustAdapter {
    fn ledger_authority(&self) -> Arc<LedgerAuthority> {
        Arc::clone(self.controller.ledger_authority())
    }

    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        self.controller.read_latest_ledger(&workspace_id.0).await;
    }

    fn read_verified_snapshot(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<VerifiedLedgerSnapshot>> {
        let Some(snap) = self
            .controller
            .verified_ledger_snapshot_sync(&workspace_id.0)?
        else {
            return Ok(None);
        };
        let Some(ledger) = snap.ledger_view else {
            return Ok(None);
        };
        let lifecycle = match &snap.mount_state {
            lody_backend::E2eeWorkspaceMountState::Unlocked { .. } => {
                VerifiedWorkspaceLifecycle::Ready
            }
            lody_backend::E2eeWorkspaceMountState::UpgradeRequired { .. } => {
                VerifiedWorkspaceLifecycle::UpgradeRequired
            }
            lody_backend::E2eeWorkspaceMountState::RevokedWiping {
                pending_wipe_persisted: true,
                ..
            } => VerifiedWorkspaceLifecycle::PendingWipe,
            lody_backend::E2eeWorkspaceMountState::RevokedWiping { .. }
            | lody_backend::E2eeWorkspaceMountState::Removed => VerifiedWorkspaceLifecycle::Revoked,
            _ => VerifiedWorkspaceLifecycle::Locked,
        };
        Ok(Some(VerifiedLedgerSnapshot { ledger, lifecycle }))
    }
}

impl MachineKeyProvider for ControllerLedgerTrustAdapter {
    fn rpc_secret_seed(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        if self.controller.workspace_device_id(&workspace_id.0) != Some(*device_id) {
            return Ok(None);
        }
        self.controller.rpc_secret_seed(&workspace_id.0, key_id)
    }

    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        if self.controller.workspace_device_id(&workspace_id.0) != Some(*device_id) {
            return Ok(None);
        }
        self.controller.workspace_epoch_key(&workspace_id.0, epoch)
    }

    fn p384_private_scalar(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<Zeroizing<[u8; 48]>>> {
        if self.controller.workspace_device_id(&workspace_id.0) != Some(*device_id) {
            return Ok(None);
        }
        self.controller.p384_private_scalar(&workspace_id.0)
    }
}

#[async_trait]
impl MachineSharingReadPort for ControllerLedgerTrustAdapter {
    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        self.controller.read_machine_sharing_policy(scope).await
    }

    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4> {
        self.controller
            .read_machine_sharing_version(scope, revision)
            .await
    }

    fn authenticated_wall_clock_ms(&self) -> Option<u64> {
        self.controller.authenticated_server_time_ms()
    }

    async fn refresh_workspace_ledger(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.controller.sync_workspace_e2ee(&workspace_id.0).await?;
        Ok(())
    }
}

pub struct ControllerLocalControlAdapter {
    controller: Arc<E2eeMachineLifecycleController>,
    clock: Arc<dyn lody_ports::ClockPort>,
    pairing: Mutex<BTreeMap<String, usize>>,
}

// Remote claims never enter the controller's local prepared-session map. Cover the
// call itself, including custody setup, and release on failure or cancellation.
struct PairingGuard<'a> {
    adapter: &'a ControllerLocalControlAdapter,
    workspace_id: String,
}

impl Drop for PairingGuard<'_> {
    fn drop(&mut self) {
        let mut pairing = self.adapter.pairing.lock();
        if let Some(count) = pairing.get_mut(&self.workspace_id) {
            *count -= 1;
            if *count == 0 {
                pairing.remove(&self.workspace_id);
            }
        }
    }
}

fn build_uploaded_encrypted_attachment_block(
    manifest: &lody_core::e2ee::encrypted_attachment::EncryptedAttachmentManifest,
    sha256: &str,
    size_bytes: u64,
    uploaded_at: u64,
) -> Value {
    let file_id = manifest
        .parts
        .first()
        .cloned()
        .unwrap_or_else(|| manifest.resource_id.clone());
    match manifest.kind {
        lody_core::e2ee::encrypted_attachment::EncryptedAttachmentKind::Image => json!({
            "type": "image",
            "imageId": file_id,
            "fileName": manifest.file_name,
            "mimeType": manifest.mime_type,
            "sizeBytes": size_bytes,
            "transport": "r2",
            "encryption": manifest,
        }),
        lody_core::e2ee::encrypted_attachment::EncryptedAttachmentKind::File => json!({
            "type": "file",
            "fileId": file_id,
            "fileName": manifest.file_name,
            "mimeType": manifest.mime_type,
            "sizeBytes": size_bytes,
            "sha256": sha256,
            "textPreview": false,
            "transport": "r2",
            "uploadedAt": uploaded_at,
            "encryption": manifest,
        }),
    }
}

impl ControllerLocalControlAdapter {
    pub fn new(
        controller: Arc<E2eeMachineLifecycleController>,
        clock: Arc<dyn lody_ports::ClockPort>,
    ) -> Self {
        Self {
            controller,
            clock,
            pairing: Mutex::default(),
        }
    }

    fn begin_pairing(&self, workspace_id: String) -> PairingGuard<'_> {
        *self.pairing.lock().entry(workspace_id.clone()).or_default() += 1;
        PairingGuard {
            adapter: self,
            workspace_id,
        }
    }
}

impl LocalE2eeControlPort for ControllerLocalControlAdapter {
    fn handle_local_e2ee_pairing(&self, payload: Value) -> PortResult<Value> {
        let _pairing = payload
            .get("workspaceId")
            .and_then(Value::as_str)
            .map(|id| self.begin_pairing(id.to_owned()));
        let controller = Arc::clone(&self.controller);
        block_on_controller_fut(async move { controller.handle_local_pairing(payload).await })
    }

    fn handle_local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value> {
        let controller = Arc::clone(&self.controller);
        block_on_controller_fut(
            async move { controller.handle_local_reset_identity(payload).await },
        )
    }

    fn pair_remote_machine_offer(&self, offer_token: &str, json_output: bool) -> PortResult<Value> {
        use std::io::IsTerminal as _;
        let workspace_id =
            lody_core::e2ee::machine_pairing::RemoteMachineCommandV2::decode_payload(offer_token)?
                .offer
                .workspace_id;
        let _pairing = self.begin_pairing(workspace_id);
        let interactive = !json_output && std::io::stderr().is_terminal();
        let color = lody_entry::should_use_pairing_color(interactive);
        let mut printer = lody_entry::PairTerminalPrinter::new(
            std::io::stderr(),
            json_output,
            interactive,
            color,
        );
        let result = block_on_controller_fut(self.controller.pair_remote_offer_with_events(
            offer_token,
            |event| match event {
                lody_backend::PairingEvent::Connecting => printer.on_connecting(),
                lody_backend::PairingEvent::Prepared(c) => {
                    printer.on_prepared(&lody_entry::PairConfirmationView {
                        account_id: Some(c.account_id),
                        workspace_id: c.workspace_id,
                        workspace_name: c.workspace_name,
                        account_email: c.account_email,
                        machine_id: c.machine_id,
                        protection: c.protection,
                        confirmation_summary: c.confirmation_summary,
                        location: None,
                        expires_at: Some(c.expires_at),
                        now_ms: None,
                    })
                }
                lody_backend::PairingEvent::Retrying(c) => {
                    printer.on_retrying(&lody_entry::PairConfirmationView {
                        account_id: Some(c.account_id),
                        workspace_id: c.workspace_id,
                        workspace_name: c.workspace_name,
                        account_email: c.account_email,
                        machine_id: c.machine_id,
                        protection: c.protection,
                        confirmation_summary: c.confirmation_summary,
                        location: None,
                        expires_at: Some(c.expires_at),
                        now_ms: None,
                    })
                }
                lody_backend::PairingEvent::Claimed {
                    confirmation: c,
                    location,
                    expires_at,
                    now_ms,
                } => printer.on_claimed(&lody_entry::PairConfirmationView {
                    account_id: Some(c.account_id),
                    workspace_id: c.workspace_id,
                    workspace_name: c.workspace_name,
                    account_email: c.account_email,
                    machine_id: c.machine_id,
                    protection: c.protection,
                    confirmation_summary: c.confirmation_summary,
                    location: location.map(|loc| lody_entry::PairingLocationView {
                        city: loc.city.as_deref(),
                        region: loc.region.as_deref(),
                        country: loc.country.as_deref(),
                    }),
                    expires_at: Some(expires_at),
                    now_ms: Some(now_ms),
                }),
                lody_backend::PairingEvent::Admitting => printer.on_admitting(),
                lody_backend::PairingEvent::Admitted => printer.on_admitted(),
            },
        ));
        printer
            .finish()
            .log_debug_if_err("e2ee_wiring.pair_printer_finish");
        result
    }

    fn e2ee_doctor_summary(&self) -> Value {
        self.controller.doctor_summary()
    }

    fn is_workspace_encrypted(&self, workspace_id: &str) -> bool {
        self.pairing.lock().contains_key(workspace_id)
            || matches!(
                self.controller.workspace_stream_mode(workspace_id),
                lody_backend::WorkspaceStreamMode::Encrypted
            )
    }

    fn upload_encrypted_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        kind: &str,
        file_path: &std::path::Path,
        file_name: &str,
        mime_type: &str,
    ) -> PortResult<Value> {
        let controller = Arc::clone(&self.controller);
        let ws = workspace_id.to_string();
        let sid = session_id.to_string();
        let path_owned = file_path.to_path_buf();
        let name_owned = file_name.to_string();
        let mime_owned = mime_type.to_string();
        let att_kind = match kind {
            "image" => lody_core::e2ee::encrypted_attachment::EncryptedAttachmentKind::Image,
            _ => lody_core::e2ee::encrypted_attachment::EncryptedAttachmentKind::File,
        };
        let clock = Arc::clone(&self.clock);
        block_on_controller_fut(async move {
            let (manifest, sha256, size_bytes) = controller
                .upload_encrypted_attachment_file(
                    &ws,
                    &sid,
                    att_kind,
                    &path_owned,
                    &name_owned,
                    &mime_owned,
                )
                .await?;
            let uploaded_at = clock.now_epoch_ms().as_u64();
            Ok(build_uploaded_encrypted_attachment_block(
                &manifest,
                &sha256,
                size_bytes,
                uploaded_at,
            ))
        })
    }

    fn download_encrypted_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        manifest: &Value,
        dest_path: &std::path::Path,
    ) -> PortResult<Value> {
        let parsed: lody_core::e2ee::encrypted_attachment::EncryptedAttachmentManifest =
            serde_json::from_value(manifest.clone()).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid encrypted attachment manifest: {err}"),
                )
            })?;
        let controller = Arc::clone(&self.controller);
        let ws = workspace_id.to_string();
        let sid = session_id.to_string();
        let dest = dest_path.to_path_buf();
        block_on_controller_fut(async move {
            let (size_bytes, sha256) = controller
                .download_encrypted_attachment_file(&ws, &sid, &parsed, &dest)
                .await?;
            Ok(json!({
                "sizeBytes": size_bytes,
                "sha256": sha256,
                "path": dest.to_string_lossy(),
            }))
        })
    }

    fn put_today_asset_chunk(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
        ciphertext: &[u8],
    ) -> PortResult<()> {
        block_on_controller_fut(self.controller.put_today_asset_chunk(
            workspace_id,
            asset_id,
            index,
            ciphertext,
        ))
    }

    fn get_today_asset_chunk(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
    ) -> PortResult<Vec<u8>> {
        block_on_controller_fut(self.controller.get_today_asset_chunk(
            workspace_id,
            asset_id,
            index,
        ))
    }
}

fn block_on_controller_fut<F, T>(fut: F) -> PortResult<T>
where
    F: Future<Output = PortResult<T>> + Send,
    T: Send,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(|| handle.block_on(fut))
        }
        Ok(_) | Err(_) => std::thread::scope(|scope| {
            let join = scope.spawn(|| {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|err| {
                        PortError::new(
                            PortErrorKind::Unavailable,
                            format!("failed to create e2ee control tokio runtime: {err}"),
                        )
                    })?;
                rt.block_on(fut)
            });
            match join.join() {
                Ok(res) => res,
                Err(_) => Err(PortError::new(
                    PortErrorKind::Internal,
                    "e2ee control worker thread panicked",
                )),
            }
        }),
    }
}

// ---------------------------------------------------------------------------
// 6. Background Streams RPC Supervisor & Content-v1 RPC Codec + Gateway Dispatch
// ---------------------------------------------------------------------------

/// Builds the production [`E2eeRpcRequestHandler`] used by [`E2eeStreamsRpcTransport`]
/// (`lody-ec` request intake -> ledger verify -> gateway authorize/dispatch -> sealed response).
pub fn new_realtime_rpc_stream_handler(
    controller: Arc<E2eeMachineLifecycleController>,
    runtime: Arc<DaemonRuntime>,
    journal: Arc<RealtimeJournal>,
    clock: Arc<dyn ClockPort>,
) -> Arc<dyn E2eeRpcRequestHandler> {
    Arc::new(RealtimeRpcStreamHandler {
        controller,
        runtime,
        journal,
        clock,
    })
}

struct RealtimeRpcStreamHandler {
    controller: Arc<E2eeMachineLifecycleController>,
    runtime: Arc<DaemonRuntime>,
    journal: Arc<RealtimeJournal>,
    clock: Arc<dyn ClockPort>,
}

struct DecodedRpcRequest {
    feature: bool,
    request_id: [u8; 16],
    expires_at_ms: u64,
    method: String,
    params: Value,
}

#[async_trait]
impl E2eeRpcRequestHandler for RealtimeRpcStreamHandler {
    async fn handle_encrypted_frame(
        &self,
        inbound: lody_backend::E2eeInboundRpcFrame,
    ) -> PortResult<Option<lody_backend::E2eeOutboundRpcResponse>> {
        let raw_frame = hex::decode(&inbound.envelope.frame).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid frame hex: {err}"),
            )
        })?;
        let snap = self
            .controller
            .verified_ledger_snapshot_sync(&inbound.workspace_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    format!("e2ee workspace '{}' unavailable", inbound.workspace_id),
                )
            })?;
        let genesis = snap.ledger.genesis;
        let active_epoch = match snap.mount_state {
            lody_backend::E2eeWorkspaceMountState::Unlocked { active_epoch, .. } => active_epoch,
            _ => {
                return Err(PortError::capability_unavailable(
                    "e2ee workspace is not unlocked for RPC responses",
                ));
            }
        };
        let local_device_id = snap.device_id.ok_or_else(|| {
            PortError::new(PortErrorKind::Unauthorized, "missing local device id")
        })?;

        let resource = rpc_resource_id(&inbound.machine_id);
        let controller = &self.controller;
        let ws_id_str = inbound.workspace_id.as_str();
        let opened = open_content_v1(
            &raw_frame,
            &genesis,
            &resource,
            ContentPurpose::RpcRequest,
            None,
            &[],
            |_epoch, signer_device_id| {
                let dev =
                    snap.ledger
                        .devices
                        .get(signer_device_id)
                        .ok_or_else(|| ContentError {
                            kind: ContentErrorKind::CryptoAuthFailed,
                            message: "unknown or revoked signer device".to_string(),
                        })?;
                <[u8; 97]>::try_from(dev.key_bundle.signing_public_key()).map_err(|_| {
                    ContentError {
                        kind: ContentErrorKind::CryptoAuthFailed,
                        message: "invalid signer public key length".to_string(),
                    }
                })
            },
            |epoch| {
                let epoch_key = controller
                    .workspace_epoch_key(ws_id_str, epoch)
                    .map_err(|_| ContentError {
                        kind: ContentErrorKind::UnknownKey,
                        message: "epoch key lookup failed".to_string(),
                    })?
                    .ok_or_else(|| ContentError {
                        kind: ContentErrorKind::UnknownKey,
                        message: "missing workspace epoch key".to_string(),
                    })?;
                derive_content_key_v1(
                    &epoch_key,
                    &genesis,
                    epoch,
                    &resource,
                    ContentPurpose::RpcRequest,
                )
            },
        );
        let (plaintext, meta) = match opened {
            Ok(pair) => pair,
            Err(err)
                if matches!(
                    err.kind,
                    ContentErrorKind::CryptoAuthFailed
                        | ContentErrorKind::Protocol
                        | ContentErrorKind::PolicyMismatch
                        | ContentErrorKind::Unsupported
                ) =>
            {
                lody_telemetry::tracing::warn!(
                    workspace_id = %inbound.workspace_id,
                    request_id = %inbound.envelope.id,
                    error = %err,
                    "discarding malformed or tampered e2ee rpc request frame"
                );
                return Ok(None);
            }
            Err(err) => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    format!("e2ee_rpc_open_failed: {err}"),
                ));
            }
        };

        let Ok(req_body) = decode_rpc_request_body(
            &plaintext,
            &inbound.workspace_id,
            &inbound.machine_id,
            inbound.raw_envelope_bytes,
            raw_frame.len(),
        ) else {
            // Invalid, multi-part v3, or oversized requests cannot become valid by reconnecting.
            lody_telemetry::tracing::warn!("discarding malformed encrypted RPC body");
            return Ok(None);
        };
        if hex::encode(req_body.request_id) != inbound.envelope.id {
            lody_telemetry::tracing::warn!(
                workspace_id = %inbound.workspace_id,
                envelope_id = %inbound.envelope.id,
                "discarding e2ee rpc request frame with mismatched request id"
            );
            return Ok(None);
        }
        let requester_device_id = meta.signer_pubkey;
        let requester_device_id_hex = hex::encode(requester_device_id);
        let Ok(e2ee_intent) = extract_e2ee_intent(&req_body.params) else {
            return Ok(None);
        };

        // The gateway's device projection has no role. Check write authority against
        // the same verified snapshot used to authenticate this frame.
        if e2ee_rpc_policy(&req_body.method).is_some_and(|p| p.lane == E2eeRpcLane::Write)
            && !snap
                .ledger
                .devices
                .get(&requester_device_id)
                .and_then(|device| snap.ledger.members.get(&device.membership_id))
                .is_some_and(|member| {
                    matches!(member.role, Role::Owner | Role::Admin | Role::Member)
                })
        {
            return Ok(None);
        }
        let is_code_collab_v3 = is_code_collab_v3_e2ee_method(&req_body.method);
        let is_v3_read = is_code_collab_v3
            && e2ee_rpc_policy(&req_body.method).is_some_and(|p| p.lane == E2eeRpcLane::Read);
        if is_code_collab_v3 && meta.epoch != active_epoch {
            return Ok(None);
        }
        let local_signing_pk = snap
            .ledger
            .devices
            .get(&local_device_id)
            .map(|dev| dev.key_bundle.signing_public_key().to_vec())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "local signing device is not registered in verified ledger",
                )
            })?;
        let envelope = RemoteE2eeRpcEnvelope {
            workspace_id: WorkspaceId(inbound.workspace_id.clone()),
            machine_id: MachineId(inbound.machine_id.clone()),
            request_id: inbound.envelope.id.clone(),
            method: req_body.method.clone(),
            params: req_body.params.clone(),
            requester_device_id_hex: requester_device_id_hex.clone(),
            e2ee_intent,
        };
        let journal_request = RealtimeJournalRequest {
            key: RealtimeRequestKey {
                genesis,
                workspace_id: WorkspaceId(inbound.workspace_id.clone()),
                target_machine_id: inbound.machine_id.clone(),
                request_id: inbound.envelope.id.clone(),
            },
            requester_device_id,
            expires_at_ms: req_body.expires_at_ms,
            encrypted_frame: raw_frame.clone(),
        };

        let feature = req_body.feature;
        let mut hash = Sha256::new();
        if feature {
            // The feature protocol hashes packFrames, including each frame's BE length.
            hash.update((raw_frame.len() as u32).to_be_bytes());
        }
        hash.update(&raw_frame);
        let request_digest: [u8; 32] = hash.finalize().into();
        let req_id_arr = req_body.request_id;
        let controller_exec = Arc::clone(&self.controller);
        let runtime_exec = Arc::clone(&self.runtime);
        let resource_seal = resource.clone();
        let ws_seal = inbound.workspace_id.clone();

        let local_now_ms = self.clock.now_epoch_ms().as_u64();
        if let Some(auth_ms) = inbound.authenticated_now_ms {
            self.controller
                .observe_authenticated_server_time_ms(auth_ms);
        }
        let seal_response = Arc::new(move |exec_res: PortResult<Value>| -> PortResult<Vec<u8>> {
            let body = if feature {
                encode_feature_response(&req_id_arr, &request_digest, exec_res, is_code_collab_v3)?
            } else {
                let (kind, payload_val) = match exec_res {
                    Ok(val) => (1_u8, val),
                    Err(err) => (
                        2_u8,
                        json!({
                            "type": "rpc_error",
                            "message": err.message,
                        }),
                    ),
                };
                let payload_bytes = serde_json::to_vec(&payload_val).map_err(|err| {
                    PortError::new(PortErrorKind::Internal, format!("encode response: {err}"))
                })?;
                encode_rpc_response_body(&req_id_arr, &request_digest, kind, 0, &payload_bytes)?
            };
            let epoch_key = controller_exec
                .workspace_epoch_key(&ws_seal, active_epoch)?
                .ok_or_else(|| {
                    PortError::with_code(
                        lody_ports::ErrorCode::MachineSigningUnavailable,
                        "missing workspace seal epoch key",
                    )
                })?;
            let seal_key = derive_content_key_v1(
                &epoch_key,
                &genesis,
                active_epoch,
                &resource_seal,
                ContentPurpose::RpcResponse,
            )
            .map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("derive rpc response key failed: {err}"),
                )
            })?;
            let scalar = controller_exec
                .p384_private_scalar(&ws_seal)?
                .ok_or_else(|| {
                    PortError::with_code(
                        lody_ports::ErrorCode::MachineSigningUnavailable,
                        "missing local p384 signing key",
                    )
                })?;
            let (signing_key, derived_pk) = parse_p384_signing_key(&*scalar).map_err(|err| {
                PortError::new(PortErrorKind::Internal, format!("parse signing key: {err}"))
            })?;
            if derived_pk.as_slice() != local_signing_pk.as_slice() {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "local p384 signing key does not match ledger device key",
                ));
            }
            let mut nonce = [0u8; CONTENT_NONCE_BYTES];
            getrandom::fill(&mut nonce).map_err(|err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("rng failed for rpc response nonce: {err}"),
                )
            })?;
            let sealed = seal_content_v1_with_nonce(
                &seal_key,
                &genesis,
                active_epoch,
                &resource_seal,
                ContentPurpose::RpcResponse,
                None,
                &local_device_id,
                &signing_key,
                &[],
                &body,
                &nonce,
            )
            .map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("seal rpc response failed: {err}"),
                )
            })?;
            if is_code_collab_v3
                && e2ee_code_collab_v3_sealed_envelope_bytes(sealed.len())
                    .is_none_or(|total| total > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
            {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_feature_size: sealed Code Collab v3 response exceeded 262,144 bytes",
                ));
            }
            Ok(sealed)
        });

        // Spec §3: Code Collab v3 reads never claim the execution journal; writes and legacy
        // methods continue through `authorize_and_execute_idempotent_async`.
        let seal_response_err = Arc::clone(&seal_response);
        let sealed_result = if is_v3_read {
            let latest = local_now_ms.saturating_add(60_000 + 2 * REALTIME_CLOCK_SKEW_LIMIT_MS);
            if req_body.expires_at_ms <= local_now_ms || req_body.expires_at_ms > latest {
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_feature_expiry",
                ))
            } else {
                match self
                    .runtime
                    .e2ee_gateway()
                    .authorize_feature_request_async(&envelope)
                    .await
                {
                    Ok(authorized) => {
                        let exec_res = runtime_exec
                            .e2ee_gateway()
                            .execute_authorized_async(&authorized, envelope)
                            .await;
                        seal_response(exec_res)
                    }
                    Err(err) => Err(err),
                }
            }
        } else {
            let controller_rpc_secret = Arc::clone(&self.controller);
            self.runtime
                .e2ee_gateway()
                .authorize_and_execute_idempotent_async(
                    if feature {
                        JournaledRpc::Feature(envelope)
                    } else {
                        JournaledRpc::Direct(envelope)
                    },
                    &self.journal,
                    journal_request,
                    local_now_ms,
                    inbound.authenticated_now_ms,
                    move |authorized, req_env| async move {
                        let exec_res = if req_env.method == "machine/prepare-rpc-secret" {
                            controller_rpc_secret
                                .prepare_rpc_secret(&req_env.workspace_id.0)
                                .map(|pk| json!({ "publicKey": pk }))
                        } else {
                            runtime_exec
                                .e2ee_gateway()
                                .execute_authorized_async(&authorized, req_env)
                                .await
                        };
                        seal_response(exec_res)
                    },
                )
                .await
        };

        let sealed_response = match sealed_result {
            Ok(bytes) => bytes,
            Err(err)
                if feature
                    && err.kind == PortErrorKind::Forbidden
                    && err.message == "e2ee_machine_not_owned" =>
            {
                seal_response_err(Err(err))?
            }
            Err(err)
                if is_rejected_rpc_request_error(&err)
                    && self
                        .controller
                        .allows_remote_pulls(&inbound.workspace_id)
                        .unwrap_or(false) =>
            {
                lody_telemetry::tracing::warn!(
                    workspace_id = %inbound.workspace_id,
                    request_id = %inbound.envelope.id,
                    error = %err,
                    "rejecting invalid or unauthorized encrypted RPC request"
                );
                return Ok(None);
            }
            Err(err) => return Err(err),
        };

        let out_envelope = E2eeRpcEnvelope {
            id: inbound.envelope.id,
            frame: hex::encode(sealed_response),
        };
        if is_code_collab_v3
            && serde_json::to_vec(&out_envelope)
                .map_or(true, |b| b.len() > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
        {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "e2ee_feature_size: final {id,frame} envelope exceeded 262,144 bytes",
            ));
        }

        Ok(Some(lody_backend::E2eeOutboundRpcResponse {
            requester_device_id: requester_device_id_hex,
            envelope: out_envelope,
        }))
    }
}

fn is_rejected_rpc_request_error(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unauthorized
            | PortErrorKind::Forbidden
            | PortErrorKind::InvalidInput
            | PortErrorKind::Conflict
    )
}

pub fn rpc_resource_id(machine_id: &str) -> String {
    format!("rpc:{}", URL_SAFE_NO_PAD.encode(machine_id.as_bytes()))
}

fn extract_e2ee_intent(params: &Value) -> Result<Option<String>, ()> {
    match (params.get("e2eeIntent"), params.get("e2ee_intent")) {
        (None, None) => Ok(None),
        (Some(Value::String(intent)), None) | (None, Some(Value::String(intent))) => {
            Ok(Some(intent.clone()))
        }
        // An explicit null, wrong type or ambiguous pair must never become an omission.
        _ => Err(()),
    }
}

fn decode_rpc_request_body(
    plaintext: &[u8],
    workspace: &str,
    machine: &str,
    raw_envelope_bytes: usize,
    raw_frame_bytes: usize,
) -> PortResult<DecodedRpcRequest> {
    if plaintext.len() < 1 + 16 + 8 + 2 + 4 || plaintext[0] != 0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid encrypted RPC request body header",
        ));
    }
    let mut request_id = [0u8; 16];
    request_id.copy_from_slice(&plaintext[1..17]);
    let expires_at_ms = u64::from_be_bytes(
        plaintext[17..25]
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid expiresAt slice"))?,
    );
    let method_len =
        usize::from(u16::from_be_bytes(plaintext[25..27].try_into().map_err(
            |_| PortError::new(PortErrorKind::InvalidInput, "invalid method len"),
        )?));
    let method_end = 27 + method_len;
    if plaintext.len() < method_end + 4 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "truncated encrypted RPC method",
        ));
    }
    let method = std::str::from_utf8(&plaintext[27..method_end])
        .map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid method utf8: {err}"),
            )
        })?
        .to_string();
    let params_len = u32::from_be_bytes(
        plaintext[method_end..method_end + 4]
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid params len"))?,
    ) as usize;
    let params_start = method_end + 4;
    if plaintext.len() != params_start + params_len {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "encrypted RPC params length mismatch",
        ));
    }
    let params_raw = &plaintext[params_start..];
    // Direct RPCs carry raw JSON. Feature requests carry an indexed page
    // containing the scoped request. Never dispatch a partial page as JSON.
    let feature = params_raw.starts_with(&[0, 0, 0, 0, 0, 0, 0, 1]);
    // Spec §2 pre-reassembly interception for Code Collab v3:
    // require single-chunk feature frame (0/1) and exact raw wire envelope <= 262,144 bytes
    // BEFORE JSON decoding or business dispatch.
    if is_code_collab_v3_e2ee_method(&method) {
        if !feature {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_feature_part: Code Collab v3 requires a single feature chunk (0/1)",
            ));
        }
        if raw_envelope_bytes > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES
            || e2ee_code_collab_v3_sealed_envelope_bytes(raw_frame_bytes)
                .is_none_or(|total| total > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_feature_size: Code Collab v3 inbound envelope exceeds 262,144 bytes",
            ));
        }
    }
    let invalid = || {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid encrypted RPC params payload",
        )
    };
    let params = if feature {
        let mut input: Value = serde_json::from_slice(&params_raw[8..]).map_err(|_| invalid())?;
        let request = &input["request"];
        if input.as_object().is_none_or(|fields| fields.len() != 2)
            || input["requestId"] != hex::encode(request_id)
            || request.as_object().is_none_or(|fields| {
                fields.keys().any(|field| {
                    !matches!(
                        field.as_str(),
                        "workspaceId"
                            | "machineId"
                            | "method"
                            | "params"
                            | "ownerSessionId"
                            | "timeoutMs"
                    )
                })
            })
            || request["workspaceId"] != workspace
            || request["machineId"] != machine
            || request["method"] != method
            || !request["params"].is_object()
        {
            return Err(invalid());
        }
        input["request"]["params"].take()
    } else if params_raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(params_raw).map_err(|_| invalid())?
    };
    Ok(DecodedRpcRequest {
        feature,
        request_id,
        expires_at_ms,
        method,
        params,
    })
}

// This transport journals one sealed reply per request. Return a bound
// size error for a larger result instead of truncating it or sending raw JSON.
fn encode_feature_response(
    id: &[u8; 16],
    digest: &[u8; 32],
    result: PortResult<Value>,
    is_code_collab_v3: bool,
) -> PortResult<Vec<u8>> {
    let outcome = match result {
        Ok(value) => json!({"ok":true,"result":value}),
        Err(error) => {
            let code = if error.kind == PortErrorKind::Forbidden
                && error.message == "e2ee_machine_not_owned"
            {
                "e2ee_machine_not_owned"
            } else {
                error.code.as_str()
            };
            json!({"ok":false,"code":code,"error":error.message})
        }
    };
    let mut bytes = serde_json::to_vec(&outcome)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "encode feature response"))?;
    if is_code_collab_v3 {
        if bytes.len() > E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES
            || e2ee_code_collab_v3_response_envelope_bytes(bytes.len())
                .is_none_or(|total| total > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
        {
            bytes =
                br#"{"ok":true,"result":{"status":"error","code":"budget_too_small"}}"#.to_vec();
        }
    } else if bytes.len() > 256 * 1024 {
        bytes = br#"{"ok":false,"code":"e2ee_query_too_large","error":"Request a smaller page or range."}"#.to_vec();
    }
    let mut page = Vec::with_capacity(8 + bytes.len());
    page.extend_from_slice(&1_u32.to_be_bytes());
    page.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    page.extend_from_slice(&bytes);
    encode_rpc_response_body(id, digest, 1, 0, &page)
}

fn encode_rpc_response_body(
    request_id: &[u8; 16],
    request_digest: &[u8; 32],
    kind: u8,
    sequence: u32,
    payload: &[u8],
) -> PortResult<Vec<u8>> {
    let payload_len = u32::try_from(payload.len()).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "RPC response payload exceeds u32",
        )
    })?;
    let mut out = Vec::with_capacity(1 + 16 + 32 + 1 + 4 + 4 + payload.len());
    out.push(0_u8);
    out.extend_from_slice(request_id);
    out.extend_from_slice(request_digest);
    out.push(kind);
    out.extend_from_slice(&sequence.to_be_bytes());
    out.extend_from_slice(&payload_len.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

struct CodeCollabV3Publisher {
    bridge: Arc<HubKeyringBridgeAdapter>,
    snapshot: lody_ports::E2eeCodeCollabV3ContextSnapshot,
    runtime: Arc<DaemonRuntime>,
}

struct ManagedRpcWorker {
    worker_id: u64,
    device_id: Option<[u8; 32]>,
    cancel: CancellationToken,
    handle: JoinHandle<()>,
}

async fn reap_exited_worker_if_current(
    workers: &mut BTreeMap<String, ManagedRpcWorker>,
    exited_ws: &str,
    exited_worker_id: u64,
) -> bool {
    let matches_current = workers
        .get(exited_ws)
        .is_some_and(|worker| worker.worker_id == exited_worker_id);
    if !matches_current {
        return false;
    }
    if let Some(worker) = workers.remove(exited_ws) {
        worker
            .handle
            .await
            .log_debug_if_err("e2ee_wiring.reap_exited_worker");
    }
    true
}

#[allow(clippy::too_many_arguments)]
async fn run_streams_supervisor(
    controller: Arc<E2eeMachineLifecycleController>,
    publisher: CodeCollabV3Publisher,
    transport: Arc<E2eeStreamsRpcTransport>,
    handler: Arc<dyn E2eeRpcRequestHandler>,
    clock: Arc<dyn ClockPort>,
    machine_id: String,
    live_mode: E2eeRpcLiveMode,
    shutdown: CancellationToken,
) {
    let mut state_rx = controller.subscribe_state_changes();
    let mut workers: BTreeMap<String, ManagedRpcWorker> = BTreeMap::new();
    let mut next_worker_id: u64 = 1;
    let mut backoffs: BTreeMap<String, lody_backend::StreamBackoff> = BTreeMap::new();
    let mut retry_after_mono_ms: BTreeMap<String, u64> = BTreeMap::new();
    let (exit_tx, mut exit_rx) = tokio::sync::mpsc::unbounded_channel::<(String, u64)>();

    loop {
        reconcile_rpc_workers(
            &controller,
            &publisher,
            &transport,
            &handler,
            &clock,
            &machine_id,
            live_mode,
            &shutdown,
            &exit_tx,
            &mut next_worker_id,
            &mut workers,
            &mut backoffs,
            &mut retry_after_mono_ms,
        )
        .await;

        let next_retry_delay =
            {
                let now_mono = clock.now_monotonic_ms().as_u64();
                retry_after_mono_ms.values().copied().min().map(|deadline| {
                    std::time::Duration::from_millis(deadline.saturating_sub(now_mono))
                })
            };

        tokio::select! {
            _ = shutdown.cancelled() => break,
            Some((exited_ws, exited_worker_id)) = exit_rx.recv() => {
                if !reap_exited_worker_if_current(&mut workers, &exited_ws, exited_worker_id).await {
                    continue;
                }
                if controller.allows_remote_pulls(&exited_ws).unwrap_or(false) {
                    let now_mono = clock.now_monotonic_ms().as_u64();
                    let backoff = backoffs.entry(exited_ws.clone()).or_insert_with(|| {
                        lody_backend::StreamBackoff::new(lody_backend::StreamBackoff::seed_for(
                            0x4532_4552_5043_5355,
                            &[&exited_ws, &machine_id],
                        ))
                    });
                    let delay = backoff.on_connection_closed(None, now_mono, None);
                    let delay_ms = u64::try_from(delay.as_millis()).unwrap_or(u64::MAX);
                    retry_after_mono_ms.insert(exited_ws, now_mono.saturating_add(delay_ms));
                } else {
                    backoffs.remove(&exited_ws);
                    retry_after_mono_ms.remove(&exited_ws);
                }
            }
            () = async {
                match next_retry_delay {
                    Some(delay) => tokio::time::sleep(delay).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                let now_mono = clock.now_monotonic_ms().as_u64();
                retry_after_mono_ms.retain(|_, deadline| *deadline > now_mono);
            }
            changed = async {
                match state_rx.as_mut() {
                    Some(rx) => rx.changed().await.is_ok(),
                    None => std::future::pending::<bool>().await,
                }
            } => {
                if !changed {
                    state_rx = controller.subscribe_state_changes();
                }
                // State transitions (e.g. unlock or key install) clear pending respawn backoff.
                retry_after_mono_ms.clear();
            }
        }
    }

    for (_, worker) in workers {
        worker.cancel.cancel();
        if let Err(err) = worker.handle.await {
            lody_telemetry::tracing::debug!(error = %err, "e2ee streams rpc worker join error");
        }
    }
}

struct WorkerExitSignal {
    ws_id: String,
    worker_id: u64,
    tx: tokio::sync::mpsc::UnboundedSender<(String, u64)>,
}

impl Drop for WorkerExitSignal {
    fn drop(&mut self) {
        if self.tx.send((self.ws_id.clone(), self.worker_id)).is_err() {
            lody_telemetry::tracing::debug!(
                workspace_id = %self.ws_id,
                worker_id = self.worker_id,
                "e2ee streams rpc supervisor closed before worker exit notification"
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn reconcile_rpc_workers(
    controller: &Arc<E2eeMachineLifecycleController>,
    publisher: &CodeCollabV3Publisher,
    transport: &Arc<E2eeStreamsRpcTransport>,
    handler: &Arc<dyn E2eeRpcRequestHandler>,
    clock: &Arc<dyn ClockPort>,
    machine_id: &str,
    live_mode: E2eeRpcLiveMode,
    shutdown: &CancellationToken,
    exit_tx: &tokio::sync::mpsc::UnboundedSender<(String, u64)>,
    next_worker_id: &mut u64,
    workers: &mut BTreeMap<String, ManagedRpcWorker>,
    backoffs: &mut BTreeMap<String, lody_backend::StreamBackoff>,
    retry_after_mono_ms: &mut BTreeMap<String, u64>,
) {
    let mut desired = BTreeMap::new();
    for ws_id in controller.list_managed_workspace_ids() {
        if let Ok(true) = controller.allows_remote_pulls(&ws_id) {
            desired.insert(ws_id.clone(), controller.workspace_device_id(&ws_id));
        }
    }

    let stale: Vec<String> = workers
        .iter()
        .filter(|(ws_id, worker)| {
            desired
                .get(*ws_id)
                .is_none_or(|dev| *dev != worker.device_id)
        })
        .map(|(ws_id, _)| ws_id.clone())
        .collect();
    for ws_id in stale {
        backoffs.remove(&ws_id);
        retry_after_mono_ms.remove(&ws_id);
        transport.invalidate_token(&ws_id);
        if let Some(worker) = workers.remove(&ws_id) {
            worker.cancel.cancel();
            if let Err(err) = worker.handle.await {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws_id,
                    error = %err,
                    "stopped stale e2ee streams rpc worker"
                );
            }
        }
    }
    backoffs.retain(|ws_id, _| desired.contains_key(ws_id));
    retry_after_mono_ms.retain(|ws_id, _| desired.contains_key(ws_id));

    let now_mono = clock.now_monotonic_ms().as_u64();
    for (ws_id, device_id) in desired {
        if workers.get(&ws_id).is_some_and(|w| w.handle.is_finished())
            && let Some(old) = workers.remove(&ws_id)
        {
            old.handle
                .await
                .log_debug_if_err("e2ee_wiring.reap_finished_worker");
        }
        if workers.contains_key(&ws_id) {
            continue;
        }
        if retry_after_mono_ms
            .get(&ws_id)
            .is_some_and(|deadline| *deadline > now_mono)
        {
            continue;
        }
        let remote_control = publisher.runtime.e2ee_gateway().is_remote_control_enabled()
            && publisher.runtime.e2ee_gateway().has_business_rpc_executor();
        let context = publisher.bridge.engine_hub().and_then(|hub| {
            hub.publish_e2ee_code_collab_v3_context(
                &WorkspaceId(ws_id.clone()),
                machine_id,
                &publisher.snapshot,
                remote_control,
            )
            .inspect_err(|err| {
                lody_telemetry::tracing::debug!(workspace_id = %ws_id, error = %err.message, "failed to publish e2ee code collab v3 context snapshot");
            })
            .ok()
        });
        let worker_id = *next_worker_id;
        *next_worker_id = next_worker_id.wrapping_add(1).max(1);
        let worker_cancel = shutdown.child_token();
        let worker_token = worker_cancel.clone();
        let tx = Arc::clone(transport);
        let h = Arc::clone(handler);
        let mid = machine_id.to_string();
        let ws = ws_id.clone();
        let exit_signal = WorkerExitSignal {
            ws_id: ws_id.clone(),
            worker_id,
            tx: exit_tx.clone(),
        };
        let handle =
            lody_task_scope::spawn_tracked_named("lody.e2ee_streams_rpc_worker", async move {
                let _exit_signal = exit_signal;
                let _active_context = context;
                if let Err(err) = tx.run_loop(&ws, &mid, live_mode, h, worker_token).await {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws,
                        error = %err.message,
                        "e2ee streams rpc loop exited"
                    );
                }
            });
        workers.insert(
            ws_id,
            ManagedRpcWorker {
                worker_id,
                device_id,
                cancel: worker_cancel,
                handle,
            },
        );
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    #[cfg(feature = "dev-custody")]
    #[test]
    fn desktop_e2ee_pairing_is_scoped_to_live_calls_and_prepared_sessions() {
        use loro_e2ee_core::ProtocolProfile;
        use loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;

        let data = tempfile::tempdir().unwrap();
        let env = HostEnv::from_lookup(|key| {
            (key == lody_env::keys::LODY_DATA_DIR)
                .then(|| data.path().to_string_lossy().into_owned())
        })
        .unwrap();
        let profile = resolve_profile(&env, &BackendNetworkPolicy::default()).unwrap();
        let open = || {
            let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
            let mut config = E2eeMachineControllerConfig::new(
                profile.clone(),
                data.path().to_owned(),
                "machine",
                clock.clone(),
            );
            config.custody_mode = ControllerCustodyMode::DeterministicDev;
            let controller = E2eeMachineLifecycleController::new(config).unwrap();
            ControllerLocalControlAdapter::new(Arc::new(controller), clock)
        };
        let control = open();
        let first = control.begin_pairing("ws".into());
        let second = control.begin_pairing("ws".into());
        drop(first);
        assert!(control.is_workspace_encrypted("ws"));
        assert!(!control.is_workspace_encrypted("other"));
        drop(second);
        assert!(!control.is_workspace_encrypted("ws"));

        let approver = NodeDeviceSecrets {
            transport_seed: [1; 32],
            encryption_seed: [2; 32],
            signature_seed: [3; 32],
        }
        .derive_identity(&ProtocolProfile::LODY_V1)
        .unwrap();
        control
            .handle_local_e2ee_pairing(json!({
                "type": "prepare", "version": 2, "machineId": "machine",
                "accountId": "account", "workspaceId": "ws",
                "genesisHash": "ab".repeat(32), "checkpointHash": "ab".repeat(32),
                "checkpointPosition": 0, "membershipId": "cd".repeat(16),
                "pairingSessionId": "ef".repeat(16),
                "approverDeviceId": hex::encode(approver.device_id),
                "approverSigningPublicKey": hex::encode(approver.signing_public_key),
            }))
            .unwrap();
        assert!(control.is_workspace_encrypted("ws"));
        drop(control);
        // A new controller has no pending session even though the sealed file remains.
        assert!(!open().is_workspace_encrypted("ws"));
    }

    #[test]
    fn desktop_e2ee_uses_convex_for_control_and_preserves_worker_identity() {
        let data = tempfile::tempdir().unwrap();
        let env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data.path().to_string_lossy().into_owned()),
            lody_env::keys::LODY_PLATFORM => Some("cloud".into()),
            lody_env::keys::LODY_SERVER_URL => Some("https://worker.example".into()),
            lody_env::keys::LODY_AUTH_URL => Some("https://convex.example".into()),
            lody_env::keys::LODY_AUTH_SITE_URL => Some("https://site.example".into()),
            _ => None,
        })
        .unwrap();
        let profile = resolve_profile(&env, &BackendNetworkPolicy::default()).unwrap();
        assert_eq!(profile.server_origin, "https://worker.example");
        assert_eq!(profile.discovery.control_api_url, "https://convex.example");
        assert_eq!(profile.discovery.auth_issuer_url, "https://site.example");
        assert_eq!(
            profile.discovery.streams_sync_url.as_deref(),
            Some("https://worker.example")
        );
        assert_eq!(
            profile.discovery.blob_service_url.as_deref(),
            Some("https://worker.example")
        );
    }

    #[test]
    fn split_origin_env_respects_streams_base_url_and_server_url() {
        let data = tempfile::tempdir().unwrap();
        let data_dir = data.path().to_string_lossy().into_owned();

        // X2 split-origin: LODY_SERVER_URL == LODY_AUTH_URL, distinct streams worker URL.
        let x2_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.clone()),
            lody_env::keys::LODY_PLATFORM => Some("cloud".into()),
            lody_env::keys::LODY_SERVER_URL => Some("https://127.0.0.1:52251".into()),
            lody_env::keys::LODY_AUTH_URL => Some("https://127.0.0.1:52251".into()),
            lody_env::keys::LODY_AUTH_SITE_URL => Some("https://127.0.0.1:52252".into()),
            lody_env::keys::LODY_LORO_STREAMS_BASE_URL => Some("https://127.0.0.1:52253".into()),
            _ => None,
        })
        .unwrap();
        let x2_profile = resolve_profile(&x2_env, &BackendNetworkPolicy::default()).unwrap();
        assert_eq!(x2_profile.server_origin, "https://127.0.0.1:52251");
        assert_eq!(
            x2_profile.discovery.control_api_url,
            "https://127.0.0.1:52251"
        );
        assert_eq!(
            x2_profile.discovery.auth_issuer_url,
            "https://127.0.0.1:52252"
        );
        assert_eq!(
            x2_profile.discovery.streams_sync_url.as_deref(),
            Some("https://127.0.0.1:52253")
        );
        assert_eq!(x2_profile.discovery.blob_service_url, None);

        // 4-origin split with HTTPS streams URL and non-HTTP wss:// streams URL.
        for streams in ["https://streams.example", "wss://streams.example"] {
            let split_env = HostEnv::from_lookup(|key| match key {
                lody_env::keys::LODY_DATA_DIR => Some(data_dir.clone()),
                lody_env::keys::LODY_PLATFORM => Some("cloud".into()),
                lody_env::keys::LODY_SERVER_URL => Some("https://worker.example".into()),
                lody_env::keys::LODY_AUTH_URL => Some("https://convex.example".into()),
                lody_env::keys::LODY_AUTH_SITE_URL => Some("https://site.example".into()),
                lody_env::keys::LODY_LORO_STREAMS_BASE_URL => Some(streams.into()),
                _ => None,
            })
            .unwrap();
            let split_profile =
                resolve_profile(&split_env, &BackendNetworkPolicy::default()).unwrap();
            assert_eq!(split_profile.server_origin, "https://worker.example");
            assert_eq!(
                split_profile.discovery.streams_sync_url.as_deref(),
                Some(streams)
            );
            assert_eq!(
                split_profile.discovery.blob_service_url.as_deref(),
                Some("https://worker.example")
            );
        }

        // Omitted LODY_SERVER_URL falls back to LODY_AUTH_URL so selfhost is not misclassified as official cloud.
        let omitted_server_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.clone()),
            lody_env::keys::LODY_PLATFORM => Some("cloud".into()),
            lody_env::keys::LODY_AUTH_URL => Some("https://convex.example".into()),
            lody_env::keys::LODY_LORO_STREAMS_BASE_URL => Some("https://streams.example".into()),
            _ => None,
        })
        .unwrap();
        let omitted_profile =
            resolve_profile(&omitted_server_env, &BackendNetworkPolicy::default()).unwrap();
        assert!(!omitted_profile.server_id.is_official_cloud());
        assert_eq!(omitted_profile.server_origin, "https://convex.example");
        assert_eq!(
            omitted_profile.discovery.streams_sync_url.as_deref(),
            Some("https://streams.example")
        );
    }

    #[tokio::test]
    async fn stale_worker_exit_notification_does_not_reap_or_await_replacement_worker() {
        let mut workers = BTreeMap::new();
        let cancel = CancellationToken::new();
        let child = cancel.clone();
        let replacement = tokio::spawn(async move {
            child.cancelled().await;
        });
        workers.insert(
            "ws_b".to_string(),
            ManagedRpcWorker {
                worker_id: 2,
                device_id: None,
                cancel: cancel.clone(),
                handle: replacement,
            },
        );

        // Stale exit notification for worker_id 1 must NOT reap or block awaiting worker_id 2.
        let reaped_stale = reap_exited_worker_if_current(&mut workers, "ws_b", 1).await;
        assert!(!reaped_stale);
        assert_eq!(workers.get("ws_b").map(|w| w.worker_id), Some(2));
        assert!(!workers["ws_b"].handle.is_finished());

        // Matching exit notification after cancellation reaps worker_id 2 cleanly.
        cancel.cancel();
        let reaped_current = reap_exited_worker_if_current(&mut workers, "ws_b", 2).await;
        assert!(reaped_current);
        assert!(!workers.contains_key("ws_b"));
    }

    #[test]
    fn uploaded_encrypted_attachment_blocks_survive_intent_normalization() {
        use lody_core::e2ee::encrypted_attachment::{
            EncryptedAttachmentKind, EncryptedAttachmentManifest,
        };

        let img_manifest = EncryptedAttachmentManifest {
            v: 1,
            key_hex: "11".repeat(32),
            resource_id: "aa".repeat(16),
            kind: EncryptedAttachmentKind::Image,
            size_bytes: 68,
            file_name: "shot.png".to_string(),
            mime_type: "image/png".to_string(),
            parts: vec!["img-part-1".to_string()],
        };
        let file_manifest = EncryptedAttachmentManifest {
            v: 1,
            key_hex: "22".repeat(32),
            resource_id: "bb".repeat(16),
            kind: EncryptedAttachmentKind::File,
            size_bytes: 128,
            file_name: "notes.txt".to_string(),
            mime_type: "text/plain".to_string(),
            parts: vec!["file-part-1".to_string()],
        };
        let sha256 = "cc".repeat(32);
        let uploaded_at = 1_700_000_000_000u64;

        let image_block = build_uploaded_encrypted_attachment_block(
            &img_manifest,
            &sha256,
            img_manifest.size_bytes,
            uploaded_at,
        );
        let file_block = build_uploaded_encrypted_attachment_block(
            &file_manifest,
            &sha256,
            file_manifest.size_bytes,
            uploaded_at,
        );

        let expected_img_enc = serde_json::to_value(&img_manifest).expect("img manifest json");
        let expected_file_enc = serde_json::to_value(&file_manifest).expect("file manifest json");

        let input_config = json!({
            "prompt": "check attachments",
            "cliType": "custom",
            "agentType": "scripted-acp",
            "inputBlocks": [image_block.clone(), file_block.clone()],
        });
        let normalized =
            lody_core::turn_execution_input_value(&input_config).expect("normalize valid blocks");
        let blocks = normalized["inputBlocks"]
            .as_array()
            .expect("inputBlocks array");
        assert_eq!(blocks.len(), 2, "normalized={normalized}");
        assert_eq!(blocks[0]["type"], "image");
        assert_eq!(blocks[0]["imageId"], "img-part-1");
        assert_eq!(blocks[0]["transport"], "r2");
        assert_eq!(blocks[0]["encryption"], expected_img_enc);
        assert_eq!(blocks[1]["type"], "file");
        assert_eq!(blocks[1]["fileId"], "file-part-1");
        assert_eq!(blocks[1]["transport"], "r2");
        assert_eq!(blocks[1]["encryption"], expected_file_enc);
        let _content =
            lody_core::turn_execution_content(&input_config, None, None).expect("execution digest");

        let fallback = json!([{ "type": "text", "text": "check attachments" }]);
        let mut img_legacy_transport = image_block.clone();
        img_legacy_transport["transport"] = json!("e2ee");
        let mut file_legacy_transport = file_block.clone();
        file_legacy_transport["transport"] = json!("e2ee");
        let mut img_with_file_id = image_block.clone();
        img_with_file_id["fileId"] = json!("img-part-1");
        let mut img_with_sha256 = image_block.clone();
        img_with_sha256["sha256"] = json!(sha256);
        let mut img_with_text_preview = image_block.clone();
        img_with_text_preview["textPreview"] = json!(false);
        let mut img_with_uploaded_at = image_block;
        img_with_uploaded_at["uploadedAt"] = json!(uploaded_at);

        for (label, bad_block) in [
            ("image transport=e2ee", img_legacy_transport),
            ("file transport=e2ee", file_legacy_transport),
            ("image with fileId", img_with_file_id),
            ("image with sha256", img_with_sha256),
            ("image with textPreview", img_with_text_preview),
            ("image with uploadedAt", img_with_uploaded_at),
        ] {
            let bad_input = json!({
                "prompt": "check attachments",
                "cliType": "custom",
                "agentType": "scripted-acp",
                "inputBlocks": [bad_block],
            });
            let bad_normalized = lody_core::turn_execution_input_value(&bad_input)
                .unwrap_or_else(|e| panic!("{label}: unexpected error: {e}"));
            assert_eq!(
                bad_normalized["inputBlocks"], fallback,
                "{label} must fail parse_session_input_blocks and fall back to text-only"
            );
        }
    }

    #[test]
    fn selfhost_flat_layout_loads_legacy_credentials_with_scoped_precedence_and_origin_isolation() {
        let data = tempfile::tempdir().unwrap();
        let data_dir = data.path().to_string_lossy().into_owned();
        let env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.clone()),
            lody_env::keys::LODY_PLATFORM => Some("cloud".into()),
            lody_env::keys::LODY_AUTH_URL => Some("https://selfhost.example:8443".into()),
            lody_env::keys::LODY_SERVER_URL => Some("https://selfhost.example:8443".into()),
            _ => None,
        })
        .unwrap();

        let (profile, has_persisted) =
            resolve_profile_with_source(&env, &BackendNetworkPolicy::default()).unwrap();
        assert!(!has_persisted);
        assert!(!profile.server_id.is_official_cloud());

        // Untagged legacy TS V3 flat credentials accepted only in cloud flat-env layout.
        std::fs::write(
            data.path().join("credentials.json"),
            json!({ "version": 3, "token": "tok-legacy-flat", "user": { "id": "u_1" } })
                .to_string(),
        )
        .unwrap();
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, true, has_persisted)
                .as_deref(),
            Some("tok-legacy-flat")
        );
        // Non-cloud (local) platform with LODY_SERVER_URL must not read flat credentials.
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, false, has_persisted),
            None
        );
        // Persisted server-profile.json rejects untagged flat credentials.
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, true, true),
            None
        );

        // Mismatched-origin flat credentials strictly rejected even in cloud flat-env layout.
        std::fs::write(
            data.path().join("credentials.json"),
            json!({
                "version": 3,
                "token": "tok-other-server",
                "serverOrigin": "https://other.example:8443"
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, true, false),
            None
        );

        // Matching-origin flat credentials still stay unread on local platform and with persisted profile.
        std::fs::write(
            data.path().join("credentials.json"),
            json!({
                "version": 3,
                "token": "tok-matching-flat",
                "server": {
                    "serverId": profile.server_id.as_str(),
                    "origin": profile.server_origin.as_str(),
                }
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, false, false),
            None
        );
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, true, true),
            None
        );
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, true, false).as_deref(),
            Some("tok-matching-flat")
        );
        let scoped = profile.scoped_data_dir(data.path());
        std::fs::create_dir_all(&scoped).unwrap();
        std::fs::write(
            scoped.join("credentials.json"),
            json!({ "version": 3, "token": "tok-scoped" }).to_string(),
        )
        .unwrap();
        assert_eq!(
            load_daemon_cli_token(data.path(), &scoped, &profile, true, true).as_deref(),
            Some("tok-scoped")
        );
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, true, false).as_deref(),
            Some("tok-scoped")
        );
        assert_eq!(
            load_daemon_cli_token(data.path(), data.path(), &profile, false, false).as_deref(),
            Some("tok-scoped")
        );
    }
}
