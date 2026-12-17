use crate::daily_log::{ClockFn, DEFAULT_RETENTION_MS};
use crate::jsonl_log::DEFAULT_JSONL_MAX_FILE_BYTES;
use crate::parity_trace::PARITY_TRACE_TARGET;
use std::path::PathBuf;
use tracing_subscriber::filter::{Directive, EnvFilter};

const LODY_TARGETS: &[&str] = &[
    "lody",
    "lody_daemon",
    "lody_app_server",
    "lody_app_protocol",
    "lody_entry",
    "lody_runtime",
    "lody_app",
    "lody_kernel",
    "lody_ports",
    "lody_engine",
    "lody_agent",
    "lody_backend",
    "lody_client",
    "lody_core",
    "lody_env",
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
    pub jsonl_enabled: bool,
    pub text_log_enabled: bool,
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
            jsonl_enabled: true,
            text_log_enabled: false,
            trace_events_path: None,
            now_epoch_ms: None,
            max_file_bytes: DEFAULT_JSONL_MAX_FILE_BYTES,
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

fn is_bare_level(spec: &str) -> bool {
    matches!(
        spec.to_ascii_lowercase().as_str(),
        "trace" | "debug" | "info" | "warn" | "error" | "off"
    )
}

fn format_explicit_filter(raw: &str) -> String {
    let trimmed = raw.trim();
    if is_bare_level(trimmed) {
        build_lody_filter("warn", &trimmed.to_ascii_lowercase())
    } else {
        format!("{trimmed},{PARITY_TRACE_TARGET}=off")
    }
}

fn non_empty_env_filter(var_name: &str) -> Option<EnvFilter> {
    let filter = EnvFilter::try_from_env(var_name).ok()?;
    if filter.to_string().trim().is_empty() {
        return None;
    }
    let parity_off: Option<Directive> = format!("{PARITY_TRACE_TARGET}=off").parse().ok();
    Some(match parity_off {
        Some(dir) => filter.add_directive(dir),
        None => filter,
    })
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
            return format_explicit_filter(level);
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

    /// Resolves stderr `EnvFilter` respecting precedence:
    /// `--log-level`/`LODY_LOG_LEVEL` > `LODY_LOG` > `RUST_LOG` > default `info`.
    pub fn build_stderr_env_filter(&self) -> EnvFilter {
        if self.trace_enabled {
            return EnvFilter::try_new(build_lody_filter("warn", "trace"))
                .unwrap_or_else(|_| EnvFilter::new("warn,lody=trace"));
        }
        if let Some(level) = self
            .level
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let spec = format_explicit_filter(level);
            if let Ok(filter) = EnvFilter::try_new(&spec) {
                return filter;
            }
        }
        if let Some(env_filter) = non_empty_env_filter("LODY_LOG") {
            return env_filter;
        }
        if let Some(env_filter) = non_empty_env_filter("RUST_LOG") {
            return env_filter;
        }
        EnvFilter::try_new(self.effective_stderr_filter())
            .unwrap_or_else(|_| EnvFilter::new("warn,lody=info"))
    }

    /// Resolves file `EnvFilter` respecting precedence:
    /// `trace_enabled` > explicit filter directive > `LODY_LOG` > `RUST_LOG` > default `debug`.
    pub fn build_file_env_filter(&self) -> EnvFilter {
        if self.trace_enabled {
            return EnvFilter::try_new(build_lody_filter("warn", "trace"))
                .unwrap_or_else(|_| EnvFilter::new("warn,lody=trace"));
        }
        if let Some(level) = self
            .level
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && (level.contains('=') || level.eq_ignore_ascii_case("trace"))
            && let Ok(filter) = EnvFilter::try_new(format!("{level},{PARITY_TRACE_TARGET}=off"))
        {
            return filter;
        }
        if let Some(env_filter) = non_empty_env_filter("LODY_LOG") {
            return env_filter;
        }
        if let Some(env_filter) = non_empty_env_filter("RUST_LOG") {
            return env_filter;
        }
        EnvFilter::try_new(self.effective_file_filter())
            .unwrap_or_else(|_| EnvFilter::new("warn,lody=debug"))
    }
}
