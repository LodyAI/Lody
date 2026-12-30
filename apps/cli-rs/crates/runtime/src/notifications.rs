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
}

impl PermissionKey {
    fn new(workspace_id: &WorkspaceId, session_id: &str, turn_id: &str, request_id: &str) -> Self {
        Self {
            workspace_id: workspace_id.0.clone(),
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            request_id: request_id.to_string(),
        }
    }
}

struct PendingPermissionState {
    tool_call_id: String,
    record_done_rx: watch::Receiver<bool>,
    resolved: Arc<AtomicBool>,
}

struct RecordedPermissionRecipient {
    user_id: String,
    tool_call_id: String,
}

fn permission_identity_key(turn_id: &str, request_id: &str, tool_call_id: &str) -> String {
    format!("{turn_id}\0{request_id}\0{tool_call_id}")
}

fn tool_call_matches(stored_tool_call_id: &str, tool_call_id: &str) -> bool {
    tool_call_id.is_empty() || stored_tool_call_id.is_empty() || stored_tool_call_id == tool_call_id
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
                .roost_read_raw_entries(workspace_id, session_id)
                .ok()?
                .into_iter()
                .rev()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(entry_id))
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
        tokio::spawn(async move {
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
            .mark_session_idle(workspace_id, session_id);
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
        let key = PermissionKey::new(&workspace_id, &session_id, &turn_id, &request_id);
        self.pending_permissions.lock().insert(
            key,
            PendingPermissionState {
                tool_call_id: tool_call_id.clone(),
                record_done_rx: rx,
                resolved: Arc::clone(&resolved),
            },
        );

        let this = Arc::clone(self);
        tokio::spawn(async move {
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
        let key = PermissionKey::new(workspace_id, session_id, turn_id, request_id);
        {
            let is_current = self
                .pending_permissions
                .lock()
                .get(&key)
                .is_none_or(|state| Arc::ptr_eq(&state.resolved, &resolved));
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
        }
        self.live_activity.mark_permission_request_pending(
            workspace_id,
            session_id,
            &permission_identity_key(turn_id, request_id, tool_call_id),
        );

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
        let key = PermissionKey::new(&workspace_id, &session_id, &turn_id, &request_id);
        let (pending, mismatch) = {
            let mut map = self.pending_permissions.lock();
            match map.get(&key) {
                Some(state) if !tool_call_matches(&state.tool_call_id, &tool_call_id) => {
                    (None, true)
                }
                Some(_) => (map.remove(&key), false),
                None => (None, false),
            }
        };
        if mismatch {
            return;
        }
        let wait_rx = pending.map(|state| {
            state.resolved.store(true, Ordering::SeqCst);
            state.record_done_rx
        });
        let this = Arc::clone(self);
        tokio::spawn(async move {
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
        let key = PermissionKey::new(workspace_id, session_id, turn_id, request_id);
        // The backend resolution has no turn ID. An absent record may be a
        // stale completion for a reused request ID. Session metadata cannot
        // prove who received the original prompt, even if it has one member.
        let recorded = {
            let mut map = self.permission_recipients.lock();
            if !map
                .get(&key)
                .is_some_and(|rec| tool_call_matches(&rec.tool_call_id, tool_call_id))
            {
                return;
            }
            map.remove(&key)
        };
        let Some(recorded) = recorded else { return };
        let recipient_user_id = recorded.user_id;
        let tool_call_id = recorded.tool_call_id;
        self.live_activity.mark_permission_request_resolved(
            workspace_id,
            session_id,
            &permission_identity_key(turn_id, request_id, &tool_call_id),
        );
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
mod tests {
    use super::*;
    use crate::test_support::NoopProjects;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        CloudNotificationPort, ControlPlanePort, DataPlanePushSink, DataPlaneRoom,
        MachineAccessCheck, MachineAccessDecision, PortResult, ProfileId, StreamsSyncToken,
        WellKnownDiscoveryDocument,
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn bot_previews_only_include_explicit_replies() {
        let bot = serde_json::Map::from_iter([("bot".into(), json!({"version": 1}))]);
        let preview = |meta, entry| {
            build_notification_presentation(meta, "turn", None, Some(entry), None).reply_preview
        };
        let silent = json!({"role":"assistant","items":[{"type":"text","text":"Private notes"}]});
        assert_eq!(preview(&bot, &silent), None);

        let mixed = json!({"role":"assistant","items":[
            {"type":"bot_message","id":"first","body":"Checking"},
            {"type":"bot_message","id":"last","body":"Ready\nfor review"},
            {"type":"bot_message","id":"  ","body":"Invalid bubble"},
            {"type":"text","text":"Ordinary assistant text"}
        ]});
        assert_eq!(preview(&bot, &mixed).as_deref(), Some("Ready for review"));
        assert_eq!(
            preview(&serde_json::Map::new(), &mixed).as_deref(),
            Some("Ordinary assistant text")
        );
    }

    #[derive(Default)]
    struct RecordingNotifications {
        completed: Mutex<Vec<TurnOutcomeNotificationRequest>>,
        perm_recorded: Mutex<Vec<PermissionNotificationRequest>>,
        perm_notified: Mutex<Vec<PermissionNotificationRequest>>,
        perm_resolved: Mutex<Vec<PermissionResolutionRequest>>,
        live_activity: Mutex<Vec<lody_ports::LiveActivitySummaryRequest>>,
        order: Mutex<Vec<String>>,
        record_gate: Mutex<Option<std::sync::Arc<std::sync::Barrier>>>,
    }

    impl CloudNotificationPort for RecordingNotifications {
        fn notify_session_completed(
            &self,
            request: &TurnOutcomeNotificationRequest,
        ) -> PortResult<()> {
            self.order.lock().push("completed".to_string());
            self.completed.lock().push(request.clone());
            Ok(())
        }
        fn notify_permission_requested(
            &self,
            request: &PermissionNotificationRequest,
        ) -> PortResult<()> {
            self.order.lock().push("perm_notify".to_string());
            self.perm_notified.lock().push(request.clone());
            Ok(())
        }
        fn record_permission_requested(
            &self,
            request: &PermissionNotificationRequest,
        ) -> PortResult<()> {
            self.order.lock().push("perm_record".to_string());
            self.perm_recorded.lock().push(request.clone());
            let gate = self.record_gate.lock().clone();
            if let Some(barrier) = gate {
                barrier.wait();
            }
            Ok(())
        }
        fn resolve_permission_requested(
            &self,
            request: &PermissionResolutionRequest,
        ) -> PortResult<()> {
            self.order.lock().push("perm_resolve".to_string());
            self.perm_resolved.lock().push(request.clone());
            Ok(())
        }
        fn sync_live_activity_summary(
            &self,
            request: &lody_ports::LiveActivitySummaryRequest,
        ) -> PortResult<lody_ports::LiveActivitySyncResult> {
            self.order.lock().push("live_activity".to_string());
            self.live_activity.lock().push(request.clone());
            Ok(lody_ports::LiveActivitySyncResult::sent(false))
        }
    }

    #[derive(Default)]
    struct StubInbox {
        active_ops: Mutex<Vec<lody_ports::StoredOperationRecord>>,
        pending_receipts: Mutex<Vec<lody_ports::StoredOperationRecord>>,
    }

    impl InboxStorePort for StubInbox {
        fn admit_turn(
            &self,
            _: &lody_ports::AdmittedTurnInput,
        ) -> PortResult<lody_ports::AdmissionVerdict> {
            Ok(lody_ports::AdmissionVerdict::Admitted)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &lody_ports::TurnId,
            _: lody_ports::SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
            Ok(None)
        }
        fn record_delegated_result(
            &self,
            _: &lody_ports::DelegatedResultRecord,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
        fn list_active_operations(&self) -> PortResult<Vec<lody_ports::StoredOperationRecord>> {
            Ok(self.active_ops.lock().clone())
        }
        fn pending_operation_receipts(
            &self,
            workspace_id: &WorkspaceId,
            owner_machine_id: &str,
        ) -> PortResult<Vec<lody_ports::StoredOperationRecord>> {
            Ok(self
                .pending_receipts
                .lock()
                .iter()
                .filter(|op| {
                    op.workspace_id == workspace_id.0 && op.owner_machine_id == owner_machine_id
                })
                .cloned()
                .collect())
        }
    }

    struct FixedClock(u64);
    impl ClockPort for FixedClock {
        fn now_epoch_ms(&self) -> lody_ports::EpochMs {
            lody_ports::EpochMs(self.0)
        }
        fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
            lody_ports::MonotonicMs(self.0)
        }
        fn now_iso_utc(&self) -> String {
            "2026-12-23T00:00:00.000Z".to_string()
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        owner_user_id: Option<UserId>,
        notifications: Arc<RecordingNotifications>,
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
            Some(self.notifications.as_ref())
        }
    }

    struct StubRemoteSync {
        desktop_open: AtomicBool,
    }

    impl DataPlanePushSink for StubRemoteSync {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    impl RemoteSyncHandle for StubRemoteSync {
        fn shutdown(&self) {}
        fn is_recipient_desktop_open(&self, _user_id: &str) -> bool {
            self.desktop_open.load(Ordering::SeqCst)
        }
    }

    struct StubEngine {
        inner: lody_engine::RepoEngineClient,
        encrypted_workspaces: Mutex<std::collections::BTreeSet<String>>,
    }

    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            self.inner.is_connected()
        }
        fn read_workspace_security_mode(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            if self.encrypted_workspaces.lock().contains(&workspace_id.0) {
                Ok(WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "07".repeat(32),
                })
            } else {
                self.inner.read_workspace_security_mode(workspace_id)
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

    struct TestDispatcherHarness {
        dispatcher: Arc<NotificationDispatcher>,
        hub: Arc<lody_engine::LoroEngineHub>,
        stub_engine: Arc<StubEngine>,
        inbox: Arc<StubInbox>,
        recorded: Arc<RecordingNotifications>,
        remote_sync: Arc<StubRemoteSync>,
    }

    fn make_test_dispatcher(
        owner_user_id: Option<&str>,
        desktop_open: bool,
    ) -> TestDispatcherHarness {
        let hub = lody_engine::LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
        let stub_engine = Arc::new(StubEngine {
            inner: lody_engine::RepoEngineClient::new(Arc::clone(&hub)),
            encrypted_workspaces: Mutex::new(std::collections::BTreeSet::new()),
        });
        let engine: Arc<dyn EnginePort> = Arc::clone(&stub_engine) as Arc<dyn EnginePort>;
        let data_plane: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
        let inbox = Arc::new(StubInbox::default());
        let notifications = Arc::new(RecordingNotifications::default());
        let profile = BackendProfile {
            profile_id: ProfileId("test".into()),
            server_origin: "http://127.0.0.1:1".into(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "test".into(),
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
            owner_user_id: owner_user_id.map(|u| UserId(u.to_string())),
            notifications: Arc::clone(&notifications),
        });
        let remote_sync = Arc::new(StubRemoteSync {
            desktop_open: AtomicBool::new(desktop_open),
        });
        let dispatcher = Arc::new(NotificationDispatcher::new(
            engine,
            Arc::new(NoopProjects),
            Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            MachineId("m-1".into()),
            Arc::new(FixedClock(1_700_000_000_000)),
            Some(backend),
            data_plane,
            Arc::new(RwLock::new(None)),
            Arc::new(RwLock::new(Some(
                Arc::clone(&remote_sync) as Arc<dyn RemoteSyncHandle>
            ))),
            None,
        ));
        TestDispatcherHarness {
            dispatcher,
            hub,
            stub_engine,
            inbox,
            recorded: notifications,
            remote_sync,
        }
    }

    #[test]
    fn turn_outcome_suppression_rules_match_ts() {
        let human = json!({ "id": "t1", "role": "user", "userId": "u1" });
        // Missing input history entry -> unknown audience -> never notifies.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t1",
                None,
                TurnOutcome::Completed,
                false,
                false,
                false
            ),
            None
        );
        // Cancelled turn never notifies.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t1",
                Some(&human),
                TurnOutcome::Canceled,
                false,
                false,
                false
            ),
            None
        );
        // Deleted/archived session never notifies.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t1",
                Some(&human),
                TurnOutcome::Completed,
                false,
                true,
                false
            ),
            None
        );
        // Interrupted turn maps to Unknown.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t1",
                Some(&human),
                TurnOutcome::Completed,
                true,
                false,
                false
            ),
            Some(NotificationOutcome::Unknown)
        );
        // Automation turn suppressed by prefix or inputConfig.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "automation:run-1",
                Some(&human),
                TurnOutcome::Completed,
                false,
                false,
                false
            ),
            None
        );
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t2",
                Some(&json!({ "inputConfig": { "_lodyAutomation": { "id": "a1" } } })),
                TurnOutcome::Completed,
                false,
                false,
                false
            ),
            None
        );
        // Child/delegated session (author.kind == "agent") suppressed unless _lodyStandaloneCreate.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t3",
                Some(&json!({ "author": { "kind": "agent", "sessionId": "parent" } })),
                TurnOutcome::Completed,
                false,
                false,
                false
            ),
            None
        );
        assert_eq!(
            evaluate_turn_notification_outcome(
                "t4",
                Some(&json!({
                    "author": { "kind": "agent", "sessionId": "parent" },
                    "inputConfig": { "_lodyStandaloneCreate": true }
                })),
                TurnOutcome::Completed,
                false,
                false,
                false
            ),
            Some(NotificationOutcome::Succeeded)
        );
        // Scheduled turn with human/no author notifies normally.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "schedule:s1:r1",
                Some(
                    &json!({ "scheduleRun": { "scheduleId": "s1", "turnId": "schedule:s1:r1", "title": "Nightly" } })
                ),
                TurnOutcome::Failed,
                false,
                false,
                false
            ),
            Some(NotificationOutcome::Failed)
        );
    }

    #[tokio::test]
    async fn desktop_foreground_skips_mobile_push_but_still_records_and_resolves_permission() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            remote_sync,
            ..
        } = make_test_dispatcher(Some("user-1"), true);
        let ws = WorkspaceId("ws-plain".into());
        let sid = "sess-1";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
                ("title".into(), json!("Refactor auth")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "turn-1".into(),
                user_id: "user-1".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "please fix".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-1".into(),
                user_turn_id: "turn-1".into(),
                timestamp: "2026-12-23T00:00:01Z".into(),
                started_at: 1000,
                model_info: None,
            },
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "asst-1".into(),
                text: "Done fixing auth.".into(),
            },
        )
        .unwrap();

        // Desktop is open -> completion push skipped, permission inbox recorded, permission push skipped,
        // while silent Live Activity summary still syncs.
        dispatcher
            .deliver_turn_outcome(&ws, sid, "turn-1", "asst-1", TurnOutcome::Completed, false)
            .await;
        assert!(recorded.completed.lock().is_empty());
        assert!(
            !recorded.live_activity.lock().is_empty(),
            "Live Activity summary must still sync when desktop is open"
        );

        let (tx, _rx) = watch::channel(false);
        dispatcher
            .deliver_permission_requested(
                &ws,
                sid,
                "turn-1",
                "asst-1",
                "req-1",
                "tc-1",
                Some("AskUserQuestion"),
                tx,
                Arc::new(AtomicBool::new(false)),
            )
            .await;
        assert_eq!(recorded.perm_recorded.lock().len(), 1);
        assert_eq!(
            recorded.perm_recorded.lock()[0].request_kind.as_deref(),
            Some("ask_user_question")
        );
        assert!(recorded.perm_notified.lock().is_empty());

        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-1")
            .await;
        assert_eq!(recorded.perm_resolved.lock().len(), 1);

        // Desktop closes -> completion push and permission push are both delivered with presentation.
        remote_sync.desktop_open.store(false, Ordering::SeqCst);
        dispatcher
            .deliver_turn_outcome(&ws, sid, "turn-1", "asst-1", TurnOutcome::Completed, false)
            .await;
        let completed = recorded.completed.lock();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].outcome, NotificationOutcome::Succeeded);
        let pres = completed[0].presentation.as_ref().expect("presentation");
        assert_eq!(pres.conversation_title.as_deref(), Some("Refactor auth"));
        assert_eq!(pres.reply_preview.as_deref(), Some("Done fixing auth."));
    }

    #[tokio::test]
    async fn encrypted_workspace_gates_on_owner_and_omits_plaintext_titles_and_previews() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            stub_engine,
            recorded,
            ..
        } = make_test_dispatcher(Some("owner-1"), false);
        let ws = WorkspaceId("ws-e2ee".into());
        stub_engine.encrypted_workspaces.lock().insert(ws.0.clone());
        let sid = "sess-secret";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("other-user")),
                ("title".into(), json!("TOP SECRET TITLE")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-other".into(),
                user_id: "other-user".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "secret prompt".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();

        // Non-owner recipient in encrypted workspace: nothing sent.
        dispatcher
            .deliver_turn_outcome(&ws, sid, "t-other", "", TurnOutcome::Completed, false)
            .await;
        let (tx, _rx) = watch::channel(false);
        dispatcher
            .deliver_permission_requested(
                &ws,
                sid,
                "t-other",
                "",
                "req-other",
                "tc-1",
                Some("/secret/file.rs"),
                tx,
                Arc::new(AtomicBool::new(false)),
            )
            .await;
        assert!(recorded.completed.lock().is_empty());
        assert!(recorded.perm_recorded.lock().is_empty());
        assert!(recorded.perm_notified.lock().is_empty());

        // Owner recipient in encrypted workspace: sent, but ZERO plaintext titles/previews/file names.
        let sid_own = "sess-owner";
        hub.create_loro_session_meta(
            &ws,
            sid_own,
            &BTreeMap::from([
                ("id".into(), json!(sid_own)),
                ("userId".into(), json!("owner-1")),
                ("title".into(), json!("TOP SECRET TITLE")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid_own,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-own".into(),
                user_id: "owner-1".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "owner secret prompt".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid_own,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-secret".into(),
                user_turn_id: "t-own".into(),
                timestamp: "2026-12-23T00:00:01Z".into(),
                started_at: 1000,
                model_info: None,
            },
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid_own,
            false,
            &lody_ports::LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "asst-secret".into(),
                text: "SECRET REPLY BODY".into(),
            },
        )
        .unwrap();

        dispatcher
            .deliver_turn_outcome(
                &ws,
                sid_own,
                "t-own",
                "asst-secret",
                TurnOutcome::Completed,
                false,
            )
            .await;
        {
            let completed = recorded.completed.lock();
            assert_eq!(completed.len(), 1);
            assert!(
                completed[0].presentation.is_none(),
                "encrypted workspace must never send plaintext presentation/replyPreview/title"
            );
        }

        let (tx2, _rx2) = watch::channel(false);
        dispatcher
            .deliver_permission_requested(
                &ws,
                sid_own,
                "t-own",
                "asst-secret",
                "req-own",
                "tc-secret",
                Some("/secret/password.txt"),
                tx2,
                Arc::new(AtomicBool::new(false)),
            )
            .await;
        let rec = &recorded.perm_recorded.lock()[0];
        assert!(rec.session_title.is_none());
        assert!(rec.tool_title.is_none());
        assert!(rec.presentation.is_none());
        let notif = &recorded.perm_notified.lock()[0];
        assert!(notif.session_title.is_none());
        assert!(notif.tool_title.is_none());
        assert!(notif.presentation.is_none());
    }

    #[tokio::test]
    async fn roost_session_reads_roost_history_and_missing_input_is_unknown_audience() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-1"), false);
        let ws = WorkspaceId("ws-roost-notif".into());
        let sid = "sess-roost";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
                ("title".into(), json!("Roost task")),
                ("historyBackend".into(), json!("roost")),
            ]),
        )
        .unwrap();

        // 1. Missing user entry -> unknown audience -> must NOT notify.
        dispatcher
            .deliver_turn_outcome(&ws, sid, "missing-turn", "", TurnOutcome::Completed, false)
            .await;
        assert!(
            recorded.completed.lock().is_empty(),
            "missing user entry must be treated as unknown audience and not notify"
        );

        // 2. Child-agent turn in Roost history -> must NOT notify.
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({
                "id": "roost-agent-turn",
                "role": "user",
                "userId": "user-1",
                "author": { "kind": "agent", "sessionId": "parent-sess" },
                "items": [{ "type": "text", "text": "delegated" }]
            }),
        )
        .unwrap();
        dispatcher
            .deliver_turn_outcome(
                &ws,
                sid,
                "roost-agent-turn",
                "",
                TurnOutcome::Completed,
                false,
            )
            .await;
        assert!(
            recorded.completed.lock().is_empty(),
            "child-agent turn in Roost history must not notify"
        );

        // 3. Human turn + assistant reply in Roost history -> notifies WITH replyPreview.
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({
                "id": "roost-human-turn",
                "role": "user",
                "userId": "user-1",
                "items": [{ "type": "text", "text": "hi" }]
            }),
        )
        .unwrap();
        hub.roost_upsert_raw_entry(
            &ws,
            sid,
            &json!({
                "id": "roost-asst-1",
                "role": "assistant",
                "items": [{ "type": "text", "text": "Roost reply excerpt" }]
            }),
        )
        .unwrap();
        dispatcher
            .deliver_turn_outcome(
                &ws,
                sid,
                "roost-human-turn",
                "roost-asst-1",
                TurnOutcome::Completed,
                false,
            )
            .await;
        let completed = recorded.completed.lock();
        assert_eq!(completed.len(), 1);
        assert_eq!(
            completed[0]
                .presentation
                .as_ref()
                .and_then(|p| p.reply_preview.as_deref()),
            Some("Roost reply excerpt")
        );
    }

    #[tokio::test]
    async fn desktop_terminal_notification_publishes_meta_notification_id_when_desktop_open() {
        let hub = lody_engine::LoroEngineHub::in_memory(MachineId("m-1".into()));
        let stub_engine = Arc::new(StubEngine {
            inner: lody_engine::RepoEngineClient::new(Arc::clone(&hub)),
            encrypted_workspaces: Mutex::new(std::collections::BTreeSet::new()),
        });
        let remote_sync = Arc::new(StubRemoteSync {
            desktop_open: AtomicBool::new(true),
        });
        // Run with backend = None (offline / local-only) AND desktop_open = true.
        let dispatcher = Arc::new(NotificationDispatcher::new(
            Arc::clone(&stub_engine) as Arc<dyn EnginePort>,
            Arc::new(NoopProjects),
            Arc::new(StubInbox::default()),
            MachineId("m-1".into()),
            Arc::new(FixedClock(1_700_000_000_000)),
            None,
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            Arc::new(RwLock::new(None)),
            Arc::new(RwLock::new(Some(
                Arc::clone(&remote_sync) as Arc<dyn RemoteSyncHandle>
            ))),
            None,
        ));
        let ws = WorkspaceId("ws-desktop-notif".into());
        let sid = "sess-desktop";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
                ("title".into(), json!("Desktop task")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-desk".into(),
                user_id: "user-1".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "go".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-desk".into(),
                user_turn_id: "t-desk".into(),
                timestamp: "2026-12-23T00:00:01Z".into(),
                started_at: 1000,
                model_info: None,
            },
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "asst-desk".into(),
                text: "Sensitive reply text must not appear in desktop projection".into(),
            },
        )
        .unwrap();

        dispatcher
            .deliver_turn_outcome(
                &ws,
                sid,
                "t-desk",
                "asst-desk",
                TurnOutcome::Completed,
                false,
            )
            .await;

        let notif = hub
            .read_terminal_notification(&ws, sid)
            .unwrap()
            .expect("control doc notification map");
        let notif_id = notif
            .get("id")
            .and_then(Value::as_str)
            .expect("notification id");
        assert!(
            uuid::Uuid::parse_str(notif_id).is_ok(),
            "terminal notification id must be a UUID"
        );
        assert_eq!(
            notif.get("recipientId").and_then(Value::as_str),
            Some("user-1")
        );
        assert_eq!(notif.get("turnId").and_then(Value::as_str), Some("t-desk"));
        assert_eq!(
            notif.get("outcome").and_then(Value::as_str),
            Some("succeeded")
        );
        assert_eq!(
            notif.get("createdAt").and_then(Value::as_u64),
            Some(1_700_000_000_000)
        );
        let pres = notif
            .get("presentation")
            .and_then(Value::as_object)
            .expect("presentation");
        assert_eq!(
            pres.get("conversationTitle").and_then(Value::as_str),
            Some("Desktop task")
        );
        assert!(
            !pres.contains_key("replyPreview"),
            "desktop terminal notification projection must omit replyPreview"
        );

        let meta = hub
            .read_session_meta_fields_map(&ws, sid)
            .unwrap()
            .expect("meta");
        assert_eq!(
            meta.get("notificationId").and_then(Value::as_str),
            Some(notif_id),
            "SessionMeta.notificationId must match the control doc notification id"
        );
    }

    #[tokio::test]
    async fn permission_resolution_uses_request_recipient_when_different_from_session_owner() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("owner-1"), false);
        let ws = WorkspaceId("ws-member-perm".into());
        let sid = "sess-shared";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("owner-1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-member".into(),
                user_id: "member-2".into(),
                author: None,
                status: "processing".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "run cmd".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();
        let (tx, _rx) = watch::channel(false);
        dispatcher
            .deliver_permission_requested(
                &ws,
                sid,
                "t-member",
                "",
                "req-member",
                "tc-1",
                Some("Shell"),
                tx,
                Arc::new(AtomicBool::new(false)),
            )
            .await;
        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "t-member", "req-member", "tc-1")
            .await;
        assert_eq!(recorded.perm_recorded.lock()[0].user_id.0, "member-2");
        assert_eq!(
            recorded.perm_resolved.lock()[0].user_id.0,
            "member-2",
            "resolvePermissionRequested must target the recipient used for the request"
        );
    }

    fn sample_operation(ws: &str, sid: &str, op_id: &str) -> lody_ports::StoredOperationRecord {
        lody_ports::StoredOperationRecord {
            workspace_id: ws.to_string(),
            owner_machine_id: "m-1".to_string(),
            requester_session_id: sid.to_string(),
            requester_user_id: "user-1".to_string(),
            operation_id: op_id.to_string(),
            kind: lody_ports::OperationKind::SessionCreate,
            fingerprint: "fp-1".to_string(),
            canonical_command_json: "{}".to_string(),
            frozen_config_json: "{}".to_string(),
            initiator_chain_depth: 0,
            created_at: "2026-12-23T00:00:00Z".to_string(),
            deadline_at: "2026-12-23T12:00:00Z".to_string(),
            state: lody_ports::OperationState::Active,
            items: Vec::new(),
            completion_json: None,
            finished_at: None,
        }
    }

    #[tokio::test]
    async fn delegated_work_holds_back_success_until_final_inbox_turn_while_failure_alerts_immediately()
     {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            inbox,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-1"), false);
        let ws = WorkspaceId("ws-delegated".into());
        let sid = "sess-parent";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
                ("title".into(), json!("Parent task")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-human-1".into(),
                user_id: "user-1".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "delegate this".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();

        // Active delegated operation -> success must be held back.
        inbox
            .active_ops
            .lock()
            .push(sample_operation(&ws.0, sid, "op-1"));
        dispatcher
            .deliver_turn_outcome(&ws, sid, "t-human-1", "", TurnOutcome::Completed, false)
            .await;
        assert!(
            recorded.completed.lock().is_empty(),
            "success must be held back while delegated operation is active"
        );

        // Failure still alerts immediately even with active delegated operation.
        dispatcher
            .deliver_turn_outcome(&ws, sid, "t-human-1", "", TurnOutcome::Failed, false)
            .await;
        assert_eq!(recorded.completed.lock().len(), 1);
        assert_eq!(
            recorded.completed.lock()[0].outcome,
            NotificationOutcome::Failed
        );
        recorded.completed.lock().clear();

        // Operation finishes, receipt is delivered as `inbox-...` turn with author.kind == "system".
        inbox.active_ops.lock().clear();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "inbox-op-1".into(),
                user_id: "user-1".into(),
                author: Some(json!({ "v": 1, "kind": "system" })),
                status: "handled".into(),
                timestamp: "2026-12-23T00:01:00Z".into(),
                text: "delegated result".into(),
                items: None,
                input_config: json!({ "chainDepth": 0 }),
            },
        )
        .unwrap();
        dispatcher
            .deliver_turn_outcome(&ws, sid, "inbox-op-1", "", TurnOutcome::Completed, false)
            .await;
        assert_eq!(
            recorded.completed.lock().len(),
            1,
            "final inbox continuation turn must notify for the original human request"
        );
        assert_eq!(
            recorded.completed.lock()[0].outcome,
            NotificationOutcome::Succeeded
        );
    }

    #[tokio::test]
    async fn answered_permission_before_notify_skips_mobile_push() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-1"), false);
        let ws = WorkspaceId("ws-answered-perm".into());
        let sid = "sess-perm";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-perm".into(),
                user_id: "user-1".into(),
                author: None,
                status: "processing".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "run".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();

        let barrier = Arc::new(std::sync::Barrier::new(2));
        *recorded.record_gate.lock() = Some(Arc::clone(&barrier));
        dispatcher.spawn_permission_requested(
            ws.clone(),
            sid.to_string(),
            "t-perm".into(),
            String::new(),
            "req-fast".into(),
            "tc-1".into(),
            Some("Shell".into()),
        );
        // Wait until record_permission_requested has started, then answer immediately before notify runs.
        for _ in 0..100 {
            if !recorded.perm_recorded.lock().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        dispatcher.spawn_permission_resolved_for_turn(
            ws.clone(),
            sid.to_string(),
            "t-perm".into(),
            "req-fast".into(),
            "tc-1".into(),
        );
        // Unblock record_permission_requested now that the user already answered.
        tokio::task::spawn_blocking(move || barrier.wait())
            .await
            .unwrap();
        for _ in 0..100 {
            if !recorded.perm_resolved.lock().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(
            recorded.perm_notified.lock().is_empty(),
            "answered permission must not send mobile push after record completes"
        );
    }

    #[tokio::test]
    async fn uses_workspace_slug_from_catalog_and_falls_back_to_workspace_id() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-1"), false);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("workspace-catalog.json"),
            json!({
                "workspaces": [
                    { "workspaceId": "ws-with-slug", "slug": "my-team-slug" }
                ]
            })
            .to_string(),
        )
        .unwrap();
        dispatcher.set_data_dir(Some(dir.path().to_path_buf()));

        let ws_slug = WorkspaceId("ws-with-slug".into());
        let sid = "sess-slug";
        hub.create_loro_session_meta(
            &ws_slug,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws_slug,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-slug".into(),
                user_id: "user-1".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "go".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();

        dispatcher
            .deliver_turn_outcome(&ws_slug, sid, "t-slug", "", TurnOutcome::Completed, false)
            .await;
        assert_eq!(
            recorded.completed.lock()[0].workspace_slug,
            "my-team-slug",
            "workspaceSlug must come from workspace-catalog.json when available"
        );

        let ws_fallback = WorkspaceId("ws-no-slug".into());
        hub.create_loro_session_meta(
            &ws_fallback,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws_fallback,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t-fb".into(),
                user_id: "user-1".into(),
                author: None,
                status: "handled".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "go".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();
        dispatcher
            .deliver_turn_outcome(&ws_fallback, sid, "t-fb", "", TurnOutcome::Completed, false)
            .await;
        assert_eq!(
            recorded.completed.lock()[1].workspace_slug,
            "ws-no-slug",
            "workspaceSlug must fall back to workspaceId when absent from catalog"
        );
    }

    #[tokio::test]
    async fn same_request_id_across_sessions_and_workspaces_stays_isolated() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-a"), false);
        let ws_a = WorkspaceId("ws-a".into());
        let ws_b = WorkspaceId("ws-b".into());
        for (ws, sid, uid, tid) in [
            (&ws_a, "sess-1", "user-a", "t-1"),
            (&ws_a, "sess-2", "user-b", "t-2"),
            (&ws_b, "sess-1", "user-c", "t-3"),
        ] {
            hub.create_loro_session_meta(
                ws,
                sid,
                &BTreeMap::from([("id".into(), json!(sid)), ("userId".into(), json!(uid))]),
            )
            .unwrap();
            hub.mutate_loro_session_doc(
                ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                    turn_id: tid.into(),
                    user_id: uid.into(),
                    author: None,
                    status: "processing".into(),
                    timestamp: "2026-12-23T00:00:00Z".into(),
                    text: "run".into(),
                    items: None,
                    input_config: json!({}),
                },
            )
            .unwrap();
        }
        for (ws, sid, tid, tcid) in [
            (&ws_a, "sess-1", "t-1", "tc-1"),
            (&ws_a, "sess-2", "t-2", "tc-2"),
            (&ws_b, "sess-1", "t-3", "tc-3"),
        ] {
            let (tx, _rx) = watch::channel(false);
            dispatcher
                .deliver_permission_requested(
                    ws,
                    sid,
                    tid,
                    "",
                    "req-dup",
                    tcid,
                    Some("Shell"),
                    tx,
                    Arc::new(AtomicBool::new(false)),
                )
                .await;
        }

        dispatcher
            .deliver_permission_resolved_for_turn(&ws_a, "sess-1", "t-1", "req-dup", "tc-1")
            .await;
        dispatcher
            .deliver_permission_resolved_for_turn(&ws_a, "sess-2", "t-2", "req-dup", "tc-2")
            .await;
        dispatcher
            .deliver_permission_resolved_for_turn(&ws_b, "sess-1", "t-3", "req-dup", "tc-3")
            .await;

        let resolved: Vec<(String, String, String)> = recorded
            .perm_resolved
            .lock()
            .iter()
            .map(|r| {
                (
                    r.workspace_id.0.clone(),
                    r.session_id.0.clone(),
                    r.user_id.0.clone(),
                )
            })
            .collect();
        assert_eq!(
            resolved,
            vec![
                ("ws-a".into(), "sess-1".into(), "user-a".into()),
                ("ws-a".into(), "sess-2".into(), "user-b".into()),
                ("ws-b".into(), "sess-1".into(), "user-c".into()),
            ]
        );
    }

    #[tokio::test]
    async fn stale_turn_or_tool_call_resolve_does_not_clear_newer_permission() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-1"), false);
        let ws = WorkspaceId("ws-turn-bind".into());
        let sid = "sess-1";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "turn-2".into(),
                user_id: "user-1".into(),
                author: None,
                status: "processing".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "run".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();

        let (tx, _rx) = watch::channel(false);
        dispatcher
            .deliver_permission_requested(
                &ws,
                sid,
                "turn-2",
                "",
                "req-1",
                "tc-2",
                Some("Shell"),
                tx,
                Arc::new(AtomicBool::new(false)),
            )
            .await;

        // Wrong turn or wrong tool_call_id must NOT clear the active permission.
        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-2")
            .await;
        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-1", "tc-1")
            .await;
        assert!(recorded.perm_resolved.lock().is_empty());

        // Matching identity clears it cleanly.
        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-1", "tc-2")
            .await;
        assert_eq!(recorded.perm_resolved.lock().len(), 1);
        assert_eq!(recorded.perm_resolved.lock()[0].tool_call_id, "tc-2");
        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-1", "tc-2")
            .await;
        assert_eq!(recorded.perm_resolved.lock().len(), 1);
    }

    #[tokio::test]
    async fn two_permissions_in_same_session_keep_live_activity_permission_until_both_resolved() {
        let TestDispatcherHarness {
            dispatcher,
            hub,
            recorded,
            ..
        } = make_test_dispatcher(Some("user-1"), false);
        let ws = WorkspaceId("ws-two-perms".into());
        let sid = "sess-1";
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("userId".into(), json!("user-1")),
                ("status".into(), json!({ "type": "running" })),
                ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
            ]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "turn-1".into(),
                user_id: "user-1".into(),
                author: None,
                status: "processing".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "run".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();

        for (req_id, tcid) in [("req-1", "tc-1"), ("req-2", "tc-2")] {
            let (tx, _rx) = watch::channel(false);
            dispatcher
                .deliver_permission_requested(
                    &ws,
                    sid,
                    "turn-1",
                    "",
                    req_id,
                    tcid,
                    Some("Shell"),
                    tx,
                    Arc::new(AtomicBool::new(false)),
                )
                .await;
        }
        assert_eq!(
            recorded
                .live_activity
                .lock()
                .last()
                .unwrap()
                .status_counts
                .permission,
            1
        );

        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-1")
            .await;
        assert_eq!(
            recorded
                .live_activity
                .lock()
                .last()
                .unwrap()
                .status_counts
                .permission,
            1,
            "resolving one approval must not clear another pending approval in the same session"
        );

        dispatcher
            .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-2", "tc-2")
            .await;
        assert_eq!(
            recorded
                .live_activity
                .lock()
                .last()
                .unwrap()
                .status_counts
                .permission,
            0
        );
    }
}
