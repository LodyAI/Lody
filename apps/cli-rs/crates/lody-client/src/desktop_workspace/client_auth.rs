//! Fail-closed `UiClient` `client/execute` authorization and reply filtering.
//!
//! Reuses [`DesktopWindow`] access checks so `client/execute` enforces the same workspace,
//! machine, project, read-grant, and private-session boundaries as `desktopWorkspace.*`.

use super::access::{CLIENT_EXECUTE_ACCESS, SessionAccess, denied_error};
use super::visibility::{
    LEGACY_SESSION_COMMENT_DOC_PREFIX, is_native_session_doc_id, target_session_doc_id,
};
use super::{DESKTOP_WORKSPACE_NAMESPACE, DesktopWindow};
use crate::commands::{optional_str, require_session_id, require_str, require_workspace_id};
use crate::port::{ClientCommand, ClientReply};
use crate::rooms::{
    PREVIEW_COMMENT_DOC_PREFIX, SESSION_DOC_PREFIX, preview_comment_doc_id, session_doc_id,
};
use crate::runtime::{RuntimeRpcAccessClass, RuntimeRpcMethod, payload_workspace_id};
use crate::util::decode_params;
use lody_mobile_projection::{
    DeleteSessionParams, ForkSessionAction, ForkSessionParams, MentionCatalogCategory,
    MentionCatalogParams, ParentConversationCandidatesParams, ProjectSettingsParams,
    RestoreSessionsParams, SetParentConversationParams,
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use serde_json::Value;
use std::collections::HashSet;

/// Post-execution filter applied to cross-session `ClientReply` payloads for `UiClient`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientReplyFilter {
    None,
    FilterSessions { workspace_id: WorkspaceId },
    FilterSearch { workspace_id: WorkspaceId },
    FilterSessionIdList { workspace_id: WorkspaceId },
    FilterMentionCatalogSessions { workspace_id: WorkspaceId },
    FilterMentionCatalogPrs { workspace_id: WorkspaceId },
    FilterSessionSharingCandidates { workspace_id: WorkspaceId },
    FilterWorkspaceStatus,
}

/// The machine-local project id behind a catalog project id (`{machineId}:local:{id}`).
/// Matches `rpc/collab.rs::local_project_of`.
fn local_project_of(machine_id: Option<&str>, project_id: Option<&str>) -> Option<String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
    if pid.starts_with("github:") || pid.starts_with("group:") {
        return None;
    }
    if let Some((owner, local)) = pid.split_once(":local:") {
        return (Some(owner) == machine_id && !local.is_empty()).then(|| local.to_string());
    }
    (!pid.contains(':')).then(|| pid.to_string())
}

fn forbidden_action(domain: &str, action: &str) -> PortError {
    PortError::new(
        PortErrorKind::Forbidden,
        format!("unsupported {domain} action '{action}'"),
    )
}

impl DesktopWindow {
    /// Executes `UiClient` `session/create` (and `extended/message/create`) with authorization
    /// bound to the exact pulled Meta state and re-checked on every CAS retry.
    ///
    /// Returns `None` for all other commands so callers proceed through
    /// [`Self::authorize_client_command`], execution, and [`Self::filter_client_reply`].
    pub async fn try_execute_authorized_client_command(
        &self,
        command: &ClientCommand,
    ) -> Option<PortResult<ClientReply>> {
        match command {
            ClientCommand::Session {
                action,
                workspace_id,
                session_id,
                payload,
                ..
            } if action == "create" => Some(
                self.execute_authorized_session_create(
                    workspace_id.clone(),
                    session_id.clone(),
                    payload,
                )
                .await,
            ),
            ClientCommand::Extended {
                namespace,
                action,
                payload,
                ..
            } if namespace == "message" && action == "create" => {
                let ws = match require_workspace_id(self.runtime(), payload_workspace_id(payload)) {
                    Ok(ws) => ws,
                    Err(err) => return Some(Err(err)),
                };
                let sid = optional_str(payload, "sessionId").map(|s| SessionId(s.to_string()));
                Some(
                    self.execute_authorized_session_create(ws, sid, payload)
                        .await,
                )
            }
            ClientCommand::Extended {
                namespace,
                action,
                schema_version,
                payload,
                ..
            } if namespace == "runtime" && action.trim() == "restoreSessions" => Some(
                self.execute_authorized_restore_sessions(*schema_version, payload)
                    .await,
            ),
            _ => None,
        }
    }

