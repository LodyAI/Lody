use crate::loro_session_lifecycle::{dp_read_session_meta_entry, workspace_slot_session_ids};
use crate::loro_session_runner::LoroSessionRunner;
use crate::session_history_sink::active_turn_id;
use crate::text::non_empty_str;
use lody_ports::{DataPlaneSyncPort, PtyPort, SessionId, WorkspaceId};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Closes all local non-agent resources bound to a session: PTY terminals, web preview,
/// iOS simulator, and Android emulator. Idempotent and safe to call even when no agent
/// runtime slot exists.
pub(crate) fn close_session_local_resources(
    pty: &dyn PtyPort,
    close_preview: impl FnOnce(),
    host_instance: Option<&str>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) {
    pty.close_session_terminals(session_id);
    close_preview();
    if let Some(host_instance) = host_instance {
        crate::app_service::mcp_simulator_runtime::close_ios_simulator_session_for_host(
            host_instance,
            workspace_id,
            session_id,
        );
        crate::app_service::mcp_simulator_runtime::close_android_emulator_session_for_host(
            host_instance,
            workspace_id,
            session_id,
        );
    }
}

/// Tracks per-session cleanup and observed ownership so repeated Meta ticks do not
/// re-run preview cleanup for already-cleaned sessions while still catching archive,
/// delete, machine handoff, and user reassignment transitions even without an agent slot.
#[derive(Default)]
pub(crate) struct SessionLifecycleTracker {
    cleaned_sessions: BTreeSet<(String, String)>,
    observed_owned_owners: BTreeMap<(String, String), Option<String>>,
}

impl SessionLifecycleTracker {
    pub(crate) fn mark_cleaned(&mut self, workspace_id: &str, session_id: &str) {
        let key = (workspace_id.to_string(), session_id.to_string());
        self.cleaned_sessions.insert(key.clone());
        self.observed_owned_owners.remove(&key);
    }

    pub(crate) fn was_observed_active(&self, workspace_id: &str, session_id: &str) -> bool {
        self.observed_owned_owners
            .contains_key(&(workspace_id.to_string(), session_id.to_string()))
    }

    /// Records an active session owned by this machine. Returns `true` when the session's
    /// owner `userId` changed from a previously observed user to a different owner.
    pub(crate) fn record_active_owned(
        &mut self,
        workspace_id: &str,
        session_id: &str,
        owner_user_id: Option<&str>,
    ) -> bool {
        let key = (workspace_id.to_string(), session_id.to_string());
        self.cleaned_sessions.remove(&key);
        let new_owner = owner_user_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let changed = self
            .observed_owned_owners
            .get(&key)
            .is_some_and(|old| old.is_some() && *old != new_owner);
        self.observed_owned_owners.insert(key, new_owner);
        changed
    }

    // Keep the previous owner until a point read proves a change. An
    // incomplete scan or a failed lookup cannot erase the account fence.
    fn missing_owned_sessions(
        &self,
        workspace_id: &str,
        scanned: &BTreeSet<&str>,
    ) -> BTreeSet<String> {
        self.observed_owned_owners
            .keys()
            .filter(|(ws, sid)| ws == workspace_id && !scanned.contains(sid.as_str()))
            .map(|(_, sid)| sid.clone())
            .collect()
    }
}

impl LoroSessionRunner {
    pub(crate) fn close_session_local_resources(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let host_instance = self.host_instance.read().clone();
        close_session_local_resources(
            &*self.deps.pty,
            || {
                self.close_session_preview(workspace_id, session_id);
                self.release_session_plugin_mcp(workspace_id, session_id);
                self.release_workflow_provider_lease(workspace_id, session_id);
            },
            host_instance.as_deref(),
            workspace_id,
            &SessionId(session_id.to_string()),
        );
    }

    /// Closes all local resources for a session (terminals, web preview, iOS simulator,
    /// Android emulator, active child sessions on this machine, and the agent runtime)
    /// and returns only after all terminals and agent processes have finished shutting down.
    ///
    /// Safe to call before removing a session's git worktree. Pass
    /// `write_archive_state = true` when archiving an owned session, or `false` when
    /// deleting a session or releasing one that moved to another machine or user.
    pub(crate) async fn close_session_all_resources(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        write_archive_state: bool,
    ) {
        self.close_session_all_resources_with_sessions(
            workspace_id,
            session_id,
            write_archive_state,
            None,
        )
        .await;
    }

