use super::*;

#[test]
fn live_daemon_code_collab_v3_context_and_query_boundaries() {
    use std::collections::HashSet;
    use std::io::Read as _;
    use std::os::unix::net::UnixStream;

    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("data");
    let home_dir = sandbox.path().join("home");
    let project_dir = sandbox.path().join("project");
    let outside_dir = sandbox.path().join("outside");
    let event_log = sandbox.path().join("acp-events.jsonl");

    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(outside_dir.join("secret.txt"), "top secret\n").unwrap();

    fs::create_dir_all(project_dir.join("src")).unwrap();
    fs::create_dir_all(project_dir.join("cold")).unwrap();
    fs::create_dir_all(project_dir.join("ignored-dir")).unwrap();
    fs::write(
        project_dir.join(".gitignore"),
        "ignored.log\nignored-dir/\n",
    )
    .unwrap();
    fs::write(project_dir.join("src/hello.ts"), "export const h = 1;\n").unwrap();
    fs::write(project_dir.join("ignored.log"), "skip\n").unwrap();
    fs::write(project_dir.join("ignored-dir/skip.txt"), "skip\n").unwrap();
    std::os::unix::fs::symlink(
        outside_dir.join("secret.txt"),
        project_dir.join("escape-link"),
    )
    .unwrap();

    // Cold directory with 2,500 files for pausable pagination & discovery search.
    for i in 0..2_500usize {
        fs::write(project_dir.join(format!("cold/f_{i:04}.txt")), "").unwrap();
    }

    for args in [
        &["init"][..],
        &["config", "user.email", "test@example.com"][..],
        &["config", "user.name", "Test User"][..],
        &["add", "src/hello.ts", ".gitignore"][..],
        &["commit", "-m", "init"][..],
    ] {
        let out = Command::new("git")
            .current_dir(&project_dir)
            .args(args)
            .output()
            .expect("git init fixture");
        assert!(out.status.success());
    }

    let fixed_machine_id = "machine-code-collab-v3-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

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

    let deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = DaemonRunMetadata::read(&data_dir)
            && Path::new(&m.control_socket_path).exists()
        {
            break m;
        }
        assert!(Instant::now() < deadline, "daemon metadata not ready");
        std::thread::sleep(Duration::from_millis(25));
    };
    let sock = Path::new(&meta.control_socket_path);
    let token = meta.token.as_deref();

    let send_raw_rpc = |auth: Option<&str>, raw_body: &[u8]| -> (u16, Vec<u8>) {
        let mut stream = UnixStream::connect(sock).unwrap();
        let mut hdr = format!(
            "POST /machine-rpc HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nx-lody-local-control: 1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            raw_body.len()
        );
        if let Some(tok) = auth {
            hdr.push_str(&format!("x-lody-local-token: {tok}\r\n"));
        }
        hdr.push_str("\r\n");
        stream.write_all(hdr.as_bytes()).unwrap();
        stream.write_all(raw_body).unwrap();
        let mut raw_resp = Vec::new();
        stream.read_to_end(&mut raw_resp).unwrap();
        let sep = raw_resp
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("http header separator");
        let head = String::from_utf8_lossy(&raw_resp[..sep]);
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(500);
        (status, raw_resp[sep + 4..].to_vec())
    };

    let (add_code, add_body) = send_unix_http(
        sock,
        "POST",
        "/project-control",
        token,
        Some(&json!({
            "type": "local-project/add",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "rootPath": project_dir
        })),
    )
    .unwrap();
    assert_eq!(add_code, 200, "{add_body}");
    let add_json: Value = serde_json::from_str(&add_body).unwrap();
    let local_project_id = add_json["result"]["localProjectId"]
        .as_str()
        .unwrap()
        .to_string();

    let sid = "cc-v3-session-1";
    let (create_code, create_body) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": sid,
            "userTurnId": "turn-cc-v3-1",
            "project": {
                "kind": "local",
                "localProjectId": local_project_id,
                "useWorktree": false
            },
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:REPLY:v3-ready]"
            }
        })),
    )
    .unwrap();
    assert_eq!(create_code, 200, "{create_body}");

    let post_rpc_env = |auth: Option<&str>,
                        method: &str,
                        machine_id: &str,
                        owner_sid: Option<&str>,
                        params: Value| {
        let mut envelope = json!({
            "machineId": machine_id,
            "workspaceId": "local",
            "method": method,
            "params": params
        });
        if let Some(owner) = owner_sid {
            envelope
                .as_object_mut()
                .unwrap()
                .insert("ownerSessionId".to_string(), json!(owner));
        }
        send_unix_http(sock, "POST", "/machine-rpc", auth, Some(&envelope)).unwrap()
    };

    // 1. Handshake context: 32 lowercase hex hostInstance, capGen=1, LocalBrowse=1, LocalDiffList=1.
    let (ctx_code, ctx_body) = post_rpc_env(
        token,
        "code-collab/v3-context",
        fixed_machine_id,
        Some(sid),
        json!({ "sessionId": sid }),
    );
    assert_eq!(ctx_code, 200, "{ctx_body}");
    assert!(ctx_body.len() <= 262_144);
    let ctx_json: Value = serde_json::from_str(&ctx_body).unwrap();
    assert_eq!(ctx_json["ok"], true);
    let ctx_res = &ctx_json["result"];
    assert_eq!(ctx_res["status"], "ok", "{ctx_json}");
    let host_instance = ctx_res["hostInstance"].as_str().unwrap().to_string();
    assert_eq!(host_instance.len(), 32);
    assert!(
        host_instance
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    );
    assert_eq!(ctx_res["capabilityGeneration"], 1);
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalBrowse"], 1);
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalDiffList"], 1);
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalDiff"], 1);

    // 2. Cold dir pagination over 2,500 files, strict <=262144 response size, and mutation -> stale.
    let mut seen_names = HashSet::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    loop {
        let mut params = json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": "cold",
            "limit": 128
        });
        if let Some(ref cur) = cursor {
            params
                .as_object_mut()
                .unwrap()
                .insert("cursor".to_string(), json!(cur));
        }
        let (code, body) = post_rpc_env(
            token,
            "code-collab/v3-query",
            fixed_machine_id,
            Some(sid),
            params,
        );
        assert_eq!(code, 200, "{body}");
        assert!(body.len() <= 262_144);
        let v: Value = serde_json::from_str(&body).unwrap();
        let res = &v["result"];
        assert_eq!(res["status"], "ok", "{v}");
        assert_eq!(res["consistency"], "live");
        for entry in res["entries"].as_array().unwrap() {
            seen_names.insert(entry["name"].as_str().unwrap().to_string());
        }
        pages += 1;
        assert!(res.get("nextCursor").is_some(), "nextCursor key required");
        if res["nextCursor"].is_null() {
            assert_eq!(res["coverage"], "complete");
            break;
        } else {
            assert_eq!(res["coverage"], "partial");
            cursor = Some(res["nextCursor"].as_str().unwrap().to_string());
        }
    }
    assert_eq!(seen_names.len(), 2_500);
    assert!(pages >= 20);

    // Directory mutation mid-pagination returns stale.
    let (_, p1_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": "cold",
            "limit": 64
        }),
    );
    let p1_cursor = serde_json::from_str::<Value>(&p1_body).unwrap()["result"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();
    fs::write(project_dir.join("cold/late_entry.txt"), "1").unwrap();
    let (_, stale_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": "cold",
            "limit": 64,
            "cursor": p1_cursor
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&stale_body).unwrap()["result"]["code"],
        "stale"
    );

    // 3. Search discovery pagination and UTF-8 query limit (512 ok, 513 invalid_request).
    let (_, search_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "search",
            "q": "hello",
            "limit": 10
        }),
    );
    let search_json: Value = serde_json::from_str(&search_body).unwrap();
    assert_eq!(search_json["result"]["status"], "ok", "{search_json}");
    assert_eq!(search_json["result"]["order"], "discovery");
    assert_eq!(search_json["result"]["consistency"], "live");
    assert_eq!(search_json["result"]["rankProfile"], "path-v1");

    // 171 * 3 = 513 UTF-8 bytes (>512) vs 170 * 3 = 510 UTF-8 bytes (<=512).
    let ok_q = "中".repeat(170);
    let bad_q = "中".repeat(171);
    let (_, ok_q_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "search",
            "q": ok_q,
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&ok_q_body).unwrap()["result"]["status"],
        "ok"
    );
    let (_, bad_q_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "search",
            "q": bad_q,
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&bad_q_body).unwrap()["result"]["code"],
        "invalid_request"
    );

    // 4. check + ifRevision (unchanged -> modified -> new revision).
    let check_params = json!({
        "sessionId": sid,
        "rootId": "main",
        "hostInstance": host_instance,
        "capabilityGeneration": 1,
        "kind": "check",
        "paths": ["src/hello.ts", "src", "src/will_appear.ts", ".git/HEAD", "escape-link"]
    });
    let (_, chk_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        check_params.clone(),
    );
    let chk_json: Value = serde_json::from_str(&chk_body).unwrap();
    assert_eq!(chk_json["result"]["status"], "ok", "{chk_json}");
    assert_eq!(chk_json["result"]["consistency"], "snapshot");
    let chk_entries = chk_json["result"]["entries"].as_array().unwrap();
    assert_eq!(chk_entries[0]["kind"], "file");
    assert_eq!(chk_entries[1]["kind"], "dir");
    assert_eq!(chk_entries[2]["kind"], "missing");
    assert_eq!(chk_entries[3]["kind"], "unavailable");
    assert_eq!(chk_entries[4]["kind"], "unavailable");
    let chk_rev = chk_json["result"]["revision"].as_str().unwrap().to_string();

    let mut recheck_params = check_params.clone();
    recheck_params
        .as_object_mut()
        .unwrap()
        .insert("ifRevision".to_string(), json!(chk_rev));
    let (_, unch_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        recheck_params.clone(),
    );
    let unch_json: Value = serde_json::from_str(&unch_body).unwrap();
    assert_eq!(unch_json["result"]["status"], "unchanged", "{unch_json}");
    assert_eq!(unch_json["result"]["revision"], chk_rev);

    fs::write(project_dir.join("src/will_appear.ts"), "export {};\n").unwrap();
    let (_, changed_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        recheck_params,
    );
    let changed_json: Value = serde_json::from_str(&changed_body).unwrap();
    assert_eq!(changed_json["result"]["status"], "ok", "{changed_json}");
    assert_ne!(changed_json["result"]["revision"], chk_rev);
    assert_eq!(changed_json["result"]["entries"][2]["kind"], "file");

    // 5. Raw message byte boundary tests: B-1 (262143), B (262144), B+1 (262145).
    const B: usize = 262_144;
    let base_payload = serde_json::to_vec(&json!({
        "machineId": fixed_machine_id,
        "workspaceId": "local",
        "ownerSessionId": sid,
        "method": "code-collab/v3-query",
        "params": {
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "check",
            "paths": ["src/hello.ts"]
        }
    }))
    .unwrap();
    assert!(base_payload.len() < B - 1);
    for (target_len, expected_status) in [(B - 1, "ok"), (B, "ok"), (B + 1, "error")] {
        let mut padded = base_payload.clone();
        padded.resize(target_len, b' ');
        let (code, resp_bytes) = send_raw_rpc(token, &padded);
        assert_eq!(code, 200, "target_len={target_len}");
        assert!(resp_bytes.len() <= B);
        let v: Value = serde_json::from_slice(&resp_bytes).unwrap();
        assert_eq!(
            v["result"]["status"], expected_status,
            "target_len={target_len}: {v}"
        );
        if expected_status == "error" {
            assert_eq!(v["result"]["code"], "invalid_request");
        }
    }

    // Unknown keys must not be echoed into unbounded validation errors.
    let mut invalid: Value = serde_json::from_slice(&base_payload).unwrap();
    invalid["x".repeat(B)] = json!(true);
    let (_, rejected) = send_raw_rpc(token, &serde_json::to_vec(&invalid).unwrap());
    assert!(rejected.len() <= B);
    let rejection: Value = serde_json::from_slice(&rejected).unwrap();
    assert_eq!(rejection["result"]["code"], "invalid_request");

    // 6. Diff list is ready before a legacy index is acquired.
    let (diff_code, diff_body) = post_rpc_env(
        token,
        "code-collab/v3-diff",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" }
        }),
    );
    assert_eq!(diff_code, 200, "{diff_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&diff_body).unwrap()["result"]["status"],
        "ok"
    );

    // 7. Auth / context_mismatch / strict schema / unactivated chat / archive revocation.
    let (unauth_code, _) = post_rpc_env(
        None,
        "code-collab/v3-context",
        fixed_machine_id,
        Some(sid),
        json!({ "sessionId": sid }),
    );
    assert_eq!(unauth_code, 401);

    let (wrong_machine_code, _) = post_rpc_env(
        token,
        "code-collab/v3-context",
        "wrong-machine",
        Some(sid),
        json!({ "sessionId": sid }),
    );
    assert_eq!(wrong_machine_code, 403);

    for bad_params in [
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "dir", "path": "", "limit": null }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "dir", "path": "", "cursor": "c1", "ifRevision": "r1" }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "dir", "path": "", "cursor": "cur 1" }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "dir", "path": "a".repeat(4097) }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "dir", "path": "../outside" }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "dir", "path": "src/" }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "check", "paths": [] }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "check", "paths": ["../outside/secret.txt"] }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "check", "paths": ["src/"] }),
        json!({ "sessionId": sid, "rootId": "main", "hostInstance": host_instance, "capabilityGeneration": 1, "kind": "check", "paths": ["bad\npath"] }),
    ] {
        let (code, body) = post_rpc_env(
            token,
            "code-collab/v3-query",
            fixed_machine_id,
            Some(sid),
            bad_params,
        );
        assert_eq!(code, 200, "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["result"]["code"],
            "invalid_request",
            "{body}"
        );
    }

    for source in [
        json!({"kind":"turn","turnId":"界".repeat(86)}),
        json!({"kind":"turn","turnId":"\nturn"}),
        json!({"kind":"current","turnId":"unexpected"}),
    ] {
        let (_, body) = post_rpc_env(
            token,
            "code-collab/v3-diff",
            fixed_machine_id,
            Some(sid),
            json!({
                "sessionId":sid,"rootId":"main","hostInstance":host_instance,"capabilityGeneration":1,"source":source
            }),
        );
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["result"]["code"],
            "invalid_request",
            "{body}"
        );
    }

    let (_, ctx_mismatch_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": "f".repeat(32),
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&ctx_mismatch_body).unwrap()["result"]["code"],
        "context_mismatch"
    );

    // Unactivated chat session must fail without creating chats/<sid>.
    let unact_sid = "cc-v3-unact-chat";
    let (uc_code, _) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": unact_sid,
            "userTurnId": "turn-cc-v3-unact",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": { "command": acp_bin, "args": [&event_log] },
                "prompt": "[SCRIPTED:REPLY:v3-unact]"
            }
        })),
    )
    .unwrap();
    assert_eq!(uc_code, 200);
    let unact_dir = data_dir.join("chats").join(unact_sid);
    if unact_dir.exists() {
        fs::remove_dir_all(&unact_dir).unwrap();
    }
    let (_, unact_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(unact_sid),
        json!({
            "sessionId": unact_sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&unact_body).unwrap()["result"]["code"],
        "unavailable"
    );
    assert!(!unact_dir.exists());

    // Archive session revokes both active cursors and v3-context.
    let (_, live_p1_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": "cold",
            "limit": 32
        }),
    );
    let live_cursor = serde_json::from_str::<Value>(&live_p1_body).unwrap()["result"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();

    // 10b. Live IPC v3-diff (path/paths/focusPath) + v3-diff-read end-to-end.
    fs::write(
        project_dir.join("src/hello.ts"),
        "export const h = 2;\nexport const extra = 'v3-diff-detail';\n",
    )
    .unwrap();

    // Reject unknown field `deltaFrom` strictly.
    let (_, delta_from_body) = post_rpc_env(
        token,
        "code-collab/v3-diff",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "path": "src/hello.ts",
            "deltaFrom": "h_bad"
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&delta_from_body).unwrap()["result"]["code"],
        "invalid_request"
    );

    // Single-path detail with inlinePatch + gzip negotiation.
    let (det_code, det_body) = post_rpc_env(
        token,
        "code-collab/v3-diff",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "path": "src/hello.ts",
            "inlineBudgetBytes": 65536,
            "acceptEncodings": ["raw", "gzip"]
        }),
    );
    assert_eq!(det_code, 200, "{det_body}");
    assert!(det_body.len() <= 262_144);
    let det_json: Value = serde_json::from_str(&det_body).unwrap();
    let det_res = &det_json["result"];
    assert_eq!(det_res["status"], "ok", "{det_json}");
    let diff_cmp_id = det_res["comparisonId"].as_str().unwrap().to_string();
    assert!(det_res.get("nextCursor").is_some_and(Value::is_null));
    let detail_0 = &det_res["details"][0];
    assert_eq!(detail_0["path"], "src/hello.ts");
    assert_eq!(detail_0["status"], "ok");
    let base_handle = detail_0["base"]["handle"].as_str().unwrap().to_string();
    let head_handle = detail_0["head"]["handle"].as_str().unwrap().to_string();
    assert!(detail_0["inlinePatch"].is_object());

    // Batch `paths` with existing `comparisonId`.
    let (batch_code, batch_body) = post_rpc_env(
        token,
        "code-collab/v3-diff",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "comparisonId": diff_cmp_id,
            "paths": ["src/hello.ts"]
        }),
    );
    assert_eq!(batch_code, 200, "{batch_body}");
    assert!(batch_body.len() <= 262_144);
    assert_eq!(
        serde_json::from_str::<Value>(&batch_body).unwrap()["result"]["details"][0]["status"],
        "ok"
    );

    // `code-collab/v3-diff-read` batch read of base and head handles.
    let (read_code, read_body) = post_rpc_env(
        token,
        "code-collab/v3-diff-read",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "comparisonId": diff_cmp_id,
            "reads": [
                { "handle": base_handle, "offset": 0, "length": 4096 },
                { "handle": head_handle, "offset": 0, "length": 4096 }
            ],
            "acceptEncodings": ["raw", "gzip"]
        }),
    );
    assert_eq!(read_code, 200, "{read_body}");
    assert!(read_body.len() <= 262_144);
    let read_json: Value = serde_json::from_str(&read_body).unwrap();
    assert_eq!(read_json["result"]["status"], "ok", "{read_json}");
    assert!(read_json["result"]["nextIndex"].is_null());
    assert_eq!(read_json["result"]["results"].as_array().unwrap().len(), 2);

    // Archive only after the scripted Turn is handled, so this exercises revocation
    // rather than racing the cancellation of an active prompt.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (code, body) = send_unix_http(
            sock,
            "POST",
            "/session-control",
            token,
            Some(&json!({
                "type":"session/history","workspaceId":"local","sessionId":sid
            })),
        )
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let history: Value = serde_json::from_str(&body).unwrap();
        if history["responses"][0]["items"]
            .as_array()
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item["id"] == "turn-cc-v3-1" && item["status"] == "handled")
            })
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "initial Turn did not settle before archive"
        );
    }

    let (arch_code, _) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/archive",
            "workspaceId": "local",
            "sessionId": sid
        })),
    )
    .unwrap();
    assert_eq!(arch_code, 200);

    let (_, revoked_cur_body) = post_rpc_env(
        token,
        "code-collab/v3-query",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": "cold",
            "limit": 32,
            "cursor": live_cursor
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&revoked_cur_body).unwrap()["result"]["code"],
        "permission_denied"
    );
    let (_, revoked_ctx_body) = post_rpc_env(
        token,
        "code-collab/v3-context",
        fixed_machine_id,
        Some(sid),
        json!({ "sessionId": sid }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&revoked_ctx_body).unwrap()["result"]["code"],
        "permission_denied"
    );
    let (_, revoked_diff_read_body) = post_rpc_env(
        token,
        "code-collab/v3-diff-read",
        fixed_machine_id,
        Some(sid),
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host_instance,
            "capabilityGeneration": 1,
            "comparisonId": diff_cmp_id,
            "reads": [{ "handle": base_handle, "offset": 0, "length": 64 }]
        }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&revoked_diff_read_body).unwrap()["result"]["code"],
        "permission_denied"
    );
}
