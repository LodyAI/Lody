//! Read-only S3 session relations for the authenticated local owner window.
//! Uses only point Meta lookups (`Host::session_header`) and the existing
//! requester-private SQLite cursor index (`AppQuery::McpOperationList`).
//! Never scans all workspace sessions, never guesses ID relations, never
//! returns message/operation payloads, and never exposes foreign-machine or
//! unauthorized sessions.

use super::{CAPS, Host, list, parse, port, wire};
use lody_app::{
    AppQuery, AppResponse, McpOperationListRequest, McpOrchestrationOutcome, local_roost,
};
use lody_app_protocol::next::{ClientRole, Error, SessionId};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 20;
const MAX_ID_BYTES: usize = 128;
const MAX_TITLE_BYTES: usize = 256;
const MAX_STATUS_BYTES: usize = 64;
const MAX_ERROR_BYTES: usize = 256;
const MAX_CURSOR_BYTES: usize = 512;
const MAX_ANCESTOR_DEPTH: usize = 16;
const MAX_OP_ITEMS: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum DelegationStateFilter {
    Active,
    Finished,
}

impl DelegationStateFilter {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Finished => "finished",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RelationsRequest {
    Get {
        session_id: SessionId,
    },
    Children {
        session_id: SessionId,
        #[serde(default)]
        limit: Option<u16>,
        #[serde(default)]
        cursor: Option<String>,
    },
    Delegations {
        session_id: SessionId,
        #[serde(default)]
        state: Option<DelegationStateFilter>,
        #[serde(default)]
        limit: Option<u16>,
        #[serde(default)]
        cursor: Option<String>,
    },
}

enum ValidatedRequest {
    Get {
        session_id: SessionId,
    },
    Children {
        session_id: SessionId,
        limit: usize,
        cursor: Option<String>,
    },
    Delegations {
        session_id: SessionId,
        state: Option<DelegationStateFilter>,
        limit: usize,
        cursor: Option<String>,
    },
}

fn validate_id(raw: &str, max_bytes: usize) -> Result<String, Error> {
    if raw.is_empty()
        || raw.len() > max_bytes
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(raw.to_owned())
}

fn validate_limit(raw: Option<u16>) -> Result<usize, Error> {
    match raw {
        None => Ok(DEFAULT_LIMIT),
        Some(n) if (1..=MAX_LIMIT as u16).contains(&n) => Ok(usize::from(n)),
        Some(_) => Err(Error::InvalidRequest),
    }
}

impl RelationsRequest {
    fn validate(self) -> Result<ValidatedRequest, Error> {
        match self {
            Self::Get { session_id } => Ok(ValidatedRequest::Get {
                session_id: SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?),
            }),
            Self::Children {
                session_id,
                limit,
                cursor,
            } => {
                let sid = SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?);
                let cursor = cursor
                    .map(|raw| validate_id(&raw, MAX_CURSOR_BYTES))
                    .transpose()?;
                Ok(ValidatedRequest::Children {
                    session_id: sid,
                    limit: validate_limit(limit)?,
                    cursor,
                })
            }
            Self::Delegations {
                session_id,
                state,
                limit,
                cursor,
            } => {
                let sid = SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?);
                let cursor = cursor
                    .map(|raw| validate_id(&raw, MAX_CURSOR_BYTES))
                    .transpose()?;
                Ok(ValidatedRequest::Delegations {
                    session_id: sid,
                    state,
                    limit: validate_limit(limit)?,
                    cursor,
                })
            }
        }
    }
}

fn sanitize_single_line(raw: &str, max_bytes: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_bytes));
    let mut last_space = true;
    for ch in raw.chars() {
        let mapped = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if mapped == ' ' {
            if last_space {
                continue;
            }
            last_space = true;
        } else {
            last_space = false;
        }
        if out.len() + mapped.len_utf8() > max_bytes {
            break;
        }
        out.push(mapped);
    }
    out.trim_end().to_owned()
}

fn non_empty_id(meta: &Map<String, Value>, key: &str) -> Option<String> {
    let raw = meta.get(key)?.as_str()?.trim();
    if raw.is_empty() || raw.len() > MAX_ID_BYTES || raw.chars().any(char::is_control) {
        return None;
    }
    Some(raw.to_owned())
}

