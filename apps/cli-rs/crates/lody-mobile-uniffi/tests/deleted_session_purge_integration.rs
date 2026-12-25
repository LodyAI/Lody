//! Real-`RepoEngine` + SQLite integration tests for local room purging of
//! permanently deleted conversations (`["e", "session-<id>"] = false`).

mod support;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
use lody_client::host_bridge::{RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{AtRestKeyRing, ClientStartConfig, LodyClientPort, LodyClientRuntime};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, VirtualClock, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::{mark_doc_deleted, set_doc_meta_field};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockOp, RemoteConfig, RoomKey, RoomKind, RoostBatchWrite,
};
use loro_repo_client::{ClientOptions, Namespace, NamespaceConfig, ReadMode, RoostWriteBatchOpts};
use loro_repo_engine::{
    AtRestKey, AtRestKeyProvider, ContentProtector, LodyKeyringProtector, OpenDirOptions,
    RepoEngine,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use support::{
    PlaintextE2eeEngine, RpcHostBridge, TestBackend, attach_workspace, encrypted_ns_config,
    flock_key, make_temp_dir, patch_doc, session_doc, session_doc_id, session_roost_id,
    test_profile, unlocked_state, wire_val,
};

struct NoopRpcPort;

#[async_trait]
impl RemoteMachineRpcPort for NoopRpcPort {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        _method: &str,
        _params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        Ok(RemoteFeatureRpcReply {
            result: json!({ "ok": true }),
            responder_device_id: "dev-machine".to_string(),
        })
    }
}

struct SwitchableE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
}

impl SwitchableE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
        }
    }

    fn set_encrypted(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.modes.lock().expect("lock").insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        );
        self.states.lock().expect("lock").insert(ws.clone(), state);
    }
}

