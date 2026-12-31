//! Minimal portable connection lifecycle shared by browser and native bindings.
//! No IO, timers or credentials live here. Each reconnect allocates a fresh
//! generation and never inherits an old grant or replays writes.

use alloc::{
    collections::BTreeMap,
    rc::{Rc, Weak},
    vec::Vec,
};
use core::cell::RefCell;

/// Local OS/host network hint; never establishes server reachability on its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NetworkHint {
    Online,
    Offline,
    Unknown,
}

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
    pub network_hint: NetworkHint,
}

type Listener = Rc<RefCell<dyn FnMut(TransportState)>>;
type ListenerMap = BTreeMap<u64, Listener>;

/// Idempotent handle returned by [`Transport::watch`].
pub struct TransportSubscription {
    id: u64,
    listeners: Weak<RefCell<ListenerMap>>,
}

impl TransportSubscription {
    /// Unsubscribe idempotently; late calls are harmless.
    pub fn close(&mut self) {
        if let Some(map) = self.listeners.upgrade()
            && let Ok(mut listeners) = map.try_borrow_mut()
        {
            listeners.remove(&self.id);
        }
    }
}

impl Drop for TransportSubscription {
    fn drop(&mut self) {
        self.close();
    }
}

/// Coalesces manual reconnects and seals disconnected generations against late
/// callbacks or failures from older attempts.
pub struct Transport {
    generation: u32,
    phase: Phase,
    reason: Option<DisconnectReason>,
    network_hint: NetworkHint,
    next_listener: u64,
    listeners: Option<Rc<RefCell<ListenerMap>>>,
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
            network_hint: NetworkHint::Unknown,
            next_listener: 1,
            listeners: None,
        }
    }

    pub const fn state(&self) -> TransportState {
        TransportState {
            generation: self.generation,
            phase: self.phase,
            reason: self.reason,
            network_hint: self.network_hint,
        }
    }

    /// Observe the current state immediately and every subsequent transition.
    pub fn watch(
        &mut self,
        listener: impl FnMut(TransportState) + 'static,
    ) -> TransportSubscription {
        let snap = self.state();
        let id = self.next_listener;
        self.next_listener = id.saturating_add(1);
        let map = self
            .listeners
            .get_or_insert_with(|| Rc::new(RefCell::new(BTreeMap::new())));
        let entry: Listener = Rc::new(RefCell::new(listener));
        if let Ok(mut listeners) = map.try_borrow_mut() {
            listeners.insert(id, Rc::clone(&entry));
        }
        let weak = Rc::downgrade(map);
        if let Ok(mut cb) = entry.try_borrow_mut() {
            cb(snap);
        }
        TransportSubscription {
            id,
            listeners: weak,
        }
    }

    fn notify(&self) {
        let Some(map) = &self.listeners else {
            return;
        };
        let snapshot: Vec<(u64, Listener)> = match map.try_borrow() {
            Ok(listeners) => listeners
                .iter()
                .map(|(&id, cb)| (id, Rc::clone(cb)))
                .collect(),
            Err(_) => return,
        };
        let state = self.state();
        for (id, cb) in snapshot {
            let still_active = map
                .try_borrow()
                .map(|listeners| listeners.contains_key(&id))
                .unwrap_or(false);
            if !still_active {
                continue;
            }
            if let Ok(mut f) = cb.try_borrow_mut() {
                f(state);
            }
        }
    }

    /// Update the local network hint and emit on actual changes only.
    pub fn set_network_hint(&mut self, hint: NetworkHint) -> bool {
        if self.network_hint == hint {
            return false;
        }
        self.network_hint = hint;
        self.notify();
        true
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
        self.notify();
        Some(next)
    }

    /// Promote only the matching in-flight generation after handshake succeeds.
    pub fn connected(&mut self, generation: u32) -> bool {
        if self.phase != Phase::Connecting || self.generation != generation {
            return false;
        }
        self.phase = Phase::Connected;
        self.reason = None;
        self.notify();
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
        self.notify();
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
                network_hint: NetworkHint::Unknown,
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
            network_hint: NetworkHint::Unknown,
            next_listener: 1,
            listeners: None,
        };
        assert_eq!(t.reconnect(), None);
        assert_eq!(t.state().generation, u32::MAX);
        assert_eq!(t.state().phase, Phase::Disconnected);
    }

    #[test]
    fn watch_emits_initial_and_transitions_and_unsubscribes_idempotently() {
        let mut t = Transport::new();
        let seen = Rc::new(RefCell::new(Vec::new()));
        let seen_clone = Rc::clone(&seen);
        let mut sub = t.watch(move |state| {
            seen_clone.borrow_mut().push(state);
        });
        assert_eq!(seen.borrow().len(), 1);
        assert_eq!(seen.borrow()[0].network_hint, NetworkHint::Unknown);

        assert!(!t.set_network_hint(NetworkHint::Unknown));
        assert!(t.set_network_hint(NetworkHint::Online));
        let g1 = t.reconnect().unwrap();
        assert!(t.connected(g1));
        assert!(t.set_network_hint(NetworkHint::Offline));
        sub.close();
        sub.close();
        assert!(t.disconnect(g1, DisconnectReason::Lost));

        let events = seen.borrow();
        assert_eq!(events.len(), 5);
        assert_eq!(events[1].network_hint, NetworkHint::Online);
        assert_eq!(events[2].phase, Phase::Connecting);
        assert_eq!(events[3].phase, Phase::Connected);
        assert_eq!(events[4].network_hint, NetworkHint::Offline);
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
