//! Authorized local session fork, child tabs, upward relations and logical parent editing.
//! Child tab changes use the runtime's conditional Meta operations.

use super::{Host, list, port, wire};
use lody_app::{ApplicationService as _, local_roost};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::{
    PortError, PortErrorKind, SessionForkPort, SessionForkResponse, SessionForkSpec,
    SessionForkTargetContext, VerifiedPrincipal, WorkspaceId,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

const MAX_SESSION_ID_BYTES: usize = 128;
const MAX_TAB_TITLE_BYTES: usize = 256;
const MAX_PARENT_HOPS: usize = 64;
const TAB_OP_DEADLINE: Duration = Duration::from_secs(10);

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum BranchRequest {
    #[serde(rename_all = "camelCase")]
    Fork {
        source_session_id: SessionId,
        source_turn_id: String,
        target_session_id: SessionId,
        #[serde(default)]
        target_context: Option<TargetContextInput>,
        #[serde(default)]
        target_placement: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Relations { session_id: SessionId },
    #[serde(rename_all = "camelCase")]
    SetParent {
        session_id: SessionId,
        parent_conversation_id: Option<SessionId>,
    },
    #[serde(rename_all = "camelCase")]
    CreateTab {
        parent_session_id: SessionId,
        session_id: SessionId,
        title: String,
    },
    #[serde(rename_all = "camelCase")]
    SetTabClosed { session_id: SessionId, closed: bool },
    #[serde(rename_all = "camelCase")]
    ProposalInspect {
        #[serde(rename = "sessionId")]
        _session_id: SessionId,
    },
    #[serde(rename_all = "camelCase")]
    ProposalDecide {
        #[serde(rename = "sessionId")]
        _session_id: SessionId,
    },
    #[serde(rename_all = "camelCase")]
    NewChild {
        #[serde(rename = "parentSessionId")]
        _parent_session_id: SessionId,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
enum TargetContextInput {
    #[serde(rename = "shared")]
    Shared,
    #[serde(rename = "new-session")]
    NewSession,
    #[serde(rename = "new-worktree", rename_all = "camelCase")]
    NewWorktree {
        #[serde(default)]
        acknowledge_dirty_source: bool,
    },
}

impl From<TargetContextInput> for SessionForkTargetContext {
    fn from(value: TargetContextInput) -> Self {
        match value {
            TargetContextInput::Shared => Self::Shared,
            TargetContextInput::NewSession => Self::NewSession,
            TargetContextInput::NewWorktree {
                acknowledge_dirty_source,
            } => Self::NewWorktree {
                acknowledge_dirty_source,
            },
        }
    }
}

fn validate_session_id(id: &SessionId) -> Result<(), Error> {
    if id.0.is_empty()
        || id.0.len() > MAX_SESSION_ID_BYTES
        || id.0.trim() != id.0
        || id.0.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn is_canonical_uuid_v4(raw: &str) -> bool {
    uuid::Uuid::parse_str(raw)
        .ok()
        .is_some_and(|u| u.get_version_num() == 4 && u.hyphenated().to_string() == raw)
}

fn non_empty_meta_str<'a>(meta: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    meta.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn build_fork_spec(
    source_session_id: &SessionId,
    source_turn_id: &str,
    target_session_id: &SessionId,
    requested_by_user_id: &str,
    target_context: Option<TargetContextInput>,
    target_placement: Option<&str>,
) -> Result<SessionForkSpec, Error> {
    validate_session_id(source_session_id)?;
    validate_session_id(target_session_id)?;
    if source_session_id.0.starts_with("ps1_") || target_session_id.0.starts_with("ps1_") {
        return Err(Error::Unauthorized);
    }
    if source_session_id == target_session_id || !is_canonical_uuid_v4(&target_session_id.0) {
        return Err(Error::InvalidRequest);
    }
    let turn_id = source_turn_id.trim();
    if turn_id.is_empty() || turn_id.len() > 256 || turn_id.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(Error::InvalidRequest);
    }
    let side_panel_placement = match target_placement {
        None => false,
        Some("side-panel") => true,
        Some(_) => return Err(Error::InvalidRequest),
    };
    let converted = target_context.map(SessionForkTargetContext::from);
    if side_panel_placement
        && matches!(
            converted,
            Some(
                SessionForkTargetContext::NewSession | SessionForkTargetContext::NewWorktree { .. }
            )
        )
    {
        return Err(Error::InvalidRequest);
    }
    Ok(SessionForkSpec {
        source_session_id: source_session_id.0.clone(),
        source_turn_id: turn_id.to_string(),
        target_session_id: target_session_id.0.clone(),
        requested_by_user_id: requested_by_user_id.to_string(),
        target_context: converted,
        side_panel_placement,
    })
}

fn execute_fork(
    fork: Arc<dyn SessionForkPort>,
    handle: tokio::runtime::Handle,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
    spec: SessionForkSpec,
) -> Result<SessionForkResponse, Error> {
    // `RuntimeSessionFork::fork_session` calls `Handle::try_current()?.block_on(...)`.
    let _entered = handle.enter();
    fork.fork_session(&caller, &ws, &spec).map_err(port)
}

fn project_relation_ref(
    id: Option<&str>,
    lookup: impl Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
    visible: impl Fn(&str, &Map<String, Value>) -> bool,
) -> Result<Value, Error> {
    let Some(id) = id else {
        return Ok(Value::Null);
    };
    let Some(meta) = lookup(id)? else {
        return Ok(json!({ "id": id, "exists": false, "accessible": false }));
    };
    if !visible(id, &meta) {
        return Ok(json!({ "id": id, "exists": true, "accessible": false }));
    }
    let mut out = json!({
        "id": id,
        "exists": true,
        "accessible": true,
        "archived": local_roost::archived(&meta),
    });
    if let Some(title) = non_empty_meta_str(&meta, "title")
        && let Some(obj) = out.as_object_mut()
    {
        obj.insert("title".to_string(), json!(title));
    }
    Ok(out)
}

fn project_relations(
    session_id: &str,
    meta: &Map<String, Value>,
    lookup: impl Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
    visible: impl Fn(&str, &Map<String, Value>) -> bool,
) -> Result<Value, Error> {
    Ok(json!({
        "sessionId": session_id,
        "archived": local_roost::archived(meta),
        "isTabClosed": confirmed_tab_closed(meta),
        "parentSessionId": project_relation_ref(non_empty_meta_str(meta, "parentSessionId"), &lookup, &visible)?,
        "parentConversationId": project_relation_ref(non_empty_meta_str(meta, "parentConversationId"), &lookup, &visible)?,
        "openedBySessionId": project_relation_ref(non_empty_meta_str(meta, "openedBySessionId"), &lookup, &visible)?,
        "openedByRootSessionId": project_relation_ref(non_empty_meta_str(meta, "openedByRootSessionId"), &lookup, &visible)?,
        "children": Value::Null,
        "childrenAvailable": false,
        "childrenReason": "children_index_unavailable",
    }))
}

fn resolve_set_parent_target(
    session_id: &str,
    session_meta: &Map<String, Value>,
    requested_parent: Option<&SessionId>,
    lookup: impl Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
    visible: impl Fn(&str, &Map<String, Value>) -> bool,
) -> Result<Option<String>, Error> {
    if non_empty_meta_str(session_meta, "parentSessionId").is_some()
        || local_roost::archived(session_meta)
    {
        return Err(Error::InvalidRequest);
    }
    let Some(raw_parent) = requested_parent else {
        return Ok(None);
    };
    validate_session_id(raw_parent)?;
    let mut parent_id = raw_parent.0.clone();
    let Some(parent_meta) = lookup(&parent_id)? else {
        return Err(Error::Stale);
    };
    if !visible(&parent_id, &parent_meta) {
        return Err(Error::Unauthorized);
    }
    // Normalize child-tab target parent to its root before validation (`specs/session-relations.zh.md`).
    if let Some(root_id) = non_empty_meta_str(&parent_meta, "parentSessionId") {
        let Some(root_meta) = lookup(root_id)? else {
            return Err(Error::Stale);
        };
        if !visible(root_id, &root_meta) {
            return Err(Error::Unauthorized);
        }
        if local_roost::archived(&root_meta) {
            return Err(Error::InvalidRequest);
        }
        parent_id = root_id.to_string();
    } else if local_roost::archived(&parent_meta) {
        return Err(Error::InvalidRequest);
    }
    if parent_id == session_id {
        return Err(Error::InvalidRequest);
    }

    // Bounded upward cycle walk; zero full Meta scan.
    let mut visited = HashSet::from([session_id.to_string()]);
    let mut cursor = Some(parent_id.clone());
    for _ in 0..MAX_PARENT_HOPS {
        let Some(cur) = cursor else {
            return Ok(Some(parent_id));
        };
        if !visited.insert(cur.clone()) {
            return Err(Error::InvalidRequest);
        }
        let Some(meta) = lookup(&cur)? else {
            return Ok(Some(parent_id));
        };
        let next = non_empty_meta_str(&meta, "parentSessionId")
            .or_else(|| non_empty_meta_str(&meta, "parentConversationId"))
            .or_else(|| non_empty_meta_str(&meta, "openedBySessionId"));
        cursor = next.map(ToOwned::to_owned);
    }
    Err(Error::InvalidRequest)
}

fn validate_create_tab(
    parent_session_id: &SessionId,
    session_id: &SessionId,
    title: &str,
) -> Result<String, Error> {
    validate_session_id(parent_session_id)?;
    validate_session_id(session_id)?;
    if parent_session_id.0.starts_with("ps1_") || session_id.0.starts_with("ps1_") {
        return Err(Error::Unauthorized);
    }
    if parent_session_id == session_id || !is_canonical_uuid_v4(&session_id.0) {
        return Err(Error::InvalidRequest);
    }
    let trimmed = title.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_TAB_TITLE_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed.to_string())
}

fn map_tab_port_error(err: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Write, port_op,
    };
    port_op("branch.tab", Write, StaleOnNotFound, err)
}

fn confirmed_tab_closed(meta: &Map<String, Value>) -> Option<bool> {
    if non_empty_meta_str(meta, "parentSessionId").is_none()
        || meta.get("openedBySessionId").is_some_and(|v| !v.is_null())
        || meta
            .get("openedByRootSessionId")
            .is_some_and(|v| !v.is_null())
    {
        return None;
    }
    meta.get("isTabClosed").and_then(Value::as_bool)
}

fn precheck_create_tab_parent(
    parent_session_id: &SessionId,
    parent_meta: &Map<String, Value>,
    lookup: impl Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
    visible: impl Fn(&str, &Map<String, Value>) -> bool,
) -> Result<SessionId, Error> {
    if local_roost::archived(parent_meta) {
        return Err(Error::InvalidRequest);
    }
    let (root_id, root_meta) =
        if let Some(root_id) = non_empty_meta_str(parent_meta, "parentSessionId") {
            if confirmed_tab_closed(parent_meta).is_none() {
                return Err(Error::InvalidRequest);
            }
            let root_meta = lookup(root_id)?.ok_or(Error::Stale)?;
            if !visible(root_id, &root_meta) {
                return Err(Error::Unauthorized);
            }
            if non_empty_meta_str(&root_meta, "parentSessionId").is_some() {
                return Err(Error::InvalidRequest);
            }
            (SessionId(root_id.to_owned()), root_meta)
        } else {
            (parent_session_id.clone(), parent_meta.clone())
        };
    if local_roost::archived(&root_meta) {
        return Err(Error::InvalidRequest);
    }
    Ok(root_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TabProjectionVerdict {
    Ready,
    Wait,
    Stale,
    Unauthorized,
}

fn tab_projection_verdict(
    session_id: &str,
    meta: Option<&Map<String, Value>>,
    expected_parent_id: &str,
    closed: bool,
    owner: &str,
    machine: &str,
) -> TabProjectionVerdict {
    let Some(meta) = meta else {
        return TabProjectionVerdict::Stale;
    };
    if !list::visible(session_id, meta, owner, machine) {
        return TabProjectionVerdict::Unauthorized;
    }
    if local_roost::archived(meta)
        || non_empty_meta_str(meta, "parentSessionId") != Some(expected_parent_id)
        || confirmed_tab_closed(meta).is_none()
    {
        return TabProjectionVerdict::Stale;
    }
    if (meta.get("isTabClosed").and_then(Value::as_bool) == Some(true)) == closed {
        TabProjectionVerdict::Ready
    } else {
        TabProjectionVerdict::Wait
    }
}

fn precheck_tab_set_closed(
    tab_meta: &Map<String, Value>,
    lookup: impl Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
    visible: impl Fn(&str, &Map<String, Value>) -> bool,
) -> Result<String, Error> {
    let Some(parent_id) = non_empty_meta_str(tab_meta, "parentSessionId") else {
        return Err(Error::InvalidRequest);
    };
    // Match `local_conversation::is_confirmed_tab_meta`: reject delegated or ambiguous records.
    if confirmed_tab_closed(tab_meta).is_none() {
        return Err(Error::InvalidRequest);
    }
    if local_roost::archived(tab_meta) {
        return Err(Error::InvalidRequest);
    }
    let parent_meta = lookup(parent_id)?.ok_or(Error::Stale)?;
    if !visible(parent_id, &parent_meta) {
        return Err(Error::Unauthorized);
    }
    if non_empty_meta_str(&parent_meta, "parentSessionId").is_some()
        || local_roost::archived(&parent_meta)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(parent_id.to_owned())
}

impl Host {
    /// Handles `nextBranch` (`fork`, `relations`, `setParent`, `createTab`, `setTabClosed`).
    /// Proposal and generic child-session creation fail closed with `Error::Unsupported`.
    pub(super) async fn branch(&self, data: Value) -> Result<Value, Error> {
        let req: BranchRequest = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        self.verify().await?;
        let value = match req {
            BranchRequest::Fork {
                source_session_id,
                source_turn_id,
                target_session_id,
                target_context,
                target_placement,
            } => {
                let source_meta = self.session(&source_session_id)?;
                if local_roost::archived(&source_meta) {
                    return Err(Error::InvalidRequest);
                }
                let spec = build_fork_spec(
                    &source_session_id,
                    &source_turn_id,
                    &target_session_id,
                    &self.owner.user.0,
                    target_context,
                    target_placement.as_deref(),
                )?;
                // Never hand an existing session belonging to another owner to `fork_session`.
                if let (_, Some(existing)) =
                    self.meta.session(&spec.target_session_id).map_err(port)?
                    && !list::visible(
                        &spec.target_session_id,
                        &existing,
                        &self.owner.user.0,
                        &self.owner.machine.0,
                    )
                {
                    return Err(Error::Unauthorized);
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let fork = runtime.session_fork().ok_or(Error::Unsupported)?;
                let caller = self.caller();
                let ws = self.owner.ws.clone();
                let handle = tokio::runtime::Handle::current();
                let cancel = self.cancel.clone();
                let response = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    execute_fork(fork, handle, caller, ws, spec)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                serde_json::to_value(response).map_err(|_| Error::Unconfirmed)?
            }
            BranchRequest::Relations { session_id } => {
                validate_session_id(&session_id)?;
                let session_meta = self.session(&session_id)?;
                project_relations(
                    &session_id.0,
                    &session_meta,
                    |id| self.meta.session(id).map(|(_, m)| m).map_err(port),
                    |id, m| list::visible(id, m, &self.owner.user.0, &self.owner.machine.0),
                )?
            }
            BranchRequest::SetParent {
                session_id,
                parent_conversation_id,
            } => {
                validate_session_id(&session_id)?;
                let session_meta = self.session(&session_id)?;
                let resolved_parent = resolve_set_parent_target(
                    &session_id.0,
                    &session_meta,
                    parent_conversation_id.as_ref(),
                    |id| self.meta.session(id).map(|(_, m)| m).map_err(port),
                    |id, m| list::visible(id, m, &self.owner.user.0, &self.owner.machine.0),
                )?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let next_parent_value = resolved_parent.clone().map_or(Value::Null, Value::String);
                self.window
                    .next_edit_session(&self.owner.ws, &session_id.0, || async {
                        let edit = runtime
                            .prepare_local_session_edit(
                                self.caller(),
                                self.owner.machine.clone(),
                                self.owner.ws.clone(),
                                session_id.clone(),
                                false,
                            )
                            .await?;
                        if self.cancel.is_cancelled()
                            || !self
                                .server
                                .agent_subsystem
                                .active_runtime()
                                .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                        {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "local runtime changed",
                            ));
                        }
                        let mut patch = Map::new();
                        let Some(cur) = edit.sessions.get(&session_id.0) else {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "session unavailable",
                            ));
                        };
                        if non_empty_meta_str(cur, "parentSessionId").is_some()
                            || local_roost::archived(cur)
                        {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                "only unarchived root sessions can change parent",
                            ));
                        }
                        if cur.get("parentConversationId") != Some(&next_parent_value) {
                            patch.insert(
                                "parentConversationId".to_string(),
                                next_parent_value.clone(),
                            );
                        }
                        let patches = BTreeMap::from([(session_id.0.clone(), patch)]);
                        Ok((patches, edit))
                    })
                    .await
                    .map_err(port)?;
                json!({
                    "sessionId": session_id.0,
                    "parentConversationId": resolved_parent,
                })
            }
            BranchRequest::CreateTab {
                parent_session_id,
                session_id,
                title,
            } => {
                let title = validate_create_tab(&parent_session_id, &session_id, &title)?;
                let parent_meta = self.session(&parent_session_id)?;
                let root_sid = precheck_create_tab_parent(
                    &parent_session_id,
                    &parent_meta,
                    |id| self.meta.session(id).map(|(_, m)| m).map_err(port),
                    |id, m| list::visible(id, m, &self.owner.user.0, &self.owner.machine.0),
                )?;
                if let (_, Some(existing)) = self.meta.session(&session_id.0).map_err(port)?
                    && !list::visible(
                        &session_id.0,
                        &existing,
                        &self.owner.user.0,
                        &self.owner.machine.0,
                    )
                {
                    return Err(Error::Unauthorized);
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let caller = self.caller();
                let machine = self.owner.machine.clone();
                let ws = self.owner.ws.clone();
                let cancel = self.cancel.clone();
                let root_for_op = root_sid.clone();
                let parent_for_op = parent_session_id;
                let tab_for_op = session_id.clone();
                let created = tokio::select! {
                    biased;
                    () = self.cancel.cancelled() => return Err(Error::Closed),
                    res = tokio::time::timeout(
                        TAB_OP_DEADLINE,
                        tokio::task::spawn_blocking(move || {
                            if cancel.is_cancelled() {
                                return Err(Error::Closed);
                            }
                            runtime
                                .create_local_tab(
                                    &caller,
                                    &machine,
                                    &ws,
                                    (&parent_for_op, &root_for_op),
                                    &tab_for_op,
                                    &title,
                                )
                                .map_err(map_tab_port_error)
                        }),
                    ) => res
                        .map_err(|_| Error::Unconfirmed)?
                        .map_err(|_| Error::Unconfirmed)??,
                };
                // Wait briefly for the Meta projection before returning so follow-up
                // history/relations reads do not race the commit. Timeout reports
                // `Unconfirmed` without retrying.
                let wait_meta = async {
                    loop {
                        let (rev, session) = self.meta.session(&session_id.0).map_err(port)?;
                        if session.is_some() {
                            return Ok::<_, Error>(());
                        }
                        self.meta.changed(rev).await.map_err(port)?;
                    }
                };
                tokio::select! {
                    biased;
                    () = self.cancel.cancelled() => return Err(Error::Closed),
                    res = tokio::time::timeout(TAB_OP_DEADLINE, wait_meta) => {
                        res.map_err(|_| Error::Unconfirmed)??;
                    }
                }
                let projected = self.session(&session_id)?;
                let root = self.session(&root_sid)?;
                let closed = created
                    .get("isTabClosed")
                    .and_then(Value::as_bool)
                    .ok_or(Error::Unconfirmed)?;
                if local_roost::archived(&root)
                    || non_empty_meta_str(&root, "parentSessionId").is_some()
                    || tab_projection_verdict(
                        &session_id.0,
                        Some(&projected),
                        &root_sid.0,
                        closed,
                        &self.owner.user.0,
                        &self.owner.machine.0,
                    ) != TabProjectionVerdict::Ready
                    || projected.get("title") != created.get("title")
                {
                    return Err(Error::Stale);
                }
                created
            }
            BranchRequest::SetTabClosed { session_id, closed } => {
                validate_session_id(&session_id)?;
                if session_id.0.starts_with("ps1_") {
                    return Err(Error::Unauthorized);
                }
                let tab_meta = self.session(&session_id)?;
                let expected_parent_id = precheck_tab_set_closed(
                    &tab_meta,
                    |id| self.meta.session(id).map(|(_, m)| m).map_err(port),
                    |id, m| list::visible(id, m, &self.owner.user.0, &self.owner.machine.0),
                )?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let caller = self.caller();
                let machine = self.owner.machine.clone();
                let ws = self.owner.ws.clone();
                let cancel = self.cancel.clone();
                let tab_for_op = session_id.clone();
                let parent_for_op = expected_parent_id.clone();
                let updated = tokio::select! {
                    biased;
                    () = self.cancel.cancelled() => return Err(Error::Closed),
                    res = tokio::time::timeout(
                        TAB_OP_DEADLINE,
                        tokio::task::spawn_blocking(move || {
                            if cancel.is_cancelled() {
                                return Err(Error::Closed);
                            }
                            runtime
                                .set_local_tab_closed(
                                    &caller,
                                    &machine,
                                    &ws,
                                    &tab_for_op,
                                    &parent_for_op,
                                    closed,
                                )
                                .map_err(map_tab_port_error)
                        }),
                    ) => res
                        .map_err(|_| Error::Unconfirmed)?
                        .map_err(|_| Error::Unconfirmed)??,
                };
                // Wait for the incremental Meta projection to reflect `isTabClosed`
                // while failing immediately on deletion, owner change, archive,
                // reparent, or loss of tab shape rather than stalling until timeout.
                let wait_projected = async {
                    loop {
                        let (rev, session) = self.meta.session(&session_id.0).map_err(port)?;
                        match tab_projection_verdict(
                            &session_id.0,
                            session.as_ref(),
                            &expected_parent_id,
                            closed,
                            &self.owner.user.0,
                            &self.owner.machine.0,
                        ) {
                            TabProjectionVerdict::Ready => return Ok::<_, Error>(()),
                            TabProjectionVerdict::Stale => return Err(Error::Stale),
                            TabProjectionVerdict::Unauthorized => {
                                return Err(Error::Unauthorized);
                            }
                            TabProjectionVerdict::Wait => {
                                self.meta.changed(rev).await.map_err(port)?;
                            }
                        }
                    }
                };
                tokio::select! {
                    biased;
                    () = self.cancel.cancelled() => return Err(Error::Closed),
                    res = tokio::time::timeout(TAB_OP_DEADLINE, wait_projected) => {
                        res.map_err(|_| Error::Unconfirmed)??;
                    }
                }
                let root = self.session(&SessionId(expected_parent_id))?;
                if local_roost::archived(&root)
                    || non_empty_meta_str(&root, "parentSessionId").is_some()
                {
                    return Err(Error::Stale);
                }
                updated
            }
            BranchRequest::ProposalInspect { .. }
            | BranchRequest::ProposalDecide { .. }
            | BranchRequest::NewChild { .. } => return Err(Error::Unsupported),
        };
        self.verify().await?;
        wire(value)
    }
}

#[cfg(test)]
#[path = "branch_tests.rs"]
mod tests;
