#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::desktop_workspace::test_support::{
    StubControlBackend, StubHostBridge, spawn_duplex_repo_server, test_server_profile,
};
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2, PlaintextStubE2eeEngine};
use crate::port::{ClientStartConfig, LodyClientPort};
use crate::rooms::wire_value_from_json;
use crate::roost_index_client::{MC_IDX_META_TABLE, MC_IDX_TURN_TABLE, McIndexMeta};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_core::ExecutionIntentV2;
use lody_ports::VirtualClock;
use loro_repo_client::RepoClient;
use loro_repo_client::loro_repo_types::{
    ClientRequest, RoostBatchWrite, RoostUpdateRef, RpcResult, ServerMessage, TxId,
};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use tokio::sync::{mpsc, watch};

struct TestEncryptedE2eeEngine {
    inner: PlaintextStubE2eeEngine,
    mode: WorkspaceSecurityMode,
}

#[async_trait::async_trait]
impl ClientE2eeEngine for TestEncryptedE2eeEngine {
    fn pinned_mode(&self, _workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        Some(self.mode.clone())
    }
    fn workspace_security_mode(&self, _workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.mode.clone()
    }
    fn verify_and_pin_mode(
        &self,
        _workspace_id: &WorkspaceId,
        _mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        Ok(())
    }
    async fn seal_outbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }
    async fn open_inbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(payload.to_vec())
    }
    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        match &self.mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => Ok(Some(E2eeStateV2::Unlocked {
                workspace_id: workspace_id.clone(),
                genesis_hash: genesis_hash.clone(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            })),
            _ => Ok(Some(E2eeStateV2::Plaintext {
                workspace_id: workspace_id.clone(),
            })),
        }
    }
    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        self.inner.execute_s5_rpc(method, params).await
    }
}

struct TestRoostStore {
    turns_oldest_first: Vec<Value>,
    events: Vec<(u64, Value)>, // (cursor, change)
    index_tables: BTreeMap<(String, Vec<u8>), Vec<u8>>,
    index_conflicts: usize,
    event_queries: Vec<(u64, usize)>,
    header_queries: Vec<(usize, usize)>, // (limit, returned)
    cas_writes: usize,
    reset_writes: usize,
    append_after_index_commit: Option<(String, Value)>,
    hold_index_header: Option<(
        tokio::sync::oneshot::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    )>,
    once_keys: HashMap<String, String>, // key_b64 -> turn_id_hex
    next_turn_seq: usize,
    next_tx: u64,
    next_sub: u64,
    roost_subs: Vec<(u64, String)>, // (sub_id, room_id)
    on_roost_subscribe_notify: Option<tokio::sync::oneshot::Sender<()>>,
    hold_roost_subscribe: Option<tokio::sync::oneshot::Receiver<()>>,
    fail_next_roost_subscribe: bool,
}

impl TestRoostStore {
    fn new() -> Self {
        Self {
            turns_oldest_first: Vec::new(),
            events: Vec::new(),
            index_tables: BTreeMap::new(),
            index_conflicts: 0,
            event_queries: Vec::new(),
            header_queries: Vec::new(),
            cas_writes: 0,
            reset_writes: 0,
            append_after_index_commit: None,
            hold_index_header: None,
            once_keys: HashMap::new(),
            next_turn_seq: 1,
            next_tx: 1,
            next_sub: 1,
            roost_subs: Vec::new(),
            on_roost_subscribe_notify: None,
            hold_roost_subscribe: None,
            fail_next_roost_subscribe: false,
        }
    }

    fn alloc_turn_id(&mut self) -> String {
        let id = format!("{:032x}", self.next_turn_seq);
        self.next_turn_seq += 1;
        id
    }

    fn max_cursor(&self) -> u64 {
        self.events.last().map_or(0, |(c, _)| *c)
    }

    fn push_turn(&mut self, owner_hex: &str, envelope: &Value) -> String {
        let turn_id = self.alloc_turn_id();
        let sealed_hash = format!("{:064x}", self.next_turn_seq);
        let turn = json!({
            "turn_id": turn_id,
            "owner": owner_hex,
            "parents": [],
            "next_seq": "1",
            "sealed": true,
            "sealed_hash": sealed_hash,
            "hash_verified": true,
            "body_verified": true,
            "content_json": serde_json::to_string(envelope).expect("encode envelope"),
        });
        let cursor = self.max_cursor() + 1;
        self.turns_oldest_first.push(turn);
        self.events.push((
            cursor,
            json!({"kind":"changed", "turn_id":turn_id, "seq":"0", "origin":"local"}),
        ));
        turn_id
    }
}

