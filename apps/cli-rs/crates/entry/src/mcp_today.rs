use super::{McpDispatcher, McpRequestContext, mcp_error_code, mcp_tool_result};
use lody_app::{PortError, PortErrorKind, VerifiedPrincipal};
use serde_json::{Map, Value, json};
use std::sync::Arc;

pub(crate) const TODAY_TOOL_NAME: &str = "lody_today";
pub(crate) const TODAY_EDIT_TOOL_NAME: &str = "lody_today_edit";

const MAX_NODE_TEXT_CHARS: usize = 64_000;
const MAX_BATCH_REFS: usize = 100;
const MAX_READ_LIMIT: i64 = 500;
const MAX_SEARCH_LIMIT: i64 = 100;
const MAX_READ_DEPTH: i64 = 32;

pub(crate) fn today_tool_definition() -> Value {
    json!({
        "name": TODAY_TOOL_NAME,
        "title": "Read Lody Today notes",
        "description": "Read-only access to workspace Today outline notes across members: read (one page, bounded by depth/limit), list (registered dates), and search (optional query and/or todo filter).",
        "annotations": { "readOnlyHint": true },
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["read", "list", "search"],
                    "description": "read{date, member, under, depth, limit, timeZone} | list | search{query, todo, date, last, from, to, member, allMembers, limit, timeZone}"
                },
                "arguments": {
                    "type": "object",
                    "description": "Fields of the chosen action; lody_help({command, action}) lists them."
                }
            },
            "required": ["action"],
            "additionalProperties": false
        }
    })
}

pub(crate) fn today_edit_tool_definition() -> Value {
    json!({
        "name": TODAY_EDIT_TOOL_NAME,
        "title": "Edit Lody Today notes",
        "description": "Mutate workspace Today outline notes: add (single node or --outline subtree), edit (preserves newlines and protects existing mentions), todo (toggle/open/done/clear), move (same-page only), and rm (requires recursive:true for non-empty subtrees).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["add", "edit", "todo", "move", "rm"],
                    "description": "add{text, date, member, under, top, before, after, todo, outline, timeZone} | edit{ref, text, date, member, expectText, allowDropMentions, timeZone} | todo | move | rm"
                },
                "arguments": {
                    "type": "object",
                    "description": "Fields of the chosen action; lody_help({command, action}) lists them."
                }
            },
            "required": ["action"],
            "additionalProperties": false
        }
    })
}

fn invalid_input(message: impl Into<String>) -> Value {
    mcp_tool_result(
        &json!({
            "ok": false,
            "code": "INVALID_INPUT",
            "error": message.into(),
        }),
        true,
    )
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn reject_unknown_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("Unrecognized key(s) in object: '{key}'"));
        }
    }
    Ok(())
}

fn optional_trimmed_str(
    obj: &Map<String, Value>,
    key: &str,
    max_len: usize,
) -> Result<Option<String>, String> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    let Some(raw) = val.as_str() else {
        return Err(format!("{key} must be a string"));
    };
    let trimmed = raw.trim();
    let len = utf16_len(trimmed);
    if len == 0 {
        return Err(format!("{key} must not be empty"));
    }
    if len > max_len {
        return Err(format!("{key} must be at most {max_len} characters"));
    }
    Ok(Some(trimmed.to_string()))
}

fn required_trimmed_str(
    obj: &Map<String, Value>,
    key: &str,
    max_len: usize,
) -> Result<String, String> {
    optional_trimmed_str(obj, key, max_len)?.ok_or_else(|| format!("{key} is required"))
}

fn optional_bool(obj: &Map<String, Value>, key: &str) -> Result<Option<bool>, String> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    val.as_bool()
        .map(Some)
        .ok_or_else(|| format!("{key} must be a boolean"))
}

fn optional_int_range(
    obj: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<Option<i64>, String> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    let Some(n) = val.as_i64() else {
        return Err(format!("{key} must be an integer between {min} and {max}"));
    };
    if n < min || n > max {
        return Err(format!("{key} must be between {min} and {max}"));
    }
    Ok(Some(n))
}

