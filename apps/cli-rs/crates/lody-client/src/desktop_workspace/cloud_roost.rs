//! Operations on a freshly authorized session. The local-only entry
//! points are unchanged. Only explicit cloud seeks can rebuild derived tables.
use super::{
    AuthorizedSession, CatchUpErr, CatchUpExit, DesktopWindow, NextRoostPage, Observed, OpenRoost,
    PortError, PortErrorKind, PortResult, RoostQuery, catch_up_core, cold_page, corrupt_index,
    hot_page, map_read_err, open_roost, read_roost_event_cursor, validate_page_args,
};
use crate::roost_index_client::advance_next_index_for_mode;
use loro_repo_client::RoostHandle;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

fn stale() -> PortError {
    PortError::new(PortErrorKind::Conflict, "cloud_roost_changed")
}

fn index_catching_up() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud_roost_catching_up")
}

fn index_busy() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud_roost_index_busy")
}

async fn catch_up_bounded(
    window: &DesktopWindow,
    open: &OpenRoost<'_>,
    before: u64,
    stop: &CancellationToken,
    authority: &watch::Receiver<u64>,
) -> PortResult<()> {
    let closed = window.closed_token();
    let mut attempted_repair = false;
    catch_up_core(
        open,
        before,
        &closed,
        stop,
        authority,
        &mut attempted_repair,
        || async { Ok(()) },
    )
    .await
    .map_err(|err| match err {
        CatchUpErr::Read(read) => map_read_err(read),
        CatchUpErr::Exit(CatchUpExit::CatchingUp) => index_catching_up(),
        CatchUpErr::Exit(CatchUpExit::Busy) => index_busy(),
        CatchUpErr::Exit(
            CatchUpExit::Closed
            | CatchUpExit::Cancelled
            | CatchUpExit::AccessChanged
            | CatchUpExit::RevisionChanged,
        ) => stale(),
    })
}

/// Return None only for an advancing tail. Older cursors and rollbacks
/// cannot silently move to another revision.
async fn finish_page(
    roost: &RoostHandle,
    before: u64,
    tail: bool,
    mut page: NextRoostPage,
) -> PortResult<Option<NextRoostPage>> {
    match read_roost_event_cursor(roost)
        .await
        .map_err(map_read_err)?
        .cmp(&before)
    {
        std::cmp::Ordering::Greater if tail => return Ok(None),
        std::cmp::Ordering::Equal => {}
        _ => return Err(stale()),
    }
    page.revision = before;
    Ok(Some(page))
}

/// Only an explicit cursor advances the derived index, in bounded steps
/// that return `cloud_roost_catching_up` when more catch-up is required.
/// Opening the conversation uses the existing bounded index probe and
/// the physical tail when no compatible index is ready.
async fn tail_if_cold(
    roost: &RoostHandle,
    before: u64,
    limit: usize,
    encrypted: bool,
) -> PortResult<Option<NextRoostPage>> {
    match advance_next_index_for_mode(roost, before, encrypted).await {
        Ok(true) => return Ok(None),
        Err(error) if !corrupt_index(&error) => return Err(map_read_err(error)),
        _ => {}
    }
    cold_page(roost, true, None, limit, encrypted)
        .await
        .map(Some)
        .map_err(map_read_err)
}

