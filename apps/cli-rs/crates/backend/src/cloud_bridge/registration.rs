use super::CloudCoordinator;
use lody_ports::{
    ErrorCode, PortError, PortErrorKind, RemoteCloudDiagnostics, RemoteRegistrationState,
    RemoteWorkspaceDiagnostic,
};
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet};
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

#[derive(Default)]
pub(super) struct CloudRegistrationTracker {
    catalog_failure: Mutex<Option<CatalogFailureRecord>>,
    workspaces: Mutex<BTreeMap<String, WorkspaceRegistrationRecord>>,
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

    pub(super) fn remove_workspace(&self, workspace_id: &str) {
        self.workspaces.lock().remove(workspace_id);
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
        all_ws.extend(records.keys().cloned());
        let catalog_failure = self.catalog_failure.lock().clone();
        let auth_revoked = coord.auth_revoked.load(Ordering::SeqCst);

        let mut workspaces = Vec::with_capacity(all_ws.len());
        let mut any_registered = false;
        let mut any_not_registered = false;
        let mut any_network_unreachable = false;
        let mut any_auth_rejected = false;
        let mut any_pending = false;

        for ws_id in all_ws {
            let live_link = coord
                .workspace_link_for(&ws_id)
                .is_some_and(|l| !l.cancel.is_cancelled() && !l.auth.is_revoked());
            let record_registered = records
                .get(&ws_id)
                .is_some_and(|r| r.state == RemoteRegistrationState::Registered);
            if live_link && record_registered {
                any_registered = true;
                let updated_at_ms = records.get(&ws_id).and_then(|r| r.updated_at_ms);
                workspaces.push(RemoteWorkspaceDiagnostic {
                    workspace_id: ws_id,
                    state: RemoteRegistrationState::Registered,
                    online: true,
                    recoverable: false,
                    attempt: 0,
                    error_code: None,
                    last_error: None,
                    hint: None,
                    updated_at_ms,
                });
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
        } else if any_auth_rejected {
            "degraded"
        } else if any_pending {
            "connecting"
        } else {
            "connected"
        }
        .to_string();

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

impl CloudCoordinator {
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

    pub(super) fn spawn_missing_workspace_bootstraps(self: &std::sync::Arc<Self>) {
        if self.auth_revoked.load(Ordering::SeqCst) || self.root_cancel.is_cancelled() {
            return;
        }
        let known: Vec<String> = self.known_cloud_workspaces.lock().keys().cloned().collect();
        for workspace_id in known {
            let existing_revoked = self
                .workspace_link_for(&workspace_id)
                .is_some_and(|l| l.cancel.is_cancelled() || l.auth.is_revoked());
            if existing_revoked {
                self.remove_workspace(&workspace_id);
            }
            if self.workspace_link_for(&workspace_id).is_none()
                && self.reserve_workspace_bootstrap(&workspace_id)
            {
                let coord = std::sync::Arc::clone(self);
                tokio::spawn(async move {
                    coord.bootstrap_workspace_reserved(workspace_id).await;
                });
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
                Ok(_) => {
                    self.record_registration_success(workspace_id);
                    return;
                }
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
