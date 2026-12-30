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
    let clean_event_log = sandbox.path().join("clean-acp.jsonl");
    let clean_sid = "00000000-0000-4000-8000-00000000d23c";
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
    let ws_e2ee = "lw_d23_e2ee";
    let ws_foreign_m = "lw_d23_foreign_m";
    let ws_foreign_u = "lw_d23_foreign_u";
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

    // Seed only v4 fields. The cold daemon must migrate and index these receipts itself.
    let seed_ts_receipt_with_turn = |ws_id: &str,
                                     owner: &str,
                                     rcpt_id: &str,
                                     target_sid: &str,
                                     turn_id: &str| {
        let path = hex_sha256(ws_id);
        let conn = Connection::open(&path).unwrap();
        // Minimal legacy columns with real TS names (events.event_key, sources.payload);
        // the cold daemon adds and backfills v4/v5 query columns via ensure_column on startup.
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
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
            "turnId": turn_id,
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
        let seed_prep_session = |ws_id: &str, sid: &str, turn_id: &str, event_log: &Path| {
            let (sc_code, sc_body) = send_unix_http(
                Path::new(&prep_meta.control_socket_path),
                "POST",
                "/session-control",
                prep_tok,
                Some(&json!({
                    "type": "session/create",
                    "workspaceId": ws_id,
                    "sessionId": sid,
                    "userTurnId": turn_id,
                    "acpSessionConfig": {
                        "cliType": "custom",
                        "customAcp": {
                            "command": &acp_bin,
                            "args": [event_log],
                        },
                        "prompt": "[SCRIPTED:REPLY:seeded]"
                    },
                })),
            )
            .unwrap();
            assert_eq!(sc_code, 200, "{sc_body}");
            let prep_settled_deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let prompt_ends = fs::read_to_string(event_log)
                    .ok()
                    .map(|raw| {
                        raw.lines()
                            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                            .filter(|e| {
                                e.get("event").and_then(Value::as_str) == Some("prompt-end")
                            })
                            .count()
                    })
                    .unwrap_or(0);
                let handled = if prompt_ends >= 1 {
                    let (h_code, h_body) = send_unix_http(
                        Path::new(&prep_meta.control_socket_path),
                        "POST",
                        "/session-control",
                        prep_tok,
                        Some(&json!({
                            "type": "session/history",
                            "workspaceId": ws_id,
                            "sessionId": sid,
                        })),
                    )
                    .unwrap();
                    h_code == 200
                        && serde_json::from_str::<Value>(&h_body)
                            .ok()
                            .and_then(|v| {
                                v["responses"][0]["items"].as_array().map(|items| {
                                    items.iter().any(|item| {
                                        item["id"] == turn_id && item["status"] == "handled"
                                    })
                                })
                            })
                            .unwrap_or(false)
                } else {
                    false
                };
                if handled {
                    break;
                }
                assert!(
                    Instant::now() < prep_settled_deadline,
                    "prep session {turn_id} did not finish before snapshot shutdown"
                );
                std::thread::yield_now();
            }
        };
        seed_prep_session(
            ws_active,
            "00000000-0000-4000-8000-00000000d239",
            "turn-prep-seed-1",
            &prep_event_log,
        );
        seed_prep_session(ws_clean, clean_sid, "turn-clean-seed-1", &clean_event_log);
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

    let prep_prompt_ends_before = fs::read_to_string(&prep_event_log)
        .unwrap()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|e| e.get("event").and_then(Value::as_str) == Some("prompt-end"))
        .count();
    assert_eq!(prep_prompt_ends_before, 1);

    let seed_ts_submitting_db = |ws_id: &str, owner: &str, rcpt_id: &str, target_sid: &str| {
        seed_ts_receipt_with_turn(
            ws_id,
            owner,
            rcpt_id,
            target_sid,
            &format!("turn_missing_{rcpt_id}"),
        );
    };

    let seeded_sid = "00000000-0000-4000-8000-00000000d239";
    let missing_sid = "00000000-0000-4000-8000-00000000d23a";
    let unconfirmed_turn_id = "turn_unconfirmed_rcpt_d23_active";
    // Seed an interrupted inbox_inputs entry (finished=1 without any terminal history/doc outcome)
    // matching #4298 recovery for an unconfirmed `submitting` automation turn on `seeded_sid`.
    let ops_db = data_dir
        .join("orchestration")
        .join(&hex_sha256_bytes(mid.as_bytes())[..24])
        .join("operations.sqlite3");
    {
        let ops_conn = Connection::open(&ops_db).unwrap();
        ops_conn
            .execute(
                "INSERT INTO inbox_inputs (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished) VALUES (?1, ?2, ?3, ?4, 'automation', 1, 0, 1)",
                params![ws_active, seeded_sid, uid, unconfirmed_turn_id],
            )
            .unwrap();
    }

    seed_ts_receipt_with_turn(
        ws_active,
        uid,
        "rcpt_d23_settled",
        seeded_sid,
        "turn-prep-seed-1",
    );
    seed_ts_receipt_with_turn(
        ws_active,
        uid,
        "rcpt_d23_active",
        seeded_sid,
        unconfirmed_turn_id,
    );
    seed_ts_receipt_with_turn(
        ws_active,
        uid,
        "rcpt_d23_unknown",
        missing_sid,
        "turn_missing_rcpt_d23_unknown",
    );
    seed_ts_submitting_db(ws_disabled, uid, "rcpt_d23_disabled", seeded_sid);
    seed_ts_submitting_db(ws_e2ee, uid, "rcpt_d23_e2ee", seeded_sid);
    seed_ts_submitting_db(ws_foreign_m, uid, "rcpt_d23_foreign_m", seeded_sid);
    seed_ts_submitting_db(
        ws_foreign_u,
        "local:other-user",
        "rcpt_d23_foreign_u",
        seeded_sid,
    );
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
    // must distinguish:
    // - `rcpt_d23_settled` (real completed turn `turn-prep-seed-1`) -> `settled`, `attempts=1`
    // - `rcpt_d23_active` (unconfirmed interrupted `submitting`, no delivery/history proof) ->
    //   `unknown`, `reason=input_delivery_unconfirmed`, `attempts=1` (no re-dispatch)
    // - `rcpt_d23_unknown` (missing target session) -> `unknown`, `reason=target_unavailable`,
    //   `attempts=1` (no re-dispatch)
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
        let items = ac_json["result"]["items"].as_array();
        let find_item = |id: &str| items.and_then(|arr| arr.iter().find(|r| r["id"] == id));
        let settled_ok = find_item("rcpt_d23_settled").is_some_and(|r| {
            r["state"] == "settled" && r["attempts"] == 1 && r["retryAt"].is_null()
        });
        let unconfirmed_ok = find_item("rcpt_d23_active").is_some_and(|r| {
            r["state"] == "unknown"
                && r["reason"] == "input_delivery_unconfirmed"
                && r["attempts"] == 1
        });
        let unknown_row: Option<(String, Option<String>, i64)> =
            Connection::open(hex_sha256(ws_active))
                .ok()
                .and_then(|conn| {
                    conn.query_row(
                        "SELECT state, json_extract(payload, '$.reason'), json_extract(payload, '$.attempts') FROM receipts WHERE id = 'rcpt_d23_unknown'",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .ok()
                });
        let missing_target_ok = matches!(
            unknown_row.as_ref(),
            Some((state, Some(reason), 1)) if state == "unknown" && reason == "target_unavailable"
        );
        if settled_ok && unconfirmed_ok && missing_target_ok {
            break;
        }
        assert!(
            Instant::now() < reconcile_deadline,
            "cold-started daemon did not reconcile ws_active TS submitting receipts without session/create: {ac_body} (unknown_row={unknown_row:?})"
        );
        std::thread::yield_now();
    }

    let prep_prompt_ends_after = fs::read_to_string(&prep_event_log)
        .unwrap()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|e| e.get("event").and_then(Value::as_str) == Some("prompt-end"))
        .count();
    assert_eq!(
        prep_prompt_ends_after, prep_prompt_ends_before,
        "cold-start reconciliation must not re-dispatch unconfirmed or already-completed receipts"
    );

    for (ws_bad, rcpt_id) in [
        (ws_disabled, "rcpt_d23_disabled"),
        (ws_e2ee, "rcpt_d23_e2ee"),
        (ws_foreign_m, "rcpt_d23_foreign_m"),
        (ws_foreign_u, "rcpt_d23_foreign_u"),
        (ws_unregistered, "rcpt_d23_unregistered"),
    ] {
        let conn = Connection::open(hex_sha256(ws_bad)).unwrap();
        let (state, attempts): (String, i64) = conn
            .query_row(
                "SELECT state, json_extract(payload, '$.attempts') FROM receipts WHERE id = ?1",
                params![rcpt_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            state, "submitting",
            "untrusted/inactive workspace {ws_bad} must not reconcile on cold start"
        );
        assert_eq!(attempts, 1);
    }

    // ws_clean started cold and unmounted with no automation db; first register must
    // verify the live local workspace owner, attach it, and settle check #1 via QuickJS.
    let (reg_code, reg_body) = send_unix_http(
        control_sock,
        "POST",
        "/automation-control",
        tok,
        Some(&json!({
            "machineId": mid,
            "workspaceId": ws_clean,
            "command": {
                "type": "register",
                "sessionId": clean_sid,
                "key": "first-clean-wait",
                "program": "async () => false",
                "intervalMs": 86_400_000
            }
        })),
    )
    .unwrap();
    assert_eq!(reg_code, 200, "{reg_body}");
    let reg_json: Value = serde_json::from_str(&reg_body).unwrap();
    assert_eq!(reg_json["ok"], true, "{reg_body}");
    let wait_id = reg_json["result"]["id"].as_str().expect("wait id");

    let wait_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (sh_code, sh_body) = send_unix_http(
            control_sock,
            "POST",
            "/automation-control",
            tok,
            Some(&json!({
                "machineId": mid,
                "workspaceId": ws_clean,
                "command": { "type": "show", "id": wait_id }
            })),
        )
        .unwrap();
        assert_eq!(sh_code, 200, "{sh_body}");
        let sh_json: Value = serde_json::from_str(&sh_body).unwrap();
        let w = &sh_json["result"];
        if sh_json["ok"] == true
            && w["state"] == "waiting"
            && w["checks"].as_u64().unwrap_or(0) > 0
            && w["consecutiveErrors"].as_u64() == Some(0)
            && w["nextCheckAt"].as_i64().unwrap_or(0) > w["updatedAt"].as_i64().unwrap_or(i64::MAX)
        {
            break;
        }
        assert!(
            Instant::now() < wait_deadline,
            "first automation check on unmounted {ws_clean} did not settle: {sh_body}"
        );
        std::thread::yield_now();
    }

    let (st_after_code, st_after_body) =
        send_unix_http(Path::new(&meta.socket_path), "GET", "/state", tok, None).unwrap();
    assert_eq!(st_after_code, 200, "{st_after_body}");
    let st_after_json: Value = serde_json::from_str(&st_after_body).unwrap();
    let mounted: std::collections::BTreeSet<&str> = st_after_json["mountedWorkspaces"]
        .as_array()
        .expect("mountedWorkspaces array")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(mounted, [ws_active, ws_clean].into_iter().collect());
}

