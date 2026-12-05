use crate::config::TelemetryConfig;
use crate::daily_log::{ClockFn, DailyLogWriter, DailyTextLogLayer};
use crate::parity_trace::ParityTraceLayer;
use std::fs;
use std::sync::Arc;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::filter::EnvFilter;
use tracing_subscriber::fmt;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::Layer;

pub struct TelemetryGuard {
    _file_guard: Option<WorkerGuard>,
}

pub fn init_telemetry(config: TelemetryConfig) -> TelemetryGuard {
    let clock: ClockFn = config
        .now_epoch_ms
        .clone()
        .unwrap_or_else(|| Arc::new(|| 0));

    let file_filter_spec = config.effective_file_filter();
    let file_filter =
        EnvFilter::try_new(&file_filter_spec).unwrap_or_else(|_| EnvFilter::new("warn,lody=debug"));

    let (file_layer, file_guard) = match config.log_dir.as_deref() {
        Some(dir) if fs::create_dir_all(dir).is_ok() => {
            let writer = DailyLogWriter::new(
                dir.to_path_buf(),
                Arc::clone(&clock),
                config.max_file_bytes,
                config.retention_ms,
            );
            let (non_blocking, guard) = tracing_appender::non_blocking(writer);
            let layer = DailyTextLogLayer::new(non_blocking, Arc::clone(&clock))
                .with_filter(file_filter);
            (Some(layer), Some(guard))
        }
        _ => (None, None),
    };

    let stderr_filter_spec = config.effective_stderr_filter();
    let stderr_filter = EnvFilter::try_new(&stderr_filter_spec)
        .unwrap_or_else(|_| EnvFilter::new("warn,lody=info"));

    let stderr_layer = if config.stderr_enabled {
        Some(
            fmt::layer()
                .with_ansi(false)
                .with_target(true)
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
        .with(file_layer)
        .with(stderr_layer)
        .with(parity_layer)
        .try_init()
        .is_err()
    {
        return TelemetryGuard {
            _file_guard: file_guard,
        };
    }

    TelemetryGuard {
        _file_guard: file_guard,
    }
}
