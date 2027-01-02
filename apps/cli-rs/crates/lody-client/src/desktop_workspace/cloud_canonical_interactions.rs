//! Plaintext cloud canonical pending interactions (`session/list-interactions`,
//! `session/respond-interaction`, and `session/hold-interaction`) on [`DesktopWindow`].
//!
//! Keeps encrypted cloud workspaces and legacy cloud `loro` sessions fenced
//! behind `CapabilityUnavailable` (`Unsupported`) so they remain on their
//! existing paths.

use super::{DesktopWindow, access::SessionAccess};
use crate::rpc::{
    best_effort_feature_rpc, load_meta_docs_cas_with_client, load_session_meta_fields_cas,
    read_machine_rows,
    roost_access::{is_roost_session, machine_fields_from_rows},
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, UserId, WorkspaceId};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Authoritative pending interactions returned by the session's remote machine.
#[derive(Debug, Clone)]
pub struct PlaintextCloudInteractionsPage {
    pub session_id: String,
    pub machine_id: String,
    pub pending: Vec<Value>,
}

/// Canonical answer forwarded to the remote machine's `session/respond-interaction`.
#[derive(Debug, Clone)]
pub struct PlaintextCloudInteractionReply {
    pub expected_machine_id: String,
    pub interaction_id: String,
    pub turn_id: String,
    pub request_id: String,
    pub cancelled: bool,
    pub selected_option_id: Option<String>,
    pub meta: Option<Value>,
}

/// Disposition returned by `session/respond-interaction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaintextCloudInteractionDisposition {
    Accepted,
    Stale,
    Rejected,
}

/// Canonical hold request forwarded to the remote machine's `session/hold-interaction`.
#[derive(Debug, Clone)]
pub struct PlaintextCloudInteractionHold {
    pub expected_machine_id: String,
    pub interaction_id: String,
    pub turn_id: String,
    pub request_id: String,
}

/// Disposition returned by `session/hold-interaction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaintextCloudInteractionHoldDisposition {
    Held,
    Stale,
    Unsupported,
}

fn forbidden(msg: &str) -> PortError {
    PortError::new(PortErrorKind::Forbidden, msg)
}

fn unsupported(msg: &str) -> PortError {
    PortError::new(PortErrorKind::CapabilityUnavailable, msg)
}

fn target_machine_from_meta(fields: &BTreeMap<String, Value>) -> PortResult<&str> {
    fields
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty() && !m.chars().any(char::is_control))
        .ok_or_else(|| forbidden("cloud session missing machineId"))
}

fn ensure_roost_not_deleted(fields: &BTreeMap<String, Value>) -> PortResult<()> {
    if !is_roost_session(fields) {
        return Err(unsupported(
            "cloud canonical interactions require roost session",
        ));
    }
    if fields.get("isDeleted").is_some_and(|v| v != false)
        || fields.get("deleted").is_some_and(|v| v != false)
    {
        return Err(forbidden("cloud session deleted"));
    }
    Ok(())
}

pub(super) fn respond_interaction_payload(
    session_id: &str,
    response_id: &str,
    interaction_id: &str,
    turn_id: &str,
    request_id: &str,
    outcome: Value,
) -> Value {
    // Both Rust (`e2ee_gateway_dispatch.rs`) and Node CLI (`local-machine-rpc.ts`)
    // strictly require `{ sessionId, reply: { ... } }`.
    json!({
        "sessionId": session_id,
        "reply": {
            "responseId": response_id,
            "interactionId": interaction_id,
            "turnId": turn_id,
            "requestId": request_id,
            "outcome": outcome,
        },
    })
}

pub(super) fn hold_interaction_payload(
    session_id: &str,
    interaction_id: &str,
    turn_id: &str,
    request_id: &str,
) -> Value {
    // Both Rust (`e2ee_gateway_dispatch.rs`, `host.rs`) and Node CLI (`local-machine-rpc.ts`)
    // strictly require `{ sessionId, hold: { interactionId, turnId, requestId } }`.
    json!({
        "sessionId": session_id,
        "hold": {
            "interactionId": interaction_id,
            "turnId": turn_id,
            "requestId": request_id,
        },
    })
}

