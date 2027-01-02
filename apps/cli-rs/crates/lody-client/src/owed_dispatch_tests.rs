use super::*;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{E2eeStateEvent, SendTurnResult};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockEntry, FlockKey, FlockOp, FlockReadPage, FlockStateEntry,
    RemoteHealthState, RemoteStatus, RepoError, RoostQuery, RoostUpdateRef, RpcResult,
    ServerMessage, TxId, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

use crate::ClientStartConfig;
use crate::e2ee::{
    ClientE2eeEngine, DesktopEncryptedMachineSharing, DesktopPersonalRead, E2eeStateV2,
};
use crate::e2ee_runtime::{ROOST_WRITER_OWNER, SIGN_MEMBER_TURN};
use crate::host_bridge::{
    ClientHostBridge, EncryptedTurnAction, EncryptedTurnTarget, RemoteFeatureRpcReply,
    RemoteMachineRpcPort,
};
use crate::port::LodyClientPort;
use crate::rooms::{DEFAULT_REMOTE_ID, session_doc, session_roost_id, wire_value_from_json};
use crate::roost_index_client::{
    BurnedPrimaryRecord, UnconfirmedUploadRecord, load_unconfirmed_uploads, mark_burned_primary,
    upsert_unconfirmed_upload,
};
use crate::rpc::post_seal::{
    INJECTED_POST_SEAL_FAULT, PostSealFaultStep, finish_direct_roost_turn,
    finish_roost_create_session, finish_roost_queued_send, prepare_direct_roost_turn,
    prepare_replay_roost_direct_turn, prepare_roost_create_turn, prepare_roost_queued_send,
};
use crate::rpc::roost_write::{EncryptedSubmission, RoostSendTurnContext};
use crate::runtime::LodyClientRuntime;

pub(crate) struct TestTempDir(PathBuf);

impl TestTempDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let unique = crate::util::random_uuid_v4().expect("uuid");
        let dir = std::env::temp_dir().join(format!("lody-{prefix}-{unique}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        drop(fs::remove_dir_all(&self.0));
    }
}

pub(crate) struct MockRepoState {
    pub tables: BTreeMap<(String, Vec<u8>), Vec<u8>>,
    pub turns: HashMap<String, Value>,
    pub meta_rows: BTreeMap<Vec<String>, Value>,
    pub docs: HashMap<String, Value>,
    pub tx: u64,
    pub next_tid_seq: u8,
    pub meta_batch_writes: usize,
    pub fail_sync_times: usize,
    pub sync_calls: usize,
    pub sync_403: bool,
    pub dropped_namespaces: Vec<String>,
}

impl MockRepoState {
    pub(crate) fn new() -> Self {
        Self {
            tables: BTreeMap::new(),
            turns: HashMap::new(),
            meta_rows: BTreeMap::new(),
            docs: HashMap::new(),
            tx: 1,
            next_tid_seq: 1,
            meta_batch_writes: 0,
            fail_sync_times: 0,
            sync_calls: 0,
            sync_403: false,
            dropped_namespaces: Vec::new(),
        }
    }

    pub(crate) fn put_meta(&mut self, parts: &[&str], value: Value) {
        self.meta_rows
            .insert(parts.iter().map(|s| (*s).to_string()).collect(), value);
    }

    pub(crate) fn meta_field(&self, doc_id: &str, field: &str) -> Option<&Value> {
        self.meta_rows.get(&vec![
            "m".to_string(),
            doc_id.to_string(),
            field.to_string(),
        ])
    }
}

