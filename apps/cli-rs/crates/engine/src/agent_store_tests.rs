use super::*;
use lody_ports::MachineId;
use serde_json::json;

#[test]
fn republish_machine_agents_restores_tampered_and_deleted_shared_rows_idempotently() {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-pub".into())).expect("open hub");
    let ws = WorkspaceId("local".into());
    let mf_room = RoomKey::flock("local:mf:m-pub");

    let save = hub
        .control_agents(
            &ws,
            json!({
                "action": "save",
                "operationId": "11111111-1111-4111-8111-111111111111",
                "expectedRevision": null,
                "_now": 1000,
                "config": {
                    "id": "agent-1",
                    "name": "My Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "machineId": "m-pub",
                    "env": { "ANTHROPIC_API_KEY": "sk-secret" }
                }
            }),
        )
        .expect("save agent");
    assert_eq!(save["ok"], true);

    // Already in sync -> no-op.
    assert!(!hub.republish_machine_agents(&ws).expect("idempotent"));

    // Simulate another client tampering with the published display row.
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "agent-1"],
        &json!({ "id": "agent-1", "name": "Tampered" }),
    )
    .expect("tamper");
    assert!(
        hub.republish_machine_agents(&ws)
            .expect("republish after tamper")
    );
    let restored = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-1"])
        .expect("read")
        .expect("row present");
    assert_eq!(restored["name"], "My Claude");
    assert!(
        restored["env"].get("ANTHROPIC_API_KEY").is_none(),
        "published row must strip secret env values"
    );

    // Simulate another client deleting the published row.
    hub.flock_delete(&ws, &mf_room, &["agentConfig", "agent-1"])
        .expect("delete");
    assert!(
        hub.republish_machine_agents(&ws)
            .expect("republish after delete")
    );
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-1"])
            .expect("read")
            .is_some()
    );
    // Second call is a no-op.
    assert!(!hub.republish_machine_agents(&ws).expect("idempotent 2"));
}

