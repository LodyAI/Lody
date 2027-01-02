use super::*;
use flock::{Flock, FormatConfig};
use loro::{LoroDoc, LoroValue};
use loro_roost::storage::{SqliteStorage, Storage};
use loro_roost::sync::coverage::{CoverageScope, CoverageStore};
use loro_roost::sync::registry::{EndpointConfig, Generation, GenerationSource, RemoteRegistry};
use loro_roost::{Identity, OwnerId, Store, StoreOptions, SystemClock};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::sync::Arc;
use tempfile::TempDir;

const WS: &str = "ws_cloud_test_01";
const ACCOUNT_A: &str = "user_alice";
const ACCOUNT_B: &str = "user_bob";

fn snapshot_tree_hashes(root: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let rel = path
                .strip_prefix(root)
                .expect("rel")
                .to_string_lossy()
                .into_owned();
            let meta = fs::symlink_metadata(&path).expect("metadata");
            if meta.file_type().is_symlink() {
                let target = fs::read_link(&path).expect("read_link");
                out.insert(rel, format!("symlink:{}", target.display()));
            } else if meta.is_dir() {
                out.insert(rel, "dir".to_owned());
                stack.push(path);
            } else {
                let bytes = fs::read(&path).expect("read file");
                let digest = hex::encode(Sha256::digest(&bytes));
                out.insert(rel, digest);
            }
        }
    }
    out
}

fn init_loro_repo_db(data_dir: &Path, ws: &str) -> (std::path::PathBuf, Connection) {
    let dir = data_dir.join("loro-repo").join(ws);
    fs::create_dir_all(&dir).expect("mkdir loro-repo");
    let db_path = dir.join("repo.sqlite3");
    let conn = Connection::open(&db_path).expect("open loro db");
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
             CREATE TABLE docs (
               doc_id TEXT PRIMARY KEY,
               snapshot BLOB NOT NULL,
               updated_at INTEGER NOT NULL,
               snapshot_digest TEXT
             );
             CREATE TABLE doc_updates (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               doc_id TEXT NOT NULL,
               update_data BLOB NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE meta_snapshot (
               id INTEGER PRIMARY KEY,
               snapshot BLOB NOT NULL,
               updated_at INTEGER NOT NULL,
               snapshot_digest TEXT
             );
             CREATE TABLE meta_updates (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               update_data BLOB NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE doc_cursor_urls (
               doc_id TEXT NOT NULL,
               stream_url TEXT NOT NULL,
               PRIMARY KEY (doc_id, stream_url)
             );
             CREATE TABLE remote_cursors (
               stream_url TEXT PRIMARY KEY,
               next_offset TEXT NOT NULL,
               server_lower_bound_version TEXT NOT NULL,
               updated_at_ms INTEGER NOT NULL
             );",
    )
    .expect("init schema");
    (db_path, conn)
}

fn make_entry(id: &str, role: &str, user_id: Option<&str>, text: &str, ts: i64) -> LoroValue {
    let mut map = HashMap::new();
    map.insert("id".to_owned(), LoroValue::String(id.into()));
    map.insert("role".to_owned(), LoroValue::String(role.into()));
    if let Some(uid) = user_id {
        map.insert("userId".to_owned(), LoroValue::String(uid.into()));
    }
    map.insert("timestamp".to_owned(), LoroValue::I64(ts));
    let mut item = HashMap::new();
    item.insert("type".to_owned(), LoroValue::String("text".into()));
    item.insert("text".to_owned(), LoroValue::String(text.into()));
    map.insert(
        "items".to_owned(),
        LoroValue::List(vec![LoroValue::Map(item.into())].into()),
    );
    LoroValue::Map(map.into())
}

fn write_meta_session(conn: &Connection, sessions: &[(&str, &str, &str)]) {
    let mut flock = Flock::create(FormatConfig::v1(), "test-peer").expect("flock");
    for (sid, title, user_id) in sessions {
        let room = format!("session-{sid}");
        flock
            .put(vec![json!("e"), json!(room)], json!(true), Some(1000))
            .expect("put e");
        flock
            .put(
                vec![json!("m"), json!(room), json!("title")],
                json!(title),
                Some(1000),
            )
            .expect("put title");
        flock
            .put(
                vec![json!("m"), json!(room), json!("userId")],
                json!(user_id),
                Some(1000),
            )
            .expect("put userId");
    }
    let bytes = flock.export_file_bytes().expect("export flock").to_vec();
    conn.execute(
        "INSERT INTO meta_snapshot (id, snapshot, updated_at) VALUES (1, ?1, 1000)",
        params![bytes],
    )
    .expect("insert meta");
}

fn vv_to_json(vv: &loro::VersionVector) -> String {
    let mut map = serde_json::Map::new();
    for (peer, counter) in vv.iter() {
        map.insert(peer.to_string(), json!(counter));
    }
    Value::Object(map).to_string()
}

fn write_roost_fixture(
    data_dir: &Path,
    ws: &str,
    configure: impl FnOnce(&Store, &Arc<dyn Storage>),
) -> std::path::PathBuf {
    let db_path = data_dir.join("roost-history.sqlite3");
    let storage: Arc<dyn Storage> =
        Arc::new(SqliteStorage::open(&db_path).expect("open roost sqlite"));
    let store = Store::open_with_options(
        Arc::clone(&storage),
        Arc::new(|_: &str, _: &OwnerId| true),
        Arc::new(SystemClock),
        4,
        StoreOptions::default(),
    )
    .expect("open roost store");
    configure(&store, &storage);
    drop(store);
    drop(storage);
    let _ = ws;
    db_path
}

fn roost_user_envelope(id: &str, user_id: Option<&str>, text: &str, ts: i64) -> Value {
    let mut content = json!({
        "id": id,
        "role": "user",
        "timestamp": ts,
        "items": [{ "type": "text", "text": text }],
    });
    if let Some(uid) = user_id {
        content["userId"] = json!(uid);
    }
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": id,
            "segmentId": "primary",
        },
        "content": content,
        "attachments": [],
    })
}

