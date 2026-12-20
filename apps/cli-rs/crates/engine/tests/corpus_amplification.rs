#![forbid(unsafe_code)]

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, EnginePort, MachineId, SessionId, WorkspaceId,
};
use loro_repo_engine::{ClientRequest, RoomKey};
use serde_json::{Value, json};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct DeterministicRng {
    state: u64,
}

impl DeterministicRng {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self
            .state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.state
    }

    fn next_hex(&mut self, words: usize) -> String {
        let mut out = String::with_capacity(words * 8);
        for _ in 0..words {
            let v = (self.next_u64() >> 32) as u32;
            write!(&mut out, "{v:08x}").expect("write hex");
        }
        out
    }
}

fn find_namespace_sqlite_db(data_dir: &Path) -> PathBuf {
    let ns_dir = data_dir.join("loro").join("namespaces");
    std::fs::read_dir(&ns_dir)
        .expect("read namespaces dir")
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().and_then(|ext| ext.to_str()) == Some("sqlite3"))
        .expect("namespace sqlite3 database")
}

fn sqlite_total_bytes(db_path: &Path) -> u64 {
    let conn = rusqlite::Connection::open(db_path).expect("open sqlite for checkpoint");
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .expect("wal_checkpoint(TRUNCATE)");
    drop(conn);

    let main_len = std::fs::metadata(db_path).expect("db metadata").len();
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_len = std::fs::metadata(PathBuf::from(wal_os))
        .map(|m| m.len())
        .unwrap_or(0);
    main_len + wal_len
}

fn populate_meta_flock_corpus(session_count: usize, machine_ids: &[&str]) -> flock::Flock {
    let mut flock =
        flock::Flock::create(flock::FormatConfig::v1(), "seed-heavy-peer").expect("create flock");
    let mut rng = DeterministicRng::new(0x4c4f_4459_5f31_3030);
    let statuses = ["idle", "preparing", "running", "settling", "archived"];
    let agents = ["codex", "claude-code", "gemini", "kimi"];

    for (m_idx, mid) in machine_ids.iter().enumerate() {
        let room_id = format!("machine-{mid}");
        let ts = 1_700_000_000_000i64 + m_idx as i64;
        flock
            .put(vec![json!("e"), json!(&room_id)], json!(true), Some(ts))
            .expect("put machine existence");
        flock
            .put(
                vec![json!("m"), json!(&room_id), json!("id")],
                json!(mid),
                Some(ts),
            )
            .expect("put machine id");
        flock
            .put(
                vec![json!("m"), json!(&room_id), json!("name")],
                json!(format!("研发工作站-{m_idx}-{}", rng.next_hex(2))),
                Some(ts),
            )
            .expect("put machine name");
        flock
            .put(
                vec![json!("m"), json!(&room_id), json!("hostType")],
                json!("user"),
                Some(ts),
            )
            .expect("put machine hostType");
        flock
            .put(
                vec![json!("m"), json!(&room_id), json!("os")],
                json!("darwin"),
                Some(ts),
            )
            .expect("put machine os");
    }

    for i in 0..session_count {
        let sid = format!("sess_{i:04}");
        let room_id = format!("session-{sid}");
        let machine_id = machine_ids[i % machine_ids.len()];
        let status = statuses[i % statuses.len()];
        let agent = agents[i % agents.len()];
        let is_archived = status == "archived";
        let ts = 1_700_100_000_000i64 + (i as i64) * 10;
        let title = format!(
            "会话 #{i:04} — 老账号重度语料回归测试 [{}]: 多字段同步与摘要 {}",
            rng.next_hex(2),
            rng.next_hex(6)
        );
        let branch = format!("feat/corpus-{i:04}-{}", rng.next_hex(1));
        let proj_id = format!("proj_{:02}", i % 16);
        let latest_msg = format!("turn_u_{i:04}_{}", rng.next_hex(1));

        let entries: [(&str, Value); 12] = [
            ("machineId", json!(machine_id)),
            ("userId", json!("u_heavy_veteran")),
            ("rootSessionId", json!(sid)),
            (
                "project",
                json!({ "kind": "local", "localProjectId": proj_id }),
            ),
            ("baseBranch", json!(branch)),
            ("title", json!(title)),
            ("status", json!({ "type": status })),
            ("isArchived", json!(is_archived)),
            ("queuePaused", json!(i % 17 == 0)),
            ("queuedCount", json!(i % 4)),
            ("agentConfigId", json!(agent)),
            ("latestUserMsgId", json!(latest_msg)),
        ];

        flock
            .put(vec![json!("e"), json!(&room_id)], json!(true), Some(ts))
            .expect("put session existence");
        for (field, val) in entries {
            flock
                .put(
                    vec![json!("m"), json!(&room_id), json!(field)],
                    val,
                    Some(ts),
                )
                .expect("put session field");
        }
    }

    flock
}