fn spawn_test_roost_engine(
    store: Arc<Mutex<TestRoostStore>>,
) -> (
    Arc<RepoClient>,
    mpsc::UnboundedSender<ServerMessage>,
    tokio::task::JoinHandle<()>,
) {
    let duplex_srv = spawn_duplex_repo_server(1024 * 1024, move |env, out_tx| {
        let (reply_opt, broadcasts, delayed_reply) = {
            let mut st = store.lock();
            let mut broadcasts: Vec<ServerMessage> = Vec::new();
            let mut delayed_reply: Option<(tokio::sync::oneshot::Receiver<()>, ServerMessage)> =
                None;
            let reply = match env.request {
                ClientRequest::Unsubscribe { sub_id } => {
                    st.roost_subs.retain(|(id, _)| *id != sub_id);
                    Some(ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::ack(TxId(st.next_tx), TxId(st.next_tx)),
                    })
                }
                ClientRequest::RoostSubscribe { room, .. } => {
                    if let Some(tx) = st.on_roost_subscribe_notify.take()
                        && tx.send(()).is_err()
                    {
                        // Test receiver already dropped.
                    }
                    if st.fail_next_roost_subscribe {
                        st.fail_next_roost_subscribe = false;
                        Some(ServerMessage::Err {
                            req_id: env.req_id,
                            error: loro_repo_client::loro_repo_types::RepoError::Unsupported(
                                "test_invalidated".to_owned(),
                            ),
                        })
                    } else {
                        let sub_id = st.next_sub;
                        st.next_sub += 1;
                        st.roost_subs.push((sub_id, room.id.clone()));
                        let cur = st.max_cursor();
                        let snap = wire_value_from_json(&json!({
                            "data": { "cursor": cur.to_string() }
                        }))
                        .expect("snap");
                        let msg = ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Subscribed {
                                sub_id,
                                tx_id: TxId(st.next_tx),
                                room_tx_id: TxId(st.next_tx),
                                snapshot: snap,
                            },
                        };
                        if let Some(gate) = st.hold_roost_subscribe.take() {
                            delayed_reply = Some((gate, msg));
                            None
                        } else {
                            Some(msg)
                        }
                    }
                }
                ClientRequest::RoostRead { query, .. } => {
                    let header = matches!(&query, RoostQuery::IndexRead { keys }
                        if keys.iter().any(|key| key.table == crate::roost_index_client::MC_IDX_META_TABLE));
                    let data_json = match query {
                        RoostQuery::Headers {
                            before,
                            after: _,
                            limit,
                        } => {
                            let newest: Vec<&Value> = st.turns_oldest_first.iter().rev().collect();
                            let start = match before {
                                Some(ref cur) => newest
                                    .iter()
                                    .position(|t| t["turn_id"].as_str() == Some(cur.as_str()))
                                    .map(|p| p + 1)
                                    .unwrap_or(newest.len()),
                                None => 0,
                            };
                            let end = (start + limit).min(newest.len());
                            let has_more = end < newest.len();
                            let headers: Vec<Value> = newest[start..end]
                                .iter()
                                .map(|t| json!({ "status": "found", "header": t }))
                                .collect();
                            st.header_queries.push((limit, headers.len()));
                            json!({
                                "data": {
                                    "headers": headers,
                                    "has_more": has_more,
                                }
                            })
                        }
                        RoostQuery::Header { turn_id } => {
                            match st
                                .turns_oldest_first
                                .iter()
                                .find(|t| t["turn_id"].as_str() == Some(turn_id.as_str()))
                            {
                                Some(t) => {
                                    json!({ "data": { "status": "found", "header": t } })
                                }
                                None => {
                                    json!({ "data": { "status": "not_found", "turn_id": turn_id } })
                                }
                            }
                        }
                        RoostQuery::Turns { turn_ids } => {
                            let items: Vec<Value> = turn_ids
                                .iter()
                                .map(|tid| {
                                    match st
                                        .turns_oldest_first
                                        .iter()
                                        .find(|t| t["turn_id"].as_str() == Some(tid.as_str()))
                                    {
                                        Some(t) => json!({ "status": "found", "turn": t }),
                                        None => {
                                            json!({ "status": "not_found", "turn_id": tid })
                                        }
                                    }
                                })
                                .collect();
                            json!({ "data": { "turns": items } })
                        }
                        RoostQuery::Events { after, limit } => {
                            let after_val = after.parse::<u64>().unwrap_or(0);
                            st.event_queries.push((after_val, limit));
                            let page: Vec<_> = st
                                .events
                                .iter()
                                .filter(|(c, _)| *c > after_val)
                                .take(limit)
                                .collect();
                            let next_cursor = page.last().map_or(after_val, |(c, _)| *c);
                            let events: Vec<Value> = page
                                .into_iter()
                                .map(|(c, change)| json!({"cursor": c.to_string(), "change": change}))
                                .collect();
                            json!({
                                "data": {
                                    "events": events,
                                    "next_cursor": next_cursor.to_string(),
                                    "has_more": next_cursor < st.max_cursor(),
                                }
                            })
                        }
                        RoostQuery::Changes => {
                            json!({ "data": { "cursor": st.max_cursor().to_string() } })
                        }
                        RoostQuery::IndexRead { keys } => {
                            let values: Vec<Value> = keys
                                .iter()
                                .map(|k| {
                                    let key_bytes = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                    match st.index_tables.get(&(k.table.clone(), key_bytes)) {
                                        Some(v) => Value::String(STANDARD.encode(v)),
                                        None => Value::Null,
                                    }
                                })
                                .collect();
                            json!({ "data": { "values_b64": values } })
                        }
                        RoostQuery::IndexScan {
                            table,
                            start_b64,
                            end_b64,
                            reverse,
                            limit,
                        } => {
                            let start_bytes = start_b64
                                .as_deref()
                                .map(|s| STANDARD.decode(s).unwrap_or_default());
                            let end_bytes = end_b64
                                .as_deref()
                                .map(|s| STANDARD.decode(s).unwrap_or_default());
                            let mut matched: Vec<(&Vec<u8>, &Vec<u8>)> = st
                                .index_tables
                                .iter()
                                .filter(|((t, _), _)| t == &table)
                                .filter(|((_, k), _)| {
                                    start_bytes
                                        .as_ref()
                                        .is_none_or(|s| k.as_slice() >= s.as_slice())
                                        && end_bytes
                                            .as_ref()
                                            .is_none_or(|e| k.as_slice() < e.as_slice())
                                })
                                .map(|((_, k), v)| (k, v))
                                .collect();
                            if reverse {
                                matched.reverse();
                            }
                            matched.truncate(limit);
                            let rows: Vec<Value> = matched
                                .into_iter()
                                .map(|(k, v)| {
                                    json!({
                                        "key_b64": STANDARD.encode(k),
                                        "value_b64": STANDARD.encode(v),
                                    })
                                })
                                .collect();
                            json!({ "data": { "rows": rows } })
                        }
                        _ => json!({ "data": {} }),
                    };
                    let reply = ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(st.next_tx),
                            room_tx_id: TxId(st.next_tx),
                            value: wire_value_from_json(&data_json).expect("wire"),
                        },
                    };
                    if header && let Some((started, gate)) = st.hold_index_header.take() {
                        started.send(()).expect("announce held index read");
                        delayed_reply = Some((gate, reply));
                        None
                    } else {
                        Some(reply)
                    }
                }
                ClientRequest::RoostCompareAndWriteIndex {
                    expected, changes, ..
                } => {
                    st.cas_writes += 1;
                    for ch in &changes {
                        if ch.table == MC_IDX_META_TABLE
                            && let Some(ref b) = ch.value_b64
                            && let Ok(raw) = STANDARD.decode(b)
                            && let Ok(meta) = serde_json::from_slice::<McIndexMeta>(&raw)
                            && (meta.event_cursor == 0 || meta.rebuilding)
                        {
                            st.reset_writes += 1;
                        }
                    }
                    let matched = expected.iter().all(|e| {
                        let k = STANDARD.decode(&e.key_b64).unwrap_or_default();
                        let exp_v = e
                            .value_b64
                            .as_deref()
                            .map(|b| STANDARD.decode(b).unwrap_or_default());
                        st.index_tables.get(&(e.table.clone(), k)) == exp_v.as_ref()
                    });
                    if !matched {
                        st.index_conflicts += 1;
                    }
                    if matched {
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
                        if let Some((owner, entry)) = st.append_after_index_commit.take() {
                            st.push_turn(&owner, &entry);
                        }
                    }
                    Some(ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RoostIndexCas {
                            tx_id: TxId(st.next_tx),
                            committed: matched,
                        },
                    })
                }
                ClientRequest::RoostWriteBatch {
                    room,
                    owner_b64,
                    writes,
                    index_puts,
                    receipt_checks,
                    ..
                } => {
                    let receipt_already_present = !receipt_checks.is_empty()
                        && receipt_checks.iter().all(|rc| {
                            let k = STANDARD.decode(&rc.key_b64).unwrap_or_default();
                            let exp = rc
                                .value_b64
                                .as_deref()
                                .map(|b| STANDARD.decode(b).unwrap_or_default());
                            st.index_tables.get(&(rc.table.clone(), k)) == exp.as_ref()
                        });
                    let before = st.max_cursor();
                    let mut updates = Vec::new();
                    if !receipt_already_present {
                        let owner_hex = STANDARD
                            .decode(&owner_b64)
                            .map(hex::encode)
                            .unwrap_or_default();
                        for w in &writes {
                            if let RoostBatchWrite::CreateOnce {
                                key_b64,
                                content_json,
                                ..
                            } = w
                            {
                                if let Some(existing_tid) = st.once_keys.get(key_b64).cloned() {
                                    updates.push(RoostUpdateRef {
                                        turn_id_hex: existing_tid,
                                        seq: 0,
                                    });
                                } else {
                                    let env_val: Value =
                                        serde_json::from_str(content_json).expect("json");
                                    let tid = st.push_turn(&owner_hex, &env_val);
                                    st.once_keys.insert(key_b64.clone(), tid.clone());
                                    updates.push(RoostUpdateRef {
                                        turn_id_hex: tid,
                                        seq: 0,
                                    });
                                }
                            }
                        }
                        for put in index_puts {
                            let k = STANDARD.decode(&put.key_b64).unwrap_or_default();
                            let v = if let Some(ref once_key) = put.once_key_b64 {
                                st.once_keys
                                    .get(once_key)
                                    .and_then(|hex_tid| hex::decode(hex_tid).ok())
                                    .unwrap_or_default()
                            } else {
                                STANDARD.decode(&put.value_b64).unwrap_or_default()
                            };
                            st.index_tables.insert((put.table, k), v);
                        }
                        st.next_tx += 1;
                        let cur = st.max_cursor();
                        let tx = TxId(st.next_tx);
                        let snap = wire_value_from_json(&json!({
                            "data": { "cursor": cur.to_string() }
                        }))
                        .expect("snap");
                        for (sub_id, sub_room) in &st.roost_subs {
                            if sub_room == &room.id {
                                broadcasts.push(ServerMessage::SubReset {
                                    sub_id: *sub_id,
                                    tx_id: tx,
                                    room_tx_id: tx,
                                    snapshot: snap.clone(),
                                    reason: "roost_write".to_string(),
                                    origin: None,
                                });
                            }
                        }
                    }
                    let through = st.max_cursor();
                    Some(ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RoostBatch {
                            tx_id: TxId(st.next_tx),
                            updates,
                            before: before.to_string(),
                            through: through.to_string(),
                            metadata_attached: false,
                            derived_indexes_applied: false,
                            replayed: vec![receipt_already_present],
                            once_results: Vec::new(),
                        },
                    })
                }
                _ => Some(ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(st.next_tx),
                        room_tx_id: TxId(st.next_tx),
                        receiving_held: false,
                    },
                }),
            };
            (reply, broadcasts, delayed_reply)
        };
        if let Some((gate, delayed)) = delayed_reply {
            let out_tx_delayed = out_tx.clone();
            tokio::spawn(async move {
                drop(gate.await);
                drop(out_tx_delayed.send(delayed));
            });
        }
        if let Some(reply) = reply_opt {
            drop(out_tx.send(reply));
        }
        for b in broadcasts {
            drop(out_tx.send(b));
        }
    });
    (
        duplex_srv.repo_client,
        duplex_srv.push_tx,
        duplex_srv.server_task,
    )
}

