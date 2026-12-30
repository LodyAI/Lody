//! What one tool call keeps in history: the command, a bounded output tail, paths and status.
//! File contents, edits and images stay with the agent.

use super::js_text::{
    bound_tool_text, js_trim, merge_terminal_snapshot, single_fenced_body, utf8_head, utf8_tail,
};
use super::wire::ToolUpdate;
use serde_json::{Map, Value, json};

const MAX_TERMINAL_OUTPUT_BYTES: usize = 1024;
const MAX_COMMAND_BYTES: usize = 1024;
const MAX_AUDIO_BYTES: usize = 16 * 1024;
const CUT_MARKER: &str = "…";
/// The scheduled-tasks panel reads these payloads back from history.
const SCHEDULING_TOOLS: [&str; 4] = ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"];

fn is(block: &Value, kind: &str) -> bool {
    block["type"] == kind
}

/// The text of a plain `content` block.
fn text_of(block: &Value) -> Option<&str> {
    if !is(block, "content") || !is(&block["content"], "text") {
        return None;
    }
    block["content"]["text"].as_str()
}

pub(super) fn cut_command(text: &str) -> String {
    if text.len() <= MAX_COMMAND_BYTES {
        return text.to_owned();
    }
    let kept = utf8_head(text, MAX_COMMAND_BYTES - CUT_MARKER.len());
    format!("{kept}{CUT_MARKER}")
}

/// Keeps the head of a command and its arguments within one shared budget.
fn bound_command(block: &mut Value) {
    let args: Vec<String> = block["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|arg| arg.as_str().map(ToOwned::to_owned))
        .collect();
    let command = block["command"].as_str().unwrap_or_default().to_owned();
    let parts = || std::iter::once(&command).chain(&args);
    if parts().map(String::len).sum::<usize>() <= MAX_COMMAND_BYTES {
        return;
    }
    let mut budget = MAX_COMMAND_BYTES - CUT_MARKER.len();
    let mut kept = Vec::new();
    for part in parts() {
        let head = utf8_head(part, budget);
        if head.len() < part.len() {
            kept.push(format!("{head}{CUT_MARKER}"));
            break;
        }
        budget -= part.len();
        kept.push(part.clone());
    }
    let args = kept.split_off(1);
    block["command"] = json!(kept[0]);
    if block.get("args").is_some() {
        block["args"] = json!(args);
    }
    block["truncated"] = json!(true);
}

/// Folds every output block into one bounded combined tail at the position of the first.
fn fold_terminal_outputs(blocks: &mut Vec<Value>) {
    let Some(first) = blocks.iter().position(|b| is(b, "terminal_output")) else {
        return;
    };
    let mut tail = String::new();
    let mut truncated = false;
    let mut exit_status = None;
    for (index, block) in blocks
        .iter()
        .filter(|b| is(b, "terminal_output"))
        .rev()
        .enumerate()
    {
        if index == 0 {
            exit_status = block.get("exitStatus").cloned();
        }
        truncated |= block["truncated"] == true;
        let output = block["output"].as_str().unwrap_or_default();
        if output.is_empty() {
            continue;
        }
        let cut = utf8_tail(output, MAX_TERMINAL_OUTPUT_BYTES);
        let joined = if tail.is_empty() {
            cut.to_owned()
        } else {
            format!("{cut}\n{tail}")
        };
        let bounded = utf8_tail(&joined, MAX_TERMINAL_OUTPUT_BYTES);
        truncated |= cut.len() < output.len() || bounded.len() < joined.len();
        tail = bounded.to_owned();
    }
    blocks.retain(|b| !is(b, "terminal_output"));
    let mut folded = json!({
        "type": "terminal_output",
        "output": tail,
        "stream": "combined",
        "truncated": truncated,
    });
    if let Some(exit_status) = exit_status {
        folded["exitStatus"] = exit_status;
    }
    blocks.insert(first, folded);
}

fn drop_adjacent_repeats(blocks: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(blocks.len());
    for block in blocks {
        let repeated = out.last().is_some_and(|prev| {
            let same = |key: &str| prev.get(key) == block.get(key);
            match (prev["type"].as_str(), block["type"].as_str()) {
                (Some("content"), Some("content")) => {
                    text_of(&block).is_some() && text_of(prev) == text_of(&block)
                }
                (Some("terminal_output"), Some("terminal_output")) => same("output"),
                (Some("diff"), Some("diff")) => same("path") && same("newText") && same("oldText"),
                _ => false,
            }
        });
        if !repeated {
            out.push(block);
        }
    }
    out
}

fn is_image(content: &Value) -> bool {
    let starts = |value: &Value, prefix: &str| {
        value
            .as_str()
            .is_some_and(|text| js_trim(text).to_lowercase().starts_with(prefix))
    };
    is(content, "image")
        || (is(content, "resource")
            && content["resource"].get("blob").is_some()
            && (starts(&content["resource"]["mimeType"], "image/")
                || starts(&content["resource"]["uri"], "data:image/")))
}

/// The MIME type a tool image declares, by block, resource or data URI, as
/// `readToolImageMimeType` in `packages/shared/src/acp/tool-call-history.ts`.
fn tool_image_mime_type(content: &Value) -> String {
    let declared = match &content["mimeType"] {
        Value::String(text) => Some(text.as_str()),
        _ => content["resource"]["mimeType"].as_str(),
    };
    if let Some(declared) = declared.map(js_trim).filter(|text| !text.is_empty()) {
        return declared.to_lowercase();
    }
    content["resource"]["uri"]
        .as_str()
        .map(|uri| uri.trim_start_matches(super::js_text::is_js_space))
        .filter(|uri| {
            uri.get(..11)
                .is_some_and(|scheme| scheme.eq_ignore_ascii_case("data:image/"))
        })
        .map(|uri| &uri[5..])
        .and_then(|rest| {
            let end = rest.find([';', ',']).unwrap_or(rest.len());
            (end > "image/".len()).then(|| rest[..end].to_lowercase())
        })
        .unwrap_or_else(|| "image".to_owned())
}

/// History never keeps tool image bytes. An imported image was never saved by the
/// daemon, so it becomes the marker the conversation shows as "Image not saved".
fn omitted_tool_image(content: &Value) -> Value {
    json!({
        "type": "image",
        "data": "",
        "mimeType": tool_image_mime_type(content),
        "_meta": { "lody": { "imageOmitted": true } },
    })
}

fn is_data_uri(uri: &Value) -> bool {
    uri.as_str().is_some_and(|uri| {
        let uri = uri.trim_start_matches(super::js_text::is_js_space);
        uri.get(..5)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("data:"))
    })
}

