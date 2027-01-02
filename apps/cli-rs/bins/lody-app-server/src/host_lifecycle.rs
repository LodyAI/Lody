//! The managing host owns transitions, never the renderer or an attached host.
//! A failed or interrupted storage pause keeps admission closed until both
//! stores have resumed and the original local authority has been checked.

use std::sync::{Arc, Weak};
use std::time::Duration;

use lody_app_protocol::{
    METHOD_RUNTIME_NETWORK_CHANGED, METHOD_RUNTIME_RESUME, METHOD_RUNTIME_SUSPEND,
    METHOD_RUNTIME_TRIM_MEMORY,
};
use lody_client::LodyClientRuntime;
use lody_engine::{LoroEngineHub, StorageLifecycleState, SuspendMemoryBudget};
use lody_ports::{
    MachineIdentityPort, MonotonicMs, PortError, PortErrorKind, PortResult, UserId, WorkspaceId,
};
use lody_sqlite::LocalMachineIdentityStore;
use loro_e2ee::SqliteE2eeStore;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::DesktopHostCoordinator;
use crate::router::{AppServerState, ServerPhase};

const MAX_COUNTER: u64 = (1 << 53) - 1;
const MAX_SUSPEND_MS: u64 = 60_000;
const RECOVERY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NetworkChangedParams {
    version: u64,
    online: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SuspendParams {
    seq: u64,
    budget_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResumeParams {
    seq: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrimMemoryParams {
    seq: u64,
    target_bytes: Option<u64>,
    max_rooms: Option<u64>,
}

pub(crate) fn invalid() -> PortError {
    PortError::new(
        PortErrorKind::InvalidInput,
        "invalid DesktopHost control parameters",
    )
}

pub(crate) fn conflict() -> PortError {
    PortError::new(
        PortErrorKind::Conflict,
        "DesktopHost operation is stale or busy",
    )
}

fn unavailable() -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        "runtime lifecycle could not be verified",
    )
}

pub(crate) fn forbidden() -> PortError {
    PortError::new(
        PortErrorKind::Forbidden,
        "managed Desktop Next host required",
    )
}

/// Unified immediate cloud reconnect hook shared by OS wake (`wake_resume`),
/// `runtime/resume`, and `runtime/networkChanged` transitioning to online.
/// Never starts an offline Agent subsystem or weakens auth/permission gates.
pub(crate) fn trigger_cloud_reconnect_now(server: &AppServerState) {
    if let Some(runtime) = server.agent_subsystem.active_runtime() {
        runtime.trigger_daemon_cloud_reconnect();
    }
    server.ports.client_port.reconnect_cloud_now();
}

fn timeout() -> PortError {
    PortError::new(PortErrorKind::Timeout, "runtime transition timed out")
}

pub(crate) fn parse<T: serde::de::DeserializeOwned>(params: Value) -> PortResult<T> {
    if params
        .as_object()
        .is_none_or(|obj| obj.values().any(Value::is_null))
    {
        return Err(invalid());
    }
    serde_json::from_value(params).map_err(|_| invalid())
}

fn advance(previous: &mut u64, next: u64) -> PortResult<()> {
    if !(1..=MAX_COUNTER).contains(&next) {
        return Err(invalid());
    }
    if next <= *previous {
        return Err(conflict());
    }
    *previous = next;
    Ok(())
}

#[derive(Default)]
struct Intent {
    epoch: u64,
    agent: u64,
    storage: u64,
    network: u64,
    online: Option<bool>,
}

#[derive(PartialEq, Eq)]
struct LocalScope {
    owner: Option<(WorkspaceId, UserId)>,
    client_started: bool,
}

#[derive(Default)]
struct State {
    next_host: Option<bool>,
    intent: Intent,
    paused: Option<LocalScope>,
    // ConnectionSubscriptions owns each clone through the end of in-flight
    // work. Registration and closing admission use this same mutex.
    observers: Arc<()>,
}

pub(crate) struct HostLifecycle {
    identity: Arc<LocalMachineIdentityStore>,
    store: Arc<SqliteE2eeStore>,
    client: Weak<LodyClientRuntime>,
    local: bool,
    state: Mutex<State>,
}

impl HostLifecycle {
    pub(crate) fn new(
        identity: Arc<LocalMachineIdentityStore>,
        store: Arc<SqliteE2eeStore>,
        client: Weak<LodyClientRuntime>,
        local: bool,
    ) -> Self {
        Self {
            identity,
            store,
            client,
            local,
            state: Mutex::default(),
        }
    }

    pub(crate) fn bind(&self, epoch: u64, owner: &DesktopHostCoordinator) {
        let mut state = self.state.lock();
        if owner.active_epoch() == Some(epoch) && epoch > state.intent.epoch {
            state.intent = Intent {
                epoch,
                ..Intent::default()
            };
        }
    }

    /// A managed process cannot be taken over through the other desktop
    /// mode. A reconnect still needs the original secret and a new epoch.
    pub(crate) fn select_mode(&self, next: bool) -> bool {
        let mut state = self.state.lock();
        *state.next_host.get_or_insert(next) == next
    }

    pub(crate) fn managed(&self) -> bool {
        self.state.lock().intent.epoch != 0
    }

    pub(crate) fn admit_observer(&self) -> PortResult<Arc<()>> {
        let state = self.state.lock();
        if state.paused.is_some() {
            return Err(conflict());
        }
        Ok(Arc::clone(&state.observers))
    }

    pub(crate) fn verify(&self, server: &AppServerState, epoch: u64) -> PortResult<()> {
        let active = self.state.lock().intent.epoch;
        if epoch == 0 || active == 0 {
            return Err(forbidden());
        }
        if active != epoch || server.coordinator.active_epoch() != Some(epoch) {
            return Err(conflict());
        }
        if server.shutdown.phase() != ServerPhase::Serving
            || server.agent_subsystem.is_closed()
            || server.storage_lease.is_none()
        {
            return Err(unavailable());
        }
        Ok(())
    }

    pub(crate) fn verify_running(&self) -> PortResult<()> {
        if self.state.lock().paused.is_some() {
            return Err(conflict());
        }
        Ok(())
    }

    pub(crate) async fn verify_machine(&self, server: &AppServerState) -> PortResult<()> {
        let hub = server.owned_engine_hub.as_ref().ok_or_else(unavailable)?;
        let identity = Arc::clone(&self.identity);
        let actual = tokio::task::spawn_blocking(move || identity.read_existing_machine_id())
            .await
            .map_err(|_| unavailable())?;
        if actual.as_ref() != Some(hub.machine_id()) {
            return Err(conflict());
        }
        Ok(())
    }

    // Reserve before waiting for the shared transition lock. A newer stop
    // immediately fences an earlier start, even during factory startup.
    pub(crate) fn reserve_agent(&self, epoch: u64, seq: u64) -> PortResult<()> {
        let mut state = self.state.lock();
        if state.intent.epoch != epoch {
            return Err(conflict());
        }
        advance(&mut state.intent.agent, seq)
    }

    pub(crate) fn check_agent(&self, epoch: u64, seq: u64) -> PortResult<()> {
        let state = self.state.lock();
        if state.intent.epoch != epoch || state.intent.agent != seq {
            return Err(conflict());
        }
        Ok(())
    }

    fn reserve_storage(&self, epoch: u64, seq: u64) -> PortResult<()> {
        let mut state = self.state.lock();
        if state.intent.epoch != epoch {
            return Err(conflict());
        }
        advance(&mut state.intent.storage, seq)
    }

    pub(crate) async fn handle(
        &self,
        server: &AppServerState,
        epoch: u64,
        method: &str,
        mut params: Value,
    ) -> PortResult<Value> {
        self.verify(server, epoch)?;
        let fields = params.as_object_mut().ok_or_else(invalid)?;
        let instance = server.agent_subsystem.server_instance_id();
        let runtime = method.starts_with("runtime/");
        let expected = fields
            .remove(if runtime {
                "instanceId"
            } else {
                "serverInstanceId"
            })
            .ok_or_else(invalid)?;
        let expected_epoch = fields.remove("connectionEpoch").ok_or_else(invalid)?;
        if expected.as_str().ok_or_else(invalid)? != instance
            || expected_epoch.as_u64().ok_or_else(invalid)? != epoch
        {
            return Err(conflict());
        }
        if !runtime {
            return crate::assembly::agent_control::handle(self, server, epoch, method, params)
                .await;
        }

        let mut result = match method {
            METHOD_RUNTIME_NETWORK_CHANGED => {
                let NetworkChangedParams { version, online } = parse(params)?;
                let became_online = {
                    let mut state = self.state.lock();
                    if state.intent.epoch != epoch {
                        return Err(conflict());
                    }
                    advance(&mut state.intent.network, version)?;
                    // Connectivity is a hint only. Never infer account or network
                    // authorization from an OS signal, nor start an offline Agent.
                    let changed = state.intent.online != Some(online);
                    if changed {
                        state.intent.online = Some(online);
                        lody_telemetry::tracing::debug!(
                            online,
                            version,
                            "host connectivity hint changed"
                        );
                    }
                    changed && online
                };
                if became_online {
                    trigger_cloud_reconnect_now(server);
                }
                json!({"version":version, "accepted":true})
            }
            METHOD_RUNTIME_SUSPEND => {
                let SuspendParams { seq, budget_ms } = parse(params)?;
                if !(1..=MAX_SUSPEND_MS).contains(&budget_ms) {
                    return Err(invalid());
                }
                let expires = server.ports.clock.now_monotonic_ms().add_ms(budget_ms);
                let deadline = tokio::time::sleep(Duration::from_millis(budget_ms)).deadline();
                let _transition =
                    tokio::time::timeout_at(deadline, server.shutdown.lock_shutdown_transition())
                        .await
                        .map_err(|_| timeout())?;
                self.verify(server, epoch)?;
                self.reserve_storage(epoch, seq)?;
                self.suspend(server, epoch, deadline, expires).await?;
                json!({"seq":seq, "suspended":true, "documentLockReleased":true,
                    "encryptedLockReleased":true})
            }
            METHOD_RUNTIME_RESUME => {
                let ResumeParams { seq } = parse(params)?;
                let _transition = server.shutdown.lock_shutdown_transition().await;
                self.verify(server, epoch)?;
                self.reserve_storage(epoch, seq)?;
                let resumed = self.resume(server, epoch).await?;
                trigger_cloud_reconnect_now(server);
                if resumed {
                    json!({"seq":seq, "resumed":true, "identityVerified":true,
                        "permissionsVerified":true, "observationsVerified":true})
                } else {
                    json!({"seq":seq, "alreadyRunning":true})
                }
            }
            METHOD_RUNTIME_TRIM_MEMORY => {
                let TrimMemoryParams {
                    seq,
                    target_bytes,
                    max_rooms,
                } = parse(params)?;
                let limit = |n| match n {
                    Some(n) if (1..=MAX_COUNTER).contains(&n) => {
                        usize::try_from(n).map_err(|_| invalid())
                    }
                    None => Ok(usize::MAX),
                    _ => Err(invalid()),
                };
                let budget = if target_bytes.is_none() && max_rooms.is_none() {
                    SuspendMemoryBudget::MOBILE_BACKGROUND
                } else {
                    SuspendMemoryBudget {
                        max_rooms: limit(max_rooms)?,
                        max_bytes: limit(target_bytes)?,
                    }
                };
                let _transition = server.shutdown.lock_shutdown_transition().await;
                self.verify(server, epoch)?;
                self.verify_running()?;
                self.reserve_storage(epoch, seq)?;
                let trimmed = server
                    .owned_engine_hub
                    .as_ref()
                    .ok_or_else(unavailable)?
                    .trim_memory(budget)?;
                // RepoEngine reports evictions, not byte counts.
                json!({"seq":seq,"trimmedRooms":trimmed,"trimmedBytes":0,
                    "pendingWritesPreserved":true})
            }
            _ => return Err(invalid()),
        };
        self.verify(server, epoch)?;
        let obj = result.as_object_mut().ok_or_else(|| {
            lody_telemetry::tracing::error!("host lifecycle result must be a JSON object");
            lody_ports::PortError::new(
                lody_ports::PortErrorKind::Internal,
                "host lifecycle result must be a JSON object",
            )
        })?;
        obj.insert("instanceId".to_owned(), json!(instance));
        obj.insert("connectionEpoch".to_owned(), json!(epoch));
        Ok(result)
    }

    /// Standalone daemon IPC and cloud sync can admit work independently of
    /// the renderer. Never evict them or infer that idle turns imply no users.
    async fn local_scope(
        &self,
        server: &AppServerState,
        hub: &LoroEngineHub,
    ) -> PortResult<LocalScope> {
        let client = self.client.upgrade().ok_or_else(unavailable)?;
        if !self.local
            || server.agent_subsystem.is_enabled()
            || server.agent_subsystem.checked_active_agent_turns().await? != 0
            || client.active_workspace().is_some()
            || !client.attached_workspaces().is_empty()
            || Arc::strong_count(&self.state.lock().observers) != 1
        {
            return Err(conflict());
        }
        let identity = Arc::clone(&self.identity);
        let machine = hub.machine_id().clone();
        let data_dir = server.data_dir.clone();
        let owner = tokio::task::spawn_blocking(move || {
            if identity.read_existing_machine_id().as_ref() != Some(&machine) {
                return Err(conflict());
            }
            // A new installation without a catalog has no grants or views to
            // resume. A present but unreadable or ambiguous catalog is denied.
            match data_dir.join("workspace-catalog.json").symlink_metadata() {
                Ok(metadata) if metadata.is_file() => {
                    lody_entry::default_session_scope(&data_dir, &machine.0)
                        .map(Some)
                        .ok_or_else(conflict)
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
                _ => Err(conflict()),
            }
        })
        .await
        .map_err(|_| unavailable())??;
        Ok(LocalScope {
            owner,
            client_started: client.is_started(),
        })
    }

    async fn suspend(
        &self,
        server: &AppServerState,
        epoch: u64,
        deadline: tokio::time::Instant,
        expires: MonotonicMs,
    ) -> PortResult<()> {
        self.verify_running()?;
        let hub = server.owned_engine_hub.as_ref().ok_or_else(unavailable)?;
        let scope = tokio::time::timeout_at(deadline, self.local_scope(server, hub))
            .await
            .map_err(|_| timeout())??;
        self.verify(server, epoch)?;
        {
            let mut state = self.state.lock();
            if state.intent.epoch != epoch || Arc::strong_count(&state.observers) != 1 {
                return Err(conflict());
            }
            state.paused = Some(scope);
        }
        let pause = async {
            let remaining =
                Duration::from_millis(expires.elapsed_since(server.ports.clock.now_monotonic_ms()));
            if remaining.is_zero() {
                return Err(timeout());
            }
            let report = hub
                .pause_storage(remaining, SuspendMemoryBudget::MOBILE_BACKGROUND)
                .await
                .map_err(|_| unavailable())?;
            if !report.all_storage_released || !report.directory_lock_released {
                return Err(unavailable());
            }
            self.verify(server, epoch)?;
            if server.ports.clock.now_monotonic_ms() >= expires {
                return Err(timeout());
            }
            let store = Arc::clone(&self.store);
            tokio::task::spawn_blocking(move || store.suspend_storage(deadline.into_std()))
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
            self.verify(server, epoch)?;
            if !self.store.is_suspended() {
                return Err(unavailable());
            }
            if server.ports.clock.now_monotonic_ms() >= expires {
                return Err(timeout());
            }
            Ok(())
        }
        .await;
        if let Err(error) = pause {
            // Re-open both stores before admitting any work. A failed rollback
            // keeps the original evidence for an explicit, verified resume.
            if self.resume(server, epoch).await.is_err() {
                lody_telemetry::tracing::warn!("host storage rollback requires another resume");
            }
            return Err(error);
        }
        Ok(())
    }

    // A wake can follow a refused suspend, or a lost reply after a complete
    // resume. In that case no grants, clients or observations were restored.
    async fn resume(&self, server: &AppServerState, epoch: u64) -> PortResult<bool> {
        self.verify(server, epoch)?;
        let hub = server.owned_engine_hub.as_ref().ok_or_else(unavailable)?;
        let paused = self.state.lock().paused.is_some();
        if paused {
            if self.store.is_suspended() {
                let store = Arc::clone(&self.store);
                tokio::task::spawn_blocking(move || store.resume_storage())
                    .await
                    .map_err(|_| unavailable())?
                    .map_err(|_| unavailable())?;
            }
            self.verify(server, epoch)?;
            hub.resume_storage_within(RECOVERY_TIMEOUT)
                .await
                .map_err(|_| unavailable())?;
        }
        if hub.storage_lifecycle_state() != StorageLifecycleState::Active
            || self.store.is_suspended()
        {
            return Err(unavailable());
        }
        if !paused {
            self.verify_machine(server).await?;
            return Ok(false);
        }
        let current = self.local_scope(server, hub).await?;
        self.verify(server, epoch)?;
        let mut state = self.state.lock();
        if state.intent.epoch != epoch
            || Arc::strong_count(&state.observers) != 1
            || state.paused.as_ref().is_some_and(|scope| scope != &current)
        {
            return Err(conflict());
        }
        state.paused = None;
        Ok(true)
    }
}

#[cfg(test)]
#[path = "host_lifecycle_tests.rs"]
pub(crate) mod tests;