async fn setup_runtime(
    ws: &WorkspaceId,
    security_mode: WorkspaceSecurityMode,
) -> (
    Arc<LodyClientRuntime>,
    Arc<Mutex<TestRoostStore>>,
    String,
    tokio::task::JoinHandle<()>,
) {
    let store = Arc::new(Mutex::new(TestRoostStore::new()));
    let (repo_client, _push_tx, srv_handle) = spawn_test_roost_engine(Arc::clone(&store));
    let dir = std::env::temp_dir().join(format!(
        "lody-roost-desktop-test-{}",
        random_uuid_v4().expect("uuid")
    ));
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    let profile = test_server_profile("inst-roost-test", None);
    let backend = Arc::new(StubControlBackend::new(profile.clone(), "user-1"));
    let bridge = Arc::new(StubHostBridge);
    let clock = Arc::new(VirtualClock::new(1_000));
    let runtime = Arc::new(
        if matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }) {
            LodyClientRuntime::new(
                repo_client,
                backend,
                bridge,
                Arc::new(TestEncryptedE2eeEngine {
                    inner: PlaintextStubE2eeEngine::new(),
                    mode: security_mode.clone(),
                }),
                clock,
            )
        } else {
            LodyClientRuntime::with_plaintext_stub(repo_client, backend, bridge, clock)
        },
    );
    runtime
        .e2ee_engine()
        .verify_and_pin_mode(ws, &security_mode)
        .expect("pin workspace mode");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir,
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    if matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }) {
        runtime
            .attach_workspace(ws, None)
            .await
            .expect("attach encrypted workspace");
    }

    let (_, owner_hex) = load_roost_writer_identity(&runtime)
        .await
        .expect("writer owner");
    (runtime, store, owner_hex, srv_handle)
}

fn make_window(
    runtime: &Arc<LodyClientRuntime>,
    session_id: &str,
) -> (
    Arc<DesktopWindow>,
    Arc<Mutex<Vec<crate::desktop_workspace::DesktopEvent>>>,
    watch::Receiver<usize>,
) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let (tx, rx) = watch::channel(0usize);
    let events_sink = Arc::clone(&events);
    let win = Arc::new(DesktopWindow::with_test_access(
        Arc::clone(runtime),
        Arc::new(move |ev| {
            let len = {
                let mut list = events_sink.lock();
                list.push(ev);
                list.len()
            };
            tx.send_replace(len);
        }),
        Arc::new(
            crate::desktop_workspace::test_support::TestAccess::allowing(
                "user-1",
                HashSet::from([session_id.to_string()]),
                true,
            ),
        ),
    ));
    (win, events, rx)
}

fn user_turn(id: &str, text: &str, status: &str) -> Value {
    json!({
        "id": id,
        "role": "user",
        "timestamp": "2026-12-24T00:00:00.000Z",
        "userId": "user-1",
        "status": status,
        "items": [{ "type": "text", "text": text }],
        "inputConfig": { "prompt": text, "modelId": "test-model" },
        "fileDiff": [],
    })
}

fn assistant_turn_with_permissions(id: &str, user_turn_id: &str, req_ids: &[&str]) -> Value {
    let items: Vec<Value> = req_ids
        .iter()
        .enumerate()
        .map(|(i, req_id)| {
            json!({
                "type": "tool_call",
                "toolCallId": format!("tc-{id}-{i}"),
                "title": "Run command",
                "status": "pending",
                "permissionRequest": {
                    "requestId": req_id,
                    "options": [{ "optionId": "allow", "name": "Allow" }],
                }
            })
        })
        .collect();
    json!({
        "id": id,
        "role": "assistant",
        "userTurnId": user_turn_id,
        "timestamp": "2026-12-24T00:00:01.000Z",
        "items": items,
        "fileDiff": [],
        "finished": false,
    })
}

fn fake_signed_intent(kind: IntentKind) -> String {
    ExecutionIntentV2 {
        version: lody_core::EXECUTION_INTENT_V2_VERSION,
        kind,
        signer_device_id: [0x11; 32],
        ledger_position: 1,
        ledger_head: [0x22; 32],
        signature: [0x33; 96],
    }
    .encode_base64url()
    .expect("encode intent")
}

#[tokio::test]
async fn queued_turn_read_closes_without_stalling_another_room() {
    let ws = WorkspaceId("ws-waiting-turns".to_owned());
    let (runtime, store, _, server) = setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (leader, _, _) = make_window(&runtime, "busy");
    let (waiting, _, _) = make_window(&runtime, "busy");
    let (independent, _, _) = make_window(&runtime, "other");
    let request = |sid: &str| {
        json!({
            "workspaceId": ws.0, "sessionId": sid, "turnIds": ["not-created"],
        })
    };
    let (started, entered) = tokio::sync::oneshot::channel();
    let (resume, gate) = tokio::sync::oneshot::channel();
    store.lock().hold_index_header = Some((started, gate));
    let first = request("busy");
    let blocked = tokio::spawn(async move { leader.execute("roostReadTurns", first).await });
    entered.await.unwrap();

    tokio::time::pause();
    let second = waiting.execute("roostReadTurns", request("busy"));
    tokio::pin!(second);
    let unrelated = independent.execute("roostReadTurns", request("other"));
    tokio::select! {
        biased;
        result = &mut second => panic!("same-room read bypassed held index: {result:?}"),
        result = tokio::time::timeout(Duration::from_secs(1), unrelated) => {
            assert_eq!(result.unwrap().unwrap()[0]["state"], "missing");
        }
    }
    waiting.close();
    let canceled = tokio::time::timeout(Duration::from_secs(1), second)
        .await
        .unwrap()
        .expect_err("retired window cannot resume a queued read");
    assert_eq!(canceled.kind, PortErrorKind::Unavailable);
    resume.send(()).unwrap();
    assert_eq!(blocked.await.unwrap().unwrap()[0]["state"], "missing");
    server.abort();
}

#[tokio::test]
async fn concurrent_cold_turn_reads_share_only_the_room_index_catch_up() {
    let ws = WorkspaceId("ws-concurrent-turns".to_owned());
    let sid = "s-cold-turns";
    let (runtime, store, owner, server) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (window, _, _) = make_window(&runtime, sid);
    let target = "msg-0999";
    {
        let mut st = store.lock();
        // More event pages than the CAS conflict budget, as in the desktop
        // detail panel's concurrent blocks and proposals point reads.
        for i in 0..1_200 {
            let id = format!("msg-{i:04}");
            let turn = if id == target {
                assistant_turn_with_permissions(&id, "msg-0998", &["proposal"])
            } else {
                user_turn(&id, "synthetic", "handled")
            };
            st.push_turn(&owner, &build_lody_message_envelope(&id, "primary", &turn));
        }
    }
    let request = json!({ "workspaceId": ws.0, "sessionId": sid, "turnIds": [target] });
    let (blocks, proposals) = tokio::join!(
        window.execute("roostReadTurns", request.clone()),
        window.execute("roostReadTurns", request.clone()),
    );
    for result in [blocks, proposals] {
        let rows = result.expect("independently authorized point read");
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["state"], "ready");
        assert_eq!(rows[0]["turn"]["id"], target);
        assert_eq!(rows[0]["turn"]["role"], "assistant");
    }
    {
        let st = store.lock();
        assert_eq!(st.index_conflicts, 0);
        let meta: crate::roost_index_client::McIndexMeta = serde_json::from_slice(
            &st.index_tables[&(
                crate::roost_index_client::MC_IDX_META_TABLE.into(),
                b"state".to_vec(),
            )],
        )
        .unwrap();
        assert_eq!(meta.event_cursor, st.max_cursor());
    }

    // No content or negative lookup may be cached by the gate. A new event
    // must be incorporated before the next read, even on a different window.
    let (other, _, _) = make_window(&runtime, sid);
    let new = "msg-new";
    let turn = user_turn(new, "arrived later", "handled");
    store
        .lock()
        .push_turn(&owner, &build_lody_message_envelope(new, "primary", &turn));
    let new_rows = other
        .execute(
            "roostReadTurns",
            json!({
                "workspaceId": ws.0, "sessionId": sid, "turnIds": [new],
            }),
        )
        .await
        .unwrap();
    assert_eq!(new_rows[0]["turn"]["id"], new);
    server.abort();
}

