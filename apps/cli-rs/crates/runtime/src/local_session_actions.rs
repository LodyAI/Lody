//! Local Desktop session management. Derive lifecycle targets from one live
//! repository snapshot and hold the submission gates until the Meta CAS settles.

use crate::DaemonRuntime;
use crate::mcp_session_read_helpers::{
    has_pending_user_turn_activation, normalize_meta_from_fields, retired_turn_ids,
};
use lody_app::{VerifiedPrincipal, local_roost};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::OwnedMutexGuard;

type Sessions = BTreeMap<String, Map<String, Value>>;

pub struct LocalSessionEdit {
    pub sessions: Sessions,
    pub now_ms: u64,
    _submissions: Vec<OwnedMutexGuard<()>>,
}

fn denied() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "local session is unavailable")
}

fn busy() -> PortError {
    PortError::new(PortErrorKind::Conflict, "session has unfinished work")
}

fn text<'a>(meta: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    meta.get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn check_targets(
    rows: &Sessions,
    root: &str,
    owner: &str,
    machine: &str,
    lifecycle: bool,
) -> PortResult<()> {
    let root_meta = rows.get(root).ok_or_else(denied)?;
    if text(root_meta, "parentSessionId").is_some() {
        return Err(denied());
    }
    for (id, meta) in rows {
        if !local_roost::visible(id, meta, owner, machine)
            || (id != root && (!lifecycle || text(meta, "parentSessionId") != Some(root)))
        {
            return Err(denied());
        }
        if !lifecycle {
            continue;
        }
        let status = local_roost::status_str(meta.get("status"));
        let activation = normalize_meta_from_fields(id, meta, 0);
        let retired = retired_turn_ids(&activation, &[]);
        if status.is_some_and(|s| {
            !matches!(
                s.to_ascii_lowercase().as_str(),
                "idle" | "error" | "failed" | "archived"
            )
        }) || (status.is_none() && meta.get("status").is_some_and(|v| !v.is_null()))
            || meta.get("awaitingUserSince").is_some_and(Value::is_number)
            || text(meta, "processingUserMsgId").is_some_and(|id| !retired.contains(id))
            || has_pending_user_turn_activation(&activation, &retired)
        {
            return Err(busy());
        }
    }
    Ok(())
}

impl DaemonRuntime {
    /// Run inside a conditional Meta edit. A conflict discards this selection
    /// and repeats discovery so new, moved or deleted tabs cannot be missed.
    pub async fn prepare_local_session_edit(
        self: &Arc<Self>,
        caller: VerifiedPrincipal,
        machine: MachineId,
        ws: WorkspaceId,
        root: SessionId,
        lifecycle: bool,
    ) -> PortResult<LocalSessionEdit> {
        let runtime = Arc::clone(self);
        let workspace = ws.clone();
        let sessions = tokio::task::spawn_blocking(move || {
            let (owner, dp) = runtime.authorize_local_roost(&caller, &machine, &workspace)?;
            let mut rows = BTreeMap::new();
            if lifecycle {
                // A sidebar operation includes the root's contained tabs only.
                // Creation provenance and logical parents do not imply containment.
                dp.visit_workspace_session_meta_fields(&workspace, &mut |id, meta| {
                    if id == root.0 || text(meta, "parentSessionId") == Some(root.0.as_str()) {
                        rows.insert(id.to_owned(), meta.clone());
                    }
                })?;
            } else if let Some(meta) = dp.read_session_meta_fields_map(&workspace, &root.0)? {
                rows.insert(root.0.clone(), meta);
            }
            check_targets(&rows, &root.0, owner, &machine.0, lifecycle)?;
            Ok::<_, PortError>(rows)
        })
        .await
        .map_err(|_| PortError::new(PortErrorKind::Internal, "local session read failed"))??;

        let mut submissions = Vec::new();
        if lifecycle {
            // All windows take the locks in the same order, including restore.
            for id in sessions.keys() {
                submissions.push(
                    self.roost_history
                        .reserve_submission(&ws, &SessionId(id.clone()))
                        .await,
                );
            }
            let runner = self.loro_runner.as_ref().ok_or_else(denied)?;
            if runner
                .busy_or_draining_session_ids()
                .iter()
                .any(|id| sessions.contains_key(id))
            {
                return Err(busy());
            }
        }
        Ok(LocalSessionEdit {
            sessions,
            now_ms: self.deps.clock.now_epoch_ms().as_u64(),
            _submissions: submissions,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn session(id: &str) -> Map<String, Value> {
        json!({
            "id": id, "machineId": "m", "userId": "local:me",
            "historyBackend": "roost", "status": { "type": "idle" }
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn invalid_or_busy_tab_blocks_the_whole_archive_but_does_not_expose_its_fields() {
        let mut root = session("root");
        root.insert("parentConversationId".into(), json!(null));
        let mut child = session("tab");
        child.insert("parentSessionId".into(), json!("root"));
        let mut rows = Sessions::from([("root".into(), root), ("tab".into(), child)]);
        let validate = |rows: &Sessions| check_targets(rows, "root", "local:me", "m", true);
        assert!(validate(&rows).is_ok());
        for (key, value) in [
            ("userId", json!("local:someone-else")),
            ("machineId", json!("other")),
            ("visibility", json!("private")),
            ("isDeleted", json!(true)),
            ("importFence", json!({})),
            ("historyBackend", json!("loro")),
            ("parentSessionId", json!("elsewhere")),
        ] {
            let mut changed = rows.clone();
            changed.get_mut("tab").unwrap().insert(key.into(), value);
            assert_eq!(
                validate(&changed).unwrap_err().kind,
                PortErrorKind::Forbidden
            );
        }
        for (key, value) in [
            ("status", json!({"type": "requestPermission"})),
            ("processingUserMsgId", json!("p")),
            ("latestUserMsgId", json!("q")),
            ("steerTurnStatuses", json!({"new": "pending"})),
        ] {
            let mut changed = rows.clone();
            changed.get_mut("tab").unwrap().insert(key.into(), value);
            assert_eq!(
                validate(&changed).unwrap_err().kind,
                PortErrorKind::Conflict
            );
        }
        let tab = rows.get_mut("tab").unwrap();
        tab.insert("latestUserMsgId".into(), json!("legacy"));
        tab.insert("missingHistoryUserMsgIds".into(), json!({"legacy": true}));
        tab.insert("steerTurnStatuses".into(), json!({"finished": "pending"}));
        tab.insert("settledActivationUserMsgId".into(), json!("finished"));
        assert!(validate(&rows).is_ok());
        rows.remove("root");
        assert_eq!(validate(&rows).unwrap_err().kind, PortErrorKind::Forbidden);
    }
}
