use crate::config::TelemetryConfig;
use crate::parity_trace::ParityTraceLayer;
use std::fs;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::filter::EnvFilter;
use tracing_subscriber::fmt;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

pub struct TelemetryGuard {
    _file_guard: Option<WorkerGuard>,
}

pub fn init_telemetry(config: TelemetryConfig) -> TelemetryGuard {
    let filter_spec = config.effective_filter();
    let filter = EnvFilter::try_new(&filter_spec).unwrap_or_else(|_| EnvFilter::new("info"));

    let (file_layer, file_guard) = match config.log_dir.as_deref() {
        Some(dir) if fs::create_dir_all(dir).is_ok() => {
            let appender = tracing_appender::rolling::daily(dir, "lodyd.jsonl");
            let (non_blocking, guard) = tracing_appender::non_blocking(appender);
            let layer = fmt::layer()
                .json()
                .with_ansi(false)
                .with_current_span(true)
                .with_span_list(true)
                .with_writer(non_blocking);
            (Some(layer), Some(guard))
        }
        _ => (None, None),
    };

    let stderr_layer = if config.stderr_enabled {
        Some(
            fmt::layer()
                .with_ansi(false)
                .with_target(true)
                .with_writer(std::io::stderr),
        )
    } else {
        None
    };

    let parity_layer = config
        .trace_events_path
        .as_deref()
        .and_then(|path| ParityTraceLayer::open(path).ok());

    if tracing_subscriber::registry()
        .with(filter)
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
