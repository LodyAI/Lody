#![forbid(unsafe_code)]

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};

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