#[async_trait]
impl ClientE2eeEngine for SwitchableE2eeEngine {
    fn engine_mode_name(&self) -> &'static str {
        "loro_e2ee"
    }

    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("lock").get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states.lock().expect("lock").get(workspace_id).cloned())
    }

    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        bytes: &[u8],
    ) -> PortResult<Vec<u8>> {
        match self.states.lock().expect("lock").get(workspace_id) {
            Some(E2eeStateV2::Unlocked { .. }) => Ok(bytes.to_vec()),
            _ => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            )),
        }
    }

    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        bytes: &[u8],
    ) -> PortResult<Vec<u8>> {
        self.open_inbound_bytes(workspace_id, bytes).await
    }

    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        if method == "lodyInternal/roostWriterOwner" {
            return Ok(json!({ "ownerB64": STANDARD.encode([0x22u8; 32]) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

fn ns_db_path(dir: &Path, ws: &WorkspaceId) -> std::path::PathBuf {
    dir.join("namespaces")
        .join(format!("ns_{}.sqlite3", hex::encode(ws.0.as_bytes())))
}

fn list_v2_rooms(db_path: &Path) -> Vec<(i32, String)> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open namespace sqlite db");
    let mut stmt = conn
        .prepare("SELECT room_kind, room_id FROM v2_rooms ORDER BY room_kind, room_id")
        .expect("prepare v2_rooms query");
    stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query v2_rooms")
        .collect::<rusqlite::Result<Vec<_>>>()
        .expect("collect v2_rooms")
}

fn list_v2_outbox_rooms(db_path: &Path) -> Vec<(i32, String)> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open namespace sqlite db");
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT room_kind, room_id FROM v2_sync_outbox ORDER BY room_kind, room_id",
        )
        .expect("prepare v2_sync_outbox query");
    stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query v2_sync_outbox")
        .collect::<rusqlite::Result<Vec<_>>>()
        .expect("collect v2_sync_outbox")
}

fn read_v2_meta_tx_id(db_path: &Path) -> i64 {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open namespace sqlite db");
    conn.query_row(
        "SELECT CAST(v AS INTEGER) FROM v2_meta WHERE k = 'tx_id'",
        [],
        |row| row.get(0),
    )
    .expect("read v2_meta tx_id")
}

fn count_v2_roost_kv_rows(db_path: &Path) -> i64 {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open namespace sqlite db");
    conn.query_row(
        "SELECT COUNT(*) FROM v2_roost_kv WHERE space != 'roost_store_config'",
        [],
        |row| row.get(0),
    )
    .expect("count v2_roost_kv")
}

fn session_room_ids(ws: &WorkspaceId, sid: &SessionId) -> [String; 4] {
    [
        session_doc_id(sid),
        session_roost_id(ws, sid),
        format!("{}:fi:{}", ws.0, sid.0),
        format!("{}:fis:{}", ws.0, sid.0),
    ]
}

fn has_any_session_room(rooms: &[(i32, String)], ws: &WorkspaceId, sid: &SessionId) -> bool {
    let targets = session_room_ids(ws, sid);
    rooms.iter().any(|(_, id)| targets.iter().any(|t| t == id))
}

fn has_all_session_rooms(rooms: &[(i32, String)], ws: &WorkspaceId, sid: &SessionId) -> bool {
    let targets = session_room_ids(ws, sid);
    targets.iter().all(|t| rooms.iter().any(|(_, id)| id == t))
}

async fn wait_until_session_purged(db_path: &Path, ws: &WorkspaceId, sid: &SessionId) {
    let wait = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let rooms = list_v2_rooms(db_path);
            if !has_any_session_room(&rooms, ws, sid) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    if wait.is_err() {
        let rooms = list_v2_rooms(db_path);
        panic!(
            "deleted session {} rooms still present in real SQLite storage: {rooms:?}",
            sid.0
        );
    }
}

async fn seed_session_content_rooms(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    title: &str,
) {
    let doc = session_doc(ns, sid);
    patch_doc(
        &doc,
        vec![json!({
            "op": "set",
            "path": ["session", "title"],
            "value": title
        })],
    )
    .await;

    let roost = ns.roost(session_roost_id(ws, sid));
    let owner_b64 = STANDARD.encode([0x11u8; 32]);
    let key_b64 = STANDARD.encode(format!("k-{}", sid.0).as_bytes());
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: json!({ "role": "user", "text": format!("hello {title}") })
                        .to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64,
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed roost turn");

    let fi = ns.flock(format!("{}:fi:{}", ws.0, sid.0));
    fi.batch(
        vec![FlockOp::Put {
            key: flock_key(&["file", "README.md"]),
            value: wire_val(&json!({ "hash": "abc" })),
        }],
        None,
    )
    .await
    .expect("seed fi flock");

    let fis = ns.flock(format!("{}:fis:{}", ws.0, sid.0));
    fis.batch(
        vec![FlockOp::Put {
            key: flock_key(&["sig", "head"]),
            value: wire_val(&json!({ "rev": 1 })),
        }],
        None,
    )
    .await
    .expect("seed fis flock");
}

async fn seed_session_rooms(ns: &Namespace, ws: &WorkspaceId, sid: &SessionId, title: &str) {
    let doc_id = session_doc_id(sid);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &doc_id]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&doc_id, "title", wire_val(&json!(title))),
                set_doc_meta_field(&doc_id, "status", wire_val(&json!({ "type": "idle" }))),
            ],
            None,
        )
        .await
        .expect("seed meta row");
    seed_session_content_rooms(ns, ws, sid, title).await;
}

