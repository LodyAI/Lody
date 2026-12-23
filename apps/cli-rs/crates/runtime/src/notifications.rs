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
    BackendPort, DataPlaneSyncPort, EnginePort, NotificationOutcome, NotificationPresentation,
    PermissionNotificationRequest, PermissionResolutionRequest, ProjectStorePort, RemoteSyncHandle,
    SessionId, TurnOutcomeNotificationRequest, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;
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

/// Extracts the last non-empty top-level `text` item of an assistant history entry,
/// truncated to 200 characters (matching TS `notificationReplyPreview`).
pub(crate) fn notification_reply_preview(assistant_entry: &Value) -> Option<String> {
    if assistant_entry.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let items = assistant_entry.get("items").and_then(Value::as_array)?;
    for item in items.iter().rev() {
        if item.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        if let Some(preview) = notification_label(
            item.get("text").and_then(Value::as_str),
            MAX_REPLY_PREVIEW_CHARS,
        ) {
            return Some(preview);
        }
    }
    None
}

/// Evaluates whether a terminal turn should emit a mobile push notification, matching
/// TS `projectTurnAttention` + `turnNotificationAudience` + `resolveEffectiveTurnAudience`.
pub(crate) fn evaluate_turn_notification_outcome(
    turn_id: &str,
    user_entry: Option<&Value>,
    outcome: TurnOutcome,
    interrupted: bool,
    deleted_or_archived: bool,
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

    if let Some(entry) = user_entry {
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
        if !standalone_create {
            match entry.pointer("/author/kind").and_then(Value::as_str) {
                None | Some("human" | "user" | "external") => {}
                // Delegated child sessions (`agent`), `system`, or unknown author kinds
                // do not alert the human user.
                Some(_) => return None,
            }
        }
    }

    Some(notification_outcome)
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
        reply_preview: assistant_entry.and_then(notification_reply_preview),
    }
}

/// Coordinates best-effort background push notifications and permission inbox
/// lifecycle calls without ever blocking or failing a session turn.
pub(crate) struct NotificationDispatcher {
    engine: Arc<dyn EnginePort>,
    projects: Arc<dyn ProjectStorePort>,
    backend: Option<Arc<dyn BackendPort>>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    remote_sync: Arc<RwLock<Option<Arc<dyn RemoteSyncHandle>>>>,
    /// Per-`request_id` completion signal so `resolvePermissionRequested` runs
    /// strictly after `recordPermissionRequested` finishes.
    inflight_records: Arc<Mutex<BTreeMap<String, watch::Receiver<bool>>>>,
}

impl NotificationDispatcher {
    pub(crate) fn new(
        engine: Arc<dyn EnginePort>,
        projects: Arc<dyn ProjectStorePort>,
        backend: Option<Arc<dyn BackendPort>>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
        remote_sync: Arc<RwLock<Option<Arc<dyn RemoteSyncHandle>>>>,
    ) -> Self {
        Self {
            engine,
            projects,
            backend,
            data_plane,
            remote_sync,
            inflight_records: Arc::new(Mutex::new(BTreeMap::new())),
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

    /// Spawns a best-effort background task to send a turn completion/failure/interruption
    /// push notification after the turn slot has been released.
    pub(crate) fn spawn_turn_outcome(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        session_id: String,
        turn_id: String,
        assistant_id: String,
        outcome: TurnOutcome,
        interrupted: bool,
    ) {
        if self
            .backend
            .as_ref()
            .and_then(|b| b.notifications())
            .is_none()
        {
            return;
        }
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
        let deleted_or_archived = meta_map.as_ref().is_some_and(|m| {
            m.get("deleted").and_then(Value::as_bool) == Some(true)
                || m.get("isArchived").and_then(Value::as_bool) == Some(true)
        });
        let user_entry = self
            .data_plane
            .read_loro_session_history_entry(workspace_id, session_id, turn_id)
            .ok()
            .flatten();

        let Some(notification_outcome) = evaluate_turn_notification_outcome(
            turn_id,
            user_entry.as_ref(),
            outcome,
            interrupted,
            deleted_or_archived,
        ) else {
            return;
        };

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

        if self.is_recipient_desktop_open(&recipient_user_id) {
            lody_telemetry::tracing::debug!(
                session_id,
                "notifications.turn_outcome_skipped_desktop_open"
            );
            return;
        }

        // For encrypted workspaces, omit presentation so no plaintext title, project name,
        // or reply preview crosses the cloud boundary.
        let presentation = if encrypted {
            None
        } else {
            let assistant_entry = if assistant_id.is_empty() {
                None
            } else {
                self.data_plane
                    .read_loro_session_history_entry(workspace_id, session_id, assistant_id)
                    .ok()
                    .flatten()
            };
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

        let request = TurnOutcomeNotificationRequest {
            workspace_id: workspace_id.clone(),
            workspace_slug: workspace_id.0.clone(),
            session_id: SessionId(session_id.to_string()),
            user_id: UserId(recipient_user_id),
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
    }

    /// Spawns background tasks to record a permission/question in the server inbox
    /// and send the mobile push alert (unless the recipient's desktop is open).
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
        self.inflight_records.lock().insert(request_id.clone(), rx);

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
        let user_entry = self
            .data_plane
            .read_loro_session_history_entry(workspace_id, session_id, turn_id)
            .ok()
            .flatten();
        let assistant_entry = if assistant_id.is_empty() {
            None
        } else {
            self.data_plane
                .read_loro_session_history_entry(workspace_id, session_id, assistant_id)
                .ok()
                .flatten()
        };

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
            workspace_slug: workspace_id.0.clone(),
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

        // 2. Send mobile push unless recipient desktop is in the foreground.
        if self.is_recipient_desktop_open(&recipient_user_id) {
            lody_telemetry::tracing::debug!(
                session_id,
                request_id,
                "notifications.permission_push_skipped_desktop_open"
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
    }

    /// Spawns a background task to mark a permission/question notification resolved
    /// so it disappears once answered or cancelled.
    pub(crate) fn spawn_permission_resolved(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        session_id: String,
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
        let wait_rx = self.inflight_records.lock().remove(&request_id);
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
                    request_id = %request_id,
                    "notifications.record_wait_before_resolve_ended"
                );
            }
            this.deliver_permission_resolved(
                &workspace_id,
                &session_id,
                &request_id,
                &tool_call_id,
            )
            .await;
        });
    }

    async fn deliver_permission_resolved(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request_id: &str,
        tool_call_id: &str,
    ) {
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
        let Some(recipient_user_id) =
            Self::resolve_recipient_user_id(meta_map.as_ref(), None, None)
        else {
            return;
        };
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
            user_id: UserId(recipient_user_id),
            request_id: request_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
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
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        CloudNotificationPort, ControlPlanePort, DataPlanePushSink, DataPlaneRoom,
        MachineAccessCheck, MachineAccessDecision, PortResult, ProfileId, StreamsSyncToken,
        WellKnownDiscoveryDocument,
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Default)]
    struct RecordingNotifications {
        completed: Mutex<Vec<TurnOutcomeNotificationRequest>>,
        perm_recorded: Mutex<Vec<PermissionNotificationRequest>>,
        perm_notified: Mutex<Vec<PermissionNotificationRequest>>,
        perm_resolved: Mutex<Vec<PermissionResolutionRequest>>,
        order: Mutex<Vec<String>>,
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
        fn promote_next_queued_draft(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
            self.inner.promote_next_queued_draft(ws, sid)
        }
        fn set_message_queue_paused(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            paused: bool,
        ) -> PortResult<()> {
            self.inner.set_message_queue_paused(ws, sid, paused)
        }
        fn install_workspace_epoch_keys(
            &self,
            ws: &WorkspaceId,
            keys: &[lody_ports::EpochKeyMaterial],
        ) -> PortResult<()> {
            self.inner.install_workspace_epoch_keys(ws, keys)
        }
    }

