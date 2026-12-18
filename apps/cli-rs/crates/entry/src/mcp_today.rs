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
/// `getImage` replies carry the inline copy (§6: scaled to 1568 px, ≤ 1 MB) under this
/// key; it becomes an MCP image content block and leaves the JSON.
const INLINE_IMAGE_KEY: &str = "inlineImage";
/// Node refs may be https Today URLs, which run longer than `lody://` links.
const MAX_REF_CHARS: usize = 2048;
const READ_ACTIONS: [&str; 4] = ["read", "list", "search", "getImage"];
const EDIT_ACTIONS: [&str; 9] = [
    "add",
    "edit",
    "cell",
    "todo",
    "move",
    "rm",
    "uploadImage",
    "removeImage",
    "editImage",
];

pub(crate) fn today_tool_definition() -> Value {
    json!({
        "name": TODAY_TOOL_NAME,
        "title": "Read Lody Today notes",
        "description": "Read-only access to workspace Today outline notes across members: read (one page, bounded by depth/limit; nodes carry kind, lang, table, image and webUrl), list (registered dates), search (optional query and/or todo filter), and getImage (a node's original image as a file, plus an inline image block when a copy scaled to 1568 px is at most 1 MB). An image appears in read output and in tasks made from Today as the line ![alt](link); getImage with target set to that link returns it. A node moved to another day is followed: a single-node reply (and read with under) adds moved: true and the current link; a reply for several refs adds movedRefs: [{ref, link}] for the refs that moved.",
        "annotations": { "readOnlyHint": true },
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": READ_ACTIONS,
                    "description": "read{date, member, under, depth, limit, timeZone} | list | search{query, todo, date, last, from, to, member, allMembers, limit, timeZone} | getImage{target, out, date, member, timeZone}"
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
        "description": "Mutate workspace Today outline notes: add (single node, --outline subtree, a code node, or Markdown), edit (text and form; preserves newlines and protects existing mentions; a GFM table replaces a table node), cell (one table cell; row 0 is the header), todo (toggle/open/done/clear), move (same-page only), rm (requires recursive:true for non-empty subtrees), uploadImage/removeImage (one image per node), and editImage (an image's alt text and display width; displayWidth null resets to auto). A node moved to another day is followed: a single-node reply (and read with under) adds moved: true and the current link; a reply for several refs adds movedRefs: [{ref, link}] for the refs that moved.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": EDIT_ACTIONS,
                    "description": "add{text, markdown, kind, lang, date, member, under, top, before, after, todo, outline, timeZone} | edit{ref, text, markdown, kind, lang, date, member, expectText, allowDropMentions, timeZone} | cell{target, row, col, text, date, member, timeZone} | todo | move | rm | uploadImage{target, path | url, alt, displayWidth} | removeImage{target} | editImage{target, alt, displayWidth}"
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
        if len == 0 || len > MAX_REF_CHARS {
            return Err(format!("Each ref must be 1-{MAX_REF_CHARS} characters"));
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
            if let Some(v) = optional_trimmed_str(sub, "under", MAX_REF_CHARS)? {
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
        "getImage" => validate_image_args(action, sub, &mut out)?,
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
                    "text", "markdown", "kind", "lang", "date", "member", "under", "top", "before",
                    "after", "todo", "outline", "timeZone",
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
            if let Some(v) = optional_bool(sub, "markdown")? {
                out.insert("markdown".into(), v.into());
            }
            copy_block_args(sub, &mut out)?;
            let modes = [
                sub.get("outline") == Some(&Value::Bool(true)),
                out.get("markdown") == Some(&Value::Bool(true)),
                out.get("kind").and_then(Value::as_str) == Some("code"),
            ];
            if modes.iter().filter(|mode| **mode).count() > 1 {
                return Err("Specify at most one of outline, markdown, or kind code.".to_string());
            }
            let top = optional_bool(sub, "top")?;
            let before = optional_trimmed_str(sub, "before", MAX_REF_CHARS)?;
            let after = optional_trimmed_str(sub, "after", MAX_REF_CHARS)?;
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
            if let Some(v) = optional_trimmed_str(sub, "under", MAX_REF_CHARS)? {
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
                    "markdown",
                    "kind",
                    "lang",
                    "date",
                    "member",
                    "expectText",
                    "allowDropMentions",
                    "timeZone",
                ],
            )?;
            let target_ref = required_trimmed_str(sub, "ref", MAX_REF_CHARS)?;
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
            if let Some(v) = optional_bool(sub, "markdown")? {
                out.insert("markdown".into(), v.into());
            }
            copy_block_args(sub, &mut out)?;
            if out.get("markdown") == Some(&Value::Bool(true)) && out.contains_key("kind") {
                return Err("Specify either markdown or kind, not both.".to_string());
            }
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
            let under = optional_trimmed_str(sub, "under", MAX_REF_CHARS)?;
            let before = optional_trimmed_str(sub, "before", MAX_REF_CHARS)?;
            let after = optional_trimmed_str(sub, "after", MAX_REF_CHARS)?;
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
        "uploadImage" | "removeImage" | "editImage" => validate_image_args(action, sub, &mut out)?,
        "cell" => {
            reject_unknown_keys(
                sub,
                &["target", "row", "col", "text", "date", "member", "timeZone"],
            )?;
            out.insert(
                "target".into(),
                required_trimmed_str(sub, "target", MAX_REF_CHARS)?.into(),
            );
            for key in ["row", "col"] {
                let index = optional_int_range(sub, key, 0, 10_000)?
                    .ok_or_else(|| format!("{key} is required"))?;
                out.insert(key.into(), index.into());
            }
            let Some(text) = sub.get("text").and_then(Value::as_str) else {
                return Err("text is required and must be a string".to_string());
            };
            if utf16_len(text) > MAX_NODE_TEXT_CHARS {
                return Err(format!(
                    "text must be at most {MAX_NODE_TEXT_CHARS} characters"
                ));
            }
            out.insert("text".into(), text.into());
            for key in ["date", "member", "timeZone"] {
                if let Some(v) = optional_trimmed_str(sub, key, 256)? {
                    out.insert(key.into(), v.into());
                }
            }
        }
        other => return Err(format!("Unknown action '{other}'")),
    }
    Ok(Value::Object(out))
}

/// `uploadImage` / `removeImage` / `editImage` (lody_today_edit) and `getImage` (lody_today).
fn validate_image_args(
    action: &str,
    sub: &Map<String, Value>,
    out: &mut Map<String, Value>,
) -> Result<(), String> {
    let mut allowed = vec!["target", "date", "member", "timeZone"];
    match action {
        "uploadImage" => allowed.extend(["path", "url", "alt", "displayWidth"]),
        "editImage" => allowed.extend(["alt", "displayWidth"]),
        "getImage" => allowed.push("out"),
        _ => {}
    }
    reject_unknown_keys(sub, &allowed)?;
    out.insert(
        "target".into(),
        required_trimmed_str(sub, "target", MAX_REF_CHARS)?.into(),
    );
    if action == "uploadImage" {
        let path = optional_trimmed_str(sub, "path", 4096)?;
        let url = optional_trimmed_str(sub, "url", 8192)?;
        match (path, url) {
            (Some(path), None) => {
                out.insert("path".into(), path.into());
            }
            (None, Some(url)) => {
                out.insert("url".into(), url.into());
            }
            _ => return Err("Pass exactly one of path or url.".to_string()),
        }
    }
    if action == "uploadImage" || action == "editImage" {
        if let Some(alt) = sub.get("alt") {
            let Some(alt) = alt.as_str().filter(|alt| utf16_len(alt.trim()) <= 512) else {
                return Err("alt must be a string of at most 512 characters".to_string());
            };
            out.insert("alt".into(), alt.trim().into());
        }
        match sub.get("displayWidth") {
            // editImage: null puts the image back to its natural (auto) width.
            Some(Value::Null) if action == "editImage" => {
                out.insert("displayWidth".into(), Value::Null);
            }
            Some(width) => {
                let Some(width) = width.as_f64().filter(|w| *w > 0.0 && *w <= 10_000.0) else {
                    return Err("displayWidth must be a number in (0, 10000]".to_string());
                };
                out.insert("displayWidth".into(), width.into());
            }
            None => {}
        }
        if action == "editImage" && !out.contains_key("alt") && !out.contains_key("displayWidth") {
            return Err("editImage needs alt and/or displayWidth".to_string());
        }
    }
    if let Some(v) = optional_trimmed_str(sub, "out", 4096)? {
        out.insert("out".into(), v.into());
    }
    for key in ["date", "member", "timeZone"] {
        if let Some(v) = optional_trimmed_str(sub, key, 256)? {
            out.insert(key.into(), v.into());
        }
    }
    Ok(())
}

/// `kind` (`text` | `code`; tables are written as Markdown) and `lang` (code fence word).
fn copy_block_args(sub: &Map<String, Value>, out: &mut Map<String, Value>) -> Result<(), String> {
    if let Some(kind) = sub.get("kind") {
        match kind.as_str() {
            Some("text" | "code") => {
                out.insert("kind".into(), kind.clone());
            }
            Some("table") => {
                return Err(
                    "kind 'table' is not set directly: add a GFM table with markdown: true, or edit a table node with a GFM table"
                        .to_string(),
                );
            }
            _ => return Err("kind must be 'text' or 'code'".to_string()),
        }
    }
    if let Some(lang) = sub.get("lang") {
        let Some(lang) = lang.as_str().filter(|lang| utf16_len(lang.trim()) <= 32) else {
            return Err("lang must be a string of at most 32 characters".to_string());
        };
        if out.get("kind").and_then(Value::as_str) == Some("text") {
            return Err("lang applies to code blocks only".to_string());
        }
        out.insert("lang".into(), lang.into());
    }
    Ok(())
}

/// `getImage`: the inline copy (if any) leaves the JSON and becomes MCP image content.
fn take_image_content(payload: &mut Value) -> Option<Value> {
    let inline = payload.as_object_mut()?.remove(INLINE_IMAGE_KEY)?;
    Some(json!({
        "type": "image",
        "data": inline.get("data")?.as_str()?,
        "mimeType": inline.get("mimeType")?.as_str()?,
    }))
}

/// `path` (uploadImage) and `out` (getImage) resolve against the calling Session's
/// working directory, like `lody_upload`.
fn resolve_workdir_paths(mut args: Value, workdir: &str) -> Result<Value, String> {
    let Some(map) = args.as_object_mut() else {
        return Ok(args);
    };
    for key in ["path", "out"] {
        let Some(raw) = map.get(key).and_then(Value::as_str) else {
            continue;
        };
        if raw.contains('\0') {
            return Err(format!("{key} contains a NUL byte"));
        }
        let path = std::path::Path::new(raw);
        if path.is_absolute() {
            continue;
        }
        if workdir.trim().is_empty() {
            return Err(format!(
                "Cannot resolve relative {key} '{raw}' without a session working directory"
            ));
        }
        let joined = std::path::Path::new(workdir.trim()).join(path);
        map.insert(key.into(), joined.to_string_lossy().into_owned().into());
    }
    Ok(args)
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
    let (action, sub) = match parse_action_envelope(args, &READ_ACTIONS) {
        Ok(parsed) => parsed,
        Err(msg) => return invalid_input(msg),
    };
    let validated = match validate_today_read_args(action, sub)
        .and_then(|v| resolve_workdir_paths(v, &ctx.workdir))
    {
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
        Ok(mut payload) => {
            let image = take_image_content(&mut payload);
            let mut result = mcp_tool_result(&wrap_ok_payload(payload), false);
            if let (Some(image), Some(content)) = (
                image,
                result.get_mut("content").and_then(Value::as_array_mut),
            ) {
                content.push(image);
            }
            result
        }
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
    let (action, sub) = match parse_action_envelope(args, &EDIT_ACTIONS) {
        Ok(parsed) => parsed,
        Err(msg) => return invalid_input(msg),
    };
    let validated = match validate_today_edit_args(action, sub)
        .and_then(|v| resolve_workdir_paths(v, &ctx.workdir))
    {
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
