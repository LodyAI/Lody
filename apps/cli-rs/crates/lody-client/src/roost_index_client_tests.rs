#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::rpc::roost_access::{
    RoostReadSync, find_latest_roost_user_turn, find_roost_turn_by_id, read_full_roost_history,
};
use base64::engine::general_purpose::STANDARD;
use lody_ports::{SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RepoError, RoostQuery,
    RpcResult, ServerMessage, TxId, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{
    ClientOptions, FramedStreamTransport, Namespace, NamespaceConfig, RepoClient,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

type OnSyncRoomsHook = Box<dyn Fn(&mut BTreeMap<(String, Vec<u8>), Vec<u8>>) + Send>;
type OnBeforeCasHook = Box<dyn FnOnce(&mut BTreeMap<(String, Vec<u8>), Vec<u8>>) + Send>;

struct MockRoostState {
    /// Ordered turns oldest-first (matching Roost chronological order).
    turns_oldest_first: Vec<Value>,
    /// Event log entries: `(cursor, turn_id)` allowing out-of-order / duplicate / reset scenarios.
    events: Vec<(u64, String)>,
    /// Local non-replicated index tables `(table, key) -> value`.
    index_tables: BTreeMap<(String, Vec<u8>), Vec<u8>>,
    /// Recorded `(after, limit)` pairs issued via `RoostQuery::Events`.
    event_queries: Vec<(u64, usize)>,
    /// Number of `RoostCompareAndWriteIndex` attempts observed.
    cas_writes: usize,
    fail_cas_on: Option<usize>,
    /// One-shot error injected on the next `RoostQuery::Events` request.
    next_events_error: Option<RepoError>,
    /// One-shot flag bumping the first event cursor in the next `Events` page to create a gap.
    tamper_event_cursor_gap: bool,
    empty_nonterminal_events: bool,
    /// One-shot flag simulating a peer committing the same CAS changes first (returns `committed=false`).
    simulate_peer_cas_win: bool,
    /// Persistent flag rejecting every CAS write without modifying state (simulates contention exhaustion).
    always_reject_cas: bool,
    /// Optional simulated frame-budget cap for `RoostQuery::Events`.
    max_events_limit: Option<usize>,
    /// Optional simulated frame-budget cap for `RoostQuery::IndexScan`.
    max_scan_limit: Option<usize>,
    /// Optional hook executed during `ClientRequest::SyncRooms` to simulate concurrent writes.
    on_sync_rooms: Option<OnSyncRoomsHook>,
    /// Optional one-shot hook executed immediately before the next CAS comparison.
    on_before_cas: Option<OnBeforeCasHook>,
    /// Namespace name returned in `GetRemoteStatus` when `SyncRooms` is used.
    remote_status_namespace: Option<String>,
}

impl MockRoostState {
    fn new() -> Self {
        Self {
            turns_oldest_first: Vec::new(),
            events: Vec::new(),
            index_tables: BTreeMap::new(),
            event_queries: Vec::new(),
            cas_writes: 0,
            fail_cas_on: None,
            next_events_error: None,
            tamper_event_cursor_gap: false,
            empty_nonterminal_events: false,
            simulate_peer_cas_win: false,
            always_reject_cas: false,
            max_events_limit: None,
            max_scan_limit: None,
            on_sync_rooms: None,
            on_before_cas: None,
            remote_status_namespace: None,
        }
    }

    fn push_turn(&mut self, turn: Value) {
        let tid = turn["turn_id"].as_str().expect("turn_id").to_string();
        let next_cursor = self.events.last().map_or(1, |(c, _)| c + 1);
        self.turns_oldest_first.push(turn);
        self.events.push((next_cursor, tid));
    }

    fn max_cursor(&self) -> u64 {
        self.events.last().map_or(0, |(c, _)| *c)
    }
}

fn spawn_mock_roost_server(
    state: Arc<Mutex<MockRoostState>>,
) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    let (client_io, server_io) = duplex(512 * 1024);
    let handle = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let reply = {
                let mut st = state.lock();
                match env.request {
                    ClientRequest::RoostCompareAndWriteIndex { .. }
                        if st.fail_cas_on == Some(st.cas_writes + 1) =>
                    {
                        st.fail_cas_on = None;
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage("interrupted split index commit".into()),
                        }
                    }
                    ClientRequest::RoostCompareAndWriteIndex {
                        expected, changes, ..
                    } => {
                        st.cas_writes += 1;
                        if let Some(hook) = st.on_before_cas.take() {
                            hook(&mut st.index_tables);
                        }
                        let peer_win = std::mem::take(&mut st.simulate_peer_cas_win);
                        let matched = !peer_win
                            && !st.always_reject_cas
                            && expected.iter().all(|e| {
                                let k = STANDARD.decode(&e.key_b64).unwrap_or_default();
                                let exp_v = e
                                    .value_b64
                                    .as_deref()
                                    .map(|b| STANDARD.decode(b).unwrap_or_default());
                                st.index_tables.get(&(e.table.clone(), k)) == exp_v.as_ref()
                            });
                        if matched || peer_win {
                            for ch in changes {
                                let k = STANDARD.decode(&ch.key_b64).unwrap_or_default();
                                match ch.value_b64 {
                                    Some(b) => {
                                        let v = STANDARD.decode(b).unwrap_or_default();
                                        st.index_tables.insert((ch.table, k), v);
                                    }
                                    None => {
                                        st.index_tables.remove(&(ch.table, k));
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
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::Events { after, limit } => {
                            let after_u = after.parse::<u64>().unwrap_or(0);
                            st.event_queries.push((after_u, limit));
                            let max_c = st.max_cursor();
                            if let Some(error) = st.next_events_error.take() {
                                ServerMessage::Err {
                                    req_id: env.req_id,
                                    error,
                                }
                            } else if after_u > max_c {
                                ServerMessage::Err {
                                    req_id: env.req_id,
                                    error: RepoError::InvalidPatch(
                                        "event cursor ahead of stream; reset snapshot".to_string(),
                                    ),
                                }
                            } else if st.max_events_limit.is_some_and(|cap| limit > cap) {
                                ServerMessage::Err {
                                    req_id: env.req_id,
                                    error: RepoError::InvalidPatch(
                                        "events frame budget exceeded".to_string(),
                                    ),
                                }
                            } else {
                                let mut page: Vec<(u64, String)> = st
                                    .events
                                    .iter()
                                    .filter(|(c, _)| *c > after_u)
                                    .take(limit)
                                    .cloned()
                                    .collect();
                                if std::mem::take(&mut st.tamper_event_cursor_gap)
                                    && let Some(first) = page.first_mut()
                                {
                                    first.0 = first.0.saturating_add(1);
                                }
                                let next_c = page.last().map_or(after_u, |(c, _)| *c);
                                let empty = std::mem::take(&mut st.empty_nonterminal_events);
                                if empty {
                                    page.clear();
                                }
                                let events: Vec<Value> = page
                                    .into_iter()
                                    .map(|(c, tid)| {
                                        json!({
                                            "cursor": c.to_string(),
                                            "change": { "kind": "changed", "turn_id": tid }
                                        })
                                    })
                                    .collect();
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": {
                                                "events": events,
                                                "next_cursor": next_c.to_string(),
                                                "has_more": empty || next_c < max_c
                                            }
                                        }))
                                        .expect("events"),
                                    },
                                }
                            }
                        }
                        RoostQuery::Headers { before, limit, .. } => {
                            let mut newest: Vec<&Value> =
                                st.turns_oldest_first.iter().rev().collect();
                            let start = match before {
                                Some(ref cursor) => newest
                                    .iter()
                                    .position(|t| t["turn_id"].as_str() == Some(cursor.as_str()))
                                    .map(|p| p + 1)
                                    .unwrap_or(newest.len()),
                                None => 0,
                            };
                            let end = (start + limit).min(newest.len());
                            let headers: Vec<Value> = newest
                                .drain(start..end)
                                .map(|t| json!({ "header": { "turn_id": t["turn_id"] } }))
                                .collect();
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": {
                                            "headers": headers,
                                            "has_more": end < st.turns_oldest_first.len()
                                        }
                                    }))
                                    .expect("headers"),
                                },
                            }
                        }
                        RoostQuery::Turns { turn_ids } => {
                            let turns: Vec<Value> = turn_ids
                                .iter()
                                .filter_map(|id| {
                                    st.turns_oldest_first
                                        .iter()
                                        .find(|t| t["turn_id"].as_str() == Some(id.as_str()))
                                        .map(|t| json!({ "status": "found", "turn": t }))
                                })
                                .collect();
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "turns": turns }
                                    }))
                                    .expect("turns"),
                                },
                            }
                        }
                        RoostQuery::IndexRead { keys } => {
                            let values_b64: Vec<Value> = keys
                                .iter()
                                .map(|k| {
                                    let raw_k = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                    match st.index_tables.get(&(k.table.clone(), raw_k)) {
                                        Some(v) => Value::String(STANDARD.encode(v)),
                                        None => Value::Null,
                                    }
                                })
                                .collect();
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "values_b64": values_b64 }
                                    }))
                                    .expect("index_read"),
                                },
                            }
                        }
                        RoostQuery::IndexScan {
                            table,
                            start_b64,
                            end_b64,
                            reverse,
                            limit,
                        } => {
                            if st.max_scan_limit.is_some_and(|cap| limit > cap) {
                                ServerMessage::Err {
                                    req_id: env.req_id,
                                    error: RepoError::InvalidPatch(
                                        "index_scan frame budget exceeded".to_string(),
                                    ),
                                }
                            } else {
                                let start = start_b64.and_then(|s| STANDARD.decode(s).ok());
                                let end = end_b64.and_then(|e| STANDARD.decode(e).ok());
                                let mut rows: Vec<(&Vec<u8>, &Vec<u8>)> = st
                                    .index_tables
                                    .iter()
                                    .filter(|((t, k), _)| {
                                        t == &table
                                            && start
                                                .as_ref()
                                                .is_none_or(|s| k.as_slice() >= s.as_slice())
                                            && end
                                                .as_ref()
                                                .is_none_or(|e| k.as_slice() < e.as_slice())
                                    })
                                    .map(|((_, k), v)| (k, v))
                                    .collect();
                                if reverse {
                                    rows.reverse();
                                }
                                let out: Vec<Value> = rows
                                    .into_iter()
                                    .take(limit)
                                    .map(|(k, v)| {
                                        json!({
                                            "key_b64": STANDARD.encode(k),
                                            "value_b64": STANDARD.encode(v)
                                        })
                                    })
                                    .collect();
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "rows": out }
                                        }))
                                        .expect("index_scan"),
                                    },
                                }
                            }
                        }
                        RoostQuery::Changes => ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "cursor": st.max_cursor().to_string() }
                                }))
                                .expect("changes"),
                            },
                        },
                        _ => ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({ "data": {} }))
                                    .expect("other"),
                            },
                        },
                    },
                    ClientRequest::SyncRooms { .. } => {
                        let cb = st.on_sync_rooms.take();
                        if let Some(ref f) = cb {
                            f(&mut st.index_tables);
                        }
                        st.on_sync_rooms = cb;
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::SyncReport {
                                tx_id: TxId(1),
                                pushed_frames: 1,
                                pulled_frames: 0,
                                blocked_rooms: 0,
                                receiving_held: false,
                            },
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => {
                        let ns_name = st
                            .remote_status_namespace
                            .clone()
                            .unwrap_or_else(|| "ws-mock".to_string());
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::RemoteStatusSnapshot {
                                statuses: vec![RemoteStatus {
                                    namespace: ns_name,
                                    remote_id: crate::rooms::DEFAULT_REMOTE_ID.to_string(),
                                    paused: false,
                                    pending_outbox: 0,
                                    unsealed_outbox: 0,
                                    sealed_outbox: 0,
                                    health: RemoteHealthState::Current,
                                    last_error: None,
                                    blocked_rooms: Vec::new(),
                                    upload_failures: Vec::new(),
                                }],
                            },
                        }
                    }
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            receiving_held: false,
                        },
                    },
                }
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && writer.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    });
    let client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (client, handle)
}

