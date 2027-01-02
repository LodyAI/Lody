//! Real-`RepoEngine` + SQLite integration tests for local room purging of
//! permanently deleted conversations (`["e", "session-<id>"] = false`).

#![expect(clippy::disallowed_methods, reason = "test helper task")]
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

mod delete_permission_tests {
    use super::*;
    use lody_client::ClientCommand;
    use lody_client::e2ee::{
        DesktopEncryptedMachineSharing, DesktopEncryptedWorkspaceState, VerifiedWorkspaceRole,
    };
    use lody_core::{
        AuthAndAccessPort, LodyControlBackend, StreamsTokenPort, VisibleLocalProjectRecord,
        VisibleMachineRecord, WorkspaceVisibilityFacts, WorkspaceVisibilityPort,
    };
    use lody_ports::{
        CapabilitySet, MachineAccessCheck, MachineAccessDecision, PlatformCapability,
        StreamsSyncToken, UserId,
    };
    use std::collections::{HashMap, VecDeque};

    struct PermBackend {
        profile: lody_core::ServerProfile,
        user_id: Option<String>,
        visibility: Option<WorkspaceVisibilityFacts>,
        sticky_role: Mutex<Option<String>>,
        role_sequence: Mutex<VecDeque<PortResult<Option<String>>>>,
        visibility_error: Mutex<Option<PortError>>,
        role_delay: Option<Duration>,
    }

    impl PermBackend {
        fn cloud(user_id: Option<&str>, visibility: Option<WorkspaceVisibilityFacts>) -> Self {
            let mut profile = test_profile("inst-perm-cloud", None);
            profile.discovery.capabilities.features =
                CapabilitySet::new([PlatformCapability::CloudSync]);
            Self {
                profile,
                user_id: user_id.map(ToOwned::to_owned),
                visibility,
                sticky_role: Mutex::new(None),
                role_sequence: Mutex::new(VecDeque::new()),
                visibility_error: Mutex::new(None),
                role_delay: None,
            }
        }

        fn local_only(user_id: Option<&str>) -> Self {
            Self {
                profile: test_profile("inst-perm-local", None),
                user_id: user_id.map(ToOwned::to_owned),
                visibility: None,
                sticky_role: Mutex::new(None),
                role_sequence: Mutex::new(VecDeque::new()),
                visibility_error: Mutex::new(None),
                role_delay: None,
            }
        }

        fn set_role(&self, role: Option<&str>) {
            *self.sticky_role.lock().expect("lock") = role.map(ToOwned::to_owned);
            self.role_sequence.lock().expect("lock").clear();
        }

        fn set_role_sequence(&self, seq: Vec<PortResult<Option<String>>>) {
            *self.role_sequence.lock().expect("lock") = seq.into();
        }

        fn set_visibility_error(&self, err: Option<PortError>) {
            *self.visibility_error.lock().expect("lock") = err;
        }
    }