#[tokio::test]
async fn paging_older_and_newer_returns_every_turn_once_and_in_order() {
    let ws = WorkspaceId("ws-page".to_string());
    let sid = "s-page";
    let (runtime, store, owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win, _, _) = make_window(&runtime, sid);

    // Seed 5 logical turns plus a state patch on turn 3 so auxiliary turns interleave.
    let expected_ids = ["t-1", "t-2", "t-3", "t-4", "t-5"];
    {
        let mut st = store.lock();
        let mut t3_phys = String::new();
        for id in expected_ids {
            let env = build_lody_message_envelope(id, "primary", &user_turn(id, id, "handled"));
            let phys = st.push_turn(&owner_hex, &env);
            if id == "t-3" {
                t3_phys = phys;
            }
        }
        let state_seg = format!("state:{t3_phys}:{owner_hex}:patch1");
        let state_env = build_lody_message_envelope(
            "t-3",
            &state_seg,
            &user_turn("t-3", "t-3-edited", "handled"),
        );
        st.push_turn(&owner_hex, &state_env);
    }

    let latest = json!({
        "workspaceId": ws.0, "sessionId": sid, "direction": "latest", "limit": 2,
    });
    let directory = win
        .execute("roostReadPage", latest.clone())
        .await
        .expect("latest directory");
    assert!(directory.get("appendTurn").is_none());
    let mut request = latest;
    request["appendTurnId"] = json!("t-4");
    assert_eq!(
        win.execute("roostReadPage", request.clone())
            .await
            .expect("older body omitted"),
        directory
    );
    request["appendTurnId"] = json!("t-5");
    let appended = win
        .execute("roostReadPage", request)
        .await
        .expect("latest with body");
    let bodies = win
        .execute(
            "roostReadTurns",
            json!({ "workspaceId": ws.0, "sessionId": sid, "turnIds": ["t-5"] }),
        )
        .await
        .expect("read latest body separately");
    assert_eq!(appended["rows"], directory["rows"]);
    assert_eq!(appended["appendTurn"]["id"], "t-5");
    assert_eq!(appended["appendTurn"], bodies[0]["turn"]);

    // 1. Page backward: latest -> older -> older (limit = 2)
    let mut backward_pages: Vec<Vec<String>> = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let payload = if let Some(ref cur) = cursor {
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "direction": "older",
                "cursor": cur,
                "limit": 2,
            })
        } else {
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "direction": "latest",
                "limit": 2,
            })
        };
        let page = win
            .execute("roostReadPage", payload)
            .await
            .expect("backward page");
        let ids: Vec<String> = page["rows"]
            .as_array()
            .expect("rows")
            .iter()
            .map(|r| r["turnId"].as_str().expect("turnId").to_string())
            .collect();
        backward_pages.push(ids);
        let has_more = page["hasMoreOlder"].as_bool().expect("hasMoreOlder");
        if !has_more {
            assert!(page["cursor"].is_null());
            break;
        }
        cursor = page["cursor"].as_str().map(ToOwned::to_owned);
        assert!(cursor.is_some());
    }
    backward_pages.reverse();
    let backward_all: Vec<String> = backward_pages.into_iter().flatten().collect();
    assert_eq!(backward_all, expected_ids);

    // 2. Page forward: oldest -> newer -> newer (limit = 2)
    let mut forward_all: Vec<String> = Vec::new();
    let mut fwd_cursor: Option<String> = None;
    let mut page_index = 0usize;
    loop {
        let payload = if let Some(ref cur) = fwd_cursor {
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "direction": "newer",
                "cursor": cur,
                "limit": 2,
            })
        } else {
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "direction": "oldest",
                "limit": 2,
            })
        };
        let page = win
            .execute("roostReadPage", payload)
            .await
            .expect("forward page");
        if page_index == 0 {
            assert_eq!(page["hasMoreOlder"], json!(false));
            assert!(page["cursor"].is_null());
        } else {
            assert_eq!(page["hasMoreOlder"], json!(true));
            assert!(page["cursor"].is_string());
        }
        for row in page["rows"].as_array().expect("rows") {
            forward_all.push(row["turnId"].as_str().expect("turnId").to_string());
        }
        page_index += 1;
        let has_more_newer = page["hasMoreNewer"].as_bool().expect("hasMoreNewer");
        if !has_more_newer {
            assert!(page["forwardCursor"].is_null());
            break;
        }
        fwd_cursor = page["forwardCursor"].as_str().map(ToOwned::to_owned);
        assert!(fwd_cursor.is_some());
    }
    assert_eq!(forward_all, expected_ids);

    // 3. Also verify `id:<businessId>` cursor decoding
    let after_t2 = win
        .execute(
            "roostReadPage",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "direction": "newer",
                "cursor": "id:t-2",
                "limit": 2,
            }),
        )
        .await
        .expect("id cursor page");
    let after_t2_ids: Vec<&str> = after_t2["rows"]
        .as_array()
        .expect("rows")
        .iter()
        .map(|r| r["turnId"].as_str().expect("turnId"))
        .collect();
    assert_eq!(after_t2_ids, vec!["t-3", "t-4"]);

    // 4. Count & compareTurnOrder
    let count = win
        .execute(
            "roostCount",
            json!({ "workspaceId": ws.0, "sessionId": sid }),
        )
        .await
        .expect("count");
    assert_eq!(count, json!(5));

    let cmp = win
        .execute(
            "roostCompareTurnOrder",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "leftTurnId": "t-2",
                "rightTurnId": "t-4",
            }),
        )
        .await
        .expect("compare");
    assert_eq!(cmp, json!(-1));

    let large = user_turn("t-large", &"z".repeat(MAX_INLINE_TURN_BYTES), "handled");
    store.lock().push_turn(
        &owner_hex,
        &build_lody_message_envelope("t-large", "primary", &large),
    );
    let page = win
        .execute(
            "roostReadPage",
            json!({
                "workspaceId": ws.0, "sessionId": sid, "direction": "latest",
                "limit": 2, "appendTurnId": "t-large",
            }),
        )
        .await
        .expect("large append still delivers directory");
    assert_eq!(page["rows"][1]["turnId"], "t-large");
    assert!(page.get("appendTurn").is_none());

    srv.abort();
}

#[tokio::test]
async fn streamed_update_reaches_two_windows_on_the_same_session() {
    let ws = WorkspaceId("ws-obs".to_string());
    let sid = "s-obs";
    let (runtime, _store, _owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win1, ev1, mut rx1) = make_window(&runtime, sid);
    let (win2, ev2, mut rx2) = make_window(&runtime, sid);

    win1.execute(
        "roostObserve",
        json!({
            "workspaceId": ws.0,
            "sessionId": sid,
            "observationId": "obs-win-1",
        }),
    )
    .await
    .expect("observe win1");

    win2.execute(
        "roostObserve",
        json!({
            "workspaceId": ws.0,
            "sessionId": sid,
            "observationId": "obs-win-2",
        }),
    )
    .await
    .expect("observe win2");

    // 1. Write a new primary turn -> both windows receive a `structure` event.
    win1.execute(
        "roostAcceptUserTurn",
        json!({
            "workspaceId": ws.0,
            "sessionId": sid,
            "entry": user_turn("u-live-1", "hello", "pending"),
        }),
    )
    .await
    .expect("accept turn");

    for (ev, rx, expected_obs) in [(&ev1, &mut rx1, "obs-win-1"), (&ev2, &mut rx2, "obs-win-2")] {
        tokio::time::timeout(Duration::from_secs(2), rx.wait_for(|&n| n >= 1))
            .await
            .expect("timed out waiting for structure event")
            .expect("watch open");
        let list = ev.lock();
        assert_eq!(list[0].channel, DesktopChannel::Roost);
        assert_eq!(list[0].payload["observationId"], json!(expected_obs));
        assert_eq!(list[0].payload["change"]["kind"], json!("structure"));
        assert_eq!(list[0].payload["change"]["ids"], json!(["u-live-1"]));
    }

    // 2. Replace turn via state:* -> both windows receive `changed` with ["u-live-1"].
    win1.execute(
        "roostReplaceTurn",
        json!({
            "workspaceId": ws.0,
            "sessionId": sid,
            "turnId": "u-live-1",
            "turn": user_turn("u-live-1", "hello", "handled"),
        }),
    )
    .await
    .expect("replace turn");

    for (ev, rx) in [(&ev1, &mut rx1), (&ev2, &mut rx2)] {
        tokio::time::timeout(Duration::from_secs(2), rx.wait_for(|&n| n >= 2))
            .await
            .expect("timed out waiting for changed event")
            .expect("watch open");
        let list = ev.lock();
        assert_eq!(list[1].payload["change"]["kind"], json!("changed"));
        assert_eq!(list[1].payload["change"]["ids"], json!(["u-live-1"]));
    }

    win1.close();
    win2.close();
    srv.abort();
}

