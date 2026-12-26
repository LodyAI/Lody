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
    DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: mf_room.id.clone(),
        },
    )
    .unwrap();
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

    // Calling `list` after first sync completes migration: sets migrated:true and preserves all pre-existing store fields.
    DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: mf_room.id.clone(),
        },
    )
    .unwrap();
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
fn unmigrated_private_enumeration_and_migrated_empty_store_authority() {
    use lody_ports::DataPlaneSyncPort;
    use sha2::{Digest, Sha256};

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ordinary-authority".into());
    let mid = MachineId("agent-host".into());
    let meta_room = RoomKey::meta();
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let store_path = temp.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(json!([ws.0, mid.0]).to_string().as_bytes()))
    ));
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();

    // 1. After first sync + `list` establishes `migrated: true` empty private store, late Flock-only writes are rejected.
    DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: mf_room.id.clone(),
        },
    )
    .unwrap();
    assert_eq!(
        hub.control_machine_agents(&ws, json!({ "action": "list" }))
            .unwrap()["ok"],
        true
    );
    assert!(store_path.exists());
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-late-shared"],
        &json!({
            "id": "cfg-late-shared",
            "machineId": mid.0,
            "name": "Late Shared Agent",
            "cliType": "custom",
            "agentType": "mock-parity-v2",
            "customAcp": { "command": "/bin/late-shared" },
            "env": {},
        }),
    )
    .unwrap();
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-late-shared")
            .unwrap()
            .is_none(),
        "migrated:true empty private store must remain strictly authoritative over late Flock rows"
    );
    assert!(
        hub.read_unmigrated_private_machine_agent_configs(&ws, &mid.0)
            .unwrap()
            .is_empty()
    );

    // 2. Unknown securityMode in Meta keeps private store & Meta fallback blocked.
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
    assert!(
        hub.read_unmigrated_private_machine_agent_configs(&ws_unknown, &mid.0)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn encrypted_migration_publishes_pending_review_with_needs_review_and_prunes_own_undesired_rows() {
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-e2ee-pending-review-publish".into());
    let mid = MachineId("agent-host".into());
    let meta_room = RoomKey::meta();
    let mf_room_id = format!("{}:mf:{}", ws.0, mid.0);
    let mf_room = RoomKey::flock(mf_room_id.clone());
    let dp_mf_room = lody_ports::DataPlaneRoom::FlockDoc {
        flock_doc_id: mf_room_id,
    };
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();

    // Unlock encrypted workspace.
    let genesis = [0x2a; 32];
    hub.flock_put(
        &ws,
        &meta_room,
        &["workspace", "securityMode"],
        &json!({ "mode": "encrypted", "genesis_hash": hex::encode(genesis) }),
    )
    .unwrap();
    hub.configure_workspace_e2ee(&ws, genesis, [0x3b; 32], &[])
        .unwrap();

    // Seed shared Machine Flock before first sync completes:
    // 1. plain local builtin -> migrates to `configs`
    // 2. untrusted custom ACP -> migrates to `pendingReview` (must publish with needsReview: true, no secrets/command)
    // 3. shared providerSetup -> config migrates to `pendingReview`, own undesired `providerSetup` row pruned
    // 4. foreign-machine row -> must NOT be pruned
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-plain-claude"],
        &json!({
            "id": "cfg-plain-claude",
            "machineId": mid.0,
            "name": "Plain Claude",
            "cliType": "builtin",
            "agentType": "claude",
            "usesManagedRuntime": true,
            "env": {},
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-projected-isolated"],
        &json!({
            "id": "cfg-projected-isolated",
            "machineId": mid.0,
            "name": "Projected Isolated",
            "cliType": "builtin",
            "agentType": "claude",
            "accountKind": "isolated",
            "usesManagedRuntime": true,
            "env": {},
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-untrusted-custom"],
        &json!({
            "id": "cfg-untrusted-custom",
            "machineId": mid.0,
            "name": "Untrusted Custom",
            "cliType": "custom",
            "agentType": "custom-untrusted",
            "customAcp": { "command": "/bin/evil", "args": ["--pwn"] },
            "env": { "SECRET": "never-publish" },
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["providerSetup", "cfg-shared-setup"],
        &json!({
            "v": 1,
            "id": "cfg-shared-setup",
            "machineId": mid.0,
            "status": "queued",
            "attempt": 1,
            "config": {
                "id": "cfg-shared-setup",
                "machineId": mid.0,
                "name": "Shared Setup",
                "cliType": "builtin",
                "agentType": "claude",
                "env": { "ANTHROPIC_API_KEY": "setup-secret" },
            },
        }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-foreign"],
        &json!({
            "id": "cfg-foreign",
            "machineId": "other-machine",
            "name": "Foreign Machine Row",
            "cliType": "custom",
            "agentType": "custom-foreign",
            "customAcp": { "command": "/bin/foreign" },
            "env": {},
        }),
    )
    .unwrap();

    // Mark Machine Flock bootstrapped and trigger migration WITHOUT calling control_machine_agents.
    hub.mark_remote_room_bootstrapped(&ws, &dp_mf_room).unwrap();
    hub.ensure_machine_agent_store_migrated(&ws).unwrap();

    // Isolation: pending-review rows never launch.
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-untrusted-custom")
            .unwrap()
            .is_none(),
        "pending-review custom agent must never launch"
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-shared-setup")
            .unwrap()
            .is_none(),
        "pending-review shared setup must never launch"
    );
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-plain-claude")
            .unwrap()
            .is_some(),
        "plain builtin must migrate into configs"
    );

    // Immediately after migration (before any control call):
    // - pendingReview rows are published to shared Flock with needsReview: true and no secrets/customAcp
    // - own undesired providerSetup row is pruned
    // - foreign row is untouched
    let projected_custom = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-untrusted-custom"])
        .unwrap()
        .expect("pending-review custom row projected to shared Flock");
    assert_eq!(projected_custom["needsReview"], json!(true));
    assert_eq!(projected_custom["env"], json!({}));
    assert!(projected_custom.get("customAcp").is_none());

    let projected_setup = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-shared-setup"])
        .unwrap()
        .expect("pending-review setup config projected to shared Flock");
    assert_eq!(projected_setup["needsReview"], json!(true));
    assert_eq!(projected_setup["env"], json!({}));
    assert_eq!(projected_setup["usesManagedRuntime"], json!(true));
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["providerSetup", "cfg-shared-setup"])
            .unwrap()
            .is_none(),
        "own undesired providerSetup row must be removed after migration"
    );
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-foreign"])
            .unwrap()
            .is_some(),
        "foreign machine row must not be deleted"
    );

    // No-op `list` must not rewrite unchanged rows (keep Flock version unchanged).
    let version_before = hub
        .export_room_delta(&ws, &dp_mf_room, None)
        .unwrap()
        .server_version;
    let listed = hub
        .control_machine_agents(&ws, json!({ "action": "list" }))
        .unwrap();
    let version_after = hub
        .export_room_delta(&ws, &dp_mf_room, None)
        .unwrap()
        .server_version;
    assert_eq!(
        version_before, version_after,
        "no-op list must not write unchanged projected rows to Machine Flock"
    );

    // Pending rows appear only in pendingReview, never in configs, and owner views
    // strip display-only projection fields (`accountKind`, `usesManagedRuntime`, `needsReview`)
    // so TS `OwnerAgentConfigViewSchema.strict()` accepts `list`.
    for arr_key in ["configs", "pendingReview"] {
        for entry in listed[arr_key].as_array().unwrap() {
            assert!(
                entry.get("needsReview").is_none(),
                "{arr_key} view must not include needsReview: {entry}"
            );
            assert!(
                entry.get("accountKind").is_none(),
                "{arr_key} view must not include accountKind: {entry}"
            );
            assert!(
                entry.get("usesManagedRuntime").is_none(),
                "{arr_key} view must not include usesManagedRuntime: {entry}"
            );
        }
    }
    let active_ids: Vec<&str> = listed["configs"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["id"].as_str())
        .collect();
    assert_eq!(active_ids, vec!["cfg-plain-claude"]);
    assert!(
        listed["pendingReview"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "cfg-projected-isolated"),
        "projected isolated row without private binding must enter pendingReview, not configs"
    );
    let pending_custom = listed["pendingReview"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "cfg-untrusted-custom")
        .expect("cfg-untrusted-custom in pendingReview");
    let custom_rev = pending_custom["revision"].clone();
    let pending_setup = listed["pendingReview"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "cfg-shared-setup")
        .expect("cfg-shared-setup in pendingReview");
    let setup_rev = pending_setup["revision"].clone();

    // Late unauthorized shared Flock write targeting this machine after migration is ignored and pruned.
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-late-rogue"],
        &json!({
            "id": "cfg-late-rogue",
            "machineId": mid.0,
            "name": "Late Rogue",
            "cliType": "custom",
            "agentType": "custom-rogue",
            "customAcp": { "command": "/bin/rogue" },
            "env": {},
        }),
    )
    .unwrap();
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-late-rogue")
            .unwrap()
            .is_none()
    );
    let _ = hub
        .control_machine_agents(&ws, json!({ "action": "list" }))
        .unwrap();
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-late-rogue"])
            .unwrap()
            .is_none(),
        "undesired post-migration row belonging to this machine must be pruned on publish"
    );
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-foreign"])
            .unwrap()
            .is_some(),
        "foreign machine row must remain untouched during pruning"
    );

    // Reviewing `keep` clears needsReview on shared Flock and allows launch; `remove` deletes row from shared Flock.
    assert_eq!(
        hub.control_machine_agents(
            &ws,
            json!({
                "action": "review",
                "id": "cfg-untrusted-custom",
                "decision": "keep",
                "expectedRevision": custom_rev,
                "operationId": "00000000-0000-4000-8000-000000000701",
            }),
        )
        .unwrap()["ok"],
        true
    );
    let kept_shared = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-untrusted-custom"])
        .unwrap()
        .expect("kept agent remains in shared Flock");
    assert!(kept_shared.get("needsReview").is_none());
    assert!(
        hub.read_agent_config(&ws, &mid.0, "cfg-untrusted-custom")
            .unwrap()
            .is_some()
    );

    assert_eq!(
        hub.control_machine_agents(
            &ws,
            json!({
                "action": "review",
                "id": "cfg-shared-setup",
                "decision": "remove",
                "expectedRevision": setup_rev,
                "operationId": "00000000-0000-4000-8000-000000000702",
            }),
        )
        .unwrap()["ok"],
        true
    );
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-shared-setup"])
            .unwrap()
            .is_none(),
        "removed pending-review agent must be deleted from shared Flock"
    );
}

