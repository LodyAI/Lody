use crate::queue::OutboundQueue;
use lody_app_protocol::{
    ActiveConnectionSnapshot, ClientRole, RecentDiagnosticEvent, SyncLogFileEntry, error_codes,
};
use lody_ports::{ClockPort, PortError};
use lody_telemetry::{ErrorClass, redact_log_text};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

/// Maximum bounded diagnostic events retained in memory for `daemon/debug-snapshot`.
pub const MAX_RECENT_DIAGNOSTIC_EVENTS: usize = 100;

/// Latency threshold at which a completed RPC is promoted to a structured `warn` and
/// recorded in `DiagnosticTracker` so `daemon/debug-snapshot` surfaces slow calls.
pub const SLOW_RPC_WARN_MS: u64 = 1_000;

/// Retention window (7 days) for listing recent sync-log files in `daemon/debug-snapshot`.
pub const SYNC_LOG_RECENT_WINDOW_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const MAX_DIAGNOSTIC_SUMMARY_CHARS: usize = 512;

struct RegisteredConnection {
    conn_id: String,
    role: Option<ClientRole>,
    connected_at_ms: i64,
    outbound: Arc<OutboundQueue>,
}

/// Bounded in-memory tracker for active connections and recent non-secret diagnostic events.
pub struct DiagnosticTracker {
    started_at_ms: i64,
    connections: Mutex<HashMap<String, RegisteredConnection>>,
    recent_events: Mutex<VecDeque<RecentDiagnosticEvent>>,
}

impl DiagnosticTracker {
    /// Creates a diagnostic tracker anchored at `started_at_ms`.
    pub fn new(started_at_ms: i64) -> Self {
        Self {
            started_at_ms,
            connections: Mutex::new(HashMap::new()),
            recent_events: Mutex::new(VecDeque::with_capacity(MAX_RECENT_DIAGNOSTIC_EVENTS)),
        }
    }

    /// Returns server uptime in milliseconds relative to `now_ms`.
    pub fn uptime_ms(&self, now_ms: i64) -> u64 {
        u64::try_from(now_ms.saturating_sub(self.started_at_ms).max(0)).unwrap_or(0)
    }

    /// Registers a newly accepted transport connection before handshake completion.
    pub fn register_connection(
        &self,
        conn_id: String,
        connected_at_ms: i64,
        outbound: Arc<OutboundQueue>,
    ) {
        self.connections.lock().insert(
            conn_id.clone(),
            RegisteredConnection {
                conn_id,
                role: None,
                connected_at_ms,
                outbound,
            },
        );
    }

    /// Updates the bound [`ClientRole`] once handshake reaches `Ready`.
    pub fn set_connection_role(&self, conn_id: &str, role: ClientRole) {
        if let Some(entry) = self.connections.lock().get_mut(conn_id) {
            entry.role = Some(role);
        }
    }

    /// Re-keys an active connection slot when resuming an existing `connection_id`.
    pub fn rename_connection(&self, old_conn_id: &str, new_conn_id: String) {
        let mut guard = self.connections.lock();
        if let Some(mut entry) = guard.remove(old_conn_id) {
            entry.conn_id = new_conn_id.clone();
            guard.insert(new_conn_id, entry);
        }
    }

    /// Removes a connection slot upon disconnect.
    pub fn unregister_connection(&self, conn_id: &str) {
        self.connections.lock().remove(conn_id);
    }

    /// Returns a deterministic snapshot of all currently active connections.
    pub fn active_connections(&self, now_ms: i64) -> Vec<ActiveConnectionSnapshot> {
        let guard = self.connections.lock();
        let mut out: Vec<ActiveConnectionSnapshot> = guard
            .values()
            .map(|conn| ActiveConnectionSnapshot {
                conn_id: conn.conn_id.clone(),
                role: conn.role,
                connected_ms: u64::try_from(now_ms.saturating_sub(conn.connected_at_ms).max(0))
                    .unwrap_or(0),
                outbound_queued_bytes: conn.outbound.queued_bytes(),
                last_ack_seq: conn.outbound.last_ack_seq(),
            })
            .collect();
        out.sort_by(|a, b| a.conn_id.cmp(&b.conn_id));
        out
    }