fn bound_text_field(object: &mut Value, key: &str) {
    if let Some(text) = object[key].as_str() {
        let bounded = bound_tool_text(text);
        object[key] = json!(bounded);
    }
}

/// Removes payloads that would bloat history; each kind of tool keeps what the UI shows.
fn strip_payloads(kind: Option<&str>, blocks: &mut Vec<Value>) {
    match kind {
        Some("read") => blocks.retain(|b| is(b, "terminal_command")),
        Some("edit") => blocks.retain(|b| !is(b, "diff") && !is(b, "content")),
        _ => {
            for block in blocks.iter_mut() {
                if is(block, "content") && is_image(&block["content"]) {
                    block["content"] = omitted_tool_image(&block["content"]);
                }
            }
            for block in blocks {
                if is(block, "diff") {
                    bound_text_field(block, "newText");
                    if block["oldText"].is_string() {
                        bound_text_field(block, "oldText");
                    }
                    continue;
                }
                if !is(block, "content") {
                    continue;
                }
                let content = &mut block["content"];
                match content["type"].as_str() {
                    Some("text") => bound_text_field(content, "text"),
                    Some("audio")
                        if content["data"].as_str().map_or(0, str::len) > MAX_AUDIO_BYTES =>
                    {
                        content["data"] = json!("");
                    }
                    Some("resource") => {
                        let resource = &mut content["resource"];
                        if resource["blob"].is_string() {
                            resource["blob"] = json!("");
                        }
                        if is_data_uri(&resource["uri"]) {
                            resource["uri"] = json!("");
                        }
                        if resource["text"].is_string() {
                            bound_text_field(resource, "text");
                        }
                    }
                    Some("resource_link") if is_data_uri(&content["uri"]) => {
                        content["uri"] = json!("");
                    }
                    _ => {}
                }
            }
        }
    }
}

fn output_block(output: &str) -> Value {
    json!({ "type": "terminal_output", "output": output, "stream": "combined" })
}