pub(crate) fn spawn_mock_repo(
    state: Arc<Mutex<MockRepoState>>,
    ws_name: &str,
) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    let (client_io, server_io) = duplex(512 * 1024);
    let ws_owned = ws_name.to_string();
    let server = lody_task_scope::spawn_tracked_named("test.mock_repo", async move {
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
            let req_id = env.req_id;
            let reply = {
                let mut st = state.lock();
                let tx = st.tx;
                let snap = |val: Value, t: u64| ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(t),
                        room_tx_id: TxId(t),
                        value: wire_value_from_json(&val).expect("wire snap"),
                    },
                };
                match env.request {
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::IndexRead { keys } => {
                            let vals: Vec<Value> = keys
                                .iter()
                                .map(|k| {
                                    let kb = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                    match st.tables.get(&(k.table.clone(), kb)) {
                                        Some(v) => json!(STANDARD.encode(v)),
                                        None => Value::Null,
                                    }
                                })
                                .collect();
                            snap(json!({ "data": { "values_b64": vals } }), tx)
                        }
                        RoostQuery::IndexScan {
                            table,
                            start_b64,
                            end_b64,
                            reverse,
                            limit,
                        } => {
                            let start = start_b64
                                .as_deref()
                                .map(|s| STANDARD.decode(s).unwrap_or_default());
                            let end = end_b64
                                .as_deref()
                                .map(|s| STANDARD.decode(s).unwrap_or_default());
                            let mut rows: Vec<(Vec<u8>, Vec<u8>)> = st
                                .tables
                                .iter()
                                .filter(|((t, k), _)| {
                                    t == &table
                                        && start.as_ref().is_none_or(|s| k >= s)
                                        && end.as_ref().is_none_or(|e| k < e)
                                })
                                .map(|((_, k), v)| (k.clone(), v.clone()))
                                .collect();
                            rows.sort_by(|a, b| a.0.cmp(&b.0));
                            if reverse {
                                rows.reverse();
                            }
                            rows.truncate(limit);
                            let json_rows: Vec<Value> = rows
                                .into_iter()
                                .map(|(k, v)| {
                                    json!({
                                        "key_b64": STANDARD.encode(k),
                                        "value_b64": STANDARD.encode(v),
                                    })
                                })
                                .collect();
                            snap(json!({ "data": { "rows": json_rows } }), tx)
                        }
                        RoostQuery::Turns { turn_ids } => {
                            let items: Vec<Value> = turn_ids
                                .iter()
                                .map(|tid| {
                                    let lower = tid.to_ascii_lowercase();
                                    match st.turns.get(&lower) {
                                        Some(t) => json!({ "status": "found", "turn": t }),
                                        None => json!({ "status": "missing", "turn_id": lower }),
                                    }
                                })
                                .collect();
                            snap(json!({ "data": { "turns": items } }), tx)
                        }
                        RoostQuery::Header { turn_id } => {
                            let lower = turn_id.to_ascii_lowercase();
                            match st.turns.get(&lower) {
                                Some(t) => {
                                    snap(json!({ "data": { "status": "found", "header": t } }), tx)
                                }
                                None => snap(json!({ "data": { "status": "missing" } }), tx),
                            }
                        }
                        RoostQuery::Headers { .. } => {
                            snap(json!({ "data": { "headers": [] } }), tx)
                        }
                        RoostQuery::Events { .. } => snap(
                            json!({ "data": { "events": [], "next_cursor": "0", "has_more": false } }),
                            tx,
                        ),
                        _ => snap(json!({ "data": { "cursor": "0" } }), tx),
                    },
                    ClientRequest::RoostCompareAndWriteIndex {
                        expected, changes, ..
                    } => {
                        let ok = expected.iter().all(|c| {
                            let k = STANDARD.decode(&c.key_b64).unwrap_or_default();
                            let exp = c
                                .value_b64
                                .as_deref()
                                .map(|v| STANDARD.decode(v).unwrap_or_default());
                            st.tables.get(&(c.table.clone(), k)) == exp.as_ref()
                        });
                        if ok {
                            for w in changes {
                                let k = STANDARD.decode(&w.key_b64).unwrap_or_default();
                                match w.value_b64 {
                                    Some(v) => {
                                        st.tables.insert(
                                            (w.table, k),
                                            STANDARD.decode(v).unwrap_or_default(),
                                        );
                                    }
                                    None => {
                                        st.tables.remove(&(w.table, k));
                                    }
                                }
                            }
                            st.tx += 1;
                        }
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RoostIndexCas {
                                tx_id: TxId(st.tx),
                                committed: ok,
                            },
                        }
                    }
                    ClientRequest::RoostWriteBatch {
                        owner_b64,
                        index_puts,
                        ..
                    } => {
                        st.tx += 1;
                        let seq = st.next_tid_seq;
                        st.next_tid_seq = st.next_tid_seq.wrapping_add(1).max(1);
                        let tid = hex_tid(seq);
                        let owner_hex =
                            hex::encode(STANDARD.decode(&owner_b64).unwrap_or_default());
                        st.turns.insert(
                            tid.clone(),
                            json!({
                                "turn_id": tid,
                                "owner": owner_hex,
                                "parents": [],
                                "next_seq": 1,
                                "sealed": true,
                                "body_verified": true,
                                "hash_verified": true,
                                "sealed_hash": "ab".repeat(32),
                                "content_json": "{}",
                            }),
                        );
                        for put in index_puts {
                            let k = STANDARD.decode(&put.key_b64).unwrap_or_default();
                            let v = if put.once_key_b64.is_some() && put.value_b64.is_empty() {
                                hex::decode(&tid).unwrap_or_default()
                            } else {
                                STANDARD.decode(&put.value_b64).unwrap_or_default()
                            };
                            st.tables.insert((put.table, k), v);
                        }
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RoostBatch {
                                tx_id: TxId(st.tx),
                                updates: vec![
                                    RoostUpdateRef {
                                        turn_id_hex: tid.clone(),
                                        seq: 0,
                                    },
                                    RoostUpdateRef {
                                        turn_id_hex: tid,
                                        seq: 1,
                                    },
                                ],
                                before: "0".to_string(),
                                through: "1".to_string(),
                                metadata_attached: false,
                                derived_indexes_applied: false,
                                replayed: Vec::new(),
                                once_results: Vec::new(),
                            },
                        }
                    }
                    ClientRequest::FlockScan { .. } => {
                        let entries: Vec<FlockEntry> = st
                            .meta_rows
                            .iter()
                            .map(|(k, v)| FlockEntry {
                                key: serde_json::from_value::<FlockKey>(json!(k)).unwrap(),
                                value: wire_value_from_json(v).unwrap(),
                            })
                            .collect();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockEntries {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                entries,
                            },
                        }
                    }
                    ClientRequest::FlockScanPage { .. } => {
                        let entries: Vec<FlockStateEntry> = st
                            .meta_rows
                            .iter()
                            .map(|(k, v)| FlockStateEntry {
                                key: serde_json::from_value::<FlockKey>(json!(k)).unwrap(),
                                value: wire_value_from_json(v).unwrap(),
                                deleted: false,
                            })
                            .collect();
                        let examined_rows = entries.len();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                page: FlockReadPage {
                                    entries,
                                    cursor: None,
                                    eof: true,
                                    examined_rows,
                                    examined_bytes: 0,
                                },
                            },
                        }
                    }
                    ClientRequest::FlockBatch { ops, .. } => {
                        st.tx += 1;
                        st.meta_batch_writes += 1;
                        for op in ops {
                            match op {
                                FlockOp::Put { key, value } => {
                                    if let Ok(parts) = serde_json::from_value::<Vec<String>>(
                                        serde_json::to_value(key).unwrap_or(Value::Null),
                                    ) && let Ok(v) = serde_json::to_value(value)
                                    {
                                        st.meta_rows.insert(parts, v);
                                    }
                                }
                                FlockOp::Delete { key } => {
                                    if let Ok(parts) = serde_json::from_value::<Vec<String>>(
                                        serde_json::to_value(key).unwrap_or(Value::Null),
                                    ) {
                                        st.meta_rows.remove(&parts);
                                    }
                                }
                            }
                        }
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(st.tx),
                                room_tx_id: TxId(st.tx),
                                receiving_held: false,
                            },
                        }
                    }
                    ClientRequest::DocRead { room, .. } => {
                        let val = st.docs.get(&room.id).cloned().unwrap_or_else(|| json!({}));
                        snap(val, tx)
                    }
                    ClientRequest::DocApplyPatch { room, .. } => {
                        st.tx += 1;
                        st.docs.entry(room.id).or_insert_with(|| json!({}));
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(st.tx),
                                room_tx_id: TxId(st.tx),
                                receiving_held: false,
                            },
                        }
                    }
                    ClientRequest::SyncRooms { .. } => {
                        st.sync_calls += 1;
                        if st.sync_403 {
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::Protocol("HTTP 403 forbidden".to_string()),
                            }
                        } else if st.fail_sync_times > 0 {
                            st.fail_sync_times -= 1;
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::Protocol("HTTP 503 offline".to_string()),
                            }
                        } else {
                            st.tx += 1;
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(st.tx),
                                    pushed_frames: 1,
                                    pulled_frames: 0,
                                    blocked_rooms: 0,
                                    receiving_held: false,
                                },
                            }
                        }
                    }
                    ClientRequest::SubscribeRemoteStatus { .. } => {
                        st.tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RemoteStatusSubscribed {
                                sub_id: st.tx,
                                statuses: vec![RemoteStatus {
                                    namespace: ws_owned.clone(),
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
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
                    ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::RemoteStatusSnapshot {
                            statuses: vec![RemoteStatus {
                                namespace: ws_owned.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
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
                    },
                    ClientRequest::DropNamespace { namespace } => {
                        st.dropped_namespaces.push(namespace);
                        st.tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(st.tx),
                                room_tx_id: TxId(st.tx),
                                receiving_held: false,
                            },
                        }
                    }
                    _ => {
                        st.tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(st.tx),
                                room_tx_id: TxId(st.tx),
                                receiving_held: false,
                            },
                        }
                    }
                }
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });
    let client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (client, server)
}