fn hex_tid(n: u32) -> String {
    format!("{n:032x}")
}

fn user_turn(tid: &str, owner: &str, biz: &str, status: &str, text: &str) -> Value {
    json!({
        "turn_id": tid,
        "owner": owner,
        "parents": [],
        "next_seq": 1,
        "sealed": true,
        "body_verified": true,
        "hash_verified": true,
        "content": {
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": biz,
                "segmentId": "primary"
            },
            "content": {
                "id": biz,
                "role": "user",
                "status": status,
                "timestamp": "2026-12-18T00:00:00Z",
                "items": [{ "type": "text", "text": text }]
            }
        }
    })
}

#[tokio::test]
async fn out_of_order_supersession_duplicate_events_and_cursor_reset_preserve_suppression_table() {
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let t_target = hex_tid(10);
    let t_sup = hex_tid(20);
    let t_keep = hex_tid(30);

    // 1. Supersession arrives in Events BEFORE target primary is indexed!
    {
        let mut st = state.lock();
        st.push_turn(json!({
            "turn_id": t_sup,
            "owner": owner,
            "parents": [{ "id": t_target, "hash": "f".repeat(64) }],
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "sup-1",
                    "segmentId": "supersession"
                },
                "content": {
                    "version": "1",
                    "supersedes": [t_target]
                }
            }
        }));
    }

    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-idx".to_string());
    let sid = SessionId("s-idx".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    // Seed an UnconfirmedUpload + BurnedPrimary in `lody_mc_supp_v1` BEFORE indexing & reset!
    let supp_rec = UnconfirmedUploadRecord {
        physical_turn_id: hex_tid(99),
        kind: Some("permission_response".to_string()),
        business_id: Some("a-1".to_string()),
        item_index: None,
        request_id: Some("req-1".to_string()),
        outcome_hash: Some("hash-1".to_string()),
        last_error_403: true,
        created_at_ms: 1_000,
    };
    upsert_unconfirmed_upload(&roost, &supp_rec)
        .await
        .expect("upsert supp");
    // Existing stores omit the default supersession flag. A later seal must
    // update these exact bytes without accepting a different physical turn.
    state.lock().index_tables.insert(
        (MC_IDX_SUPP_TABLE.to_string(), burn_key("burned-biz")),
        serde_json::to_vec(&json!({
            "logical_turn_id": "burned-biz",
            "physical_turn_id": hex_tid(88),
            "sealed_hash": "e".repeat(64),
            "burned_at_ms": 1_000,
        }))
        .unwrap(),
    );

    // Index supersession first -> persists tombstone `superseded: true` in `lody_mc_turn_v1`.
    ensure_client_roost_index_caught_up(&roost, true)
        .await
        .expect("catch up 1");

    // 2. Now target primary arrives AND emits duplicate Event::Changed pulses!
    {
        let mut st = state.lock();
        st.push_turn(user_turn(
            &t_target,
            &owner,
            "u-superseded",
            "handled",
            "old",
        ));
        // Duplicate Event::Changed for same turn_id (simulating edit -> seal pulses)
        let dup_c = st.max_cursor() + 1;
        st.events.push((dup_c, t_target.clone()));
        st.push_turn(user_turn(&t_keep, &owner, "u-keep", "handled", "kept"));
    }

    ensure_client_roost_index_caught_up(&roost, true)
        .await
        .expect("catch up 2");

    // Target primary must be superseded via tombstone propagation; only `u-keep` resolves!
    let query_biz: HashSet<String> = ["u-superseded".to_string(), "u-keep".to_string()]
        .into_iter()
        .collect();
    let auth = resolve_authoritative_primary_turn_ids(
        &roost,
        &query_biz,
        &HashMap::new(),
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    )
    .await
    .expect("resolve authoritative");
    assert!(
        !auth.authoritative.contains_key("u-superseded"),
        "out-of-order supersession tombstone must propagate to biz.superseded_turn_ids"
    );
    assert_eq!(
        auth.authoritative.get("u-keep").map(String::as_str),
        Some(t_keep.as_str())
    );

    // Verify duplicate Event::Changed did not duplicate entries in `lody_mc_biz_v1`.
    let mut biz = HashMap::new();
    let biz_query = HashSet::from(["u-superseded".to_string()]);
    load_biz_entries(&roost, &biz_query, &mut biz)
        .await
        .expect("load biz");
    let rec = biz.get("u-superseded").expect("biz record");
    assert_eq!(rec.primary_turn_ids, vec![t_target.clone()]);
    assert_eq!(rec.superseded_turn_ids, vec![t_target.clone()]);

    // 3. Simulate `InvalidPatch` (cursor ahead of stream): shrink server event log so stored
    // cursor > server max_cursor -> triggers cursor reset-to-0 rebuild of derived tables
    // while PRESERVING `lody_mc_supp_v1`!
    {
        let mut st = state.lock();
        st.turns_oldest_first.retain(|t| t["turn_id"] == t_keep);
        st.events = vec![(1, t_keep.clone())];
    }
    let meta_after_reset = ensure_client_roost_index_caught_up(&roost, true)
        .await
        .expect("InvalidPatch triggers cursor reset rebuild");
    assert_eq!(meta_after_reset.event_cursor, 1);
    assert!(
        load_suppressed_turn_ids(&roost)
            .await
            .expect("supp preserved")
            .contains(&hex_tid(99)),
        "cursor reset rebuild must NEVER wipe lody_mc_supp_v1"
    );

    // 4. Verify `lody_mc_supp_v1` CRUD (`clear_room_unconfirmed_uploads` preserves in-flight,
    // `peek_burned_primary`, `take_burned_primary`).
    for (n, kind, denied, id) in [
        (80, "user_turn", false, "a-1"),
        (81, "steer_turn", true, "a-1"),
        (82, "guide_turn", false, "a-1"),
        (83, "notice_state", false, "a-1"),
        (84, "initial_turn", false, "other"),
    ] {
        upsert_unconfirmed_upload(
            &roost,
            &UnconfirmedUploadRecord {
                physical_turn_id: hex_tid(n),
                kind: Some(kind.into()),
                business_id: Some(id.into()),
                last_error_403: denied,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }
    forget_unconfirmed_input(&roost, "a-1", || HashSet::from([hex_tid(82)]))
        .await
        .unwrap();
    assert_eq!(
        load_suppressed_turn_ids(&roost).await.unwrap(),
        HashSet::from([
            hex_tid(81),
            hex_tid(82),
            hex_tid(83),
            hex_tid(84),
            hex_tid(99)
        ])
    );
    let inflight = HashSet::from([hex_tid(99)]);
    clear_room_unconfirmed_uploads(&roost, &inflight)
        .await
        .expect("clear preserving in-flight");
    assert!(
        load_suppressed_turn_ids(&roost)
            .await
            .expect("still present")
            .contains(&hex_tid(99))
    );
    clear_room_unconfirmed_uploads(&roost, &HashSet::new())
        .await
        .expect("clear all");
    assert!(
        load_suppressed_turn_ids(&roost)
            .await
            .expect("cleared")
            .is_empty()
    );
    let peeked = peek_burned_primary(&roost, "burned-biz")
        .await
        .expect("peek burned")
        .expect("burned exists");
    assert_eq!(peeked.physical_turn_id, hex_tid(88));
    assert!(take_burned_primary(&roost, "burned-biz").await.is_err());
    let mut stale = peeked.clone();
    stale.physical_turn_id = hex_tid(89);
    stale.supersession_sealed = true;
    assert!(mark_burned_primary(&roost, &stale).await.is_err());
    assert_eq!(
        peek_burned_primary(&roost, "burned-biz").await.unwrap(),
        Some(peeked.clone())
    );
    let mut retired = peeked;
    retired.supersession_sealed = true;
    mark_burned_primary(&roost, &retired).await.unwrap();
    let taken = take_burned_primary(&roost, "burned-biz")
        .await
        .expect("take burned")
        .expect("burned taken");
    assert_eq!(taken.sealed_hash, "e".repeat(64));
    assert!(
        peek_burned_primary(&roost, "burned-biz")
            .await
            .expect("peek after take")
            .is_none()
    );

    srv.abort();
}

async fn visible_user_turns(ns: &Namespace, ws: &WorkspaceId, sid: &SessionId) -> Vec<String> {
    read_full_roost_history(ns, ws, sid, RoostReadSync::LocalOnly, false, None)
        .await
        .expect("full history")
        .iter()
        .filter(|entry| entry["role"] == "user")
        .map(|entry| entry["id"].as_str().expect("entry id").to_string())
        .collect()
}

#[tokio::test]
async fn explicit_roost_read_apis_apply_state_patches_and_read_full_history() {
    let owner = "b".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let t_u1 = hex_tid(1);
    let t_u1_state = hex_tid(2);
    let t_u2_abandoned = hex_tid(3);
    let t_u3_unverified = hex_tid(4);
    let t_u4_suppressed = hex_tid(5);
    let t_u5 = hex_tid(6);
    let t_a1 = hex_tid(7);

    {
        let mut st = state.lock();
        st.push_turn(user_turn(&t_u1, &owner, "u-1", "pending", "first"));
        // State patch updating `u-1` with `finished: true` & `acpTurnId: "acp-77"`
        st.push_turn(json!({
            "turn_id": t_u1_state,
            "owner": owner,
            "parents": [],
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "u-1",
                    "segmentId": format!("state:{t_u1}:{owner}:1")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": t_u1,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "finished" }], "contentJson": "true" },
                        { "kind": "set", "path": [{ "key": "acpTurnId" }], "contentJson": "\"acp-77\"" }
                    ]
                }
            }
        }));
        st.push_turn(user_turn(
            &t_u2_abandoned,
            &owner,
            "u-abandoned",
            "abandoned",
            "drop",
        ));
        // Unverified sealed turn -> MUST be excluded from billable count & index!
        let mut unverified = user_turn(&t_u3_unverified, &owner, "u-unverified", "handled", "bad");
        unverified["hash_verified"] = json!(false);
        st.push_turn(unverified);
        st.push_turn(user_turn(
            &t_u4_suppressed,
            &owner,
            "u-suppressed",
            "pending",
            "unsent",
        ));
        st.push_turn(user_turn(&t_u5, &owner, "u-5", "handled", "latest user"));
        st.push_turn(json!({
            "turn_id": t_a1,
            "owner": owner,
            "parents": [],
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "a-1",
                    "segmentId": "primary"
                },
                "content": {
                    "id": "a-1",
                    "role": "assistant",
                    "userTurnId": "u-5",
                    "status": "handled",
                    "finished": true,
                    "items": [{ "type": "text", "text": "assistant reply" }]
                }
            }
        }));
    }

    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-apis".to_string());
    let sid = SessionId("s-apis".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    // Suppress `t_u4_suppressed` via `lody_mc_supp_v1`.
    upsert_unconfirmed_upload(
        &roost,
        &UnconfirmedUploadRecord {
            physical_turn_id: t_u4_suppressed.clone(),
            kind: Some("user_turn".to_string()),
            business_id: Some("u-suppressed".to_string()),
            item_index: None,
            request_id: None,
            outcome_hash: None,
            last_error_403: false,
            created_at_ms: 1_000,
        },
    )
    .await
    .expect("suppress u-4");

    // 1. find_roost_turn_by_id MUST apply `lody_mc_st_v1` patches!
    let found_u1 =
        find_roost_turn_by_id(&ns, &ws, &sid, "u-1", RoostReadSync::LocalOnly, false, None)
            .await
            .expect("find u-1")
            .expect("u-1 exists");
    assert_eq!(found_u1.entry["finished"], json!(true));
    assert_eq!(found_u1.entry["acpTurnId"], json!("acp-77"));

    // 2. find_latest_roost_user_turn finds `u-5` behind assistant turn `a-1`.
    let latest_user =
        find_latest_roost_user_turn(&ns, &ws, &sid, RoostReadSync::LocalOnly, false, None)
            .await
            .expect("find latest user")
            .expect("latest user exists");
    assert_eq!(latest_user["id"], json!("u-5"));

    // 3. Unverified and suppressed turns are not visible. The suppressed one appears once its
    // upload is confirmed.
    assert_eq!(
        visible_user_turns(&ns, &ws, &sid).await,
        ["u-1", "u-abandoned", "u-5"]
    );

    clear_room_unconfirmed_uploads(&roost, &HashSet::new())
        .await
        .expect("clear suppression");
    assert_eq!(
        visible_user_turns(&ns, &ws, &sid).await,
        ["u-1", "u-abandoned", "u-suppressed", "u-5"]
    );

    // 4. read_full_roost_history returns all non-abandoned/verified visible turns including state patches!
    let full = read_full_roost_history(&ns, &ws, &sid, RoostReadSync::LocalOnly, false, None)
        .await
        .expect("full history");
    let ids: Vec<&str> = full.iter().filter_map(|e| e["id"].as_str()).collect();
    assert!(ids.contains(&"u-1"));
    assert!(ids.contains(&"u-5"));
    assert!(ids.contains(&"a-1"));
    assert!(!ids.contains(&"u-unverified"));

    srv.abort();
}

