use std::path::PathBuf;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TelemetryConfig {
    pub level: Option<String>,
    pub trace_enabled: bool,
    pub log_dir: Option<PathBuf>,
    pub stderr_enabled: bool,
    pub trace_events_path: Option<PathBuf>,
}

impl TelemetryConfig {
    pub fn effective_filter(&self) -> String {
        if self.trace_enabled {
            return "trace".to_string();
        }
        if let Some(level) = self.level.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return level.to_string();
        }
        "info".to_string()
    }
}
