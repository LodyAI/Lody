//! Plaintext cloud canonical atomic session creation + first user turn
//! (`input/submit` with `createSession`) on [`DesktopWindow`].
//!
//! Keeps encrypted cloud workspaces, legacy cloud `loro` machines, and
//! unsupported creation origins (`ProjectGroup`) fenced behind
//! `CapabilityUnavailable` (`Unsupported`) so they remain on their existing paths.

use super::{
    DesktopWindow,
    access::SessionAccess,
    visibility::{ResolvedVisibility, local_project_visibility_key},
};
use crate::{
    catalog_sync::{map_to_flock_rows, scan_flock_room_all},
    commands::is_precondition_failed,
    rooms::{machine_flock_id, session_doc, session_doc_id, wire_value_from_json},
    rpc::{
        collab::session_mcp_selection,
        now_epoch_ms, now_iso, read_machine_rows, read_session_doc_root,
        roost_access::{
            is_doc_soft_deleted, machine_fields_from_rows,
            resolve_new_session_history_backend_from_sources,
        },
        roost_ops::{
            ROOST_RECOVERY_PULL_TIMEOUT_MS, RoostUserTurnLookup, lookup_roost_user_turn,
            pull_room_strict_bounded,
        },
        roost_upload_confirm::RoostUploadOutcome,
        roost_write::{
            RoostInitialTurnWriteOutcome, dispatch_roost_initial_turn_rpc,
            normalize_roost_input_config, write_and_sync_roost_initial_turn,
        },
        turns_helpers::{init_new_session_doc_cas, resolve_agent_identity},
    },
};
use lody_mobile_projection::{
    FREE_SESSION_LIMIT_PER_WORKSPACE, FlockRow, SendTurnResult, count_active_workspace_sessions,
    doc_fields_from_meta, session_present, validate_uuid_like,
};
use lody_ports::{
    EntitlementStatus, MachineId, PlatformCapability, PortError, PortErrorKind, PortResult,
    SessionId, UserId, WorkspaceId,
};
use loro_repo_client::{
    ReadMode,
    loro_repo_types::{RoomKey, WritePrecondition, repo_meta::upsert_doc},
};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const META_CAS_RETRIES: usize = 6;

/// Authorized creation origin for plaintext cloud canonical `input/submit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlaintextCloudCreateSource {
    LocalProject { project_id: String },
    GithubRepo { repo_full_name: String },
    ParentSession { parent_session_id: SessionId },
}

/// First-turn session creation payload passed from `lody-app-server` to `lody-client`.
#[derive(Debug, Clone)]
pub struct PlaintextCloudCreateSubmitInput {
    pub target_machine_id: MachineId,
    pub input_id: String,
    pub source: PlaintextCloudCreateSource,
    pub title: String,
    pub base_branch: Option<String>,
    pub use_worktree: bool,
    pub agent_config_id: String,
    pub agent_role_id: Option<String>,
    pub agent_role_revision: Option<u64>,
    pub composed_text: String,
    pub input_config: Value,
}

fn forbidden(msg: &str) -> PortError {
    PortError::new(PortErrorKind::Forbidden, msg)
}

fn unsupported(msg: &str) -> PortError {
    PortError::new(PortErrorKind::CapabilityUnavailable, msg)
}

fn conflict(msg: &str) -> PortError {
    PortError::new(PortErrorKind::Conflict, msg)
}

fn invalid(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn trimmed_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn record_available(value: &Value) -> bool {
    [
        "isDeleted",
        "deleted",
        "needsReview",
        "disabled",
        "isDisabled",
    ]
    .into_iter()
    .all(|key| value.get(key).is_none_or(|v| v == false))
        && value.get("enabled").is_none_or(|v| v == true)
}

fn find_flock_record<'a>(rows: &'a [FlockRow], kind: &str, id: &str) -> Option<&'a Value> {
    rows.iter()
        .find(|r| matches!(r.key.as_slice(), [k0, k1] if k0 == kind && k1 == id))
        .and_then(|r| r.value.as_ref())
}

