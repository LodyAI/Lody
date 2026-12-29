//! `session/fork`: clones a completed Session through one assistant turn into a new
//! target Session, aligned with TS `apps/cli/src/session/session-fork-service.ts`.
//!
//! The ACP side is always deferred: the target Meta carries `pendingAcpFork`
//! (`sourceAcpSessionId` + `forkSessionTurnId`), and the target's first dispatched turn
//! opens its agent with native `session/fork` in the target working directory
//! ([`launch_pending_fork_port`]). History is written before Meta so a visible target
//! always has its copied transcript, and a retry of the same request is idempotent.

use crate::DaemonRuntime;
use crate::loro_workdir::resolve_loro_session_workdir;
use crate::text::non_empty_str;
use lody_ports::{
    AcpForkRequest, DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, LoroMetaSessionInfo,
    LoroSessionDocMutation, PortError, PortErrorKind, PortResult, SessionForkErrorCode,
    SessionForkPort, SessionForkResponse, SessionForkSpec, SessionForkTargetContext,
    SessionForkWarning, SessionForkWarningCode, SessionId, VerifiedPrincipal, WorkspaceId,
    format_iso_millis,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const UNTITLED_SESSION: &str = "Untitled session";
const AGENT_SWITCHED_TURN_ID_PREFIX: &str = "agent-switched:";

/// History cloned through the fork boundary plus the target's origin notice.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ClonedForkHistory {
    pub history: Vec<Value>,
    pub warnings: Vec<SessionForkWarning>,
    /// `acpTurnId` persisted on the source assistant turn, when present.
    pub acp_turn_id: Option<String>,
    /// Whether the source turn is the newest assistant turn in the source history.
    pub is_latest_assistant: bool,
}

fn rewrite_attachment_namespace(item: &Value, source_session_id: &str) -> Value {
    let mut item = item.clone();
    let Some(obj) = item.as_object_mut() else {
        return item;
    };
    match obj.get("type").and_then(Value::as_str) {
        Some("image" | "file") => {
            obj.entry("storageSessionId")
                .or_insert_with(|| json!(source_session_id));
        }
        Some("image_group") => {
            if let Some(images) = obj.get_mut("images").and_then(Value::as_array_mut) {
                for image in images.iter_mut().filter_map(Value::as_object_mut) {
                    image
                        .entry("storageSessionId")
                        .or_insert_with(|| json!(source_session_id));
                }
            }
        }
        _ => {}
    }
    item
}

pub(crate) fn is_agent_switched_entry(entry: &Value) -> bool {
    if entry.get("role").and_then(Value::as_str) != Some("system") {
        return false;
    }
    if entry
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| id.starts_with(AGENT_SWITCHED_TURN_ID_PREFIX))
    {
        return true;
    }
    entry
        .get("items")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().any(|item| {
                item.get("type").and_then(Value::as_str) == Some("system_notice")
                    && item.get("name").and_then(Value::as_str) == Some("agent_switched")
            })
        })
}

fn is_assistant(entry: &Value) -> bool {
    entry.get("role").and_then(Value::as_str) == Some("assistant")
}

