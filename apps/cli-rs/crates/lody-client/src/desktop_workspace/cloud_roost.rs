//! Operations on a freshly authorized session. The local-only entry
//! points are unchanged. Only explicit cloud seeks can rebuild derived tables.
use super::{
    AuthorizedSession, CatchUpErr, CatchUpExit, DesktopWindow, NextRoostPage, Observed, OpenRoost,
    PortError, PortErrorKind, PortResult, RoostQuery, catch_up_core, check_not_halted, cold_page,
    corrupt_index, hot_page, map_read_err, open_roost, read_roost_event_cursor, validate_page_args,
    workspace_encrypted,
};
use crate::roost_index_client::{
    advance_next_index_for_mode, read_index_header, reset_derived_tables_and_cursor,
};
use crate::session_sync_roost::RoostReadError;
use loro_repo_client::RoostHandle;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

const CLOUD_MAX_NON_TAIL_ATTEMPTS: usize = 3;

fn stale() -> PortError {
    PortError::new(PortErrorKind::Conflict, "cloud_roost_changed")
}

fn access_changed() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "cloud_roost_access_changed")
}

fn index_catching_up() -> PortError {
    PortError::with_code(
        lody_ports::ErrorCode::RoostCatchingUp,
        "cloud_roost_catching_up",
    )
}

fn index_busy() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud_roost_index_busy")
}

fn ensure_cloud_ready(
    window: &DesktopWindow,
    open: &OpenRoost<'_>,
    encrypted: bool,
    stop: &CancellationToken,
    auth_rx: &watch::Receiver<u64>,
) -> PortResult<()> {
    if stop.is_cancelled() || window.closed_token().is_cancelled() {
        return Err(stale());
    }
    if auth_rx.has_changed().unwrap_or(true) {
        return Err(access_changed());
    }
    let ws = open.session.workspace_id();
    window.require_attached(ws)?;
    check_not_halted(window.runtime(), ws)?;
    if open.encrypted != encrypted
        || workspace_encrypted(window.runtime(), ws)? != encrypted
        || !window.runtime().workspace_remote_attached(ws)
    {
        return Err(access_changed());
    }
    Ok(())
}

async fn catch_up_bounded(
    window: &DesktopWindow,
    open: &OpenRoost<'_>,
    before: u64,
    stop: &CancellationToken,
    authority: &watch::Receiver<u64>,
    mut attempted_repair: bool,
) -> PortResult<bool> {
    let closed = window.closed_token();
    let auth_guard = authority.clone();
    catch_up_core(
        open,
        before,
        &closed,
        stop,
        authority,
        &mut attempted_repair,
        || async {
            ensure_cloud_ready(window, open, open.encrypted, stop, &auth_guard).map_err(Into::into)
        },
    )
    .await
    .map_err(|err| match err {
        CatchUpErr::Read(read) => map_read_err(read),
        CatchUpErr::Exit(CatchUpExit::CatchingUp) => index_catching_up(),
        CatchUpErr::Exit(CatchUpExit::Busy) => index_busy(),
        CatchUpErr::Exit(CatchUpExit::AccessChanged) => access_changed(),
        CatchUpErr::Exit(
            CatchUpExit::Closed | CatchUpExit::Cancelled | CatchUpExit::RevisionChanged,
        ) => stale(),
    })?;
    Ok(attempted_repair)
}

enum NonTailStepErr {
    Port(PortError),
    Read(RoostReadError),
}

struct NonTailSeek<'a> {
    roost: &'a RoostHandle,
    encrypted: bool,
    before: u64,
    stop: &'a CancellationToken,
    closed: &'a CancellationToken,
    authority: &'a watch::Receiver<u64>,
}