fn session_state(meta: &Map<String, Value>) -> String {
    if local_roost::archived(meta) {
        return "archived".to_owned();
    }
    let raw = local_roost::status_str(meta.get("status"));
    let active_turn = non_empty_id(meta, "processingUserMsgId")
        .or_else(|| non_empty_id(meta, "processingOwnedInputId"));
    match raw.map(str::to_ascii_lowercase).as_deref() {
        Some("running" | "busy" | "processing") => "running".to_owned(),
        Some("waiting_permission" | "waiting") => "waiting_permission".to_owned(),
        Some("error" | "failed") => "error".to_owned(),
        None | Some("idle") if active_turn.is_some() => "running".to_owned(),
        None | Some("idle") => "idle".to_owned(),
        Some(other) => {
            let clean = sanitize_single_line(other, MAX_STATUS_BYTES);
            if clean.is_empty() {
                "unknown".to_owned()
            } else {
                clean
            }
        }
    }
}

fn session_title(id: &str, meta: &Map<String, Value>) -> String {
    meta.get("title")
        .and_then(Value::as_str)
        .map(|s| sanitize_single_line(s, MAX_TITLE_BYTES))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| sanitize_single_line(id, MAX_ID_BYTES))
}

fn is_collaboration_stopped(meta: &Map<String, Value>) -> bool {
    meta.get("collaborationStopped").and_then(Value::as_bool) == Some(true)
}

fn is_tab_closed(meta: &Map<String, Value>) -> bool {
    meta.get("isTabClosed").and_then(Value::as_bool) == Some(true)
}

