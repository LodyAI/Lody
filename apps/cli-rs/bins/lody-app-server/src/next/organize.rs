//! Session organize helpers for Desktop Next (`nextManage`): `markUnread`
//! (including quiet-session `unreadMessageAt` lifts matching normal mode),
//! bounded per-item `batch` execution, and owner-scoped read-only `related` lookup.
//!
//! Unsupported primitives (tags/labels, favorites/stars, pin sections) are
//! intentionally NOT fabricated here.

use super::super::{Error, Host, SessionId, list, message};
use super::Action;
use chrono::DateTime;
use lody_app_protocol::next::RowDetail;
use lody_client::desktop_workspace::NextRoostPage;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::HashSet;

pub(super) const MAX_ID_BYTES: usize = 128;
pub(super) const MAX_BATCH_ITEMS: usize = 20;
pub(super) const MAX_RELATED_ITEMS: usize = 64;
const MAX_SAFE_INT_MS: f64 = (1u64 << 53) as f64;
const MAX_SAFE_INT_U64: u64 = 1u64 << 53;

pub(super) fn valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_BYTES && id.trim() == id && !id.contains('\0')
}

/// Exact observed tail anchor matching `Page.revision` and tail `Row.{id, version}`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SeenTail {
    pub(super) revision: u32,
    pub(super) id: String,
    pub(super) version: u32,
}

impl SeenTail {
    pub(super) fn is_valid(&self) -> bool {
        !self.id.is_empty()
            && self.id.len() <= MAX_ID_BYTES
            && self.id.trim() == self.id
            && !self.id.chars().any(char::is_control)
    }
}

fn strict_nonneg_ms(val: &Value) -> Option<u64> {
    if let Some(u) = val.as_u64() {
        return (u <= MAX_SAFE_INT_U64).then_some(u);
    }
    val.as_f64()
        .filter(|v| v.is_finite() && *v >= 0.0 && *v <= MAX_SAFE_INT_MS && v.fract() == 0.0)
        .map(|v| v as u64)
}

fn strict_positive_ms(val: &Value) -> Option<u64> {
    strict_nonneg_ms(val).filter(|v| *v >= 1)
}

fn time_ceil_u64(obj: &Map<String, Value>, key: &str) -> Option<u64> {
    obj.get(key).and_then(|value| {
        value.as_u64().or_else(|| {
            value
                .as_f64()
                .filter(|v| v.is_finite() && *v >= 0.0)
                .map(|v| v.ceil() as u64)
        })
    })
}

pub(super) fn is_idle_unarchived(meta: &Map<String, Value>) -> bool {
    !lody_app::local_roost::archived(meta)
        && non_empty_str(meta, "processingUserMsgId").is_none()
        && non_empty_str(meta, "processingOwnedInputId").is_none()
        && matches!(
            lody_app::local_roost::status_str(meta.get("status"))
                .map(str::to_ascii_lowercase)
                .as_deref(),
            None | Some("idle")
        )
}

fn parse_tail_timestamp_ms(entry: &Value) -> Option<u64> {
    if entry.get("role").and_then(Value::as_str) == Some("assistant")
        && entry.get("finished").and_then(Value::as_bool) == Some(true)
        && let Some(ended_at) = entry.get("endedAt")
    {
        return strict_positive_ms(ended_at);
    }
    let val = entry.get("timestamp")?;
    match val {
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
            .filter(|ms| (1..=MAX_SAFE_INT_U64).contains(ms)),
        Value::Number(_) => strict_positive_ms(val),
        _ => None,
    }
}

/// Verifies that a bounded single-row tail read is complete, non-partial,
/// non-truncated, fits in `u32` revision, and matches `seen` under the exact
/// `message::project` rule. Returns the entry's validated positive millisecond
/// timestamp (`endedAt` for finished assistant turns, otherwise `timestamp`)
/// when present.
pub(super) fn verify_seen_tail(seen: &SeenTail, raw: &NextRoostPage) -> Result<Option<u64>, Error> {
    if raw.partial {
        return Err(Error::Stale);
    }
    let rev = u32::try_from(raw.revision).map_err(|_| Error::Stale)?;
    if rev != seen.revision {
        return Err(Error::Stale);
    }
    if raw.entries.len() != 1 {
        return Err(Error::Stale);
    }
    let Some(entry) = raw.entries.first().and_then(|row| row.entry.as_ref()) else {
        return Err(Error::Stale);
    };
    let last_msg = message::project(entry)
        .into_iter()
        .last()
        .ok_or(Error::Stale)?;
    if !matches!(
        last_msg.detail,
        Some(RowDetail::Message {
            truncated: false,
            ..
        })
    ) {
        return Err(Error::Stale);
    }
    if last_msg.id.0 != seen.id || last_msg.version.0 != seen.version {
        return Err(Error::Stale);
    }
    Ok(parse_tail_timestamp_ms(entry))
}

/// Computes the manual (unconditional) `markRead` storage patch.
pub(super) fn manual_mark_read_patch(
    meta: &Map<String, Value>,
    now_ms: u64,
) -> Result<Map<String, Value>, Error> {
    let read_at = time_ceil_u64(meta, "lastMessageAt")
        .unwrap_or(now_ms)
        .max(time_ceil_u64(meta, "unreadMessageAt").unwrap_or(0))
        .max(
            time_ceil_u64(meta, "snoozedUntil")
                .filter(|t| *t <= now_ms)
                .unwrap_or(0),
        );
    let mut patch = Map::new();
    if time_ceil_u64(meta, "lastReadAt").is_none_or(|current| current < read_at) {
        patch.insert("lastReadAt".to_owned(), Value::from(read_at));
    }
    if let Some(failed) = meta.get("lastFailedUserMsgId").and_then(Value::as_str)
        && !failed.is_empty()
        && Some(failed) == meta.get("lastHandledUserMsgId").and_then(Value::as_str)
        && meta.get("isTabClosed").and_then(Value::as_bool) != Some(true)
        && !lody_app::local_roost::archived(meta)
        && meta.get("lastSeenFailedUserMsgId").and_then(Value::as_str) != Some(failed)
    {
        patch.insert("lastSeenFailedUserMsgId".to_owned(), Value::from(failed));
    }
    Ok(patch)
}

