//! iOS Live Activity summary builder and sync coordinator.
//!
//! Mirrors TS `packages/shared/src/live-activity-summary.ts`,
//! `apps/cli/src/lib/notifications/live-activity-sync-coordinator.ts`,
//! `apps/cli/src/lib/message-handler.ts` (`buildLiveActivitySummary` /
//! `resolveLiveActivitySessionStatuses`), and
//! `apps/cli/src/lib/e2ee/runtime-cloud-port.ts` (`syncLiveActivitySummary`).

use lody_ports::{
    BackendPort, ClockPort, DataPlaneSyncPort, EnginePort, LiveActivityConversationItem,
    LiveActivityConversationStatus, LiveActivityStatusCounts, LiveActivitySummaryRequest,
    LiveActivitySyncResult, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::oneshot;

pub(crate) const LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION: u32 = 5;
pub(crate) const DEFAULT_LIVE_ACTIVITY_BURST_WINDOW_MS: u64 = 1_000;
const MAX_LIVE_ACTIVITY_ITEMS: usize = 4;
const MAX_CONTENT_STATE_BYTES: usize = 3_200;
const HEARTBEAT_TTL_MS: i64 = 180_000;
const DEFAULT_TITLE: &str = "New Task";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveActivityLifecycle {
    Active,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveActivityBuiltSummary {
    pub(crate) activity_id: String,
    pub(crate) total_count: u32,
    pub(crate) status_counts: LiveActivityStatusCounts,
    pub(crate) items: Vec<LiveActivityConversationItem>,
    pub(crate) updated_at: i64,
}

pub(crate) fn build_live_activity_id(workspace_id: &str, user_id: &str) -> String {
    format!(
        "lody-conversations:v{LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION}:{workspace_id}:{user_id}"
    )
}

pub(crate) fn resolve_live_activity_lifecycle(
    total_count: u32,
    status_counts: LiveActivityStatusCounts,
    items: &[LiveActivityConversationItem],
) -> (LiveActivityLifecycle, bool) {
    let active_count = status_counts
        .running
        .saturating_add(status_counts.permission)
        .saturating_add(status_counts.question);
    let has_items = total_count > 0 && !items.is_empty();
    if active_count > 0 && has_items {
        (LiveActivityLifecycle::Active, false)
    } else {
        (
            LiveActivityLifecycle::Ended,
            has_items && status_counts.unread > 0,
        )
    }
}

/// Canonical semantic key covering only visually/interactively meaningful fields.
/// Ignores `updatedAt`, `updatedAtLabel`, `statusLabel`, and known-brand
/// `agentLogoText` so clock ticks and relative-time labels never trigger pushes.
pub(crate) fn build_live_activity_semantic_key(summary: &LiveActivityBuiltSummary) -> String {
    let (lifecycle, retain_unread) =
        resolve_live_activity_lifecycle(summary.total_count, summary.status_counts, &summary.items);
    if lifecycle == LiveActivityLifecycle::Ended && !retain_unread {
        return json!(["ended", "dismiss", 0, [0, 0, 0, 0], []]).to_string();
    }
    let lifecycle_str = match lifecycle {
        LiveActivityLifecycle::Active => "active",
        LiveActivityLifecycle::Ended => "ended",
    };
    let mode_str = if retain_unread { "retain" } else { "active" };
    let item_rows: Vec<Value> = summary
        .items
        .iter()
        .map(|item| {
            let logo_text = if item.agent_logo_kind == "agent" {
                item.agent_logo_text.as_str()
            } else {
                ""
            };
            json!([
                item.id,
                item.status.as_str(),
                item.title,
                item.agent_logo_kind,
                logo_text,
                item.permission_request_id.as_deref().unwrap_or(""),
                item.permission_command.as_deref().unwrap_or(""),
            ])
        })
        .collect();
    json!([
        lifecycle_str,
        mode_str,
        summary.total_count,
        [
            summary.status_counts.permission,
            summary.status_counts.question,
            summary.status_counts.running,
            summary.status_counts.unread,
        ],
        item_rows,
    ])
    .to_string()
}

pub(crate) fn format_live_activity_updated_at(value_ms: i64, now_ms: i64) -> String {
    if value_ms <= 0 {
        return String::new();
    }
    let elapsed_ms = (now_ms - value_ms).max(0);
    const MINUTE: i64 = 60_000;
    const HOUR: i64 = 60 * MINUTE;
    const DAY: i64 = 24 * HOUR;
    if elapsed_ms < MINUTE {
        "now".to_string()
    } else if elapsed_ms < HOUR {
        format!("{}m", (elapsed_ms / MINUTE).max(1))
    } else if elapsed_ms < DAY {
        format!("{}h", (elapsed_ms / HOUR).max(1))
    } else {
        format!("{}d", (elapsed_ms / DAY).max(1))
    }
}

fn status_priority(status: LiveActivityConversationStatus) -> u8 {
    match status {
        LiveActivityConversationStatus::Question => 0,
        LiveActivityConversationStatus::Permission => 1,
        LiveActivityConversationStatus::Running => 2,
        LiveActivityConversationStatus::Unread => 3,
    }
}

fn status_label(status: LiveActivityConversationStatus) -> &'static str {
    match status {
        LiveActivityConversationStatus::Permission => "Permission",
        LiveActivityConversationStatus::Question => "Question",
        LiveActivityConversationStatus::Running => "Running",
        LiveActivityConversationStatus::Unread => "Completed",
    }
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<i64> {
    let val = val?;
    if let Some(n) = val.as_i64() {
        return Some(n);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
    {
        return Some(f as i64);
    }
    let s = val.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(n) = s.parse::<i64>() {
        return Some(n);
    }
    if let Ok(f) = s.parse::<f64>()
        && f.is_finite()
    {
        return Some(f as i64);
    }
    None
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", prefix.trim_end())
}

fn resolve_agent_logo(meta: &Map<String, Value>) -> (String, String) {
    let cli_type = meta.get("cliType").and_then(Value::as_str).unwrap_or("");
    let agent_type = meta.get("agentType").and_then(Value::as_str).unwrap_or("");
    if cli_type == "builtin" && agent_type == "codex" {
        return ("codex".to_string(), "CX".to_string());
    }
    if cli_type == "builtin" && agent_type == "claude" {
        return ("claude".to_string(), "CC".to_string());
    }
    if cli_type == "registry" && agent_type == "claude-p" {
        return ("claude".to_string(), "IC".to_string());
    }
    let source = if !agent_type.trim().is_empty() {
        agent_type.trim()
    } else if !cli_type.trim().is_empty() {
        cli_type.trim()
    } else {
        "ACP"
    };
    let letters: String = source
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.chars().next())
        .take(2)
        .collect::<String>()
        .to_ascii_uppercase();
    let abbr = if letters.is_empty() {
        "ACP".to_string()
    } else {
        letters
    };
    ("agent".to_string(), truncate_chars(&abbr, 3))
}

fn is_session_active_with_heartbeat(meta: &Map<String, Value>, now_ms: i64) -> Option<&str> {
    let status_type = meta
        .get("status")
        .and_then(|s| s.get("type"))
        .and_then(Value::as_str)?;
    if !matches!(
        status_type,
        "running" | "requestPermission" | "initializing"
    ) {
        return None;
    }
    let last_running_seen = parse_timestamp_ms(meta.get("lastRunningSeen"))?;
    if now_ms.saturating_sub(last_running_seen) <= HEARTBEAT_TTL_MS {
        Some(status_type)
    } else {
        None
    }
}

/// Internal Tabs have their own receipts. An explicit null detaches a conversation
/// even when it still carries its immutable opener.
pub(crate) fn is_attached_conversation(meta: &Map<String, Value>) -> bool {
    use crate::text::non_empty_str;
    non_empty_str(meta.get("parentSessionId")).is_none()
        && !matches!(meta.get("parentConversationId"), Some(Value::Null))
        && (non_empty_str(meta.get("parentConversationId")).is_some()
            || non_empty_str(meta.get("openedBySessionId")).is_some())
}

fn status_view_unread(meta: &Map<String, Value>, now_ms: i64) -> bool {
    if is_attached_conversation(meta) {
        return false;
    }
    let message_ts = match meta.get("unreadMessageAt") {
        Some(Value::Null) => None,
        Some(v) => parse_timestamp_ms(Some(v)),
        None => parse_timestamp_ms(meta.get("lastMessageAt")),
    };
    let woken_ts = parse_timestamp_ms(meta.get("snoozedUntil")).filter(|&u| u <= now_ms);
    let effective = match (message_ts, woken_ts) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let Some(effective) = effective else {
        return false;
    };
    match parse_timestamp_ms(meta.get("lastReadAt")) {
        None => true,
        Some(read) => effective > read,
    }
}

fn resolve_updated_at(meta: &Map<String, Value>, now_ms: i64) -> i64 {
    let last_message_at = parse_timestamp_ms(meta.get("lastMessageAt")).unwrap_or(0);
    let expired_snooze_at = parse_timestamp_ms(meta.get("snoozedUntil"))
        .filter(|&u| u <= now_ms)
        .unwrap_or(0);
    let effective = last_message_at.max(expired_snooze_at);
    if effective > 0 {
        effective
    } else {
        parse_timestamp_ms(meta.get("createdAt")).unwrap_or(0)
    }
}

fn resolve_conversation_status(
    meta: &Map<String, Value>,
    has_pending_permission: bool,
    is_running_locally: bool,
    now_ms: i64,
) -> Option<LiveActivityConversationStatus> {
    if has_pending_permission {
        return Some(LiveActivityConversationStatus::Permission);
    }
    let meta_status_type = meta
        .get("status")
        .and_then(|s| s.get("type"))
        .and_then(Value::as_str);
    if meta_status_type != Some("idle") {
        if is_running_locally {
            return Some(LiveActivityConversationStatus::Running);
        }
        if let Some(active_type) = is_session_active_with_heartbeat(meta, now_ms) {
            return Some(if active_type == "requestPermission" {
                LiveActivityConversationStatus::Permission
            } else {
                LiveActivityConversationStatus::Running
            });
        }
    }
    if status_view_unread(meta, now_ms) {
        Some(LiveActivityConversationStatus::Unread)
    } else {
        None
    }
}

/// Builds a bounded Live Activity summary for `(workspace_id, user_id)` matching
/// TS `buildLiveActivitySummary` + `buildLiveActivityConversationItems`.
///
/// In encrypted workspaces (`encrypted == true`), conversation titles are replaced
/// with `DEFAULT_TITLE` ("New Task") and permission request IDs / commands are
/// omitted so no plaintext session titles or prompts cross the cloud boundary.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_live_activity_summary(
    workspace_id: &WorkspaceId,
    user_id: &str,
    sessions: &[(String, Map<String, Value>)],
    running_sessions: &BTreeSet<String>,
    permission_sessions: &BTreeSet<String>,
    previous_items: &[LiveActivityConversationItem],
    now_ms: i64,
    encrypted: bool,
) -> LiveActivityBuiltSummary {
    let mut previous_active_rank: BTreeMap<(LiveActivityConversationStatus, String), usize> =
        BTreeMap::new();
    for (idx, item) in previous_items.iter().enumerate() {
        if item.status == LiveActivityConversationStatus::Unread {
            continue;
        }
        previous_active_rank
            .entry((item.status, item.id.clone()))
            .or_insert(idx);
    }

    let mut status_counts = LiveActivityStatusCounts::default();
    let mut total_count: u32 = 0;
    let mut items: Vec<LiveActivityConversationItem> = Vec::new();

    for (session_id, meta) in sessions {
        if meta.get("isArchived").and_then(Value::as_bool) == Some(true)
            || meta.get("deleted").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        if meta.get("userId").and_then(Value::as_str) != Some(user_id) {
            continue;
        }
        let Some(status) = resolve_conversation_status(
            meta,
            permission_sessions.contains(session_id),
            running_sessions.contains(session_id),
            now_ms,
        ) else {
            continue;
        };
        total_count = total_count.saturating_add(1);
        match status {
            LiveActivityConversationStatus::Permission => {
                status_counts.permission = status_counts.permission.saturating_add(1);
            }
            LiveActivityConversationStatus::Question => {
                status_counts.question = status_counts.question.saturating_add(1);
            }
            LiveActivityConversationStatus::Running => {
                status_counts.running = status_counts.running.saturating_add(1);
            }
            LiveActivityConversationStatus::Unread => {
                status_counts.unread = status_counts.unread.saturating_add(1);
            }
        }
        let updated_at = resolve_updated_at(meta, now_ms);
        let (agent_logo_kind, agent_logo_text) = resolve_agent_logo(meta);
        let title = if encrypted {
            DEFAULT_TITLE.to_string()
        } else {
            let raw_title = meta
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_TITLE);
            truncate_chars(raw_title, 96)
        };
        items.push(LiveActivityConversationItem {
            id: session_id.clone(),
            status,
            status_label: status_label(status).to_string(),
            permission_request_id: None,
            permission_command: None,
            agent_logo_kind,
            agent_logo_text,
            title,
            updated_at,
            updated_at_label: format_live_activity_updated_at(updated_at, now_ms),
        });
    }

    items.sort_by(|a, b| {
        let p = status_priority(a.status).cmp(&status_priority(b.status));
        if p != std::cmp::Ordering::Equal {
            return p;
        }
        if a.status != LiveActivityConversationStatus::Unread && !previous_active_rank.is_empty() {
            let ra = previous_active_rank.get(&(a.status, a.id.clone()));
            let rb = previous_active_rank.get(&(b.status, b.id.clone()));
            match (ra, rb) {
                (Some(ia), Some(ib)) => return ia.cmp(ib),
                (Some(_), None) => return std::cmp::Ordering::Less,
                (None, Some(_)) => return std::cmp::Ordering::Greater,
                (None, None) => {}
            }
        }
        let ts = b.updated_at.cmp(&a.updated_at);
        if ts != std::cmp::Ordering::Equal {
            return ts;
        }
        a.id.cmp(&b.id)
    });

    items.truncate(MAX_LIVE_ACTIVITY_ITEMS);
    while !items.is_empty() {
        let payload = json!({
            "totalCount": total_count,
            "statusCounts": status_counts,
            "items": items,
            "updatedAt": now_ms,
        });
        if payload.to_string().len() <= MAX_CONTENT_STATE_BYTES {
            break;
        }
        items.pop();
    }

    LiveActivityBuiltSummary {
        activity_id: build_live_activity_id(&workspace_id.0, user_id),
        total_count,
        status_counts,
        items,
        updated_at: now_ms,
    }
}

