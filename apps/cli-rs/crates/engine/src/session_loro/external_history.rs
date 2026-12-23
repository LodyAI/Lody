//! Sessions imported from an agent's own history (`externalHistory` in Session Meta).

use super::{
    json_to_loro_value, loro_to_json, non_empty_trimmed_str, write_history_entry_map_from_json,
};
use crate::hub::{LoroEngineHub, map_v2_err, wire_to_value};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro::{LoroDoc, LoroList, LoroMap};
use loro_json_patch::{JsonPath, PathSeg};
use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RpcResult};
use loro_repo_types::WirePath;
use serde_json::{Map, Value, json};

fn loro_error(error: loro::LoroError) -> PortError {
    PortError::new(PortErrorKind::Internal, error.to_string())
}

/// The agent session a new turn continues (TypeScript `resolveSessionAcpTargetId`): the
/// session's own, else the one it was imported from unless the two histories conflict.
pub(super) fn resumable_acp_session_id(fields: &Map<String, Value>) -> Option<String> {
    let own = non_empty_trimmed_str(fields.get("acpSessionId"));
    let Some(external) = fields.get("externalHistory").filter(|v| v.is_object()) else {
        return own;
    };
    let source = non_empty_trimmed_str(external.get("sourceAcpSessionId"));
    if own.is_some() && source.is_some() && own != source {
        return own;
    }
    let forks = fields.get("pendingAcpFork").is_some_and(Value::is_object);
    let conflicted = external["status"] == "sync_conflict";
    source.filter(|_| !forks && !conflicted)
}

pub(crate) fn read_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Value> {
    let path = JsonPath::from(vec![PathSeg::Key("externalHistoryCursor".to_owned())]);
    match hub.engine().execute(ClientRequest::DocRead {
        namespace: workspace_id.0.clone(),
        room: RoomKey::doc(format!("session-{session_id}")),
        path: WirePath(path),
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => wire_to_value(&value),
        Ok(_) | Err(RepoError::RoomNotFound(_) | RepoError::InvalidPatch(_)) => Ok(Value::Null),
        Err(error) => Err(map_v2_err(error)),
    }
}

pub(super) fn write(
    doc: &LoroDoc,
    expected_turns: usize,
    replace: bool,
    turns: &[Value],
    cursor: &Value,
    runtime_config: Option<&(String, Value)>,
) -> PortResult<()> {
    let history = doc.get_list("history");
    if history.len() != expected_turns {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "The session changed while its history was being imported.",
        ));
    }
    if replace {
        history.clear().map_err(loro_error)?;
    }
    for turn in turns {
        let map = history.push_container(LoroMap::new()).map_err(loro_error)?;
        write_history_entry_map_from_json(&map, turn)?;
    }

    let stored = doc.get_map("externalHistoryCursor");
    let hashes = stored
        .insert_container("importedTurnHashes", LoroList::new())
        .map_err(loro_error)?;
    for hash in cursor["importedTurnHashes"]
        .as_array()
        .into_iter()
        .flatten()
    {
        hashes.push(json_to_loro_value(hash)).map_err(loro_error)?;
    }
    for key in ["hashVersion", "storedHistoryBaseline"] {
        stored
            .insert(key, json_to_loro_value(&cursor[key]))
            .map_err(loro_error)?;
    }

    if let Some((user_turn_id, config)) = runtime_config {
        write_runtime_config(doc, user_turn_id, config)?;
    }
    Ok(())
}

fn write_runtime_config(doc: &LoroDoc, user_turn_id: &str, config: &Value) -> PortResult<()> {
    let stored = doc.get_map("acpRuntimeConfig");
    let previous = loro_to_json(&stored.get_deep_value());
    let same_session = previous["acpSessionId"] == config["acpSessionId"];
    let same_turn = same_session && previous["basedOnUserTurnId"] == user_turn_id;
    let mut next = config.clone();
    next["basedOnUserTurnId"] = json!(user_turn_id);
    for key in ["modeId", "modelId"] {
        // A value the agent did not repeat still holds within one turn.
        if next[key].is_null() && !same_turn {
            stored.delete(key).map_err(loro_error)?;
        }
    }
    if !same_session {
        stored.delete("availableCommands").map_err(loro_error)?;
    }
    let mut changed = false;
    for (key, value) in next.as_object().into_iter().flatten() {
        if !value.is_null() && previous[key] != *value {
            changed = true;
            stored
                .insert(key, json_to_loro_value(value))
                .map_err(loro_error)?;
        }
    }
    if changed {
        let revision = previous["revision"].as_i64().unwrap_or(0) + 1;
        stored.insert("revision", revision).map_err(loro_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_imported_session_continues_its_source_until_histories_conflict() {
        let resumes = |own: Value, status: &str, fork: Value| {
            let meta = json!({
                "acpSessionId": own,
                "pendingAcpFork": fork,
                "externalHistory": { "sourceAcpSessionId": "source", "status": status },
            });
            resumable_acp_session_id(meta.as_object().unwrap())
        };
        assert_eq!(
            resumes(Value::Null, "synced", Value::Null).as_deref(),
            Some("source")
        );
        assert_eq!(
            resumes(json!("own"), "sync_conflict", Value::Null).as_deref(),
            Some("own")
        );
        assert_eq!(resumes(json!("source"), "sync_conflict", Value::Null), None);
        let fork = json!({ "sourceAcpSessionId": "source", "forkSessionTurnId": "t" });
        assert_eq!(resumes(Value::Null, "synced", fork), None);
    }
}
