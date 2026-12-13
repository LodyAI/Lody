use crate::event_bus::ClientEventBus;
use crate::port::{CatalogEvent, ClientEventKind, SessionEvent};
use crate::rooms::{
    flock_entry_key_strings, is_incompatible_root_client_error, json_from_wire_value,
    legacy_list_mq_session_doc, parse_session_id_from_doc_id, session_doc, session_roost_id,
    workspace_flock_id,
};
use lody_ports::{SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::repo_meta::RepoMetaSnapshot;
use loro_repo_client::loro_repo_types::{
    FlockEntry, FlockStateEntry, RoostQuery, TxId, WirePatch, WirePath,
};
use loro_repo_client::{
    ClientError, DocSnapshot, FlockStateDelta, FlockStateSnapshot, Namespace, Observed, ReadMode,
    RoomAck,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use tokio::task::JoinHandle;

/// Projected summary of a Lody session derived from `repo-meta` (`["e", ...]` / `["m", ...]`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedSession {
    pub session_id: String,
    pub deleted: bool,
    pub is_archived: bool,
    pub title: Option<String>,
    pub machine_id: Option<String>,
    pub owner_user_id: Option<String>,
    pub agent_config_id: Option<String>,
    pub cli_type: Option<String>,
    pub agent_type: Option<String>,
    pub latest_user_msg_id: Option<String>,
    pub last_handled_user_msg_id: Option<String>,
    pub last_canceled_turn: Option<String>,
    pub meta_fields: BTreeMap<String, Value>,
}

impl ProjectedSession {
    fn new(session_id: String) -> Self {
        Self {
            session_id,
            deleted: false,
            is_archived: false,
            title: None,
            machine_id: None,
            owner_user_id: None,
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            last_canceled_turn: None,
            meta_fields: BTreeMap::new(),
        }
    }

    fn set_field(&mut self, field: &str, value: Value) {
        self.meta_fields.insert(field.to_string(), value.clone());
        self.sync_known_field(field, Some(&value));
    }

    fn unset_field(&mut self, field: &str) {
        self.meta_fields.remove(field);
        self.sync_known_field(field, None);
    }

    fn sync_known_field(&mut self, field: &str, value: Option<&Value>) {
        let as_str = value.and_then(Value::as_str).map(ToOwned::to_owned);
        match field {
            "isArchived" => {
                self.is_archived = value.and_then(Value::as_bool).unwrap_or(false);
            }
            "title" => self.title = as_str,
            "machineId" => self.machine_id = as_str,
            "userId" => self.owner_user_id = as_str,
            "agentConfigId" => self.agent_config_id = as_str,
            "cliType" => self.cli_type = as_str,
            "agentType" => self.agent_type = as_str,
            "latestUserMsgId" => self.latest_user_msg_id = as_str,
            "lastHandledUserMsgId" => self.last_handled_user_msg_id = as_str,
            "lastCanceledTurn" => self.last_canceled_turn = as_str,
            _ => {}
        }
    }

    fn activity_state(&self) -> String {
        if self.deleted {
            return "deleted".to_string();
        }
        if self.is_archived {
            return "archived".to_string();
        }
        if let Some(status) = self.meta_fields.get("status").and_then(Value::as_str) {
            return status.to_string();
        }
        if self.latest_user_msg_id.is_some()
            && self.latest_user_msg_id != self.last_handled_user_msg_id
        {
            return "pending".to_string();
        }
        "idle".to_string()
    }
}

/// Live materialized projection for one workspace (`repo-meta` + `{ws}:wf:workspace`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjection {
    pub workspace_id: WorkspaceId,
    pub sessions: BTreeMap<String, ProjectedSession>,
    pub projects: BTreeMap<String, Value>,
    pub mcp_servers: BTreeMap<String, Value>,
    pub agent_roles: BTreeMap<String, Value>,
    pub pin_sections: BTreeMap<String, Value>,
    pub git_identities: BTreeMap<String, Value>,
    pub project_mcp_defaults: BTreeMap<String, Value>,
    pub stale: bool,
    pub meta_tx_id: u64,
    pub flock_tx_id: u64,
}

