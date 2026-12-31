//! Tests for `desktop_workspace::meta` and `desktop_workspace::flock`.

use super::test_support::{
    StubControlBackend, StubHostBridge, TestAccess, spawn_duplex_repo_server, test_server_profile,
};
use super::{
    DesktopChannel, DesktopEvent, DesktopEventSink, DesktopWindow, encode_bytes, flock, meta,
};
use crate::e2ee::PlaintextStubE2eeEngine;
use crate::port::{ClientStartConfig, LodyClientPort};
use crate::rooms::{json_from_wire_value, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use lody_ports::{PortErrorKind, VirtualClock, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, EngineIdentity, FlockOp, FlockReadPage, FlockReadSelector,
    FlockRegisterClock, FlockRegisterEntry, FlockStateEntry, RemoteHealthState, RemoteStatus,
    RepoError, RoomKey, RpcResult, ServerMessage, TxId, UpdateOrigin, WireValue,
};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const OBS_1: &str = "11111111-1111-4111-8111-111111111111";
const OBS_2: &str = "22222222-2222-4222-8222-222222222222";
const OBS_3: &str = "33333333-3333-4333-8333-333333333333";

// ---------------------------------------------------------------------------
// In-memory loro-repo protocol engine
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct StoredRegister {
    key: Vec<WireValue>,
    value: WireValue,
    deleted: bool,
    clock: FlockRegisterClock,
    clock_encoded: String,
    metadata: WireValue,
}

impl StoredRegister {
    fn to_state_entry(&self) -> FlockStateEntry {
        FlockStateEntry {
            key: self.key.clone(),
            value: self.value.clone(),
            deleted: self.deleted,
        }
    }

    fn to_register_entry(&self) -> FlockRegisterEntry {
        FlockRegisterEntry {
            key: self.key.clone(),
            value: self.value.clone(),
            deleted: self.deleted,
            clock: self.clock.clone(),
            clock_encoded: self.clock_encoded.clone(),
            metadata: self.metadata.clone(),
        }
    }
}

#[derive(Default)]
struct RoomData {
    room_tx_id: u64,
    rows: BTreeMap<String, StoredRegister>,
}

struct ActiveSub {
    room: RoomKey,
    registers: bool,
}

type OnScanHook = Box<dyn FnOnce(&mut EngineState) -> Vec<ServerMessage> + Send>;

struct EngineState {
    tx_id: u64,
    clock_seq: i64,
    capabilities: Vec<String>,
    rooms: HashMap<(String, RoomKey), RoomData>,
    subs: HashMap<u64, ActiveSub>,
    subscribe_counts: HashMap<RoomKey, usize>,
    unsubscribe_count: usize,
    force_precondition_fail: usize,
    legacy_scan_failures: usize,
    baseline_scan_failures: usize,
    sync_blocked_rooms: usize,
    remote_health: RemoteHealthState,
    engine_info_calls: usize,
    engine_info_err: Option<RepoError>,
    on_next_scan: Option<OnScanHook>,
    on_next_export: Option<OnScanHook>,
}

impl EngineState {
    fn new() -> Self {
        Self {
            tx_id: 1,
            clock_seq: 1,
            capabilities: vec![
                "route_tail".to_owned(),
                "roost_v04".to_owned(),
                "roost_sync".to_owned(),
            ],
            rooms: HashMap::new(),
            subs: HashMap::new(),
            subscribe_counts: HashMap::new(),
            unsubscribe_count: 0,
            force_precondition_fail: 0,
            legacy_scan_failures: 0,
            baseline_scan_failures: 0,
            sync_blocked_rooms: 0,
            remote_health: RemoteHealthState::Current,
            engine_info_calls: 0,
            engine_info_err: None,
            on_next_scan: None,
            on_next_export: None,
        }
    }

    fn apply_ops(
        &mut self,
        namespace: &str,
        room: &RoomKey,
        ops: &[FlockOp],
        origin: UpdateOrigin,
    ) -> (TxId, TxId, Vec<ServerMessage>) {
        self.tx_id += 1;
        let tx = TxId(self.tx_id);
        let entry_room = self
            .rooms
            .entry((namespace.to_owned(), room.clone()))
            .or_default();
        let from_room_tx = TxId(entry_room.room_tx_id);
        entry_room.room_tx_id += 1;
        let room_tx = TxId(entry_room.room_tx_id);

        let mut changed_regs = Vec::new();
        for op in ops {
            self.clock_seq += 1;
            let seq = self.clock_seq;
            let clock = FlockRegisterClock {
                physical_time: 1_700_000_000_000,
                logical_counter: seq,
                peer_id: "engine-peer".to_owned(),
            };
            let clock_encoded = format!(
                "{},{},{}",
                clock.physical_time, clock.logical_counter, clock.peer_id
            );
            let reg = match op {
                FlockOp::Put { key, value } => StoredRegister {
                    key: key.clone(),
                    value: value.clone(),
                    deleted: false,
                    clock,
                    clock_encoded,
                    metadata: wire_value_from_json(&Value::Null).expect("null wire"),
                },
                FlockOp::Delete { key } => StoredRegister {
                    key: key.clone(),
                    value: wire_value_from_json(&Value::Null).expect("null wire"),
                    deleted: true,
                    clock,
                    clock_encoded,
                    metadata: wire_value_from_json(&Value::Null).expect("null wire"),
                },
            };
            let canon = serde_json::to_string(&reg.key).expect("canon key");
            entry_room.rows.insert(canon, reg.clone());
            changed_regs.push(reg);
        }

        let state_changes: Vec<FlockStateEntry> = changed_regs
            .iter()
            .map(StoredRegister::to_state_entry)
            .collect();
        let reg_changes: Vec<FlockRegisterEntry> = changed_regs
            .iter()
            .map(StoredRegister::to_register_entry)
            .collect();

        let mut pushes = Vec::new();
        for (&sub_id, sub) in &self.subs {
            if &sub.room != room {
                continue;
            }
            let payload = if sub.registers {
                serde_json::to_value(&reg_changes).expect("reg json")
            } else {
                serde_json::to_value(&state_changes).expect("state json")
            };
            pushes.push(ServerMessage::FlockChanges {
                sub_id,
                from_room_tx_id: from_room_tx,
                tx_id: tx,
                room_tx_id: room_tx,
                changes: wire_value_from_json(&payload).expect("wire changes"),
                gap: false,
                origin,
            });
        }

        (tx, room_tx, pushes)
    }

    fn export_raw_json(&self, namespace: &str, room: &RoomKey) -> (TxId, TxId, Vec<u8>) {
        let Some(data) = self.rooms.get(&(namespace.to_owned(), room.clone())) else {
            return (
                TxId(self.tx_id),
                TxId::ZERO,
                serde_json::to_vec(&json!({ "version": 0, "entries": {} })).expect("empty json"),
            );
        };
        let mut entries = Map::new();
        for (canon, reg) in &data.rows {
            let mut rec = Map::new();
            rec.insert("c".to_owned(), json!(reg.clock_encoded));
            if !reg.deleted {
                rec.insert(
                    "d".to_owned(),
                    json_from_wire_value(reg.value.clone()).expect("val"),
                );
            }
            entries.insert(canon.clone(), Value::Object(rec));
        }
        let bytes = serde_json::to_vec(&json!({ "version": 0, "entries": entries })).expect("json");
        (TxId(self.tx_id), TxId(data.room_tx_id), bytes)
    }

    fn import_bundle(
        &mut self,
        namespace: &str,
        room: &RoomKey,
        raw: &[u8],
    ) -> (TxId, TxId, Vec<ServerMessage>) {
        let parsed: Value = serde_json::from_slice(raw).expect("valid flock json payload");
        let mut ops = Vec::new();
        if let Some(entries) = parsed.get("entries").and_then(Value::as_object) {
            for (key_str, rec) in entries {
                let key_json: Vec<Value> = serde_json::from_str(key_str).expect("key json");
                let key: Vec<WireValue> = key_json
                    .iter()
                    .map(|v| wire_value_from_json(v).expect("wire key"))
                    .collect();
                if let Some(val) = rec.get("d") {
                    ops.push(FlockOp::Put {
                        key,
                        value: wire_value_from_json(val).expect("wire val"),
                    });
                } else {
                    ops.push(FlockOp::Delete { key });
                }
            }
        }
        self.apply_ops(namespace, room, &ops, UpdateOrigin::Local)
    }

    fn push_gap(&self, room: &RoomKey) -> Vec<ServerMessage> {
        let mut pushes = Vec::new();
        for (&sub_id, sub) in &self.subs {
            if &sub.room != room {
                continue;
            }
            pushes.push(ServerMessage::FlockChanges {
                sub_id,
                from_room_tx_id: TxId::ZERO,
                tx_id: TxId(self.tx_id),
                room_tx_id: TxId(self.tx_id),
                changes: wire_value_from_json(&json!([])).expect("empty"),
                gap: true,
                origin: UpdateOrigin::Remote,
            });
        }
        pushes
    }
}

/// Every start happens later than the one before it, as it does for a real process.
static STARTS: AtomicU64 = AtomicU64::new(0);

struct TestHarness {
    engine: Arc<Mutex<EngineState>>,
    push_tx: mpsc::UnboundedSender<ServerMessage>,
    runtime: Arc<LodyClientRuntime>,
    ws: WorkspaceId,
    _server: JoinHandle<()>,
}

impl TestHarness {
    async fn start(ws_id: &str) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("lody-desktop-ws-test-{}-{id}", std::process::id()));
        drop(std::fs::create_dir_all(&dir));

        let engine = Arc::new(Mutex::new(EngineState::new()));
        let eng_srv = Arc::clone(&engine);
        let mut next_sub = 1_u64;
        let duplex_srv = spawn_duplex_repo_server(512 * 1024, move |env, out_tx| {
            let (reply, extras) = handle_request(&eng_srv, &mut next_sub, env);
            drop(out_tx.send(reply));
            for extra in extras {
                drop(out_tx.send(extra));
            }
        });
        let profile = test_server_profile("inst-desktop-ws-tests", None);
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        let ws = WorkspaceId(ws_id.to_owned());

        let runtime = Arc::new(LodyClientRuntime::new(
            duplex_srv.repo_client,
            Arc::new(StubControlBackend::new(profile.clone(), "u-test")),
            Arc::new(StubHostBridge),
            e2ee,
            Arc::new(VirtualClock::new(
                1_700_000_000_000 + STARTS.fetch_add(1, Ordering::Relaxed),
            )),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir,
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        runtime
            .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .await
            .expect("attach ws");

        Self {
            engine,
            push_tx: duplex_srv.push_tx,
            runtime,
            ws,
            _server: duplex_srv.server_task,
        }
    }

    fn window(&self) -> (Arc<DesktopWindow>, mpsc::UnboundedReceiver<DesktopEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let sink: DesktopEventSink = Arc::new(move |ev| {
            drop(tx.send(ev));
        });
        (
            Arc::new(DesktopWindow::new(Arc::clone(&self.runtime), sink)),
            rx,
        )
    }

    /// A window whose account may neither read a Session nor write the workspace.
    fn window_without_access(&self) -> Arc<DesktopWindow> {
        Arc::new(DesktopWindow::with_test_access(
            Arc::clone(&self.runtime),
            Arc::new(|_| {}),
            Arc::new(TestAccess::allowing("user-1", HashSet::new(), false)),
        ))
    }

    fn push_gap(&self, room: &RoomKey) {
        let msgs = self.engine.lock().push_gap(room);
        for msg in msgs {
            drop(self.push_tx.send(msg));
        }
    }
}

fn handle_request(
    eng: &Arc<Mutex<EngineState>>,
    next_sub: &mut u64,
    env: ClientEnvelope,
) -> (ServerMessage, Vec<ServerMessage>) {
    let req_id = env.req_id;
    let mut extras = Vec::new();
    let data = match env.request {
        ClientRequest::EngineInfo => {
            let mut st = eng.lock();
            st.engine_info_calls += 1;
            if let Some(err) = st.engine_info_err.take() {
                return (ServerMessage::Err { req_id, error: err }, Vec::new());
            }
            RpcResult::EngineInfo {
                identity: EngineIdentity {
                    protocol_version: 1,
                    version: "0.1.0-test".to_owned(),
                    build: "test".to_owned(),
                    capabilities: st.capabilities.clone(),
                },
            }
        }
        ClientRequest::RegisterAuthProvider { .. } | ClientRequest::RoomInterest { .. } => {
            RpcResult::ack(TxId(eng.lock().tx_id), TxId::ZERO)
        }
        ClientRequest::EphemeralSubscribe { .. } => {
            let sub_id = *next_sub;
            *next_sub += 1;
            RpcResult::EphemeralSubscribed {
                sub_id,
                entries: Vec::new(),
            }
        }
        ClientRequest::SubscribeRemoteStatus { .. } => {
            let sub_id = *next_sub;
            *next_sub += 1;
            RpcResult::RemoteStatusSubscribed {
                sub_id,
                statuses: Vec::new(),
            }
        }
        ClientRequest::CreateRoom {
            namespace, room, ..
        } => {
            let mut st = eng.lock();
            st.rooms.entry((namespace, room)).or_default();
            RpcResult::ack(TxId(st.tx_id), TxId::ZERO)
        }
        ClientRequest::DeleteRoom { namespace, room } => {
            let mut st = eng.lock();
            st.rooms.remove(&(namespace, room));
            RpcResult::ack(TxId(st.tx_id), TxId::ZERO)
        }
        ClientRequest::DocRead { .. } => RpcResult::DocSnapshot {
            tx_id: TxId(eng.lock().tx_id),
            room_tx_id: TxId::ZERO,
            value: wire_value_from_json(&Value::Null).expect("null"),
        },
        ClientRequest::FlockSubscribeChanges {
            namespace,
            room,
            registers,
            ..
        } => {
            let sub_id = *next_sub;
            *next_sub += 1;
            let mut st = eng.lock();
            *st.subscribe_counts.entry(room.clone()).or_insert(0) += 1;
            st.subs.insert(
                sub_id,
                ActiveSub {
                    room: room.clone(),
                    registers,
                },
            );
            let room_tx = st.rooms.get(&(namespace, room)).map_or(0, |r| r.room_tx_id);
            RpcResult::Subscribed {
                sub_id,
                tx_id: TxId(st.tx_id),
                room_tx_id: TxId(room_tx),
                snapshot: wire_value_from_json(&Value::Null).expect("null"),
            }
        }
        ClientRequest::Unsubscribe { sub_id } => {
            let mut st = eng.lock();
            st.subs.remove(&sub_id);
            st.unsubscribe_count += 1;
            RpcResult::ack(TxId(st.tx_id), TxId::ZERO)
        }
        ClientRequest::FlockScanPage {
            namespace,
            room,
            query,
            ..
        } => {
            let mut st = eng.lock();
            let failures = if query.prefix.is_none() {
                &mut st.baseline_scan_failures
            } else {
                &mut st.legacy_scan_failures
            };
            if room == RoomKey::meta() && *failures > 0 {
                *failures -= 1;
                return (
                    ServerMessage::Err {
                        req_id,
                        error: RepoError::Storage("temporary read failure".into()),
                    },
                    Vec::new(),
                );
            }
            let entries: Vec<FlockStateEntry> = st
                .rooms
                .get(&(namespace.clone(), room.clone()))
                .map(|r| {
                    r.rows
                        .values()
                        .map(StoredRegister::to_state_entry)
                        .collect()
                })
                .unwrap_or_default();
            let room_tx = st.rooms.get(&(namespace, room)).map_or(0, |r| r.room_tx_id);
            let tx_id = st.tx_id;
            if let Some(hook) = st.on_next_scan.take() {
                extras.extend(hook(&mut st));
            }
            RpcResult::FlockPage {
                tx_id: TxId(tx_id),
                room_tx_id: TxId(room_tx),
                page: FlockReadPage {
                    entries,
                    cursor: None,
                    eof: true,
                    examined_rows: 0,
                    examined_bytes: 0,
                },
            }
        }
        ClientRequest::FlockReadMany {
            namespace,
            room,
            selectors,
            ..
        } => {
            let st = eng.lock();
            let room_data = st.rooms.get(&(namespace, room));
            let room_tx = room_data.map_or(0, |r| r.room_tx_id);
            let mut results = Vec::with_capacity(selectors.len());
            for sel in selectors {
                let matched: Vec<FlockStateEntry> = match (room_data, sel) {
                    (Some(data), FlockReadSelector::Key { key }) => {
                        let canon = serde_json::to_string(&key).expect("key");
                        data.rows
                            .get(&canon)
                            .map(|r| vec![r.to_state_entry()])
                            .unwrap_or_default()
                    }
                    (Some(data), FlockReadSelector::Prefix { prefix }) => data
                        .rows
                        .values()
                        .filter(|r| r.key.starts_with(&prefix))
                        .map(StoredRegister::to_state_entry)
                        .collect(),
                    (None, _) => Vec::new(),
                };
                results.push(matched);
            }
            RpcResult::FlockReadMany {
                tx_id: TxId(st.tx_id),
                room_tx_id: TxId(room_tx),
                results,
                read_set: room_tx.to_string(),
            }
        }
        ClientRequest::FlockBatchConditional {
            namespace,
            room,
            ops,
            read_set,
            ..
        } => {
            let mut st = eng.lock();
            if st.force_precondition_fail > 0 {
                st.force_precondition_fail -= 1;
                return (
                    ServerMessage::Err {
                        req_id,
                        error: RepoError::PreconditionFailed {
                            expected: TxId(0),
                            actual: TxId(1),
                        },
                    },
                    Vec::new(),
                );
            }
            let current_tx = st
                .rooms
                .get(&(namespace.clone(), room.clone()))
                .map_or(0, |r| r.room_tx_id);
            if read_set != current_tx.to_string() {
                return (
                    ServerMessage::Err {
                        req_id,
                        error: RepoError::PreconditionFailed {
                            expected: TxId(read_set.parse::<u64>().unwrap_or(0)),
                            actual: TxId(current_tx),
                        },
                    },
                    Vec::new(),
                );
            }
            let (tx, room_tx, pushes) = st.apply_ops(&namespace, &room, &ops, UpdateOrigin::Local);
            extras.extend(pushes);
            RpcResult::ack(tx, room_tx)
        }
        ClientRequest::FlockReadRegisters { namespace, room } => {
            let st = eng.lock();
            let room_data = st.rooms.get(&(namespace, room));
            let room_tx = room_data.map_or(0, |r| r.room_tx_id);
            let registers = room_data
                .map(|r| {
                    r.rows
                        .values()
                        .map(StoredRegister::to_register_entry)
                        .collect()
                })
                .unwrap_or_default();
            RpcResult::FlockRegisters {
                tx_id: TxId(st.tx_id),
                room_tx_id: TxId(room_tx),
                complete: true,
                registers,
            }
        }
        ClientRequest::FlockExportRaw { namespace, room } => {
            let mut st = eng.lock();
            let (tx, room_tx, bytes) = st.export_raw_json(&namespace, &room);
            if let Some(hook) = st.on_next_export.take() {
                extras.extend(hook(&mut st));
            }
            RpcResult::RawBytes {
                tx_id: tx,
                room_tx_id: room_tx,
                bytes_b64: BASE64.encode(bytes),
            }
        }
        ClientRequest::ImportRoomState {
            namespace,
            room,
            snapshot_b64,
            updates_b64,
            ..
        } => {
            let mut st = eng.lock();
            let mut last = (TxId(st.tx_id), TxId::ZERO);
            if let Some(b64) = snapshot_b64 {
                let raw = BASE64.decode(b64).expect("decode snapshot");
                let (tx, rtx, pushes) = st.import_bundle(&namespace, &room, &raw);
                last = (tx, rtx);
                extras.extend(pushes);
            }
            for b64 in updates_b64 {
                let raw = BASE64.decode(b64).expect("decode update");
                let (tx, rtx, pushes) = st.import_bundle(&namespace, &room, &raw);
                last = (tx, rtx);
                extras.extend(pushes);
            }
            RpcResult::ack(last.0, last.1)
        }
        ClientRequest::SyncRooms { .. } => {
            let st = eng.lock();
            RpcResult::SyncReport {
                tx_id: TxId(st.tx_id),
                pushed_frames: 0,
                pulled_frames: 1,
                blocked_rooms: st.sync_blocked_rooms,
                receiving_held: false,
            }
        }
        ClientRequest::GetRemoteStatus {
            namespace,
            remote_id,
        } => {
            let st = eng.lock();
            RpcResult::RemoteStatusSnapshot {
                statuses: vec![RemoteStatus {
                    namespace,
                    remote_id: remote_id.unwrap_or_else(|| "default".to_owned()),
                    health: st.remote_health,
                    paused: false,
                    pending_outbox: 0,
                    unsealed_outbox: 0,
                    sealed_outbox: 0,
                    blocked_rooms: Vec::new(),
                    last_error: None,
                    upload_failures: Vec::new(),
                }],
            }
        }
        other => {
            return (
                ServerMessage::Err {
                    req_id,
                    error: RepoError::Unsupported(format!("unhandled test request: {other:?}")),
                },
                Vec::new(),
            );
        }
    };
    (ServerMessage::Ok { req_id, data }, extras)
}

async fn recv_event(rx: &mut mpsc::UnboundedReceiver<DesktopEvent>) -> DesktopEvent {
    tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("timed out waiting for desktop event")
        .expect("event channel closed")
}

// ---------------------------------------------------------------------------
// Meta tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn meta_available_owns_today_pages_and_roost_supported() {
    let h = TestHarness::start("ws-meta-caps").await;
    let (win, _rx) = h.window();

    assert_eq!(
        win.execute("available", json!({ "workspaceId": "ws-meta-caps" }))
            .await
            .unwrap(),
        json!(true)
    );
    // A workspace that cannot be opened is an error, so the page never falls back to its own copy.
    win.execute("available", json!({ "workspaceId": "ws-other" }))
        .await
        .expect_err("unverified workspace");
    assert_eq!(
        win.execute("ownsTodayPages", json!({ "workspaceId": "ws-meta-caps" }))
            .await
            .unwrap(),
        json!(true)
    );
    assert_eq!(
        win.execute("roostSupported", json!({ "workspaceId": "ws-meta-caps" }))
            .await
            .unwrap(),
        json!(true)
    );

    // Repeated calls across windows reuse the cached EngineIdentity (single EngineInfo RPC).
    let (win2, _rx2) = h.window();
    h.engine.lock().capabilities = vec!["route_tail".to_owned()];
    assert_eq!(
        win2.execute("roostSupported", json!({ "workspaceId": "ws-meta-caps" }))
            .await
            .unwrap(),
        json!(true)
    );
    assert_eq!(
        win2.execute("ownsTodayPages", json!({ "workspaceId": "ws-meta-caps" }))
            .await
            .unwrap(),
        json!(true)
    );
    assert_eq!(h.engine.lock().engine_info_calls, 1);

    // Unattached workspace fails ownsTodayPages and roostSupported.
    let err = win
        .execute("roostSupported", json!({ "workspaceId": "ws-other" }))
        .await
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Unavailable);

    // Fresh runtime: errors (transient or Unsupported) are never cached.
    let h2 = TestHarness::start("ws-meta-caps-retry").await;
    let (win_r, _rx_r) = h2.window();
    h2.engine.lock().capabilities = vec!["route_tail".to_owned()];
    h2.engine.lock().engine_info_err = Some(RepoError::Storage("transient".to_owned()));
    assert!(
        win_r
            .execute(
                "ownsTodayPages",
                json!({ "workspaceId": "ws-meta-caps-retry" })
            )
            .await
            .is_err()
    );
    h2.engine.lock().engine_info_err = Some(RepoError::Unsupported("old engine".to_owned()));
    assert_eq!(
        win_r
            .execute(
                "roostSupported",
                json!({ "workspaceId": "ws-meta-caps-retry" })
            )
            .await
            .unwrap(),
        json!(false)
    );
    h2.engine.lock().engine_info_err = Some(RepoError::Unsupported("old engine".to_owned()));
    assert!(
        win_r
            .execute(
                "ownsTodayPages",
                json!({ "workspaceId": "ws-meta-caps-retry" })
            )
            .await
            .is_err()
    );
    assert_eq!(
        win_r
            .execute(
                "roostSupported",
                json!({ "workspaceId": "ws-meta-caps-retry" })
            )
            .await
            .unwrap(),
        json!(false)
    );
    assert_eq!(h2.engine.lock().engine_info_calls, 4);
    // Subsequent call hits the now-cached successful EngineIdentity.
    assert_eq!(
        win_r
            .execute(
                "ownsTodayPages",
                json!({ "workspaceId": "ws-meta-caps-retry" })
            )
            .await
            .unwrap(),
        json!(true)
    );
    assert_eq!(h2.engine.lock().engine_info_calls, 4);
}