impl DesktopWindow {
    pub(in crate::desktop_workspace) async fn cloud_roost_observe(
        &self,
        session: &AuthorizedSession,
        stop: CancellationToken,
        encrypted: bool,
    ) -> PortResult<watch::Receiver<()>> {
        let open = open_roost(self, session).await?;
        if open.encrypted != encrypted
            || !self
                .runtime()
                .workspace_remote_attached(session.workspace_id())
        {
            return Err(stale());
        }
        let roost = open.roost;
        let closed = self.closed_token();
        let mut changes = roost.observe(RoostQuery::Changes, true);
        tokio::select! {
            biased;
            () = stop.cancelled() => return Err(stale()),
            () = closed.cancelled() => return Err(stale()),
            first = changes.next() => match first {
                Some(Observed::Snapshot(_) | Observed::Delta(_)) => {}
                _ => return Err(stale()),
            }
        }
        // Coalesce changes while the first page is being authorized. A
        // dropped sender remains distinguishable from an actual new turn.
        let (notify, changes_rx) = watch::channel(());
        drop(tokio::spawn(async move {
            let _roost = roost;
            loop {
                tokio::select! {
                    biased;
                    () = stop.cancelled() => return,
                    () = closed.cancelled() => return,
                    () = notify.closed() => return,
                    event = changes.next() => match event {
                        Some(Observed::Snapshot(_) | Observed::Delta(_)) => notify.send_replace(()),
                        Some(Observed::Invalidated) | None => return,
                    }
                }
            }
        }));
        Ok(changes_rx)
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::desktop_workspace) async fn cloud_roost_page(
        &self,
        session: &AuthorizedSession,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
        encrypted: bool,
        stop: &CancellationToken,
        authority: &watch::Receiver<u64>,
        observed_revision: Option<u64>,
    ) -> PortResult<Option<NextRoostPage>> {
        let boundary = validate_page_args(
            session.workspace_id(),
            session.session_id(),
            boundary,
            limit,
        )?;
        let open = open_roost(self, session).await?;
        if open.encrypted != encrypted
            || !self
                .runtime()
                .workspace_remote_attached(session.workspace_id())
        {
            return Err(stale());
        }
        let before = read_roost_event_cursor(&open.roost)
            .await
            .map_err(map_read_err)?;
        let cold = match boundary.as_deref() {
            None if reverse && observed_revision.is_none() => {
                tail_if_cold(&open.roost, before, limit, open.encrypted).await?
            }
            None => return Err(stale()),
            Some(_) => {
                if observed_revision != Some(before) {
                    return Err(stale());
                }
                if !advance_next_index_for_mode(&open.roost, before, open.encrypted)
                    .await
                    .map_err(map_read_err)?
                {
                    catch_up_bounded(self, &open, before, stop, authority).await?;
                }
                None
            }
        };
        let page = match cold {
            Some(page) => page,
            None => hot_page(
                self,
                &open.roost,
                reverse,
                boundary.as_deref(),
                limit,
                before,
                open.encrypted,
            )
            .await
            .map_err(map_read_err)?,
        };
        finish_page(&open.roost, before, reverse && boundary.is_none(), page).await
    }
}

#[cfg(test)]
mod tests {
    use super::super::has_durable_progress;
    use super::*;
    use crate::desktop_workspace::test_support::spawn_duplex_repo_server;
    use crate::rooms::{session_roost_id, wire_value_from_json};
    use lody_ports::{SessionId, WorkspaceId};
    use loro_repo_client::{
        NamespaceConfig,
        loro_repo_types::{ClientRequest, RepoError, RpcResult, ServerMessage, TxId},
    };
    use serde_json::{Value, json};