fn hex_tid(n: u8) -> String {
    format!("{n:02x}").repeat(16)
}

#[tokio::test]
async fn owed_session_index_writes_minimal_hashed_files_and_isolates_corrupt_entries() {
    let tmp = TestTempDir::new("owed-idx");
    let index = Arc::new(OwedSessionIndex::new());
    index.set_scoped_data_dir(Some(tmp.path()));

    let ws1 = WorkspaceId("ws-alpha".to_string());
    let sid1 = SessionId("11111111-1111-4111-8111-111111111111".to_string());
    let ws2 = WorkspaceId("ws-beta".to_string());
    let sid2 = SessionId("22222222-2222-4222-8222-222222222222".to_string());

    let g1 = index
        .begin_session_write(&ws1, &sid1)
        .await
        .expect("write 1");
    drop(g1);
    let g2 = index
        .begin_session_write(&ws2, &sid2)
        .await
        .expect("write 2");
    drop(g2);

    let dir = tmp.path().join(OWED_DISPATCH_DIR_NAME);
    let f1 = dir.join(owed_session_filename(&ws1, &sid1));
    assert!(f1.exists(), "hashed per-session file must exist");
    let parsed: Value = serde_json::from_slice(&fs::read(&f1).expect("read f1")).expect("json f1");
    let obj = parsed.as_object().expect("json object");
    assert_eq!(
        obj.len(),
        3,
        "file must contain ONLY version, workspace_id, session_id"
    );
    assert_eq!(obj.get("version"), Some(&json!(1)));
    assert_eq!(obj.get("workspace_id"), Some(&json!(ws1.0)));
    assert_eq!(obj.get("session_id"), Some(&json!(sid1.0)));

    let bad_json =
        dir.join("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json");
    fs::write(&bad_json, b"{not json").expect("write bad_json");
    let bad_ver = dir.join("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json");
    fs::write(
        &bad_ver,
        br#"{"version":99,"workspace_id":"ws-x","session_id":"s-x"}"#,
    )
    .expect("write bad_ver");
    let bad_hash =
        dir.join("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json");
    fs::write(
        &bad_hash,
        br#"{"version":1,"workspace_id":"ws-x","session_id":"s-x"}"#,
    )
    .expect("write bad_hash");

    // A directory in the file's place makes the read fail without the content being corrupt.
    let unreadable =
        dir.join("dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.json");
    fs::create_dir(&unreadable).expect("create unreadable entry");

    let listed = index.list_all(1_770_000_000_000);
    assert_eq!(
        listed,
        vec![(ws1.clone(), sid1.clone()), (ws2.clone(), sid2.clone())]
    );

    assert!(!bad_json.exists());
    assert!(!bad_ver.exists());
    assert!(!bad_hash.exists());
    assert!(unreadable.exists(), "a failed read must keep the entry");
    let corrupt_count = fs::read_dir(&dir)
        .expect("read_dir")
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".corrupt."))
        .count();
    assert_eq!(
        corrupt_count, 3,
        "all 3 corrupt entries must be renamed aside"
    );
}

#[tokio::test]
async fn owed_session_index_lock_blocks_deletion_during_in_flight_write_or_remaining_records() {
    let tmp = TestTempDir::new("owed-lock");
    let state = Arc::new(Mutex::new(MockRepoState::new()));
    let (client, srv) = spawn_mock_repo(Arc::clone(&state), "ws-lock");
    let ws = WorkspaceId("ws-lock".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111199".to_string());
    let roost = client
        .namespace(&ws.0, NamespaceConfig::default())
        .roost(session_roost_id(&ws, &sid));

    let index = Arc::new(OwedSessionIndex::new());
    index.set_scoped_data_dir(Some(tmp.path()));

    let guard = index.begin_session_write(&ws, &sid).await.expect("begin");
    assert!(
        !index.maybe_remove_session(&ws, &sid, &roost).await,
        "must not remove index file while OwedWriteGuard is held"
    );
    assert_eq!(index.list_all(1).len(), 1);

    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-q1".to_string(),
            created_at_ms: 100,
        },
    )
    .await
    .expect("upsert qst");
    drop(guard);
    assert!(
        !index.maybe_remove_session(&ws, &sid, &roost).await,
        "must not remove index file while qst: remains"
    );

    remove_pending_queue_stamp(&roost, "u-q1")
        .await
        .expect("remove qst");
    assert!(
        index.maybe_remove_session(&ws, &sid, &roost).await,
        "must remove index file once all owed records cleared"
    );
    assert!(index.list_all(2).is_empty());

    srv.abort();
}

