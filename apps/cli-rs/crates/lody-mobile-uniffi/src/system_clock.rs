use lody_ports::{ClockPort, EpochMs, MonotonicMs};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// OS wall-clock and monotonic-clock adapter for the mobile L3 assembly root.
pub(crate) struct SystemClock {
    origin: Instant,
}

impl SystemClock {
    #[allow(clippy::disallowed_methods)]
    pub(crate) fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }

    pub(crate) fn deadline_after(&self, timeout: Duration) -> Instant {
        self.origin + self.origin.elapsed() + timeout
    }
}

impl ClockPort for SystemClock {
    #[allow(clippy::disallowed_methods)]
    fn now_epoch_ms(&self) -> EpochMs {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| u64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        EpochMs(ms)
    }

    #[allow(clippy::disallowed_methods)]
    fn now_monotonic_ms(&self) -> MonotonicMs {
        let ms = u64::try_from(self.origin.elapsed().as_millis()).unwrap_or(u64::MAX);
        MonotonicMs(ms)
    }

    fn now_iso_utc(&self) -> String {
        lody_ports::format_iso_millis(self.now_epoch_ms().as_i64())
    }
}