fn required_refs(obj: &Map<String, Value>) -> Result<Vec<String>, String> {
    let Some(val) = obj.get("refs") else {
        return Err("refs is required".to_string());
    };
    let Some(arr) = val.as_array() else {
        return Err("refs must be an array of strings".to_string());
    };
    if arr.is_empty() || arr.len() > MAX_BATCH_REFS {
        return Err(format!("refs must contain 1-{MAX_BATCH_REFS} entries"));
    }
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(raw) = entry.as_str() else {
            return Err("Each ref must be a non-empty string".to_string());
        };
        let trimmed = raw.trim();
        let len = utf16_len(trimmed);
        if len == 0 || len > 512 {
            return Err("Each ref must be 1-512 characters".to_string());
        }
        out.push(trimmed.to_string());
    }
    Ok(out)
}

fn parse_action_envelope<'a>(
    args: &'a Value,
    allowed_actions: &[&'static str],
) -> Result<(&'static str, &'a Map<String, Value>), String> {
    let Some(obj) = args.as_object() else {
        return Err("Invalid arguments: expected JSON object".to_string());
    };
    reject_unknown_keys(obj, &["action", "arguments"])?;
    let Some(raw_action) = obj.get("action").and_then(Value::as_str) else {
        return Err("action is required".to_string());
    };
    let Some(&action) = allowed_actions.iter().find(|&&a| a == raw_action) else {
        return Err(format!(
            "Unknown action '{raw_action}'. Expected one of: {}",
            allowed_actions.join(", ")
        ));
    };
    static EMPTY: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(Map::new);
    let sub = match obj.get("arguments") {
        None => &*EMPTY,
        Some(Value::Object(map)) => map,
        Some(_) => return Err("arguments must be a JSON object".to_string()),
    };
    Ok((action, sub))
}

