use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink, WorkspaceId};
use crate::cloud_link::{StreamBackoff, WorkspaceStreamMode, WorkspaceTokenRefresher};
use lody_ports::{
    ErrorCode, LocalMachineRegistration, MachineAccessDecision, PortError, PortErrorKind,
    RemoteCloudDiagnostics, RemoteRegistrationState, RemoteWorkspaceDiagnostic,
};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;

#[derive(Debug, Clone)]
pub(super) struct WorkspaceRegistrationRecord {
    pub(super) state: RemoteRegistrationState,
    pub(super) recoverable: bool,
    pub(super) attempt: u32,
    pub(super) error_code: Option<String>,
    pub(super) last_error: Option<String>,
    pub(super) hint: Option<String>,
    pub(super) updated_at_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub(super) struct CatalogFailureRecord {
    pub(super) state: RemoteRegistrationState,
    pub(super) error_code: String,
    pub(super) message: String,
}

#[derive(Debug, Clone, Default)]
pub(super) struct WorkspacePresenceState {
    pub(super) published: bool,
    pub(super) consecutive_failures: u32,
    pub(super) error_code: Option<String>,
    pub(super) last_error: Option<String>,
    pub(super) updated_at_ms: Option<u64>,
}

#[derive(Default)]
pub(super) struct CloudRegistrationTracker {
    /// Signed write IDs remain claimed across receiver replacement and link reconnects.
    pub(super) streams_write_claims: super::code_collab_v3_streams::StreamsReplayWindow,
    /// A successful legacy registration or canUse probe does not attest a v3 snapshot.
    pub(super) streams_read_contexts:
        Mutex<BTreeMap<String, lody_ports::CodeCollabV3StreamsContextSnapshot>>,
    catalog_failure: Mutex<Option<CatalogFailureRecord>>,
    workspaces: Mutex<BTreeMap<String, WorkspaceRegistrationRecord>>,
    presence: Mutex<BTreeMap<String, WorkspacePresenceState>>,
    activated_links: Mutex<BTreeMap<String, u64>>,
    spawned_links: Mutex<BTreeSet<u64>>,
    deferred_remote_names: Mutex<BTreeMap<String, Option<String>>>,
    retry_inflight: Mutex<BTreeSet<(String, u64)>>,
}

pub(super) fn sanitize_error_text(raw: &str, token: &str) -> String {
    if token.is_empty() {
        return raw.to_string();
    }
    raw.replace(token, "[redacted]")
}

fn is_transport_or_timeout_error(err: &PortError) -> bool {
    if err.code == ErrorCode::Timeout {
        return true;
    }
    let mut cur = std::error::Error::source(err);
    while let Some(src) = cur {
        if src.is::<reqwest::Error>() {
            return true;
        }
        cur = src.source();
    }
    false
}

pub(super) fn classify_error_category(
    err: &PortError,
    is_registration_step: bool,
) -> RemoteRegistrationState {
    if err.kind == PortErrorKind::Forbidden
        || err.kind == PortErrorKind::Unauthorized
        || err.disposition.is_auth_revoked()
    {
        return RemoteRegistrationState::AuthRejected;
    }
    if is_transport_or_timeout_error(err) {
        return RemoteRegistrationState::NetworkUnreachable;
    }
    if is_registration_step {
        return RemoteRegistrationState::NotRegistered;
    }
    if err.kind == PortErrorKind::Unavailable {
        return RemoteRegistrationState::NetworkUnreachable;
    }
    RemoteRegistrationState::NotRegistered
}

fn error_code_and_hint(
    state: RemoteRegistrationState,
    err: &PortError,
    is_registration_step: bool,
) -> (String, Option<String>) {
    match state {
        RemoteRegistrationState::NetworkUnreachable => (
            "backend_network_unreachable".to_string(),
            Some(
                "Cannot reach the Lody backend; check network connectivity. Synchronization and registration will retry automatically."
                    .to_string(),
            ),
        ),
        RemoteRegistrationState::AuthRejected => (
            if err.kind == PortErrorKind::Forbidden {
                "workspace_forbidden".to_string()
            } else {
                "cloud_auth_rejected".to_string()
            },
            Some(
                "Backend credentials were rejected or access was revoked. Re-authorize this machine with `lody login --auth <credential>`."
                    .to_string(),
            ),
        ),
        RemoteRegistrationState::NotRegistered => (
            if is_registration_step {
                "machine_not_registered".to_string()
            } else {
                err.code.as_str().to_string()
            },
            Some(
                "Machine is not registered with the backend for this workspace and will not appear online until registration succeeds; retrying in background. If persistent, re-pair with `lody login --auth <credential>`."
                    .to_string(),
            ),
        ),
        RemoteRegistrationState::Pending | RemoteRegistrationState::Registered => {
            (err.code.as_str().to_string(), None)
        }
    }
}

impl CloudRegistrationTracker {
    pub(super) fn record_catalog_success(&self) {
        *self.catalog_failure.lock() = None;
    }

