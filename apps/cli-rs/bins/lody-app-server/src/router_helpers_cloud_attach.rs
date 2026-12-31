#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Server-side routing for canonical `workspace/attach`, `workspace/detach`,
//! `view/read`, and `view/watch` targeting non-local cloud and encrypted
//! workspaces via `next::cloud::Directory`.
//!
//! Zero fabricated success:
//! - Encrypted workspaces are never opened through the plaintext `open` op.
//! - Cloud `ScopeId`s occupy a disjoint monotonic range (`0x4000_0001..`) so
//!   local `Host` and `next::cloud::open` `ScopeId`s never collide on a
//!   connection.
//! - Unsupported operations and missing capabilities fail honestly with
//!   `NextError::Unsupported` (`-32005`), never `Unauthorized` (`-32006`).
//! - Missing identity or malformed cloud replies fail closed with
//!   `NextError::Unconfirmed` (never fabricated IDs or partial pages).

use crate::router_dispatch::ReadySessionContext;
#[cfg(feature = "connected")]
use lody_app_protocol::next::{
    AttachCapabilities, Capabilities, ClientRole, Projection, SessionGroup, SessionSort, Snapshot,
    check_size,
};
#[cfg(any(feature = "connected", test))]
use lody_app_protocol::next::{
    Consistency, Coverage, MESSAGE_BYTES, Message, Page, PageInfo, Position, Revision, RowDetail,
    Sync, TurnId, Window, validate_page,
};
use lody_app_protocol::next::{
    Error as NextError, PointQuery, PointRead, Query, Read, ScopeId, Watch, WorkspaceAttachParams,
    WorkspaceAttachResult,
};
#[cfg(feature = "connected")]
use lody_client::desktop_workspace::DesktopWindow;
#[cfg(feature = "connected")]
use lody_ports::MachineId;
use lody_ports::{WorkspaceId, names_local_workspace};
use parking_lot::Mutex;
use serde_json::Value;
#[cfg(any(feature = "connected", test))]
use serde_json::json;
use std::collections::{HashMap, VecDeque};
#[cfg(feature = "connected")]
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// First connection-local `ScopeId` reserved for cloud-attached workspaces.
/// Disjoint from `next::cloud::open` (`1..`).
#[cfg(any(feature = "connected", test))]
pub(crate) const CLOUD_SCOPE_ID_BASE: u32 = 0x4000_0001;
/// Maximum concurrent cloud-attached scopes allowed per connection.
#[cfg(any(feature = "connected", test))]
pub(crate) const MAX_CLOUD_SCOPES: usize = 8;
#[cfg(any(feature = "connected", test))]
const MAX_HISTORY_HANDLES_PER_SCOPE: usize = 64;
#[cfg(feature = "connected")]
const CLOUD_PAGE_MAX_ROWS: u16 = 40;
#[cfg(feature = "connected")]
const CLOUD_HISTORY_MIN_BYTES: u32 = 1024;
#[cfg(feature = "connected")]
const CLOUD_HISTORY_MAX_BYTES: u32 = 49_152;

#[cfg(feature = "connected")]
const CLOUD_READ_ONLY_CAPS: Capabilities = Capabilities {
    role: ClientRole::UiClient,
    history: true,
    submit: false,
    input_receipt: false,
    turn_stop: false,
    view_delta: None,
};

