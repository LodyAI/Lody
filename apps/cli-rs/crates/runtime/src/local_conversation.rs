//! Owner-checked local project/agent choice listing and empty Roost conversation creation.

use std::{collections::BTreeMap, sync::Arc};

use lody_app::VerifiedPrincipal;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, PortError, PortErrorKind, PortResult, SessionId,
    WorkspaceId, WorkspaceSecurityMode, is_local_workspace_id,
};
use serde_json::{Value, json};

use crate::{DaemonRuntime, project_ops};

const PAGE_SIZE: usize = 20;
const MAX_TITLE_BYTES: usize = 256;

fn err(kind: PortErrorKind, message: &str) -> PortError {
    PortError::new(kind, message)
}

fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn selectable_agent<'a>(
    cfg: &'a Value,
    fallback_id: Option<&'a str>,
) -> Option<(&'a str, &'a str, &'a str)> {
    if cfg.get("enabled").and_then(Value::as_bool) == Some(false)
        || cfg.get("needsReview").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    Some((
        text(cfg.get("id")).or(fallback_id)?,
        text(cfg.get("cliType"))?,
        text(cfg.get("agentType"))?,
    ))
}

fn paginate(entries: BTreeMap<String, String>, after: Option<&str>) -> Value {
    let cursor = after;
    let mut rows: Vec<_> = entries
        .into_iter()
        .filter(|(id, _)| cursor.is_none_or(|c| id.as_str() > c))
        .filter(|(id, _)| id.len() <= 128)
        .take(PAGE_SIZE + 1)
        .collect();
    let more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next = if more {
        rows.last().map(|(id, _)| id.clone())
    } else {
        None
    };
    let items: Vec<Value> = rows
        .into_iter()
        .map(|(id, name)| json!({ "id": id, "name": name.chars().take(128).collect::<String>() }))
        .collect();
    json!({ "items": items, "next": next })
}