fn create_and_seal_roost_turn(
    stream: &loro_roost::StreamHandle,
    identity: Identity,
    content: Value,
) -> (loro_roost::TurnId, u32) {
    let writer = stream.writer(identity).expect("writer");
    let commit = writer.create(vec![], content).expect("create turn");
    let turn_id = commit.updates[0].turn_id;
    let _ = writer.seal(turn_id, 1).expect("seal turn");
    (turn_id, 2)
}

#[test]
fn absent_data_dir_reports_absent_without_creating_files() {
    let tmp = TempDir::new().expect("tempdir");
    let before = snapshot_tree_hashes(tmp.path());
    let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
    let after = snapshot_tree_hashes(tmp.path());

    assert_eq!(before, after);
    assert_eq!(report.sources.loro.status, StableSourceStatus::Absent);
    assert_eq!(report.sources.roost.status, StableSourceStatus::Absent);
    assert!(report.sources.loro.items.is_empty());
    assert!(report.sources.roost.items.is_empty());
}

#[test]
fn loro_synced_unsynced_unknown_and_account_filtering() {
    let tmp = TempDir::new().expect("tempdir");
    let (_, conn) = init_loro_repo_db(tmp.path(), WS);
    write_meta_session(
        &conn,
        &[
            ("sess_synced", "Synced Chat", ACCOUNT_A),
            ("sess_offline", "Offline Chat", ACCOUNT_A),
            ("sess_other", "Bob Chat", ACCOUNT_B),
            ("sess_nocursor", "Unknown Chat", ACCOUNT_A),
        ],
    );

    {
        let doc = LoroDoc::new();
        doc.set_peer_id(101).expect("peer");
        doc.get_list("history")
            .push(make_entry(
                "u_s1",
                "user",
                Some(ACCOUNT_A),
                "already synced",
                1_700_000_001_000,
            ))
            .expect("push");
        let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
        let url = format!("https://streams.test/ds/b/{WS}:s:sess_synced");
        conn.execute(
            "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            params!["session-sess_synced", snap],
        )
        .expect("doc");
        conn.execute(
            "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
            params!["session-sess_synced", url],
        )
        .expect("cursor url");
        conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '10', ?2, 2000)",
                params![url, vv_to_json(&doc.state_vv())],
            )
            .expect("remote cursor");
    }

    {
        let doc = LoroDoc::new();
        doc.set_peer_id(102).expect("peer");
        doc.get_list("history")
            .push(make_entry(
                "u_o1",
                "user",
                Some(ACCOUNT_A),
                "synced prefix",
                1_700_000_002_000,
            ))
            .expect("push1");
        let confirmed_vv = doc.state_vv();
        let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
        doc.get_list("history")
            .push(make_entry(
                "u_o2",
                "user",
                Some(ACCOUNT_A),
                "offline unsynced draft",
                1_700_000_003_000,
            ))
            .expect("push2");
        doc.get_list("history")
            .push(make_entry(
                "u_o3",
                "user",
                Some(ACCOUNT_B),
                "bobs secret message",
                1_700_000_004_000,
            ))
            .expect("push3");
        let upd = doc
            .export(loro::ExportMode::updates(&confirmed_vv))
            .expect("upd");
        let url = format!("https://streams.test/ds/b/{WS}:s:sess_offline");
        conn.execute(
            "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            params!["session-sess_offline", snap],
        )
        .expect("doc");
        conn.execute(
            "INSERT INTO doc_updates (doc_id, update_data, created_at) VALUES (?1, ?2, 2000)",
            params!["session-sess_offline", upd],
        )
        .expect("upd");
        conn.execute(
            "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
            params!["session-sess_offline", url],
        )
        .expect("cursor url");
        conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '5', ?2, 2000)",
                params![url, vv_to_json(&confirmed_vv)],
            )
            .expect("remote cursor");
    }

    {
        let doc = LoroDoc::new();
        doc.set_peer_id(103).expect("peer");
        doc.get_list("history")
            .push(make_entry(
                "u_b1",
                "user",
                Some(ACCOUNT_B),
                "bob private chat",
                1_700_000_005_000,
            ))
            .expect("push");
        let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
        conn.execute(
            "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            params!["session-sess_other", snap],
        )
        .expect("doc");
    }

    {
        let doc = LoroDoc::new();
        doc.set_peer_id(104).expect("peer");
        doc.get_list("history")
            .push(make_entry(
                "u_c1",
                "user",
                Some(ACCOUNT_A),
                "cursor broken text",
                1_700_000_006_000,
            ))
            .expect("push");
        let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
        let url = format!("https://streams.test/ds/b/{WS}:s:sess_nocursor");
        conn.execute(
            "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            params!["session-sess_nocursor", snap],
        )
        .expect("doc");
        conn.execute(
            "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
            params!["session-sess_nocursor", url],
        )
        .expect("cursor url");
        conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '1', '{bad json', 2000)",
                params![url],
            )
            .expect("bad cursor");
    }

    conn.execute(
            "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES ('session-sess_corrupt', X'DEADBEEF', 1000)",
            [],
        )
        .expect("corrupt doc");

    let before = snapshot_tree_hashes(tmp.path());
    let (report, stats) =
        scan_stable_unsynced_with_stats(tmp.path(), WS, ACCOUNT_A, ScanOptions::default());
    let after = snapshot_tree_hashes(tmp.path());

    assert_eq!(
        before, after,
        "scan must never modify or create files in data_dir"
    );
    assert!(
        stats.loro_used_wal_overlay,
        "open WAL should use pure-Rust overlay"
    );
    assert_eq!(report.sources.loro.status, StableSourceStatus::Found);
    assert_eq!(report.sources.loro.skipped_other_account, 2);

    let offline = report
        .sources
        .loro
        .items
        .iter()
        .find(|i| i.entry_id == "u_o2")
        .expect("offline item found");
    assert_eq!(offline.session_id, "sess_offline");
    assert_eq!(offline.session_title.as_deref(), Some("Offline Chat"));
    assert_eq!(offline.text, "offline unsynced draft");
    assert_eq!(offline.timestamp_ms, Some(1_700_000_003_000));
    assert_eq!(offline.sync_state, SYNC_STATE_UNSYNCED);

    let unknown = report
        .sources
        .loro
        .items
        .iter()
        .find(|i| i.entry_id == "u_c1")
        .expect("corrupt-cursor item reported as unknown");
    assert_eq!(unknown.sync_state, SYNC_STATE_UNKNOWN);

    assert!(
        !report
            .sources
            .loro
            .items
            .iter()
            .any(|i| i.entry_id == "u_s1" || i.entry_id == "u_o1"),
        "already synced entries must never be reported"
    );
    assert!(
        !report
            .sources
            .loro
            .items
            .iter()
            .any(|i| i.entry_id == "u_o3" || i.entry_id == "u_b1"),
        "other account entries must never leak"
    );
    assert!(
        report
            .sources
            .loro
            .warnings
            .iter()
            .any(|w| w.code == "corrupt_doc" && w.session_id.as_deref() == Some("sess_corrupt"))
    );
    drop(conn);
}

