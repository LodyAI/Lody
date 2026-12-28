//! What the daemon hands the cloud bridge. A daemon that starts signed in and one that signs in
//! later attach with the same callbacks, so both build them here.

use lody_app::{
    ApplicationService, DataPlanePushSink, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    RemoteCatalogBootstrap, UserId, VerifiedPrincipal,
};
use lody_ports::{MachineHostType, RemoteSyncBridge, RemoteSyncContext, RemoteSyncHandle};
use std::path::Path;
use std::sync::Arc;

pub(crate) struct RemoteAttach<'a> {
    pub data_dir: &'a Path,
    pub home_dir: &'a Path,
    pub machine_id: &'a str,
    pub machine_name: &'a str,
    pub version: &'a str,
    pub host_type: MachineHostType,
    pub owner_user_id: &'a str,
    pub sync_port: Arc<dyn DataPlaneSyncPort>,
    pub local_push_sink: Arc<dyn DataPlanePushSink>,
}

impl RemoteAttach<'_> {
    /// The callbacks hold the service weakly: a running bridge must not keep the daemon alive.
    pub(crate) fn context(
        self,
        service: &Arc<dyn ApplicationService>,
        bridge: &dyn RemoteSyncBridge,
        bootstrap: RemoteCatalogBootstrap,
    ) -> RemoteSyncContext {
        let host = lody_env::HostEnv::from_process()
            .map(|env| env.agent_spawn_env(Path::new("npx"), None))
            .unwrap_or_default();
        let provider_check = crate::machine_rpc_ops::build_remote_provider_check(
            tokio::runtime::Handle::current(),
            Arc::downgrade(service),
            self.data_dir.to_path_buf(),
            self.home_dir.to_string_lossy().into_owned(),
            self.machine_id.to_owned(),
            self.owner_user_id.to_owned(),
            host,
        );
        let controls = Arc::downgrade(service);
        let revoke_svc = Arc::downgrade(service);
        let preview_service = Arc::downgrade(service);
        let preview_owner = bootstrap.user_id.clone();
        let on_room_changed = Arc::downgrade(service);
        RemoteSyncContext {
            host_type: self.host_type,
            session_control: Some(Arc::new(move |ws, user, method, params| {
                let caller = VerifiedPrincipal::ConnectedMember {
                    profile_id: lody_app::ProfileId("cloud".into()),
                    user_id: UserId(user.to_owned()),
                };
                controls
                    .upgrade()
                    .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "daemon stopping"))?
                    .verified_session_control(&caller, ws, method, params)
            })),
            on_workspace_access_revoked: Some(Arc::new(move |ws| {
                if let Some(service) = revoke_svc.upgrade() {
                    service.cancel_active_turns_for_workspace(ws);
                }
            })),
            preview_control: Some(Arc::new(move |ws, method, params| {
                let caller_user_id = if method == "machine/preview-control" {
                    preview_owner.clone()
                } else {
                    params["requestedByUserId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::InvalidInput, "missing requestedByUserId")
                        })?
                        .to_owned()
                };
                let caller = VerifiedPrincipal::ConnectedMember {
                    profile_id: lody_app::ProfileId("cloud".into()),
                    user_id: UserId(caller_user_id),
                };
                let svc = preview_service
                    .upgrade()
                    .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "daemon stopping"))?;
                crate::machine_rpc_ops::dispatch_plaintext_remote_preview(
                    svc.as_ref(),
                    &caller,
                    ws,
                    method,
                    params,
                )
            })),
            data_dir: self.data_dir.to_path_buf(),
            code_collab_rpc: service.code_collab_rpc(),
            code_collab_streams_auth: if lody_env::code_collab_v3_streams_read_enabled() {
                let allow_save = lody_env::code_collab_v3_streams_save_enabled();
                bridge.code_collab_streams_auth(allow_save)
            } else {
                None
            },
            provider_check: Some(provider_check),
            machine_id: self.machine_id.to_owned(),
            default_machine_name: self.machine_name.to_owned(),
            cli_version: self.version.to_owned(),
            os: crate::ipc::resolve_host_os_name(),
            bootstrap,
            sync_port: self.sync_port,
            local_push_sink: self.local_push_sink,
            room_changed_notifier: Arc::new(move |ws, room| {
                if let Some(svc) = on_room_changed.upgrade() {
                    svc.notify_data_plane_room_changed(ws, room);
                }
            }),
            machine_monitor_sampler: service.machine_monitor_sampler(),
            clock: service.clock(),
            ids: service.ids(),
        }
    }
}

/// Starting a bridge blocks. Await this to the end: a handle dropped on the way leaks its tasks
/// and `online-host.lock`.
pub(crate) async fn start_bridge(
    bridge: Arc<dyn RemoteSyncBridge>,
    ctx: RemoteSyncContext,
) -> PortResult<Arc<dyn RemoteSyncHandle>> {
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let _guard = runtime.enter();
        bridge.start(ctx)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}
