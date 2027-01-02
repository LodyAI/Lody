//! Background push notification and permission inbox dispatcher for the Rust daemon.
//!
//! Mirrors TS `MessageHandler.notifyTurnOutcome`, `buildNotificationPresentation`,
//! `projectTurnAttention`, `turnNotificationAudience`, and permission inbox
//! record/notify/resolve semantics (`apps/cli/src/lib/message-handler.ts`,
//! `apps/cli/src/lib/notifications/notification-service.ts`, and
//! `apps/cli/src/lib/e2ee/runtime-cloud-port.ts`).
//!
//! Delivery always runs in detached background tasks so cloud latency or failure
//! never delays or fails a session turn.

use lody_kernel::TurnOutcome;
use lody_ports::{
    BackendPort, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, EnginePort,
    InboxStorePort, MachineId, NotificationOutcome, NotificationPresentation,
    PermissionNotificationRequest, PermissionResolutionRequest, ProjectStorePort, RemoteSyncHandle,
    SessionId, TurnOutcomeNotificationRequest, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::watch;

const MAX_LABEL_CHARS: usize = 160;
const MAX_REPLY_PREVIEW_CHARS: usize = 200;
const MAX_PROJECT_NAME_CHARS: usize = 64;

/// Collapses Unicode control/format/whitespace runs to single ASCII spaces, trims,
/// and truncates to `max_chars` Unicode scalar values with a trailing `…`.
/// Matches TS `notificationLabel` in `packages/shared/src/notifications/presentation.ts`.
pub(crate) fn notification_label(raw: Option<&str>, max_chars: usize) -> Option<String> {
    let raw = raw?;
    let mut collapsed = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        let is_sep = ch.is_whitespace() || ch.is_control() || is_unicode_format_char(ch);
        if is_sep {
            if !prev_space {
                collapsed.push(' ');
                prev_space = true;
            }
        } else {
            collapsed.push(ch);
            prev_space = false;
        }
    }
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    let count = trimmed.chars().count();
    if count <= max_chars {
        return Some(trimmed.to_string());
    }
    let prefix: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    Some(format!("{prefix}…"))
}

fn is_unicode_format_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{00AD}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FEFF}'
    )
}

/// Select the last visible body from this turn, matching TS `notificationReplyPreview`.
fn notification_reply_preview(assistant_entry: &Value, is_bot: bool) -> Option<String> {
    if assistant_entry.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let items = assistant_entry.get("items")?.as_array()?;
    let (kind, field) = if is_bot {
        ("bot_message", "body")
    } else {
        ("text", "text")
    };
    for item in items.iter().rev() {
        if item.get("type").and_then(Value::as_str) != Some(kind) {
            continue;
        }
        if is_bot
            && item
                .get("id")
                .and_then(Value::as_str)
                .is_none_or(|id| id.trim().is_empty())
        {
            continue;
        }
        if let Some(preview) = notification_label(
            item.get(field).and_then(Value::as_str),
            MAX_REPLY_PREVIEW_CHARS,
        ) {
            return Some(preview);
        }
    }
    None
}

/// Evaluates whether a terminal turn should emit a notification, matching
/// TS `projectTurnAttention` + `turnNotificationAudience` + `resolveEffectiveTurnAudience`.
pub(crate) fn evaluate_turn_notification_outcome(
    turn_id: &str,
    user_entry: Option<&Value>,
    outcome: TurnOutcome,
    interrupted: bool,
    deleted_or_archived: bool,
    inherited_human_origin: bool,
) -> Option<NotificationOutcome> {
    if deleted_or_archived {
        return None;
    }
    let notification_outcome = if interrupted {
        NotificationOutcome::Unknown
    } else {
        match outcome {
            TurnOutcome::Completed => NotificationOutcome::Succeeded,
            TurnOutcome::Failed => NotificationOutcome::Failed,
            TurnOutcome::Interrupted => NotificationOutcome::Unknown,
            TurnOutcome::Canceled | TurnOutcome::Silent => return None,
        }
    };

    if turn_id.starts_with("automation:") {
        return None;
    }

    // Missing input history entry -> audience is unknown (TS `turnNotificationAudience`).
    let entry = user_entry?;
    if entry
        .pointer("/inputConfig/_lodyAutomation")
        .is_some_and(|v| !v.is_null())
    {
        return None;
    }
    let standalone_create = entry
        .pointer("/inputConfig/_lodyStandaloneCreate")
        .and_then(Value::as_bool)
        == Some(true);
    if !inherited_human_origin && !standalone_create {
        match entry.pointer("/author/kind").and_then(Value::as_str) {
            None | Some("human" | "user" | "external") => {}
            Some("system") if is_human_inbox_continuation(turn_id, entry) => {}
            // Delegated child sessions (`agent`), `system`, or unknown author kinds
            // do not alert the human user.
            Some(_) => return None,
        }
    }

    Some(notification_outcome)
}