fn mk_primary_turn(
    tid: &str,
    owner: &str,
    sealed: bool,
    verified: bool,
    biz: &str,
    role: &str,
    status: &str,
) -> Value {
    json!({
        "turn_id": tid,
        "owner": owner,
        "parents": [],
        "next_seq": 1,
        "sealed": sealed,
        "body_verified": verified,
        "hash_verified": verified,
        "content": {
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": biz,
                "segmentId": "primary"
            },
            "content": {
                "id": biz,
                "role": role,
                "status": status,
                "timestamp": "2026-12-18T00:00:00Z",
                "items": [{ "type": "text", "text": biz }]
            }
        }
    })
}

#[tokio::test]
async fn frame_budget_invalid_patch_halves_without_reset_and_scan_uses_adaptive_limit() {
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let t1 = "01900000000000000000000000000001";
    let t2 = "01900000000000000000000000000002";
    let t3 = "01900000000000000000000000000003";
    let t4 = "01900000000000000000000000000004";
    let t5 = "01900000000000000000000000000005";
    {
        let mut st = state.lock();
        st.push_turn(mk_primary_turn(
            t1, "owner1", true, true, "u-early", "user", "handled",
        ));
        st.push_turn(mk_primary_turn(
            t2,
            "owner1",
            true,
            true,
            "a-1",
            "assistant",
            "handled",
        ));
    }

    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-budget".to_string());
    let sid = SessionId("s-budget".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    let meta1 = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("initial catchup");
    assert_eq!(meta1.event_cursor, 2);
    assert_ne!(meta1.generation, 0);

    // Append more turns AND enforce frame budget cap (<= 2) on `Events` and `IndexScan`.
    {
        let mut st = state.lock();
        st.push_turn(mk_primary_turn(
            t3,
            "owner1",
            true,
            true,
            "a-2",
            "assistant",
            "handled",
        ));
        st.push_turn(mk_primary_turn(
            t4,
            "owner1",
            true,
            true,
            "a-3",
            "assistant",
            "handled",
        ));
        st.push_turn(mk_primary_turn(
            t5,
            "owner1",
            true,
            true,
            "a-4",
            "assistant",
            "handled",
        ));
        st.max_events_limit = Some(2);
        st.max_scan_limit = Some(2);
    }

    // Frame-budget InvalidPatch at cursor=2 (< stream_cursor=5) MUST halve page_limit without
    // resetting derived tables (preserving `meta1.generation` and advancing cleanly to cursor 5).
    let meta2 = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("halves page_limit cleanly without infinite reset");
    assert_eq!(meta2.event_cursor, 5);
    assert_eq!(
        meta2.generation, meta1.generation,
        "frame-budget InvalidPatch must NOT wipe/reset index generation"
    );

    // `find_latest_roost_user_turn` must continue scanning past halved `used_limit == 2` pages
    // to find `u-early` (at t1 behind 4 assistant turns t2..t5).
    let latest = find_latest_roost_user_turn(&ns, &ws, &sid, RoostReadSync::LocalOnly, false, None)
        .await
        .expect("find latest user across halved pages")
        .expect("u-early must be found");
    assert_eq!(latest["id"], json!("u-early"));

    srv.abort();
}

#[tokio::test]
async fn repeated_event_changed_downgrade_and_room_reset_generation_invalidate_index() {
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let t1 = "01900000000000000000000000000011";
    let t2 = "01900000000000000000000000000012";
    {
        let mut st = state.lock();
        // Initially unsealed valid user primary `u-1` and valid user primary `u-2`.
        st.push_turn(mk_primary_turn(
            t1, "owner1", false, true, "u-1", "user", "handled",
        ));
        st.push_turn(mk_primary_turn(
            t2, "owner1", true, true, "u-2", "user", "handled",
        ));
    }

    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-downgrade".to_string());
    let sid = SessionId("s-downgrade".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    assert_eq!(visible_user_turns(&ns, &ws, &sid).await, ["u-1", "u-2"]);

    // Mutate `t1` into an unverified seal (`sealed=true, body_verified=false`) and emit Event::Changed!
    {
        let mut st = state.lock();
        st.turns_oldest_first[0] =
            mk_primary_turn(t1, "owner1", true, false, "u-1", "user", "handled");
        let next_c = st.max_cursor() + 1;
        st.events.push((next_c, t1.to_string()));
    }

    let after_downgrade = visible_user_turns(&ns, &ws, &sid).await;
    assert_eq!(
        after_downgrade,
        ["u-2"],
        "downgraded unverified-seal primary must be removed from biz/turn index"
    );
    let biz_u1 = read_biz_entries_batch(&roost, &["u-1".to_string()])
        .await
        .expect("read biz u-1");
    assert!(
        biz_u1
            .get("u-1")
            .is_none_or(|b| b.primary_turn_ids.is_empty()),
        "u-1 primary_turn_ids must be pruned on Invalid downgrade: {biz_u1:?}"
    );

    // Simulate room reset/compaction: cursor shrinks below stored cursor (3 -> 2), then grows
    // back to cursor 3 with 3 valid user turns -> the index must be rebuilt although the cursor is the same.
    let meta_before_reset = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("meta before reset");
    {
        let mut st = state.lock();
        st.turns_oldest_first.clear();
        st.events.clear();
        st.push_turn(mk_primary_turn(
            t1, "owner1", true, true, "u-a", "user", "handled",
        ));
        st.push_turn(mk_primary_turn(
            t2, "owner1", true, true, "u-b", "user", "handled",
        ));
    }
    let meta_after_reset = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("reset rebuilds derived tables");
    assert_ne!(
        meta_after_reset.generation, meta_before_reset.generation,
        "room reset must regenerate McIndexMeta::generation"
    );
    // Push a 3rd user turn so event_cursor == 3, the same as before the reset.
    {
        let mut st = state.lock();
        let t3 = "01900000000000000000000000000013";
        st.push_turn(mk_primary_turn(
            t3, "owner1", true, true, "u-c", "user", "handled",
        ));
    }
    let after_reset = visible_user_turns(&ns, &ws, &sid).await;
    assert_eq!(
        after_reset,
        ["u-a", "u-b", "u-c"],
        "a reset room must show its new turns even at the old event cursor"
    );

    srv.abort();
}

/// Regression: `try_drain_and_clear_unconfirmed_uploads` MUST restrict clearing to
/// `pre_sync_suppressed_turn_ids` AND re-sample `in_flight_turn_ids` AFTER `ns.sync_rooms()`
/// settles so a concurrent write `T2` sealed during `.await` never loses its `lody_mc_supp_v1`
/// suppression record.
#[tokio::test]
async fn pr3b1_p1_2_drain_clear_unconfirmed_preserves_concurrent_in_flight_turn() {
    let ws = WorkspaceId("ws-pr3b1-p1-2".to_string());
    let sid = SessionId("sid-pr3b1-p1-2".to_string());
    let t1 = "11".repeat(16);
    let t2 = "22".repeat(16);

    let live_in_flight: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    {
        let mut st = state.lock();
        st.remote_status_namespace = Some(ws.0.clone());
        let rec1 = UnconfirmedUploadRecord {
            physical_turn_id: t1.clone(),
            kind: Some("user_turn".to_string()),
            business_id: Some("u1".to_string()),
            item_index: None,
            request_id: None,
            outcome_hash: None,
            last_error_403: false,
            created_at_ms: 1,
        };
        st.index_tables.insert(
            (MC_IDX_SUPP_TABLE.to_string(), supp_key(&t1)),
            serde_json::to_vec(&rec1).expect("encode t1"),
        );
        let in_flight_hook = Arc::clone(&live_in_flight);
        let t2_hook = t2.clone();
        st.on_sync_rooms = Some(Box::new(move |tables| {
            let rec2 = UnconfirmedUploadRecord {
                physical_turn_id: t2_hook.clone(),
                kind: Some("user_turn".to_string()),
                business_id: Some("u2".to_string()),
                item_index: None,
                request_id: None,
                outcome_hash: None,
                last_error_403: false,
                created_at_ms: 2,
            };
            tables.insert(
                (MC_IDX_SUPP_TABLE.to_string(), supp_key(&t2_hook)),
                serde_json::to_vec(&rec2).expect("encode t2"),
            );
            in_flight_hook.lock().insert(t2_hook.clone());
        }));
    }

    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let pre_sync_suppressed = HashSet::from([t1.clone()]);
    let in_flight_sampler = Arc::clone(&live_in_flight);
    let cleared = crate::session_sync_recovery::try_drain_and_clear_unconfirmed_uploads(
        &ns,
        &ws,
        &sid,
        &pre_sync_suppressed,
        move || in_flight_sampler.lock().clone(),
    )
    .await;
    assert!(cleared, "pre-sync T1 must be cleared after healthy drain");

    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let remaining = load_unconfirmed_uploads(&roost)
        .await
        .expect("load remaining supp");
    assert_eq!(
        remaining.len(),
        1,
        "concurrent T2 sealed during sync_rooms().await MUST NOT be deleted"
    );
    assert_eq!(remaining[0].physical_turn_id, t2);

    let in_flight_only = HashSet::from([t2.clone()]);
    let cleared_in_flight =
        clear_room_unconfirmed_uploads_matching(&roost, &in_flight_only, || in_flight_only.clone())
            .await
            .expect("in-flight filter");
    assert_eq!(cleared_in_flight, 0);
    assert_eq!(
        load_unconfirmed_uploads(&roost)
            .await
            .expect("still present")
            .len(),
        1
    );

    srv.abort();
}

#[tokio::test]
async fn unretired_burned_primary_blocks_supp_drain_and_disp_preserves_deferred_mq_fields() {
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-burn-guard".to_string());
    let sid = SessionId("s-burn-guard".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    let t_burn = hex_tid(41);
    upsert_unconfirmed_upload(
        &roost,
        &UnconfirmedUploadRecord {
            physical_turn_id: t_burn.clone(),
            business_id: Some("q-burn".to_string()),
            last_error_403: true,
            created_at_ms: 100,
            ..Default::default()
        },
    )
    .await
    .expect("upsert supp");
    let mut burn = BurnedPrimaryRecord {
        logical_turn_id: "q-burn".to_string(),
        physical_turn_id: t_burn.clone(),
        sealed_hash: "b".repeat(64),
        burned_at_ms: 100,
        supersession_sealed: false,
    };
    mark_burned_primary(&roost, &burn)
        .await
        .expect("mark unretired burn");

    // Unretired burn (`supersession_sealed == false`) MUST block both drain and supp clearing.
    state.lock().remote_status_namespace = Some(ws.0.clone());
    let sibling = hex_tid(42);
    upsert_unconfirmed_upload(
        &roost,
        &UnconfirmedUploadRecord {
            physical_turn_id: sibling.clone(),
            business_id: Some("q-sibling".to_owned()),
            ..Default::default()
        },
    )
    .await
    .expect("insert sibling");
    let targets = HashSet::from([t_burn.clone(), sibling.clone()]);
    // A successful stream sync would expose both turns, even when only the sibling is eligible.
    assert!(
        !crate::session_sync_recovery::try_drain_and_clear_unconfirmed_uploads(
            &ns,
            &ws,
            &sid,
            &HashSet::from([sibling.clone()]),
            HashSet::new,
        )
        .await
    );
    let pending = PendingRoostDispatchRecord {
        logical_turn_id: "q-sibling".to_string(),
        physical_turn_id: Some(sibling),
        created_at_ms: 101,
        mq_item_id: None,
        burned_mq_key: None,
    };
    upsert_pending_roost_dispatch(&roost, &pending)
        .await
        .unwrap();
    let result = crate::session_sync_recovery::try_drain_unconfirmed_and_pending_dispatches(
        &ns,
        &ws,
        &sid,
        None,
        &HashSet::new(),
        105,
        true,
        None,
        HashSet::new,
    )
    .await;
    assert!(!result.cleared_suppressed);
    assert_eq!(load_unconfirmed_uploads(&roost).await.unwrap().len(), 2);
    assert_eq!(
        load_pending_roost_dispatches(&roost).await.unwrap(),
        vec![pending]
    );
    remove_pending_roost_dispatch(&roost, "q-sibling")
        .await
        .unwrap();
    assert_eq!(
        clear_room_unconfirmed_uploads_matching(
            &roost,
            &HashSet::from([t_burn.clone()]),
            HashSet::new
        )
        .await
        .expect("clear blocked"),
        0
    );

    burn.supersession_sealed = true;
    mark_burned_primary(&roost, &burn)
        .await
        .expect("mark sealed burn");
    assert!(
        crate::session_sync_recovery::try_drain_and_clear_unconfirmed_uploads(
            &ns,
            &ws,
            &sid,
            &targets,
            HashSet::new,
        )
        .await
    );
    assert!(load_unconfirmed_uploads(&roost).await.unwrap().is_empty());

    // `PendingRoostDispatchRecord` durably preserves deferred `mq_item_id` & `burned_mq_key`.
    let disp = PendingRoostDispatchRecord {
        logical_turn_id: "u-rot".to_string(),
        physical_turn_id: Some(t_burn.clone()),
        created_at_ms: 200,
        mq_item_id: Some("q-burn".to_string()),
        burned_mq_key: Some("q-burn".to_string()),
    };
    upsert_pending_roost_dispatch(&roost, &disp)
        .await
        .expect("upsert disp");
    let loaded = load_pending_roost_dispatches(&roost)
        .await
        .expect("load disp");
    assert_eq!(loaded, vec![disp]);

    srv.abort();
}

#[tokio::test]
async fn next_index_ignores_incompatible_meta_without_rebuilding() {
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-ready".to_string());
    let sid = SessionId("s-next-ready".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());

    {
        let mut st = state.lock();
        // Prove neither `IndexScan` nor `Events` is ever issued on invalid/fresh headers.
        st.max_scan_limit = Some(0);
        st.max_events_limit = Some(0);
        st.push_turn(user_turn(&hex_tid(1), &owner, "u-1", "handled", "one"));
        st.push_turn(user_turn(&hex_tid(2), &owner, "u-2", "handled", "two"));
    }

    assert!(!advance_next_index(&roost, 2).await.expect("missing meta"));
    assert!(state.lock().index_tables.is_empty());

    let set_meta = |meta: McIndexMeta| {
        let bytes = encode_json_bytes(&meta).expect("encode meta");
        state
            .lock()
            .index_tables
            .insert(meta_key.clone(), bytes.clone());
        bytes
    };

    let valid = McIndexMeta {
        version: MC_IDX_VERSION,
        encrypted: false,
        event_cursor: 2,
        rebuilding: false,
        generation: 7,
    };
    set_meta(valid.clone());
    assert!(advance_next_index(&roost, 2).await.expect("caught up"));

    for bad in [
        McIndexMeta {
            event_cursor: 3,
            ..valid.clone()
        },
        McIndexMeta {
            rebuilding: true,
            ..valid.clone()
        },
        McIndexMeta {
            encrypted: true,
            ..valid.clone()
        },
        McIndexMeta {
            version: MC_IDX_VERSION + 1,
            ..valid.clone()
        },
        McIndexMeta {
            generation: 0,
            ..valid.clone()
        },
    ] {
        let expected = set_meta(bad);
        assert!(!advance_next_index(&roost, 2).await.expect("invalid meta"));
        assert_eq!(
            state.lock().index_tables.get(&meta_key),
            Some(&expected),
            "advance_next_index must never reset or overwrite invalid meta"
        );
    }

    let corrupt = b"{not-json".to_vec();
    state
        .lock()
        .index_tables
        .insert(meta_key.clone(), corrupt.clone());
    assert!(!advance_next_index(&roost, 2).await.expect("corrupt meta"));
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&corrupt));

    // A small lag on a valid plaintext header now advances incrementally without resetting.
    state.lock().max_events_limit = None;
    set_meta(McIndexMeta {
        event_cursor: 1,
        ..valid.clone()
    });
    assert!(advance_next_index(&roost, 2).await.expect("small lag"));
    let meta: McIndexMeta = decode_index_json(
        state.lock().index_tables.get(&meta_key).expect("meta"),
        MC_IDX_META_TABLE,
    )
    .expect("decode meta");
    assert_eq!((meta.event_cursor, meta.generation), (2, valid.generation));

    srv.abort();
}

#[tokio::test]
async fn next_suppressed_point_reads_without_scanning_supp_table() {
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-supp".to_string());
    let sid = SessionId("s-next-supp".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    let t1 = hex_tid(11);
    let t2 = hex_tid(12);
    let t_other = hex_tid(13);
    for tid in [&t1, &t_other] {
        upsert_unconfirmed_upload(
            &roost,
            &UnconfirmedUploadRecord {
                physical_turn_id: tid.clone(),
                ..Default::default()
            },
        )
        .await
        .expect("upsert supp");
    }

    // Any `IndexScan` or `Events` query fails loudly with `InvalidPatch`.
    {
        let mut st = state.lock();
        st.max_scan_limit = Some(0);
        st.max_events_limit = Some(0);
    }

    assert!(
        next_suppressed(&roost, &[])
            .await
            .expect("empty input")
            .is_empty()
    );
    assert!(
        next_suppressed(&roost, &[String::new()])
            .await
            .expect("empty id")
            .is_empty()
    );

    let result = next_suppressed(
        &roost,
        &[t1.to_ascii_uppercase(), t1.clone(), t2, String::new()],
    )
    .await
    .expect("point lookup");
    assert_eq!(result, HashSet::from([t1]));

    srv.abort();
}

#[tokio::test]
async fn advance_next_index_catches_up_incrementally_and_is_idempotent() {
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let push_user = |st: &mut MockRoostState, i: u32| {
        st.push_turn(user_turn(
            &hex_tid(i),
            &owner,
            &format!("u-{i}"),
            "handled",
            &format!("m-{i}"),
        ));
    };
    {
        let mut st = state.lock();
        push_user(&mut st, 1);
        push_user(&mut st, 2);
    }
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-adv".to_string());
    let sid = SessionId("s-next-adv".to_string());
    let roost = client
        .namespace(&ws.0, NamespaceConfig::default())
        .roost(crate::rooms::session_roost_id(&ws, &sid));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let read_meta = || -> McIndexMeta {
        decode_index_json(
            state.lock().index_tables.get(&meta_key).expect("meta"),
            MC_IDX_META_TABLE,
        )
        .expect("meta json")
    };
    let seeded = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("seed");
    let (t3, t4, t5) = (hex_tid(3), hex_tid(4), hex_tid(5));

    // Single append (2 -> 3) then batch append + state edit (3 -> 5), never replaying from 0.
    for (prev, target, batch) in [(2_u64, 3_u64, false), (3, 5, true)] {
        {
            let mut st = state.lock();
            st.event_queries.clear();
            st.cas_writes = 0;
            if !batch {
                push_user(&mut st, 3);
            } else {
                push_user(&mut st, 4);
                st.push_turn(json!({
                    "turn_id": t5, "owner": owner, "parents": [], "next_seq": 1,
                    "sealed": true, "body_verified": true, "hash_verified": true,
                    "content": {
                        "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-3", "segmentId": format!("state:{t3}:{owner}:1") },
                        "content": { "format": "lody-message-state", "version": 1, "primaryTurnId": t3, "patches": [{ "kind": "set", "path": [{ "key": "finished" }], "contentJson": "true" }] }
                    }
                }));
            }
        }
        assert!(advance_next_index(&roost, target).await.expect("advance"));
        let st = state.lock();
        assert!(!st.event_queries.is_empty() && st.event_queries.iter().all(|(a, _)| *a >= prev));
        assert!(st.cas_writes > 0);
        assert!(st.index_tables.contains_key(&(
            MC_IDX_TURN_TABLE.to_string(),
            if batch { t4.as_bytes() } else { t3.as_bytes() }.to_vec()
        )));
        if batch {
            let states: Vec<String> = decode_index_json(
                st.index_tables
                    .get(&(MC_IDX_STATE_TABLE.to_string(), t3.as_bytes().to_vec()))
                    .expect("state row"),
                MC_IDX_STATE_TABLE,
            )
            .expect("states");
            assert_eq!(states, vec![t5.clone()]);
        }
        drop(st);
        let meta = read_meta();
        assert_eq!(
            (
                meta.event_cursor,
                meta.generation,
                meta.rebuilding,
                meta.encrypted
            ),
            (target, seeded.generation, false, false)
        );
    }

    state.lock().event_queries.clear();
    state.lock().cas_writes = 0;
    assert!(advance_next_index(&roost, 5).await.expect("idempotent"));
    assert!(state.lock().event_queries.is_empty() && state.lock().cas_writes == 0);
    srv.abort();
}

#[tokio::test]
async fn advance_next_index_bounds_gap_and_rejects_cross_generation_cas() {
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let push_user = |st: &mut MockRoostState, i: u32| {
        st.push_turn(user_turn(
            &hex_tid(i),
            &owner,
            &format!("u-{i}"),
            "handled",
            &format!("m-{i}"),
        ));
    };
    {
        let mut st = state.lock();
        for i in 1..=70_u32 {
            push_user(&mut st, i);
        }
    }
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-adv-gap".to_string());
    let sid = SessionId("s-next-adv-gap".to_string());
    let roost = client
        .namespace(&ws.0, NamespaceConfig::default())
        .roost(crate::rooms::session_roost_id(&ws, &sid));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let meta_bytes = |cursor: u64, generation: u64, rebuilding: bool| {
        encode_json_bytes(&McIndexMeta {
            version: MC_IDX_VERSION,
            encrypted: false,
            event_cursor: cursor,
            rebuilding,
            generation,
        })
        .expect("meta")
    };

    // Gap 65 (> 64): refused with zero event reads, zero CAS writes, untouched meta.
    let gap65 = meta_bytes(5, 42, false);
    state
        .lock()
        .index_tables
        .insert(meta_key.clone(), gap65.clone());
    assert!(!advance_next_index(&roost, 70).await.expect("gap 65"));
    assert!(state.lock().event_queries.is_empty() && state.lock().cas_writes == 0);
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&gap65));

    // Gap 64 (exact limit): advances from cursor 6 to 70 preserving generation.
    state
        .lock()
        .index_tables
        .insert(meta_key.clone(), meta_bytes(6, 42, false));
    assert!(advance_next_index(&roost, 70).await.expect("gap 64"));
    {
        let st = state.lock();
        assert!(!st.event_queries.is_empty() && st.event_queries.iter().all(|(a, _)| *a >= 6));
        let meta: McIndexMeta = decode_index_json(
            st.index_tables.get(&meta_key).expect("meta"),
            MC_IDX_META_TABLE,
        )
        .expect("meta json");
        assert_eq!(
            (meta.event_cursor, meta.generation, meta.rebuilding),
            (70, 42, false)
        );
    }

    // Cross-generation CAS race: refuse to overwrite a newer generation installed before CAS.
    let next_gen = meta_bytes(0, 43, true);
    let (hook_key, hook_val) = (meta_key.clone(), next_gen.clone());
    {
        let mut st = state.lock();
        push_user(&mut st, 71);
        st.cas_writes = 0;
        st.on_before_cas = Some(Box::new(move |tables| {
            tables.insert(hook_key, hook_val);
        }));
    }
    assert!(!advance_next_index(&roost, 71).await.expect("cross-gen"));
    assert!(state.lock().cas_writes >= 1);
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&next_gen));
    srv.abort();
}

