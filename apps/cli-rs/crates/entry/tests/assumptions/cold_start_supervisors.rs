use super::*;

#[test]
fn live_daemon_cold_start_reconciles_trusted_ts_submitting_without_session_create_and_skips_untrusted_workspaces()
 {
    use rusqlite::{Connection, params};
    use sha2::{Digest, Sha256};

    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-cold-d23");
    let home_dir = sandbox.path().join("h-cold-d23");
    let prep_event_log = sandbox.path().join("prep-acp.jsonl");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let mid = "machine-d23-cold";
    let uid = "local:d23owner";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", mid, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    fs::write(
        data_dir.join("local-identity.json"),
        serde_json::to_vec_pretty(&json!({
            "userId": uid,
            "createdAt": "2026-12-13T00:00:00Z"
        }))
        .unwrap(),
    )
    .unwrap();

    let ws_active = "lw_d23_ts_active";
    let ws_clean = "lw_d23_clean";
    let ws_disabled = "lw_d23_disabled";
    let ws_archived = "lw_d23_archived";
    let ws_e2ee = "lw_d23_e2ee";
    let ws_foreign_m = "lw_d23_foreign_m";
    let ws_foreign_u = "lw_d23_foreign_u";
    let ws_imported = "lw_d23_imported";
    let ws_unregistered = "lw_d23_unregistered";

    // Match TS cli-platform.ts shape for lw_d23_ts_active (contentMode & per-ws machine omitted).
    let catalog = json!({
        "version": 1,
        "identity": { "userId": uid },
        "machine": { "machineId": mid, "machineName": "d23-host" },
        "workspaces": [
            {
                "workspaceId": ws_active,
                "name": "Local",
                "slug": "local",
                "role": "owner",
                "state": "active"
            },
            {
                "workspaceId": ws_clean,
                "name": "Clean",
                "slug": "local",
                "role": "owner",
                "state": "active"
            },
            {
                "workspaceId": ws_disabled,
                "slug": "local",
                "role": "owner",
                "state": "disabled"
            },
            {
                "workspaceId": ws_archived,
                "slug": "local",
                "role": "owner",
                "state": "active",
                "archived": true
            },
            {
                "workspaceId": ws_e2ee,
                "slug": "local",
                "role": "owner",
                "state": "active",
                "contentMode": "e2ee"
            },
            {
                "workspaceId": ws_foreign_m,
                "slug": "local",
                "role": "owner",
                "state": "active",
                "machine": { "machineId": "machine-other" }
            },
            {
                "workspaceId": ws_foreign_u,
                "slug": "local",
                "role": "owner",
                "state": "active",
                "accessSnapshot": { "ownerUserId": "local:other-user" }
            },
            {
                "workspaceId": ws_imported,
                "slug": "local",
                "role": "owner",
                "state": "active",
                "imported": true
            }
        ],
        "sessions": []
    });
    fs::write(
        data_dir.join("workspace-catalog.json"),
        serde_json::to_vec_pretty(&catalog).unwrap(),
    )
    .unwrap();

    let automation_dir = data_dir.join("automations");
    fs::create_dir_all(&automation_dir).unwrap();
    let db_path_for = |ws_id: &str| {
        let key_json = json!([mid, ws_id]).to_string();
        let digest = hex_sha256_bytes(key_json.as_bytes());
        automation_dir.join(format!("{digest}.sqlite"))
    };
    let hex_sha256 = |ws_id: &str| -> PathBuf { db_path_for(ws_id) };
    fn hex_sha256_bytes(input: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(input);
        h.finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<Vec<_>>()
            .join("")
    }

    let seed_ts_submitting_db = |ws_id: &str, owner: &str, rcpt_id: &str, target_sid: &str| {
        let path = hex_sha256(ws_id);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS capacity (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS work (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS turn_observations (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             PRAGMA user_version = 4;",
        )
        .unwrap();
        let now_old = 1_000i64;
        let rcpt = json!({
            "id": rcpt_id,
            "deliveryId": format!("del_{rcpt_id}"),
            "state": "submitting",
            "reason": "automation begin",
            "rule": {
                "id": format!("rule_{rcpt_id}"),
                "revision": 1,
                "ownerUserId": owner,
                "scope": { "workspaceId": ws_id, "sessionId": target_sid }
            },
            "event": {
                "id": format!("ev_{rcpt_id}"),
                "source": "automation/ts",
                "type": "automation.condition.completed",
                "data": { "resumeText": "resume" }
            },
            "intent": {
                "key": "resume",
                "action": {
                    "kind": "agent.invoke",
                    "parameters": {
                        "target": { "kind": "existing", "sessionId": target_sid, "onUnavailable": "blocked" }
                    }
                }
            },
            "sessionId": target_sid,
            "turnId": format!("turn_missing_{rcpt_id}"),
            "attempts": 1,
            "retryAt": now_old,
            "createdAt": now_old,
            "updatedAt": now_old
        });
        conn.execute(
            "INSERT INTO receipts (id, delivery_id, state, updated_at, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![rcpt_id, format!("del_{rcpt_id}"), "submitting", now_old, rcpt.to_string()],
        )
        .unwrap();
    };

    // Pre-seed a persisted session in ws_active's Loro Meta on disk (simulating a prior TS
    // session whose automation receipt later got stuck in `submitting` without history),
    // then shut down cleanly so Phase 2 starts completely cold with ZERO session/create calls.
    {
        let mut prep_child = Command::new(&lody_bin)
            .args(["daemon", "run"])
            .env("LODY_DATA_DIR", &data_dir)
            .env("HOME", &home_dir)
            .env("LODY_PLATFORM", "local")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn prep daemon");
        let prep_deadline = Instant::now() + Duration::from_secs(10);
        let prep_meta = loop {
            if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
                break m;
            }
            assert!(
                Instant::now() < prep_deadline,
                "prep daemon did not become ready"
            );
            std::thread::yield_now();
        };
        let prep_tok = prep_meta.token.as_deref();
        let (sc_code, sc_body) = send_unix_http(
            Path::new(&prep_meta.control_socket_path),
            "POST",
            "/session-control",
            prep_tok,
            Some(&json!({
                "type": "session/create",
                "workspaceId": ws_active,
                "sessionId": "00000000-0000-4000-8000-00000000d239",
                "userTurnId": "turn-prep-seed-1",
                "acpSessionConfig": {
                    "cliType": "custom",
                    "command": acp_bin,
                    "args": [&prep_event_log],
                },
                "prompt": "[SCRIPTED:REPLY:seeded]"
            })),
        )
        .unwrap();
        assert_eq!(sc_code, 200, "{sc_body}");
        let (sd_code, sd_body) = send_unix_http(
            Path::new(&prep_meta.control_socket_path),
            "POST",
            "/daemon-shutdown",
            prep_tok,
            Some(&json!({})),
        )
        .unwrap();
        assert_eq!(sd_code, 200, "{sd_body}");
        let _ = prep_child.wait();
    }

    let seeded_sid = "00000000-0000-4000-8000-00000000d239";
    let missing_sid = "00000000-0000-4000-8000-00000000d23a";
    seed_ts_submitting_db(ws_active, uid, "rcpt_d23_active", seeded_sid);
    seed_ts_submitting_db(ws_active, uid, "rcpt_d23_unknown", missing_sid);
    seed_ts_submitting_db(ws_disabled, uid, "rcpt_d23_disabled", seeded_sid);
    seed_ts_submitting_db(ws_archived, uid, "rcpt_d23_archived", seeded_sid);
    seed_ts_submitting_db(ws_e2ee, uid, "rcpt_d23_e2ee", seeded_sid);
    seed_ts_submitting_db(ws_foreign_m, uid, "rcpt_d23_foreign_m", seeded_sid);
    seed_ts_submitting_db(
        ws_foreign_u,
        "local:other-user",
        "rcpt_d23_foreign_u",
        seeded_sid,
    );
    seed_ts_submitting_db(ws_imported, uid, "rcpt_d23_imported", seeded_sid);
    seed_ts_submitting_db(ws_unregistered, uid, "rcpt_d23_unregistered", seeded_sid);
    assert!(!hex_sha256(ws_clean).exists());

    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody daemon");
    let _guard = DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    };

    let ready_deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
            break m;
        }
        assert!(
            Instant::now() < ready_deadline,
            "daemon did not become ready"
        );
        std::thread::yield_now();
    };
    let tok = meta.token.as_deref();
    let control_sock = Path::new(&meta.control_socket_path);

    let (st_code, st_body) =
        send_unix_http(Path::new(&meta.socket_path), "GET", "/state", tok, None).unwrap();
    assert_eq!(st_code, 200, "{st_body}");
    let st_json: Value = serde_json::from_str(&st_body).unwrap();
    assert_eq!(st_json["mountedWorkspaces"], json!([ws_active]));
    assert!(
        !hex_sha256(ws_clean).exists(),
        "clean registered local workspace must not create an empty automation db"
    );

    // Without ANY /session-control session/create, /automation-control activities on ws_active
    // must already report `rcpt_d23_active` re-dispatched & `settled` (and `rcpt_d23_unknown`
    // targeting a missing session reconciled to `unknown`).
    let reconcile_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (ac_code, ac_body) = send_unix_http(
            control_sock,
            "POST",
            "/automation-control",
            tok,
            Some(&json!({
                "machineId": mid,
                "workspaceId": ws_active,
                "requesterSessionId": seeded_sid,
                "command": { "type": "activities" }
            })),
        )
        .unwrap();
        assert_eq!(ac_code, 200, "{ac_body}");
        let ac_json: Value = serde_json::from_str(&ac_body).unwrap();
        let active_settled = ac_json["result"]["items"]
            .as_array()
            .and_then(|arr| arr.iter().find(|r| r["id"] == "rcpt_d23_active"))
            .and_then(|r| r["state"].as_str())
            == Some("settled");
        let unknown_state: Option<String> =
            Connection::open(hex_sha256(ws_active))
                .ok()
                .and_then(|conn| {
                    conn.query_row(
                        "SELECT state FROM receipts WHERE id = 'rcpt_d23_unknown'",
                        [],
                        |r| r.get(0),
                    )
                    .ok()
                });
        if active_settled && unknown_state.as_deref() == Some("unknown") {
            break;
        }
        assert!(
            Instant::now() < reconcile_deadline,
            "cold-started daemon did not reconcile ws_active TS submitting receipts without session/create: {ac_body} (unknown_state={unknown_state:?})"
        );
        std::thread::yield_now();
    }

    for (ws_bad, rcpt_id) in [
        (ws_disabled, "rcpt_d23_disabled"),
        (ws_archived, "rcpt_d23_archived"),
        (ws_e2ee, "rcpt_d23_e2ee"),
        (ws_foreign_m, "rcpt_d23_foreign_m"),
        (ws_foreign_u, "rcpt_d23_foreign_u"),
        (ws_imported, "rcpt_d23_imported"),
        (ws_unregistered, "rcpt_d23_unregistered"),
    ] {
        let conn = Connection::open(hex_sha256(ws_bad)).unwrap();
        let state: String = conn
            .query_row(
                "SELECT state FROM receipts WHERE id = ?1",
                params![rcpt_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            state, "submitting",
            "untrusted/inactive workspace {ws_bad} must not reconcile on cold start"
        );
    }
}