    pub(super) fn record_catalog_error(&self, err: &PortError, token: &str) {
        let state = classify_error_category(err, false);
        let code = match state {
            RemoteRegistrationState::NetworkUnreachable => "backend_network_unreachable",
            RemoteRegistrationState::AuthRejected => "cloud_auth_rejected",
            _ => err.code.as_str(),
        };
        *self.catalog_failure.lock() = Some(CatalogFailureRecord {
            state,
            error_code: code.to_string(),
            message: sanitize_error_text(&err.message, token),
        });
    }

    pub(super) fn record_workspace_registered(&self, workspace_id: &str, now_ms: u64) {
        self.workspaces.lock().insert(
            workspace_id.to_string(),
            WorkspaceRegistrationRecord {
                state: RemoteRegistrationState::Registered,
                recoverable: false,
                attempt: 0,
                error_code: None,
                last_error: None,
                hint: None,
                updated_at_ms: Some(now_ms),
            },
        );
    }

    pub(super) fn record_workspace_failure(
        &self,
        workspace_id: &str,
        err: &PortError,
        is_registration_step: bool,
        now_ms: u64,
        token: &str,
    ) {
        let state = classify_error_category(err, is_registration_step);
        let is_terminal = err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Forbidden;
        let recoverable = !is_terminal && state != RemoteRegistrationState::AuthRejected;
        let (error_code, hint) = error_code_and_hint(state, err, is_registration_step);
        let sanitized = sanitize_error_text(&err.message, token);

        let mut guard = self.workspaces.lock();
        let next_attempt = guard
            .get(workspace_id)
            .map_or(1, |prev| prev.attempt.saturating_add(1));
        guard.insert(
            workspace_id.to_string(),
            WorkspaceRegistrationRecord {
                state,
                recoverable,
                attempt: next_attempt,
                error_code: Some(error_code),
                last_error: Some(sanitized),
                hint,
                updated_at_ms: Some(now_ms),
            },
        );
    }

    pub(super) fn record_presence_success(&self, workspace_id: &str, now_ms: u64) -> bool {
        let mut guard = self.presence.lock();
        let was_online = guard.get(workspace_id).is_some_and(|p| p.published);
        guard.insert(
            workspace_id.to_string(),
            WorkspacePresenceState {
                published: true,
                consecutive_failures: 0,
                error_code: None,
                last_error: None,
                updated_at_ms: Some(now_ms),
            },
        );
        !was_online
    }

    pub(super) fn record_presence_failure(
        &self,
        workspace_id: &str,
        err: &PortError,
        now_ms: u64,
        token: &str,
    ) {
        let code = if err.kind == PortErrorKind::Unauthorized
            || err.kind == PortErrorKind::Forbidden
            || err.disposition.is_auth_revoked()
        {
            "cloud_auth_rejected"
        } else {
            "presence_publish_failed"
        };
        let sanitized = sanitize_error_text(&err.message, token);
        let mut guard = self.presence.lock();
        let next_failures = guard
            .get(workspace_id)
            .map_or(1, |prev| prev.consecutive_failures.saturating_add(1));
        guard.insert(
            workspace_id.to_string(),
            WorkspacePresenceState {
                published: false,
                consecutive_failures: next_failures,
                error_code: Some(code.to_string()),
                last_error: Some(sanitized),
                updated_at_ms: Some(now_ms),
            },
        );
    }

    pub(super) fn remove_workspace(&self, workspace_id: &str) {
        self.workspaces.lock().remove(workspace_id);
        self.on_workspace_removed(workspace_id);
    }

