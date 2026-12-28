use crate::loro_session_runner::LoroSessionRunner;
use lody_ports::{AcpSessionArchiveOutcome, PortError, WorkspaceId};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::Semaphore;

const MAX_CONCURRENT_NATIVE_ARCHIVE_SYNCS: usize = 4;

type SessionLockMap = Mutex<BTreeMap<(String, String), Arc<tokio::sync::Mutex<()>>>>;

/// Tracks observed `isArchived` transitions per `(workspace_id, session_id)` and bounds
/// concurrent standalone ACP archive/unarchive processes, matching TS `SessionManager`.
pub(crate) struct NativeArchiveSyncState {
    observed_archived: Mutex<BTreeMap<(String, String), bool>>,
    per_session_locks: SessionLockMap,
    concurrency: Arc<Semaphore>,
}

impl Default for NativeArchiveSyncState {
    fn default() -> Self {
        Self {
            observed_archived: Mutex::new(BTreeMap::new()),
            per_session_locks: Mutex::new(BTreeMap::new()),
            concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_NATIVE_ARCHIVE_SYNCS)),
        }
    }
}

impl NativeArchiveSyncState {
    /// Records an observed `isArchived` state from Meta and returns `Some(archived)` only
    /// when a live transition occurred (`false -> true` or `true -> false`).
    /// Initial observations (e.g. already-active or already-archived sessions on startup)
    /// return `None` so startup never spawns redundant ACP processes.
    pub(crate) fn record_transition(
        &self,
        workspace_id: &str,
        session_id: &str,
        archived: bool,
    ) -> Option<bool> {
        let key = (workspace_id.to_string(), session_id.to_string());
        let mut map = self.observed_archived.lock();
        let prev = map.insert(key, archived);
        match prev {
            Some(was_archived) if was_archived != archived => Some(archived),
            _ => None,
        }
    }

    pub(crate) fn mark_archived(&self, workspace_id: &str, session_id: &str) {
        self.observed_archived
            .lock()
            .insert((workspace_id.to_string(), session_id.to_string()), true);
    }

    fn session_lock(&self, workspace_id: &str, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.per_session_locks.lock();
        Arc::clone(
            locks
                .entry((workspace_id.to_string(), session_id.to_string()))
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }
}

impl LoroSessionRunner {
    /// Observes a session's `isArchived` state during Meta sync and triggers native
    /// archive/unarchive synchronization only on genuine `false <-> true` transitions.
    pub(crate) fn observe_native_archive_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        archived: bool,
    ) {
        if let Some(target_archived) =
            self.native_archive
                .record_transition(&workspace_id.0, session_id, archived)
        {
            self.schedule_native_session_archive(workspace_id, session_id, target_archived);
        }
    }

    /// Schedules native provider archive/unarchive synchronization as a tracked background
    /// task (or awaits inline if no Tokio handle is available).
    pub(crate) fn schedule_native_session_archive(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        archived: bool,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        if archived {
            self.native_archive
                .mark_archived(&workspace_id.0, session_id);
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let runner = self.clone();
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        self.spawn_tracked_task(&handle, async move {
            let _outcome = runner
                .sync_native_session_archive(&ws, &sid, archived)
                .await;
        });
    }

    /// Synchronizes a session's archive state with its native ACP provider if the provider
    /// supports archive/unarchive and live Meta still matches `archived`.
    pub(crate) async fn sync_native_session_archive(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        archived: bool,
    ) -> Option<AcpSessionArchiveOutcome> {
        if self.shutdown_token.is_cancelled() {
            return None;
        }
        let session_lock = self
            .native_archive
            .session_lock(&workspace_id.0, session_id);
        let _session_guard = session_lock.lock().await;
        if self.shutdown_token.is_cancelled() {
            return None;
        }

        let _permit = tokio::select! {
            _ = self.shutdown_token.cancelled() => return None,
            permit = Arc::clone(&self.native_archive.concurrency).acquire_owned() => match permit {
                Ok(p) => p,
                Err(_) => return None,
            }
        };

        let dp = Arc::clone(&self.data_plane);
        let deps = Arc::clone(&self.deps);
        let data_dir = self.data_dir.clone();
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let res = tokio::task::spawn_blocking(move || {
            run_native_session_archive_blocking(
                &deps,
                &*dp,
                data_dir.as_deref(),
                &ws,
                &sid,
                archived,
            )
        })
        .await;

        match res {
            Ok(Ok(outcome)) => {
                if let Some(outcome) = outcome {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        archived,
                        ?outcome,
                        "native session archive synchronization finished"
                    );
                }
                outcome
            }
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = %session_id,
                    archived,
                    error = %err,
                    "native session archive synchronization failed"
                );
                None
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = %session_id,
                    archived,
                    error = %err,
                    "native session archive synchronization task join failed"
                );
                None
            }
        }
    }
}

fn run_native_session_archive_blocking(
    deps: &crate::DaemonDependencies,
    dp: &dyn lody_ports::DataPlaneSyncPort,
    data_dir: Option<&std::path::Path>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    archived: bool,
) -> Result<Option<AcpSessionArchiveOutcome>, PortError> {
    let mid = &deps.machine_id.0;
    let Some(meta) = dp.read_session_meta_entry(workspace_id, session_id)? else {
        return Ok(None);
    };
    if meta.is_deleted || meta.machine_id != *mid || meta.is_archived != archived {
        return Ok(None);
    }
    let Some(native_session_id) = meta
        .acp_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let Some(config_id) = meta
        .agent_config_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let Some(raw_cfg) = dp.read_agent_config(workspace_id, mid, config_id)? else {
        return Ok(None);
    };
    let mut cfg = crate::parse_agent_config_record(config_id, &raw_cfg);
    // Archive synchronization negotiates Core `initialize` only and never
    // starts a session, so strip user Pi extensions before resolving launch args.
    if cfg.cli_type == "builtin"
        && cfg.agent_type == "pi"
        && let Some(overrides) = cfg
            .runtime_overrides
            .as_mut()
            .and_then(Value::as_object_mut)
    {
        overrides.remove("piExtensions");
    }
    if let Some(profile) = crate::DaemonRuntime::resolve_loro_profile_from_raw(
        data_dir,
        &workspace_id.0,
        mid,
        &cfg,
        Some(&raw_cfg),
    )? {
        profile.apply_config_env(&mut cfg.env, None, None);
    }

    let cwd = meta
        .local_project_path
        .as_deref()
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| deps.default_cwd.clone());
    let mut spec = deps
        .artifacts
        .resolve_acp_launch_spec(&cfg, &cwd, Vec::new())?;
    let host_env = (deps.agent_env_builder)(&spec.command);
    spec.env = crate::acp_helpers::merge_agent_spawn_env(&cfg, host_env, spec.env);

    // Re-check live metadata right before invoking the provider so a superseded transition
    // does not overwrite a newer archive/restore state.
    let Some(latest) = dp.read_session_meta_entry(workspace_id, session_id)? else {
        return Ok(Some(AcpSessionArchiveOutcome::Superseded));
    };
    if latest.is_deleted
        || latest.machine_id != *mid
        || latest.is_archived != archived
        || latest.acp_session_id.as_deref().map(str::trim) != Some(native_session_id)
    {
        return Ok(Some(AcpSessionArchiveOutcome::Superseded));
    }

    let outcome = deps
        .acp
        .set_session_archived(&spec, native_session_id, archived)?;
    Ok(Some(outcome))
}