    pub(super) async fn filter_restore_sessions_payload(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let parsed: RestoreSessionsParams = decode_params("restoreSessions", payload.clone())?;
        self.authorize_client_workspace_read(workspace_id).await?;
        let mut seen = HashSet::new();
        let mut allowed = HashSet::new();
        for candidate in parsed
            .ids
            .iter()
            .chain(parsed.session_ids.iter())
            .chain(parsed.reserved.iter())
            .map(String::as_str)
            .chain(parsed.session_id.as_deref())
            .chain(parsed.current.as_deref())
        {
            let trimmed = candidate.trim();
            if !trimmed.is_empty()
                && seen.insert(trimmed.to_owned())
                && self
                    .is_client_session_readable(workspace_id, trimmed)
                    .await?
            {
                allowed.insert(trimmed.to_owned());
            }
        }
        let mut filtered = payload.clone();
        if let Some(obj) = filtered.as_object_mut() {
            for key in ["ids", "reserved", "sessionIds"] {
                if let Some(Value::Array(arr)) = obj.get_mut(key) {
                    arr.retain(|item| {
                        item.as_str()
                            .map(str::trim)
                            .is_some_and(|id| allowed.contains(id))
                    });
                }
            }
            for key in ["current", "sessionId"] {
                if let Some(val) = obj.get(key) {
                    let keep = val
                        .as_str()
                        .map(str::trim)
                        .is_some_and(|id| allowed.contains(id));
                    if !keep {
                        obj.insert(key.to_owned(), Value::Null);
                    }
                }
            }
        }
        Ok(filtered)
    }

    async fn execute_authorized_restore_sessions(
        &self,
        schema_version: u32,
        payload: &Value,
    ) -> PortResult<ClientReply> {
        let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
        let filtered_payload = self.filter_restore_sessions_payload(&ws, payload).await?;
        crate::commands::execute_command(
            self.runtime(),
            ClientCommand::Extended {
                namespace: "runtime".to_owned(),
                action: "restoreSessions".to_owned(),
                schema_version,
                payload: filtered_payload,
            },
        )
        .await
    }