#[tokio::test]
async fn next_hidden_suppressed_shows_own_non_403_user_turns_and_hides_403_burned_foreign_and_non_user()
 {
    let state = Arc::new(Mutex::new(MockRepoState::new()));
    let local_owner = "aa".repeat(32);
    let foreign_owner = "bb".repeat(32);

    let tid_own_user = hex_tid(1);
    let tid_own_init = hex_tid(2);
    let tid_403 = hex_tid(3);
    let tid_burned = hex_tid(4);
    let tid_foreign = hex_tid(5);
    let tid_state = hex_tid(6);
    let tid_no_supp_yet = hex_tid(7);

    {
        let mut st = state.lock();
        for (tid, owner) in [
            (&tid_own_user, &local_owner),
            (&tid_own_init, &local_owner),
            (&tid_403, &local_owner),
            (&tid_burned, &local_owner),
            (&tid_foreign, &foreign_owner),
            (&tid_state, &local_owner),
            (&tid_no_supp_yet, &local_owner),
        ] {
            st.turns.insert(
                tid.clone(),
                json!({
                    "turn_id": tid,
                    "owner": owner,
                    "parents": [],
                    "next_seq": 1,
                    "sealed": true,
                    "body_verified": true,
                    "hash_verified": true,
                    "sealed_hash": "11".repeat(32),
                    "content_json": "{}",
                }),
            );
        }
    }

    let (client, srv) = spawn_mock_repo(Arc::clone(&state), "ws-vis");
    let ws = WorkspaceId("ws-vis".to_string());
    let sid = SessionId("s-vis".to_string());
    let roost = client
        .namespace(&ws.0, NamespaceConfig::default())
        .roost(session_roost_id(&ws, &sid));

    for (tid, kind, is_403) in [
        (&tid_own_user, Some("user_turn"), false),
        (&tid_own_init, Some("initial_turn"), false),
        (&tid_403, Some("user_turn"), true),
        (&tid_burned, Some("user_turn"), false),
        (&tid_foreign, Some("user_turn"), false),
        (&tid_state, Some("state"), false),
    ] {
        upsert_unconfirmed_upload(
            &roost,
            &UnconfirmedUploadRecord {
                physical_turn_id: tid.clone(),
                kind: kind.map(ToOwned::to_owned),
                business_id: Some(format!("biz-{tid}")),
                last_error_403: is_403,
                created_at_ms: 1000,
                ..Default::default()
            },
        )
        .await
        .expect("upsert supp");
    }
    mark_burned_primary(
        &roost,
        &BurnedPrimaryRecord {
            logical_turn_id: format!("biz-{tid_burned}"),
            physical_turn_id: tid_burned.clone(),
            sealed_hash: "22".repeat(32),
            burned_at_ms: 1000,
            supersession_sealed: false,
        },
    )
    .await
    .expect("mark burned initial");
    mark_burned_primary(
        &roost,
        &BurnedPrimaryRecord {
            logical_turn_id: format!("biz-{tid_burned}"),
            physical_turn_id: tid_burned.clone(),
            sealed_hash: "22".repeat(32),
            burned_at_ms: 1000,
            supersession_sealed: true,
        },
    )
    .await
    .expect("mark burned sealed");

    let all = vec![
        tid_own_user.clone(),
        tid_own_init.clone(),
        tid_403.clone(),
        tid_burned.clone(),
        tid_foreign.clone(),
        tid_state.clone(),
        tid_no_supp_yet.clone(),
    ];
    let hidden = next_hidden_suppressed(&roost, &all, &HashMap::new(), Some(&local_owner))
        .await
        .expect("next_hidden_suppressed");

    assert!(
        !hidden.contains(&tid_own_user),
        "own non-403 user_turn MUST be visible"
    );
    assert!(
        !hidden.contains(&tid_own_init),
        "own non-403 initial_turn MUST be visible"
    );
    assert!(
        hidden.contains(&tid_403),
        "403-rejected turn MUST stay hidden"
    );
    assert!(
        hidden.contains(&tid_burned),
        "burned primary MUST stay hidden"
    );
    assert!(
        hidden.contains(&tid_foreign),
        "foreign-owner turn MUST stay hidden"
    );
    assert!(
        hidden.contains(&tid_state),
        "non-user state turn MUST stay hidden"
    );

    let hidden_no_owner = next_hidden_suppressed(&roost, &all, &HashMap::new(), None)
        .await
        .expect("no owner");
    assert_eq!(
        hidden_no_owner.len(),
        6,
        "all 6 turns with supp: fail closed without local owner"
    );

    let marked = mark_unconfirmed_uploads_rejected_403(
        &roost,
        &HashSet::from([tid_own_user.clone(), tid_no_supp_yet.clone()]),
        &HashSet::new(),
    )
    .await
    .expect("mark 403");
    assert_eq!(marked, 2);
    let hidden_after_403 =
        next_hidden_suppressed(&roost, &all, &HashMap::new(), Some(&local_owner))
            .await
            .expect("after 403");
    assert!(hidden_after_403.contains(&tid_own_user));
    assert!(hidden_after_403.contains(&tid_no_supp_yet));
    assert!(
        load_unconfirmed_uploads(&roost)
            .await
            .unwrap()
            .iter()
            .any(|r| r.physical_turn_id == tid_no_supp_yet && r.last_error_403)
    );

    srv.abort();
}

pub(crate) struct FaultTestBackend {
    pub profile: ServerProfile,
    pub role: Mutex<Option<String>>,
    pub user_id: Mutex<Option<String>>,
}

impl FaultTestBackend {
    pub(crate) fn new(id: &str) -> Self {
        let profile = ServerProfile {
            server_id: ServerId(id.to_string()),
            server_origin: format!("https://{id}.local"),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: id.to_string(),
                control_api_url: format!("https://{id}.local/api"),
                auth_issuer_url: format!("https://{id}.local"),
                site_origin: Some(format!("https://{id}.local")),
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::default(),
            },
            network: BackendNetworkPolicy::default(),
        };
        Self {
            profile,
            role: Mutex::new(Some("owner".to_string())),
            user_id: Mutex::new(Some("user-fault".to_string())),
        }
    }
}

