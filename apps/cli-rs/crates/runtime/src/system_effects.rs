#![forbid(unsafe_code)]

use chrono::{DateTime, SecondsFormat, Utc};
use lody_ports::{ClockPort, EpochMs, IdGeneratorPort, MonotonicMs};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub struct SystemClock {
    origin: Instant,
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl SystemClock {
    #[allow(clippy::disallowed_methods)]
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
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