impl WorkspaceProjection {
    pub(crate) fn new(workspace_id: WorkspaceId) -> Self {
        Self {
            workspace_id,
            sessions: BTreeMap::new(),
            projects: BTreeMap::new(),
            mcp_servers: BTreeMap::new(),
            agent_roles: BTreeMap::new(),
            pin_sections: BTreeMap::new(),
            git_identities: BTreeMap::new(),
            project_mcp_defaults: BTreeMap::new(),
            stale: false,
            meta_tx_id: 0,
            flock_tx_id: 0,
        }
    }

    pub(crate) fn apply_meta_snapshot(&mut self, snap: &RepoMetaSnapshot) {
        let mut sessions = BTreeMap::new();
        for (doc_id, rec) in &snap.docs {
            let Some(sid) = parse_session_id_from_doc_id(doc_id) else {
                continue;
            };
            let mut session = ProjectedSession::new(sid.to_string());
            session.deleted = rec.deleted;
            for (field, val) in &rec.meta {
                if let Ok(json_val) =
                    serde_json::to_value(loro_repo_client::loro_repo_types::WireValue(val.clone()))
                {
                    session.set_field(field, json_val);
                }
            }
            sessions.insert(sid.to_string(), session);
        }
        self.sessions = sessions;
        self.stale = false;
    }

    pub(crate) fn apply_meta_delta(&mut self, delta: &FlockStateDelta) -> Vec<ClientEventKind> {
        self.meta_tx_id = self.meta_tx_id.max(delta.tx_id.0);
        let mut catalog_changed = false;
        let mut activity_sessions: BTreeMap<String, String> = BTreeMap::new();

        for entry in &delta.entries {
            let keys = state_entry_key_strings(entry);
            match keys.as_slice() {
                [head, doc_id] if head == "e" => {
                    let Some(sid) = parse_session_id_from_doc_id(doc_id) else {
                        continue;
                    };
                    catalog_changed = true;
                    let session = self
                        .sessions
                        .entry(sid.to_string())
                        .or_insert_with(|| ProjectedSession::new(sid.to_string()));
                    if entry.deleted {
                        session.deleted = true;
                    } else if let Ok(val) = json_from_wire_value(entry.value.clone())
                        && let Some(exists) = val.as_bool()
                    {
                        session.deleted = !exists;
                    }
                    activity_sessions.insert(sid.to_string(), session.activity_state());
                }
                [head, doc_id, field] if head == "m" => {
                    let Some(sid) = parse_session_id_from_doc_id(doc_id) else {
                        continue;
                    };
                    catalog_changed = true;
                    let session = self
                        .sessions
                        .entry(sid.to_string())
                        .or_insert_with(|| ProjectedSession::new(sid.to_string()));
                    if entry.deleted {
                        session.unset_field(field);
                    } else if let Ok(val) = json_from_wire_value(entry.value.clone()) {
                        session.set_field(field, val);
                    }
                    if is_session_activity_field(field) {
                        activity_sessions.insert(sid.to_string(), session.activity_state());
                    }
                }
                _ => {}
            }
        }

        let mut events = Vec::new();
        if catalog_changed {
            events.push(ClientEventKind::Catalog(CatalogEvent::SessionListUpdated {
                workspace_id: self.workspace_id.clone(),
            }));
        }
        for (sid, state) in activity_sessions {
            events.push(ClientEventKind::Session(SessionEvent::ActivityChanged {
                workspace_id: self.workspace_id.clone(),
                session_id: SessionId(sid),
                state,
            }));
        }
        events
    }