    /// No index, event replay or table scans are available. The real
    /// Roost read client must still return the last two verified messages.
    #[tokio::test]
    async fn cold_conversation_opens_on_a_bounded_physical_tail() {
        const LAST: usize = 1_000_000;
        let ws = WorkspaceId("ordinary".into());
        let sid = SessionId("session".into());
        let expected_room = session_roost_id(&ws, &sid);
        let (mut headers_left, mut bodies_left, mut keys_left) = (128, 128, 129);
        let mut latest = LAST - 1;
        let server = spawn_duplex_repo_server(128 * 1024, move |env, out| {
            let data = match env.request {
                // RoostHandle::read declares the room once before local reads.
                ClientRequest::CreateRoom {
                    namespace, room, ..
                } if namespace == "ordinary" && room.id == expected_room => {
                    drop(out.send(ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::ack(TxId(1), TxId(1)),
                    }));
                    return;
                }
                ClientRequest::RoostRead {
                    query: RoostQuery::IndexRead { keys },
                    ..
                } if keys.len() <= keys_left && keys.len() <= 128 => {
                    keys_left -= keys.len();
                    json!({"values_b64":vec![Value::Null; keys.len()]})
                }
                ClientRequest::RoostRead {
                    query: RoostQuery::Changes,
                    ..
                } => json!({"cursor":latest}),
                ClientRequest::RoostRead {
                    query:
                        RoostQuery::Headers {
                            before: None,
                            after: None,
                            limit,
                        },
                    ..
                } if limit <= headers_left => {
                    headers_left -= limit;
                    let headers: Vec<_> = (0..limit).map(|index| {
                        json!({"status":"found","header":{"turn_id":format!("{:032x}",latest-index)}})
                    }).collect();
                    json!({"headers":headers,"has_more":true})
                }
                ClientRequest::RoostRead {
                    query: RoostQuery::Turns { turn_ids },
                    ..
                } if turn_ids.len() <= bodies_left => {
                    bodies_left -= turn_ids.len();
                    // A new turn arrives between reading the first headers
                    // and returning their bodies. The total budget is shared.
                    latest = LAST;
                    let turns: Vec<_> = turn_ids.into_iter().map(|id| json!({
                        "status":"found","turn":{
                            "turn_id":id,"owner":"a".repeat(64),"parents":[],"next_seq":1,
                            "sealed":true,"body_verified":true,"hash_verified":true,
                            "content":{
                                "lodyHistory":{"version":"1","kind":"message","businessId":id,"segmentId":"primary"},
                                "content":{"id":id,"role":"user","timestamp":"2026-12-18T00:00:00Z",
                                    "items":[{"type":"text","text":"visible tail"}]}
                            }
                        }
                    })).collect();
                    json!({"turns":turns})
                }
                _ => {
                    drop(out.send(ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::Unsupported("not a bounded tail read".into()),
                    }));
                    return;
                }
            };
            drop(out.send(ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::DocSnapshot {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    value: wire_value_from_json(&json!({"data":data})).unwrap(),
                },
            }));
        });
        let ns = server
            .repo_client
            .namespace(&ws.0, NamespaceConfig::default());
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let before = read_roost_event_cursor(&roost).await.unwrap();
        let first = tail_if_cold(&roost, before, 2, false)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.entries[0].key, format!("{:032x}", LAST - 1));
        assert!(
            finish_page(&roost, before, true, first)
                .await
                .unwrap()
                .is_none()
        );
        let current = read_roost_event_cursor(&roost).await.unwrap();
        let page = tail_if_cold(&roost, current, 2, false)
            .await
            .unwrap()
            .unwrap();
        let page = finish_page(&roost, current, true, page)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(page.revision, LAST as u64);
        assert!(page.partial && page.more && page.scanned <= 128);
        assert_eq!(page.entries.len(), 2);
        assert_eq!(page.entries[0].key, format!("{LAST:032x}"));
        assert_eq!(page.entries[1].key, format!("{:032x}", LAST - 1));
        assert_eq!(
            page.entries[0].entry.as_ref().unwrap()["items"][0]["text"],
            "visible tail"
        );
        assert_eq!(page.continuation.as_ref(), Some(&page.entries[1].key));
        assert!(matches!(
            finish_page(&roost, before, false, page).await,
            Err(PortError {
                kind: PortErrorKind::Conflict,
                ..
            })
        ));
        server.server_task.abort();
    }

    #[test]
    fn catching_up_error_is_retryable_unavailable_distinct_from_stale() {
        let catching_up = index_catching_up();
        assert_eq!(catching_up.kind, PortErrorKind::Unavailable);
        assert_eq!(catching_up.message, "cloud_roost_catching_up");
        let conflict = stale();
        assert_eq!(conflict.kind, PortErrorKind::Conflict);
        assert_ne!(catching_up.kind, conflict.kind);
        let busy = index_busy();
        assert_eq!(busy.kind, PortErrorKind::Unavailable);
        assert_ne!(busy.message, catching_up.message);
    }

    #[test]
    fn durable_progress_detects_step_zero_commits_before_timeout() {
        assert!(!has_durable_progress(None, None, None));
        assert!(!has_durable_progress(None, None, Some(0)));
        assert!(!has_durable_progress(None, Some(128), Some(128)));
        assert!(!has_durable_progress(None, Some(128), None));
        assert!(!has_durable_progress(None, Some(128), Some(64)));
        assert!(!has_durable_progress(None, Some(128), Some(0)));
        assert!(has_durable_progress(None, None, Some(128)));
        assert!(has_durable_progress(None, Some(128), Some(256)));
        assert!(!has_durable_progress(Some(512), Some(0), Some(0)));
        assert!(!has_durable_progress(Some(512), Some(0), None));
        assert!(!has_durable_progress(Some(512), Some(0), Some(256)));
        assert!(has_durable_progress(Some(512), Some(0), Some(512)));
        assert!(has_durable_progress(Some(512), Some(0), Some(640)));
        // Resetting below or matching start_cursor must return Busy instead of CatchingUp.
        assert!(!has_durable_progress(Some(100), Some(500), Some(100)));
        assert!(!has_durable_progress(Some(500), Some(500), Some(500)));
        assert!(!has_durable_progress(Some(100), Some(500), Some(600)));
        // Invalid/missing start_cursor falls back to baseline 0.
        assert!(has_durable_progress(Some(100), None, Some(100)));
        assert!(!has_durable_progress(Some(0), None, Some(0)));
        // Forward advance past start_cursor remains retryable.
        assert!(has_durable_progress(Some(600), Some(500), Some(600)));
        assert!(has_durable_progress(Some(600), Some(500), Some(650)));
        assert!(!has_durable_progress(Some(600), Some(500), Some(550)));
    }
}
