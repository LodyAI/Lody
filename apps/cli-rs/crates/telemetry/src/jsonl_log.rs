use crate::daily_log::{
    ClockFn, DEFAULT_RETENTION_MS, MAX_LOG_MESSAGE_CHARS, cleanup_expired_logs,
    format_iso_utc_timestamp, format_local_log_date, gzip_and_remove_to, open_append_file,
};
use crate::redact::{is_sensitive_field_key, redact_log_text, sanitize_log_field};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use std::fmt;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::Context;
use tracing_subscriber::registry::LookupSpan;

/// Default size ceiling per daily JSONL log file before rotation (50 MiB).
pub const DEFAULT_JSONL_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;

/// Returns the canonical daily JSONL filename (`daemon-YYYY-MM-DD.jsonl`).
pub fn daily_jsonl_file_name(date: &str) -> String {
    format!("daemon-{date}.jsonl")
}

fn ensure_private_log_dir(log_dir: &Path) -> io::Result<()> {
    fs::create_dir_all(log_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(
            log_dir,
            fs::Permissions::from_mode(0o700),
        ));
    }
    Ok(())
}

fn next_jsonl_archive_path(log_dir: &Path, date: &str) -> PathBuf {
    let prefix = format!("daemon-{date}.jsonl.");
    let mut max_idx = 0u32;
    if let Ok(entries) = fs::read_dir(log_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str()
                && let Some(rest) = name.strip_prefix(&prefix)
            {
                let digits = rest.strip_suffix(".gz").unwrap_or(rest);
                if let Ok(idx) = digits.parse::<u32>() {
                    max_idx = max_idx.max(idx);
                }
            }
        }
    }
    let next_idx = max_idx.saturating_add(1);
    log_dir.join(format!("daemon-{date}.jsonl.{next_idx}.gz"))
}

struct DailyJsonlState {
    log_dir: PathBuf,
    max_file_bytes: u64,
    retention_ms: i64,
    clock: ClockFn,
    current_date: String,
    current_path: Option<PathBuf>,
    current_size: u64,
    file: Option<File>,
    cleaned_once: bool,
}

impl DailyJsonlState {
    fn open_for_date(&mut self, date: &str, now_ms: i64) -> io::Result<()> {
        ensure_private_log_dir(&self.log_dir)?;
        if !self.cleaned_once || self.current_date != date {
            cleanup_expired_logs(&self.log_dir, now_ms, self.retention_ms);
            self.cleaned_once = true;
        }
        let path = self.log_dir.join(daily_jsonl_file_name(date));
        let file = open_append_file(&path)?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        self.current_date = date.to_string();
        self.current_path = Some(path);
        self.current_size = size;
        self.file = Some(file);
        Ok(())
    }

    fn rotate_current(&mut self) -> io::Result<()> {
        if let Some(mut old_file) = self.file.take() {
            drop(old_file.flush());
        }
        if let Some(old_path) = self.current_path.take()
            && old_path.exists()
        {
            let gz_dest = next_jsonl_archive_path(&self.log_dir, &self.current_date);
            if gzip_and_remove_to(&old_path, &gz_dest).is_err() {
                drop(fs::remove_file(&old_path));
            }
        }
        let next_path = self.log_dir.join(daily_jsonl_file_name(&self.current_date));
        let file = open_append_file(&next_path)?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        self.current_path = Some(next_path);
        self.current_size = size;
        self.file = Some(file);
        Ok(())
    }

    fn write_bytes_fail_open(&mut self, buf: &[u8]) -> usize {
        if buf.is_empty() {
            return 0;
        }
        let now_ms = (self.clock)();
        let date = format_local_log_date(now_ms);
        if (self.file.is_none() || self.current_date != date)
            && self.open_for_date(&date, now_ms).is_err()
        {
            return buf.len();
        }
        let incoming = buf.len() as u64;
        if self.max_file_bytes > 0
            && self.current_size > 0
            && self.current_size.saturating_add(incoming) > self.max_file_bytes
            && self.rotate_current().is_err()
        {
            return buf.len();
        }
        if let Some(file) = self.file.as_mut()
            && file.write_all(buf).is_ok()
        {
            self.current_size = self.current_size.saturating_add(incoming);
        }
        buf.len()
    }