#[test]
fn circuit_breaker_bounds_same_id_and_encrypted_conflicts_while_ordinary_disjoint_ids_converge()
{
    use lody_ports::VirtualClock;
    use std::sync::Arc;

    let shared_mid = "d6c4c5be-ad92-5422-a207-b0229d1e4e54";
    let sync_mf_rows =
        |ws: &WorkspaceId, mf_room: &RoomKey, src: &LoroEngineHub, dst: &LoroEngineHub| {
            let src_rows: BTreeMap<String, Value> = src
                .flock_scan_prefix(ws, mf_room, &["agentConfig"])
                .expect("scan src")
                .into_iter()
                .filter_map(|(k, v)| k.get(1).cloned().map(|id| (id, v)))
                .collect();
            let dst_rows: BTreeSet<String> = dst
                .flock_scan_prefix(ws, mf_room, &["agentConfig"])
                .expect("scan dst")
                .into_iter()
                .filter_map(|(k, _)| k.get(1).cloned())
                .collect();
            for id in dst_rows {
                if !src_rows.contains_key(&id) {
                    dst.flock_delete(ws, mf_room, &["agentConfig", &id])
                        .expect("delete missing");
                }
            }
            for (id, value) in src_rows {
                dst.flock_put(ws, mf_room, &["agentConfig", &id], &value)
                    .expect("replicate row");
            }
        };

    // 1) Same agentConfig ID with conflicting values: bounded recoveries (<= 6 total) then OPEN,
    //    0 writes before 5m probe, and auto-recovers to Closed after peer stops + 5m probe + 10m settle.
    {
        let clock = Arc::new(VirtualClock::new(1_000_000));
        let dir_a = tempfile::tempdir().expect("tempdir a");
        let dir_b = tempfile::tempdir().expect("tempdir b");
        let hub_a =
            LoroEngineHub::open_dir(dir_a.path(), MachineId(shared_mid.into())).expect("hub a");
        let hub_b =
            LoroEngineHub::open_dir(dir_b.path(), MachineId(shared_mid.into())).expect("hub b");
        hub_a.set_clock(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        hub_b.set_clock(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        let ws = WorkspaceId("ws-shared".into());
        let mf_room = RoomKey::flock(format!("{}:{}:{}", ws.0, "mf", shared_mid));
        hub_a.mark_remote_room_bootstrapped(&ws, &mf_room);
        hub_b.mark_remote_room_bootstrapped(&ws, &mf_room);

        assert_eq!(
            hub_a
                .control_agents(
                    &ws,
                    save_op(
                        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                        "agent-shared",
                        "Host A Claude",
                        shared_mid,
                        Value::Null,
                    ),
                )
                .expect("save a")["ok"],
            true
        );
        assert_eq!(
            hub_b
                .control_agents(
                    &ws,
                    save_op(
                        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                        "agent-shared",
                        "Host B Claude",
                        shared_mid,
                        Value::Null,
                    ),
                )
                .expect("save b")["ok"],
            true
        );

        let mut total_recoveries = 0usize;
        for round in 0..20 {
            clock.advance_ms(1_000);
            if round % 2 == 0 {
                sync_mf_rows(&ws, &mf_room, &hub_a, &hub_b);
                if hub_b.republish_machine_agents(&ws).expect("republish b") {
                    total_recoveries += 1;
                }
            } else {
                sync_mf_rows(&ws, &mf_room, &hub_b, &hub_a);
                if hub_a.republish_machine_agents(&ws).expect("republish a") {
                    total_recoveries += 1;
                }
            }
        }
        assert!(
            total_recoveries <= 6,
            "expected <= 6 total recoveries, got {total_recoveries}"
        );
        // Hub B hits its 4th recovery first and trips OPEN without writing, halting the loop.
        assert!(matches!(
            hub_b
                .agent_publish_breakers
                .lock()
                .get(&ws)
                .map(|b| b.state()),
            Some(AgentPublishBreakerState::Open { .. })
        ));

        // Before 5m probe elapses: 0 writes even on repeated remote events or read-only `list`.
        clock.advance_ms(AGENT_OPEN_BACKOFF_INITIAL_MS - 30_000);
        sync_mf_rows(&ws, &mf_room, &hub_a, &hub_b);
        assert!(!hub_b.republish_machine_agents(&ws).expect("suppressed"));
        for _ in 0..3 {
            let listed = hub_b
                .control_agents(&ws, json!({ "action": "list" }))
                .expect("list while open");
            assert_eq!(listed["ok"], true);
        }
        // Shared `:mf:` row on hub_b must still hold Host A's value (read-only `list` did NOT bypass OPEN).
        assert_eq!(
            hub_b
                .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-shared"])
                .expect("read mf")
                .expect("row")["name"],
            "Host A Claude"
        );

        // A real local rename while OPEN publishes once immediately without resetting OPEN backoff.
        let renamed = hub_b
            .control_agents(
                &ws,
                save_op(
                    "b2222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                    "agent-shared",
                    "Host B Renamed",
                    shared_mid,
                    json!(1),
                ),
            )
            .expect("rename while open");
        assert_eq!(renamed["ok"], true);
        assert_eq!(
            hub_b
                .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-shared"])
                .expect("read mf after rename")
                .expect("row")["name"],
            "Host B Renamed"
        );
        assert!(matches!(
            hub_b
                .agent_publish_breakers
                .lock()
                .get(&ws)
                .map(|b| b.state()),
            Some(AgentPublishBreakerState::Open { .. })
        ));

        // Re-tamper with Host A's row before Hub A stops so the 5m probe exercises HalfOpen recovery -> 10m settle.
        sync_mf_rows(&ws, &mf_room, &hub_a, &hub_b);
        clock.advance_ms(60_000);
        let probe = hub_b
            .republish_machine_agents_scheduled(&ws)
            .expect("half-open probe");
        assert!(probe.published);
        assert_eq!(probe.next_timer_ms, Some(AGENT_HALF_OPEN_SETTLE_MS));
        assert_eq!(
            hub_b
                .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-shared"])
                .expect("read mf after probe")
                .expect("row")["name"],
            "Host B Renamed"
        );
        clock.advance_ms(AGENT_HALF_OPEN_SETTLE_MS);
        let settled = hub_b
            .republish_machine_agents_scheduled(&ws)
            .expect("settled");
        assert!(!settled.published);
        assert_eq!(
            hub_b
                .agent_publish_breakers
                .lock()
                .get(&ws)
                .map(|b| b.state()),
            Some(AgentPublishBreakerState::Closed)
        );
    }

    // 2) Encrypted workspace with disjoint IDs (prune_unknown = true): bounded recoveries (<= 6) then OPEN.
    {
        let clock = Arc::new(VirtualClock::new(2_000_000));
        let dir_a = tempfile::tempdir().expect("tempdir enc a");
        let dir_b = tempfile::tempdir().expect("tempdir enc b");
        let hub_a =
            LoroEngineHub::open_dir(dir_a.path(), MachineId(shared_mid.into())).expect("hub a");
        let hub_b =
            LoroEngineHub::open_dir(dir_b.path(), MachineId(shared_mid.into())).expect("hub b");
        hub_a.set_clock(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        hub_b.set_clock(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        let ws = WorkspaceId("ws-enc".into());
        let mf_room = RoomKey::flock(format!("{}:{}:{}", ws.0, "mf", shared_mid));
        hub_a
            .configure_workspace_e2ee(&ws, [1; 32], [2; 32], &[])
            .expect("e2ee a");
        hub_b
            .configure_workspace_e2ee(&ws, [1; 32], [2; 32], &[])
            .expect("e2ee b");
        hub_a.mark_remote_room_bootstrapped(&ws, &mf_room);
        hub_b.mark_remote_room_bootstrapped(&ws, &mf_room);

        assert_eq!(
            hub_a
                .control_agents(
                    &ws,
                    save_op(
                        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                        "agent-enc-a",
                        "Enc A",
                        shared_mid,
                        Value::Null,
                    ),
                )
                .expect("save enc a")["ok"],
            true
        );
        assert_eq!(
            hub_b
                .control_agents(
                    &ws,
                    save_op(
                        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                        "agent-enc-b",
                        "Enc B",
                        shared_mid,
                        Value::Null,
                    ),
                )
                .expect("save enc b")["ok"],
            true
        );

        let mut total_recoveries = 0usize;
        for round in 0..20 {
            clock.advance_ms(1_000);
            if round % 2 == 0 {
                sync_mf_rows(&ws, &mf_room, &hub_a, &hub_b);
                if hub_b
                    .republish_machine_agents(&ws)
                    .expect("republish enc b")
                {
                    total_recoveries += 1;
                }
            } else {
                sync_mf_rows(&ws, &mf_room, &hub_b, &hub_a);
                if hub_a
                    .republish_machine_agents(&ws)
                    .expect("republish enc a")
                {
                    total_recoveries += 1;
                }
            }
        }
        assert!(
            total_recoveries <= 6,
            "expected <= 6 encrypted recoveries, got {total_recoveries}"
        );
        assert!(matches!(
            hub_b
                .agent_publish_breakers
                .lock()
                .get(&ws)
                .map(|b| b.state()),
            Some(AgentPublishBreakerState::Open { .. })
        ));
    }

    // 3) Ordinary workspace with disjoint IDs: merges and converges without tripping OPEN.
    {
        let clock = Arc::new(VirtualClock::new(3_000_000));
        let dir_a = tempfile::tempdir().expect("tempdir ord a");
        let dir_b = tempfile::tempdir().expect("tempdir ord b");
        let hub_a =
            LoroEngineHub::open_dir(dir_a.path(), MachineId(shared_mid.into())).expect("hub a");
        let hub_b =
            LoroEngineHub::open_dir(dir_b.path(), MachineId(shared_mid.into())).expect("hub b");
        hub_a.set_clock(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        hub_b.set_clock(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        let ws = WorkspaceId("ws-ord".into());
        let mf_room = RoomKey::flock(format!("{}:{}:{}", ws.0, "mf", shared_mid));
        hub_a.mark_remote_room_bootstrapped(&ws, &mf_room);
        hub_b.mark_remote_room_bootstrapped(&ws, &mf_room);

        assert_eq!(
            hub_a
                .control_agents(
                    &ws,
                    save_op(
                        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                        "agent-ord-a",
                        "Ord A",
                        shared_mid,
                        Value::Null,
                    ),
                )
                .expect("save ord a")["ok"],
            true
        );
        assert_eq!(
            hub_b
                .control_agents(
                    &ws,
                    save_op(
                        "ffffffff-ffff-4fff-8fff-ffffffffffff",
                        "agent-ord-b",
                        "Ord B",
                        shared_mid,
                        Value::Null,
                    ),
                )
                .expect("save ord b")["ok"],
            true
        );

        // Additive merge across ordinary workspace (both rows preserved, converges immediately).
        let a_row = hub_a
            .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-ord-a"])
            .unwrap()
            .unwrap();
        let b_row = hub_b
            .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-ord-b"])
            .unwrap()
            .unwrap();
        hub_b
            .flock_put(&ws, &mf_room, &["agentConfig", "agent-ord-a"], &a_row)
            .unwrap();
        hub_a
            .flock_put(&ws, &mf_room, &["agentConfig", "agent-ord-b"], &b_row)
            .unwrap();

        assert!(
            !hub_a
                .republish_machine_agents(&ws)
                .expect("ord a converges")
        );
        assert!(
            !hub_b
                .republish_machine_agents(&ws)
                .expect("ord b converges")
        );
        assert_eq!(
            hub_a
                .agent_publish_breakers
                .lock()
                .get(&ws)
                .map(|b| b.state()),
            Some(AgentPublishBreakerState::Closed)
        );
        assert_eq!(
            hub_b
                .agent_publish_breakers
                .lock()
                .get(&ws)
                .map(|b| b.state()),
            Some(AgentPublishBreakerState::Closed)
        );
    }
}

fn save_op(op_id: &str, id: &str, name: &str, mid: &str, expected_rev: Value) -> Value {
    json!({
        "action": "save",
        "operationId": op_id,
        "expectedRevision": expected_rev,
        "_now": 1000,
        "config": {
            "id": id,
            "name": name,
            "cliType": "builtin",
            "agentType": "claude",
            "machineId": mid,
            "env": {}
        }
    })
}

fn seed_remote_config(hub: &LoroEngineHub, ws: &WorkspaceId, mid: &str, id: &str, name: &str) {
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
    hub.flock_put(
        ws,
        &mf_room,
        &["agentConfig", id],
        &json!({
            "id": id,
            "machineId": mid,
            "name": name,
            "cliType": "builtin",
            "agentType": "claude",
            "env": {}
        }),
    )
    .expect("seed remote config");
}

#[test]
fn cloud_list_before_first_sync_does_not_hide_synced_configs() {
    use lody_ports::DataPlaneSyncPort as _;

    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-list-sync";
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
    let ws = WorkspaceId("ws_cloud_list".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));

    // User opens Agent settings before cloud_bridge even marks the room pending.
    let pre = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list before sync");
    assert_eq!(pre["ok"], true);
    assert_eq!(pre["configs"], json!([]));
    assert!(
        !hub.owner_file(&ws).expect("owner file").path.exists(),
        "list before first sync must not persist an empty migrated store"
    );

    // First sync delivers a remote config and marks the room bootstrapped.
    seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room);

    let post = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list after sync");
    let configs = post["configs"].as_array().expect("configs");
    assert!(
        configs.iter().any(|c| c["id"] == "cfg-cloud"),
        "synced config missing after list-before-sync: {post}"
    );
    assert!(
        hub.read_agent_config(&ws, mid, "cfg-cloud")
            .expect("read config")
            .is_some(),
        "synced config must be launchable"
    );
}

#[test]
fn cloud_save_before_first_sync_keeps_local_config_and_imports_missing_synced_configs() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-save-sync";
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
    let ws = WorkspaceId("ws_cloud_save".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));

    // User saves two configs before first sync arrives.
    let r1 = hub
        .control_agents(
            &ws,
            save_op(
                "22222222-2222-4222-8222-222222222222",
                "cfg-local",
                "Local Only",
                mid,
                Value::Null,
            ),
        )
        .expect("save local");
    assert_eq!(r1["ok"], true);
    let r2 = hub
        .control_agents(
            &ws,
            save_op(
                "33333333-3333-4333-8333-333333333333",
                "cfg-same",
                "User Edited",
                mid,
                Value::Null,
            ),
        )
        .expect("save same");
    assert_eq!(r2["ok"], true);

    // First sync delivers an older version of cfg-same plus a missing cfg-cloud.
    seed_remote_config(&hub, &ws, mid, "cfg-same", "Stale Synced");
    seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room);

    let post = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list after sync");
    let configs = post["configs"].as_array().expect("configs");
    assert_eq!(
        configs
            .iter()
            .find(|c| c["id"] == "cfg-local")
            .map(|c| &c["name"]),
        Some(&json!("Local Only")),
        "local save must survive sync: {post}"
    );
    assert_eq!(
        configs
            .iter()
            .find(|c| c["id"] == "cfg-same")
            .map(|c| &c["name"]),
        Some(&json!("User Edited")),
        "user save must not be overwritten by synced row: {post}"
    );
    assert_eq!(
        configs
            .iter()
            .find(|c| c["id"] == "cfg-cloud")
            .map(|c| &c["name"]),
        Some(&json!("Cloud Claude")),
        "missing synced config must be imported once after sync: {post}"
    );
}

#[test]
fn cloud_delete_before_first_sync_does_not_resurrect_deleted_config() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-del-sync";
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
    let ws = WorkspaceId("ws_cloud_del".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));

    let saved = hub
        .control_agents(
            &ws,
            save_op(
                "44444444-4444-4444-8444-444444444444",
                "cfg-del",
                "To Delete",
                mid,
                Value::Null,
            ),
        )
        .expect("save cfg-del");
    assert_eq!(saved["ok"], true);
    let rev = saved["revision"].clone();
    let deleted = hub
        .control_agents(
            &ws,
            json!({
                "action": "delete",
                "operationId": "55555555-5555-4555-8555-555555555555",
                "id": "cfg-del",
                "expectedRevision": rev,
                "_now": 1001
            }),
        )
        .expect("delete cfg-del");
    assert_eq!(deleted["ok"], true);

    // First sync brings back cfg-del alongside another config cfg-cloud.
    seed_remote_config(&hub, &ws, mid, "cfg-del", "Resurrected");
    seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room);

    let post = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list after sync");
    let configs = post["configs"].as_array().expect("configs");
    assert!(
        !configs.iter().any(|c| c["id"] == "cfg-del"),
        "deleted config must not be resurrected by sync: {post}"
    );
    assert!(
        configs.iter().any(|c| c["id"] == "cfg-cloud"),
        "missing synced config must still be imported: {post}"
    );
}