#[tokio::test]
async fn advance_next_index_rejects_1500_supersedes_without_mutation_and_full_catch_up_completes() {
    const SUPERSEDE_COUNT: u32 = 1500;

    let owner = "c".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let t_sup_biz = hex_tid(1);
    let t_keep = hex_tid(2000);
    let t_sup = hex_tid(2001);

    {
        let mut st = state.lock();
        st.push_turn(user_turn(&t_sup_biz, &owner, "u-sup", "handled", "old"));
        st.push_turn(user_turn(&t_keep, &owner, "u-keep", "handled", "keep"));
    }

    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-mega-sup".to_string());
    let sid = SessionId("s-next-mega-sup".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

    let before_meta = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("initial catch up");
    assert_eq!(before_meta.event_cursor, 2);
    assert_eq!(
        visible_user_turns(&ns, &ws, &sid).await,
        vec!["u-sup".to_string(), "u-keep".to_string()]
    );

    let targets: Vec<String> = (1..=SUPERSEDE_COUNT).map(hex_tid).collect();
    let parents: Vec<Value> = targets
        .iter()
        .map(|id| json!({ "id": id, "hash": "f".repeat(64) }))
        .collect();
    let target_cursor = {
        let mut st = state.lock();
        st.push_turn(json!({
            "turn_id": t_sup,
            "owner": owner,
            "parents": parents,
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "sup-mega",
                    "segmentId": "supersession"
                },
                "content": {
                    "version": "1",
                    "supersedes": targets
                }
            }
        }));
        st.max_cursor()
    };
    assert_eq!(target_cursor, 3);

    let before_tables = state.lock().index_tables.clone();
    assert!(
        !advance_next_index(&roost, target_cursor)
            .await
            .expect("oversized advance returns Ok(false)")
    );
    assert_eq!(
        state.lock().index_tables,
        before_tables,
        "advance_next_index must leave meta and all data tables untouched on >499 dirty keys"
    );

    let after_meta = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("full catch up handles 1500 supersedes");
    assert_eq!(after_meta.event_cursor, target_cursor);
    assert_eq!(after_meta.generation, before_meta.generation);
    assert!(!after_meta.rebuilding);
    assert!(
        advance_next_index(&roost, target_cursor)
            .await
            .expect("index ready")
    );

    assert_eq!(
        visible_user_turns(&ns, &ws, &sid).await,
        vec!["u-keep".to_string()]
    );

    let sample_tombstone = hex_tid(2);
    let turns = read_turn_entries_batch(
        &roost,
        &[t_sup_biz.clone(), t_keep.clone(), sample_tombstone.clone()],
    )
    .await
    .expect("read turn entries");
    assert!(turns.get(&t_sup_biz).expect("sup_biz").superseded);
    assert!(!turns.get(&t_keep).expect("keep").superseded);
    let tomb = turns.get(&sample_tombstone).expect("tombstone");
    assert_eq!(tomb.kind, McTurnKind::Tombstone);
    assert!(tomb.superseded);

    let biz = read_biz_entries_batch(&roost, &["u-sup".to_string(), "u-keep".to_string()])
        .await
        .expect("read biz entries");
    assert_eq!(
        biz.get("u-sup").expect("u-sup").superseded_turn_ids,
        vec![t_sup_biz]
    );
    assert!(
        biz.get("u-keep")
            .expect("u-keep")
            .superseded_turn_ids
            .is_empty()
    );

    // Replay with an interruption after the first committed chunk. Until a
    // repair succeeds even a reader at the previous cut cannot use it.
    {
        let mut st = state.lock();
        st.index_tables = before_tables;
        st.fail_cas_on = Some(st.cas_writes + 2);
    }
    assert!(
        ensure_client_roost_index_caught_up(&roost, false)
            .await
            .is_err()
    );
    let interrupted: McIndexMeta = serde_json::from_slice(
        &read_index_header(&roost)
            .await
            .expect("header")
            .expect("fenced"),
    )
    .expect("valid marker");
    assert!(interrupted.rebuilding);
    assert_ne!(interrupted.generation, before_meta.generation);
    assert!(
        !advance_next_index(&roost, before_meta.event_cursor)
            .await
            .expect("old cut")
    );
    assert!(
        !advance_next_index(&roost, target_cursor)
            .await
            .expect("new cut")
    );
    let repaired = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("recovered");
    assert!(!repaired.rebuilding);
    assert_eq!(repaired.event_cursor, target_cursor);
    assert_eq!(visible_user_turns(&ns, &ws, &sid).await, vec!["u-keep"]);
    srv.abort();
}