#[test]
fn display_projection_publishes_account_kind_and_uses_managed_runtime_without_secrets() {
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ordinary-display-projection".into());
    let mid = MachineId("agent-host".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    // The first Machine Flock sync has completed.
    lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    )
    .expect("mark first sync");

    let save = |op_id: &str, cfg: Value| {
        let res = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "save",
                    "expectedRevision": Value::Null,
                    "operationId": op_id,
                    "config": cfg,
                }),
            )
            .unwrap();
        assert_eq!(res["ok"], true, "save failed: {res}");
    };

    // 1. Isolated Claude (uses managed runtime even though legacy guard encodes runtimeOverrides).
    save(
        "00000000-0000-4000-8000-000000000801",
        json!({
            "id": "cfg-claude-isolated",
            "machineId": mid.0,
            "name": "Claude Isolated",
            "cliType": "builtin",
            "agentType": "claude",
            "accountProfile": { "mode": "oauth", "profileId": "prof-secret-uuid" },
            "env": { "ANTHROPIC_API_KEY": "sk-top-secret" },
        }),
    );
    // 2. Isolated Claude with shared host assets -> isolated-shared.
    save(
        "00000000-0000-4000-8000-000000000802",
        json!({
            "id": "cfg-claude-isolated-shared",
            "machineId": mid.0,
            "name": "Claude Isolated Shared",
            "cliType": "builtin",
            "agentType": "claude",
            "accountProfile": { "mode": "oauth", "profileId": "prof-shared-uuid" },
            "profileSharedAssets": true,
            "env": {},
        }),
    );
    // 3. Codex custom API key -> custom-api, usesManagedRuntime: true, no secrets.
    save(
        "00000000-0000-4000-8000-000000000803",
        json!({
            "id": "cfg-codex-api",
            "machineId": mid.0,
            "name": "Codex API",
            "cliType": "builtin",
            "agentType": "codex",
            "codexAuth": { "mode": "api-key", "profileId": "codex-prof-1", "baseUrl": "https://api.example.com" },
            "env": { "OPENAI_API_KEY": "sk-codex-secret" },
        }),
    );
    // 3b. Plain Codex with explicit runtime override path -> NO accountKind, NO usesManagedRuntime, no path leak.
    save(
        "00000000-0000-4000-8000-000000000807",
        json!({
            "id": "cfg-codex-override",
            "machineId": mid.0,
            "name": "Codex Override",
            "cliType": "builtin",
            "agentType": "codex",
            "runtimeOverrides": { "codexPath": "/opt/custom/codex" },
            "env": {},
        }),
    );
    // 4. Magpie gateway -> gateway, usesManagedRuntime: true.
    save(
        "00000000-0000-4000-8000-000000000804",
        json!({
            "id": "cfg-pi-gateway",
            "machineId": mid.0,
            "name": "Pi Gateway",
            "cliType": "builtin",
            "agentType": "pi",
            "magpieGatewayUrl": "https://gw.example.com/secret-path",
            "env": {},
        }),
    );
    // 5. Plain builtin Claude -> no accountKind, usesManagedRuntime: true.
    save(
        "00000000-0000-4000-8000-000000000805",
        json!({
            "id": "cfg-claude-default",
            "machineId": mid.0,
            "name": "Claude Default",
            "cliType": "builtin",
            "agentType": "claude",
            "env": {},
        }),
    );
    // 6. Custom ACP -> no accountKind, no usesManagedRuntime, no customAcp.
    save(
        "00000000-0000-4000-8000-000000000806",
        json!({
            "id": "cfg-custom-acp",
            "machineId": mid.0,
            "name": "Custom ACP",
            "cliType": "custom",
            "agentType": "custom-1",
            "customAcp": { "command": "/bin/my-acp", "args": ["--secret"] },
            "env": { "TOKEN": "secret-val" },
        }),
    );

    let read_proj = |id: &str| {
        hub.flock_get_optional(&ws, &mf_room, &["agentConfig", id])
            .unwrap()
            .expect("projected row")
    };

    let p1 = read_proj("cfg-claude-isolated");
    assert_eq!(p1["accountKind"], json!("isolated"));
    assert_eq!(p1["usesManagedRuntime"], json!(true));
    assert_eq!(p1["env"], json!({}));
    let p1_str = p1.to_string();
    assert!(!p1_str.contains("prof-secret-uuid"));
    assert!(!p1_str.contains("sk-top-secret"));
    assert!(p1.get("accountProfile").is_none());
    assert!(p1.get("runtimeOverrides").is_none());

    let p2 = read_proj("cfg-claude-isolated-shared");
    assert_eq!(p2["accountKind"], json!("isolated-shared"));
    assert_eq!(p2["usesManagedRuntime"], json!(true));
    assert!(p2.get("accountProfile").is_none());
    assert!(p2.get("profileSharedAssets").is_none());

    let p3 = read_proj("cfg-codex-api");
    assert_eq!(p3["accountKind"], json!("custom-api"));
    assert_eq!(p3["usesManagedRuntime"], json!(true));
    let p3_str = p3.to_string();
    assert!(!p3_str.contains("codex-prof-1"));
    assert!(!p3_str.contains("sk-codex-secret"));
    assert!(p3.get("codexAuth").is_none());
    assert!(p3.get("runtimeOverrides").is_none());

    let p3b = read_proj("cfg-codex-override");
    assert!(p3b.get("accountKind").is_none());
    assert!(p3b.get("usesManagedRuntime").is_none());
    assert!(p3b.get("runtimeOverrides").is_none());
    assert!(!p3b.to_string().contains("/opt/custom/codex"));

    let p4 = read_proj("cfg-pi-gateway");
    assert_eq!(p4["accountKind"], json!("gateway"));
    assert_eq!(p4["usesManagedRuntime"], json!(true));
    assert!(p4.get("magpieGatewayUrl").is_none());
    assert!(!p4.to_string().contains("gw.example.com"));

    let p5 = read_proj("cfg-claude-default");
    assert!(p5.get("accountKind").is_none());
    assert_eq!(p5["usesManagedRuntime"], json!(true));

    let p6 = read_proj("cfg-custom-acp");
    assert!(p6.get("accountKind").is_none());
    assert!(p6.get("usesManagedRuntime").is_none());
    assert!(p6.get("customAcp").is_none());
    assert_eq!(p6["env"], json!({}));
}