#[cfg(unix)]
#[test]
fn live_daemon_startup_reaches_ipc_readiness_without_blocking_on_node_version_probe() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-node-probe");
    let home_dir = sandbox.path().join("h-node-probe");
    let shim_bin = sandbox.path().join("shim-bin");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();
    fs::create_dir_all(&shim_bin).unwrap();

    let daemon_json = data_dir.join("run").join("daemon.json");
    let saw_ready = sandbox.path().join("saw-ready");
    let fake_node = shim_bin.join("node");
    // Write and chmod inside a waited-on child so the test process never holds
    // a writable fd that a parallel fork() could inherit and trigger ETXTBSY on Linux.
    let mut writer = Command::new("/bin/sh")
        .args([
            "-c",
            "PATH=/usr/bin:/bin:$PATH; cat > \"$1.tmp\" && chmod 0755 \"$1.tmp\" && mv -f \"$1.tmp\" \"$1\"",
            "sh",
        ])
        .arg(&fake_node)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn script writer");
    {
        let mut stdin = writer.stdin.take().expect("script writer stdin");
        stdin
            .write_all(
                format!(
                    "#!/bin/sh\nwhile [ ! -f '{}' ]; do\n  sleep 0.02\ndone\necho ok > '{}'\necho v24.22.1\n",
                    daemon_json.display(),
                    saw_ready.display()
                )
                .as_bytes(),
            )
            .expect("write fake node shim");
    }
    let writer_out = writer.wait_with_output().expect("wait script writer");
    assert!(
        writer_out.status.success(),
        "script writer failed for {}: {}",
        fake_node.display(),
        String::from_utf8_lossy(&writer_out.stderr)
    );

    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .env("LODY_DISABLE_SHELL_ENV", "1")
        .env("PATH", format!("{}:/usr/bin:/bin", shim_bin.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody daemon run");
    let mut guard = DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    };

    let ready_deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(meta) = lody_entry::probe_live_daemon(&data_dir) {
            break meta;
        }
        assert!(
            guard.child.try_wait().unwrap().is_none(),
            "daemon exited before IPC readiness"
        );
        assert!(
            Instant::now() < ready_deadline,
            "daemon IPC readiness timed out while node shim awaited daemon.json"
        );
        std::thread::yield_now();
    };
    assert_eq!(meta.pid, guard.child.id());

    let probe_deadline = Instant::now() + Duration::from_secs(5);
    while !saw_ready.exists() {
        assert!(
            Instant::now() < probe_deadline,
            "background node version probe did not run after IPC readiness"
        );
        std::thread::yield_now();
    }
    drop(guard);
}
