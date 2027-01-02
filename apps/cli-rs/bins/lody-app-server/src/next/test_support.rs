//! Exercise the assembled runtime and real local store through two independent
//! Next connections. All identities, dates and content belong to this fixture.

use super::{
    AppServerState, Connection, DEADLINE, DesktopWindow, Error, MESSAGE_BYTES, check_size, wire,
};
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
    pub(super) connection: Connection,
    pub(super) window: Arc<DesktopWindow>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TestHostAction {
    Rewrite,
    Automation,
    Inbox,
    Manage,
    Doc,
    Queue,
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
        let attached = connection
            .attach_canonical(
                state,
                window.clone(),
                Arc::new(|_| {}),
                id,
                lody_app_protocol::next::WorkspaceAttachParams::default(),
            )
            .await
            .expect("attach");
        assert_eq!(attached.workspace_id.0, "lw_docs");
        Self { connection, window }
    }

    pub(super) async fn request(&self, action: TestHostAction, data: Value) -> Value {
        let payload = json!({ "workspaceId": "lw_docs", "data": data });
        let run = async {
            let host = self.connection.require_host()?;
            if payload.get("workspaceId").and_then(Value::as_str) != Some(host.owner.ws.0.as_str())
            {
                return Err(Error::Unauthorized);
            }
            check_size(&payload, MESSAGE_BYTES + 1024)?;
            if host.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            host.verify().await?;
            let result = match action {
                TestHostAction::Rewrite => Box::pin(host.rewrite(data)).await,
                TestHostAction::Automation => Box::pin(host.automation(data)).await,
                TestHostAction::Inbox => Box::pin(host.inbox(data)).await,
                TestHostAction::Manage => Box::pin(host.manage(data)).await,
                TestHostAction::Doc => Box::pin(host.doc(data)).await,
                TestHostAction::Queue => Box::pin(host.queue(data)).await,
            };
            host.verify().await?;
            wire(result?)
        };
        let result = tokio::select! {
            biased;
            () = self.connection.cancel.cancelled() => Err(Error::Closed),
            value = tokio::time::timeout(DEADLINE, run) => value.unwrap_or(Err(Error::Unconfirmed)),
        };
        match result {
            Ok(v) if !self.connection.cancel.is_cancelled() => json!({"value": v}),
            Ok(_) => json!({"error": Error::Closed}),
            Err(e) => json!({"error": e}),
        }
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        self.connection.close();
        self.window.close();
    }
}