/// Computes the automatic `seenTail` `markRead` patch strictly from a valid
/// `unreadMessageAt` (falling back to `lastMessageAt` only when omitted).
///
/// Any new `lastReadAt` write must be bounded by the verified Roost tail
/// message timestamp (`tail_ts_ms`); missing/invalid tail timestamps or any
/// newer `unreadMessageAt`/`lastMessageAt` watermark ahead of `tail_ts_ms`
/// fails closed with `Error::Stale` (leaving read acknowledgement to manual
/// `markRead`). Cases with no write intent (explicit `null`/malformed/missing
/// unread target, or `lastReadAt` already `>= target` / malformed) stay no-ops.
/// Never uses system clock fallback and never clears `lastSeenFailedUserMsgId`.
pub(super) fn seen_tail_read_patch(
    meta: &Map<String, Value>,
    tail_ts_ms: Option<u64>,
) -> Result<Map<String, Value>, Error> {
    if !is_idle_unarchived(meta) {
        return Err(Error::Stale);
    }
    let target = match meta.get("unreadMessageAt") {
        Some(val) => strict_positive_ms(val),
        None => meta.get("lastMessageAt").and_then(strict_positive_ms),
    };
    let Some(target) = target else {
        return Ok(Map::new());
    };
    let should_write = match meta.get("lastReadAt") {
        None | Some(Value::Null) => true,
        Some(val) => strict_nonneg_ms(val).is_some_and(|cur| cur < target),
    };
    if !should_write {
        return Ok(Map::new());
    }
    // Fail closed when writing a new `lastReadAt`: the verified Roost tail must
    // carry a trusted timestamp that covers both the target and `lastMessageAt`.
    let Some(tail_ms) = tail_ts_ms else {
        return Err(Error::Stale);
    };
    if target > tail_ms
        || time_ceil_u64(meta, "lastMessageAt").is_some_and(|last_msg_ms| last_msg_ms > tail_ms)
    {
        return Err(Error::Stale);
    }
    let mut patch = Map::new();
    patch.insert("lastReadAt".to_owned(), Value::from(target));
    Ok(patch)
}

fn non_empty_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn finite_nonneg_f64(obj: &Map<String, Value>, key: &str) -> Option<f64> {
    let val = obj.get(key)?;
    if let Some(u) = val.as_u64() {
        return (u <= (1u64 << 53)).then_some(u as f64);
    }
    val.as_f64().filter(|v| v.is_finite() && *v >= 0.0)
}

/// Computes the exact storage patch for `markUnread` using only fields allowed
/// by `meta_session_actions.rs::field_ops` (`lastReadAt` and, when needed,
/// `unreadMessageAt`) without modifying `lastMessageAt`.
///
/// Matches `use-session-actions.ts::markSessionUnread`: lifts `unreadMessageAt`
/// in the same atomic patch when it is `null`, malformed, lagging behind
/// `effective_last_message_at`, or below an expired snooze. Returns
/// `Error::InvalidRequest` when no valid activity timestamp in `[1, 2^53]` exists.
pub(super) fn mark_unread_patch(
    meta: &Map<String, Value>,
    now_ms: u64,
) -> Result<Map<String, Value>, Error> {
    let last_message_at = finite_nonneg_f64(meta, "lastMessageAt");
    let expired_snooze_at = finite_nonneg_f64(meta, "snoozedUntil").filter(|t| *t <= now_ms as f64);
    let effective_last_message_at = match (last_message_at, expired_snooze_at) {
        (Some(a), Some(b)) => a.max(b),
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => return Err(Error::InvalidRequest),
    };
    if !(1.0..=MAX_SAFE_INT_MS).contains(&effective_last_message_at) {
        return Err(Error::InvalidRequest);
    }

    let current_unread_at = match meta.get("unreadMessageAt") {
        Some(Value::Null) => None,
        Some(val) => val.as_f64().filter(|v| v.is_finite() && *v >= 0.0),
        None => last_message_at,
    };
    let needs_unread_watermark = current_unread_at.is_none_or(|at| at < effective_last_message_at);

    let target = (effective_last_message_at.floor() as u64).saturating_sub(1);
    let already_unread = match meta.get("lastReadAt") {
        None | Some(Value::Null) => true,
        Some(val) => val
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.0)
            .is_some_and(|read| read <= target as f64),
    };

    let mut patch = Map::new();
    if !already_unread {
        patch.insert("lastReadAt".to_owned(), Value::from(target));
    }
    if needs_unread_watermark {
        let unread_at = effective_last_message_at.ceil() as u64;
        patch.insert("unreadMessageAt".to_owned(), Value::from(unread_at));
    }
    Ok(patch)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum BatchOp {
    Archive { archived: bool },
    MarkRead {},
    MarkUnread {},
    Pin { pinned: bool },
}

