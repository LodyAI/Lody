//! Owner-checked local project/agent choice listing and empty Roost conversation creation.

use std::{collections::BTreeMap, sync::Arc};

use lody_app::{VerifiedPrincipal, local_roost};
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

fn is_canonical_uuid_v4(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b') {
                    return false;
                }
            }
            _ => {
                if !(b.is_ascii_digit() || matches!(b, b'a'..=b'f')) {
                    return false;
                }
            }
        }
    }
    true
}

fn is_valid_session_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw.trim() == raw
        && !raw.starts_with("ps1_")
        && !raw.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn is_valid_title(title: &str) -> bool {
    !title.is_empty() && title.len() <= MAX_TITLE_BYTES && !title.chars().any(char::is_control)
}

fn extract_local_project_id(
    meta: &serde_json::Map<String, Value>,
    machine: &MachineId,
) -> Option<String> {
    meta.get("project")
        .and_then(Value::as_object)
        .filter(|p| text(p.get("kind")) == Some("local"))
        .and_then(|p| text(p.get("localProjectId")).map(ToOwned::to_owned))
        .or_else(|| {
            let prefix = format!("{}:local:", machine.0);
            text(meta.get("projectId"))
                .and_then(|pid| pid.strip_prefix(&prefix))
                .filter(|id| !id.is_empty())
                .map(ToOwned::to_owned)
        })
}

fn resolve_tab_root_from_lookup<F>(
    parent_sid: &SessionId,
    owner: &str,
    machine: &MachineId,
    lookup: F,
) -> PortResult<(SessionId, serde_json::Map<String, Value>)>
where
    F: Fn(&str) -> PortResult<Option<serde_json::Map<String, Value>>>,
{
    let parent_meta =
        lookup(&parent_sid.0)?.ok_or_else(|| err(PortErrorKind::NotFound, "parent not found"))?;
    if !local_roost::visible(&parent_sid.0, &parent_meta, owner, &machine.0) {
        return Err(err(
            PortErrorKind::Forbidden,
            "parent session is not accessible",
        ));
    }
    if local_roost::archived(&parent_meta) {
        return Err(err(PortErrorKind::Conflict, "parent session is archived"));
    }
    let (root_sid, root_meta) = if let Some(root_id) = text(parent_meta.get("parentSessionId")) {
        if !is_confirmed_tab_meta(&parent_meta) {
            return Err(err(PortErrorKind::InvalidInput, "not a confirmed tab"));
        }
        if !is_valid_session_id(root_id) {
            return Err(err(PortErrorKind::Forbidden, "invalid root session id"));
        }
        let root_meta =
            lookup(root_id)?.ok_or_else(|| err(PortErrorKind::NotFound, "root not found"))?;
        if !local_roost::visible(root_id, &root_meta, owner, &machine.0) {
            return Err(err(
                PortErrorKind::Forbidden,
                "root session is not accessible",
            ));
        }
        if text(root_meta.get("parentSessionId")).is_some() {
            return Err(err(
                PortErrorKind::InvalidInput,
                "nested tab parent is not allowed",
            ));
        }
        (SessionId(root_id.to_owned()), root_meta)
    } else {
        (parent_sid.clone(), parent_meta)
    };
    if local_roost::archived(&root_meta) {
        return Err(err(PortErrorKind::Conflict, "parent session is archived"));
    }
    Ok((root_sid, root_meta))
}

/// Fail-closed check that `meta` represents an explicit local child Tab rather
/// than a delegated/opened child session or an ambiguous legacy child record.
fn is_confirmed_tab_meta(meta: &serde_json::Map<String, Value>) -> bool {
    text(meta.get("parentSessionId")).is_some()
        && meta.get("isTabClosed").is_some_and(Value::is_boolean)
        && meta.get("openedBySessionId").is_none_or(Value::is_null)
        && meta.get("openedByRootSessionId").is_none_or(Value::is_null)
}