    /// Appends a non-secret diagnostic event into the bounded 100-entry ring buffer.
    #[allow(clippy::too_many_arguments)]
    pub fn record_event(
        &self,
        ts_ms: i64,
        component: &str,
        event: &str,
        workspace_id: Option<&str>,
        conn_id: Option<&str>,
        error_class: Option<ErrorClass>,
        code: Option<i64>,
        summary: &str,
    ) {
        let redacted = redact_log_text(summary);
        let bounded_summary = truncate_chars(&redacted, MAX_DIAGNOSTIC_SUMMARY_CHARS);
        let entry = RecentDiagnosticEvent {
            ts_ms,
            component: component.to_string(),
            event: event.to_string(),
            workspace_id: workspace_id
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            conn_id: conn_id.filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            error_class: error_class.map(|c| c.as_str().to_string()),
            code,
            summary: bounded_summary,
        };
        let mut guard = self.recent_events.lock();
        if guard.len() >= MAX_RECENT_DIAGNOSTIC_EVENTS {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    /// Returns a snapshot of recent diagnostic events in chronological order.
    pub fn recent_events(&self) -> Vec<RecentDiagnosticEvent> {
        self.recent_events.lock().iter().cloned().collect()
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}...")
}

/// Converts `lody_ports::ErrorClass` from the single-source error map into `lody_telemetry::ErrorClass`.
pub fn telemetry_error_class(class: lody_ports::ErrorClass) -> ErrorClass {
    match class {
        lody_ports::ErrorClass::Retryable => ErrorClass::Retryable,
        lody_ports::ErrorClass::Actionable => ErrorClass::Actionable,
        lody_ports::ErrorClass::Invariant => ErrorClass::Invariant,
    }
}

/// Derives diagnostic [`ErrorClass`] directly from [`PortError::code`] via `lody_ports::error_map`.
pub fn port_error_class(err: &PortError) -> ErrorClass {
    telemetry_error_class(err.code().log_class())
}

/// Maps wire-only JSON-RPC 2.0 protocol error codes (e.g., parse error, busy, payload too large)
/// into `retryable | actionable | invariant` when no `PortError` exists.
pub fn rpc_protocol_error_class(code: i64) -> ErrorClass {
    match code {
        error_codes::BUSY | error_codes::TIMEOUT | error_codes::UNAVAILABLE => {
            ErrorClass::Retryable
        }
        error_codes::INTERNAL_ERROR => ErrorClass::Invariant,
        _ => ErrorClass::Actionable,
    }
}

/// Builds the canonical JSON-RPC `error.data` payload `{ code, retryAfterMs? }` for a [`PortError`].
pub fn port_error_data(err: &PortError) -> Value {
    let mut map = serde_json::Map::new();
    map.insert(
        "code".to_string(),
        Value::String(err.code().as_str().to_string()),
    );
    if let Some(retry_after_ms) = err.retry_after_ms() {
        map.insert("retryAfterMs".to_string(), json!(retry_after_ms));
    }
    Value::Object(map)
}

/// Emits a structured warning log and diagnostic ring-buffer event for an RPC failure.
#[allow(clippy::too_many_arguments)]
pub fn emit_rpc_error_diagnostic(
    diagnostics: &DiagnosticTracker,
    clock: &dyn ClockPort,
    connection_id: &str,
    role: Option<ClientRole>,
    req_id: &str,
    method: &str,
    workspace_id: Option<&str>,
    start_ms: i64,
    error_class: ErrorClass,
    error_code: i64,
    summary: &str,
) {
    emit_rpc_error_diagnostic_with_op(
        diagnostics,
        clock,
        connection_id,
        role,
        req_id,
        method,
        None,
        workspace_id,
        None,
        start_ms,
        error_class,
        error_code,
        summary,
    );
}

/// Emits a structured warning log and diagnostic ring-buffer event for an RPC failure,
/// attaching optional sub-operation (`op`) and `session_id` context for multiplexed methods
/// such as `client/execute`.
#[allow(clippy::too_many_arguments)]
pub fn emit_rpc_error_diagnostic_with_op(
    diagnostics: &DiagnosticTracker,
    clock: &dyn ClockPort,
    connection_id: &str,
    role: Option<ClientRole>,
    req_id: &str,
    method: &str,
    op: Option<&str>,
    workspace_id: Option<&str>,
    session_id: Option<&str>,
    start_ms: i64,
    error_class: ErrorClass,
    error_code: i64,
    summary: &str,
) {
    let now_ms = clock.now_epoch_ms().as_i64();
    let duration_ms = u64::try_from(now_ms.saturating_sub(start_ms).max(0)).unwrap_or(0);
    let role_str = role.map_or("unknown", ClientRole::as_str);
    let op_str = op.unwrap_or("");
    let sid_str = session_id.unwrap_or("");
    lody_telemetry::tracing::warn!(
        conn_id = %connection_id,
        role = role_str,
        req_id = %req_id,
        method = %method,
        op = op_str,
        workspace_id = workspace_id.unwrap_or(""),
        session_id = sid_str,
        duration_ms,
        error_class = error_class.as_str(),
        error_code,
        error = %redact_log_text(summary),
        "rpc failed"
    );
    let diag_summary = if op_str.is_empty() {
        format!("{method}: {summary}")
    } else {
        format!("{method} ({op_str}): {summary}")
    };
    diagnostics.record_event(
        now_ms,
        "rpc",
        "rpc_error",
        workspace_id,
        Some(connection_id),
        Some(error_class),
        Some(error_code),
        &diag_summary,
    );
}

/// Emits a structured warning log and diagnostic ring-buffer event for a slow completed RPC.
#[allow(clippy::too_many_arguments)]
pub fn emit_slow_rpc_diagnostic(
    diagnostics: &DiagnosticTracker,
    now_ms: i64,
    connection_id: &str,
    role: ClientRole,
    req_id: &str,
    method: &str,
    op: Option<&str>,
    workspace_id: Option<&str>,
    session_id: Option<&str>,
    duration_ms: u64,
) {
    let op_str = op.unwrap_or("");
    let sid_str = session_id.unwrap_or("");
    lody_telemetry::tracing::warn!(
        conn_id = %connection_id,
        role = role.as_str(),
        req_id = %req_id,
        method = %method,
        op = op_str,
        workspace_id = workspace_id.unwrap_or(""),
        session_id = sid_str,
        duration_ms,
        "slow rpc completed"
    );
    let diag_summary = if op_str.is_empty() {
        format!("{method} took {duration_ms}ms")
    } else {
        format!("{method} ({op_str}) took {duration_ms}ms")
    };
    diagnostics.record_event(
        now_ms,
        "rpc",
        "slow_rpc",
        workspace_id,
        Some(connection_id),
        None,
        None,
        &diag_summary,
    );
}

/// Lists `.jsonl` / `.jsonl.zst` files in `sync_log_dir` modified within the last 7 days.
pub fn collect_recent_sync_logs(sync_log_dir: &Path, now_ms: i64) -> Vec<SyncLogFileEntry> {
    let Ok(entries) = fs::read_dir(sync_log_dir) else {
        return Vec::new();
    };
    let cutoff_ms = now_ms.saturating_sub(SYNC_LOG_RECENT_WINDOW_MS);
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".jsonl") && !lower.ends_with(".jsonl.zst") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        if modified_ms < cutoff_ms {
            continue;
        }
        files.push(SyncLogFileEntry {
            name,
            size_bytes: meta.len(),
            modified_ms,
        });
    }
    files.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.name.cmp(&b.name))
    });
    files
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{ErrorCode, PortError};

    #[test]
    fn port_error_class_uses_error_code_not_rpc_integer_guessing() {
        let cap = PortError::with_code(ErrorCode::CapabilityUnavailable, "missing binary");
        let upstream = PortError::with_code(ErrorCode::UpstreamUnavailable, "503 bad gateway");
        assert_eq!(cap.code().app_rpc_code(), upstream.code().app_rpc_code());
        assert_eq!(port_error_class(&cap), ErrorClass::Actionable);
        assert_eq!(port_error_class(&upstream), ErrorClass::Retryable);

        let not_found = PortError::with_code(ErrorCode::NotFound, "missing");
        assert_eq!(port_error_class(&not_found), ErrorClass::Actionable);
        assert_eq!(
            rpc_protocol_error_class(not_found.code().app_rpc_code()),
            ErrorClass::Actionable
        );

        let internal = PortError::with_code(ErrorCode::Internal, "boom");
        assert_eq!(port_error_class(&internal), ErrorClass::Invariant);
    }
}