impl BatchOp {
    fn to_action(&self, session_id: SessionId) -> Action {
        match self {
            Self::Archive { archived } => Action::Archive {
                session_id,
                archived: *archived,
            },
            Self::MarkRead {} => Action::MarkRead {
                session_id,
                seen_tail: None,
            },
            Self::MarkUnread {} => Action::MarkUnread { session_id },
            Self::Pin { pinned } => Action::Pin {
                session_id,
                pinned: *pinned,
            },
        }
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BatchItemResult {
    session_id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Error>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BatchResponse {
    total: usize,
    succeeded: usize,
    failed: usize,
    results: Vec<BatchItemResult>,
}

pub(super) fn validate_and_dedup_batch(
    session_ids: Vec<SessionId>,
) -> Result<Vec<SessionId>, Error> {
    if session_ids.is_empty() || session_ids.len() > MAX_BATCH_ITEMS {
        return Err(Error::InvalidRequest);
    }
    let mut seen = HashSet::with_capacity(session_ids.len());
    let mut unique = Vec::with_capacity(session_ids.len());
    for id in session_ids {
        if !valid_session_id(&id.0) {
            return Err(Error::InvalidRequest);
        }
        if seen.insert(id.0.clone()) {
            unique.push(id);
        }
    }
    Ok(unique)
}

pub(super) async fn batch(
    host: &Host,
    session_ids: Vec<SessionId>,
    operation: BatchOp,
) -> Result<Value, Error> {
    let unique = validate_and_dedup_batch(session_ids)?;
    let mut results = Vec::with_capacity(unique.len());
    let mut succeeded = 0usize;
    let mut failed = 0usize;

    for sid in unique {
        host.verify().await?;
        let action = operation.to_action(sid.clone());
        let outcome = match host.session(&sid) {
            Ok(_) => host.apply_session_action(&sid, &action).await,
            Err(err) => Err(err),
        };
        match outcome {
            Ok(()) => {
                if let Err(err) = host.session(&sid) {
                    if err == Error::Closed {
                        return Err(err);
                    }
                    failed += 1;
                    results.push(BatchItemResult {
                        session_id: sid.0,
                        ok: false,
                        error: Some(err),
                    });
                } else {
                    succeeded += 1;
                    results.push(BatchItemResult {
                        session_id: sid.0,
                        ok: true,
                        error: None,
                    });
                }
            }
            Err(Error::Closed) => return Err(Error::Closed),
            Err(err) => {
                failed += 1;
                results.push(BatchItemResult {
                    session_id: sid.0,
                    ok: false,
                    error: Some(err),
                });
            }
        }
    }

    let response = BatchResponse {
        total: results.len(),
        succeeded,
        failed,
        results,
    };
    serde_json::to_value(response).map_err(|_| Error::InvalidRequest)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum RelationKind {
    ParentTabOwner,
    LogicalParent,
    OpenedBy,
    ContainedTab,
    SubConversation,
    Sibling,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RelatedItem {
    session_id: String,
    relation: RelationKind,
    title: String,
    status: String,
    archived: bool,
    is_pinned: bool,
    unread: bool,
    updated_at: u64,
    created_at: u64,
    project_id: Option<String>,
    project_name: Option<String>,
    child_session_placement: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RelatedResponse {
    session_id: String,
    parent_tab_owner: Option<RelatedItem>,
    logical_parent: Option<RelatedItem>,
    opened_by: Option<RelatedItem>,
    opened_by_root_session_id: Option<String>,
    items: Vec<RelatedItem>,
    truncated: bool,
}

/// Resolves mutable logical parent matching `packages/shared/src/session-relations.ts`:
/// - `parentConversationId: null` explicitly detaches as standalone.
/// - non-empty `parentConversationId` string overrides `openedBySessionId`.
/// - omitted `parentConversationId` falls back to immutable `openedBySessionId`.
fn resolve_logical_parent(meta: &Map<String, Value>) -> Option<&str> {
    match meta.get("parentConversationId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
        _ => non_empty_str(meta, "openedBySessionId"),
    }
}

/// Containment (`parentSessionId`) always takes precedence over logical parent.
fn resolve_tree_parent(meta: &Map<String, Value>) -> Option<&str> {
    non_empty_str(meta, "parentSessionId").or_else(|| resolve_logical_parent(meta))
}

fn same_relation_fields(a: &Map<String, Value>, b: &Map<String, Value>) -> bool {
    const KEYS: [&str; 4] = [
        "parentSessionId",
        "parentConversationId",
        "openedBySessionId",
        "openedByRootSessionId",
    ];
    KEYS.iter().all(|key| a.get(*key) == b.get(*key))
}

fn project_item(
    id: &str,
    meta: &Map<String, Value>,
    relation: RelationKind,
) -> Option<RelatedItem> {
    let message = list::header(id, meta)?;
    let Some(RowDetail::Session {
        project_id,
        project_name,
        updated_at,
        created_at,
        status,
        archived,
        is_pinned,
        unread,
        ..
    }) = message.detail
    else {
        return None;
    };
    let child_session_placement = non_empty_str(meta, "childSessionPlacement")
        .filter(|value| *value == "side-panel")
        .map(str::to_owned);
    Some(RelatedItem {
        session_id: id.to_owned(),
        relation,
        title: message.body,
        status,
        archived,
        is_pinned,
        unread,
        updated_at,
        created_at,
        project_id,
        project_name,
        child_session_placement,
    })
}

fn compare_items(a: &RelatedItem, b: &RelatedItem) -> Ordering {
    b.updated_at
        .cmp(&a.updated_at)
        .then_with(|| a.session_id.cmp(&b.session_id))
}

fn push_bounded(bucket: &mut Vec<RelatedItem>, item: RelatedItem, cap: usize, overflow: &mut bool) {
    if bucket.len() == cap {
        *overflow = true;
        if let Some(last) = bucket.last()
            && compare_items(&item, last) != Ordering::Less
        {
            return;
        }
        bucket.pop();
    }
    let idx = bucket
        .binary_search_by(|existing| compare_items(existing, &item))
        .unwrap_or_else(|pos| pos);
    bucket.insert(idx, item);
}

struct RelatedCollector {
    anchor_id: String,
    parent_tab_id: Option<String>,
    logical_parent_id: Option<String>,
    opened_by_id: Option<String>,
    opened_by_root_id: Option<String>,
    tree_parent_id: Option<String>,
    parent_tab_owner: Option<RelatedItem>,
    logical_parent: Option<RelatedItem>,
    opened_by: Option<RelatedItem>,
    opened_by_root_visible: bool,
    contained_tabs: Vec<RelatedItem>,
    sub_conversations: Vec<RelatedItem>,
    siblings: Vec<RelatedItem>,
    overflow: bool,
}

impl RelatedCollector {
    fn new(anchor_id: &str, anchor: &Map<String, Value>) -> Self {
        let parent_tab_id = non_empty_str(anchor, "parentSessionId")
            .filter(|id| *id != anchor_id)
            .map(str::to_owned);
        let logical_parent_id = resolve_logical_parent(anchor)
            .filter(|id| *id != anchor_id)
            .map(str::to_owned);
        let opened_by_id = non_empty_str(anchor, "openedBySessionId")
            .filter(|id| *id != anchor_id)
            .map(str::to_owned);
        let opened_by_root_id = non_empty_str(anchor, "openedByRootSessionId").map(str::to_owned);
        let tree_parent_id = parent_tab_id.clone().or_else(|| logical_parent_id.clone());
        let opened_by_root_visible = opened_by_root_id.as_deref() == Some(anchor_id);
        Self {
            anchor_id: anchor_id.to_owned(),
            parent_tab_id,
            logical_parent_id,
            opened_by_id,
            opened_by_root_id,
            tree_parent_id,
            parent_tab_owner: None,
            logical_parent: None,
            opened_by: None,
            opened_by_root_visible,
            contained_tabs: Vec::new(),
            sub_conversations: Vec::new(),
            siblings: Vec::new(),
            overflow: false,
        }
    }

    fn consider(&mut self, id: &str, meta: &Map<String, Value>) {
        if id == self.anchor_id {
            return;
        }
        if self.opened_by_root_id.as_deref() == Some(id) {
            self.opened_by_root_visible = true;
        }
        let mut matched_parent_or_opener = false;
        if self.parent_tab_id.as_deref() == Some(id) {
            self.parent_tab_owner = project_item(id, meta, RelationKind::ParentTabOwner);
            matched_parent_or_opener = true;
        }
        if self.logical_parent_id.as_deref() == Some(id) {
            self.logical_parent = project_item(id, meta, RelationKind::LogicalParent);
            matched_parent_or_opener = true;
        }
        if self.opened_by_id.as_deref() == Some(id) {
            self.opened_by = project_item(id, meta, RelationKind::OpenedBy);
            matched_parent_or_opener = true;
        }

        let candidate_tab_parent = non_empty_str(meta, "parentSessionId");
        if candidate_tab_parent == Some(self.anchor_id.as_str()) {
            if let Some(item) = project_item(id, meta, RelationKind::ContainedTab) {
                push_bounded(
                    &mut self.contained_tabs,
                    item,
                    MAX_RELATED_ITEMS,
                    &mut self.overflow,
                );
            }
            return;
        }
        if candidate_tab_parent.is_none()
            && resolve_logical_parent(meta) == Some(self.anchor_id.as_str())
        {
            if let Some(item) = project_item(id, meta, RelationKind::SubConversation) {
                push_bounded(
                    &mut self.sub_conversations,
                    item,
                    MAX_RELATED_ITEMS,
                    &mut self.overflow,
                );
            }
            return;
        }
        if !matched_parent_or_opener
            && self.tree_parent_id.is_some()
            && resolve_tree_parent(meta) == self.tree_parent_id.as_deref()
            && let Some(item) = project_item(id, meta, RelationKind::Sibling)
        {
            push_bounded(
                &mut self.siblings,
                item,
                MAX_RELATED_ITEMS,
                &mut self.overflow,
            );
        }
    }

    fn finish(self) -> RelatedResponse {
        let total = self.contained_tabs.len() + self.sub_conversations.len() + self.siblings.len();
        let truncated = self.overflow || total > MAX_RELATED_ITEMS;
        let items = self
            .contained_tabs
            .into_iter()
            .chain(self.sub_conversations)
            .chain(self.siblings)
            .take(MAX_RELATED_ITEMS)
            .collect();
        let opened_by_root_session_id = if self.opened_by.is_some() && self.opened_by_root_visible {
            self.opened_by_root_id
        } else {
            None
        };
        RelatedResponse {
            session_id: self.anchor_id,
            parent_tab_owner: self.parent_tab_owner,
            logical_parent: self.logical_parent,
            opened_by: self.opened_by,
            opened_by_root_session_id,
            items,
            truncated,
        }
    }
}

pub(super) async fn related(host: &Host, session_id: &SessionId) -> Result<Value, Error> {
    if !valid_session_id(&session_id.0) {
        return Err(Error::InvalidRequest);
    }
    let (_, mut anchor_meta) = host.session_header(session_id)?;
    let mut resolved = None;
    for _ in 0..2 {
        let mut seen_anchor = false;
        let mut changed_anchor = None;
        let mut collector = RelatedCollector::new(&session_id.0, &anchor_meta);
        host.meta
            .visit(|id, meta| {
                if !list::visible(id, meta, &host.owner.user.0, &host.owner.machine.0) {
                    return;
                }
                if id == session_id.0 {
                    seen_anchor = true;
                    if !same_relation_fields(&anchor_meta, meta) {
                        changed_anchor = Some(meta.clone());
                    }
                    return;
                }
                collector.consider(id, meta);
            })
            .map_err(super::port)?;
        if !seen_anchor {
            return Err(Error::Unauthorized);
        }
        if let Some(fresh) = changed_anchor {
            anchor_meta = fresh;
            continue;
        }
        resolved = Some(collector.finish());
        break;
    }
    let response = resolved.ok_or(Error::Stale)?;
    serde_json::to_value(response).map_err(|_| Error::InvalidRequest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn meta_obj(value: Value) -> Map<String, Value> {
        value.as_object().expect("object").clone()
    }

    fn base_session(title: &str, updated_at: u64) -> Map<String, Value> {
        meta_obj(json!({
            "machineId": "m-1",
            "userId": "local:me",
            "historyBackend": "roost",
            "title": title,
            "status": { "type": "idle" },
            "createdAt": 100,
            "lastMessageAt": updated_at
        }))
    }

    #[test]
    fn mark_unread_handles_quiet_null_lagging_and_malformed_watermarks_without_moving_last_message_at()
     {
        // Legacy session without unreadMessageAt: move lastReadAt behind lastMessageAt.
        let legacy = meta_obj(json!({ "lastMessageAt": 1000, "lastReadAt": 1000 }));
        assert_eq!(
            mark_unread_patch(&legacy, 2000).expect("legacy mark unread"),
            meta_obj(json!({ "lastReadAt": 999 }))
        );
        // Fractional lastMessageAt floors before subtracting 1 so unread stays true.
        let frac = meta_obj(json!({ "lastMessageAt": 1000.8, "lastReadAt": 1001 }));
        assert_eq!(
            mark_unread_patch(&frac, 2000).expect("fractional mark unread"),
            meta_obj(json!({ "lastReadAt": 999 }))
        );
        // Already unread (earlier or absent lastReadAt) without needing lift is an idempotent no-op.
        let already = meta_obj(json!({ "lastMessageAt": 1000, "lastReadAt": 500 }));
        assert!(mark_unread_patch(&already, 2000).expect("no-op").is_empty());
        let no_receipt = meta_obj(json!({ "lastMessageAt": 1000 }));
        assert!(
            mark_unread_patch(&no_receipt, 2000)
                .expect("no-op")
                .is_empty()
        );
        // Explicit unreadMessageAt >= effectiveLastMessageAt succeeds without touching unreadMessageAt.
        let explicit = meta_obj(json!({
            "lastMessageAt": 1000,
            "unreadMessageAt": 1500,
            "snoozedUntil": 1200,
            "lastReadAt": 1500
        }));
        assert_eq!(
            mark_unread_patch(&explicit, 2000).expect("explicit watermark"),
            meta_obj(json!({ "lastReadAt": 1199 }))
        );
        // Quiet, lagging, expired-snooze-ahead, and malformed watermarks lift `unreadMessageAt`
        // in the same patch without touching `lastMessageAt`.
        for (input, expected) in [
            (
                json!({ "lastMessageAt": 1000, "unreadMessageAt": null, "lastReadAt": 1000 }),
                json!({ "lastReadAt": 999, "unreadMessageAt": 1000 }),
            ),
            // Receipt already behind target: lift watermark without advancing lastReadAt forward.
            (
                json!({ "lastMessageAt": 1000, "unreadMessageAt": null, "lastReadAt": 500 }),
                json!({ "unreadMessageAt": 1000 }),
            ),
            (
                json!({ "lastMessageAt": 2000, "unreadMessageAt": 1000, "lastReadAt": 2000 }),
                json!({ "lastReadAt": 1999, "unreadMessageAt": 2000 }),
            ),
            (
                json!({ "lastMessageAt": 1000, "snoozedUntil": 1500, "lastReadAt": 1500 }),
                json!({ "lastReadAt": 1499, "unreadMessageAt": 1500 }),
            ),
            (
                json!({ "snoozedUntil": 1500, "lastReadAt": 1500 }),
                json!({ "lastReadAt": 1499, "unreadMessageAt": 1500 }),
            ),
            (
                json!({ "lastMessageAt": 1000, "unreadMessageAt": "bad", "lastReadAt": 1000 }),
                json!({ "lastReadAt": 999, "unreadMessageAt": 1000 }),
            ),
            (
                json!({ "lastMessageAt": 1000, "unreadMessageAt": -5, "lastReadAt": 1000 }),
                json!({ "lastReadAt": 999, "unreadMessageAt": 1000 }),
            ),
            // Unexpired snooze is ignored.
            (
                json!({ "lastMessageAt": 1000, "unreadMessageAt": null, "snoozedUntil": 3000, "lastReadAt": 1000 }),
                json!({ "lastReadAt": 999, "unreadMessageAt": 1000 }),
            ),
            // Minimum valid timestamp `1`.
            (
                json!({ "lastMessageAt": 1, "unreadMessageAt": null, "lastReadAt": 1 }),
                json!({ "lastReadAt": 0, "unreadMessageAt": 1 }),
            ),
        ] {
            let patch = mark_unread_patch(&meta_obj(input), 2000).expect("quiet mark unread");
            assert!(!patch.contains_key("lastMessageAt"));
            assert_eq!(patch, meta_obj(expected));
        }
        // Fractional quiet session lifts with ceil() so re-running is an idempotent no-op.
        let mut frac_quiet = meta_obj(
            json!({ "lastMessageAt": 1000.8, "unreadMessageAt": null, "lastReadAt": 1001 }),
        );
        let frac_patch = mark_unread_patch(&frac_quiet, 2000).expect("frac quiet");
        assert_eq!(
            frac_patch,
            meta_obj(json!({ "lastReadAt": 999, "unreadMessageAt": 1001 }))
        );
        frac_quiet.extend(frac_patch);
        assert!(
            mark_unread_patch(&frac_quiet, 2000)
                .expect("idempotent frac quiet")
                .is_empty()
        );
        // Missing, zero, negative, or out-of-range activity timestamp -> InvalidRequest.
        for missing in [
            json!({}),
            json!({ "lastMessageAt": 0 }),
            json!({ "lastMessageAt": -5 }),
            json!({ "lastMessageAt": (1u64 << 53) + 1 }),
        ] {
            assert_eq!(
                mark_unread_patch(&meta_obj(missing), 2000).unwrap_err(),
                Error::InvalidRequest
            );
        }
    }

    #[test]
    fn batch_validation_enforces_bounds_dedups_and_rejects_malformed_or_unsupported_ops() {
        let deduped = validate_and_dedup_batch(vec![
            SessionId("s1".into()),
            SessionId("s2".into()),
            SessionId("s1".into()),
        ])
        .expect("dedup ok");
        assert_eq!(
            deduped,
            vec![SessionId("s1".into()), SessionId("s2".into())]
        );
        assert_eq!(
            validate_and_dedup_batch(vec![]).unwrap_err(),
            Error::InvalidRequest
        );
        let too_many: Vec<SessionId> = (0..=MAX_BATCH_ITEMS)
            .map(|i| SessionId(format!("s{i}")))
            .collect();
        assert_eq!(
            validate_and_dedup_batch(too_many).unwrap_err(),
            Error::InvalidRequest
        );
        for bad in ["", " s1", "s1 ", "s\x001", &"x".repeat(MAX_ID_BYTES + 1)] {
            assert_eq!(
                validate_and_dedup_batch(vec![SessionId(bad.into())]).unwrap_err(),
                Error::InvalidRequest
            );
        }
        assert!(serde_json::from_value::<BatchOp>(json!({ "kind": "markUnread" })).is_ok());
        assert!(
            serde_json::from_value::<BatchOp>(json!({ "kind": "archive", "archived": true }))
                .is_ok()
        );
        assert!(
            serde_json::from_value::<BatchOp>(json!({ "kind": "pin", "pinned": false })).is_ok()
        );
        assert!(
            serde_json::from_value::<BatchOp>(json!({ "kind": "rename", "title": "x" })).is_err()
        );
        assert!(
            serde_json::from_value::<BatchOp>(json!({ "kind": "tag", "tags": ["a"] })).is_err()
        );
        assert!(
            serde_json::from_value::<BatchOp>(json!({ "kind": "markRead", "extra": 1 })).is_err()
        );
        assert!(
            serde_json::from_value::<BatchOp>(json!({ "kind": "markUnread", "extra": 1 })).is_err()
        );
    }

    #[test]
    fn related_collector_honors_precedence_detach_root_visibility_cycles_and_bounds() {
        let mut anchor = base_session("Anchor", 500);
        anchor.insert("parentConversationId".into(), json!("logical-parent"));
        anchor.insert("openedBySessionId".into(), json!("opener-tab"));
        anchor.insert("openedByRootSessionId".into(), json!("opener-root"));
        let mut c = RelatedCollector::new("a", &anchor);

        // Opener visible, root not yet seen -> openedByRootSessionId must stay None.
        let opener = base_session("Opener Tab", 400);
        c.consider("opener-tab", &opener);
        // Contained tab of anchor.
        let mut tab = base_session("Tab", 600);
        tab.insert("parentSessionId".into(), json!("a"));
        tab.insert("childSessionPlacement".into(), json!("side-panel"));
        c.consider("tab-1", &tab);
        // Sub-conversation via fallback openedBySessionId.
        let mut sub_fallback = base_session("Sub Fallback", 300);
        sub_fallback.insert("openedBySessionId".into(), json!("a"));
        c.consider("sub-1", &sub_fallback);
        // Explicitly detached session still carrying openedBySessionId=a must NOT appear as sub.
        let mut detached = base_session("Detached", 350);
        detached.insert("openedBySessionId".into(), json!("a"));
        detached.insert("parentConversationId".into(), Value::Null);
        c.consider("detached", &detached);
        // Row contained by another root takes containment precedence over parentConversationId=a.
        let mut foreign_tab = base_session("Foreign Tab", 700);
        foreign_tab.insert("parentSessionId".into(), json!("other-root"));
        foreign_tab.insert("parentConversationId".into(), json!("a"));
        c.consider("foreign-tab", &foreign_tab);
        // Logical parent and sibling.
        let logical_parent = base_session("Parent", 800);
        c.consider("logical-parent", &logical_parent);
        let mut sibling = base_session("Sibling", 450);
        sibling.insert("parentConversationId".into(), json!("logical-parent"));
        c.consider("sib-1", &sibling);
        // Self ignored even if passed in.
        c.consider("a", &anchor);

        let res = c.finish();
        assert_eq!(res.parent_tab_owner, None);
        assert_eq!(
            res.logical_parent.as_ref().map(|i| i.session_id.as_str()),
            Some("logical-parent")
        );
        assert_eq!(
            res.opened_by.as_ref().map(|i| i.session_id.as_str()),
            Some("opener-tab")
        );
        assert_eq!(res.opened_by_root_session_id, None);
        let ids: Vec<(&str, RelationKind)> = res
            .items
            .iter()
            .map(|i| (i.session_id.as_str(), i.relation))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("tab-1", RelationKind::ContainedTab),
                ("sub-1", RelationKind::SubConversation),
                ("sib-1", RelationKind::Sibling),
            ]
        );
        assert_eq!(
            res.items[0].child_session_placement.as_deref(),
            Some("side-panel")
        );
        assert!(!res.truncated);

        // When both opener and opener root are visible, openedByRootSessionId is returned.
        let mut c2 = RelatedCollector::new("a", &anchor);
        c2.consider("opener-tab", &opener);
        c2.consider("opener-root", &base_session("Root", 900));
        assert_eq!(
            c2.finish().opened_by_root_session_id.as_deref(),
            Some("opener-root")
        );

        // Bounds: > MAX_RELATED_ITEMS truncates while keeping newest entries.
        let mut c3 = RelatedCollector::new("a", &base_session("Anchor", 1));
        for i in 0..(MAX_RELATED_ITEMS + 5) {
            let mut child = base_session(&format!("C{i}"), i as u64 + 10);
            child.insert("parentConversationId".into(), json!("a"));
            c3.consider(&format!("c-{i:03}"), &child);
        }
        let capped = c3.finish();
        assert!(capped.truncated);
        assert_eq!(capped.items.len(), MAX_RELATED_ITEMS);
        assert_eq!(capped.items[0].session_id, "c-068");
        assert_eq!(capped.items[MAX_RELATED_ITEMS - 1].session_id, "c-005");
    }

    #[test]
    fn seen_tail_verification_and_read_patch_guard_races_without_clearing_failures() {
        use lody_client::desktop_workspace::NextPrimary;

        let entry_val = json!({
            "role": "assistant",
            "id": "m-tail",
            "userTurnId": "u-1",
            "timestamp": "2026-01-01T00:00:00.000Z",
            "items": [{ "type": "text", "text": "hello" }]
        });
        let projected = message::project(&entry_val);
        assert_eq!(projected.len(), 1);
        let seen = SeenTail {
            revision: 7,
            id: projected[0].id.0.clone(),
            version: projected[0].version.0,
        };
        let make_page = |revision: u64, partial: bool, entry: Option<Value>| NextRoostPage {
            entries: vec![NextPrimary {
                key: "k-1".into(),
                entry,
            }],
            scanned: 1,
            more: false,
            continuation: None,
            partial,
            revision,
        };

        // Exact match succeeds and returns parsed RFC3339 timestamp in ms.
        let expected_ts = DateTime::parse_from_rfc3339("2026-01-01T00:00:00.000Z")
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(
            verify_seen_tail(&seen, &make_page(7, false, Some(entry_val.clone()))),
            Ok(Some(expected_ts))
        );
        // Partial page, revision mismatch, u32 overflow, missing entry, wrong id/version all reject.
        assert_eq!(
            verify_seen_tail(&seen, &make_page(7, true, Some(entry_val.clone()))),
            Err(Error::Stale)
        );
        assert_eq!(
            verify_seen_tail(&seen, &make_page(8, false, Some(entry_val.clone()))),
            Err(Error::Stale)
        );
        assert_eq!(
            verify_seen_tail(
                &seen,
                &make_page(u64::from(u32::MAX) + 1, false, Some(entry_val.clone()))
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            verify_seen_tail(&seen, &make_page(7, false, None)),
            Err(Error::Stale)
        );
        assert_eq!(
            verify_seen_tail(
                &SeenTail {
                    version: seen.version.wrapping_add(1),
                    ..seen.clone()
                },
                &make_page(7, false, Some(entry_val.clone()))
            ),
            Err(Error::Stale)
        );
        // Truncated message rejects.
        let huge = json!({
            "role": "assistant",
            "id": "m-huge",
            "userTurnId": "u-huge",
            "items": [{ "type": "text", "text": "x".repeat(40_000) }]
        });
        let huge_msg = message::project(&huge);
        assert!(matches!(
            huge_msg[0].detail,
            Some(RowDetail::Message {
                truncated: true,
                ..
            })
        ));
        assert_eq!(
            verify_seen_tail(
                &SeenTail {
                    revision: 7,
                    id: huge_msg[0].id.0.clone(),
                    version: huge_msg[0].version.0,
                },
                &make_page(7, false, Some(huge))
            ),
            Err(Error::Stale)
        );

        // Non-idle or archived rejects.
        for bad_meta in [
            json!({ "status": { "type": "running" }, "unreadMessageAt": 200 }),
            json!({ "processingUserMsgId": "u-run", "unreadMessageAt": 200 }),
            json!({ "isArchived": true, "unreadMessageAt": 200 }),
        ] {
            assert_eq!(
                seen_tail_read_patch(&meta_obj(bad_meta), Some(200)),
                Err(Error::Stale)
            );
        }

        // Valid explicit unreadMessageAt writes lastReadAt only when bounded by a trusted
        // tail timestamp (and with no newer lastMessageAt watermark), and NEVER clears
        // lastSeenFailedUserMsgId. Missing tail timestamp or newer watermark rejects as Stale.
        let unread_with_fail = meta_obj(json!({
            "lastReadAt": 100,
            "unreadMessageAt": 200,
            "lastFailedUserMsgId": "err-1",
            "lastHandledUserMsgId": "err-1"
        }));
        assert_eq!(
            seen_tail_read_patch(&unread_with_fail, Some(200)).expect("bounded explicit unread"),
            meta_obj(json!({ "lastReadAt": 200 }))
        );
        assert_eq!(
            seen_tail_read_patch(&unread_with_fail, Some(250)).expect("unread behind tail"),
            meta_obj(json!({ "lastReadAt": 200 }))
        );
        assert_eq!(
            seen_tail_read_patch(&unread_with_fail, None),
            Err(Error::Stale)
        );
        assert_eq!(
            seen_tail_read_patch(&unread_with_fail, Some(199)),
            Err(Error::Stale)
        );
        let concurrent_last_msg = meta_obj(json!({
            "lastReadAt": 100,
            "unreadMessageAt": 200,
            "lastMessageAt": 200.5
        }));
        assert_eq!(
            seen_tail_read_patch(&concurrent_last_msg, Some(200)),
            Err(Error::Stale)
        );
        assert_eq!(
            seen_tail_read_patch(&concurrent_last_msg, Some(201))
                .expect("tail covers lastMessageAt"),
            meta_obj(json!({ "lastReadAt": 200 }))
        );

        // Legacy session without unreadMessageAt falls back to lastMessageAt only when
        // bounded by the verified Roost tail message timestamp.
        let legacy = meta_obj(json!({ "lastReadAt": 100, "lastMessageAt": 180 }));
        assert_eq!(
            seen_tail_read_patch(&legacy, Some(180)).expect("legacy exact"),
            meta_obj(json!({ "lastReadAt": 180 }))
        );
        assert_eq!(
            seen_tail_read_patch(&legacy, Some(200)).expect("legacy behind tail"),
            meta_obj(json!({ "lastReadAt": 180 }))
        );
        // Newer Meta lastMessageAt ahead of older Roost tail or missing/invalid tail ts rejects.
        assert_eq!(seen_tail_read_patch(&legacy, Some(179)), Err(Error::Stale));
        assert_eq!(seen_tail_read_patch(&legacy, None), Err(Error::Stale));

        // Explicit null, malformed, missing, or non-integer timestamps do NOT write (no clock fallback).
        for unclear in [
            json!({ "lastReadAt": 100, "unreadMessageAt": null, "lastMessageAt": 200 }),
            json!({ "lastReadAt": 100, "unreadMessageAt": "bad", "lastMessageAt": 200 }),
            json!({ "lastReadAt": 100, "unreadMessageAt": 200.5 }),
            json!({ "lastReadAt": 100, "unreadMessageAt": 0 }),
            json!({ "lastReadAt": 100 }),
            json!({ "lastReadAt": "bad", "unreadMessageAt": 200 }),
            json!({ "lastReadAt": 200, "unreadMessageAt": 200 }),
        ] {
            assert!(
                seen_tail_read_patch(&meta_obj(unclear), Some(200))
                    .expect("no-op")
                    .is_empty()
            );
        }

        // Manual compatibility keeps unconditional behavior.
        let manual = meta_obj(json!({
            "lastReadAt": 90,
            "unreadMessageAt": null,
            "lastMessageAt": 80,
            "snoozedUntil": 120,
            "lastFailedUserMsgId": "err-1",
            "lastHandledUserMsgId": "err-1"
        }));
        assert_eq!(
            manual_mark_read_patch(&manual, 130).expect("manual"),
            meta_obj(json!({ "lastReadAt": 120, "lastSeenFailedUserMsgId": "err-1" }))
        );
    }

    #[test]
    fn seen_tail_rejects_ambiguous_pages_non_idle_statuses_and_compact_user_anchor() {
        use lody_client::desktop_workspace::NextPrimary;

        // Compact legacy turn projects [user, assistant]; only the newest (assistant) tail matches.
        let compact = json!({
            "id": "compact-1",
            "userPrompt": "question",
            "assistantBlocks": [{ "kind": "text", "text": "answer" }]
        });
        let projected = message::project(&compact);
        assert_eq!(projected.len(), 2);
        let user_seen = SeenTail {
            revision: 9,
            id: projected[0].id.0.clone(),
            version: projected[0].version.0,
        };
        let assistant_seen = SeenTail {
            revision: 9,
            id: projected[1].id.0.clone(),
            version: projected[1].version.0,
        };
        let single_page = NextRoostPage {
            entries: vec![NextPrimary {
                key: "k-1".into(),
                entry: Some(compact.clone()),
            }],
            scanned: 1,
            more: false,
            continuation: None,
            partial: false,
            revision: 9,
        };
        assert_eq!(
            verify_seen_tail(&user_seen, &single_page),
            Err(Error::Stale)
        );
        assert_eq!(verify_seen_tail(&assistant_seen, &single_page), Ok(None));

        // Wrong ID with matching version, empty page, and multi-entry page must all reject.
        assert_eq!(
            verify_seen_tail(
                &SeenTail {
                    id: "other-id".into(),
                    ..assistant_seen.clone()
                },
                &single_page
            ),
            Err(Error::Stale)
        );
        let empty_page = NextRoostPage {
            entries: Vec::new(),
            ..single_page.clone()
        };
        assert_eq!(
            verify_seen_tail(&assistant_seen, &empty_page),
            Err(Error::Stale)
        );
        let multi_page = NextRoostPage {
            entries: vec![
                NextPrimary {
                    key: "k-2".into(),
                    entry: Some(compact.clone()),
                },
                NextPrimary {
                    key: "k-1".into(),
                    entry: Some(compact),
                },
            ],
            ..single_page
        };
        assert_eq!(
            verify_seen_tail(&assistant_seen, &multi_page),
            Err(Error::Stale)
        );

        // All non-idle / legacy-archived statuses reject auto-read.
        for status in [
            "waiting_permission",
            "requestPermission",
            "busy",
            "error",
            "failed",
            "archived",
        ] {
            let meta = meta_obj(json!({ "status": { "type": status }, "unreadMessageAt": 200 }));
            assert_eq!(seen_tail_read_patch(&meta, Some(200)), Err(Error::Stale));
        }

        // Auto-read ignores snoozedUntil (still bounded by tail_ts_ms) and never moves
        // lastReadAt backwards (no write intent stays a no-op even without tail_ts_ms).
        let snoozed = meta_obj(json!({
            "lastReadAt": 100,
            "unreadMessageAt": 200,
            "snoozedUntil": 300
        }));
        assert_eq!(
            seen_tail_read_patch(&snoozed, Some(200)).expect("ignores snooze"),
            meta_obj(json!({ "lastReadAt": 200 }))
        );
        assert_eq!(seen_tail_read_patch(&snoozed, None), Err(Error::Stale));
        let newer_read = meta_obj(json!({ "lastReadAt": 250, "unreadMessageAt": 200 }));
        assert!(
            seen_tail_read_patch(&newer_read, None)
                .expect("never backwards")
                .is_empty()
        );

        // SeenTail::is_valid bounds.
        assert!(assistant_seen.is_valid());
        for bad_id in [
            "".to_owned(),
            " m-1 ".to_owned(),
            "m\n1".to_owned(),
            "x".repeat(MAX_ID_BYTES + 1),
        ] {
            assert!(
                !SeenTail {
                    id: bad_id,
                    ..assistant_seen.clone()
                }
                .is_valid()
            );
        }
    }

    #[test]
    fn seen_tail_last_message_fallback_bounds_read_time_to_roost_tail_timestamp() {
        use lody_client::desktop_workspace::NextPrimary;

        let make_entry = |ts: Option<Value>| {
            let mut obj = json!({
                "role": "assistant",
                "id": "m-tail",
                "userTurnId": "u-1",
                "items": [{ "type": "text", "text": "hello" }]
            });
            if let Some(ts) = ts {
                obj.as_object_mut().unwrap().insert("timestamp".into(), ts);
            }
            obj
        };
        let verify_with = |ts: Option<Value>| {
            let entry = make_entry(ts);
            let msg = message::project(&entry).pop().unwrap();
            let seen = SeenTail {
                revision: 7,
                id: msg.id.0,
                version: msg.version.0,
            };
            let page = NextRoostPage {
                entries: vec![NextPrimary {
                    key: "k-1".into(),
                    entry: Some(entry),
                }],
                scanned: 1,
                more: false,
                continuation: None,
                partial: false,
                revision: 7,
            };
            verify_seen_tail(&seen, &page)
        };

        // Positive RFC3339 (with offset) and positive integer milliseconds succeed.
        let rfc_ms = DateTime::parse_from_rfc3339("2026-01-01T08:00:00.250+08:00")
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(
            verify_with(Some(json!("2026-01-01T08:00:00.250+08:00"))),
            Ok(Some(rfc_ms))
        );
        let tail_ms = verify_with(Some(json!(1_000))).expect("int ms").unwrap();
        assert_eq!(tail_ms, 1_000);

        // Old Roost tail + newer Meta lastMessageAt (Meta arrived first) must reject.
        let meta_ahead = meta_obj(json!({ "lastReadAt": 500, "lastMessageAt": tail_ms + 1 }));
        assert_eq!(
            seen_tail_read_patch(&meta_ahead, Some(tail_ms)),
            Err(Error::Stale)
        );
        // Normal auto-read when Meta lastMessageAt <= Roost tail timestamp succeeds.
        let meta_ok = meta_obj(json!({ "lastReadAt": 500, "lastMessageAt": tail_ms }));
        assert_eq!(
            seen_tail_read_patch(&meta_ok, Some(tail_ms)).expect("normal auto-read"),
            meta_obj(json!({ "lastReadAt": tail_ms }))
        );
        let meta_rfc_ok = meta_obj(json!({ "lastReadAt": rfc_ms - 10, "lastMessageAt": rfc_ms }));
        assert_eq!(
            seen_tail_read_patch(&meta_rfc_ok, Some(rfc_ms)).expect("rfc3339 auto-read"),
            meta_obj(json!({ "lastReadAt": rfc_ms }))
        );

        // Missing or invalid tail timestamps never produce a timestamp and never auto-read.
        for bad_ts in [
            None,
            Some(Value::Null),
            Some(json!(0)),
            Some(json!(-5)),
            Some(json!(1000.5)),
            Some(json!("not-rfc3339")),
            Some(json!("1000")),
            Some(json!("1970-01-01T00:00:00Z")),
            Some(json!(MAX_SAFE_INT_U64 + 1)),
        ] {
            assert_eq!(verify_with(bad_ts), Ok(None));
            assert_eq!(seen_tail_read_patch(&meta_ok, None), Err(Error::Stale));
        }
        let mut finished = make_entry(Some(json!(100)));
        finished["finished"] = json!(true);
        finished["endedAt"] = json!(200);
        let end = parse_tail_timestamp_ms(&finished);
        assert_eq!(end, Some(200));
        assert_eq!(
            seen_tail_read_patch(&meta_obj(json!({"lastMessageAt":200})), end),
            Ok(meta_obj(json!({"lastReadAt":200})))
        );
        assert_eq!(
            seen_tail_read_patch(&meta_obj(json!({"lastMessageAt":201})), end),
            Err(Error::Stale)
        );
        finished["finished"] = json!(false);
        assert_eq!(parse_tail_timestamp_ms(&finished), Some(100));
        finished["finished"] = json!(true);
        finished["role"] = json!("user");
        assert_eq!(parse_tail_timestamp_ms(&finished), Some(100));
    }
}