    async fn execute_authorized_session_create(
        &self,
        workspace_id: WorkspaceId,
        session_id: Option<SessionId>,
        payload: &Value,
    ) -> PortResult<ClientReply> {
        let sid = require_session_id(session_id, payload)?;
        drop(
            self.precheck_client_session_create(&workspace_id, Some(&sid))
                .await?,
        );
        crate::rpc::roost_access::pregate_workspace_write(self.runtime(), &workspace_id).await?;
        if payload
            .get("historyBackend")
            .and_then(Value::as_str)
            .is_some_and(|v| v.trim() == "roost")
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "use unified runtime_call",
            ));
        }
        let ns = self.runtime().open_namespace(&workspace_id).await?;
        let ws_ref = &workspace_id;
        let sid_ref = &sid;
        crate::commands::session_queue::create_session_checked(
            self.runtime(),
            ws_ref,
            &ns,
            sid_ref,
            payload,
            |existing| async move {
                self.authorize_client_session_create_against_meta(
                    ws_ref,
                    Some(sid_ref),
                    payload,
                    existing.as_ref(),
                )
                .await
            },
        )
        .await
    }

    /// Authorizes one `UiClient` [`ClientCommand`] before execution, returning any
    /// post-execution reply filter needed for list or search responses.
    pub async fn authorize_client_command(
        &self,
        command: &ClientCommand,
    ) -> PortResult<ClientReplyFilter> {
        match command {
            ClientCommand::Auth { .. }
            | ClientCommand::E2ee { .. }
            | ClientCommand::Machine { .. } => Ok(ClientReplyFilter::None),
            ClientCommand::Workspace {
                action,
                workspace_id,
                payload,
            } => {
                self.authorize_workspace_action(action, workspace_id.clone(), payload)
                    .await
            }
            ClientCommand::Session {
                action,
                workspace_id,
                session_id,
                payload,
                ..
            } => {
                self.authorize_session_action(action, workspace_id, session_id.clone(), payload)
                    .await
            }
            ClientCommand::History {
                action,
                workspace_id,
                session_id,
                ..
            } => {
                if session_id.0.trim().is_empty() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "session_id must not be empty",
                    ));
                }
                let doc_id = session_doc_id(session_id);
                let access = match action.as_str() {
                    "read" | "read_turns" | "list" | "read_turn" | "search" => SessionAccess::Read,
                    "append_turn" | "create_turn" | "seal_turn" => SessionAccess::Write,
                    other => return Err(forbidden_action("history", other)),
                };
                self.authorize_client_session_doc(workspace_id, &doc_id, access)
                    .await?;
                Ok(ClientReplyFilter::None)
            }
            ClientCommand::Project {
                action,
                workspace_id,
                ..
            } => {
                match action.as_str() {
                    "list" | "get" | "list_local" => {
                        self.authorize_client_workspace_read(workspace_id).await?;
                    }
                    "upsert" | "delete" | "upsert_local" | "delete_local" => {
                        self.authorize_client_workspace_write(workspace_id).await?;
                    }
                    other => return Err(forbidden_action("project", other)),
                }
                Ok(ClientReplyFilter::None)
            }
            ClientCommand::Schedule {
                action,
                workspace_id,
                ..
            } => {
                match action.as_str() {
                    "list" | "get" => {
                        self.authorize_client_workspace_read(workspace_id).await?;
                    }
                    "upsert" | "pause" | "resume" | "propose" | "propose_edit" | "delete" => {
                        self.authorize_client_workspace_write(workspace_id).await?;
                    }
                    other => return Err(forbidden_action("schedule", other)),
                }
                Ok(ClientReplyFilter::None)
            }
            ClientCommand::Automation {
                action,
                workspace_id,
                ..
            } => {
                match action.as_str() {
                    "list" | "get" | "list_receipts" => {
                        self.authorize_client_workspace_read(workspace_id).await?;
                    }
                    "register" | "upsert" | "delete" | "record_receipt" => {
                        self.authorize_client_workspace_write(workspace_id).await?;
                    }
                    other => return Err(forbidden_action("automation", other)),
                }
                Ok(ClientReplyFilter::None)
            }
            ClientCommand::Extended {
                namespace,
                action,
                payload,
                ..
            } => {
                self.authorize_extended_action(namespace, action, payload)
                    .await
            }
        }
    }

    /// Applies cross-session visibility filtering to a `ClientReply` when required.
    pub async fn filter_client_reply(
        &self,
        filter: ClientReplyFilter,
        reply: ClientReply,
    ) -> PortResult<ClientReply> {
        match (filter, reply) {
            (ClientReplyFilter::None, reply) => Ok(reply),
            (
                ClientReplyFilter::FilterSessions { workspace_id },
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                let readable = self
                    .readable_session_ids_with_options(&workspace_id, CLIENT_EXECUTE_ACCESS)
                    .await?;
                match data.get_mut("sessions") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|item| {
                            item.get("id")
                                .and_then(Value::as_str)
                                .is_some_and(|id| readable.contains(id))
                        });
                    }
                    Some(_) => {
                        data["sessions"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (
                ClientReplyFilter::FilterSearch { workspace_id },
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                let readable = self
                    .readable_session_ids_with_options(&workspace_id, CLIENT_EXECUTE_ACCESS)
                    .await?;
                match data.get_mut("sessionMatches") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|item| item.as_str().is_some_and(|id| readable.contains(id)));
                    }
                    Some(_) => {
                        data["sessionMatches"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                let roost_prefix = format!("{}:sh:", workspace_id.0);
                match data.get_mut("groups") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|group| {
                            let Some(room_id) = group
                                .get("room")
                                .and_then(|room| room.get("id"))
                                .and_then(Value::as_str)
                            else {
                                return false;
                            };
                            if room_id.starts_with(SESSION_DOC_PREFIX)
                                && !room_id.starts_with(LEGACY_SESSION_COMMENT_DOC_PREFIX)
                            {
                                readable.contains(&room_id[SESSION_DOC_PREFIX.len()..])
                            } else if let Some(sid) =
                                room_id.strip_prefix(PREVIEW_COMMENT_DOC_PREFIX)
                            {
                                readable.contains(sid)
                            } else if let Some(sid) = room_id.strip_prefix(&roost_prefix) {
                                readable.contains(sid)
                            } else {
                                true
                            }
                        });
                    }
                    Some(_) => {
                        data["groups"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (
                ClientReplyFilter::FilterSessionIdList { workspace_id },
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                let readable = self
                    .readable_session_ids_with_options(&workspace_id, CLIENT_EXECUTE_ACCESS)
                    .await?;
                match data.get_mut("ids") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|item| item.as_str().is_some_and(|id| readable.contains(id)));
                    }
                    Some(_) => {
                        data["ids"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (
                ClientReplyFilter::FilterMentionCatalogSessions { workspace_id },
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                let readable = self
                    .readable_session_ids_with_options(&workspace_id, CLIENT_EXECUTE_ACCESS)
                    .await?;
                match data.get_mut("items") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|item| {
                            item.get("path")
                                .and_then(Value::as_str)
                                .is_some_and(|id| readable.contains(id))
                        });
                    }
                    Some(_) => {
                        data["items"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (
                ClientReplyFilter::FilterMentionCatalogPrs { workspace_id },
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                let allowed_urls = self
                    .readable_session_pr_urls(&workspace_id, CLIENT_EXECUTE_ACCESS)
                    .await?;
                match data.get_mut("items") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|item| {
                            item.get("path")
                                .and_then(Value::as_str)
                                .is_some_and(|url| allowed_urls.contains(url))
                        });
                    }
                    Some(_) => {
                        data["items"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (
                ClientReplyFilter::FilterSessionSharingCandidates { workspace_id },
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                let readable = self
                    .readable_session_ids_with_options(&workspace_id, CLIENT_EXECUTE_ACCESS)
                    .await?;
                match data.get_mut("candidates") {
                    Some(Value::Array(arr)) => {
                        arr.retain(|item| {
                            item.get("id")
                                .and_then(Value::as_str)
                                .is_some_and(|id| readable.contains(id))
                        });
                    }
                    Some(_) => {
                        data["candidates"] = Value::Array(Vec::new());
                    }
                    None => {}
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (
                ClientReplyFilter::FilterWorkspaceStatus,
                ClientReply::Json {
                    schema_version,
                    mut data,
                },
            ) => {
                if let (Some(ws_str), Some(count)) = (
                    data.get("workspaceId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty()),
                    data.get("sessionCount").and_then(Value::as_u64),
                ) {
                    match self
                        .filter_workspace_status_session_count(
                            &WorkspaceId(ws_str.to_owned()),
                            count,
                        )
                        .await
                    {
                        Some(filtered) => {
                            data["sessionCount"] = Value::from(filtered);
                        }
                        None => {
                            data["sessionCount"] = Value::from(0_u64);
                            data["stale"] = Value::Bool(true);
                        }
                    }
                }
                Ok(ClientReply::Json {
                    schema_version,
                    data,
                })
            }
            (_, other) => Ok(other),
        }
    }

    async fn authorize_workspace_action(
        &self,
        action: &str,
        workspace_id: Option<WorkspaceId>,
        _payload: &Value,
    ) -> PortResult<ClientReplyFilter> {
        match action {
            "pin_security_mode" | "attach" | "detach" | "set_active" | "sync" | "entitlement" => {
                Ok(ClientReplyFilter::None)
            }
            "status" | "get" => Ok(ClientReplyFilter::FilterWorkspaceStatus),
            "list_sessions" | "list_catalog" | "snapshot" => {
                let ws = require_workspace_id(self.runtime(), workspace_id)?;
                self.authorize_client_workspace_read(&ws).await?;
                Ok(ClientReplyFilter::FilterSessions { workspace_id: ws })
            }
            "set_pin_section" | "delete_pin_section" | "upsert_agent_role"
            | "delete_agent_role" | "upsert_mcp_server" | "delete_mcp_server" => {
                let ws = require_workspace_id(self.runtime(), workspace_id)?;
                self.authorize_client_workspace_write(&ws).await?;
                Ok(ClientReplyFilter::None)
            }
            other => Err(forbidden_action("workspace", other)),
        }
    }

    async fn authorize_session_action(
        &self,
        action: &str,
        workspace_id: &WorkspaceId,
        session_id: Option<SessionId>,
        payload: &Value,
    ) -> PortResult<ClientReplyFilter> {
        match action {
            "list" => {
                self.authorize_client_workspace_read(workspace_id).await?;
                Ok(ClientReplyFilter::FilterSessions {
                    workspace_id: workspace_id.clone(),
                })
            }
            "create" => {
                let sid = require_session_id(session_id, payload)?;
                self.authorize_client_session_create(workspace_id, Some(&sid), payload)
                    .await?;
                Ok(ClientReplyFilter::None)
            }
            "get" | "read_meta" | "read_presence" | "subscribe" | "watch" => {
                let sid = require_session_id(session_id, payload)?;
                self.authorize_client_session_doc(
                    workspace_id,
                    &session_doc_id(&sid),
                    SessionAccess::Read,
                )
                .await?;
                Ok(ClientReplyFilter::None)
            }
            "send_message"
            | "enqueue_message"
            | "queue"
            | "promote_queued_message"
            | "set_queue_paused"
            | "pause_queue"
            | "resume_queue"
            | "steer"
            | "cancel"
            | "stop"
            | "resolve_permission"
            | "rename"
            | "archive"
            | "set_presence"
            | "publish_share"
            | "associate_pr" => {
                let sid = require_session_id(session_id, payload)?;
                self.authorize_client_session_doc(
                    workspace_id,
                    &session_doc_id(&sid),
                    SessionAccess::Write,
                )
                .await?;
                Ok(ClientReplyFilter::None)
            }
            "revoke_share" => {
                self.authorize_client_workspace_write(workspace_id).await?;
                Ok(ClientReplyFilter::None)
            }
            "delete" => {
                let sid = require_session_id(session_id, payload)?;
                self.authorize_client_workspace_write(workspace_id).await?;
                self.authorize_private_session_if_private(
                    workspace_id,
                    &sid.0,
                    SessionAccess::Write,
                )
                .await?;
                Ok(ClientReplyFilter::None)
            }
            other => Err(forbidden_action("session", other)),
        }
    }

    async fn authorize_extended_action(
        &self,
        namespace: &str,
        action: &str,
        payload: &Value,
    ) -> PortResult<ClientReplyFilter> {
        match namespace {
            "catalog" => {
                let mapped = match action {
                    "snapshot" | "sessions" => "list_catalog",
                    other => other,
                };
                self.authorize_workspace_action(mapped, payload_workspace_id(payload), payload)
                    .await
            }
            "message" => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let sid = optional_str(payload, "sessionId").map(|s| SessionId(s.to_string()));
                let mapped = match action {
                    "send" => "send_message",
                    other => other,
                };
                self.authorize_session_action(mapped, &ws, sid, payload)
                    .await
            }
            "preview" => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                match action {
                    "comments_list" => {
                        let target = require_str(payload, "targetId")?;
                        self.authorize_client_session_doc(
                            &ws,
                            &preview_comment_doc_id(target),
                            SessionAccess::Read,
                        )
                        .await?;
                    }
                    "comments_add" => {
                        let target = require_str(payload, "targetId")?;
                        self.authorize_client_session_doc(
                            &ws,
                            &preview_comment_doc_id(target),
                            SessionAccess::Write,
                        )
                        .await?;
                    }
                    "issue_ice_servers" => {
                        self.authorize_client_workspace_read(&ws).await?;
                    }
                    other => return Err(forbidden_action("preview", other)),
                }
                Ok(ClientReplyFilter::None)
            }
            "search" => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                match action {
                    "query" => {
                        self.authorize_client_workspace_read(&ws).await?;
                        return Ok(ClientReplyFilter::FilterSearch { workspace_id: ws });
                    }
                    "status" => {
                        self.authorize_client_workspace_read(&ws).await?;
                    }
                    "define_index" | "drop_index" => {
                        self.authorize_client_workspace_write(&ws).await?;
                    }
                    other => return Err(forbidden_action("search", other)),
                }
                Ok(ClientReplyFilter::None)
            }
            "settings" => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                match action {
                    "get" | "register_push_device" => {
                        self.authorize_client_workspace_read(&ws).await?;
                    }
                    "set" | "delete" => {
                        self.authorize_client_workspace_write(&ws).await?;
                    }
                    other => return Err(forbidden_action("settings", other)),
                }
                Ok(ClientReplyFilter::None)
            }
            "runtime" => self.authorize_runtime_action(action, payload).await,
            "client" | "mobile" => match action {
                "capabilities" | "status" | "set_foreground_active" => Ok(ClientReplyFilter::None),
                "diagnostics" | "remote_status" => {
                    let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                    self.authorize_client_workspace_read(&ws).await?;
                    Ok(ClientReplyFilter::None)
                }
                other => Err(forbidden_action(namespace, other)),
            },
            "today" | DESKTOP_WORKSPACE_NAMESPACE => Ok(ClientReplyFilter::None),
            other => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("unsupported extended namespace '{other}' action '{action}'"),
            )),
        }
    }

    async fn authorize_runtime_action(
        &self,
        action: &str,
        payload: &Value,
    ) -> PortResult<ClientReplyFilter> {
        let Some(method) = RuntimeRpcMethod::parse(action.trim()) else {
            return Err(forbidden_action("runtime", action));
        };
        let access_class = method.access_class(payload);
        let session_access = if access_class == RuntimeRpcAccessClass::ReadOnly {
            SessionAccess::Read
        } else {
            SessionAccess::Write
        };

        match method {
            // Exempt handshake, local lifecycle, and E2EE custody/verification methods.
            RuntimeRpcMethod::Hello
            | RuntimeRpcMethod::Ping
            | RuntimeRpcMethod::Capabilities
            | RuntimeRpcMethod::SnoozePresets
            | RuntimeRpcMethod::CloseSession
            | RuntimeRpcMethod::ReleaseReserve
            | RuntimeRpcMethod::ForgetPendingInput
            | RuntimeRpcMethod::E2eeStatus
            | RuntimeRpcMethod::E2eeRefresh
            | RuntimeRpcMethod::E2eeCreateWorkspace
            | RuntimeRpcMethod::E2eeAutoPair
            | RuntimeRpcMethod::E2eePairStart
            | RuntimeRpcMethod::E2eePairPoll
            | RuntimeRpcMethod::E2eePairListPending
            | RuntimeRpcMethod::E2eePairApprove
            | RuntimeRpcMethod::E2eeInviteCreate
            | RuntimeRpcMethod::E2eeInviteJoin
            | RuntimeRpcMethod::E2eeInviteListPending
            | RuntimeRpcMethod::E2eeInviteDecide
            | RuntimeRpcMethod::E2eeInviteRevoke
            | RuntimeRpcMethod::E2eeMachineOffer
            | RuntimeRpcMethod::E2eeMachineSharingList
            | RuntimeRpcMethod::E2eeMachineSharingUpdate
            | RuntimeRpcMethod::E2eeManageList
            | RuntimeRpcMethod::E2eeManageAction
            | RuntimeRpcMethod::E2eeMemberRetire
            | RuntimeRpcMethod::E2eeRecovery
            | RuntimeRpcMethod::E2eeReplaceCheckpoint
            | RuntimeRpcMethod::E2eeLedgerHistory => Ok(ClientReplyFilter::None),

            RuntimeRpcMethod::CreateSession => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                self.authorize_runtime_create_session(&ws, payload).await?;
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::CreateTab => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                self.authorize_runtime_create_tab(&ws, payload).await?;
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::DeleteSession => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: DeleteSessionParams = decode_params("deleteSession", payload.clone())?;
                self.authorize_client_workspace_write(&ws).await?;
                self.authorize_private_session_if_private(
                    &ws,
                    &parsed.session_id,
                    SessionAccess::Write,
                )
                .await?;
                for sid in &parsed.session_ids {
                    let trimmed = sid.trim();
                    if !trimmed.is_empty() {
                        self.authorize_private_session_if_private(
                            &ws,
                            trimmed,
                            SessionAccess::Write,
                        )
                        .await?;
                    }
                }
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::RestoreSessions => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: RestoreSessionsParams =
                    decode_params("restoreSessions", payload.clone())?;
                drop(parsed);
                self.authorize_client_workspace_read(&ws).await?;
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::ArchiveSession => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                self.authorize_archive_session(&ws, payload).await?;
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::ParentConversationCandidates => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: ParentConversationCandidatesParams =
                    decode_params("parentConversationCandidates", payload.clone())?;
                self.authorize_client_session_doc(
                    &ws,
                    &session_doc_id(&SessionId(parsed.session_id)),
                    SessionAccess::Read,
                )
                .await?;
                Ok(ClientReplyFilter::FilterSessionIdList { workspace_id: ws })
            }
            RuntimeRpcMethod::MentionCatalog => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: MentionCatalogParams =
                    decode_params("mentionCatalog", payload.clone())?;
                self.authorize_client_workspace_read(&ws).await?;
                let sid = parsed
                    .session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(sid) = sid {
                    self.authorize_client_session_doc(
                        &ws,
                        &session_doc_id(&SessionId(sid.to_owned())),
                        SessionAccess::Read,
                    )
                    .await?;
                } else if matches!(
                    parsed.category,
                    MentionCatalogCategory::File | MentionCatalogCategory::Skill
                ) && let Some(mid) = parsed
                    .machine_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let local_pid = local_project_of(Some(mid), parsed.project_id.as_deref());
                    self.authorize_machine_and_optional_local_project_read(
                        &ws,
                        mid,
                        local_pid.as_deref(),
                    )
                    .await?;
                }
                Ok(match parsed.category {
                    MentionCatalogCategory::Session => {
                        ClientReplyFilter::FilterMentionCatalogSessions { workspace_id: ws }
                    }
                    MentionCatalogCategory::Pr | MentionCatalogCategory::Issue => {
                        ClientReplyFilter::FilterMentionCatalogPrs { workspace_id: ws }
                    }
                    MentionCatalogCategory::Role
                    | MentionCatalogCategory::Cmd
                    | MentionCatalogCategory::File
                    | MentionCatalogCategory::Skill => ClientReplyFilter::None,
                })
            }
            RuntimeRpcMethod::SetParentConversation => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: SetParentConversationParams =
                    decode_params("setParentConversation", payload.clone())?;
                self.authorize_client_session_doc(
                    &ws,
                    &session_doc_id(&SessionId(parsed.session_id)),
                    SessionAccess::Write,
                )
                .await?;
                if let Some(parent) = parsed
                    .parent_conversation_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    self.authorize_client_session_doc(
                        &ws,
                        &session_doc_id(&SessionId(parent.to_owned())),
                        SessionAccess::Read,
                    )
                    .await?;
                }
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::StatusViewCommand => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                self.authorize_status_view_command(&ws, payload).await?;
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::ForkSession => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: ForkSessionParams = decode_params("forkSession", payload.clone())?;
                self.authorize_client_session_doc(
                    &ws,
                    &session_doc_id(&SessionId(parsed.source_session_id)),
                    session_access,
                )
                .await?;
                if parsed.action != ForkSessionAction::Read
                    && let Some(target) = parsed
                        .target_session_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    self.authorize_existing_session_if_present(&ws, target, SessionAccess::Write)
                        .await?;
                }
                Ok(ClientReplyFilter::None)
            }
            RuntimeRpcMethod::SessionSharing => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let sid = SessionId(require_str(payload, "sessionId")?.to_string());
                self.authorize_client_session_doc(&ws, &session_doc_id(&sid), session_access)
                    .await?;
                Ok(ClientReplyFilter::FilterSessionSharingCandidates { workspace_id: ws })
            }
            RuntimeRpcMethod::ProjectSettings => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let parsed: ProjectSettingsParams =
                    decode_params("projectSettings", payload.clone())?;
                match parsed {
                    ProjectSettingsParams::GetWorktree { .. }
                    | ProjectSettingsParams::GetDefaultMcp { .. }
                    | ProjectSettingsParams::GetHistory { .. } => {
                        self.authorize_client_workspace_read(&ws).await?;
                    }
                    ProjectSettingsParams::SetWorktree { .. }
                    | ProjectSettingsParams::SetDefaultMcp { .. }
                    | ProjectSettingsParams::DeleteLocalProject { .. }
                    | ProjectSettingsParams::SyncHistory { .. }
                    | ProjectSettingsParams::ImportHistory { .. } => {
                        self.authorize_client_workspace_write(&ws).await?;
                    }
                    ProjectSettingsParams::ResolveHistoryConflict { session_id, .. } => {
                        self.authorize_client_workspace_write(&ws).await?;
                        let trimmed = session_id.trim();
                        if !trimmed.is_empty() {
                            self.authorize_client_session_doc(
                                &ws,
                                &session_doc_id(&SessionId(trimmed.to_owned())),
                                SessionAccess::Write,
                            )
                            .await?;
                        }
                    }
                }
                Ok(ClientReplyFilter::None)
            }

            // Session read-only methods.
            RuntimeRpcMethod::OpenSession
            | RuntimeRpcMethod::EnsureSession
            | RuntimeRpcMethod::LoadOlderSession
            | RuntimeRpcMethod::ItemDetail
            | RuntimeRpcMethod::SessionLiveStatus
            | RuntimeRpcMethod::CheckTurnQuota
            | RuntimeRpcMethod::ConversationMarkdown
            | RuntimeRpcMethod::ConversationShareMessages
            | RuntimeRpcMethod::SessionWorkspacePath
            | RuntimeRpcMethod::InspectProposal
            | RuntimeRpcMethod::ListDir
            | RuntimeRpcMethod::ReadFile
            | RuntimeRpcMethod::ReadFileChunk
            | RuntimeRpcMethod::FileDiff
            | RuntimeRpcMethod::WorkspaceChanges
            | RuntimeRpcMethod::TurnDiff => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let sid = SessionId(require_str(payload, "sessionId")?.to_string());
                self.authorize_client_session_doc(&ws, &session_doc_id(&sid), SessionAccess::Read)
                    .await?;
                Ok(ClientReplyFilter::None)
            }

            // Session write-only methods.
            RuntimeRpcMethod::RenameSession
            | RuntimeRpcMethod::PinSession
            | RuntimeRpcMethod::MarkSessionRead
            | RuntimeRpcMethod::MarkSessionUnread
            | RuntimeRpcMethod::SendTurn
            | RuntimeRpcMethod::ManageMessageQueue
            | RuntimeRpcMethod::RetryPendingInput
            | RuntimeRpcMethod::ControlTurn
            | RuntimeRpcMethod::RespondPermission
            | RuntimeRpcMethod::SetCollaborationStopped
            | RuntimeRpcMethod::SetSessionOwner
            | RuntimeRpcMethod::SetTabClosed
            | RuntimeRpcMethod::UnlinkPullRequest
            | RuntimeRpcMethod::DecideProposal => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let sid = SessionId(require_str(payload, "sessionId")?.to_string());
                self.authorize_client_session_doc(&ws, &session_doc_id(&sid), SessionAccess::Write)
                    .await?;
                Ok(ClientReplyFilter::None)
            }

            // Session read-or-write methods gated by access_class.
            RuntimeRpcMethod::EditSession
            | RuntimeRpcMethod::SessionPreview
            | RuntimeRpcMethod::SessionAutomation
            | RuntimeRpcMethod::GenerateSessionTitle => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                let sid = SessionId(require_str(payload, "sessionId")?.to_string());
                self.authorize_client_session_doc(&ws, &session_doc_id(&sid), session_access)
                    .await?;
                Ok(ClientReplyFilter::None)
            }

            // Workspace-level read-only methods.
            RuntimeRpcMethod::RequestCatalog
            | RuntimeRpcMethod::CreationOptions
            | RuntimeRpcMethod::ProjectGroups
            | RuntimeRpcMethod::AgentProviderDetail
            | RuntimeRpcMethod::McpCatalog
            | RuntimeRpcMethod::Schedules
            | RuntimeRpcMethod::ScheduleDetail => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                self.authorize_client_workspace_read(&ws).await?;
                Ok(ClientReplyFilter::None)
            }

            // Workspace-level write-only methods.
            RuntimeRpcMethod::AgentProviderOperation
            | RuntimeRpcMethod::AgentProviderProbe
            | RuntimeRpcMethod::AgentProviderAuth
            | RuntimeRpcMethod::ScheduleCommand => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                self.authorize_client_workspace_write(&ws).await?;
                Ok(ClientReplyFilter::None)
            }

            // Workspace-level read-or-write methods gated by access_class.
            RuntimeRpcMethod::LocalProjects
            | RuntimeRpcMethod::AgentProviders
            | RuntimeRpcMethod::AgentRoles
            | RuntimeRpcMethod::PromptShortcuts
            | RuntimeRpcMethod::MachineSettings
            | RuntimeRpcMethod::RemoteSettings => {
                let ws = require_workspace_id(self.runtime(), payload_workspace_id(payload))?;
                match access_class {
                    RuntimeRpcAccessClass::WorkspaceWrite => {
                        self.authorize_client_workspace_write(&ws).await?;
                    }
                    RuntimeRpcAccessClass::ReadOnly => {
                        self.authorize_client_workspace_read(&ws).await?;
                    }
                    RuntimeRpcAccessClass::E2eeControl => {}
                }
                Ok(ClientReplyFilter::None)
            }
        }
    }

    async fn authorize_client_session_doc(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
        access: SessionAccess,
    ) -> PortResult<()> {
        let Some(target) = target_session_doc_id(doc_id) else {
            return Err(denied_error(access));
        };
        if !is_native_session_doc_id(&target) {
            return Err(denied_error(access));
        }
        self.authorize_session_with_options(workspace_id, doc_id, access, CLIENT_EXECUTE_ACCESS)
            .await
    }
}
