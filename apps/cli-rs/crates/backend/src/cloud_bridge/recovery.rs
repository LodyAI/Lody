use super::{CloudCoordinator, SessionWatcherState, WorkspaceCloudLink, WorkspaceStreamMode};
use lody_ports::{DataPlaneRoom, WorkspaceId};
use lody_telemetry::ResultObserveExt as _;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

/// TS `connection-recovery.ts` errored-room sweep interval (30 s).
pub(super) const SLOW_RECOVERY_BASE_MS: u64 = 30_000;
/// TS `WATCHDOG_ERRORED_ROOM_MAX_DELAY_MS` (5 min).
pub(super) const SLOW_RECOVERY_MAX_MS: u64 = 5 * 60 * 1_000;

/// TS `FLEET_REMOTE_BRIDGE_OFFLINE_GRACE_MS` (`apps/cli/src/lib/lody-fleet.ts`).
pub(super) const CONTROL_PLANE_OUTAGE_GRACE_MS: u64 = 15_000;
/// TS `FLEET_ENCRYPTED_AUTHORITY_LIMIT_MS` (`apps/cli/src/lib/lody-fleet.ts`).
pub(super) const ENCRYPTED_AUTHORITY_LIMIT_MS: u64 = 24 * 60 * 60 * 1_000;

/// Slow exponential backoff for rooms/streams that hit HTTP 403 or a non-transient
/// bootstrap error. Matches TS's 30 s base sweep doubling up to a 5 min cap so rooms
/// rejoin automatically when permissions or backend state recover without hammering.
#[derive(Debug, Clone)]
pub(super) struct SlowRecoveryBackoff {
    attempt: u32,
    base_ms: u64,
    max_ms: u64,
}

impl SlowRecoveryBackoff {
    pub(super) fn new() -> Self {
        Self::with_bounds(SLOW_RECOVERY_BASE_MS, SLOW_RECOVERY_MAX_MS)
    }

    pub(super) fn with_bounds(base_ms: u64, max_ms: u64) -> Self {
        Self {
            attempt: 0,
            base_ms: base_ms.max(1),
            max_ms: max_ms.max(base_ms.max(1)),
        }
    }

    pub(super) fn next_delay(&mut self) -> Duration {
        let shift = self.attempt.min(10);
        let scaled = self.base_ms.saturating_mul(1_u64 << shift);
        let delay_ms = scaled.min(self.max_ms);
        self.attempt = self.attempt.saturating_add(1);
        Duration::from_millis(delay_ms)
    }

    pub(super) fn reset(&mut self) {
        self.attempt = 0;
    }
}

/// Actions emitted by [`ControlPlaneOutageTracker`] during a prolonged control-plane outage.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct OutagePolicyActions {
    /// Whether plaintext remote bridges should now be marked offline.
    pub(super) mark_plaintext_offline: bool,
    /// Encrypted workspace IDs whose 24h authority limit expired and should be suspended.
    pub(super) suspend_encrypted: Vec<String>,
    /// Previously suspended encrypted workspace IDs whose background ledger read re-confirmed access.
    pub(super) resume_encrypted: Vec<String>,
}

/// Pure monotonic-clock tracker matching TS `scheduleRemoteBridgeOffline` /
/// `handleRemoteBridgeOutage` / `enforceEncryptedAuthorityLimit` in `lody-fleet.ts`.
#[derive(Debug, Clone)]
pub(super) struct ControlPlaneOutageTracker {
    grace_ms: u64,
    encrypted_authority_limit_ms: u64,
    last_catalog_ok_mono_ms: u64,
    outage_started_mono_ms: Option<u64>,
    plaintext_marked_offline: bool,
    suspended_encrypted: BTreeSet<String>,
}

impl ControlPlaneOutageTracker {
    pub(super) fn new(now_mono_ms: u64) -> Self {
        Self::with_limits(
            now_mono_ms,
            CONTROL_PLANE_OUTAGE_GRACE_MS,
            ENCRYPTED_AUTHORITY_LIMIT_MS,
        )
    }

    pub(super) fn with_limits(
        now_mono_ms: u64,
        grace_ms: u64,
        encrypted_authority_limit_ms: u64,
    ) -> Self {
        Self {
            grace_ms,
            encrypted_authority_limit_ms,
            last_catalog_ok_mono_ms: now_mono_ms,
            outage_started_mono_ms: None,
            plaintext_marked_offline: false,
            suspended_encrypted: BTreeSet::new(),
        }
    }

