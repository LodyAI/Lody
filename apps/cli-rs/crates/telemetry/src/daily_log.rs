use crate::redact::{redact_log_text, sanitize_log_field};
use chrono::{DateTime, Local, Utc};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use parking_lot::Mutex;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::Context;
use tracing_subscriber::registry::LookupSpan;

pub const DEFAULT_MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
pub const DEFAULT_RETENTION_DAYS: i64 = 7;
pub const DEFAULT_RETENTION_MS: i64 = DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
pub const MAX_LOG_MESSAGE_CHARS: usize = 6_000;

pub type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;

pub fn format_local_log_date(epoch_ms: i64) -> String {
    let dt =
        DateTime::<Utc>::from_timestamp_millis(epoch_ms).unwrap_or(DateTime::<Utc>::UNIX_EPOCH);
    dt.with_timezone(&Local).format("%Y-%m-%d").to_string()
}

pub fn format_iso_utc_timestamp(epoch_ms: i64) -> String {
    let dt =
        DateTime::<Utc>::from_timestamp_millis(epoch_ms).unwrap_or(DateTime::<Utc>::UNIX_EPOCH);
    dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

pub fn parse_daily_log_name(name: &str) -> Option<(String, u32, bool)> {
    let (without_gz, compressed) = match name
        .strip_suffix(".gz")
        .or_else(|| name.strip_suffix(".GZ"))
    {
        Some(stem) => (stem, true),
        None => (name, false),
    };
    let lower = without_gz.to_ascii_lowercase();
    if let Some(idx) = lower.rfind(".log.") {
        let date = &without_gz[..idx];
        let counter_str = &without_gz[idx + 5..];
        if date.is_empty()
            || counter_str.is_empty()
            || !counter_str.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let counter = counter_str.parse::<u32>().ok()?;
        return Some((date.to_string(), counter, compressed));
    }
    if lower.ends_with(".log") {
        let date = &without_gz[..without_gz.len() - 4];
        if date.is_empty() {
            return None;
        }
        return Some((date.to_string(), 0, compressed));
    }
    None
}

pub fn is_managed_log_file_name(name: &str) -> bool {
    if parse_daily_log_name(name).is_some() {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".jsonl") || lower.ends_with(".jsonl.gz") {
        return true;
    }
    if let Some(idx) = lower.rfind(".jsonl.") {
        let after = &lower[idx + 7..];
        let digits = after.strip_suffix(".gz").unwrap_or(after);
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return true;
        }
    }
    if let Some(rest) = lower.strip_prefix("lodyd.jsonl.") {
        return rest.len() == 10
            && rest.as_bytes()[4] == b'-'
            && rest.as_bytes()[7] == b'-'
            && rest
                .bytes()
                .enumerate()
                .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit());
    }
    false
}

pub fn daily_log_file_name(date: &str, index: u32) -> String {
    if index == 0 {
        format!("{date}.log")
    } else {
        format!("{date}.log.{index}")
    }
}

pub fn pick_daily_log_append_name(names: &[String], date: &str) -> (String, u32) {
    let mut best_live: Option<u32> = None;
    let mut best_archived: Option<u32> = None;
    for name in names {
        if let Some((file_date, index, compressed)) = parse_daily_log_name(name)
            && file_date == date
        {
            if compressed {
                best_archived = Some(best_archived.map_or(index, |cur| cur.max(index)));
            } else {
                best_live = Some(best_live.map_or(index, |cur| cur.max(index)));
            }
        }
    }
    if let Some(live_idx) = best_live {
        return (daily_log_file_name(date, live_idx), live_idx);
    }
    if let Some(archived_idx) = best_archived {
        let next_idx = archived_idx.saturating_add(1);
        return (daily_log_file_name(date, next_idx), next_idx);
    }
    (daily_log_file_name(date, 0), 0)
}

fn remove_empty_subdirs(dir: &Path, preserve_root: bool) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            remove_empty_subdirs(&path, false);
        }
    }
    if preserve_root {
        return;
    }
    if let Ok(mut remaining) = fs::read_dir(dir)
        && remaining.next().is_none()
    {
        drop(fs::remove_dir(dir));
    }
}