    pub(super) fn on_workspace_removed(&self, workspace_id: &str) {
        self.streams_read_contexts.lock().remove(workspace_id);
        if let Some(link_id) = self.activated_links.lock().remove(workspace_id) {
            self.spawned_links.lock().remove(&link_id);
        }
        self.presence.lock().remove(workspace_id);
        self.deferred_remote_names.lock().remove(workspace_id);
        self.retry_inflight
            .lock()
            .retain(|(ws, _)| ws != workspace_id);
    }

    pub(super) fn reserve_spawned_tasks(&self, link_id: u64) -> bool {
        self.spawned_links.lock().insert(link_id)
    }

    pub(super) fn is_workspace_registered(&self, workspace_id: &str) -> bool {
        self.workspaces
            .lock()
            .get(workspace_id)
            .is_some_and(|r| r.state == RemoteRegistrationState::Registered)
    }

    pub(super) fn is_workspace_online(&self, workspace_id: &str) -> bool {
        self.is_workspace_registered(workspace_id)
            && self
                .presence
                .lock()
                .get(workspace_id)
                .is_some_and(|p| p.published)
    }

    pub(super) fn set_deferred_remote_name(&self, workspace_id: &str, name: Option<String>) {
        self.deferred_remote_names
            .lock()
            .insert(workspace_id.to_string(), name);
    }

    pub(super) fn mark_link_activated(&self, workspace_id: &str, link_id: u64) -> bool {
        let mut guard = self.activated_links.lock();
        if guard.get(workspace_id) == Some(&link_id) {
            return false;
        }
        guard.insert(workspace_id.to_string(), link_id);
        true
    }

    pub(super) fn clear_activated_link(&self, workspace_id: &str) {
        self.activated_links.lock().remove(workspace_id);
    }

    pub(super) fn is_link_activated(&self, workspace_id: &str, link_id: u64) -> bool {
        self.activated_links.lock().get(workspace_id) == Some(&link_id)
    }

    pub(super) fn reserve_retry_task(&self, workspace_id: &str, link_id: u64) -> bool {
        self.retry_inflight
            .lock()
            .insert((workspace_id.to_string(), link_id))
    }

    pub(super) fn release_retry_task(&self, workspace_id: &str, link_id: u64) {
        self.retry_inflight
            .lock()
            .remove(&(workspace_id.to_string(), link_id));
    }