#[test]
fn roost_synced_unsynced_other_account_and_hash_invariance() {
    let tmp = TempDir::new().expect("tempdir");
    let identity = Identity::generate();
    let generation = Generation {
        bytes: vec![0, 1],
        source: GenerationSource::AppMarker,
    };
    let stream_id = format!("{WS}:sh:rs_main");
    write_roost_fixture(tmp.path(), WS, |store, storage| {
        let registry = RemoteRegistry::new(Arc::clone(storage));
        let remote_id = registry
            .register(
                "default",
                EndpointConfig {
                    url: "https://streams.test".to_owned(),
                    stream: stream_id.clone(),
                },
                generation.clone(),
            )
            .expect("register remote");
        let scope = CoverageScope {
            remote: remote_id,
            generation,
            stream: stream_id.clone(),
        };
        let stream = store.stream(&stream_id).expect("stream");
        let (synced_turn, synced_next_seq) = create_and_seal_roost_turn(
            &stream,
            identity.clone(),
            roost_user_envelope(
                "r_synced",
                Some(ACCOUNT_A),
                "roost already uploaded",
                1_700_000_010_000,
            ),
        );
        let coverage = CoverageStore::new(Arc::clone(storage));
        for seq in 0..synced_next_seq {
            let is_seal = seq + 1 == synced_next_seq;
            coverage
                .mark_present(&scope, synced_turn, seq, [seq as u8; 32], is_seal, &[])
                .expect("mark synced");
        }
        let _ = create_and_seal_roost_turn(
            &stream,
            identity.clone(),
            roost_user_envelope(
                "r_unsynced",
                Some(ACCOUNT_A),
                "roost offline message",
                1_700_000_011_000,
            ),
        );
        let _ = create_and_seal_roost_turn(
            &stream,
            identity,
            roost_user_envelope(
                "r_bob",
                Some(ACCOUNT_B),
                "roost bob private",
                1_700_000_012_000,
            ),
        );
    });

    let before = snapshot_tree_hashes(tmp.path());
    let (report, stats) =
        scan_stable_unsynced_with_stats(tmp.path(), WS, ACCOUNT_A, ScanOptions::default());
    let after = snapshot_tree_hashes(tmp.path());

    assert_eq!(before, after, "roost scan must never mutate data_dir");
    assert_eq!(report.sources.roost.status, StableSourceStatus::Found);
    assert_eq!(report.sources.roost.skipped_other_account, 1);
    assert_eq!(report.sources.roost.items.len(), 1);
    assert_eq!(stats.roost_turns_skipped_covered, 1);
    let item = &report.sources.roost.items[0];
    assert_eq!(item.session_id, "rs_main");
    assert_eq!(item.entry_id, "r_unsynced");
    assert_eq!(item.text, "roost offline message");
    assert_eq!(item.timestamp_ms, Some(1_700_000_011_000));
    assert_eq!(item.sync_state, SYNC_STATE_UNSYNCED);
}