async fn start_plaintext_runtime(
    dir: &Path,
    repo_client: Arc<loro_repo_client::RepoClient>,
    ws: &WorkspaceId,
) -> Arc<LodyClientRuntime> {
    let profile = test_profile("inst-purge-test", None);
    let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
    e2ee.set_plaintext(ws);
    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(RpcHostBridge {
            rpc: Arc::new(NoopRpcPort),
        }),
        e2ee,
        Arc::new(VirtualClock::new(1_700_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    attach_workspace(&runtime, ws).await;
    runtime
}

#[tokio::test]
async fn delete_session_purges_local_rooms_preserves_meta_outbox_and_drops_session_outbox() {
    let dir = make_temp_dir("delete-local");
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-purge-local".to_string());
    let sid = SessionId("s-del-1".to_string());

    // Configure a paused remote so local writes enqueue real v2_sync_outbox rows
    // without performing any network traffic.
    let remote = RemoteConfig {
        remote_id: "default".to_string(),
        base_url: "http://127.0.0.1:1".to_string(),
        encrypted: false,
        bucket: Some("lody".to_string()),
        space: None,
        snapshot_zstd: true,
        paused: true,
        auth_token: None,
        routes: Vec::new(),
        shard_urls: None,
        aad_domain: None,
    };
    repo_client
        .raw_call(ClientRequest::ConfigureRemote {
            namespace: ws.0.clone(),
            remote,
        })
        .await
        .expect("configure paused remote");

    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
    seed_session_rooms(&ns, &ws, &sid, "Delete Me").await;

    let db_path = ns_db_path(&dir, &ws);
    assert!(has_all_session_rooms(&list_v2_rooms(&db_path), &ws, &sid));
    assert!(count_v2_roost_kv_rows(&db_path) > 0);
    let outbox_before = list_v2_outbox_rooms(&db_path);
    assert!(
        outbox_before
            .iter()
            .any(|(_, id)| id == &session_doc_id(&sid)),
        "expected unsent session doc outbox before delete: {outbox_before:?}"
    );

    let runtime = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;
    let _ = runtime
        .runtime_call(
            Some(&ws),
            "deleteSession",
            json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
        )
        .await
        .expect("deleteSession RPC");

    wait_until_session_purged(&db_path, &ws, &sid).await;
    assert_eq!(count_v2_roost_kv_rows(&db_path), 0);

    // Unsent local edits for the deleted conversation's rooms are dropped, while
    // RoomKey::meta() and its unsent deletion tombstone outbox row stay intact.
    let outbox_after = list_v2_outbox_rooms(&db_path);
    assert!(
        !has_any_session_room(&outbox_after, &ws, &sid),
        "deleted session outbox rows must be dropped: {outbox_after:?}"
    );
    assert!(
        outbox_after
            .iter()
            .any(|(kind, id)| *kind == RoomKind::Meta.as_i32() && id == "meta"),
        "unsent Meta deletion tombstone outbox must be preserved: {outbox_after:?}"
    );

    let meta_snap = ns
        .meta()
        .read(ReadMode::LocalOnly)
        .await
        .expect("read meta");
    let rec = meta_snap
        .docs
        .get(&session_doc_id(&sid))
        .expect("meta record must remain");
    assert!(rec.deleted && rec.exists == Some(false));
    assert!(
        list_v2_rooms(&db_path)
            .iter()
            .any(|(kind, id)| *kind == RoomKind::Meta.as_i32() && id == "meta"),
        "meta room must remain"
    );
    runtime.stop().await.expect("stop runtime");
}

#[tokio::test]
async fn remote_deletion_evicts_open_screen_purges_rooms_and_blocks_reopen_or_restore() {
    let dir = make_temp_dir("delete-remote-open");
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-purge-remote".to_string());
    let sid = SessionId("s-open-1".to_string());

    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
    seed_session_rooms(&ns, &ws, &sid, "Open On Screen").await;
    let db_path = ns_db_path(&dir, &ws);

    let runtime = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;

    // Open the conversation on screen so observers and subscriptions are active.
    let _ = runtime
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
        )
        .await
        .expect("openSession");

    // Simulate a permanent deletion arriving from another device in RoomKey::meta().
    ns.meta()
        .batch(vec![mark_doc_deleted(session_doc_id(&sid))], None)
        .await
        .expect("apply remote deletion tombstone");

    wait_until_session_purged(&db_path, &ws, &sid).await;
    assert_eq!(count_v2_roost_kv_rows(&db_path), 0);

    // Subsequent open/ensure/loadOlder/restore attempts must NOT recreate the purged rooms.
    for (method, params) in [
        (
            "openSession",
            json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
        ),
        (
            "ensureSession",
            json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
        ),
        (
            "loadOlderSession",
            json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
        ),
    ] {
        let err = runtime
            .runtime_call(Some(&ws), method, params)
            .await
            .expect_err(&format!("{method} on deleted session must reject"));
        assert_eq!(err.kind, PortErrorKind::NotFound, "{method}: {err:?}");
    }

    let _ = runtime
        .runtime_call(
            Some(&ws),
            "restoreSessions",
            json!({
                "workspaceId": ws.0,
                "ids": [sid.0],
                "reserved": [sid.0],
                "current": sid.0,
            }),
        )
        .await
        .expect("restoreSessions skips deleted sessions without error");

    let rooms_after = list_v2_rooms(&db_path);
    assert!(
        !has_any_session_room(&rooms_after, &ws, &sid),
        "deleted session rooms must not be recreated: {rooms_after:?}"
    );
    runtime.stop().await.expect("stop runtime");
}

#[tokio::test]
async fn startup_catchup_purges_predeleted_while_preserving_archived_missing_and_non_session_rooms()
{
    let dir = make_temp_dir("startup-catchup");
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-purge-startup".to_string());
    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

    let pre_deleted = [
        SessionId("pre-del-1".to_string()),
        SessionId("pre-del-2".to_string()),
        SessionId("pre-del-3".to_string()),
    ];
    for sid in &pre_deleted {
        seed_session_rooms(&ns, &ws, sid, "Pre Deleted").await;
        ns.meta()
            .batch(vec![mark_doc_deleted(session_doc_id(sid))], None)
            .await
            .expect("pre-mark deleted");
    }

    // Archived conversation: archived=true, e=true (must stay intact).
    let archived = SessionId("s-archived".to_string());
    seed_session_rooms(&ns, &ws, &archived, "Archived").await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&archived),
                "archived",
                wire_val(&json!(true)),
            )],
            None,
        )
        .await
        .expect("mark archived");

    // Conversation with rooms on disk but absent ["e", ...] row in Meta (must stay intact).
    let missing_meta = SessionId("s-missing-meta".to_string());
    seed_session_content_rooms(&ns, &ws, &missing_meta, "No Meta Row").await;

    // Legacy session-comment-* doc marked deleted in Meta (excluded from session purge).
    let legacy_comment = "session-comment-legacy-1";
    let comment_doc = ns.doc(legacy_comment.to_string(), None);
    patch_doc(
        &comment_doc,
        vec![json!({ "op": "set", "path": ["body"], "value": "legacy comment" })],
    )
    .await;
    ns.meta()
        .batch(vec![mark_doc_deleted(legacy_comment.to_string())], None)
        .await
        .expect("mark legacy comment deleted");

    let db_path = ns_db_path(&dir, &ws);
    let runtime = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;

    for sid in &pre_deleted {
        wait_until_session_purged(&db_path, &ws, sid).await;
    }

    let remaining = list_v2_rooms(&db_path);
    assert!(
        has_all_session_rooms(&remaining, &ws, &archived),
        "archived conversation must stay intact: {remaining:?}"
    );
    assert!(
        has_all_session_rooms(&remaining, &ws, &missing_meta),
        "conversation with missing Meta row must stay intact: {remaining:?}"
    );
    assert!(
        remaining.iter().any(|(_, id)| id == legacy_comment),
        "legacy session-comment-* doc must stay intact: {remaining:?}"
    );
    runtime.stop().await.expect("stop runtime");
}