fn has_pending_work(meta: &Map<String, Value>) -> bool {
    let raw_status = local_roost::status_str(meta.get("status"));
    let non_idle_status = raw_status.is_some_and(|s| {
        !matches!(
            s.to_ascii_lowercase().as_str(),
            "idle" | "error" | "failed" | "archived"
        )
    }) || (raw_status.is_none()
        && meta.get("status").is_some_and(|v| !v.is_null()));
    if non_idle_status || meta.get("awaitingUserSince").is_some_and(Value::is_number) {
        return true;
    }
    let settled = non_empty_id(meta, "settledActivationUserMsgId");
    let handled = non_empty_id(meta, "lastHandledUserMsgId");
    let retired = |id: &str| settled.as_deref() == Some(id) || handled.as_deref() == Some(id);
    if non_empty_id(meta, "processingUserMsgId")
        .or_else(|| non_empty_id(meta, "processingOwnedInputId"))
        .is_some_and(|id| !retired(&id))
    {
        return true;
    }
    if meta
        .get("queueActivation")
        .and_then(|v| v.get("inputId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .is_some_and(|id| !retired(id))
    {
        return true;
    }
    non_empty_id(meta, "latestUserMsgId").is_some_and(|id| !retired(&id))
}

/// Resolves the immediate parent edge using the exact spec precedence:
/// physical containment (`parentSessionId`) > explicit `parentConversationId`
/// (with `null` explicitly detaching) > `openedBySessionId` fallback.
fn resolve_parent_link(meta: &Map<String, Value>) -> (&'static str, Option<String>) {
    if let Some(physical) = non_empty_id(meta, "parentSessionId") {
        return ("physical", Some(physical));
    }
    match meta.get("parentConversationId") {
        Some(Value::Null) => ("detached", None),
        Some(Value::String(_)) => match non_empty_id(meta, "parentConversationId") {
            Some(explicit) => ("explicit", Some(explicit)),
            None => ("detached", None),
        },
        _ => match non_empty_id(meta, "openedBySessionId") {
            Some(opened) => ("openedBy", Some(opened)),
            None => ("none", None),
        },
    }
}

fn unavailable_edge() -> Value {
    json!({
        "status": "unavailable",
        "navigable": false,
    })
}

fn available_edge(id: &str, meta: &Map<String, Value>, navigable: bool) -> Value {
    json!({
        "status": "available",
        "navigable": navigable,
        "id": sanitize_single_line(id, MAX_ID_BYTES),
        "title": session_title(id, meta),
        "sessionState": session_state(meta),
        "archived": local_roost::archived(meta),
        "isTabClosed": is_tab_closed(meta),
        "collaborationStopped": is_collaboration_stopped(meta),
    })
}

fn lookup_edge(
    id: &str,
    lookup: &impl Fn(&str) -> Result<Map<String, Value>, Error>,
) -> Result<(Option<Map<String, Value>>, Value), Error> {
    match lookup(id) {
        Ok(meta) => {
            let edge = available_edge(id, &meta, true);
            Ok((Some(meta), edge))
        }
        Err(Error::Unauthorized) => Ok((None, unavailable_edge())),
        Err(err) => Err(err),
    }
}

fn build_relations_view(
    session_id: &str,
    revision: u64,
    meta: &Map<String, Value>,
    children: Value,
    lookup: impl Fn(&str) -> Result<Map<String, Value>, Error>,
) -> Result<Value, Error> {
    let archived = local_roost::archived(meta);
    let tab_closed = is_tab_closed(meta);
    let direct_stopped = is_collaboration_stopped(meta);
    let active_turn_id = non_empty_id(meta, "processingUserMsgId")
        .or_else(|| non_empty_id(meta, "processingOwnedInputId"));
    let physical_parent_id = non_empty_id(meta, "parentSessionId");
    let is_root = physical_parent_id.is_none();
    let (parent_source, parent_link_id) = resolve_parent_link(meta);
    let opened_by_id = non_empty_id(meta, "openedBySessionId");
    let opened_by_root_id = non_empty_id(meta, "openedByRootSessionId");

    let mut parent_session_edge: Option<Value> = None;
    let mut parent_conv_edge: Option<Value> = None;
    let mut opened_by_meta_edge: Option<(Option<Map<String, Value>>, Value)> = None;
    let mut opened_by_root_ok = true;
    let mut opened_by_root_edge: Option<Value> = None;

    if let Some(ref pid) = physical_parent_id {
        let (_, edge) = lookup_edge(pid, &lookup)?;
        parent_session_edge = Some(edge);
    }
    if parent_source == "explicit"
        && let Some(ref lid) = parent_link_id
    {
        let (_, edge) = lookup_edge(lid, &lookup)?;
        parent_conv_edge = Some(edge);
    }
    if let Some(ref oid) = opened_by_id {
        opened_by_meta_edge = Some(lookup_edge(oid, &lookup)?);
    }
    if let Some(ref rid) = opened_by_root_id {
        let (found, edge) = if opened_by_id.as_deref() == Some(rid.as_str()) {
            match &opened_by_meta_edge {
                Some((m, e)) => (m.clone(), e.clone()),
                None => lookup_edge(rid, &lookup)?,
            }
        } else {
            lookup_edge(rid, &lookup)?
        };
        opened_by_root_ok = found.is_some();
        opened_by_root_edge = Some(edge);
    }

    // Per spec: reverse navigation requires both exact `openedBy` and
    // `openedByRoot` (when present) to exist and be visible.
    let mut opened_by_navigable = false;
    let opened_by_edge = opened_by_meta_edge.map(|(found, edge)| {
        if found.is_some() && opened_by_root_ok {
            opened_by_navigable = true;
            edge
        } else if found.is_some() {
            let mut copy = edge;
            if let Some(obj) = copy.as_object_mut() {
                obj.insert("navigable".to_owned(), json!(false));
            }
            copy
        } else {
            unavailable_edge()
        }
    });

    // If logical parent falls back to `openedBy`, reflect the already-resolved
    // edge without double-counting provenance lookups.
    if parent_source == "openedBy"
        && let Some(ref edge) = opened_by_edge
    {
        parent_conv_edge = Some(edge.clone());
    }

    // Cycle-safe bounded upward walk for `ancestors` and inherited
    // `collaborationStopped`.
    let mut ancestors = Vec::new();
    let mut visited = BTreeSet::new();
    visited.insert(session_id.to_owned());
    let mut cur = parent_link_id;
    let mut cycle_detected = false;
    let mut ancestors_truncated = false;
    let mut effective_stopped = direct_stopped;
    let mut stopped_coverage = "complete";

    while let Some(next_id) = cur {
        if !visited.insert(next_id.clone()) {
            cycle_detected = true;
            break;
        }
        if ancestors.len() >= MAX_ANCESTOR_DEPTH {
            ancestors_truncated = true;
            if !effective_stopped {
                stopped_coverage = "partial";
            }
            break;
        }
        match lookup(&next_id) {
            Ok(anc_meta) => {
                if is_collaboration_stopped(&anc_meta) {
                    effective_stopped = true;
                }
                ancestors.push(available_edge(&next_id, &anc_meta, true));
                cur = resolve_parent_link(&anc_meta).1;
            }
            Err(Error::Unauthorized) => {
                ancestors.push(unavailable_edge());
                if !effective_stopped {
                    stopped_coverage = "partial";
                }
                break;
            }
            Err(err) => return Err(err),
        }
    }

    let pending = has_pending_work(meta);
    let mut session_obj = Map::new();
    session_obj.insert(
        "id".to_owned(),
        json!(sanitize_single_line(session_id, MAX_ID_BYTES)),
    );
    session_obj.insert("title".to_owned(), json!(session_title(session_id, meta)));
    session_obj.insert("status".to_owned(), json!(session_state(meta)));
    session_obj.insert("archived".to_owned(), json!(archived));
    session_obj.insert("isTabClosed".to_owned(), json!(tab_closed));
    session_obj.insert("collaborationStopped".to_owned(), json!(direct_stopped));
    if let Some(ref tid) = active_turn_id {
        session_obj.insert("activeTurnId".to_owned(), json!(tid));
    }

    let mut out = Map::new();
    out.insert("op".to_owned(), json!("get"));
    out.insert("revision".to_owned(), json!(revision));
    out.insert("session".to_owned(), Value::Object(session_obj));
    out.insert(
        "runnable".to_owned(),
        json!({
            "isRoot": is_root,
            "archived": archived,
            "isTabClosed": tab_closed,
            "collaborationStopped": direct_stopped,
            "effectiveCollaborationStopped": effective_stopped,
            "collaborationStoppedCoverage": stopped_coverage,
            "hasPendingWork": pending,
            "pendingCheck": "metadataOnly",
            "canSend": !archived && !effective_stopped,
            "canStop": active_turn_id.is_some(),
            "canArchive": is_root && !archived && !pending,
            "archiveScope": "containmentOnly",
            "canRestore": is_root && archived,
            "canSetParent": is_root && !archived,
        }),
    );
    out.insert("parentSource".to_owned(), json!(parent_source));
    if let Some(edge) = parent_session_edge {
        out.insert("parentSession".to_owned(), edge);
    }
    if let Some(edge) = parent_conv_edge {
        out.insert("parentConversation".to_owned(), edge);
    }
    if let Some(edge) = opened_by_edge {
        out.insert("openedBy".to_owned(), edge);
    }
    if let Some(edge) = opened_by_root_edge {
        out.insert("openedByRoot".to_owned(), edge);
    }
    out.insert("openedByNavigable".to_owned(), json!(opened_by_navigable));
    out.insert("ancestors".to_owned(), Value::Array(ancestors));
    out.insert("ancestorsTruncated".to_owned(), json!(ancestors_truncated));
    out.insert("cycleDetected".to_owned(), json!(cycle_detected));
    out.insert("children".to_owned(), children);
    Ok(Value::Object(out))
}

fn verify_live_children(
    parent_id: &str,
    raw_items: Vec<list::ChildEntry>,
    lookup: &impl Fn(&str) -> Result<Map<String, Value>, Error>,
) -> Result<Vec<Value>, Error> {
    let mut items = Vec::with_capacity(raw_items.len());
    for entry in raw_items {
        let child_meta = match lookup(&entry.id) {
            Ok(meta) => meta,
            Err(Error::Unauthorized) => return Err(Error::Stale),
            Err(err) => return Err(err),
        };
        let (live_source, live_parent) = resolve_parent_link(&child_meta);
        let expected_source = match entry.kind {
            list::ChildKind::Physical => "physical",
            list::ChildKind::Logical => "explicit",
        };
        if live_source != expected_source || live_parent.as_deref() != Some(parent_id) {
            return Err(Error::Stale);
        }
        items.push(json!({
            "id": sanitize_single_line(&entry.id, MAX_ID_BYTES),
            "kind": entry.kind.as_str(),
            "title": session_title(&entry.id, &child_meta),
            "sessionState": session_state(&child_meta),
            "archived": local_roost::archived(&child_meta),
            "isTabClosed": is_tab_closed(&child_meta),
            "collaborationStopped": is_collaboration_stopped(&child_meta),
            "navigable": true,
        }));
    }
    Ok(items)
}

fn project_delegation_target(
    item: &Value,
    lookup: &impl Fn(&str) -> Result<Map<String, Value>, Error>,
) -> Result<Value, Error> {
    let status = item
        .get("status")
        .and_then(Value::as_str)
        .map(|s| sanitize_single_line(s, MAX_STATUS_BYTES))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_owned());
    let target_sid = item
        .get("target")
        .and_then(|t| t.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_ID_BYTES && !s.chars().any(char::is_control));

    let Some(sid) = target_sid else {
        return Ok(json!({
            "status": status,
            "accessible": false,
            "navigable": false,
        }));
    };
    match lookup(sid) {
        Ok(meta) => Ok(json!({
            "status": status,
            "accessible": true,
            "navigable": true,
            "sessionId": sanitize_single_line(sid, MAX_ID_BYTES),
            "title": session_title(sid, &meta),
            "sessionState": session_state(&meta),
            "archived": local_roost::archived(&meta),
        })),
        Err(Error::Unauthorized) => Ok(json!({
            "status": status,
            "accessible": false,
            "navigable": false,
        })),
        Err(err) => Err(err),
    }
}

fn project_delegations_response(
    session_id: &str,
    response: AppResponse,
    lookup: impl Fn(&str) -> Result<Map<String, Value>, Error>,
) -> Result<Value, Error> {
    let AppResponse::McpOrchestration(outcome) = response else {
        return Err(Error::Unconfirmed);
    };
    match outcome {
        McpOrchestrationOutcome::Error { error } => Ok(json!({
            "op": "delegations",
            "ok": false,
            "errorCode": sanitize_single_line(&error.code, MAX_STATUS_BYTES),
            "error": sanitize_single_line(&error.message, MAX_ERROR_BYTES),
            "retryable": error.retryable,
        })),
        McpOrchestrationOutcome::Json { payload } => {
            let mut delegations = Vec::new();
            if let Some(ops) = payload.get("operations").and_then(Value::as_array) {
                for op in ops.iter().take(MAX_LIMIT) {
                    let Some(obj) = op.as_object() else {
                        continue;
                    };
                    let mut entry = Map::new();
                    if let Some(id) = obj.get("id").and_then(Value::as_str) {
                        entry.insert(
                            "operationId".to_owned(),
                            json!(sanitize_single_line(id, MAX_ID_BYTES)),
                        );
                    }
                    for key in ["kind", "state", "createdAt", "deadlineAt", "finishedAt"] {
                        if let Some(val) = obj.get(key).and_then(Value::as_str) {
                            entry.insert(
                                key.to_owned(),
                                json!(sanitize_single_line(val, MAX_STATUS_BYTES)),
                            );
                        }
                    }
                    let source_items = obj.get("items").and_then(Value::as_array).or_else(|| {
                        obj.get("completion")
                            .and_then(|v| v.get("value"))
                            .and_then(|v| v.get("items"))
                            .and_then(Value::as_array)
                    });
                    let mut targets = Vec::new();
                    if let Some(items) = source_items {
                        for item in items.iter().take(MAX_OP_ITEMS) {
                            targets.push(project_delegation_target(item, &lookup)?);
                        }
                    }
                    entry.insert("targets".to_owned(), Value::Array(targets));
                    delegations.push(Value::Object(entry));
                }
            }
            let mut out = Map::new();
            out.insert("op".to_owned(), json!("delegations"));
            out.insert("ok".to_owned(), json!(true));
            out.insert(
                "sessionId".to_owned(),
                json!(sanitize_single_line(session_id, MAX_ID_BYTES)),
            );
            out.insert("delegations".to_owned(), Value::Array(delegations));
            if let Some(cursor) = payload
                .get("nextCursor")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= MAX_CURSOR_BYTES)
            {
                out.insert("nextCursor".to_owned(), json!(cursor));
            }
            Ok(Value::Object(out))
        }
    }
}

