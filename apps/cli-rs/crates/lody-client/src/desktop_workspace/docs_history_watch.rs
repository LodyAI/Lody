//! Path-only change watcher for local plaintext legacy Loro session histories.

use super::*;
use crate::rooms::session_doc_id;
use lody_ports::SessionId;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

fn unavailable(msg: &'static str) -> PortError {
    PortError::new(PortErrorKind::Unavailable, msg)
}

async fn authorize_local_loro_history_read(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    doc_id: &str,
) -> PortResult<()> {
    window
        .authorize_session(ws, doc_id, SessionAccess::Read)
        .await?;
    window.require_attached(ws)?;
    check_next_loro_workspace(window, ws)
}

fn active_err(
    stop: &CancellationToken,
    closed: &CancellationToken,
    tx: &watch::Sender<()>,
) -> PortResult<()> {
    if stop.is_cancelled() {
        Err(unavailable("next_loro_history_watch_stopped"))
    } else if closed.is_cancelled() {
        Err(unavailable("desktop window closed"))
    } else if tx.is_closed() {
        Err(unavailable("next_loro_history_watch_closed"))
    } else {
        Ok(())
    }
}

impl DesktopWindow {
    /// Path-only watcher for a local plaintext legacy Loro session; waits for the
    /// initial `Snapshot` baseline, then sends coalesced wakeups on any path event.
    pub async fn next_loro_history_watch(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        changed: watch::Sender<()>,
        stop: CancellationToken,
    ) -> PortResult<()> {
        validate_id(&ws.0, "workspaceId")?;
        validate_id(&sid.0, "sessionId")?;
        let doc_id = session_doc_id(sid);
        validate_session_doc_id(&doc_id)?;

        authorize_local_loro_history_read(self, ws, &doc_id).await?;
        let closed = self.closed_token();
        active_err(&stop, &closed, &changed)?;

        let ns = self.runtime().open_namespace(ws).await?;
        let handle = doc_handle_for(&ns, &doc_id);
        let mut obs = handle.observe_paths();

        let first = tokio::select! {
            biased;
            () = stop.cancelled() => return Err(unavailable("next_loro_history_watch_stopped")),
            () = closed.cancelled() => return Err(unavailable("desktop window closed")),
            () = changed.closed() => return Err(unavailable("next_loro_history_watch_closed")),
            ev = obs.next() => ev,
        };
        if !matches!(first, Some(Observed::Snapshot(_))) {
            return Err(unavailable("next_loro_history_watch_invalidated"));
        }

        authorize_local_loro_history_read(self, ws, &doc_id).await?;
        active_err(&stop, &closed, &changed)?;

        let weak_win = Arc::downgrade(self);
        let ws = ws.clone();
        let mut access_rx = self.subscribe_access_changes();
        lody_task_scope::spawn_named("desktop_workspace.docs_history_watch", async move {
            let _handle = handle;
            loop {
                tokio::select! {
                    biased;
                    () = stop.cancelled() => return,
                    () = closed.cancelled() => return,
                    () = changed.closed() => return,
                    res = access_rx.changed() => {
                        if res.is_err() {
                            return;
                        }
                        let Some(win) = weak_win.upgrade() else {
                            return;
                        };
                        if authorize_local_loro_history_read(&win, &ws, &doc_id).await.is_err() {
                            changed.send_replace(());
                            return;
                        }
                    }
                    ev = obs.next() => {
                        let Some(win) = weak_win.upgrade() else {
                            return;
                        };
                        if !win.runtime().is_workspace_connected(&ws)
                            || check_next_loro_workspace(&win, &ws).is_err()
                        {
                            changed.send_replace(());
                            return;
                        }
                        match ev {
                            Some(Observed::Snapshot(_)) | Some(Observed::Delta(_)) => {
                                changed.send_replace(());
                            }
                            Some(Observed::Invalidated) | None => {
                                changed.send_replace(());
                                return;
                            }
                        }
                    }
                }
            }
        });
        Ok(())
    }
}