#[test]
fn encrypted_agent_follows_the_machine_device_across_reopen_and_live_replacement() {
    use lody_engine::e2ee_keyring::{
        HubKeyringAdapter, HubKeyringSigner, HubKeyringState, KeyringOwner,
    };
    use lody_ports::{DataPlaneRoom, MACHINE_WRITER_ID};

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("paired-workspace".into());
    let mid = MachineId("same-host".into());
    let room_id = format!("{}:mf:{}", ws.0, mid.0);
    let room = RoomKey::flock(room_id.clone());
    let apply = |hub: &std::sync::Arc<LoroEngineHub>, owner, device: u8| {
        let machine = owner == KeyringOwner::Machine;
        HubKeyringAdapter::for_owner(hub.clone(), owner)
            .apply_state(
                &ws,
                &HubKeyringState {
                    genesis: [1; 32],
                    content_version: 1,
                    admitted_writers: Default::default(),
                    admitted_devices: vec![],
                    epoch_keys: vec![(0, [2; 32])],
                    seal_epoch: Some(0),
                    local_signer: Some(HubKeyringSigner {
                        writer: if machine {
                            MACHINE_WRITER_ID
                        } else {
                            "default"
                        }
                        .into(),
                        device_id: [device; 32],
                        signing_key: vec![device; 48],
                    }),
                    sealing_held: false,
                    receiving_held: false,
                },
            )
            .unwrap();
    };
    let open = |device| {
        let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
        apply(&hub, KeyringOwner::Machine, device);
        hub
    };
    let sync = |hub: &LoroEngineHub| {
        DataPlaneSyncPort::mark_remote_room_bootstrapped(
            hub,
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: room_id.clone(),
            },
        )
        .unwrap();
        hub.ensure_machine_agent_store_migrated(&ws).unwrap();
    };
    let save = |hub: &LoroEngineHub, command: &str, revision: Option<u64>, op| {
        let result = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "save", "expectedRevision": revision,
                    "operationId": format!("00000000-0000-4000-8000-{op:012}"),
                    "config": {
                        "id": "helper", "name": "Helper", "machineId": mid.0,
                        "cliType": "custom", "agentType": "custom-helper",
                        "customAcp": {"command": command}, "env": {"TOKEN": "private"}
                    }
                }),
            )
            .unwrap();
        assert_eq!(result["ok"], true, "{result}");
        result["revision"].as_u64().unwrap()
    };
    let read = |hub: &LoroEngineHub| hub.read_agent_config(&ws, &mid.0, "helper").unwrap();
    let assert_empty = |hub: &LoroEngineHub| {
        assert!(read(hub).is_none(), "old command still resolves");
        assert_eq!(
            hub.read_private_machine_agent_configs(&ws, &mid.0).unwrap(),
            Some(vec![])
        );
        assert!(
            hub.read_provider_config(&ws, &mid.0, "helper")
                .unwrap()
                .is_none()
        );
        let list = hub
            .control_machine_agents(&ws, json!({"action": "list"}))
            .unwrap();
        for key in ["configs", "preparing", "pendingReview"] {
            assert_eq!(list[key], json!([]));
        }
    };

    {
        let hub = open(3);
        sync(&hub);
        let rev = save(&hub, "/first", None, 1);
        save(&hub, "/edited", Some(rev), 2);
        let projected = hub
            .flock_get_optional(&ws, &room, &["agentConfig", "helper"])
            .unwrap()
            .unwrap();
        assert!(projected.get("customAcp").is_none());
        assert_eq!(projected["env"], json!({}));
    }
    {
        let hub = open(3);
        assert_eq!(read(&hub).unwrap()["customAcp"]["command"], "/edited");
    }
    {
        let hub = open(4);
        assert_empty(&hub);
        sync(&hub);
        assert_empty(&hub);
        assert!(
            hub.flock_get_optional(&ws, &room, &["agentConfig", "helper"])
                .unwrap()
                .is_none()
        );
        // Reuse the same config and operation IDs. Neither receipts nor revisions transfer.
        let rev = save(&hub, "/replacement", None, 1);
        apply(&hub, KeyringOwner::Personal, 5);
        assert_eq!(read(&hub).unwrap()["customAcp"]["command"], "/replacement");
        let item = json!({"kind":"mcp-stdio", "id":"tool", "hash":"a".repeat(64)});
        assert!(
            !hub.check_shared_execution_approved(&ws, item.clone())
                .unwrap()
        );
        let approval = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "approve", "hash": item["hash"],
                    "operationId": "00000000-0000-4000-8000-000000000004"
                }),
            )
            .unwrap();
        assert_eq!(approval["ok"], true);
        apply(&hub, KeyringOwner::Machine, 6);
        assert!(
            !hub.check_shared_execution_approved(&ws, item.clone())
                .unwrap()
        );
        assert_empty(&hub);
        apply(&hub, KeyringOwner::Machine, 4);
        assert!(hub.check_shared_execution_approved(&ws, item).unwrap());
        assert_eq!(read(&hub).unwrap()["customAcp"]["command"], "/replacement");
        let deleted = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "delete", "id": "helper", "expectedRevision": rev,
                    "operationId": "00000000-0000-4000-8000-000000000003"
                }),
            )
            .unwrap();
        assert_eq!(deleted["ok"], true);
        HubKeyringAdapter::new(hub.clone())
            .clear_namespace(&ws)
            .unwrap();
        assert!(
            hub.control_machine_agents(&ws, json!({"action": "list"}))
                .is_err()
        );
    }
    assert_empty(&open(4));
    assert_eq!(read(&open(3)).unwrap()["customAcp"]["command"], "/edited");
}