#[tokio::test]
async fn resurrected_session_returning_to_true_before_purge_is_not_purged() {
    let dir = make_temp_dir("resurrect");
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-purge-resurrect".to_string());
    let sid = SessionId("s-revive".to_string());
    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

    seed_session_rooms(&ns, &ws, &sid, "Revive Me").await;
    // Mark deleted then immediately return to true before the runtime starts/purges.
    ns.meta()
        .batch(vec![mark_doc_deleted(session_doc_id(&sid))], None)
        .await
        .expect("mark deleted");
    ns.meta()
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["e", &session_doc_id(&sid)]),
                value: wire_val(&json!(true)),
            }],
            None,
        )
        .await
        .expect("resurrect to true");

    let db_path = ns_db_path(&dir, &ws);
    let runtime = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;

    // Force a catalog refresh so the baseline scan completes before asserting.
    let _ = runtime
        .runtime_call(Some(&ws), "requestCatalog", json!({ "workspaceId": ws.0 }))
        .await
        .expect("requestCatalog");
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert!(
        has_all_session_rooms(&list_v2_rooms(&db_path), &ws, &sid),
        "resurrected session rooms must remain intact"
    );
    runtime.stop().await.expect("stop runtime");
}

#[tokio::test]
async fn encrypted_workspace_locked_does_not_purge_or_fail_and_unlock_purges_deleted() {
    let dir = make_temp_dir("encrypted-locked-unlock");
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let at_rest_keys = AtRestKeyRing::new();
    let at_rest_ring = Arc::clone(&at_rest_keys);
    let migration_provider: Arc<dyn AtRestKeyProvider> = Arc::new(move |namespace: &str| {
        Ok(at_rest_ring
            .key_for(namespace)
            .map(AtRestKey::from_zeroizing))
    });
    let engine = RepoEngine::open_dir_with_at_rest_migration_keys(
        &dir,
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            default_streams_url: None,
        },
        migration_provider,
    )
    .expect("open encrypted RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());

    let ws = WorkspaceId("ws-purge-enc".to_string());
    let del_sid = SessionId("s-enc-del".to_string());
    let arch_sid = SessionId("s-enc-arch".to_string());

    let ns = repo_client.namespace(ws.0.clone(), encrypted_ns_config(&ws));
    seed_session_rooms(&ns, &ws, &del_sid, "Encrypted Deleted").await;
    ns.meta()
        .batch(vec![mark_doc_deleted(session_doc_id(&del_sid))], None)
        .await
        .expect("mark encrypted session deleted");
    seed_session_rooms(&ns, &ws, &arch_sid, "Encrypted Archived").await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&arch_sid),
                "archived",
                wire_val(&json!(true)),
            )],
            None,
        )
        .await
        .expect("mark encrypted session archived");

    let db_path = ns_db_path(&dir, &ws);
    let profile = test_profile("inst-enc-purge", None);
    let e2ee = Arc::new(SwitchableE2eeEngine::new());
    e2ee.set_encrypted(
        &ws,
        E2eeStateV2::Locked {
            workspace_id: ws.clone(),
            genesis_hash: Some("aa".repeat(32)),
        },
    );

    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(RpcHostBridge {
            rpc: Arc::new(NoopRpcPort),
        }),
        e2ee.clone() as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_700_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime while encrypted workspace is locked");

    // While keys are locked, attaching fails closed and nothing is purged or corrupted.
    let attach_err = runtime
        .execute(lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect_err("locked encrypted workspace must not attach");
    assert_eq!(attach_err.kind, PortErrorKind::Forbidden);
    assert!(has_all_session_rooms(
        &list_v2_rooms(&db_path),
        &ws,
        &del_sid
    ));
    assert!(has_all_session_rooms(
        &list_v2_rooms(&db_path),
        &ws,
        &arch_sid
    ));

    // Once unlocked and attached, pre-deleted session is purged while archived stays intact.
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    attach_workspace(&runtime, &ws).await;

    wait_until_session_purged(&db_path, &ws, &del_sid).await;
    let remaining = list_v2_rooms(&db_path);
    assert!(
        has_all_session_rooms(&remaining, &ws, &arch_sid),
        "encrypted archived session must remain intact: {remaining:?}"
    );
    assert!(
        remaining
            .iter()
            .any(|(kind, id)| *kind == RoomKind::Meta.as_i32() && id == "meta"),
        "encrypted meta room must remain"
    );
    runtime.stop().await.expect("stop runtime");
}

