#![forbid(unsafe_code)]

pub mod config;
pub mod fields;
pub mod init;
pub mod observe;
pub mod parity_trace;
pub mod redact;

pub use config::TelemetryConfig;
pub use fields::{
    ACP_SESSION_ID, ELAPSED_MS, ERROR_CODE, MACHINE_ID, OP, PHASE, ROOM, SESSION_ID, TURN_ID,
    WORKSPACE_ID, acp_span, cloud_sync_span, data_plane_span, ipc_span, monitor_span,
    session_turn_span,
};
pub use init::{TelemetryGuard, init_telemetry};
pub use observe::{ResultObserveExt, ResultOpaqueObserveExt};
pub use parity_trace::{PARITY_TRACE_TARGET, ParityTraceEvent, ParityTraceLayer, emit_parity_event};
pub use redact::{Redacted, redact_url_query};
pub use tracing;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tracing_subscriber::layer::SubscriberExt;

    #[test]
    fn redacted_wrapper_never_leaks_inner_secret_and_url_query_redacts_values() {
        let secret = Redacted::new("sk-live-super-secret-token-987654321");
        let debug_str = format!("{secret:?}");
        let display_str = format!("{secret}");
        assert_eq!(debug_str, "[REDACTED]");
        assert_eq!(display_str, "[REDACTED]");
        assert!(!debug_str.contains("super-secret"));
        assert!(!display_str.contains("super-secret"));
        assert_eq!(secret.expose(), &"sk-live-super-secret-token-987654321");

        let url = "https://user:pass@api.example.com/v1/stream?token=secret123&room=meta#frag";
        let redacted = redact_url_query(url);
        assert_eq!(
            redacted,
            "https://[REDACTED]@api.example.com/v1/stream?token=[REDACTED]&room=[REDACTED]#frag"
        );
        assert!(!redacted.contains("secret123"));
        assert!(!redacted.contains("pass"));
    }

    #[test]
    fn parity_trace_layer_writes_valid_ndjson_lines_for_emitted_events() {
        let temp = tempfile::tempdir().expect("tempdir");
        let trace_path = temp.path().join("trace").join("events.ndjson");
        let layer = ParityTraceLayer::open(&trace_path).expect("open parity trace layer");
        let subscriber = tracing_subscriber::registry().with(layer);

        tracing::subscriber::with_default(subscriber, || {
            tracing::info!("unrelated log line should not be written");
            emit_parity_event(&ParityTraceEvent::DaemonStarted {
                machine_id: "m_test_1".to_string(),
                version: "0.1.0".to_string(),
                pid: 4242,
            });
            emit_parity_event(&ParityTraceEvent::TurnAdmitted {
                workspace_id: "ws_1".to_string(),
                session_id: "sess_1".to_string(),
                turn_id: "turn_1".to_string(),
            });
        });

        let raw = fs::read_to_string(&trace_path).expect("read trace file");
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), 2);

        let first: ParityTraceEvent = serde_json::from_str(lines[0]).expect("parse line 0");
        assert_eq!(
            first,
            ParityTraceEvent::DaemonStarted {
                machine_id: "m_test_1".to_string(),
                version: "0.1.0".to_string(),
                pid: 4242,
            }
        );

        let second: ParityTraceEvent = serde_json::from_str(lines[1]).expect("parse line 1");
        assert_eq!(
            second,
            ParityTraceEvent::TurnAdmitted {
                workspace_id: "ws_1".to_string(),
                session_id: "sess_1".to_string(),
                turn_id: "turn_1".to_string(),
            }
        );
    }
}