#[tokio::test]
async fn roost_append_reports_edits_in_the_same_interval_and_falls_back_on_gaps() {
    let ws = WorkspaceId("ws-batch".to_owned());
    let (runtime, store, owner, srv) = setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let roost = runtime
        .open_namespace(&ws)
        .await
        .expect("open")
        .roost(session_roost_id(&ws, &SessionId("s-batch".to_owned())));
    {
        let mut st = store.lock();
        for (id, segment) in [
            ("old", "primary"),
            ("new", "primary"),
            ("old", "state:edit"),
        ] {
            st.push_turn(
                &owner,
                &build_lody_message_envelope(id, segment, &user_turn(id, id, "handled")),
            );
        }
    }
    let index_change = |table: &str| json!({ "kind": "index_changed", "table": table });
    store
        .lock()
        .events
        .push((4, index_change(MC_IDX_TURN_TABLE)));
    let (cursor, change) = classify_roost_events_since(&roost, 1, 4).await;
    assert_eq!(cursor, 4);
    let change = change.expect("append");
    assert_eq!(change["kind"], "structure");
    let ids = change["ids"].as_array().expect("all affected ids");
    assert!(ids.contains(&json!("new")) && ids.contains(&json!("old")));

    // Hiding a prior primary can change the prefix even when the tail still matches.
    store
        .lock()
        .events
        .push((5, index_change(MC_IDX_SUPP_TABLE)));
    assert_eq!(
        classify_roost_events_since(&roost, 1, 5).await,
        (5, Some(json!({ "kind": "structure" })))
    );
    // A gap can hide a content edit even when the new tail itself looks fine.
    store.lock().events.pop();
    store.lock().events.remove(1);
    assert_eq!(
        classify_roost_events_since(&roost, 1, 4).await,
        (4, Some(json!({ "kind": "structure" })))
    );
    srv.abort();
}

#[tokio::test]
async fn repeated_accept_does_not_add_a_second_turn() {
    let ws = WorkspaceId("ws-accept".to_string());
    let sid = "s-accept";
    let (runtime, store, _owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win, _, _) = make_window(&runtime, sid);

    let entry = user_turn("u-once-1", "run tests", "pending");

    let first = win
        .execute(
            "roostAcceptUserTurn",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "entry": entry,
            }),
        )
        .await
        .expect("first accept");
    assert_eq!(first, json!({ "turnId": "u-once-1", "active": true }));

    let second = win
        .execute(
            "roostAcceptUserTurn",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "entry": entry,
            }),
        )
        .await
        .expect("repeated accept");
    assert_eq!(second, json!({ "turnId": "u-once-1", "active": true }));

    assert_eq!(store.lock().turns_oldest_first.len(), 1);
    let count = win
        .execute(
            "roostCount",
            json!({ "workspaceId": ws.0, "sessionId": sid }),
        )
        .await
        .expect("count");
    assert_eq!(count, json!(1));

    // Different content under the same id must conflict.
    let conflict = win
        .execute(
            "roostAcceptUserTurn",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "entry": user_turn("u-once-1", "different prompt", "pending"),
            }),
        )
        .await
        .expect_err("conflict");
    assert_eq!(conflict.kind, PortErrorKind::Conflict);

    // Lookup finds the accepted turn and returns unobserved for a missing one.
    let found = win
        .execute(
            "roostLookupUserTurn",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "entry": entry,
            }),
        )
        .await
        .expect("lookup existing");
    assert_eq!(
        found,
        json!({ "status": "accepted", "turnId": "u-once-1", "active": true })
    );

    let missing = win
        .execute(
            "roostLookupUserTurn",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "entry": user_turn("u-missing", "nope", "pending"),
            }),
        )
        .await
        .expect("lookup missing");
    assert_eq!(missing, json!({ "status": "unobserved" }));

    srv.abort();
}

#[tokio::test]
async fn permission_reply_reaches_only_its_own_request() {
    let ws = WorkspaceId("ws-perm".to_string());
    let sid = "s-perm";
    let (runtime, store, owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win, _, _) = make_window(&runtime, sid);

    {
        let mut st = store.lock();
        let u1 = build_lody_message_envelope("u-1", "primary", &user_turn("u-1", "hi", "handled"));
        let a1 = build_lody_message_envelope(
            "a-1",
            "primary",
            &assistant_turn_with_permissions("a-1", "u-1", &["req-1", "req-2"]),
        );
        let a2 = build_lody_message_envelope(
            "a-2",
            "primary",
            &assistant_turn_with_permissions("a-2", "u-1", &["req-3"]),
        );
        st.push_turn(&owner_hex, &u1);
        st.push_turn(&owner_hex, &a1);
        st.push_turn(&owner_hex, &a2);
    }

    let replied = win
        .execute(
            "roostRespondPermission",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "requestId": "req-1",
                "outcome": { "outcome": "selected", "optionId": "allow" },
            }),
        )
        .await
        .expect("respond permission");
    assert_eq!(replied, json!(true));

    // Answering the same request again returns false.
    let repeated = win
        .execute(
            "roostRespondPermission",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "requestId": "req-1",
                "outcome": { "outcome": "selected", "optionId": "allow" },
            }),
        )
        .await
        .expect("repeat respond");
    assert_eq!(repeated, json!(false));

    let turns = win
        .execute(
            "roostReadTurns",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "turnIds": ["a-1", "a-2", "missing-id"],
            }),
        )
        .await
        .expect("read turns");
    let arr = turns.as_array().expect("turns array");
    assert_eq!(arr[0]["state"], json!("ready"));
    let a1_items = arr[0]["turn"]["items"].as_array().expect("a-1 items");
    assert_eq!(
        a1_items[0]["permissionRequest"]["outcome"]["optionId"],
        json!("allow")
    );
    assert!(
        a1_items[1]["permissionRequest"].get("outcome").is_none(),
        "sibling permission request req-2 must remain unanswered"
    );

    assert_eq!(arr[1]["state"], json!("ready"));
    let a2_items = arr[1]["turn"]["items"].as_array().expect("a-2 items");
    assert!(
        a2_items[0]["permissionRequest"].get("outcome").is_none(),
        "other assistant turn req-3 must remain unanswered"
    );
    assert_eq!(arr[2]["state"], json!("missing"));

    srv.abort();
}

#[tokio::test]
async fn denied_session_cannot_be_read_or_observed() {
    let ws = WorkspaceId("ws-deny".to_string());
    let sid = "s-deny";
    let (runtime, _store, _owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let win = Arc::new(DesktopWindow::with_test_access(
        Arc::clone(&runtime),
        Arc::new(move |ev| sink.lock().push(ev)),
        Arc::new(
            crate::desktop_workspace::test_support::TestAccess::allowing(
                "user-1",
                std::collections::HashSet::new(),
                true,
            ),
        ),
    ));

    let read_err = win
        .execute(
            "roostReadPage",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "direction": "latest",
                "limit": 10,
            }),
        )
        .await
        .expect_err("denied read must fail");
    assert_eq!(read_err.kind, PortErrorKind::Forbidden);
    assert_eq!(read_err.message, "native_doc_read_denied");

    let obs_err = win
        .execute(
            "roostObserve",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "observationId": "obs-denied",
            }),
        )
        .await
        .expect_err("denied observe must fail");
    assert_eq!(obs_err.kind, PortErrorKind::Forbidden);
    assert_eq!(obs_err.message, "native_doc_read_denied");

    let write_err = win
        .execute(
            "roostAcceptUserTurn",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "entry": user_turn("u-denied", "hi", "pending"),
            }),
        )
        .await
        .expect_err("denied write must fail");
    assert_eq!(write_err.kind, PortErrorKind::Forbidden);
    assert_eq!(write_err.message, "native_doc_write_denied");

    assert!(events.lock().is_empty());
    srv.abort();
}

