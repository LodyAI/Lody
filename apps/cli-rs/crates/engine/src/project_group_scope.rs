//! Which local projects a project group session can reach, for machine sharing decisions.

use crate::hub::LoroEngineHub;
use crate::session_loro::read_session_meta_fields;
use lody_ports::{LocalProjectId, MachineId, PortResult, SessionId, WorkspaceId};
use loro_repo_engine::RoomKey;
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::sync::Arc;

/// Counts more rather than less: an extra project only adds one that must be shared.
pub(crate) fn local_projects(
    hub: &Arc<LoroEngineHub>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    machine_id: &MachineId,
) -> PortResult<Vec<LocalProjectId>> {
    let Some(mut fields) = read_session_meta_fields(hub, workspace_id, &session_id.0)? else {
        return Ok(Vec::new());
    };
    // A child Tab works in its parent's directory.
    if let Some(parent) = text(fields.get("parentSessionId"))
        && let Some(parent) = read_session_meta_fields(hub, workspace_id, parent)?
    {
        fields = parent;
    }
    let Some(members) = fields
        .get("projectRun")
        .and_then(|run| run.get("members"))
        .and_then(Value::as_object)
    else {
        return Ok(Vec::new());
    };
    let (mut ids, unpinned) = member_projects(members, machine_id);
    if !unpinned.is_empty() {
        let room = RoomKey::flock(format!("{}:mf:{}", workspace_id.0, machine_id.0));
        for (key, row) in hub.flock_scan_prefix(workspace_id, &room, &["localProject"])? {
            let id = text(row.get("id")).or_else(|| key.get(1).map(String::as_str));
            if let (Some(id), Some(name)) = (id, text(row.get("githubRepoFullName")))
                && unpinned.contains(&name.to_lowercase())
            {
                ids.insert(id.to_owned());
            }
        }
    }
    Ok(ids.into_iter().map(LocalProjectId).collect())
}

fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// Named local projects, and repositories that may run from any local copy.
fn member_projects(
    members: &Map<String, Value>,
    machine_id: &MachineId,
) -> (BTreeSet<String>, BTreeSet<String>) {
    let (mut ids, mut repositories) = (BTreeSet::new(), BTreeSet::new());
    for member in members.values() {
        for place in [member.get("src"), member.get("repositoryCheckout")]
            .into_iter()
            .flatten()
        {
            if text(place.get("machineId")) == Some(&machine_id.0)
                && let Some(id) = text(place.get("localProjectId"))
            {
                ids.insert(id.to_owned());
            }
            if place.get("preferLocal").and_then(Value::as_bool) == Some(true)
                && let Some(name) = text(place.get("repoFullName"))
            {
                repositories.insert(name.to_lowercase());
            }
        }
    }
    (ids, repositories)
}
