use crate::daily_log::{ClockFn, DEFAULT_MAX_FILE_BYTES, DEFAULT_RETENTION_MS};
use crate::parity_trace::PARITY_TRACE_TARGET;
use std::path::PathBuf;

const LODY_TARGETS: &[&str] = &[
    "lody",
    "lody_daemon",
    "lody_entry",
    "lody_runtime",
    "lody_app",
    "lody_kernel",
    "lody_ports",
    "lody_engine",
    "lody_agent",
    "lody_backend",
    "lody_sqlite",
    "lody_worktree",
    "lody_sandbox",
    "lody_wire",
    "lody_telemetry",
];

#[derive(Clone)]
pub struct TelemetryConfig {
    pub level: Option<String>,
    pub trace_enabled: bool,
    pub log_dir: Option<PathBuf>,
    pub stderr_enabled: bool,
    pub trace_events_path: Option<PathBuf>,
    pub now_epoch_ms: Option<ClockFn>,
    pub max_file_bytes: u64,
    pub retention_ms: i64,
}

impl Default for TelemetryConfig {
    fn default() -> Self {
        Self {
            level: None,
            trace_enabled: false,
            log_dir: None,
            stderr_enabled: false,
            trace_events_path: None,
            now_epoch_ms: None,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            retention_ms: DEFAULT_RETENTION_MS,
        }
    }
}

fn build_lody_filter(default_third_party: &str, lody_level: &str) -> String {
    let mut parts = Vec::with_capacity(LODY_TARGETS.len() + 2);
    parts.push(default_third_party.to_string());
    for target in LODY_TARGETS {
        parts.push(format!("{target}={lody_level}"));
    }
    parts.push(format!("{PARITY_TRACE_TARGET}=off"));
    parts.join(",")
}

impl TelemetryConfig {
    pub fn effective_filter(&self) -> String {
        self.effective_stderr_filter()
    }

    pub fn effective_stderr_filter(&self) -> String {
        if self.trace_enabled {
            return build_lody_filter("warn", "trace");
        }
        if let Some(level) = self
            .level
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return format!("{level},{PARITY_TRACE_TARGET}=off");
        }
        build_lody_filter("warn", "info")
    }

    pub fn effective_file_filter(&self) -> String {
        if self.trace_enabled {
            return build_lody_filter("warn", "trace");
        }
        if let Some(level) = self
            .level
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && (level.contains('=') || level.eq_ignore_ascii_case("trace"))
        {
            return format!("{level},{PARITY_TRACE_TARGET}=off");
        }
        build_lody_filter("warn", "debug")
    }
}
