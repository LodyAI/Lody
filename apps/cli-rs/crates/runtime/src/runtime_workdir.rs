use crate::{DaemonRuntime, loro_session_runner, loro_workdir, project_ops};
use lody_app::{PortError, PortResult, SessionId, WorkspaceId};
use lody_kernel::SessionPhase;
use lody_ports::ErrorCode;
use serde_json::{Value, json};
use std::path::PathBuf;

impl DaemonRuntime {
    pub(crate) async fn resolve_terminal_cwd(&self, session_id: &SessionId) -> PortResult<PathBuf> {
        let attached_views = self.workspaces.read().list_views();
        let loro_workspaces = self
            .loro_runner
            .as_ref()
            .map(loro_session_runner::LoroSessionRunner::known_workspace_ids)
            .unwrap_or_default();
        let candidates = loro_workdir::collect_terminal_candidate_workspaces(
            self.project_catalog_data_dir.as_deref(),
            attached_views,
            loro_workspaces,
        );
        if let Some(dp) = &self.data_plane
            && let Some(res) = loro_workdir::resolve_loro_terminal_cwd_from_data_plane(
                &self.deps,
                dp,
                self.project_catalog_data_dir.as_deref(),
                &candidates,
                session_id,
                |ws| {
                    self.loro_runner
                        .as_ref()
                        .is_some_and(|r| r.is_session_archived(ws, &session_id.0))
                },
                |ws| {
                    self.archived_sessions
                        .read()
                        .contains(&(ws.clone(), session_id.clone()))
                },
            )
            .await
        {
            return res;
        }
        let handle_opt = self.workspaces.read().find_session_by_id(session_id);
        if let Some((ws, handle)) = handle_opt {
            if self
                .archived_sessions
                .read()
                .contains(&(ws, session_id.clone()))
            {
                return Err(PortError::with_code(
                    ErrorCode::SessionArchived,
                    format!("Session '{}' is archived", session_id.0),
                ));
            }
            if let Ok(Some(dir)) = handle.inspect_workdir().await {
                if !dir.is_dir() {
                    return Err(PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!(
                            "Session working directory is unavailable: {}",
                            dir.display()
                        ),
                    ));
                }
                return Ok(dir);
            }
        }
        if let Some(res) = loro_workdir::resolve_engine_terminal_cwd(
            &self.deps,
            self.project_catalog_data_dir.as_deref(),
            &candidates,
            session_id,
            |ws| {
                self.archived_sessions
                    .read()
                    .contains(&(ws.clone(), session_id.clone()))
            },
        )
        .await
        {
            return res;
        }
        Err(PortError::with_code(
            ErrorCode::SessionNotFound,
            format!("Session '{}' was not found", session_id.0),
        ))
    }

    pub(crate) async fn resolve_automation_session_workdir(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<PathBuf> {
        if let Some(handle) = self.session_handle(workspace_id, session_id)
            && let Ok(Some(dir)) = handle.inspect_workdir().await
        {
            return Some(dir);
        }
        if let Ok(Some(meta)) = self.deps.engine.read_session_meta(workspace_id, session_id)
            && let Some(pid) = &meta.local_project_id
            && let Ok(Some(proj)) = project_ops::get_session_project(&self.deps, workspace_id, pid)
        {
            return Some(proj.root_path);
        }
        Some(self.deps.default_cwd.clone())
    }

    pub(crate) async fn build_automation_session_snapshot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        now_ms: i64,
    ) -> Value {
        if let Some(handle) = self.session_handle(workspace_id, session_id)
            && let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms.max(0) as u64).await
        {
            let (exec_state, phase_str) = match phase {
                SessionPhase::Idle { .. } if live_out_of_turn => ("busy", "running"),
                SessionPhase::Idle { .. } => ("idle", "idle"),
                SessionPhase::Preparing { .. } => ("busy", "initializing"),
                SessionPhase::Archived => ("idle", "archived"),
                SessionPhase::Running(ref r) => {
                    if r.pending_permissions.is_empty() {
                        ("busy", "running")
                    } else {
                        ("busy", "waiting_permission")
                    }
                }
                SessionPhase::Settling { .. } => ("busy", "settling"),
            };
            return json!({
                "sessionId": session_id.0,
                "workspaceId": workspace_id.0,
                "executionState": exec_state,
                "phase": phase_str,
                "now": now_ms,
            });
        }
        json!({
            "sessionId": session_id.0,
            "workspaceId": workspace_id.0,
            "executionState": "idle",
            "phase": "idle",
            "now": now_ms,
        })
    }
}
