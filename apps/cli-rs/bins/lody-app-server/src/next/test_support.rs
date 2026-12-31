//! Exercise the assembled runtime and real local store through two independent
//! Next connections. All identities, dates and content belong to this fixture.

use super::{AppServerState, Connection, DesktopNextAction, DesktopWindow};
use crate::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_app_protocol::DaemonStartParams;
use lody_env::{HostEnv, keys};
use lody_ports::{DataPlaneSyncPort as _, SequentialIdGenerator, VirtualClock, WorkspaceId};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::Arc};

pub(super) async fn server(home: &Path) -> Arc<AppServerState> {
    let dir = home.join("d");
    let env = HostEnv::from_lookup(|key| match key {
        keys::HOME => Some(home.to_string_lossy().into_owned()),
        keys::LODY_DATA_DIR => Some(dir.to_string_lossy().into_owned()),
        keys::LODY_PLATFORM => Some("local".to_owned()),
        keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
        keys::USER => Some("tester".to_owned()),
        _ => None,
    })
    .expect("host env");
    let mut cfg = AppServerAssemblyConfig::new(
        dir.clone(),
        "host-next-doc".to_owned(),
        None,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
        Arc::new(SequentialIdGenerator::new(1)),
    );
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.host_env = Some(env);
    cfg.daemon_config.enable_local_ipc = false;
    let state = Box::pin(build_assembled_server_state(cfg))
        .await
        .expect("assemble");
    fs::write(
        dir.join("local-identity.json"),
        br#"{"userId":"local:owner"}"#,
    )
    .expect("owner");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_docs","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("workspace");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start client");
    state
}

/// Seed the production data plane before either window acquires its Meta view.
/// No installed provider or account is required to verify local admission.
pub(super) fn seed_session(state: &AppServerState, sid: &str) -> WorkspaceId {
    let ws = WorkspaceId("lw_docs".to_owned());
    let machine = state.agent_subsystem.active_machine_id().expect("machine");
    let hub = state.owned_engine_hub.as_ref().expect("local storage");
    hub.create_loro_session_meta(
        &ws,
        sid,
        &std::collections::BTreeMap::from([
            ("id".to_owned(), json!(sid)),
            ("machineId".to_owned(), json!(machine)),
            ("userId".to_owned(), json!("local:owner")),
            ("historyBackend".to_owned(), json!("roost")),
            ("cliType".to_owned(), json!("builtin")),
            ("agentType".to_owned(), json!("claude")),
            ("agentConfigId".to_owned(), json!("unconfigured-fixture")),
            ("status".to_owned(), json!({"type":"idle"})),
            ("title".to_owned(), json!("Synthetic conversation")),
            ("titleSource".to_owned(), json!("user")),
        ]),
    )
    .expect("owned session");
    ws
}

pub(super) struct Window {
    state: Arc<AppServerState>,
    pub(super) connection: Connection,
    pub(super) window: Arc<DesktopWindow>,
    id: &'static str,
}

impl Window {
    pub(super) async fn attach(state: &Arc<AppServerState>, id: &'static str) -> Self {
        let window = state
            .ports
            .client_port
            .clone()
            .open_desktop_window(Arc::new(|_| {}))
            .expect("window");
        let connection = Connection::default();
        let reply = connection
            .dispatch(
                state,
                window.clone(),
                Arc::new(|_| {}),
                DesktopNextAction::Attach,
                json!({}),
                id,
            )
            .await;
        assert_eq!(reply["value"]["workspaceId"], "lw_docs", "{reply}");
        Self {
            state: state.clone(),
            connection,
            window,
            id,
        }
    }

    pub(super) async fn request(&self, action: DesktopNextAction, data: Value) -> Value {
        self.connection
            .dispatch(
                &self.state,
                self.window.clone(),
                Arc::new(|_| {}),
                action,
                json!({ "workspaceId": "lw_docs", "data": data }),
                self.id,
            )
            .await
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        self.connection.close();
        self.window.close();
    }
}