fn validate_tab_set_closed_target<F>(
    tab_sid: &SessionId,
    owner: &str,
    machine: &MachineId,
    closed: bool,
    lookup: F,
) -> PortResult<(SessionId, bool)>
where
    F: Fn(&str) -> PortResult<Option<serde_json::Map<String, Value>>>,
{
    let tab_meta =
        lookup(&tab_sid.0)?.ok_or_else(|| err(PortErrorKind::NotFound, "tab session not found"))?;
    if !local_roost::visible(&tab_sid.0, &tab_meta, owner, &machine.0) {
        return Err(err(
            PortErrorKind::Forbidden,
            "tab session is not accessible",
        ));
    }
    let Some(parent_id) = text(tab_meta.get("parentSessionId")) else {
        return Err(err(
            PortErrorKind::InvalidInput,
            "only child tab sessions can be closed or reopened",
        ));
    };
    if !is_confirmed_tab_meta(&tab_meta) {
        return Err(err(
            PortErrorKind::InvalidInput,
            "target session is not a confirmed tab",
        ));
    }
    if !is_valid_session_id(parent_id) {
        return Err(err(PortErrorKind::Forbidden, "invalid parent session id"));
    }
    if local_roost::archived(&tab_meta) {
        return Err(err(PortErrorKind::Conflict, "tab session is archived"));
    }
    let parent_meta =
        lookup(parent_id)?.ok_or_else(|| err(PortErrorKind::Conflict, "parent session missing"))?;
    if !local_roost::visible(parent_id, &parent_meta, owner, &machine.0) {
        return Err(err(
            PortErrorKind::Forbidden,
            "parent session is not accessible",
        ));
    }
    if text(parent_meta.get("parentSessionId")).is_some() {
        return Err(err(
            PortErrorKind::InvalidInput,
            "tab parent must be a root session",
        ));
    }
    if local_roost::archived(&parent_meta) {
        return Err(err(PortErrorKind::Conflict, "parent session is archived"));
    }
    let changed = tab_meta.get("isTabClosed").and_then(Value::as_bool) != Some(closed);
    Ok((SessionId(parent_id.to_owned()), changed))
}

const INHERITED_TAB_META_KEYS: [&str; 6] = [
    "parentConversationId",
    "workContext",
    "baseBranch",
    "isWorktree",
    "agentRoleId",
    "agentRoleRevision",
];

fn project_and_agent_still_match(
    project: Option<&Value>,
    expected_project: &Value,
    agent: Option<&Value>,
    expected_agent_id: &str,
    expected_cli_type: &str,
    expected_agent_type: &str,
) -> bool {
    if project != Some(expected_project) {
        return false;
    }
    let Some(agent) = agent else {
        return false;
    };
    selectable_agent(agent, Some(expected_agent_id))
        == Some((expected_agent_id, expected_cli_type, expected_agent_type))
}

fn inherited_root_fields_match(
    fresh_root: &serde_json::Map<String, Value>,
    machine: &MachineId,
    expected_project_id: &str,
    expected_agent_id: &str,
    derived_fields: &BTreeMap<String, Value>,
) -> bool {
    if extract_local_project_id(fresh_root, machine).as_deref() != Some(expected_project_id)
        || text(fresh_root.get("agentConfigId")) != Some(expected_agent_id)
    {
        return false;
    }
    INHERITED_TAB_META_KEYS
        .into_iter()
        .all(|key| fresh_root.get(key).filter(|v| !v.is_null()) == derived_fields.get(key))
}

#[allow(clippy::too_many_arguments)]
fn verify_existing_local_tab(
    sid: &SessionId,
    parent_sid: &SessionId,
    owner: &str,
    machine: &MachineId,
    title: &str,
    agent_config_id: &str,
    cli_type: &str,
    agent_type: &str,
    project: &Value,
    expected_fields: &BTreeMap<String, Value>,
    existing: &serde_json::Map<String, Value>,
) -> PortResult<bool> {
    if !local_roost::visible(&sid.0, existing, owner, &machine.0) {
        return Err(err(
            PortErrorKind::Forbidden,
            "existing tab is unavailable to this owner",
        ));
    }
    verify_existing_local_roost(
        sid,
        owner,
        machine,
        title,
        agent_config_id,
        cli_type,
        agent_type,
        project,
        existing,
    )?;
    if existing.get("parentSessionId").and_then(Value::as_str) != Some(parent_sid.0.as_str())
        || existing
            .get("openedBySessionId")
            .is_some_and(|v| !v.is_null())
        || existing
            .get("openedByRootSessionId")
            .is_some_and(|v| !v.is_null())
        || existing.get("isArchived").and_then(Value::as_bool) != Some(false)
        || local_roost::archived(existing)
    {
        return Err(err(
            PortErrorKind::Conflict,
            "existing session does not match createTab request",
        ));
    }
    let Some(is_tab_closed) = existing.get("isTabClosed").and_then(Value::as_bool) else {
        return Err(err(
            PortErrorKind::Conflict,
            "existing session is missing boolean isTabClosed",
        ));
    };
    if !INHERITED_TAB_META_KEYS
        .into_iter()
        .all(|key| existing.get(key).filter(|v| !v.is_null()) == expected_fields.get(key))
    {
        return Err(err(
            PortErrorKind::Conflict,
            "existing session inherited metadata does not match createTab request",
        ));
    }
    Ok(is_tab_closed)
}