#[tokio::test]
async fn meta_zero_subscriber_delta_advances_revision_and_deletes_session_doc() {
    let h = TestHarness::start("ws-meta-nosub").await;
    let (win, _rx) = h.window();

    // Open and immediately release so SharedWorkspaceMeta can be tested with 0 subscribers.
    let obs_snap = win
        .execute(
            "open",
            json!({ "workspaceId": "ws-meta-nosub", "observationId": OBS_1 }),
        )
        .await
        .unwrap();
    let rev0 = obs_snap["revision"].as_u64().unwrap();

    // Commit a session doc while window is open.
    win.execute(
        "commit",
        json!({
            "workspaceId": "ws-meta-nosub",
            "command": {
                "kind": "upsert-doc",
                "docId": "session-s-nosub",
                "patch": { "title": "Hello" },
            }
        }),
    )
    .await
    .unwrap();

    // Hold an Arc to SharedWorkspaceMeta across releasing the only subscriber.
    let shared = meta::existing_shared_meta_for_test(&h.runtime, &h.ws).expect("shared meta");
    assert_eq!(meta::subscriber_count_for_test(&shared), 1);
    win.execute("release", json!({ "observationId": OBS_1 }))
        .await
        .unwrap();
    meta::wait_last_receiver_closed_for_test(&shared).await;
    assert_eq!(meta::subscriber_count_for_test(&shared), 0);

    // Apply a remote delete delta while there are 0 subscribers.
    let rev_before = meta::revision_for_test(&shared);
    let pushes = {
        let mut st = h.engine.lock();
        let (_, _, pushes) = st.apply_ops(
            "ws-meta-nosub",
            &RoomKey::meta(),
            &[FlockOp::Put {
                key: vec![
                    wire_value_from_json(&json!("e")).unwrap(),
                    wire_value_from_json(&json!("session-s-nosub")).unwrap(),
                ],
                value: wire_value_from_json(&json!(false)).unwrap(),
            }],
            UpdateOrigin::Remote,
        );
        pushes
    };
    for msg in pushes {
        drop(h.push_tx.send(msg));
    }

    // Revision advances and projection reflects deletion even with zero subscribers.
    tokio::time::timeout(
        Duration::from_secs(2),
        meta::wait_revision_gt_for_test(&shared, rev_before),
    )
    .await
    .expect("timed out waiting for zero-sub delta");
    assert!(rev_before >= rev0);

    // Re-subscribing sees the updated deleted state from projection.
    let snap2 = win
        .execute(
            "open",
            json!({ "workspaceId": "ws-meta-nosub", "observationId": OBS_2 }),
        )
        .await
        .unwrap();
    let docs = snap2["docs"].as_array().unwrap();
    let row = docs
        .iter()
        .find(|d| d["docId"] == "session-s-nosub")
        .expect("session row present");
    assert_eq!(row["deleted"], json!(true));
    assert_eq!(meta::subscriber_count_for_test(&shared), 1);
}