    pub(crate) async fn close_session_all_resources_with_sessions(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        write_archive_state: bool,
        scanned_sessions: Option<&[lody_ports::LoroMetaSessionInfo]>,
    ) {
        self.close_session_local_resources(workspace_id, session_id);

        let descendants = match scanned_sessions {
            Some(sessions) => collect_owned_descendant_session_ids_from_slice(
                sessions,
                &self.deps.machine_id.0,
                session_id,
            ),
            None => {
                collect_owned_descendant_session_ids(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    self.deps.machine_id.0.clone(),
                    session_id.to_string(),
                )
                .await
            }
        };
        for child_sid in descendants {
            if !self.needs_session_cleanup(&workspace_id.0, &child_sid) {
                continue;
            }
            self.close_session_local_resources(workspace_id, &child_sid);
            if write_archive_state {
                self.stop_session_runtime(workspace_id, &child_sid).await;
            } else {
                self.release_foreign_session_runtime(workspace_id, &child_sid)
                    .await;
            }
            self.lifecycle_tracker
                .lock()
                .mark_cleaned(&workspace_id.0, &child_sid);
        }

        let needs_reschedule = if write_archive_state {
            self.stop_session_runtime(workspace_id, session_id).await
        } else {
            self.release_foreign_session_runtime(workspace_id, session_id)
                .await;
            false
        };
        self.lifecycle_tracker
            .lock()
            .mark_cleaned(&workspace_id.0, session_id);
        if needs_reschedule {
            self.reschedule_if_owned_in_meta(workspace_id, session_id)
                .await;
        }
    }

    pub(crate) fn needs_session_cleanup(&self, workspace_id: &str, session_id: &str) -> bool {
        if self.has_local_session_runtime_state(workspace_id, session_id) {
            return true;
        }
        let mut tracker = self.lifecycle_tracker.lock();
        if tracker.was_observed_active(workspace_id, session_id) {
            return true;
        }
        // First sight of an already-archived or already-deleted session with no local
        // runtime state: mark it cleaned without running teardown or rebuilding child maps.
        tracker.mark_cleaned(workspace_id, session_id);
        false
    }

    pub(crate) fn record_active_session_observed(
        &self,
        workspace_id: &str,
        session_id: &str,
        owner_user_id: Option<&str>,
    ) -> bool {
        self.lifecycle_tracker
            .lock()
            .record_active_owned(workspace_id, session_id, owner_user_id)
    }

    /// A scan may precede Session creation and the first accepted input.
    /// Recheck missing slots and previously observed owners together. Feed
    /// live rows back through the same account-change and dispatch checks.
    pub(crate) async fn reconcile_moved_sessions(
        &self,
        workspace_id: &WorkspaceId,
        sessions: &mut Vec<lody_ports::LoroMetaSessionInfo>,
        tombstoned: &[lody_ports::LoroMetaSessionInfo],
    ) {
        let mid = &self.deps.machine_id.0;
        let scanned = sessions
            .iter()
            .chain(tombstoned)
            .filter(|info| info.machine_id == *mid)
            .map(|info| info.session_id.as_str())
            .collect::<BTreeSet<_>>();
        let observed = self
            .lifecycle_tracker
            .lock()
            .missing_owned_sessions(&workspace_id.0, &scanned);
        let slots = workspace_slot_session_ids(&self.slots, workspace_id)
            .into_iter()
            .filter(|sid| !scanned.contains(sid.as_str()))
            .collect::<BTreeSet<_>>();
        for sid in observed.union(&slots) {
            let info = match dp_read_session_meta_entry(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                sid.clone(),
            )
            .await
            {
                Ok(Some(info))
                    if info.machine_id == *mid && !info.is_archived && !info.is_deleted =>
                {
                    sessions.push(info);
                    continue;
                }
                Ok(info) => info,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = %sid,
                        error = %err,
                        "reconcile_moved_sessions meta lookup failed"
                    );
                    continue;
                }
            };
            let archived = info
                .as_ref()
                .is_some_and(|row| row.machine_id == *mid && row.is_archived);
            if !slots.contains(sid) {
                self.close_session_all_resources_with_sessions(
                    workspace_id,
                    sid,
                    archived,
                    Some(sessions),
                )
                .await;
            } else if archived {
                self.archive_session(workspace_id, sid).await;
            } else if info.is_some()
                || observed.contains(sid)
                || self
                    .slots
                    .lock()
                    .get(&(workspace_id.0.clone(), sid.clone()))
                    .is_some_and(|slot| {
                        let guard = slot.lock();
                        guard.warm.is_some()
                            || guard.state.is_busy()
                            || guard.idle_pump.is_some()
                            || guard.in_flight_turn_id.is_some()
                    })
            {
                // An offer can precede the first Meta row. Only an established
                // slot treats an absent row as evidence of ownership loss.
                self.release_foreign_session(workspace_id, sid).await;
            }
        }
    }

    /// Cancels any currently running or pre-submit turn on sessions in `workspace_id`
    /// whose own metadata or any ancestor in the session tree has `collaborationStopped: true`.
    pub(crate) async fn reconcile_collaboration_stops(&self, workspace_id: &WorkspaceId) {
        let candidates: Vec<(String, Option<String>)> = {
            let slots = self.slots.lock();
            slots
                .iter()
                .filter(|((ws, _), _)| ws == &workspace_id.0)
                .filter_map(|((_, sid), slot)| {
                    let guard = slot.lock();
                    if guard.state.is_archived()
                        || guard.ownership_lost
                        || guard.state.is_cancelling()
                    {
                        return None;
                    }
                    if !guard.state.is_busy() && guard.in_flight_turn_id.is_none() {
                        return None;
                    }
                    let target_turn_id = active_turn_id(&guard.state)
                        .map(ToOwned::to_owned)
                        .or_else(|| guard.in_flight_turn_id.clone());
                    Some((sid.clone(), target_turn_id))
                })
                .collect()
        };
        if candidates.is_empty() {
            return;
        }
        for (sid, target_turn_id) in candidates {
            if is_session_collaboration_stopped(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                sid.clone(),
            )
            .await
            {
                let _outcome = self
                    .apply_cancel_event_targeted(
                        workspace_id,
                        &sid,
                        target_turn_id.as_deref(),
                        false,
                        None,
                        false,
                    )
                    .await;
            }
        }
    }
}