fn is_human_inbox_continuation(turn_id: &str, entry: &Value) -> bool {
    if !turn_id.starts_with("inbox-") {
        return false;
    }
    match entry
        .pointer("/inputConfig/chainDepth")
        .and_then(Value::as_u64)
    {
        None | Some(0) => true,
        Some(_) => false,
    }
}

fn terminal_notification_presentation_json(presentation: &NotificationPresentation) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("kind".to_string(), json!(presentation.kind));
    if let Some(title) = &presentation.conversation_title {
        obj.insert("conversationTitle".to_string(), json!(title));
    }
    if let Some(schedule) = &presentation.schedule_name {
        obj.insert("scheduleName".to_string(), json!(schedule));
    }
    if let Some(project) = &presentation.project_name {
        obj.insert("projectName".to_string(), json!(project));
    }
    if let Some(pr) = presentation.pull_request_number {
        obj.insert("pullRequestNumber".to_string(), json!(pr));
    }
    // Deliberately omit `replyPreview` from the synced desktop control-doc projection.
    Value::Object(obj)
}

/// Detects whether a permission prompt is an `AskUserQuestion` elicitation rather than
/// a standard tool approval request.
pub(crate) fn detect_permission_request_kind(
    title: Option<&str>,
    assistant_entry: Option<&Value>,
    tool_call_id: &str,
) -> Option<String> {
    if title.is_some_and(|t| t.eq_ignore_ascii_case("AskUserQuestion")) {
        return Some("ask_user_question".to_string());
    }
    let items = assistant_entry
        .and_then(|e| e.get("items"))
        .and_then(Value::as_array)?;
    for item in items.iter().rev() {
        if item.get("toolCallId").and_then(Value::as_str) != Some(tool_call_id) {
            continue;
        }
        if item
            .pointer("/permissionRequest/kind")
            .and_then(Value::as_str)
            == Some("ask_user_question")
            || item
                .pointer("/_meta/lody/elicitation")
                .is_some_and(|v| !v.is_null())
            || item
                .pointer("/_meta/claudeCode/askUserQuestion")
                .is_some_and(|v| !v.is_null())
        {
            return Some("ask_user_question".to_string());
        }
    }
    None
}

fn parse_pull_request_number(url: &str) -> Option<u64> {
    let trimmed = url.trim().trim_end_matches('/');
    // GitHub: .../pull/123, GitLab: .../-/merge_requests/123
    let segs: Vec<&str> = trimmed.split('/').collect();
    for pair in segs.windows(2) {
        if matches!(pair[0], "pull" | "merge_requests")
            && let Ok(n) = pair[1].parse::<u64>()
            && n > 0
        {
            return Some(n);
        }
    }
    None
}

fn resolve_pr_number_from_meta(meta: &serde_json::Map<String, Value>) -> Option<u64> {
    let prs = meta.get("pullRequests").and_then(Value::as_array)?;
    let pick_latest = |iter: Vec<&Value>| -> Option<u64> {
        let mut chosen: Option<(&Value, &str)> = None;
        for pr in iter {
            let reported_at = pr.get("reportedAt").and_then(Value::as_str).unwrap_or("");
            match chosen {
                None => chosen = Some((pr, reported_at)),
                Some((_, prev_ts)) => {
                    if (reported_at.is_empty() && prev_ts.is_empty()) || reported_at > prev_ts {
                        chosen = Some((pr, reported_at));
                    }
                }
            }
        }
        let pr = chosen?.0;
        pr.get("url")
            .and_then(Value::as_str)
            .and_then(parse_pull_request_number)
            .or_else(|| pr.get("number").and_then(Value::as_u64).filter(|n| *n > 0))
    };
    let active: Vec<&Value> = prs
        .iter()
        .filter(|pr| {
            matches!(
                pr.get("status").and_then(Value::as_str),
                Some("open" | "draft")
            )
        })
        .collect();
    if !active.is_empty() {
        pick_latest(active)
    } else {
        pick_latest(prs.iter().collect())
    }
}