#[tokio::test]
async fn advance_next_index_propagates_errors_rejects_cursor_gap_and_handles_same_gen_cas() {
    use loro_repo_client::loro_repo_types::RoostErrorKind;
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    for i in 1..=2_u32 {
        state.lock().push_turn(user_turn(
            &hex_tid(i),
            &owner,
            &format!("u-{i}"),
            "handled",
            &format!("m-{i}"),
        ));
    }
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-adv-edge".to_string());
    let sid = SessionId("s-next-adv-edge".to_string());
    let roost = client
        .namespace(&ws.0, NamespaceConfig::default())
        .roost(crate::rooms::session_roost_id(&ws, &sid));
    let seeded = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("seed");
    for i in 3..=4_u32 {
        state.lock().push_turn(user_turn(
            &hex_tid(i),
            &owner,
            &format!("u-{i}"),
            "handled",
            &format!("m-{i}"),
        ));
    }
    let before = state.lock().index_tables.clone();

    // 1. One-shot Events errors propagate instead of falling back to Ok(false)/cold read.
    for (label, injected, check) in [
        (
            "halted",
            RepoError::ReceiveHalted {
                namespace: ws.0.clone(),
            },
            (|e: &RoostReadError| matches!(e, RoostReadError::ReceiveHalted))
                as fn(&RoostReadError) -> bool,
        ),
        (
            "storage",
            RepoError::Storage("disk io".into()),
            |e| matches!(e, RoostReadError::Port(p) if p.kind == PortErrorKind::Internal),
        ),
        (
            "unauthorized",
            RepoError::RoostError {
                kind: RoostErrorKind::Unauthorized,
                message: "denied".into(),
            },
            |e| matches!(e, RoostReadError::Port(p) if p.kind == PortErrorKind::Forbidden),
        ),
    ] {
        {
            let mut st = state.lock();
            st.cas_writes = 0;
            st.next_events_error = Some(injected);
        }
        let err = advance_next_index(&roost, 4).await.expect_err(label);
        assert!(check(&err), "{label}: {err:?}");
        let st = state.lock();
        assert!(st.cas_writes == 0 && st.index_tables == before, "{label}");
    }

    // 2. Tampered same-page event cursor gap -> Ok(false), index untouched.
    {
        let mut st = state.lock();
        st.cas_writes = 0;
        st.tamper_event_cursor_gap = true;
    }
    assert!(!advance_next_index(&roost, 4).await.expect("cursor gap"));
    assert!(state.lock().cas_writes == 0 && state.lock().index_tables == before);

    // A fallback to the explicit repair path must not accept the same gap,
    // or certify an empty page which advertises a new high water mark.
    state.lock().tamper_event_cursor_gap = true;
    ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect_err("gap on repair");
    state.lock().empty_nonterminal_events = true;
    assert!(!advance_next_index(&roost, 4).await.expect("missing events"));
    state.lock().empty_nonterminal_events = true;
    ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect_err("empty nonterminal repair page");
    assert_eq!(state.lock().index_tables, before);

    // Neither a malformed changed id nor a missing changed turn can
    // advance the checkpoint and permanently hide the update.
    let original = state.lock().events.last().expect("event").1.clone();
    for invalid in [String::new(), hex_tid(9999)] {
        state.lock().events.last_mut().expect("event").1 = invalid;
        assert!(
            !advance_next_index(&roost, 4)
                .await
                .expect("unusable changed turn")
        );
        assert_eq!(state.lock().index_tables, before);
    }
    state.lock().events.last_mut().expect("event").1 = original;

    // 3. Same-gen, same-target concurrent CAS won by peer -> no second write, Ok(true).
    {
        let mut st = state.lock();
        st.cas_writes = 0;
        st.simulate_peer_cas_win = true;
    }
    assert!(
        advance_next_index(&roost, 4)
            .await
            .expect("same-gen peer win")
    );
    let st = state.lock();
    assert_eq!(st.cas_writes, 1);
    let meta: McIndexMeta = decode_index_json(
        st.index_tables
            .get(&(MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec()))
            .expect("meta"),
        MC_IDX_META_TABLE,
    )
    .expect("meta json");
    assert_eq!(
        (meta.event_cursor, meta.generation, meta.rebuilding),
        (4, seeded.generation, false)
    );
    srv.abort();
}