/// Execute tools often resend their whole output as fenced text; the last one is the output.
fn adopt_fenced_output(blocks: &mut Vec<Value>) {
    let fenced = |block: &Value| {
        text_of(block)
            .and_then(single_fenced_body)
            .map(str::to_owned)
    };
    let Some(latest) = blocks
        .iter()
        .rev()
        .find_map(fenced)
        .filter(|body| !body.is_empty())
    else {
        return;
    };
    blocks.retain(|block| fenced(block).is_none());
    let Some(existing) = blocks.iter_mut().find(|b| is(b, "terminal_output")) else {
        blocks.push(output_block(&latest));
        return;
    };
    let current = existing["output"].as_str().unwrap_or_default();
    // Output with real escape codes is better than its escaped copy.
    if current.contains('\u{1b}') && latest.contains("\\u001b") && !latest.starts_with(current) {
        return;
    }
    let merged = merge_terminal_snapshot(current, &latest);
    existing["output"] = json!(merged);
}

fn compact(kind: Option<&str>, mut blocks: Vec<Value>) -> Vec<Value> {
    blocks.retain(|block| text_of(block).is_none_or(|text| !js_trim(text).is_empty()));
    blocks = drop_adjacent_repeats(blocks);
    if kind == Some("execute") {
        adopt_fenced_output(&mut blocks);
    }
    strip_payloads(kind, &mut blocks);
    if blocks.iter().any(|b| is(b, "terminal_output")) {
        blocks.retain(|block| text_of(block).and_then(single_fenced_body).is_none());
    }
    fold_terminal_outputs(&mut blocks);
    for block in blocks.iter_mut().filter(|b| is(b, "terminal_command")) {
        bound_command(block);
    }
    drop_adjacent_repeats(blocks)
}

fn command_block(command: &str, args: Option<Vec<&str>>, cwd: Option<&str>) -> Value {
    let mut block = json!({ "type": "terminal_command", "command": command });
    if let Some(args) = args {
        block["args"] = json!(args);
    }
    if let Some(cwd) = cwd {
        block["cwd"] = json!(cwd);
    }
    block
}

fn strings(value: &Value) -> Option<Vec<&str>> {
    value.as_array()?.iter().map(Value::as_str).collect()
}

fn optional<'a, T>(
    object: &'a Map<String, Value>,
    key: &str,
    read: impl Fn(&'a Value) -> Option<T>,
) -> Result<Option<T>, ()> {
    object
        .get(key)
        .map_or(Ok(None), |value| read(value).map(Some).ok_or(()))
}

/// `{command: string | string[], args?, cwd?}` as Codex sends it.
fn codex_command(input: &Map<String, Value>) -> Result<Option<Value>, ()> {
    let args = optional(input, "args", strings)?;
    let cwd = optional(input, "cwd", Value::as_str)?;
    Ok(match input.get("command") {
        None => None,
        Some(Value::String(command)) => {
            Some(command_block(command, Some(args.unwrap_or_default()), cwd))
        }
        Some(command) => {
            let parts = strings(command).ok_or(())?;
            let (command, args) = parts.split_first().ok_or(())?;
            (!command.is_empty()).then(|| command_block(command, Some(args.to_vec()), cwd))
        }
    })
}

/// `{command, description?, timeout?}` as Claude Code sends it.
fn claude_command(input: &Map<String, Value>) -> Option<Value> {
    optional(input, "description", Value::as_str).ok()?;
    optional(input, "timeout", Value::as_f64).ok()?;
    let command = input.get("command")?.as_str()?;
    (!command.is_empty()).then(|| command_block(command, Some(Vec::new()), None))
}

fn command_of(kind: Option<&str>, raw_input: &Value, content: &[Value]) -> Option<Value> {
    if let Some(input) = raw_input.as_object() {
        if let Some(command) = codex_command(input).unwrap_or(None) {
            return Some(command);
        }
        if let Some(command) = claude_command(input) {
            return Some(command);
        }
        let pattern = input
            .get("pattern")
            .and_then(Value::as_str)
            .filter(|pattern| !pattern.is_empty());
        let searches = kind == Some("search") || (kind.is_none() && !input.contains_key("command"));
        if let Some(pattern) = pattern.filter(|_| searches) {
            let path = raw_input["path"].as_str().filter(|path| !path.is_empty());
            return Some(command_block(
                pattern,
                Some(path.into_iter().collect()),
                None,
            ));
        }
    }
    // Some agents stream the command as a JSON text block instead.
    content.iter().filter_map(text_of).find_map(|text| {
        let text = js_trim(text);
        if !text.starts_with('{') || !text.ends_with('}') {
            return None;
        }
        let parsed: Value = serde_json::from_str(text).ok()?;
        let command = parsed["command"].as_str().filter(|c| !c.is_empty())?;
        Some(command_block(command, None, parsed["cwd"].as_str()))
    })
}