fn is_worktree_backed_source(info: &LoroMetaSessionInfo, fields: &Map<String, Value>) -> bool {
    if fields.get("projectRun").is_some_and(|run| !run.is_null()) {
        return true;
    }
    if info.is_worktree || info.use_worktree {
        return true;
    }
    if matches!(info.project_kind.as_deref(), Some("github" | "gitlab")) {
        return true;
    }
    if info.project_kind.is_none()
        && info
            .repo_full_name
            .as_deref()
            .is_some_and(|repo| !repo.trim().is_empty())
    {
        return true;
    }
    false
}
/// Port of TS `cloneHistoryThroughTurn`: returns `None` when `source_turn_id` is not a
/// finished assistant turn, or when it is an older turn without a persisted `acpTurnId`
/// (only an exact provider boundary may fork before later assistant turns).
pub(crate) fn clone_history_through_turn(
    history: &[Value],
    source_turn_id: &str,
    source_session_id: &str,
    source_title: &str,
    target_session_id: &str,
    now_iso: &str,
) -> Option<ClonedForkHistory> {
    let source_index = history
        .iter()
        .position(|e| e.get("id").and_then(Value::as_str) == Some(source_turn_id))?;
    let source_turn = &history[source_index];
    if !is_assistant(source_turn)
        || source_turn.get("finished").and_then(Value::as_bool) != Some(true)
    {
        return None;
    }
    let acp_turn_id = non_empty_str(source_turn.get("acpTurnId")).map(ToOwned::to_owned);
    let is_latest_assistant = !history[source_index + 1..].iter().any(is_assistant);
    if !is_latest_assistant && acp_turn_id.is_none() {
        return None;
    }

    let selected = &history[..=source_index];
    let mut warnings = Vec::new();
    if selected.iter().any(|e| {
        e.get("fileDiff")
            .and_then(Value::as_array)
            .is_some_and(|d| !d.is_empty())
    }) {
        warnings.push(SessionForkWarning {
            code: SessionForkWarningCode::HistoricalTurnDiffUnavailable,
            message: "Historical turn diff evidence is not copied in this version.".to_string(),
        });
    }
    if selected.iter().any(|e| {
        e.get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|i| {
                    i.get("type").and_then(Value::as_str) == Some("file")
                        && i.get("transport").and_then(Value::as_str) == Some("local")
                })
            })
    }) {
        warnings.push(SessionForkWarning {
            code: SessionForkWarningCode::AttachmentUnavailable,
            message: "Some local attachments remain linked to the source storage namespace."
                .to_string(),
        });
    }

    let mut cloned: Vec<Value> = selected
        .iter()
        .map(|entry| {
            let mut out = entry.as_object().cloned().unwrap_or_default();
            if let Some(items) = out.get("items").and_then(Value::as_array) {
                let rewritten: Vec<Value> = items
                    .iter()
                    .map(|i| rewrite_attachment_namespace(i, source_session_id))
                    .collect();
                out.insert("items".to_string(), Value::Array(rewritten));
            }
            if let Some(blocks) = out
                .get_mut("inputConfig")
                .and_then(Value::as_object_mut)
                .and_then(|cfg| cfg.get_mut("inputBlocks"))
                .and_then(Value::as_array_mut)
            {
                for block in blocks.iter_mut() {
                    *block = rewrite_attachment_namespace(block, source_session_id);
                }
            }
            out.insert("fileDiff".to_string(), json!([]));
            out.remove("sendStatus");
            if out.get("role").and_then(Value::as_str) == Some("user") {
                out.insert("status".to_string(), json!("handled"));
            }
            out.insert("read".to_string(), json!(true));
            Value::Object(out)
        })
        .collect();
    cloned.push(json!({
        "id": format!("session-fork-origin:{target_session_id}"),
        "timestamp": now_iso,
        "role": "system",
        "fileDiff": [],
        "finished": true,
        "read": true,
        "items": [{
            "type": "system_notice",
            "name": "session_fork_origin",
            "meta": {
                "sourceSessionId": source_session_id,
                "sourceTurnId": source_turn_id,
                "sourceTitle": source_title,
            },
        }],
    }));
    Some(ClonedForkHistory {
        history: cloned,
        warnings,
        acp_turn_id,
        is_latest_assistant,
    })
}

fn has_agent_switch_after(history: &[Value], source_turn_id: &str) -> bool {
    history
        .iter()
        .position(|e| e.get("id").and_then(Value::as_str) == Some(source_turn_id))
        .is_some_and(|idx| history[idx + 1..].iter().any(is_agent_switched_entry))
}