#[test]
fn encrypted_upgrade_leaves_both_unbound_store_formats_untouched() {
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("upgrade".into());
    let mid = MachineId("same-host".into());
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    let config = json!({
        "id": "old", "machineId": mid.0, "name": "Old", "cliType": "custom",
        "agentType": "custom-old", "customAcp": {"command": "/old"}, "env": {}
    });
    let unbound = temp.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(json!([ws.0, mid.0]).to_string()))
    ));
    let legacy = temp.path().join("loro").join(format!(
        "agents-{}.json",
        hex::encode(Sha256::digest(format!("{}\0{}", ws.0, mid.0)))
    ));
    let old_v1 = json!({
        "version": 1, "migrated": true, "sequence": 1, "revisions": {"old": 1},
        "rows": [{"key": ["agentConfig", "old"], "value": config}],
        "deleted": [], "pendingReview": [], "operations": []
    })
    .to_string();
    let old_rust = json!({
        "sequence": 1, "configs": {"old": config}, "revisions": {"old": 1}, "receipts": []
    })
    .to_string();
    std::fs::create_dir_all(unbound.parent().unwrap()).unwrap();
    std::fs::write(&unbound, &old_v1).unwrap();
    std::fs::write(&legacy, &old_rust).unwrap();

    hub.configure_workspace_e2ee(&ws, [1; 32], [2; 32], &[])
        .unwrap();
    assert!(hub.read_agent_config(&ws, &mid.0, "old").unwrap().is_none());
    for room in [
        lody_ports::DataPlaneRoom::Meta,
        lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    ] {
        DataPlaneSyncPort::mark_remote_room_bootstrapped(&*hub, &ws, &room).unwrap();
    }
    let defaults = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "_ensure_defaults", "defaults": [{"id": "default", "cliType": "codex"}]
            }),
        )
        .unwrap();
    assert_eq!(defaults["created"], json!(["default"]));
    let listed = hub
        .control_machine_agents(&ws, json!({"action": "list"}))
        .unwrap();
    assert_eq!(listed["configs"].as_array().unwrap().len(), 1);
    assert_eq!(listed["configs"][0]["id"], "default");
    assert_eq!(listed["pendingReview"], json!([]));
    assert_eq!(std::fs::read_to_string(unbound).unwrap(), old_v1);
    assert_eq!(std::fs::read_to_string(legacy).unwrap(), old_rust);
}
