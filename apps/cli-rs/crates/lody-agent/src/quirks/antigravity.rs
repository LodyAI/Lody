use lody_ports::{AcpInboundEvent, AcpPromptBlock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::fs::{File, symlink_metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ANTIGRAVITY_ACP_SERVER_NAME: &str = "Antigravity ACP Server";
const ANTIGRAVITY_UPDATE_STEPS_TOOL_NAME: &str = "update_steps";
const ANTIGRAVITY_UPDATE_STEPS_TOOL_TITLE: &str = "Run update_steps";
const MAX_TRACKED_ANTIGRAVITY_PLAN_TOOL_CALLS: usize = 256;
const DEFAULT_GEMINI_DIR: &str = ".gemini";
const DEFAULT_APP_DATA_DIR: &str = "antigravity-cli";
const MAX_COMPACTION_SCAN_BYTES: u64 = 16 * 1024 * 1024;
const COMPACTION_READ_CHUNK_BYTES: usize = 64 * 1024;
const COMPACTION_PREFIX_BYTES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanTranslation {
    Pass(Value),
    Drop,
    Plan(Vec<Value>),
}

/// Projects Antigravity non-standard `update.name` onto `_meta.lody.toolName`.
pub fn normalize_tool_notification(update: &Value) -> Value {
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str);
    if !matches!(kind, Some("tool_call" | "tool_call_update")) {
        return update.clone();
    }
    let Some(raw_name) = update.get("name").and_then(Value::as_str) else {
        return update.clone();
    };
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return update.clone();
    }
    if update
        .pointer("/_meta/lody/toolName")
        .and_then(Value::as_str)
        .is_some_and(|existing| !existing.is_empty())
    {
        return update.clone();
    }
    let mut cloned = update.clone();
    if let Some(obj) = cloned.as_object_mut() {
        let meta = obj.entry("_meta").or_insert_with(|| json!({}));
        if !meta.is_object() {
            *meta = json!({});
        }
        if let Some(meta_obj) = meta.as_object_mut() {
            let lody = meta_obj.entry("lody").or_insert_with(|| json!({}));
            if !lody.is_object() {
                *lody = json!({});
            }
            if let Some(lody_obj) = lody.as_object_mut() {
                lody_obj.insert("toolName".to_string(), json!(trimmed));
            }
        }
    }
    cloned
}

pub(crate) struct AntigravityPlanTracker {
    tracked: VecDeque<(String, String)>,
}

impl AntigravityPlanTracker {
    pub(crate) fn new() -> Self {
        Self {
            tracked: VecDeque::new(),
        }
    }

    pub(crate) fn clear(&mut self) {
        self.tracked.clear();
    }

    fn get_fingerprint(&self, tool_call_id: &str) -> Option<&str> {
        self.tracked
            .iter()
            .find(|(id, _)| id == tool_call_id)
            .map(|(_, fp)| fp.as_str())
    }

    fn remove(&mut self, tool_call_id: &str) {
        self.tracked.retain(|(id, _)| id != tool_call_id);
    }

    fn record(&mut self, tool_call_id: String, fingerprint: String) {
        self.remove(&tool_call_id);
        if self.tracked.len() >= MAX_TRACKED_ANTIGRAVITY_PLAN_TOOL_CALLS {
            self.tracked.pop_front();
        }
        self.tracked.push_back((tool_call_id, fingerprint));
    }

    pub(crate) fn translate(&mut self, kind: &str, update: &Value) -> PlanTranslation {
        let normalized = normalize_tool_notification(update);
        let tool_call_id = normalized
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let is_terminal = matches!(
            normalized.get("status").and_then(Value::as_str),
            Some("completed" | "failed")
        );

        if kind == "tool_call" {
            if !is_antigravity_update_steps_call(&normalized) {
                if let Some(id) = tool_call_id {
                    self.remove(id);
                }
                return PlanTranslation::Pass(normalized);
            }
            let Some(entries) = extract_antigravity_steps(&normalized) else {
                if let Some(id) = tool_call_id {
                    self.remove(id);
                }
                return PlanTranslation::Pass(normalized);
            };
            let fingerprint = serde_json::to_string(&entries).unwrap_or_default();
            let prev = tool_call_id.and_then(|id| self.get_fingerprint(id).map(ToOwned::to_owned));
            if is_terminal {
                if let Some(id) = tool_call_id {
                    self.remove(id);
                }
            } else if let Some(id) = tool_call_id {
                self.record(id.to_string(), fingerprint.clone());
            }
            if prev.as_deref() == Some(fingerprint.as_str()) {
                return PlanTranslation::Drop;
            }
            return PlanTranslation::Plan(entries);
        }

        if kind == "tool_call_update" {
            let Some(id) = tool_call_id else {
                return PlanTranslation::Pass(normalized);
            };
            let Some(prev) = self.get_fingerprint(id).map(ToOwned::to_owned) else {
                return PlanTranslation::Pass(normalized);
            };
            let mut replacement = None;
            if let Some(entries) = extract_antigravity_steps(&normalized) {
                let fingerprint = serde_json::to_string(&entries).unwrap_or_default();
                if fingerprint != prev {
                    self.record(id.to_string(), fingerprint);
                    replacement = Some(entries);
                }
            }
            if is_terminal {
                self.remove(id);
            }
            return match replacement {
                Some(entries) => PlanTranslation::Plan(entries),
                None => PlanTranslation::Drop,
            };
        }

        PlanTranslation::Pass(normalized)
    }
}