pub fn cleanup_expired_logs(log_dir: &Path, now_epoch_ms: i64, max_age_ms: i64) -> usize {
    if !log_dir.exists() {
        return 0;
    }
    let cutoff_ms = now_epoch_ms.saturating_sub(max_age_ms);
    let mut removed = 0usize;
    let mut stack = vec![log_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                stack.push(path);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
                continue;
            };
            if !is_managed_log_file_name(&name) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let Ok(modified) = meta.modified() else {
                continue;
            };
            let mtime_ms = match modified.duration_since(UNIX_EPOCH) {
                Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
                Err(_) => 0,
            };
            if mtime_ms <= cutoff_ms && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    remove_empty_subdirs(log_dir, true);
    removed
}

pub(crate) fn open_append_file(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(path, fs::Permissions::from_mode(0o600)));
    }
    Ok(file)
}

pub(crate) fn gzip_and_remove_to(source: &Path, gz_path: &Path) -> io::Result<PathBuf> {
    let tmp_path = PathBuf::from(format!("{}.tmp", gz_path.display()));
    let mut reader = BufReader::new(File::open(source)?);
    let mut tmp_opts = OpenOptions::new();
    tmp_opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        tmp_opts.mode(0o600);
    }
    let tmp_file = tmp_opts.open(&tmp_path)?;
    let mut encoder = GzEncoder::new(BufWriter::new(tmp_file), Compression::default());
    io::copy(&mut reader, &mut encoder)?;
    let mut inner = encoder.finish()?;
    inner.flush()?;
    drop(inner);
    drop(reader);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(
            &tmp_path,
            fs::Permissions::from_mode(0o600),
        ));
    }
    fs::rename(&tmp_path, gz_path)?;
    fs::remove_file(source)?;
    Ok(gz_path.to_path_buf())
}

fn gzip_and_remove(source: &Path) -> io::Result<PathBuf> {
    let gz_path = PathBuf::from(format!("{}.gz", source.display()));
    gzip_and_remove_to(source, &gz_path)
}

struct DailyLogState {
    log_dir: PathBuf,
    max_file_bytes: u64,
    retention_ms: i64,
    clock: ClockFn,
    current_date: String,
    current_index: u32,
    current_path: Option<PathBuf>,
    current_size: u64,
    file: Option<File>,
    cleaned_once: bool,
}

