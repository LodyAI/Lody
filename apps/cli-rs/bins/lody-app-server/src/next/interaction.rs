//! Single-session live interaction handler (`nextInteraction`) for authorized local
//! plaintext Desktop Next conversations.
//!
//! Reuses `LoroSessionRunner`'s in-memory pending-permission state and atomic
//! generation/owner/tool-call claim (no full-history enumeration, no fabricated responses,
//! no blind retries). Note: no separate free-form `ask_user` question protocol exists in
//! the Rust backend; all live option-based approvals and choices flow through this path.

use super::{Host, parse, port, wire};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::PermissionDecision;
use lody_runtime::{
    MAX_PERM_TITLE_BYTES, sanitize_perm_kind, sanitize_perm_option_kind, sanitize_perm_text,
    sanitize_perm_title,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

const MAX_ID_BYTES: usize = 256;
const MAX_NOTES_BYTES: usize = 4096;
const MAX_LIST_ITEMS: usize = 32;
const MAX_OPTIONS: usize = 16;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    session_id: SessionId,
    #[serde(flatten)]
    op: Op,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Op {
    List {},
    Reply {
        request_id: String,
        tool_call_id: String,
        user_turn_id: String,
        assistant_id: String,
        generation: u64,
        cancelled: bool,
        #[serde(default)]
        selected_option_id: Option<String>,
        #[serde(default)]
        notes: Option<String>,
    },
}

#[derive(Debug)]
struct ReplyInput {
    request_id: String,
    tool_call_id: String,
    user_turn_id: String,
    assistant_id: String,
    generation: u64,
    cancelled: bool,
    selected_option_id: Option<String>,
    notes: Option<String>,
}

#[derive(Debug)]
struct ValidatedReply {
    user_turn_id: String,
    assistant_id: String,
    generation: u64,
    tool_call_id: String,
    decision: PermissionDecision,
}

fn valid_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= MAX_ID_BYTES && !raw.contains('\0') && raw.trim() == raw
}

/// Closed allowlist projection for `op: "list"` so raw tool inputs, outputs,
/// environment variables, arguments, or secrets can never cross the UI boundary.
fn sanitize_list_response(page: Value, expected_session_id: &str) -> Result<Value, Error> {
    let obj = page.as_object().ok_or(Error::Unconfirmed)?;
    let session_id = obj
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or(Error::Unconfirmed)?;
    if session_id != expected_session_id {
        return Err(Error::Stale);
    }
    let raw_items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or(Error::Unconfirmed)?;
    let mut items = Vec::with_capacity(raw_items.len().min(MAX_LIST_ITEMS));
    for raw in raw_items.iter().take(MAX_LIST_ITEMS) {
        let Some(item) = raw.as_object() else {
            continue;
        };
        let (Some(request_id), Some(tool_call_id), Some(user_turn_id), Some(assistant_id)) = (
            item.get("requestId")
                .and_then(Value::as_str)
                .filter(|s| valid_id(s)),
            item.get("toolCallId")
                .and_then(Value::as_str)
                .filter(|s| valid_id(s)),
            item.get("userTurnId")
                .and_then(Value::as_str)
                .filter(|s| valid_id(s)),
            item.get("assistantId")
                .and_then(Value::as_str)
                .filter(|s| valid_id(s)),
        ) else {
            continue;
        };
        let Some(generation) = item.get("generation").and_then(Value::as_u64) else {
            continue;
        };
        let Some(requested_at_ms) = item.get("requestedAtMs").and_then(Value::as_u64) else {
            continue;
        };
        let deadline_ms = match item.get("deadlineMs") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_u64() {
                Some(ts) => Some(ts),
                None => continue,
            },
        };
        let (options, options_valid) = match item.get("options").and_then(Value::as_array) {
            Some(raw_opts) if !raw_opts.is_empty() && raw_opts.len() <= MAX_OPTIONS => {
                let mut options = Vec::with_capacity(raw_opts.len());
                let mut seen_opts = std::collections::BTreeSet::new();
                let mut all_valid = true;
                for opt in raw_opts {
                    let Some(opt_obj) = opt.as_object() else {
                        all_valid = false;
                        break;
                    };
                    let Some(option_id) = opt_obj
                        .get("optionId")
                        .and_then(Value::as_str)
                        .filter(|s| valid_id(s))
                    else {
                        all_valid = false;
                        break;
                    };
                    if !seen_opts.insert(option_id) {
                        all_valid = false;
                        break;
                    }
                    let Some(name) = sanitize_perm_text(
                        opt_obj.get("name").and_then(Value::as_str),
                        MAX_PERM_TITLE_BYTES,
                    ) else {
                        all_valid = false;
                        break;
                    };
                    let Some(kind) =
                        sanitize_perm_option_kind(opt_obj.get("kind").and_then(Value::as_str))
                    else {
                        all_valid = false;
                        break;
                    };
                    options.push(json!({
                        "optionId": option_id,
                        "name": name,
                        "kind": kind,
                    }));
                }
                if all_valid {
                    (options, true)
                } else {
                    (Vec::new(), false)
                }
            }
            // Keep the pending entry visible with empty options so the user can
            // still safely cancel (`cancelled: true`) when options are malformed.
            _ => (Vec::new(), false),
        };
        let title = sanitize_perm_title(item.get("title").and_then(Value::as_str));
        let kind = sanitize_perm_kind(item.get("kind").and_then(Value::as_str));
        // Never trust an upstream `contextComplete: true` without a non-empty title
        // and strictly valid ACP options.
        let context_complete = title.is_some() && options_valid;
        let mut safe_item = json!({
            "requestId": request_id,
            "toolCallId": tool_call_id,
            "userTurnId": user_turn_id,
            "assistantId": assistant_id,
            "generation": generation,
            "requestedAtMs": requested_at_ms,
            "deadlineMs": deadline_ms,
            "contextComplete": context_complete,
            "options": options,
        });
        if let Some(safe_obj) = safe_item.as_object_mut() {
            if let Some(t) = title {
                safe_obj.insert("title".to_owned(), Value::String(t));
            }
            if let Some(k) = kind {
                safe_obj.insert("kind".to_owned(), Value::String(k));
            }
        }
        items.push(safe_item);
    }
    Ok(json!({
        "sessionId": session_id,
        "items": items,
    }))
}