#[tokio::test]
async fn concurrent_desktop_and_client_delete_room_on_shared_engine_is_safe() {
    let dir = make_temp_dir("shared-desktop");
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-purge-shared".to_string());
    let del_sid = SessionId("s-shared-del".to_string());
    let keep_sid = SessionId("s-shared-keep".to_string());

    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
    seed_session_rooms(&ns, &ws, &del_sid, "Shared Delete").await;
    seed_session_rooms(&ns, &ws, &keep_sid, "Shared Keep").await;

    let db_path = ns_db_path(&dir, &ws);
    let runtime = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;

    // Trigger client deleteSession AND concurrent daemon-style DeleteRoom calls on the
    // exact same RepoEngine simultaneously.
    let daemon_client = repo_client.clone();
    let daemon_ws = ws.clone();
    let daemon_sid = del_sid.clone();
    let daemon_task = tokio::spawn(async move {
        for room in [
            RoomKey::doc(session_doc_id(&daemon_sid)),
            RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(&daemon_ws, &daemon_sid),
            ),
            RoomKey::flock(format!("{}:fi:{}", daemon_ws.0, daemon_sid.0)),
            RoomKey::flock(format!("{}:fis:{}", daemon_ws.0, daemon_sid.0)),
        ] {
            let _ = daemon_client
                .raw_call(ClientRequest::DeleteRoom {
                    namespace: daemon_ws.0.clone(),
                    room,
                })
                .await
                .expect("concurrent DeleteRoom must be idempotent");
        }
    });

    let _ = runtime
        .runtime_call(
            Some(&ws),
            "deleteSession",
            json!({ "workspaceId": ws.0, "sessionId": del_sid.0 }),
        )
        .await
        .expect("deleteSession RPC");

    daemon_task.await.expect("daemon task join");
    wait_until_session_purged(&db_path, &ws, &del_sid).await;

    let remaining = list_v2_rooms(&db_path);
    assert!(
        has_all_session_rooms(&remaining, &ws, &keep_sid),
        "sibling active session must remain intact: {remaining:?}"
    );
    assert!(
        remaining
            .iter()
            .any(|(kind, id)| *kind == RoomKind::Meta.as_i32() && id == "meta"),
        "meta room must remain"
    );
    runtime.stop().await.expect("stop runtime");
}