    pub(crate) fn apply_workspace_flock_snapshot(&mut self, snap: &FlockStateSnapshot) {
        self.flock_tx_id = self.flock_tx_id.max(snap.tx_id.0);
        self.projects.clear();
        self.mcp_servers.clear();
        self.agent_roles.clear();
        self.pin_sections.clear();
        self.git_identities.clear();
        self.project_mcp_defaults.clear();
        for entry in &snap.entries {
            let keys = flock_entry_key_strings(entry);
            if let Ok(val) = json_from_wire_value(entry.value.clone()) {
                self.upsert_flock_row(&keys, Some(val));
            }
        }
        self.stale = false;
    }

    pub(crate) fn apply_workspace_flock_entries(&mut self, entries: &[FlockEntry]) {
        self.projects.clear();
        self.mcp_servers.clear();
        self.agent_roles.clear();
        self.pin_sections.clear();
        self.git_identities.clear();
        self.project_mcp_defaults.clear();
        for entry in entries {
            let keys = flock_entry_key_strings(entry);
            if let Ok(val) = json_from_wire_value(entry.value.clone()) {
                self.upsert_flock_row(&keys, Some(val));
            }
        }
        self.stale = false;
    }

    pub(crate) fn apply_workspace_flock_delta(&mut self, delta: &FlockStateDelta) -> bool {
        self.flock_tx_id = self.flock_tx_id.max(delta.tx_id.0);
        let mut changed = false;
        for entry in &delta.entries {
            let keys = state_entry_key_strings(entry);
            let next = if entry.deleted {
                None
            } else {
                json_from_wire_value(entry.value.clone()).ok()
            };
            if self.upsert_flock_row(&keys, next) {
                changed = true;
            }
        }
        changed
    }

    fn upsert_flock_row(&mut self, keys: &[String], value: Option<Value>) -> bool {
        let [family, id] = keys else {
            return false;
        };
        let target = match family.as_str() {
            "project" => &mut self.projects,
            "mcpServer" => &mut self.mcp_servers,
            "agentRole" => &mut self.agent_roles,
            "pinSection" => &mut self.pin_sections,
            "gitId" => &mut self.git_identities,
            "projectMcpDefault" => &mut self.project_mcp_defaults,
            _ => return false,
        };
        match value {
            Some(v) => {
                target.insert(id.clone(), v);
            }
            None => {
                target.remove(id);
            }
        }
        true
    }

    /// Returns active (non-deleted) sessions sorted deterministically by `session_id`.
    pub(crate) fn active_sessions(&self) -> Vec<&ProjectedSession> {
        self.sessions.values().filter(|s| !s.deleted).collect()
    }
}

fn is_session_activity_field(field: &str) -> bool {
    matches!(
        field,
        "isArchived" | "latestUserMsgId" | "lastHandledUserMsgId" | "lastCanceledTurn" | "status"
    )
}

fn state_entry_key_strings(entry: &FlockStateEntry) -> Vec<String> {
    entry
        .key
        .iter()
        .filter_map(|k| serde_json::to_value(k).ok())
        .filter_map(|v| v.as_str().map(ToOwned::to_owned))
        .collect()
}

pub(crate) struct WorkspaceObserverHandles {
    meta_task: JoinHandle<()>,
    flock_task: JoinHandle<()>,
    session_tasks: BTreeMap<SessionId, (JoinHandle<()>, JoinHandle<()>)>,
}

impl WorkspaceObserverHandles {
    pub(crate) fn abort_all(&mut self) {
        self.meta_task.abort();
        self.flock_task.abort();
        let drained = std::mem::take(&mut self.session_tasks);
        for (_sid, (doc_task, roost_task)) in drained {
            doc_task.abort();
            roost_task.abort();
        }
    }

    pub(crate) fn has_session(&self, session_id: &SessionId) -> bool {
        self.session_tasks.contains_key(session_id)
    }