    fn flush_fail_open(&mut self) {
        if let Some(file) = self.file.as_mut() {
            drop(file.flush());
        }
    }
}

/// Fail-open daily rolling writer producing `<log_dir>/daemon-YYYY-MM-DD.jsonl` (`0600`).
#[derive(Clone)]
pub struct DailyJsonlWriter {
    state: Arc<Mutex<DailyJsonlState>>,
}

impl DailyJsonlWriter {
    /// Creates a daily rolling JSONL writer with size-based gzip rotation and age retention.
    pub fn new(log_dir: PathBuf, clock: ClockFn, max_file_bytes: u64, retention_ms: i64) -> Self {
        let mut state = DailyJsonlState {
            log_dir,
            max_file_bytes,
            retention_ms: if retention_ms > 0 {
                retention_ms
            } else {
                DEFAULT_RETENTION_MS
            },
            clock: Arc::clone(&clock),
            current_date: String::new(),
            current_path: None,
            current_size: 0,
            file: None,
            cleaned_once: false,
        };
        let now_ms = (clock)();
        let date = format_local_log_date(now_ms);
        drop(state.open_for_date(&date, now_ms));
        Self {
            state: Arc::new(Mutex::new(state)),
        }
    }
}

impl Write for DailyJsonlWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        Ok(self.state.lock().write_bytes_fail_open(buf))
    }

    fn flush(&mut self) -> io::Result<()> {
        self.state.lock().flush_fail_open();
        Ok(())
    }
}

fn level_str(level: &Level) -> &'static str {
    match *level {
        Level::ERROR => "ERROR",
        Level::WARN => "WARN",
        Level::INFO => "INFO",
        Level::DEBUG => "DEBUG",
        Level::TRACE => "TRACE",
    }
}

fn truncate_str(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}…[truncated {} chars]", total - max_chars)
}

#[derive(Default)]
struct JsonlSpanContext {
    fields: Map<String, Value>,
}

struct JsonlSpanVisitor<'a>(&'a mut JsonlSpanContext);

impl Visit for JsonlSpanVisitor<'_> {
    fn record_str(&mut self, field: &Field, value: &str) {
        let key = field.name();
        let safe = sanitize_log_field(key, value);
        if !safe.is_empty() {
            self.0.fields.insert(key.to_string(), Value::String(safe));
        }
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        let key = field.name();
        if is_sensitive_field_key(key) {
            self.0
                .fields
                .insert(key.to_string(), Value::String("[REDACTED]".to_string()));
        } else {
            self.0
                .fields
                .insert(key.to_string(), Value::Number(value.into()));
        }
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        let key = field.name();
        if is_sensitive_field_key(key) {
            self.0
                .fields
                .insert(key.to_string(), Value::String("[REDACTED]".to_string()));
        } else {
            self.0
                .fields
                .insert(key.to_string(), Value::Number(value.into()));
        }
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        let key = field.name();
        if is_sensitive_field_key(key) {
            self.0
                .fields
                .insert(key.to_string(), Value::String("[REDACTED]".to_string()));
        } else {
            self.0.fields.insert(key.to_string(), Value::Bool(value));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let key = field.name();
        let rendered = format!("{value:?}");
        let trimmed = rendered.trim_matches('"');
        let safe = sanitize_log_field(key, trimmed);
        if !safe.is_empty() {
            self.0.fields.insert(key.to_string(), Value::String(safe));
        }
    }
}