#[allow(clippy::too_many_arguments)]
fn verify_existing_local_roost(
    sid: &SessionId,
    owner: &str,
    machine: &MachineId,
    title: &str,
    agent_config_id: &str,
    cli_type: &str,
    agent_type: &str,
    project: &Value,
    existing: &serde_json::Map<String, Value>,
) -> PortResult<()> {
    if existing.get("userId").and_then(Value::as_str) != Some(owner)
        || existing.get("machineId").and_then(Value::as_str) != Some(machine.0.as_str())
    {
        return Err(err(
            PortErrorKind::Forbidden,
            "existing session owner or machine does not match request",
        ));
    }
    if existing.get("id").and_then(Value::as_str) != Some(sid.0.as_str())
        || existing.get("historyBackend").and_then(Value::as_str) != Some("roost")
        || existing.get("title").and_then(Value::as_str) != Some(title)
        || existing.get("agentConfigId").and_then(Value::as_str) != Some(agent_config_id)
        || existing.get("cliType").and_then(Value::as_str) != Some(cli_type)
        || existing.get("agentType").and_then(Value::as_str) != Some(agent_type)
        || existing.get("project") != Some(project)
    {
        return Err(err(
            PortErrorKind::Conflict,
            "existing session does not match create request",
        ));
    }
    Ok(())
}