fn extract_steps_value(update: &Value) -> Option<&Value> {
    update
        .get("rawInput")
        .and_then(|v| v.get("steps"))
        .or_else(|| update.get("args").and_then(|v| v.get("steps")))
        .or_else(|| update.get("input").and_then(|v| v.get("steps")))
        .or_else(|| update.get("steps"))
}

fn extract_antigravity_steps(update: &Value) -> Option<Vec<Value>> {
    let raw = extract_steps_value(update)?;
    let parsed_owned;
    let arr = match raw {
        Value::Array(items) => items,
        Value::String(s) => {
            parsed_owned = serde_json::from_str::<Value>(s).ok()?;
            parsed_owned.as_array()?
        }
        _ => return None,
    };

    let mut entries = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        let title = obj
            .get("title")
            .or_else(|| obj.get("content"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let raw_status = obj
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        let (content, priority, status) = match raw_status {
            "in_progress" | "running" => (title.to_string(), "medium", "in_progress"),
            "done" | "completed" => (title.to_string(), "medium", "completed"),
            "failed" => (
                if title.starts_with("[failed] ") {
                    title.to_string()
                } else {
                    format!("[failed] {title}")
                },
                "high",
                "pending",
            ),
            "skipped" => (
                if title.starts_with("[skipped] ") {
                    title.to_string()
                } else {
                    format!("[skipped] {title}")
                },
                "low",
                "completed",
            ),
            "pending" => (title.to_string(), "medium", "pending"),
            _ => return None,
        };
        entries.push(json!({
            "content": content,
            "priority": priority,
            "status": status,
        }));
    }
    Some(entries)
}

fn is_antigravity_update_steps_call(update: &Value) -> bool {
    let tool_name = update.get("name").and_then(Value::as_str).or_else(|| {
        update
            .pointer("/_meta/lody/toolName")
            .and_then(Value::as_str)
    });
    if tool_name == Some(ANTIGRAVITY_UPDATE_STEPS_TOOL_NAME) {
        return true;
    }
    tool_name.is_none()
        && update.get("title").and_then(Value::as_str) == Some(ANTIGRAVITY_UPDATE_STEPS_TOOL_TITLE)
        && extract_steps_value(update).is_some()
}

pub const ANTIGRAVITY_VERIFICATION_MESSAGE: &str =
    "Verify your account to continue using Antigravity.";

/// Recognizes Antigravity's inline account-verification banner chunk so the
/// turn fails as `AuthRequired` instead of saving provider error copy as
/// assistant text. Matches TS `v1-provider-quirks.ts:141-164`.
pub fn read_verification_error(update: &Value) -> Option<&'static str> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_message_chunk") {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    let text = content.get("text").and_then(Value::as_str)?.trim();
    let after_warn = text.strip_prefix('⚠')?;
    let after_vs = after_warn.strip_prefix('\u{FE0F}').unwrap_or(after_warn);
    let body = after_vs.trim_start();
    let is_match = body.eq_ignore_ascii_case("verification required")
        || body.eq_ignore_ascii_case("verify your account to continue")
        || body.eq_ignore_ascii_case("verify your account to continue.")
        || body.eq_ignore_ascii_case("verify your account to continue using antigravity")
        || body.eq_ignore_ascii_case("verify your account to continue using antigravity.");
    is_match.then_some(ANTIGRAVITY_VERIFICATION_MESSAGE)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CompactionBaseline {
    pub transcript_path: PathBuf,
    pub exists: bool,
    pub size: u64,
    #[cfg(unix)]
    pub ino: u64,
    pub prefix: Vec<u8>,
}

fn read_flag_value<'a>(args: &'a [String], names: &[&str]) -> Option<&'a str> {
    let mut value = None;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        for name in names {
            if arg == *name {
                if let Some(next) = args.get(i + 1).map(String::as_str)
                    && !next.is_empty()
                    && !next.starts_with('-')
                {
                    value = Some(next);
                    i += 1;
                }
                break;
            }
            if let Some(rest) = arg.strip_prefix(name).and_then(|s| s.strip_prefix('=')) {
                if !rest.is_empty() {
                    value = Some(rest);
                }
                break;
            }
        }
        i += 1;
    }
    value
}