#[test]
fn local_only_workspace_migrates_without_waiting_for_remote_sync() {
    for ws_id in ["local", "lw_solo_workspace"] {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-local-only";
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        let ws = WorkspaceId(ws_id.into());
        seed_remote_config(&hub, &ws, mid, "cfg-existing", "Local Existing");

        let listed = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list local-only");
        let configs = listed["configs"].as_array().expect("configs");
        assert!(
            configs.iter().any(|c| c["id"] == "cfg-existing"),
            "local-only workspace {ws_id} must migrate immediately without remote sync: {listed}"
        );
        assert!(
            hub.owner_file(&ws).expect("owner file").path.exists(),
            "local-only workspace {ws_id} should persist migrated store immediately"
        );
    }
}

#[test]
fn cloud_list_before_sync_then_read_agent_config_before_next_list_still_sees_synced_config() {
    use lody_ports::DataPlaneSyncPort as _;

    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-read-sync";
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
    let ws = WorkspaceId("ws_cloud_read".into());

    // Pre-sync list caches the unmigrated store in memory.
    let pre = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("pre list");
    assert_eq!(pre["configs"], json!([]));

    // First sync delivers cfg-cloud; session launch reads before list runs again.
    seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
    let cfg = hub
        .read_agent_config(&ws, mid, "cfg-cloud")
        .expect("read config");
    assert!(
        cfg.is_some(),
        "cached unmigrated store must not hide synced config from read_agent_config"
    );
}