fn populate_machine_flock_baseline(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    machine_id: &str,
    seed: u64,
) {
    let mut rng = DeterministicRng::new(seed);
    let mut mf = flock::Flock::create(flock::FormatConfig::v1(), format!("mf-seed-{machine_id}"))
        .expect("create machine flock");

    for p in 0..32 {
        let pid = format!("proj_{p:02}");
        mf.put(
            vec![json!("localProject"), json!(&pid)],
            json!({
                "id": pid,
                "name": format!("仓库项目-{p:02}-{}", rng.next_hex(2)),
                "rootPath": format!("/Users/dev/workspaces/repo-{p:02}-{}", rng.next_hex(2)),
            }),
            Some(1_700_050_000_000 + p as i64),
        )
        .expect("put localProject");
    }
    for c in 0..8 {
        let cid = format!("cfg_{c:02}");
        mf.put(
            vec![json!("acpCapability"), json!(&cid)],
            json!({
                "version": 2,
                "agent": cid,
                "models": ["default", "reasoning-high"],
                "digest": rng.next_hex(8),
            }),
            Some(1_700_060_000_000 + c as i64),
        )
        .expect("put acpCapability");
    }

    let bundle = serde_json::to_value(mf.export_json(None, None, None)).expect("export mf bundle");
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
    };
    hub.import_room_delta(ws, &room, DataPlaneDelta::FlockJson { bundle })
        .expect("import baseline machine flock");
}

#[allow(clippy::disallowed_methods)]
fn timed_reopen_and_list_sessions(
    data_dir: &Path,
    mid: MachineId,
    ws: &WorkspaceId,
) -> (
    Arc<LoroEngineHub>,
    Vec<lody_ports::SessionMetaSnapshot>,
    Duration,
    Duration,
) {
    let open_started = Instant::now();
    let hub = LoroEngineHub::open_dir(data_dir, mid).expect("cold reopen LoroEngineHub");
    let open_elapsed = open_started.elapsed();
    let client = RepoEngineClient::new(Arc::clone(&hub));
    let sessions = client
        .list_session_metas(ws)
        .expect("list all 1000 sessions after cold reopen");
    let total_elapsed = open_started.elapsed();
    (hub, sessions, open_elapsed, total_elapsed)
}