    /// Records a healthy control-plane catalog refresh and clears any active outage state.
    pub(super) fn on_catalog_ok(&mut self, now_mono_ms: u64) {
        self.last_catalog_ok_mono_ms = now_mono_ms;
        self.outage_started_mono_ms = None;
        self.plaintext_marked_offline = false;
        self.suspended_encrypted.clear();
    }

    /// Evaluates outage policy on a catalog retry.
    ///
    /// `encrypted_confirmed` maps each known encrypted workspace ID to its latest monotonic
    /// ledger-sync confirmation timestamp (if any).
    pub(super) fn on_catalog_retry(
        &mut self,
        now_mono_ms: u64,
        encrypted_confirmed: &BTreeMap<String, Option<u64>>,
    ) -> OutagePolicyActions {
        let mut actions = OutagePolicyActions::default();
        let started = *self.outage_started_mono_ms.get_or_insert(now_mono_ms);
        if now_mono_ms.saturating_sub(started) < self.grace_ms {
            return actions;
        }
        if !self.plaintext_marked_offline {
            self.plaintext_marked_offline = true;
            actions.mark_plaintext_offline = true;
        }
        for (workspace_id, provider_confirmed_opt) in encrypted_confirmed {
            let confirmed_at = provider_confirmed_opt
                .unwrap_or(0)
                .max(self.last_catalog_ok_mono_ms);
            let within_limit =
                now_mono_ms.saturating_sub(confirmed_at) < self.encrypted_authority_limit_ms;
            if within_limit {
                if self.suspended_encrypted.remove(workspace_id) {
                    actions.resume_encrypted.push(workspace_id.clone());
                }
            } else if self.suspended_encrypted.insert(workspace_id.clone()) {
                actions.suspend_encrypted.push(workspace_id.clone());
            }
        }
        actions
    }
}

impl CloudCoordinator {
    pub(super) fn remove_workspace(&self, workspace_id: &str) {
        self.teardown_workspace_internal(workspace_id, false);
    }

    /// Detaches the remote bridge for `workspace_id` during a prolonged control-plane outage
    /// while preserving dirty rooms and dirty Roost sessions as pending offline work so they
    /// are flushed automatically when the workspace re-attaches.
    pub(super) fn detach_workspace_for_outage(&self, workspace_id: &str) {
        self.teardown_workspace_internal(workspace_id, true);
    }