#[tokio::test]
async fn meta_two_windows_share_projection_commit_delivers_and_release_stops_events() {
    let h = TestHarness::start("ws-meta-two").await;
    let (win_a, mut rx_a) = h.window();
    let (win_b, mut rx_b) = h.window();

    let snap_a = win_a
        .execute(
            "open",
            json!({ "workspaceId": "ws-meta-two", "observationId": OBS_1 }),
        )
        .await
        .unwrap();
    let meta_subs_after_a = h
        .engine
        .lock()
        .subscribe_counts
        .get(&RoomKey::meta())
        .copied()
        .unwrap_or(0);
    let snap_b = win_b
        .execute(
            "open",
            json!({ "workspaceId": "ws-meta-two", "observationId": OBS_2 }),
        )
        .await
        .unwrap();
    assert_eq!(snap_a["docs"], json!([]));
    assert_eq!(snap_a["flockDocs"], json!([]));
    assert_eq!(snap_b["revision"], snap_a["revision"]);

    // Shared per-workspace projection: window B reuses window A's Meta subscription.
    assert!(meta_subs_after_a >= 1);
    assert_eq!(
        h.engine
            .lock()
            .subscribe_counts
            .get(&RoomKey::meta())
            .copied()
            .unwrap_or(0),
        meta_subs_after_a
    );

    let denied = h
        .window_without_access()
        .execute(
            "commit",
            json!({
                "workspaceId": "ws-meta-two",
                "command": { "kind": "ensure-doc", "docId": "session-1" }
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(denied.kind, PortErrorKind::Forbidden);
    assert_eq!(denied.message, "native_doc_write_denied");

    // Commit from window A's runtime -> reaches BOTH windows with exact TS wire shape.
    let receipt = meta::commit_for_test(
        &h.runtime,
        &h.ws,
        json!({
            "kind": "upsert-doc",
            "docId": "session-1",
            "patch": { "title": "Hello", "count": 3 }
        }),
    )
    .await
    .unwrap();
    assert_eq!(receipt["outcome"], json!("committed"));
    let rev = receipt["revision"].as_u64().unwrap();

    let ev_a = recv_event(&mut rx_a).await;
    let ev_b = recv_event(&mut rx_b).await;
    assert_eq!(ev_a.channel, DesktopChannel::Update);
    assert_eq!(ev_b.channel, DesktopChannel::Update);
    assert_eq!(ev_a.payload["observationId"], json!(OBS_1));
    assert_eq!(ev_b.payload["observationId"], json!(OBS_2));
    assert_eq!(ev_b.payload["update"]["kind"], json!("changes"));
    assert_eq!(ev_b.payload["update"]["by"], json!("local"));
    assert_eq!(ev_b.payload["update"]["changes"]["revision"], json!(rev));
    assert_eq!(
        ev_b.payload["update"]["changes"]["docs"],
        json!([{ "docId": "session-1", "deleted": false, "meta": { "title": "Hello", "count": 3 } }])
    );
    assert_eq!(
        ev_b.payload["update"]["changes"]["removedDocIds"],
        json!([])
    );

    // Ensure flock with expiresAtMs.
    let _ = meta::commit_for_test(
        &h.runtime,
        &h.ws,
        json!({
            "kind": "ensure-flock",
            "flockDocId": "ws-meta-two:fi:1",
            "expiresAtMs": 1_800_000_000_000_u64
        }),
    )
    .await
    .unwrap();
    let _ = recv_event(&mut rx_a).await;
    let ev_b_flock = recv_event(&mut rx_b).await;
    assert_eq!(
        ev_b_flock.payload["update"]["changes"]["flockDocs"],
        json!([{
            "flockDocId": "ws-meta-two:fi:1",
            "deleted": false,
            "expiresAtMs": 1_800_000_000_000_u64
        }])
    );

    // Release window A's observation -> window A gets nothing, window B still receives commits.
    win_a
        .execute("release", json!({ "observationId": OBS_1 }))
        .await
        .unwrap();
    let _ = meta::commit_for_test(
        &h.runtime,
        &h.ws,
        json!({ "kind": "delete-doc", "docId": "session-1" }),
    )
    .await
    .unwrap();
    let ev_b_del = recv_event(&mut rx_b).await;
    assert_eq!(
        ev_b_del.payload["update"]["changes"]["docs"],
        json!([{ "docId": "session-1", "deleted": true, "meta": { "title": "Hello", "count": 3 } }])
    );
    tokio::task::yield_now().await;
    assert!(
        rx_a.try_recv().is_err(),
        "released observation must receive no further events"
    );

    // Gap / reset emits a fresh snapshot with by: "live".
    h.push_gap(&RoomKey::meta());
    let ev_b_snap = recv_event(&mut rx_b).await;
    assert_eq!(ev_b_snap.payload["update"]["kind"], json!("snapshot"));
    assert_eq!(ev_b_snap.payload["update"]["by"], json!("live"));
    assert!(ev_b_snap.payload["update"]["snapshot"]["docs"].is_array());

    // Release last window -> shared projection drops and unsubscribes.
    win_b
        .execute("release", json!({ "observationId": OBS_2 }))
        .await
        .unwrap();
}

#[tokio::test(start_paused = true)]
async fn meta_resync_recovers_after_scan_errors_and_delivers_subsequent_edits() {
    let h = TestHarness::start("ws-resync").await;
    let (win, mut rx) = h.window();
    win.execute(
        "open",
        json!({ "workspaceId": h.ws.0, "observationId": OBS_1 }),
    )
    .await
    .unwrap();

    // A missed remote write must appear in the replacement snapshot, even if
    // the legacy scan fails both during resync and on the first retry.
    {
        let mut st = h.engine.lock();
        let _ = st.apply_ops(
            &h.ws.0,
            &RoomKey::meta(),
            &[
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("e")).unwrap(),
                        wire_value_from_json(&json!("session-1")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!(true)).unwrap(),
                },
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("m")).unwrap(),
                        wire_value_from_json(&json!("session-1")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!({ "userId": "owner" })).unwrap(),
                },
            ],
            UpdateOrigin::Remote,
        );
        st.legacy_scan_failures = 2;
    }
    h.push_gap(&RoomKey::meta());
    let snapshot = recv_event(&mut rx).await;
    assert_eq!(h.engine.lock().legacy_scan_failures, 0);
    assert_eq!(
        snapshot.payload["update"]["snapshot"]["docs"][0]["meta"]["userId"],
        "owner"
    );

    let receipt = tokio::time::timeout(
        Duration::from_secs(3),
        meta::commit_for_test(
            &h.runtime,
            &h.ws,
            json!({ "kind": "upsert-doc", "docId": "session-1", "patch": { "title": "Updated" } }),
        ),
    )
    .await
    .expect("commit visibility")
    .unwrap();
    assert_eq!(receipt["outcome"], "committed");
    let edit = recv_event(&mut rx).await;
    assert_eq!(
        edit.payload["update"]["changes"]["docs"][0]["meta"],
        json!({ "userId": "owner", "title": "Updated" })
    );

    // A storage failure in the client's own baseline scan ends the event stream.
    // The same window must still receive a complete replacement snapshot.
    h.engine.lock().baseline_scan_failures = 1;
    h.push_gap(&RoomKey::meta());
    let recovered = recv_event(&mut rx).await;
    assert_eq!(h.engine.lock().baseline_scan_failures, 0);
    assert_eq!(
        recovered.payload["update"]["snapshot"]["docs"][0]["meta"],
        json!({ "userId": "owner", "title": "Updated" })
    );
}

