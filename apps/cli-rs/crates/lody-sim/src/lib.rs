#![forbid(unsafe_code)]

//! Single-process deterministic simulation harness for multi-client E2EE,
//! daemon RPC gateway, and Today CRDT interoperability testing under `tokio::time::pause()`.

use lody_client::PlaintextStubE2eeEngine;
use lody_core::{
    BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile, WellKnownDiscoveryDoc,
};
use lody_ports::{
    AuthMethodDescriptor, ClockPort, EpochMs, MonotonicMs, SequentialIdGenerator, VirtualClock,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Deterministic simulation clock implementing [`ClockPort`] without touching
/// OS wall-clock or monotonic primitives.
///
/// Supports advancing both logical time and Tokio virtual timers as well as
/// injecting deterministic wall-clock or monotonic clock rollbacks for
/// fail-closed clock-skew tests.
pub struct SimClock {
    inner: VirtualClock,
    monotonic_rewind_ms: AtomicU64,
}

impl std::fmt::Debug for SimClock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SimClock")
            .field("epoch_ms", &self.now_epoch_ms())
            .field("monotonic_ms", &self.now_monotonic_ms())
            .finish()
    }
}

impl Default for SimClock {
    fn default() -> Self {
        Self::new(1_760_000_000_000)
    }
}

impl SimClock {
    /// Creates a simulation clock anchored at `initial_epoch_ms`.
    pub fn new(initial_epoch_ms: u64) -> Self {
        Self {
            inner: VirtualClock::new(initial_epoch_ms),
            monotonic_rewind_ms: AtomicU64::new(0),
        }
    }

    /// Advances both the logical [`ClockPort`] and Tokio's paused virtual timer.
    pub async fn advance(&self, delta: Duration) {
        let delta_ms = u64::try_from(delta.as_millis()).unwrap_or(u64::MAX);
        self.inner.advance_ms(delta_ms);
        tokio::time::advance(delta).await;
    }

    /// Advances only the logical [`ClockPort`] synchronously.
    pub fn advance_sync_ms(&self, delta_ms: u64) {
        self.inner.advance_ms(delta_ms);
    }

    /// Overrides the wall-clock epoch timestamp (for simulating NTP/wall-clock rollback).
    pub fn set_epoch_ms(&self, epoch_ms: u64) {
        self.inner.set_epoch_ms(epoch_ms);
    }

    /// Rewinds the reported monotonic clock by `rewind_ms` (for simulating monotonic rollback).
    pub fn set_monotonic_rewind_ms(&self, rewind_ms: u64) {
        self.monotonic_rewind_ms.store(rewind_ms, Ordering::SeqCst);
    }
}

impl ClockPort for SimClock {
    fn now_epoch_ms(&self) -> EpochMs {
        self.inner.now_epoch_ms()
    }

    fn now_monotonic_ms(&self) -> MonotonicMs {
        let raw = self.inner.now_monotonic_ms().as_u64();
        let rewind = self.monotonic_rewind_ms.load(Ordering::SeqCst);
        MonotonicMs(raw.saturating_sub(rewind))
    }

    fn now_iso_utc(&self) -> String {
        self.inner.now_iso_utc()
    }
}

/// Minimal deterministic simulation world tying together [`SimClock`],
/// [`SequentialIdGenerator`], a [`ServerProfile`], and [`PlaintextStubE2eeEngine`].
pub struct SimWorld {
    pub clock: Arc<SimClock>,
    pub ids: SequentialIdGenerator,
    pub profile: ServerProfile,
    pub e2ee_stub: PlaintextStubE2eeEngine,
}

impl Default for SimWorld {
    fn default() -> Self {
        Self::new()
    }
}

impl SimWorld {
    /// Initializes a deterministic simulation world with a local cloud-shaped profile.
    pub fn new() -> Self {
        Self {
            clock: Arc::new(SimClock::default()),
            ids: SequentialIdGenerator::default(),
            profile: ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "sim-cloud".to_string(),
                    control_api_url: "https://api.lody.ai".to_string(),
                    auth_issuer_url: "https://lody.ai".to_string(),
                    site_origin: Some("https://lody.ai".to_string()),
                    auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: BackendCapabilities::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            },
            e2ee_stub: PlaintextStubE2eeEngine::new(),
        }
    }

    /// Advances virtual simulation time deterministically under `tokio::time::pause()`.
    pub async fn advance(&self, delta: Duration) {
        self.clock.advance(delta).await;
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use lody_client::ClientE2eeEngine;
    use lody_ports::{IdGeneratorPort, WorkspaceId, WorkspaceSecurityMode};

    #[tokio::test]
    async fn sim_world_advances_deterministically_under_tokio_time_pause() {
        tokio::time::pause();
        let world = SimWorld::new();
        let t0 = world.clock.now_monotonic_ms();

        let ws_id = WorkspaceId(world.ids.next_prefixed("ws"));
        world
            .e2ee_stub
            .verify_and_pin_mode(&ws_id, &WorkspaceSecurityMode::Plaintext)
            .expect("pin plaintext workspace");

        let clock = Arc::clone(&world.clock);
        let handle = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(30)).await;
            clock.now_monotonic_ms()
        });

        // Yield once so the spawned sleep task registers its timer before advancing.
        tokio::task::yield_now().await;
        world.advance(Duration::from_secs(30)).await;

        let t1 = handle.await.expect("sleep task completed");
        assert_eq!(t1.elapsed_since(t0), 30_000);
    }
}