#[tokio::test]
async fn shutdown_drains_an_admitted_agent_write_and_fences_late_saves_after_reopen() {
    use std::task::{Context, Waker};

    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-drain";
    let ws = WorkspaceId("local".into());
    let open = || LoroEngineHub::open_dir(dir.path(), MachineId(mid.into()));
    let old = open().expect("old hub");
    let file = old.owner_file(&ws).expect("admitted agent update");
    let path = file.path.clone();
    let mut shutdown = std::pin::pin!(old.suspend_storage());
    // Queue shutdown deterministically while the previous write owns its file.
    assert!(
        shutdown
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    assert!(
        matches!(old.owner_file(&ws), Err(error) if error.kind == PortErrorKind::Unavailable)
    );
    assert!(matches!(open(), Err(error) if error.kind == PortErrorKind::Conflict));
    AgentStore {
        version: 1,
        migrated: true,
        ..AgentStore::default()
    }
    .persist(&file)
    .expect("finish the admitted write");
    drop(file);
    shutdown.await.expect("storage released");

    let current = open().expect("fresh hub");
    let save = |op, id| save_op(op, id, id, mid, Value::Null);
    let saved = current
        .control_agents(&ws, save("11111111-1111-4111-8111-111111111111", "fresh"))
        .expect("save on new hub");
    assert_eq!(saved["ok"], true);
    let committed = fs::read(&path).expect("new agent store");
    let late = old
        .control_agents(&ws, save("22222222-2222-4222-8222-222222222222", "late"))
        .expect_err("old writer refused");
    assert_eq!(late.kind, PortErrorKind::Unavailable);
    assert_eq!(fs::read(&path).expect("agent store intact"), committed);
}

#[test]
fn offline_reopen_with_existing_migrated_store_keeps_configs_without_sync() {
    use lody_ports::DataPlaneSyncPort as _;

    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-offline";
    let ws = WorkspaceId("ws_cloud_offline".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
    {
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 1");
        seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);
        let listed = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("migrate online");
        assert_eq!(listed["configs"].as_array().unwrap().len(), 1);
    }

    // Reopen offline (remote_bootstrapped_rooms is empty).
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 2");
    assert!(!hub.is_remote_room_bootstrapped(&ws, &mf_room));
    let listed = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list offline");
    assert_eq!(listed["configs"][0]["id"], "cfg-cloud");
    assert!(
        hub.read_agent_config(&ws, mid, "cfg-cloud")
            .expect("read offline")
            .is_some()
    );
}

fn write_empty_migrated_store(hub: &LoroEngineHub, ws: &WorkspaceId) -> PathBuf {
    let file = hub.owner_file(ws).expect("owner file");
    AgentStore {
        version: 1,
        migrated: true,
        encrypted_owner: file.encrypted_owner.clone(),
        ..AgentStore::default()
    }
    .persist(&file)
    .expect("write empty migrated store");
    file.path
}

#[test]
fn empty_migrated_store_recovers_synced_agents_after_bootstrap() {
    use lody_ports::DataPlaneSyncPort as _;

    // 1. Untouched empty store recovers synced configs once bootstrapped.
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-recover";
    let ws = WorkspaceId("ws_cloud_recover".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
    let _path = write_empty_migrated_store(&hub, &ws);
    seed_remote_config(&hub, &ws, mid, "cfg-recovered", "Recovered Claude");

    // Before bootstrap, recovery waits.
    let pre = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list pre");
    assert_eq!(pre["configs"], json!([]));

    hub.mark_remote_room_bootstrapped(&ws, &mf_room);
    let post = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list post");
    assert_eq!(post["configs"][0]["id"], "cfg-recovered");
    assert!(
        hub.read_agent_config(&ws, mid, "cfg-recovered")
            .expect("read recovered")
            .is_some()
    );

    // 2. When synced config is also empty, repeated reads must not rewrite the store file.
    let dir_empty = tempfile::tempdir().expect("tempdir empty");
    let ws_empty = WorkspaceId("ws_cloud_still_empty".into());
    let mf_empty = RoomKey::flock(format!("{}:mf:{mid}", ws_empty.0));
    let hub_empty =
        LoroEngineHub::open_dir(dir_empty.path(), MachineId(mid.into())).expect("open empty");
    let empty_path = write_empty_migrated_store(&hub_empty, &ws_empty);
    let initial_mtime = fs::metadata(&empty_path).unwrap().modified().unwrap();
    let initial_bytes = fs::read(&empty_path).unwrap();
    hub_empty.mark_remote_room_bootstrapped(&ws_empty, &mf_empty);
    for _ in 0..3 {
        let res = hub_empty
            .control_agents(&ws_empty, json!({ "action": "list" }))
            .expect("list empty");
        assert_eq!(res["configs"], json!([]));
    }
    assert_eq!(fs::read(&empty_path).unwrap(), initial_bytes);
    assert_eq!(
        fs::metadata(&empty_path).unwrap().modified().unwrap(),
        initial_mtime
    );
}

#[test]
fn store_where_user_deleted_every_agent_stays_empty_after_bootstrap() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-del-all";
    let ws = WorkspaceId("ws_cloud_del_all".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
    let path = {
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 1");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);
        let saved = hub
            .control_agents(
                &ws,
                save_op(
                    "66666666-6666-4666-8666-666666666666",
                    "cfg-only",
                    "Only Agent",
                    mid,
                    Value::Null,
                ),
            )
            .expect("save");
        let deleted = hub
            .control_agents(
                &ws,
                json!({
                    "action": "delete",
                    "operationId": "77777777-7777-4777-8777-777777777777",
                    "id": "cfg-only",
                    "expectedRevision": saved["revision"],
                    "_now": 1001
                }),
            )
            .expect("delete");
        assert_eq!(deleted["ok"], true);
        hub.owner_file(&ws).expect("owner file").path
    };

    // Reopen with a stale synced row present alongside another config.
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 2");
    seed_remote_config(&hub, &ws, mid, "cfg-only", "Stale Only");
    seed_remote_config(&hub, &ws, mid, "cfg-other", "Other Remote");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room);
    let listed = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list after reopen");
    assert_eq!(
        listed["configs"],
        json!([]),
        "store with user deletions must not re-run migration: {listed}"
    );
    let persisted: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(persisted["migrated"], true);
    assert!(
        persisted["rows"].as_array().unwrap().is_empty()
            || persisted["deleted"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "cfg-only")
    );
}

#[test]
fn encrypted_store_rejects_a_misplaced_file_without_overwriting_it() {
    let dir = tempfile::tempdir().unwrap();
    let mid = MachineId("same-host".into());
    let ws = WorkspaceId("encrypted".into());
    let hub = LoroEngineHub::open_dir(dir.path(), mid).unwrap();
    hub.configure_workspace_e2ee(&ws, [1; 32], [2; 32], &[])
        .unwrap();
    let path = write_empty_migrated_store(&hub, &ws);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
    let mut contents: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    contents["encryptedOwner"] = json!("another-owner");
    let bytes = serde_json::to_vec(&contents).unwrap();
    fs::write(&path, &bytes).unwrap();
    hub.mark_remote_room_bootstrapped(&ws, &RoomKey::flock("encrypted:mf:same-host"));
    assert!(hub.control_agents(&ws, json!({"action":"list"})).is_err());
    assert_eq!(fs::read(&path).unwrap(), bytes);
}

#[test]
fn encrypted_empty_migrated_store_recovers_into_pending_review() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = "m-enc-recover";
    let ws = WorkspaceId("ws_enc_recover".into());
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
    hub.configure_workspace_e2ee(&ws, [0x42u8; 32], [0x24u8; 32], &[])
        .expect("configure e2ee");
    let _path = write_empty_migrated_store(&hub, &ws);
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "cfg-shared-secret"],
        &json!({
            "id": "cfg-shared-secret",
            "machineId": mid,
            "name": "Untrusted Secret Agent",
            "cliType": "builtin",
            "agentType": "claude",
            "env": { "ANTHROPIC_API_KEY": "sk-remote" }
        }),
    )
    .expect("seed non-plain shared config");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room);

    let listed = hub
        .control_agents(&ws, json!({ "action": "list" }))
        .expect("list encrypted");
    assert_eq!(
        listed["configs"],
        json!([]),
        "non-plain shared config in encrypted workspace must never enter runnable configs"
    );
    assert_eq!(listed["pendingReview"][0]["id"], "cfg-shared-secret");
}

