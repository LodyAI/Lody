//! Pure sanitization and projection for live pending interactions (approvals
//! and AskUserQuestion prompts) across local and plaintext cloud Roost sessions.

pub use lody_app_protocol::commands::{
    InteractionAnswer, InteractionHoldOutcome, InteractionHoldResult, InteractionRespondOutcome,
    InteractionRespondParams, InteractionRespondResult,
};
use lody_app_protocol::next::Error as NextError;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

/// Parsed canonical interaction action (`interaction/respond` or `interaction/hold`).
#[derive(Debug)]
pub enum InteractionAction {
    Respond {
        cancelled: bool,
        selected_option_id: Option<String>,
        notes: Option<String>,
        meta: Option<Value>,
    },
    Hold,
}

/// Typed result for a canonical interaction command.
#[derive(Debug)]
pub enum InteractionActionResult {
    Respond(InteractionRespondResult),
    Hold(InteractionHoldResult),
}

pub fn prepare_respond_action(
    params: &mut InteractionRespondParams,
    is_cloud: bool,
) -> Result<InteractionAction, NextError> {
    params.validate()?;
    let (cancelled, selected_option_id) =
        match std::mem::replace(&mut params.answer, InteractionAnswer::Cancel {}) {
            InteractionAnswer::Select { mut option_ids } => {
                if option_ids.len() != 1 {
                    return Err(NextError::Unsupported);
                }
                (false, option_ids.pop())
            }
            InteractionAnswer::Cancel {} | InteractionAnswer::Decline {} => (true, None),
        };
    let meta = if is_cloud {
        if cancelled && params.meta.is_some() {
            return Err(NextError::InvalidRequest);
        }
        validate_interaction_meta(params.meta.take()).map_err(|_| NextError::InvalidRequest)?
    } else {
        params.meta.take()
    };
    Ok(InteractionAction::Respond {
        cancelled,
        selected_option_id,
        notes: params.notes.take(),
        meta,
    })
}

pub fn map_local_respond_result(request_id: String, accepted: bool) -> InteractionActionResult {
    InteractionActionResult::Respond(InteractionRespondResult {
        request_id,
        outcome: if accepted {
            InteractionRespondOutcome::Accepted
        } else {
            InteractionRespondOutcome::Stale
        },
    })
}

pub fn map_local_hold_result(request_id: String, held: bool) -> InteractionActionResult {
    InteractionActionResult::Hold(InteractionHoldResult {
        request_id,
        outcome: if held {
            InteractionHoldOutcome::Held
        } else {
            InteractionHoldOutcome::Stale
        },
    })
}

pub const MAX_INTERACTION_NOTES_BYTES: usize = 4096;

/// Validates a local `interaction/respond` or `interaction/hold` action against
/// the bound local target and returns `(request_id, target_tuple, optional_decision)`.
#[allow(clippy::type_complexity)]
pub fn prepare_local_interaction_action(
    request_id: String,
    tool_call_id: String,
    user_turn_id: String,
    assistant_id: String,
    generation: u64,
    action: InteractionAction,
) -> Result<
    (
        String,
        (String, String, u64, String, String),
        Option<lody_ports::PermissionDecision>,
    ),
    NextError,
> {
    if !valid_interaction_id(&request_id)
        || !valid_interaction_id(&tool_call_id)
        || !valid_interaction_id(&user_turn_id)
        || !valid_interaction_id(&assistant_id)
    {
        return Err(NextError::InvalidRequest);
    }
    let decision = match action {
        InteractionAction::Respond {
            cancelled,
            selected_option_id,
            notes,
            meta,
        } => {
            if cancelled {
                if selected_option_id.is_some() || meta.is_some() {
                    return Err(NextError::InvalidRequest);
                }
            } else if !selected_option_id
                .as_deref()
                .is_some_and(valid_interaction_id)
            {
                return Err(NextError::InvalidRequest);
            }
            if let Some(ref text) = notes
                && (text.len() > MAX_INTERACTION_NOTES_BYTES || text.contains('\0'))
            {
                return Err(NextError::InvalidRequest);
            }
            let validated_meta =
                validate_interaction_meta(meta).map_err(|_| NextError::InvalidRequest)?;
            Some(lody_ports::PermissionDecision {
                request_id: request_id.clone(),
                selected_option_id,
                cancelled,
                notes,
                meta: validated_meta,
            })
        }
        InteractionAction::Hold => None,
    };
    let target = (
        user_turn_id,
        assistant_id,
        generation,
        tool_call_id,
        request_id.clone(),
    );
    Ok((request_id, target, decision))
}

