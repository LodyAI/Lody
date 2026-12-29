#![forbid(unsafe_code)]

pub mod config;
pub mod daily_log;
pub mod fields;
pub mod init;
pub mod jsonl_log;
pub mod observe;
pub mod parity_trace;
pub mod redact;

pub use config::TelemetryConfig;
pub use daily_log::{
    ClockFn, DEFAULT_MAX_FILE_BYTES, DEFAULT_RETENTION_DAYS, DEFAULT_RETENTION_MS, DailyLogWriter,
    DailyTextLogLayer, MAX_LOG_MESSAGE_CHARS, append_daily_log_sync, cleanup_expired_logs,
    collect_bug_report_logs, daily_log_file_name, format_daily_log_line, format_iso_utc_timestamp,
    format_local_log_date, is_managed_log_file_name, parse_daily_log_name,
    pick_daily_log_append_name, read_gunzip_bounded,
};
pub use fields::{
    ACP_SESSION_ID, CONN_ID, DURATION_MS, ELAPSED_MS, ERROR_CLASS, ERROR_CODE, ErrorClass,
    MACHINE_ID, METHOD, OP, PHASE, REQ_ID, ROLE, ROOM, SESSION_ID, TURN_ID, WORKSPACE_ID, acp_span,
    cloud_sync_span, data_plane_span, ipc_span, monitor_span, session_turn_span,
};
pub use init::{TelemetryGuard, init_telemetry};
pub use jsonl_log::{
    DEFAULT_JSONL_MAX_FILE_BYTES, DailyJsonlLogLayer, DailyJsonlWriter, append_daily_jsonl_sync,
    daily_jsonl_file_name,
};
pub use observe::{ResultObserveExt, ResultOpaqueObserveExt};
pub use parity_trace::{
    PARITY_TRACE_TARGET, ParityTraceEvent, ParityTraceLayer, emit_parity_event,
};
pub use redact::{
    Redacted, assert_redacted_line_safe, is_sensitive_field_key, redact_log_text, redact_url_query,
    sanitize_log_field,
};
pub use serde;
pub use serde_json;
pub use tracing;

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::fs::{self, File};
    use std::io::{Read, Write};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::time::{Duration, UNIX_EPOCH};
    use tracing_subscriber::Layer;
    use tracing_subscriber::filter::EnvFilter;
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

        let free_text = "Authorization: Bearer super_secret_token_xyz url=https://api.lody.ai?api_key=abc12345&ok=1";
        let redacted_text = redact_log_text(free_text);
        assert!(redacted_text.contains("Bearer [REDACTED]"));
        assert!(redacted_text.contains("api_key=[REDACTED]"));
        assert!(redacted_text.contains("&ok=1"));
        assert!(!redacted_text.contains("super_secret_token_xyz"));
        assert!(!redacted_text.contains("abc12345"));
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

    #[test]
    fn daily_text_log_writes_unified_format_filters_noise_and_rotates_with_gzip() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_dir = temp.path().join("logs");
        let base_ms: i64 = 1_796_467_200_000;
        let now_ms = Arc::new(AtomicI64::new(base_ms));
        let clock: ClockFn = {
            let now = Arc::clone(&now_ms);
            Arc::new(move || now.load(Ordering::SeqCst))
        };

        let writer = DailyLogWriter::new(
            log_dir.clone(),
            Arc::clone(&clock),
            320,
            DEFAULT_RETENTION_MS,
        );
        let cfg = TelemetryConfig::default();
        let file_filter = EnvFilter::try_new(cfg.effective_file_filter()).expect("file filter");
        let layer = DailyTextLogLayer::new(writer, Arc::clone(&clock)).with_filter(file_filter);
        let subscriber = tracing_subscriber::registry().with(layer);

        let date_day1 = format_local_log_date(base_ms);
        let day2_ms = base_ms + 24 * 60 * 60 * 1000;
        let date_day2 = format_local_log_date(day2_ms);

        tracing::subscriber::with_default(subscriber, || {
            let span = session_turn_span("ws-alpha", "sess-42", "turn-7");
            let _enter = span.enter();
            emit_parity_event(&ParityTraceEvent::DaemonStarted {
                machine_id: "m-1".to_string(),
                version: "0.1.0".to_string(),
                pid: 99,
            });
            emit_parity_event(&ParityTraceEvent::PresencePublished {
                workspace_id: "ws-alpha".to_string(),
                machine_id: "m-1".to_string(),
                online: true,
            });
            emit_parity_event(&ParityTraceEvent::MonitorSnapshotPublished {
                workspace_id: "ws-alpha".to_string(),
                machine_id: "m-1".to_string(),
                source: "local".to_string(),
            });
            tracing::debug!(target: "hyper_util::client", "third-party noisy debug must be filtered");
            tracing::debug!(
                target: "lody_backend::cloud_bridge",
                "reconnecting with Authorization: Bearer secret_token_123456"
            );
            Err::<(), &str>("synthetic debug observe failure").log_debug_if_err("test.observe_dbg");
            emit_parity_event(&ParityTraceEvent::TurnAdmitted {
                workspace_id: "ws-alpha".to_string(),
                session_id: "sess-42".to_string(),
                turn_id: "turn-7".to_string(),
            });

            now_ms.store(day2_ms, Ordering::SeqCst);
            tracing::info!(target: "lody_daemon::lifecycle", "day two checkpoint");
        });

        let gz_day1 = log_dir.join(format!("{date_day1}.log.gz"));
        let rotated_day1 = log_dir.join(format!("{date_day1}.log.1"));
        let day2_file = log_dir.join(format!("{date_day2}.log"));

        assert!(
            gz_day1.exists(),
            "expected size-rotated gzip archive {gz_day1:?}"
        );
        assert!(
            rotated_day1.exists(),
            "expected live rotated file {rotated_day1:?}"
        );
        assert!(day2_file.exists(), "expected next-day file {day2_file:?}");

        let mut decoder = GzDecoder::new(File::open(&gz_day1).expect("open gz"));
        let mut archived_text = String::new();
        decoder.read_to_string(&mut archived_text).expect("gunzip");
        let rotated_text = fs::read_to_string(&rotated_day1).expect("read .log.1");
        let combined_day1 = format!("{archived_text}{rotated_text}");

        assert!(
            combined_day1.contains(
                "[INFO] [W:ws-alpha] [S-sess-42] [lody_daemon::lifecycle] daemon started"
            )
        );
        assert!(combined_day1.contains("[DEBUG] [W:ws-alpha] [S-sess-42] [lody_backend::cloud_bridge] reconnecting with Authorization: Bearer [REDACTED]"));
        assert!(combined_day1.contains("op=test.observe_dbg"));
        assert!(combined_day1.contains("synthetic debug observe failure"));
        assert!(
            combined_day1
                .contains("[DEBUG] [W:ws-alpha] [S-sess-42] [lody_daemon::turn] turn admitted")
        );

        assert!(append_daily_log_sync(
            &log_dir,
            day2_ms,
            &tracing::Level::ERROR,
            "lody_daemon::panic",
            "[process-fatal] bearer=Bearer sync_secret_999",
        ));
        let day2_text_after_sync = fs::read_to_string(&day2_file).expect("read day2 sync");
        assert!(day2_text_after_sync.contains("[ERROR] [lody_daemon::panic] [process-fatal]"));
        assert!(!day2_text_after_sync.contains("sync_secret_999"));
        assert!(!combined_day1.contains("secret_token_123456"));
        assert!(!combined_day1.contains("third-party noisy debug"));
        assert!(!combined_day1.contains("presence published"));
        assert!(!combined_day1.contains("monitor snapshot published"));
        assert!(!combined_day1.contains("parity_json"));

        let day2_text = fs::read_to_string(&day2_file).expect("read day2");
        assert!(day2_text.contains(
            "[INFO] [W:ws-alpha] [S-sess-42] [lody_daemon::lifecycle] day two checkpoint"
        ));
    }

    #[test]
    fn cleanup_expired_logs_prunes_old_managed_files_and_empty_dirs_only() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_dir = temp.path().join("logs");
        let acp_old_dir = log_dir.join("acp").join("20260320");
        fs::create_dir_all(&acp_old_dir).expect("mkdir");

        let now_ms: i64 = 1_796_467_200_000;
        let old_time =
            UNIX_EPOCH + Duration::from_millis((now_ms - 10 * 24 * 60 * 60 * 1000) as u64);
        let fresh_time =
            UNIX_EPOCH + Duration::from_millis((now_ms - 2 * 24 * 60 * 60 * 1000) as u64);

        let write_with_mtime = |path: &std::path::Path, mtime: std::time::SystemTime| {
            let mut f = File::create(path).expect("create");
            f.write_all(b"line\n").expect("write");
            f.set_modified(mtime).expect("set_modified");
        };

        let old_daily = log_dir.join("2026-11-20.log");
        let old_gz = log_dir.join("2026-11-20.log.gz");
        let old_legacy = log_dir.join("lodyd.jsonl.2026-11-20");
        let old_acp = acp_old_dir.join("session.jsonl");
        let old_notes = log_dir.join("notes.txt");
        let recent_daily = log_dir.join("2026-12-03.log");

        write_with_mtime(&old_daily, old_time);
        write_with_mtime(&old_gz, old_time);
        write_with_mtime(&old_legacy, old_time);
        write_with_mtime(&old_acp, old_time);
        write_with_mtime(&old_notes, old_time);
        write_with_mtime(&recent_daily, fresh_time);

        let removed = cleanup_expired_logs(&log_dir, now_ms, DEFAULT_RETENTION_MS);
        assert_eq!(removed, 4);
        assert!(!old_daily.exists());
        assert!(!old_gz.exists());
        assert!(!old_legacy.exists());
        assert!(!old_acp.exists());
        assert!(!acp_old_dir.exists());
        assert!(old_notes.exists());
        assert!(recent_daily.exists());
    }

    #[test]
    fn pick_daily_log_append_name_matches_electron_and_node_contract() {
        let names = vec![
            "2026-12-05.log.gz".to_string(),
            "2026-12-05.log.1.gz".to_string(),
            "2026-12-05.log.2".to_string(),
            "2026-12-04.log".to_string(),
        ];
        assert_eq!(
            pick_daily_log_append_name(&names, "2026-12-05"),
            ("2026-12-05.log.2".to_string(), 2)
        );

        let only_archived = vec!["2026-12-05.log.gz".to_string()];
        assert_eq!(
            pick_daily_log_append_name(&only_archived, "2026-12-05"),
            ("2026-12-05.log.1".to_string(), 1)
        );

        let empty: Vec<String> = Vec::new();
        assert_eq!(
            pick_daily_log_append_name(&empty, "2026-12-05"),
            ("2026-12-05.log".to_string(), 0)
        );
    }

    #[test]
    fn daily_jsonl_writes_structured_records_rotates_enforces_0600_and_redacts_secrets() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_dir = temp.path().join("logs");
        let base_ms: i64 = 1_796_467_200_000;
        let now_ms = Arc::new(AtomicI64::new(base_ms));
        let clock: ClockFn = {
            let now = Arc::clone(&now_ms);
            Arc::new(move || now.load(Ordering::SeqCst))
        };

        let writer = DailyJsonlWriter::new(
            log_dir.clone(),
            Arc::clone(&clock),
            512,
            DEFAULT_RETENTION_MS,
        );
        let cfg = TelemetryConfig::default();
        let file_filter = cfg.build_file_env_filter();
        let layer = DailyJsonlLogLayer::new(writer, Arc::clone(&clock)).with_filter(file_filter);
        let subscriber = tracing_subscriber::registry().with(layer);

        let date_day1 = format_local_log_date(base_ms);
        let day2_ms = base_ms + 24 * 60 * 60 * 1000;
        let date_day2 = format_local_log_date(day2_ms);

        let forbidden = [
            "host_secret_top_999",
            "ui_tok_leak_888",
            "bearer_leak_777",
            "kek_secret_b64_666",
            "010203040506_key_bytes",
            "super_private_doc_plaintext_body",
        ];

        tracing::subscriber::with_default(subscriber, || {
            let span = tracing::info_span!(
                "lody.rpc",
                conn_id = "pipe-9",
                role = "ui_client",
                workspace_id = "ws-jsonl"
            );
            let _enter = span.enter();
            tracing::info!(
                target: "lody_app_server::router",
                req_id = "req-1",
                method = "client/execute",
                duration_ms = 12_u64,
                secret = forbidden[0],
                token = forbidden[1],
                authorization = format!("Bearer {}", forbidden[2]).as_str(),
                kek = forbidden[3],
                key_bytes = forbidden[4],
                doc_content = forbidden[5],
                "handled rpc safely with inline secret={} and \"token\":\"{}\"",
                forbidden[0],
                forbidden[1]
            );
            tracing::warn!(
                target: "lody_app_server::queue",
                error_class = ErrorClass::Retryable.as_str(),
                error_code = -32001_i64,
                "outbound queue busy"
            );
            tracing::debug!(
                target: "lody_app_server::transport",
                "padding line one to force rotation past 512 bytes for daily jsonl archive test"
            );
            tracing::debug!(
                target: "lody_app_server::transport",
                "padding line two to force rotation past 512 bytes for daily jsonl archive test"
            );

            now_ms.store(day2_ms, Ordering::SeqCst);
            tracing::info!(
                target: "lody_app_server::main",
                "day two jsonl checkpoint"
            );
        });

        let day1_live = log_dir.join(daily_jsonl_file_name(&date_day1));
        let day1_gz = log_dir.join(format!("daemon-{date_day1}.jsonl.1.gz"));
        let day2_live = log_dir.join(daily_jsonl_file_name(&date_day2));

        assert!(day1_live.exists(), "expected live day1 jsonl");
        assert!(day1_gz.exists(), "expected rotated day1 gz archive");
        assert!(day2_live.exists(), "expected live day2 jsonl");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let live_mode = fs::metadata(&day2_live)
                .expect("stat day2 jsonl")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(live_mode, 0o600, "JSONL log file must enforce 0600 mode");
            let gz_mode = fs::metadata(&day1_gz)
                .expect("stat day1 gz")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(gz_mode, 0o600, "rotated .gz must enforce 0600 mode");
        }

        let mut all_output = String::new();
        for idx in 1..=10 {
            let gz = log_dir.join(format!("daemon-{date_day1}.jsonl.{idx}.gz"));
            if gz.exists() {
                let mut decoder = GzDecoder::new(File::open(&gz).expect("open day1 gz"));
                let mut archived = String::new();
                decoder.read_to_string(&mut archived).expect("gunzip day1");
                all_output.push_str(&archived);
            }
        }
        let day1_rest = fs::read_to_string(&day1_live).expect("read day1 live");
        let day2_text = fs::read_to_string(&day2_live).expect("read day2 live");
        all_output.push_str(&day1_rest);
        all_output.push_str(&day2_text);

        for line in all_output.lines() {
            let parsed: serde_json::Value =
                serde_json::from_str(line).expect("every JSONL line must be valid JSON");
            assert!(parsed.get("ts").is_some());
            assert!(parsed.get("level").is_some());
            assert!(parsed.get("target").is_some());
            assert_redacted_line_safe(line, &forbidden).expect("no secret literal may leak");
        }

        assert!(all_output.contains("\"conn_id\":\"pipe-9\""));
        assert!(all_output.contains("\"role\":\"ui_client\""));
        assert!(all_output.contains("\"error_class\":\"retryable\""));
        assert!(all_output.contains("\"error_code\":-32001"));
        assert!(all_output.contains("[REDACTED]"));

        assert!(append_daily_jsonl_sync(
            &log_dir,
            day2_ms,
            &tracing::Level::ERROR,
            "lody_daemon::panic",
            "panic with host_secret=top_secret_abc and bearer Bearer raw_tok_999999",
        ));
        let day2_after_sync = fs::read_to_string(&day2_live).expect("read day2 sync");
        assert!(!day2_after_sync.contains("top_secret_abc"));
        assert!(!day2_after_sync.contains("raw_tok_999999"));
        assert!(day2_after_sync.contains("[REDACTED]"));

        assert!(is_managed_log_file_name("daemon-2026-12-05.jsonl"));
        assert!(is_managed_log_file_name("daemon-2026-12-05.jsonl.1.gz"));
    }

    #[test]
    fn daily_jsonl_writer_is_fail_open_when_log_dir_is_unwritable() {
        let temp = tempfile::tempdir().expect("tempdir");
        let file_blocking_dir = temp.path().join("not-a-dir");
        fs::write(&file_blocking_dir, b"occupied").expect("write blocker file");

        let clock: ClockFn = Arc::new(|| 1_796_467_200_000);
        let mut writer = DailyJsonlWriter::new(
            file_blocking_dir,
            clock,
            DEFAULT_JSONL_MAX_FILE_BYTES,
            DEFAULT_RETENTION_MS,
        );
        let n = writer
            .write(b"{\"level\":\"INFO\"}\n")
            .expect("fail-open write must not return Err");
        assert_eq!(n, 17);
        writer.flush().expect("fail-open flush must succeed");
    }
}