fn rename_op(op_id: &str, id: &str, rev: Value, name: &str, now: u64) -> Value {
    json!({"action":"_rename","operationId":op_id,"id":id,"expectedRevision":rev,"name":name,"_now":now})
}
fn patch_json(path: &Path, f: impl FnOnce(&mut Value)) {
    let mut raw: Value = serde_json::from_slice(&fs::read(path).expect("read")).expect("json");
    f(&mut raw);
    fs::write(path, serde_json::to_vec(&raw).expect("encode")).expect("write");
}

#[test]
fn rename_preserves_fields_and_clock_clears_setup_marker_and_hides_receipt_wrapper() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (mid, ws) = ("m-ren-keep", WorkspaceId("local".into()));
    let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
    let saved = hub
        .control_agents_with_capabilities(
            &ws,
            json!({
                "action": "save", "operationId": "10000000-0000-4000-8000-000000000001",
                "expectedRevision": null, "_now": 1000,
                "config": {
                    "id": "cfg-custom", "machineId": mid, "name": "Old Custom",
                    "cliType": "custom", "agentType": "my-acp",
                    "customAcp": {"command":"/bin/acp","args":["--flag"]},
                    "runtimeOverrides": {"extra":"v1"}, "options": {"model":"fast"},
                    "limits": {"rpm":12}, "createdAt": 900, "updatedAt": 1000,
                    "env": {"API_KEY":"sk-top-secret"}, "customExtra": {"nested":[1,2]}
                }
            }),
            &[],
        )
        .expect("save");
    let rev1 = saved["revision"].as_u64().expect("rev1");
    let rev2 = rev1 + 1;
    let path = hub.owner_file(&ws).expect("owner file").path;
    drop(hub);
    patch_json(&path, |raw| {
        raw["rows"]
            .as_array_mut()
            .expect("rows")
            .push(json!({"key":["rateLimit","cfg-custom"],"value":{"rpm":12}}));
        raw["setupRevisions"]["cfg-custom"] = json!(rev1);
    });
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("reopen");
    let op_id = "10000000-0000-4000-8000-000000000002";
    let renamed = hub
        .control_agents_with_capabilities(
            &ws,
            rename_op(op_id, "cfg-custom", json!(rev1), "  New Custom  ", 1001),
            &[],
        )
        .expect("rename");
    assert_eq!(
        renamed,
        json!({"ok":true,"id":"cfg-custom","revision":rev2})
    );
    assert!(renamed.get("_rename").is_none());

    let after: Value = serde_json::from_slice(&fs::read(&path).expect("read")).expect("json");
    assert_eq!(after["revisions"]["cfg-custom"], rev2);
    assert!(after["setupRevisions"].get("cfg-custom").is_none());
    let rc = after["operations"]
        .as_array()
        .expect("ops")
        .iter()
        .find(|r| r["id"] == op_id)
        .expect("rc");
    assert!(rc.get("fingerprint").is_none());
    assert_eq!(rc["result"]["result"], renamed);
    assert!(
        rc["result"]["_rename"]
            .as_str()
            .is_some_and(|s| s.len() == 64)
    );

    let rows = after["rows"].as_array().expect("rows");
    let cfg = &rows
        .iter()
        .find(|r| r["key"] == json!(["agentConfig", "cfg-custom"]))
        .expect("cfg")["value"];
    for (k, v) in [
        ("name", json!("New Custom")),
        ("customAcp", json!({"command":"/bin/acp","args":["--flag"]})),
        ("runtimeOverrides", json!({"extra":"v1"})),
        ("options", json!({"model":"fast"})),
        ("limits", json!({"rpm":12})),
        ("createdAt", json!(900)),
        ("updatedAt", json!(1000)),
        ("customExtra", json!({"nested":[1,2]})),
    ] {
        assert_eq!(cfg[k], v, "field {k}");
    }
    assert_eq!(cfg["env"]["API_KEY"], "sk-top-secret");
    assert!(
        rows.iter()
            .any(|r| r["key"] == json!(["rateLimit", "cfg-custom"])
                && r["value"] == json!({"rpm":12}))
    );
    let pub_row = hub
        .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-custom"])
        .expect("get")
        .expect("row");
    assert_eq!(pub_row["name"], "New Custom");
    assert!(pub_row["env"].get("API_KEY").is_none());
    let noop = hub
        .control_agents_with_capabilities(
            &ws,
            rename_op(
                "10000000-0000-4000-8000-000000000003",
                "cfg-custom",
                json!(rev2),
                "New Custom",
                1002,
            ),
            &[],
        )
        .expect("noop");
    assert_eq!(noop, json!({"ok":true,"id":"cfg-custom","revision":rev2}));
}

