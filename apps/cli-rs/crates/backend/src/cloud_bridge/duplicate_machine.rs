//! Notices another running daemon that publishes presence under this machine's ID.
//!
//! The TypeScript counterpart is `packages/shared/src/duplicate-machine-detector.ts`.
use super::CloudCoordinator;
use super::remote_dispatch::{LODY_PRESENCE_TTL_MS, loro_value_as_i128};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use std::collections::BTreeMap;

struct ForeignHeartbeat {
    updated_at: i128,
    advanced_at_mono_ms: Option<u64>,
}

/// Heartbeats published under this machine's ID by other daemon instances, per workspace.
///
/// A foreign entry alone proves nothing: this daemon's crashed predecessor leaves one that stays
/// fresh for the whole TTL. Only an entry that advances between two of this daemon's own
/// heartbeats belongs to a daemon that is still running.
#[derive(Default)]
pub(super) struct DuplicateMachineWatch {
    foreign: BTreeMap<String, ForeignHeartbeat>,
    reported: bool,
}

impl DuplicateMachineWatch {
    /// Call once per own published heartbeat.
    fn observe(
        &mut self,
        store: &EphemeralStore,
        machine_id: &str,
        own_instance_id: &str,
        now_mono_ms: u64,
    ) {
        let mut present = BTreeMap::new();
        for value in store.get_all_states().values() {
            let LoroValue::Map(fields) = value else {
                continue;
            };
            let text = |name: &str| match fields.get(name) {
                Some(LoroValue::String(text)) => Some(text.as_str()),
                _ => None,
            };
            if text("kind") != Some("machine") || text("machineId") != Some(machine_id) {
                continue;
            }
            let (Some(instance_id), Some(updated_at)) = (
                text("instanceId"),
                fields.get("updatedAt").and_then(loro_value_as_i128),
            ) else {
                continue;
            };
            if instance_id == own_instance_id {
                continue;
            }
            let advanced_at_mono_ms = match self.foreign.get(instance_id) {
                Some(previous) if updated_at > previous.updated_at => Some(now_mono_ms),
                Some(previous) => previous.advanced_at_mono_ms,
                None => None,
            };
            present.insert(
                instance_id.to_string(),
                ForeignHeartbeat {
                    updated_at,
                    advanced_at_mono_ms,
                },
            );
        }
        self.foreign = present;
    }

    fn is_duplicate(&self, now_mono_ms: u64) -> bool {
        self.foreign.values().any(|heartbeat| {
            heartbeat.advanced_at_mono_ms.is_some_and(|advanced| {
                i128::from(now_mono_ms.saturating_sub(advanced)) < LODY_PRESENCE_TTL_MS
            })
        })
    }
}

impl CloudCoordinator {
    /// Samples the workspace's presence after this daemon published its own heartbeat.
    pub(super) fn check_duplicate_machine(&self, workspace_id: &str) {
        let now_mono_ms = self.ctx.clock.now_monotonic_ms().as_u64();
        let mut watches = self.duplicate_machines.lock();
        let watch = watches.entry(workspace_id.to_string()).or_default();
        if let Some(state) = self.presence_states.lock().get(workspace_id) {
            watch.observe(
                &state.store,
                &self.ctx.machine_id,
                &self.presence_instance_id,
                now_mono_ms,
            );
        }
        let duplicate = watch.is_duplicate(now_mono_ms);
        if duplicate == watch.reported {
            return;
        }
        watch.reported = duplicate;
        if duplicate {
            lody_telemetry::tracing::warn!(
                workspace_id = workspace_id,
                machine_id = %self.ctx.machine_id,
                "another daemon is running with this machine's ID"
            );
        } else {
            lody_telemetry::tracing::info!(
                workspace_id = workspace_id,
                "no other daemon uses this machine's ID any more"
            );
        }
    }

    pub(super) fn has_duplicate_machine(&self, workspace_id: &str) -> bool {
        let now_mono_ms = self.ctx.clock.now_monotonic_ms().as_u64();
        self.duplicate_machines
            .lock()
            .get(workspace_id)
            .is_some_and(|watch| watch.is_duplicate(now_mono_ms))
    }
}

#[cfg(test)]
#[path = "duplicate_machine_tests.rs"]
mod tests;