fn validate_reply(input: ReplyInput) -> Result<ValidatedReply, Error> {
    if !valid_id(&input.request_id)
        || !valid_id(&input.tool_call_id)
        || !valid_id(&input.user_turn_id)
        || !valid_id(&input.assistant_id)
    {
        return Err(Error::InvalidRequest);
    }
    if input.cancelled {
        if input.selected_option_id.is_some() {
            return Err(Error::InvalidRequest);
        }
    } else if !input.selected_option_id.as_deref().is_some_and(valid_id) {
        return Err(Error::InvalidRequest);
    }
    if let Some(ref text) = input.notes
        && (text.len() > MAX_NOTES_BYTES || text.contains('\0'))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(ValidatedReply {
        user_turn_id: input.user_turn_id,
        assistant_id: input.assistant_id,
        generation: input.generation,
        tool_call_id: input.tool_call_id,
        decision: PermissionDecision {
            request_id: input.request_id,
            selected_option_id: input.selected_option_id,
            cancelled: input.cancelled,
            notes: input.notes,
            meta: None,
        },
    })
}

impl Host {
    /// Handles `{ op: "list" | "reply", sessionId, ... }` (already unwrapped from the
    /// `nextCall` envelope `data` field, matching `queue`/`manage`/`drafts`).
    pub(super) async fn interaction(&self, request: Value) -> Result<Value, Error> {
        let Request {
            session_id: sid,
            op,
        } = parse(request)?;
        if !valid_id(&sid.0) || lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();

        match op {
            Op::List {} => {
                let owner = self.owner.clone();
                let session = sid.clone();
                let rt = Arc::clone(&runtime);
                let page = tokio::task::spawn_blocking(move || {
                    rt.local_roost_pending_permissions(&caller, &owner.machine, &owner.ws, &session)
                })
                .await
                .map_err(|_| Error::Unconfirmed)?
                .map_err(port)?;
                self.verify().await?;
                self.session(&sid)?;
                if self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .is_none_or(|current| !Arc::ptr_eq(&runtime, &current))
                {
                    return Err(Error::Busy);
                }
                wire(sanitize_list_response(page, &sid.0)?)
            }
            Op::Reply {
                request_id,
                tool_call_id,
                user_turn_id,
                assistant_id,
                generation,
                cancelled,
                selected_option_id,
                notes,
            } => {
                let validated = validate_reply(ReplyInput {
                    request_id,
                    tool_call_id,
                    user_turn_id,
                    assistant_id,
                    generation,
                    cancelled,
                    selected_option_id,
                    notes,
                })?;
                let req_id_echo = validated.decision.request_id.clone();
                self.verify().await?;
                self.session(&sid)?;
                if self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .is_none_or(|current| !Arc::ptr_eq(&runtime, &current))
                {
                    return Err(Error::Busy);
                }
                let accepted = runtime
                    .local_roost_reply_permission(
                        &caller,
                        &self.owner.machine,
                        &self.owner.ws,
                        &sid,
                        validated.user_turn_id,
                        validated.assistant_id,
                        validated.generation,
                        validated.tool_call_id,
                        validated.decision,
                    )
                    .await
                    .map_err(port)?;
                self.verify().await?;
                self.session(&sid)?;
                if !accepted {
                    return Err(Error::Stale);
                }
                wire(json!({
                    "sessionId": sid.0,
                    "requestId": req_id_echo,
                    "accepted": true,
                }))
            }
        }
    }
}

#[cfg(test)]
#[path = "interaction_tests.rs"]
mod tests;