/// Reads `pendingAcpFork` from Session Meta. A materialized `acpSessionId` always wins,
/// so callers only consult this when no ACP session id is recorded.
pub(crate) fn read_pending_acp_fork(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> Option<AcpForkRequest> {
    let fields = data_plane
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()
        .flatten()?;
    if non_empty_str(fields.get("acpSessionId")).is_some() {
        return None;
    }
    let pending = fields.get("pendingAcpFork")?;
    Some(AcpForkRequest {
        source_session_id: non_empty_str(pending.get("sourceAcpSessionId"))?.to_string(),
        fork_at_turn_id: non_empty_str(pending.get("forkSessionTurnId")).map(ToOwned::to_owned),
    })
}

/// Whether a failed pending fork continues in a fresh agent with replayed history: an
/// edited message must not leave its Session unable to start.
pub(crate) fn pending_fork_replays_on_failure(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> bool {
    data_plane
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()
        .flatten()
        .and_then(|fields| {
            fields
                .get("pendingAcpFork")?
                .get("replayOnFailure")?
                .as_bool()
        })
        == Some(true)
}

/// Launches the target's agent with native `session/fork`, mirroring
/// `launch_loro_acp_session_port_with_policy` for the fresh/resume paths.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn launch_pending_fork_port(
    deps: Arc<crate::DaemonDependencies>,
    cfg: lody_ports::AgentConfigRecord,
    managed_profile: Option<crate::managed_profile::ResolvedManagedProfile>,
    cwd: std::path::PathBuf,
    mcp_mounts: Vec<lody_ports::McpServerMount>,
    fork: AcpForkRequest,
    session_config: Option<lody_ports::AcpSessionStartupConfig>,
    sink: Arc<dyn lody_ports::AcpEventSink>,
    gitlab_config_entries: Vec<(String, String)>,
    git_identity_patch: crate::git_identity::GitIdentityEnvPatch,
    github_cred_launch: Option<crate::gh_shim::GithubSessionEnvLaunch>,
    identity: lody_env::AgentSessionIdentity,
) -> PortResult<Arc<dyn lody_ports::AcpSessionPort>> {
    let launched = tokio::task::spawn_blocking(move || {
        crate::managed_profile::launch_acp_session_with_profile(
            &deps,
            &cfg,
            &cwd,
            mcp_mounts,
            managed_profile.as_ref(),
            |spec| {
                git_identity_patch.apply_to_map(&mut spec.env);
                if let Some(gh) = &github_cred_launch {
                    gh.apply(&mut spec.env).map_err(|e| {
                        lody_ports::PortError::from_source(
                            lody_ports::PortErrorKind::Internal,
                            format!("non-owner shell isolation failed: {e}"),
                            e,
                        )
                    })?;
                }
                if !gitlab_config_entries.is_empty() {
                    let overlay =
                        lody_env::append_git_config_env_overlay(&spec.env, &gitlab_config_entries);
                    spec.env.extend(overlay);
                    spec.env
                        .insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
                }
                spec.resume_session_id = None;
                spec.session_config = session_config;
                identity.apply(&mut spec.env);
                Ok(())
            },
            |spec| deps.acp.launch_session_fork(spec, &fork, sink),
        )
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    Ok(Arc::from(launched))
}

struct ForkFailure(SessionForkErrorCode, String);

impl ForkFailure {
    fn new(code: SessionForkErrorCode, message: impl Into<String>) -> Self {
        Self(code, message.into())
    }
}

type ForkStep<T> = Result<T, ForkFailure>;

/// Runtime implementation of [`SessionForkPort`].
pub(crate) struct RuntimeSessionFork {
    runtime: DaemonRuntime,
}

impl RuntimeSessionFork {
    pub(crate) fn new(runtime: DaemonRuntime) -> Self {
        Self { runtime }
    }

    fn data_plane(&self) -> ForkStep<Arc<dyn DataPlaneSyncPort>> {
        self.runtime.data_plane.clone().ok_or_else(|| {
            ForkFailure::new(
                SessionForkErrorCode::ForkUnavailable,
                "Session storage is unavailable.",
            )
        })
    }

    /// Whether the source runtime is executing a turn. An idle warm agent is not busy.
    fn source_live_state(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> (bool, Option<(String, Option<String>)>) {
        let Some(runner) = &self.runtime.loro_runner else {
            return (false, None);
        };
        let slot = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned();
        let Some(slot) = slot else {
            return (false, None);
        };
        let guard = slot.lock();
        // The kernel phase, not drain bookkeeping, says whether a turn is executing.
        let busy = matches!(
            guard.state.live_snapshot().state,
            "running" | "initializing"
        );
        let live = guard.warm.as_ref().map(|w| {
            (
                w.port.acp_session_id().to_string(),
                w.port.last_adapter_turn_id(),
            )
        });
        (busy, live)
    }

    async fn fork(
        &self,
        workspace_id: &WorkspaceId,
        spec: &SessionForkSpec,
    ) -> ForkStep<Vec<SessionForkWarning>> {
        use SessionForkErrorCode as E;
        let dp = self.data_plane()?;
        let deps = Arc::clone(&self.runtime.deps);
        let src = spec.source_session_id.as_str();
        let target = spec.target_session_id.as_str();
        if src.starts_with("ps1_") || target.starts_with("ps1_") {
            return Err(ForkFailure::new(
                E::ForkUnavailable,
                "Private conversations cannot be forked.",
            ));
        }
        let read_fields = |sid: &str| {
            dp.read_session_meta_fields_map(workspace_id, sid)
                .map_err(|e| ForkFailure::new(E::InternalError, e.message().to_string()))
        };
        let source_fields = read_fields(src)?.ok_or_else(|| {
            ForkFailure::new(E::SourceSessionNotFound, "Source session was not found.")
        })?;
        let source = dp
            .read_session_meta_entry(workspace_id, src)
            .map_err(|e| ForkFailure::new(E::InternalError, e.message().to_string()))?
            .ok_or_else(|| {
                ForkFailure::new(E::SourceSessionNotFound, "Source session was not found.")
            })?;
        if source.is_deleted {
            return Err(ForkFailure::new(
                E::SourceSessionNotFound,
                "Source session was not found.",
            ));
        }
        if !source.machine_id.is_empty() && source.machine_id != deps.machine_id.0 {
            return Err(ForkFailure::new(
                E::MachineAccessDenied,
                "Source session belongs to another machine.",
            ));
        }
        if source.is_archived {
            return Err(ForkFailure::new(
                E::SourceSessionArchived,
                "Archived sessions cannot be forked.",
            ));
        }
        let (source_acp_session_id, floor_turn_id) = match source.acp_session_id.clone() {
            Some(id) => (Some(id), None),
            None => {
                let pending = source_fields.get("pendingAcpFork");
                (
                    non_empty_str(pending.and_then(|p| p.get("sourceAcpSessionId")))
                        .map(ToOwned::to_owned),
                    non_empty_str(pending.and_then(|p| p.get("forkSessionTurnId")))
                        .map(ToOwned::to_owned),
                )
            }
        };
        let (Some(source_acp_session_id), Some(agent_config_id)) =
            (source_acp_session_id, source.agent_config_id.clone())
        else {
            return Err(ForkFailure::new(
                E::ForkUnavailable,
                "The source session has no forkable ACP runtime identity.",
            ));
        };

        let source_is_roost = source.history_backend.as_deref() == Some("roost");
        let read_history = |sid: &str, roost: bool| {
            dp.read_history_entries(workspace_id, sid, roost)
                .map_err(|e| ForkFailure::new(E::HistoryCloneFailed, e.message().to_string()))
        };

        if let Some(existing) = read_fields(target)? {
            let origin_id = format!("session-fork-origin:{target}");
            let target_roost = non_empty_str(existing.get("historyBackend")) == Some("roost");
            let same_fork = read_history(target, target_roost)?.iter().any(|e| {
                e.get("id").and_then(Value::as_str) == Some(origin_id.as_str())
                    && e.pointer("/items/0/meta/sourceSessionId")
                        .and_then(Value::as_str)
                        == Some(src)
                    && e.pointer("/items/0/meta/sourceTurnId")
                        .and_then(Value::as_str)
                        == Some(spec.source_turn_id.as_str())
            });
            let committed = existing.contains_key("pendingAcpFork")
                || non_empty_str(existing.get("acpSessionId")).is_some();
            if same_fork && committed {
                return Ok(Vec::new());
            }
            return Err(ForkFailure::new(
                E::TargetSessionConflict,
                "Target session id already exists.",
            ));
        }

        let (busy, live) = self.source_live_state(workspace_id, src);
        if busy {
            return Err(ForkFailure::new(
                E::SourceSessionBusy,
                "The active agent cannot fork before its current turn.",
            ));
        }

        let source_history = read_history(src, source_is_roost)?;
        let source_title = non_empty_str(source_fields.get("title")).unwrap_or(UNTITLED_SESSION);
        let now_ms = deps.clock.now_epoch_ms().as_i64();
        let now_iso = format_iso_millis(now_ms);
        let mut cloned = clone_history_through_turn(
            &source_history,
            &spec.source_turn_id,
            src,
            source_title,
            target,
            &now_iso,
        )
        .ok_or_else(|| {
            ForkFailure::new(
                E::SourceTurnNotForkable,
                "This assistant message has no ACP turn boundary.",
            )
        })?;
        if has_agent_switch_after(&source_history, &spec.source_turn_id) {
            return Err(ForkFailure::new(
                E::SourceTurnNotForkable,
                "Cannot fork from a turn before an agent switch.",
            ));
        }
        // The live agent's last adapter turn is the latest turn's exact boundary when
        // the runner did not persist it as `acpTurnId`.
        let live_turn_id = live
            .filter(|(acp_sid, _)| *acp_sid == source_acp_session_id)
            .and_then(|(_, turn)| turn)
            .filter(|_| cloned.is_latest_assistant);
        let fork_turn_id = cloned
            .acp_turn_id
            .clone()
            .or(live_turn_id)
            .or(floor_turn_id)
            .ok_or_else(|| {
                ForkFailure::new(
                    E::SourceTurnNotForkable,
                    "This assistant message has no ACP turn boundary.",
                )
            })?;
        if let Some(entry) = cloned
            .history
            .iter_mut()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(spec.source_turn_id.as_str()))
            .and_then(Value::as_object_mut)
        {
            entry.insert("acpTurnId".to_string(), json!(fork_turn_id));
        }

        let mut meta = BTreeMap::new();
        meta.insert("id".to_string(), json!(target));
        meta.insert("machineId".to_string(), json!(deps.machine_id.0));
        meta.insert("userId".to_string(), json!(spec.requested_by_user_id));
        meta.insert("agentConfigId".to_string(), json!(agent_config_id));
        meta.insert("cliType".to_string(), json!(source.cli_type));
        meta.insert("agentType".to_string(), json!(source.agent_type));
        meta.insert("title".to_string(), json!(source_title));
        meta.insert("titleSource".to_string(), json!("generated"));
        meta.insert("createdAt".to_string(), json!(now_iso));
        meta.insert("lastMessageAt".to_string(), json!(now_ms));
        meta.insert("status".to_string(), json!({ "type": "idle" }));
        meta.insert("isArchived".to_string(), json!(false));
        meta.insert(
            "historyBackend".to_string(),
            json!(source.history_backend.as_deref().unwrap_or("loro")),
        );
        if let Some(repo) = &source.repo_full_name {
            meta.insert("repoFullName".to_string(), json!(repo));
        }

        let created_worktree = if spec.is_new_worktree() {
            let acknowledged = matches!(
                spec.target_context,
                Some(SessionForkTargetContext::NewWorktree {
                    acknowledge_dirty_source: true
                })
            );
            Some(
                self.prepare_worktree(
                    workspace_id,
                    &dp,
                    &source,
                    &source_fields,
                    target,
                    acknowledged,
                    &mut meta,
                )
                .await?,
            )
        } else if spec.is_new_session() {
            if spec.side_panel_placement {
                return Err(ForkFailure::new(
                    E::ForkUnavailable,
                    "A standalone fork cannot use child-session placement.",
                ));
            }
            let parent_fields = if let Some(parent_id) = source.parent_session_id.as_deref() {
                let parent_info = dp
                    .read_session_meta_entry(workspace_id, parent_id)
                    .map_err(|e| ForkFailure::new(E::InternalError, e.message().to_string()))?
                    .filter(|p| !p.is_deleted)
                    .ok_or_else(|| {
                        ForkFailure::new(
                            E::ForkUnavailable,
                            "The parent session is unavailable for a standalone fork.",
                        )
                    })?;
                let fields = read_fields(parent_id)?.ok_or_else(|| {
                    ForkFailure::new(
                        E::ForkUnavailable,
                        "The parent session is unavailable for a standalone fork.",
                    )
                })?;
                if is_worktree_backed_source(&parent_info, &fields) {
                    return Err(ForkFailure::new(
                        E::ForkUnavailable,
                        "Worktree-backed sessions must fork into a new worktree rather than a standalone session.",
                    ));
                }
                Some(fields)
            } else {
                None
            };
            if is_worktree_backed_source(&source, &source_fields) {
                return Err(ForkFailure::new(
                    E::ForkUnavailable,
                    "Worktree-backed sessions must fork into a new worktree rather than a standalone session.",
                ));
            }
            if let Some(project) = parent_fields
                .as_ref()
                .and_then(|f| f.get("project"))
                .filter(|v| !v.is_null())
                .or_else(|| source_fields.get("project").filter(|v| !v.is_null()))
            {
                meta.insert("project".to_string(), project.clone());
            }
            for key in ["baseBranch", "branchName", "bot"] {
                if let Some(v) = source_fields.get(key) {
                    meta.insert(key.to_string(), v.clone());
                }
            }
            None
        } else {
            for key in ["project", "baseBranch", "branchName", "isWorktree", "bot"] {
                if let Some(v) = source_fields.get(key) {
                    meta.insert(key.to_string(), v.clone());
                }
            }
            let parent = source
                .parent_session_id
                .clone()
                .unwrap_or_else(|| src.to_string());
            meta.insert("parentSessionId".to_string(), json!(parent));
            if spec.side_panel_placement {
                meta.insert("childSessionPlacement".to_string(), json!("side-panel"));
            }
            None
        };

        let committed = self.commit_target(
            workspace_id,
            &dp,
            target,
            source_is_roost,
            &cloned.history,
            meta,
            &source_acp_session_id,
            &fork_turn_id,
        );
        if let Err(failure) = committed {
            if let Some(lease) = created_worktree {
                let wt = Arc::clone(&deps.worktree);
                let _released =
                    tokio::task::spawn_blocking(move || wt.release_worktree(&lease)).await;
            }
            return Err(failure);
        }
        Ok(std::mem::take(&mut cloned.warnings))
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_target(
        &self,
        workspace_id: &WorkspaceId,
        dp: &Arc<dyn DataPlaneSyncPort>,
        target: &str,
        is_roost: bool,
        history: &[Value],
        mut meta: BTreeMap<String, Value>,
        source_acp_session_id: &str,
        fork_turn_id: &str,
    ) -> ForkStep<()> {
        let write_err = |e: PortError| {
            ForkFailure::new(
                SessionForkErrorCode::TargetWriteFailed,
                e.message().to_string(),
            )
        };
        // History lands before the Meta row exists; Meta (with `pendingAcpFork`) commits last.
        if is_roost {
            dp.roost_replace_raw_entries(workspace_id, target, history)
                .map_err(write_err)?;
        } else {
            dp.mutate_loro_session_doc(
                workspace_id,
                target,
                false,
                &LoroSessionDocMutation::EnsurePreparedHistoryEntries {
                    entries: history.to_vec(),
                },
            )
            .map_err(write_err)?;
        }
        meta.insert(
            "pendingAcpFork".to_string(),
            json!({
                "sourceAcpSessionId": source_acp_session_id,
                "forkSessionTurnId": fork_turn_id,
            }),
        );
        dp.create_loro_session_meta(workspace_id, target, &meta)
            .map_err(write_err)?;
        // The client joins the child's rooms as it asks for the fork, and those rooms
        // receive only announced writes. Roost history announces itself.
        if let Some(runner) = &self.runtime.loro_runner {
            if !is_roost {
                let doc_id = format!("session-{target}");
                runner.notify_room_public(&workspace_id.0, DataPlaneRoom::Doc { doc_id });
            }
            runner.notify_room_public(&workspace_id.0, DataPlaneRoom::Meta);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_worktree(
        &self,
        workspace_id: &WorkspaceId,
        dp: &Arc<dyn DataPlaneSyncPort>,
        source: &LoroMetaSessionInfo,
        source_fields: &Map<String, Value>,
        target: &str,
        acknowledged_dirty: bool,
        meta: &mut BTreeMap<String, Value>,
    ) -> ForkStep<lody_ports::WorktreeLease> {
        use SessionForkErrorCode as E;
        let not_capable = |msg: &str| ForkFailure::new(E::SourceProjectNotWorktreeCapable, msg);
        if source_fields
            .get("projectRun")
            .is_some_and(|run| !run.is_null())
        {
            return Err(not_capable(
                "Project group sessions cannot be forked into a new worktree.",
            ));
        }
        let Some(project) = source_fields.get("project").and_then(Value::as_object) else {
            return Err(not_capable(
                "This session is not attached to a Git worktree-capable project.",
            ));
        };
        let is_gitlab = source.project_kind.as_deref() == Some("gitlab");
        let is_github = source.project_kind.as_deref() == Some("github");
        if !is_gitlab && !is_github && source.project_kind.as_deref() != Some("local") {
            return Err(not_capable(
                "This session is not attached to a local, GitHub, or GitLab Git worktree-capable project.",
            ));
        }
        let local_project_id = if is_gitlab || is_github {
            None
        } else {
            Some(source.local_project_id.clone().ok_or_else(|| {
                not_capable("This session is not attached to a local Git worktree-capable project.")
            })?)
        };
        let deps = &self.runtime.deps;
        if !deps.worktree.supports_git_worktree() {
            return Err(not_capable(
                "Git worktree support is unavailable on this machine.",
            ));
        }
        let data_dir = self
            .runtime
            .loro_runner
            .as_ref()
            .and_then(|r| r.data_dir().map(ToOwned::to_owned));
        let source_workdir = resolve_loro_session_workdir(
            deps,
            dp,
            data_dir.as_deref(),
            workspace_id,
            source,
            false,
        )
        .await
        .map_err(|e| not_capable(e.message()))?;
        let wt = Arc::clone(&deps.worktree);
        let src_cwd = source_workdir.cwd.clone();
        let (dirty, summary) = tokio::task::spawn_blocking(move || {
            (
                wt.is_git_workdir_dirty(&src_cwd),
                wt.inspect_git_summary(&src_cwd),
            )
        })
        .await
        .map_err(|e| ForkFailure::new(E::InternalError, e.to_string()))?;
        let dirty = dirty
            .map_err(|e| ForkFailure::new(E::SourceHeadUnavailable, e.message().to_string()))?;
        if dirty && !acknowledged_dirty {
            return Err(ForkFailure::new(
                E::SourceWorktreeDirty,
                "Uncommitted and untracked files will not be copied to the new worktree.",
            ));
        }
        // Start the new branch from the source's checked-out branch, the closest
        // equivalent of TS starting from the captured source HEAD.
        let base = summary
            .current_branch
            .or_else(|| source.branch_name.clone())
            .or_else(|| source.base_branch.clone());
        let lease = if is_gitlab {
            let (Some(base_url), Some(repo_path)) = (
                source.gitlab_base_url.as_deref(),
                source.gitlab_repo_path.as_deref(),
            ) else {
                return Err(not_capable(
                    "GitLab fork source is missing remoteRepo baseUrl or repoPath.",
                ));
            };
            let git_host_dir = data_dir
                .clone()
                .ok_or_else(|| not_capable("GitLab host configuration unavailable."))?;
            let service =
                crate::app_service::git_host_service_for_dir(git_host_dir, Arc::clone(&deps.clock));
            let transport = service
                .resolve_gitlab_git_transport(base_url, repo_path)
                .await
                .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e))?;
            let checkout = lody_ports::execution::GitLabCheckout {
                repo_id: transport.repo_id,
                clone_url: transport.clone_url,
                environment: lody_env::gitlab_checkout_env(&transport.config_entries),
                local_fork_source: base.clone(),
            };
            let wt = Arc::clone(&deps.worktree);
            let sid = SessionId(target.to_string());
            let base_for_wt = base.clone();
            tokio::task::spawn_blocking(move || {
                wt.checkout_gitlab(
                    checkout,
                    &sid,
                    lody_ports::WorktreeBranchMode::Auto {
                        base: base_for_wt.as_deref(),
                    },
                )
            })
            .await
            .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e.to_string()))?
            .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e.message().to_string()))?
        } else if is_github {
            let repo = source.repo_full_name.as_deref().ok_or_else(|| {
                not_capable("GitHub fork source is missing repository full name.")
            })?;
            let credential =
                crate::loro_workdir::authorize_github_checkout(deps, workspace_id, source, repo)
                    .await
                    .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e.message()))?;
            crate::loro_workdir::prepare_github_worktree(
                Arc::clone(&deps.worktree),
                crate::loro_workdir::GithubWorktreeRequest {
                    session: SessionId(target.to_string()),
                    repo,
                    branch: base.as_deref(),
                    restore: None,
                    credential,
                    local_fork_source: base.as_deref(),
                    new_branch: None,
                },
            )
            .await
            .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e.message()))?
        } else {
            let project_id = local_project_id.ok_or_else(|| {
                not_capable("This session is not attached to a local Git worktree-capable project.")
            })?;
            let root = match source.local_project_path.clone() {
                Some(path) => std::path::PathBuf::from(path),
                None => dp
                    .read_local_project_root(workspace_id, &deps.machine_id.0, &project_id)
                    .ok()
                    .flatten()
                    .ok_or_else(|| {
                        not_capable("The local project root is unavailable on this machine.")
                    })?,
            };
            let wt = Arc::clone(&deps.worktree);
            let sid = SessionId(target.to_string());
            let pid = LocalProjectId(project_id);
            let base_for_wt = base.clone();
            tokio::task::spawn_blocking(move || {
                wt.acquire_or_restore_worktree(&pid, &root, &sid, base_for_wt.as_deref(), None)
            })
            .await
            .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e.to_string()))?
            .map_err(|e| ForkFailure::new(E::WorktreeCreateFailed, e.message().to_string()))?
        };

        let mut project = project.clone();
        project.insert("useWorktree".to_string(), json!(true));
        meta.insert("project".to_string(), Value::Object(project));
        meta.insert("isWorktree".to_string(), json!(true));
        meta.insert("branchName".to_string(), json!(lease.branch_name));
        if let Some(base) = lease.base_branch.clone().or(base) {
            meta.insert("baseBranch".to_string(), json!(base));
        }
        Ok(lease)
    }
}

