use crate::DaemonRuntime;
use crate::mcp_session_read_helpers::*;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_app::{
    AppResponse, DEFAULT_MCP_SESSION_HISTORY_LIMIT, DEFAULT_MCP_SESSION_HISTORY_TOKENS,
    DEFAULT_MCP_SESSION_LIST_LIMIT, MAX_MCP_SESSION_HISTORY_BYTES, MAX_MCP_SESSION_HISTORY_CHARS,
    MAX_MCP_SESSION_HISTORY_LIMIT, MAX_MCP_SESSION_HISTORY_TOKENS, MAX_MCP_SESSION_LIST_LIMIT,
    MAX_MCP_STATUS_BATCH_SIZE, McpSessionArchiveScope, McpSessionCancelOutcome,
    McpSessionHistoryQuery, McpSessionListQuery, McpSessionReadOutcome, McpSessionStatusItem,
    McpSessionStatusesPayload, McpStructuredError, PortError, PortErrorKind, PortResult, SessionId,
    TurnId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_kernel::SessionPhase;
use lody_ports::RemoteMachinePresence;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Both surfaces share authorization, snapshot selection and transcript rendering.
/// Only the MCP surface has cursor, token and single-turn truncation semantics.
pub(super) enum TranscriptRequest {
    Mcp(McpSessionHistoryQuery),
    Cli {
        session_id: SessionId,
        limit: Option<usize>,
    },
}

enum HistoryRead {
    None,
    LocalList,
    Full,
}

impl DaemonRuntime {
    pub(crate) async fn authorize_mcp_caller(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(UserId, SessionId)> {
        match caller {
            VerifiedPrincipal::AgentSession {
                workspace_id: caller_ws,
                session_id: caller_sid,
                machine_id: caller_mid,
                account_id,
            } => {
                if caller_ws != workspace_id {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "agent session principal cannot query another workspace",
                    ));
                }
                if caller_mid != &self.deps.machine_id {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "agent session machineId does not match this host",
                    ));
                }
                let meta_fields = self
                    .data_plane
                    .as_ref()
                    .and_then(|dp| {
                        dp.read_session_meta_fields_map(workspace_id, &caller_sid.0)
                            .ok()
                    })
                    .flatten();
                if let Some(fields) = &meta_fields {
                    let meta = normalize_meta_from_fields(
                        &caller_sid.0,
                        fields,
                        self.deps.clock.now_epoch_ms().as_i64(),
                    );
                    if !meta.machine_id.is_empty() && meta.machine_id != self.deps.machine_id.0 {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "invoking agent session belongs to another machine",
                        ));
                    }
                    if let Some(uid) = account_id
                        && meta.has_explicit_owner
                        && uid.0 != meta.owner_user_id
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "MCP caller account does not match invoking session owner",
                        ));
                    }
                    let effective_uid = if meta.has_explicit_owner {
                        UserId(meta.owner_user_id)
                    } else if let Some(uid) = account_id {
                        uid.clone()
                    } else {
                        UserId(meta.owner_user_id)
                    };
                    return Ok((effective_uid, caller_sid.clone()));
                }
                if let Some(handle) = self.session_handle(workspace_id, caller_sid)
                    && let Ok(Some(driving_uid)) = handle.inspect_driving_user().await
                {
                    if let Some(uid) = account_id
                        && uid != &driving_uid
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "MCP caller account does not match active turn user",
                        ));
                    }
                    return Ok((driving_uid, caller_sid.clone()));
                }
                if let Some(uid) = account_id {
                    return Ok((uid.clone(), caller_sid.clone()));
                }
                if !self.is_connected_composition() {
                    return Ok((UserId("local-host".to_string()), caller_sid.clone()));
                }
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invoking agent session is not active on this host",
                ))
            }
            VerifiedPrincipal::LocalHost { account_id, .. } => Ok((
                account_id
                    .clone()
                    .unwrap_or_else(|| UserId("local-host".to_string())),
                SessionId(String::new()),
            )),
            _ => {
                let uid = caller.effective_user_id().cloned().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unauthorized,
                        "MCP read requires an authenticated caller identity",
                    )
                })?;
                Ok((uid, SessionId(String::new())))
            }
        }
    }

    // An exact top-level read needs no search or parent traversal. Keep the full
    // selector and access context for aliases, missing records and child sessions.
    async fn load_session_read_metas(
        &self,
        workspace_id: &WorkspaceId,
        caller_sid: &SessionId,
        raw: Option<&str>,
    ) -> PortResult<BTreeMap<String, NormalizedSessionMeta>> {
        if let (Some(dp), Some(raw)) = (&self.data_plane, raw)
            && let Ok(sid) =
                normalize_mcp_session_reference(Some(raw), &workspace_id.0, &caller_sid.0)
            && !sid.is_empty()
            && !sid.starts_with('@')
            && let Ok(Some(fields)) = dp.read_session_meta_fields_map(workspace_id, &sid)
        {
            let mut meta =
                normalize_meta_from_fields(&sid, &fields, self.deps.clock.now_epoch_ms().as_i64());
            if meta.parent_session_id.is_none() && resolve_logical_parent_id(&meta).is_none() {
                meta.archived |= self.is_session_archived(workspace_id, &SessionId(sid.clone()));
                return Ok(BTreeMap::from([(sid, meta)]));
            }
        }
        self.load_workspace_session_metas(workspace_id).await
    }

    /// Listing already has the archive flags in its Meta snapshot. Re-reading
    /// each row twice both races that snapshot and turns a page into N+1 reads.
    async fn load_session_list_metas(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<BTreeMap<String, NormalizedSessionMeta>> {
        let Some(dp) = &self.data_plane else {
            return self.load_workspace_session_metas(workspace_id).await;
        };
        let now = self.deps.clock.now_epoch_ms().as_i64();
        let mut by_id = BTreeMap::new();
        let normalize = |sid: &str, fields: &serde_json::Map<String, Value>| {
            let mut meta = normalize_meta_from_fields(sid, fields, now);
            meta.config_options = None;
            meta.archived |= self
                .archived_sessions
                .read()
                .get(&(workspace_id.clone(), SessionId(sid.to_owned())))
                == Some(&false)
                || self
                    .loro_runner
                    .as_ref()
                    .is_some_and(|r| r.is_session_archived(workspace_id, sid));
            meta
        };
        if !dp.try_visit_live_sessions(workspace_id, &mut |sid, fields| {
            by_id.insert(sid.to_owned(), normalize(sid, fields));
        })? {
            by_id.clear();
            dp.visit_workspace_session_meta_fields(workspace_id, &mut |sid, fields| {
                by_id.insert(sid.to_owned(), normalize(sid, fields));
            })?;
        }
        self.add_live_actors(workspace_id, &mut by_id, now).await;
        Ok(by_id)
    }

    pub(super) async fn load_workspace_session_metas(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<BTreeMap<String, NormalizedSessionMeta>> {
        if let Some(dp) = &self.data_plane {
            return Ok(self
                .load_workspace_session_metas_with_raw(dp.as_ref(), workspace_id)
                .await?
                .0);
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let mut by_id = BTreeMap::new();
        if let Ok(metas) = self.deps.engine.list_session_metas(workspace_id) {
            for snap in metas {
                if snap.deleted {
                    continue;
                }
                by_id.insert(
                    snap.session_id.0.clone(),
                    NormalizedSessionMeta {
                        title: snap.title.clone(),
                        archived: snap.status == lody_ports::SessionRunStatus::Archived,
                        has_explicit_owner: snap.owner_user_id.0 != "local-host",
                        agent_config_id: snap.agent_config_id.clone(),
                        parent_session_id: (snap.root_session_id != snap.session_id)
                            .then(|| snap.root_session_id.0.clone()),
                        execution_context: match &snap.local_project_id {
                            Some(pid) => json!({ "kind": "local", "projectId": pid.0 }),
                            None => json!({ "kind": "chat" }),
                        },
                        branch: snap.base_branch.clone(),
                        pull_requests: snap
                            .linked_pull_requests
                            .iter()
                            .map(|pr| NormalizedPr {
                                url: pr.url.clone(),
                                status: pr.status.clone(),
                            })
                            .collect(),
                        latest_user_msg_id: snap.latest_user_msg_id.map(|t| t.0),
                        last_handled_user_msg_id: snap.last_handled_user_msg_id.map(|t| t.0),
                        ..NormalizedSessionMeta::minimal(
                            snap.session_id.0.clone(),
                            snap.owner_user_id.0.clone(),
                            snap.owner_machine_id.0.clone(),
                            now_ms,
                        )
                    },
                );
            }
        }

        self.overlay_live_session_state(workspace_id, &mut by_id, now_ms)
            .await;
        Ok(by_id)
    }

    /// One Meta scan that returns both the normalized metas (with live actor sessions and
    /// archive state overlaid, as [`Self::load_workspace_session_metas`]) and the raw fields.
    pub(super) async fn load_workspace_session_metas_with_raw(
        &self,
        dp: &dyn lody_ports::DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(
        BTreeMap<String, NormalizedSessionMeta>,
        BTreeMap<String, serde_json::Map<String, Value>>,
    )> {
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let raw: BTreeMap<_, _> = dp
            .list_workspace_session_meta_fields(workspace_id)?
            .into_iter()
            .collect();
        let mut by_id: BTreeMap<String, NormalizedSessionMeta> = raw
            .iter()
            .map(|(sid, fields)| (sid.clone(), normalize_meta_from_fields(sid, fields, now_ms)))
            .collect();
        self.overlay_live_session_state(workspace_id, &mut by_id, now_ms)
            .await;
        Ok((by_id, raw))
    }

    /// Adds live actor sessions not yet in Flock Meta and marks archived sessions.
    async fn overlay_live_session_state(
        &self,
        workspace_id: &WorkspaceId,
        by_id: &mut BTreeMap<String, NormalizedSessionMeta>,
        now_ms: i64,
    ) {
        self.add_live_actors(workspace_id, by_id, now_ms).await;
        for meta in by_id.values_mut() {
            if !meta.archived && self.is_session_archived(workspace_id, &SessionId(meta.id.clone()))
            {
                meta.archived = true;
            }
        }
    }

    async fn add_live_actors(
        &self,
        workspace_id: &WorkspaceId,
        by_id: &mut BTreeMap<String, NormalizedSessionMeta>,
        now_ms: i64,
    ) {
        let ws_handles = self.workspaces.read().workspace_sessions(workspace_id);
        for (sid, handle) in ws_handles {
            if by_id.contains_key(&sid.0) {
                continue;
            }
            let driving_user = handle
                .inspect_driving_user()
                .await
                .ok()
                .flatten()
                .map(|u| u.0)
                .unwrap_or_else(|| "local-host".to_string());
            let archived = self
                .archived_sessions
                .read()
                .contains_key(&(workspace_id.clone(), sid.clone()))
                || matches!(handle.inspect_phase().await, Ok(SessionPhase::Archived));
            by_id.insert(
                sid.0.clone(),
                NormalizedSessionMeta {
                    archived,
                    ..NormalizedSessionMeta::minimal(
                        sid.0.clone(),
                        driving_user,
                        self.deps.machine_id.0.clone(),
                        now_ms,
                    )
                },
            );
        }
    }

    pub(super) async fn read_session_raw_history_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        history_backend: Option<&str>,
    ) -> PortResult<(Vec<Value>, usize)> {
        let now_iso = self.deps.clock.now_iso_utc();
        let mut entries = Vec::new();
        let mut doc_queued_count = 0usize;

        if let Some(dp) = &self.data_plane {
            if history_backend == Some("roost") {
                self.sync_remote_roost_history_for_read(workspace_id, session_id)
                    .await;
                let raw = dp.roost_read_raw_entries(workspace_id, session_id)?;
                entries = normalize_raw_history_entries(raw, &now_iso);
                if let Ok(Some(doc)) = dp.read_session_doc_snapshot_fields(workspace_id, session_id)
                {
                    doc_queued_count = doc.queued_count;
                }
            } else if let Some(doc) =
                dp.read_session_doc_snapshot_fields(workspace_id, session_id)?
            {
                doc_queued_count = doc.queued_count;
                entries = normalize_raw_history_entries(doc.history, &now_iso);
            }
        }

        let deps_read = Arc::clone(&self.deps);
        let ws_read = workspace_id.clone();
        let sid_read = SessionId(session_id.to_string());
        let check_history = entries.is_empty() && history_backend != Some("roost");
        let (fallback_turns, pending_inbox) = tokio::task::spawn_blocking(move || {
            let fallback_turns = if check_history {
                deps_read
                    .history
                    .read_session_turns(&ws_read, &sid_read)
                    .ok()
            } else {
                None
            };
            let pending_inbox = deps_read
                .inbox
                .list_pending_inbox_inputs(&ws_read, &sid_read)
                .ok();
            (fallback_turns, pending_inbox)
        })
        .await
        .unwrap_or((None, None));

        if let Some(turns) = fallback_turns {
            for turn in &turns {
                entries.extend(turn_record_to_raw_entries(turn, &now_iso));
            }
        }

        if let Some(pending_inbox) = pending_inbox {
            for item in pending_inbox {
                let already_present = entries
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(item.turn_id.0.as_str()));
                if !already_present {
                    entries.push(json!({
                        "id": item.turn_id.0,
                        "role": "user",
                        "status": "pending",
                        "timestamp": now_iso,
                        "items": [{ "type": "text", "text": item.prompt_preview }],
                    }));
                }
            }
        }

        Ok((entries, doc_queued_count))
    }

    // A queue lookup can load a whole legacy document. Only probe a local
    // queue with a change signal or a separate Roost history store. Remote
    // summaries use the published count, never a stale local document.
    fn list_queue_hint(
        &self,
        dp: &dyn lody_ports::DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        meta: &NormalizedSessionMeta,
    ) -> usize {
        let local = meta.machine_id == self.deps.machine_id.0 || meta.machine_id.is_empty();
        if local && (meta.history_backend.as_deref() == Some("roost") || meta.queue_updated) {
            return usize::from(
                dp.has_ready_loro_mq_entry(workspace_id, &meta.id)
                    .unwrap_or(meta.queue_pending),
            );
        }
        usize::from(meta.queue_pending)
    }

    pub(super) async fn resolve_session_live_and_snapshot(
        &self,
        workspace_id: &WorkspaceId,
        meta: &NormalizedSessionMeta,
        read_doc: bool,
    ) -> (LiveSignal, Option<String>, usize, Option<Value>) {
        self.resolve_execution_snapshot(
            workspace_id,
            meta,
            if read_doc {
                HistoryRead::Full
            } else {
                HistoryRead::None
            },
        )
        .await
    }

    async fn resolve_execution_snapshot(
        &self,
        workspace_id: &WorkspaceId,
        meta: &NormalizedSessionMeta,
        history: HistoryRead,
    ) -> (LiveSignal, Option<String>, usize, Option<Value>) {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let now_i64 = i64::try_from(now_ms).unwrap_or(i64::MAX);
        let sid = SessionId(meta.id.clone());

        let mut handle_active = false;
        let mut live = LiveSignal {
            working: false,
            live_status: None,
            source: "none",
            observed_at_ms: now_i64,
            fresh: false,
            turn_started_at: None,
            last_output_at: None,
            current_action: None,
            queued_inputs: 0,
            active_turn_id: None,
        };

        if let Some(handle) = self.session_handle(workspace_id, &sid)
            && let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms).await
        {
            match phase {
                SessionPhase::Preparing {
                    invocation,
                    started_at_ms,
                    ..
                } => {
                    handle_active = true;
                    live.working = true;
                    live.live_status = Some("initializing");
                    live.source = "rpc";
                    live.fresh = true;
                    live.turn_started_at = Some(started_at_ms);
                    live.last_output_at = Some(started_at_ms);
                    live.current_action = Some("initializing".to_string());
                    live.active_turn_id = Some(invocation.turn_id);
                }
                SessionPhase::Running(running) => {
                    handle_active = true;
                    live.working = true;
                    live.live_status = Some(if running.pending_permissions.is_empty() {
                        "running"
                    } else {
                        "requestPermission"
                    });
                    live.source = "rpc";
                    live.fresh = true;
                    live.turn_started_at = Some(running.started_at_ms);
                    live.last_output_at = Some(running.last_output_at_ms);
                    live.current_action = if running.pending_permissions.is_empty() {
                        running.current_action
                    } else {
                        Some("waiting_permission".to_string())
                    };
                    live.active_turn_id = Some(running.invocation.turn_id);
                }
                SessionPhase::Settling {
                    invocation,
                    started_at_ms,
                    ..
                } => {
                    handle_active = true;
                    live.working = true;
                    live.live_status = Some("running");
                    live.source = "rpc";
                    live.fresh = true;
                    live.turn_started_at = Some(started_at_ms);
                    live.current_action = Some("settling".to_string());
                    live.active_turn_id = Some(invocation.turn_id);
                }
                SessionPhase::Idle { .. } if live_out_of_turn => {
                    handle_active = true;
                    live.working = true;
                    live.live_status = Some("running");
                    live.source = "rpc";
                    live.fresh = true;
                    live.current_action = Some("running".to_string());
                }
                SessionPhase::Idle { .. } | SessionPhase::Archived => {
                    if meta.machine_id.is_empty() || meta.machine_id == self.deps.machine_id.0 {
                        live.fresh = true;
                    }
                }
            }
        }

        if !handle_active && let Some(runner) = &self.loro_runner {
            let runner_status = if matches!(history, HistoryRead::LocalList) {
                runner.cached_live_status(workspace_id, &meta.id)
            } else {
                runner.live_status(workspace_id, &meta.id, true)
            };
            live.observed_at_ms = i64::try_from(runner_status.observed_at_ms).unwrap_or(now_i64);
            match runner_status.state.as_str() {
                "initializing" => {
                    live.working = true;
                    live.live_status = Some("initializing");
                    live.source = "rpc";
                    live.fresh = true;
                }
                "running" | "settling" => {
                    live.working = true;
                    live.live_status = Some("running");
                    live.source = "rpc";
                    live.fresh = true;
                }
                "waiting" => {
                    live.working = true;
                    live.live_status = Some("requestPermission");
                    live.source = "rpc";
                    live.fresh = true;
                }
                "idle"
                    if meta.machine_id.is_empty() || meta.machine_id == self.deps.machine_id.0 =>
                {
                    live.fresh = true;
                }
                _ => {}
            }
            if let Some(act) = runner_status.activity {
                live.turn_started_at = act.turn_started_at;
                live.last_output_at = act.last_output_at;
                live.current_action = act.current_action;
                live.queued_inputs = act.queued_inputs;
            }
        }

        let (entries, doc_queued) = match (&history, &self.data_plane) {
            (HistoryRead::None, _) => (Vec::new(), 0),
            (HistoryRead::LocalList, Some(dp)) => (
                Vec::new(),
                self.list_queue_hint(dp.as_ref(), workspace_id, meta),
            ),
            _ => self
                .read_session_raw_history_entries(
                    workspace_id,
                    &meta.id,
                    meta.history_backend.as_deref(),
                )
                .await
                .unwrap_or_default(),
        };
        let retired = retired_turn_ids(meta, &entries);
        let pending_activation = has_pending_user_turn_activation(meta, &retired);
        if !live.working
            && pending_activation
            && now_i64.saturating_sub(meta.last_activity_ms) < MCP_PRE_START_WINDOW_MS
        {
            live.working = true;
            live.live_status = Some("initializing");
            live.source = "pointer";
        }

        if matches!(history, HistoryRead::None) {
            let deps_q = Arc::clone(&self.deps);
            let ws_q = workspace_id.clone();
            let sid_q = sid.clone();
            let queued_from_inbox = tokio::task::spawn_blocking(move || {
                deps_q
                    .inbox
                    .list_pending_inbox_inputs(&ws_q, &sid_q)
                    .map(|v| v.len())
                    .unwrap_or(0)
            })
            .await
            .unwrap_or(0);
            let queued = live.queued_inputs.max(queued_from_inbox);
            return (live, None, queued, None);
        }

        let active_turn_id = live
            .active_turn_id
            .clone()
            .or_else(|| resolve_active_assistant_turn_id(&entries))
            .or_else(|| {
                if live.working {
                    meta.processing_user_msg_id
                        .as_ref()
                        .map(|tid| format!("assistant-{tid}"))
                } else {
                    None
                }
            });

        let deps_p = Arc::clone(&self.deps);
        let ws_p = workspace_id.clone();
        let sid_p = sid.clone();
        let active_tid_p = active_turn_id.clone();
        let pending_inbox_count = tokio::task::spawn_blocking(move || {
            deps_p
                .inbox
                .list_pending_inbox_inputs(&ws_p, &sid_p)
                .map(|items| {
                    items
                        .into_iter()
                        .filter(|it| active_tid_p.as_deref() != Some(it.turn_id.0.as_str()))
                        .count()
                })
                .unwrap_or(0)
        })
        .await
        .unwrap_or(0);

        // pending_apply is a steer awaiting a verdict, including uncertain delivery.
        // Only a confirmed fallback to pending becomes an executable queued turn.
        let pending_history_count = entries
            .iter()
            .filter(|e| {
                if e.get("role").and_then(Value::as_str) != Some("user") {
                    return false;
                }
                let status = e.get("status").and_then(Value::as_str).unwrap_or("");
                if !matches!(status, "pending" | "seen") {
                    return false;
                }
                if e.pointer("/inputConfig/_lodyDeliveryKind")
                    .and_then(Value::as_str)
                    == Some("steer")
                {
                    return false;
                }
                let Some(tid) = e
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return false;
                };
                !(retired.contains(tid)
                    || meta.processing_user_msg_id.as_deref() == Some(tid)
                    || active_turn_id.as_deref() == Some(tid)
                    || active_turn_id
                        .as_deref()
                        .and_then(|aid| aid.strip_prefix("assistant-"))
                        == Some(tid))
            })
            .count();

        let mut queued_turn_count = (doc_queued + pending_history_count)
            .max(live.queued_inputs)
            .max(pending_inbox_count);
        if queued_turn_count == 0 && pending_activation && active_turn_id.is_none() {
            queued_turn_count = 1;
        }
        let last_turn_failure = read_last_turn_failure(&entries, now_i64);
        (live, active_turn_id, queued_turn_count, last_turn_failure)
    }

    fn resolve_execution_state_and_phase(
        live: &LiveSignal,
        active_turn_id: Option<&str>,
        queued_turn_count: usize,
    ) -> (&'static str, &'static str) {
        let phase = if live.live_status == Some("requestPermission") {
            "waiting"
        } else if live.live_status == Some("initializing") {
            "initializing"
        } else if active_turn_id.is_some() || live.working {
            "running"
        } else if queued_turn_count > 0 {
            "queued"
        } else {
            "idle"
        };
        let execution_state = if phase == "idle" { "idle" } else { "busy" };
        (execution_state, phase)
    }

    fn build_session_summary(
        meta: &NormalizedSessionMeta,
        requester_user_id: &UserId,
        by_id: &BTreeMap<String, NormalizedSessionMeta>,
        live: &LiveSignal,
        execution_state: Option<&str>,
    ) -> Value {
        let mut live_obj = serde_json::Map::new();
        live_obj.insert("working".to_string(), json!(live.working));
        if let Some(status) = live.live_status {
            live_obj.insert("status".to_string(), json!(status));
        }
        live_obj.insert("source".to_string(), json!(live.source));
        if live.working || live.fresh {
            live_obj.insert(
                "observedAt".to_string(),
                json!(format_iso_millis(live.observed_at_ms)),
            );
        }

        let mut obj = serde_json::Map::new();
        obj.insert("id".to_string(), json!(meta.id));
        if let Some(title) = &meta.title {
            obj.insert("title".to_string(), json!(title));
        }
        obj.insert(
            "createdAt".to_string(),
            json!(format_iso_millis(meta.created_at_ms)),
        );
        obj.insert(
            "lastActivityAt".to_string(),
            json!(format_iso_millis(meta.last_activity_ms)),
        );
        obj.insert("archived".to_string(), json!(meta.archived));
        obj.insert("ownerUserId".to_string(), json!(meta.owner_user_id));
        obj.insert(
            "isMine".to_string(),
            json!(meta.owner_user_id == requester_user_id.0),
        );
        obj.insert("machineId".to_string(), json!(meta.machine_id));
        if let Some(cfg_id) = &meta.agent_config_id {
            obj.insert("agentConfigId".to_string(), json!(cfg_id));
        }
        obj.insert(
            "executionState".to_string(),
            json!(execution_state.unwrap_or(if live.working { "busy" } else { "idle" })),
        );
        obj.insert("live".to_string(), Value::Object(live_obj));
        if let Some(opened_by) = &meta.opened_by_session_id {
            obj.insert("openedBySessionId".to_string(), json!(opened_by));
        }
        if let Some(opened_root) = &meta.opened_by_root_session_id {
            obj.insert("openedByRootSessionId".to_string(), json!(opened_root));
        }
        if let Some(parent_sid) = &meta.parent_session_id {
            obj.insert("parentSessionId".to_string(), json!(parent_sid));
        } else if matches!(meta.parent_conversation_id, Some(None)) {
            obj.insert("parentConversationId".to_string(), Value::Null);
        } else if let Some(logical_parent) = resolve_logical_parent_id(meta) {
            let resolved =
                resolve_root_conversation_id(&logical_parent, by_id).unwrap_or(logical_parent);
            obj.insert("parentConversationId".to_string(), json!(resolved));
        }
        if let Some(settled_at) = meta.settled_at_ms {
            obj.insert(
                "settledAt".to_string(),
                json!(format_iso_millis(settled_at)),
            );
        }
        obj.insert(
            "executionContext".to_string(),
            meta.execution_context.clone(),
        );
        if let Some(branch) = &meta.branch {
            obj.insert("branch".to_string(), json!(branch));
        }
        let prs: Vec<Value> = meta
            .pull_requests
            .iter()
            .take(10)
            .map(|pr| {
                let draft = pr.status == "draft";
                let state = if draft { "open" } else { pr.status.as_str() };
                json!({
                    "url": pr.url,
                    "state": state,
                    "draft": draft,
                })
            })
            .collect();
        obj.insert("pullRequests".to_string(), Value::Array(prs));
        Value::Object(obj)
    }

    fn visible_sessions_for_suggestions<'a>(
        &self,
        all: &'a BTreeMap<String, NormalizedSessionMeta>,
        requester_user_id: &UserId,
    ) -> Vec<&'a NormalizedSessionMeta> {
        all.values()
            .filter(|s| {
                !s.archived
                    && (s.owner_user_id == requester_user_id.0
                        || (s.machine_id == self.deps.machine_id.0
                            && s.execution_context.get("kind").and_then(Value::as_str)
                                != Some("local")))
            })
            .collect()
    }

    pub(super) fn resolve_session_selector(
        &self,
        raw: Option<&str>,
        workspace_id: &WorkspaceId,
        caller_session_id: &SessionId,
        requester_user_id: &UserId,
        all: &BTreeMap<String, NormalizedSessionMeta>,
    ) -> Result<String, McpStructuredError> {
        let norm = normalize_mcp_session_reference(raw, &workspace_id.0, &caller_session_id.0)?;
        if norm == caller_session_id.0 {
            return Ok(norm);
        }
        let is_at = norm.starts_with('@');
        if !is_at {
            if all.contains_key(&norm) {
                return Ok(norm);
            }
            if norm.len() < FULL_UUID_LENGTH
                && norm.len() >= MIN_PREFIX_LENGTH
                && norm
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                let visible = self.visible_sessions_for_suggestions(all, requester_user_id);
                let exact: Vec<&NormalizedSessionMeta> = visible
                    .iter()
                    .copied()
                    .filter(|s| s.id.starts_with(&norm))
                    .collect();
                let matched = if !exact.is_empty() {
                    exact
                } else if is_hex_id(&norm) {
                    let lower = norm.to_ascii_lowercase();
                    visible
                        .into_iter()
                        .filter(|s| s.id.to_ascii_lowercase().starts_with(&lower))
                        .collect()
                } else {
                    Vec::new()
                };
                if matched.len() == 1 {
                    return Ok(matched[0].id.clone());
                }
                if matched.len() > 1 {
                    let cands: Vec<Value> = matched
                        .iter()
                        .take(8)
                        .map(|m| session_candidate_json(m))
                        .collect();
                    let json_str =
                        serde_json::to_string(&cands).unwrap_or_else(|_| "[]".to_string());
                    return Err(McpStructuredError::new(
                        "SESSION_ID_AMBIGUOUS",
                        format!(
                            "Session id prefix {norm} matches {} Sessions: {json_str}",
                            matched.len()
                        ),
                        false,
                    ));
                }
            }
        }
        if is_at {
            let slug = slug_of(norm.trim_start_matches('@'));
            if !slug.is_empty() {
                let matched: Vec<&NormalizedSessionMeta> = self
                    .visible_sessions_for_suggestions(all, requester_user_id)
                    .into_iter()
                    .filter(|s| {
                        s.id != caller_session_id.0
                            && !s.archived
                            && s.title.as_deref().is_some_and(|t| slug_of(t) == slug)
                    })
                    .collect();
                if matched.len() == 1 {
                    return Ok(matched[0].id.clone());
                }
                if matched.len() > 1 {
                    let cands: Vec<Value> = matched
                        .iter()
                        .take(MAX_HINTS)
                        .map(|m| session_candidate_json(m))
                        .collect();
                    let json_str =
                        serde_json::to_string(&cands).unwrap_or_else(|_| "[]".to_string());
                    return Err(McpStructuredError::new(
                        "SESSION_ID_AMBIGUOUS",
                        format!(
                            "Session mention {norm} matches {} Sessions: {json_str}",
                            matched.len()
                        ),
                        false,
                    ));
                }
            }
        }
        Ok(norm)
    }

    fn build_session_not_found_error(
        &self,
        raw_input: &str,
        caller_session_id: &SessionId,
        requester_user_id: &UserId,
        all: &BTreeMap<String, NormalizedSessionMeta>,
    ) -> McpStructuredError {
        let stripped = raw_input
            .trim()
            .trim_start_matches('@')
            .to_ascii_lowercase();
        let mut cands: Vec<Value> = self
            .visible_sessions_for_suggestions(all, requester_user_id)
            .into_iter()
            .filter(|s| s.id != caller_session_id.0)
            .filter(|s| {
                !stripped.is_empty()
                    && (s.id.to_ascii_lowercase().starts_with(&stripped)
                        || s.title
                            .as_deref()
                            .is_some_and(|t| t.to_ascii_lowercase().contains(&stripped)))
            })
            .take(MAX_HINTS)
            .map(session_candidate_json)
            .collect();
        if cands.is_empty() {
            let visible = self.visible_sessions_for_suggestions(all, requester_user_id);
            let non_self: Vec<&NormalizedSessionMeta> = visible
                .into_iter()
                .filter(|s| s.id != caller_session_id.0)
                .collect();
            if non_self.len() <= MAX_HINTS {
                cands = non_self.into_iter().map(session_candidate_json).collect();
            }
        }
        let suffix = if cands.is_empty() {
            String::new()
        } else {
            let s = serde_json::to_string(&cands).unwrap_or_else(|_| "[]".to_string());
            format!(" Did you mean: {s}")
        };
        McpStructuredError::new(
            "SESSION_NOT_FOUND",
            format!("Session not found: {raw_input}{suffix}"),
            false,
        )
    }

    pub(super) fn authorize_session_history_read(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        target: &NormalizedSessionMeta,
        by_id: &BTreeMap<String, NormalizedSessionMeta>,
    ) -> Result<(), McpStructuredError> {
        let parent = target
            .parent_session_id
            .as_deref()
            .and_then(|pid| by_id.get(pid));
        let root = if is_contained_session(target, parent) {
            parent.unwrap_or(target)
        } else {
            target
        };
        let same_machine =
            target.machine_id.is_empty() || target.machine_id == self.deps.machine_id.0;
        let same_owner = root.owner_user_id == requester_user_id.0;
        if same_machine && same_owner {
            return Ok(());
        }
        if let Some(backend) = &self.deps.backend {
            let cp = backend.control_plane();
            if let Ok(true) = cp.verify_session_history_read(
                workspace_id,
                &lody_ports::MachineId(target.machine_id.clone()),
                &SessionId(target.id.clone()),
                &requester_user_id.0,
            ) {
                return Ok(());
            }
        }
        Err(McpStructuredError::new(
            "SESSION_HISTORY_DENIED",
            "Session history is not shared with this requester.",
            false,
        ))
    }

    fn authorize_session_cancel(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        target: &NormalizedSessionMeta,
        by_id: &BTreeMap<String, NormalizedSessionMeta>,
    ) -> Result<(), McpStructuredError> {
        let same_machine =
            target.machine_id.is_empty() || target.machine_id == self.deps.machine_id.0;
        let parent = target
            .parent_session_id
            .as_deref()
            .and_then(|pid| by_id.get(pid));
        let root = if is_contained_session(target, parent) {
            parent.unwrap_or(target)
        } else {
            target
        };
        let same_owner = root.owner_user_id == requester_user_id.0
            && (!target.has_explicit_owner || target.owner_user_id == requester_user_id.0);
        if same_machine && same_owner {
            return Ok(());
        }
        if let Some(backend) = &self.deps.backend {
            let local_project_id = target
                .execution_context
                .get("kind")
                .and_then(Value::as_str)
                .filter(|k| *k == "local")
                .and_then(|_| {
                    target
                        .execution_context
                        .get("projectId")
                        .and_then(Value::as_str)
                })
                .map(|s| lody_ports::LocalProjectId(s.to_string()));
            if matches!(
                backend
                    .control_plane()
                    .verify_machine_access(&lody_ports::MachineAccessCheck {
                        workspace_id: workspace_id.clone(),
                        requester_user_id: requester_user_id.clone(),
                        machine_id: Some(if same_machine {
                            self.deps.machine_id.clone()
                        } else {
                            lody_ports::MachineId(target.machine_id.clone())
                        }),
                        local_project_id,
                    }),
                Ok(lody_ports::MachineAccessDecision::Allowed)
            ) {
                return Ok(());
            }
        }
        Err(McpStructuredError::new(
            "SESSION_MANAGEMENT_DENIED",
            "Session belongs to another owner and cannot be cancelled by this requester.",
            false,
        ))
    }

    pub(crate) async fn mcp_cancel_session(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        raw_session_id: String,
        turn_id: Option<TurnId>,
        subagent_task_id: Option<String>,
    ) -> PortResult<AppResponse> {
        let trimmed_raw = raw_session_id.trim();
        if trimmed_raw.is_empty() {
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Error {
                    error: McpStructuredError::new(
                        "INVALID_INPUT",
                        "sessionId must be a non-empty string",
                        false,
                    ),
                },
            ));
        }
        if let Some(ref tid) = turn_id
            && tid.0.trim().is_empty()
        {
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Error {
                    error: McpStructuredError::new(
                        "INVALID_INPUT",
                        "turnId cannot be empty",
                        false,
                    ),
                },
            ));
        }
        if let Some(ref stid) = subagent_task_id
            && stid.trim().is_empty()
        {
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Error {
                    error: McpStructuredError::new(
                        "INVALID_INPUT",
                        "subagentTaskId cannot be empty",
                        false,
                    ),
                },
            ));
        }

        let (requester_user_id, auth_caller_sid) =
            self.authorize_mcp_caller(caller, &workspace_id).await?;
        let caller_sid = if auth_caller_sid.0.is_empty() {
            invoking_session_id.unwrap_or(auth_caller_sid)
        } else {
            if let Some(ref inv) = invoking_session_id
                && inv != &auth_caller_sid
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invoking_session_id does not match authenticated MCP caller session",
                ));
            }
            auth_caller_sid
        };

        let all = self.load_workspace_session_metas(&workspace_id).await?;
        if matches!(caller, VerifiedPrincipal::AgentSession { .. })
            && !all.contains_key(&caller_sid.0)
            && trimmed_raw != "current"
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invoking agent session is not active on this host",
            ));
        }

        let target_sid = match self.resolve_session_selector(
            Some(trimmed_raw),
            &workspace_id,
            &caller_sid,
            &requester_user_id,
            &all,
        ) {
            Ok(id) => id,
            Err(err) => {
                return Ok(AppResponse::McpSessionCancel(
                    McpSessionCancelOutcome::Error { error: err },
                ));
            }
        };
        let Some(target_meta) = all.get(&target_sid) else {
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Error {
                    error: self.build_session_not_found_error(
                        trimmed_raw,
                        &caller_sid,
                        &requester_user_id,
                        &all,
                    ),
                },
            ));
        };
        let remote =
            !target_meta.machine_id.is_empty() && target_meta.machine_id != self.deps.machine_id.0;
        if remote {
            if !crate::cloud_mounts::is_cloud_workspace_id(&workspace_id) {
                return Ok(AppResponse::McpSessionCancel(
                    McpSessionCancelOutcome::Error {
                        error: McpStructuredError::new(
                            "UNSUPPORTED",
                            "Remote session cancel requires a cloud or verified E2EE workspace",
                            false,
                        ),
                    },
                ));
            }
            if let Err(err) =
                self.verify_remote_workspace_security_mode(&workspace_id, "Remote session cancel")
            {
                return Ok(AppResponse::McpSessionCancel(
                    McpSessionCancelOutcome::Error { error: err },
                ));
            }
        }
        let requester_user_id =
            if remote && matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
                match crate::invocation_context::resolve_active_invocation_context(
                    self,
                    caller,
                    &workspace_id,
                    &caller_sid,
                )? {
                    Some(ctx) if !ctx.requester_user_id.trim().is_empty() => {
                        UserId(ctx.requester_user_id)
                    }
                    _ if matches!(
                        self.resolve_workspace_mode(&workspace_id),
                        Ok(lody_ports::WorkspaceSecurityMode::Encrypted { .. })
                    ) =>
                    {
                        match self
                            .resolve_invoking_state(caller, &workspace_id, &caller_sid, true)
                            .await
                        {
                            Ok((uid, ..)) if !uid.0.trim().is_empty() => uid,
                            Ok(_) => {
                                return Ok(AppResponse::McpSessionCancel(
                                    McpSessionCancelOutcome::Error {
                                        error: McpStructuredError::new(
                                            "SESSION_NOT_ACTIVE",
                                            "Remote cancellation requires an active turn",
                                            false,
                                        ),
                                    },
                                ));
                            }
                            Err(err) => {
                                return Ok(AppResponse::McpSessionCancel(
                                    McpSessionCancelOutcome::Error { error: err },
                                ));
                            }
                        }
                    }
                    _ => {
                        return Ok(AppResponse::McpSessionCancel(
                            McpSessionCancelOutcome::Error {
                                error: McpStructuredError::new(
                                    "SESSION_NOT_ACTIVE",
                                    "Remote cancellation requires an active turn",
                                    false,
                                ),
                            },
                        ));
                    }
                }
            } else {
                requester_user_id
            };
        if let Err(err) =
            self.authorize_session_cancel(&workspace_id, &requester_user_id, target_meta, &all)
        {
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Error { error: err },
            ));
        }

        if target_meta.archived {
            if subagent_task_id.is_some() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "The parent turn is no longer active.",
                ));
            }
            let mut payload = serde_json::Map::new();
            payload.insert("ok".to_string(), json!(true));
            payload.insert("sessionId".to_string(), json!(target_sid));
            payload.insert("applied".to_string(), json!(false));
            payload.insert("alreadyStopped".to_string(), json!(true));
            if let Some(ref expected) = turn_id {
                payload.insert("expectedTurnId".to_string(), json!(expected.0));
            }
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Json {
                    payload: Value::Object(payload),
                },
            ));
        }

        self.sync_remote_session_for_read(
            &workspace_id,
            &target_sid,
            Some(target_meta.machine_id.as_str()),
            target_meta.history_backend.as_deref(),
        )
        .await;

        let pre_active_turn_id = if remote || turn_id.is_some() {
            let (live, active_tid, _, _) = self
                .resolve_session_live_and_snapshot(&workspace_id, target_meta, true)
                .await;
            active_tid.or(live.active_turn_id)
        } else {
            None
        };

        let applied = if remote {
            if subagent_task_id.is_some() {
                return Ok(AppResponse::McpSessionCancel(
                    McpSessionCancelOutcome::Error {
                        error: McpStructuredError::new(
                            "UNSUPPORTED",
                            "Remote subagent cancellation requires target-machine support",
                            false,
                        ),
                    },
                ));
            }
            let active = target_meta
                .processing_user_msg_id
                .as_ref()
                .or(pre_active_turn_id.as_ref());
            if let Some(active) = active.filter(|id| {
                !id.trim().is_empty()
                    && !id.trim().starts_with("cancel-request:")
                    && turn_id
                        .as_ref()
                        .is_none_or(|expected| lody_kernel::turn_id_matches_target(id, &expected.0))
            }) {
                if self.push_sink_slot.read().is_none() {
                    return Ok(AppResponse::McpSessionCancel(
                        McpSessionCancelOutcome::Error {
                            error: McpStructuredError::new(
                                "UNAVAILABLE",
                                "Remote session sync is unavailable",
                                true,
                            ),
                        },
                    ));
                }
                if let Err(error) = self
                    .dispatch_remote_session_cancel_signal(&workspace_id, &target_sid, active)
                    .await
                {
                    return Ok(AppResponse::McpSessionCancel(
                        McpSessionCancelOutcome::Error { error },
                    ));
                }
                true
            } else {
                false
            }
        } else {
            self.execute_cancel_session_core(
                &workspace_id,
                &SessionId(target_sid.clone()),
                turn_id.as_ref().map(|t| t.0.as_str()),
                subagent_task_id.as_deref(),
                None,
                false,
            )
            .await?
            .applied
        };

        if applied {
            return Ok(AppResponse::McpSessionCancel(
                McpSessionCancelOutcome::Json {
                    payload: json!({
                        "ok": true,
                        "sessionId": target_sid,
                        "applied": true,
                    }),
                },
            ));
        }

        let mut payload = serde_json::Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("sessionId".to_string(), json!(target_sid));
        payload.insert("applied".to_string(), json!(false));
        payload.insert("alreadyStopped".to_string(), json!(true));
        if let Some(ref expected) = turn_id {
            payload.insert("expectedTurnId".to_string(), json!(expected.0));
            if let Some(active) = pre_active_turn_id {
                payload.insert("activeTurnId".to_string(), json!(active));
            }
        }
        Ok(AppResponse::McpSessionCancel(
            McpSessionCancelOutcome::Json {
                payload: Value::Object(payload),
            },
        ))
    }

    pub(crate) async fn mcp_list_sessions(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        mut query: McpSessionListQuery,
    ) -> PortResult<AppResponse> {
        let (requester_user_id, caller_sid) =
            self.authorize_mcp_caller(caller, &workspace_id).await?;
        if let Some(ref pr) = query.pull_request
            && pr.exists == Some(false)
            && (pr.state.is_some() || pr.draft.is_some())
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                "pullRequest.exists=false cannot include state or draft",
                false,
            ));
        }
        if let Some(ref cb) = query.created_by
            && cb != "me"
        {
            return Ok(mcp_err("INVALID_INPUT", "createdBy must be 'me'", false));
        }
        if let Some(ref es) = query.execution_state
            && es != "idle"
            && es != "busy"
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                "executionState must be 'idle' or 'busy'",
                false,
            ));
        }
        if let Some(limit) = query.limit
            && !(1..=MAX_MCP_SESSION_LIST_LIMIT).contains(&limit)
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                format!("limit must be between 1 and {MAX_MCP_SESSION_LIST_LIMIT}"),
                false,
            ));
        }
        let updated_after_ms = match &query.updated_after {
            Some(raw) => match parse_iso_ms(raw) {
                Some(ms) => Some(ms),
                None => {
                    return Ok(mcp_err(
                        "INVALID_INPUT",
                        "updatedAfter must be a valid ISO-8601 datetime",
                        false,
                    ));
                }
            },
            None => None,
        };
        query.cursor = query
            .cursor
            .take()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty());

        let all = self.load_session_list_metas(&workspace_id).await?;
        let opened_by_resolved = match query.opened_by.as_deref() {
            Some("current") => Some(caller_sid.0.clone()),
            Some(sel) => match self.resolve_session_selector(
                Some(sel),
                &workspace_id,
                &caller_sid,
                &requester_user_id,
                &all,
            ) {
                Ok(id) => Some(id),
                Err(err) => {
                    return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                        error: err,
                    }));
                }
            },
            None => None,
        };
        let parent_resolved = match query.parent.as_deref() {
            Some("current") => Some(caller_sid.0.clone()),
            Some(sel) => match self.resolve_session_selector(
                Some(sel),
                &workspace_id,
                &caller_sid,
                &requester_user_id,
                &all,
            ) {
                Ok(id) => Some(id),
                Err(err) => {
                    return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                        error: err,
                    }));
                }
            },
            None => None,
        };
        let parent_conv_resolved = match query.parent_conversation.as_deref() {
            Some("none") => Some("none".to_string()),
            Some("current") => Some(caller_sid.0.clone()),
            Some(sel) => match self.resolve_session_selector(
                Some(sel),
                &workspace_id,
                &caller_sid,
                &requester_user_id,
                &all,
            ) {
                Ok(id) => Some(id),
                Err(err) => {
                    return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                        error: err,
                    }));
                }
            },
            None => None,
        };

        let archive_scope = query.archive.unwrap_or(McpSessionArchiveScope::Active);
        let fp_payload = json!({
            "archive": archive_scope,
            "createdBy": query.created_by,
            "openedBy": query.opened_by.as_deref().map(|v| if v == "current" { caller_sid.0.as_str() } else { v }),
            "parentConversation": query.parent_conversation.as_deref().map(|v| if v == "current" { caller_sid.0.as_str() } else { v }),
            "parent": query.parent.as_deref().map(|v| if v == "current" { caller_sid.0.as_str() } else { v }),
            "executionState": query.execution_state,
            "executionContext": query.execution_context,
            "pullRequest": query.pull_request,
            "updatedAfter": query.updated_after,
            "query": query.query,
            "machineId": query.machine_id,
            "agentConfigId": query.agent_config_id,
            "agentRoleId": query.agent_role_id,
        });
        let fp_str = serde_json::to_string(&fp_payload)
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
        let fingerprint = hex::encode(Sha256::digest(fp_str.as_bytes()));

        let cursor_parsed: Option<SessionListCursor> = match query.cursor.as_deref() {
            None => None,
            Some(raw) => {
                let Ok(bytes) = URL_SAFE_NO_PAD.decode(raw) else {
                    return Ok(mcp_err(
                        "CURSOR_INVALID",
                        "Session cursor is malformed or belongs to different filters.",
                        false,
                    ));
                };
                let Ok(cur) = serde_json::from_slice::<SessionListCursor>(&bytes) else {
                    return Ok(mcp_err(
                        "CURSOR_INVALID",
                        "Session cursor is malformed or belongs to different filters.",
                        false,
                    ));
                };
                if cur.v != 1 || cur.fingerprint != fingerprint {
                    return Ok(mcp_err(
                        "CURSOR_INVALID",
                        "Session cursor is malformed or belongs to different filters.",
                        false,
                    ));
                }
                Some(cur)
            }
        };

        let needle = query
            .query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);

        let mut candidates: Vec<&NormalizedSessionMeta> = all
            .values()
            .filter(|s| {
                if let Some(ref q) = needle {
                    let id_match = s.id.to_ascii_lowercase().contains(q);
                    let title_match = s
                        .title
                        .as_deref()
                        .is_some_and(|t| t.to_ascii_lowercase().contains(q));
                    if !id_match && !title_match {
                        return false;
                    }
                }
                if let Some(ref mid) = query.machine_id
                    && s.machine_id != *mid
                {
                    return false;
                }
                if let Some(ref cfg) = query.agent_config_id
                    && s.agent_config_id.as_deref() != Some(cfg.as_str())
                {
                    return false;
                }
                if let Some(ref role) = query.agent_role_id
                    && s.agent_role_id.as_deref() != Some(role.as_str())
                {
                    return false;
                }
                match archive_scope {
                    McpSessionArchiveScope::Active if s.archived => return false,
                    McpSessionArchiveScope::Archived if !s.archived => return false,
                    _ => {}
                }
                if query.created_by.as_deref() == Some("me")
                    && s.owner_user_id != requester_user_id.0
                {
                    return false;
                }
                if let Some(ref ob) = opened_by_resolved
                    && s.opened_by_session_id.as_deref() != Some(ob.as_str())
                {
                    return false;
                }
                if let Some(ref pc) = parent_conv_resolved {
                    let logical_parent = resolve_logical_parent_id(s)
                        .map(|pid| resolve_root_conversation_id(&pid, &all).unwrap_or(pid));
                    if pc == "none" {
                        if s.parent_session_id.is_some() || logical_parent.is_some() {
                            return false;
                        }
                    } else {
                        let target_root =
                            resolve_root_conversation_id(pc, &all).unwrap_or_else(|| pc.clone());
                        if logical_parent.as_deref() != Some(target_root.as_str()) {
                            return false;
                        }
                    }
                }
                if let Some(ref p) = parent_resolved
                    && s.parent_session_id.as_deref() != Some(p.as_str())
                {
                    return false;
                }
                if let Some(ref ctx_filter) = query.execution_context
                    && !matches_execution_context(s, ctx_filter)
                {
                    return false;
                }
                if let Some(after_ms) = updated_after_ms
                    && s.last_activity_ms <= after_ms
                {
                    return false;
                }
                if let Some(ref pr_filter) = query.pull_request
                    && !matches_pull_request(s, pr_filter)
                {
                    return false;
                }
                true
            })
            .collect();

        candidates.sort_by(|a, b| {
            b.last_activity_ms
                .cmp(&a.last_activity_ms)
                .then_with(|| b.id.cmp(&a.id))
        });

        if let Some(ref cur) = cursor_parsed {
            candidates.retain(|s| {
                let act = format_iso_millis(s.last_activity_ms);
                act < cur.last_activity_at || (act == cur.last_activity_at && s.id < cur.id)
            });
        }

        let limit = query.limit.unwrap_or(DEFAULT_MCP_SESSION_LIST_LIMIT);
        let mut matches = Vec::new();
        for meta in candidates {
            if matches.len() > limit {
                break;
            }
            let (live, active_turn_id, queued_count, _) = self
                .resolve_execution_snapshot(&workspace_id, meta, HistoryRead::LocalList)
                .await;
            let (exec_state, _) = Self::resolve_execution_state_and_phase(
                &live,
                active_turn_id.as_deref(),
                queued_count,
            );
            if let Some(ref wanted_state) = query.execution_state
                && exec_state != wanted_state.as_str()
            {
                continue;
            }
            let summary = Self::build_session_summary(
                meta,
                &requester_user_id,
                &all,
                &live,
                Some(exec_state),
            );
            matches.push((meta, summary));
        }

        let has_more = matches.len() > limit;
        if has_more {
            matches.truncate(limit);
        }
        let next_cursor = if has_more && let Some((last_meta, _)) = matches.last() {
            let cur = SessionListCursor {
                v: 1,
                fingerprint,
                last_activity_at: format_iso_millis(last_meta.last_activity_ms),
                id: last_meta.id.clone(),
            };
            let encoded = serde_json::to_vec(&cur).map_err(|err| {
                PortError::from_source(PortErrorKind::Internal, err.to_string(), err)
            })?;
            Some(URL_SAFE_NO_PAD.encode(encoded))
        } else {
            None
        };
        let items: Vec<Value> = matches.into_iter().map(|(_, summary)| summary).collect();
        let mut resp = serde_json::Map::new();
        resp.insert("items".to_string(), Value::Array(items));
        if let Some(nc) = next_cursor {
            resp.insert("nextCursor".to_string(), json!(nc));
        }
        Ok(ok_json(Value::Object(resp)))
    }

    pub(crate) async fn mcp_get_session_statuses(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        session_ids: Vec<String>,
    ) -> PortResult<AppResponse> {
        let (requester_user_id, caller_sid) =
            self.authorize_mcp_caller(caller, &workspace_id).await?;
        if session_ids.len() > MAX_MCP_STATUS_BATCH_SIZE {
            return Ok(mcp_err(
                "INVALID_INPUT",
                format!("sessionIds exceeds maximum batch size of {MAX_MCP_STATUS_BATCH_SIZE}"),
                false,
            ));
        }
        let mut seen = BTreeSet::new();
        for raw in &session_ids {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(mcp_err(
                    "INVALID_INPUT",
                    "sessionIds entries must be non-empty strings",
                    false,
                ));
            }
            if !seen.insert(trimmed.to_string()) {
                return Ok(mcp_err("INVALID_INPUT", "sessionIds must be unique", false));
            }
        }

        let all = self
            .load_session_read_metas(
                &workspace_id,
                &caller_sid,
                session_ids
                    .first()
                    .filter(|_| session_ids.len() == 1)
                    .map(String::as_str),
            )
            .await?;
        let (unread_items, delegated_ops) = if !caller_sid.0.is_empty() {
            let deps_d = Arc::clone(&self.deps);
            let ws_d = workspace_id.clone();
            let caller_sid_d = caller_sid.clone();
            let req_uid_d = requester_user_id.clone();
            tokio::task::spawn_blocking(move || {
                let unread = deps_d
                    .inbox
                    .list_unread_completed_items(&ws_d, &caller_sid_d, &req_uid_d, 50)
                    .unwrap_or_default();
                let delegated = if unread.is_empty() {
                    deps_d
                        .inbox
                        .list_delegated_results(&ws_d, Some(&caller_sid_d), 200)
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                (unread, delegated)
            })
            .await
            .unwrap_or_default()
        } else {
            (Vec::new(), Vec::new())
        };

        let remote_sync = self.remote_sync_handle_cloned();
        let mut items = Vec::with_capacity(session_ids.len());
        let mut synced_remote_sids = BTreeSet::new();
        for raw_sid in session_ids {
            let resolved_sid = match self.resolve_session_selector(
                Some(&raw_sid),
                &workspace_id,
                &caller_sid,
                &requester_user_id,
                &all,
            ) {
                Ok(id) => id,
                Err(err) => {
                    items.push(McpSessionStatusItem {
                        session_id: raw_sid,
                        ok: false,
                        value: None,
                        error: Some(err),
                    });
                    continue;
                }
            };
            let Some(meta) = all.get(&resolved_sid) else {
                items.push(McpSessionStatusItem {
                    session_id: resolved_sid.clone(),
                    ok: false,
                    value: None,
                    error: Some(self.build_session_not_found_error(
                        &resolved_sid,
                        &caller_sid,
                        &requester_user_id,
                        &all,
                    )),
                });
                continue;
            };

            if synced_remote_sids.insert(resolved_sid.clone()) {
                self.sync_remote_session_for_read(
                    &workspace_id,
                    &resolved_sid,
                    Some(meta.machine_id.as_str()),
                    meta.history_backend.as_deref(),
                )
                .await;
            }

            let (live, active_turn_id, queued_count, last_turn_failure) = self
                .resolve_session_live_and_snapshot(&workspace_id, meta, true)
                .await;
            let (execution_state, phase) = Self::resolve_execution_state_and_phase(
                &live,
                active_turn_id.as_deref(),
                queued_count,
            );
            let machine_state = if meta.machine_id == self.deps.machine_id.0 {
                "online"
            } else if meta.machine_id.is_empty() {
                "unknown"
            } else {
                match remote_sync
                    .as_ref()
                    .map(|sync| sync.machine_presence(&workspace_id.0, &meta.machine_id))
                {
                    Some(RemoteMachinePresence::Online) => "online",
                    Some(RemoteMachinePresence::Offline) => "offline",
                    Some(RemoteMachinePresence::Unknown) | None => "unknown",
                }
            };
            let quality = if live.fresh {
                "fresh"
            } else if machine_state == "online" {
                "stale"
            } else {
                "unavailable"
            };

            let summary = Self::build_session_summary(
                meta,
                &requester_user_id,
                &all,
                &live,
                Some(execution_state),
            );

            let mut exec_obj = serde_json::Map::new();
            exec_obj.insert("executionState".to_string(), json!(execution_state));
            exec_obj.insert("phase".to_string(), json!(phase));
            if let Some(tid) = &active_turn_id {
                exec_obj.insert("activeTurnId".to_string(), json!(tid));
            }
            exec_obj.insert("queuedTurnCount".to_string(), json!(queued_count));
            if let Some(ls) = live.live_status {
                exec_obj.insert("liveStatus".to_string(), json!(ls));
            }
            exec_obj.insert("liveSource".to_string(), json!(live.source));
            if live.working {
                let mut act_obj = serde_json::Map::new();
                if let Some(ts) = live.turn_started_at {
                    act_obj.insert(
                        "turnStartedAt".to_string(),
                        json!(format_iso_millis(i64::try_from(ts).unwrap_or(0))),
                    );
                }
                if let Some(lo) = live.last_output_at {
                    act_obj.insert(
                        "lastOutputAt".to_string(),
                        json!(format_iso_millis(i64::try_from(lo).unwrap_or(0))),
                    );
                }
                if let Some(ca) = &live.current_action {
                    act_obj.insert("currentAction".to_string(), json!(ca));
                }
                act_obj.insert("queuedInputs".to_string(), json!(queued_count));
                exec_obj.insert("activity".to_string(), Value::Object(act_obj));
            }

            let actions = if meta.archived {
                json!({
                    "chat": "forbidden",
                    "reason": {
                        "code": "SESSION_ARCHIVED",
                        "message": "Session is archived.",
                        "retryable": false,
                    }
                })
            } else if machine_state == "offline" {
                let is_auto_wake_cloud = self.is_connected_composition()
                    && !meta.machine_id.is_empty()
                    && self.data_plane.as_deref().is_some_and(|dp| {
                        crate::mcp_cloud_wake::read_machine_host_type_in_meta(
                            dp,
                            &workspace_id,
                            &meta.machine_id,
                        )
                        .as_deref()
                            == Some("cloud")
                    });
                if is_auto_wake_cloud {
                    json!({ "chat": "allowed" })
                } else {
                    json!({
                        "chat": "temporarily_blocked",
                        "reason": {
                            "code": "MACHINE_OFFLINE",
                            "message": "Session Machine is offline.",
                            "retryable": true,
                        }
                    })
                }
            } else {
                json!({ "chat": "allowed" })
            };

            let unread_ops: Vec<Value> = if !unread_items.is_empty() {
                unread_items
                    .iter()
                    .filter(|op| op.target_session_id == resolved_sid)
                    .map(|op| {
                        let mut op_obj = serde_json::Map::new();
                        op_obj.insert("operationId".to_string(), json!(op.operation_id));
                        if let Some(at) = &op.completed_at {
                            op_obj.insert("completedAt".to_string(), json!(at));
                        }
                        op_obj.insert("status".to_string(), json!(op.status.as_wire_str()));
                        if let Some(aid) = &op.assistant_turn_id {
                            op_obj.insert("assistantTurnId".to_string(), json!(aid));
                        }
                        Value::Object(op_obj)
                    })
                    .collect()
            } else {
                delegated_ops
                    .iter()
                    .filter(|op| op.child_session_id.0 == resolved_sid)
                    .map(|op| {
                        let mut op_obj = serde_json::Map::new();
                        op_obj.insert("operationId".to_string(), json!(op.operation_id));
                        op_obj.insert(
                            "status".to_string(),
                            json!(if op.succeeded { "succeeded" } else { "failed" }),
                        );
                        if let Some(st) = &op.source_turn_id {
                            op_obj.insert("sourceTurnId".to_string(), json!(st.0));
                        }
                        Value::Object(op_obj)
                    })
                    .collect()
            };

            let mut val_obj = serde_json::Map::new();
            val_obj.insert("summary".to_string(), summary);
            if let Some(failure) = last_turn_failure {
                val_obj.insert("lastTurnFailure".to_string(), failure);
            }
            if !unread_ops.is_empty() {
                val_obj.insert(
                    "unreadCompletedOperations".to_string(),
                    Value::Array(unread_ops),
                );
            }
            val_obj.insert("execution".to_string(), Value::Object(exec_obj));
            val_obj.insert("machine".to_string(), json!({ "state": machine_state }));
            val_obj.insert(
                "observation".to_string(),
                json!({
                    "quality": quality,
                    "observedAt": format_iso_millis(live.observed_at_ms),
                }),
            );
            val_obj.insert("actions".to_string(), actions);
            let resolved_config_options = meta.config_options.clone().or_else(|| {
                self.data_plane
                    .as_ref()
                    .and_then(|dp| {
                        dp.read_session_meta_fields_map(&workspace_id, &resolved_sid)
                            .ok()
                            .flatten()
                    })
                    .and_then(|fields| {
                        fields
                            .get("configOptions")
                            .and_then(Value::as_array)
                            .cloned()
                    })
            });
            if let Some(opts) = resolved_config_options {
                val_obj.insert("configOptions".to_string(), Value::Array(opts));
            }

            items.push(McpSessionStatusItem {
                session_id: resolved_sid,
                ok: true,
                value: Some(Value::Object(val_obj)),
                error: None,
            });
        }

        let payload = serde_json::to_value(McpSessionStatusesPayload { items })
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
        Ok(ok_json(payload))
    }

    pub(super) async fn get_session_history(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        request: TranscriptRequest,
    ) -> PortResult<AppResponse> {
        let (mut query, cli) = match request {
            TranscriptRequest::Mcp(query) => (query, false),
            TranscriptRequest::Cli { session_id, limit } => (
                McpSessionHistoryQuery {
                    session_id: Some(session_id.0),
                    limit,
                    ..Default::default()
                },
                true,
            ),
        };
        let (requester_user_id, caller_sid) =
            self.authorize_mcp_caller(caller, &workspace_id).await?;
        query.cursor = query
            .cursor
            .take()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty());

        if query.turn_id.is_none() {
            if query.offset.is_some() {
                return Ok(mcp_err("INVALID_INPUT", "offset requires turnId", false));
            }
        } else {
            if let Some(tid) = query.turn_id.as_deref()
                && tid.trim().is_empty()
            {
                return Ok(mcp_err("INVALID_INPUT", "turnId cannot be empty", false));
            }
            for (name, present) in [
                ("cursor", query.cursor.is_some()),
                ("limit", query.limit.is_some()),
                ("direction", query.direction.is_some()),
                ("role", query.role.is_some()),
                ("since", query.since.is_some()),
            ] {
                if present {
                    return Ok(mcp_err(
                        "INVALID_INPUT",
                        format!("{name} pages a transcript; turnId reads one entry"),
                        false,
                    ));
                }
            }
        }
        if let Some(limit) = query.limit
            && (limit == 0 || (!cli && limit > MAX_MCP_SESSION_HISTORY_LIMIT))
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                format!("limit must be between 1 and {MAX_MCP_SESSION_HISTORY_LIMIT}"),
                false,
            ));
        }
        if let Some(max_chars) = query.max_chars
            && !(1..=MAX_MCP_SESSION_HISTORY_CHARS).contains(&max_chars)
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                format!("maxChars must be between 1 and {MAX_MCP_SESSION_HISTORY_CHARS}"),
                false,
            ));
        }
        if let Some(max_tokens) = query.max_tokens
            && !(1..=MAX_MCP_SESSION_HISTORY_TOKENS).contains(&max_tokens)
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                format!("maxTokens must be between 1 and {MAX_MCP_SESSION_HISTORY_TOKENS}"),
                false,
            ));
        }
        let direction = match query.direction.as_deref() {
            None | Some("backward") => "backward",
            Some("forward") => "forward",
            Some(_) => {
                return Ok(mcp_err(
                    "INVALID_INPUT",
                    "direction must be 'backward' or 'forward'",
                    false,
                ));
            }
        };
        if let Some(ref role) = query.role
            && role != "user"
            && role != "assistant"
        {
            return Ok(mcp_err(
                "INVALID_INPUT",
                "role must be 'user' or 'assistant'",
                false,
            ));
        }
        let format_mode = match query.format.as_deref() {
            None | Some("json") => "json",
            Some("compact") => "compact",
            Some(_) => {
                return Ok(mcp_err(
                    "INVALID_INPUT",
                    "format must be 'json' or 'compact'",
                    false,
                ));
            }
        };
        let since_ms = match query.since.as_deref() {
            Some(s) => match parse_iso_ms(s) {
                Some(ms) => Some(ms),
                None => {
                    return Ok(mcp_err(
                        "INVALID_INPUT",
                        "since must be a valid ISO-8601 datetime",
                        false,
                    ));
                }
            },
            None => None,
        };

        let all = self
            .load_session_read_metas(&workspace_id, &caller_sid, query.session_id.as_deref())
            .await?;
        let target_sid = match self.resolve_session_selector(
            query.session_id.as_deref(),
            &workspace_id,
            &caller_sid,
            &requester_user_id,
            &all,
        ) {
            Ok(id) => id,
            Err(err) => {
                return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                    error: err,
                }));
            }
        };
        let Some(target_meta) = all.get(&target_sid) else {
            let raw_input = query.session_id.as_deref().unwrap_or(&target_sid);
            return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                error: self.build_session_not_found_error(
                    raw_input,
                    &caller_sid,
                    &requester_user_id,
                    &all,
                ),
            }));
        };
        if let Err(err) = self.authorize_session_history_read(
            &workspace_id,
            &requester_user_id,
            target_meta,
            &all,
        ) {
            return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                error: err,
            }));
        }

        self.sync_remote_session_for_read(
            &workspace_id,
            &target_sid,
            Some(target_meta.machine_id.as_str()),
            target_meta.history_backend.as_deref(),
        )
        .await;

        let (raw_entries, _) = self
            .read_session_raw_history_entries(
                &workspace_id,
                &target_sid,
                target_meta.history_backend.as_deref(),
            )
            .await?;

        let verbose = query.verbose.unwrap_or(false);
        let payload = if let Some(turn_id) = query.turn_id.as_deref().map(str::trim) {
            let Some(found) = raw_entries
                .iter()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
            else {
                return Ok(mcp_err(
                    "TURN_NOT_FOUND",
                    format!("No visible entry {turn_id} in Session {target_sid}."),
                    false,
                ));
            };
            let Some(transcript_text) = extract_transcript_text(found, false) else {
                return Ok(mcp_err(
                    "TURN_NOT_FOUND",
                    format!("No visible entry {turn_id} in Session {target_sid}."),
                    false,
                ));
            };
            let role = found.get("role").and_then(Value::as_str).unwrap_or("");
            let full_text = if role == "assistant" {
                assistant_output_text(found).unwrap_or(transcript_text)
            } else {
                transcript_text
            };
            let chars: Vec<char> = full_text.chars().collect();
            let offset = query.offset.unwrap_or(0).min(chars.len());
            let remaining = chars.len() - offset;
            let max_count = match query.max_chars {
                Some(mc) => mc.min(remaining),
                None if query.max_tokens.is_some() => remaining,
                None => DEFAULT_TURN_READ_CHARS.min(remaining),
            };
            let timestamp = found
                .get("timestamp")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format_iso_millis(target_meta.created_at_ms));
            let completed_at = parse_timestamp_ms(found.get("endedAt")).map(format_iso_millis);
            let author = found.get("author").map(|a| {
                if verbose {
                    a.clone()
                } else {
                    compact_history_author(a, &target_sid)
                }
            });
            let render_turn = |count: usize| -> Value {
                let end = offset + count;
                let text: String = chars[offset..end].iter().collect();
                let mut item = serde_json::Map::new();
                item.insert("id".to_string(), json!(turn_id));
                item.insert("role".to_string(), json!(role));
                if let Some(ref a) = author {
                    item.insert("author".to_string(), a.clone());
                }
                item.insert("timestamp".to_string(), json!(timestamp));
                if let Some(ref c) = completed_at {
                    item.insert("completedAt".to_string(), json!(c));
                }
                item.insert("totalChars".to_string(), json!(chars.len()));
                item.insert("offset".to_string(), json!(offset));
                if end < chars.len() {
                    item.insert("nextOffset".to_string(), json!(end));
                }
                item.insert("text".to_string(), json!(text));
                json!({
                    "sessionId": target_sid,
                    "item": Value::Object(item),
                })
            };
            let fits_turn = |reply: &Value| -> bool {
                let Ok(serialized) = serde_json::to_string(reply) else {
                    return false;
                };
                if serialized.len() > MAX_MCP_SESSION_HISTORY_BYTES {
                    return false;
                }
                if let Some(max_tok) = query.max_tokens
                    && let Some(t) = reply.pointer("/item/text").and_then(Value::as_str)
                    && estimate_text_tokens(t) > max_tok
                {
                    return false;
                }
                true
            };
            let mut reply = render_turn(max_count);
            if !fits_turn(&reply) {
                let mut low = 0usize;
                let mut high = max_count;
                let mut best = render_turn(0);
                while low <= high {
                    let mid = low + (high - low) / 2;
                    let candidate = render_turn(mid);
                    if fits_turn(&candidate) {
                        best = candidate;
                        low = mid + 1;
                    } else if mid == 0 {
                        break;
                    } else {
                        high = mid - 1;
                    }
                }
                reply = best;
            }
            reply
        } else {
            let cursor_pos: Option<usize> = match query.cursor.as_deref() {
                None => None,
                Some(raw) => {
                    let Ok(bytes) = URL_SAFE_NO_PAD.decode(raw) else {
                        return Ok(mcp_err(
                            "CURSOR_INVALID",
                            "History cursor is malformed, belongs to a different Session, or was issued for the other direction.",
                            false,
                        ));
                    };
                    let Ok(cur) = serde_json::from_slice::<HistoryCursorV1>(&bytes) else {
                        return Ok(mcp_err(
                            "CURSOR_INVALID",
                            "History cursor is malformed, belongs to a different Session, or was issued for the other direction.",
                            false,
                        ));
                    };
                    if cur.v != 1 || cur.session_id != target_sid {
                        return Ok(mcp_err(
                            "CURSOR_INVALID",
                            "History cursor is malformed, belongs to a different Session, or was issued for the other direction.",
                            false,
                        ));
                    }
                    let pos = if direction == "backward" {
                        cur.before_index
                    } else {
                        cur.from_index
                    };
                    let Some(p) = pos else {
                        return Ok(mcp_err(
                            "CURSOR_INVALID",
                            "History cursor is malformed, belongs to a different Session, or was issued for the other direction.",
                            false,
                        ));
                    };
                    Some(p)
                }
            };

            let limit = query.limit.unwrap_or(if cli {
                raw_entries.len()
            } else {
                DEFAULT_MCP_SESSION_HISTORY_LIMIT
            });
            let max_tokens = query
                .max_tokens
                .unwrap_or(DEFAULT_MCP_SESSION_HISTORY_TOKENS);
            let is_matching_visible = |entry: &Value| -> Option<String> {
                let role = entry.get("role").and_then(Value::as_str)?;
                if let Some(ref wanted_role) = query.role
                    && role != wanted_role.as_str()
                {
                    return None;
                }
                if let Some(after_ms) = since_ms {
                    let ts_ms = parse_timestamp_ms(entry.get("timestamp")).unwrap_or(0);
                    if ts_ms < after_ms {
                        return None;
                    }
                }
                extract_transcript_text(entry, true)
            };

            let mut selected_indices: Vec<(usize, String)> = Vec::new();
            let mut has_older = false;
            let mut forward_next_pos = 0usize;

            let mut visible_total = 0usize;
            if cli {
                for (idx, entry) in raw_entries.iter().enumerate().rev() {
                    if let Some(text) = is_matching_visible(entry) {
                        visible_total += 1;
                        if selected_indices.len() < limit {
                            selected_indices.push((idx, text));
                        }
                    }
                }
                selected_indices.reverse();
            } else if direction == "backward" {
                let end = cursor_pos
                    .unwrap_or(raw_entries.len())
                    .min(raw_entries.len());
                let mut idx = end;
                while idx > 0 && selected_indices.len() < limit {
                    idx -= 1;
                    if let Some(text) = is_matching_visible(&raw_entries[idx]) {
                        selected_indices.push((idx, text));
                    }
                }
                selected_indices.reverse();
                has_older = selected_indices
                    .first()
                    .map(|(first_idx, _)| *first_idx > 0)
                    .unwrap_or(false);
            } else {
                let start = cursor_pos.unwrap_or(0).min(raw_entries.len());
                let mut idx = start;
                while idx < raw_entries.len() && selected_indices.len() < limit {
                    if let Some(text) = is_matching_visible(&raw_entries[idx]) {
                        selected_indices.push((idx, text));
                    }
                    idx += 1;
                }
                forward_next_pos = idx;
            }

            let mut failed_turns = BTreeMap::new();
            for (idx, _) in &selected_indices {
                let entry = &raw_entries[*idx];
                if entry.get("role").and_then(Value::as_str) == Some("user")
                    && entry.get("status").and_then(Value::as_str) == Some("failed")
                    && let Some(uid) = entry.get("id").and_then(Value::as_str)
                {
                    let scan_end = raw_entries.len().min(*idx + FAILURE_NOTICE_SCAN_ROWS);
                    let mut notices = Vec::new();
                    for next in &raw_entries[*idx + 1..scan_end] {
                        let role = next.get("role").and_then(Value::as_str);
                        if role == Some("user") {
                            break;
                        }
                        if role == Some("system") {
                            notices.push(next);
                        }
                    }
                    let notice = extract_chat_failure_notice(&notices);
                    let reason = notice
                        .as_ref()
                        .map(|n| classify_failure_reason(n.reason.as_deref(), n.message.as_deref()))
                        .unwrap_or("unknown");
                    let detail = notice
                        .filter(|n| n.reason.as_deref() == Some("workdir_resolution_failed"))
                        .and_then(|n| n.message)
                        .and_then(|message| github_checkout_failure_detail(&message));
                    failed_turns.insert(uid.to_string(), (reason, detail));
                }
            }

            let mut rows: Vec<Value> = selected_indices
                .into_iter()
                .map(|(idx, raw_text)| {
                    let entry = &raw_entries[idx];
                    let id = entry
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let role = entry
                        .get("role")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let timestamp = entry
                        .get("timestamp")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| format_iso_millis(target_meta.created_at_ms));
                    let completed_at =
                        parse_timestamp_ms(entry.get("endedAt")).map(format_iso_millis);
                    let mut obj = serde_json::Map::new();
                    obj.insert("index".to_string(), json!(idx));
                    obj.insert("id".to_string(), json!(id));
                    obj.insert("role".to_string(), json!(role));
                    if let Some(a) = entry.get("author") {
                        let authored = if verbose {
                            a.clone()
                        } else {
                            compact_history_author(a, &target_sid)
                        };
                        obj.insert("author".to_string(), authored);
                    }
                    obj.insert("timestamp".to_string(), json!(timestamp));
                    if let Some(c) = completed_at {
                        obj.insert("completedAt".to_string(), json!(c));
                    }
                    if let Some(mc) = query.max_chars {
                        let chars: Vec<char> = raw_text.chars().collect();
                        if chars.len() > mc {
                            let truncated: String = chars[..mc].iter().collect();
                            obj.insert("text".to_string(), json!(truncated));
                            obj.insert("truncated".to_string(), json!(true));
                            obj.insert("originalChars".to_string(), json!(chars.len()));
                        } else {
                            obj.insert("text".to_string(), json!(raw_text));
                        }
                    } else {
                        obj.insert("text".to_string(), json!(raw_text));
                    }
                    let failure_key = if role == "assistant" {
                        entry.get("userTurnId").and_then(Value::as_str)
                    } else {
                        Some(id.as_str())
                    };
                    if let Some(key) = failure_key
                        && let Some((reason, detail)) = failed_turns.get(key)
                    {
                        obj.insert("isError".to_string(), json!(true));
                        obj.insert("errorReason".to_string(), json!(reason));
                        if let Some(detail) = detail {
                            obj.insert("errorDetail".into(), json!(detail));
                        }
                    }
                    Value::Object(obj)
                })
                .collect();

            if cli {
                return Ok(ok_json(json!({
                    "sessionId": target_sid,
                    "total": visible_total,
                    "hasMore": visible_total > rows.len(),
                    "items": rows,
                })));
            }

            let mut trimmed = false;
            let make_page = |cur_rows: &[Value], is_trimmed: bool| -> Value {
                let mut page = serde_json::Map::new();
                page.insert("sessionId".to_string(), json!(target_sid));
                page.insert("items".to_string(), Value::Array(cur_rows.to_vec()));
                if direction == "forward" {
                    let from_idx = if is_trimmed
                        && let Some(last_idx) = cur_rows
                            .last()
                            .and_then(|r| r.get("index"))
                            .and_then(Value::as_u64)
                    {
                        usize::try_from(last_idx).unwrap_or(0) + 1
                    } else {
                        forward_next_pos
                    };
                    let cur = HistoryCursorV1 {
                        v: 1,
                        session_id: target_sid.clone(),
                        before_index: None,
                        from_index: Some(from_idx),
                    };
                    if let Ok(bytes) = serde_json::to_vec(&cur) {
                        page.insert(
                            "nextCursor".to_string(),
                            json!(URL_SAFE_NO_PAD.encode(bytes)),
                        );
                    }
                } else if (has_older || is_trimmed)
                    && let Some(first_idx) = cur_rows
                        .first()
                        .and_then(|r| r.get("index"))
                        .and_then(Value::as_u64)
                {
                    let cur = HistoryCursorV1 {
                        v: 1,
                        session_id: target_sid.clone(),
                        before_index: Some(usize::try_from(first_idx).unwrap_or(0)),
                        from_index: None,
                    };
                    if let Ok(bytes) = serde_json::to_vec(&cur) {
                        page.insert(
                            "nextCursor".to_string(),
                            json!(URL_SAFE_NO_PAD.encode(bytes)),
                        );
                    }
                }
                Value::Object(page)
            };

            let exceeds_budget = |cur_rows: &[Value], is_trimmed: bool| -> bool {
                let candidate = make_page(cur_rows, is_trimmed);
                let Ok(serialized) = serde_json::to_string(&candidate) else {
                    return true;
                };
                serialized.len() > MAX_MCP_SESSION_HISTORY_BYTES
                    || estimate_text_tokens(&serialized) > max_tokens
            };

            while rows.len() > 1 && exceeds_budget(&rows, trimmed) {
                if direction == "forward" {
                    rows.pop();
                } else {
                    rows.remove(0);
                }
                trimmed = true;
            }
            if rows.len() == 1 && exceeds_budget(&rows, trimmed) {
                let first = rows[0].clone();
                if let Some(orig_text) = first.get("text").and_then(Value::as_str) {
                    let orig_bytes = orig_text.len();
                    let chars: Vec<char> = orig_text.chars().collect();
                    let (fitted_text, kept_bytes) =
                        fit_head_tail_chars(&chars, "\n…\n", |candidate_text| {
                            let mut patched = first.clone();
                            if let Some(obj) = patched.as_object_mut() {
                                obj.insert("text".to_string(), json!(candidate_text));
                                obj.insert("truncated".to_string(), json!(true));
                                obj.insert("omittedBytes".to_string(), json!(orig_bytes));
                            }
                            !exceeds_budget(&[patched], trimmed)
                        });
                    if let Some(obj) = rows[0].as_object_mut() {
                        obj.insert("text".to_string(), json!(fitted_text));
                        obj.insert("truncated".to_string(), json!(true));
                        obj.insert(
                            "omittedBytes".to_string(),
                            json!(orig_bytes.saturating_sub(kept_bytes)),
                        );
                    }
                }
            }
            make_page(&rows, trimmed)
        };

        if !caller_sid.0.is_empty() {
            let ack_turn_ids = extract_completely_read_assistant_turn_ids(&payload);
            if !ack_turn_ids.is_empty() {
                let deps_ack = Arc::clone(&self.deps);
                let ws_ack = workspace_id.clone();
                let caller_ack = caller_sid.clone();
                let uid_ack = requester_user_id.clone();
                let target_ack = target_sid.clone();
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                match tokio::task::spawn_blocking(move || {
                    deps_ack.inbox.acknowledge_read_assistant_turns(
                        &ws_ack,
                        &caller_ack,
                        &uid_ack,
                        &target_ack,
                        &ack_turn_ids,
                        now_ms,
                    )
                })
                .await
                {
                    Ok(Ok(_)) => {}
                    Ok(Err(err)) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %workspace_id.0,
                            target_session_id = %target_sid,
                            error = %err,
                            "failed to acknowledge read assistant turns"
                        );
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %workspace_id.0,
                            target_session_id = %target_sid,
                            error = %err,
                            "read acknowledgement task panicked or cancelled"
                        );
                    }
                }
            }
        }

        if format_mode == "compact" {
            Ok(ok_text(format_session_history_compact(&payload)))
        } else {
            Ok(ok_json(payload))
        }
    }

    pub(crate) async fn mcp_list_session_queue(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: SessionId,
        session_selector: String,
    ) -> PortResult<AppResponse> {
        const MAX_QUEUE_LIST_ITEMS: usize = 50;
        const QUEUE_PREVIEW_CHARS: usize = 100;

        let (requester_user_id, auth_caller_sid) =
            self.authorize_mcp_caller(caller, &workspace_id).await?;
        let caller_sid = if invoking_session_id.0.trim().is_empty() {
            auth_caller_sid
        } else {
            invoking_session_id
        };
        let all = self.load_workspace_session_metas(&workspace_id).await?;
        let target_sid = match self.resolve_session_selector(
            Some(session_selector.trim()),
            &workspace_id,
            &caller_sid,
            &requester_user_id,
            &all,
        ) {
            Ok(id) => id,
            Err(err) => {
                return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                    error: err,
                }));
            }
        };
        let Some(target_meta) = all.get(&target_sid) else {
            return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                error: self.build_session_not_found_error(
                    &session_selector,
                    &caller_sid,
                    &requester_user_id,
                    &all,
                ),
            }));
        };
        if let Err(err) = self.authorize_session_history_read(
            &workspace_id,
            &requester_user_id,
            target_meta,
            &all,
        ) {
            return Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                error: err,
            }));
        }

        self.sync_remote_session_for_read(
            &workspace_id,
            &target_sid,
            Some(target_meta.machine_id.as_str()),
            target_meta.history_backend.as_deref(),
        )
        .await;

        let (raw_entries, _) = self
            .read_session_raw_history_entries(
                &workspace_id,
                &target_sid,
                target_meta.history_backend.as_deref(),
            )
            .await?;
        let mq_entries = match &self.data_plane {
            Some(dp) => {
                let dp_c = Arc::clone(dp);
                let ws_c = workspace_id.clone();
                let sid_c = target_sid.clone();
                tokio::task::spawn_blocking(move || {
                    dp_c.read_loro_session_mq_entries(&ws_c, &sid_c)
                })
                .await
                .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
                .unwrap_or_default()
            }
            None => Vec::new(),
        };

        let mut items = Vec::new();
        let mut seen_turn_ids = BTreeSet::new();
        let caller_sid_str = caller_sid.0.as_str();

        let retired = retired_turn_ids(target_meta, &raw_entries);
        for entry in &raw_entries {
            if items.len() >= MAX_QUEUE_LIST_ITEMS {
                break;
            }
            if entry.get("role").and_then(Value::as_str) != Some("user") {
                continue;
            }
            let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
            if !matches!(status, "pending" | "seen") {
                continue;
            }
            if entry
                .pointer("/inputConfig/_lodyDeliveryKind")
                .and_then(Value::as_str)
                == Some("steer")
            {
                continue;
            }
            let Some(tid) = entry
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if retired.contains(tid) || !seen_turn_ids.insert(tid.to_string()) {
                continue;
            }
            let (sender, own) = format_queued_sender(entry.get("author"), caller_sid_str);
            let raw_text = entry
                .pointer("/inputConfig/prompt")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| extract_transcript_text(entry, false))
                .unwrap_or_default();
            let preview: String = raw_text.chars().take(QUEUE_PREVIEW_CHARS).collect();
            let queued_at = entry
                .get("timestamp")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format_iso_millis(target_meta.created_at_ms));
            items.push(json!({
                "userTurnId": tid,
                "status": status,
                "queuedAt": queued_at,
                "sender": sender,
                "own": own,
                "preview": preview,
            }));
        }

        for mq in &mq_entries {
            if items.len() >= MAX_QUEUE_LIST_ITEMS {
                break;
            }
            if mq.get("paused").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let tid = mq
                .get("userTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| mq.get("_queueCid").and_then(Value::as_str).unwrap_or(""));
            if tid.is_empty() || !seen_turn_ids.insert(tid.to_string()) {
                continue;
            }
            let (sender, own) = format_queued_sender(mq.get("author"), caller_sid_str);
            let raw_text = mq
                .get("task")
                .and_then(Value::as_str)
                .or_else(|| {
                    mq.pointer("/acpSessionConfig/prompt")
                        .and_then(Value::as_str)
                })
                .unwrap_or("");
            let preview: String = raw_text.chars().take(QUEUE_PREVIEW_CHARS).collect();
            let queued_at = mq
                .get("createdAt")
                .and_then(Value::as_i64)
                .map(format_iso_millis)
                .unwrap_or_else(|| format_iso_millis(target_meta.created_at_ms));
            items.push(json!({
                "userTurnId": tid,
                "status": "pending",
                "queuedAt": queued_at,
                "sender": sender,
                "own": own,
                "preview": preview,
            }));
        }

        Ok(ok_json(json!({
            "sessionId": target_sid,
            "items": items,
        })))
    }
}

fn format_queued_sender(author: Option<&Value>, caller_sid: &str) -> (Value, bool) {
    let kind = author
        .and_then(|a| a.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    if kind == "agent" {
        let sender_sid = author
            .and_then(|a| a.get("sessionId"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let own = !caller_sid.is_empty() && sender_sid == caller_sid;
        return (json!({ "kind": "agent", "sessionId": sender_sid }), own);
    }
    (json!({ "kind": kind }), false)
}

fn extract_completely_read_assistant_turn_ids(payload: &Value) -> Vec<String> {
    if let Some(item) = payload.get("item").and_then(Value::as_object) {
        if item.get("role").and_then(Value::as_str) == Some("assistant")
            && item.get("nextOffset").is_none()
            && let Some(id) = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            return vec![id.to_string()];
        }
        return Vec::new();
    }
    let Some(items) = payload.get("items").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            if obj.get("role").and_then(Value::as_str) != Some("assistant") {
                return None;
            }
            if obj.get("truncated").and_then(Value::as_bool) == Some(true)
                || obj.get("omittedBytes").is_some()
            {
                return None;
            }
            obj.get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
        .collect()
}
