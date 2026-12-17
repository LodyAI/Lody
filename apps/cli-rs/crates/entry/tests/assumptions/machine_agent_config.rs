use super::*;

#[test]
fn live_daemon_machine_agent_config_rpc_persists_restarts_projects_and_prevents_resurrection() {
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixStream;

    let lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-agent-cfg");
    let home_dir = sandbox.path().join("h-agent-cfg");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let fixed_machine_id = "machine-agent-cfg-http-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let spawn_daemon = || -> (DaemonGuard, DaemonRunMetadata) {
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
            if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
                break m;
            }
            assert!(Instant::now() < deadline, "daemon did not become ready");
            std::thread::yield_now();
        };
        (guard, meta)
    };

    let dp_join_bundle = |meta: &DaemonRunMetadata, ws_id: &str, room: Value| -> Value {
        let dp_sock = meta
            .data_plane_socket_path
            .as_deref()
            .expect("data plane socket path");
        let tok = meta.token.as_deref().expect("daemon token");
        let mut stream = UnixStream::connect(dp_sock).expect("connect data plane");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().expect("clone dp stream"));
        let auth_msg = serde_json::to_string(&json!({
            "type": "authenticate",
            "token": tok,
        }))
        .unwrap();
        writeln!(stream, "{auth_msg}").unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let auth_ack: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(auth_ack["type"], "authenticated", "{line}");

        let join_msg = serde_json::to_string(&json!({
            "type": "join",
            "protocolVersion": lody_entry::LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            "workspaceId": ws_id,
            "peerId": "agent-cfg-test-peer",
            "requestId": "join-agent-cfg-test",
            "room": room,
        }))
        .unwrap();
        writeln!(stream, "{join_msg}").unwrap();
        loop {
            line.clear();
            let n = reader.read_line(&mut line).unwrap();
            assert!(n > 0, "unexpected EOF waiting for joined");
            let msg: Value = serde_json::from_str(&line).unwrap();
            assert_ne!(msg["type"], "error", "data plane error: {line}");
            if msg["type"] == "joined" {
                return msg["payload"].clone();
            }
        }
    };

    let (guard1, meta1) = spawn_daemon();
    let control_sock = Path::new(&meta1.control_socket_path);
    let tok = meta1.token.as_deref();

    let catalog: Value =
        serde_json::from_slice(&fs::read(data_dir.join("workspace-catalog.json")).unwrap())
            .unwrap();
    let lw_ws = catalog["workspaces"][0]["workspaceId"]
        .as_str()
        .expect("lw workspaceId")
        .to_string();
    assert!(lw_ws.starts_with("lw_"), "expected lw_ workspace: {lw_ws}");

    // Verify Meta protocolCapabilities advertises machineAgentConfig: 1 without providerSetup/rpcSecretV2.
    let meta_caps_key = format!(r#"["m","machine-{fixed_machine_id}","protocolCapabilities"]"#);
    let meta_bundle = dp_join_bundle(&meta1, &lw_ws, json!({ "scope": "meta" }));
    let initial_caps_entry = meta_bundle["bundle"]["entries"][&meta_caps_key].clone();
    assert_eq!(
        initial_caps_entry["d"]["machineAgentConfig"],
        json!(1),
        "{meta_bundle}"
    );
    assert_eq!(
        initial_caps_entry["d"]["machineDiskStatus"],
        json!(1),
        "{meta_bundle}"
    );
    assert!(
        initial_caps_entry["d"].get("providerSetup").is_none(),
        "local daemon must not advertise providerSetup: {initial_caps_entry}"
    );
    assert!(
        initial_caps_entry["d"].get("rpcSecretV2").is_none(),
        "local HTTP RPC must not advertise rpcSecretV2 via store: {initial_caps_entry}"
    );
    let initial_caps_clock = initial_caps_entry["c"].clone();
    for capability in ["mcpLocalAuthentication", "mcpToolDiscovery"] {
        assert_eq!(
            initial_caps_entry["d"][capability],
            json!(1),
            "{initial_caps_entry}"
        );
    }

    // Initial HTTP list must keep providerSetup/rpcSecretV2 absent and avoid rewriting Meta.
    let (boot_list_code, boot_list_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(boot_list_code, 200, "{boot_list_body}");
    let meta_after_boot_list = dp_join_bundle(&meta1, &lw_ws, json!({ "scope": "meta" }));
    assert_eq!(
        meta_after_boot_list["bundle"]["entries"][&meta_caps_key],
        initial_caps_entry
    );

    // 1. Auth, scope, strict schema, and channel guards on /machine-rpc machine/agent-config.
    let (unauth_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        Some("wrong-token"),
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(unauth_code, 401);

    let (mismatch_code, mismatch_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": "other-machine",
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(mismatch_code, 403, "{mismatch_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&mismatch_body).unwrap()["code"],
        "machine_id_mismatch"
    );

    let (sess_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "ownerSessionId": "sess-agent-1",
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(sess_code, 403);

    let (foreign_user_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "userId": "local:intruder",
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(foreign_user_code, 403);

    let (unknown_ws_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": "ws-unattached",
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(unknown_ws_code, 404);

    // Local MCP credentials: same-machine RPC that fails closed without a verified account.
    let mcp_server = json!({
        "id": "docs-mcp", "name": "docs-mcp", "transport": "http", "createdAt": 1, "updatedAt": 1,
        "connection": {"transport": "http", "url": "http://127.0.0.1:9/mcp", "authentication": "local"},
    });
    let mcp_rpc = |method: &str, extra: Value, params: Value| {
        let mut body = json!({
            "method": method,
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": params,
        });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        send_unix_http(control_sock, "POST", "/machine-rpc", tok, Some(&body)).unwrap()
    };
    let configure = json!({
        "server": mcp_server,
        "requesterUserId": "local:owner",
        "action": "configure",
        "authentication": {"mode": "manual", "bearerToken": "unverified-canary"},
    });
    let (code, body) = mcp_rpc("mcp/authentication", json!({}), configure.clone());
    assert_eq!(code, 403, "{body}");
    assert!(!body.contains("unverified-canary"));
    let (code, body) = mcp_rpc(
        "mcp/authentication",
        json!({"ownerSessionId": "sess-agent-1"}),
        configure,
    );
    assert_eq!(code, 403, "{body}");
    let (code, body) = mcp_rpc(
        "mcp/list-tools",
        json!({}),
        json!({"server": mcp_server, "requesterUserId": "local:owner"}),
    );
    assert_eq!(code, 403, "{body}");

    for bad_req in [
        json!({
            "method": "machine/agent-config",
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        }),
        json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "params": { "action": "list" }
        }),
        json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": { "action": "list", "unexpected": 1 }
        }),
        json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "save",
                "operationId": "bad-uuid",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-bad",
                    "machineId": fixed_machine_id,
                    "name": "Bad",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }
            }
        }),
        json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "delete",
                "operationId": "00000000-0000-4000-8000-000000000099",
                "id": "cfg-bad",
                "expectedRevision": 0
            }
        }),
    ] {
        let (bad_code, bad_body) =
            send_unix_http(control_sock, "POST", "/machine-rpc", tok, Some(&bad_req)).unwrap();
        assert_eq!(bad_code, 400, "req={bad_req} body={bad_body}");
    }

    let (prep_code, prep_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "prepare",
                "exchangeId": "00000000-0000-4000-8000-000000000050"
            }
        })),
    )
    .unwrap();
    assert_eq!(prep_code, 200, "{prep_body}");
    let prep_json: Value = serde_json::from_str(&prep_body).unwrap();
    assert_eq!(prep_json["ok"], false);
    assert_eq!(prep_json["error"], "e2ee_feature_unavailable");

    // 2. Setup capabilities explicitly report unsupported without queuing providerSetup.
    for setup_params in [
        json!({
            "action": "save",
            "setup": true,
            "operationId": "00000000-0000-4000-8000-000000000061",
            "expectedRevision": null,
            "config": {
                "id": "cfg-setup-unsupported",
                "machineId": fixed_machine_id,
                "name": "Setup Unsupported",
                "cliType": "builtin",
                "agentType": "claude",
                "env": { "ANTHROPIC_API_KEY": "SYNTHETIC_KEY_SETUP" }
            }
        }),
        json!({
            "action": "setup-retry",
            "operationId": "00000000-0000-4000-8000-000000000062",
            "id": "cfg-setup-unsupported"
        }),
        json!({
            "action": "setup-cancel",
            "operationId": "00000000-0000-4000-8000-000000000063",
            "id": "cfg-setup-unsupported"
        }),
    ] {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "method": "machine/agent-config",
                "machineId": fixed_machine_id,
                "workspaceId": lw_ws,
                "params": setup_params
            })),
        )
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], true, "{body}");
        assert_eq!(parsed["result"]["type"], "machine/agent-config");
        assert_eq!(parsed["result"]["action"], "operation");
        assert_eq!(parsed["result"]["outcome"]["ok"], false);
        assert_eq!(parsed["result"]["outcome"]["code"], "unavailable");
    }

    // 3. Save custom agent, verify private file, redacted list view, and sanitized Flock projection.
    let secret = "SYNTHETIC_KEY_DO_NOT_LEAK_123";
    let custom_cmd = "/opt/synthetic/lody-acp-test";
    let create_op = json!({
        "action": "save",
        "operationId": "00000000-0000-4000-8000-000000000101",
        "expectedRevision": null,
        "config": {
            "id": "cfg-http-1",
            "machineId": fixed_machine_id,
            "name": "HTTP Custom",
            "description": "Synthetic local agent",
            "cliType": "custom",
            "agentType": "custom-http-test",
            "customAcp": { "command": custom_cmd, "args": ["--stdio"] },
            "env": {
                "ANTHROPIC_API_KEY": secret,
                "CUSTOM_BASE_URL": "https://api.example.test/v1",
                "UNSAFE_BASE_URL": "https://user:pass@api.example.test/v1"
            }
        }
    });
    let (save_code, save_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": create_op
        })),
    )
    .unwrap();
    assert_eq!(save_code, 200, "{save_body}");
    let save_json: Value = serde_json::from_str(&save_body).unwrap();
    assert_eq!(
        save_json["result"],
        json!({
            "type": "machine/agent-config",
            "action": "operation",
            "outcome": { "ok": true, "id": "cfg-http-1", "revision": 1 }
        })
    );

    // Private file exists with 0600 permissions and holds real command + secret.
    let identity_key = serde_json::to_string(&json!([lw_ws, fixed_machine_id])).unwrap();
    let store_path = data_dir.join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(identity_key.as_bytes()))
    ));
    assert!(
        store_path.exists(),
        "expected private store at {store_path:?}"
    );
    let mode = fs::metadata(&store_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let store_raw = fs::read_to_string(&store_path).unwrap();
    assert!(store_raw.contains(secret));
    assert!(store_raw.contains(custom_cmd));

    // Shared Flock display projection excludes secrets, unsafe URLs, and customAcp.
    let mf_room =
        json!({ "scope": "flock-doc", "flockDocId": format!("{lw_ws}:mf:{fixed_machine_id}") });
    let mf_bundle = dp_join_bundle(&meta1, &lw_ws, mf_room.clone());
    let mf_str = serde_json::to_string(&mf_bundle).unwrap();
    assert!(mf_str.contains("cfg-http-1"), "{mf_str}");
    assert!(!mf_str.contains(secret), "secret leaked to Flock: {mf_str}");
    assert!(
        !mf_str.contains(custom_cmd),
        "customAcp leaked to Flock: {mf_str}"
    );

    // List over HTTP redacts all env values, including *_BASE_URL.
    let (list_code, list_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(list_code, 200, "{list_body}");
    assert!(
        !list_body.contains(secret),
        "secret leaked in list response"
    );
    assert!(
        !list_body.contains("api.example.test"),
        "env value leaked in list response"
    );
    let list_json: Value = serde_json::from_str(&list_body).unwrap();
    let cfg_view = &list_json["result"]["outcome"]["configs"][0];
    assert_eq!(cfg_view["id"], "cfg-http-1");
    assert_eq!(cfg_view["revision"], 1);
    assert_eq!(cfg_view["env"]["ANTHROPIC_API_KEY"], json!({ "set": true }));
    assert_eq!(cfg_view["env"]["CUSTOM_BASE_URL"], json!({ "set": true }));
    assert_eq!(cfg_view["env"]["UNSAFE_BASE_URL"], json!({ "set": true }));

    // Save + list read-back must still leave providerSetup/rpcSecretV2 absent and Meta caps clock unchanged.
    let meta_after_save_list = dp_join_bundle(&meta1, &lw_ws, json!({ "scope": "meta" }));
    let caps_after_save = &meta_after_save_list["bundle"]["entries"][&meta_caps_key];
    assert_eq!(caps_after_save["d"]["machineAgentConfig"], json!(1));
    assert!(
        caps_after_save["d"].get("providerSetup").is_none(),
        "{caps_after_save}"
    );
    assert!(
        caps_after_save["d"].get("rpcSecretV2").is_none(),
        "{caps_after_save}"
    );
    assert_eq!(caps_after_save["c"], initial_caps_clock);

    // Idempotent retry of same operationId returns exact cached outcome.
    let (retry_code, retry_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": create_op
        })),
    )
    .unwrap();
    assert_eq!(retry_code, 200, "{retry_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&retry_body).unwrap(),
        save_json
    );

    // Edit with expectedRevision=1 and env null preservation -> revision 2; stale edit conflicts.
    let (edit_code, edit_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000102",
                "expectedRevision": 1,
                "config": {
                    "id": "cfg-http-1",
                    "machineId": fixed_machine_id,
                    "name": "HTTP Custom Edited",
                    "cliType": "custom",
                    "agentType": "custom-http-test",
                    "customAcp": { "command": custom_cmd, "args": ["--stdio", "--v2"] },
                    "env": {
                        "ANTHROPIC_API_KEY": null,
                        "CUSTOM_BASE_URL": "https://api2.example.test/v1"
                    }
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(edit_code, 200, "{edit_body}");
    let edit_json: Value = serde_json::from_str(&edit_body).unwrap();
    assert_eq!(edit_json["result"]["outcome"]["revision"], 2);

    let (conflict_code, conflict_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000103",
                "expectedRevision": 1,
                "config": {
                    "id": "cfg-http-1",
                    "machineId": fixed_machine_id,
                    "name": "Stale Edit",
                    "cliType": "custom",
                    "agentType": "custom-http-test",
                    "customAcp": { "command": custom_cmd },
                    "env": {}
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(conflict_code, 200, "{conflict_body}");
    let conflict_json: Value = serde_json::from_str(&conflict_body).unwrap();
    assert_eq!(conflict_json["result"]["outcome"]["ok"], false);
    assert_eq!(conflict_json["result"]["outcome"]["code"], "conflict");

    // 4. Restart daemon #1: edited config and preserved secret survive restart; create opId remains idempotent.
    drop(guard1);
    let (guard2, meta2) = spawn_daemon();
    let control_sock2 = Path::new(&meta2.control_socket_path);
    let tok2 = meta2.token.as_deref();

    let (relist_code, relist_body) = send_unix_http(
        control_sock2,
        "POST",
        "/machine-rpc",
        tok2,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(relist_code, 200, "{relist_body}");
    assert!(!relist_body.contains(secret));
    assert!(!relist_body.contains("api2.example.test"));
    let relist_json: Value = serde_json::from_str(&relist_body).unwrap();
    assert_eq!(
        relist_json["result"]["outcome"]["configs"][0]["name"],
        "HTTP Custom Edited"
    );
    assert_eq!(
        relist_json["result"]["outcome"]["configs"][0]["revision"],
        2
    );
    assert_eq!(
        relist_json["result"]["outcome"]["configs"][0]["env"]["ANTHROPIC_API_KEY"],
        json!({ "set": true })
    );
    assert_eq!(
        relist_json["result"]["outcome"]["configs"][0]["env"]["CUSTOM_BASE_URL"],
        json!({ "set": true })
    );
    let persisted_raw = fs::read_to_string(&store_path).unwrap();
    assert!(persisted_raw.contains(secret));
    assert!(persisted_raw.contains("https://api2.example.test/v1"));

    let (replay_code, replay_body) = send_unix_http(
        control_sock2,
        "POST",
        "/machine-rpc",
        tok2,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": create_op
        })),
    )
    .unwrap();
    assert_eq!(replay_code, 200, "{replay_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&replay_body).unwrap(),
        save_json
    );

    // 5. Delete and restart daemon #2: deleted agent is gone from list & Flock and never resurrects.
    let (del_code, del_body) = send_unix_http(
        control_sock2,
        "POST",
        "/machine-rpc",
        tok2,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "delete",
                "operationId": "00000000-0000-4000-8000-000000000104",
                "id": "cfg-http-1",
                "expectedRevision": 2
            }
        })),
    )
    .unwrap();
    assert_eq!(del_code, 200, "{del_body}");
    let del_json: Value = serde_json::from_str(&del_body).unwrap();
    assert_eq!(del_json["result"]["outcome"]["ok"], true);

    let mf_after_del = dp_join_bundle(&meta2, &lw_ws, mf_room);
    assert!(
        mf_after_del["bundle"]["entries"]["[\"agentConfig\",\"cfg-http-1\"]"]
            .get("d")
            .is_none(),
        "{mf_after_del}"
    );

    drop(guard2);
    let (_guard3, meta3) = spawn_daemon();
    let control_sock3 = Path::new(&meta3.control_socket_path);
    let tok3 = meta3.token.as_deref();

    let (final_list_code, final_list_body) = send_unix_http(
        control_sock3,
        "POST",
        "/machine-rpc",
        tok3,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": { "action": "list" }
        })),
    )
    .unwrap();
    assert_eq!(final_list_code, 200, "{final_list_body}");
    let final_list_json: Value = serde_json::from_str(&final_list_body).unwrap();
    assert_eq!(final_list_json["result"]["outcome"]["configs"], json!([]));

    // Re-create with expectedRevision=null is still blocked by the deleted tombstone after restart.
    let (resurrect_code, resurrect_body) = send_unix_http(
        control_sock3,
        "POST",
        "/machine-rpc",
        tok3,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "params": {
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000105",
                "expectedRevision": null,
                "config": create_op["config"]
            }
        })),
    )
    .unwrap();
    assert_eq!(resurrect_code, 200, "{resurrect_body}");
    let resurrect_json: Value = serde_json::from_str(&resurrect_body).unwrap();
    assert_eq!(resurrect_json["result"]["outcome"]["ok"], false);
    assert_eq!(resurrect_json["result"]["outcome"]["code"], "conflict");
}