#[async_trait]
impl AuthAndAccessPort for FaultTestBackend {
    async fn verify_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.user_id.lock().clone().map(UserId))
    }
    async fn fetch_ordinary_workspace_role(
        &self,
        _: &WorkspaceId,
        _: &UserId,
    ) -> PortResult<Option<String>> {
        Ok(self.role.lock().clone())
    }
}

#[async_trait]
impl StreamsTokenPort for FaultTestBackend {
    async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for FaultTestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

pub(crate) struct FaultTestHost {
    pub rpc_calls: AtomicUsize,
}

#[async_trait]
impl RemoteMachineRpcPort for FaultTestHost {
    async fn send_feature_rpc(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &str,
        _: &str,
        _: Value,
        _: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.rpc_calls.fetch_add(1, Ordering::SeqCst);
        Ok(RemoteFeatureRpcReply {
            result: json!({ "ok": true, "accepted": true }),
            responder_device_id: "m-1".to_string(),
        })
    }

    async fn send_encrypted_turn(
        &self,
        _: &EncryptedTurnTarget<'_>,
        _: EncryptedTurnAction<'_>,
    ) -> PortResult<Option<RemoteFeatureRpcReply>> {
        self.rpc_calls.fetch_add(1, Ordering::SeqCst);
        Ok(Some(RemoteFeatureRpcReply {
            result: json!({ "ok": true, "accepted": true }),
            responder_device_id: "m-1".to_string(),
        }))
    }
}

#[async_trait]
impl ClientHostBridge for FaultTestHost {
    async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self)
    }
}

type PreLogoutHookFn = Arc<dyn Fn() + Send + Sync>;
type RuntimeEventSinkFn = Arc<dyn Fn(E2eeStateEvent) + Send + Sync>;

pub(crate) struct FaultTestE2ee {
    pub mode: WorkspaceSecurityMode,
    pub owner_b64: String,
    pub permit: Option<DesktopPersonalRead>,
    pub owns_reader: AtomicBool,
    pub pre_logout_hook: Mutex<Option<PreLogoutHookFn>>,
    pub runtime_event_sink: Mutex<Option<RuntimeEventSinkFn>>,
}

impl FaultTestE2ee {
    pub(crate) fn new(mode: WorkspaceSecurityMode, owner_b64: String) -> Self {
        Self {
            mode,
            owner_b64,
            permit: None,
            owns_reader: AtomicBool::new(true),
            pre_logout_hook: Mutex::new(None),
            runtime_event_sink: Mutex::new(None),
        }
    }

    pub(crate) fn fire_pre_logout(&self) {
        if let Some(hook) = self.pre_logout_hook.lock().clone() {
            hook();
        }
    }

    pub(crate) fn fire_runtime_event(&self, ev: E2eeStateEvent) {
        if let Some(sink) = self.runtime_event_sink.lock().clone() {
            sink(ev);
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for FaultTestE2ee {
    fn attach_pre_logout_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *self.pre_logout_hook.lock() = Some(hook);
    }
    fn attach_runtime_event_sink(&self, sink: Arc<dyn Fn(E2eeStateEvent) + Send + Sync>) {
        *self.runtime_event_sink.lock() = Some(sink);
    }
    async fn content_grant(
        &self,
        ws: &WorkspaceId,
        _genesis: &str,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: format!("enc-tok-{}", ws.0),
            sync_url: "https://enc.local/streams".to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: u64::MAX / 2,
        })
    }
    fn workspace_security_mode(&self, _: &WorkspaceId) -> WorkspaceSecurityMode {
        self.mode.clone()
    }
    fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        Some(self.mode.clone())
    }
    fn verify_and_pin_mode(&self, _: &WorkspaceId, _: &WorkspaceSecurityMode) -> PortResult<()> {
        Ok(())
    }
    async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        match &self.mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => Ok(Some(E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: genesis_hash.clone(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            })),
            _ => Ok(Some(E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            })),
        }
    }
    fn owns_desktop_reader(&self, _: &WorkspaceId, _: &str, _: &str, _: (u64, u64)) -> bool {
        self.owns_reader.load(Ordering::SeqCst)
    }
    async fn desktop_personal_read(
        &self,
        _: &WorkspaceId,
        _: &str,
        _: &str,
        _: bool,
    ) -> PortResult<DesktopPersonalRead> {
        self.permit
            .as_ref()
            .map(|p| DesktopPersonalRead {
                generation: p.generation,
                genesis: p.genesis.clone(),
                device: p.device.clone(),
                membership: p.membership.clone(),
                ledger_head: p.ledger_head.clone(),
                machines: p.machines.clone(),
            })
            .ok_or_else(|| PortError::capability_unavailable("no_permit"))
    }
    async fn desktop_read_machine_sharing_cached(
        &self,
        _: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<DesktopEncryptedMachineSharing> {
        Ok(DesktopEncryptedMachineSharing {
            machine_id: machine_id.to_string(),
            owner_membership_id: "mem-1".to_string(),
            shared_with_team: true,
            projects: Vec::new(),
            sessions: Vec::new(),
            denied_reason: None,
            removed: false,
            unavailable: false,
        })
    }
    async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
        Ok(b.to_vec())
    }
    async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
        Ok(b.to_vec())
    }
    async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
        match method {
            ROOST_WRITER_OWNER => Ok(json!({ "ownerB64": self.owner_b64 })),
            SIGN_MEMBER_TURN => Ok(json!({ "intent": "sig-test" })),
            _ => Err(PortError::capability_unavailable(method)),
        }
    }
}