fn is_safe_session_id(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn resolve_launch_home_dir(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let lookup = |key: &str| {
        env.get(key)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os(key)
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            })
    };
    if cfg!(windows) {
        lookup("USERPROFILE").or_else(|| lookup("HOME"))
    } else {
        lookup("HOME").or_else(|| lookup("USERPROFILE"))
    }
}

pub(crate) fn resolve_brain_dir(
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Option<PathBuf> {
    let gemini_dir_arg =
        read_flag_value(args, &["--gemini-dir", "--gemini_dir"]).unwrap_or(DEFAULT_GEMINI_DIR);
    let app_data_dir_arg = read_flag_value(args, &["--app-data-dir", "--app_data_dir"])
        .unwrap_or(DEFAULT_APP_DATA_DIR);
    let app_data_path = Path::new(app_data_dir_arg);
    if app_data_path.is_absolute() {
        return Some(app_data_path.join("brain"));
    }
    if app_data_dir_arg.split(['/', '\\']).any(|seg| seg == "..") {
        return None;
    }
    let gemini_path = Path::new(gemini_dir_arg);
    let gemini_dir = if gemini_path.is_absolute() {
        gemini_path.to_path_buf()
    } else {
        resolve_launch_home_dir(env)?.join(gemini_path)
    };
    Some(gemini_dir.join(app_data_path).join("brain"))
}

pub(crate) fn resolve_transcript_path(
    session_id: &str,
    brain_dir: Option<&Path>,
) -> Option<PathBuf> {
    let brain_dir = brain_dir?;
    if !is_safe_session_id(session_id) {
        return None;
    }
    Some(
        brain_dir
            .join(session_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    )
}

pub(crate) fn supports_native_compact(available_commands: &[Value]) -> bool {
    let mut saw_match = false;
    for cmd in available_commands {
        let Some(name) = cmd.get("name").and_then(Value::as_str) else {
            continue;
        };
        if matches!(name, "compact" | "/compact") {
            if cmd.get("kind").and_then(Value::as_str) == Some("skill") {
                return false;
            }
            saw_match = true;
        }
    }
    saw_match
}

pub(crate) fn is_native_compact_prompt(
    blocks: &[AcpPromptBlock],
    available_commands: &[Value],
) -> bool {
    if !supports_native_compact(available_commands) || blocks.len() != 1 {
        return false;
    }
    let AcpPromptBlock::Text { text } = &blocks[0] else {
        return false;
    };
    let trimmed = text.trim();
    let Some(rest) = trimmed.strip_prefix("/compact") else {
        return false;
    };
    rest.is_empty() || rest.starts_with(char::is_whitespace)
}

fn read_prefix(file: &mut File, size: u64) -> Option<Vec<u8>> {
    let prefix_len = usize::try_from(size.min(COMPACTION_PREFIX_BYTES as u64)).ok()?;
    if prefix_len == 0 {
        return Some(Vec::new());
    }
    let mut prefix = vec![0u8; prefix_len];
    file.seek(SeekFrom::Start(0)).ok()?;
    file.read_exact(&mut prefix).ok()?;
    Some(prefix)
}

pub(crate) fn capture_compaction_baseline(transcript_path: PathBuf) -> Option<CompactionBaseline> {
    let meta = match symlink_metadata(&transcript_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Some(CompactionBaseline {
                transcript_path,
                exists: false,
                size: 0,
                #[cfg(unix)]
                ino: 0,
                prefix: Vec::new(),
            });
        }
        Err(_) => return None,
    };
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt as _;
        meta.ino()
    };
    let prefix = if size > 0 {
        let mut file = File::open(&transcript_path).ok()?;
        let opened_meta = file.metadata().ok()?;
        if !opened_meta.is_file() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if opened_meta.ino() != ino {
                return None;
            }
        }
        read_prefix(&mut file, size)?
    } else {
        Vec::new()
    };
    Some(CompactionBaseline {
        transcript_path,
        exists: true,
        size,
        #[cfg(unix)]
        ino,
        prefix,
    })
}