/// An output block, unless a successful command printed nothing.
fn output_of(output: &str, exit_code: Option<&Value>, truncated: Option<bool>) -> Vec<Value> {
    let succeeded = exit_code.is_some_and(|code| code.as_f64() == Some(0.0));
    if output.is_empty() && succeeded && truncated != Some(true) {
        return Vec::new();
    }
    let mut block = output_block(output);
    if let Some(truncated) = truncated {
        block["truncated"] = json!(truncated);
    }
    if let Some(code) = exit_code {
        block["exitStatus"] = json!({ "exitCode": code, "signal": null });
    }
    vec![block]
}

fn joined_streams(stdout: Option<&str>, stderr: Option<&str>) -> String {
    let streams: Vec<&str> = [stdout, stderr]
        .into_iter()
        .flatten()
        .filter(|text| !text.is_empty())
        .collect();
    streams.join("\n")
}

fn codex_output(raw: &Map<String, Value>) -> Result<Option<Vec<Value>>, ()> {
    let text = |key| optional(raw, key, Value::as_str);
    let number = |key| optional(raw, key, |value| value.is_number().then_some(value));
    let (exit_code, exit_code_camel) = (number("exit_code")?, number("exitCode")?);
    let truncated = optional(raw, "truncated", Value::as_bool)?;
    let (output, aggregated) = (text("output")?, text("aggregated_output")?);
    let (stdout, stderr) = (text("stdout")?, text("stderr")?);
    let formatted = text("formatted_output")?;
    let exit_code = exit_code.or(exit_code_camel);
    if exit_code.is_none() && output.or(aggregated).or(stdout).or(stderr).is_none() {
        return Ok(None);
    }
    Ok(Some(match output.or(aggregated).or(formatted) {
        Some(output) => output_of(output, exit_code, truncated),
        None => output_of(&joined_streams(stdout, stderr), exit_code, truncated),
    }))
}

/// `Exited with code N.<label>\n\n<output>`, sent by Claude Code before 0.19.
fn legacy_claude_output(text: &str) -> Option<Vec<Value>> {
    let rest = text.strip_prefix("Exited with code ")?;
    let (code, rest) = rest.split_once('.')?;
    if code.is_empty() || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let code: u64 = code.parse().ok()?;
    [
        ("Final output:", false),
        ("Final output (truncated):", true),
    ]
    .into_iter()
    .find_map(|(label, truncated)| {
        let rest = rest.strip_prefix(label).unwrap_or(rest);
        let blank = rest.len() - rest.trim_start_matches(super::js_text::is_js_space).len();
        let line_end = rest[..blank].rfind('\n')?;
        Some(output_of(
            &rest[line_end + 1..],
            Some(&json!(code)),
            Some(truncated),
        ))
    })
}

fn claude_output(meta: &Value) -> Option<Vec<Value>> {
    let claude = &meta["claudeCode"];
    if !matches!(claude.get("toolName"), None | Some(Value::String(_))) {
        return None;
    }
    match &claude["toolResponse"] {
        Value::Object(response) => {
            let stdout = optional(response, "stdout", Value::as_str).ok()?;
            let stderr = optional(response, "stderr", Value::as_str).ok()?;
            for flag in ["interrupted", "isImage", "noOutputExpected"] {
                optional(response, flag, Value::as_bool).ok()?;
            }
            stdout.or(stderr)?;
            Some(output_of(&joined_streams(stdout, stderr), None, None))
        }
        Value::Array(parts) => {
            let text = parts
                .iter()
                .find(|part| is(part, "text") && part["text"].is_string())?["text"]
                .as_str()
                .filter(|text| !text.is_empty())?;
            Some(legacy_claude_output(text).unwrap_or_else(|| output_of(text, None, Some(false))))
        }
        _ => None,
    }
}