#[tokio::test]
async fn fault_injection_pre_seal_returns_err_and_every_post_seal_step_never_returns_err_or_not_sent()
 {
    let tmp = TestTempDir::new("faults");
    let ws = WorkspaceId("ws-faults".to_string());
    let sid = SessionId("33333333-3333-4333-8333-333333333301".to_string());
    let state = Arc::new(Mutex::new(MockRepoState::new()));
    let sdoc = format!("session-{}", sid.0);
    {
        let mut st = state.lock();
        st.put_meta(&["e", &sdoc], json!(true));
        st.put_meta(&["m", &sdoc, "id"], json!(sid.0));
        st.put_meta(&["m", &sdoc, "historyBackend"], json!("roost"));
        st.put_meta(&["m", &sdoc, "machineId"], json!("m-1"));
    }
    let (repo_client, srv) = spawn_mock_repo(Arc::clone(&state), &ws.0);
    let backend = Arc::new(FaultTestBackend::new("fault-test"));
    let profile = backend.profile.clone();
    let host = Arc::new(FaultTestHost {
        rpc_calls: AtomicUsize::new(0),
    });
    let e2ee = Arc::new(FaultTestE2ee::new(
        WorkspaceSecurityMode::Plaintext,
        STANDARD.encode([0x55u8; 32]),
    ));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_770_000_000_000));
    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&repo_client),
        backend,
        host,
        e2ee,
        clock,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    let _ = runtime.attach_workspace(&ws, None).await.expect("attach");
    let (_, ns, cat) = runtime.ensure_s1_workspace(&ws).await.expect("s1");
    let (_, _, sess) = runtime.ensure_s2_workspace(&ws).await.expect("s2");
    let doc = session_doc(&ns, &sid);
    let mut meta_fields = BTreeMap::new();
    meta_fields.insert("id".to_string(), json!(sid.0));
    meta_fields.insert("historyBackend".to_string(), json!("roost"));
    meta_fields.insert("machineId".to_string(), json!("m-1"));
    let cfg = json!({ "prompt": "fault test" });

    // 1. Direct send: pre-seal fault -> Err; every post-seal step -> never Err, never NotSent.
    let pre_err = INJECTED_POST_SEAL_FAULT
        .scope(
            std::cell::Cell::new(Some(PostSealFaultStep::DirectPreSeal)),
            async {
                prepare_direct_roost_turn(
                    RoostSendTurnContext {
                        runtime: &runtime,
                        ws: &ws,
                        ns: &ns,
                        sid: &sid,
                        doc: &doc,
                        catalog_coord: &cat,
                        session_coord: &sess,
                        meta_fields: &meta_fields,
                        target_machine_id: "m-1",
                        turn_id: "u-direct-pre".to_string(),
                        user_id: "user-fault",
                        now_ms: 1_770_000_000_001,
                        iso: "2026-01-01T00:00:00Z",
                        composed_text: "pre",
                        input_config: &cfg,
                        e2ee_intent: None,
                        background_task_id: None,
                    },
                    None,
                    None,
                )
                .await
            },
        )
        .await;
    assert!(pre_err.is_err(), "pre-seal direct fault MUST return Err");

    for (i, step) in [
        PostSealFaultStep::DirectUploadTrackerBegin,
        PostSealFaultStep::DirectControlReceipt,
        PostSealFaultStep::DirectRoomUploadTimeout,
        PostSealFaultStep::DirectUploadTrackerFinish,
        PostSealFaultStep::DirectPublishMetaCas,
        PostSealFaultStep::DirectMetaUploadTimeout,
        PostSealFaultStep::DirectCatalogFlush,
    ]
    .into_iter()
    .enumerate()
    {
        let tid = format!("u-direct-post-{i}");
        let res = INJECTED_POST_SEAL_FAULT
            .scope(std::cell::Cell::new(Some(step)), async {
                let sealed = prepare_direct_roost_turn(
                    RoostSendTurnContext {
                        runtime: &runtime,
                        ws: &ws,
                        ns: &ns,
                        sid: &sid,
                        doc: &doc,
                        catalog_coord: &cat,
                        session_coord: &sess,
                        meta_fields: &meta_fields,
                        target_machine_id: "m-1",
                        turn_id: tid.clone(),
                        user_id: "user-fault",
                        now_ms: 1_770_000_000_010 + i as u64,
                        iso: "2026-01-01T00:00:00Z",
                        composed_text: "post",
                        input_config: &cfg,
                        e2ee_intent: None,
                        background_task_id: None,
                    },
                    None,
                    None,
                )
                .await
                .expect("prepare succeeds before post-seal fault");
                finish_direct_roost_turn(sealed).await
            })
            .await;
        assert!(
            !matches!(res, SendTurnResult::NotSent { .. }),
            "post-seal direct step {step:?} MUST NEVER return NotSent, got {res:?}"
        );
        if step == PostSealFaultStep::DirectCatalogFlush {
            assert!(
                matches!(res, SendTurnResult::Accepted { .. }),
                "catalog flush failure after confirm must still return Accepted, got {res:?}"
            );
        }
    }

    // Direct replay shares `finish_direct_roost_turn`: replay guard fault -> Unknown (never NotSent).
    let replay_res = INJECTED_POST_SEAL_FAULT
        .scope(
            std::cell::Cell::new(Some(PostSealFaultStep::DirectReplayGuard)),
            async {
                let sealed = prepare_replay_roost_direct_turn(RoostSendTurnContext {
                    runtime: &runtime,
                    ws: &ws,
                    ns: &ns,
                    sid: &sid,
                    doc: &doc,
                    catalog_coord: &cat,
                    session_coord: &sess,
                    meta_fields: &meta_fields,
                    target_machine_id: "m-1",
                    turn_id: "u-direct-post-0".to_string(),
                    user_id: "user-fault",
                    now_ms: 1_770_000_000_100,
                    iso: "2026-01-01T00:00:00Z",
                    composed_text: "post",
                    input_config: &cfg,
                    e2ee_intent: None,
                    background_task_id: None,
                })
                .await
                .expect("prepare replay");
                finish_direct_roost_turn(sealed).await
            },
        )
        .await;
    assert!(
        matches!(replay_res, SendTurnResult::Unknown { .. }),
        "replay guard fault must return Unknown, got {replay_res:?}"
    );

    // 2. Queued send: pre-seal fault -> Err; every post-commit fault -> Unknown or Queued (never NotSent).
    let mq_item = json!({
        "userTurnId": "u-q-pre",
        "operationId": "queue:u-q-pre",
        "task": "queued",
        "timestamp": "2026-01-01T00:00:00Z",
        "userId": "user-fault",
        "acpSessionConfig": cfg,
    });
    let q_pre_err = INJECTED_POST_SEAL_FAULT
        .scope(
            std::cell::Cell::new(Some(PostSealFaultStep::QueuedPreSeal)),
            async {
                prepare_roost_queued_send(
                    &runtime,
                    &ws,
                    &ns,
                    &sid,
                    &doc,
                    &cat,
                    &sess,
                    "u-q-pre".to_string(),
                    "user-fault",
                    &mq_item,
                    1_770_000_000_200,
                )
                .await
            },
        )
        .await;
    assert!(
        q_pre_err.is_err(),
        "pre-commit queued fault MUST return Err"
    );

    for (i, step) in [
        PostSealFaultStep::QueuedDocUploadTimeout,
        PostSealFaultStep::QueuedPublishMetaCas,
        PostSealFaultStep::QueuedMetaUploadTimeout,
        PostSealFaultStep::QueuedCatalogFlush,
    ]
    .into_iter()
    .enumerate()
    {
        let qid = format!("u-q-post-{i}");
        let item = json!({
            "userTurnId": qid,
            "operationId": format!("queue:{qid}"),
            "task": "queued",
            "timestamp": "2026-01-01T00:00:00Z",
            "userId": "user-fault",
            "acpSessionConfig": cfg,
        });
        let res = INJECTED_POST_SEAL_FAULT
            .scope(std::cell::Cell::new(Some(step)), async {
                let sealed = prepare_roost_queued_send(
                    &runtime,
                    &ws,
                    &ns,
                    &sid,
                    &doc,
                    &cat,
                    &sess,
                    qid.clone(),
                    "user-fault",
                    &item,
                    1_770_000_000_210 + i as u64,
                )
                .await
                .expect("prepare queued succeeds");
                finish_roost_queued_send(sealed).await
            })
            .await;
        assert!(
            !matches!(res, SendTurnResult::NotSent { .. }),
            "post-commit queued step {step:?} MUST NEVER return NotSent, got {res:?}"
        );
        if step == PostSealFaultStep::QueuedCatalogFlush {
            assert!(
                matches!(res, SendTurnResult::Queued { .. }),
                "Requirement 5: catalog flush failure after confirmed queue write MUST return Queued, got {res:?}"
            );
        }
    }

    // 3. Create session: pre-seal fault -> Err; every post-seal fault -> Unknown or Accepted (never NotSent).
    let sid_create_pre = SessionId("33333333-3333-4333-8333-333333333390".to_string());
    let doc_pre = session_doc(&ns, &sid_create_pre);
    let c_pre_err = INJECTED_POST_SEAL_FAULT
        .scope(
            std::cell::Cell::new(Some(PostSealFaultStep::CreatePreSeal)),
            async {
                prepare_roost_create_turn(
                    &runtime,
                    &ws,
                    &ns,
                    &sid_create_pre,
                    &doc_pre,
                    &cat,
                    &sess,
                    false,
                    "m-1",
                    "u-c-pre",
                    "user-fault",
                    1_770_000_000_300,
                    "2026-01-01T00:00:00Z",
                    "create",
                    &cfg,
                    None,
                    meta_fields.clone(),
                )
                .await
            },
        )
        .await;
    assert!(c_pre_err.is_err(), "pre-seal create fault MUST return Err");

    for (i, step) in [
        PostSealFaultStep::CreateUploadTrackerBegin,
        PostSealFaultStep::CreateControlReceipt,
        PostSealFaultStep::CreateRoomUploadTimeout,
        PostSealFaultStep::CreateUploadTrackerFinish,
        PostSealFaultStep::CreatePublishMetaCas,
        PostSealFaultStep::CreateMetaUploadTimeout,
        PostSealFaultStep::CreateCatalogFlush,
    ]
    .into_iter()
    .enumerate()
    {
        let c_sid = SessionId(format!(
            "33333333-3333-4333-8333-3333333333{:02x}",
            0xa0 + i
        ));
        let c_doc = session_doc(&ns, &c_sid);
        let c_tid = format!("u-c-post-{i}");
        let mut c_fields = meta_fields.clone();
        c_fields.insert("id".to_string(), json!(c_sid.0));
        c_fields.insert("latestUserMsgId".to_string(), json!(c_tid));
        let res = INJECTED_POST_SEAL_FAULT
            .scope(std::cell::Cell::new(Some(step)), async {
                let sealed = prepare_roost_create_turn(
                    &runtime,
                    &ws,
                    &ns,
                    &c_sid,
                    &c_doc,
                    &cat,
                    &sess,
                    false,
                    "m-1",
                    &c_tid,
                    "user-fault",
                    1_770_000_000_310 + i as u64,
                    "2026-01-01T00:00:00Z",
                    "create",
                    &cfg,
                    None,
                    c_fields,
                )
                .await
                .expect("prepare create succeeds");
                finish_roost_create_session(sealed)
                    .await
                    .into_send_turn_result(c_tid.clone())
            })
            .await;
        assert!(
            !matches!(res, SendTurnResult::NotSent { .. }),
            "post-seal create step {step:?} MUST NEVER return NotSent, got {res:?}"
        );
        if step == PostSealFaultStep::CreateCatalogFlush {
            assert!(
                matches!(res, SendTurnResult::Accepted { .. }),
                "catalog flush failure after confirmed create MUST return Accepted, got {res:?}"
            );
        }
    }

    runtime.stop().await.expect("stop");
    srv.abort();
}