    struct EmptyProjects;
    impl ProjectStorePort for EmptyProjects {
        fn list_projects(&self) -> PortResult<Vec<lody_ports::LocalProjectRecord>> {
            Ok(Vec::new())
        }
        fn get_project(
            &self,
            _: &lody_ports::LocalProjectId,
        ) -> PortResult<Option<lody_ports::LocalProjectRecord>> {
            Ok(None)
        }
        fn register_project(
            &self,
            _: &str,
            _: &std::path::Path,
        ) -> PortResult<lody_ports::LocalProjectRecord> {
            Err(lody_ports::PortError::capability_unavailable("projects"))
        }
        fn delete_project(
            &self,
            _: &lody_ports::LocalProjectId,
        ) -> PortResult<Option<lody_ports::LocalProjectRecord>> {
            Ok(None)
        }
    }

    struct TestDispatcherHarness {
        dispatcher: Arc<NotificationDispatcher>,
        hub: Arc<lody_engine::LoroEngineHub>,
        stub_engine: Arc<StubEngine>,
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
            Arc::new(EmptyProjects),
            Some(backend),
            data_plane,
            Arc::new(RwLock::new(Some(
                Arc::clone(&remote_sync) as Arc<dyn RemoteSyncHandle>
            ))),
        ));
        TestDispatcherHarness {
            dispatcher,
            hub,
            stub_engine,
            recorded: notifications,
            remote_sync,
        }
    }

    #[test]
    fn turn_outcome_suppression_rules_match_ts() {
        // Cancelled turn never notifies.
        assert_eq!(
            evaluate_turn_notification_outcome("t1", None, TurnOutcome::Canceled, false, false),
            None
        );
        // Deleted/archived session never notifies.
        assert_eq!(
            evaluate_turn_notification_outcome("t1", None, TurnOutcome::Completed, false, true),
            None
        );
        // Interrupted turn maps to Unknown.
        assert_eq!(
            evaluate_turn_notification_outcome("t1", None, TurnOutcome::Completed, true, false),
            Some(NotificationOutcome::Unknown)
        );
        // Automation turn suppressed by prefix or inputConfig.
        assert_eq!(
            evaluate_turn_notification_outcome(
                "automation:run-1",
                None,
                TurnOutcome::Completed,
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

        // Desktop is open -> completion push skipped, permission inbox recorded, permission push skipped.
        dispatcher
            .deliver_turn_outcome(&ws, sid, "turn-1", "asst-1", TurnOutcome::Completed, false)
            .await;
        assert!(recorded.completed.lock().is_empty());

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
            )
            .await;
        assert_eq!(recorded.perm_recorded.lock().len(), 1);
        assert_eq!(
            recorded.perm_recorded.lock()[0].request_kind.as_deref(),
            Some("ask_user_question")
        );
        assert!(recorded.perm_notified.lock().is_empty());

        dispatcher
            .deliver_permission_resolved(&ws, sid, "req-1", "tc-1")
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
}