#[tokio::test]
async fn apply_history_action_and_encrypted_intent_guards() {
    let ws = WorkspaceId("ws-act".to_string());
    let sid = "s-act";
    let (runtime, store, owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win, _, _) = make_window(&runtime, sid);

    // 1. Seed a pending_apply user turn and an assistant turn with a bot_message.
    {
        let mut st = store.lock();
        let u1 = build_lody_message_envelope(
            "u-guide",
            "primary",
            &user_turn("u-guide", "steer me", "pending_apply"),
        );
        let a1 = build_lody_message_envelope(
            "a-bot",
            "primary",
            &json!({
                "id": "a-bot",
                "role": "assistant",
                "userTurnId": "u-guide",
                "timestamp": "2026-12-24T00:00:01.000Z",
                "items": [{
                    "type": "bot_message",
                    "id": "bubble-1",
                    "body": "Approve?",
                    "createdAt": 1000,
                }],
                "fileDiff": [],
                "finished": false,
            }),
        );
        st.push_turn(&owner_hex, &u1);
        st.push_turn(&owner_hex, &a1);
    }

    // Promote pending_apply -> pending via applyHistoryAction(user-status)
    let promoted = win
        .execute(
            "roostApplyHistoryAction",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "action": {
                    "kind": "user-status",
                    "turnId": "u-guide",
                    "status": "pending",
                    "onlyPendingApply": true,
                }
            }),
        )
        .await
        .expect("promote guide");
    assert_eq!(promoted, json!({ "matched": true }));

    // Second promotion must not match because status is now `pending`.
    let promoted_again = win
        .execute(
            "roostApplyHistoryAction",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "action": {
                    "kind": "user-status",
                    "turnId": "u-guide",
                    "status": "pending",
                    "onlyPendingApply": true,
                }
            }),
        )
        .await
        .expect("second promote");
    assert_eq!(promoted_again, json!({ "matched": false }));

    // Resolve bot action
    let resolved = win
        .execute(
            "roostApplyHistoryAction",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "action": {
                    "kind": "bot-action-resolved",
                    "turnId": "a-bot",
                    "bubbleId": "bubble-1",
                    "actionId": "act-1",
                    "resolution": { "status": "completed", "summary": "Done" },
                }
            }),
        )
        .await
        .expect("bot action resolved");
    assert_eq!(resolved, json!({ "matched": true }));

    // Verify readTurnOutput returns user scalars + linked assistant body
    let output = win
        .execute(
            "roostReadTurnOutput",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "userTurnId": "u-guide",
            }),
        )
        .await
        .expect("readTurnOutput");
    let out_arr = output.as_array().expect("output array");
    assert_eq!(out_arr.len(), 2);
    assert_eq!(out_arr[0]["id"], json!("u-guide"));
    assert_eq!(out_arr[0]["status"], json!("pending"));
    assert_eq!(
        out_arr[1]["items"][0]["actionResolutions"]["act-1"]["status"],
        json!("completed")
    );

    // Verify encrypted workspace rejects unsigned user turn and unsigned permission reply.
    let enc_ws = WorkspaceId("ws-enc".to_string());
    let (enc_runtime, _enc_store, _enc_owner, enc_srv) = setup_runtime(
        &enc_ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "0".repeat(64),
        },
    )
    .await;
    let (enc_win, _, _) = make_window(&enc_runtime, "s-enc");

    let unsigned_err = enc_win
        .execute(
            "roostAcceptUserTurn",
            json!({
                "workspaceId": enc_ws.0,
                "sessionId": "s-enc",
                "entry": user_turn("u-enc-1", "secret", "pending"),
            }),
        )
        .await
        .expect_err("unsigned encrypted user turn must fail");
    assert_eq!(unsigned_err.kind, PortErrorKind::InvalidInput);

    let mut signed_entry = user_turn("u-enc-1", "secret", "pending");
    signed_entry["e2eeIntent"] = json!(fake_signed_intent(IntentKind::MemberMessage));
    let accepted = enc_win
        .execute(
            "roostAcceptUserTurn",
            json!({
                "workspaceId": enc_ws.0,
                "sessionId": "s-enc",
                "entry": signed_entry,
            }),
        )
        .await
        .expect("signed encrypted user turn");
    assert_eq!(accepted, json!({ "turnId": "u-enc-1", "active": true }));

    srv.abort();
    enc_srv.abort();
}

#[tokio::test]
async fn roost_observe_cancels_cleanly_while_waiting_for_initial_snapshot_on_window_close() {
    let ws = WorkspaceId("ws-obs-close".to_string());
    let sid = "s-obs-close";
    let (runtime, store, _owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win, events, _rx) = make_window(&runtime, sid);

    let (sub_tx, sub_rx) = tokio::sync::oneshot::channel::<()>();
    let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
    {
        let mut st = store.lock();
        st.on_roost_subscribe_notify = Some(sub_tx);
        st.hold_roost_subscribe = Some(gate_rx);
    }

    let win_task = Arc::clone(&win);
    let ws_id = ws.0.clone();
    let observe_handle = tokio::spawn(async move {
        win_task
            .execute(
                "roostObserve",
                json!({
                    "workspaceId": ws_id,
                    "sessionId": sid,
                    "observationId": "obs-pending-close",
                }),
            )
            .await
    });

    // Wait until `handle_observe` has registered the observation and sent RoostSubscribe.
    sub_rx.await.expect("roost subscribe received");
    assert_eq!(win.active_observation_count(), 1);

    // Close the window while `handle_observe` is still awaiting the first `obs.next().await`.
    win.close();
    assert!(win.is_closed());
    assert_eq!(win.active_observation_count(), 0);

    let res = tokio::time::timeout(Duration::from_secs(2), observe_handle)
        .await
        .expect("roostObserve must cancel promptly on window.close()")
        .expect("observe task join");
    let err = res.expect_err("roostObserve must fail closed when window closes");
    assert_eq!(err.kind, PortErrorKind::Unavailable);
    assert_eq!(win.active_observation_count(), 0);
    assert!(events.lock().is_empty());

    drop(gate_tx);

    // Subsequent registration on closed window fails closed immediately with no retained entries.
    let after_err = win
        .execute(
            "roostObserve",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "observationId": "obs-after-close",
            }),
        )
        .await
        .expect_err("roostObserve after close must fail closed");
    assert_eq!(after_err.kind, PortErrorKind::Unavailable);
    assert_eq!(win.active_observation_count(), 0);

    srv.abort();
}

#[tokio::test]
async fn roost_observe_unregisters_cleanly_when_invalidated_before_and_after_initial_snapshot() {
    let ws = WorkspaceId("ws-obs-inv".to_string());
    let sid = "s-obs-inv";
    let (runtime, store, _owner_hex, srv) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (win, events, mut rx) = make_window(&runtime, sid);

    // 1. Invalidation on initial `obs.next().await` drops the guard and leaves 0 active entries.
    store.lock().fail_next_roost_subscribe = true;
    let init_err = win
        .execute(
            "roostObserve",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid,
                "observationId": "obs-init-invalidated",
            }),
        )
        .await
        .expect_err("initial invalidation must return Unavailable");
    assert_eq!(init_err.kind, PortErrorKind::Unavailable);
    assert_eq!(init_err.message, "native_roost_observation_invalidated");
    assert_eq!(win.active_observation_count(), 0);
    assert!(events.lock().is_empty());

    // 2. Active observation invalidated mid-stream emits `invalidated: true` and unregisters.
    win.execute(
        "roostObserve",
        json!({
            "workspaceId": ws.0,
            "sessionId": sid,
            "observationId": "obs-stream-invalidated",
        }),
    )
    .await
    .expect("active roostObserve");
    assert_eq!(win.active_observation_count(), 1);

    // Closing the engine server ends the observation stream, triggering invalidation + guard drop.
    srv.abort();
    tokio::time::timeout(Duration::from_secs(2), rx.wait_for(|&n| n >= 1))
        .await
        .expect("timed out waiting for invalidated event")
        .expect("watch open");
    {
        let list = events.lock();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].channel, DesktopChannel::Roost);
        assert_eq!(
            list[0].payload["observationId"],
            json!("obs-stream-invalidated")
        );
        assert_eq!(list[0].payload["invalidated"], json!(true));
    }

    while win.active_observation_count() > 0 {
        tokio::task::yield_now().await;
    }
    assert_eq!(win.active_observation_count(), 0);
}

