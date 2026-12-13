use lody_engine::LoroEngineHub;
use lody_ports::{DataPlaneSyncPort, MachineId, PortErrorKind, WorkspaceId};
use loro_repo_engine::RoomKey;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[test]
fn first_control_migration_imports_own_valid_meta_and_flock_skips_deleted_and_untrusted() {
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ordinary".into());
    let mid = MachineId("agent-host".into());
    let meta_room = RoomKey::meta();
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let open = || LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();

    let hub = open();
    // 1. Seed Meta: own valid cfg-alternate, deleted cfg-meta-del, foreign cfg-foreign, needsReview cfg-meta-review.
    hub.flock_put(&ws, &meta_room, &["e", "agent-cfg-alternate"], &json!(true))
        .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "agent-cfg-alternate"],
        &json!({
            "id": "cfg-alternate",
            "machineId": mid.0,
            "name": "Alternate",
            "cliType": "custom",
            "agentType": "custom-alt",
            "customAcp": { "command": "/bin/alt-acp", "args": ["--alt"] },
            "env": { "ALT_TOKEN": "alt-secret" },
        }),
    )
    .unwrap();
    hub.flock_put(&ws, &meta_room, &["e", "agent-cfg-meta-del"], &json!(false))
        .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "agent-cfg-meta-del"],
        &json!({
            "id": "cfg-meta-del",
            "machineId": mid.0,
            "name": "Deleted Meta",
            "cliType": "custom",
            "agentType": "custom-alt",
            "customAcp": { "command": "/bin/deleted" },
            "env": {},
        }),
    )
    .unwrap();
    hub.flock_put(&ws, &meta_room, &["e", "agent-cfg-foreign"], &json!(true))
        .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "agent-cfg-foreign"],
        &json!({
            "id": "cfg-foreign",
            "machineId": "other-machine",
            "name": "Foreign",
            "cliType": "custom",
            "agentType": "custom-alt",
            "customAcp": { "command": "/bin/foreign" },
            "env": {},
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["e", "agent-cfg-meta-review"],
        &json!(true),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "agent-cfg-meta-review"],
        &json!({
            "id": "cfg-meta-review",
            "machineId": mid.0,
            "name": "Review Meta",
            "cliType": "builtin",
            "agentType": "codex",
            "needsReview": true,
            "env": {},
        }),
    )
    .unwrap();

    // 2. Seed MachineFlock: needsReview row + incomplete providerSetup row.
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-flock-review"],
        &json!({
            "id": "cfg-flock-review",
            "machineId": mid.0,
            "name": "Flock Review",
            "cliType": "builtin",
            "agentType": "codex",
            "needsReview": true,
            "env": {},
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["providerSetup", "cfg-setup"],
        &json!({
            "v": 1,
            "id": "cfg-setup",
            "machineId": mid.0,
            "status": "queued",
            "attempt": 1,
            "config": {
                "id": "cfg-setup",
                "machineId": mid.0,
                "name": "Setup",
                "cliType": "builtin",
                "agentType": "deepseek",
                "env": { "DEEPSEEK_KEY": "secret" },
            },
        }),
    )
    .unwrap();

    // Before migration file exists: read_agent_config skips needsReview and providerSetup, reads Meta cfg-alternate.
    assert!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-flock-review")
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-setup")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "cfg-alternate")
            .unwrap()
            .unwrap()["env"]["ALT_TOKEN"],
        "alt-secret"
    );

    // 3. First control op saves unrelated cfg-parity-v2 -> triggers migration of cfg-alternate without losing it.
    let saved_v2 = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "00000000-0000-4000-8000-000000000101",
                "config": {
                    "id": "cfg-parity-v2",
                    "machineId": mid.0,
                    "name": "Parity V2",
                    "cliType": "custom",
                    "agentType": "custom-v2",
                    "customAcp": { "command": "/bin/v2-acp" },
                    "env": { "V2_SECRET": "v2-val" },
                },
            }),
        )
        .unwrap();
    assert_eq!(saved_v2["ok"], true);
    drop(hub);

    // 4. Reopen: cfg-alternate & cfg-parity-v2 both present with full customAcp/env; untrusted/deleted excluded.
    let hub = open();
    let private_all = hub
        .read_private_machine_agent_configs(&ws, &mid.0)
        .unwrap()
        .expect("private store active after migration");
    let mut ids: Vec<String> = private_all
        .iter()
        .map(|v| v["id"].as_str().unwrap().to_string())
        .collect();
    ids.sort();
    assert_eq!(ids, vec!["cfg-alternate", "cfg-parity-v2"]);
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "cfg-alternate")
            .unwrap()
            .unwrap()["customAcp"]["command"],
        "/bin/alt-acp"
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-meta-del")
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-foreign")
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-meta-review")
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-flock-review")
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-setup")
            .unwrap()
            .is_none()
    );

    // Shared Flock has display projection only (no customAcp, empty env).
    let shared_alt = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-alternate"])
        .unwrap()
        .unwrap();
    assert!(shared_alt.get("customAcp").is_none());
    assert_eq!(shared_alt["env"], json!({}));

    // 5. Delete cfg-alternate -> reopen -> cannot resurrect from legacy Meta.
    let listed = hub
        .control_machine_agents(&ws, json!({"action": "list"}))
        .unwrap();
    let alt_rev = listed["configs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "cfg-alternate")
        .unwrap()["revision"]
        .clone();
    assert_eq!(
        hub.control_machine_agents(
            &ws,
            json!({
                "action": "delete",
                "id": "cfg-alternate",
                "expectedRevision": alt_rev,
                "operationId": "00000000-0000-4000-8000-000000000102",
            }),
        )
        .unwrap()["ok"],
        true
    );
    drop(hub);

    let hub = open();
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-alternate")
            .unwrap()
            .is_none()
    );
    drop(hub);

    // 6. Valid TS-style unmigrated file (version:1, migrated:false) falls back to full Flock row,
    //    preserves pendingReview/approved/awaiting/operations/deleted/rows on first `list`, and sets migrated:true.
    let path = temp.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(br#"["ordinary","agent-host"]"#))
    ));
    let await_hash = "b".repeat(64);
    let approved_hash = "c".repeat(64);
    std::fs::write(
        &path,
        serde_json::to_vec(&json!({
            "version": 1,
            "migrated": false,
            "sequence": 4,
            "rows": [
                {
                    "key": ["agentConfig", "priv-existing"],
                    "value": {
                        "id": "priv-existing",
                        "machineId": mid.0,
                        "name": "Existing Private",
                        "cliType": "custom",
                        "agentType": "custom-priv",
                        "customAcp": { "command": "/bin/priv-acp" },
                        "env": { "PRIV": "kept" },
                    }
                }
            ],
            "pendingReview": [
                {
                    "key": ["agentConfig", "cfg-pending-rev"],
                    "value": {
                        "id": "cfg-pending-rev",
                        "machineId": mid.0,
                        "name": "Pending Review",
                        "cliType": "custom",
                        "agentType": "custom-rev",
                        "customAcp": { "command": "/bin/rev-acp" },
                        "env": {},
                    }
                }
            ],
            "revisions": { "priv-existing": 2, "cfg-pending-rev": 3 },
            "deleted": ["cfg-deleted-tombstone"],
            "awaiting": {
                (&await_hash): { "kind": "mcp", "id": "srv-wait", "hash": await_hash }
            },
            "approved": {
                (&approved_hash): { "kind": "mcp", "id": "srv-ok", "approvedAt": 999 }
            },
            "operations": [{ "id": "op-prev-1", "result": { "ok": true } }],
        }))
        .unwrap(),
    )
    .unwrap();

    let hub = open();
    // Seed full Flock rows for a shared unmigrated config, a deleted tombstone, and a pendingReview id.
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-flock-live"],
        &json!({
            "id": "cfg-flock-live",
            "machineId": mid.0,
            "name": "Flock Live",
            "cliType": "custom",
            "agentType": "custom-flock",
            "customAcp": { "command": "/bin/flock-live" },
            "env": { "FLOCK_KEY": "flock-secret" },
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-deleted-tombstone"],
        &json!({
            "id": "cfg-deleted-tombstone",
            "machineId": mid.0,
            "name": "Should Stay Deleted",
            "cliType": "custom",
            "agentType": "custom-del",
            "customAcp": { "command": "/bin/resurrect" },
            "env": {},
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-pending-rev"],
        &json!({
            "id": "cfg-pending-rev",
            "machineId": mid.0,
            "name": "Pending Review Shared",
            "cliType": "custom",
            "agentType": "custom-rev",
            "customAcp": { "command": "/bin/rev" },
            "env": {},
        }),
    )
    .unwrap();

    // While migrated:false, private list returns None (fallback active), Flock live works, deleted/pendingReview blocked.
    assert!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "cfg-flock-live")
            .unwrap()
            .unwrap()["customAcp"]["command"],
        "/bin/flock-live"
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-deleted-tombstone")
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-pending-rev")
            .unwrap()
            .is_none()
    );

    // Calling `list` completes migration: sets migrated:true and preserves all pre-existing store fields.
    let after_list = hub
        .control_machine_agents(&ws, json!({"action": "list"}))
        .unwrap();
    assert_eq!(after_list["ok"], true);
    let listed_ids: Vec<&str> = after_list["configs"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["id"].as_str())
        .collect();
    assert!(listed_ids.contains(&"priv-existing"));
    assert!(listed_ids.contains(&"cfg-flock-live"));
    assert!(!listed_ids.contains(&"cfg-deleted-tombstone"));
    assert!(!listed_ids.contains(&"cfg-pending-rev"));
    assert_eq!(after_list["pendingReview"][0]["id"], "cfg-pending-rev");

    let persisted: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(persisted["migrated"], true);
    assert_eq!(persisted["operations"][0]["id"], "op-prev-1");
    assert_eq!(persisted["awaiting"][&await_hash]["id"], "srv-wait");
    assert_eq!(persisted["approved"][&approved_hash]["id"], "srv-ok");
    assert!(
        persisted["deleted"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "cfg-deleted-tombstone")
    );
    drop(hub);

    // Reopen after migration: private store is now authoritative.
    let hub = open();
    assert_eq!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .expect("migrated after list")
            .len(),
        3
    );
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "cfg-flock-live")
            .unwrap()
            .unwrap()["env"]["FLOCK_KEY"],
        "flock-secret"
    );
    drop(hub);

    // 7. Wrong version and damaged JSON both fail closed with Unavailable (no fallback).
    let mut bad_ver = persisted;
    bad_ver["version"] = json!(2);
    std::fs::write(&path, serde_json::to_vec(&bad_ver).unwrap()).unwrap();
    let hub = open();
    assert_eq!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .expect_err("version != 1 must fail closed")
            .kind,
        PortErrorKind::Unavailable
    );
    drop(hub);

    std::fs::write(&path, b"{damaged-json").unwrap();
    let hub = open();
    assert_eq!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .expect_err("corrupt JSON must fail closed")
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "cfg-flock-live")
            .expect_err("corrupt JSON must fail closed on read_agent_config")
            .kind,
        PortErrorKind::Unavailable
    );
}