fn is_checkpoint_json_line(line: &[u8]) -> bool {
    if line.is_empty() || !line.windows(10).any(|w| w == b"CHECKPOINT") {
        return false;
    }
    serde_json::from_slice::<Value>(line)
        .ok()
        .and_then(|v| {
            v.get("type")
                .and_then(Value::as_str)
                .map(|t| t == "CHECKPOINT")
        })
        .unwrap_or(false)
}

pub(crate) fn has_new_checkpoint(baseline: &CompactionBaseline) -> bool {
    let Ok(meta) = symlink_metadata(&baseline.transcript_path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let after_size = meta.len();
    if after_size <= baseline.size {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if baseline.exists && meta.ino() != baseline.ino {
            return false;
        }
    }
    let bytes_to_read = after_size - baseline.size;
    if bytes_to_read > MAX_COMPACTION_SCAN_BYTES {
        return false;
    }
    let Ok(mut file) = File::open(&baseline.transcript_path) else {
        return false;
    };
    let Ok(opened_meta) = file.metadata() else {
        return false;
    };
    if !opened_meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if opened_meta.ino() != meta.ino() {
            return false;
        }
    }
    if baseline.exists && !baseline.prefix.is_empty() {
        let mut current_prefix = vec![0u8; baseline.prefix.len()];
        if file.read_exact(&mut current_prefix).is_err() || current_prefix != baseline.prefix {
            return false;
        }
    }
    if file.seek(SeekFrom::Start(baseline.size)).is_err() {
        return false;
    }

    let mut remaining = bytes_to_read;
    let mut carry = Vec::new();
    let mut buf = vec![0u8; COMPACTION_READ_CHUNK_BYTES.min(bytes_to_read as usize)];
    while remaining > 0 {
        let want = (buf.len() as u64).min(remaining) as usize;
        let Ok(read_n) = file.read(&mut buf[..want]) else {
            return false;
        };
        if read_n == 0 {
            break;
        }
        remaining -= read_n as u64;
        carry.extend_from_slice(&buf[..read_n]);
        let mut start = 0;
        while let Some(rel_pos) = carry[start..].iter().position(|b| *b == b'\n') {
            let line = &carry[start..start + rel_pos];
            if is_checkpoint_json_line(line) {
                return true;
            }
            start += rel_pos + 1;
        }
        if start > 0 {
            carry.drain(..start);
        }
    }
    !carry.is_empty() && is_checkpoint_json_line(&carry)
}