fn resolve_local_project_id<'a>(raw: &'a str, machine_id: &str) -> PortResult<&'a str> {
    let trimmed = raw.trim();
    if let Some((owner, local_id)) = trimmed.split_once(":local:") {
        if owner != machine_id || local_id.is_empty() {
            return Err(forbidden("local project belongs to another machine"));
        }
        return Ok(local_id);
    }
    if trimmed.is_empty() {
        return Err(invalid("empty local project id"));
    }
    Ok(trimmed)
}

struct ResolvedProject {
    project_id: String,
    project_obj: Option<Value>,
    repo_full_name: Option<String>,
    base_branch: Option<String>,
    is_worktree: bool,
    parent_session_id: Option<String>,
}

fn validate_session_doc_empty(root: &Value) -> bool {
    root.is_null()
        || root.as_object().is_some_and(|roots| {
            roots.values().all(|entry| {
                entry.as_object().is_some_and(Map::is_empty)
                    || entry.as_array().is_some_and(Vec::is_empty)
            })
        })
}

/// True when the control doc holds only what an earlier attempt of this same creation wrote.
fn is_own_unpublished_creation(root: &Value, sid: &SessionId, input_id: &str) -> bool {
    let Some(roots) = root.as_object() else {
        return false;
    };
    roots.iter().all(|(name, entry)| match name.as_str() {
        "meta" => entry.as_object().is_some_and(|meta| {
            meta.iter().all(|(key, value)| match key.as_str() {
                "sessionId" => value.as_str() == Some(&sid.0),
                "queuePaused" => value == false,
                _ => false,
            })
        }),
        "humanInputReceipts" => entry
            .as_object()
            .is_some_and(|receipts| receipts.keys().all(|id| id == input_id)),
        _ => {
            entry.as_object().is_some_and(Map::is_empty)
                || entry.as_array().is_some_and(Vec::is_empty)
        }
    })
}

