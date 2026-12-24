use async_trait::async_trait;
use lody_client::desktop_workspace::{DesktopEventSink, DesktopWindow};
use lody_client::today::{TodayCommand, TodayManager};
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEvent, ClientReply, ClientStartConfig,
    ExternalDocBridgePort, LodyClientPort, LodyClientRuntime,
};
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::RepoClient;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::broadcast;

/// Real [`LodyClientPort`] wrapper combining [`LodyClientRuntime`] (`LoroE2eeRuntimeEngine` +
/// `LodyExternalDocBridge`) and [`TodayManager`] for `ClientCommand::Extended { namespace: "today", .. }`.
pub struct AssembledLodyClientPort {
    runtime: Arc<LodyClientRuntime>,
    today: Arc<TodayManager>,
    repo_client: Option<Arc<RepoClient>>,
}

impl AssembledLodyClientPort {
    /// Wraps `runtime` with a fresh in-memory [`TodayManager`] backed by `clock`.
    pub fn new(runtime: Arc<LodyClientRuntime>, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            runtime,
            today: Arc::new(TodayManager::new(clock)),
            repo_client: None,
        }
    }

    /// Like [`Self::new`], but each `start` binds Today pages to `repo_client` so they persist
    /// in the workspace namespace (sealed by the E2EE gate) and sync to the profile's Streams.
    pub fn with_repo_client(
        runtime: Arc<LodyClientRuntime>,
        repo_client: Arc<RepoClient>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        Self {
            repo_client: Some(repo_client),
            ..Self::new(runtime, clock)
        }
    }

    /// Accesses the underlying [`LodyClientRuntime`].
    pub fn client_runtime(&self) -> &Arc<LodyClientRuntime> {
        &self.runtime
    }

    /// Accesses the underlying [`TodayManager`].
    pub fn today_manager(&self) -> &Arc<TodayManager> {
        &self.today
    }
}

fn json_str_arg<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("payload.{key} must be a non-empty string"),
            )
        })
}

fn resolve_today_workspace_id(runtime: &LodyClientRuntime, payload: &Value) -> PortResult<String> {
    if let Some(ws) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(ws.to_string());
    }
    runtime.active_workspace().map(|w| w.0).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "payload.workspaceId is required when no active workspace is selected",
        )
    })
}

async fn execute_today_command(
    runtime: &LodyClientRuntime,
    today: &Arc<TodayManager>,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    if !runtime.is_started() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "lody client runtime is stopped; call start() first",
        ));
    }

    if action == "close_all" {
        today.close_all()?;
        return Ok(ClientReply::Accepted);
    }

    let workspace_id = resolve_today_workspace_id(runtime, &payload)?;
    let ws = WorkspaceId(workspace_id.clone());
    if matches!(
        runtime.e2ee_engine().workspace_security_mode(&ws),
        WorkspaceSecurityMode::Encrypted { .. }
    ) {
        drop(runtime.e2ee_engine().open_inbound_bytes(&ws, &[]).await?);
    }

    let user_id = json_str_arg(&payload, "userId")?;
    let data = match action {
        "list_dates" => serde_json::to_value(today.list_dates(&workspace_id, user_id)?),
        "open_page" => {
            let date = json_str_arg(&payload, "date")?;
            let cached = payload.get("cachedSnapshotBase64").and_then(Value::as_str);
            let page = if today.has_repo_client() {
                // A cached snapshot seeds the page before the persisted baseline merges in.
                if let Some(b64) = cached {
                    drop(today.open_page(&workspace_id, user_id, date, Some(b64))?);
                }
                let synced = today.open_page_synced(&workspace_id, user_id, date).await?;
                if cached.is_some() {
                    today.sync_page(&workspace_id, user_id, date).await?
                } else {
                    synced
                }
            } else {
                today.open_page(&workspace_id, user_id, date, cached)?
            };
            serde_json::to_value(page)
        }
        "close_page" => {
            let date = json_str_arg(&payload, "date")?;
            today.close_page(&workspace_id, user_id, date)?;
            Ok(json!({ "closed": true }))
        }
        "get_subtree" => {
            let date = json_str_arg(&payload, "date")?;
            let root_id = json_str_arg(&payload, "rootId")?;
            serde_json::to_value(today.get_subtree(&workspace_id, user_id, date, root_id)?)
        }
        "command" => {
            let date = json_str_arg(&payload, "date")?;
            let cmd_val = payload
                .get("command")
                .cloned()
                .unwrap_or_else(|| payload.clone());
            let cmd: TodayCommand = serde_json::from_value(cmd_val).map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid TodayCommand: {e}"),
                )
            })?;
            let result = today.run_command(&workspace_id, user_id, date, cmd)?;
            if result.changed && today.has_repo_client() {
                today
                    .flush_page_updates(&workspace_id, user_id, date)
                    .await?;
                if let Some(other) = &result.other_page {
                    today
                        .flush_page_updates(&workspace_id, user_id, &other.date)
                        .await?;
                }
            }
            serde_json::to_value(result)
        }
        "extract" => {
            let date = json_str_arg(&payload, "date")?;
            let ids: Vec<String> = payload
                .get("ids")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let include_ancestors = payload
                .get("includeAncestors")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            serde_json::to_value(today.extract(
                &workspace_id,
                user_id,
                date,
                &ids,
                include_ancestors,
            )?)
        }
        "append_session" => {
            let date = json_str_arg(&payload, "date")?;
            let session_id = json_str_arg(&payload, "sessionId")?;
            let cached = payload.get("cachedSnapshotBase64").and_then(Value::as_str);
            if today.has_repo_client() {
                serde_json::to_value(
                    today
                        .append_session_synced(&workspace_id, user_id, date, session_id, cached)
                        .await?,
                )
            } else {
                serde_json::to_value(today.append_session(
                    &workspace_id,
                    user_id,
                    date,
                    session_id,
                    cached,
                )?)
            }
        }
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported today action '{other}'"),
            ));
        }
    }
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    Ok(ClientReply::Json {
        schema_version: 1,
        data,
    })
}