#[tokio::test]
async fn next_local_tail_reads_converge_past_64_events_without_reset_or_cold_replay() {
    let ws = WorkspaceId("lw_tail_converge".to_owned());
    let sid = SessionId("s-tail-converge".to_owned());
    let (runtime, store, owner, server) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (window, _, _) = make_window(&runtime, &sid.0);
    let meta_key = (MC_IDX_META_TABLE.to_string(), b"state".to_vec());
    let read_meta = |st: &TestRoostStore| -> Option<McIndexMeta> {
        st.index_tables
            .get(&meta_key)
            .map(|bytes| serde_json::from_slice(bytes).expect("decode index meta"))
    };
    let tail_ids = |page: &NextRoostPage| -> Vec<String> {
        page.entries
            .iter()
            .map(|row| {
                row.entry.as_ref().expect("entry body")["id"]
                    .as_str()
                    .expect("entry id")
                    .to_owned()
            })
            .collect()
    };

    // 1. Seed 3 turns with NO derived index. Cold tail read must not replay events or create meta.
    {
        let mut st = store.lock();
        for i in 1..=3_u32 {
            let id = format!("u-{i}");
            st.push_turn(
                &owner,
                &build_lody_message_envelope(&id, "primary", &user_turn(&id, &id, "handled")),
            );
        }
    }
    let cold = window
        .next_roost_page(&ws, &sid, true, None, 2)
        .await
        .expect("cold tail read");
    assert!(cold.partial);
    assert_eq!(tail_ids(&cold), vec!["u-3", "u-2"]);
    {
        let st = store.lock();
        assert!(
            st.event_queries.is_empty(),
            "cold start must not replay events"
        );
        assert_eq!(st.cas_writes, 0, "cold start must not write index");
        assert!(
            read_meta(&st).is_none(),
            "cold start must not initialize meta"
        );
    }

    // 2. Build a real healthy index at non-zero event_cursor = 3.
    window
        .next_roost_repair(&ws, &sid)
        .await
        .expect("build healthy index");
    let initial_meta = read_meta(&store.lock()).expect("healthy meta");
    assert_eq!(initial_meta.event_cursor, 3);
    assert!(!initial_meta.encrypted);
    assert!(!initial_meta.rebuilding);
    assert_ne!(initial_meta.generation, 0);

    // 3. Append 130 new events (target = 133, > 2 * 64) and read ONLY the latest page repeatedly.
    {
        let mut st = store.lock();
        st.event_queries.clear();
        st.header_queries.clear();
        st.cas_writes = 0;
        st.reset_writes = 0;
        for i in 4..=133_u32 {
            let id = format!("u-{i}");
            st.push_turn(
                &owner,
                &build_lody_message_envelope(&id, "primary", &user_turn(&id, &id, "handled")),
            );
        }
    }

    const MAX_TAIL_READS: usize = 8;
    const STEP_CAP: u64 = 64;
    let base_cursor = initial_meta.event_cursor;
    let target_cursor = 133_u64;
    let mut prev_cursor = base_cursor;
    let mut converged_at = None;

    for read_idx in 0..MAX_TAIL_READS {
        {
            let mut st = store.lock();
            st.event_queries.clear();
            st.header_queries.clear();
        }
        let page = window
            .next_roost_page(&ws, &sid, true, None, 2)
            .await
            .expect("tail read");
        assert_eq!(tail_ids(&page), vec!["u-133", "u-132"]);

        let st = store.lock();
        let meta = read_meta(&st).expect("meta preserved");
        assert_eq!(meta.version, initial_meta.version);
        assert_eq!(meta.generation, initial_meta.generation, "must not reset");
        assert!(!meta.encrypted);
        assert!(!meta.rebuilding);
        assert_eq!(st.reset_writes, 0, "must never issue a reset CAS");
        assert_eq!(st.event_queries.len(), 1, "exactly one event page per read");
        assert_eq!(st.cas_writes, read_idx + 1, "one commit per advancing read");
        assert!(
            st.event_queries
                .iter()
                .all(|&(after, limit)| after >= base_cursor
                    && (1..=STEP_CAP as usize).contains(&limit)),
            "read {read_idx}: event queries {:?} must stay >= {base_cursor} and <= {STEP_CAP}",
            st.event_queries
        );
        let headers_fetched: usize = st.header_queries.iter().map(|&(_, n)| n).sum();
        assert!(
            st.header_queries.iter().all(|&(limit, _)| limit <= 128)
                && headers_fetched < target_cursor as usize,
            "read {read_idx}: headers {:?} must stay bounded (no full scan)",
            st.header_queries
        );

        if read_idx == 0 {
            let &(first_after, first_limit) = st
                .event_queries
                .first()
                .expect("first tail read must advance healthy index");
            assert_eq!(first_after, base_cursor);
            assert!(first_limit <= STEP_CAP as usize);
            assert!(
                meta.event_cursor > base_cursor && meta.event_cursor <= base_cursor + STEP_CAP,
                "first step cursor {} must advance within (base={}, base+{STEP_CAP}]",
                meta.event_cursor,
                base_cursor
            );
        } else {
            assert!(
                meta.event_cursor > prev_cursor || prev_cursor == target_cursor,
                "read {read_idx}: cursor {} must advance past {prev_cursor}",
                meta.event_cursor
            );
            assert!(
                meta.event_cursor <= prev_cursor.saturating_add(STEP_CAP),
                "read {read_idx}: cursor {} jumped more than {STEP_CAP} from {prev_cursor}",
                meta.event_cursor
            );
        }
        prev_cursor = meta.event_cursor;
        if !page.partial {
            assert_eq!(meta.event_cursor, target_cursor);
            assert_eq!(page.revision, target_cursor);
            converged_at = Some(read_idx + 1);
            break;
        }
    }

    let reads = converged_at.expect("tail reads must converge within bounded attempts");
    assert!(
        reads >= 2,
        "130-event lag must require more than one <=64 step"
    );

    // 4. Subsequent tail read after convergence is a hot idempotent hit with zero events/CAS.
    {
        let mut st = store.lock();
        st.event_queries.clear();
        st.header_queries.clear();
        st.cas_writes = 0;
    }
    let steady = window
        .next_roost_page(&ws, &sid, true, None, 2)
        .await
        .expect("steady hot tail read");
    assert!(!steady.partial);
    assert_eq!(steady.revision, target_cursor);
    assert_eq!(tail_ids(&steady), vec!["u-133", "u-132"]);
    {
        let st = store.lock();
        assert!(st.event_queries.is_empty());
        // open_roost always probes room access with Headers(limit=1).
        // A hot read must not issue any additional header scan.
        assert_eq!(st.header_queries, [(1, 1)]);
        assert_eq!(st.cas_writes, 0);
        assert_eq!(st.reset_writes, 0);
    }

    server.abort();
}

#[tokio::test]
async fn next_local_tail_revision_retry_cannot_commit_a_second_event_page() {
    let ws = WorkspaceId("lw_tail_retry".to_owned());
    let sid = SessionId("s-tail-retry".to_owned());
    let (runtime, store, owner, server) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (window, _, _) = make_window(&runtime, &sid.0);
    let envelope = |n| {
        let id = format!("u-{n}");
        build_lody_message_envelope(&id, "primary", &user_turn(&id, &id, "handled"))
    };
    store.lock().push_turn(&owner, &envelope(1));
    window
        .next_roost_repair(&ws, &sid)
        .await
        .expect("healthy index");
    {
        let mut st = store.lock();
        st.event_queries.clear();
        st.cas_writes = 0;
        st.reset_writes = 0;
        for i in 2..=66 {
            st.push_turn(&owner, &envelope(i));
        }
        // Force a revision change after the 64-event CAS and before the final head check.
        st.append_after_index_commit = Some((owner, envelope(67)));
    }

    let tail = window
        .next_roost_page(&ws, &sid, true, None, 2)
        .await
        .expect("moving tail");
    assert_eq!(tail.revision, 67);
    assert_eq!(
        tail.entries[0].entry.as_ref().expect("latest")["id"],
        "u-67"
    );
    {
        let st = store.lock();
        assert_eq!(st.event_queries, [(1, 64)]);
        assert_eq!(st.cas_writes, 1);
        assert_eq!(st.reset_writes, 0);
        let key = (MC_IDX_META_TABLE.to_string(), b"state".to_vec());
        let meta: McIndexMeta = serde_json::from_slice(&st.index_tables[&key]).expect("meta");
        assert_eq!(meta.event_cursor, 65);
        assert!(tail.partial);
    }
    let hot = window
        .next_roost_page(&ws, &sid, true, None, 2)
        .await
        .expect("next request");
    assert_eq!(hot.revision, 67);
    assert!(!hot.partial);
    assert_eq!(store.lock().event_queries, [(1, 64), (65, 2)]);
    server.abort();
}

