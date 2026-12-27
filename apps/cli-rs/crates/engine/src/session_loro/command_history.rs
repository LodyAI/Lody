//! Retention of ordinary, confirmed shell successes at the live history boundary.
//! External imports have their own stable projection and hashes.
use serde_json::{Map, Value};

const PREVIEW_BYTES: usize = 128;
const MARKER: &str = " … ";

/// Match the Node writer's 1 KiB command head and UTF-8 display preview.
fn preview(command: &str) -> String {
    let bounded;
    let command = if command.len() > 1024 {
        bounded = format!("{}…", &command[..command.floor_char_boundary(1021)]);
        &bounded
    } else {
        command
    };
    let mut body = command;
    while let Some(export) = body.strip_prefix("export ") {
        let Some((key, rest)) = export.split_once('=') else {
            break;
        };
        if key.is_empty()
            || key.starts_with(|c: char| c.is_ascii_digit())
            || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            break;
        }
        let Some(at) = rest.find([';', '&', '\n']) else {
            break;
        };
        let tail = &rest[at..];
        let Some(after) = tail
            .strip_prefix("&&")
            .or_else(|| tail.strip_prefix([';', '\n']))
        else {
            break;
        };
        body = after.trim_start();
    }
    let display = if body.is_empty() || body == command {
        command.to_owned()
    } else {
        format!("… {body}")
    };
    let mut line = String::new();
    let mut newline = false;
    for c in display.chars() {
        let next = matches!(c, '\r' | '\n');
        if !next || !newline {
            line.push(if next { ' ' } else { c });
        }
        newline = next;
    }
    if line.len() <= PREVIEW_BYTES {
        return line;
    }
    let head = line.floor_char_boundary(80);
    let tail = line.ceil_char_boundary(line.len() - (PREVIEW_BYTES - MARKER.len() - head));
    format!("{}{MARKER}{}", &line[..head], &line[tail..])
}

fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|v| v.keys().all(|k| keys.contains(&k.as_str())))
}

fn zero_exit(value: &Value) -> bool {
    let code = value.get("exit_code").or_else(|| value.get("exitCode"));
    code.and_then(Value::as_i64) == Some(0)
        && value["signal"].is_null()
        && value.get("exitCode").is_none_or(|v| v == 0)
}

/// V1 duplicates terminal data in metadata. Leave extensions and other content alone.
fn plain_terminal(content: &Value, meta: &Value) -> bool {
    let terminal = match content.as_array().map(Vec::as_slice) {
        None if content.is_null() => None,
        Some([]) => None,
        Some([block]) if block["type"] == "terminal" && only(block, &["type", "terminalId"]) => {
            let Some(id) = block["terminalId"].as_str().filter(|id| !id.is_empty()) else {
                return false;
            };
            Some(id)
        }
        _ => return false,
    };
    if meta.is_null() {
        return true;
    }
    let Some(obj) = meta.as_object() else {
        return false;
    };
    let mut id = terminal;
    for (key, value) in obj {
        if key.starts_with("terminal_") {
            // Never classify one terminal from another terminal's exit.
            let Some(next) = value["terminal_id"].as_str().filter(|id| !id.is_empty()) else {
                return false;
            };
            if id.replace(next).is_some_and(|old| old != next) {
                return false;
            }
        }
        let ordinary = match key.as_str() {
            "ai.lody/tool_name" | "toolName" => value == "exec_command",
            "lody" => only(value, &["toolName"]) && value["toolName"] == "exec_command",
            "terminal_info" => {
                only(value, &["terminal_id", "cwd"])
                    && (value["cwd"].is_null() || value["cwd"].is_string())
            }
            "terminal_output" | "terminal_output_delta" => {
                only(value, &["terminal_id", "data"]) && value["data"].is_string()
            }
            "terminal_exit" => {
                only(value, &["terminal_id", "exit_code", "signal"]) && zero_exit(value)
            }
            _ => false,
        };
        if !ordinary {
            return false;
        }
    }
    true
}

/// A compact success may be followed by a replay of just the start or exit.
/// Never remove an older diagnostic or a previously stored detailed success.
pub(super) enum Previous {
    Active,
    Preview(String),
    Keep,
}

impl Previous {
    pub(super) fn of(item: &Map<String, Value>) -> Self {
        match item.get("status").and_then(Value::as_str) {
            Some("failed") => Self::Keep,
            Some("completed") => {
                if !["rawInput", "rawOutput", "content", "_meta"]
                    .iter()
                    .any(|k| item.contains_key(*k))
                    && item.get("toolName").is_some_and(|v| v == "exec_command")
                    && item.get("kind").is_some_and(|v| v == "execute")
                    && let Some(title) = item.get("title").and_then(Value::as_str)
                {
                    Self::Preview(title.to_owned())
                } else {
                    Self::Keep
                }
            }
            _ => Self::Active,
        }
    }
}

pub(super) fn compact(item: &mut Map<String, Value>, previous: Previous) {
    let old_preview = match &previous {
        Previous::Keep => return,
        Previous::Preview(old) => Some(old.as_str()),
        Previous::Active => None,
    };
    if item.get("kind").is_none_or(|v| v != "execute")
        || item.get("toolName").is_none_or(|v| v != "exec_command")
        || item.contains_key("permissionRequest")
        || item.contains_key("activityKind")
        || item
            .get("locations")
            .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
    {
        return;
    }
    let get = |k: &str| item.get(k).unwrap_or(&Value::Null);
    if get("status") != "completed"
        && !(old_preview.is_some()
            && matches!(get("status").as_str(), Some("pending" | "in_progress")))
    {
        return;
    }
    let Some(title) = get("title").as_str().filter(|s| !s.is_empty()) else {
        return;
    };
    let Some(short) = successful_preview(
        title,
        get("rawInput"),
        get("rawOutput"),
        get("content"),
        get("_meta"),
        old_preview,
    ) else {
        return;
    };
    item.insert("title".into(), Value::String(short));
    item.insert("status".into(), Value::from("completed"));
    for key in ["rawInput", "rawOutput", "content", "_meta"] {
        item.remove(key);
    }
}

pub(crate) fn successful_preview(
    title: &str,
    input: &Value,
    output: &Value,
    content: &Value,
    meta: &Value,
    old_preview: Option<&str>,
) -> Option<String> {
    if !plain_terminal(content, meta) {
        return None;
    }
    if output.is_null() {
        if !zero_exit(&meta["terminal_exit"]) && old_preview.is_none() {
            return None;
        }
    } else if !zero_exit(output)
        || !output.as_object()?.iter().all(|(k, v)| match k.as_str() {
            "exit_code" | "exitCode" | "signal" => true,
            "aggregated_output" | "formatted_output" | "output" | "stdout" | "stderr" => {
                v.is_string() || v.is_null()
            }
            "truncated" => v.is_boolean(),
            _ => false,
        })
    {
        return None;
    }
    let short = if input.is_null() && old_preview.is_some() {
        title.to_owned()
    } else {
        if !only(input, &["command", "args", "cwd"])
            || !(input["cwd"].is_null() || input["cwd"].is_string())
            || input
                .get("args")
                .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
        {
            return None;
        }
        let command = match &input["command"] {
            Value::String(cmd) => cmd.as_str(),
            Value::Array(parts) if parts.len() == 1 => parts[0].as_str().unwrap_or_default(),
            _ => return None,
        };
        if command.is_empty() || (title != command && old_preview != Some(title)) {
            return None;
        }
        preview(command)
    };
    old_preview.is_none_or(|old| old == short).then_some(short)
}