    #[async_trait]
    impl AuthAndAccessPort for PermBackend {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        async fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
        ) -> PortResult<()> {
            Ok(())
        }

        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(self.user_id.clone().map(UserId))
        }

        async fn fetch_ordinary_workspace_role(
            &self,
            _workspace_id: &WorkspaceId,
            _expected_user_id: &UserId,
        ) -> PortResult<Option<String>> {
            if let Some(delay) = self.role_delay {
                tokio::time::sleep(delay).await;
            }
            if let Some(next) = self.role_sequence.lock().expect("lock").pop_front() {
                return next;
            }
            Ok(self.sticky_role.lock().expect("lock").clone())
        }
    }

    #[async_trait]
    impl StreamsTokenPort for PermBackend {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams_tokens"))
        }
    }

    #[async_trait]
    impl WorkspaceVisibilityPort for PermBackend {
        async fn fetch_workspace_visibility(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceVisibilityFacts> {
            if let Some(err) = self.visibility_error.lock().expect("lock").clone() {
                return Err(err);
            }
            self.visibility
                .clone()
                .ok_or_else(|| PortError::capability_unavailable("workspace_visibility"))
        }
    }

    impl LodyControlBackend for PermBackend {
        fn profile(&self) -> &lody_core::ServerProfile {
            &self.profile
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
        fn workspace_visibility(&self) -> Option<&dyn WorkspaceVisibilityPort> {
            (self.visibility.is_some() || self.visibility_error.lock().expect("lock").is_some())
                .then_some(self as &dyn WorkspaceVisibilityPort)
        }
    }

    struct ConfigurableE2eeEngine {
        modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
        states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
        role_sequence: Mutex<VecDeque<Option<VerifiedWorkspaceRole>>>,
        sticky_role: Mutex<Option<VerifiedWorkspaceRole>>,
        workspace_state: Mutex<DesktopEncryptedWorkspaceState>,
        machine_views: Mutex<HashMap<String, DesktopEncryptedMachineSharing>>,
    }

    impl ConfigurableE2eeEngine {
        fn encrypted(
            ws: &WorkspaceId,
            role: Option<VerifiedWorkspaceRole>,
            membership_id: &str,
        ) -> Self {
            let mut modes = BTreeMap::new();
            modes.insert(
                ws.clone(),
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "aa".repeat(32),
                },
            );
            let mut states = BTreeMap::new();
            states.insert(ws.clone(), unlocked_state(ws));
            Self {
                modes: Mutex::new(modes),
                states: Mutex::new(states),
                role_sequence: Mutex::new(VecDeque::new()),
                sticky_role: Mutex::new(role),
                workspace_state: Mutex::new(DesktopEncryptedWorkspaceState {
                    membership_id: Some(membership_id.to_owned()),
                    may_write: true,
                    upgrade_required: false,
                    ledger_head_hex: Some("bb".repeat(32)),
                }),
                machine_views: Mutex::new(HashMap::new()),
            }
        }

        fn set_role(&self, role: Option<VerifiedWorkspaceRole>) {
            *self.sticky_role.lock().expect("lock") = role;
            self.role_sequence.lock().expect("lock").clear();
        }

        fn set_role_sequence(&self, seq: Vec<Option<VerifiedWorkspaceRole>>) {
            *self.role_sequence.lock().expect("lock") = seq.into();
        }

        fn set_state(&self, ws: &WorkspaceId, state: E2eeStateV2) {
            self.states.lock().expect("lock").insert(ws.clone(), state);
        }

        fn set_machine_view(&self, view: DesktopEncryptedMachineSharing) {
            self.machine_views
                .lock()
                .expect("lock")
                .insert(view.machine_id.clone(), view);
        }
    }

    #[async_trait]
    impl ClientE2eeEngine for ConfigurableE2eeEngine {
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

        async fn desktop_encrypted_workspace_state(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<DesktopEncryptedWorkspaceState> {
            Ok(self.workspace_state.lock().expect("lock").clone())
        }

        async fn desktop_read_machine_sharing_cached(
            &self,
            _workspace_id: &WorkspaceId,
            machine_id: &str,
        ) -> PortResult<DesktopEncryptedMachineSharing> {
            Ok(self
                .machine_views
                .lock()
                .expect("lock")
                .get(machine_id)
                .cloned()
                .unwrap_or_else(|| DesktopEncryptedMachineSharing {
                    machine_id: machine_id.to_owned(),
                    owner_membership_id: "other-member".to_owned(),
                    shared_with_team: false,
                    projects: Vec::new(),
                    sessions: Vec::new(),
                    denied_reason: None,
                    removed: false,
                    unavailable: false,
                }))
        }

        async fn verified_encrypted_member_role(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> Option<VerifiedWorkspaceRole> {
            if let Some(next) = self.role_sequence.lock().expect("lock").pop_front() {
                return next;
            }
            *self.sticky_role.lock().expect("lock")
        }
    }

    async fn seed_meta_session(
        ns: &Namespace,
        sid: &str,
        user_id: Option<&str>,
        parent_session_id: Option<&str>,
        machine_id: &str,
        local_project_id: Option<&str>,
        status: &str,
    ) {
        let doc_id = session_doc_id(&SessionId(sid.to_owned()));
        let mut ops = vec![
            FlockOp::Put {
                key: flock_key(&["e", &doc_id]),
                value: wire_val(&json!(true)),
            },
            set_doc_meta_field(&doc_id, "title", wire_val(&json!(format!("Title {sid}")))),
            set_doc_meta_field(&doc_id, "machineId", wire_val(&json!(machine_id))),
            set_doc_meta_field(&doc_id, "status", wire_val(&json!({ "type": status }))),
        ];
        if let Some(uid) = user_id {
            ops.push(set_doc_meta_field(&doc_id, "userId", wire_val(&json!(uid))));
        }
        if let Some(parent) = parent_session_id {
            ops.push(set_doc_meta_field(
                &doc_id,
                "parentSessionId",
                wire_val(&json!(parent)),
            ));
        }
        if let Some(pid) = local_project_id {
            ops.push(set_doc_meta_field(
                &doc_id,
                "project",
                wire_val(&json!({ "kind": "local", "localProjectId": pid })),
            ));
        }
        ns.meta().batch(ops, None).await.expect("seed meta session");
    }

    async fn is_meta_doc_deleted(ns: &Namespace, sid: &str) -> bool {
        let doc_id = session_doc_id(&SessionId(sid.to_owned()));
        let meta = ns
            .meta()
            .read(ReadMode::LocalOnly)
            .await
            .expect("read meta");
        meta.docs
            .get(&doc_id)
            .expect("session doc entry must exist in meta")
            .deleted
    }

    #[tokio::test]
    async fn delete_session_refuses_member_deleting_another_users_conversation() {
        let dir = make_temp_dir("delete-perm-member-other");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-cloud-perm".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
        seed_meta_session(
            &ns,
            "s-other-owner",
            Some("user-bob"),
            None,
            "m-shared",
            None,
            "idle",
        )
        .await;

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-shared".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: true,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-other-owner" }),
            )
            .await
            .expect_err("plain member must not permanently delete another member's conversation");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-other-owner").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_encrypted_workspace_permission_matrix() {
        let dir = make_temp_dir("delete-perm-e2ee-matrix");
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
        let ws = WorkspaceId("ws-e2ee-matrix".to_string());
        let ns = repo_client.namespace(ws.0.clone(), encrypted_ns_config(&ws));

        // Seed machine-m-shared in Meta so shared machine views are usable.
        ns.meta()
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["e", "machine-m-ok"]),
                    value: wire_val(&json!(true)),
                }],
                None,
            )
            .await
            .expect("seed machine in meta");

        let e2ee = Arc::new(ConfigurableE2eeEngine::encrypted(
            &ws,
            Some(VerifiedWorkspaceRole::Member),
            "member-alice",
        ));
        e2ee.set_machine_view(DesktopEncryptedMachineSharing {
            machine_id: "m-ok".to_owned(),
            owner_membership_id: "member-alice".to_owned(),
            shared_with_team: false,
            projects: Vec::new(),
            sessions: Vec::new(),
            denied_reason: None,
            removed: false,
            unavailable: false,
        });
        e2ee.set_machine_view(DesktopEncryptedMachineSharing {
            machine_id: "m-no".to_owned(),
            owner_membership_id: "member-bob".to_owned(),
            shared_with_team: false,
            projects: Vec::new(),
            sessions: Vec::new(),
            denied_reason: None,
            removed: false,
            unavailable: false,
        });

        let backend = Arc::new(PermBackend::cloud(Some("user-alice"), None));
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee.clone(),
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let roles = [
            ("owner", Some(VerifiedWorkspaceRole::Owner)),
            ("admin", Some(VerifiedWorkspaceRole::Admin)),
            ("member", Some(VerifiedWorkspaceRole::Member)),
            ("unknown", None),
        ];
        let owners = [
            ("self", Some("user-alice")),
            ("other", Some("user-bob")),
            ("none", None),
        ];
        let accesses = [("access", "m-ok", true), ("noaccess", "m-no", false)];
        let kinds = [("main", false), ("tab", true)];

        for (role_label, role) in roles {
            e2ee.set_role(role);
            for (owner_label, owner_uid) in owners {
                for (access_label, machine_id, has_access) in accesses {
                    for (kind_label, is_tab) in kinds {
                        let case =
                            format!("{role_label}-{owner_label}-{access_label}-{kind_label}");
                        let target_sid = if is_tab {
                            let parent_sid = format!("p-{case}");
                            let tab_sid = format!("t-{case}");
                            // Tab's own userId is deliberately inverted to prove tab follows parent!
                            let tab_own_uid = if owner_uid == Some("user-alice") {
                                Some("user-bob")
                            } else {
                                Some("user-alice")
                            };
                            seed_meta_session(
                                &ns,
                                &parent_sid,
                                owner_uid,
                                None,
                                machine_id,
                                None,
                                "idle",
                            )
                            .await;
                            seed_meta_session(
                                &ns,
                                &tab_sid,
                                tab_own_uid,
                                Some(&parent_sid),
                                machine_id,
                                None,
                                "idle",
                            )
                            .await;
                            tab_sid
                        } else {
                            let main_sid = format!("m-{case}");
                            seed_meta_session(
                                &ns, &main_sid, owner_uid, None, machine_id, None, "idle",
                            )
                            .await;
                            main_sid
                        };

                        let expected_allowed = role.is_some_and(VerifiedWorkspaceRole::is_admin)
                            || (owner_uid == Some("user-alice") && has_access);

                        let res = runtime
                            .runtime_call(
                                Some(&ws),
                                "deleteSession",
                                json!({ "workspaceId": ws.0, "sessionId": target_sid }),
                            )
                            .await;

                        if expected_allowed {
                            assert!(res.is_ok(), "case {case} expected allow, got {res:?}");
                            assert!(
                                is_meta_doc_deleted(&ns, &target_sid).await,
                                "case {case}: Meta mark must be deleted=true"
                            );
                        } else {
                            let err = res.expect_err(&format!("case {case} must be denied"));
                            assert_eq!(err.kind, PortErrorKind::Forbidden, "case {case}");
                            assert_eq!(err.message, "session_delete_denied", "case {case}");
                            assert!(
                                !is_meta_doc_deleted(&ns, &target_sid).await,
                                "case {case}: Meta mark must remain deleted=false"
                            );
                        }
                    }
                }
            }
        }

        // Verify locked / halted E2EE state treats role as unknown / refuses deletion even for Owner.
        e2ee.set_role(Some(VerifiedWorkspaceRole::Owner));
        seed_meta_session(
            &ns,
            "s-locked",
            Some("user-bob"),
            None,
            "m-no",
            None,
            "idle",
        )
        .await;
        e2ee.set_state(
            &ws,
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "v99".to_owned(),
            },
        );
        let halted_err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-locked" }),
            )
            .await
            .expect_err("halted encrypted workspace must refuse deletion");
        assert_eq!(halted_err.kind, PortErrorKind::Forbidden);
        assert_eq!(halted_err.message, "e2ee_upgrade_required");
        assert!(!is_meta_doc_deleted(&ns, "s-locked").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_ordinary_cloud_workspace_permission_matrix() {
        let dir = make_temp_dir("delete-perm-ordinary-matrix");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-ordinary-matrix".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-shared".to_string(),
                    owner_user_id: "user-bob".to_string(),
                    shared_with_team: true,
                    updated_at: 1,
                }],
                local_projects: vec![VisibleLocalProjectRecord {
                    machine_id: "m-shared".to_string(),
                    local_project_id: "proj-ok".to_string(),
                }],
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        // 1. Self-owned + project access -> allowed.
        seed_meta_session(
            &ns,
            "s-self-ok",
            Some("user-alice"),
            None,
            "m-shared",
            Some("proj-ok"),
            "idle",
        )
        .await;
        runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-self-ok" }),
            )
            .await
            .expect("self + computer/project access must be allowed");
        assert!(is_meta_doc_deleted(&ns, "s-self-ok").await);

        // 2. Self-owned + NO project access -> refused.
        seed_meta_session(
            &ns,
            "s-self-noproj",
            Some("user-alice"),
            None,
            "m-shared",
            Some("proj-denied"),
            "idle",
        )
        .await;
        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-self-noproj" }),
            )
            .await
            .expect_err("self without project access must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-self-noproj").await);

        // 3. Unowned + machine/project access -> refused (role unknown in ordinary cloud).
        seed_meta_session(
            &ns,
            "s-unowned",
            None,
            None,
            "m-shared",
            Some("proj-ok"),
            "idle",
        )
        .await;
        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-unowned" }),
            )
            .await
            .expect_err("unowned conversation must be refused when role is unknown");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-unowned").await);

        // 4. Tab following self-owned main (even with different tab userId) -> allowed.
        seed_meta_session(
            &ns,
            "s-main-self",
            Some("user-alice"),
            None,
            "m-shared",
            Some("proj-ok"),
            "idle",
        )
        .await;
        seed_meta_session(
            &ns,
            "s-tab-follows-self",
            Some("user-bob"),
            Some("s-main-self"),
            "m-shared",
            Some("proj-ok"),
            "idle",
        )
        .await;
        runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-tab-follows-self" }),
            )
            .await
            .expect("tab following self-owned main with computer access must be allowed");
        assert!(is_meta_doc_deleted(&ns, "s-tab-follows-self").await);
        assert!(!is_meta_doc_deleted(&ns, "s-main-self").await);

        // 5. Distinct errors: not_found and busy remain distinguishable from session_delete_denied.
        let nf = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-missing" }),
            )
            .await
            .expect_err("missing session");
        assert_eq!(nf.kind, PortErrorKind::NotFound);

        seed_meta_session(
            &ns,
            "s-self-busy",
            Some("user-alice"),
            None,
            "m-shared",
            Some("proj-ok"),
            "running",
        )
        .await;
        let busy = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-self-busy" }),
            )
            .await
            .expect_err("busy own session");
        assert_eq!(busy.kind, PortErrorKind::Conflict);
        assert_eq!(busy.message, "session_busy");
        assert!(!is_meta_doc_deleted(&ns, "s-self-busy").await);

        // 6. Ordinary workspace roles: owner, admin, comma-separated "admin,member" may delete
        //    other/unowned/no-computer-access conversations; member & malformed roles fail closed.
        for (label, role_str, expected_allow) in [
            ("owner", Some("owner"), true),
            ("admin", Some("admin"), true),
            ("comma-admin", Some("member, admin"), true),
            ("member", Some("member"), false),
            ("unknown", None, false),
            ("malformed", Some("owner,bogus"), false),
        ] {
            backend.set_role(role_str);
            for (kind, uid, machine_id) in [
                ("other-noaccess", Some("user-bob"), "m-denied"),
                ("unowned-noaccess", None, "m-denied"),
                ("self-noaccess", Some("user-alice"), "m-denied"),
            ] {
                let sid = format!("s-ord-{label}-{kind}");
                seed_meta_session(&ns, &sid, uid, None, machine_id, None, "idle").await;
                let res = runtime
                    .runtime_call(
                        Some(&ws),
                        "deleteSession",
                        json!({ "workspaceId": ws.0, "sessionId": sid }),
                    )
                    .await;
                if expected_allow {
                    assert!(
                        res.is_ok(),
                        "ordinary {label}/{kind} expected allow: {res:?}"
                    );
                    assert!(is_meta_doc_deleted(&ns, &sid).await);
                } else {
                    let err = res.expect_err(&format!("ordinary {label}/{kind} must deny"));
                    assert_eq!(err.kind, PortErrorKind::Forbidden);
                    assert_eq!(err.message, "session_delete_denied");
                    assert!(!is_meta_doc_deleted(&ns, &sid).await);
                }
            }
        }

        // 7. In-flight demotion in an ordinary workspace (Admin on preflight -> Member on pre-write).
        seed_meta_session(
            &ns,
            "s-ord-demoted",
            Some("user-bob"),
            None,
            "m-denied",
            None,
            "idle",
        )
        .await;
        backend.set_role_sequence(vec![
            Ok(Some("admin".to_owned())),
            Ok(Some("member".to_owned())),
        ]);
        let demoted_err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-ord-demoted" }),
            )
            .await
            .expect_err("demoted ordinary admin must be refused");
        assert_eq!(demoted_err.kind, PortErrorKind::Forbidden);
        assert_eq!(demoted_err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-ord-demoted").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_offline_or_transient_verify_failure_is_retryable_not_denied() {
        let dir = make_temp_dir("delete-perm-offline");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-offline-verify".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
        seed_meta_session(&ns, "s-own", Some("user-alice"), None, "m-ok", None, "idle").await;

        let backend = Arc::new(PermBackend::cloud(Some("user-alice"), None));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        // A. Visibility query fails with a transient offline error -> retryable verify error, NOT denied.
        backend.set_role(Some("member"));
        backend.set_visibility_error(Some(PortError::retryable(
            "network unreachable",
            Some(1500),
        )));
        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-own" }),
            )
            .await
            .expect_err("offline visibility failure must fail closed");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert!(err.disposition.is_retryable());
        assert_eq!(err.message, "session_delete_verify_unavailable");
        assert_eq!(err.retry_after_ms(), Some(1500));
        assert!(!is_meta_doc_deleted(&ns, "s-own").await);

        // B. Role query fails with a transient offline error -> retryable verify error, NOT denied.
        backend.set_visibility_error(None);
        backend.set_role_sequence(vec![Err(PortError::retryable("dns failed", None))]);
        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-own" }),
            )
            .await
            .expect_err("offline role failure must fail closed");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert!(err.disposition.is_retryable());
        assert_eq!(err.message, "session_delete_verify_unavailable");
        assert!(!is_meta_doc_deleted(&ns, "s-own").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_succeeds_under_continuous_unrelated_meta_writes() {
        let dir = make_temp_dir("delete-perm-busy-meta");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-busy-meta".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
        seed_meta_session(
            &ns,
            "s-target",
            Some("user-bob"),
            None,
            "m-no",
            None,
            "idle",
        )
        .await;
        seed_meta_session(&ns, "s-noisy", Some("user-bob"), None, "m-no", None, "idle").await;

        let mut backend_raw = PermBackend::cloud(Some("user-alice"), None);
        backend_raw.role_delay = Some(Duration::from_millis(25));
        let backend = Arc::new(backend_raw);
        backend.set_role(Some("admin"));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        // Continuously mutate unrelated Meta rows on `s-noisy` while `deleteSession` runs.
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let ns_bg = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
        let noisy_doc = session_doc_id(&SessionId("s-noisy".to_owned()));
        let writer_task = tokio::spawn(async move {
            let mut tick = 1u64;
            while !stop_bg.load(std::sync::atomic::Ordering::Relaxed) {
                drop(
                    ns_bg
                        .meta()
                        .batch(
                            vec![
                                set_doc_meta_field(
                                    &noisy_doc,
                                    "lastMessageAt",
                                    wire_val(&json!(tick)),
                                ),
                                set_doc_meta_field(
                                    &noisy_doc,
                                    "status",
                                    wire_val(&json!({
                                        "type": if tick.is_multiple_of(2) { "running" } else { "idle" }
                                    })),
                                ),
                            ],
                            None,
                        )
                        .await,
                );
                tick += 1;
                tokio::task::yield_now().await;
            }
            tick
        });

        runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-target" }),
            )
            .await
            .expect("deleteSession must succeed despite continuous unrelated Meta writes");

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let ticks = writer_task.await.expect("join noisy writer");
        assert!(
            ticks > 5,
            "expected continuous unrelated Meta writes, got {ticks}"
        );
        assert!(is_meta_doc_deleted(&ns, "s-target").await);
        assert!(!is_meta_doc_deleted(&ns, "s-noisy").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_local_only_workspace_has_no_restriction() {
        let dir = make_temp_dir("delete-perm-local-only");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());

        // Case A: `lw_*` local workspace ID even when profile advertises CloudSync.
        let lw = WorkspaceId("lw_local_only".to_string());
        let ns_lw = repo_client.namespace(lw.0.clone(), NamespaceConfig::default());
        seed_meta_session(
            &ns_lw,
            "s-other",
            Some("user-bob"),
            None,
            "m-none",
            None,
            "idle",
        )
        .await;
        seed_meta_session(&ns_lw, "s-unowned", None, None, "m-none", None, "idle").await;

        let cloud_backend = Arc::new(PermBackend::cloud(Some("user-alice"), None));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&lw);
        let rt_cloud = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            cloud_backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        rt_cloud
            .start(ClientStartConfig {
                server_profile: cloud_backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&rt_cloud, &lw).await;

        for sid in ["s-other", "s-unowned"] {
            rt_cloud
                .runtime_call(
                    Some(&lw),
                    "deleteSession",
                    json!({ "workspaceId": lw.0, "sessionId": sid }),
                )
                .await
                .expect("lw_* local workspace must allow deletion");
            assert!(is_meta_doc_deleted(&ns_lw, sid).await);
        }
        rt_cloud.stop().await.expect("stop runtime");

        // Case B: local-only profile (no CloudSync capability).
        let ws = WorkspaceId("ws-local-profile".to_string());
        let ns_local = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
        seed_meta_session(
            &ns_local,
            "s-any",
            Some("user-bob"),
            None,
            "m-none",
            None,
            "idle",
        )
        .await;
        let local_backend = Arc::new(PermBackend::local_only(Some("user-alice")));
        let e2ee_local = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee_local.set_plaintext(&ws);
        let rt_local = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            local_backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee_local,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        rt_local
            .start(ClientStartConfig {
                server_profile: local_backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start local runtime");
        attach_workspace(&rt_local, &ws).await;
        rt_local
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-any" }),
            )
            .await
            .expect("local-only profile must allow deletion");
        assert!(is_meta_doc_deleted(&ns_local, "s-any").await);
        rt_local.stop().await.expect("stop local runtime");
    }

    #[tokio::test]
    async fn delete_session_refuses_when_admin_demoted_between_check_and_write() {
        let dir = make_temp_dir("delete-perm-demoted");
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
        let ws = WorkspaceId("ws-e2ee-demote".to_string());
        let ns = repo_client.namespace(ws.0.clone(), encrypted_ns_config(&ws));

        seed_meta_session(&ns, "s-other", Some("user-bob"), None, "m-no", None, "idle").await;

        let e2ee = Arc::new(ConfigurableE2eeEngine::encrypted(
            &ws,
            Some(VerifiedWorkspaceRole::Member),
            "member-alice",
        ));
        // Preflight sees Admin; pre-write re-read sees Member (demoted in flight!).
        e2ee.set_role_sequence(vec![
            Some(VerifiedWorkspaceRole::Admin),
            Some(VerifiedWorkspaceRole::Member),
        ]);

        let backend = Arc::new(PermBackend::cloud(Some("user-alice"), None));
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-other" }),
            )
            .await
            .expect_err("demoted admin must be refused before writing Meta mark");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-other").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_mixed_targets_deletes_nothing_when_any_target_denied() {
        let dir = make_temp_dir("delete-perm-mixed");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-mixed".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        // Main conversation is allowed (self + accessible machine), but its contained tab ran on
        // a machine without access -> entire deletion must fail and delete NOTHING.
        seed_meta_session(
            &ns,
            "s-main",
            Some("user-alice"),
            None,
            "m-ok",
            None,
            "idle",
        )
        .await;
        seed_meta_session(
            &ns,
            "s-tab-denied",
            Some("user-alice"),
            Some("s-main"),
            "m-denied",
            None,
            "idle",
        )
        .await;

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-main" }),
            )
            .await
            .expect_err("mixed allowed + denied targets must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(
            !is_meta_doc_deleted(&ns, "s-main").await,
            "main conversation must NOT be marked deleted on mixed failure"
        );
        assert!(
            !is_meta_doc_deleted(&ns, "s-tab-denied").await,
            "tab must NOT be marked deleted on mixed failure"
        );

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn session_command_delete_enforces_permission_and_preserves_meta() {
        let dir = make_temp_dir("delete-perm-session-cmd");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-cmd-del".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        seed_meta_session(&ns, "s-other", Some("user-bob"), None, "m-ok", None, "idle").await;
        seed_meta_session(&ns, "s-own", Some("user-alice"), None, "m-ok", None, "idle").await;

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x11u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let err = runtime
            .execute(ClientCommand::Session {
                action: "delete".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("s-other".to_string())),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect_err("ClientCommand::Session(delete) must refuse non-owner");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-other").await);

        runtime
            .execute(ClientCommand::Session {
                action: "delete".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("s-own".to_string())),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect("ClientCommand::Session(delete) must allow owner with computer access");
        assert!(is_meta_doc_deleted(&ns, "s-own").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_succeeds_in_workspace_with_200_live_conversations() {
        let dir = make_temp_dir("delete-perm-200-live");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-200-live".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        // Seed 200 live conversations (exceeding the 128-selector FlockReadMany limit).
        let mut ops = Vec::with_capacity(200 * 5);
        for i in 0..200 {
            let sid = format!("s-live-{i:03}");
            let doc = session_doc_id(&SessionId(sid));
            ops.push(FlockOp::Put {
                key: flock_key(&["e", &doc]),
                value: wire_val(&json!(true)),
            });
            ops.push(set_doc_meta_field(
                &doc,
                "userId",
                wire_val(&json!("user-alice")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "machineId",
                wire_val(&json!("m-ok")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "status",
                wire_val(&json!({ "type": "idle" })),
            ));
        }
        ns.meta()
            .batch(ops, None)
            .await
            .expect("seed 200 live sessions");

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x21u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let res = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-live-150" }),
            )
            .await
            .expect("deleteSession must succeed in workspace with 200 live conversations");
        assert_eq!(res["sessionIds"], json!(["s-live-150"]));
        assert!(is_meta_doc_deleted(&ns, "s-live-150").await);
        assert!(!is_meta_doc_deleted(&ns, "s-live-000").await);
        assert!(!is_meta_doc_deleted(&ns, "s-live-199").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_succeeds_with_over_4096_e_rows_mostly_deleted() {
        let dir = make_temp_dir("delete-perm-over-4096-e");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-4200-e".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        // Seed 4,200 deleted `e` rows (exceeding the 4,096-row FlockReadMany budget) + 1 live target.
        for chunk in 0..14 {
            let mut ops = Vec::with_capacity(300);
            for j in 0..300 {
                let idx = chunk * 300 + j;
                let doc = session_doc_id(&SessionId(format!("s-old-{idx:04}")));
                ops.push(mark_doc_deleted(doc));
            }
            ns.meta()
                .batch(ops, None)
                .await
                .expect("seed deleted e rows");
        }
        seed_meta_session(
            &ns,
            "s-target",
            Some("user-alice"),
            None,
            "m-ok",
            None,
            "idle",
        )
        .await;

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x22u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let res = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-target" }),
            )
            .await
            .expect("deleteSession must succeed with >4096 e rows");
        assert_eq!(res["sessionIds"], json!(["s-target"]));
        assert!(is_meta_doc_deleted(&ns, "s-target").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_succeeds_for_conversation_with_40_tabs() {
        let dir = make_temp_dir("delete-perm-40-tabs");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-40-tabs".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        seed_meta_session(
            &ns,
            "s-main",
            Some("user-alice"),
            None,
            "m-ok",
            None,
            "idle",
        )
        .await;
        let mut ops = Vec::with_capacity(40 * 5);
        for i in 0..40 {
            let doc = session_doc_id(&SessionId(format!("s-tab-{i:02}")));
            ops.push(FlockOp::Put {
                key: flock_key(&["e", &doc]),
                value: wire_val(&json!(true)),
            });
            ops.push(set_doc_meta_field(
                &doc,
                "userId",
                wire_val(&json!("user-alice")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "parentSessionId",
                wire_val(&json!("s-main")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "machineId",
                wire_val(&json!("m-ok")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "status",
                wire_val(&json!({ "type": "idle" })),
            ));
        }
        ns.meta().batch(ops, None).await.expect("seed 40 tabs");

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x23u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let res = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-main" }),
            )
            .await
            .expect("deleteSession must succeed for conversation with 40 tabs");
        let deleted = res["sessionIds"]
            .as_array()
            .expect("sessionIds array")
            .len();
        assert_eq!(deleted, 41, "main + 40 tabs must all be reported deleted");
        assert!(is_meta_doc_deleted(&ns, "s-main").await);
        for i in 0..40 {
            let tid = format!("s-tab-{i:02}");
            assert!(
                is_meta_doc_deleted(&ns, &tid).await,
                "tab {tid} must be marked deleted"
            );
        }

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_succeeds_while_unrelated_conversations_are_created_continuously() {
        let dir = make_temp_dir("delete-perm-concurrent-create");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-concurrent-create".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        seed_meta_session(
            &ns,
            "s-target",
            Some("user-alice"),
            None,
            "m-ok",
            None,
            "idle",
        )
        .await;

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x24u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let ns_bg = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());
        let creator_task = tokio::spawn(async move {
            let mut idx = 0u64;
            while !stop_bg.load(std::sync::atomic::Ordering::Relaxed) {
                let doc = session_doc_id(&SessionId(format!("s-created-{idx:05}")));
                drop(
                    ns_bg
                        .meta()
                        .batch(
                            vec![
                                FlockOp::Put {
                                    key: flock_key(&["e", &doc]),
                                    value: wire_val(&json!(true)),
                                },
                                set_doc_meta_field(&doc, "userId", wire_val(&json!("user-bob"))),
                            ],
                            None,
                        )
                        .await,
                );
                idx += 1;
                tokio::task::yield_now().await;
            }
            idx
        });

        // Give the background creator a brief head start so it is actively writing new `e` rows.
        for _ in 0..5 {
            tokio::task::yield_now().await;
        }

        let res = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-target" }),
            )
            .await
            .expect("deleteSession must succeed despite continuous unrelated conversation creates");
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let created = creator_task.await.expect("creator task join");
        assert!(
            created > 0,
            "background task should have created conversations"
        );
        assert_eq!(res["sessionIds"], json!(["s-target"]));
        assert!(is_meta_doc_deleted(&ns, "s-target").await);

        runtime.stop().await.expect("stop runtime");
    }

    #[tokio::test]
    async fn delete_session_many_targets_with_one_refused_deletes_nothing() {
        let dir = make_temp_dir("delete-perm-many-one-refused");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-many-one-refused".to_string());
        let ns = repo_client.namespace(ws.0.clone(), NamespaceConfig::default());

        seed_meta_session(
            &ns,
            "s-main",
            Some("user-alice"),
            None,
            "m-ok",
            None,
            "idle",
        )
        .await;
        let mut ops = Vec::with_capacity(25 * 5);
        for i in 0..25 {
            let doc = session_doc_id(&SessionId(format!("s-tab-{i:02}")));
            // Tab 24 runs on a machine Alice cannot access -> must block the ENTIRE deletion!
            let machine = if i == 24 { "m-denied" } else { "m-ok" };
            ops.push(FlockOp::Put {
                key: flock_key(&["e", &doc]),
                value: wire_val(&json!(true)),
            });
            ops.push(set_doc_meta_field(
                &doc,
                "userId",
                wire_val(&json!("user-alice")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "parentSessionId",
                wire_val(&json!("s-main")),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "machineId",
                wire_val(&json!(machine)),
            ));
            ops.push(set_doc_meta_field(
                &doc,
                "status",
                wire_val(&json!({ "type": "idle" })),
            ));
        }
        ns.meta().batch(ops, None).await.expect("seed 25 tabs");

        let backend = Arc::new(PermBackend::cloud(
            Some("user-alice"),
            Some(WorkspaceVisibilityFacts {
                machines: vec![VisibleMachineRecord {
                    machine_id: "m-ok".to_string(),
                    owner_user_id: "user-alice".to_string(),
                    shared_with_team: false,
                    updated_at: 1,
                }],
                local_projects: Vec::new(),
                session_access: Vec::new(),
            }),
        ));
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x25u8; 32]));
        e2ee.set_plaintext(&ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            backend.clone(),
            Arc::new(RpcHostBridge {
                rpc: Arc::new(NoopRpcPort),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        attach_workspace(&runtime, &ws).await;

        let err = runtime
            .runtime_call(
                Some(&ws),
                "deleteSession",
                json!({ "workspaceId": ws.0, "sessionId": "s-main" }),
            )
            .await
            .expect_err("one refused tab among 25 must refuse the entire deletion");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "session_delete_denied");
        assert!(!is_meta_doc_deleted(&ns, "s-main").await);
        for i in 0..25 {
            let tid = format!("s-tab-{i:02}");
            assert!(
                !is_meta_doc_deleted(&ns, &tid).await,
                "tab {tid} must NOT be marked deleted when another target was refused"
            );
        }

        runtime.stop().await.expect("stop runtime");
    }
}
