use super::*;

#[test]
fn live_daemon_code_collab_v3_files_read_save_and_restart_receipts() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use sha2::{Digest, Sha256};

    let sha256_prefixed =
        |bytes: &[u8]| -> String { format!("sha256:{}", hex::encode(Sha256::digest(bytes))) };

    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("data");
    let home_dir = sandbox.path().join("home");
    let project_dir = sandbox.path().join("project");
    let event_log = sandbox.path().join("acp-events.jsonl");

    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();
    fs::create_dir_all(project_dir.join("src")).unwrap();

    let initial_text = "export const v = 1;\n".repeat(4_000); // ~80 KiB
    fs::write(project_dir.join("src/app.ts"), &initial_text).unwrap();

    let fixed_machine_id = "machine-code-collab-v3-files";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let spawn_daemon = |prev_pid: Option<u32>| -> (DaemonGuard, DaemonRunMetadata) {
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
        let guard = DaemonGuard {
            child,
            data_dir: data_dir.clone(),
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        let meta = loop {
            if let Some(m) = DaemonRunMetadata::read(&data_dir)
                && prev_pid.is_none_or(|old| m.pid != old)
                && Path::new(&m.control_socket_path).exists()
                && std::os::unix::net::UnixStream::connect(&m.control_socket_path).is_ok()
            {
                break m;
            }
            assert!(Instant::now() < deadline, "daemon metadata not ready");
            std::thread::sleep(Duration::from_millis(25));
        };
        (guard, meta)
    };

    let (guard1, meta1) = spawn_daemon(None);
    let sock1 = Path::new(&meta1.control_socket_path);
    let token1 = meta1.token.as_deref();

    let (add_code, add_body) = send_unix_http(
        sock1,
        "POST",
        "/project-control",
        token1,
        Some(&json!({
            "type": "local-project/add",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "rootPath": project_dir
        })),
    )
    .unwrap();
    assert_eq!(add_code, 200, "{add_body}");
    let local_project_id =
        serde_json::from_str::<Value>(&add_body).unwrap()["result"]["localProjectId"]
            .as_str()
            .unwrap()
            .to_string();

    let sid = "cc-v3-files-session-1";
    let (create_code, create_body) = send_unix_http(
        sock1,
        "POST",
        "/session-control",
        token1,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": sid,
            "userTurnId": "turn-cc-v3-files-1",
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
                "prompt": "[SCRIPTED:REPLY:v3-files-ready]"
            }
        })),
    )
    .unwrap();
    assert_eq!(create_code, 200, "{create_body}");

    let post_rpc =
        |sock: &Path, auth: Option<&str>, method: &str, params: Value| -> (u16, String) {
            let envelope = json!({
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": sid,
                "method": method,
                "params": params
            });
            send_unix_http(sock, "POST", "/machine-rpc", auth, Some(&envelope)).unwrap()
        };

    // 1. Handshake advertises LocalFiles and LocalSave alongside LocalBrowse and LocalDiffList.
    let (code, body) = post_rpc(
        sock1,
        token1,
        "code-collab/v3-context",
        json!({ "sessionId": sid }),
    );
    assert_eq!(code, 200, "{body}");
    assert!(body.len() <= 262_144);
    let ctx_res = serde_json::from_str::<Value>(&body).unwrap()["result"].clone();
    assert_eq!(ctx_res["status"], "ok");
    let host1 = ctx_res["hostInstance"].as_str().unwrap().to_string();
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalBrowse"], 1);
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalDiffList"], 1);
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalFiles"], 1);
    assert_eq!(ctx_res["capabilities"]["codeCollabV3LocalSave"], 1);

    // 2. query(kind:file) with requireDigest + inlineBudgetBytes + gzip.
    let (code, body) = post_rpc(
        sock1,
        token1,
        "code-collab/v3-query",
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host1,
            "capabilityGeneration": 1,
            "kind": "file",
            "path": "src/app.ts",
            "requireDigest": true,
            "acceptEncodings": ["raw", "gzip"],
            "inlineBudgetBytes": 32768
        }),
    );
    assert_eq!(code, 200, "{body}");
    assert!(body.len() <= 262_144);
    let file_res = serde_json::from_str::<Value>(&body).unwrap()["result"].clone();
    assert_eq!(file_res["status"], "ok", "{file_res}");
    let handle = file_res["file"]["handle"].as_str().unwrap().to_string();
    let version = file_res["file"]["version"].as_str().unwrap().to_string();
    let digest = file_res["file"]["digest"].as_str().unwrap().to_string();
    assert_eq!(digest, sha256_prefixed(initial_text.as_bytes()));
    assert_eq!(file_res["inlineBlocks"][0]["encoding"], "gzip");

    // 3. Bounded v3-read of remaining bytes.
    assert!(file_res["nextOffset"].is_null());
    let next_off = file_res["inlineBlocks"][0]["rawLength"].as_u64().unwrap();
    assert_eq!(next_off, 65_536);
    let (code, body) = post_rpc(
        sock1,
        token1,
        "code-collab/v3-read",
        json!({
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host1,
            "capabilityGeneration": 1,
            "handle": handle,
            "offset": next_off,
            "length": initial_text.len() - next_off as usize,
            "acceptEncodings": ["raw"]
        }),
    );
    assert_eq!(code, 200, "{body}");
    assert!(body.len() <= 262_144);
    let read_res = serde_json::from_str::<Value>(&body).unwrap()["result"].clone();
    assert_eq!(read_res["status"], "ok", "{read_res}");
    assert!(read_res["nextOffset"].is_null());

    // 4. Oversized v3-save request (> 262,144 bytes) rejected at IPC entry.
    let huge_b64 = "A".repeat(263_000);
    let (code, body) = post_rpc(
        sock1,
        token1,
        "code-collab/v3-save",
        json!({
            "op": "single",
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host1,
            "capabilityGeneration": 1,
            "saveId": "99999999999999999999999999999999",
            "path": "src/app.ts",
            "baseVersion": version,
            "baseDigest": digest,
            "newDigest": digest,
            "rawBytes": 65536,
            "data": huge_b64
        }),
    );
    assert_eq!(code, 200, "{body}");
    assert!(body.len() <= 262_144);
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["result"]["code"],
        "invalid_request"
    );

    // 5. Multipart save (begin -> put -> status -> commit), then restart daemon and verify
    // `status` replays persisted terminal `ok` receipt under the new `hostInstance`.
    let updated = "export const v = 2;\n".repeat(4_000);
    let updated_bytes = updated.as_bytes();
    let updated_digest = sha256_prefixed(updated_bytes);
    let save_id = "abcdef0123456789abcdef0123456789";

    let (_, body) = post_rpc(
        sock1,
        token1,
        "code-collab/v3-save",
        json!({
            "op": "begin",
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host1,
            "capabilityGeneration": 1,
            "saveId": save_id,
            "path": "src/app.ts",
            "baseVersion": version,
            "baseDigest": digest,
            "newDigest": updated_digest,
            "rawBytes": updated_bytes.len(),
            "maxBlockBytes": 65536
        }),
    );
    assert!(body.len() <= 262_144);
    let begin_res = serde_json::from_str::<Value>(&body).unwrap()["result"].clone();
    assert_eq!(begin_res["status"], "ok", "{begin_res}");
    let upload_id = begin_res["uploadId"].as_str().unwrap().to_string();
    let block_bytes = begin_res["blockBytes"].as_u64().unwrap() as usize;

    for (idx, chunk) in updated_bytes.chunks(block_bytes).enumerate() {
        let (_, pbody) = post_rpc(
            sock1,
            token1,
            "code-collab/v3-save",
            json!({
                "op": "put",
                "sessionId": sid,
                "rootId": "main",
                "hostInstance": host1,
                "capabilityGeneration": 1,
                "saveId": save_id,
                "uploadId": upload_id,
                "index": idx,
                "data": BASE64_STANDARD.encode(chunk),
                "blockDigest": sha256_prefixed(chunk)
            }),
        );
        assert!(pbody.len() <= 262_144);
        assert_eq!(
            serde_json::from_str::<Value>(&pbody).unwrap()["result"]["accepted"],
            true
        );
    }

    let (_, cbody) = post_rpc(
        sock1,
        token1,
        "code-collab/v3-save",
        json!({
            "op": "commit",
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host1,
            "capabilityGeneration": 1,
            "saveId": save_id,
            "uploadId": upload_id
        }),
    );
    assert!(cbody.len() <= 262_144);
    let commit_res = serde_json::from_str::<Value>(&cbody).unwrap()["result"].clone();
    assert_eq!(commit_res["status"], "ok", "{commit_res}");
    assert_eq!(commit_res["digest"], updated_digest);
    assert_eq!(
        fs::read_to_string(project_dir.join("src/app.ts")).unwrap(),
        updated
    );

    // Restart daemon and verify durable receipt survives restart under new hostInstance.
    let old_pid = meta1.pid;
    drop(guard1);
    let (_guard2, meta2) = spawn_daemon(Some(old_pid));
    let sock2 = Path::new(&meta2.control_socket_path);
    let token2 = meta2.token.as_deref();

    let (_, ctx2_body) = post_rpc(
        sock2,
        token2,
        "code-collab/v3-context",
        json!({ "sessionId": sid }),
    );
    let host2 = serde_json::from_str::<Value>(&ctx2_body).unwrap()["result"]["hostInstance"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(host1, host2);

    let (_, status2_body) = post_rpc(
        sock2,
        token2,
        "code-collab/v3-save",
        json!({
            "op": "status",
            "sessionId": sid,
            "rootId": "main",
            "hostInstance": host2,
            "capabilityGeneration": 1,
            "saveId": save_id
        }),
    );
    assert!(status2_body.len() <= 262_144);
    let status2_res = serde_json::from_str::<Value>(&status2_body).unwrap()["result"].clone();
    assert_eq!(status2_res, commit_res);
}