    pub(super) fn snapshot(&self, coord: &CloudCoordinator) -> RemoteCloudDiagnostics {
        let known: Vec<String> = coord
            .known_cloud_workspaces
            .lock()
            .keys()
            .cloned()
            .collect();
        let mut all_ws: BTreeSet<String> = known.into_iter().collect();
        let records = self.workspaces.lock().clone();
        let presence_records = self.presence.lock().clone();
        all_ws.extend(records.keys().cloned());
        let catalog_failure = self.catalog_failure.lock().clone();
        let auth_revoked = coord.auth_revoked.load(Ordering::SeqCst);

        let mut workspaces = Vec::with_capacity(all_ws.len());
        let mut any_registered = false;
        let mut any_not_registered = false;
        let mut any_network_unreachable = false;
        let mut any_auth_rejected = false;
        let mut any_pending = false;
        let mut any_presence_degraded = false;

        for ws_id in all_ws {
            let live_link = coord
                .workspace_link_for(&ws_id)
                .is_some_and(|l| !l.cancel.is_cancelled() && !l.auth.is_revoked());
            let record_registered = records
                .get(&ws_id)
                .is_some_and(|r| r.state == RemoteRegistrationState::Registered);
            if live_link && record_registered {
                any_registered = true;
                let reg_updated_at_ms = records.get(&ws_id).and_then(|r| r.updated_at_ms);
                let pres = presence_records.get(&ws_id);
                if pres.is_some_and(|p| p.published) {
                    workspaces.push(RemoteWorkspaceDiagnostic {
                        workspace_id: ws_id,
                        state: RemoteRegistrationState::Registered,
                        online: true,
                        recoverable: false,
                        attempt: 0,
                        error_code: None,
                        last_error: None,
                        hint: None,
                        updated_at_ms: pres.and_then(|p| p.updated_at_ms).or(reg_updated_at_ms),
                        duplicate_machine: false,
                    });
                } else if let Some(p) = pres.filter(|p| p.consecutive_failures > 0) {
                    any_presence_degraded = true;
                    workspaces.push(RemoteWorkspaceDiagnostic {
                        workspace_id: ws_id,
                        state: RemoteRegistrationState::Registered,
                        online: false,
                        recoverable: true,
                        attempt: p.consecutive_failures,
                        error_code: p
                            .error_code
                            .clone()
                            .or_else(|| Some("presence_publish_failed".to_string())),
                        last_error: p.last_error.clone(),
                        hint: Some(
                            "Machine is registered, but cloud presence heartbeat publish failed; retrying in background while local sync and authorized RPCs remain active."
                                .to_string(),
                        ),
                        updated_at_ms: p.updated_at_ms.or(reg_updated_at_ms),
                        duplicate_machine: false,
                    });
                } else {
                    any_pending = true;
                    workspaces.push(RemoteWorkspaceDiagnostic {
                        workspace_id: ws_id,
                        state: RemoteRegistrationState::Registered,
                        online: false,
                        recoverable: true,
                        attempt: 0,
                        error_code: None,
                        last_error: None,
                        hint: None,
                        updated_at_ms: reg_updated_at_ms,
                        duplicate_machine: false,
                    });
                }
                continue;
            }
            if let Some(rec) = records.get(&ws_id) {
                match rec.state {
                    RemoteRegistrationState::Registered => any_pending = true,
                    RemoteRegistrationState::Pending => any_pending = true,
                    RemoteRegistrationState::NotRegistered => any_not_registered = true,
                    RemoteRegistrationState::NetworkUnreachable => any_network_unreachable = true,
                    RemoteRegistrationState::AuthRejected => any_auth_rejected = true,
                }
                let reported_state = if rec.state == RemoteRegistrationState::Registered {
                    RemoteRegistrationState::Pending
                } else {
                    rec.state
                };
                workspaces.push(RemoteWorkspaceDiagnostic {
                    workspace_id: ws_id,
                    state: reported_state,
                    online: false,
                    recoverable: rec.recoverable,
                    attempt: rec.attempt,
                    error_code: rec.error_code.clone(),
                    last_error: rec.last_error.clone(),
                    hint: rec.hint.clone(),
                    updated_at_ms: rec.updated_at_ms,
                    duplicate_machine: false,
                });
            } else {
                any_pending = true;
                workspaces.push(RemoteWorkspaceDiagnostic {
                    workspace_id: ws_id,
                    state: RemoteRegistrationState::Pending,
                    online: false,
                    recoverable: true,
                    attempt: 0,
                    error_code: None,
                    last_error: None,
                    hint: None,
                    updated_at_ms: None,
                    duplicate_machine: false,
                });
            }
        }

        let catalog_is_network = catalog_failure
            .as_ref()
            .is_some_and(|c| c.state == RemoteRegistrationState::NetworkUnreachable);
        let catalog_is_auth = catalog_failure
            .as_ref()
            .is_some_and(|c| c.state == RemoteRegistrationState::AuthRejected);

        let backend_reachable = if catalog_is_network {
            false
        } else if any_registered || any_not_registered || any_auth_rejected || catalog_is_auth {
            true
        } else {
            !any_network_unreachable
        };

        let connection_state = if auth_revoked || catalog_is_auth {
            "auth_rejected"
        } else if !backend_reachable {
            "network_unreachable"
        } else if any_not_registered {
            if any_registered {
                "degraded"
            } else {
                "machine_not_registered"
            }
        } else if any_presence_degraded || any_auth_rejected {
            "degraded"
        } else if any_pending {
            "connecting"
        } else {
            "connected"
        }
        .to_string();

        for workspace in &mut workspaces {
            workspace.duplicate_machine = coord.has_duplicate_machine(&workspace.workspace_id);
        }
        RemoteCloudDiagnostics {
            connection_state,
            backend_reachable,
            auth_revoked,
            catalog_error_code: catalog_failure.as_ref().map(|c| c.error_code.clone()),
            catalog_error: catalog_failure.as_ref().map(|c| c.message.clone()),
            workspaces,
        }
    }
}

pub(super) enum InitialRegistrationVerdict {
    Registered,
    AssumedRegisteredByCanUse,
    DegradedUnregistered,
}

fn is_auth_error(err: &PortError) -> bool {
    err.kind == PortErrorKind::Forbidden
        || err.kind == PortErrorKind::Unauthorized
        || err.disposition.is_auth_revoked()
}

impl CloudCoordinator {
    pub(super) async fn attempt_initial_machine_registration(
        &self,
        workspace_id: &str,
    ) -> Result<InitialRegistrationVerdict, PortError> {
        let is_plaintext =
            self.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Plaintext;
        match self
            .upsert_machine_registration_with_reload(workspace_id)
            .await
        {
            Ok(()) => Ok(InitialRegistrationVerdict::Registered),
            Err(err) if is_auth_error(&err) => {
                self.record_registration_failure(workspace_id, &err, true);
                Err(err)
            }
            Err(err) if is_plaintext => {
                match self.probe_local_machine_can_use(workspace_id).await {
                    Ok(MachineAccessDecision::Allowed) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = workspace_id,
                            error_code = err.code.as_str(),
                            error = %err,
                            "upsertMachineRegistration failed temporarily, but canUse still allows machine; keeping workspace online with background refresh"
                        );
                        Ok(InitialRegistrationVerdict::AssumedRegisteredByCanUse)
                    }
                    Err(probe_err) if is_auth_error(&probe_err) => {
                        self.record_registration_failure(workspace_id, &probe_err, true);
                        Err(probe_err)
                    }
                    _ => {
                        self.record_registration_failure(workspace_id, &err, true);
                        lody_telemetry::tracing::warn!(
                            workspace_id = workspace_id,
                            error_code = err.code.as_str(),
                            error = %err,
                            "machine registration failed; keeping independent stream sync degraded without online presence until retry succeeds"
                        );
                        Ok(InitialRegistrationVerdict::DegradedUnregistered)
                    }
                }
            }
            Err(err) => {
                // A failed encrypted bootstrap has no plaintext canUse fallback.
                self.record_registration_failure(workspace_id, &err, true);
                Err(err)
            }
        }
    }

    pub(super) async fn activate_registered_dispatch(
        self: &Arc<Self>,
        workspace_id: &str,
        link: &Arc<WorkspaceCloudLink>,
    ) {
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return;
        }
        if !self
            .registration
            .mark_link_activated(workspace_id, link.link_id)
        {
            self.record_registration_success(workspace_id);
            if !self.registration.is_workspace_online(workspace_id) {
                self.publish_machine_presence_once(link).await;
            }
            return;
        }

        let preserved_remote_name = self
            .registration
            .deferred_remote_names
            .lock()
            .get(workspace_id)
            .cloned()
            .flatten();
        let reg = LocalMachineRegistration {
            host_type: self.ctx.host_type,
            machine_id: self.ctx.machine_id.clone(),
            machine_name: preserved_remote_name
                .unwrap_or_else(|| self.ctx.default_machine_name.clone()),
            owner_user_id: self.cloud_user_id.lock().clone(),
            cli_version: self.ctx.cli_version.clone(),
            os: self.ctx.os.clone(),
        };
        let reg_name = reg.machine_name.clone();
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws_owned = WorkspaceId(workspace_id.to_string());
        if let Some(res) =
            tokio::task::spawn_blocking(move || sync_port.register_local_machine(&ws_owned, &reg))
                .await
                .warn_on_err("cloud_bridge.register_local_machine_join")
            && res
                .warn_on_err("cloud_bridge.register_local_machine")
                .is_some()
        {
            emit_parity_event(&ParityTraceEvent::MachineRegistered {
                workspace_id: workspace_id.to_string(),
                machine_id: self.ctx.machine_id.clone(),
                machine_name: reg_name,
            });
        }

        self.flush_room(workspace_id, DataPlaneRoom::Meta).await;
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, DataPlaneRoom::Meta);

        let should_spawn = self.registration.reserve_spawned_tasks(link.link_id);
        // The ephemeral machine monitor speaks only the plaintext meta protocol.
        // Encrypted hosts publish their own authenticated presence below.
        if should_spawn
            && self.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Plaintext
        {
            let refresher: Arc<dyn WorkspaceTokenRefresher> =
                Arc::clone(self) as Arc<dyn WorkspaceTokenRefresher>;
            self.monitor
                .spawn_workspace_sse(Arc::clone(link), refresher);
        }
        // Record backend registration success separately from presence heartbeat publication so
        // an initial heartbeat failure leaves the link, Today sync, and authorized RPCs intact
        // without falsely reporting online to `doctor`.
        self.record_registration_success(workspace_id);
        self.publish_machine_presence_once(link).await;
        if should_spawn {
            if self.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Plaintext {
                self.spawn_presence_tasks(Arc::clone(link));
                self.spawn_agent_rpc(Arc::clone(link));
            } else {
                self.spawn_machine_heartbeat(Arc::clone(link));
            }
        }
    }

    pub(super) fn spawn_machine_registration_retry(
        self: &Arc<Self>,
        workspace_id: &str,
        link: Arc<WorkspaceCloudLink>,
        soft_refresh_initially: bool,
    ) {
        if self.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Plaintext {
            return;
        }
        let link_id = link.link_id;
        if !self.registration.reserve_retry_task(workspace_id, link_id) {
            return;
        }
        let coord = Arc::clone(self);
        let ws_owned = workspace_id.to_string();
        let link_task = Arc::clone(&link);
        link.spawn(async move {
            struct RetryGuard(Arc<CloudCoordinator>, String, u64);
            impl Drop for RetryGuard {
                fn drop(&mut self) {
                    self.0.registration.release_retry_task(&self.1, self.2);
                }
            }
            let _guard = RetryGuard(Arc::clone(&coord), ws_owned.clone(), link_id);
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5245_4752_4554_5259,
                &[&coord.ctx.machine_id, &ws_owned],
            ));
            let mut reg_rx = coord.registration_wakeup_tx.subscribe();
            let first_delay = if soft_refresh_initially {
                std::time::Duration::from_millis(250)
            } else {
                let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                backoff.on_connection_closed(None, now_mono, None)
            };
            if !first_delay.is_zero() {
                tokio::select! {
                    _ = coord.root_cancel.cancelled() => return,
                    _ = link_task.cancel.cancelled() => return,
                    _ = tokio::time::sleep(first_delay) => {}
                    changed = reg_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                }
            }
            loop {
                if coord.root_cancel.is_cancelled()
                    || link_task.cancel.is_cancelled()
                    || link_task.auth.is_revoked()
                {
                    return;
                }
                match coord
                    .upsert_machine_registration_with_reload(&ws_owned)
                    .await
                {
                    Ok(()) => {
                        if !coord.registration.is_link_activated(&ws_owned, link_id) {
                            coord
                                .activate_registered_dispatch(&ws_owned, &link_task)
                                .await;
                        } else {
                            coord.record_registration_success(&ws_owned);
                            if !coord.registration.is_workspace_online(&ws_owned) {
                                coord.publish_machine_presence_once(&link_task).await;
                            }
                        }
                        return;
                    }
                    Err(err) if is_auth_error(&err) => {
                        coord.handle_registration_auth_revocation(&ws_owned, &link_task, &err);
                        return;
                    }
                    Err(err) => {
                        match coord.probe_local_machine_can_use(&ws_owned).await {
                            Ok(MachineAccessDecision::Allowed) => {
                                if !coord.registration.is_link_activated(&ws_owned, link_id) {
                                    coord
                                        .activate_registered_dispatch(&ws_owned, &link_task)
                                        .await;
                                } else {
                                    coord.record_registration_success(&ws_owned);
                                    if !coord.registration.is_workspace_online(&ws_owned) {
                                        coord.publish_machine_presence_once(&link_task).await;
                                    }
                                }
                            }
                            Err(probe_err) if is_auth_error(&probe_err) => {
                                coord.handle_registration_auth_revocation(
                                    &ws_owned, &link_task, &probe_err,
                                );
                                return;
                            }
                            Ok(MachineAccessDecision::Denied { .. }) => {
                                // Backend definitively reports unregistered; do not claim online.
                                coord.registration.clear_activated_link(&ws_owned);
                                coord.record_registration_failure(&ws_owned, &err, true);
                            }
                            Err(_) => {
                                if !coord.registration.is_link_activated(&ws_owned, link_id) {
                                    coord.record_registration_failure(&ws_owned, &err, true);
                                }
                            }
                        }
                        let retry_after = match err.disposition {
                            lody_ports::ErrorDisposition::Retryable { retry_after_ms } => {
                                retry_after_ms
                            }
                            _ => err.retry_after_ms(),
                        };
                        let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        if !delay.is_zero() {
                            tokio::select! {
                                _ = coord.root_cancel.cancelled() => return,
                                _ = link_task.cancel.cancelled() => return,
                                _ = tokio::time::sleep(delay) => {}
                                changed = reg_rx.changed() => {
                                    if changed.is_err() {
                                        return;
                                    }
                                    backoff = StreamBackoff::new(StreamBackoff::seed_for(
                                        0x5245_4752_4554_5259,
                                        &[&coord.ctx.machine_id, &ws_owned],
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    fn handle_registration_auth_revocation(
        &self,
        workspace_id: &str,
        link: &Arc<WorkspaceCloudLink>,
        err: &PortError,
    ) {
        self.record_registration_failure(workspace_id, err, true);
        if err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Unauthorized {
            link.auth.revoke("machine registration credentials revoked");
        }
        self.remove_workspace(workspace_id);
        self.sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .on_bootstrap_failed(err);
        lody_telemetry::tracing::warn!(
            workspace_id = workspace_id,
            error_code = err.code.as_str(),
            error = %err,
            "workspace machine registration revoked/forbidden; failing closed and isolating workspace"
        );
    }

    pub(super) fn record_registration_failure(
        &self,
        workspace_id: &str,
        err: &PortError,
        is_registration_step: bool,
    ) {
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        let token = self.session.current_config().credentials.token;
        self.registration.record_workspace_failure(
            workspace_id,
            err,
            is_registration_step,
            now_ms,
            &token,
        );
    }

    pub(super) fn record_registration_success(&self, workspace_id: &str) {
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        self.registration
            .record_workspace_registered(workspace_id, now_ms);
    }

    pub(super) fn record_presence_publish_success(&self, workspace_id: &str) {
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        let became_online = self
            .registration
            .record_presence_success(workspace_id, now_ms);
        if became_online && let Some(hook) = self.session.workspace_online_hook() {
            hook(WorkspaceId(workspace_id.to_string()));
        }
    }

    pub(super) fn record_presence_publish_failure(&self, workspace_id: &str, err: &PortError) {
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        let token = self.session.current_config().credentials.token;
        self.registration
            .record_presence_failure(workspace_id, err, now_ms, &token);
    }

    pub(super) fn record_catalog_refresh_ok(&self) {
        self.registration.record_catalog_success();
    }

    pub(super) fn record_catalog_refresh_err(&self, err: &PortError) {
        let token = self.session.current_config().credentials.token;
        self.registration.record_catalog_error(err, &token);
    }

    pub(super) fn notify_registration_wakeup(&self) {
        self.registration_wakeup_tx
            .send_modify(|v| *v = v.wrapping_add(1));
    }

    pub(super) fn trigger_cloud_recheck_internal(&self) -> bool {
        if self.root_cancel.is_cancelled() {
            return false;
        }
        if matches!(
            self.try_reload_bound_credentials(None),
            super::auth_reload::CredentialReloadOutcome::Updated(_, _)
        ) {
            self.auth_revoked.store(false, Ordering::SeqCst);
            self.record_catalog_refresh_ok();
        }
        self.notify_registration_wakeup();
        self.catalog_wakeup_tx
            .send_modify(|v| *v = v.wrapping_add(1));
        true
    }

    pub(super) fn reconnect_cloud_now_internal(&self) -> bool {
        if !self.trigger_cloud_recheck_internal() {
            return false;
        }
        if self.auth_revoked.load(Ordering::SeqCst) {
            return true;
        }
        let links: Vec<std::sync::Arc<crate::cloud_link::WorkspaceCloudLink>> =
            self.workspace_links.lock().values().cloned().collect();
        for link in links {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                continue;
            }
            if self.check_remote_pulls_allowed(&link.workspace_id).is_err() {
                continue;
            }
            link.notify_reconnect();
        }
        true
    }

    pub(super) fn spawn_missing_workspace_bootstraps(self: &std::sync::Arc<Self>) {
        if self.auth_revoked.load(Ordering::SeqCst) || self.root_cancel.is_cancelled() {
            return;
        }
        let known: Vec<String> = self.known_cloud_workspaces.lock().keys().cloned().collect();
        for workspace_id in known {
            let existing = self.workspace_link_for(&workspace_id);
            if existing
                .as_ref()
                .is_some_and(|l| l.cancel.is_cancelled() || l.auth.is_revoked())
            {
                self.remove_workspace(&workspace_id);
            }
            if let Some(link) = self.workspace_link_for(&workspace_id) {
                self.spawn_machine_registration_retry(&workspace_id, link, true);
                continue;
            }
            if let Some(guard) = self.reserve_workspace_bootstrap(&workspace_id) {
                let coord = std::sync::Arc::clone(self);
                lody_task_scope::spawn_named(
                    "backend.bootstrap_workspace.registration",
                    async move {
                        coord.bootstrap_workspace_reserved(guard).await;
                    },
                );
            }
        }
        self.notify_registration_wakeup();
    }

    pub(super) async fn bootstrap_workspace_loop(self: &std::sync::Arc<Self>, workspace_id: &str) {
        let span = lody_telemetry::cloud_sync_span("bootstrap_workspace", &self.ctx.machine_id);
        span.in_scope(|| {
            lody_telemetry::tracing::info!(
                workspace_id = workspace_id,
                "bootstrapping cloud workspace"
            );
        });
        let mut backoff =
            crate::cloud_link::StreamBackoff::new(crate::cloud_link::StreamBackoff::seed_for(
                0x424F_4F54_5354_5250,
                &[&self.ctx.machine_id, workspace_id],
            ));
        let mut reg_rx = self.registration_wakeup_tx.subscribe();
        loop {
            if self.root_cancel.is_cancelled() {
                return;
            }
            if let Some(link) = self.workspace_link_for(workspace_id)
                && (link.cancel.is_cancelled() || link.auth.is_revoked())
            {
                return;
            }
            match self
                .try_bootstrap_workspace_once_detailed(workspace_id)
                .await
            {
                Ok(_) => return,
                Err((err, is_registration_step)) => {
                    let is_terminal = err.disposition.is_auth_revoked()
                        || err.kind == PortErrorKind::Forbidden
                        || self
                            .workspace_link_for(workspace_id)
                            .is_some_and(|l| l.auth.is_revoked());
                    self.record_registration_failure(workspace_id, &err, is_registration_step);
                    if is_terminal {
                        if err.kind == PortErrorKind::Forbidden {
                            // Fail closed for this forbidden workspace so no half-bootstrapped
                            // link remains reachable, while leaving sibling workspaces intact.
                            self.remove_workspace(workspace_id);
                        }
                        self.sync_machines
                            .lock()
                            .entry(workspace_id.to_string())
                            .or_default()
                            .on_bootstrap_failed(&err);
                        lody_telemetry::tracing::warn!(
                            workspace_id = workspace_id,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud workspace bootstrap stopped due to terminal auth/permission error"
                        );
                        return;
                    }
                    let retry_after = match err.disposition {
                        lody_ports::ErrorDisposition::Retryable { retry_after_ms } => {
                            retry_after_ms
                        }
                        _ => err.retry_after_ms(),
                    };
                    let now_mono = self.ctx.clock.now_monotonic_ms().as_u64();
                    let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                    lody_telemetry::tracing::debug!(
                        workspace_id = workspace_id,
                        delay_ms = delay.as_millis() as u64,
                        error_code = err.code.as_str(),
                        error = %err,
                        "cloud workspace bootstrap failed transiently; scheduling retry"
                    );
                    if !delay.is_zero() {
                        tokio::select! {
                            _ = self.root_cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                            changed = reg_rx.changed() => {
                                if changed.is_err() {
                                    return;
                                }
                                backoff = crate::cloud_link::StreamBackoff::new(
                                    crate::cloud_link::StreamBackoff::seed_for(
                                        0x424F_4F54_5354_5250,
                                        &[&self.ctx.machine_id, workspace_id],
                                    ),
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "registration_tests.rs"]
mod tests;