    pub(crate) fn insert_session(
        &mut self,
        session_id: SessionId,
        doc_task: JoinHandle<()>,
        roost_task: JoinHandle<()>,
    ) {
        if let Some((old_doc, old_roost)) = self
            .session_tasks
            .insert(session_id, (doc_task, roost_task))
        {
            old_doc.abort();
            old_roost.abort();
        }
    }
}

pub(crate) fn spawn_workspace_observers(
    workspace_id: WorkspaceId,
    ns: Namespace,
    projections: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceProjection>>>,
    event_bus: Arc<ClientEventBus>,
) -> WorkspaceObserverHandles {
    let meta_ws = workspace_id.clone();
    let meta_proj = Arc::clone(&projections);
    let meta_bus = Arc::clone(&event_bus);
    let mut meta_obs = ns.meta().observe();
    let meta_task = tokio::spawn(async move {
        while let Some(ev) = meta_obs.next().await {
            match ev {
                Observed::Snapshot(snap) => {
                    {
                        let mut guard = meta_proj.write();
                        let proj = guard
                            .entry(meta_ws.clone())
                            .or_insert_with(|| WorkspaceProjection::new(meta_ws.clone()));
                        proj.apply_meta_snapshot(&snap);
                    }
                    drop(meta_bus.emit(ClientEventKind::Catalog(
                        CatalogEvent::SessionListUpdated {
                            workspace_id: meta_ws.clone(),
                        },
                    )));
                }
                Observed::Delta(delta) => {
                    let events = {
                        let mut guard = meta_proj.write();
                        let proj = guard
                            .entry(meta_ws.clone())
                            .or_insert_with(|| WorkspaceProjection::new(meta_ws.clone()));
                        proj.apply_meta_delta(&delta)
                    };
                    for kind in events {
                        drop(meta_bus.emit(kind));
                    }
                }
                Observed::Invalidated => {
                    let mut guard = meta_proj.write();
                    if let Some(proj) = guard.get_mut(&meta_ws) {
                        proj.stale = true;
                    }
                }
            }
        }
    });

    let flock_ws = workspace_id.clone();
    let flock_proj = projections;
    let flock_bus = event_bus;
    let mut flock_obs = ns
        .flock(workspace_flock_id(&workspace_id))
        .observe_state(vec![]);
    let flock_task = tokio::spawn(async move {
        while let Some(ev) = flock_obs.next().await {
            match ev {
                Observed::Snapshot(snap) => {
                    {
                        let mut guard = flock_proj.write();
                        let proj = guard
                            .entry(flock_ws.clone())
                            .or_insert_with(|| WorkspaceProjection::new(flock_ws.clone()));
                        proj.apply_workspace_flock_snapshot(&snap);
                    }
                    drop(flock_bus.emit(ClientEventKind::Catalog(
                        CatalogEvent::SessionListUpdated {
                            workspace_id: flock_ws.clone(),
                        },
                    )));
                }
                Observed::Delta(delta) => {
                    let changed = {
                        let mut guard = flock_proj.write();
                        let proj = guard
                            .entry(flock_ws.clone())
                            .or_insert_with(|| WorkspaceProjection::new(flock_ws.clone()));
                        proj.apply_workspace_flock_delta(&delta)
                    };
                    if changed {
                        drop(flock_bus.emit(ClientEventKind::Catalog(
                            CatalogEvent::SessionListUpdated {
                                workspace_id: flock_ws.clone(),
                            },
                        )));
                    }
                }
                Observed::Invalidated => {
                    let mut guard = flock_proj.write();
                    if let Some(proj) = guard.get_mut(&flock_ws) {
                        proj.stale = true;
                    }
                }
            }
        }
    });

    WorkspaceObserverHandles {
        meta_task,
        flock_task,
        session_tasks: BTreeMap::new(),
    }
}