#[test]
fn encrypted_workspace_is_skipped_and_corrupt_source_is_isolated() {
    {
        let tmp = TempDir::new().expect("tempdir");
        let (_, _conn) = init_loro_repo_db(tmp.path(), WS);
        fs::write(
            tmp.path().join("workspace_mode_pins.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "pins": { WS: { "mode": "e2ee" } }
            }))
            .expect("json"),
        )
        .expect("write pins");
        let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
        assert_eq!(
            report.sources.loro.status,
            StableSourceStatus::SkippedEncrypted
        );
        assert_eq!(
            report.sources.roost.status,
            StableSourceStatus::SkippedEncrypted
        );
    }

    {
        let tmp = TempDir::new().expect("tempdir");
        let loro_dir = tmp.path().join("loro-repo").join(WS);
        fs::create_dir_all(&loro_dir).expect("mkdir");
        fs::write(loro_dir.join("repo.sqlite3"), b"not a sqlite database").expect("garbage");

        let identity = Identity::generate();
        let stream_id = format!("{WS}:sh:rs_ok");
        write_roost_fixture(tmp.path(), WS, |store, _storage| {
            let stream = store.stream(&stream_id).expect("stream");
            let _ = create_and_seal_roost_turn(
                &stream,
                identity,
                roost_user_envelope(
                    "r_ok",
                    Some(ACCOUNT_A),
                    "survived corrupt loro",
                    1_700_000_020_000,
                ),
            );
        });

        let before = snapshot_tree_hashes(tmp.path());
        let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
        let after = snapshot_tree_hashes(tmp.path());

        assert_eq!(before, after);
        assert_eq!(report.sources.loro.status, StableSourceStatus::Error);
        assert_eq!(report.sources.roost.status, StableSourceStatus::Found);
        assert_eq!(report.sources.roost.items[0].entry_id, "r_ok");
        assert_eq!(report.sources.roost.items[0].sync_state, SYNC_STATE_UNKNOWN);
    }

    #[cfg(unix)]
    {
        let tmp = TempDir::new().expect("tempdir");
        let outside = TempDir::new().expect("outside");
        let (_, _outside_conn) = init_loro_repo_db(outside.path(), WS);
        let loro_dir = tmp.path().join("loro-repo").join(WS);
        fs::create_dir_all(&loro_dir).expect("mkdir");
        std::os::unix::fs::symlink(
            outside
                .path()
                .join("loro-repo")
                .join(WS)
                .join("repo.sqlite3"),
            loro_dir.join("repo.sqlite3"),
        )
        .expect("symlink");
        let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
        assert_eq!(report.sources.loro.status, StableSourceStatus::Error);
        assert_eq!(
            report.sources.loro.error.as_ref().map(|e| e.code.as_str()),
            Some("symlink_rejected")
        );
    }
}

