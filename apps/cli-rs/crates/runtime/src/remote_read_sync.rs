use crate::DaemonRuntime;
use lody_ports::{DataPlaneRoom, WorkspaceId};

pub(crate) const REMOTE_READ_SYNC_TIMEOUT_MS: u64 = 8_000;
pub(crate) const TRANSIENT_DOC_ROOM_RETAIN_MS: u64 = 120_000;
pub(crate) const TRANSIENT_ROOST_ROOM_RETAIN_MS: u64 = 300_000;

fn is_cloud_workspace(workspace_id: &WorkspaceId) -> bool {
    let ws = workspace_id.0.trim();
    !ws.is_empty() && ws != "local" && !ws.starts_with("lw_")
}

fn should_skip_for_target(
    local_machine_id: &str,
    machine_id: &str,
    history_backend: Option<&str>,
) -> bool {
    history_backend == Some("roost") || machine_id.is_empty() || machine_id == local_machine_id
}

impl DaemonRuntime {
    /// Pulls a non-local cloud Loro session document on demand before MCP read/status/wait paths.
    ///
    /// Runs on a blocking worker so async runtime threads are never parked on `Condvar`, and preserves
    /// local, unlinked, offline (`push_sink = None`), roost, and same-machine sessions untouched.
    pub(crate) async fn sync_remote_session_for_read(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        known_machine_id: Option<&str>,
        known_history_backend: Option<&str>,
    ) {
        let trimmed_sid = session_id.trim();
        if trimmed_sid.is_empty() || !is_cloud_workspace(workspace_id) {
            return;
        }
        if known_history_backend == Some("roost") {
            return;
        }
        if let Some(mid) = known_machine_id
            && should_skip_for_target(&self.deps.machine_id.0, mid, known_history_backend)
        {
            return;
        }
        let Some(sink) = self.push_sink_slot.read().clone() else {
            return;
        };

        let ws = workspace_id.clone();
        let sid = trimmed_sid.to_string();
        let local_mid = self.deps.machine_id.0.clone();
        let need_meta_lookup = known_machine_id.is_none();
        let dp = self.data_plane.clone();

        let join = tokio::task::spawn_blocking(move || {
            if let Some(dp) = dp.as_ref() {
                if dp
                    .is_meta_doc_deleted(&ws, &format!("session-{sid}"))
                    .unwrap_or(false)
                {
                    return;
                }
                if need_meta_lookup {
                    match dp.read_session_meta_entry(&ws, &sid) {
                        Ok(Some(meta))
                            if meta.is_deleted
                                || should_skip_for_target(
                                    &local_mid,
                                    &meta.machine_id,
                                    meta.history_backend.as_deref(),
                                ) =>
                        {
                            return;
                        }
                        Ok(Some(_)) | Ok(None) => {}
                        Err(err) => {
                            lody_telemetry::tracing::debug!(
                                workspace_id = ws.0.as_str(),
                                session_id = sid.as_str(),
                                error = %err,
                                "remote session metadata lookup failed before on-demand read sync"
                            );
                            return;
                        }
                    }
                }
            }

            let room = DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            };
            if let Err(err) = sink.sync_room_for_read_blocking(
                &ws.0,
                room,
                REMOTE_READ_SYNC_TIMEOUT_MS,
                TRANSIENT_DOC_ROOM_RETAIN_MS,
            ) {
                lody_telemetry::tracing::debug!(
                    workspace_id = ws.0.as_str(),
                    session_id = sid.as_str(),
                    error = %err,
                    "on-demand remote session sync failed"
                );
            }
        })
        .await;

        if let Err(join_err) = join {
            lody_telemetry::tracing::debug!(
                workspace_id = workspace_id.0.as_str(),
                session_id = trimmed_sid,
                error = %join_err,
                "on-demand remote session sync blocking task aborted"
            );
        }
    }

    /// Pulls a plaintext cloud Roost `:sh:` history stream on demand before reading Roost entries.
    pub(crate) async fn sync_remote_roost_history_for_read(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let trimmed_sid = session_id.trim();
        if trimmed_sid.is_empty() || !is_cloud_workspace(workspace_id) {
            return;
        }
        let Some(sink) = self.push_sink_slot.read().clone() else {
            return;
        };
        let ws = workspace_id.clone();
        let sid = trimmed_sid.to_string();
        let dp = self.data_plane.clone();
        let join = tokio::task::spawn_blocking(move || {
            if dp.as_ref().is_some_and(|dp| {
                dp.is_meta_doc_deleted(&ws, &format!("session-{sid}"))
                    .unwrap_or(false)
            }) {
                return;
            }
            let room = DataPlaneRoom::RoostStream {
                session_id: sid.clone(),
            };
            if let Err(err) = sink.sync_room_for_read_blocking(
                &ws.0,
                room,
                REMOTE_READ_SYNC_TIMEOUT_MS,
                TRANSIENT_ROOST_ROOM_RETAIN_MS,
            ) {
                lody_telemetry::tracing::debug!(
                    workspace_id = ws.0.as_str(),
                    session_id = sid.as_str(),
                    error = %err,
                    "on-demand remote roost history sync failed"
                );
            }
        })
        .await;
        if let Err(join_err) = join {
            lody_telemetry::tracing::debug!(
                workspace_id = workspace_id.0.as_str(),
                session_id = trimmed_sid,
                error = %join_err,
                "on-demand remote roost history sync blocking task aborted"
            );
        }
    }
}