pub const MAX_INTERACTION_ID_BYTES: usize = 256;
pub const MAX_INTERACTION_LIST_ITEMS: usize = 32;
pub const MAX_INTERACTION_OPTIONS: usize = 16;
pub const MAX_INTERACTION_META_BYTES: usize = 16 * 1024;
pub const MAX_INTERACTION_TOOL_CALL_BYTES: usize = 28 * 1024;
pub const MAX_PERM_TITLE_BYTES: usize = 256;
pub const MAX_PERM_DESCRIPTION_BYTES: usize = 2048;
const MAX_PERM_KIND_BYTES: usize = 32;
const FALLBACK_PERM_TITLE: &str = "Permission request";

pub fn valid_interaction_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_INTERACTION_ID_BYTES
        && !raw.contains('\0')
        && raw.trim() == raw
}

fn sanitize_perm_text(raw: Option<&str>, max_bytes: usize) -> Option<String> {
    let raw = raw?;
    let mut cleaned = String::with_capacity(raw.len().min(max_bytes));
    let mut last_was_space = false;
    for ch in raw.chars() {
        if ch == '\0' {
            continue;
        }
        let normalized = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if normalized == ' ' {
            if cleaned.is_empty() || last_was_space {
                continue;
            }
            last_was_space = true;
        } else {
            last_was_space = false;
        }
        if cleaned.len().saturating_add(normalized.len_utf8()) > max_bytes {
            break;
        }
        cleaned.push(normalized);
    }
    let trimmed = cleaned.trim_end();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub fn sanitize_perm_title(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_perm_text(raw, MAX_PERM_TITLE_BYTES)?;
    (!cleaned.eq_ignore_ascii_case(FALLBACK_PERM_TITLE)).then_some(cleaned)
}

pub fn sanitize_perm_kind(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_perm_text(raw, MAX_PERM_KIND_BYTES)?;
    let lower = cleaned.to_ascii_lowercase();
    match lower.as_str() {
        "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch"
        | "switch_mode" | "other" => Some(lower),
        _ => None,
    }
}

fn sanitize_perm_option_kind(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_perm_text(raw, MAX_PERM_KIND_BYTES)?;
    match cleaned.as_str() {
        "allow_once" | "allow_always" | "reject_once" | "reject_always" | "deny" => Some(cleaned),
        _ => None,
    }
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("authorization")
        || lower == "env"
        || lower == "e2eeintent"
}

fn scrub_sensitive_keys(value: &Value, depth: usize) -> Value {
    if depth >= 8 {
        return Value::Null;
    }
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if is_sensitive_key(k) {
                    continue;
                }
                out.insert(k.clone(), scrub_sensitive_keys(v, depth + 1));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(
            arr.iter()
                .take(64)
                .map(|v| scrub_sensitive_keys(v, depth + 1))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Returned when structured interaction reply `_meta` violates allowlist or size bounds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidInteractionMeta;

/// Validates structured AskUserQuestion response `_meta` namespaces (`lody`,
/// `claudeCode`, `codex`) with bounded UTF-8 size and no NUL bytes.
pub fn validate_interaction_meta(
    meta: Option<Value>,
) -> Result<Option<Value>, InvalidInteractionMeta> {
    let Some(val) = meta else {
        return Ok(None);
    };
    let Some(obj) = val.as_object() else {
        return Err(InvalidInteractionMeta);
    };
    if obj.is_empty()
        || !obj
            .keys()
            .all(|k| matches!(k.as_str(), "lody" | "claudeCode" | "codex"))
    {
        return Err(InvalidInteractionMeta);
    }
    let encoded = serde_json::to_vec(&val).map_err(|_| InvalidInteractionMeta)?;
    if encoded.len() > MAX_INTERACTION_META_BYTES || encoded.contains(&0) {
        return Err(InvalidInteractionMeta);
    }
    Ok(Some(val))
}

fn sanitize_permission_display_meta(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let mut perm = Map::new();
    if let Some(title) = sanitize_perm_text(
        obj.get("title").and_then(Value::as_str),
        MAX_PERM_TITLE_BYTES,
    ) {
        perm.insert("title".to_owned(), Value::String(title));
    }
    if let Some(description) = sanitize_perm_text(
        obj.get("description").and_then(Value::as_str),
        MAX_PERM_DESCRIPTION_BYTES,
    ) {
        perm.insert("description".to_owned(), Value::String(description));
    }
    if let Some(default_to_no) = obj.get("defaultToNo").and_then(Value::as_bool) {
        perm.insert("defaultToNo".to_owned(), Value::Bool(default_to_no));
    }
    (!perm.is_empty()).then_some(Value::Object(perm))
}

fn sanitize_permission_meta(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let mut allowed = Map::new();
    for key in ["lody", "claudeCode", "codex"] {
        if let Some(val) = obj.get(key) {
            allowed.insert(key.to_owned(), val.clone());
        }
    }
    let mut out = if !allowed.is_empty() {
        validate_interaction_meta(Some(Value::Object(allowed)))
            .ok()
            .flatten()
            .and_then(|v| match v {
                Value::Object(map) => Some(map),
                _ => None,
            })
            .unwrap_or_default()
    } else {
        Map::new()
    };
    if let Some(permission) = sanitize_permission_display_meta(obj.get("permission")) {
        out.insert("permission".to_owned(), permission);
    }
    if out.is_empty() {
        return None;
    }
    let val = Value::Object(out);
    let encoded = serde_json::to_vec(&val).ok()?;
    (encoded.len() <= MAX_INTERACTION_META_BYTES && !encoded.contains(&0)).then_some(val)
}

pub fn sanitize_interaction_options(raw: Option<&Value>) -> (Vec<Value>, bool) {
    let Some(raw_opts) = raw.and_then(Value::as_array) else {
        return (Vec::new(), false);
    };
    if raw_opts.is_empty() || raw_opts.len() > MAX_INTERACTION_OPTIONS {
        return (Vec::new(), false);
    }
    let mut options = Vec::with_capacity(raw_opts.len());
    let mut seen_opts = BTreeSet::new();
    for opt in raw_opts {
        let Some(opt_obj) = opt.as_object() else {
            return (Vec::new(), false);
        };
        let Some(option_id) = opt_obj
            .get("optionId")
            .and_then(Value::as_str)
            .filter(|s| valid_interaction_id(s))
        else {
            return (Vec::new(), false);
        };
        if !seen_opts.insert(option_id) {
            return (Vec::new(), false);
        }
        let Some(name) = sanitize_perm_text(
            opt_obj.get("name").and_then(Value::as_str),
            MAX_PERM_TITLE_BYTES,
        ) else {
            return (Vec::new(), false);
        };
        let Some(kind) = sanitize_perm_option_kind(opt_obj.get("kind").and_then(Value::as_str))
        else {
            return (Vec::new(), false);
        };
        let mut out_opt = Map::new();
        out_opt.insert("optionId".to_owned(), Value::String(option_id.to_owned()));
        out_opt.insert("name".to_owned(), Value::String(name));
        out_opt.insert("kind".to_owned(), Value::String(kind));
        if let Some(description) = sanitize_perm_text(
            opt_obj.get("description").and_then(Value::as_str),
            MAX_PERM_DESCRIPTION_BYTES,
        ) {
            out_opt.insert("description".to_owned(), Value::String(description));
        }
        if let Some(opt_perm_meta) =
            sanitize_permission_display_meta(opt_obj.get("_meta").and_then(|m| m.get("permission")))
        {
            out_opt.insert("_meta".to_owned(), json!({ "permission": opt_perm_meta }));
        }
        options.push(Value::Object(out_opt));
    }
    (options, true)
}

pub fn sanitize_interaction_tool_call(
    raw: &Value,
    request_id: &str,
    options: &[Value],
    fallback_title: Option<&str>,
    fallback_kind: Option<&str>,
) -> Option<Value> {
    let obj = raw.as_object()?;
    let mut out = Map::new();
    out.insert("type".to_owned(), json!("tool_call"));
    let tool_call_id = obj
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| valid_interaction_id(s))
        .unwrap_or(request_id);
    out.insert("toolCallId".to_owned(), json!(tool_call_id));
    if let Some(title) = sanitize_perm_title(obj.get("title").and_then(Value::as_str))
        .or_else(|| fallback_title.map(ToOwned::to_owned))
    {
        out.insert("title".to_owned(), Value::String(title));
    }
    if let Some(kind) = sanitize_perm_kind(obj.get("kind").and_then(Value::as_str))
        .or_else(|| fallback_kind.map(ToOwned::to_owned))
    {
        out.insert("kind".to_owned(), Value::String(kind));
    }
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "pending" | "in_progress" | "completed" | "failed"))
        .unwrap_or("pending");
    out.insert("status".to_owned(), json!(status));

    let mut perm = Map::new();
    perm.insert("requestId".to_owned(), json!(request_id));
    perm.insert("options".to_owned(), Value::Array(options.to_vec()));
    if let Some(meta) =
        sanitize_permission_meta(obj.get("permissionRequest").and_then(|p| p.get("_meta")))
    {
        perm.insert("_meta".to_owned(), meta);
    }
    out.insert("permissionRequest".to_owned(), Value::Object(perm));

    if let Some(locations) = obj.get("locations").filter(|v| v.is_array()) {
        out.insert("locations".to_owned(), scrub_sensitive_keys(locations, 0));
    }
    if let Some(content) = obj.get("content").filter(|v| v.is_array()) {
        out.insert("content".to_owned(), scrub_sensitive_keys(content, 0));
    }
    if let Some(raw_input) = obj.get("rawInput").filter(|v| !v.is_null()) {
        out.insert("rawInput".to_owned(), scrub_sensitive_keys(raw_input, 0));
    }

    let fits = |map: &Map<String, Value>| {
        serde_json::to_vec(map)
            .map(|bytes| bytes.len() <= MAX_INTERACTION_TOOL_CALL_BYTES && !bytes.contains(&0))
            .unwrap_or(false)
    };
    if !fits(&out) {
        out.remove("rawInput");
    }
    if !fits(&out) {
        out.remove("content");
    }
    if !fits(&out) {
        out.remove("locations");
    }
    fits(&out).then_some(Value::Object(out))
}