#[test]
fn cache_skips_unchanged_source_rescans_on_write_and_reuses_unchanged_docs() {
    let data_tmp = TempDir::new().expect("data_dir");
    let cache_tmp = TempDir::new().expect("cache_dir");
    let (_, conn) = init_loro_repo_db(data_tmp.path(), WS);

    // Seed 2 synced docs (checkpointed cleanly so immutable=1 path runs).
    for (idx, sid) in ["s1", "s2"].iter().enumerate() {
        let doc = LoroDoc::new();
        doc.set_peer_id(200 + idx as u64).expect("peer");
        doc.get_list("history")
            .push(make_entry(
                &format!("e_{sid}"),
                "user",
                Some(ACCOUNT_A),
                "already synced",
                1_700_000_001_000,
            ))
            .expect("push");
        let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
        let url = format!("https://streams.test/ds/b/{WS}:s:{sid}");
        conn.execute(
                "INSERT INTO docs (doc_id, snapshot, updated_at, snapshot_digest) VALUES (?1, ?2, 1000, ?3)",
                params![format!("session-{sid}"), snap, format!("dig-{sid}")],
            )
            .expect("doc");
        conn.execute(
            "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
            params![format!("session-{sid}"), url],
        )
        .expect("url");
        conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '1', ?2, 2000)",
                params![url, vv_to_json(&doc.state_vv())],
            )
            .expect("cursor");
    }
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .expect("ckpt");

    let opts = || ScanOptions {
        cache_dir: Some(cache_tmp.path().to_path_buf()),
        temp_root: None,
        cancel: None,
    };

    // 1. Cold scan: pre-filter skips full LoroDoc decode for both synced docs.
    let before = snapshot_tree_hashes(data_tmp.path());
    let (r1, s1) = scan_stable_unsynced_with_stats(data_tmp.path(), WS, ACCOUNT_A, opts());
    let after = snapshot_tree_hashes(data_tmp.path());
    assert_eq!(before, after, "data_dir must remain untouched");
    assert_eq!(r1.sources.loro.status, StableSourceStatus::Clean);
    assert!(!s1.loro_cache_hit);
    assert!(!s1.loro_used_wal_overlay);
    assert_eq!(s1.loro_docs_total, 2);
    assert_eq!(s1.loro_docs_meta_checked, 2);
    assert_eq!(s1.loro_docs_decoded, 0);

    // 2. Restart with unchanged source: source-level cache hit skips DB open completely.
    let (r2, s2) = scan_stable_unsynced_with_stats(data_tmp.path(), WS, ACCOUNT_A, opts());
    assert_eq!(r2.sources.loro.status, StableSourceStatus::Clean);
    assert!(s2.loro_cache_hit);
    assert_eq!(s2.loro_docs_meta_checked, 0);
    assert_eq!(s2.loro_docs_decoded, 0);

    // 3. Stable Lody writes one new unsynced message to s1 (into live WAL!).
    let doc1 = LoroDoc::new();
    doc1.set_peer_id(200).expect("peer");
    doc1.get_list("history")
        .push(make_entry(
            "e_s1",
            "user",
            Some(ACCOUNT_A),
            "already synced",
            1_700_000_001_000,
        ))
        .expect("push1");
    let base_vv = doc1.state_vv();
    doc1.get_list("history")
        .push(make_entry(
            "e_s1_new",
            "user",
            Some(ACCOUNT_A),
            "new offline draft in WAL",
            1_700_000_009_000,
        ))
        .expect("push2");
    let upd = doc1
        .export(loro::ExportMode::updates(&base_vv))
        .expect("upd");
    conn.execute(
        "INSERT INTO doc_updates (doc_id, update_data, created_at) VALUES ('session-s1', ?1, 9000)",
        params![upd],
    )
    .expect("insert upd");

    // 4. Rescan discovers the new message via WAL overlay, reusing cached s2!
    let before3 = snapshot_tree_hashes(data_tmp.path());
    let (r3, s3) = scan_stable_unsynced_with_stats(data_tmp.path(), WS, ACCOUNT_A, opts());
    let after3 = snapshot_tree_hashes(data_tmp.path());
    assert_eq!(before3, after3, "WAL overlay scan must not mutate data_dir");
    assert!(!s3.loro_cache_hit);
    assert!(s3.loro_used_wal_overlay);
    assert_eq!(
        s3.loro_docs_cached, 1,
        "unchanged doc s2 should reuse cache"
    );
    assert_eq!(
        s3.loro_docs_decoded, 1,
        "only modified doc s1 should decode"
    );
    assert_eq!(r3.sources.loro.status, StableSourceStatus::Found);
    assert_eq!(r3.sources.loro.items.len(), 1);
    assert_eq!(r3.sources.loro.items[0].entry_id, "e_s1_new");
    assert_eq!(r3.sources.loro.items[0].text, "new offline draft in WAL");

    drop(conn);
}