#[tokio::test]
async fn a_cleared_field_is_removed_from_the_session_row() {
    let h = TestHarness::start("ws-meta-clear").await;
    let commit = |command: Value| meta::commit_for_test(&h.runtime, &h.ws, command);
    commit(json!({
        "kind": "upsert-doc",
        "docId": "session-1",
        "patch": { "title": "Kept", "snoozedUntil": 5, "settledAt": 6 }
    }))
    .await
    .unwrap();
    commit(json!({
        "kind": "upsert-doc",
        "docId": "session-1",
        "patch": { "focusRestoredAt": 7 },
        "clear": ["snoozedUntil", "settledAt", "neverSet"]
    }))
    .await
    .unwrap();

    let (win, _rx) = h.window();
    let open = json!({ "workspaceId": "ws-meta-clear", "observationId": OBS_1 });
    let snapshot = win.execute("open", open).await.unwrap();
    assert_eq!(
        snapshot["docs"][0]["meta"],
        json!({ "title": "Kept", "focusRestoredAt": 7 })
    );
}

#[tokio::test]
async fn meta_snapshot_after_a_restart_is_newer_than_what_an_open_page_already_has() {
    let open = json!({ "workspaceId": "ws-meta-restart", "observationId": OBS_1 });
    let mut before = 0;
    for title in ["one", "two", "three"] {
        let h = TestHarness::start("ws-meta-restart").await;
        let (win, _rx) = h.window();
        let snapshot = win.execute("open", open.clone()).await.unwrap();
        assert!(snapshot["revision"].as_u64().unwrap() > before);
        let command =
            json!({ "kind": "upsert-doc", "docId": "session-1", "patch": { "title": title } });
        let receipt = meta::commit_for_test(&h.runtime, &h.ws, command)
            .await
            .unwrap();
        before = receipt["revision"].as_u64().unwrap();
    }
}