impl DailyLogState {
    fn open_for_date(&mut self, date: &str, now_ms: i64) -> io::Result<()> {
        fs::create_dir_all(&self.log_dir)?;
        if !self.cleaned_once || self.current_date != date {
            cleanup_expired_logs(&self.log_dir, now_ms, self.retention_ms);
            self.cleaned_once = true;
        }
        let mut names = Vec::new();
        if let Ok(entries) = fs::read_dir(&self.log_dir) {
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    names.push(name.to_string());
                }
            }
        }
        let (file_name, index) = pick_daily_log_append_name(&names, date);
        let path = self.log_dir.join(file_name);
        let file = open_append_file(&path)?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        self.current_date = date.to_string();
        self.current_index = index;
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
            drop(gzip_and_remove(&old_path));
        }
        let next_index = self.current_index.saturating_add(1);
        let next_name = daily_log_file_name(&self.current_date, next_index);
        let next_path = self.log_dir.join(next_name);
        let file = open_append_file(&next_path)?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        self.current_index = next_index;
        self.current_path = Some(next_path);
        self.current_size = size;
        self.file = Some(file);
        Ok(())
    }

    fn write_bytes(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let now_ms = (self.clock)();
        let date = format_local_log_date(now_ms);
        if self.file.is_none() || self.current_date != date {
            self.open_for_date(&date, now_ms)?;
        }
        let incoming = buf.len() as u64;
        if self.max_file_bytes > 0
            && self.current_size > 0
            && self.current_size.saturating_add(incoming) > self.max_file_bytes
        {
            self.rotate_current()?;
        }
        if let Some(file) = self.file.as_mut() {
            file.write_all(buf)?;
            self.current_size = self.current_size.saturating_add(incoming);
        }
        Ok(buf.len())
    }

    fn flush_inner(&mut self) -> io::Result<()> {
        if let Some(file) = self.file.as_mut() {
            file.flush()?;
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct DailyLogWriter {
    state: Arc<Mutex<DailyLogState>>,
}

impl DailyLogWriter {
    pub fn new(log_dir: PathBuf, clock: ClockFn, max_file_bytes: u64, retention_ms: i64) -> Self {
        let mut state = DailyLogState {
            log_dir,
            max_file_bytes,
            retention_ms,
            clock: Arc::clone(&clock),
            current_date: String::new(),
            current_index: 0,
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

impl Write for DailyLogWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.state.lock().write_bytes(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.state.lock().flush_inner()
    }
}

#[derive(Default)]
struct SpanContextFields {
    workspace_id: Option<String>,
    session_id: Option<String>,
}

#[derive(Default)]
struct EventLineVisitor {
    message: Option<String>,
    workspace_id: Option<String>,
    session_id: Option<String>,
    fields: Vec<(String, String)>,
}

impl EventLineVisitor {
    fn push_field(&mut self, name: &str, value: String) {
        match name {
            "message" => self.message = Some(value),
            "workspace_id" | "workspaceId" | "workspaceName" => {
                if !value.is_empty() {
                    self.workspace_id = Some(value);
                }
            }
            "session_id" | "sessionId" => {
                if !value.is_empty() {
                    self.session_id = Some(value);
                }
            }
            _ => {
                if !value.is_empty() {
                    self.fields.push((name.to_string(), value));
                }
            }
        }
    }
}

impl Visit for EventLineVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.push_field(field.name(), value.to_string());
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.push_field(field.name(), value.to_string());
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.push_field(field.name(), value.to_string());
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.push_field(field.name(), value.to_string());
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.push_field(field.name(), value.to_string());
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.push_field(field.name(), format!("{value:?}"));
    }
}

struct SpanFieldVisitor<'a>(&'a mut SpanContextFields);

impl Visit for SpanFieldVisitor<'_> {
    fn record_str(&mut self, field: &Field, value: &str) {
        match field.name() {
            "workspace_id" | "workspaceId" | "workspaceName" if !value.is_empty() => {
                self.0.workspace_id = Some(value.to_string());
            }
            "session_id" | "sessionId" if !value.is_empty() => {
                self.0.session_id = Some(value.to_string());
            }
            _ => {}
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let rendered = format!("{value:?}");
        let trimmed = rendered.trim_matches('"');
        if trimmed.is_empty() {
            return;
        }
        match field.name() {
            "workspace_id" | "workspaceId" | "workspaceName" => {
                self.0.workspace_id = Some(trimmed.to_string());
            }
            "session_id" | "sessionId" => {
                self.0.session_id = Some(trimmed.to_string());
            }
            _ => {}
        }
    }
}

fn format_level(level: &Level) -> &'static str {
    match *level {
        Level::ERROR => "ERROR",
        Level::WARN => "WARN",
        Level::INFO => "INFO",
        Level::DEBUG => "DEBUG",
        Level::TRACE => "TRACE",
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}…[truncated {} chars]", total - max_chars)
}

pub fn format_daily_log_line(
    epoch_ms: i64,
    level: &Level,
    workspace_id: Option<&str>,
    session_id: Option<&str>,
    scope: &str,
    body: &str,
) -> String {
    let ts = format_iso_utc_timestamp(epoch_ms);
    let level_tag = format_level(level);
    let redacted = redact_log_text(body);
    let sanitized = redacted.replace('\r', "");
    let bounded = truncate_chars(&sanitized, MAX_LOG_MESSAGE_CHARS);

    let mut line = String::with_capacity(bounded.len() + 96);
    line.push_str(&ts);
    line.push_str(" [");
    line.push_str(level_tag);
    line.push(']');
    if let Some(ws) = workspace_id.filter(|s| !s.is_empty()) {
        line.push_str(" [W:");
        line.push_str(ws);
        line.push(']');
    }
    if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
        line.push_str(" [S-");
        line.push_str(sid);
        line.push(']');
    }
    if !scope.is_empty() {
        line.push_str(" [");
        line.push_str(scope);
        line.push(']');
    }
    if !bounded.is_empty() {
        line.push(' ');
        line.push_str(&bounded);
    }
    line.push('\n');
    line
}

pub fn append_daily_log_sync(
    log_dir: &Path,
    now_epoch_ms: i64,
    level: &Level,
    scope: &str,
    message: &str,
) -> bool {
    if fs::create_dir_all(log_dir).is_err() {
        return false;
    }
    let date = format_local_log_date(now_epoch_ms);
    let mut names = Vec::new();
    if let Ok(entries) = fs::read_dir(log_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                names.push(name.to_string());
            }
        }
    }
    let (file_name, _) = pick_daily_log_append_name(&names, &date);
    let path = log_dir.join(file_name);
    let line = format_daily_log_line(now_epoch_ms, level, None, None, scope, message);
    let Ok(mut file) = open_append_file(&path) else {
        return false;
    };
    if file.write_all(line.as_bytes()).is_err() {
        return false;
    }
    file.flush().is_ok()
}