impl SessionForkPort for RuntimeSessionFork {
    fn fork_session(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        spec: &SessionForkSpec,
    ) -> PortResult<SessionForkResponse> {
        let handle = tokio::runtime::Handle::try_current()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let outcome = handle.block_on(self.fork(workspace_id, spec));
        let src = &spec.source_session_id;
        let target = &spec.target_session_id;
        Ok(match outcome {
            Ok(warnings) => SessionForkResponse::completed(src, target, warnings),
            Err(ForkFailure(SessionForkErrorCode::SourceWorktreeDirty, message)) => {
                let mut response = SessionForkResponse::failure(
                    src,
                    target,
                    SessionForkErrorCode::SourceWorktreeDirty,
                    message,
                );
                response.disposition =
                    Some(lody_ports::SessionForkDisposition::ConfirmationRequired);
                response.reason = Some("SOURCE_WORKTREE_DIRTY".to_string());
                response
            }
            Err(ForkFailure(code, message)) => {
                SessionForkResponse::failure(src, target, code, message)
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history() -> Vec<Value> {
        vec![
            json!({ "id": "u1", "role": "user", "status": "pending", "items": [{ "type": "image", "url": "x" }] }),
            json!({ "id": "a1", "role": "assistant", "finished": true, "fileDiff": [{ "path": "f" }] }),
            json!({ "id": "u2", "role": "user", "status": "handled" }),
            json!({ "id": "a2", "role": "assistant", "finished": true, "acpTurnId": "turn-2" }),
            json!({ "id": "u3", "role": "user" }),
            json!({ "id": "a3", "role": "assistant", "finished": true }),
        ]
    }

    #[test]
    fn older_turn_forks_only_at_an_exact_provider_boundary() {
        let h = history();
        assert!(clone_history_through_turn(&h, "a1", "s", "T", "x", "now").is_none());
        let at_a2 = clone_history_through_turn(&h, "a2", "s", "T", "x", "now").expect("exact");
        assert_eq!(at_a2.acp_turn_id.as_deref(), Some("turn-2"));
        assert!(!at_a2.is_latest_assistant);
        let ids: Vec<_> = at_a2
            .history
            .iter()
            .filter_map(|e| e["id"].as_str())
            .collect();
        assert_eq!(ids, ["u1", "a1", "u2", "a2", "session-fork-origin:x"]);
        assert_eq!(at_a2.history[0]["status"], "handled");
        assert_eq!(at_a2.history[0]["items"][0]["storageSessionId"], "s");
        assert_eq!(at_a2.history[1]["fileDiff"], json!([]));
        assert_eq!(
            at_a2.warnings.first().map(|w| w.code),
            Some(SessionForkWarningCode::HistoricalTurnDiffUnavailable)
        );
        assert_eq!(at_a2.history[4]["items"][0]["meta"]["sourceTurnId"], "a2");

        let latest = clone_history_through_turn(&h, "a3", "s", "T", "x", "now").expect("latest");
        assert!(latest.is_latest_assistant && latest.acp_turn_id.is_none());
        assert!(clone_history_through_turn(&h, "u3", "s", "T", "x", "now").is_none());
    }

    #[test]
    fn agent_switch_after_the_turn_blocks_the_fork() {
        let mut h = history();
        h.push(json!({ "id": "agent-switched:u4", "role": "system" }));
        assert!(has_agent_switch_after(&h, "a2"));
        assert!(!has_agent_switch_after(&history(), "a2"));
    }
}