async fn machine_explicitly_lacks_interaction_hold(
    runtime: &crate::LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> bool {
    let local_caps = read_machine_rows(runtime, ws, machine_id)
        .await
        .and_then(|rows| machine_fields_from_rows(&rows, machine_id))
        .and_then(|fields| fields.get("protocolCapabilities").cloned());
    let caps = match local_caps {
        Some(caps) => Some(caps),
        None => {
            let machine_doc = format!("machine-{machine_id}");
            load_meta_docs_cas_with_client(runtime.repo_client(), ws, &[machine_doc.as_str()])
                .await
                .ok()
                .and_then(|(_, rows)| {
                    machine_fields_from_rows(&rows, machine_id)
                        .and_then(|fields| fields.get("protocolCapabilities").cloned())
                })
        }
    };
    caps.as_ref()
        .and_then(|c| c.get("pendingInteractions"))
        .and_then(Value::as_u64)
        .is_some_and(|version| version < 2)
}

impl DesktopWindow {
    /// Lists live pending approvals and AskUserQuestion prompts from the remote
    /// machine executing a plaintext cloud Roost session.
    pub async fn next_plaintext_cloud_list_interactions(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
    ) -> PortResult<PlaintextCloudInteractionsPage> {
        self.next_plaintext_cloud_verify(ws, user).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
            .await?;

        let runtime = self.runtime();
        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_roost_not_deleted(&fields)?;
        let target_machine_id = target_machine_from_meta(&fields)?.to_owned();
        if fields.get("isArchived").is_some_and(|v| v == true) {
            return Ok(PlaintextCloudInteractionsPage {
                session_id: sid.0.clone(),
                machine_id: target_machine_id,
                pending: Vec::new(),
            });
        }

        let reply = best_effort_feature_rpc(
            runtime,
            ws,
            &target_machine_id,
            "session/list-interactions",
            json!({ "sessionId": sid.0 }),
        )
        .await?;

        self.next_plaintext_cloud_verify(ws, user).await?;
        let reply_type = reply.get("type").and_then(Value::as_str);
        let reply_sid = reply.get("sessionId").and_then(Value::as_str);
        if reply_type != Some("session/list-interactions_response") || reply_sid != Some(&sid.0) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "invalid session/list-interactions response",
            ));
        }
        let pending = reply
            .get("pending")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "session/list-interactions missing pending array",
                )
            })?;
        Ok(PlaintextCloudInteractionsPage {
            session_id: sid.0.clone(),
            machine_id: target_machine_id,
            pending,
        })
    }

    /// Forwards a canonical approval or AskUserQuestion reply to the remote
    /// machine executing a plaintext cloud Roost session.
    pub async fn next_plaintext_cloud_respond_interaction(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        reply: PlaintextCloudInteractionReply,
    ) -> PortResult<PlaintextCloudInteractionDisposition> {
        self.next_plaintext_cloud_verify(ws, user).await?;
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;

        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_roost_not_deleted(&fields)?;
        if fields.get("isArchived").is_some_and(|v| v == true) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "cloud session archived",
            ));
        }
        let target_machine_id = target_machine_from_meta(&fields)?.to_owned();
        if target_machine_id != reply.expected_machine_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "cloud interaction target machine changed",
            ));
        }

        let mut outcome = Map::new();
        if reply.cancelled {
            outcome.insert("outcome".to_owned(), json!("cancelled"));
        } else {
            let Some(option_id) = reply.selected_option_id else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing selected optionId",
                ));
            };
            outcome.insert("outcome".to_owned(), json!("selected"));
            outcome.insert("optionId".to_owned(), Value::String(option_id));
            if let Some(meta) = reply.meta {
                outcome.insert("_meta".to_owned(), meta);
            }
        }

        let response_id = crate::util::random_uuid_v4()?;
        let payload = respond_interaction_payload(
            &sid.0,
            &response_id,
            &reply.interaction_id,
            &reply.turn_id,
            &reply.request_id,
            Value::Object(outcome),
        );
        let raw = best_effort_feature_rpc(
            runtime,
            ws,
            &target_machine_id,
            "session/respond-interaction",
            payload,
        )
        .await;
        let response = match raw {
            Ok(v) => v,
            Err(err) if err.kind == PortErrorKind::Timeout => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "cloud interaction reply unconfirmed",
                ));
            }
            Err(err) => return Err(err),
        };
        self.next_plaintext_cloud_verify(ws, user).await?;
        let rtype = response.get("type").and_then(Value::as_str);
        let rsid = response.get("sessionId").and_then(Value::as_str);
        let rid = response.get("responseId").and_then(Value::as_str);
        if rtype != Some("session/respond-interaction_response")
            || rsid != Some(&sid.0)
            || rid != Some(&response_id)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "invalid session/respond-interaction response",
            ));
        }
        match response.get("disposition").and_then(Value::as_str) {
            Some("accepted") => Ok(PlaintextCloudInteractionDisposition::Accepted),
            Some("stale") => Ok(PlaintextCloudInteractionDisposition::Stale),
            Some("rejected") => Ok(PlaintextCloudInteractionDisposition::Rejected),
            _ => Err(PortError::new(
                PortErrorKind::Unavailable,
                "unknown interaction reply disposition",
            )),
        }
    }

    /// Forwards a canonical auto-resolve hold request to the remote machine
    /// executing a plaintext cloud Roost session. Degrades quietly to
    /// `Unsupported` when the target machine is an older executor without hold support.
    pub async fn next_plaintext_cloud_hold_interaction(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        hold: PlaintextCloudInteractionHold,
    ) -> PortResult<PlaintextCloudInteractionHoldDisposition> {
        self.next_plaintext_cloud_verify(ws, user).await?;
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;

        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_roost_not_deleted(&fields)?;
        if fields.get("isArchived").is_some_and(|v| v == true) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "cloud session archived",
            ));
        }
        let target_machine_id = target_machine_from_meta(&fields)?.to_owned();
        if target_machine_id != hold.expected_machine_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "cloud interaction target machine changed",
            ));
        }
        if machine_explicitly_lacks_interaction_hold(runtime, ws, &target_machine_id).await {
            return Ok(PlaintextCloudInteractionHoldDisposition::Unsupported);
        }

        let payload = hold_interaction_payload(
            &sid.0,
            &hold.interaction_id,
            &hold.turn_id,
            &hold.request_id,
        );
        let raw = best_effort_feature_rpc(
            runtime,
            ws,
            &target_machine_id,
            "session/hold-interaction",
            payload,
        )
        .await;
        let response = match raw {
            Ok(v) => v,
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                return Ok(PlaintextCloudInteractionHoldDisposition::Unsupported);
            }
            Err(err) if err.kind == PortErrorKind::Timeout => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "cloud interaction hold unconfirmed",
                ));
            }
            Err(err) => return Err(err),
        };
        self.next_plaintext_cloud_verify(ws, user).await?;
        let rtype = response.get("type").and_then(Value::as_str);
        let rsid = response.get("sessionId").and_then(Value::as_str);
        let riid = response.get("interactionId").and_then(Value::as_str);
        if rtype != Some("session/hold-interaction_response")
            || rsid != Some(&sid.0)
            || riid != Some(&hold.interaction_id)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "invalid session/hold-interaction response",
            ));
        }
        match response.get("disposition").and_then(Value::as_str) {
            Some("held") => Ok(PlaintextCloudInteractionHoldDisposition::Held),
            Some("stale") => Ok(PlaintextCloudInteractionHoldDisposition::Stale),
            Some("unsupported") => Ok(PlaintextCloudInteractionHoldDisposition::Unsupported),
            _ => Err(PortError::new(
                PortErrorKind::Unavailable,
                "unknown interaction hold disposition",
            )),
        }
    }

    /// Executes a canonical cloud `interaction/respond` or `interaction/hold`
    /// action and maps the remote disposition into a typed protocol result.
    #[allow(clippy::too_many_arguments)]
    pub async fn next_plaintext_cloud_interaction_action(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        expected_machine_id: String,
        interaction_id: String,
        turn_id: String,
        request_id: String,
        action: lody_mobile_projection::next_interactions::InteractionAction,
    ) -> PortResult<lody_mobile_projection::next_interactions::InteractionActionResult> {
        use lody_mobile_projection::next_interactions::{
            InteractionAction, InteractionActionResult, InteractionHoldOutcome,
            InteractionHoldResult, InteractionRespondOutcome, InteractionRespondResult,
        };
        match action {
            InteractionAction::Respond {
                cancelled,
                selected_option_id,
                meta,
                ..
            } => {
                let disp = self
                    .next_plaintext_cloud_respond_interaction(
                        ws,
                        sid,
                        user,
                        PlaintextCloudInteractionReply {
                            expected_machine_id,
                            interaction_id,
                            turn_id,
                            request_id: request_id.clone(),
                            cancelled,
                            selected_option_id,
                            meta,
                        },
                    )
                    .await?;
                let outcome = match disp {
                    PlaintextCloudInteractionDisposition::Accepted => {
                        InteractionRespondOutcome::Accepted
                    }
                    PlaintextCloudInteractionDisposition::Stale => InteractionRespondOutcome::Stale,
                    PlaintextCloudInteractionDisposition::Rejected => {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "cloud interaction reply rejected",
                        ));
                    }
                };
                Ok(InteractionActionResult::Respond(InteractionRespondResult {
                    request_id,
                    outcome,
                }))
            }
            InteractionAction::Hold => {
                let disp = self
                    .next_plaintext_cloud_hold_interaction(
                        ws,
                        sid,
                        user,
                        PlaintextCloudInteractionHold {
                            expected_machine_id,
                            interaction_id,
                            turn_id,
                            request_id: request_id.clone(),
                        },
                    )
                    .await?;
                let outcome = match disp {
                    PlaintextCloudInteractionHoldDisposition::Held => InteractionHoldOutcome::Held,
                    PlaintextCloudInteractionHoldDisposition::Stale => {
                        InteractionHoldOutcome::Stale
                    }
                    PlaintextCloudInteractionHoldDisposition::Unsupported => {
                        InteractionHoldOutcome::Unsupported
                    }
                };
                Ok(InteractionActionResult::Hold(InteractionHoldResult {
                    request_id,
                    outcome,
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{hold_interaction_payload, respond_interaction_payload};
    use serde_json::json;

    #[test]
    fn hold_interaction_payload_wraps_hold_object() {
        let payload = hold_interaction_payload("sess-1", "int-1", "turn-1", "req-1");
        let obj = payload.as_object().expect("object");
        assert_eq!(obj.len(), 2);
        assert_eq!(obj["sessionId"], "sess-1");
        let hold = obj["hold"].as_object().expect("nested hold");
        assert_eq!(hold.len(), 3);
        assert_eq!(hold["interactionId"], "int-1");
        assert_eq!(hold["turnId"], "turn-1");
        assert_eq!(hold["requestId"], "req-1");
    }

    #[test]
    fn respond_interaction_payload_wraps_reply_object() {
        let payload = respond_interaction_payload(
            "sess-1",
            "resp-1",
            "int-1",
            "turn-1",
            "req-1",
            json!({ "outcome": "selected", "optionId": "allow-once" }),
        );
        let obj = payload.as_object().expect("object");
        assert_eq!(obj.len(), 2);
        assert_eq!(obj["sessionId"], "sess-1");
        let reply = obj["reply"].as_object().expect("nested reply");
        assert_eq!(reply.len(), 5);
        assert_eq!(reply["responseId"], "resp-1");
        assert_eq!(reply["interactionId"], "int-1");
        assert_eq!(reply["turnId"], "turn-1");
        assert_eq!(reply["requestId"], "req-1");
        assert_eq!(
            reply["outcome"],
            json!({ "outcome": "selected", "optionId": "allow-once" })
        );
    }
}