fn validate_today_read_args(action: &str, sub: &Map<String, Value>) -> Result<Value, String> {
    let mut out = Map::new();
    match action {
        "read" => {
            reject_unknown_keys(
                sub,
                &["date", "member", "under", "depth", "limit", "timeZone"],
            )?;
            if let Some(v) = optional_trimmed_str(sub, "date", 32)? {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "under", 512)? {
                out.insert("under".into(), v.into());
            }
            if let Some(v) = optional_int_range(sub, "depth", 1, MAX_READ_DEPTH)? {
                out.insert("depth".into(), v.into());
            }
            if let Some(v) = optional_int_range(sub, "limit", 1, MAX_READ_LIMIT)? {
                out.insert("limit".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        "list" => {
            reject_unknown_keys(
                sub,
                &[
                    "member",
                    "allMembers",
                    "last",
                    "from",
                    "to",
                    "nonEmpty",
                    "timeZone",
                ],
            )?;
            let last = optional_trimmed_str(sub, "last", 16)?;
            let from = optional_trimmed_str(sub, "from", 32)?;
            let to = optional_trimmed_str(sub, "to", 32)?;
            if last.is_some() && (from.is_some() || to.is_some()) {
                return Err("Pass either last or from/to, not both.".to_string());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_bool(sub, "allMembers")? {
                out.insert("allMembers".into(), v.into());
            }
            if let Some(v) = last {
                out.insert("last".into(), v.into());
            }
            if let Some(v) = from {
                out.insert("from".into(), v.into());
            }
            if let Some(v) = to {
                out.insert("to".into(), v.into());
            }
            if let Some(v) = optional_bool(sub, "nonEmpty")? {
                out.insert("nonEmpty".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        "search" => {
            reject_unknown_keys(
                sub,
                &[
                    "query",
                    "todo",
                    "date",
                    "last",
                    "from",
                    "to",
                    "member",
                    "allMembers",
                    "limit",
                    "timeZone",
                ],
            )?;
            if let Some(val) = sub.get("query") {
                let Some(q) = val.as_str() else {
                    return Err("query must be a string".to_string());
                };
                if utf16_len(q) > 512 {
                    return Err("query must be at most 512 characters".to_string());
                }
                out.insert("query".into(), q.into());
            }
            if let Some(val) = sub.get("todo") {
                match val.as_str() {
                    Some("open" | "done") => {
                        out.insert("todo".into(), val.clone());
                    }
                    _ => return Err("todo must be 'open' or 'done'".to_string()),
                }
            }
            let date = optional_trimmed_str(sub, "date", 32)?;
            let last = optional_trimmed_str(sub, "last", 16)?;
            let from = optional_trimmed_str(sub, "from", 32)?;
            let to = optional_trimmed_str(sub, "to", 32)?;
            if date.is_some() && (last.is_some() || from.is_some() || to.is_some()) {
                return Err("Pass either date or last/from/to, not both.".to_string());
            }
            if last.is_some() && (from.is_some() || to.is_some()) {
                return Err("Pass either last or from/to, not both.".to_string());
            }
            if let Some(v) = date {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = last {
                out.insert("last".into(), v.into());
            }
            if let Some(v) = from {
                out.insert("from".into(), v.into());
            }
            if let Some(v) = to {
                out.insert("to".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_bool(sub, "allMembers")? {
                out.insert("allMembers".into(), v.into());
            }
            if let Some(v) = optional_int_range(sub, "limit", 1, MAX_SEARCH_LIMIT)? {
                out.insert("limit".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        other => return Err(format!("Unknown action '{other}'")),
    }
    Ok(Value::Object(out))
}

fn validate_today_edit_args(action: &str, sub: &Map<String, Value>) -> Result<Value, String> {
    let mut out = Map::new();
    match action {
        "add" => {
            reject_unknown_keys(
                sub,
                &[
                    "text", "date", "member", "under", "top", "before", "after", "todo", "outline",
                    "timeZone",
                ],
            )?;
            let Some(text) = sub.get("text").and_then(Value::as_str) else {
                return Err("text is required and must be a string".to_string());
            };
            let text_len = utf16_len(text);
            if text_len == 0 || text_len > MAX_NODE_TEXT_CHARS {
                return Err(format!("text must be 1-{MAX_NODE_TEXT_CHARS} characters"));
            }
            out.insert("text".into(), text.into());
            let top = optional_bool(sub, "top")?;
            let before = optional_trimmed_str(sub, "before", 512)?;
            let after = optional_trimmed_str(sub, "after", 512)?;
            let pos_count = usize::from(top == Some(true))
                + usize::from(before.is_some())
                + usize::from(after.is_some());
            if pos_count > 1 {
                return Err("Specify at most one of top, before, or after.".to_string());
            }
            if let Some(v) = optional_trimmed_str(sub, "date", 32)? {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "under", 512)? {
                out.insert("under".into(), v.into());
            }
            if let Some(v) = top {
                out.insert("top".into(), v.into());
            }
            if let Some(v) = before {
                out.insert("before".into(), v.into());
            }
            if let Some(v) = after {
                out.insert("after".into(), v.into());
            }
            if let Some(v) = optional_bool(sub, "todo")? {
                out.insert("todo".into(), v.into());
            }
            if let Some(v) = optional_bool(sub, "outline")? {
                out.insert("outline".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        "edit" => {
            reject_unknown_keys(
                sub,
                &[
                    "ref",
                    "text",
                    "date",
                    "member",
                    "expectText",
                    "allowDropMentions",
                    "timeZone",
                ],
            )?;
            let target_ref = required_trimmed_str(sub, "ref", 512)?;
            out.insert("ref".into(), target_ref.into());
            let Some(text) = sub.get("text").and_then(Value::as_str) else {
                return Err("text is required and must be a string".to_string());
            };
            if utf16_len(text) > MAX_NODE_TEXT_CHARS {
                return Err(format!(
                    "text must be at most {MAX_NODE_TEXT_CHARS} characters"
                ));
            }
            out.insert("text".into(), text.into());
            if let Some(v) = optional_trimmed_str(sub, "date", 32)? {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(val) = sub.get("expectText") {
                let Some(s) = val.as_str() else {
                    return Err("expectText must be a string".to_string());
                };
                if utf16_len(s) > MAX_NODE_TEXT_CHARS {
                    return Err(format!(
                        "expectText must be at most {MAX_NODE_TEXT_CHARS} characters"
                    ));
                }
                out.insert("expectText".into(), s.into());
            }
            if let Some(v) = optional_bool(sub, "allowDropMentions")? {
                out.insert("allowDropMentions".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        "todo" => {
            reject_unknown_keys(sub, &["refs", "mode", "date", "member", "timeZone"])?;
            let refs = required_refs(sub)?;
            out.insert("refs".into(), refs.into());
            let mode = match sub.get("mode") {
                None => "toggle",
                Some(v) => match v.as_str() {
                    Some("toggle") => "toggle",
                    Some("open") => "open",
                    Some("done") => "done",
                    Some("clear") => "clear",
                    _ => return Err("mode must be one of: toggle, open, done, clear".to_string()),
                },
            };
            out.insert("mode".into(), mode.into());
            if let Some(v) = optional_trimmed_str(sub, "date", 32)? {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        "move" => {
            reject_unknown_keys(
                sub,
                &[
                    "refs", "under", "before", "after", "date", "member", "timeZone",
                ],
            )?;
            let refs = required_refs(sub)?;
            let under = optional_trimmed_str(sub, "under", 512)?;
            let before = optional_trimmed_str(sub, "before", 512)?;
            let after = optional_trimmed_str(sub, "after", 512)?;
            if under.is_none() && before.is_none() && after.is_none() {
                return Err("Specify at least one of under, before, or after.".to_string());
            }
            if before.is_some() && after.is_some() {
                return Err("Specify at most one of before or after.".to_string());
            }
            out.insert("refs".into(), refs.into());
            if let Some(v) = under {
                out.insert("under".into(), v.into());
            }
            if let Some(v) = before {
                out.insert("before".into(), v.into());
            }
            if let Some(v) = after {
                out.insert("after".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "date", 32)? {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        "rm" => {
            reject_unknown_keys(sub, &["refs", "recursive", "date", "member", "timeZone"])?;
            let refs = required_refs(sub)?;
            out.insert("refs".into(), refs.into());
            if let Some(v) = optional_bool(sub, "recursive")? {
                out.insert("recursive".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "date", 32)? {
                out.insert("date".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "member", 256)? {
                out.insert("member".into(), v.into());
            }
            if let Some(v) = optional_trimmed_str(sub, "timeZone", 128)? {
                out.insert("timeZone".into(), v.into());
            }
        }
        other => return Err(format!("Unknown action '{other}'")),
    }
    Ok(Value::Object(out))
}

fn wrap_ok_payload(value: Value) -> Value {
    match value {
        Value::Object(mut map) => {
            map.entry("ok".to_string()).or_insert(Value::Bool(true));
            Value::Object(map)
        }
        other => json!({ "ok": true, "result": other }),
    }
}

pub(crate) async fn handle_mcp_lody_today(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    args: &Value,
) -> Value {
    let (action, sub) = match parse_action_envelope(args, &["read", "list", "search"]) {
        Ok(parsed) => parsed,
        Err(msg) => return invalid_input(msg),
    };
    let validated = match validate_today_read_args(action, sub) {
        Ok(v) => v,
        Err(msg) => return invalid_input(msg),
    };
    let service = Arc::clone(&st.service);
    let caller = principal.clone();
    let workspace_id = ctx.workspace_id.clone();
    let action_owned = action.to_string();
    let res = tokio::task::spawn_blocking(move || {
        service.today_read(&caller, &workspace_id, &action_owned, validated)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    .and_then(|inner| inner);
    match res {
        Ok(payload) => mcp_tool_result(&wrap_ok_payload(payload), false),
        Err(err) => mcp_tool_result(
            &json!({
                "ok": false,
                "code": mcp_error_code(&err),
                "error": err.message,
            }),
            true,
        ),
    }
}

pub(crate) async fn handle_mcp_lody_today_edit(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    args: &Value,
) -> Value {
    let (action, sub) = match parse_action_envelope(args, &["add", "edit", "todo", "move", "rm"]) {
        Ok(parsed) => parsed,
        Err(msg) => return invalid_input(msg),
    };
    let validated = match validate_today_edit_args(action, sub) {
        Ok(v) => v,
        Err(msg) => return invalid_input(msg),
    };
    let service = Arc::clone(&st.service);
    let caller = principal.clone();
    let workspace_id = ctx.workspace_id.clone();
    let action_owned = action.to_string();
    let res = tokio::task::spawn_blocking(move || {
        service.today_edit(&caller, &workspace_id, &action_owned, validated)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    .and_then(|inner| inner);
    match res {
        Ok(payload) => mcp_tool_result(&wrap_ok_payload(payload), false),
        Err(err) => mcp_tool_result(
            &json!({
                "ok": false,
                "code": mcp_error_code(&err),
                "error": err.message,
            }),
            true,
        ),
    }
}