    fn teardown_workspace_internal(&self, workspace_id: &str, preserve_dirty: bool) {
        // Remove the link first so any concurrent edits queue into pending_offline_rooms
        // while we inspect in-flight push locks, then cancel the link only after collecting
        // dirty/in-flight rooms and Roost sessions.
        let removed_link = self.workspace_links.lock().remove(workspace_id);
        let dirty_rooms: Vec<DataPlaneRoom> = {
            let mut rooms = self.rooms.lock();
            let dirty = if preserve_dirty {
                rooms
                    .iter()
                    .filter(|((ws, _), entry)| {
                        ws == workspace_id
                            && (entry.dirty.load(Ordering::SeqCst)
                                || entry.push_queued.load(Ordering::SeqCst)
                                || entry.lock.try_lock().is_err())
                    })
                    .map(|((_, room), _)| room.clone())
                    .collect()
            } else {
                Vec::new()
            };
            rooms.retain(|(ws, _), _| ws != workspace_id);
            dirty
        };
        if preserve_dirty {
            self.roost.detach_workspace_for_outage(workspace_id);
        } else {
            self.roost.remove_workspace(workspace_id);
        }
        if let Some(link) = removed_link {
            link.shutdown();
        }
        {
            let mut gens = self.room_sync_generations.lock();
            gens.retain(|(ws, _), _| ws != workspace_id);
            self.ctx
                .sync_port
                .clear_remote_workspace_bootstrap(&WorkspaceId(workspace_id.to_string()))
                .log_debug_if_err("cloud_bridge.clear_remote_workspace_bootstrap");
        }
        self.sync_machines.lock().remove(workspace_id);
        self.synced_schedules
            .lock()
            .retain(|(ws, _)| ws != workspace_id);
        self.synced_remote_flocks
            .lock()
            .retain(|(ws, _)| ws != workspace_id);
        let removed_watchers: Vec<Arc<SessionWatcherState>> = {
            let mut watchers = self.session_watchers.lock();
            let keys: Vec<(String, String)> = watchers
                .keys()
                .filter(|(ws, _)| ws == workspace_id)
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|k| watchers.remove(&k))
                .collect()
        };
        for watcher in removed_watchers {
            watcher.cancel.cancel();
            watcher.transient_wake.notify_one();
        }
        if preserve_dirty {
            for room in dirty_rooms {
                self.queue_offline_room(workspace_id, &room);
            }
        } else {
            self.pending_offline_rooms.lock().remove(workspace_id);
            self.clear_workspace_today_pending(workspace_id);
        }
        self.active_session_presence
            .lock()
            .retain(|(ws, _), _| ws != workspace_id);
        self.presence_states.lock().remove(workspace_id);
        self.registration.on_workspace_removed(workspace_id);
        self.notify_link_state_changed();
    }

    /// Runs normal (non-410) Meta SSE catch-up recovery:
    /// 1. Wakes and resets push backoff for any dirty rooms in `workspace_id`.
    /// 2. Re-queues any rooms that were marked dirty while offline.
    /// 3. Flushes offline Roost writes for `workspace_id`.
    /// 4. Re-runs session and schedule sync asynchronously on `link`.
    pub(super) fn on_meta_sse_caught_up(
        self: &Arc<Self>,
        workspace_id: &str,
        link: &Arc<WorkspaceCloudLink>,
    ) {
        link.wake_push_retries();
        for offline_room in self.take_offline_rooms(workspace_id) {
            let coord = Arc::clone(self);
            let ws_owned = workspace_id.to_string();
            link.spawn(async move {
                coord.push_room_delta(&ws_owned, offline_room).await;
            });
        }
        self.roost.flush_offline_workspace(Arc::clone(link));
        let coord = Arc::clone(self);
        let ws = workspace_id.to_string();
        link.spawn(async move {
            coord.ensure_machine_sessions_synced(&ws).await;
            coord.ensure_workspace_schedules_synced(&ws).await;
        });
    }

    /// Marks all currently attached plaintext workspace remote bridges offline without
    /// touching local runtime state or encrypted workspace links.
    pub(super) fn mark_plaintext_bridges_offline(&self) -> Vec<String> {
        let plaintext_ws: Vec<String> = self
            .workspace_links
            .lock()
            .keys()
            .filter(|ws| self.workspace_stream_mode(ws) == WorkspaceStreamMode::Plaintext)
            .cloned()
            .collect();
        for ws in &plaintext_ws {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws,
                "control-plane outage grace window elapsed; marking plaintext remote bridge offline"
            );
            self.detach_workspace_for_outage(ws);
        }
        plaintext_ws
    }

    /// Enforces control-plane outage policy during `refresh_catalog_loop` retries:
    /// plaintext bridges detach after [`CONTROL_PLANE_OUTAGE_GRACE_MS`], while encrypted
    /// bridges stay attached until [`ENCRYPTED_AUTHORITY_LIMIT_MS`] passes without a
    /// catalog refresh or background ledger confirmation.
    pub(super) fn enforce_control_plane_outage(
        self: &Arc<Self>,
        tracker: &mut ControlPlaneOutageTracker,
    ) {
        let now_mono = self.ctx.clock.now_monotonic_ms().as_u64();
        let provider = self.e2ee_provider.read().clone();
        let mut encrypted_confirmed: BTreeMap<String, Option<u64>> = BTreeMap::new();
        {
            let links = self.workspace_links.lock();
            for ws in links.keys() {
                if self.workspace_stream_mode(ws) == WorkspaceStreamMode::Encrypted {
                    let confirmed = provider
                        .as_ref()
                        .and_then(|p| p.last_authority_confirmed_monotonic_ms(ws));
                    encrypted_confirmed.insert(ws.clone(), confirmed);
                }
            }
        }
        for ws in &tracker.suspended_encrypted {
            encrypted_confirmed.entry(ws.clone()).or_insert_with(|| {
                provider
                    .as_ref()
                    .and_then(|p| p.last_authority_confirmed_monotonic_ms(ws))
            });
        }

        let actions = tracker.on_catalog_retry(now_mono, &encrypted_confirmed);
        if actions.mark_plaintext_offline {
            drop(self.mark_plaintext_bridges_offline());
        }
        for ws in actions.suspend_encrypted {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws,
                "suspending encrypted remote bridge: control-plane outage exceeded authority limit without ledger confirmation"
            );
            self.detach_workspace_for_outage(&ws);
        }
        for ws in actions.resume_encrypted {
            lody_telemetry::tracing::info!(
                workspace_id = %ws,
                "resuming encrypted remote bridge after background ledger confirmation"
            );
            if self.workspace_link_for(&ws).is_none() && self.reserve_workspace_bootstrap(&ws) {
                let coord = Arc::clone(self);
                tokio::spawn(async move {
                    coord.bootstrap_workspace_reserved(ws).await;
                });
            }
        }
    }
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