#[async_trait]
impl LodyClientPort for AssembledLodyClientPort {
    async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
        let remote_id = config
            .connectivity_mode()?
            .streams_sync_url()
            .map(|_| lody_client::runtime::DEFAULT_REMOTE_ID.to_string());
        self.runtime.start(config).await?;
        if let Some(repo_client) = &self.repo_client {
            self.today.attach_runtime(&self.runtime);
            self.today.attach_repo_client(
                Arc::clone(repo_client),
                Some(Arc::clone(self.runtime.e2ee_engine())),
                remote_id,
            );
        }
        Ok(())
    }

    async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()> {
        self.runtime.set_active(workspace_id).await
    }

    async fn stop(&self) -> PortResult<()> {
        drop(self.today.close_all());
        self.runtime.stop().await
    }

    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        if let ClientCommand::Extended {
            ref namespace,
            ref action,
            ..
        } = command
            && namespace == "today"
        {
            let ClientCommand::Extended { payload, .. } = command else {
                return Err(PortError::new(PortErrorKind::Internal, "unreachable"));
            };
            return execute_today_command(&self.runtime, &self.today, action, payload).await;
        }
        self.runtime.execute(command).await
    }

    fn open_desktop_window(&self, sink: DesktopEventSink) -> Option<Arc<DesktopWindow>> {
        Some(Arc::new(DesktopWindow::new(
            Arc::clone(&self.runtime),
            sink,
        )))
    }

    async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<ClientEvent>> {
        self.runtime.subscribe_events().await
    }

    fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
        self.runtime.doc_bridge()
    }

    fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
        Some(self.runtime.e2ee_engine().as_ref())
    }
}

#[cfg(test)]
mod tests {
    use crate::assembly::{
        AgentSubsystemController, AgentSubsystemDisableParams, AgentSubsystemEnableParams,
        AppServerAssemblyConfig, build_assembled_server_state,
    };
    use lody_ports::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
    use std::sync::Arc;

    #[tokio::test]
    async fn agent_subsystem_status_reports_connected_workspaces_and_local_e2ee_control_tracks_lifecycle()
     {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            "test-secret-0123456789abcdef0123456789abcdef".to_string(),
            None,
            clock,
            ids,
        );
        cfg.initial_agent_subsystem_enabled = false;
        cfg.daemon_config.enable_local_ipc = false;

        let state = build_assembled_server_state(cfg)
            .await
            .expect("build assembled server state");

        let disabled = state
            .agent_subsystem
            .status(1)
            .await
            .expect("disabled status");
        assert!(!disabled.enabled);
        assert!(disabled.connected_workspaces.is_empty());

        let enabled = state
            .agent_subsystem
            .enable(AgentSubsystemEnableParams::default(), 2)
            .await
            .expect("enable subsystem");
        assert!(enabled.enabled);
        assert!(enabled.machine_id.is_some());
        assert!(enabled.connected_workspaces.is_empty());

        let after_disable = state
            .agent_subsystem
            .disable(AgentSubsystemDisableParams::default(), 3)
            .await
            .expect("disable subsystem");
        assert!(!after_disable.enabled);
        assert!(after_disable.connected_workspaces.is_empty());

        let stub = AgentSubsystemController::stub(false);
        assert!(
            stub.status(0)
                .await
                .expect("stub status")
                .connected_workspaces
                .is_empty()
        );

        state.agent_subsystem.shutdown().await;
        state.shutdown_storage().await;
    }
}