pub(crate) fn build_compaction_event(rpc_id: u64) -> Option<AcpInboundEvent> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": format!("antigravity-compaction:{rpc_id}-{nanos}"),
        "title": "Context compacted",
        "kind": "think",
        "status": "completed",
        "_meta": {
            "lody": {
                "activity": {
                    "version": 1,
                    "kind": "context_compaction"
                }
            }
        }
    });
    crate::session::router::parse_tool_call_event(&update)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_antigravity_verification_banners_without_matching_normal_text() {
        for text in [
            "\n⚠ Verification Required\n",
            "  ⚠️  Verify your account to continue using Antigravity.  ",
            "⚠ verify your account to continue",
        ] {
            let chunk = json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text }
            });
            assert_eq!(
                read_verification_error(&chunk),
                Some(ANTIGRAVITY_VERIFICATION_MESSAGE)
            );
        }
        let normal = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "⚠ Verification Required at https://example.com" }
        });
        assert_eq!(read_verification_error(&normal), None);
    }

    #[test]
    fn resolves_brain_dir_and_rejects_unsafe_paths() {
        let mut env = BTreeMap::new();
        let home = if cfg!(windows) {
            r"C:\Users\synthetic"
        } else {
            "/home/synthetic"
        };
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        env.insert(key.to_string(), home.to_string());

        let args = vec![
            "acp".to_string(),
            "--gemini-dir".to_string(),
            ".custom-gemini".to_string(),
            "--app_data_dir=agy-data".to_string(),
        ];
        assert_eq!(
            resolve_brain_dir(&args, &env),
            Some(
                PathBuf::from(home)
                    .join(".custom-gemini")
                    .join("agy-data")
                    .join("brain")
            )
        );
        let escape_args = vec!["--app-data-dir".to_string(), "../escape".to_string()];
        assert_eq!(resolve_brain_dir(&escape_args, &env), None);

        let brain = PathBuf::from(home).join("brain");
        assert_eq!(resolve_transcript_path("", Some(&brain)), None);
        assert_eq!(resolve_transcript_path("../escape", Some(&brain)), None);
        assert_eq!(resolve_transcript_path("a/b", Some(&brain)), None);
        assert_eq!(resolve_transcript_path("a\\b", Some(&brain)), None);
        assert!(resolve_transcript_path("valid_session-1.2", Some(&brain)).is_some());
    }

    #[test]
    fn matches_only_native_compact_single_text_prompt() {
        let native = vec![json!({ "name": "compact", "description": "Compact" })];
        let skill = vec![json!({ "name": "compact", "kind": "skill" })];
        let text = |s: &str| {
            vec![AcpPromptBlock::Text {
                text: s.to_string(),
            }]
        };

        assert!(is_native_compact_prompt(&text("/compact"), &native));
        assert!(is_native_compact_prompt(
            &text("  /compact focus  "),
            &native
        ));
        assert!(!is_native_compact_prompt(&text("/compact-extra"), &native));
        assert!(!is_native_compact_prompt(&text("hello"), &native));
        assert!(!is_native_compact_prompt(&text("/compact"), &skill));
        assert!(!is_native_compact_prompt(&text("/compact"), &[]));
    }

    #[test]
    fn detects_appended_and_fresh_checkpoints_and_fails_closed() {
        let temp = tempfile::tempdir().expect("tempdir");
        let fresh_path = temp
            .path()
            .join("fresh")
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let fresh_before = capture_compaction_baseline(fresh_path.clone()).expect("baseline");
        assert!(!fresh_before.exists);
        assert!(!has_new_checkpoint(&fresh_before));
        std::fs::create_dir_all(fresh_path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&fresh_path, "{\"step_index\":0,\"type\":\"CHECKPOINT\"}\n").expect("write");
        assert!(has_new_checkpoint(&fresh_before));

        let existing = temp.path().join("existing.jsonl");
        std::fs::write(&existing, "{\"step_index\":0,\"type\":\"CHECKPOINT\"}\n").expect("write");
        let before = capture_compaction_baseline(existing.clone()).expect("baseline");
        assert!(!has_new_checkpoint(&before));

        // Append non-checkpoint -> false
        let mut content = std::fs::read_to_string(&existing).expect("read");
        content.push_str("{\"step_index\":1,\"type\":\"USER_INPUT\",\"text\":\"/compact\"}\n");
        std::fs::write(&existing, &content).expect("write");
        assert!(!has_new_checkpoint(&before));

        // Append malformed line + >64KiB CJK text + CHECKPOINT -> true
        content.push_str("{broken\n");
        let padding = "中文填充".repeat(8500);
        content.push_str(&format!(
            "{{\"step_index\":2,\"type\":\"PLANNER_RESPONSE\",\"text\":\"{padding}\"}}\n"
        ));
        content.push_str("{\"step_index\":3,\"type\":\"CHECKPOINT\"}\n");
        std::fs::write(&existing, &content).expect("write");
        assert!(has_new_checkpoint(&before));

        // Truncated rewrite with different prefix fails closed even if larger
        let rewritten = format!(
            "{{\"step_index\":99,\"type\":\"CHECKPOINT\",\"pad\":\"{}\"}}\n",
            "x".repeat(content.len())
        );
        std::fs::write(&existing, rewritten).expect("rewrite");
        assert!(!has_new_checkpoint(&before));
    }

    #[test]
    fn builds_completed_context_compaction_event() {
        let ev = build_compaction_event(7).expect("compaction event");
        match ev {
            AcpInboundEvent::ToolCallDetail {
                tool_call_id,
                title,
                status,
                kind,
                meta,
                ..
            } => {
                assert!(tool_call_id.starts_with("antigravity-compaction:7-"));
                assert_eq!(title.as_deref(), Some("Context compacted"));
                assert_eq!(status, "completed");
                assert_eq!(kind.as_deref(), Some("think"));
                assert_eq!(
                    meta.as_ref().and_then(|m| m.pointer("/lody/activity/kind")),
                    Some(&json!("context_compaction"))
                );
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
}