fn outputs_of(kind: Option<&str>, update: &ToolUpdate) -> Vec<Value> {
    if kind == Some("read") {
        return Vec::new();
    }
    if let Some(output) = claude_output(&update.meta).filter(|output| !output.is_empty()) {
        return output;
    }
    let raw = &update.raw_output;
    if let Some(output) = raw.as_object().and_then(|raw| codex_output(raw).ok()?) {
        return output;
    }
    if let Some(text) = raw.as_str()
        && !text.is_empty()
        && !matches!(kind, Some("edit" | "search" | "write"))
    {
        return vec![output_block(text)];
    }
    if kind == Some("execute") {
        let text: String = raw["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|part| is(part, "text"))
            .filter_map(|part| part["text"].as_str())
            .collect();
        if !text.is_empty() {
            return vec![output_block(&text)];
        }
    }
    Vec::new()
}

fn locations_of(update: &ToolUpdate) -> Option<Vec<Value>> {
    if update.locations.is_some() {
        return update.locations.clone();
    }
    let input = &update.raw_input;
    let diffs = update
        .content
        .iter()
        .flatten()
        .filter(|block| is(block, "diff"))
        .map(|block| &block["path"]);
    let keys = ["path", "file_path", "filePath", "absolute_file_path"];
    let inputs = [input, &input["args"]]
        .into_iter()
        .flat_map(|object| keys.map(|key| &object[key]));
    let unique = |paths: &mut dyn Iterator<Item = &Value>| {
        let mut found: Vec<&str> = Vec::new();
        for path in paths.filter_map(Value::as_str) {
            if !path.is_empty() && !found.contains(&path) {
                found.push(path);
            }
        }
        (!found.is_empty()).then(|| found.iter().map(|path| json!({ "path": path })).collect())
    };
    unique(&mut diffs.into_iter()).or_else(|| unique(&mut inputs.into_iter()))
}

fn tool_name(meta: &Value) -> Option<&str> {
    let named = |value: &'_ Value| value.as_str().is_some_and(|name| !name.is_empty());
    [&meta["lody"]["toolName"], &meta["toolName"]]
        .into_iter()
        .find(|name| named(name))
        .or(Some(&meta["claudeCode"]["toolName"]))
        .and_then(Value::as_str)
}

fn activity_kind(meta: &Value) -> Option<&'static str> {
    let lody = &meta["lody"];
    if meta["contextCompaction"] == true
        || lody["activity"]["kind"] == "context_compaction"
        || lody["activityKind"] == "context_compaction"
    {
        return Some("context_compaction");
    }
    (lody["activity"]["kind"] == "retry" || lody["activityKind"] == "codex_retry")
        .then_some("codex_retry")
}

fn bound_json(value: &Value) -> Value {
    match value {
        Value::String(text) => json!(bound_tool_text(text)),
        Value::Array(items) => items.iter().map(bound_json).collect(),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, value)| (key.clone(), bound_json(value)))
            .collect::<Map<_, _>>()
            .into(),
        other => other.clone(),
    }
}

/// The history item for one update, before it is merged into an earlier one.
fn tool_item(update: &ToolUpdate, previous: Option<&Value>) -> Map<String, Value> {
    let previous_text = |key: &str| previous.and_then(|tool| tool[key].as_str());
    let kind = update.kind.as_deref().or_else(|| previous_text("kind"));

    let mut content = update.content.clone().unwrap_or_default();
    strip_payloads(kind, &mut content);
    let command = command_of(kind, &update.raw_input, &content);
    let outputs = outputs_of(kind, update);
    if !outputs.is_empty() {
        let without_newline = |text: &str| text.strip_suffix('\n').unwrap_or(text).to_owned();
        let known: Vec<String> = outputs
            .iter()
            .filter_map(|block| block["output"].as_str().map(without_newline))
            .collect();
        let repeats = |text: &str| known.contains(&without_newline(text));
        content.retain(|block| {
            if is(block, "terminal") {
                return false;
            }
            let Some(text) = text_of(block) else {
                return true;
            };
            let plain = js_trim(text);
            !(single_fenced_body(text).is_some_and(repeats)
                || (!plain.is_empty() && (repeats(plain) || repeats(text))))
        });
    }
    content.extend(command);
    content.extend(outputs);
    let content = compact(kind, content);

    let name = tool_name(&update.meta).or_else(|| previous_text("toolName"));
    let mut item = Map::new();
    let mut set = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            item.insert(key.to_owned(), value);
        }
    };
    set("type", Some(json!("tool_call")));
    set("toolCallId", Some(json!(update.id)));
    set(
        "title",
        update.title.as_deref().map(|t| json!(cut_command(t))),
    );
    set("toolName", name.map(|name| json!(name)));
    set("kind", kind.map(|kind| json!(kind)));
    let status = update.status.as_deref().or_else(|| previous_text("status"));
    set("status", Some(json!(status.unwrap_or("pending"))));
    set("content", (!content.is_empty()).then(|| json!(content)));
    set("locations", locations_of(update).map(Value::Array));
    set(
        "activityKind",
        activity_kind(&update.meta).map(|kind| json!(kind)),
    );
    let input = &update.raw_input;
    if name.is_some_and(|name| SCHEDULING_TOOLS.contains(&name)) {
        set("rawInput", input.is_object().then(|| bound_json(input)));
        let output = &update.raw_output;
        set("rawOutput", output.is_object().then(|| bound_json(output)));
    } else if kind == Some("switch_mode")
        && let Some(plan) = input["plan"].as_str()
    {
        set("rawInput", Some(json!({ "plan": bound_tool_text(plan) })));
    }
    item
}