/// Sanitized cloud pending interaction extracted from `session/list-interactions_response`.
pub struct ProjectedCloudInteraction {
    pub interaction_id: String,
    pub turn_id: String,
    pub request_id: String,
    pub tool_call_id: String,
    pub safe_item: Value,
}

/// Projects raw `pending` entries from a remote machine into sanitized wire items.
pub fn project_cloud_pending_interactions(pending: Vec<Value>) -> Vec<ProjectedCloudInteraction> {
    let mut out = Vec::with_capacity(pending.len().min(MAX_INTERACTION_LIST_ITEMS));
    for raw in pending.into_iter().take(MAX_INTERACTION_LIST_ITEMS) {
        let Some(entry) = raw.as_object() else {
            continue;
        };
        let (Some(interaction_id), Some(turn_id), Some(created_at), Some(tool_call)) = (
            entry
                .get("interactionId")
                .and_then(Value::as_str)
                .filter(|s| valid_interaction_id(s)),
            entry
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| valid_interaction_id(s)),
            entry.get("createdAt").and_then(Value::as_u64),
            entry.get("toolCall"),
        ) else {
            continue;
        };
        let Some(tc_obj) = tool_call.as_object() else {
            continue;
        };
        let Some(perm_obj) = tc_obj.get("permissionRequest").and_then(Value::as_object) else {
            continue;
        };
        let Some(request_id) = perm_obj
            .get("requestId")
            .and_then(Value::as_str)
            .filter(|s| valid_interaction_id(s))
        else {
            continue;
        };
        let tool_call_id = tc_obj
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|s| valid_interaction_id(s))
            .unwrap_or(request_id);
        let (options, options_valid) = sanitize_interaction_options(perm_obj.get("options"));
        let title = sanitize_perm_title(tc_obj.get("title").and_then(Value::as_str));
        let kind = sanitize_perm_kind(tc_obj.get("kind").and_then(Value::as_str));
        let sanitized_tool_call = sanitize_interaction_tool_call(
            tool_call,
            request_id,
            &options,
            title.as_deref(),
            kind.as_deref(),
        );
        let has_ask_meta = sanitized_tool_call
            .as_ref()
            .and_then(|tc| tc.pointer("/permissionRequest/_meta"))
            .is_some();
        let context_complete = (title.is_some() || has_ask_meta) && options_valid;
        let mut safe_item = json!({
            "requestId": request_id,
            "turnId": turn_id,
            "requestedAtMs": created_at,
            "deadlineMs": Value::Null,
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
            if let Some(tc) = sanitized_tool_call {
                safe_obj.insert("toolCall".to_owned(), tc);
            }
        }
        out.push(ProjectedCloudInteraction {
            interaction_id: interaction_id.to_owned(),
            turn_id: turn_id.to_owned(),
            request_id: request_id.to_owned(),
            tool_call_id: tool_call_id.to_owned(),
            safe_item,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_deny_option_permission_meta_and_option_descriptions_while_scrubbing_unknowns() {
        let projected = project_cloud_pending_interactions(vec![json!({
            "interactionId": "int-1",
            "turnId": "turn-1",
            "createdAt": 1700000000000u64,
            "toolCall": {
                "toolCallId": "tc-1",
                "title": "Run deployment command",
                "kind": "execute",
                "status": "pending",
                "permissionRequest": {
                    "requestId": "req-1",
                    "_meta": {
                        "permission": {
                            "title": "Allow production deploy?",
                            "description": "Will run deploy.sh on prod cluster",
                            "defaultToNo": true,
                            "secretToken": "must-strip"
                        },
                        "untrustedNamespace": { "leak": true }
                    },
                    "options": [
                        {
                            "optionId": "allow_once",
                            "name": "Allow once",
                            "kind": "allow_once",
                            "description": "Runs only this command"
                        },
                        {
                            "optionId": "deny",
                            "name": "Deny",
                            "kind": "deny",
                            "_meta": {
                                "permission": {
                                    "description": "Cancel without running"
                                }
                            }
                        }
                    ]
                }
            }
        })]);

        assert_eq!(projected.len(), 1);
        let item = &projected[0].safe_item;
        assert_eq!(item["contextComplete"], json!(true));
        let opts = item["options"].as_array().expect("options array");
        assert_eq!(opts.len(), 2);
        assert_eq!(opts[0]["description"], json!("Runs only this command"));
        assert_eq!(opts[1]["kind"], json!("deny"));
        assert_eq!(
            opts[1]["_meta"]["permission"]["description"],
            json!("Cancel without running")
        );

        let perm_meta = &item["toolCall"]["permissionRequest"]["_meta"];
        assert_eq!(
            perm_meta["permission"]["title"],
            json!("Allow production deploy?")
        );
        assert_eq!(
            perm_meta["permission"]["description"],
            json!("Will run deploy.sh on prod cluster")
        );
        assert_eq!(perm_meta["permission"]["defaultToNo"], json!(true));
        assert!(perm_meta["permission"].get("secretToken").is_none());
        assert!(perm_meta.get("untrustedNamespace").is_none());

        // Inbound response meta validation must stay strict (only lody/claudeCode/codex).
        assert!(
            validate_interaction_meta(Some(json!({ "permission": { "title": "x" } }))).is_err()
        );
    }
}
