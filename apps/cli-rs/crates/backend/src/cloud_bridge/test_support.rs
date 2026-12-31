//! A coordinator without network or engine, for tests of the bridge's own decisions.

use super::{CloudCoordinator, CloudSessionRuntime};
use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
use crate::cloud_link::{SecretString, TokenSnapshot};
use crate::convex_client::ConvexAsyncClient;
use crate::fake_rooms::FakeRooms;
use crate::loro_streams::StreamsHttpClient;
use lody_ports::{
    BackendNetworkPolicy, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, MachineHostType, PortResult, RemoteCatalogBootstrap, RemoteSyncContext,
    SequentialIdGenerator, VirtualClock, WorkspaceId,
};
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub(crate) struct NoData;

impl DataPlaneSyncPort for NoData {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        unreachable!("the engine moves the data")
    }

    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        unreachable!("the engine moves the data")
    }
}

struct NoWindows;

impl DataPlanePushSink for NoWindows {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<serde_json::Value>) {}
}

pub(crate) fn token(generation: u64) -> TokenSnapshot {
    TokenSnapshot {
        token: SecretString::new(format!("token-{generation}")),
        gateway_base_url: "http://127.0.0.1:1".to_string(),
        generation,
        exp_ms: 9_999_999_999,
    }
}

pub(super) fn context(sync_port: Arc<dyn DataPlaneSyncPort>) -> RemoteSyncContext {
    RemoteSyncContext {
        host_type: MachineHostType::User,
        session_control: None,
        on_workspace_access_revoked: None,
        preview_control: None,
        provider_check: None,
        code_collab_rpc: None,
        code_collab_streams_auth: None,
        data_dir: PathBuf::from("/nonexistent"),
        machine_id: "machine".to_string(),
        default_machine_name: "Machine".to_string(),
        cli_version: "0.0.0-test".to_string(),
        os: "macos".to_string(),
        bootstrap: RemoteCatalogBootstrap {
            user_id: "user".to_string(),
            machine_name: None,
            workspaces: Vec::new(),
        },
        sync_port,
        local_push_sink: Arc::new(NoWindows),
        room_changed_notifier: Arc::new(|_, _| {}),
        machine_monitor_sampler: None,
        clock: Arc::new(VirtualClock::new(1_000)),
        ids: Arc::new(SequentialIdGenerator::new(1)),
    }
}

pub(super) fn coordinator(ctx: RemoteSyncContext, rooms: &FakeRooms) -> Arc<CloudCoordinator> {
    let origin = "http://127.0.0.1:1".to_string();
    let cfg = CloudSessionConfig {
        auth_base_url: origin.clone(),
        convex_base_url: origin.clone(),
        api_base_url: origin,
        ws_enabled: false,
        credentials: CloudCredentials {
            token: "cli-token".to_string(),
            user_id: Some(ctx.bootstrap.user_id.clone()),
            machine_id: Some(ctx.machine_id.clone()),
            machine_name: None,
        },
        network: BackendNetworkPolicy::default(),
    };
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).expect("convex client"));
    let streams = StreamsHttpClient::new(&cfg.network).expect("streams client");
    let data_dir = ctx.data_dir.clone();
    Arc::new(CloudCoordinator::new(
        ctx,
        CloudSessionRuntime::new(convex, cfg, None, None, data_dir),
        streams,
        Arc::new(rooms.clone()),
        CancellationToken::new(),
    ))
}