#[test]
fn rename_rejects_late_setup_save_and_cancel_after_reopen() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (mid, ws) = ("m-ren-setup", WorkspaceId("local".into()));
    let open = || LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
    let hub = open();
    let id = "cfg-setup";
    let mut setup = save_op(
        "30000000-0000-4000-8000-000000000001",
        id,
        "Initial",
        mid,
        Value::Null,
    );
    setup["setup"] = json!(true);
    assert_eq!(
        hub.control_agents(&ws, setup.clone()).expect("queue setup")["ok"],
        true
    );
    let settled = hub
        .control_agents(
            &ws,
            json!({"action":"_settle", "id":id, "attempt":1, "status":"verified", "_now":1001}),
        )
        .expect("complete setup");
    assert_eq!(settled["ok"], true);
    let path = hub.owner_file(&ws).expect("owner file").path;
    let stored =
        || serde_json::from_slice::<Value>(&fs::read(&path).expect("read")).expect("json");
    let before = stored();
    let rev = before["revisions"][id].as_u64().expect("setup revision");
    assert_eq!(before["setupRevisions"][id], rev);
    let renamed = hub
        .control_agents(
            &ws,
            rename_op(
                "30000000-0000-4000-8000-000000000002",
                id,
                json!(rev),
                "User edit",
                1002,
            ),
        )
        .expect("rename");
    assert_eq!(renamed, json!({"ok":true, "id":id, "revision":rev + 1}));
    drop(hub);

    let hub = open();
    setup["operationId"] = json!("30000000-0000-4000-8000-000000000003");
    let cancel = json!({"action":"setup-cancel","id":id,"operationId":"30000000-0000-4000-8000-000000000004"});
    for stale in [setup, cancel] {
        let result = hub.control_agents(&ws, stale).expect("late setup action");
        assert_eq!(result["ok"], false);
        assert_eq!(result["code"], "conflict");
    }
    let after = stored();
    assert!(after["setupRevisions"].get(id).is_none());
    assert_eq!(after["revisions"][id], rev + 1);
    let list = hub
        .control_agents(&ws, json!({"action":"list"}))
        .expect("list");
    assert_eq!(list["configs"][0]["name"], "User edit");
    assert_eq!(list["configs"][0]["revision"], rev + 1);
}