#[tokio::test]
async fn meta_snapshot_plus_changes_matches_final_state_under_writes_during_open() {
    let h = TestHarness::start("ws-meta-race").await;
    let (win, mut rx) = h.window();

    // Seed initial doc before open.
    let _ = meta::commit_for_test(
        &h.runtime,
        &h.ws,
        json!({
            "kind": "upsert-doc",
            "docId": "session-init",
            "patch": { "title": "Initial" }
        }),
    )
    .await
    .unwrap();

    // Inject a concurrent write while `open`'s baseline FlockScanPage is in flight.
    h.engine.lock().on_next_scan = Some(Box::new(|st| {
        let (_, _, pushes) = st.apply_ops(
            "ws-meta-race",
            &RoomKey::meta(),
            &[
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("e")).unwrap(),
                        wire_value_from_json(&json!("session-race")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!(true)).unwrap(),
                },
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("m")).unwrap(),
                        wire_value_from_json(&json!("session-race")).unwrap(),
                        wire_value_from_json(&json!("title")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!("Raced")).unwrap(),
                },
            ],
            UpdateOrigin::Remote,
        );
        pushes
    }));

    let snap = win
        .execute(
            "open",
            json!({ "workspaceId": "ws-meta-race", "observationId": OBS_1 }),
        )
        .await
        .unwrap();

    // Commit another write right after open.
    let _ = meta::commit_for_test(
        &h.runtime,
        &h.ws,
        json!({
            "kind": "upsert-doc",
            "docId": "session-after",
            "patch": { "title": "After" }
        }),
    )
    .await
    .unwrap();

    // Reconstruct client view from snapshot + all pushed changes.
    let mut docs = BTreeMap::<String, Value>::new();
    for row in snap["docs"].as_array().unwrap() {
        docs.insert(row["docId"].as_str().unwrap().to_owned(), row.clone());
    }
    while !docs.contains_key("session-after") || !docs.contains_key("session-race") {
        let ev = recv_event(&mut rx).await;
        let update = &ev.payload["update"];
        if update["kind"] == "snapshot" {
            docs.clear();
            for row in update["snapshot"]["docs"].as_array().unwrap() {
                docs.insert(row["docId"].as_str().unwrap().to_owned(), row.clone());
            }
        } else if update["kind"] == "changes" {
            for row in update["changes"]["docs"].as_array().unwrap() {
                docs.insert(row["docId"].as_str().unwrap().to_owned(), row.clone());
            }
            for id in update["changes"]["removedDocIds"].as_array().unwrap() {
                docs.remove(id.as_str().unwrap());
            }
        }
    }

    assert_eq!(docs["session-init"]["meta"]["title"], json!("Initial"));
    assert_eq!(docs["session-race"]["meta"]["title"], json!("Raced"));
    assert_eq!(docs["session-after"]["meta"]["title"], json!("After"));
    assert_eq!(docs.len(), 3);
}

#[tokio::test]
async fn meta_commit_returns_not_committed_on_exhausted_conflicts() {
    let h = TestHarness::start("ws-meta-conflict").await;
    h.engine.lock().force_precondition_fail = 10;

    let res = meta::commit_for_test(
        &h.runtime,
        &h.ws,
        json!({ "kind": "ensure-doc", "docId": "session-x" }),
    )
    .await
    .unwrap();
    assert_eq!(
        res,
        json!({ "outcome": "not-committed", "reason": "native_meta_conflict" })
    );
}

