use crate::config::TelemetryConfig;
use crate::daily_log::{ClockFn, DailyLogWriter, DailyTextLogLayer};
use crate::jsonl_log::{DailyJsonlLogLayer, DailyJsonlWriter, append_daily_jsonl_sync};
use crate::parity_trace::ParityTraceLayer;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Once};
use tracing::Level;
use tracing_appender::non_blocking::{NonBlockingBuilder, WorkerGuard};
use tracing_subscriber::Layer;
use tracing_subscriber::fmt;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

static PANIC_HOOK_ONCE: Once = Once::new();

fn install_panic_hook(log_dir: PathBuf, clock: ClockFn) {
    PANIC_HOOK_ONCE.call_once(move || {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let payload = info
                .payload()
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                .unwrap_or("non-string panic payload");
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "unknown".to_string());
            let thread = std::thread::current();
            let thread_name = thread.name().unwrap_or("unnamed");
            let bt = std::backtrace::Backtrace::capture();
            let msg = format!(
                "[process-fatal] panic pid={} thread={} location={} payload={} backtrace={}",
                std::process::id(),
                thread_name,
                location,
                payload,
                bt
            );
            append_daily_jsonl_sync(
                &log_dir,
                (clock)(),
                &Level::ERROR,
                "lody_daemon::panic",
                &msg,
            );
            prev(info);
        }));
    });
}

pub struct TelemetryGuard {
    _jsonl_guard: Option<WorkerGuard>,
    _text_guard: Option<WorkerGuard>,
}

pub fn init_telemetry(config: TelemetryConfig) -> TelemetryGuard {
    let clock: ClockFn = config
        .now_epoch_ms
        .clone()
        .unwrap_or_else(|| Arc::new(|| 0));

    let jsonl_filter = config.build_file_env_filter();
    let text_filter = config.build_file_env_filter();

    let (jsonl_layer, jsonl_guard, text_layer, text_guard) = match config.log_dir.as_deref() {
        Some(dir) if fs::create_dir_all(dir).is_ok() => {
            install_panic_hook(dir.to_path_buf(), Arc::clone(&clock));

            let (jsonl_layer, jsonl_guard) = if config.jsonl_enabled {
                let writer = DailyJsonlWriter::new(
                    dir.to_path_buf(),
                    Arc::clone(&clock),
                    config.max_file_bytes,
                    config.retention_ms,
                );
                // Fail-open non-blocking lossy writer prevents log bursts from stalling async RPC paths.
                let (non_blocking, guard) = NonBlockingBuilder::default()
                    .buffered_lines_limit(8192)
                    .lossy(true)
                    .finish(writer);
                let layer = DailyJsonlLogLayer::new(non_blocking, Arc::clone(&clock))
                    .with_filter(jsonl_filter);
                (Some(layer), Some(guard))
            } else {
                (None, None)
            };

            let (text_layer, text_guard) = if config.text_log_enabled {
                let writer = DailyLogWriter::new(
                    dir.to_path_buf(),
                    Arc::clone(&clock),
                    config.max_file_bytes,
                    config.retention_ms,
                );
                let (non_blocking, guard) = NonBlockingBuilder::default()
                    .buffered_lines_limit(8192)
                    .lossy(true)
                    .finish(writer);
                let layer = DailyTextLogLayer::new(non_blocking, Arc::clone(&clock))
                    .with_filter(text_filter);
                (Some(layer), Some(guard))
            } else {
                (None, None)
            };

            (jsonl_layer, jsonl_guard, text_layer, text_guard)
        }
        _ => (None, None, None, None),
    };

    let stderr_filter = config.build_stderr_env_filter();
    let stderr_layer = if config.stderr_enabled {
        Some(
            fmt::layer()
                .with_ansi(false)
                .with_target(true)
                .with_level(true)
                .with_thread_ids(false)
                .with_writer(std::io::stderr)
                .with_filter(stderr_filter),
        )
    } else {
        None
    };

    let parity_layer = config
        .trace_events_path
        .as_deref()
        .and_then(|path| ParityTraceLayer::open(path).ok());

    if tracing_subscriber::registry()
        .with(jsonl_layer)
        .with(text_layer)
        .with(stderr_layer)
        .with(parity_layer)
        .try_init()
        .is_err()
    {
        return TelemetryGuard {
            _jsonl_guard: jsonl_guard,
            _text_guard: text_guard,
        };
    }

    TelemetryGuard {
        _jsonl_guard: jsonl_guard,
        _text_guard: text_guard,
    }
}