#[test]
fn rename_cas_idempotency_reopen_and_cross_action_conflicts() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (mid, ws) = ("m-ren-cas", WorkspaceId("local".into()));
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
    let (save_id, op_a, op_b) = (
        "20000000-0000-4000-8000-000000000001",
        "20000000-0000-4000-8000-000000000002",
        "20000000-0000-4000-8000-000000000003",
    );
    let rev1 = hub
        .control_agents(&ws, save_op(save_id, "cfg-1", "Initial", mid, Value::Null))
        .expect("save")["revision"]
        .as_u64()
        .expect("rev1");
    let rev2 = rev1 + 1;
    let first = hub
        .control_agents_with_capabilities(
            &ws,
            rename_op(op_a, "cfg-1", json!(rev1), "Alpha", 1001),
            &[],
        )
        .expect("rename A");
    assert_eq!(first, json!({"ok":true,"id":"cfg-1","revision":rev2}));

    // Simulate Node Zod keeping only operations[].{id,result} across reopen.
    let path = hub.owner_file(&ws).expect("owner file").path;
    drop(hub);
    patch_json(&path, |raw| {
        for item in raw["operations"].as_array_mut().expect("ops") {
            item.as_object_mut()
                .expect("obj")
                .retain(|k, _| matches!(k.as_str(), "id" | "result"));
        }
    });
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("reopen");
    assert_eq!(
        hub.control_agents_with_capabilities(
            &ws,
            rename_op(op_a, "cfg-1", json!(rev1), "  Alpha  ", 1002),
            &[]
        )
        .expect("replay"),
        first
    );
    for bad in [
        rename_op(op_a, "cfg-1", json!(rev1), "Different", 1003),
        rename_op(op_a, "cfg-other", json!(rev1), "Alpha", 1003),
        rename_op(op_a, "cfg-1", json!(rev2), "Alpha", 1003),
        rename_op(save_id, "cfg-1", json!(rev2), "Hijack", 1004),
    ] {
        assert_eq!(
            hub.control_agents_with_capabilities(&ws, bad, &[])
                .expect("conflict")["code"],
            "conflict"
        );
    }
    let cross_save = hub
        .control_agents(&ws, save_op(op_a, "cfg-1", "Hijack", mid, json!(rev2)))
        .expect("cross save");
    assert_eq!(cross_save["code"], "conflict");
    assert!(cross_save.get("_rename").is_none());

    let stale = hub
        .control_agents_with_capabilities(
            &ws,
            rename_op(op_b, "cfg-1", json!(rev1), "Beta", 1005),
            &[],
        )
        .expect("stale");
    assert_eq!(stale["code"], "conflict");
    assert_eq!(
        hub.control_agents_with_capabilities(
            &ws,
            rename_op(op_b, "cfg-1", json!(rev1), "Beta", 1006),
            &[]
        )
        .expect("stale replay"),
        stale
    );
    let listed = hub
        .control_agents(&ws, json!({"action":"list"}))
        .expect("list");
    assert_eq!(
        (
            listed["configs"][0]["name"].as_str(),
            listed["configs"][0]["revision"].as_u64()
        ),
        (Some("Alpha"), Some(rev2))
    );
}