#[test]
fn heavy_1000_session_workspace_amplification_and_reopen_budget() {
    const SESSION_COUNT: usize = 1_000;
    const MAX_SINGLE_FIELD_OPLOG_BYTES: usize = 4 * 1024;
    const MAX_REOPEN_BUDGET: Duration = Duration::from_secs(10);

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path();
    let ws = WorkspaceId("lw_heavy_1000_corpus".to_string());
    let primary_mid = MachineId("m_heavy_primary".to_string());
    let machines = ["m_heavy_primary", "m_heavy_secondary", "m_heavy_laptop"];

    let mut seed_meta = populate_meta_flock_corpus(SESSION_COUNT, &machines);
    let seed_bundle = serde_json::to_value(seed_meta.export_json(None, None, None))
        .expect("serialize 1000-session seed bundle");

    let db_path;
    let baseline_snapshot_bytes: i64;
    let baseline_snap_tx: i64;
    let mf_room_id = format!("{}:mf:{}", ws.0, primary_mid.0);
    let mf_baseline_snap_tx: i64;
    let mf_baseline_snap_len: i64;
    let baseline_db_bytes: u64;

    {
        let hub = LoroEngineHub::open_dir(data_dir, primary_mid.clone()).expect("open hub");
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson {
                bundle: seed_bundle,
            },
        )
        .expect("import 1000-session meta corpus");

        for (idx, mid) in machines.iter().enumerate() {
            populate_machine_flock_baseline(&hub, &ws, mid, 0x55aa_0000 + idx as u64);
        }

        // Explicitly compact meta and primary machine-flock to establish clean snapshot baselines.
        hub.execute(ClientRequest::CompactRoom {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            writer: None,
        })
        .expect("compact meta baseline");
        hub.execute(ClientRequest::CompactRoom {
            namespace: ws.0.clone(),
            room: RoomKey::flock(mf_room_id.clone()),
            writer: None,
        })
        .expect("compact machine flock baseline");

        db_path = find_namespace_sqlite_db(data_dir);
        {
            let conn = rusqlite::Connection::open(&db_path).expect("open sqlite");
            let meta_oplog_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
                    [],
                    |row| row.get(0),
                )
                .expect("meta baseline oplog count");
            assert_eq!(meta_oplog_count, 0, "baseline meta oplog must be drained");

            let (tx, snap_len): (i64, i64) = conn
                .query_row(
                    "SELECT tx_id, length(snapshot) FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("meta baseline snapshot row");
            baseline_snap_tx = tx;
            baseline_snapshot_bytes = snap_len;
            assert!(
                baseline_snapshot_bytes > 40_000,
                "1000-session baseline snapshot should be substantial, got {baseline_snapshot_bytes} bytes"
            );

            let (mf_tx, mf_len): (i64, i64) = conn
                .query_row(
                    "SELECT tx_id, length(snapshot) FROM v2_room_snapshots WHERE room_kind = 2 AND room_id = ?1",
                    rusqlite::params![&mf_room_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("mf baseline snapshot row");
            mf_baseline_snap_tx = mf_tx;
            mf_baseline_snap_len = mf_len;
        }

        baseline_db_bytes = sqlite_total_bytes(&db_path);

        // Execute 10 consecutive single-field incremental updates on the 1,000-session `meta` room
        // via `import_room_delta` (FLKD compact delta path) AND 10 `sorbet_bridge`-style
        // `flock_put_batch` updates on the machine-flock room.
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: mf_room_id.clone(),
        };
        let mut expected_meta_updates: Vec<(String, &'static str, Value)> = Vec::new();
        for step in 0..10 {
            let target_idx = step * 97;
            let target_sid = format!("sess_{target_idx:04}");
            let room_key_id = format!("session-{target_sid}");
            let mut delta_peer =
                flock::Flock::create(flock::FormatConfig::v1(), format!("delta-peer-{step:02}"))
                    .expect("delta peer");
            let ts = 1_800_000_000_000i64 + step as i64;
            let (field, next_val) = if step % 2 == 0 {
                (
                    "title",
                    json!(format!(
                        "增量更新 #{step:02} — 轻量单字段修改测试 ({target_sid})"
                    )),
                )
            } else {
                ("status", json!({ "type": "running" }))
            };
            delta_peer
                .put(
                    vec![json!("m"), json!(&room_key_id), json!(field)],
                    next_val.clone(),
                    Some(ts),
                )
                .expect("put single delta field");
            let delta_bundle = serde_json::to_value(delta_peer.export_json(None, None, None))
                .expect("export delta bundle");
            hub.import_room_delta(
                &ws,
                &DataPlaneRoom::Meta,
                DataPlaneDelta::FlockJson {
                    bundle: delta_bundle,
                },
            )
            .expect("import single-field meta delta");
            expected_meta_updates.push((target_sid, field, next_val));

            let creds_val = json!({
                "v": 1,
                "mirroredAt": 1_800_000_000_000u64 + step as u64,
                "credentials": [{ "providerId": "anthropic", "type": "oauth", "step": step }],
            });
            let providers_val = json!({
                "v": 1,
                "mirroredAt": 1_800_000_000_000u64 + step as u64,
                "providers": [{ "id": "openai", "label": format!("Provider-{step:02}") }],
            });
            let models_val = json!({
                "v": 1,
                "mirroredAt": 1_800_000_000_000u64 + step as u64,
                "models": [{ "id": format!("model-{step:02}"), "enabled": true }],
            });
            hub.flock_put_batch(
                &ws,
                &mf_room,
                &[
                    (&["sorbetStore", "credentials"], &creds_val),
                    (&["sorbetStore", "providers"], &providers_val),
                    (&["sorbetStore", "models"], &models_val),
                ],
            )
            .expect("sorbet-style flock_put_batch");
        }

        // Assert snapshots were NOT rewritten during single-field incremental updates,
        // and every v2_room_oplog row is a compact FLKD delta under 4 KiB.
        let post_delta_db_bytes = sqlite_total_bytes(&db_path);
        let conn = rusqlite::Connection::open(&db_path).expect("open sqlite post-delta");

        let (post_snap_tx, post_snap_len): (i64, i64) = conn
            .query_row(
                "SELECT tx_id, length(snapshot) FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("post-delta meta snapshot");
        assert_eq!(
            (post_snap_tx, post_snap_len),
            (baseline_snap_tx, baseline_snapshot_bytes),
            "10 single-field deltas must NOT rewrite full meta room snapshot"
        );

        let (mf_post_tx, mf_post_len): (i64, i64) = conn
            .query_row(
                "SELECT tx_id, length(snapshot) FROM v2_room_snapshots WHERE room_kind = 2 AND room_id = ?1",
                rusqlite::params![&mf_room_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("post-delta mf snapshot");
        assert_eq!(
            (mf_post_tx, mf_post_len),
            (mf_baseline_snap_tx, mf_baseline_snap_len),
            "sorbet-style flock_put_batch must NOT rewrite full machine-flock snapshot"
        );

        let meta_deltas: Vec<Vec<u8>> = {
            let mut stmt = conn
                .prepare(
                    "SELECT payload FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta' ORDER BY tx_id ASC",
                )
                .expect("prepare meta oplog query");
            stmt.query_map([], |row| row.get(0))
                .expect("query meta oplog")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect meta oplog")
        };
        assert_eq!(meta_deltas.len(), 10, "expected 10 meta oplog entries");

        let mut max_meta_delta_bytes = 0usize;
        for (idx, payload) in meta_deltas.iter().enumerate() {
            assert!(
                payload.starts_with(b"FLKD"),
                "meta oplog entry {idx} must use FLKD compact delta format"
            );
            assert!(
                payload.len() < MAX_SINGLE_FIELD_OPLOG_BYTES,
                "meta oplog entry {idx} size ({} bytes) exceeded 4 KiB budget",
                payload.len()
            );
            max_meta_delta_bytes = max_meta_delta_bytes.max(payload.len());
        }

        let mf_deltas: Vec<Vec<u8>> = {
            let mut mf_stmt = conn
                .prepare(
                    "SELECT payload FROM v2_room_oplog WHERE room_kind = 2 AND room_id = ?1 ORDER BY tx_id ASC",
                )
                .expect("prepare mf oplog query");
            mf_stmt
                .query_map(rusqlite::params![&mf_room_id], |row| row.get(0))
                .expect("query mf oplog")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect mf oplog")
        };
        assert_eq!(
            mf_deltas.len(),
            10,
            "expected 10 machine-flock oplog entries"
        );
        let mut max_mf_delta_bytes = 0usize;
        for (idx, payload) in mf_deltas.iter().enumerate() {
            assert!(
                payload.starts_with(b"FLKD"),
                "mf oplog entry {idx} must use FLKD compact delta format"
            );
            assert!(
                payload.len() < MAX_SINGLE_FIELD_OPLOG_BYTES,
                "mf oplog entry {idx} size ({} bytes) exceeded 4 KiB budget",
                payload.len()
            );
            max_mf_delta_bytes = max_mf_delta_bytes.max(payload.len());
        }

        let max_allowed_db_bytes = baseline_db_bytes * 2 + 1024 * 1024;
        assert!(
            post_delta_db_bytes < max_allowed_db_bytes,
            "SQLite DB amplification exceeded budget: baseline={baseline_db_bytes}, post_delta={post_delta_db_bytes}, max_allowed={max_allowed_db_bytes}"
        );

        drop(conn);
        drop(hub);

        // Cold reopen after hub eviction + full 1,000-session hydration.
        let (reopened, all_sessions, open_elapsed, total_reopen_elapsed) =
            timed_reopen_and_list_sessions(data_dir, primary_mid, &ws);
        let client = RepoEngineClient::new(Arc::clone(&reopened));
        assert_eq!(
            all_sessions.len(),
            SESSION_COUNT,
            "all 1,000 sessions must be readable after cold reopen"
        );

        // Verify unmodified Chinese/PRNG title and all 10 incremental updates survived reopen.
        let unmodified = client
            .read_session_meta(&ws, &SessionId("sess_0001".to_string()))
            .expect("read sess_0001")
            .expect("sess_0001 present");
        let unmodified_title = unmodified.title.as_deref().unwrap_or("");
        assert!(
            unmodified_title.starts_with("会话 #0001 — 老账号重度语料回归测试"),
            "unexpected unmodified session title: {unmodified_title}"
        );

        for (sid, field, expected_val) in &expected_meta_updates {
            let room_key_id = format!("session-{sid}");
            let actual = reopened
                .flock_get_optional(&ws, &RoomKey::meta(), &["m", &room_key_id, field])
                .expect("read updated session field after reopen")
                .expect("updated field present");
            assert_eq!(
                &actual, expected_val,
                "delta mismatch after reopen for {sid}.{field}"
            );
        }

        let latest_models = reopened
            .flock_get_value(&ws, &mf_room, &["sorbetStore", "models"])
            .expect("read sorbetStore.models after reopen")
            .expect("sorbetStore.models present");
        assert_eq!(latest_models["models"][0]["id"], json!("model-09"));

        assert!(
            total_reopen_elapsed < MAX_REOPEN_BUDGET,
            "cold reopen + 1000-session hydration exceeded CI budget: {total_reopen_elapsed:?} >= {MAX_REOPEN_BUDGET:?}"
        );

        let amplification_ratio = post_delta_db_bytes as f64 / baseline_db_bytes.max(1) as f64;
        println!(
            "[corpus_amplification] sessions={SESSION_COUNT} baseline_snapshot_bytes={baseline_snapshot_bytes} \
             baseline_db_bytes={baseline_db_bytes} post_delta_db_bytes={post_delta_db_bytes} \
             amplification_ratio={amplification_ratio:.3}x max_meta_flkd_bytes={max_meta_delta_bytes} \
             max_mf_flkd_bytes={max_mf_delta_bytes} open_ms={} cold_reopen_hydrate_ms={}",
            open_elapsed.as_millis(),
            total_reopen_elapsed.as_millis()
        );
    }
}

#[test]
fn legacy_flok_v1_snapshot_upgrades_to_v2_and_reopens_cleanly() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path();
    let ws = WorkspaceId("lw_legacy_flok_v1".to_string());
    let mid = MachineId("m_legacy_v1".to_string());

    // Build a genuine legacy `FLOK` (v1 B-tree) snapshot using flock-rs's v1 file encoder.
    let mut legacy =
        flock::Flock::create(flock::FormatConfig::v1(), "legacy-v1-peer").expect("create flock");
    for i in 0..40 {
        let sid = format!("legacy_sess_{i:03}");
        let room_id = format!("session-{sid}");
        let ts = 1_650_000_000_000i64 + i as i64;
        legacy
            .put(vec![json!("e"), json!(&room_id)], json!(true), Some(ts))
            .expect("put legacy existence");
        legacy
            .put(
                vec![json!("m"), json!(&room_id), json!("title")],
                json!(format!("旧版 FLOK v1 快照会话 #{i:03} — 中文元数据兼容性")),
                Some(ts),
            )
            .expect("put legacy title");
        legacy
            .put(
                vec![json!("m"), json!(&room_id), json!("status")],
                json!({ "type": "idle" }),
                Some(ts),
            )
            .expect("put legacy status");
    }
    #[allow(deprecated)]
    let flok_v1_bytes = legacy
        .export_file_deprecated_v1_bytes()
        .expect("encode legacy FLOK v1 snapshot");
    assert!(
        flok_v1_bytes.starts_with(b"FLOK"),
        "legacy fixture must have FLOK v1 magic header"
    );

    // Path A: Import legacy FLOK v1 snapshot via ImportRoomState, write incremental delta, compact
    // to native FLK2 v2 snapshot, and verify multi-generation reopen stability.
    {
        let hub = LoroEngineHub::open_dir(data_dir, mid.clone()).expect("open hub");
        hub.ensure_room(&ws, &RoomKey::meta(), Default::default())
            .expect("ensure meta room");
        hub.execute(ClientRequest::ImportRoomState {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            snapshot_b64: Some(STANDARD.encode(&flok_v1_bytes)),
            updates_b64: Vec::new(),
            enqueue_outbox: false,
            writer: None,
        })
        .expect("import legacy FLOK v1 snapshot");

        hub.flock_put(
            &ws,
            &RoomKey::meta(),
            &["m", "session-legacy_sess_017", "title"],
            &json!("升级后增量修改 #017 (v1 -> v2)"),
        )
        .expect("write incremental update on upgraded FLOK room");
    }

    let db_path = find_namespace_sqlite_db(data_dir);
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open sqlite");
        let oplog_payload: Vec<u8> = conn
            .query_row(
                "SELECT payload FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
                [],
                |row| row.get(0),
            )
            .expect("post-upgrade FLKD oplog row");
        assert!(
            oplog_payload.starts_with(b"FLKD"),
            "incremental write on FLOK room must emit compact FLKD oplog"
        );
        assert!(
            oplog_payload.len() < 4096,
            "incremental oplog on FLOK room must stay compact, got {} bytes",
            oplog_payload.len()
        );
    }

    // Reopen, compact to v2 FLK2 snapshot, and verify multi-generation import -> compact -> reopen.
    {
        let hub2 = LoroEngineHub::open_dir(data_dir, mid.clone()).expect("reopen before compact");
        hub2.execute(ClientRequest::CompactRoom {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            writer: None,
        })
        .expect("compact upgraded FLOK room to FLK2");

        let conn = rusqlite::Connection::open(&db_path).expect("open sqlite after compact");
        let oplog_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
                [],
                |row| row.get(0),
            )
            .expect("oplog count after compact");
        assert_eq!(oplog_count, 0, "compaction must drain oplog");

        let snap_bytes: Vec<u8> = conn
            .query_row(
                "SELECT snapshot FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
                [],
                |row| row.get(0),
            )
            .expect("snapshot bytes after compact");
        assert!(
            snap_bytes.starts_with(b"FLK2"),
            "compacted snapshot must upgrade from FLOK v1 to FLK2 v2"
        );

        // Second generation: delta import -> compact -> reopen.
        let mut gen2_peer =
            flock::Flock::create(flock::FormatConfig::v1(), "gen2-peer").expect("create gen2 peer");
        gen2_peer
            .put(
                vec![
                    json!("m"),
                    json!("session-legacy_sess_039"),
                    json!("status"),
                ],
                json!({ "type": "running" }),
                Some(1_700_000_000_000),
            )
            .expect("put gen2 status");
        let gen2_bundle = serde_json::to_value(gen2_peer.export_json(None, None, None))
            .expect("export gen2 bundle");
        hub2.import_room_delta(
            &ws,
            &DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson {
                bundle: gen2_bundle,
            },
        )
        .expect("import gen2 delta");
        hub2.execute(ClientRequest::CompactRoom {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            writer: None,
        })
        .expect("compact gen2");
    }

    // Path B: Also verify an on-disk legacy `FLOK` blob stored directly in `v2_room_snapshots`
    // loads losslessly on cold reopen and upgrades cleanly on compaction.
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open sqlite for on-disk FLOK test");
        conn.execute(
            "UPDATE v2_room_snapshots SET snapshot = ?1 WHERE room_kind = 3 AND room_id = 'meta'",
            rusqlite::params![&flok_v1_bytes],
        )
        .expect("inject legacy FLOK bytes into v2_room_snapshots");
    }
    {
        let hub_on_disk =
            LoroEngineHub::open_dir(data_dir, mid.clone()).expect("open hub with on-disk FLOK");
        let legacy_000 = hub_on_disk
            .flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "session-legacy_sess_000", "title"],
            )
            .expect("read legacy_sess_000 from on-disk FLOK")
            .expect("legacy_sess_000 present");
        assert_eq!(
            legacy_000,
            json!("旧版 FLOK v1 快照会话 #000 — 中文元数据兼容性")
        );

        hub_on_disk
            .flock_put(
                &ws,
                &RoomKey::meta(),
                &["m", "session-legacy_sess_017", "title"],
                &json!("升级后增量修改 #017 (v1 -> v2)"),
            )
            .expect("write after on-disk FLOK load");
        hub_on_disk
            .flock_put(
                &ws,
                &RoomKey::meta(),
                &["m", "session-legacy_sess_039", "status"],
                &json!({ "type": "running" }),
            )
            .expect("write gen2 status after on-disk FLOK load");
        hub_on_disk
            .execute(ClientRequest::CompactRoom {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                writer: None,
            })
            .expect("compact on-disk FLOK to FLK2");
    }

    let final_hub = LoroEngineHub::open_dir(data_dir, mid).expect("final cold reopen");
    let client = RepoEngineClient::new(Arc::clone(&final_hub));
    let metas = client
        .list_session_metas(&ws)
        .expect("list all 40 upgraded sessions");
    assert_eq!(metas.len(), 40);
    assert_eq!(
        final_hub
            .flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "session-legacy_sess_000", "title"]
            )
            .expect("read 000")
            .expect("000 present"),
        json!("旧版 FLOK v1 快照会话 #000 — 中文元数据兼容性")
    );
    assert_eq!(
        final_hub
            .flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "session-legacy_sess_017", "title"]
            )
            .expect("read 017")
            .expect("017 present"),
        json!("升级后增量修改 #017 (v1 -> v2)")
    );
    assert_eq!(
        final_hub
            .flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "session-legacy_sess_039", "status"],
            )
            .expect("read 039")
            .expect("039 present"),
        json!({ "type": "running" })
    );

    let conn = rusqlite::Connection::open(&db_path).expect("open final sqlite");
    let final_snap: Vec<u8> = conn
        .query_row(
            "SELECT snapshot FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
            [],
            |row| row.get(0),
        )
        .expect("final snapshot bytes");
    assert!(
        final_snap.starts_with(b"FLK2"),
        "final snapshot on disk must remain FLK2 v2"
    );
}