#[derive(Default)]
struct UserSyncState {
    last_sent_semantic_key: Option<String>,
    last_sent_lifecycle: Option<LiveActivityLifecycle>,
    last_sent_attention_count: u32,
    last_sent_at_ms: Option<i64>,
    last_items: Vec<LiveActivityConversationItem>,
    in_flight: bool,
    dirty_while_in_flight: bool,
    urgent_while_in_flight: bool,
    pending_timer_scheduled: bool,
    pending_waiters: Vec<oneshot::Sender<LiveActivitySyncResult>>,
}

/// Coordinates debounced, semantically deduplicated Live Activity summary pushes
/// per `(workspace_id, user_id)`, mirroring TS `LiveActivitySyncCoordinator`.
type PendingPermissionByTurn = BTreeMap<String, Option<String>>;
type SessionPermissions = BTreeMap<String, PendingPermissionByTurn>;

pub(crate) struct LiveActivitySyncCoordinator {
    engine: Arc<dyn EnginePort>,
    clock: Arc<dyn ClockPort>,
    backend: Option<Arc<dyn BackendPort>>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    burst_window_ms: u64,
    disposed: AtomicBool,
    running_sessions: Mutex<BTreeMap<String, BTreeSet<String>>>,
    /// Maps `workspace_id -> session_id -> active permission request key -> optional turn_id`.
    /// Tracking individual requests prevents resolving one approval from clearing
    /// another still-pending approval in the same session, and remembering `turn_id`
    /// prevents a late turn outcome from clearing a newer turn's approval.
    permission_sessions: Mutex<BTreeMap<String, SessionPermissions>>,
    states: Mutex<BTreeMap<(String, String), UserSyncState>>,
}