impl DaemonRuntime {
    fn authorize_local_roost<'a>(
        &'a self,
        caller: &'a VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
    ) -> PortResult<(&'a str, Arc<dyn DataPlaneSyncPort>)> {
        let VerifiedPrincipal::LocalHost {
            account_id: Some(uid),
            ..
        } = caller
        else {
            return Err(err(
                PortErrorKind::Forbidden,
                "local host owner is required",
            ));
        };
        let owner = uid.0.trim();
        if !owner.starts_with("local:") || owner.len() <= "local:".len() {
            return Err(err(
                PortErrorKind::Forbidden,
                "local owner identity is required",
            ));
        }
        if !is_local_workspace_id(&ws.0)
            || machine.0.trim().is_empty()
            || machine != &self.deps.machine_id
            || self
                .local_workspaces
                .as_ref()
                .is_some_and(|lw| lw.directory(ws).is_some())
        {
            return Err(err(
                PortErrorKind::Forbidden,
                "default local workspace on this machine is required",
            ));
        }
        if !matches!(
            self.deps.engine.read_workspace_security_mode(ws)?,
            WorkspaceSecurityMode::Plaintext
        ) {
            return Err(err(
                PortErrorKind::Forbidden,
                "plaintext local workspace is required",
            ));
        }
        let dp = self.data_plane.as_ref().cloned().ok_or_else(|| {
            err(
                PortErrorKind::Unavailable,
                "session data plane is unavailable",
            )
        })?;
        if self.loro_runner.is_none() {
            return Err(err(
                PortErrorKind::Unavailable,
                "local session runner is not running",
            ));
        }
        Ok((owner, dp))
    }

    /// Lists `{ items: [{ id, name }], next }` by `id` (20/page) without command or disk paths.
    pub fn local_roost_choices(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        kind: &str,
        after: Option<&str>,
    ) -> PortResult<Value> {
        let (_owner, dp) = self.authorize_local_roost(caller, machine, ws)?;
        if after.is_some_and(|c| c.len() > 128 || c.trim().is_empty()) {
            return Err(err(PortErrorKind::InvalidInput, "invalid choice cursor"));
        }
        let mut entries = BTreeMap::new();
        match kind {
            "project" => {
                for proj in
                    project_ops::with_project_store(&self.deps, ws, |store| store.list_projects())?
                {
                    let id = proj.project_id.0.trim();
                    if !id.is_empty() {
                        let name = proj.name.trim();
                        entries.insert(
                            id.to_string(),
                            if name.is_empty() { id } else { name }.to_string(),
                        );
                    }
                }
            }
            "agent" => {
                for cfg in dp.list_machine_agent_configs(ws, &machine.0)? {
                    if let Some((id, _, _)) = selectable_agent(&cfg, None) {
                        entries.insert(
                            id.to_string(),
                            text(cfg.get("name")).unwrap_or(id).to_string(),
                        );
                    }
                }
            }
            _ => {
                return Err(err(
                    PortErrorKind::InvalidInput,
                    "kind must be 'project' or 'agent'",
                ));
            }
        }
        Ok(paginate(entries, after))
    }

    /// Creates an empty ordinary local Roost conversation using a registered project and stored agent.
    pub fn create_local_roost(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        title: &str,
        project_id: &str,
        agent_config_id: &str,
    ) -> PortResult<SessionId> {
        let (owner, dp) = self.authorize_local_roost(caller, machine, ws)?;
        let (title, project_id, agent_config_id) =
            (title.trim(), project_id.trim(), agent_config_id.trim());
        if title.is_empty()
            || title.len() > MAX_TITLE_BYTES
            || project_id.is_empty()
            || agent_config_id.is_empty()
        {
            return Err(err(
                PortErrorKind::InvalidInput,
                "title, project_id, and agent_config_id are required",
            ));
        }
        let project = project_ops::with_project_store(&self.deps, ws, |store| {
            store.get_project(&lody_ports::LocalProjectId(project_id.into()))
        })?
        .ok_or_else(|| err(PortErrorKind::NotFound, "local project not found"))?;
        let agent = dp
            .read_agent_config(ws, &machine.0, agent_config_id)?
            .ok_or_else(|| err(PortErrorKind::NotFound, "agent config not found"))?;
        let (resolved_id, cli_type, agent_type) = selectable_agent(&agent, Some(agent_config_id))
            .ok_or_else(|| {
            err(
                PortErrorKind::InvalidInput,
                "agent config is not selectable",
            )
        })?;
        if resolved_id != agent_config_id {
            return Err(err(PortErrorKind::InvalidInput, "agent config id mismatch"));
        }
        let sid = SessionId(self.deps.ids.next_uuid());
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let fields = BTreeMap::from([
            ("id".to_string(), json!(sid.0)),
            ("machineId".to_string(), json!(machine.0)),
            ("userId".to_string(), json!(owner)),
            ("title".to_string(), json!(title)),
            ("status".to_string(), json!({ "type": "idle" })),
            ("historyBackend".to_string(), json!("roost")),
            ("titleSource".to_string(), json!("user")),
            ("isArchived".to_string(), json!(false)),
            (
                "createdAt".to_string(),
                json!(self.deps.clock.now_iso_utc()),
            ),
            ("lastMessageAt".to_string(), json!(now_ms)),
            ("lastActivityAt".to_string(), json!(now_ms)),
            ("agentConfigId".to_string(), json!(resolved_id)),
            ("cliType".to_string(), json!(cli_type)),
            ("agentType".to_string(), json!(agent_type)),
            (
                "project".to_string(),
                json!({ "kind": "local", "localProjectId": project.project_id.0, "name": project.name,"rootPath":project.root_path }),
            ),
        ]);
        dp.create_loro_session_meta(ws, &sid.0, &fields)?;
        if let Some(runner) = &self.loro_runner {
            runner.notify_room_changed(ws, &DataPlaneRoom::Meta);
        }
        Ok(sid)
    }
}