#[derive(Default)]
struct JsonlEventVisitor {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl JsonlEventVisitor {
    fn insert_sanitized_str(&mut self, key: &str, raw: &str) {
        if key == "message" {
            let clean = redact_log_text(raw);
            self.message = Some(truncate_str(&clean, MAX_LOG_MESSAGE_CHARS));
            return;
        }
        let safe = sanitize_log_field(key, raw);
        let bounded = truncate_str(&safe, MAX_LOG_MESSAGE_CHARS);
        self.fields.insert(key.to_string(), Value::String(bounded));
    }
}

impl Visit for JsonlEventVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.insert_sanitized_str(field.name(), value);
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        let key = field.name();
        if is_sensitive_field_key(key) {
            self.fields
                .insert(key.to_string(), Value::String("[REDACTED]".to_string()));
        } else {
            self.fields
                .insert(key.to_string(), Value::Number(value.into()));
        }
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        let key = field.name();
        if is_sensitive_field_key(key) {
            self.fields
                .insert(key.to_string(), Value::String("[REDACTED]".to_string()));
        } else {
            self.fields
                .insert(key.to_string(), Value::Number(value.into()));
        }
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        let key = field.name();
        if is_sensitive_field_key(key) {
            self.fields
                .insert(key.to_string(), Value::String("[REDACTED]".to_string()));
        } else {
            self.fields.insert(key.to_string(), Value::Bool(value));
        }
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.insert_sanitized_str(field.name(), &value.to_string());
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let rendered = format!("{value:?}");
        let unquoted = if field.name() != "message"
            && rendered.starts_with('"')
            && rendered.ends_with('"')
            && rendered.len() >= 2
        {
            &rendered[1..rendered.len() - 1]
        } else {
            rendered.as_str()
        };
        self.insert_sanitized_str(field.name(), unquoted);
    }
}

const PROMOTED_KEYS: &[&str] = &[
    "conn_id",
    "role",
    "req_id",
    "method",
    "workspace_id",
    "session_id",
    "turn_id",
    "duration_ms",
    "error_class",
    "error_code",
];

fn normalize_promoted_key(key: &str) -> Option<&'static str> {
    match key {
        "conn_id" | "connId" => Some("conn_id"),
        "role" => Some("role"),
        "req_id" | "reqId" => Some("req_id"),
        "method" => Some("method"),
        "workspace_id" | "workspaceId" | "workspaceName" => Some("workspace_id"),
        "session_id" | "sessionId" => Some("session_id"),
        "turn_id" | "turnId" => Some("turn_id"),
        "duration_ms" | "durationMs" | "elapsed_ms" | "elapsedMs" => Some("duration_ms"),
        "error_class" | "errorClass" => Some("error_class"),
        "error_code" | "errorCode" => Some("error_code"),
        _ => None,
    }
}

/// Tracing layer emitting redacted structured JSONL lines to a [`DailyJsonlWriter`] or mock `Write`.
pub struct DailyJsonlLogLayer<W> {
    writer: Mutex<W>,
    clock: ClockFn,
}

impl<W> DailyJsonlLogLayer<W> {
    /// Creates a new JSONL tracing layer backed by `writer` and `clock`.
    pub fn new(writer: W, clock: ClockFn) -> Self {
        Self {
            writer: Mutex::new(writer),
            clock,
        }
    }
}