#[test]
#[ignore = "manual RSS/CPU benchmark for Flock sync hot path"]
#[allow(clippy::disallowed_methods)]
fn flock_sync_hot_path_bench() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    let _guard = rt.enter();

    let machine_ids = ["m-bench-01", "m-bench-02", "m-bench-03"];
    let mut seed_flock = populate_meta_flock_corpus(2_500, &machine_ids);
    let flk2_bytes = seed_flock.export_file_v2_bytes().expect("export FLK2");
    let flk2_len = flk2_bytes.len();
    drop(seed_flock);

    let tmp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-flock-sync-bench".to_string());
    let mid = MachineId("m-bench-01".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid).expect("open hub");
    let meta = DataPlaneRoom::Meta;

    let t_boot = Instant::now();
    let snap_delta = DataPlaneDelta::FlockBinary {
        data_base64: STANDARD.encode(&flk2_bytes),
    };
    drop(flk2_bytes);
    let mut have_ver = hub
        .import_room_delta_and_merge_version(&ws, &meta, None, snap_delta)
        .expect("bootstrap import");
    let boot_ms = t_boot.elapsed().as_secs_f64() * 1000.0;

    // Seed initial export baseline (mirrors post-bootstrap push check).
    let t_first_exp = Instant::now();
    let first = hub
        .export_room_delta(&ws, &meta, have_ver.as_deref())
        .expect("first export");
    assert!(
        first.payload.is_none(),
        "post-bootstrap export must not echo imported snapshot"
    );
    if let Some(v) = first.server_version {
        have_ver = Some(v);
    }
    let first_exp_ms = t_first_exp.elapsed().as_secs_f64() * 1000.0;

    let rounds = 40usize;
    let t_loop = Instant::now();
    let mut noop_exports = 0usize;
    let mut delta_exports = 0usize;
    for r in 0..rounds {
        // 1) Remote FLKD update (1 key) + 2x no-op export (mirrors handle_remote_crdt_items)
        let mut entries = std::collections::BTreeMap::new();
        entries.insert(
            format!("[\"m\",\"session-sess_{:04}\",\"title\"]", r % 2_500),
            flock::ExportRecord {
                d: Some(json!(format!("remote-title-{r}"))),
                c: format!("{},0,peer-remote", 1_700_900_000_000i64 + r as i64 * 100),
                m: None,
            },
        );
        let flkd = flock::ChangeReport::from_export_bundle(flock::ExportBundle {
            version: 0,
            entries,
        })
        .expect("report")
        .to_compact_delta()
        .expect("flkd");
        let delta = DataPlaneDelta::FlockBinary {
            data_base64: STANDARD.encode(flkd),
        };
        have_ver = hub
            .import_room_delta_and_merge_version(&ws, &meta, have_ver.as_deref(), delta)
            .expect("import flkd");

        for _ in 0..2 {
            let res = hub
                .export_room_delta(&ws, &meta, have_ver.as_deref())
                .expect("noop export");
            assert!(res.payload.is_none(), "expected no-op export after import");
            noop_exports += 1;
        }

        // 2) Local write (2 keys) + incremental export (mirrors notify_room_updated -> push)
        let sid = format!("session-sess_{:04}", (r * 7) % 2_500);
        let status_val = json!({ "type": "running", "round": r });
        let ts_val = json!(1_700_999_000_000i64 + r as i64);
        let k1 = ["m", sid.as_str(), "status"];
        let k2 = ["m", sid.as_str(), "updatedAt"];
        hub.flock_put_batch(&ws, &meta, &[(&k1[..], &status_val), (&k2[..], &ts_val)])
            .expect("local put batch");
        let pushed = hub
            .export_room_delta(&ws, &meta, have_ver.as_deref())
            .expect("incremental export");
        let Some(DataPlaneDelta::FlockJson { bundle }) = pushed.payload else {
            panic!("expected FlockJson delta after local write");
        };
        let exported_count = bundle
            .get("entries")
            .and_then(Value::as_object)
            .map(|m| m.len())
            .unwrap_or(0);
        assert_eq!(exported_count, 2, "must export only the 2 changed keys");
        have_ver = pushed.server_version;
        delta_exports += 1;
    }
    let loop_ms = t_loop.elapsed().as_secs_f64() * 1000.0;
    eprintln!(
        "BENCH_RESULT flk2_bytes={flk2_len} boot_ms={boot_ms:.1} first_exp_ms={first_exp_ms:.1} loop_ms={loop_ms:.1} rounds={rounds} noop_exports={noop_exports} delta_exports={delta_exports}"
    );
}