#[tokio::test]
async fn advance_index_step_respects_budget_and_completes_across_explicit_retries() {
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    {
        let mut st = state.lock();
        for i in 1..=250_u32 {
            st.push_turn(user_turn(
                &hex_tid(i),
                &owner,
                &format!("u-{i}"),
                "handled",
                &format!("m-{i}"),
            ));
        }
    }
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-step".to_string());
    let sid = SessionId("s-next-step".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let read_meta = || -> McIndexMeta {
        decode_index_json(
            state.lock().index_tables.get(&meta_key).expect("meta"),
            MC_IDX_META_TABLE,
        )
        .expect("meta json")
    };

    let cancel = tokio_util::sync::CancellationToken::new();

    assert_eq!(
        advance_index_step_for_mode(&roost, 250, false, 100, true, &cancel)
            .await
            .expect("step 1"),
        StepOutcome::Progressed {
            cursor: 100,
            reset: false
        }
    );
    assert_eq!(read_meta().event_cursor, 100);
    assert!(!read_meta().rebuilding);

    assert_eq!(
        advance_index_step_for_mode(&roost, 250, false, 100, false, &cancel)
            .await
            .expect("step 2"),
        StepOutcome::Progressed {
            cursor: 200,
            reset: false
        }
    );
    assert_eq!(read_meta().event_cursor, 200);
    assert!(!read_meta().rebuilding);

    assert_eq!(
        advance_index_step_for_mode(&roost, 250, false, 100, false, &cancel)
            .await
            .expect("step 3"),
        StepOutcome::Ready
    );
    assert_eq!(read_meta().event_cursor, 250);
    assert!(!read_meta().rebuilding);

    let expected: Vec<String> = (1..=250_u32).map(|i| format!("u-{i}")).collect();
    assert_eq!(visible_user_turns(&ns, &ws, &sid).await, expected);
    srv.abort();
}

#[tokio::test]
async fn advance_index_step_large_history_over_512_completes_and_honors_cancel() {
    const TOTAL: u32 = 1_200;
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    {
        let mut st = state.lock();
        for i in 1..=TOTAL {
            st.push_turn(user_turn(
                &hex_tid(i),
                &owner,
                &format!("u-{i}"),
                "handled",
                &format!("m-{i}"),
            ));
        }
    }
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-step-large".to_string());
    let sid = SessionId("s-next-step-large".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let read_meta = || -> McIndexMeta {
        decode_index_json(
            state.lock().index_tables.get(&meta_key).expect("meta"),
            MC_IDX_META_TABLE,
        )
        .expect("meta json")
    };
    let cancel = tokio_util::sync::CancellationToken::new();

    // First bounded segment of NEXT_CATCH_UP_MAX_EVENTS (512) advances durably without finishing.
    assert_eq!(
        advance_index_step_for_mode(
            &roost,
            u64::from(TOTAL),
            false,
            NEXT_CATCH_UP_MAX_EVENTS,
            true,
            &cancel
        )
        .await
        .expect("segment 1"),
        StepOutcome::Progressed {
            cursor: 512,
            reset: false
        }
    );
    assert_eq!(read_meta().event_cursor, 512);
    assert!(!read_meta().rebuilding);

    // Cancelling stops subsequent catch-up immediately without advancing the cursor.
    let cancelled = tokio_util::sync::CancellationToken::new();
    cancelled.cancel();
    assert!(
        advance_index_step_for_mode(
            &roost,
            u64::from(TOTAL),
            false,
            NEXT_CATCH_UP_MAX_EVENTS,
            false,
            &cancelled
        )
        .await
        .is_err()
    );
    assert_eq!(read_meta().event_cursor, 512);

    // Remaining segments complete within 2 more steps (512 -> 1024 -> 1200) and match all turns.
    assert_eq!(
        advance_index_step_for_mode(
            &roost,
            u64::from(TOTAL),
            false,
            NEXT_CATCH_UP_MAX_EVENTS,
            false,
            &cancel
        )
        .await
        .expect("segment 2"),
        StepOutcome::Progressed {
            cursor: 1_024,
            reset: false
        }
    );
    assert_eq!(read_meta().event_cursor, 1_024);
    assert_eq!(
        advance_index_step_for_mode(
            &roost,
            u64::from(TOTAL),
            false,
            NEXT_CATCH_UP_MAX_EVENTS,
            false,
            &cancel
        )
        .await
        .expect("segment 3"),
        StepOutcome::Ready
    );
    assert_eq!(read_meta().event_cursor, u64::from(TOTAL));
    assert!(!read_meta().rebuilding);

    let expected: Vec<String> = (1..=TOTAL).map(|i| format!("u-{i}")).collect();
    assert_eq!(visible_user_turns(&ns, &ws, &sid).await, expected);
    srv.abort();
}

#[tokio::test]
async fn advance_index_step_rejects_repeated_resets_cas_exhaustion_and_stale_ahead_meta() {
    let owner = "a".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    {
        let mut st = state.lock();
        for i in 1..=200_u32 {
            st.push_turn(user_turn(
                &hex_tid(i),
                &owner,
                &format!("u-{i}"),
                "handled",
                &format!("m-{i}"),
            ));
        }
    }
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-step-guards".to_string());
    let sid = SessionId("s-next-step-guards".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let cancel = tokio_util::sync::CancellationToken::new();

    // 1. A `rebuilding: true` fence is rejected without wiping when `allow_reset = false`.
    let fenced_bytes = encode_json_bytes(&McIndexMeta {
        version: MC_IDX_VERSION,
        encrypted: false,
        event_cursor: 50,
        rebuilding: true,
        generation: 42,
    })
    .expect("fenced bytes");
    state
        .lock()
        .index_tables
        .insert(meta_key.clone(), fenced_bytes.clone());
    let err = advance_index_step_for_mode(&roost, 200, false, 100, false, &cancel)
        .await
        .expect_err("disallow reset");
    assert!(matches!(
        err,
        RoostReadError::Port(ref e) if e.kind == PortErrorKind::Conflict && e.message == "cloud_roost_index_reset_exhausted"
    ));
    assert_eq!(
        state.lock().index_tables.get(&meta_key),
        Some(&fenced_bytes)
    );

    // 2. With `allow_reset = true`, it resets once and marks `reset: true`.
    assert_eq!(
        advance_index_step_for_mode(&roost, 200, false, 100, true, &cancel)
            .await
            .expect("single reset"),
        StepOutcome::Progressed {
            cursor: 100,
            reset: true
        }
    );

    // 3. Persistent CAS contention returns Conflict error (never Progressed).
    state.lock().always_reject_cas = true;
    let err = advance_index_step_for_mode(&roost, 200, false, 100, false, &cancel)
        .await
        .expect_err("cas exhausted");
    assert!(matches!(
        err,
        RoostReadError::Port(ref e) if e.kind == PortErrorKind::Conflict && e.message == "cloud_roost_index_cas_exhausted"
    ));
    state.lock().always_reject_cas = false;

    // 4. Meta already ahead of `target` without reset permission returns Conflict (not Progressed).
    let ahead_bytes = encode_json_bytes(&McIndexMeta {
        version: MC_IDX_VERSION,
        encrypted: false,
        event_cursor: 200,
        rebuilding: false,
        generation: 99,
    })
    .expect("ahead bytes");
    state
        .lock()
        .index_tables
        .insert(meta_key.clone(), ahead_bytes.clone());
    let err = advance_index_step_for_mode(&roost, 150, false, 100, false, &cancel)
        .await
        .expect_err("ahead meta");
    assert!(matches!(
        err,
        RoostReadError::Port(ref e) if e.kind == PortErrorKind::Conflict && e.message == "cloud_roost_changed"
    ));
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&ahead_bytes));
    srv.abort();
}

#[tokio::test]
async fn advance_index_step_fails_fast_on_oversized_single_event_without_fence_or_reset_race() {
    const SUPERSEDE_COUNT: u32 = 600;
    let owner = "c".repeat(64);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let (target_after_base, mega_cursor) = {
        let mut st = state.lock();
        st.push_turn(user_turn(&hex_tid(1), &owner, "u-1", "handled", "m-1"));
        let base_cursor = st.max_cursor();
        let targets: Vec<String> = (100..100 + SUPERSEDE_COUNT).map(hex_tid).collect();
        let parents: Vec<Value> = targets
            .iter()
            .map(|id| json!({ "id": id, "hash": "f".repeat(64) }))
            .collect();
        st.push_turn(json!({
            "turn_id": hex_tid(2),
            "owner": owner,
            "parents": parents,
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "sup-step-mega",
                    "segmentId": "supersession"
                },
                "content": {
                    "version": "1",
                    "supersedes": targets
                }
            }
        }));
        (base_cursor, st.max_cursor())
    };
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-step-atomic".to_string());
    let sid = SessionId("s-next-step-atomic".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let cancel = tokio_util::sync::CancellationToken::new();

    // Commit the first valid ordinary turn (cursor = 1).
    assert_eq!(
        advance_index_step_for_mode(&roost, target_after_base, false, 100, true, &cancel)
            .await
            .expect("base turn"),
        StepOutcome::Ready
    );
    let saved_meta = state
        .lock()
        .index_tables
        .get(&meta_key)
        .cloned()
        .expect("saved meta");
    assert_eq!(
        read_valid_index_cursor(&roost, false)
            .await
            .expect("index cursor"),
        Some(1)
    );

    // Stepping into the >500-key single supersession event fails fast without
    // writing a `rebuilding: true` fence or overwriting the valid cursor=1 index.
    let err = advance_index_step_for_mode(&roost, mega_cursor, false, 100, true, &cancel)
        .await
        .expect_err("oversized single event must fail fast");
    assert!(matches!(
        err,
        RoostReadError::Port(ref e)
            if e.kind == PortErrorKind::CapabilityUnavailable
                && e.message == "cloud_roost_index_atomic_limit"
    ));
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&saved_meta));
    assert_eq!(
        read_valid_index_cursor(&roost, false)
            .await
            .expect("index cursor"),
        Some(1)
    );

    // A CAS race during reset must NOT burn `did_cursor_reset` and falsely fail
    // with `cloud_roost_index_reset_exhausted` when retrying against a peer fence.
    let fenced_bytes = encode_json_bytes(&McIndexMeta {
        version: MC_IDX_VERSION,
        encrypted: false,
        event_cursor: 1,
        rebuilding: true,
        generation: 77,
    })
    .expect("fenced bytes");
    {
        let mut st = state.lock();
        st.index_tables.insert(meta_key.clone(), fenced_bytes);
        st.on_before_cas = Some(Box::new(move |tables| {
            let peer_fence = encode_json_bytes(&McIndexMeta {
                version: MC_IDX_VERSION,
                encrypted: false,
                event_cursor: 1,
                rebuilding: true,
                generation: 88,
            })
            .expect("peer fence");
            tables.insert(
                (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec()),
                peer_fence,
            );
        }));
    }
    assert_eq!(
        read_valid_index_cursor(&roost, false)
            .await
            .expect("index cursor"),
        None
    );
    assert_eq!(
        advance_index_step_for_mode(&roost, target_after_base, false, 100, true, &cancel)
            .await
            .expect("reset retries after losing CAS race"),
        StepOutcome::Ready
    );
    assert_eq!(
        read_valid_index_cursor(&roost, false)
            .await
            .expect("index cursor"),
        Some(1)
    );
    srv.abort();
}