#[tokio::test]
async fn second_start_with_already_purged_deletions_performs_zero_storage_writes() {
    let dir = make_temp_dir("restart-zero-writes");
    let ws = WorkspaceId("ws-purge-restart".to_string());

    // First run: seed 60 permanently deleted sessions in Meta with NO local content rooms
    // (equivalent to already-purged or never-opened remote deletions).
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
    let meta_ops: Vec<FlockOp> = (0..60)
        .map(|i| mark_doc_deleted(session_doc_id(&SessionId(format!("old-{i}")))))
        .collect();
    ns.meta()
        .batch(meta_ops, None)
        .await
        .expect("seed 60 deleted meta tombstones");
    // Ensure workspace flock exists once before measuring restart writes.
    let _ = ns
        .flock(format!("{}:wf:workspace", ws.0))
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["marker", "init"]),
                value: wire_val(&json!(true)),
            }],
            None,
        )
        .await
        .expect("seed workspace flock");

    let db_path = ns_db_path(&dir, &ws);
    let runtime1 = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;
    let _ = runtime1
        .runtime_call(Some(&ws), "requestCatalog", json!({ "workspaceId": ws.0 }))
        .await
        .expect("first start requestCatalog");
    // Let first start settle.
    tokio::time::sleep(Duration::from_millis(350)).await;
    runtime1.stop().await.expect("stop runtime 1");

    // Second start on the same real SQLite store: storage tx_id must NOT move at all.
    let tx_before = read_v2_meta_tx_id(&db_path);
    let runtime2 = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;
    let _ = runtime2
        .runtime_call(Some(&ws), "requestCatalog", json!({ "workspaceId": ws.0 }))
        .await
        .expect("second start requestCatalog");
    tokio::time::sleep(Duration::from_millis(350)).await;
    let tx_after = read_v2_meta_tx_id(&db_path);
    runtime2.stop().await.expect("stop runtime 2");

    assert_eq!(
        tx_after, tx_before,
        "second start with 60 already-purged deletions must perform zero storage writes (tx_id moved from {tx_before} to {tx_after})"
    );
}

#[tokio::test]
async fn partly_purged_conversation_finishes_remaining_rooms_on_next_start() {
    let dir = make_temp_dir("partly-purged");
    let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
    let repo_client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-purge-partial".to_string());
    let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

    // 1. Only `<ws>:fi:<sid>` remains on disk.
    let only_fi = SessionId("partial-fi".to_string());
    ns.meta()
        .batch(vec![mark_doc_deleted(session_doc_id(&only_fi))], None)
        .await
        .expect("mark only_fi deleted");
    ns.flock(format!("{}:fi:{}", ws.0, only_fi.0))
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["file", "leftover.rs"]),
                value: wire_val(&json!({ "hash": "leftover" })),
            }],
            None,
        )
        .await
        .expect("seed leftover fi");

    // 2. Only `<ws>:sh:<sid>` (Roost) remains on disk.
    let only_roost = SessionId("partial-roost".to_string());
    ns.meta()
        .batch(vec![mark_doc_deleted(session_doc_id(&only_roost))], None)
        .await
        .expect("mark only_roost deleted");
    let key_b64 = STANDARD.encode(b"k-partial-roost");
    ns.roost(session_roost_id(&ws, &only_roost))
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: json!({ "role": "user", "text": "leftover roost" }).to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode([0x11u8; 32]),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed leftover roost");

    // 3. Only `session-<sid>` (LoroDoc) remains on disk.
    let only_doc = SessionId("partial-doc".to_string());
    ns.meta()
        .batch(vec![mark_doc_deleted(session_doc_id(&only_doc))], None)
        .await
        .expect("mark only_doc deleted");
    let doc = session_doc(&ns, &only_doc);
    patch_doc(
        &doc,
        vec![json!({ "op": "set", "path": ["session", "title"], "value": "leftover doc" })],
    )
    .await;

    let db_path = ns_db_path(&dir, &ws);
    let runtime = start_plaintext_runtime(&dir, repo_client.clone(), &ws).await;

    wait_until_session_purged(&db_path, &ws, &only_fi).await;
    wait_until_session_purged(&db_path, &ws, &only_roost).await;
    wait_until_session_purged(&db_path, &ws, &only_doc).await;
    assert_eq!(
        count_v2_roost_kv_rows(&db_path),
        0,
        "leftover Roost kv rows must be scrubbed"
    );
    runtime.stop().await.expect("stop runtime");
}