pub(crate) fn spawn_session_observers(
    workspace_id: WorkspaceId,
    session_id: SessionId,
    ns: &Namespace,
    event_bus: Arc<ClientEventBus>,
) -> (JoinHandle<()>, JoinHandle<()>) {
    let mut doc_obs = session_doc(ns, &session_id).observe_paths();
    let doc_ws = workspace_id.clone();
    let doc_sid = session_id.clone();
    let doc_bus = Arc::clone(&event_bus);
    let doc_task = tokio::spawn(async move {
        let mut last_tx = TxId::ZERO;
        while let Some(ev) = doc_obs.next().await {
            match ev {
                Observed::Snapshot(tx_id) => {
                    last_tx = tx_id;
                }
                Observed::Delta(delta) => {
                    if delta.tx_id > last_tx {
                        last_tx = delta.tx_id;
                        drop(doc_bus.emit(ClientEventKind::Session(
                            SessionEvent::ActivityChanged {
                                workspace_id: doc_ws.clone(),
                                session_id: doc_sid.clone(),
                                state: "updated".to_string(),
                            },
                        )));
                    }
                }
                Observed::Invalidated => {}
            }
        }
    });

    let mut roost_obs = ns
        .roost(session_roost_id(&session_id))
        .observe(RoostQuery::Changes, true);
    let roost_ws = workspace_id;
    let roost_sid = session_id;
    let roost_bus = event_bus;
    let roost_task = tokio::spawn(async move {
        let mut revision = 0u64;
        while let Some(ev) = roost_obs.next().await {
            match ev {
                Observed::Snapshot(_) => {
                    revision = revision.saturating_add(1);
                }
                Observed::Delta(_) => {
                    revision = revision.saturating_add(1);
                    drop(
                        roost_bus.emit(ClientEventKind::Session(SessionEvent::HistoryAppended {
                            workspace_id: roost_ws.clone(),
                            session_id: roost_sid.clone(),
                            revision,
                        })),
                    );
                }
                Observed::Invalidated => {}
            }
        }
    });

    (doc_task, roost_task)
}

/// Reads a session LoroDoc path with `MovableList` `mq` first, retrying once with the
/// plain-`List` `mq` schema only when the error specifically matches a legacy plain-`List` `mq`.
#[doc(hidden)]
pub async fn read_session_doc_at(
    ns: &Namespace,
    session_id: &SessionId,
    path: WirePath,
    mode: ReadMode,
) -> Result<DocSnapshot, ClientError> {
    match session_doc(ns, session_id).read(path.0.clone(), mode).await {
        Ok(snap) => Ok(snap),
        Err(err) if is_incompatible_root_client_error(&err) => {
            legacy_list_mq_session_doc(ns, session_id)
                .read(path.0, mode)
                .await
        }
        Err(err) => Err(err),
    }
}

/// Applies a session LoroDoc patch with `MovableList` `mq` first, retrying once with the
/// plain-`List` `mq` schema only when the error specifically matches a legacy plain-`List` `mq`.
#[doc(hidden)]
pub async fn apply_session_doc_patch(
    ns: &Namespace,
    session_id: &SessionId,
    patch: WirePatch,
) -> Result<RoomAck, ClientError> {
    match session_doc(ns, session_id)
        .apply_patch(patch.0.clone(), None)
        .await
    {
        Ok(ack) => Ok(ack),
        Err(err) if is_incompatible_root_client_error(&err) => {
            legacy_list_mq_session_doc(ns, session_id)
                .apply_patch(patch.0, None)
                .await
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn collect_search_terms(sessions: &[&ProjectedSession], query: &str) -> Vec<String> {
    let needle = query.trim().to_ascii_lowercase();
    let mut matched = BTreeSet::new();
    for s in sessions {
        if needle.is_empty()
            || s.session_id.to_ascii_lowercase().contains(&needle)
            || s.title
                .as_deref()
                .is_some_and(|t| t.to_ascii_lowercase().contains(&needle))
        {
            matched.insert(s.session_id.clone());
        }
    }
    matched.into_iter().collect()
}
