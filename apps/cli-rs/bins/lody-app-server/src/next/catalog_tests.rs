use super::*;
use lody_ports::MachineId;

#[test]
fn request_validation_and_canonical_version_are_strict() {
    for bad in [
        json!({ "action": "list", "kind": "mcp", "limit": 0 }),
        json!({ "action": "list", "kind": "mcp", "limit": 51 }),
        json!({ "action": "list", "kind": "mcp", "after": "   " }),
        json!({ "action": "list", "kind": "mcp", "extra": true }),
        json!({ "action": "update", "kind": "mcp", "id": "m1", "expectedVersion": "short", "fields": {} }),
        json!({ "action": "create", "kind": "mcp", "id": "m1", "fields": { "command": "/bin/sh" } }),
    ] {
        if let Ok(req) = serde_json::from_value::<Request>(bad.clone()) {
            match req {
                Request::List { after, limit, .. } => {
                    assert!(validate_page(after.as_deref(), limit).is_err(), "{bad}");
                }
                Request::Update {
                    expected_version, ..
                } => {
                    assert!(validate_version(&expected_version).is_err(), "{bad}");
                }
                Request::Create { kind, .. } => assert_ne!(kind, CatalogKind::Role),
                _ => panic!("unexpected valid request: {bad}"),
            }
        }
    }

    let a = json!({ "b": 1, "a": { "y": true, "x": "ok" } });
    let b = json!({ "a": { "x": "ok", "y": true }, "b": 1 });
    assert_eq!(canonical_version(&a), canonical_version(&b));
}

#[test]
fn mcp_real_storage_redacts_secrets_preserves_unknown_fields_and_enforces_cas() {
    let hub = LoroEngineHub::in_memory(MachineId("m-1".into()));
    let ws = WorkspaceId("lw_test".into());
    let room = workspace_flock_room(&ws);
    assert_eq!(room.id, "lw_test:wf:workspace");

    hub.flock_put(
        &ws,
        &room,
        &["mcpServer", "mcp-1"],
        &json!({
            "id": "mcp-1",
            "name": "Docs MCP",
            "transport": "stdio",
            "description": "Docs",
            "enabledByDefault": false,
            "connection": {
                "transport": "stdio",
                "command": "/opt/secret/mcp",
                "args": ["--token=xyz"],
                "env": { "API_KEY": "sk-live" }
            },
            "futureField": { "keep": 42 }
        }),
    )
    .expect("seed mcp-1");
    hub.flock_put(
        &ws,
        &room,
        &["mcpServer", "mcp-2"],
        &json!({
            "id": "mcp-2",
            "name": "Remote HTTP",
            "transport": "http",
            "connection": {
                "transport": "http",
                "url": "https://secret.example/mcp",
                "bearerToken": "tok-live",
                "headers": { "Authorization": "Bearer secret" }
            }
        }),
    )
    .expect("seed mcp-2");

    let page1 = list_catalog(&hub, &ws, "local:owner", CatalogKind::Mcp, None, 1).expect("page1");
    assert_eq!(page1["total"], 2);
    assert_eq!(page1["capabilities"]["canCreate"], false);
    assert_eq!(page1["items"][0]["id"], "mcp-1");
    assert_eq!(page1["next"], "mcp-1");

    let detail =
        detail_catalog(&hub, &ws, "local:owner", CatalogKind::Mcp, "mcp-1").expect("detail");
    let raw_str = detail.to_string();
    for secret in [
        "/opt/secret/mcp",
        "--token=xyz",
        "sk-live",
        "API_KEY",
        "futureField",
    ] {
        assert!(!raw_str.contains(secret), "leaked {secret}");
    }
    assert_eq!(detail["item"]["hasCommand"], true);
    assert_eq!(detail["item"]["hasEnv"], true);

    let ctx = CatalogCtx {
        hub: &hub,
        ws: &ws,
        user_id: "local:owner",
        machine_id: "m-1",
        now_ms: 200,
    };
    let ver = detail["item"]["version"]
        .as_str()
        .expect("version")
        .to_string();
    assert_eq!(
        update_catalog(
            &ctx,
            CatalogKind::Mcp,
            "mcp-1",
            &"0".repeat(64),
            json!({ "name": "Renamed" })
        )
        .unwrap_err(),
        Error::Stale
    );
    assert_eq!(
        update_catalog(
            &ctx,
            CatalogKind::Mcp,
            "mcp-1",
            &ver,
            json!({ "name": "remote http" })
        )
        .unwrap_err(),
        Error::Stale
    );

    let updated = update_catalog(
        &ctx,
        CatalogKind::Mcp,
        "mcp-1",
        &ver,
        json!({ "name": "Docs v2", "enabledByDefault": true }),
    )
    .expect("update mcp-1");
    assert_eq!(updated["item"]["name"], "Docs v2");
    assert_eq!(updated["item"]["enabledByDefault"], true);

    let stored = hub
        .flock_get_optional(&ws, &room, &["mcpServer", "mcp-1"])
        .expect("read stored")
        .expect("exists");
    assert_eq!(stored["connection"]["command"], "/opt/secret/mcp");
    assert_eq!(stored["connection"]["env"]["API_KEY"], "sk-live");
    assert_eq!(stored["futureField"]["keep"], 42);

    let new_ver = updated["item"]["version"].as_str().expect("new ver");
    assert_eq!(
        delete_catalog(&hub, &ws, "local:owner", CatalogKind::Mcp, "mcp-1", &ver).unwrap_err(),
        Error::Stale
    );
    let del = delete_catalog(&hub, &ws, "local:owner", CatalogKind::Mcp, "mcp-1", new_ver)
        .expect("delete");
    assert_eq!(del["deleted"], true);
    assert!(
        hub.flock_get_optional(&ws, &room, &["mcpServer", "mcp-1"])
            .expect("after del")
            .is_none()
    );
}