#[cfg(feature = "connected")]
const CLOUD_ATTACH_CAPS: AttachCapabilities = AttachCapabilities {
    page_replace: false,
    view_delta: None,
    turn_stop: false,
    input_submit: false,
    input_receipt: false,
    range_read: false,
    replace_watch: false,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CloudAttachedScope {
    pub(crate) workspace_id: WorkspaceId,
    pub(crate) cloud_scope_id: String,
    pub(crate) encrypted: bool,
    pub(crate) history_handles: HashMap<String, String>,
    history_order: VecDeque<String>,
}

struct CloudScopeState {
    #[cfg(any(feature = "connected", test))]
    next_id: Option<u32>,
    scopes: HashMap<u32, CloudAttachedScope>,
    by_workspace: HashMap<WorkspaceId, ScopeId>,
}

#[cfg_attr(not(any(feature = "connected", test)), allow(clippy::derivable_impls))]
impl Default for CloudScopeState {
    fn default() -> Self {
        Self {
            #[cfg(any(feature = "connected", test))]
            next_id: Some(CLOUD_SCOPE_ID_BASE),
            scopes: HashMap::new(),
            by_workspace: HashMap::new(),
        }
    }
}

/// Connection-scoped registry mapping canonical `ScopeId`s in
/// `CLOUD_SCOPE_ID_BASE..=u32::MAX` to active `next::cloud` workspace scopes.
#[derive(Default)]
pub(crate) struct CloudScopeRegistry {
    state: Mutex<CloudScopeState>,
}

impl CloudScopeRegistry {
    #[cfg(test)]
    pub(crate) fn new() -> Self {
        Self::default()
    }

    #[cfg(any(feature = "connected", test))]
    pub(crate) fn register(
        &self,
        workspace_id: WorkspaceId,
        cloud_scope_id: String,
        encrypted: bool,
    ) -> Result<ScopeId, NextError> {
        if cloud_scope_id.trim().is_empty() {
            return Err(NextError::Unconfirmed);
        }
        let mut st = self.state.lock();
        if let Some(&existing_id) = st.by_workspace.get(&workspace_id) {
            if let Some(existing) = st.scopes.get(&existing_id.0)
                && existing.cloud_scope_id == cloud_scope_id
                && existing.encrypted == encrypted
            {
                return Ok(existing_id);
            }
            st.scopes.remove(&existing_id.0);
            st.by_workspace.remove(&workspace_id);
        }
        if st.scopes.len() >= MAX_CLOUD_SCOPES {
            return Err(NextError::Busy);
        }
        let Some(raw) = st.next_id else {
            return Err(NextError::Busy);
        };
        let scope_id = ScopeId(raw);
        st.next_id = raw.checked_add(1);
        let entry = CloudAttachedScope {
            workspace_id: workspace_id.clone(),
            cloud_scope_id,
            encrypted,
            history_handles: HashMap::new(),
            history_order: VecDeque::new(),
        };
        st.scopes.insert(scope_id.0, entry);
        st.by_workspace.insert(workspace_id, scope_id);
        Ok(scope_id)
    }

    pub(crate) fn lookup_by_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<(ScopeId, CloudAttachedScope)> {
        let st = self.state.lock();
        let &scope_id = st.by_workspace.get(workspace_id)?;
        let entry = st.scopes.get(&scope_id.0)?.clone();
        Some((scope_id, entry))
    }

    pub(crate) fn remove(&self, scope_id: ScopeId) -> Option<CloudAttachedScope> {
        let mut st = self.state.lock();
        let entry = st.scopes.remove(&scope_id.0)?;
        if st.by_workspace.get(&entry.workspace_id) == Some(&scope_id) {
            st.by_workspace.remove(&entry.workspace_id);
        }
        Some(entry)
    }

    #[cfg(any(feature = "connected", test))]
    pub(crate) fn record_history_handle(
        &self,
        scope_id: ScopeId,
        session_id: String,
        history_id: String,
    ) {
        if session_id.trim().is_empty() || history_id.trim().is_empty() {
            return;
        }
        let mut st = self.state.lock();
        let Some(entry) = st.scopes.get_mut(&scope_id.0) else {
            return;
        };
        if !entry.history_handles.contains_key(&session_id) {
            if entry.history_order.len() >= MAX_HISTORY_HANDLES_PER_SCOPE
                && let Some(evicted) = entry.history_order.pop_front()
            {
                entry.history_handles.remove(&evicted);
            }
            entry.history_order.push_back(session_id.clone());
        }
        entry.history_handles.insert(session_id, history_id);
    }

    /// Clears all tracked cloud scopes on disconnect without resetting the
    /// monotonic ID counter so retired `ScopeId`s cannot alias new ones.
    pub(crate) fn clear(&self) -> Vec<CloudAttachedScope> {
        let mut st = self.state.lock();
        st.by_workspace.clear();
        st.scopes.drain().map(|(_, entry)| entry).collect()
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.state.lock().scopes.len()
    }
}

fn query_workspace_id(query: &Query) -> &WorkspaceId {
    match query {
        Query::Badge { workspace_id }
        | Query::Session { workspace_id, .. }
        | Query::History { workspace_id, .. }
        | Query::Sessions { workspace_id, .. }
        | Query::Navigation { workspace_id, .. }
        | Query::RuntimeState { workspace_id }
        | Query::Interactions { workspace_id, .. }
        | Query::WorkspaceCatalog { workspace_id }
        | Query::MachineFlock { workspace_id, .. }
        | Query::Schedules { workspace_id }
        | Query::Bots { workspace_id } => workspace_id,
    }
}

fn read_workspace_id(read: &Read) -> Option<&WorkspaceId> {
    match read {
        Read::Page(page) => Some(query_workspace_id(&page.query)),
        Read::Range(range) => Some(&range.query.workspace_id),
        Read::Point(PointRead { query }) => match query {
            PointQuery::InputReceipt(key) => Some(&key.target.workspace_id),
            PointQuery::TurnOrder { workspace_id, .. }
            | PointQuery::SessionFacts { workspace_id, .. } => Some(workspace_id),
        },
        Read::Refresh(_) => None,
    }
}

#[cfg(feature = "connected")]
fn unwrap_cloud_reply(reply: Value) -> Result<Value, NextError> {
    if let Some(err_val) = reply.get("error") {
        let parsed =
            serde_json::from_value::<NextError>(err_val.clone()).unwrap_or(NextError::Unconfirmed);
        return Err(parsed);
    }
    reply.get("value").cloned().ok_or(NextError::Unconfirmed)
}

#[cfg(feature = "connected")]
async fn call_next_cloud(
    ctx: &ReadySessionContext,
    window: &Arc<DesktopWindow>,
    payload: Value,
) -> Result<Value, NextError> {
    let directory = ctx
        .server
        .next_cloud
        .as_ref()
        .ok_or(NextError::Unsupported)?;
    let raw = ctx
        .subscriptions
        .next
        .dispatch_cloud(directory, window, &ctx.connection_id, payload)
        .await;
    unwrap_cloud_reply(raw)
}

#[cfg(feature = "connected")]
async fn close_cloud_scope_best_effort(
    ctx: &ReadySessionContext,
    window: &Arc<DesktopWindow>,
    cloud_scope_id: &str,
) {
    if let Err(err) = call_next_cloud(
        ctx,
        window,
        json!({ "op": "close", "scopeId": cloud_scope_id }),
    )
    .await
    {
        lody_telemetry::tracing::debug!(
            ?err,
            conn_id = %ctx.connection_id,
            "best-effort cloud scope close failed"
        );
    }
}

#[cfg(feature = "connected")]
fn extract_cloud_user_id(reply: &Value) -> Result<lody_ports::UserId, NextError> {
    let raw = reply
        .get("userId")
        .and_then(Value::as_str)
        .ok_or(NextError::Unconfirmed)?;
    if raw.trim().is_empty()
        || raw.len() > 256
        || raw.starts_with("local:")
        || raw.chars().any(char::is_control)
    {
        return Err(NextError::Unconfirmed);
    }
    Ok(lody_ports::UserId(raw.to_owned()))
}

#[cfg(any(feature = "connected", test))]
fn parse_optional_cursor(
    obj: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<String>, NextError> {
    let value = obj.get(key).ok_or(NextError::Unconfirmed)?;
    match value {
        Value::Null => Ok(None),
        Value::String(s) if !s.trim().is_empty() => Ok(Some(s.clone())),
        _ => Err(NextError::Unconfirmed),
    }
}

/// Projects a `next::cloud` `open` / `encryptedOpen` / `sessions` reply into a
/// validated canonical `Page` whose rows carry `RowDetail::Session { read_only: true, .. }`.
#[cfg(any(feature = "connected", test))]
pub(crate) fn project_cloud_sessions_page(
    window: &Window,
    encrypted_scope: bool,
    reply: &Value,
) -> Result<Page, NextError> {
    let obj = reply.as_object().ok_or(NextError::Unconfirmed)?;
    let raw_items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or(NextError::Unconfirmed)?;
    let before = parse_optional_cursor(obj, "previousCursor")?;
    let after = parse_optional_cursor(obj, "nextCursor")?;
    let encrypted = obj
        .get("encrypted")
        .and_then(Value::as_bool)
        .unwrap_or(encrypted_scope);

    let mut items = Vec::with_capacity(raw_items.len());
    for raw_item in raw_items {
        let item_obj = raw_item.as_object().ok_or(NextError::Unconfirmed)?;
        let session_id = item_obj
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or(NextError::Unconfirmed)?;
        let title = item_obj
            .get("title")
            .and_then(Value::as_str)
            .ok_or(NextError::Unconfirmed)?;
        items.push(Message {
            id: TurnId(session_id.to_owned()),
            version: Revision(1),
            body: title.to_owned(),
            detail: Some(RowDetail::Session {
                machine_id: String::new(),
                project_id: None,
                project_name: None,
                updated_at: 0,
                created_at: 0,
                status: if encrypted { "encrypted" } else { "readOnly" }.to_owned(),
                archived: false,
                active_turn_id: None,
                is_pinned: false,
                unread: false,
                failed_user_msg_id: None,
                read_only: true,
            }),
        });
    }

    let page = Page {
        revision: Revision(1),
        items,
        info: PageInfo {
            before,
            after,
            consistency: Consistency::Live,
            coverage: Coverage::Partial,
            sync: Sync::Local,
            coverage_reason: Some("cloudReadOnly".to_owned()),
            anchor: None,
            sync_detail: None,
        },
    };
    validate_page(&page, window).map_err(|_| NextError::Unconfirmed)?;
    Ok(page)
}

/// Extracts and validates the canonical `Page` returned by `next::cloud` `op: "history"`.
/// Returns `Err(NextError::CatchingUp)` if the cloud reader reported `catchingUp`,
/// and `Err(NextError::Unconfirmed)` if the reply is missing or malformed.
#[cfg(any(feature = "connected", test))]
pub(crate) fn project_cloud_history_page(
    window: &Window,
    reply: &Value,
) -> Result<(Option<String>, Page), NextError> {
    let obj = reply.as_object().ok_or(NextError::Unconfirmed)?;
    if obj.get("catchingUp").is_some_and(|v| !v.is_null()) {
        return Err(NextError::CatchingUp);
    }
    let history_id = match obj.get("historyId") {
        Some(Value::String(id)) if !id.trim().is_empty() => Some(id.clone()),
        Some(Value::Null) | None => None,
        _ => return Err(NextError::Unconfirmed),
    };
    let page_val = obj.get("page").ok_or(NextError::Unconfirmed)?;
    if page_val.is_null() {
        return Err(NextError::Unconfirmed);
    }
    let page: Page =
        serde_json::from_value(page_val.clone()).map_err(|_| NextError::Unconfirmed)?;
    validate_page(&page, window).map_err(|_| NextError::Unconfirmed)?;
    Ok((history_id, page))
}

#[cfg(feature = "connected")]
fn to_snapshot_value(scope_id: ScopeId, page: Page) -> Result<Value, NextError> {
    let snapshot = Snapshot {
        scope_id,
        push: None,
        page,
    };
    check_size(&snapshot, MESSAGE_BYTES)?;
    serde_json::to_value(snapshot).map_err(|_| NextError::Unconfirmed)
}

/// Handles canonical `workspace/attach` for non-local workspace IDs.
/// Returns `None` when the request should continue to the local `Host` path.
#[cfg_attr(not(feature = "connected"), allow(unused_variables))]
pub(crate) async fn try_attach_cloud(
    ctx: &ReadySessionContext,
    params: &WorkspaceAttachParams,
) -> Option<Result<WorkspaceAttachResult, NextError>> {
    let ws = params.workspace_id.as_ref()?;
    if names_local_workspace(&ws.0) {
        return None;
    }
    if let Err(err) = params.validate() {
        return Some(Err(err));
    }
    #[cfg(not(feature = "connected"))]
    {
        Some(Err(NextError::Unsupported))
    }
    #[cfg(feature = "connected")]
    {
        if ctx.server.next_cloud.is_none() {
            return Some(Err(NextError::Unsupported));
        }
        let Some(window) = ctx.desktop_window() else {
            return Some(Err(NextError::Unsupported));
        };
        let status =
            match call_next_cloud(ctx, &window, json!({ "op": "status", "workspaceId": ws.0 }))
                .await
            {
                Ok(val) => val,
                Err(err) => return Some(Err(err)),
            };
        let encrypted = status.get("reason").and_then(Value::as_str) == Some("encrypted");
        let open_op = if encrypted { "encryptedOpen" } else { "open" };
        let open_reply = match call_next_cloud(
            ctx,
            &window,
            json!({ "op": open_op, "workspaceId": ws.0, "limit": 1 }),
        )
        .await
        {
            Ok(val) => val,
            Err(err) => return Some(Err(err)),
        };
        let Some(cloud_scope_id) = open_reply
            .get("scopeId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
        else {
            return Some(Err(NextError::Unconfirmed));
        };
        let user_id = match extract_cloud_user_id(&open_reply) {
            Ok(id) => id,
            Err(err) => {
                close_cloud_scope_best_effort(ctx, &window, &cloud_scope_id).await;
                return Some(Err(err));
            }
        };
        let Some(raw_machine_id) = ctx.server.agent_subsystem.active_machine_id() else {
            close_cloud_scope_best_effort(ctx, &window, &cloud_scope_id).await;
            return Some(Err(NextError::Busy));
        };
        let scope_id = match ctx.subscriptions.cloud_scopes.register(
            ws.clone(),
            cloud_scope_id.clone(),
            encrypted,
        ) {
            Ok(id) => id,
            Err(err) => {
                close_cloud_scope_best_effort(ctx, &window, &cloud_scope_id).await;
                return Some(Err(err));
            }
        };
        Some(Ok(WorkspaceAttachResult {
            scope_id,
            workspace_id: ws.clone(),
            machine_id: MachineId(raw_machine_id),
            user_id,
            capabilities: CLOUD_ATTACH_CAPS,
        }))
    }
}

/// Handles canonical `workspace/detach` when `scope_id` is owned by `CloudScopeRegistry`.
/// Returns `None` when the scope should fall through to local `detach_canonical`.
#[cfg_attr(not(feature = "connected"), allow(unused_variables))]
pub(crate) async fn try_detach_cloud(
    ctx: &ReadySessionContext,
    scope_id: ScopeId,
) -> Option<Result<bool, NextError>> {
    let removed = ctx.subscriptions.cloud_scopes.remove(scope_id)?;
    #[cfg(feature = "connected")]
    if ctx.server.next_cloud.is_some()
        && let Some(window) = ctx.desktop_window()
    {
        close_cloud_scope_best_effort(ctx, &window, &removed.cloud_scope_id).await;
    }
    Some(Ok(true))
}

/// Rejects canonical `view/watch` for non-local workspaces honestly with
/// `NextError::Unsupported` rather than falling through to the local `Host`.
pub(crate) fn try_watch_cloud(
    ctx: &ReadySessionContext,
    watch: &Watch,
) -> Option<Result<(), NextError>> {
    let ws = query_workspace_id(&watch.query);
    if ctx
        .subscriptions
        .cloud_scopes
        .lookup_by_workspace(ws)
        .is_some()
        || !names_local_workspace(&ws.0)
    {
        return Some(Err(NextError::Unsupported));
    }
    None
}

/// Handles canonical `view/read` for cloud-attached non-local workspaces.
/// Returns `None` for local workspaces and non-workspace-keyed `Read::Refresh`.
pub(crate) async fn try_read_cloud(
    ctx: &ReadySessionContext,
    read: &Read,
    cancel: &CancellationToken,
) -> Option<Result<Value, NextError>> {
    let ws = read_workspace_id(read)?;
    if names_local_workspace(&ws.0) {
        return None;
    }
    if cancel.is_cancelled() {
        return Some(Err(NextError::Cancelled));
    }
    let Some((scope_id, attached)) = ctx.subscriptions.cloud_scopes.lookup_by_workspace(ws) else {
        #[cfg(feature = "connected")]
        {
            return if ctx.server.next_cloud.is_some() {
                Some(Err(NextError::Closed))
            } else {
                Some(Err(NextError::Unsupported))
            };
        }
        #[cfg(not(feature = "connected"))]
        {
            return Some(Err(NextError::Unsupported));
        }
    };
    #[cfg(not(feature = "connected"))]
    {
        let _scope_and_entry = (scope_id, attached);
        Some(Err(NextError::Unsupported))
    }
    #[cfg(feature = "connected")]
    {
        let Read::Page(page_req) = read else {
            return Some(Err(NextError::Unsupported));
        };
        if let Err(err) = page_req.validate(CLOUD_READ_ONLY_CAPS) {
            return Some(Err(err));
        }
        let Some(window) = ctx.desktop_window() else {
            return Some(Err(NextError::Unsupported));
        };
        let result = match &page_req.query {
            Query::Sessions {
                workspace_id,
                filter,
                sort,
                group,
            } => {
                if !filter.search.is_empty()
                    || filter.archived
                    || filter.project_id.is_some()
                    || filter.machine_id.is_some()
                    || filter.status.is_some()
                    || filter.unread_only
                    || *sort != SessionSort::Updated
                    || *group != SessionGroup::None
                {
                    Err(NextError::Unsupported)
                } else {
                    let (after, before) = match &page_req.window.at {
                        Position::Head => (Ok(None), None),
                        Position::After(tok) => (Ok(Some(tok.as_str())), None),
                        Position::Before(tok) => (Ok(None), Some(tok.as_str())),
                        Position::Tail | Position::Anchor(_) | Position::Around(_) => {
                            (Err(NextError::Unsupported), None)
                        }
                    };
                    match after {
                        Err(err) => Err(err),
                        Ok(after_tok) => {
                            let limit = page_req.window.rows.min(CLOUD_PAGE_MAX_ROWS);
                            let mut payload = json!({
                                "op": "sessions",
                                "workspaceId": workspace_id.0,
                                "scopeId": attached.cloud_scope_id,
                                "limit": limit,
                            });
                            if let Some(obj) = payload.as_object_mut() {
                                if let Some(tok) = after_tok {
                                    obj.insert("after".to_owned(), Value::String(tok.to_owned()));
                                }
                                if let Some(tok) = before {
                                    obj.insert("before".to_owned(), Value::String(tok.to_owned()));
                                }
                            }
                            let reply = tokio::select! {
                                biased;
                                () = cancel.cancelled() => return Some(Err(NextError::Cancelled)),
                                res = call_next_cloud(ctx, &window, payload) => res,
                            };
                            reply.and_then(|val| {
                                let page = project_cloud_sessions_page(
                                    &page_req.window,
                                    attached.encrypted,
                                    &val,
                                )?;
                                to_snapshot_value(scope_id, page)
                            })
                        }
                    }
                }
            }
            Query::History {
                workspace_id,
                session_id,
                projection,
            } => {
                if *projection != Projection::Messages {
                    Err(NextError::Unsupported)
                } else if page_req.window.bytes < CLOUD_HISTORY_MIN_BYTES {
                    Err(NextError::BudgetTooSmall)
                } else if !matches!(
                    page_req.window.at,
                    Position::Tail | Position::Before(_) | Position::After(_)
                ) {
                    Err(NextError::Unsupported)
                } else {
                    let limit = page_req.window.rows.min(CLOUD_PAGE_MAX_ROWS);
                    let bytes = page_req.window.bytes.min(CLOUD_HISTORY_MAX_BYTES);
                    let payload = json!({
                        "op": "history",
                        "workspaceId": workspace_id.0,
                        "scopeId": attached.cloud_scope_id,
                        "sessionId": session_id.0,
                        "at": page_req.window.at,
                        "limit": limit,
                        "bytes": bytes,
                    });
                    let reply = tokio::select! {
                        biased;
                        () = cancel.cancelled() => return Some(Err(NextError::Cancelled)),
                        res = call_next_cloud(ctx, &window, payload) => res,
                    };
                    reply.and_then(|val| {
                        let (history_id, page) =
                            project_cloud_history_page(&page_req.window, &val)?;
                        if let Some(hid) = history_id {
                            ctx.subscriptions.cloud_scopes.record_history_handle(
                                scope_id,
                                session_id.0.clone(),
                                hid,
                            );
                        }
                        to_snapshot_value(scope_id, page)
                    })
                }
            }
            _ => Err(NextError::Unsupported),
        };
        Some(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::SessionId;

    #[test]
    fn cloud_scope_registry_is_monotonic_disjoint_capped_and_clears_cleanly() {
        let reg = CloudScopeRegistry::new();
        let mut ids = Vec::new();
        for idx in 0..MAX_CLOUD_SCOPES {
            let ws = WorkspaceId(format!("ws_{idx}"));
            let id = reg
                .register(ws.clone(), format!("cloud-scope-{idx}"), idx % 2 == 0)
                .expect("register");
            assert!(id.0 >= CLOUD_SCOPE_ID_BASE);
            ids.push(id);
            let (found_id, found) = reg.lookup_by_workspace(&ws).expect("lookup");
            assert_eq!(found_id, id);
            assert_eq!(found.encrypted, idx % 2 == 0);
        }
        assert_eq!(reg.len(), MAX_CLOUD_SCOPES);
        for pair in ids.windows(2) {
            assert_eq!(pair[0].0 + 1, pair[1].0);
        }

        // Ninth distinct cloud workspace fails closed with Busy.
        assert_eq!(
            reg.register(
                WorkspaceId("ws_overflow".to_owned()),
                "c-9".to_owned(),
                false
            ),
            Err(NextError::Busy)
        );

        // Re-registering the same workspace with the same cloud scope ID reuses its ScopeId.
        let reused = reg
            .register(
                WorkspaceId("ws_0".to_owned()),
                "cloud-scope-0".to_owned(),
                true,
            )
            .expect("reuse");
        assert_eq!(reused, ids[0]);

        // Removing frees capacity and allocates a strictly higher ScopeId (never reuses retired IDs).
        let removed = reg.remove(ids[0]).expect("remove");
        assert_eq!(removed.workspace_id.0, "ws_0");
        assert!(
            reg.lookup_by_workspace(&WorkspaceId("ws_0".to_owned()))
                .is_none()
        );
        let next = reg
            .register(WorkspaceId("ws_new".to_owned()), "c-new".to_owned(), false)
            .expect("register after remove");
        assert_eq!(next.0, CLOUD_SCOPE_ID_BASE + MAX_CLOUD_SCOPES as u32);

        // History handles are recorded and bounded.
        for i in 0..(MAX_HISTORY_HANDLES_PER_SCOPE + 4) {
            reg.record_history_handle(next, format!("s-{i}"), format!("h-{i}"));
        }
        let (_, entry) = reg
            .lookup_by_workspace(&WorkspaceId("ws_new".to_owned()))
            .expect("lookup ws_new");
        assert_eq!(entry.history_handles.len(), MAX_HISTORY_HANDLES_PER_SCOPE);
        assert!(!entry.history_handles.contains_key("s-0"));
        assert!(entry.history_handles.contains_key("s-67"));

        // Clear drains all scopes without resetting the monotonic counter.
        let drained = reg.clear();
        assert_eq!(drained.len(), MAX_CLOUD_SCOPES);
        assert_eq!(reg.len(), 0);
        let after_clear = reg
            .register(
                WorkspaceId("ws_after".to_owned()),
                "c-after".to_owned(),
                false,
            )
            .expect("register after clear");
        assert_eq!(after_clear.0, next.0 + 1);
    }

    #[test]
    fn cloud_scope_registry_fails_closed_on_u32_overflow() {
        let reg = CloudScopeRegistry::new();
        reg.state.lock().next_id = Some(u32::MAX);
        let last = reg
            .register(WorkspaceId("ws_max".to_owned()), "c-max".to_owned(), false)
            .expect("u32::MAX succeeds");
        assert_eq!(last, ScopeId(u32::MAX));
        assert_eq!(
            reg.register(
                WorkspaceId("ws_over".to_owned()),
                "c-over".to_owned(),
                false
            ),
            Err(NextError::Busy)
        );
    }

    #[test]
    fn project_cloud_sessions_page_handles_populated_empty_and_malformed_replies() {
        let window = Window {
            at: Position::Head,
            rows: 10,
            bytes: MESSAGE_BYTES,
        };
        let reply = json!({
            "workspaceId": "ws_cloud",
            "scopeId": "sc-1",
            "readOnly": true,
            "items": [
                { "sessionId": "s-1", "title": "First" },
                { "sessionId": "s-2", "title": "Second" }
            ],
            "previousCursor": null,
            "nextCursor": "cur-next",
            "encrypted": true
        });
        let page = project_cloud_sessions_page(&window, false, &reply).expect("valid page");
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].id, TurnId("s-1".to_owned()));
        assert_eq!(page.items[0].body, "First");
        assert!(matches!(
            &page.items[0].detail,
            Some(RowDetail::Session { read_only: true, status, .. }) if status == "encrypted"
        ));
        assert_eq!(page.info.before, None);
        assert_eq!(page.info.after.as_deref(), Some("cur-next"));
        assert_eq!(page.info.coverage, Coverage::Partial);

        // Empty page is valid.
        let empty = json!({
            "workspaceId": "ws_cloud",
            "scopeId": "sc-1",
            "readOnly": true,
            "items": [],
            "previousCursor": null,
            "nextCursor": null
        });
        let empty_page = project_cloud_sessions_page(&window, false, &empty).expect("empty page");
        assert!(empty_page.items.is_empty());
        assert_eq!(empty_page.info.before, None);
        assert_eq!(empty_page.info.after, None);

        // Malformed replies fail closed with NextError::Unconfirmed.
        for bad in [
            json!({ "items": [] }),                                // missing cursors
            json!({ "previousCursor": null, "nextCursor": null }), // missing items
            json!({ "items": [{ "sessionId": "", "title": "x" }], "previousCursor": null, "nextCursor": null }),
            json!({ "items": [{ "sessionId": "s-1" }], "previousCursor": null, "nextCursor": null }),
            json!({ "items": [], "previousCursor": "edge-on-head", "nextCursor": null }),
            json!({
                "items": [
                    { "sessionId": "dup", "title": "a" },
                    { "sessionId": "dup", "title": "b" }
                ],
                "previousCursor": null,
                "nextCursor": null
            }),
        ] {
            assert_eq!(
                project_cloud_sessions_page(&window, false, &bad),
                Err(NextError::Unconfirmed),
                "expected Unconfirmed for {bad}"
            );
        }
    }

    #[test]
    fn project_cloud_history_page_validates_page_catching_up_and_malformed_replies() {
        let window = Window::tail(10, MESSAGE_BYTES);
        let valid_page = Page {
            revision: Revision(3),
            items: vec![Message {
                id: TurnId("t-1".to_owned()),
                version: Revision(1),
                body: "hello".to_owned(),
                detail: Some(RowDetail::Message {
                    role: "assistant".to_owned(),
                    turn_id: Some("t-1".to_owned()),
                    truncated: false,
                }),
            }],
            info: PageInfo {
                before: Some("older-1".to_owned()),
                after: None,
                consistency: Consistency::Snapshot,
                coverage: Coverage::Partial,
                sync: Sync::Local,
                coverage_reason: None,
                anchor: None,
                sync_detail: None,
            },
        };
        let reply = json!({
            "scopeId": "sc-1",
            "workspaceId": "ws_cloud",
            "sessionId": SessionId("s-1".to_owned()).0,
            "historyId": "hist-1",
            "page": valid_page,
        });
        let (hid, projected) = project_cloud_history_page(&window, &reply).expect("valid history");
        assert_eq!(hid.as_deref(), Some("hist-1"));
        assert_eq!(projected, valid_page);

        // `catchingUp` maps honestly to NextError::CatchingUp.
        let catching_up = json!({
            "scopeId": "sc-1",
            "workspaceId": "ws_cloud",
            "sessionId": "s-1",
            "historyId": "hist-1",
            "page": null,
            "catchingUp": { "Before": "cur-1" }
        });
        assert_eq!(
            project_cloud_history_page(&window, &catching_up),
            Err(NextError::CatchingUp)
        );

        // Null page without catchingUp or malformed page fails closed with Unconfirmed.
        for bad in [
            json!({ "historyId": "h1", "page": null }),
            json!({ "historyId": "h1", "page": { "invalid": true } }),
            json!({ "historyId": "", "page": valid_page }),
            json!({ "historyId": "h1" }),
        ] {
            assert_eq!(
                project_cloud_history_page(&window, &bad),
                Err(NextError::Unconfirmed),
                "expected Unconfirmed for {bad}"
            );
        }
    }
}