/// Bounded non-tail cloud seek with confirmed, header-guarded derived-table
/// repair. Mirrors `roost_next.rs` while enforcing cloud attachment, mode,
/// authority, cancellation, and revision invariants before every reset/retry.
async fn non_tail_with_repair<R, C>(
    seek: &NonTailSeek<'_>,
    guard: impl Fn() -> PortResult<()>,
    read_once: impl Fn() -> R,
    catch_up: impl Fn(bool) -> C,
) -> PortResult<NextRoostPage>
where
    R: Future<Output = Result<NextRoostPage, RoostReadError>>,
    C: Future<Output = PortResult<bool>>,
{
    let mut repair_guard: Option<Option<Vec<u8>>> = None;
    let mut attempted_repair = false;
    let mut auth_rx = seek.authority.clone();
    for _attempt in 0..CLOUD_MAX_NON_TAIL_ATTEMPTS {
        guard()?;
        if read_roost_event_cursor(seek.roost)
            .await
            .map_err(map_read_err)?
            != seek.before
        {
            return Err(stale());
        }
        let step: Result<NextRoostPage, NonTailStepErr> = async {
            let ready = advance_next_index_for_mode(seek.roost, seek.before, seek.encrypted)
                .await
                .map_err(NonTailStepErr::Read)?;
            if !ready {
                attempted_repair = catch_up(attempted_repair)
                    .await
                    .map_err(NonTailStepErr::Port)?;
                guard().map_err(NonTailStepErr::Port)?;
                if read_roost_event_cursor(seek.roost)
                    .await
                    .map_err(|e| NonTailStepErr::Port(map_read_err(e)))?
                    != seek.before
                {
                    return Err(NonTailStepErr::Port(stale()));
                }
            }
            read_once().await.map_err(NonTailStepErr::Read)
        }
        .await;
        match step {
            Ok(page) => return Ok(page),
            Err(NonTailStepErr::Port(err)) => return Err(err),
            Err(NonTailStepErr::Read(err)) if !corrupt_index(&err) || attempted_repair => {
                return Err(map_read_err(err));
            }
            Err(NonTailStepErr::Read(_)) => {
                guard()?;
                if read_roost_event_cursor(seek.roost)
                    .await
                    .map_err(map_read_err)?
                    != seek.before
                {
                    return Err(stale());
                }
                if let Some(expected) = repair_guard.take() {
                    attempted_repair = true;
                    let reset = tokio::select! {
                        biased;
                        () = seek.stop.cancelled() => return Err(stale()),
                        () = seek.closed.cancelled() => return Err(stale()),
                        _ = auth_rx.changed() => return Err(access_changed()),
                        out = reset_derived_tables_and_cursor(seek.roost, seek.encrypted, expected) => {
                            out.map_err(map_read_err)?
                        }
                    };
                    lody_telemetry::tracing::warn!(
                        committed = reset.is_some(),
                        "Cloud Next history repairing damaged derived index"
                    );
                    if reset.is_some() {
                        guard()?;
                        if read_roost_event_cursor(seek.roost)
                            .await
                            .map_err(map_read_err)?
                            != seek.before
                        {
                            return Err(stale());
                        }
                        catch_up(true).await?;
                    }
                } else {
                    repair_guard = Some(read_index_header(seek.roost).await.map_err(map_read_err)?);
                }
            }
        }
    }
    Err(stale())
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
async fn tail_page(
    roost: &RoostHandle,
    before: u64,
    limit: usize,
    encrypted: bool,
    local_owner_hex: Option<&str>,
    read_hot: impl Future<Output = Result<NextRoostPage, RoostReadError>>,
) -> PortResult<NextRoostPage> {
    // Both the bounded update and the subsequent scan can encounter a
    // malformed derived row. Neither permits a reset on the initial tail.
    let indexed = match advance_next_index_for_mode(roost, before, encrypted).await {
        Ok(true) => read_hot.await.map(Some),
        Ok(false) => Ok(None),
        Err(error) => Err(error),
    };
    match indexed {
        Ok(Some(page)) => return Ok(page),
        Err(error) if !corrupt_index(&error) => return Err(map_read_err(error)),
        _ => {}
    }
    cold_page(roost, true, None, limit, encrypted, local_owner_hex)
        .await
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
        lody_task_scope::spawn_named("desktop_workspace.cloud_roost_watch", async move {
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
        });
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
        let closed = self.closed_token();
        let auth_guard = authority.clone();
        ensure_cloud_ready(self, &open, encrypted, stop, &auth_guard)?;
        let before = read_roost_event_cursor(&open.roost)
            .await
            .map_err(map_read_err)?;
        let page = match boundary.as_deref() {
            None if reverse && observed_revision.is_none() => {
                let local_owner_hex = if open.encrypted {
                    None
                } else {
                    crate::rpc::roost_write::load_roost_writer_identity(self.runtime())
                        .await
                        .ok()
                        .map(|(_, hex)| hex)
                };
                Box::pin(tail_page(
                    &open.roost,
                    before,
                    limit,
                    open.encrypted,
                    local_owner_hex.as_deref(),
                    hot_page(self, &open.roost, true, None, limit, before, open.encrypted),
                ))
                .await?
            }
            None => return Err(stale()),
            Some(cursor) => {
                if observed_revision != Some(before) {
                    return Err(stale());
                }
                let seek = NonTailSeek {
                    roost: &open.roost,
                    encrypted: open.encrypted,
                    before,
                    stop,
                    closed: &closed,
                    authority: &auth_guard,
                };
                non_tail_with_repair(
                    &seek,
                    || ensure_cloud_ready(self, &open, encrypted, stop, &auth_guard),
                    || {
                        hot_page(
                            self,
                            &open.roost,
                            reverse,
                            Some(cursor),
                            limit,
                            before,
                            open.encrypted,
                        )
                    },
                    |attempted| catch_up_bounded(self, &open, before, stop, authority, attempted),
                )
                .await?
            }
        };
        let result = finish_page(&open.roost, before, reverse && boundary.is_none(), page).await;
        // The final cursor read can race an authority change, even on a tail
        // whose revision did not move. Never let a stale page escape.
        ensure_cloud_ready(self, &open, encrypted, stop, &auth_guard)?;
        result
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

    /// The index is absent on the first read, then a peer publishes a
    /// matching header with a damaged row. Both tails must remain readable.
    #[tokio::test]
    async fn cold_conversation_opens_on_a_bounded_physical_tail() {
        use crate::roost_index_client::{MC_IDX_META_TABLE, MC_IDX_TURN_TABLE, scan_turn_entries};
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        const LAST: usize = 1_000_000;
        let ws = WorkspaceId("ordinary".into());
        let sid = SessionId("session".into());
        let expected_room = session_roost_id(&ws, &sid);
        let (mut headers_left, mut bodies_left, mut keys_left) = (128, 128, 131);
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
                    let values: Vec<_> = keys
                        .iter()
                        .map(|key| {
                            if latest == LAST && key.table == MC_IDX_META_TABLE {
                                Value::String(
                                    STANDARD.encode(
                                        serde_json::to_vec(&json!({
                                            "version":2,"encrypted":false,"event_cursor":latest,
                                            "generation":1,"rebuilding":false
                                        }))
                                        .unwrap(),
                                    ),
                                )
                            } else {
                                Value::Null
                            }
                        })
                        .collect();
                    json!({"values_b64":values})
                }
                ClientRequest::RoostRead {
                    query: RoostQuery::IndexScan { table, .. },
                    ..
                } if table == MC_IDX_TURN_TABLE => {
                    json!({"rows":[{
                        "key_b64":STANDARD.encode(format!("{LAST:032x}")),
                        "value_b64":STANDARD.encode(b"{bad")
                    }]})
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
        let first = tail_page(&roost, before, 2, false, None, async { unreachable!() })
            .await
            .unwrap();
        assert_eq!(first.entries[0].key, format!("{:032x}", LAST - 1));
        assert!(
            finish_page(&roost, before, true, first)
                .await
                .unwrap()
                .is_none()
        );
        let current = read_roost_event_cursor(&roost).await.unwrap();
        let page = tail_page(&roost, current, 2, false, None, async {
            scan_turn_entries(&roost, true, 2, None).await?;
            unreachable!("the derived row is malformed")
        })
        .await
        .unwrap();
        // A receive halt after a successful header check must never fall
        // through to a physical read.
        assert_eq!(
            tail_page(&roost, current, 2, false, None, async {
                Err(RoostReadError::ReceiveHalted)
            })
            .await
            .unwrap_err()
            .kind,
            PortErrorKind::Forbidden
        );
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

    #[tokio::test]
    async fn non_tail_repairs_corrupt_derived_row_once_and_preserves_suppression() {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        use parking_lot::Mutex;
        use std::collections::BTreeMap;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        const META_TABLE: &str = "lody_mc_meta_v1";
        const TURN_TABLE: &str = "lody_mc_turn_v1";
        const SUPP_TABLE: &str = "lody_mc_supp_v1";
        let meta_bytes = serde_json::to_vec(&json!({
            "version": 2,
            "encrypted": true,
            "event_cursor": 5,
            "rebuilding": false,
            "generation": 1
        }))
        .unwrap();
        let tables = Arc::new(Mutex::new({
            let mut map: BTreeMap<(String, Vec<u8>), Vec<u8>> = BTreeMap::new();
            map.insert((META_TABLE.into(), b"state".to_vec()), meta_bytes.clone());
            map.insert((TURN_TABLE.into(), b"0000".to_vec()), b"{bad".to_vec());
            map.insert((SUPP_TABLE.into(), b"keep".to_vec()), b"1".to_vec());
            map
        }));
        let cas_writes = Arc::new(AtomicUsize::new(0));
        let lose_first_reset = Arc::new(AtomicBool::new(false));
        let stream_cursor = Arc::new(AtomicUsize::new(5));
        let expected_room = session_roost_id(&WorkspaceId("cloud".into()), &SessionId("s1".into()));

        let server = {
            let tables = Arc::clone(&tables);
            let cas_writes = Arc::clone(&cas_writes);
            let lose_first_reset = Arc::clone(&lose_first_reset);
            let stream_cursor = Arc::clone(&stream_cursor);
            spawn_duplex_repo_server(128 * 1024, move |env, out| {
                let msg = match env.request {
                    ClientRequest::CreateRoom {
                        namespace, room, ..
                    } if namespace == "cloud" && room.id == expected_room => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::ack(TxId(1), TxId(1)),
                    },
                    ClientRequest::RoostCompareAndWriteIndex {
                        expected, changes, ..
                    } => {
                        cas_writes.fetch_add(1, Ordering::SeqCst);
                        let mut st = tables.lock();
                        let forced_loss = lose_first_reset.swap(false, Ordering::SeqCst);
                        let matched = !forced_loss
                            && expected.iter().all(|e| {
                                let k = STANDARD.decode(&e.key_b64).unwrap_or_default();
                                let exp_v = e
                                    .value_b64
                                    .as_deref()
                                    .map(|b| STANDARD.decode(b).unwrap_or_default());
                                st.get(&(e.table.clone(), k)) == exp_v.as_ref()
                            });
                        if matched {
                            for ch in changes {
                                let k = STANDARD.decode(&ch.key_b64).unwrap_or_default();
                                match ch.value_b64 {
                                    Some(b) => {
                                        st.insert((ch.table, k), STANDARD.decode(b).unwrap());
                                    }
                                    None => {
                                        st.remove(&(ch.table, k));
                                    }
                                }
                            }
                        }
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::RoostIndexCas {
                                tx_id: TxId(1),
                                committed: matched,
                            },
                        }
                    }
                    ClientRequest::RoostRead { query, .. } => {
                        let data = match query {
                            RoostQuery::Changes => {
                                json!({ "cursor": stream_cursor.load(Ordering::SeqCst) })
                            }
                            RoostQuery::IndexRead { keys } => {
                                let st = tables.lock();
                                let values_b64: Vec<Value> = keys
                                    .iter()
                                    .map(|k| {
                                        let raw_k = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                        st.get(&(k.table.clone(), raw_k))
                                            .map(|v| Value::String(STANDARD.encode(v)))
                                            .unwrap_or(Value::Null)
                                    })
                                    .collect();
                                json!({ "values_b64": values_b64 })
                            }
                            RoostQuery::IndexScan { table, limit, .. } => {
                                let st = tables.lock();
                                let rows: Vec<Value> = st
                                    .iter()
                                    .filter(|((t, _), _)| t == &table)
                                    .take(limit)
                                    .map(|((_, k), v)| {
                                        json!({
                                            "key_b64": STANDARD.encode(k),
                                            "value_b64": STANDARD.encode(v)
                                        })
                                    })
                                    .collect();
                                json!({ "rows": rows })
                            }
                            RoostQuery::Events { after, limit } if after == "0" && limit >= 5 => {
                                let events: Vec<_> = (1..=5).map(|cursor| json!({
                                    "cursor":cursor.to_string(),"change":{"kind":"index_changed"}
                                })).collect();
                                json!({"events":events,"next_cursor":"5","has_more":false})
                            }
                            _ => {
                                drop(out.send(ServerMessage::Err {
                                    req_id: env.req_id,
                                    error: RepoError::Unsupported("unexpected read".into()),
                                }));
                                return;
                            }
                        };
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: wire_value_from_json(&json!({ "data": data })).unwrap(),
                            },
                        }
                    }
                    _ => ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::Unsupported("unexpected request".into()),
                    },
                };
                drop(out.send(msg));
            })
        };

        let ns = server
            .repo_client
            .namespace("cloud", NamespaceConfig::default());
        let roost = ns.roost(session_roost_id(
            &WorkspaceId("cloud".into()),
            &SessionId("s1".into()),
        ));
        let stop = CancellationToken::new();
        let closed = CancellationToken::new();
        let (auth_tx, auth_rx) = watch::channel(0_u64);
        let read_page = || async {
            let (rows, _) =
                crate::roost_index_client::scan_turn_entries(&roost, true, 8, None).await?;
            assert!(rows.is_empty());
            Ok(NextRoostPage {
                entries: Vec::new(),
                scanned: 0,
                more: false,
                continuation: None,
                partial: false,
                revision: 5,
            })
        };

        // 1. Confirmed corrupt derived row resets once, calls bounded catch-up with
        //    attempted_repair=true, preserves suppression, and returns the repaired page.
        let seek = NonTailSeek {
            roost: &roost,
            encrypted: true,
            before: 5,
            stop: &stop,
            closed: &closed,
            authority: &auth_rx,
        };
        let page = non_tail_with_repair(
            &seek,
            || Ok(()),
            read_page,
            |attempted| {
                assert!(attempted);
                async {
                    let outcome = crate::roost_index_client::advance_index_step_for_mode(
                        &roost, 5, true, 8, false, &stop,
                    )
                    .await
                    .map_err(map_read_err)?;
                    assert!(matches!(
                        outcome,
                        crate::roost_index_client::StepOutcome::Ready
                    ));
                    Ok(true)
                }
            },
        )
        .await
        .expect("repaired page");
        assert_eq!(page.revision, 5);
        assert_eq!(
            crate::roost_index_client::read_valid_index_cursor(&roost, true)
                .await
                .unwrap(),
            Some(5)
        );
        assert!(
            tables
                .lock()
                .contains_key(&(SUPP_TABLE.into(), b"keep".to_vec()))
        );
        assert!(
            !tables
                .lock()
                .contains_key(&(TURN_TABLE.into(), b"0000".to_vec()))
        );

        // 2. Losing the header CAS race never retries reset a second time.
        {
            let mut st = tables.lock();
            st.insert((META_TABLE.into(), b"state".to_vec()), meta_bytes);
            st.insert((TURN_TABLE.into(), b"0000".to_vec()), b"{bad".to_vec());
        }
        lose_first_reset.store(true, Ordering::SeqCst);
        let before_cas = cas_writes.load(Ordering::SeqCst);
        let err = non_tail_with_repair(&seek, || Ok(()), read_page, |_| async { unreachable!() })
            .await
            .expect_err("must stop after single guarded reset loss");
        assert_eq!(err.kind, PortErrorKind::Internal);
        assert_eq!(cas_writes.load(Ordering::SeqCst), before_cas + 1);

        // 3. Revision drift or authority change aborts before any reset write.
        let before_cas = cas_writes.load(Ordering::SeqCst);
        stream_cursor.store(6, Ordering::SeqCst);
        assert_eq!(
            non_tail_with_repair(&seek, || Ok(()), read_page, |_| async { unreachable!() })
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        stream_cursor.store(5, Ordering::SeqCst);
        auth_tx.send_replace(1);
        assert_eq!(
            non_tail_with_repair(
                &seek,
                || {
                    if auth_rx.has_changed().unwrap_or(true) {
                        Err(access_changed())
                    } else {
                        Ok(())
                    }
                },
                read_page,
                |_| async { unreachable!() },
            )
            .await
            .unwrap_err()
            .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(cas_writes.load(Ordering::SeqCst), before_cas);
        server.server_task.abort();
    }
}