pub struct DailyTextLogLayer<W> {
    writer: Mutex<W>,
    clock: ClockFn,
}

impl<W> DailyTextLogLayer<W> {
    pub fn new(writer: W, clock: ClockFn) -> Self {
        Self {
            writer: Mutex::new(writer),
            clock,
        }
    }
}

impl<S, W> Layer<S> for DailyTextLogLayer<W>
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
            let mut fields = SpanContextFields::default();
            attrs.record(&mut SpanFieldVisitor(&mut fields));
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
            if let Some(fields) = exts.get_mut::<SpanContextFields>() {
                values.record(&mut SpanFieldVisitor(fields));
            }
        }
    }

    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let mut visitor = EventLineVisitor::default();
        event.record(&mut visitor);

        let mut workspace_id = visitor.workspace_id;
        let mut session_id = visitor.session_id;
        if let Some(scope) = ctx.event_scope(event) {
            for span in scope {
                let exts = span.extensions();
                if let Some(fields) = exts.get::<SpanContextFields>() {
                    if workspace_id.is_none() {
                        workspace_id.clone_from(&fields.workspace_id);
                    }
                    if session_id.is_none() {
                        session_id.clone_from(&fields.session_id);
                    }
                }
            }
        }

        let mut body = visitor.message.unwrap_or_default();
        for (key, value) in visitor.fields {
            if !body.is_empty() {
                body.push(' ');
            }
            let safe_value = sanitize_log_field(&key, &value);
            body.push_str(&key);
            body.push('=');
            body.push_str(&safe_value);
        }

        let now_ms = (self.clock)();
        let line = format_daily_log_line(
            now_ms,
            event.metadata().level(),
            workspace_id.as_deref(),
            session_id.as_deref(),
            event.metadata().target(),
            &body,
        );

        let mut writer = self.writer.lock();
        drop(writer.write_all(line.as_bytes()));
    }
}

pub fn read_gunzip_bounded(bytes: &[u8], max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut decoder = GzDecoder::new(bytes).take(max_bytes.saturating_add(1) as u64);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out)?;
    if out.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "gzip payload exceeds size limit",
        ));
    }
    Ok(out)
}

pub fn collect_bug_report_logs(
    log_dir: &Path,
    now_epoch_ms: i64,
    max_bytes_per_day: usize,
) -> Vec<(String, String, bool)> {
    const MAX_ARCHIVE_BYTES: usize = 32 * 1024 * 1024;
    let Ok(entries) = fs::read_dir(log_dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let Some((date, index, compressed)) = parse_daily_log_name(&name) else {
            continue;
        };
        let path = entry.path();
        let mtime = fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        files.push((date, index, compressed, mtime, name, path));
    }
    let dates = [
        format_local_log_date(now_epoch_ms.saturating_sub(86_400_000)),
        format_local_log_date(now_epoch_ms),
    ];
    let mut parts = Vec::new();
    for day in dates {
        let mut day_files: Vec<_> = files.iter().filter(|f| f.0 == day).collect();
        day_files.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| a.2.cmp(&b.2))
                .then_with(|| b.3.cmp(&a.3))
        });
        let mut day_parts = Vec::new();
        let mut remaining = max_bytes_per_day;
        for f in day_files {
            if remaining == 0 {
                break;
            }
            let Ok(raw_bytes) = fs::read(&f.5) else {
                continue;
            };
            let content_bytes = if f.2 {
                let Ok(decoded) = read_gunzip_bounded(&raw_bytes, MAX_ARCHIVE_BYTES) else {
                    continue;
                };
                decoded
            } else {
                raw_bytes
            };
            let (slice, truncated) = if content_bytes.len() <= remaining {
                (&content_bytes[..], false)
            } else {
                (&content_bytes[content_bytes.len() - remaining..], true)
            };
            let text = String::from_utf8_lossy(slice).into_owned();
            remaining = remaining.saturating_sub(text.len());
            day_parts.push((f.4.clone(), text, truncated));
        }
        day_parts.reverse();
        parts.extend(day_parts);
    }
    parts
}
