#![forbid(unsafe_code)]

use chrono::{DateTime, SecondsFormat, Utc};
use lody_ports::{ClockPort, EpochMs, IdGeneratorPort, MonotonicMs, ServerClockCalibration};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub struct SystemClock {
    origin: Instant,
    calibration: Arc<ServerClockCalibration>,
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl SystemClock {
    #[allow(clippy::disallowed_methods)]
    pub fn new() -> Self {
        Self::with_calibration(ServerClockCalibration::global())
    }

    #[allow(clippy::disallowed_methods)]
    pub fn with_calibration(calibration: Arc<ServerClockCalibration>) -> Self {
        Self {
            origin: Instant::now(),
            calibration,
        }
    }

    pub fn calibration(&self) -> Arc<ServerClockCalibration> {
        Arc::clone(&self.calibration)
    }
}

impl ClockPort for SystemClock {
    fn now_epoch_ms(&self) -> EpochMs {
        EpochMs(self.now_raw_epoch_ms())
    }

    fn now_server_epoch_ms(&self) -> EpochMs {
        EpochMs(self.calibration.adjust_epoch_ms(self.now_raw_epoch_ms()))
    }

    #[allow(clippy::disallowed_methods)]
    fn now_raw_epoch_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| u64::try_from(d.as_millis()).ok())
            .unwrap_or(0)
    }

    #[allow(clippy::disallowed_methods)]
    fn now_monotonic_ms(&self) -> MonotonicMs {
        let ms = u64::try_from(self.origin.elapsed().as_millis()).unwrap_or(u64::MAX);
        MonotonicMs(ms)
    }

    fn now_iso_utc(&self) -> String {
        let epoch_ms = self.now_epoch_ms().as_i64();
        DateTime::<Utc>::from_timestamp_millis(epoch_ms)
            .unwrap_or(DateTime::UNIX_EPOCH)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    }
}

#[derive(Default)]
pub struct SystemIdGenerator;

impl SystemIdGenerator {
    pub fn new() -> Self {
        Self
    }
}

impl IdGeneratorPort for SystemIdGenerator {
    fn next_uuid(&self) -> String {
        Uuid::new_v4().hyphenated().to_string()
    }

    fn next_prefixed(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.next_uuid())
    }

    fn next_secret_hex(&self) -> String {
        let mut bytes = [0u8; 32];
        bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
        bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
        hex::encode(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_clock_applies_server_clock_calibration_offset() {
        let cal = Arc::new(ServerClockCalibration::new());
        let raw_clock = SystemClock::with_calibration(Arc::new(ServerClockCalibration::new()));
        let calibrated = SystemClock::with_calibration(Arc::clone(&cal));

        cal.apply_sample(10_000, 10_020, 20, 70_010)
            .expect("apply +60s offset");
        let raw = raw_clock.now_epoch_ms().as_u64();
        let local_unchanged = calibrated.now_epoch_ms().as_u64();
        assert!(
            local_unchanged.abs_diff(raw) < 1_000,
            "local now_epoch_ms must stay uncalibrated"
        );
        let adj = calibrated.now_server_epoch_ms().as_u64();
        let diff = adj.saturating_sub(raw);
        assert!(
            (59_000..=61_000).contains(&diff),
            "expected ~60s shift on now_server_epoch_ms, got {diff}ms"
        );
    }
}