#[tokio::test]
async fn next_roost_upsert_turn_persists_bot_collab_card_idempotently_and_enforces_guards() {
    let ws = WorkspaceId("lw_bot_card".to_owned());
    let sid = SessionId("s-bot-card".to_owned());
    let (runtime, store, _owner, server) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (window, _, _) = make_window(&runtime, &sid.0);

    let req_id = "req_collab_1";
    let user_id_turn = format!("bot_collab_request_user:{req_id}");
    let card_id_turn = format!("bot_collab_request:{req_id}");
    let user_payload = json!({
        "id": user_id_turn,
        "role": "user",
        "userId": "user-1",
        "author": { "v": 1, "kind": "human", "userId": "user-1", "name": "Alice" },
        "status": "handled",
        "timestamp": "2027-01-01T00:00:00.000Z",
        "fileDiff": [],
        "items": [{
            "type": "text",
            "text": "@Bob check the deploy",
            "spans": [{ "kind": "bot", "start": 0, "end": 4, "botId": "bot-bob", "label": "Bob" }]
        }]
    });
    let card_payload = json!({
        "id": card_id_turn,
        "role": "assistant",
        "timestamp": "2027-01-01T00:00:00.001Z",
        "fileDiff": [],
        "items": [{
            "type": "system_notice",
            "name": "bot_collab_request",
            "meta": {
                "requestId": req_id,
                "direction": "outgoing",
                "toBotId": "bot-bob",
                "toBotName": "Bob",
                "toOwnerUserId": "u-bob",
                "prompt": "check the deploy",
                "createdAt": 1_767_225_600_000_u64
            }
        }]
    });

    // Foreign userId must be rejected.
    let mut forged = user_payload.clone();
    forged["userId"] = json!("u-other");
    let err = window
        .next_roost_upsert_turn(&ws, &sid, None, forged)
        .await
        .expect_err("foreign userId must fail");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // First insert creates both turns.
    let res_user = window
        .next_roost_upsert_turn(&ws, &sid, None, user_payload.clone())
        .await
        .expect("insert user turn");
    assert_eq!(
        res_user,
        NextRoostUpsertTurnResult {
            turn_id: user_id_turn.clone(),
            matched: true,
            created: true,
        }
    );
    let res_card = window
        .next_roost_upsert_turn(&ws, &sid, None, card_payload.clone())
        .await
        .expect("insert card turn");
    assert_eq!(
        res_card,
        NextRoostUpsertTurnResult {
            turn_id: card_id_turn.clone(),
            matched: true,
            created: true,
        }
    );
    let turns_after_first = store.lock().turns_oldest_first.len();
    assert_eq!(turns_after_first, 2);

    // Re-upserting identical turns is a strict zero-write no-op (no duplicates).
    let dup_user = window
        .next_roost_upsert_turn(&ws, &sid, None, user_payload.clone())
        .await
        .expect("idempotent user turn");
    assert!(!dup_user.created && dup_user.matched);
    let dup_card = window
        .next_roost_upsert_turn(&ws, &sid, None, card_payload.clone())
        .await
        .expect("idempotent card turn");
    assert!(!dup_card.created && dup_card.matched);
    assert_eq!(store.lock().turns_oldest_first.len(), turns_after_first);

    // Canonical Roost tail read sees both turns in chronological order without duplicates.
    let page = window
        .next_roost_page(&ws, &sid, true, None, 10)
        .await
        .expect("read tail page");
    assert_eq!(page.entries.len(), 2);
    assert_eq!(
        page.entries[0].entry.as_ref().expect("card")["id"],
        card_id_turn
    );
    assert_eq!(
        page.entries[1].entry.as_ref().expect("user")["id"],
        user_id_turn
    );

    // Updating the card turn updates in place rather than duplicating.
    let mut updated_card = card_payload.clone();
    updated_card["items"][0]["meta"]["toBotName"] = json!("Bob Updated");
    let upd = window
        .next_roost_upsert_turn(&ws, &sid, None, updated_card)
        .await
        .expect("update card in place");
    assert!(!upd.created && upd.matched);
    let page_after_update = window
        .next_roost_page(&ws, &sid, true, None, 10)
        .await
        .expect("read updated tail page");
    assert_eq!(page_after_update.entries.len(), 2);
    assert_eq!(
        page_after_update.entries[0].entry.as_ref().expect("card")["items"][0]["meta"]["toBotName"],
        "Bob Updated"
    );

    server.abort();

    // Encrypted workspaces fail closed as unsupported.
    let enc_ws = WorkspaceId("ws-enc-card".to_owned());
    let (enc_runtime, _enc_store, _enc_owner, enc_server) = setup_runtime(
        &enc_ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "00".repeat(32),
        },
    )
    .await;
    let (enc_window, _, _) = make_window(&enc_runtime, &sid.0);
    let enc_err = enc_window
        .next_roost_upsert_turn(&enc_ws, &sid, None, card_payload)
        .await
        .expect_err("encrypted upsertTurn must fail closed");
    assert_eq!(enc_err.kind, PortErrorKind::CapabilityUnavailable);
    enc_server.abort();
}

#[tokio::test]
async fn resolve_local_attachment_returns_authorized_item_and_fails_closed() {
    let ws = WorkspaceId("ws-att-resolve".to_owned());
    let sid = SessionId("sess-att-resolve".to_owned());
    let (runtime, store, owner_hex, server) =
        setup_runtime(&ws, WorkspaceSecurityMode::Plaintext).await;
    let (window, _, _) = make_window(&runtime, &sid.0);

    let file_path = "/tmp/synthetic/local-note.txt";
    let image_path = "/tmp/synthetic/local-shot.png";
    let dup_a = "/tmp/synthetic/dup-a.txt";
    let dup_b = "/tmp/synthetic/dup-b.txt";
    {
        let mut s = store.lock();
        s.push_turn(
            &owner_hex,
            &json!({
                "id": "u-att-1",
                "role": "user",
                "userId": "u1",
                "timestamp": "2026-12-10T00:00:00.000Z",
                "items": [
                    { "type": "text", "text": "check these" },
                    {
                        "type": "local_attachment",
                        "kind": "file",
                        "machineId": "m-local",
                        "path": file_path,
                        "fileName": "local-note.txt",
                        "mimeType": "text/plain",
                        "sizeBytes": 12
                    },
                    {
                        "type": "local_attachment",
                        "kind": "image",
                        "machineId": "m-local",
                        "path": image_path,
                        "fileName": "local-shot.png",
                        "mimeType": "image/png",
                        "sizeBytes": 70
                    },
                    {
                        "type": "local_attachment",
                        "kind": "file",
                        "machineId": "m-remote",
                        "path": dup_a,
                        "fileName": "dup.txt",
                        "mimeType": "text/plain",
                        "sizeBytes": 5
                    },
                    {
                        "type": "local_attachment",
                        "kind": "file",
                        "machineId": "m-remote",
                        "path": dup_b,
                        "fileName": "dup.txt",
                        "mimeType": "text/plain",
                        "sizeBytes": 5
                    }
                ]
            }),
        );
    }

    // Exact match with itemIndex returns the full attachment including path.
    let ok_file = window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "u-att-1",
                "itemIndex": 1,
                "kind": "file",
                "machineId": "m-local",
                "fileName": "local-note.txt",
                "mimeType": "text/plain",
                "sizeBytes": 12
            }),
        )
        .await
        .expect("resolve local file");
    assert_eq!(
        ok_file,
        json!({
            "status": "ok",
            "attachment": {
                "type": "local_attachment",
                "kind": "file",
                "machineId": "m-local",
                "path": file_path,
                "fileName": "local-note.txt",
                "mimeType": "text/plain",
                "sizeBytes": 12
            }
        })
    );

    // Unique metadata match still resolves when itemIndex shifted (e.g. a prior item was filtered).
    let ok_shifted = window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "u-att-1",
                "itemIndex": 0,
                "kind": "image",
                "machineId": "m-local",
                "fileName": "local-shot.png",
                "mimeType": "image/png",
                "sizeBytes": 70
            }),
        )
        .await
        .expect("resolve shifted local image");
    assert_eq!(ok_shifted["status"], "ok");
    assert_eq!(ok_shifted["attachment"]["path"], image_path);

    // Ambiguous duplicates without matching itemIndex fail closed.
    let ambiguous = window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "u-att-1",
                "kind": "file",
                "machineId": "m-remote",
                "fileName": "dup.txt",
                "mimeType": "text/plain",
                "sizeBytes": 5
            }),
        )
        .await
        .expect("ambiguous resolve returns unavailable");
    assert_eq!(ambiguous, json!({ "status": "unavailable" }));

    // Ambiguous duplicate WITH exact itemIndex resolves uniquely.
    let exact_dup = window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "u-att-1",
                "itemIndex": 4,
                "kind": "file",
                "machineId": "m-remote",
                "fileName": "dup.txt",
                "mimeType": "text/plain",
                "sizeBytes": 5
            }),
        )
        .await
        .expect("exact dup resolve");
    assert_eq!(exact_dup["status"], "ok");
    assert_eq!(exact_dup["attachment"]["path"], dup_b);

    // Metadata mismatch and missing turn return unavailable.
    let mismatch = window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "u-att-1",
                "itemIndex": 1,
                "kind": "file",
                "machineId": "m-local",
                "fileName": "other.txt",
                "mimeType": "text/plain",
                "sizeBytes": 12
            }),
        )
        .await
        .expect("mismatch returns unavailable");
    assert_eq!(mismatch, json!({ "status": "unavailable" }));

    let missing_turn = window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "u-missing",
                "kind": "file",
                "machineId": "m-local",
                "fileName": "local-note.txt",
                "mimeType": "text/plain",
                "sizeBytes": 12
            }),
        )
        .await
        .expect("missing turn returns unavailable");
    assert_eq!(missing_turn, json!({ "status": "unavailable" }));

    server.abort();

    // Encrypted workspaces must refuse to resolve raw local attachment paths.
    let enc_ws = WorkspaceId("ws-att-enc".to_owned());
    let (enc_runtime, _enc_store, _enc_owner, enc_server) = setup_runtime(
        &enc_ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "11".repeat(32),
        },
    )
    .await;
    let (enc_window, _, _) = make_window(&enc_runtime, &sid.0);
    let enc_res = enc_window
        .execute(
            "resolveLocalAttachment",
            json!({
                "workspaceId": enc_ws.0,
                "sessionId": sid.0,
                "turnId": "u-att-1",
                "kind": "file",
                "machineId": "m-local",
                "fileName": "local-note.txt",
                "mimeType": "text/plain",
                "sizeBytes": 12
            }),
        )
        .await;
    assert!(
        matches!(enc_res, Ok(ref v) if v["status"] == "unavailable")
            || matches!(enc_res, Err(ref e) if e.kind == PortErrorKind::CapabilityUnavailable),
        "encrypted workspace must never expose local attachment path: {enc_res:?}"
    );
    enc_server.abort();
}