#[tokio::test]
async fn encrypted_post_seal_permission_change_blocks_notification_without_returning_not_sent() {
    let tmp = TestTempDir::new("enc-perm");
    let ws = WorkspaceId("ws-enc-post-seal".to_string());
    let sid = SessionId("44444444-4444-4444-8444-444444444401".to_string());
    let sdoc = format!("session-{}", sid.0);
    let state = Arc::new(Mutex::new(MockRepoState::new()));
    {
        let mut st = state.lock();
        st.put_meta(&["e", &sdoc], json!(true));
        st.put_meta(&["m", &sdoc, "id"], json!(sid.0));
        st.put_meta(&["m", &sdoc, "historyBackend"], json!("roost"));
        st.put_meta(&["m", &sdoc, "machineId"], json!("m-1"));
    }
    let (repo_client, srv) = spawn_mock_repo(Arc::clone(&state), &ws.0);

    let genesis = "aa".repeat(32);
    let permit = DesktopPersonalRead {
        generation: (1, 1),
        genesis: genesis.clone(),
        device: "dev-1".to_string(),
        membership: "mem-1".to_string(),
        ledger_head: "cc".repeat(32),
        machines: BTreeSet::from(["m-1".to_string()]),
    };
    let owner_bytes = [0x66u8; 32];
    let owner_b64 = STANDARD.encode(owner_bytes);
    let owner_hex = hex::encode(owner_bytes);
    let mut e2ee_inner = FaultTestE2ee::new(
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis,
        },
        owner_b64,
    );
    e2ee_inner.permit = Some(DesktopPersonalRead {
        generation: permit.generation,
        genesis: permit.genesis.clone(),
        device: permit.device.clone(),
        membership: permit.membership.clone(),
        ledger_head: permit.ledger_head.clone(),
        machines: permit.machines.clone(),
    });
    let e2ee = Arc::new(e2ee_inner);
    let mut backend_inner = FaultTestBackend::new("enc-fault");
    backend_inner.profile.discovery.streams_sync_url =
        Some("https://enc.local/streams".to_string());
    let backend = Arc::new(backend_inner);
    let profile = backend.profile.clone();
    let host = Arc::new(FaultTestHost {
        rpc_calls: AtomicUsize::new(0),
    });
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_770_000_000_000));
    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&repo_client),
        backend,
        Arc::clone(&host) as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    let _ = runtime.attach_workspace(&ws, None).await.expect("attach");
    let (_, ns, cat) = runtime.ensure_s1_workspace(&ws).await.expect("s1");
    let (_, _, sess) = runtime.ensure_s2_workspace(&ws).await.expect("s2");
    let doc = session_doc(&ns, &sid);
    let (_, fields) = crate::rpc::load_session_meta_fields_cas(&runtime, &ws, &sid)
        .await
        .expect("load fields");
    let cfg = json!({ "prompt": "secret enc" });

    // Case A: Encrypted permission changes immediately AFTER seal (`DirectAfterSealRequireCurrent`).
    let target = EncryptedTurnTarget {
        workspace: &ws,
        session: &sid,
        machine: "m-1",
        account: "user-fault",
        reader: "reader-1",
        permit: &permit,
    };
    let mut started_a = false;
    let observed_ok = || true;
    let res_a = INJECTED_POST_SEAL_FAULT
        .scope(
            std::cell::Cell::new(Some(PostSealFaultStep::DirectAfterSealRequireCurrent)),
            async {
                let sealed = prepare_direct_roost_turn(
                    RoostSendTurnContext {
                        runtime: &runtime,
                        ws: &ws,
                        ns: &ns,
                        sid: &sid,
                        doc: &doc,
                        catalog_coord: &cat,
                        session_coord: &sess,
                        meta_fields: &fields,
                        target_machine_id: "m-1",
                        turn_id: "u-enc-a".to_string(),
                        user_id: "user-fault",
                        now_ms: 1_770_000_000_500,
                        iso: "2026-01-01T00:00:00Z",
                        composed_text: "secret enc",
                        input_config: &cfg,
                        e2ee_intent: Some("sig-test"),
                        background_task_id: None,
                    },
                    Some(EncryptedSubmission {
                        target: &target,
                        writer: &owner_hex,
                        observed: &observed_ok,
                        started: &mut started_a,
                    }),
                    None,
                )
                .await
                .expect("prepare enc a");
                finish_direct_roost_turn(sealed).await
            },
        )
        .await;
    assert!(started_a, "started flag must flip before seal");
    assert!(
        matches!(res_a, SendTurnResult::Unknown { .. }),
        "encrypted post-seal require_current failure MUST return Unknown (never NotSent), got {res_a:?}"
    );
    assert_eq!(host.rpc_calls.load(Ordering::SeqCst), 0);
    assert_eq!(state.lock().meta_field(&sdoc, "latestUserMsgId"), None);

    // Case B: Encrypted reader ownership revoked right after seal & before post-upload verify.
    let mut started_b = false;
    let res_b = {
        let sealed = prepare_direct_roost_turn(
            RoostSendTurnContext {
                runtime: &runtime,
                ws: &ws,
                ns: &ns,
                sid: &sid,
                doc: &doc,
                catalog_coord: &cat,
                session_coord: &sess,
                meta_fields: &fields,
                target_machine_id: "m-1",
                turn_id: "u-enc-b".to_string(),
                user_id: "user-fault",
                now_ms: 1_770_000_000_510,
                iso: "2026-01-01T00:00:00Z",
                composed_text: "secret enc",
                input_config: &cfg,
                e2ee_intent: Some("sig-test"),
                background_task_id: None,
            },
            Some(EncryptedSubmission {
                target: &target,
                writer: &owner_hex,
                observed: &observed_ok,
                started: &mut started_b,
            }),
            None,
        )
        .await
        .expect("prepare enc b");
        e2ee.owns_reader.store(false, Ordering::SeqCst);
        finish_direct_roost_turn(sealed).await
    };
    assert!(
        matches!(res_b, SendTurnResult::Unknown { .. }),
        "encrypted post-seal reader revocation MUST return Unknown (never NotSent), got {res_b:?}"
    );
    assert_eq!(
        host.rpc_calls.load(Ordering::SeqCst),
        0,
        "encrypted post-seal revocation MUST NOT dispatch execution RPC"
    );
    assert_eq!(
        state.lock().meta_field(&sdoc, "latestUserMsgId"),
        None,
        "encrypted post-seal revocation MUST NOT publish :meta.latestUserMsgId"
    );

    runtime.stop().await.expect("stop");
    srv.abort();
}