#[tokio::test]
async fn advance_index_step_recovers_safely_after_mid_chunk_fence_interruption() {
    const SUPERSEDE_COUNT: u32 = 600;
    let owner = "d".repeat(64);
    let t_sup = hex_tid(12);
    let t_keep = hex_tid(11);
    let t_del = hex_tid(10);
    let state = Arc::new(Mutex::new(MockRoostState::new()));
    let meta_key = (MC_IDX_META_TABLE.to_string(), MC_IDX_META_KEY.to_vec());
    let total_cursor = {
        let mut st = state.lock();
        let mut targets: Vec<String> = vec![t_del.clone()];
        targets.extend((100..99 + SUPERSEDE_COUNT).map(hex_tid));
        let parents: Vec<Value> = targets
            .iter()
            .map(|id| json!({ "id": id, "hash": "f".repeat(64) }))
            .collect();
        // Place the >500-key supersession at cursor 1 so chunk 0 lays the
        // `rebuilding: true` fence on CAS #1 and chunk 1 fails on CAS #2.
        st.push_turn(json!({
            "turn_id": t_sup,
            "owner": owner,
            "parents": parents,
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "sup-chunk-recover",
                    "segmentId": "supersession"
                },
                "content": {
                    "version": "1",
                    "supersedes": targets
                }
            }
        }));
        st.push_turn(user_turn(&t_keep, &owner, "u-keep", "handled", "m-keep"));
        st.push_turn(user_turn(&t_del, &owner, "u-del", "handled", "m-del"));
        st.fail_cas_on = Some(2);
        st.max_cursor()
    };
    let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
    let ws = WorkspaceId("ws-next-chunk-recover".to_string());
    let sid = SessionId("s-next-chunk-recover".to_string());
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
    let cancel = tokio_util::sync::CancellationToken::new();

    // 1. Mid-chunk failure leaves a durable `rebuilding: true` fence.
    assert!(
        ensure_client_roost_index_caught_up(&roost, false)
            .await
            .is_err()
    );
    let fence_bytes = state
        .lock()
        .index_tables
        .get(&meta_key)
        .cloned()
        .expect("fence meta");
    let fence_meta: McIndexMeta =
        decode_index_json(&fence_bytes, MC_IDX_META_TABLE).expect("fence json");
    assert!(fence_meta.rebuilding);
    assert_eq!(state.lock().cas_writes, 1);
    assert_eq!(
        read_valid_index_cursor(&roost, false)
            .await
            .expect("index cursor"),
        None
    );

    // 2. Tail read and `allow_reset = false` step must not wipe or alter the fence.
    assert!(
        !advance_next_index_for_mode(&roost, total_cursor, false)
            .await
            .expect("tail skips fenced index")
    );
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&fence_bytes));
    let err = advance_index_step_for_mode(
        &roost,
        total_cursor,
        false,
        NEXT_CATCH_UP_MAX_EVENTS,
        false,
        &cancel,
    )
    .await
    .expect_err("step without reset permission refuses fenced index");
    assert!(matches!(
        err,
        RoostReadError::Port(ref e)
            if e.kind == PortErrorKind::Conflict && e.message == "cloud_roost_index_reset_exhausted"
    ));
    assert_eq!(state.lock().index_tables.get(&meta_key), Some(&fence_bytes));

    // 3. `allow_reset = true` clears the fence once, then fails fast on the
    // oversized event without leaving a broken `rebuilding: true` fence behind.
    let err = advance_index_step_for_mode(
        &roost,
        total_cursor,
        false,
        NEXT_CATCH_UP_MAX_EVENTS,
        true,
        &cancel,
    )
    .await
    .expect_err("oversized event still fails fast after fence reset");
    assert!(matches!(
        err,
        RoostReadError::Port(ref e)
            if e.kind == PortErrorKind::CapabilityUnavailable
                && e.message == "cloud_roost_index_atomic_limit"
    ));
    let reset_meta: McIndexMeta = decode_index_json(
        state
            .lock()
            .index_tables
            .get(&meta_key)
            .expect("reset meta"),
        MC_IDX_META_TABLE,
    )
    .expect("reset json");
    assert_eq!((reset_meta.event_cursor, reset_meta.rebuilding), (0, false));

    // 4. Explicit full catch-up recovers cleanly and preserves out-of-order supersession.
    let final_meta = ensure_client_roost_index_caught_up(&roost, false)
        .await
        .expect("full recovery succeeds");
    assert_eq!(
        (final_meta.event_cursor, final_meta.rebuilding),
        (total_cursor, false)
    );
    assert_eq!(visible_user_turns(&ns, &ws, &sid).await, vec!["u-keep"]);
    srv.abort();
}