/// Applies the diff, command and output blocks of an update to the stored ones, which they
/// replace, then appends the rest.
fn merge_content(kind: Option<&str>, stored: &mut Vec<Value>, incoming: Vec<Value>) {
    let (diffs, incoming): (Vec<_>, Vec<_>) =
        incoming.into_iter().partition(|block| is(block, "diff"));
    if !diffs.is_empty() {
        if kind == Some("edit") {
            stored.retain(|block| !is(block, "diff"));
        } else {
            let mut diffs = diffs.into_iter();
            stored.retain_mut(|block| {
                if !is(block, "diff") {
                    return true;
                }
                match diffs.next() {
                    Some(diff) => {
                        *block = diff;
                        true
                    }
                    None => false,
                }
            });
            stored.extend(diffs);
        }
    }

    let (commands, incoming): (Vec<_>, Vec<_>) = incoming
        .into_iter()
        .partition(|block| is(block, "terminal_command"));
    if let Some(command) = commands.into_iter().next_back() {
        let position = |kind: &str| stored.iter().position(|block| is(block, kind));
        if let Some(at) = position("terminal_command") {
            stored[at] = command;
        } else {
            let at = position("terminal_output").unwrap_or(stored.len());
            stored.insert(at, command);
        }
    }

    let (outputs, mut rest): (Vec<_>, Vec<_>) = incoming
        .into_iter()
        .partition(|block| is(block, "terminal_output"));
    // Compaction leaves at most one output block on either side.
    if let Some(output) = outputs.into_iter().next() {
        match stored.iter_mut().find(|block| is(block, "terminal_output")) {
            Some(current) => {
                let merged = merge_terminal_snapshot(
                    current["output"].as_str().unwrap_or_default(),
                    output["output"].as_str().unwrap_or_default(),
                );
                current["output"] = json!(merged);
                for key in ["truncated", "exitStatus"] {
                    if let Some(value) = output.get(key) {
                        current[key] = value.clone();
                    }
                }
            }
            None => stored.push(output),
        }
    }

    strip_payloads(kind, &mut rest);
    stored.extend(rest);
}

fn status_rank(status: Option<&Value>) -> u8 {
    match status.and_then(Value::as_str) {
        Some("in_progress") => 1,
        Some("completed" | "failed") => 2,
        _ => 0,
    }
}

/// Adds an update to history: merged into `stored`, or returned as a new item.
/// `now_ms` is when scheduling tools were first recorded.
pub(super) fn apply_tool_update(
    update: &ToolUpdate,
    stored: Option<&mut Value>,
    now_ms: i64,
) -> Option<Value> {
    let mut incoming = tool_item(update, stored.as_deref());
    let kind = incoming
        .get("kind")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let kind = kind.as_deref();
    let content = match incoming.remove("content") {
        Some(Value::Array(blocks)) => blocks,
        _ => Vec::new(),
    };
    let Some(Value::Object(stored)) = stored else {
        if !content.is_empty() {
            incoming.insert("content".to_owned(), json!(compact(kind, content)));
        }
        let scheduling = incoming
            .get("toolName")
            .and_then(Value::as_str)
            .is_some_and(|name| SCHEDULING_TOOLS.contains(&name));
        if scheduling {
            incoming.insert("recordedAtMs".to_owned(), json!(now_ms));
        }
        return Some(Value::Object(incoming));
    };

    // A content list replaces the previous one, except for the command it belongs to.
    let replaces = update.content.is_some();
    let mut blocks = match stored.get("content") {
        Some(Value::Array(blocks)) => blocks.clone(),
        _ => Vec::new(),
    };
    if replaces {
        blocks.retain(|block| is(block, "terminal_command"));
    }
    merge_content(kind, &mut blocks, content);
    if !blocks.is_empty() {
        stored.insert("content".to_owned(), json!(compact(kind, blocks)));
    } else if replaces {
        stored.insert("content".to_owned(), json!([]));
    }
    if status_rank(incoming.get("status")) < status_rank(stored.get("status")) {
        incoming.remove("status");
    }
    stored.extend(incoming);
    None
}