#[test]
fn cancellation_stops_scan_and_never_writes_cache() {
    let data_tmp = TempDir::new().expect("data_dir");
    let cache_tmp = TempDir::new().expect("cache_dir");
    let (_, _conn) = init_loro_repo_db(data_tmp.path(), WS);
    let cancel = Arc::new(AtomicBool::new(true));

    let (report, stats) = scan_stable_unsynced_with_stats(
        data_tmp.path(),
        WS,
        ACCOUNT_A,
        ScanOptions {
            cache_dir: Some(cache_tmp.path().to_path_buf()),
            temp_root: None,
            cancel: Some(cancel),
        },
    );
    assert!(stats.cancelled);
    assert_eq!(
        report.sources.loro.error.as_ref().map(|e| e.code.as_str()),
        Some("cancelled")
    );
    let cache_files: Vec<_> = fs::read_dir(cache_tmp.path())
        .expect("read cache dir")
        .flatten()
        .collect();
    assert!(
        cache_files.is_empty(),
        "cancelled scan must never persist cache"
    );
}

#[test]
fn cleanup_stale_temp_dirs_removes_only_verified_dead_owner_dirs() {
    let temp_root = TempDir::new().expect("temp_root");

    // 1. Dead owner with exact prefix and valid marker -> MUST remove.
    let dead_dir = temp_root.path().join(format!("{TEMP_DIR_PREFIX}dead"));
    fs::create_dir(&dead_dir).expect("mkdir dead");
    fs::write(
        dead_dir.join(TEMP_OWNER_MARKER),
        serde_json::to_vec(&TempOwnerMarker {
            magic: TEMP_OWNER_MAGIC.to_owned(),
            pid: 999_999_991, // provably non-existent PID
            nonce: "dead-nonce".to_owned(),
        })
        .expect("json"),
    )
    .expect("marker");
    fs::write(dead_dir.join("leftover.sqlite3"), b"stale").expect("leftover");

    // 2. Current live process PID -> MUST keep.
    let live_dir = temp_root.path().join(format!("{TEMP_DIR_PREFIX}live"));
    fs::create_dir(&live_dir).expect("mkdir live");
    fs::write(
        live_dir.join(TEMP_OWNER_MARKER),
        serde_json::to_vec(&TempOwnerMarker {
            magic: TEMP_OWNER_MAGIC.to_owned(),
            pid: std::process::id(),
            nonce: "live-nonce".to_owned(),
        })
        .expect("json"),
    )
    .expect("marker");

    // 3. Matching prefix but missing/invalid marker -> MUST keep.
    let unverified_dir = temp_root
        .path()
        .join(format!("{TEMP_DIR_PREFIX}unverified"));
    fs::create_dir(&unverified_dir).expect("mkdir unverified");
    fs::write(unverified_dir.join("keep.txt"), b"keep").expect("keep");

    // 4. Unrelated temp dir -> MUST keep.
    let unrelated_dir = temp_root.path().join("other-app-temp-dir");
    fs::create_dir(&unrelated_dir).expect("mkdir unrelated");
    fs::write(unrelated_dir.join("keep.txt"), b"keep").expect("keep");

    #[cfg(unix)]
    let symlink_target = {
        let target = TempDir::new().expect("target");
        fs::write(target.path().join("keep.txt"), b"keep").expect("keep");
        std::os::unix::fs::symlink(
            target.path(),
            temp_root.path().join(format!("{TEMP_DIR_PREFIX}symlink")),
        )
        .expect("symlink");
        target
    };

    let removed = cleanup_stale_scan_temp_dirs(temp_root.path());
    assert_eq!(removed, 1);
    assert!(!dead_dir.exists());
    assert!(live_dir.exists());
    assert!(unverified_dir.exists());
    assert!(unrelated_dir.exists());
    #[cfg(unix)]
    assert!(symlink_target.path().join("keep.txt").exists());
}