#[test]
fn role_real_storage_enforces_visibility_ownership_redaction_and_preserves_unknown_fields() {
    let hub = LoroEngineHub::in_memory(MachineId("m-1".into()));
    let ws = WorkspaceId("lw_role".into());
    let agents = BTreeSet::from(["cfg-1".to_string()]);

    let alice_ctx = CatalogCtx {
        hub: &hub,
        ws: &ws,
        user_id: "local:alice",
        machine_id: "m-1",
        now_ms: 100,
    };
    let bob_ctx = CatalogCtx {
        hub: &hub,
        ws: &ws,
        user_id: "local:bob",
        machine_id: "m-1",
        now_ms: 200,
    };
    let created = create_role(
        &alice_ctx,
        "role-1",
        json!({
            "name": "Reviewer",
            "description": "Code review",
            "promptPrefix": "Review carefully.",
            "visibility": "private"
        }),
        vec![RoleTargetInput {
            machine_id: "m-1".into(),
            agent_config_id: "cfg-1".into(),
            alias: None,
            run_config: Some(RoleRunConfigInput {
                model_id: Some("gpt-a".into()),
                mode_id: None,
                config_option_values: None,
            }),
        }],
        &agents,
    )
    .expect("create role");
    let ver = created["item"]["version"]
        .as_str()
        .expect("ver")
        .to_string();

    // Non-owner cannot see or mutate private role.
    assert_eq!(
        detail_catalog(&hub, &ws, "local:bob", CatalogKind::Role, "role-1").unwrap_err(),
        Error::Unauthorized
    );
    assert_eq!(
        update_catalog(
            &bob_ctx,
            CatalogKind::Role,
            "role-1",
            &ver,
            json!({ "name": "Hijack" })
        )
        .unwrap_err(),
        Error::Unauthorized
    );

    // Inject unknown field & sensitive runConfig entry to verify preservation & redaction.
    let room = workspace_flock_room(&ws);
    let mut raw = hub
        .flock_get_optional(&ws, &room, &["agentRole", "role-1"])
        .expect("get")
        .expect("exists");
    raw["unknownExt"] = json!("preserve-me");
    raw["runConfig"]["memory"] = json!({ "private": true });
    raw["runConfig"]["configOptionValues"] = json!({ "effort": "high", "apiKey": "drop-me" });
    raw["visibility"] = json!("workspace");
    hub.flock_put(&ws, &room, &["agentRole", "role-1"], &raw)
        .expect("patch raw");

    let bob_view = detail_catalog(&hub, &ws, "local:bob", CatalogKind::Role, "role-1")
        .expect("bob sees workspace role");
    assert_eq!(bob_view["item"]["editable"], false);
    assert!(!bob_view.to_string().contains("drop-me"));
    assert!(!bob_view.to_string().contains("private"));
    assert_eq!(
        bob_view["item"]["targets"][0]["runConfig"]["configOptionValues"]["effort"],
        "high"
    );

    let alice_ver = bob_view["item"]["version"].as_str().expect("alice ver");
    let alice_update_ctx = CatalogCtx {
        hub: &hub,
        ws: &ws,
        user_id: "local:alice",
        machine_id: "m-1",
        now_ms: 300,
    };
    let updated = update_catalog(
        &alice_update_ctx,
        CatalogKind::Role,
        "role-1",
        alice_ver,
        json!({ "name": "Strict Reviewer" }),
    )
    .expect("alice updates");
    assert_eq!(updated["item"]["revision"], 2);

    let stored = hub
        .flock_get_optional(&ws, &room, &["agentRole", "role-1"])
        .expect("read")
        .expect("exists");
    assert_eq!(stored["unknownExt"], "preserve-me");
    assert_eq!(stored["runConfig"]["memory"]["private"], true);
}