fn collect_owned_descendant_session_ids_from_slice(
    sessions: &[lody_ports::LoroMetaSessionInfo],
    machine_id: &str,
    root_session_id: &str,
) -> Vec<String> {
    let mut by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for info in sessions {
        if info.machine_id != machine_id {
            continue;
        }
        if let Some(parent_id) = info
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            by_parent
                .entry(parent_id)
                .or_default()
                .push(info.session_id.as_str());
        }
    }
    let mut descendants = Vec::new();
    let mut queue = vec![root_session_id];
    let mut seen = BTreeSet::from([root_session_id]);
    while let Some(parent) = queue.pop() {
        if let Some(mut children) = by_parent.remove(parent) {
            children.sort_unstable();
            for child_id in children {
                if seen.insert(child_id) {
                    descendants.push(child_id.to_string());
                    queue.push(child_id);
                }
            }
        }
    }
    descendants
}

async fn collect_owned_descendant_session_ids(
    dp: Arc<dyn DataPlaneSyncPort>,
    workspace_id: WorkspaceId,
    machine_id: String,
    root_session_id: String,
) -> Vec<String> {
    tokio::task::spawn_blocking(move || {
        let Ok(scan) = dp.scan_machine_session_lifecycle(&workspace_id, &machine_id) else {
            return Vec::new();
        };
        collect_owned_descendant_session_ids_from_slice(&scan.active, &machine_id, &root_session_id)
    })
    .await
    .unwrap_or_default()
}

async fn is_session_collaboration_stopped(
    dp: Arc<dyn DataPlaneSyncPort>,
    workspace_id: WorkspaceId,
    session_id: String,
) -> bool {
    tokio::task::spawn_blocking(move || {
        let mut visited = BTreeSet::new();
        let mut current = Some(session_id);
        while let Some(sid) = current {
            if !visited.insert(sid.clone()) {
                break;
            }
            let Ok(Some(fields)) = dp.read_session_meta_fields_map(&workspace_id, &sid) else {
                return false;
            };
            if fields.get("collaborationStopped").and_then(Value::as_bool) == Some(true) {
                return true;
            }
            current = resolve_tree_parent_id(&fields);
        }
        false
    })
    .await
    .unwrap_or(false)
}

pub(crate) fn resolve_tree_parent_id(fields: &serde_json::Map<String, Value>) -> Option<String> {
    if let Some(parent) = non_empty_str(fields.get("parentSessionId")) {
        return Some(parent.to_owned());
    }
    if let Some(raw_parent_conv) = fields.get("parentConversationId") {
        return non_empty_str(Some(raw_parent_conv)).map(ToOwned::to_owned);
    }
    non_empty_str(fields.get("openedBySessionId")).map(ToOwned::to_owned)
}
