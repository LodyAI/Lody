use crate::port::{ClientEvent, ClientEventKind};
use lody_ports::ClockPort;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::broadcast;

/// Monotonically sequenced [`ClientEvent`] broadcast bus backed by [`ClockPort`].
pub(crate) struct ClientEventBus {
    clock: Arc<dyn ClockPort>,
    seq: AtomicU64,
    tx: broadcast::Sender<ClientEvent>,
}

impl ClientEventBus {
    pub(crate) fn new(clock: Arc<dyn ClockPort>, capacity: usize) -> Self {
        let (tx, _rx) = broadcast::channel(capacity);
        Self {
            clock,
            seq: AtomicU64::new(1),
            tx,
        }
    }

    pub(crate) fn emit(&self, kind: ClientEventKind) -> ClientEvent {
        let event = ClientEvent {
            seq: self.seq.fetch_add(1, Ordering::SeqCst),
            timestamp_ms: self.clock.now_epoch_ms(),
            kind,
        };
        if let Err(err) = self.tx.send(event.clone()) {
            lody_telemetry::tracing::debug!(
                seq = event.seq,
                error = %err,
                "no active client event subscribers"
            );
        }
        event
    }

    pub(crate) fn subscribe(&self) -> broadcast::Receiver<ClientEvent> {
        self.tx.subscribe()
    }
}