impl LiveActivitySyncCoordinator {
    pub(crate) fn new(
        engine: Arc<dyn EnginePort>,
        clock: Arc<dyn ClockPort>,
        backend: Option<Arc<dyn BackendPort>>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
    ) -> Self {
        Self::with_burst_window(
            engine,
            clock,
            backend,
            data_plane,
            DEFAULT_LIVE_ACTIVITY_BURST_WINDOW_MS,
        )
    }

    pub(crate) fn with_burst_window(
        engine: Arc<dyn EnginePort>,
        clock: Arc<dyn ClockPort>,
        backend: Option<Arc<dyn BackendPort>>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
        burst_window_ms: u64,
    ) -> Self {
        Self {
            engine,
            clock,
            backend,
            data_plane,
            burst_window_ms,
            disposed: AtomicBool::new(false),
            running_sessions: Mutex::new(BTreeMap::new()),
            permission_sessions: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn mark_session_running(&self, workspace_id: &WorkspaceId, session_id: &str) {
        self.running_sessions
            .lock()
            .entry(workspace_id.0.clone())
            .or_default()
            .insert(session_id.to_string());
    }

    #[cfg(test)]
    pub(crate) fn mark_session_idle(&self, workspace_id: &WorkspaceId, session_id: &str) {
        {
            let mut running = self.running_sessions.lock();
            if let Some(set) = running.get_mut(&workspace_id.0) {
                set.remove(session_id);
                if set.is_empty() {
                    running.remove(&workspace_id.0);
                }
            }
        }
        let mut perms = self.permission_sessions.lock();
        if let Some(sessions) = perms.get_mut(&workspace_id.0) {
            sessions.remove(session_id);
            if sessions.is_empty() {
                perms.remove(&workspace_id.0);
            }
        }
    }

    pub(crate) fn mark_turn_idle(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) {
        let mut has_other_turn_perm = false;
        {
            let mut perms = self.permission_sessions.lock();
            if let Some(sessions) = perms.get_mut(&workspace_id.0) {
                if let Some(reqs) = sessions.get_mut(session_id) {
                    reqs.retain(|_, req_turn| req_turn.as_deref() != Some(turn_id));
                    has_other_turn_perm = !reqs.is_empty();
                    if reqs.is_empty() {
                        sessions.remove(session_id);
                    }
                }
                if sessions.is_empty() {
                    perms.remove(&workspace_id.0);
                }
            }
        }
        if !has_other_turn_perm {
            let mut running = self.running_sessions.lock();
            if let Some(set) = running.get_mut(&workspace_id.0) {
                set.remove(session_id);
                if set.is_empty() {
                    running.remove(&workspace_id.0);
                }
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn mark_permission_request_pending(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request_key: &str,
    ) {
        self.permission_sessions
            .lock()
            .entry(workspace_id.0.clone())
            .or_default()
            .entry(session_id.to_string())
            .or_default()
            .insert(request_key.to_string(), None);
    }

    pub(crate) fn mark_permission_request_pending_for_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        request_key: &str,
    ) {
        self.permission_sessions
            .lock()
            .entry(workspace_id.0.clone())
            .or_default()
            .entry(session_id.to_string())
            .or_default()
            .insert(request_key.to_string(), Some(turn_id.to_string()));
    }

    pub(crate) fn mark_permission_request_resolved(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request_key: &str,
    ) {
        let mut perms = self.permission_sessions.lock();
        if let Some(sessions) = perms.get_mut(&workspace_id.0) {
            if let Some(reqs) = sessions.get_mut(session_id) {
                reqs.remove(request_key);
                if reqs.is_empty() {
                    sessions.remove(session_id);
                }
            }
            if sessions.is_empty() {
                perms.remove(&workspace_id.0);
            }
        }
    }

    pub(crate) fn dispose(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        let mut states = self.states.lock();
        for state in states.values_mut() {
            for waiter in state.pending_waiters.drain(..) {
                drop(waiter.send(LiveActivitySyncResult::not_sent("disposed")));
            }
        }
        states.clear();
    }

    pub(crate) fn spawn_sync(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        user_id: String,
        urgent: bool,
    ) {
        if self.disposed.load(Ordering::SeqCst)
            || user_id.trim().is_empty()
            || self
                .backend
                .as_ref()
                .and_then(|b| b.notifications())
                .is_none()
        {
            return;
        }
        let this = Arc::clone(self);
        lody_task_scope::spawn_named("runtime.live_activity_sync", async move {
            drop(this.sync(&workspace_id, &user_id, urgent).await);
        });
    }

    pub(crate) fn sync<'a>(
        self: &'a Arc<Self>,
        workspace_id: &'a WorkspaceId,
        user_id: &'a str,
        urgent: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = LiveActivitySyncResult> + Send + 'a>>
    {
        Box::pin(async move {
            if self.disposed.load(Ordering::SeqCst) {
                return LiveActivitySyncResult::not_sent("disposed");
            }
            if self
                .backend
                .as_ref()
                .and_then(|b| b.notifications())
                .is_none()
            {
                return LiveActivitySyncResult::not_sent("notifications_disabled");
            }

            let key = (workspace_id.0.clone(), user_id.to_string());
            let now_ms = self.clock.now_epoch_ms().0 as i64;

            enum Decision {
                Wait(oneshot::Receiver<LiveActivitySyncResult>),
                ExecuteNow(Vec<LiveActivityConversationItem>),
                PeekCooldown {
                    previous_items: Vec<LiveActivityConversationItem>,
                    last_semantic_key: Option<String>,
                    last_lifecycle: Option<LiveActivityLifecycle>,
                    last_attention_count: u32,
                },
            }

            let decision = {
                let mut states = self.states.lock();
                let state = states.entry(key.clone()).or_default();
                if state.in_flight {
                    state.dirty_while_in_flight = true;
                    state.urgent_while_in_flight = state.urgent_while_in_flight || urgent;
                    let (tx, rx) = oneshot::channel();
                    state.pending_waiters.push(tx);
                    Decision::Wait(rx)
                } else {
                    let elapsed_ms = state
                        .last_sent_at_ms
                        .map(|t| (now_ms - t).max(0) as u64)
                        .unwrap_or(u64::MAX);
                    if urgent || self.burst_window_ms == 0 || elapsed_ms >= self.burst_window_ms {
                        state.in_flight = true;
                        state.pending_timer_scheduled = false;
                        Decision::ExecuteNow(state.last_items.clone())
                    } else {
                        Decision::PeekCooldown {
                            previous_items: state.last_items.clone(),
                            last_semantic_key: state.last_sent_semantic_key.clone(),
                            last_lifecycle: state.last_sent_lifecycle,
                            last_attention_count: state.last_sent_attention_count,
                        }
                    }
                }
            };

            match decision {
                Decision::Wait(rx) => rx
                    .await
                    .unwrap_or_else(|_| LiveActivitySyncResult::not_sent("disposed")),
                Decision::ExecuteNow(prev_items) => {
                    self.execute_sync(workspace_id, user_id, prev_items, None)
                        .await
                }
                Decision::PeekCooldown {
                    previous_items,
                    last_semantic_key,
                    last_lifecycle,
                    last_attention_count,
                } => {
                    let Some((encrypted, preview)) = self
                        .build_summary_for_user_blocking(workspace_id, user_id, previous_items)
                        .await
                    else {
                        return LiveActivitySyncResult::not_sent("unknown_security_mode");
                    };
                    let semantic_key = build_live_activity_semantic_key(&preview);
                    if last_semantic_key.as_deref() == Some(semantic_key.as_str()) {
                        return LiveActivitySyncResult::not_sent("unchanged");
                    }
                    let (lifecycle, _) = resolve_live_activity_lifecycle(
                        preview.total_count,
                        preview.status_counts,
                        &preview.items,
                    );
                    let attention_count = preview
                        .status_counts
                        .permission
                        .saturating_add(preview.status_counts.question);
                    let escalate = last_lifecycle != Some(lifecycle)
                        || attention_count != last_attention_count;

                    let rx_opt = {
                        let mut states = self.states.lock();
                        let state = states.entry(key.clone()).or_default();
                        if state.in_flight {
                            state.dirty_while_in_flight = true;
                            let (tx, rx) = oneshot::channel();
                            state.pending_waiters.push(tx);
                            Some((rx, false, 0u64))
                        } else if escalate {
                            state.in_flight = true;
                            state.pending_timer_scheduled = false;
                            None
                        } else {
                            let (tx, rx) = oneshot::channel();
                            state.pending_waiters.push(tx);
                            let should_spawn = !state.pending_timer_scheduled;
                            state.pending_timer_scheduled = true;
                            let remaining = state
                                .last_sent_at_ms
                                .map(|t| {
                                    let elapsed =
                                        ((self.clock.now_epoch_ms().0 as i64) - t).max(0) as u64;
                                    self.burst_window_ms.saturating_sub(elapsed)
                                })
                                .unwrap_or(0);
                            Some((rx, should_spawn, remaining))
                        }
                    };

                    match rx_opt {
                        None => {
                            self.execute_sync(
                                workspace_id,
                                user_id,
                                Vec::new(),
                                Some((encrypted, preview)),
                            )
                            .await
                        }
                        Some((rx, should_spawn, remaining_ms)) => {
                            if should_spawn {
                                let this = Arc::clone(self);
                                let ws = workspace_id.clone();
                                let uid = user_id.to_string();
                                lody_task_scope::spawn_named(
                                    "runtime.live_activity_delayed_sync",
                                    async move {
                                        if remaining_ms > 0 {
                                            tokio::time::sleep(std::time::Duration::from_millis(
                                                remaining_ms,
                                            ))
                                            .await;
                                        }
                                        this.run_scheduled_flush(&ws, &uid).await;
                                    },
                                );
                            }
                            rx.await
                                .unwrap_or_else(|_| LiveActivitySyncResult::not_sent("disposed"))
                        }
                    }
                }
            }
        })
    }

    async fn run_scheduled_flush(self: &Arc<Self>, workspace_id: &WorkspaceId, user_id: &str) {
        if self.disposed.load(Ordering::SeqCst) {
            return;
        }
        let key = (workspace_id.0.clone(), user_id.to_string());
        let prev_items = {
            let mut states = self.states.lock();
            let Some(state) = states.get_mut(&key) else {
                return;
            };
            if !state.pending_timer_scheduled || state.in_flight {
                return;
            }
            state.pending_timer_scheduled = false;
            state.in_flight = true;
            state.last_items.clone()
        };
        drop(
            self.execute_sync(workspace_id, user_id, prev_items, None)
                .await,
        );
    }

    /// Reads the workspace security mode once and builds the summary inside
    /// `spawn_blocking`. Fails closed (`None`) when the security mode is `Unknown`
    /// or unreadable so encrypted titles can never leak as plaintext.
    async fn build_summary_for_user_blocking(
        &self,
        workspace_id: &WorkspaceId,
        user_id: &str,
        previous_items: Vec<LiveActivityConversationItem>,
    ) -> Option<(bool, LiveActivityBuiltSummary)> {
        let engine = Arc::clone(&self.engine);
        let data_plane = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let uid = user_id.to_string();
        let running = self
            .running_sessions
            .lock()
            .get(&workspace_id.0)
            .cloned()
            .unwrap_or_default();
        let perms: BTreeSet<String> = self
            .permission_sessions
            .lock()
            .get(&workspace_id.0)
            .map(|sessions| {
                sessions
                    .iter()
                    .filter(|(_, reqs)| !reqs.is_empty())
                    .map(|(sid, _)| sid.clone())
                    .collect()
            })
            .unwrap_or_default();
        let now_ms = self.clock.now_epoch_ms().0 as i64;
        tokio::task::spawn_blocking(move || {
            let encrypted = match engine.read_workspace_security_mode(&ws) {
                Ok(WorkspaceSecurityMode::Plaintext) => false,
                Ok(WorkspaceSecurityMode::Encrypted { .. }) => true,
                Ok(WorkspaceSecurityMode::Unknown) | Err(_) => return None,
            };
            let sessions = data_plane
                .list_workspace_session_meta_fields(&ws)
                .unwrap_or_default();
            let summary = build_live_activity_summary(
                &ws,
                &uid,
                &sessions,
                &running,
                &perms,
                &previous_items,
                now_ms,
                encrypted,
            );
            Some((encrypted, summary))
        })
        .await
        .ok()
        .flatten()
    }

    async fn execute_sync(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        user_id: &str,
        previous_items: Vec<LiveActivityConversationItem>,
        prebuilt: Option<(bool, LiveActivityBuiltSummary)>,
    ) -> LiveActivitySyncResult {
        let key = (workspace_id.0.clone(), user_id.to_string());
        let result = self
            .execute_sync_once(workspace_id, user_id, previous_items, prebuilt)
            .await;

        let (waiters, follow_up) = {
            let mut states = self.states.lock();
            if let Some(state) = states.get_mut(&key) {
                state.in_flight = false;
                let waiters = std::mem::take(&mut state.pending_waiters);
                let follow_up =
                    if !self.disposed.load(Ordering::SeqCst) && state.dirty_while_in_flight {
                        let urgent = state.urgent_while_in_flight;
                        state.dirty_while_in_flight = false;
                        state.urgent_while_in_flight = false;
                        Some(urgent)
                    } else {
                        None
                    };
                (waiters, follow_up)
            } else {
                (Vec::new(), None)
            }
        };

        for waiter in waiters {
            drop(waiter.send(result.clone()));
        }

        if let Some(follow_up_urgent) = follow_up {
            let this = Arc::clone(self);
            let ws = workspace_id.clone();
            let uid = user_id.to_string();
            lody_task_scope::spawn_named("runtime.live_activity_followup_sync", async move {
                drop(this.sync(&ws, &uid, follow_up_urgent).await);
            });
        }

        result
    }

    async fn execute_sync_once(
        &self,
        workspace_id: &WorkspaceId,
        user_id: &str,
        previous_items: Vec<LiveActivityConversationItem>,
        prebuilt: Option<(bool, LiveActivityBuiltSummary)>,
    ) -> LiveActivitySyncResult {
        if self.disposed.load(Ordering::SeqCst) {
            return LiveActivitySyncResult::not_sent("disposed");
        }
        let Some(backend) = self.backend.as_ref().map(Arc::clone) else {
            return LiveActivitySyncResult::not_sent("notifications_disabled");
        };
        if backend.notifications().is_none() {
            return LiveActivitySyncResult::not_sent("notifications_disabled");
        }

        let (encrypted, summary) = match prebuilt {
            Some(pair) => pair,
            None => {
                let Some(pair) = self
                    .build_summary_for_user_blocking(workspace_id, user_id, previous_items)
                    .await
                else {
                    return LiveActivitySyncResult::not_sent("unknown_security_mode");
                };
                pair
            }
        };
        if encrypted {
            let owner = tokio::task::spawn_blocking({
                let backend = Arc::clone(&backend);
                move || {
                    backend
                        .control_plane()
                        .authenticated_user_id()
                        .ok()
                        .flatten()
                        .map(|u| u.0)
                }
            })
            .await
            .ok()
            .flatten();
            if owner.as_deref() != Some(user_id) {
                return LiveActivitySyncResult::not_sent("different_recipient");
            }
        }

        let semantic_key = build_live_activity_semantic_key(&summary);
        let key = (workspace_id.0.clone(), user_id.to_string());
        if self
            .states
            .lock()
            .get(&key)
            .and_then(|s| s.last_sent_semantic_key.as_deref())
            == Some(semantic_key.as_str())
        {
            return LiveActivitySyncResult::not_sent("unchanged");
        }

        let request = LiveActivitySummaryRequest {
            workspace_id: workspace_id.clone(),
            user_id: UserId(user_id.to_string()),
            activity_id: summary.activity_id.clone(),
            total_count: summary.total_count,
            status_counts: summary.status_counts,
            items: summary.items.clone(),
            updated_at: summary.updated_at,
        };

        let send_res = tokio::task::spawn_blocking(move || {
            if let Some(port) = backend.notifications() {
                port.sync_live_activity_summary(&request)
            } else {
                Ok(LiveActivitySyncResult::not_sent("notifications_disabled"))
            }
        })
        .await;

        let result = match send_res {
            Ok(Ok(res)) => res,
            Ok(Err(err)) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    user_id,
                    error = %err,
                    "live_activity.sync_failed"
                );
                LiveActivitySyncResult::not_sent("request_failed")
            }
            Err(_) => LiveActivitySyncResult::not_sent("request_failed"),
        };

        if result.sent || result.reason.as_deref() == Some("unchanged") {
            let (lifecycle, _) = resolve_live_activity_lifecycle(
                summary.total_count,
                summary.status_counts,
                &summary.items,
            );
            let mut states = self.states.lock();
            let state = states.entry(key).or_default();
            state.last_sent_semantic_key = Some(semantic_key);
            state.last_sent_lifecycle = Some(lifecycle);
            state.last_sent_attention_count = summary
                .status_counts
                .permission
                .saturating_add(summary.status_counts.question);
            state.last_items = summary.items;
            if result.sent {
                state.last_sent_at_ms = Some(self.clock.now_epoch_ms().0 as i64);
            }
        }

        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendProfile, CapabilitySet,
        CloudNotificationPort, ControlPlanePort, MachineAccessCheck, MachineAccessDecision,
        PermissionNotificationRequest, PermissionResolutionRequest, PortResult, ProfileId,
        SessionId, StreamsSyncToken, TurnOutcomeNotificationRequest, VirtualClock,
        WellKnownDiscoveryDocument,
    };

    #[derive(Default)]
    struct RecordingLiveActivityPort {
        requests: Mutex<Vec<LiveActivitySummaryRequest>>,
        gate: Mutex<Option<Arc<std::sync::Barrier>>>,
    }

    impl CloudNotificationPort for RecordingLiveActivityPort {
        fn notify_session_completed(&self, _: &TurnOutcomeNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn notify_permission_requested(&self, _: &PermissionNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn record_permission_requested(&self, _: &PermissionNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn resolve_permission_requested(&self, _: &PermissionResolutionRequest) -> PortResult<()> {
            Ok(())
        }
        fn sync_live_activity_summary(
            &self,
            request: &LiveActivitySummaryRequest,
        ) -> PortResult<LiveActivitySyncResult> {
            self.requests.lock().push(request.clone());
            let gate = self.gate.lock().clone();
            if let Some(barrier) = gate {
                barrier.wait();
            }
            let (lifecycle, _) = resolve_live_activity_lifecycle(
                request.total_count,
                request.status_counts,
                &request.items,
            );
            Ok(LiveActivitySyncResult::sent(
                lifecycle == LiveActivityLifecycle::Ended,
            ))
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        owner_user_id: Option<UserId>,
        port: Arc<RecordingLiveActivityPort>,
    }

    impl ControlPlanePort for StubBackend {
        fn register_machine(&self, _: &WorkspaceId, _: &lody_ports::MachineId) -> PortResult<()> {
            Ok(())
        }
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(lody_ports::PortError::capability_unavailable("streams"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &lody_ports::MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(self.owner_user_id.clone())
        }
    }

    impl BackendPort for StubBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn notifications(&self) -> Option<&dyn CloudNotificationPort> {
            Some(self.port.as_ref())
        }
    }

    struct StubEngine {
        inner: lody_engine::RepoEngineClient,
        encrypted_workspaces: Mutex<BTreeSet<String>>,
        unknown_workspaces: Mutex<BTreeSet<String>>,
        error_workspaces: Mutex<BTreeSet<String>>,
    }

    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            self.inner.is_connected()
        }
        fn read_workspace_security_mode(
            &self,
            ws: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            if self.error_workspaces.lock().contains(&ws.0) {
                return Err(lody_ports::PortError::new(
                    lody_ports::PortErrorKind::Unavailable,
                    "security mode unreadable",
                ));
            }
            if self.unknown_workspaces.lock().contains(&ws.0) {
                return Ok(WorkspaceSecurityMode::Unknown);
            }
            if self.encrypted_workspaces.lock().contains(&ws.0) {
                Ok(WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "07".repeat(32),
                })
            } else {
                self.inner.read_workspace_security_mode(ws)
            }
        }
        fn read_session_meta(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<lody_ports::SessionMetaSnapshot>> {
            self.inner.read_session_meta(ws, sid)
        }
        fn upsert_session_meta(&self, meta: &lody_ports::SessionMetaSnapshot) -> PortResult<()> {
            self.inner.upsert_session_meta(meta)
        }
        fn set_message_queue_paused(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            paused: bool,
        ) -> PortResult<()> {
            self.inner.set_message_queue_paused(ws, sid, paused)
        }
    }

    #[allow(clippy::type_complexity)]
    fn make_coordinator(
        owner: Option<&str>,
        burst_window_ms: u64,
    ) -> (
        Arc<LiveActivitySyncCoordinator>,
        Arc<lody_engine::LoroEngineHub>,
        Arc<StubEngine>,
        Arc<VirtualClock>,
        Arc<RecordingLiveActivityPort>,
    ) {
        let hub = lody_engine::LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
        let stub_engine = Arc::new(StubEngine {
            inner: lody_engine::RepoEngineClient::new(Arc::clone(&hub)),
            encrypted_workspaces: Mutex::new(BTreeSet::new()),
            unknown_workspaces: Mutex::new(BTreeSet::new()),
            error_workspaces: Mutex::new(BTreeSet::new()),
        });
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let port = Arc::new(RecordingLiveActivityPort::default());
        let profile = BackendProfile {
            profile_id: ProfileId("la-test".into()),
            server_origin: "http://127.0.0.1:1".into(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "la-test".into(),
                control_api_url: "http://127.0.0.1:1".into(),
                auth_issuer_url: "http://127.0.0.1:1".into(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let backend: Arc<dyn BackendPort> = Arc::new(StubBackend {
            profile,
            owner_user_id: owner.map(|u| UserId(u.to_string())),
            port: Arc::clone(&port),
        });
        let coordinator = Arc::new(LiveActivitySyncCoordinator::with_burst_window(
            Arc::clone(&stub_engine) as Arc<dyn EnginePort>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            Some(backend),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            burst_window_ms,
        ));
        (coordinator, hub, stub_engine, clock, port)
    }

    #[test]
    fn summary_builder_sorts_by_priority_preserves_active_order_and_respects_byte_budget() {
        let ws = WorkspaceId("ws-1".into());
        let now = 1_700_000_000_000_i64;
        let sessions = vec![
            (
                "attached".to_string(),
                json!({
                    "id": "attached",
                    "userId": "u-1",
                    "parentConversationId": "s-run-a",
                    "lastMessageAt": now,
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
            (
                "s-unread".to_string(),
                json!({
                    "id": "s-unread",
                    "openedBySessionId": "s-run-a",
                    "parentConversationId": null,
                    "userId": "u-1",
                    "title": "Unread task",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "status": { "type": "idle" },
                    "lastMessageAt": now - 120_000,
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
            (
                "s-run-a".to_string(),
                json!({
                    "id": "s-run-a",
                    "userId": "u-1",
                    "title": "Running A",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "status": { "type": "running" },
                    "lastRunningSeen": now - 1_000,
                    "lastMessageAt": now - 5_000,
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
            (
                "s-run-b".to_string(),
                json!({
                    "id": "s-run-b",
                    "userId": "u-1",
                    "title": "Running B",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "status": { "type": "running" },
                    "lastRunningSeen": now - 1_000,
                    "lastMessageAt": now - 1_000,
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
            (
                "s-perm".to_string(),
                json!({
                    "id": "s-perm",
                    "userId": "u-1",
                    "title": "Needs approval",
                    "status": { "type": "requestPermission" },
                    "lastRunningSeen": now - 1_000,
                    "lastMessageAt": now - 10_000,
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
            (
                "s-other-user".to_string(),
                json!({
                    "id": "s-other-user",
                    "userId": "u-2",
                    "title": "Other user",
                    "status": { "type": "running" },
                    "lastRunningSeen": now - 1_000,
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
        ];

        let running = BTreeSet::from(["s-run-a".to_string(), "s-run-b".to_string()]);
        let perms = BTreeSet::from(["s-perm".to_string()]);
        let prev = vec![LiveActivityConversationItem {
            id: "s-run-a".into(),
            status: LiveActivityConversationStatus::Running,
            status_label: "Running".into(),
            permission_request_id: None,
            permission_command: None,
            agent_logo_kind: "codex".into(),
            agent_logo_text: "CX".into(),
            title: "Running A".into(),
            updated_at: now - 5_000,
            updated_at_label: "now".into(),
        }];

        let summary =
            build_live_activity_summary(&ws, "u-1", &sessions, &running, &perms, &prev, now, false);
        assert_eq!(summary.activity_id, "lody-conversations:v5:ws-1:u-1");
        assert_eq!(summary.total_count, 4);
        assert_eq!(summary.status_counts.permission, 1);
        assert_eq!(summary.status_counts.running, 2);
        assert_eq!(summary.status_counts.unread, 1);
        let ids: Vec<&str> = summary.items.iter().map(|i| i.id.as_str()).collect();
        // Permission first; s-run-a stays before s-run-b due to previous_items rank; unread last.
        assert_eq!(ids, vec!["s-perm", "s-run-a", "s-run-b", "s-unread"]);
        assert_eq!(summary.items[1].agent_logo_kind, "codex");
        assert_eq!(summary.items[1].agent_logo_text, "CX");
        assert_eq!(summary.items[3].updated_at_label, "2m");

        // Clock tick alone produces identical semantic key.
        let summary_later = build_live_activity_summary(
            &ws,
            "u-1",
            &sessions,
            &running,
            &perms,
            &prev,
            now + 60_000,
            false,
        );
        assert_eq!(
            build_live_activity_semantic_key(&summary),
            build_live_activity_semantic_key(&summary_later)
        );
    }

    #[tokio::test]
    async fn coordinator_dedups_unchanged_and_escalates_attention_during_cooldown() {
        let (coord, hub, _engine, clock, port) = make_coordinator(Some("u-1"), 1_000);
        let ws = WorkspaceId("ws-coord".into());
        hub.create_loro_session_meta(
            &ws,
            "s-1",
            &BTreeMap::from([
                ("id".into(), json!("s-1")),
                ("userId".into(), json!("u-1")),
                ("title".into(), json!("Build feature")),
                ("status".into(), json!({ "type": "running" })),
                ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
            ]),
        )
        .unwrap();
        coord.mark_session_running(&ws, "s-1");

        // 1. Initial sync sends immediately.
        let r1 = coord.sync(&ws, "u-1", false).await;
        assert!(r1.sent);
        assert_eq!(port.requests.lock().len(), 1);
        assert_eq!(port.requests.lock()[0].status_counts.running, 1);

        // 2. Clock ticks inside cooldown with same semantic state -> deduped (unchanged).
        clock.advance_ms(200);
        let r2 = coord.sync(&ws, "u-1", false).await;
        assert!(!r2.sent);
        assert_eq!(r2.reason.as_deref(), Some("unchanged"));
        assert_eq!(port.requests.lock().len(), 1);

        // 3. Permission request changes attention count -> escalates immediately even inside cooldown.
        coord.mark_permission_request_pending(&ws, "s-1", "r-1");
        let r3 = coord.sync(&ws, "u-1", false).await;
        assert!(r3.sent);
        assert_eq!(port.requests.lock().len(), 2);
        assert_eq!(port.requests.lock()[1].status_counts.permission, 1);

        // 4. Session finishes -> lifecycle active -> ended escalates immediately.
        coord.mark_session_idle(&ws, "s-1");
        hub.update_loro_session_meta_fields(
            &ws,
            "s-1",
            &BTreeMap::from([
                ("status".into(), json!({ "type": "idle" })),
                ("lastMessageAt".into(), json!(1_700_000_000_200_i64)),
            ]),
        )
        .unwrap();
        let r4 = coord.sync(&ws, "u-1", false).await;
        assert!(r4.sent);
        assert!(r4.ended);
        assert_eq!(port.requests.lock().len(), 3);
        assert_eq!(port.requests.lock()[2].status_counts.unread, 1);
    }

    #[tokio::test]
    async fn encrypted_workspace_gates_on_owner_and_omits_plaintext_titles_and_permission_ids() {
        let (coord, hub, stub_engine, _clock, port) = make_coordinator(Some("owner-1"), 0);
        let ws = WorkspaceId("ws-e2ee-la".into());
        stub_engine.encrypted_workspaces.lock().insert(ws.0.clone());

        hub.create_loro_session_meta(
            &ws,
            "s-secret",
            &BTreeMap::from([
                ("id".into(), json!("s-secret")),
                ("userId".into(), json!("owner-1")),
                ("title".into(), json!("TOP SECRET REPO TITLE")),
                ("status".into(), json!({ "type": "running" })),
                ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
            ]),
        )
        .unwrap();
        coord.mark_session_running(&ws, "s-secret");

        // Non-owner recipient in encrypted workspace -> blocked.
        let r_other = coord.sync(&ws, "other-member", false).await;
        assert!(!r_other.sent);
        assert_eq!(r_other.reason.as_deref(), Some("different_recipient"));
        assert!(port.requests.lock().is_empty());

        // Owner recipient -> sent, but title is redacted to "New Task" and no permissionRequestId.
        let r_owner = coord.sync(&ws, "owner-1", false).await;
        assert!(r_owner.sent);
        let reqs = port.requests.lock();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].items.len(), 1);
        assert_eq!(reqs[0].items[0].title, "New Task");
        assert!(reqs[0].items[0].permission_request_id.is_none());
        assert!(reqs[0].items[0].permission_command.is_none());
    }

    #[tokio::test]
    async fn unknown_or_errored_security_mode_fails_closed_without_sending() {
        let (coord, hub, stub_engine, _clock, port) = make_coordinator(Some("owner-1"), 0);

        // 1. WorkspaceSecurityMode::Unknown -> must fail closed and send nothing.
        let ws_unknown = WorkspaceId("ws-unknown-mode".into());
        stub_engine
            .unknown_workspaces
            .lock()
            .insert(ws_unknown.0.clone());
        hub.create_loro_session_meta(
            &ws_unknown,
            "s-u",
            &BTreeMap::from([
                ("id".into(), json!("s-u")),
                ("userId".into(), json!("owner-1")),
                ("title".into(), json!("Secret if encrypted")),
                ("status".into(), json!({ "type": "running" })),
                ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
            ]),
        )
        .unwrap();
        coord.mark_session_running(&ws_unknown, "s-u");
        let r_unknown = coord.sync(&ws_unknown, "owner-1", false).await;
        assert!(
            !r_unknown.sent,
            "Unknown security mode must fail closed and not send"
        );
        assert!(
            port.requests.lock().is_empty(),
            "no request may be sent when security mode is Unknown"
        );

        // 2. Read error from read_workspace_security_mode -> must fail closed and send nothing.
        let ws_err = WorkspaceId("ws-err-mode".into());
        stub_engine.error_workspaces.lock().insert(ws_err.0.clone());
        hub.create_loro_session_meta(
            &ws_err,
            "s-e",
            &BTreeMap::from([
                ("id".into(), json!("s-e")),
                ("userId".into(), json!("owner-1")),
                ("title".into(), json!("Secret on read error")),
                ("status".into(), json!({ "type": "running" })),
                ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
            ]),
        )
        .unwrap();
        coord.mark_session_running(&ws_err, "s-e");
        let r_err = coord.sync(&ws_err, "owner-1", false).await;
        assert!(
            !r_err.sent,
            "security mode read error must fail closed and not send"
        );
        assert!(
            port.requests.lock().is_empty(),
            "no request may be sent when security mode read fails"
        );
    }

    #[tokio::test]
    async fn concurrent_permissions_in_same_session_keep_permission_status_until_all_resolved() {
        let (coord, hub, _engine, _clock, port) = make_coordinator(Some("u-1"), 0);
        let ws_a = WorkspaceId("ws-la-a".into());
        let ws_b = WorkspaceId("ws-la-b".into());
        for ws in [&ws_a, &ws_b] {
            hub.create_loro_session_meta(
                ws,
                "s-1",
                &BTreeMap::from([
                    ("id".into(), json!("s-1")),
                    ("userId".into(), json!("u-1")),
                    ("title".into(), json!("Two approvals")),
                    ("status".into(), json!({ "type": "running" })),
                    ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
                ]),
            )
            .unwrap();
        }
        coord.mark_session_running(&ws_a, "s-1");
        coord.mark_permission_request_pending(&ws_a, "s-1", "t1\0req-1\0tc-1");
        coord.mark_permission_request_pending(&ws_a, "s-1", "t1\0req-2\0tc-2");
        coord.mark_permission_request_pending(&ws_b, "s-1", "t1\0req-1\0tc-1");

        // Resolving req-1 in ws_a leaves req-2 in ws_a and req-1 in ws_b pending.
        coord.mark_permission_request_resolved(&ws_a, "s-1", "t1\0req-1\0tc-1");
        let r1 = coord.sync(&ws_a, "u-1", true).await;
        assert!(r1.sent);
        assert_eq!(
            port.requests
                .lock()
                .last()
                .unwrap()
                .status_counts
                .permission,
            1
        );

        let rb = coord.sync(&ws_b, "u-1", true).await;
        assert!(rb.sent);
        assert_eq!(
            port.requests
                .lock()
                .last()
                .unwrap()
                .status_counts
                .permission,
            1
        );

        // Resolving req-2 in ws_a drops ws_a back to running.
        coord.mark_permission_request_resolved(&ws_a, "s-1", "t1\0req-2\0tc-2");
        let r2 = coord.sync(&ws_a, "u-1", true).await;
        assert!(r2.sent);
        let last = port.requests.lock().pop().unwrap();
        assert_eq!(last.status_counts.permission, 0);
        assert_eq!(last.status_counts.running, 1);
    }

    #[tokio::test]
    async fn late_turn_idle_does_not_clear_newer_turn_pending_permission() {
        let (coord, hub, _engine, _clock, port) = make_coordinator(Some("u-1"), 0);
        let ws = WorkspaceId("ws-late-idle".into());
        hub.create_loro_session_meta(
            &ws,
            "s-1",
            &BTreeMap::from([
                ("id".into(), json!("s-1")),
                ("userId".into(), json!("u-1")),
                ("status".into(), json!({ "type": "running" })),
                ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
            ]),
        )
        .unwrap();
        coord.mark_session_running(&ws, "s-1");
        coord.mark_permission_request_pending_for_turn(&ws, "s-1", "turn-2", "k-2");

        // Late completion of turn-1 must not erase turn-2's active approval or running flag.
        coord.mark_turn_idle(&ws, "s-1", "turn-1");
        let r1 = coord.sync(&ws, "u-1", true).await;
        assert!(r1.sent);
        let first = port.requests.lock().pop().unwrap();
        assert_eq!(first.status_counts.permission, 1);

        // Completing turn-2 clears both its approval and running flag.
        coord.mark_turn_idle(&ws, "s-1", "turn-2");
        assert!(coord.permission_sessions.lock().is_empty());
        assert!(coord.running_sessions.lock().is_empty());
        hub.update_loro_session_meta_fields(
            &ws,
            "s-1",
            &BTreeMap::from([("status".into(), json!({ "type": "idle" }))]),
        )
        .unwrap();
        let r2 = coord.sync(&ws, "u-1", true).await;
        assert!(r2.sent);
        let second = port.requests.lock().pop().unwrap();
        assert_eq!(second.status_counts.permission, 0);
        assert_eq!(second.status_counts.running, 0);
    }
}