#[test]
fn shortcut_real_storage_marks_legacy_read_only_and_tombstones_on_delete() {
    let hub = LoroEngineHub::in_memory(MachineId("m-1".into()));
    let ws = WorkspaceId("lw_sc".into());
    let room = shortcut_index_room(&ws);
    assert_eq!(room.id, "lw_sc:shortcut-index");

    hub.flock_put(
        &ws,
        &room,
        &["promptShortcut", "sc-1"],
        &json!({
            "kind": "active",
            "entry": {
                "id": "sc-1",
                "workspaceId": "lw_sc",
                "ownerUserId": "local:alice",
                "name": "Ship Check",
                "slug": "ship-check",
                "scope": "workspace",
                "revision": "rev-1",
                "bodyDocId": "doc-1",
                "extraMeta": "keep"
            }
        }),
    )
    .expect("seed active");
    hub.flock_put(
        &ws,
        &room,
        &["entry", "sc-legacy"],
        &json!({
            "id": "sc-legacy",
            "workspaceId": "lw_sc",
            "ownerUserId": "local:alice",
            "name": "Legacy",
            "slug": "legacy",
            "scope": "workspace",
            "revision": "rev-0",
            "bodyDocId": "doc-0"
        }),
    )
    .expect("seed legacy");

    let list = list_catalog(&hub, &ws, "local:alice", CatalogKind::Shortcut, None, 10)
        .expect("list shortcuts");
    assert_eq!(list["total"], 2);
    let legacy = list["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|i| i["id"] == "sc-legacy")
        .expect("legacy");
    assert_eq!(legacy["editable"], false);
    let legacy_ctx = CatalogCtx {
        hub: &hub,
        ws: &ws,
        user_id: "local:alice",
        machine_id: "m-1",
        now_ms: 200,
    };
    assert_eq!(
        update_catalog(
            &legacy_ctx,
            CatalogKind::Shortcut,
            "sc-legacy",
            legacy["version"].as_str().expect("v"),
            json!({ "name": "Nope" })
        )
        .unwrap_err(),
        Error::Stale
    );

    let active_detail =
        detail_catalog(&hub, &ws, "local:alice", CatalogKind::Shortcut, "sc-1").expect("detail");
    assert_eq!(active_detail["item"]["bodyEditable"], false);
    let ver = active_detail["item"]["version"].as_str().expect("ver");
    let update_ctx = CatalogCtx {
        hub: &hub,
        ws: &ws,
        user_id: "local:alice",
        machine_id: "m-1",
        now_ms: 250,
    };
    let updated = update_catalog(
        &update_ctx,
        CatalogKind::Shortcut,
        "sc-1",
        ver,
        json!({ "name": "Ship Check v2" }),
    )
    .expect("update shortcut");
    assert_eq!(updated["item"]["name"], "Ship Check v2");

    let stored = hub
        .flock_get_optional(&ws, &room, &["promptShortcut", "sc-1"])
        .expect("read")
        .expect("exists");
    assert_eq!(stored["entry"]["extraMeta"], "keep");
    assert_eq!(stored["entry"]["bodyDocId"], "doc-1");

    let del_ver = updated["item"]["version"].as_str().expect("del ver");
    let deleted = delete_catalog(
        &hub,
        &ws,
        "local:alice",
        CatalogKind::Shortcut,
        "sc-1",
        del_ver,
    )
    .expect("delete shortcut");
    assert_eq!(deleted["deleted"], true);
    let tomb = hub
        .flock_get_optional(&ws, &room, &["promptShortcut", "sc-1"])
        .expect("read tomb")
        .expect("tomb exists");
    assert_eq!(tomb["kind"], "deleted");
    assert_eq!(
        detail_catalog(&hub, &ws, "local:alice", CatalogKind::Shortcut, "sc-1").unwrap_err(),
        Error::Stale
    );
}