impl<S, W> Layer<S> for DailyJsonlLogLayer<W>
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    W: Write + Send + 'static,
{
    fn on_new_span(
        &self,
        attrs: &tracing::span::Attributes<'_>,
        id: &tracing::span::Id,
        ctx: Context<'_, S>,
    ) {
        if let Some(span) = ctx.span(id) {
            let mut fields = JsonlSpanContext::default();
            attrs.record(&mut JsonlSpanVisitor(&mut fields));
            span.extensions_mut().insert(fields);
        }
    }

    fn on_record(
        &self,
        id: &tracing::span::Id,
        values: &tracing::span::Record<'_>,
        ctx: Context<'_, S>,
    ) {
        if let Some(span) = ctx.span(id) {
            let mut exts = span.extensions_mut();
            if let Some(fields) = exts.get_mut::<JsonlSpanContext>() {
                values.record(&mut JsonlSpanVisitor(fields));
            }
        }
    }

    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let mut visitor = JsonlEventVisitor::default();
        event.record(&mut visitor);

        let mut merged_fields = Map::new();
        let mut leaf_span_name: Option<String> = None;
        if let Some(scope) = ctx.event_scope(event) {
            for span in scope {
                if leaf_span_name.is_none() {
                    leaf_span_name = Some(span.name().to_string());
                }
                let exts = span.extensions();
                if let Some(ctx_fields) = exts.get::<JsonlSpanContext>() {
                    for (k, v) in &ctx_fields.fields {
                        merged_fields.entry(k.clone()).or_insert_with(|| v.clone());
                    }
                }
            }
        }

        for (k, v) in visitor.fields {
            merged_fields.insert(k, v);
        }

        let now_ms = (self.clock)();
        let mut record = Map::new();
        record.insert(
            "ts".to_string(),
            Value::String(format_iso_utc_timestamp(now_ms)),
        );
        record.insert("ts_ms".to_string(), Value::Number(now_ms.into()));
        record.insert(
            "level".to_string(),
            Value::String(level_str(event.metadata().level()).to_string()),
        );
        record.insert(
            "target".to_string(),
            Value::String(event.metadata().target().to_string()),
        );
        record.insert(
            "message".to_string(),
            Value::String(visitor.message.unwrap_or_default()),
        );
        if let Some(span_name) = leaf_span_name {
            record.insert("span".to_string(), Value::String(span_name));
        }

        let mut extra = Map::new();
        for (k, v) in merged_fields {
            if let Some(promoted) = normalize_promoted_key(&k) {
                if !record.contains_key(promoted) {
                    record.insert(promoted.to_string(), v);
                }
            } else if PROMOTED_KEYS.contains(&k.as_str()) {
                record.entry(k).or_insert(v);
            } else {
                extra.insert(k, v);
            }
        }
        if !extra.is_empty() {
            record.insert("fields".to_string(), Value::Object(extra));
        }

        if let Ok(mut encoded) = serde_json::to_vec(&Value::Object(record)) {
            encoded.push(b'\n');
            let mut writer = self.writer.lock();
            drop(writer.write_all(&encoded));
        }
    }
}

/// Synchronously appends a single redacted JSONL event line (`0600`, fail-open) for panic/exit hooks.
pub fn append_daily_jsonl_sync(
    log_dir: &Path,
    now_epoch_ms: i64,
    level: &Level,
    target: &str,
    message: &str,
) -> bool {
    if ensure_private_log_dir(log_dir).is_err() {
        return false;
    }
    let date = format_local_log_date(now_epoch_ms);
    let path = log_dir.join(daily_jsonl_file_name(&date));
    let clean_msg = truncate_str(&redact_log_text(message), MAX_LOG_MESSAGE_CHARS);

    let mut record = Map::new();
    record.insert(
        "ts".to_string(),
        Value::String(format_iso_utc_timestamp(now_epoch_ms)),
    );
    record.insert("ts_ms".to_string(), Value::Number(now_epoch_ms.into()));
    record.insert(
        "level".to_string(),
        Value::String(level_str(level).to_string()),
    );
    record.insert("target".to_string(), Value::String(target.to_string()));
    record.insert("message".to_string(), Value::String(clean_msg));

    let Ok(mut encoded) = serde_json::to_vec(&Value::Object(record)) else {
        return false;
    };
    encoded.push(b'\n');

    let Ok(mut file) = open_append_file(&path) else {
        return false;
    };
    if file.write_all(&encoded).is_err() {
        return false;
    }
    file.flush().is_ok()
}