// ---------------------------------------------------------------------------
// Flock & File Index tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn flock_two_windows_commit_observe_release_and_wire_shape() {
    let h = TestHarness::start("ws-flock").await;
    let (win_a, mut rx_a) = h.window();
    let (win_b, _rx_b) = h.window();
    let flock_id = "ws-flock:wf:workspace";

    // Opening a file index via openFlockDoc is refused.
    let fi_err = win_a
        .execute(
            "openFlockDoc",
            json!({
                "workspaceId": "ws-flock",
                "flockDocId": "ws-flock:fi:s1",
                "observationId": OBS_1
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(fi_err.kind, PortErrorKind::Forbidden);
    assert_eq!(fi_err.message, "native_meta_scope_denied");

    // Window A opens workspace flock.
    let res = win_a
        .execute(
            "openFlockDoc",
            json!({
                "workspaceId": "ws-flock",
                "flockDocId": flock_id,
                "observationId": OBS_1
            }),
        )
        .await
        .unwrap();
    assert_eq!(res, Value::Null);

    let first = recv_event(&mut rx_a).await;
    assert_eq!(first.channel, DesktopChannel::Flock);
    assert_eq!(first.payload["observationId"], json!(OBS_1));
    assert_eq!(first.payload["event"]["kind"], json!("snapshot"));
    let file_b64 = first.payload["event"]["file"]["$bytes"]
        .as_str()
        .expect("snapshot file encoded as $bytes");
    let decoded: Value = serde_json::from_slice(&BASE64.decode(file_b64).unwrap()).unwrap();
    assert_eq!(decoded["version"], json!(0));

    // A shared Flock needs the workspace write role.
    let denied = h
        .window_without_access()
        .execute(
            "commitFlockDoc",
            json!({
                "workspaceId": "ws-flock",
                "flockDocId": flock_id,
                "payloads": [encode_bytes(br#"{"version":0,"entries":{}}"#)]
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(denied.kind, PortErrorKind::Forbidden);

    // Device-local shortcut ledger commit is allowed without workspace write role.
    let local_ledger = "shortcut-local:ws-flock:user-1";
    let ok_local = win_b
        .execute(
            "commitFlockDoc",
            json!({
                "workspaceId": "ws-flock",
                "flockDocId": local_ledger,
                "payloads": [encode_bytes(br#"{"version":0,"entries":{"[\"k\"]":{"c":"1,0,p","d":1}}}"#)]
            }),
        )
        .await
        .unwrap();
    assert_eq!(ok_local, Value::Null);

    // Commit from window B to workspace flock reaches window A with exact TS FlockRegisterEntry shape.
    let bundle = serde_json::to_vec(&json!({
        "version": 0,
        "entries": {
            "[\"project\",\"p1\"]": { "c": "1,0,peer", "d": { "name": "Alpha" } }
        }
    }))
    .unwrap();
    flock::commit_flock_for_test(&h.runtime, &h.ws, flock_id, vec![bundle])
        .await
        .unwrap();

    let delta = recv_event(&mut rx_a).await;
    assert_eq!(delta.channel, DesktopChannel::Flock);
    assert_eq!(delta.payload["event"]["kind"], json!("changes"));
    let regs = delta.payload["event"]["registers"].as_array().unwrap();
    assert_eq!(regs.len(), 1);
    assert_eq!(regs[0]["key"], json!(["project", "p1"]));
    assert_eq!(regs[0]["value"], json!({ "name": "Alpha" }));
    assert_eq!(regs[0]["deleted"], json!(false));
    assert!(regs[0]["clock"]["physicalTime"].is_i64());
    assert!(regs[0]["clock"]["logicalCounter"].is_i64());
    assert!(regs[0]["clock"]["peerId"].is_string());
    assert!(regs[0]["clockEncoded"].is_string());
    assert_eq!(regs[0]["metadata"], Value::Null);

    // Gap emits invalidated followed by fresh snapshot.
    h.push_gap(&RoomKey::flock(flock_id));
    let inv = recv_event(&mut rx_a).await;
    assert_eq!(inv.payload["event"], json!({ "kind": "invalidated" }));
    let resnap = recv_event(&mut rx_a).await;
    assert_eq!(resnap.payload["event"]["kind"], json!("snapshot"));
    assert!(resnap.payload["event"]["file"]["$bytes"].is_string());

    // Release stops further delivery.
    win_a
        .execute("release", json!({ "observationId": OBS_1 }))
        .await
        .unwrap();
    let bundle2 = serde_json::to_vec(&json!({
        "version": 0,
        "entries": {
            "[\"project\",\"p2\"]": { "c": "2,0,peer", "d": { "name": "Beta" } }
        }
    }))
    .unwrap();
    flock::commit_flock_for_test(&h.runtime, &h.ws, flock_id, vec![bundle2])
        .await
        .unwrap();
    tokio::task::yield_now().await;
    assert!(
        rx_a.try_recv().is_err(),
        "released flock observation must receive nothing"
    );
}

#[tokio::test]
async fn flock_snapshot_plus_changes_matches_final_state_under_writes_during_open() {
    let h = TestHarness::start("ws-flock-race").await;
    let (win, mut rx) = h.window();
    let flock_id = "ws-flock-race:sr";

    // Inject a write right as FlockExportRaw completes during openFlockDoc.
    h.engine.lock().on_next_export = Some(Box::new(|st| {
        let (_, _, pushes) = st.apply_ops(
            "ws-flock-race",
            &RoomKey::flock("ws-flock-race:sr"),
            &[FlockOp::Put {
                key: vec![wire_value_from_json(&json!("sched-race")).unwrap()],
                value: wire_value_from_json(&json!({ "enabled": true })).unwrap(),
            }],
            UpdateOrigin::Remote,
        );
        pushes
    }));

    win.execute(
        "openFlockDoc",
        json!({
            "workspaceId": "ws-flock-race",
            "flockDocId": flock_id,
            "observationId": OBS_2
        }),
    )
    .await
    .unwrap();

    let mut state = BTreeMap::<String, Value>::new();
    let snap_ev = recv_event(&mut rx).await;
    assert_eq!(snap_ev.payload["event"]["kind"], json!("snapshot"));
    let raw = BASE64
        .decode(snap_ev.payload["event"]["file"]["$bytes"].as_str().unwrap())
        .unwrap();
    let parsed: Value = serde_json::from_slice(&raw).unwrap();
    for (k, v) in parsed["entries"].as_object().unwrap() {
        if let Some(d) = v.get("d") {
            state.insert(k.clone(), d.clone());
        }
    }

    // Apply delta from the raced write.
    let delta_ev = recv_event(&mut rx).await;
    assert_eq!(delta_ev.payload["event"]["kind"], json!("changes"));
    for reg in delta_ev.payload["event"]["registers"].as_array().unwrap() {
        let k = serde_json::to_string(&reg["key"]).unwrap();
        if reg["deleted"].as_bool().unwrap() {
            state.remove(&k);
        } else {
            state.insert(k, reg["value"].clone());
        }
    }

    assert_eq!(
        state.get("[\"sched-race\"]"),
        Some(&json!({ "enabled": true }))
    );
}

#[tokio::test]
async fn file_index_access_observe_changes_and_release() {
    let h = TestHarness::start("ws-fi").await;
    let (win, mut rx) = h.window();
    let fi_room = "ws-fi:fi:sess-9";

    // Non-file-index room refused.
    let bad = win
        .execute(
            "observeFileIndex",
            json!({
                "workspaceId": "ws-fi",
                "flockDocId": "ws-fi:wf:workspace",
                "observationId": OBS_3
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(bad.kind, PortErrorKind::Forbidden);
    assert_eq!(bad.message, "native_meta_scope_denied");

    // A file index is as readable as its Session.
    let denied = h
        .window_without_access()
        .execute(
            "observeFileIndex",
            json!({
                "workspaceId": "ws-fi",
                "flockDocId": fi_room,
                "observationId": OBS_3
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(denied.kind, PortErrorKind::Forbidden);
    assert_eq!(denied.message, "native_doc_read_denied");

    // Direct inner observation delivers snapshot, changes, invalidated, and stops on release.
    flock::observe_file_index_for_test(&win, &h.ws, fi_room, OBS_3)
        .await
        .unwrap();
    let snap = recv_event(&mut rx).await;
    assert_eq!(snap.channel, DesktopChannel::FileIndex);
    assert_eq!(snap.payload["observationId"], json!(OBS_3));
    assert_eq!(
        snap.payload["event"],
        json!({ "kind": "snapshot", "entries": [] })
    );

    // Daemon writes a file index entry.
    let pushes = {
        let mut st = h.engine.lock();
        let (_, _, pushes) = st.apply_ops(
            "ws-fi",
            &RoomKey::flock(fi_room),
            &[FlockOp::Put {
                key: vec![
                    wire_value_from_json(&json!("f")).unwrap(),
                    wire_value_from_json(&json!("src/main.rs")).unwrap(),
                ],
                value: wire_value_from_json(&json!({ "hash": "abc" })).unwrap(),
            }],
            UpdateOrigin::Remote,
        );
        pushes
    };
    for msg in pushes {
        drop(h.push_tx.send(msg));
    }

    let ch = recv_event(&mut rx).await;
    assert_eq!(
        ch.payload["event"],
        json!({
            "kind": "changes",
            "entries": [{
                "key": ["f", "src/main.rs"],
                "value": { "hash": "abc" },
                "deleted": false
            }]
        })
    );

    win.execute("release", json!({ "observationId": OBS_3 }))
        .await
        .unwrap();
    let pushes2 = {
        let mut st = h.engine.lock();
        let (_, _, pushes) = st.apply_ops(
            "ws-fi",
            &RoomKey::flock(fi_room),
            &[FlockOp::Delete {
                key: vec![
                    wire_value_from_json(&json!("f")).unwrap(),
                    wire_value_from_json(&json!("src/main.rs")).unwrap(),
                ],
            }],
            UpdateOrigin::Remote,
        );
        pushes
    };
    for msg in pushes2 {
        drop(h.push_tx.send(msg));
    }
    tokio::task::yield_now().await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn sync_shortcut_room_and_wait_for_content_remote() {
    let h = TestHarness::start("ws-sc").await;
    let (win, _rx) = h.window();

    // Non-shortcut flock rejected.
    let err = win
        .execute(
            "syncShortcutRoom",
            json!({
                "workspaceId": "ws-sc",
                "room": { "kind": "flock", "id": "ws-sc:wf:workspace" }
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // Valid shortcut flock & doc succeed.
    assert_eq!(
        win.execute(
            "syncShortcutRoom",
            json!({
                "workspaceId": "ws-sc",
                "room": { "kind": "flock", "id": "ws-sc:shortcut-index" }
            }),
        )
        .await
        .unwrap(),
        json!(true)
    );
    assert_eq!(
        win.execute(
            "syncShortcutRoom",
            json!({
                "workspaceId": "ws-sc",
                "room": { "kind": "loro_doc", "id": "ws-sc:shortcut:body1" }
            }),
        )
        .await
        .unwrap(),
        json!(true)
    );

    // Blocked room returns false.
    h.engine.lock().sync_blocked_rooms = 1;
    assert_eq!(
        win.execute(
            "syncShortcutRoom",
            json!({
                "workspaceId": "ws-sc",
                "room": { "kind": "flock", "id": "ws-sc:shortcut-index" }
            }),
        )
        .await
        .unwrap(),
        json!(false)
    );

    // waitForContentRemote returns true when Current, false on timeout when Paused.
    assert_eq!(
        win.execute(
            "waitForContentRemote",
            json!({ "workspaceId": "ws-sc", "timeoutMs": 500 })
        )
        .await
        .unwrap(),
        json!(true)
    );
    h.engine.lock().remote_health = RemoteHealthState::Paused;
    assert_eq!(
        win.execute(
            "waitForContentRemote",
            json!({ "workspaceId": "ws-sc", "timeoutMs": 50 })
        )
        .await
        .unwrap(),
        json!(false)
    );
}

#[test]
fn room_id_classifiers_match_typescript_contract() {
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:wf:workspace"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:sr"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:mf:m1"));
    assert!(!flock::is_native_flock_doc_id("ws1", "ws1:mf:"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:dn"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:br"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:ba"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:bot:Ym90LTE"));
    assert!(!flock::is_native_flock_doc_id("ws1", "ws1:bot:"));
    assert!(!flock::is_native_flock_doc_id("ws1", "ws1:bot:a:b"));
    assert!(!flock::is_native_flock_doc_id("ws1", "ws2:br"));
    assert!(flock::is_native_flock_doc_id("ws1", "ws1:shortcut-index"));
    assert!(flock::is_native_flock_doc_id(
        "ws1",
        "shortcut-local:ws1:u%201"
    ));
    assert!(super::docs::is_native_shortcut_doc_id("ws1:shortcut:abc"));
    assert!(super::docs::is_native_shortcut_doc_id(
        "shortcut-working:abc"
    ));
    assert!(!super::docs::is_native_shortcut_doc_id("ws1:shortcut:"));
    assert_eq!(
        flock::file_index_session_doc_id("ws1", "ws1:fi:s1"),
        Some("session-s1".to_owned())
    );
    assert_eq!(
        flock::file_index_session_doc_id("ws1", "ws1:fis:s1"),
        Some("session-s1".to_owned())
    );
    assert_eq!(flock::file_index_session_doc_id("ws1", "ws2:fi:s1"), None);
    assert!(super::docs::is_native_session_doc_id("session-123"));
    assert!(!super::docs::is_native_session_doc_id(
        "session-comment-123"
    ));
    assert!(!super::docs::is_native_session_doc_id("session-"));
}

#[tokio::test]
async fn the_machine_identity_acts_in_a_local_workspace_whoever_is_signed_in() {
    let h = TestHarness::start("lw_notes").await;
    let (win, _rx) = h.window();
    let local = WorkspaceId("lw_notes".to_owned());
    let account = win.acting_user_id(&WorkspaceId("ws-1".to_owned())).await;
    assert_eq!(win.acting_user_id(&local).await, None);

    let identity = h
        .runtime
        .base_data_dir()
        .unwrap()
        .join("local-identity.json");
    std::fs::write(identity, r#"{"userId":"local:me"}"#).unwrap();
    assert_eq!(
        win.acting_user_id(&local).await.as_deref(),
        Some("local:me")
    );
    assert_ne!(account.as_deref(), Some("local:me"));
}

#[tokio::test]
async fn meta_projects_legacy_whole_row_fields_under_per_field_overrides() {
    let h = TestHarness::start("ws-meta-legacy").await;
    let (win, mut rx) = h.window();

    // Seed a legacy parent session whose creation fields (`machineId`, `userId`, `isArchived`,
    // `title`) live in the 2-element `["m", docId]` whole-object entry, plus a 3-element
    // `["m", docId, "title"]` override and a child session pointing to it via `openedBySessionId`.
    {
        let mut st = h.engine.lock();
        let _ = st.apply_ops(
            "ws-meta-legacy",
            &RoomKey::meta(),
            &[
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("e")).unwrap(),
                        wire_value_from_json(&json!("session-parent")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!(true)).unwrap(),
                },
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("m")).unwrap(),
                        wire_value_from_json(&json!("session-parent")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!({
                        "machineId": "machine-1",
                        "userId": "user-1",
                        "isArchived": false,
                        "title": "Legacy Title",
                        "project": { "kind": "github", "repoFullName": "org/repo" }
                    }))
                    .unwrap(),
                },
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("m")).unwrap(),
                        wire_value_from_json(&json!("session-parent")).unwrap(),
                        wire_value_from_json(&json!("title")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!("Updated Title")).unwrap(),
                },
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("e")).unwrap(),
                        wire_value_from_json(&json!("session-child")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!(true)).unwrap(),
                },
                FlockOp::Put {
                    key: vec![
                        wire_value_from_json(&json!("m")).unwrap(),
                        wire_value_from_json(&json!("session-child")).unwrap(),
                        wire_value_from_json(&json!("openedBySessionId")).unwrap(),
                    ],
                    value: wire_value_from_json(&json!("parent")).unwrap(),
                },
            ],
            UpdateOrigin::Remote,
        );
    }

    let snap = win
        .execute(
            "open",
            json!({ "workspaceId": "ws-meta-legacy", "observationId": OBS_1 }),
        )
        .await
        .unwrap();
    let docs = snap["docs"].as_array().expect("docs array");
    let parent = docs
        .iter()
        .find(|d| d["docId"] == "session-parent")
        .expect("legacy parent doc present");
    assert_eq!(parent["deleted"], json!(false));
    assert_eq!(parent["meta"]["machineId"], json!("machine-1"));
    assert_eq!(parent["meta"]["userId"], json!("user-1"));
    assert_eq!(parent["meta"]["isArchived"], json!(false));
    assert_eq!(
        parent["meta"]["title"],
        json!("Updated Title"),
        "3-element per-field entry must override legacy 2-element field"
    );
    assert_eq!(parent["meta"]["project"]["kind"], json!("github"));

    // Now archive via a 3-element field write, then deliver a late-arriving legacy 2-element
    // sync delta carrying stale `isArchived: false` plus a new legacy field `createdAt`.
    let pushes = {
        let mut st = h.engine.lock();
        let (_, _, mut p1) = st.apply_ops(
            "ws-meta-legacy",
            &RoomKey::meta(),
            &[FlockOp::Put {
                key: vec![
                    wire_value_from_json(&json!("m")).unwrap(),
                    wire_value_from_json(&json!("session-parent")).unwrap(),
                    wire_value_from_json(&json!("isArchived")).unwrap(),
                ],
                value: wire_value_from_json(&json!(true)).unwrap(),
            }],
            UpdateOrigin::Remote,
        );
        let (_, _, p2) = st.apply_ops(
            "ws-meta-legacy",
            &RoomKey::meta(),
            &[FlockOp::Put {
                key: vec![
                    wire_value_from_json(&json!("m")).unwrap(),
                    wire_value_from_json(&json!("session-parent")).unwrap(),
                ],
                value: wire_value_from_json(&json!({
                    "machineId": "machine-1",
                    "userId": "user-1",
                    "isArchived": false,
                    "createdAt": "2026-01-01T00:00:00Z"
                }))
                .unwrap(),
            }],
            UpdateOrigin::Remote,
        );
        p1.extend(p2);
        p1
    };
    for msg in pushes {
        drop(h.push_tx.send(msg));
    }

    let mut latest_parent = None;
    for _ in 0..2 {
        let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("delta event")
            .expect("event channel open");
        assert_eq!(ev.channel, DesktopChannel::Update);
        if let Some(docs) = ev.payload["update"]["changes"]["docs"].as_array()
            && let Some(row) = docs.iter().find(|d| d["docId"] == "session-parent")
        {
            latest_parent = Some(row.clone());
        }
    }
    let updated = latest_parent.expect("parent delta delivered");
    assert_eq!(
        updated["meta"]["isArchived"],
        json!(true),
        "late legacy 2-element delta must not clobber 3-element isArchived"
    );
    assert_eq!(
        updated["meta"]["createdAt"],
        json!("2026-01-01T00:00:00Z"),
        "missing fields from legacy 2-element delta must still project"
    );

    // Deleting the legacy 2-element key clears legacy-only fields while preserving 3-element ones.
    let del_pushes = {
        let mut st = h.engine.lock();
        let (_, _, p) = st.apply_ops(
            "ws-meta-legacy",
            &RoomKey::meta(),
            &[FlockOp::Delete {
                key: vec![
                    wire_value_from_json(&json!("m")).unwrap(),
                    wire_value_from_json(&json!("session-parent")).unwrap(),
                ],
            }],
            UpdateOrigin::Remote,
        );
        p
    };
    for msg in del_pushes {
        drop(h.push_tx.send(msg));
    }
    let del_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("delete delta event")
        .expect("event channel open");
    let after_del = del_ev.payload["update"]["changes"]["docs"]
        .as_array()
        .and_then(|docs| docs.iter().find(|d| d["docId"] == "session-parent"))
        .expect("parent delete delta");
    assert!(after_del["meta"].get("machineId").is_none());
    assert_eq!(after_del["meta"]["title"], json!("Updated Title"));
    assert_eq!(after_del["meta"]["isArchived"], json!(true));
}

#[tokio::test]
async fn meta_delta_deletes_session_doc_only_on_explicit_delete_or_purge() {
    let h = TestHarness::start("ws-meta-del-guard").await;
    let (win, mut rx) = h.window();

    let meta_key = |doc: &str, field: &str| {
        vec![
            wire_value_from_json(&json!("m")).unwrap(),
            wire_value_from_json(&json!(doc)).unwrap(),
            wire_value_from_json(&json!(field)).unwrap(),
        ]
    };
    let exists_key = |doc: &str| {
        vec![
            wire_value_from_json(&json!("e")).unwrap(),
            wire_value_from_json(&json!(doc)).unwrap(),
        ]
    };

    // Seed local doc rooms so DeleteRoom is observable via EngineState::rooms.
    let seeded = [
        "session-unknown-nosub",
        "session-unknown-sub",
        "session-explicit-del",
        "session-explicit-purge",
    ];
    {
        let mut st = h.engine.lock();
        for doc in seeded {
            st.rooms
                .insert((h.ws.0.clone(), RoomKey::doc(doc)), RoomData::default());
        }
        // Give the purged session a live existence marker before deleting it.
        let _ = st.apply_ops(
            &h.ws.0,
            &RoomKey::meta(),
            &[FlockOp::Put {
                key: exists_key("session-explicit-purge"),
                value: wire_value_from_json(&json!(true)).unwrap(),
            }],
            UpdateOrigin::Remote,
        );
    }

    // Open and release so the first batch runs with 0 subscribers.
    win.execute(
        "open",
        json!({ "workspaceId": h.ws.0, "observationId": OBS_1 }),
    )
    .await
    .unwrap();
    let shared = meta::existing_shared_meta_for_test(&h.runtime, &h.ws).expect("shared meta");
    assert_eq!(meta::subscriber_count_for_test(&shared), 1);
    win.execute("release", json!({ "observationId": OBS_1 }))
        .await
        .unwrap();
    meta::wait_last_receiver_closed_for_test(&shared).await;
    assert_eq!(meta::subscriber_count_for_test(&shared), 0);

    let rev0 = meta::revision_for_test(&shared);
    let nosub_pushes = h
        .engine
        .lock()
        .apply_ops(
            &h.ws.0,
            &RoomKey::meta(),
            &[
                FlockOp::Put {
                    key: meta_key("session-unknown-nosub", "title"),
                    value: wire_value_from_json(&json!("Out of order")).unwrap(),
                },
                FlockOp::Put {
                    key: exists_key("session-explicit-del"),
                    value: wire_value_from_json(&json!(false)).unwrap(),
                },
                FlockOp::Delete {
                    key: exists_key("session-explicit-purge"),
                },
            ],
            UpdateOrigin::Remote,
        )
        .2;
    for msg in nosub_pushes {
        drop(h.push_tx.send(msg));
    }
    tokio::time::timeout(
        Duration::from_secs(2),
        meta::wait_revision_gt_for_test(&shared, rev0),
    )
    .await
    .expect("zero-sub delta processed");
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let both_removed = {
                let st = h.engine.lock();
                !st.rooms
                    .contains_key(&(h.ws.0.clone(), RoomKey::doc("session-explicit-del")))
                    && !st
                        .rooms
                        .contains_key(&(h.ws.0.clone(), RoomKey::doc("session-explicit-purge")))
            };
            if both_removed {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("explicit delete and purge must delete local rooms");
    assert!(
        h.engine
            .lock()
            .rooms
            .contains_key(&(h.ws.0.clone(), RoomKey::doc("session-unknown-nosub"))),
        "m-only delta with exists==None must not delete session doc (0 subscribers)"
    );

    // Re-subscribe and send an m-only delta with exists==None while 1 subscriber is attached.
    win.execute(
        "open",
        json!({ "workspaceId": h.ws.0, "observationId": OBS_2 }),
    )
    .await
    .unwrap();
    let sub_pushes = h
        .engine
        .lock()
        .apply_ops(
            &h.ws.0,
            &RoomKey::meta(),
            &[FlockOp::Put {
                key: meta_key("session-unknown-sub", "title"),
                value: wire_value_from_json(&json!("Out of order sub")).unwrap(),
            }],
            UpdateOrigin::Remote,
        )
        .2;
    for msg in sub_pushes {
        drop(h.push_tx.send(msg));
    }
    let ev = recv_event(&mut rx).await;
    assert_eq!(
        ev.payload["update"]["changes"]["removedDocIds"],
        json!(["session-unknown-sub"])
    );
    tokio::task::yield_now().await;
    assert!(
        h.engine
            .lock()
            .rooms
            .contains_key(&(h.ws.0.clone(), RoomKey::doc("session-unknown-sub"))),
        "m-only delta with exists==None must not delete session doc (1 subscriber)"
    );
}