#[test]
fn wal_overlay_reads_committed_frames_and_ignores_uncommitted_tail() {
    let data_tmp = TempDir::new().expect("data_dir");
    let (db_path, conn) = init_loro_repo_db(data_tmp.path(), WS);

    // Insert initial synced doc and checkpoint cleanly.
    let doc_a = LoroDoc::new();
    doc_a.set_peer_id(501).expect("peer");
    doc_a
        .get_list("history")
        .push(make_entry(
            "m_committed_base",
            "user",
            Some(ACCOUNT_A),
            "base",
            1_700_000_001_000,
        ))
        .expect("push");
    let base_vv = doc_a.state_vv();
    let snap = doc_a.export(loro::ExportMode::Snapshot).expect("snap");
    let url = format!("https://streams.test/ds/b/{WS}:s:wal_s1");
    conn.execute(
        "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES ('session-wal_s1', ?1, 1000)",
        params![snap],
    )
    .expect("doc");
    conn.execute(
        "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES ('session-wal_s1', ?1)",
        params![url],
    )
    .expect("url");
    conn.execute(
            "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '1', ?2, 1000)",
            params![url, vv_to_json(&base_vv)],
        )
        .expect("cursor");
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .expect("ckpt");

    // Now write a committed unsynced update into WAL (without checkpointing).
    doc_a
        .get_list("history")
        .push(make_entry(
            "m_wal_committed",
            "user",
            Some(ACCOUNT_A),
            "visible in wal",
            1_700_000_002_000,
        ))
        .expect("push2");
    let upd_ok = doc_a
        .export(loro::ExportMode::updates(&base_vv))
        .expect("upd");
    conn.execute(
            "INSERT INTO doc_updates (doc_id, update_data, created_at) VALUES ('session-wal_s1', ?1, 2000)",
            params![upd_ok],
        )
        .expect("insert committed");

    // Append truncated garbage frame to WAL to simulate mid-crash partial write.
    let wal_path = wal_path_for(&db_path);
    assert!(fs::metadata(&wal_path).expect("wal meta").len() > 0);
    {
        use std::io::Write;
        let mut wf = fs::OpenOptions::new()
            .append(true)
            .open(&wal_path)
            .expect("open wal");
        wf.write_all(&[0xaa; 13]).expect("append partial frame");
    }

    let before = snapshot_tree_hashes(data_tmp.path());
    let (report, stats) =
        scan_stable_unsynced_with_stats(data_tmp.path(), WS, ACCOUNT_A, ScanOptions::default());
    let after = snapshot_tree_hashes(data_tmp.path());

    assert_eq!(before, after);
    assert!(stats.loro_used_wal_overlay);
    assert_eq!(report.sources.loro.items.len(), 1);
    assert_eq!(report.sources.loro.items[0].entry_id, "m_wal_committed");
    assert_eq!(report.sources.loro.items[0].text, "visible in wal");

    drop(conn);
}