#[test]
fn encrypted_workspace_blocks_private_store_and_locked_shared_launch() {
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws_locked_e2ee".into());
    let mid = MachineId("agent-host".into());
    let meta_room = RoomKey::meta();
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();

    // Mark workspace encrypted in Meta without unlocking keys.
    hub.flock_put(
        &ws,
        &meta_room,
        &["workspace", "securityMode"],
        &json!({ "mode": "encrypted", "genesis_hash": "00".repeat(32) }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "shared-cfg"],
        &json!({
            "id": "shared-cfg",
            "machineId": mid.0,
            "name": "Locked E2EE",
            "cliType": "custom",
            "agentType": "custom-e2ee",
            "customAcp": { "command": "/bin/e2ee" },
            "env": {},
        }),
    )
    .unwrap();

    assert!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        hub.control_machine_agents(&ws, json!({"action": "list"}))
            .expect_err("ordinary private store control rejected on encrypted workspace")
            .kind,
        PortErrorKind::Unavailable
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "shared-cfg")
            .unwrap()
            .is_none(),
        "locked encrypted workspace without keys must never launch shared records"
    );
}

#[test]
fn read_only_control_when_empty_defers_migration_and_unknown_mode_stays_guarded() {
    use lody_ports::DataPlaneSyncPort;
    use sha2::{Digest, Sha256};

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ordinary-cloud".into());
    let mid = MachineId("agent-host".into());
    let meta_room = RoomKey::meta();
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let store_path = temp.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(json!([ws.0, mid.0]).to_string().as_bytes()))
    ));
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &format!("machine-{}", mid.0), "protocolCapabilities"],
        &json!({ "schedules": 4 }),
    )
    .unwrap();

    // 1. Empty startup probes (`list`, `approvals`, `_jobs`, `_attempt`) must NOT write an empty
    // `migrated: true` lock file, while still advertising protocolCapabilities.
    for op in [
        json!({ "action": "list" }),
        json!({ "action": "approvals" }),
        json!({ "action": "_jobs" }),
        json!({ "action": "_attempt", "id": "missing" }),
    ] {
        hub.control_machine_agents(&ws, op).unwrap();
    }
    assert!(
        !store_path.exists(),
        "read-only probes on an empty workspace must not persist migrated:true"
    );
    assert!(
        hub.read_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_unmigrated_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .is_empty()
    );
    let caps = hub
        .flock_get_optional(
            &ws,
            &meta_room,
            &["m", &format!("machine-{}", mid.0), "protocolCapabilities"],
        )
        .unwrap()
        .unwrap();
    assert_eq!(caps["machineAgentConfig"], json!(1));

    // 2. Shared Flock config synced after startup `list` still resolves (08/09 parity pattern).
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-cloud-v2"],
        &json!({
            "id": "cfg-cloud-v2",
            "machineId": mid.0,
            "name": "Late Cloud Agent",
            "cliType": "custom",
            "agentType": "mock-parity-v2",
            "customAcp": { "command": "/bin/cloud-v2" },
            "env": { "CLOUD_SECRET": "val" },
        }),
    )
    .unwrap();
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "cfg-cloud-v2")
            .unwrap()
            .unwrap()["customAcp"]["command"],
        "/bin/cloud-v2"
    );

    // 3. Once shared configs exist, `list` imports them, marks migrated=true, and strips secrets.
    let listed = hub
        .control_machine_agents(&ws, json!({ "action": "list" }))
        .unwrap();
    assert_eq!(listed["configs"].as_array().unwrap().len(), 1);
    assert!(store_path.exists());
    let display = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-cloud-v2"])
        .unwrap()
        .unwrap();
    assert!(display.get("customAcp").is_none());
    assert_eq!(display["env"], json!({}));

    // 4. Unknown securityMode in Meta keeps private store & Meta fallback blocked.
    let ws_unknown = WorkspaceId("ws_unknown".into());
    hub.flock_put(
        &ws_unknown,
        &meta_room,
        &["workspace", "securityMode"],
        &json!({ "mode": "unknown" }),
    )
    .unwrap();
    hub.flock_put(
        &ws_unknown,
        &meta_room,
        &["e", "agent-meta-only"],
        &json!(true),
    )
    .unwrap();
    hub.flock_put(
        &ws_unknown,
        &meta_room,
        &["m", "agent-meta-only"],
        &json!({
            "id": "meta-only",
            "machineId": mid.0,
            "name": "Unknown Meta",
            "cliType": "custom",
            "agentType": "custom-u",
            "customAcp": { "command": "/bin/unknown" },
            "env": {},
        }),
    )
    .unwrap();
    assert_eq!(
        hub.control_machine_agents(&ws_unknown, json!({ "action": "list" }))
            .expect_err("unknown workspace securityMode must block control_agents")
            .kind,
        PortErrorKind::Unavailable
    );
    assert!(
        hub.read_agent_config(&ws_unknown, &mid.0, "meta-only")
            .unwrap()
            .is_none(),
        "unknown workspace securityMode must not fall back to shared/meta configs"
    );
}