#[test]
fn rename_rejects_disallowed_states_and_invalid_inputs() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (mid, ws) = ("m-ren-bad", WorkspaceId("local".into()));
    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
    let ren = |op| {
        hub.control_agents_with_capabilities(&ws, op, &[])
            .expect("ren")
    };
    assert_eq!(
        ren(rename_op(
            "30000000-0000-4000-8000-000000000001",
            "missing",
            json!(1),
            "X",
            1000
        ))["code"],
        "not-found"
    );

    let mut setup_op = save_op(
        "30000000-0000-4000-8000-000000000002",
        "cfg-setup",
        "Setup",
        mid,
        Value::Null,
    );
    setup_op["setup"] = json!(true);
    assert_eq!(ren(setup_op)["ok"], true);
    assert_eq!(
        ren(rename_op(
            "30000000-0000-4000-8000-000000000003",
            "cfg-setup",
            json!(1),
            "X",
            1001
        ))["code"],
        "conflict"
    );

    let del_rev = hub
        .control_agents(
            &ws,
            save_op(
                "30000000-0000-4000-8000-000000000004",
                "cfg-del",
                "Del",
                mid,
                Value::Null,
            ),
        )
        .expect("save")["revision"]
        .clone();
    hub.control_agents(&ws, json!({"action":"delete","operationId":"30000000-0000-4000-8000-000000000005","id":"cfg-del","expectedRevision":del_rev,"_now":1001})).expect("del");
    assert_eq!(
        ren(rename_op(
            "30000000-0000-4000-8000-000000000006",
            "cfg-del",
            del_rev,
            "X",
            1002
        ))["code"],
        "conflict"
    );

    let rev = hub
        .control_agents(
            &ws,
            save_op(
                "30000000-0000-4000-8000-000000000007",
                "cfg-ok",
                "Orig",
                mid,
                Value::Null,
            ),
        )
        .expect("save")["revision"]
        .as_u64()
        .expect("rev");
    let (reusable, long_a, long_u, long_id) = (
        "30000000-0000-4000-8000-000000000008",
        "a".repeat(129),
        "中".repeat(43),
        "i".repeat(257),
    );
    for bad in [
        rename_op("bad-uuid", "cfg-ok", json!(rev), "Ok", 1003),
        rename_op(reusable, "   ", json!(rev), "Ok", 1003),
        rename_op(reusable, &long_id, json!(rev), "Ok", 1003),
        rename_op(reusable, "cfg-ok", json!(0), "Ok", 1003),
        rename_op(reusable, "cfg-ok", json!(-1), "Ok", 1003),
        rename_op(reusable, "cfg-ok", json!(1.0), "Ok", 1003),
        rename_op(reusable, "cfg-ok", Value::Null, "Ok", 1003),
        rename_op(reusable, "cfg-ok", json!(rev), "   ", 1003),
        rename_op(reusable, "cfg-ok", json!(rev), &long_a, 1003),
        rename_op(reusable, "cfg-ok", json!(rev), &long_u, 1003),
        rename_op(reusable, "cfg-ok", json!(rev), "Bad\nName", 1003),
        rename_op(reusable, "cfg-ok", json!(rev), "Bad\0Name", 1003),
        rename_op(reusable, "cfg-ok", json!(rev), "Bad\x1bName", 1003),
        json!({"action":"_rename","operationId":reusable,"id":"cfg-ok","expectedRevision":rev,"name":"Ok","env":{}}),
        json!({"action":"_rename","operationId":reusable,"id":"cfg-ok","expectedRevision":rev,"name":"Ok","_now":"bad"}),
    ] {
        assert_eq!(ren(bad)["code"], "invalid");
    }
    assert_eq!(
        ren(rename_op(
            reusable,
            "cfg-ok",
            json!(rev),
            &"中".repeat(42),
            1004
        )),
        json!({"ok":true,"id":"cfg-ok","revision":rev + 1})
    );

    let mut store = AgentStore::default();
    store.publish("foreign", json!({"id":"foreign","machineId":"other","name":"F","cliType":"builtin","agentType":"claude","env":{}}), false);
    assert_eq!(
        store.apply_rename("foreign", 1, "M", mid),
        (conflict(), false)
    );
    let rev_cfg = json!({"id":"rev-1","machineId":mid,"name":"R","cliType":"builtin","agentType":"claude","env":{}});
    store.publish("rev-1", rev_cfg.clone(), false);
    store
        .pending_review
        .push(json!({"key":["agentConfig","rev-1"],"value":rev_cfg}));
    assert_eq!(
        store.apply_rename("rev-1", 2, "M", mid),
        (conflict(), false)
    );
}
