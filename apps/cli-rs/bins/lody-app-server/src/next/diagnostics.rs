//! Read-only, allowlisted local diagnostics summary for Desktop Next (`nextDiagnostics`).
//!
//! Exposes only aggregate UI window count and closed-enum event markers from
//! `DiagnosticTracker`. Never returns connection IDs, workspace IDs, user IDs,
//! paths, RPC method names, raw error codes/messages, or event summaries.

use super::{Host, parse, wire};
use lody_app_protocol::next::Error;
use lody_app_protocol::{ActiveConnectionSnapshot, ClientRole, RecentDiagnosticEvent};
use lody_ports::is_local_workspace_id;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const DEFAULT_LIMIT: u16 = 15;
const MAX_LIMIT: u16 = 50;
const WINDOW_MS: i64 = 60 * 60 * 1_000;

/// Optional request fields may be omitted, never sent as `null`.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum DiagnosticsRequest {
    Summary {
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<u16>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DiagnosticCategory {
    Rpc,
    Shutdown,
    Connection,
    DesktopHost,
    Handshake,
    OutboundQueue,
    Dispatch,
    Transport,
    Other,
}

impl DiagnosticCategory {
    fn from_component(component: &str) -> Self {
        match component {
            "rpc" => Self::Rpc,
            "shutdown" => Self::Shutdown,
            "connection" => Self::Connection,
            "desktop_host" => Self::DesktopHost,
            "handshake" => Self::Handshake,
            "outbound_queue" => Self::OutboundQueue,
            "dispatch" => Self::Dispatch,
            "transport" => Self::Transport,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DiagnosticCode {
    RpcError,
    SlowRpc,
    ShutdownDrainTimeout,
    ShutdownBusy,
    ShutdownAccepted,
    ConnectionDropped,
    HostPreempted,
    ConnectionReady,
    AuthRejected,
    BackpressureBusy,
    PayloadTooLarge,
    InFlightLimitExceeded,
    ReadBufferOverflow,
    WireReassemblyRejected,
    WireDecodeRejected,
    Other,
}

impl DiagnosticCode {
    fn from_pair(component: &str, event: &str) -> Self {
        match (component, event) {
            ("rpc", "rpc_error") => Self::RpcError,
            ("rpc", "slow_rpc") => Self::SlowRpc,
            ("shutdown", "shutdown_drain_timeout") => Self::ShutdownDrainTimeout,
            ("shutdown", "shutdown_busy") => Self::ShutdownBusy,
            ("shutdown", "shutdown_accepted") => Self::ShutdownAccepted,
            ("connection", "connection_dropped") => Self::ConnectionDropped,
            ("desktop_host", "host_preempted") => Self::HostPreempted,
            ("handshake", "connection_ready") => Self::ConnectionReady,
            ("handshake", "auth_rejected") => Self::AuthRejected,
            ("outbound_queue", "backpressure_busy") => Self::BackpressureBusy,
            ("outbound_queue", "payload_too_large") => Self::PayloadTooLarge,
            ("dispatch", "in_flight_limit_exceeded") => Self::InFlightLimitExceeded,
            ("transport", "read_buffer_overflow") => Self::ReadBufferOverflow,
            ("transport", "wire_reassembly_rejected") => Self::WireReassemblyRejected,
            ("transport", "wire_decode_rejected") => Self::WireDecodeRejected,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticEventView {
    at_ms: i64,
    category: DiagnosticCategory,
    code: DiagnosticCode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticsSummary {
    op: &'static str,
    active_windows: usize,
    recent_count: usize,
    truncated: bool,
    events: Vec<DiagnosticEventView>,
}

fn parse_limit(limit: Option<u16>) -> Result<usize, Error> {
    let value = limit.unwrap_or(DEFAULT_LIMIT);
    if value == 0 || value > MAX_LIMIT {
        return Err(Error::InvalidRequest);
    }
    Ok(usize::from(value))
}

/// Projects raw tracker snapshots into a closed-set, zero-secret summary.
/// Events are returned newest-first and capped at `limit`.
fn project_summary(
    connections: &[ActiveConnectionSnapshot],
    events: &[RecentDiagnosticEvent],
    workspace: &str,
    connection: &str,
    now_ms: i64,
    limit: usize,
) -> DiagnosticsSummary {
    let active_windows = connections
        .iter()
        .filter(|conn| conn.role == Some(ClientRole::UiClient))
        .count();
    // This ring is shared by all clients. Even event times must not disclose
    // another window's activity or a connected workspace's diagnostics.
    let recent = events.iter().rev().filter(|entry| {
        entry.conn_id.as_deref() == Some(connection)
            && entry
                .workspace_id
                .as_deref()
                .is_none_or(|id| id == workspace)
            && (now_ms.saturating_sub(WINDOW_MS)..=now_ms).contains(&entry.ts_ms)
    });
    let recent_count = recent.clone().count();
    let events = recent
        .take(limit)
        .map(|entry| DiagnosticEventView {
            at_ms: entry.ts_ms.max(0),
            category: DiagnosticCategory::from_component(&entry.component),
            code: DiagnosticCode::from_pair(&entry.component, &entry.event),
        })
        .collect();
    DiagnosticsSummary {
        op: "summary",
        active_windows,
        recent_count,
        truncated: recent_count > limit,
        events,
    }
}

impl Host {
    pub(super) fn diagnostics(&self, data: Value) -> Result<Value, Error> {
        let DiagnosticsRequest::Summary { limit } = parse(data)?;
        let limit = parse_limit(limit)?;
        if !is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let connections = self.server.diagnostics.active_connections(now_ms);
        let events = self.server.diagnostics.recent_events();
        wire(project_summary(
            &connections,
            &events,
            &self.owner.ws.0,
            &self.connection_id,
            now_ms,
            limit,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn conn(conn_id: &str, role: Option<ClientRole>) -> ActiveConnectionSnapshot {
        ActiveConnectionSnapshot {
            conn_id: conn_id.to_string(),
            role,
            connected_ms: 42,
            outbound_queued_bytes: 128,
            last_ack_seq: 9,
        }
    }

    fn event(ts_ms: i64, component: &str, event: &str, summary: &str) -> RecentDiagnosticEvent {
        RecentDiagnosticEvent {
            ts_ms,
            component: component.to_string(),
            event: event.to_string(),
            workspace_id: Some("lw_secret_workspace".to_string()),
            conn_id: Some("conn_secret_123".to_string()),
            error_class: Some("retryable".to_string()),
            code: Some(-32001),
            summary: summary.to_string(),
        }
    }

    #[test]
    fn request_validation_enforces_closed_schema_and_bounds() {
        let DiagnosticsRequest::Summary { limit } =
            parse::<DiagnosticsRequest>(json!({ "op": "summary" })).unwrap();
        assert_eq!(parse_limit(limit).unwrap(), usize::from(DEFAULT_LIMIT));

        let DiagnosticsRequest::Summary { limit } =
            parse::<DiagnosticsRequest>(json!({ "op": "summary", "limit": 50 })).unwrap();
        assert_eq!(parse_limit(limit).unwrap(), usize::from(MAX_LIMIT));

        for bad in [
            json!({ "op": "summary", "limit": 0 }),
            json!({ "op": "summary", "limit": 51 }),
        ] {
            let DiagnosticsRequest::Summary { limit } = parse::<DiagnosticsRequest>(bad).unwrap();
            assert_eq!(parse_limit(limit), Err(Error::InvalidRequest));
        }

        for bad in [
            json!({}),
            json!({ "op": "summary", "limit": null }),
            json!({ "op": "summary", "limit": -1 }),
            json!({ "op": "summary", "extra": true }),
            json!({ "op": "raw" }),
        ] {
            assert_eq!(parse::<DiagnosticsRequest>(bad), Err(Error::InvalidRequest));
        }
    }

    #[test]
    fn summary_counts_only_ui_windows_and_never_leaks_sensitive_fields() {
        let conns = vec![
            conn("conn_ui_secret_a", Some(ClientRole::UiClient)),
            conn("conn_ui_secret_b", Some(ClientRole::UiClient)),
            conn("conn_host_secret", Some(ClientRole::DesktopHost)),
            conn("conn_runner_secret", Some(ClientRole::AgentRunner)),
            conn("conn_pending_secret", None),
        ];
        let mut events = vec![
            event(100, "rpc", "slow_rpc", "/Users/alice/.lody/secret.sqlite"),
            event(
                200,
                "custom_component_token",
                "client/execute_bearer_xyz",
                "Authorization: Bearer super_secret_token",
            ),
            event(
                300,
                "rpc",
                "arbitrary_method_name",
                "raw error body with user_id=usr_999",
            ),
            event(
                -50,
                "transport",
                "wire_decode_rejected",
                "bad payload bytes",
            ),
        ];

        for (ws, conn, ts) in [
            ("lw_other", "conn_secret_123", 400),
            ("lw_secret_workspace", "other_window", 500),
            ("lw_secret_workspace", "conn_secret_123", -WINDOW_MS),
        ] {
            let mut hidden = event(ts, "handshake", "auth_rejected", "sensitive");
            hidden.workspace_id = Some(ws.to_owned());
            hidden.conn_id = Some(conn.to_owned());
            events.push(hidden);
        }
        let summary = project_summary(
            &conns,
            &events,
            "lw_secret_workspace",
            "conn_secret_123",
            600,
            3,
        );
        let value = serde_json::to_value(&summary).unwrap();
        let serialized = serde_json::to_string(&value).unwrap();

        assert_eq!(value["op"], "summary");
        assert_eq!(value["activeWindows"], 2);
        assert_eq!(value["recentCount"], 4);
        assert_eq!(value["truncated"], true);
        assert_eq!(
            value["events"],
            json!([
                { "atMs": 0, "category": "transport", "code": "wire_decode_rejected" },
                { "atMs": 300, "category": "rpc", "code": "other" },
                { "atMs": 200, "category": "other", "code": "other" }
            ])
        );

        for forbidden in [
            "conn_ui_secret_a",
            "conn_ui_secret_b",
            "conn_host_secret",
            "conn_runner_secret",
            "conn_pending_secret",
            "lw_secret_workspace",
            "conn_secret_123",
            "/Users/alice/.lody/secret.sqlite",
            "custom_component_token",
            "client/execute_bearer_xyz",
            "super_secret_token",
            "arbitrary_method_name",
            "raw error body",
            "usr_999",
            "bad payload bytes",
            "-32001",
            "retryable",
        ] {
            assert!(!serialized.contains(forbidden), "leaked: {forbidden}");
        }
    }

    #[test]
    fn summary_respects_default_and_custom_limits_newest_first() {
        let events: Vec<_> = (1..=60)
            .map(|i| event(i * 10, "shutdown", "shutdown_accepted", "ok"))
            .collect();

        let project = |limit| {
            project_summary(
                &[],
                &events,
                "lw_secret_workspace",
                "conn_secret_123",
                600,
                usize::from(limit),
            )
        };
        let default_summary = project(DEFAULT_LIMIT);
        assert_eq!(default_summary.events.len(), 15);
        assert_eq!(default_summary.events[0].at_ms, 600);
        assert_eq!(default_summary.events[14].at_ms, 460);

        let max_summary = project(MAX_LIMIT);
        assert_eq!(max_summary.events.len(), 50);
        assert_eq!(max_summary.events[0].at_ms, 600);
        assert_eq!(max_summary.events[49].at_ms, 110);
    }
}