#[test]
fn roost_wal_overlay_reads_dirty_wal_without_creating_sidecars() {
    let tmp = TempDir::new().expect("tempdir");
    let db_path = tmp.path().join("roost-history.sqlite3");
    let storage: Arc<dyn Storage> =
        Arc::new(SqliteStorage::open(&db_path).expect("open roost sqlite"));
    let store = Store::open_with_options(
        Arc::clone(&storage),
        Arc::new(|_: &str, _: &OwnerId| true),
        Arc::new(SystemClock),
        1,
        StoreOptions::default(),
    )
    .expect("open roost store");
    let identity = Identity::generate();
    let stream_id = format!("{WS}:sh:rs_wal");
    let stream = store.stream(&stream_id).expect("stream");
    let _ = create_and_seal_roost_turn(
        &stream,
        identity,
        roost_user_envelope(
            "r_wal_msg",
            Some(ACCOUNT_A),
            "roost message inside dirty wal",
            1_700_000_030_000,
        ),
    );
    // Intentionally keep storage & store alive so WAL stays non-empty!
    let wal_len = fs::metadata(wal_path_for(&db_path))
        .map(|m| m.len())
        .unwrap_or(0);
    assert!(wal_len > 0, "expected dirty roost WAL");

    let before = snapshot_tree_hashes(tmp.path());
    let (report, stats) =
        scan_stable_unsynced_with_stats(tmp.path(), WS, ACCOUNT_A, ScanOptions::default());
    let after = snapshot_tree_hashes(tmp.path());

    assert_eq!(before, after, "roost WAL scan must never mutate data_dir");
    assert!(stats.roost_used_wal_overlay);
    assert_eq!(report.sources.roost.status, StableSourceStatus::Found);
    assert_eq!(report.sources.roost.items.len(), 1);
    assert_eq!(report.sources.roost.items[0].entry_id, "r_wal_msg");
    assert_eq!(
        report.sources.roost.items[0].text,
        "roost message inside dirty wal"
    );

    drop(store);
    drop(storage);
}