impl DaemonRuntime {
    pub(crate) fn authorize_local_roost<'a>(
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
    #[allow(clippy::too_many_arguments)]
    pub fn create_local_roost(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        title: &str,
        project_id: &str,
        agent_config_id: &str,
        sid: &SessionId,
    ) -> PortResult<SessionId> {
        let (owner, dp) = self.authorize_local_roost(caller, machine, ws)?;
        let (title, project_id, agent_config_id) =
            (title.trim(), project_id.trim(), agent_config_id.trim());
        if !is_canonical_uuid_v4(&sid.0) {
            return Err(err(
                PortErrorKind::InvalidInput,
                "session_id must be a canonical lowercase UUIDv4",
            ));
        }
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
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let expected_project = json!({
            "kind": "local",
            "localProjectId": project.project_id.0,
            "name": project.name,
            "rootPath": project.root_path
        });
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
            ("project".to_string(), expected_project.clone()),
        ]);
        if let Some(existing) = dp.create_loro_session_meta_if_absent(ws, &sid.0, &fields)? {
            verify_existing_local_roost(
                sid,
                owner,
                machine,
                title,
                resolved_id,
                cli_type,
                agent_type,
                &expected_project,
                &existing,
            )?;
            return Ok(sid.clone());
        }
        if let Some(runner) = &self.loro_runner {
            runner.notify_room_changed(ws, &DataPlaneRoom::Meta);
        }
        Ok(sid.clone())
    }

    /// Creates an empty local Roost child tab under an unarchived root session.
    /// Target machine, owner, project, and agent config are derived strictly from
    /// the verified root session; exact-match replay is idempotent without
    /// reopening a closed tab, and mismatched or deleted IDs fail closed.
    pub fn create_local_tab(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        parent: (&SessionId, &SessionId),
        tab_sid: &SessionId,
        title: &str,
    ) -> PortResult<Value> {
        let (owner, dp) = self.authorize_local_roost(caller, machine, ws)?;
        let title = title.trim();
        let (parent_sid, expected_root) = parent;
        if !is_valid_session_id(&parent_sid.0) {
            return Err(err(
                PortErrorKind::InvalidInput,
                "invalid parent session id",
            ));
        }
        if !is_canonical_uuid_v4(&tab_sid.0) {
            return Err(err(
                PortErrorKind::InvalidInput,
                "session_id must be a canonical lowercase UUIDv4",
            ));
        }
        if !is_valid_title(title) || tab_sid == parent_sid {
            return Err(err(
                PortErrorKind::InvalidInput,
                "valid title and distinct session_id are required",
            ));
        }
        let (root_sid, root_meta) =
            resolve_tab_root_from_lookup(parent_sid, owner, machine, |id| {
                dp.read_session_meta_fields_map(ws, id)
            })?;
        if &root_sid != expected_root {
            return Err(err(PortErrorKind::Conflict, "tab root changed"));
        }
        if tab_sid == &root_sid {
            return Err(err(
                PortErrorKind::InvalidInput,
                "tab session_id must differ from root session_id",
            ));
        }
        let project_id = extract_local_project_id(&root_meta, machine).ok_or_else(|| {
            err(
                PortErrorKind::InvalidInput,
                "parent session has no local project",
            )
        })?;
        let agent_config_id = text(root_meta.get("agentConfigId")).ok_or_else(|| {
            err(
                PortErrorKind::InvalidInput,
                "parent session has no agent config",
            )
        })?;
        let project = project_ops::with_project_store(&self.deps, ws, |store| {
            store.get_project(&lody_ports::LocalProjectId(project_id))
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
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let expected_project = json!({
            "kind": "local",
            "localProjectId": project.project_id.0,
            "name": project.name,
            "rootPath": project.root_path
        });
        let mut fields = BTreeMap::from([
            ("id".to_string(), json!(tab_sid.0)),
            ("machineId".to_string(), json!(machine.0)),
            ("userId".to_string(), json!(owner)),
            ("parentSessionId".to_string(), json!(root_sid.0)),
            ("isTabClosed".to_string(), json!(false)),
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
            ("project".to_string(), expected_project.clone()),
        ]);
        for key in INHERITED_TAB_META_KEYS {
            if let Some(value) = root_meta.get(key)
                && !value.is_null()
            {
                fields.insert(key.to_string(), value.clone());
            }
        }
        // Keep parent/root existence, owner, archive state, and inherited fields
        // inside the same conditional Meta `read_set` as tab creation.
        let mut guard_ids = vec![parent_sid.0.clone()];
        if root_sid != *parent_sid {
            guard_ids.push(root_sid.0.clone());
        }
        let verify_replay = |existing: &serde_json::Map<String, Value>| {
            verify_existing_local_tab(
                tab_sid,
                &root_sid,
                owner,
                machine,
                title,
                resolved_id,
                cli_type,
                agent_type,
                &expected_project,
                &fields,
                existing,
            )
        };
        if let Some(existing) = dp.create_loro_session_meta_if_absent_guarded(
            ws,
            &tab_sid.0,
            &guard_ids,
            &fields,
            &|snap| {
                let (fresh_root_sid, fresh_root_meta) =
                    resolve_tab_root_from_lookup(parent_sid, owner, machine, |id| {
                        Ok(snap.get(id).cloned().flatten())
                    })?;
                if fresh_root_sid != root_sid
                    || !inherited_root_fields_match(
                        &fresh_root_meta,
                        machine,
                        &project.project_id.0,
                        resolved_id,
                        &fields,
                    )
                {
                    return Err(err(
                        PortErrorKind::Conflict,
                        "parent session changed while creating tab",
                    ));
                }
                if let Some(Some(existing)) = snap.get(&tab_sid.0) {
                    verify_replay(existing)?;
                }
                // `project` and `agentConfig` live outside Meta, so we re-verify
                // them immediately before each conditional Meta write (not a fake
                // cross-store transaction).
                let fresh_project = project_ops::with_project_store(&self.deps, ws, |store| {
                    store.get_project(&project.project_id)
                })?
                .map(|p| {
                    json!({
                        "kind": "local",
                        "localProjectId": p.project_id.0,
                        "name": p.name,
                        "rootPath": p.root_path
                    })
                });
                let fresh_agent = dp.read_agent_config(ws, &machine.0, resolved_id)?;
                if !project_and_agent_still_match(
                    fresh_project.as_ref(),
                    &expected_project,
                    fresh_agent.as_ref(),
                    resolved_id,
                    cli_type,
                    agent_type,
                ) {
                    return Err(err(
                        PortErrorKind::Conflict,
                        "project or agent config changed while creating tab",
                    ));
                }
                Ok(())
            },
        )? {
            let is_tab_closed = verify_replay(&existing)?;
            return Ok(json!({
                "sessionId": tab_sid.0,
                "parentSessionId": root_sid.0,
                "title": title,
                "isTabClosed": is_tab_closed,
                "created": false,
            }));
        }
        if let Some(runner) = &self.loro_runner {
            runner.notify_room_changed(ws, &DataPlaneRoom::Meta);
        }
        Ok(json!({
            "sessionId": tab_sid.0,
            "parentSessionId": root_sid.0,
            "title": title,
            "isTabClosed": false,
            "created": true,
        }))
    }

    /// Sets `isTabClosed` on an authorized, unarchived local child tab session.
    /// Re-validates tab and root parent existence, ownership, linkage, and archive
    /// state inside the same conditional Meta `read_set` as the write.
    pub fn set_local_tab_closed(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        tab_sid: &SessionId,
        expected_parent: &str,
        closed: bool,
    ) -> PortResult<Value> {
        let (owner, dp) = self.authorize_local_roost(caller, machine, ws)?;
        if !is_valid_session_id(&tab_sid.0) {
            return Err(err(PortErrorKind::InvalidInput, "invalid tab session id"));
        }
        let (parent_sid, needs_write) =
            validate_tab_set_closed_target(tab_sid, owner, machine, closed, |id| {
                dp.read_session_meta_fields_map(ws, id)
            })?;
        if parent_sid.0 != expected_parent {
            return Err(err(PortErrorKind::Conflict, "tab parent changed"));
        }
        if needs_write {
            let fields = BTreeMap::from([("isTabClosed".to_string(), Value::Bool(closed))]);
            let changed = dp.update_loro_session_meta_fields_guarded(
                ws,
                &tab_sid.0,
                std::slice::from_ref(&parent_sid.0),
                &fields,
                &|snap| {
                    let (fresh_parent, should_write) =
                        validate_tab_set_closed_target(tab_sid, owner, machine, closed, |id| {
                            Ok(snap.get(id).cloned().flatten())
                        })?;
                    if fresh_parent != parent_sid {
                        return Err(err(
                            PortErrorKind::Conflict,
                            "tab parent changed while updating closed state",
                        ));
                    }
                    Ok(should_write)
                },
            )?;
            if changed && let Some(runner) = &self.loro_runner {
                runner.notify_room_changed(ws, &DataPlaneRoom::Meta);
            }
        }
        Ok(json!({
            "sessionId": tab_sid.0,
            "parentSessionId": parent_sid.0,
            "isTabClosed": closed,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_uuid_v4_validation_rejects_non_canonical_ids() {
        assert!(is_canonical_uuid_v4("550e8400-e29b-41d4-a716-446655440000"));
        assert!(!is_canonical_uuid_v4(
            "550E8400-E29B-41D4-A716-446655440000"
        ));
        assert!(!is_canonical_uuid_v4(
            "550e8400-e29b-11d4-a716-446655440000"
        ));
        assert!(!is_canonical_uuid_v4(
            "550e8400-e29b-41d4-7716-446655440000"
        ));
        assert!(!is_canonical_uuid_v4("550e8400e29b41d4a716446655440000"));
    }

    #[test]
    fn verify_existing_local_roost_checks_owner_machine_and_fields() {
        let sid = SessionId("550e8400-e29b-41d4-a716-446655440000".to_string());
        let machine = MachineId("m-1".to_string());
        let project = json!({
            "kind": "local",
            "localProjectId": "p-1",
            "name": "repo",
            "rootPath": "/tmp/repo"
        });
        let base = json!({
            "id": sid.0,
            "userId": "local:u1",
            "machineId": "m-1",
            "historyBackend": "roost",
            "title": "Hello",
            "agentConfigId": "cfg-1",
            "cliType": "custom",
            "agentType": "scripted",
            "project": project,
        })
        .as_object()
        .cloned()
        .unwrap();

        assert!(
            verify_existing_local_roost(
                &sid, "local:u1", &machine, "Hello", "cfg-1", "custom", "scripted", &project,
                &base,
            )
            .is_ok()
        );
        let owner_err = verify_existing_local_roost(
            &sid, "local:u2", &machine, "Hello", "cfg-1", "custom", "scripted", &project, &base,
        )
        .unwrap_err();
        assert_eq!(owner_err.kind, PortErrorKind::Forbidden);
        let title_err = verify_existing_local_roost(
            &sid, "local:u1", &machine, "Other", "cfg-1", "custom", "scripted", &project, &base,
        )
        .unwrap_err();
        assert_eq!(title_err.kind, PortErrorKind::Conflict);
        let backend_err = verify_existing_local_roost(
            &sid,
            "local:u1",
            &machine,
            "Hello",
            "cfg-1",
            "custom",
            "scripted",
            &project,
            &json!({
                "id": sid.0,
                "userId": "local:u1",
                "machineId": "m-1",
                "historyBackend": "loro",
                "title": "Hello",
                "agentConfigId": "cfg-1",
                "cliType": "custom",
                "agentType": "scripted",
                "project": project,
            })
            .as_object()
            .cloned()
            .unwrap(),
        )
        .unwrap_err();
        assert_eq!(backend_err.kind, PortErrorKind::Conflict);
    }

    #[test]
    fn tab_validation_enforces_root_normalization_parent_match_and_close_guards() {
        let tab_sid = SessionId("550e8400-e29b-41d4-a716-446655440000".to_string());
        let root_sid = SessionId("root".to_string());
        let machine = MachineId("m-1".to_string());
        let project = json!({
            "kind": "local",
            "localProjectId": "p-1",
            "name": "repo",
            "rootPath": "/tmp/repo"
        });
        let make = |val: Value| val.as_object().cloned().unwrap();
        let store = BTreeMap::from([
            (
                "root".to_string(),
                make(json!({
                    "id": "root",
                    "userId": "local:u1",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                    "isArchived": false,
                    "project": project,
                })),
            ),
            (
                tab_sid.0.clone(),
                make(json!({
                    "id": tab_sid.0,
                    "userId": "local:u1",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                    "parentSessionId": "root",
                    "isArchived": false,
                    "isTabClosed": true,
                    "title": "Tab",
                    "agentConfigId": "cfg-1",
                    "cliType": "custom",
                    "agentType": "scripted",
                    "project": project,
                    "baseBranch": "main",
                })),
            ),
            (
                "delegated".to_string(),
                make(json!({
                    "id": "delegated",
                    "userId": "local:u1",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                    "parentSessionId": "root",
                    "openedBySessionId": "root",
                    "isTabClosed": false,
                })),
            ),
            (
                "legacy-unknown".to_string(),
                make(json!({
                    "id": "legacy-unknown",
                    "userId": "local:u1",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                    "parentSessionId": "root",
                })),
            ),
            (
                "foreign".to_string(),
                make(json!({
                    "id": "foreign",
                    "userId": "local:u2",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                })),
            ),
            (
                "arch-root".to_string(),
                make(json!({
                    "id": "arch-root",
                    "userId": "local:u1",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                    "isArchived": true,
                })),
            ),
            (
                "nested".to_string(),
                make(json!({
                    "id": "nested",
                    "userId": "local:u1",
                    "machineId": "m-1",
                    "historyBackend": "roost",
                    "parentSessionId": tab_sid.0,
                })),
            ),
        ]);
        let lookup = |id: &str| Ok(store.get(id).cloned());

        let (resolved, _) =
            resolve_tab_root_from_lookup(&tab_sid, "local:u1", &machine, lookup).unwrap();
        assert_eq!(resolved, root_sid);
        assert_eq!(
            resolve_tab_root_from_lookup(&SessionId("nested".into()), "local:u1", &machine, lookup)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            resolve_tab_root_from_lookup(
                &SessionId("foreign".into()),
                "local:u1",
                &machine,
                lookup
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            resolve_tab_root_from_lookup(
                &SessionId("arch-root".into()),
                "local:u1",
                &machine,
                lookup
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        let expected_fields = BTreeMap::from([("baseBranch".to_string(), json!("main"))]);
        assert!(
            verify_existing_local_tab(
                &tab_sid,
                &root_sid,
                "local:u1",
                &machine,
                "Tab",
                "cfg-1",
                "custom",
                "scripted",
                &project,
                &expected_fields,
                &store[&tab_sid.0],
            )
            .unwrap()
        );
        // Wrong parent, archived, missing/non-bool isTabClosed, openedBySessionId, or inherited mismatch all fail.
        assert_eq!(
            verify_existing_local_tab(
                &tab_sid,
                &SessionId("other-root".into()),
                "local:u1",
                &machine,
                "Tab",
                "cfg-1",
                "custom",
                "scripted",
                &project,
                &expected_fields,
                &store[&tab_sid.0],
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );
        let conflict = PortErrorKind::Conflict;
        let forbidden = PortErrorKind::Forbidden;
        for (k, v, kind) in [
            ("isArchived", json!(true), conflict),
            ("isTabClosed", json!("true"), conflict),
            ("openedBySessionId", json!("root"), conflict),
            ("baseBranch", json!("other"), conflict),
            ("visibility", json!("private"), forbidden),
            ("ownerUserId", json!("local:other"), forbidden),
            ("importFence", json!("pending"), forbidden),
            ("contentMode", json!("encrypted"), forbidden),
        ] {
            let mut tampered = store[&tab_sid.0].clone();
            tampered.insert(k.to_string(), v);
            assert_eq!(
                verify_existing_local_tab(
                    &tab_sid,
                    &root_sid,
                    "local:u1",
                    &machine,
                    "Tab",
                    "cfg-1",
                    "custom",
                    "scripted",
                    &project,
                    &expected_fields,
                    &tampered,
                )
                .unwrap_err()
                .kind,
                kind
            );
        }
        let mut missing_closed = store[&tab_sid.0].clone();
        missing_closed.remove("isTabClosed");
        assert_eq!(
            verify_existing_local_tab(
                &tab_sid,
                &root_sid,
                "local:u1",
                &machine,
                "Tab",
                "cfg-1",
                "custom",
                "scripted",
                &project,
                &expected_fields,
                &missing_closed,
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        assert_eq!(
            validate_tab_set_closed_target(&root_sid, "local:u1", &machine, true, lookup)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            validate_tab_set_closed_target(
                &SessionId("delegated".into()),
                "local:u1",
                &machine,
                true,
                lookup
            )
            .unwrap_err()
            .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            validate_tab_set_closed_target(
                &SessionId("legacy-unknown".into()),
                "local:u1",
                &machine,
                true,
                lookup
            )
            .unwrap_err()
            .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            validate_tab_set_closed_target(&tab_sid, "local:u1", &machine, true, lookup).unwrap(),
            (root_sid.clone(), false)
        );
        assert_eq!(
            validate_tab_set_closed_target(&tab_sid, "local:u1", &machine, false, lookup).unwrap(),
            (root_sid, true)
        );
        // Concurrent root field change invalidates derived tab creation fields.
        let derived = BTreeMap::from([("baseBranch".to_string(), json!("main"))]);
        let mut fresh_root = store["root"].clone();
        fresh_root.insert("agentConfigId".to_string(), json!("cfg-1"));
        fresh_root.insert("baseBranch".to_string(), json!("main"));
        assert!(inherited_root_fields_match(
            &fresh_root,
            &machine,
            "p-1",
            "cfg-1",
            &derived
        ));
        fresh_root.insert("baseBranch".to_string(), json!("release"));
        assert!(!inherited_root_fields_match(
            &fresh_root,
            &machine,
            "p-1",
            "cfg-1",
            &derived
        ));
        fresh_root.insert("baseBranch".to_string(), json!("main"));
        fresh_root.insert("agentConfigId".to_string(), json!("cfg-2"));
        assert!(!inherited_root_fields_match(
            &fresh_root,
            &machine,
            "p-1",
            "cfg-1",
            &derived
        ));
        // Re-check detects deleted project, disabled agent, or changed agent identity.
        let active_agent = json!({
            "id": "cfg-1",
            "cliType": "custom",
            "agentType": "scripted",
            "enabled": true
        });
        assert!(project_and_agent_still_match(
            Some(&project),
            &project,
            Some(&active_agent),
            "cfg-1",
            "custom",
            "scripted",
        ));
        assert!(!project_and_agent_still_match(
            None,
            &project,
            Some(&active_agent),
            "cfg-1",
            "custom",
            "scripted",
        ));
        let mut disabled_agent = active_agent.clone();
        disabled_agent["enabled"] = json!(false);
        assert!(!project_and_agent_still_match(
            Some(&project),
            &project,
            Some(&disabled_agent),
            "cfg-1",
            "custom",
            "scripted",
        ));
        assert!(!project_and_agent_still_match(
            Some(&project),
            &project,
            None,
            "cfg-1",
            "custom",
            "scripted",
        ));
    }
}
