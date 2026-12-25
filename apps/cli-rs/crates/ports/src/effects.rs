#![forbid(unsafe_code)]

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

const URI_COMPONENT_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

pub fn encode_uri_component(input: &str) -> String {
    utf8_percent_encode(input, URI_COMPONENT_ENCODE_SET).to_string()
}

#[derive(
    Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(transparent)]
pub struct EpochMs(pub u64);

impl EpochMs {
    pub fn as_u64(self) -> u64 {
        self.0
    }

    pub fn as_i64(self) -> i64 {
        i64::try_from(self.0).unwrap_or(i64::MAX)
    }

    pub fn add_ms(self, delta_ms: u64) -> Self {
        Self(self.0.saturating_add(delta_ms))
    }

    pub fn saturating_sub_ms(self, earlier: Self) -> u64 {
        self.0.saturating_sub(earlier.0)
    }
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MonotonicMs(pub u64);

impl MonotonicMs {
    pub fn as_u64(self) -> u64 {
        self.0
    }

    pub fn add_ms(self, delta_ms: u64) -> Self {
        Self(self.0.saturating_add(delta_ms))
    }

    pub fn elapsed_since(self, earlier: Self) -> u64 {
        self.0.saturating_sub(earlier.0)
    }
}

pub trait ClockPort: Send + Sync {
    fn now_epoch_ms(&self) -> EpochMs;
    fn now_monotonic_ms(&self) -> MonotonicMs;
    fn now_iso_utc(&self) -> String;

    /// Server-calibrated epoch milliseconds (`getServerNow()` equivalent in TS),
    /// used only for presence, schedules, and token expiry. Local file/lock/deadline
    /// comparisons continue to use [`Self::now_epoch_ms`].
    fn now_server_epoch_ms(&self) -> EpochMs {
        self.now_epoch_ms()
    }

    /// Uncalibrated local wall-clock epoch milliseconds, used by server-clock calibration
    /// so midpoint samples measure true local drift rather than feeding back prior offsets.
    fn now_raw_epoch_ms(&self) -> u64 {
        self.now_epoch_ms().as_u64()
    }
}

/// Wall-clock discontinuity threshold matching TS `packages/shared/src/time-sync.ts`.
pub const SERVER_CLOCK_DISCONTINUITY_MS: i64 = 1_000;

/// Process-wide or isolated server-clock offset calibration (`server_time - local_time`).
///
/// Uses round-trip midpoint estimation and rejects samples where the host wall clock
/// jumped by more than [`SERVER_CLOCK_DISCONTINUITY_MS`] during the request, preserving
/// the previous calibration.
#[derive(Debug, Default)]
pub struct ServerClockCalibration {
    offset_ms: AtomicI64,
    synced: AtomicBool,
}

impl ServerClockCalibration {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the process-wide calibration shared by default [`SystemClock`] instances.
    pub fn global() -> Arc<Self> {
        static GLOBAL: OnceLock<Arc<ServerClockCalibration>> = OnceLock::new();
        Arc::clone(GLOBAL.get_or_init(|| Arc::new(ServerClockCalibration::new())))
    }

    /// Applies one round-trip server-time sample. Returns the updated offset in milliseconds,
    /// or `Err` if a local wall-clock jump invalidated the midpoint (leaving prior state intact).
    pub fn apply_sample(
        &self,
        local_before_ms: u64,
        local_after_ms: u64,
        elapsed_mono_ms: u64,
        server_time_ms: u64,
    ) -> Result<i64, String> {
        let wall_delta = (local_after_ms as i128) - (local_before_ms as i128);
        let drift = (wall_delta - (elapsed_mono_ms as i128)).abs();
        if drift > i128::from(SERVER_CLOCK_DISCONTINUITY_MS) {
            return Err("System clock changed during time synchronization".to_string());
        }
        let local_mid = (i128::from(local_before_ms) + i128::from(local_after_ms)) / 2;
        let offset = (i128::from(server_time_ms) - local_mid)
            .clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64;
        self.offset_ms.store(offset, Ordering::SeqCst);
        self.synced.store(true, Ordering::SeqCst);
        Ok(offset)
    }

    pub fn offset_ms(&self) -> i64 {
        self.offset_ms.load(Ordering::SeqCst)
    }

    pub fn is_synced(&self) -> bool {
        self.synced.load(Ordering::SeqCst)
    }

    pub fn adjust_epoch_ms(&self, raw_epoch_ms: u64) -> u64 {
        let offset = self.offset_ms.load(Ordering::SeqCst);
        if offset >= 0 {
            raw_epoch_ms.saturating_add(offset as u64)
        } else {
            raw_epoch_ms.saturating_sub(offset.unsigned_abs())
        }
    }
}

pub trait IdGeneratorPort: Send + Sync {
    fn next_uuid(&self) -> String;
    fn next_prefixed(&self, prefix: &str) -> String;
    fn next_secret_hex(&self) -> String;
}

pub struct VirtualClock {
    epoch_ms: AtomicU64,
    monotonic_ms: AtomicU64,
}

impl Default for VirtualClock {
    fn default() -> Self {
        Self::new(1_760_000_000_000)
    }
}

impl VirtualClock {
    pub fn new(initial_epoch_ms: u64) -> Self {
        Self {
            epoch_ms: AtomicU64::new(initial_epoch_ms),
            monotonic_ms: AtomicU64::new(0),
        }
    }

    pub fn advance_ms(&self, delta_ms: u64) {
        self.epoch_ms.fetch_add(delta_ms, Ordering::SeqCst);
        self.monotonic_ms.fetch_add(delta_ms, Ordering::SeqCst);
    }

    pub fn set_epoch_ms(&self, epoch_ms: u64) {
        self.epoch_ms.store(epoch_ms, Ordering::SeqCst);
    }
}

impl ClockPort for VirtualClock {
    fn now_epoch_ms(&self) -> EpochMs {
        EpochMs(self.epoch_ms.load(Ordering::SeqCst))
    }

    fn now_monotonic_ms(&self) -> MonotonicMs {
        MonotonicMs(self.monotonic_ms.load(Ordering::SeqCst))
    }

    fn now_iso_utc(&self) -> String {
        format!("epoch-ms:{}", self.epoch_ms.load(Ordering::SeqCst))
    }
}

pub struct SequentialIdGenerator {
    seq: AtomicU64,
}

impl Default for SequentialIdGenerator {
    fn default() -> Self {
        Self::new(1)
    }
}

impl SequentialIdGenerator {
    pub fn new(start: u64) -> Self {
        Self {
            seq: AtomicU64::new(start),
        }
    }
}

impl IdGeneratorPort for SequentialIdGenerator {
    fn next_uuid(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::SeqCst);
        format!("00000000-0000-4000-8000-{n:012x}")
    }

    fn next_prefixed(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.next_uuid())
    }

    fn next_secret_hex(&self) -> String {
        let a = self.seq.fetch_add(1, Ordering::SeqCst);
        let b = self.seq.fetch_add(1, Ordering::SeqCst);
        format!("{a:032x}{b:032x}")
    }
}