/// Builds bounded display context for a plaintext notification, matching TS
/// `resolveNotificationPresentation` + `notificationReplyPreview`.
pub(crate) fn build_notification_presentation(
    meta: &serde_json::Map<String, Value>,
    turn_id: &str,
    user_entry: Option<&Value>,
    assistant_entry: Option<&Value>,
    local_project_name: Option<&str>,
) -> NotificationPresentation {
    let is_bot = meta.get("bot").is_some_and(|marker| !marker.is_null());
    let schedule_name = user_entry
        .and_then(|e| e.get("scheduleRun"))
        .and_then(Value::as_object)
        .filter(|sr| {
            sr.get("turnId").and_then(Value::as_str) == Some(turn_id)
                && sr
                    .get("scheduleId")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
        })
        .and_then(|sr| sr.get("title").and_then(Value::as_str))
        .and_then(|t| notification_label(Some(t), MAX_LABEL_CHARS));

    let kind = if schedule_name.is_some() {
        "schedule".to_string()
    } else {
        "conversation".to_string()
    };

    let repo_label = meta
        .get("project")
        .and_then(|p| p.get("repoFullName").or_else(|| p.get("name")))
        .and_then(Value::as_str)
        .or_else(|| meta.get("repoFullName").and_then(Value::as_str));
    let project_name =
        notification_label(local_project_name, MAX_PROJECT_NAME_CHARS).or_else(|| {
            let short = repo_label.and_then(|r| r.rsplit('/').next());
            notification_label(short, MAX_PROJECT_NAME_CHARS)
        });

    NotificationPresentation {
        kind,
        conversation_title: notification_label(
            meta.get("title").and_then(Value::as_str),
            MAX_LABEL_CHARS,
        ),
        schedule_name,
        project_name,
        pull_request_number: resolve_pr_number_from_meta(meta),
        reply_preview: assistant_entry.and_then(|entry| notification_reply_preview(entry, is_bot)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct PermissionKey {
    workspace_id: String,
    session_id: String,
    turn_id: String,
    request_id: String,
    tool_call_id: String,
}

impl PermissionKey {
    fn new(
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        request_id: &str,
        tool_call_id: &str,
    ) -> Self {
        Self {
            workspace_id: workspace_id.0.clone(),
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            request_id: request_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
        }
    }

    fn matches_scope(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        request_id: &str,
    ) -> bool {
        self.workspace_id == workspace_id.0
            && self.session_id == session_id
            && self.turn_id == turn_id
            && self.request_id == request_id
    }
}

struct PendingPermissionState {
    record_done_rx: watch::Receiver<bool>,
    resolved: Arc<AtomicBool>,
}

struct RecordedPermissionRecipient {
    user_id: String,
    tool_call_id: String,
}

fn permission_identity_key(turn_id: &str, request_id: &str, tool_call_id: &str) -> String {
    format!(
        "{}:{turn_id}:{}:{request_id}:{}:{tool_call_id}",
        turn_id.len(),
        request_id.len(),
        tool_call_id.len()
    )
}

/// Exact lookup when `tool_call_id` is present; when metadata is missing (`""`),
/// only matches if there is a single unambiguous entry for `(ws, sid, turn_id, request_id)`.
fn find_permission_key<T>(
    map: &BTreeMap<PermissionKey, T>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
    request_id: &str,
    tool_call_id: &str,
) -> Option<PermissionKey> {
    if !tool_call_id.is_empty() {
        let key = PermissionKey::new(workspace_id, session_id, turn_id, request_id, tool_call_id);
        return map.contains_key(&key).then_some(key);
    }
    let mut matched: Option<&PermissionKey> = None;
    for key in map.keys() {
        if key.matches_scope(workspace_id, session_id, turn_id, request_id) {
            if matched.is_some() {
                return None;
            }
            matched = Some(key);
        }
    }
    matched.cloned()
}

/// Coordinates best-effort background push notifications and permission inbox
/// lifecycle calls without ever blocking or failing a session turn.
pub(crate) struct NotificationDispatcher {
    engine: Arc<dyn EnginePort>,
    projects: Arc<dyn ProjectStorePort>,
    inbox: Arc<dyn InboxStorePort>,
    machine_id: MachineId,
    clock: Arc<dyn ClockPort>,
    backend: Option<Arc<dyn BackendPort>>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    remote_sync: Arc<RwLock<Option<Arc<dyn RemoteSyncHandle>>>>,
    data_dir: Arc<RwLock<Option<PathBuf>>>,
    live_activity: Arc<crate::live_activity::LiveActivitySyncCoordinator>,
    /// `(workspace_id, session_id)` pairs whose human-origin success notification
    /// was held back while delegated Operations or pending receipts finish.
    held_human_sessions: Arc<Mutex<BTreeSet<(String, String)>>>,
    /// Per-`(workspace_id, session_id, turn_id, request_id)` completion signal
    /// and resolved flag so `resolvePermissionRequested` runs after
    /// `recordPermissionRequested`, an already-answered request does not send a
    /// stale mobile push, and identical `request_id` values across sessions,
    /// workspaces, or turns never collide.
    pending_permissions: Arc<Mutex<BTreeMap<PermissionKey, PendingPermissionState>>>,
    /// Remembers the recipient and `tool_call_id` used when
    /// `recordPermissionRequested` ran so `resolvePermissionRequested` clears only
    /// that matching request and member's alert.
    permission_recipients: Arc<Mutex<BTreeMap<PermissionKey, RecordedPermissionRecipient>>>,
}

/// Returns `true` when `session_id` still has active delegated operations or undelivered
/// operation receipts for its workspace and machine. Shared by notification holding and
/// `archive-after-merge` settlement checks.
pub(crate) fn has_pending_delegated_work(
    inbox: &dyn InboxStorePort,
    machine_id: &MachineId,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> bool {
    if let Ok(active) = inbox.list_active_operations()
        && active
            .iter()
            .any(|op| op.workspace_id == workspace_id.0 && op.requester_session_id == session_id)
    {
        return true;
    }
    if let Ok(receipts) = inbox.pending_operation_receipts(workspace_id, &machine_id.0)
        && receipts
            .iter()
            .any(|op| op.requester_session_id == session_id)
    {
        return true;
    }
    false
}

impl NotificationDispatcher {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        engine: Arc<dyn EnginePort>,
        projects: Arc<dyn ProjectStorePort>,
        inbox: Arc<dyn InboxStorePort>,
        machine_id: MachineId,
        clock: Arc<dyn ClockPort>,
        backend: Option<Arc<dyn BackendPort>>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
        push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
        remote_sync: Arc<RwLock<Option<Arc<dyn RemoteSyncHandle>>>>,
        data_dir: Option<PathBuf>,
    ) -> Self {
        let live_activity = Arc::new(crate::live_activity::LiveActivitySyncCoordinator::new(
            Arc::clone(&engine),
            Arc::clone(&clock),
            backend.clone(),
            Arc::clone(&data_plane),
        ));
        Self {
            engine,
            projects,
            inbox,
            machine_id,
            clock,
            backend,
            data_plane,
            push_sink,
            remote_sync,
            data_dir: Arc::new(RwLock::new(data_dir)),
            live_activity,
            held_human_sessions: Arc::new(Mutex::new(BTreeSet::new())),
            pending_permissions: Arc::new(Mutex::new(BTreeMap::new())),
            permission_recipients: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    pub(crate) fn set_data_dir(&self, data_dir: Option<PathBuf>) {
        *self.data_dir.write() = data_dir;
    }

    pub(crate) fn note_turn_started(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        user_id: &str,
    ) {
        self.live_activity
            .mark_session_running(workspace_id, session_id);
        let recipient = if !user_id.trim().is_empty() {
            Some(user_id.trim().to_string())
        } else {
            self.data_plane
                .read_session_meta_fields_map(workspace_id, session_id)
                .ok()
                .flatten()
                .and_then(|m| Self::resolve_recipient_user_id(Some(&m), None, None))
        };
        if let Some(uid) = recipient {
            self.live_activity
                .spawn_sync(workspace_id.clone(), uid, false);
        }
    }

    fn resolve_workspace_slug(&self, workspace_id: &WorkspaceId) -> String {
        let Some(dir) = self.data_dir.read().clone() else {
            return workspace_id.0.clone();
        };
        let path = dir.join("workspace-catalog.json");
        let Some(catalog) = crate::ts_schedule_sync_gate::read_json_file(&path) else {
            return workspace_id.0.clone();
        };
        catalog
            .get("workspaces")
            .and_then(Value::as_array)
            .and_then(|rows| {
                rows.iter().find(|row| {
                    row.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
                })
            })
            .and_then(|row| row.get("slug").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| workspace_id.0.clone())
    }

    fn read_history_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        entry_id: &str,
    ) -> Option<Value> {
        if entry_id.is_empty() {
            return None;
        }
        if is_roost {
            self.data_plane
                .roost_read_raw_entry(workspace_id, session_id, entry_id)
                .ok()
                .flatten()
        } else {
            self.data_plane
                .read_loro_session_history_entry(workspace_id, session_id, entry_id)
                .ok()
                .flatten()
        }
    }

    fn has_pending_delegated_work(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        has_pending_delegated_work(
            self.inbox.as_ref(),
            &self.machine_id,
            workspace_id,
            session_id,
        )
    }

    fn notify_room_updated(&self, workspace_id: &WorkspaceId, room: DataPlaneRoom) {
        if let Some(sink) = self.push_sink.read().as_ref().cloned() {
            sink.notify_room_updated(&workspace_id.0, room);
        }
    }

    fn is_workspace_encrypted(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.engine.read_workspace_security_mode(workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. })
        )
    }

    fn is_recipient_desktop_open(&self, user_id: &str) -> bool {
        self.remote_sync
            .read()
            .as_ref()
            .is_some_and(|rh| rh.is_recipient_desktop_open(user_id))
    }

    fn resolve_recipient_user_id(
        meta: Option<&serde_json::Map<String, Value>>,
        user_entry: Option<&Value>,
        fallback: Option<&str>,
    ) -> Option<String> {
        user_entry
            .and_then(|e| e.get("userId").and_then(Value::as_str))
            .or_else(|| meta.and_then(|m| m.get("userId").and_then(Value::as_str)))
            .or(fallback)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    }

    fn lookup_local_project_name(&self, meta: &serde_json::Map<String, Value>) -> Option<String> {
        let pid = meta
            .get("project")
            .and_then(|p| p.get("localProjectId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?;
        self.projects
            .get_project(&lody_ports::LocalProjectId(pid.to_string()))
            .ok()
            .flatten()
            .map(|p| p.name)
    }

    /// Spawns a best-effort background task to publish the desktop terminal
    /// notification projection and send a mobile push notification after the turn
    /// slot has been released.
    pub(crate) fn spawn_turn_outcome(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        session_id: String,
        turn_id: String,
        assistant_id: String,
        outcome: TurnOutcome,
        interrupted: bool,
    ) {
        let this = Arc::clone(self);
        lody_task_scope::spawn_named("runtime.notify_turn_outcome", async move {
            this.deliver_turn_outcome(
                &workspace_id,
                &session_id,
                &turn_id,
                &assistant_id,
                outcome,
                interrupted,
            )
            .await;
        });
    }

    async fn deliver_turn_outcome(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        outcome: TurnOutcome,
        interrupted: bool,
    ) {
        self.live_activity
            .mark_turn_idle(workspace_id, session_id, turn_id);
        let meta_map = self
            .data_plane
            .read_session_meta_fields_map(workspace_id, session_id)
            .ok()
            .flatten();
        let deleted_or_archived = meta_map.as_ref().is_some_and(|m| {
            m.get("deleted").and_then(Value::as_bool) == Some(true)
                || m.get("isArchived").and_then(Value::as_bool) == Some(true)
        });
        let is_roost = meta_map
            .as_ref()
            .and_then(|m| m.get("historyBackend").and_then(Value::as_str))
            == Some("roost");
        let user_entry = self.read_history_entry(workspace_id, session_id, is_roost, turn_id);

        let session_key = (workspace_id.0.clone(), session_id.to_string());
        let inherited_human_origin =
            turn_id.starts_with("inbox-") && self.held_human_sessions.lock().contains(&session_key);

        let recipient_for_live_activity =
            Self::resolve_recipient_user_id(meta_map.as_ref(), user_entry.as_ref(), None);

        let Some(notification_outcome) = evaluate_turn_notification_outcome(
            turn_id,
            user_entry.as_ref(),
            outcome,
            interrupted,
            deleted_or_archived,
            inherited_human_origin,
        ) else {
            if let Some(uid) = recipient_for_live_activity {
                drop(self.live_activity.sync(workspace_id, &uid, false).await);
            }
            return;
        };

        // Failures and interruptions alert immediately. Success waits until all
        // delegated Operations and unconsumed receipts for this session finish.
        if notification_outcome == NotificationOutcome::Succeeded {
            if self.has_pending_delegated_work(workspace_id, session_id) {
                self.held_human_sessions.lock().insert(session_key);
                if let Some(uid) = recipient_for_live_activity {
                    drop(self.live_activity.sync(workspace_id, &uid, false).await);
                }
                return;
            }
            self.held_human_sessions.lock().remove(&session_key);
        }

        let Some(recipient_user_id) = recipient_for_live_activity else {
            return;
        };

        let encrypted = self.is_workspace_encrypted(workspace_id);

        // For encrypted workspaces, omit presentation so no plaintext title, project name,
        // or reply preview crosses the cloud boundary or synced projection.
        let presentation = if encrypted {
            None
        } else {
            let assistant_entry =
                self.read_history_entry(workspace_id, session_id, is_roost, assistant_id);
            meta_map.as_ref().map(|meta| {
                let local_name = self.lookup_local_project_name(meta);
                build_notification_presentation(
                    meta,
                    turn_id,
                    user_entry.as_ref(),
                    assistant_entry.as_ref(),
                    local_name.as_deref(),
                )
            })
        };

        // 1. Desktop terminal notification projection (TS `publishTerminalNotification`):
        // runs independently of mobile push, even when desktop is open or cloud is offline.
        // Commit control doc first, then expose `SessionMeta.notificationId` second.
        let notif_id = uuid::Uuid::new_v4().to_string();
        let mut desktop_notif = serde_json::Map::new();
        desktop_notif.insert("id".to_string(), json!(notif_id));
        desktop_notif.insert("recipientId".to_string(), json!(recipient_user_id));
        desktop_notif.insert("turnId".to_string(), json!(turn_id));
        desktop_notif.insert("outcome".to_string(), json!(notification_outcome.as_str()));
        desktop_notif.insert("createdAt".to_string(), json!(self.clock.now_epoch_ms().0));
        if let Some(pres) = presentation.as_ref() {
            desktop_notif.insert(
                "presentation".to_string(),
                terminal_notification_presentation_json(pres),
            );
        }
        if let Err(err) = self.data_plane.publish_terminal_notification(
            workspace_id,
            session_id,
            &Value::Object(desktop_notif),
        ) {
            lody_telemetry::tracing::debug!(
                session_id,
                error = %err,
                "notifications.publish_terminal_notification_failed"
            );
        } else {
            self.notify_room_updated(
                workspace_id,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
            if let Err(err) = self.data_plane.update_loro_session_meta_fields(
                workspace_id,
                session_id,
                &BTreeMap::from([("notificationId".to_string(), json!(notif_id))]),
            ) {
                lody_telemetry::tracing::debug!(
                    session_id,
                    error = %err,
                    "notifications.publish_terminal_notification_meta_failed"
                );
            } else {
                self.notify_room_updated(workspace_id, DataPlaneRoom::Meta);
            }
        }

        // 2. Mobile push via cloud notifications endpoint (only when configured,
        // authorized for encrypted workspaces, and recipient desktop is not open).
        let Some(backend) = self.backend.as_ref().map(Arc::clone) else {
            return;
        };
        if backend.notifications().is_none() {
            return;
        }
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
            if owner.as_deref() != Some(recipient_user_id.as_str()) {
                return;
            }
        }

        if self.is_recipient_desktop_open(&recipient_user_id) {
            lody_telemetry::tracing::debug!(
                session_id,
                "notifications.turn_outcome_skipped_desktop_open"
            );
            // Mobile push is skipped while desktop is open, but the silent Live
            // Activity summary still updates so running counts stay accurate.
            drop(
                self.live_activity
                    .sync(workspace_id, &recipient_user_id, false)
                    .await,
            );
            return;
        }

        let request = TurnOutcomeNotificationRequest {
            workspace_id: workspace_id.clone(),
            workspace_slug: self.resolve_workspace_slug(workspace_id),
            session_id: SessionId(session_id.to_string()),
            user_id: UserId(recipient_user_id.clone()),
            occurrence_id: turn_id.to_string(),
            outcome: notification_outcome,
            presentation,
        };

        let res = tokio::task::spawn_blocking(move || {
            if let Some(port) = backend.notifications() {
                port.notify_session_completed(&request)
            } else {
                Ok(())
            }
        })
        .await;
        if let Ok(Err(err)) = res {
            lody_telemetry::tracing::debug!(
                session_id,
                error = %err,
                "notifications.notify_session_completed_failed"
            );
        }
        drop(
            self.live_activity
                .sync(workspace_id, &recipient_user_id, false)
                .await,
        );
    }

    /// Spawns background tasks to record a permission/question in the server inbox
    /// and send the mobile push alert (unless the recipient's desktop is open or
    /// the request was already answered).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn_permission_requested(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        session_id: String,
        turn_id: String,
        assistant_id: String,
        request_id: String,
        tool_call_id: String,
        title: Option<String>,
    ) {
        if self
            .backend
            .as_ref()
            .and_then(|b| b.notifications())
            .is_none()
        {
            return;
        }
        let (tx, rx) = watch::channel(false);
        let resolved = Arc::new(AtomicBool::new(false));
        let key = PermissionKey::new(
            &workspace_id,
            &session_id,
            &turn_id,
            &request_id,
            &tool_call_id,
        );
        self.pending_permissions.lock().insert(
            key,
            PendingPermissionState {
                record_done_rx: rx,
                resolved: Arc::clone(&resolved),
            },
        );

        let this = Arc::clone(self);
        lody_task_scope::spawn_named("runtime.notify_permission_requested", async move {
            this.deliver_permission_requested(
                &workspace_id,
                &session_id,
                &turn_id,
                &assistant_id,
                &request_id,
                &tool_call_id,
                title.as_deref(),
                tx,
                resolved,
            )
            .await;
        });
    }

    #[allow(clippy::too_many_arguments)]
    async fn deliver_permission_requested(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        request_id: &str,
        tool_call_id: &str,
        title: Option<&str>,
        record_done_tx: watch::Sender<bool>,
        resolved: Arc<AtomicBool>,
    ) {
        let _guard = RecordDoneGuard(Some(record_done_tx));
        let Some(backend) = self.backend.as_ref().map(Arc::clone) else {
            return;
        };
        if backend.notifications().is_none() {
            return;
        }

        let meta_map = self
            .data_plane
            .read_session_meta_fields_map(workspace_id, session_id)
            .ok()
            .flatten();
        let is_roost = meta_map
            .as_ref()
            .and_then(|m| m.get("historyBackend").and_then(Value::as_str))
            == Some("roost");
        let user_entry = self.read_history_entry(workspace_id, session_id, is_roost, turn_id);
        let assistant_entry =
            self.read_history_entry(workspace_id, session_id, is_roost, assistant_id);

        let Some(recipient_user_id) =
            Self::resolve_recipient_user_id(meta_map.as_ref(), user_entry.as_ref(), None)
        else {
            return;
        };

        let encrypted = self.is_workspace_encrypted(workspace_id);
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
            if owner.as_deref() != Some(recipient_user_id.as_str()) {
                return;
            }
        }

        if resolved.load(Ordering::SeqCst) {
            return;
        }
        let key = PermissionKey::new(workspace_id, session_id, turn_id, request_id, tool_call_id);
        let identity_key = permission_identity_key(turn_id, request_id, tool_call_id);
        {
            let pending = self.pending_permissions.lock();
            let is_current = pending.get(&key).is_some_and(|state| {
                !state.resolved.load(Ordering::SeqCst) && Arc::ptr_eq(&state.resolved, &resolved)
            });
            if !is_current {
                return;
            }
            self.permission_recipients.lock().insert(
                key,
                RecordedPermissionRecipient {
                    user_id: recipient_user_id.clone(),
                    tool_call_id: tool_call_id.to_string(),
                },
            );
            self.live_activity.mark_permission_request_pending_for_turn(
                workspace_id,
                session_id,
                turn_id,
                &identity_key,
            );
        }

        let request_kind =
            detect_permission_request_kind(title, assistant_entry.as_ref(), tool_call_id);

        // In encrypted workspaces, omit plaintext titles and presentation context.
        let (session_title, tool_title, presentation) = if encrypted {
            (None, None, None)
        } else {
            let session_title = meta_map
                .as_ref()
                .and_then(|m| m.get("title").and_then(Value::as_str))
                .and_then(|t| notification_label(Some(t), MAX_LABEL_CHARS));
            let tool_title = title.and_then(|t| notification_label(Some(t), MAX_LABEL_CHARS));
            let presentation = meta_map.as_ref().map(|meta| {
                let local_name = self.lookup_local_project_name(meta);
                build_notification_presentation(
                    meta,
                    turn_id,
                    user_entry.as_ref(),
                    None,
                    local_name.as_deref(),
                )
            });
            (session_title, tool_title, presentation)
        };

        let request = PermissionNotificationRequest {
            workspace_id: workspace_id.clone(),
            workspace_slug: self.resolve_workspace_slug(workspace_id),
            session_id: SessionId(session_id.to_string()),
            user_id: UserId(recipient_user_id.clone()),
            request_id: request_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
            request_kind,
            session_title,
            tool_title,
            tool_kind: None,
            presentation,
        };

        // 1. Always record in permission inbox (even when desktop is open).
        let record_req = request.clone();
        let backend_rec = Arc::clone(&backend);
        let rec_res = tokio::task::spawn_blocking(move || {
            if let Some(port) = backend_rec.notifications() {
                port.record_permission_requested(&record_req)
            } else {
                Ok(())
            }
        })
        .await;
        if let Ok(Err(err)) = rec_res {
            lody_telemetry::tracing::debug!(
                session_id,
                request_id,
                error = %err,
                "notifications.record_permission_requested_failed"
            );
        }
        drop(_guard);

        // 2. Skip mobile push if the user already answered while recording was in flight
        // (mirrors TS `if (!resolved) notifyPermissionRequested`).
        if resolved.load(Ordering::SeqCst) {
            return;
        }

        // 3. Send mobile push unless recipient desktop is in the foreground.
        if self.is_recipient_desktop_open(&recipient_user_id) {
            lody_telemetry::tracing::debug!(
                session_id,
                request_id,
                "notifications.permission_push_skipped_desktop_open"
            );
            drop(
                self.live_activity
                    .sync(workspace_id, &recipient_user_id, true)
                    .await,
            );
            return;
        }
        let push_res = tokio::task::spawn_blocking(move || {
            if let Some(port) = backend.notifications() {
                port.notify_permission_requested(&request)
            } else {
                Ok(())
            }
        })
        .await;
        if let Ok(Err(err)) = push_res {
            lody_telemetry::tracing::debug!(
                session_id,
                request_id,
                error = %err,
                "notifications.notify_permission_requested_failed"
            );
        }
        drop(
            self.live_activity
                .sync(workspace_id, &recipient_user_id, true)
                .await,
        );
    }

    /// Spawns a background task to mark a permission/question notification resolved
    /// for the exact `(workspace_id, session_id, turn_id, request_id, tool_call_id)`
    /// identity so stale resolves cannot clear another workspace, session, or turn.
    pub(crate) fn spawn_permission_resolved_for_turn(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        session_id: String,
        turn_id: String,
        request_id: String,
        tool_call_id: String,
    ) {
        if self
            .backend
            .as_ref()
            .and_then(|b| b.notifications())
            .is_none()
        {
            return;
        }
        let wait_rx = {
            let mut map = self.pending_permissions.lock();
            find_permission_key(
                &map,
                &workspace_id,
                &session_id,
                &turn_id,
                &request_id,
                &tool_call_id,
            )
            .and_then(|k| map.remove(&k))
            .map(|state| {
                state.resolved.store(true, Ordering::SeqCst);
                state.record_done_rx
            })
        };
        let this = Arc::clone(self);
        lody_task_scope::spawn_named("runtime.notify_wait", async move {
            if let Some(mut rx) = wait_rx
                && !*rx.borrow()
                && tokio::time::timeout(std::time::Duration::from_secs(10), rx.changed())
                    .await
                    .is_err()
            {
                lody_telemetry::tracing::debug!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    request_id = %request_id,
                    "notifications.record_wait_before_resolve_ended"
                );
            }
            this.deliver_permission_resolved_for_turn(
                &workspace_id,
                &session_id,
                &turn_id,
                &request_id,
                &tool_call_id,
            )
            .await;
        });
    }

    async fn deliver_permission_resolved_for_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        request_id: &str,
        tool_call_id: &str,
    ) {
        // The backend resolution has no turn ID. An absent or ambiguous record
        // may be a stale completion for a reused request ID. Session metadata
        // cannot prove who received the original prompt, even with one member.
        let recorded = {
            let mut map = self.permission_recipients.lock();
            let Some(key) = find_permission_key(
                &map,
                workspace_id,
                session_id,
                turn_id,
                request_id,
                tool_call_id,
            ) else {
                return;
            };
            let removed = map.remove(&key);
            if let Some(ref rec) = removed {
                self.live_activity.mark_permission_request_resolved(
                    workspace_id,
                    session_id,
                    &permission_identity_key(turn_id, request_id, &rec.tool_call_id),
                );
            }
            removed
        };
        let Some(recorded) = recorded else { return };
        let recipient_user_id = recorded.user_id;
        let tool_call_id = recorded.tool_call_id;
        let Some(backend) = self.backend.as_ref().map(Arc::clone) else {
            return;
        };
        if backend.notifications().is_none() {
            return;
        }
        if self.is_workspace_encrypted(workspace_id) {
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
            if owner.as_deref() != Some(recipient_user_id.as_str()) {
                return;
            }
        }
        let request = PermissionResolutionRequest {
            workspace_id: workspace_id.clone(),
            session_id: SessionId(session_id.to_string()),
            user_id: UserId(recipient_user_id.clone()),
            request_id: request_id.to_string(),
            tool_call_id,
        };
        let res = tokio::task::spawn_blocking(move || {
            if let Some(port) = backend.notifications() {
                port.resolve_permission_requested(&request)
            } else {
                Ok(())
            }
        })
        .await;
        if let Ok(Err(err)) = res {
            lody_telemetry::tracing::debug!(
                session_id,
                request_id,
                error = %err,
                "notifications.resolve_permission_requested_failed"
            );
        }
        drop(
            self.live_activity
                .sync(workspace_id, &recipient_user_id, true)
                .await,
        );
    }
}

impl Drop for NotificationDispatcher {
    fn drop(&mut self) {
        self.live_activity.dispose();
    }
}

struct RecordDoneGuard(Option<watch::Sender<bool>>);

impl Drop for RecordDoneGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            tx.send_replace(true);
        }
    }
}

#[cfg(test)]
#[path = "notifications_tests.rs"]
mod tests;