impl Host {
    async fn load_children_page(
        &self,
        session_id: &SessionId,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<(u64, Value), Error> {
        let seek = cursor
            .map(|tok| self.cursors.lock().seek_child(&session_id.0, tok))
            .transpose()?;
        let meta = self.meta.clone();
        let cache = self.list_index.lock().clone().ok_or(Error::Closed)?;
        let cancel = self.cancel.clone();
        let parent_id = session_id.0.clone();
        let (rev, raw_items, has_more) = tokio::task::spawn_blocking(move || {
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            cache.children_page(
                &meta,
                &parent_id,
                seek.as_ref().map(|(r, id)| (*r, id.as_str())),
                limit,
                &cancel,
            )
        })
        .await
        .map_err(|_| Error::Busy)??;

        self.verify().await?;
        self.session_header(session_id)?;
        let last_id = raw_items.last().map(|entry| entry.id.clone());
        let lookup = |id: &str| self.session(&SessionId(id.to_owned()));
        let items = verify_live_children(&session_id.0, raw_items, &lookup)?;
        let next_cursor = if has_more {
            last_id.map(|id| {
                self.cursors
                    .lock()
                    .remember_child_with(&session_id.0, rev, &id, || {
                        uuid::Uuid::new_v4().simple().to_string()
                    })
            })
        } else {
            None
        };
        let mut children_obj = Map::new();
        children_obj.insert(
            "coverage".to_owned(),
            json!(if next_cursor.is_some() {
                "partial"
            } else {
                "complete"
            }),
        );
        children_obj.insert("items".to_owned(), Value::Array(items));
        if let Some(tok) = next_cursor {
            children_obj.insert("nextCursor".to_owned(), json!(tok));
        }
        Ok((rev, Value::Object(children_obj)))
    }

    /// Handles read-only `nextRelations` queries against point Meta lookups,
    /// the incremental reverse child index, and the requester-private SQLite
    /// operation index.
    pub(super) async fn relations(&self, data: Value) -> Result<Value, Error> {
        if CAPS.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        let req: RelationsRequest = parse(data)?;
        let validated = req.validate()?;
        self.verify().await?;
        let lookup = |id: &str| self.session(&SessionId(id.to_owned()));

        match validated {
            ValidatedRequest::Get { session_id } => {
                let (revision, meta) = self.session_header(&session_id)?;
                let (_, children) = self
                    .load_children_page(&session_id, None, DEFAULT_LIMIT)
                    .await?;
                let out = build_relations_view(&session_id.0, revision, &meta, children, lookup)?;
                self.verify().await?;
                wire(out)
            }
            ValidatedRequest::Children {
                session_id,
                limit,
                cursor,
            } => {
                self.session_header(&session_id)?;
                let (revision, children) = self
                    .load_children_page(&session_id, cursor.as_deref(), limit)
                    .await?;
                let mut out = Map::new();
                out.insert("op".to_owned(), json!("children"));
                out.insert(
                    "sessionId".to_owned(),
                    json!(sanitize_single_line(&session_id.0, MAX_ID_BYTES)),
                );
                out.insert("revision".to_owned(), json!(revision));
                if let Some(obj) = children.as_object() {
                    for (k, v) in obj {
                        out.insert(k.clone(), v.clone());
                    }
                }
                wire(Value::Object(out))
            }
            ValidatedRequest::Delegations {
                session_id,
                state,
                limit,
                cursor,
            } => {
                self.session_header(&session_id)?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let query = AppQuery::McpOperationList {
                    req: McpOperationListRequest {
                        workspace_id: self.owner.ws.clone(),
                        invoking_session_id: session_id.clone(),
                        state: state.map(|s| s.as_str().to_owned()),
                        limit: Some(limit),
                        cursor,
                        batch_id: None,
                    },
                };
                let response = runtime
                    .query_async(&self.caller(), query)
                    .await
                    .map_err(port)?;
                self.verify().await?;
                self.session_header(&session_id)?;
                let out = project_delegations_response(&session_id.0, response, lookup)?;
                wire(out)
            }
        }
    }
}

#[cfg(test)]
#[path = "relations_tests.rs"]
mod tests;
