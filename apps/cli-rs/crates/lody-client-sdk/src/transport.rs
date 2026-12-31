//! Minimal portable connection lifecycle shared by browser and native bindings.
//! No IO, timers, callbacks or credentials live here. Each reconnect allocates
//! a fresh generation and never inherits an old grant or replays writes.

/// Observable connection phase for one local client lifecycle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Connecting,
    Connected,
    Disconnected,
}

/// Terminal reason recorded when a generation disconnects.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DisconnectReason {
    Lost,
    Revoked,
    Failed,
}

/// Snapshot emitted synchronously to lifecycle observers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransportState {
    pub generation: u32,
    pub phase: Phase,
    pub reason: Option<DisconnectReason>,
}

/// Coalesces manual reconnects and seals disconnected generations against late
/// callbacks or failures from older attempts.
pub struct Transport {
    generation: u32,
    phase: Phase,
    reason: Option<DisconnectReason>,
}

impl Default for Transport {
    fn default() -> Self {
        Self::new()
    }
}

impl Transport {
    pub const fn new() -> Self {
        Self {
            generation: 0,
            phase: Phase::Disconnected,
            reason: None,
        }
    }

    pub const fn state(&self) -> TransportState {
        TransportState {
            generation: self.generation,
            phase: self.phase,
            reason: self.reason,
        }
    }

    /// True only while `generation` is the active connecting or connected attempt.
    pub fn is_current(&self, generation: u32) -> bool {
        self.phase != Phase::Disconnected && self.generation == generation
    }

    /// Start one connection attempt, coalescing concurrent calls while already
    /// connecting or connected. Returns `None` if coalesced or exhausted.
    pub fn reconnect(&mut self) -> Option<u32> {
        if self.phase != Phase::Disconnected {
            return None;
        }
        let next = self.generation.checked_add(1)?;
        self.generation = next;
        self.phase = Phase::Connecting;
        self.reason = None;
        Some(next)
    }

    /// Promote only the matching in-flight generation after handshake succeeds.
    pub fn connected(&mut self, generation: u32) -> bool {
        if self.phase != Phase::Connecting || self.generation != generation {
            return false;
        }
        self.phase = Phase::Connected;
        self.reason = None;
        true
    }

    /// Seal `generation` idempotently. Late disconnects from superseded or
    /// already-closed generations cannot affect the current attempt.
    pub fn disconnect(&mut self, generation: u32, reason: DisconnectReason) -> bool {
        if self.generation != generation || self.phase == Phase::Disconnected {
            return false;
        }
        self.phase = Phase::Disconnected;
        self.reason = Some(reason);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_reconnects_seals_old_generations_and_isolates_failures() {
        let mut t = Transport::new();
        assert_eq!(
            t.state(),
            TransportState {
                generation: 0,
                phase: Phase::Disconnected,
                reason: None,
            }
        );

        let g1 = t.reconnect();
        assert_eq!(g1, Some(1));
        assert_eq!(t.reconnect(), None);
        assert!(t.is_current(1));
        assert!(!t.connected(2));
        assert!(!t.disconnect(2, DisconnectReason::Lost));

        assert!(t.connected(1));
        assert_eq!(t.reconnect(), None);
        assert!(!t.connected(1));
        assert!(t.disconnect(1, DisconnectReason::Lost));
        assert!(!t.disconnect(1, DisconnectReason::Revoked));
        assert!(!t.is_current(1));
        assert!(!t.connected(1));
        assert_eq!(t.state().reason, Some(DisconnectReason::Lost));

        // Failure on g2 is isolated and cannot touch g3 after reconnect.
        assert_eq!(t.reconnect(), Some(2));
        assert!(t.disconnect(2, DisconnectReason::Failed));
        assert_eq!(t.state().reason, Some(DisconnectReason::Failed));

        assert_eq!(t.reconnect(), Some(3));
        assert!(!t.disconnect(2, DisconnectReason::Revoked));
        assert!(!t.connected(2));
        assert_eq!(t.state().phase, Phase::Connecting);
        assert_eq!(t.state().generation, 3);
        assert!(t.connected(3));
        assert!(t.disconnect(3, DisconnectReason::Revoked));
        assert_eq!(t.state().reason, Some(DisconnectReason::Revoked));
    }

    #[test]
    fn exhausted_generation_refuses_wraparound() {
        let mut t = Transport {
            generation: u32::MAX,
            phase: Phase::Disconnected,
            reason: Some(DisconnectReason::Lost),
        };
        assert_eq!(t.reconnect(), None);
        assert_eq!(t.state().generation, u32::MAX);
        assert_eq!(t.state().phase, Phase::Disconnected);
    }

    #[test]
    fn generation_zero_and_cross_generation_transitions_are_rejected() {
        let mut t = Transport::new();
        assert!(!t.is_current(0));
        assert!(!t.connected(0));
        assert!(!t.disconnect(0, DisconnectReason::Lost));
        assert!(!t.disconnect(1, DisconnectReason::Revoked));

        let g1 = t.reconnect().unwrap();
        assert_eq!(g1, 1);
        assert!(t.disconnect(g1, DisconnectReason::Revoked));
        assert_eq!(t.state().reason, Some(DisconnectReason::Revoked));

        // Next reconnect clears prior reason and permanently blocks g1 callbacks.
        let g2 = t.reconnect().unwrap();
        assert_eq!(g2, 2);
        assert_eq!(t.state().reason, None);
        assert!(!t.is_current(g1));
        assert!(!t.connected(g1));
        assert!(!t.disconnect(g1, DisconnectReason::Failed));
        assert!(!t.connected(g2 + 1));
        assert!(!t.disconnect(g2 + 1, DisconnectReason::Lost));
        assert!(t.is_current(g2));
        assert!(t.connected(g2));
        assert!(!t.connected(g2));
        assert!(t.disconnect(g2, DisconnectReason::Lost));
        assert!(!t.is_current(g2));
    }
}