impl DesktopWindow {
    /// Atomically creates a plaintext cloud Roost session and seals + dispatches
    /// its first user turn in crash-safe order:
    /// 1. Authorize user, plaintext mode, write access, entitlement, machine, agent, and project.
    /// 2. Initialize `:s:<sid>` and seal + upload the first Roost turn (`:sh:<sid>`).
    /// 3. CAS-publish `session-<sid>` to `:meta` (so failed uploads never create empty sessions).
    /// 4. Confirm `:meta` upload and send best-effort `session/dispatch-turn` RPC.
    pub async fn next_plaintext_cloud_create_and_submit(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        input: PlaintextCloudCreateSubmitInput,
    ) -> PortResult<SendTurnResult> {
        if !validate_uuid_like(&sid.0)
            || !validate_uuid_like(&input.input_id)
            || sid.0 == input.input_id
            || input.composed_text.trim().is_empty()
            || input.target_machine_id.0.trim().is_empty()
            || input.agent_config_id.trim().is_empty()
        {
            return Err(invalid("invalid cloud canonical creation input"));
        }

        self.next_plaintext_cloud_verify(ws, user).await?;
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;

        let backend = runtime.control_backend();
        let visibility_facts = backend
            .workspace_visibility()
            .ok_or_else(|| forbidden("cloud visibility unavailable"))?
            .fetch_workspace_visibility(ws)
            .await?;
        let visibility = ResolvedVisibility::from_cloud_facts(&user.0, &ws.0, &visibility_facts);
        let machine_id = input.target_machine_id.0.trim().to_owned();
        if !visibility.visible_machine_ids.contains(&machine_id) {
            return Err(forbidden("cloud target machine not visible"));
        }

        let remote_expected = backend.profile().streams_sync_url().is_some();
        let (ns, catalog, sessions) = if remote_expected {
            runtime.connected_write_context(ws, &user.0).await?
        } else {
            let (_, ns, catalog) = runtime.ensure_s1_workspace(ws).await?;
            let (_, _, sessions) = runtime.ensure_s2_workspace(ws).await?;
            (ns, catalog, sessions)
        };
        let remote_configured = sessions.is_remote_configured();
        if sessions.is_workspace_receive_halted() || (remote_expected && !remote_configured) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud write remote unavailable",
            ));
        }

        if remote_configured {
            pull_room_strict_bounded(
                runtime,
                &ns,
                ws,
                sid,
                RoomKey::meta(),
                false,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                "cloud_create_meta_sync_timeout",
            )
            .await?;
        }

        let scan = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        let doc_id = session_doc_id(sid);

        if is_doc_soft_deleted(&meta_rows, &doc_id) {
            return Err(forbidden("session id already deleted"));
        }
        if session_present(&meta_rows, &doc_id) {
            // Idempotent retry: only confirm Accepted if our exact input_id is already present.
            self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
                .await?;
            return match lookup_roost_user_turn(
                runtime,
                &ns,
                ws,
                sid,
                &input.input_id,
                remote_configured,
                true,
                false,
            )
            .await?
            {
                RoostUserTurnLookup::Confirmed { entry, .. } => {
                    if matches!(
                        entry.get("status").and_then(Value::as_str),
                        Some("delivery_unknown" | "pending_apply")
                    ) {
                        Ok(SendTurnResult::Unknown {
                            id: input.input_id,
                            reason: None,
                        })
                    } else {
                        Ok(SendTurnResult::Accepted {
                            id: input.input_id,
                            rpc_accepted: None,
                        })
                    }
                }
                RoostUserTurnLookup::PendingUpload { .. }
                | RoostUserTurnLookup::UnverifiedPullFailed => Ok(SendTurnResult::Unknown {
                    id: input.input_id,
                    reason: None,
                }),
                RoostUserTurnLookup::Superseded | RoostUserTurnLookup::NotFound => {
                    Err(conflict("session already exists without this input"))
                }
            };
        }

        if backend.profile().supports(PlatformCapability::Billing) {
            let entitlement = backend.entitlement().ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "entitlement unavailable")
            })?;
            let status = entitlement.workspace_entitlement(ws).await?;
            if !matches!(
                status,
                EntitlementStatus::Active
                    | EntitlementStatus::GracePeriod {
                        remaining_secs: 1..,
                        ..
                    }
            ) {
                return Err(forbidden("workspace entitlement does not allow creation"));
            }
            if count_active_workspace_sessions(&meta_rows) >= FREE_SESSION_LIMIT_PER_WORKSPACE
                && !entitlement.allows_large_file_download(ws).await?
            {
                return Err(forbidden("workspace free session limit reached"));
            }
        }

        if is_doc_soft_deleted(&meta_rows, &format!("machine-{machine_id}"))
            || machine_fields_from_rows(&meta_rows, &machine_id).is_none()
        {
            return Err(forbidden("cloud target machine unavailable"));
        }

        let mf_room = RoomKey::flock(machine_flock_id(ws, &MachineId(machine_id.clone())));
        if remote_configured {
            pull_room_strict_bounded(
                runtime,
                &ns,
                ws,
                sid,
                mf_room,
                false,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                "cloud_create_machine_sync_timeout",
            )
            .await?;
        }
        let machine_rows = read_machine_rows(runtime, ws, &machine_id)
            .await
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "machine catalog unavailable")
            })?;

        if resolve_new_session_history_backend_from_sources(
            Some(&machine_rows),
            &meta_rows,
            &machine_id,
            true,
            false,
        ) != "roost"
        {
            return Err(unsupported(
                "target cloud machine does not support roost history",
            ));
        }

        let agent_cfg_record =
            find_flock_record(&machine_rows, "agentConfig", &input.agent_config_id)
                .filter(|v| record_available(v))
                .ok_or_else(|| forbidden("agent config unavailable on target machine"))?;
        if agent_cfg_record
            .get("machineId")
            .and_then(Value::as_str)
            .is_some_and(|mid| mid != machine_id)
        {
            return Err(forbidden("agent config machine mismatch"));
        }
        let Some((cli_type, agent_type)) =
            resolve_agent_identity(&machine_rows, &machine_id, &input.agent_config_id)
        else {
            return Err(forbidden("agent config identity unresolved"));
        };

        let resolved_project = match &input.source {
            PlaintextCloudCreateSource::LocalProject { project_id } => {
                let local_id = resolve_local_project_id(project_id, &machine_id)?;
                let project_allowed = visibility.owned_machine_ids.contains(&machine_id)
                    || visibility
                        .open_local_project_machine_ids
                        .contains(&machine_id)
                    || visibility
                        .visible_project_keys
                        .contains(&local_project_visibility_key(&machine_id, local_id));
                if !project_allowed {
                    return Err(forbidden("local project not accessible to user"));
                }
                let registered = find_flock_record(&machine_rows, "localProject", local_id)
                    .filter(|v| record_available(v))
                    .ok_or_else(|| forbidden("local project unavailable on target machine"))?;
                if registered
                    .get("machineId")
                    .and_then(Value::as_str)
                    .is_some_and(|mid| mid != machine_id)
                    || registered
                        .get("rootPath")
                        .and_then(Value::as_str)
                        .is_none_or(|p| p.trim().is_empty())
                    || machine_rows.iter().any(|r| {
                        matches!(
                            r.key.as_slice(),
                            [k0, k1, k2] if k0 == "cmd" && k1 == "deleteLocalProject" && k2 == local_id
                        ) && r.value.is_some()
                    })
                {
                    return Err(forbidden("local project invalid or pending deletion"));
                }
                let mut proj = Map::new();
                proj.insert("kind".to_owned(), json!("local"));
                proj.insert("localProjectId".to_owned(), json!(local_id));
                if input.use_worktree {
                    proj.insert("useWorktree".to_owned(), json!(true));
                }
                if let Some(branch) = input
                    .base_branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    proj.insert("branch".to_owned(), json!(branch));
                }
                let github_repo = trimmed_str(registered.get("githubRepoFullName"))
                    .or_else(|| trimmed_str(registered.get("repoFullName")));
                if let Some(ref gh) = github_repo {
                    proj.insert("githubRepoFullName".to_owned(), json!(gh));
                }
                if let Some(remote_repo) = registered.get("remoteRepo").filter(|v| !v.is_null()) {
                    proj.insert("remoteRepo".to_owned(), remote_repo.clone());
                }
                ResolvedProject {
                    project_id: format!("{machine_id}:local:{local_id}"),
                    project_obj: Some(Value::Object(proj)),
                    repo_full_name: github_repo,
                    base_branch: None,
                    is_worktree: input.use_worktree,
                    parent_session_id: None,
                }
            }
            PlaintextCloudCreateSource::GithubRepo { repo_full_name } => {
                let branch = input
                    .base_branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let proj = json!({
                    "kind": "github",
                    "repoFullName": repo_full_name,
                    "branch": branch.as_deref().unwrap_or(""),
                });
                ResolvedProject {
                    project_id: format!("github:{repo_full_name}"),
                    project_obj: Some(proj),
                    repo_full_name: Some(repo_full_name.clone()),
                    base_branch: branch,
                    is_worktree: input.use_worktree,
                    parent_session_id: None,
                }
            }
            PlaintextCloudCreateSource::ParentSession { parent_session_id } => {
                self.authorize_roost_session(
                    ws.clone(),
                    parent_session_id.clone(),
                    SessionAccess::Read,
                )
                .await?;
                let parent_doc = session_doc_id(parent_session_id);
                if is_doc_soft_deleted(&meta_rows, &parent_doc)
                    || !session_present(&meta_rows, &parent_doc)
                {
                    return Err(forbidden("parent session unavailable"));
                }
                let parent_fields: BTreeMap<String, Value> =
                    doc_fields_from_meta(&meta_rows, &parent_doc)
                        .into_iter()
                        .collect();
                if parent_fields.get("isArchived").is_some_and(|v| v == true) {
                    return Err(invalid("parent session archived"));
                }
                let parent_machine = trimmed_str(parent_fields.get("machineId"))
                    .ok_or_else(|| forbidden("parent session missing machineId"))?;
                if parent_machine != machine_id {
                    return Err(forbidden("parent session machine mismatch"));
                }
                let root_parent = trimmed_str(parent_fields.get("parentSessionId"))
                    .unwrap_or_else(|| parent_session_id.0.clone());
                let project_obj = parent_fields
                    .get("project")
                    .filter(|v| v.is_object())
                    .cloned();
                let project_id = trimmed_str(parent_fields.get("projectId"))
                    .unwrap_or_else(|| "default".to_owned());
                let repo_full_name = trimmed_str(parent_fields.get("repoFullName"));
                let base_branch = input
                    .base_branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .or_else(|| trimmed_str(parent_fields.get("baseBranch")));
                let is_worktree = input.use_worktree
                    || parent_fields
                        .get("isWorktree")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                ResolvedProject {
                    project_id,
                    project_obj,
                    repo_full_name,
                    base_branch,
                    is_worktree,
                    parent_session_id: Some(root_parent),
                }
            }
        };

        let now_ms = now_epoch_ms(runtime);
        let iso = now_iso(now_ms);
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), json!(sid.0));
        fields.insert("machineId".to_owned(), json!(machine_id));
        fields.insert("userId".to_owned(), json!(user.0));
        fields.insert("ownerUserId".to_owned(), json!(user.0));
        fields.insert("title".to_owned(), json!(input.title));
        fields.insert("titleSource".to_owned(), json!("draft"));
        fields.insert("status".to_owned(), json!({ "type": "idle" }));
        fields.insert("historyBackend".to_owned(), json!("roost"));
        fields.insert("isArchived".to_owned(), json!(false));
        fields.insert("isPinned".to_owned(), json!(false));
        fields.insert("createdAt".to_owned(), json!(iso));
        fields.insert("lastMessageAt".to_owned(), json!(now_ms));
        fields.insert("lastUserActivityAt".to_owned(), json!(now_ms));
        fields.insert("messageQueueUpdatedAt".to_owned(), json!(now_ms));
        fields.insert("latestUserMsgId".to_owned(), json!(input.input_id));
        fields.insert("agentConfigId".to_owned(), json!(input.agent_config_id));
        fields.insert("cliType".to_owned(), json!(cli_type));
        fields.insert("agentType".to_owned(), json!(agent_type));
        fields.insert("projectId".to_owned(), json!(resolved_project.project_id));
        if let Some(ref proj) = resolved_project.project_obj {
            fields.insert("project".to_owned(), proj.clone());
        }
        if let Some(ref repo) = resolved_project.repo_full_name {
            fields.insert("repoFullName".to_owned(), json!(repo));
        }
        if let Some(ref branch) = resolved_project.base_branch {
            fields.insert("baseBranch".to_owned(), json!(branch));
        }
        if resolved_project.is_worktree {
            fields.insert("isWorktree".to_owned(), json!(true));
        }
        if let Some(ref parent) = resolved_project.parent_session_id {
            fields.insert("parentSessionId".to_owned(), json!(parent));
        }
        if let Some(ref role_id) = input
            .agent_role_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            fields.insert("agentRoleId".to_owned(), json!(role_id));
            if let Some(rev) = input.agent_role_revision {
                fields.insert("agentRoleRevision".to_owned(), json!(rev));
            }
        }

        let explicit_mcp = input
            .input_config
            .get("mcpServerIds")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            });
        let resolved_mcp =
            session_mcp_selection(runtime, ws, &fields, &[], None, explicit_mcp).await?;

        let mut raw_cfg = input.input_config.as_object().cloned().unwrap_or_default();
        raw_cfg.insert("prompt".to_owned(), json!(input.composed_text));
        raw_cfg.insert("cliType".to_owned(), json!(cli_type));
        raw_cfg.insert("agentType".to_owned(), json!(agent_type));
        raw_cfg.insert("agentConfigId".to_owned(), json!(input.agent_config_id));
        if let Some(ids) = resolved_mcp {
            raw_cfg.insert("mcpServerIds".to_owned(), json!(ids));
        }
        let normalized_input_config =
            normalize_roost_input_config(&Value::Object(raw_cfg), &input.composed_text, &fields);

        let doc = session_doc(&ns, sid);
        // Every write below replays by input id. A creation cut off before `:meta` was published
        // (lost upload, crash) must resume here, or its first message could never be delivered.
        let (_, existing_root) = read_session_doc_root(&doc, ReadMode::LocalOnly).await?;
        if !validate_session_doc_empty(&existing_root)
            && !is_own_unpublished_creation(&existing_root, sid, &input.input_id)
        {
            return Err(conflict("session control doc is not empty"));
        }

        self.next_plaintext_cloud_verify(ws, user).await?;
        init_new_session_doc_cas(&doc, ReadMode::LocalOnly, sid, None, None, None).await?;

        let write_outcome = Box::pin(write_and_sync_roost_initial_turn(
            runtime,
            ws,
            &ns,
            sid,
            &doc,
            &sessions,
            remote_configured,
            &machine_id,
            &input.input_id,
            &user.0,
            now_ms,
            &iso,
            &input.composed_text,
            &normalized_input_config,
            None,
            &fields,
        ))
        .await?;

        let confirmed_cfg = match write_outcome {
            RoostInitialTurnWriteOutcome::Confirmed { normalized_cfg } => normalized_cfg,
            RoostInitialTurnWriteOutcome::Unconfirmed => {
                return Ok(SendTurnResult::Unknown {
                    id: input.input_id,
                    reason: None,
                });
            }
        };

        let wire_fields = fields
            .iter()
            .map(|(k, v)| Ok((k.clone(), wire_value_from_json(v)?)))
            .collect::<PortResult<Vec<_>>>()?;

        let mut published = false;
        let mut expected_tx = scan.room_tx_id;
        for attempt in 0..META_CAS_RETRIES {
            self.next_plaintext_cloud_verify(ws, user).await?;
            if attempt > 0 {
                let fresh_scan =
                    scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await?;
                let fresh_rows = map_to_flock_rows(&fresh_scan.rows);
                if is_doc_soft_deleted(&fresh_rows, &doc_id)
                    || session_present(&fresh_rows, &doc_id)
                {
                    return Ok(SendTurnResult::Unknown {
                        id: input.input_id,
                        reason: None,
                    });
                }
                expected_tx = fresh_scan.room_tx_id;
            }
            let ops = upsert_doc(
                doc_id.clone(),
                wire_fields.clone(),
                std::iter::empty::<String>(),
            );
            let precondition = WritePrecondition::Cas {
                expected_room_tx_id: expected_tx,
            };
            match ns.meta().batch(ops, Some(precondition)).await {
                Ok(_) => {
                    published = true;
                    break;
                }
                Err(err) if is_precondition_failed(&err) => continue,
                Err(_) => {
                    return Ok(SendTurnResult::Unknown {
                        id: input.input_id,
                        reason: None,
                    });
                }
            }
        }
        if !published {
            return Ok(SendTurnResult::Unknown {
                id: input.input_id,
                reason: None,
            });
        }

        let (meta_upload, rpc_accepted) = dispatch_roost_initial_turn_rpc(
            runtime,
            ws,
            &ns,
            sid,
            &sessions,
            &machine_id,
            &input.input_id,
            &user.0,
            &iso,
            &confirmed_cfg,
        )
        .await;
        drop(catalog.flush_after_mutation().await);
        lody_telemetry::tracing::debug!(
            target: "lody_diagnostics::pipeline",
            stage = "create_publish",
            session_id = %sid.0,
            input_id = %input.input_id,
            published,
            meta_upload = ?meta_upload,
            rpc_accepted,
            "pipeline stage"
        );
        if meta_upload != RoostUploadOutcome::Confirmed {
            return Ok(SendTurnResult::Unknown {
                id: input.input_id,
                reason: None,
            });
        }
        sessions.clear_uncertain_input(sid, &input.input_id);
        Ok(SendTurnResult::Accepted {
            id: input.input_id,
            rpc_accepted: Some(rpc_accepted),
        })
    }
}
