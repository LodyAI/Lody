use super::*;
use lody_ports::MachineId;

fn seed_bot(hub: &LoroEngineHub, ws: &WorkspaceId, bot_id: &str, value: Value) {
    let room = workspace_flock_room(ws);
    hub.flock_put(ws, &room, &["bot", bot_id], &value)
        .expect("seed bot");
}

fn owned_session_meta(
    bot_id: &str,
    user_id: &str,
    machine_id: &str,
    status: &str,
) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("userId".into(), json!(user_id));
    map.insert("machineId".into(), json!(machine_id));
    map.insert("isArchived".into(), json!(false));
    map.insert("status".into(), json!({ "type": status }));
    map.insert(
        "bot".into(),
        json!({
            "version": 1,
            "botId": bot_id,
            "pendingDecisionAt": 1735600000123u64,
            "pendingDecisionTitle": "Approve deploy"
        }),
    );
    map
}

#[test]
fn request_validation_and_ownership_provenance_are_strict() {
    for bad in [
        json!({ "action": "list", "limit": 0 }),
        json!({ "action": "list", "limit": 51 }),
        json!({ "action": "list", "after": "   " }),
        json!({ "action": "list", "extra": true }),
        json!({ "action": "list", "limit": null }),
        json!({ "action": "status", "botId": " leading-space" }),
        json!({ "action": "status", "botId": "" }),
        json!({ "action": "write", "botId": "x" }),
    ] {
        if let Ok(req) = serde_json::from_value::<Request>(bad.clone()) {
            match req {
                Request::List { after, limit, .. } => {
                    assert!(validate_page(after.as_deref(), limit).is_err(), "{bad}");
                }
                Request::Status { bot_id } => {
                    assert!(validate_bot_id(&bot_id).is_err(), "{bad}");
                }
            }
        }
    }

    assert_eq!(
        parse_bot_owner_from_id("bot:primary:lw_local:u-1"),
        Some(ParsedBotOwner::Primary {
            workspace_id: "lw_local",
            owner_user_id: "u-1"
        })
    );
    assert_eq!(
        parse_bot_owner_from_id("bot:specialist:u-1:abc"),
        Some(ParsedBotOwner::Specialist {
            owner_user_id: "u-1"
        })
    );
    assert_eq!(parse_bot_owner_from_id("bot:primary:missing-sep"), None);
    assert_eq!(parse_bot_owner_from_id("bot:arbitrary:u-1"), None);
}

#[test]
fn list_and_status_enforce_owner_machine_visibility_and_never_borrow_identity() {
    let hub = LoroEngineHub::in_memory(MachineId("m-local".into()));
    let ws = WorkspaceId("lw_local".into());

    let own_primary = "bot:primary:lw_local:u-me";
    let own_spec = "bot:specialist:u-me:s1";
    let peer_primary = "bot:primary:lw_local:u-peer";
    let peer_shared_spec = "bot:specialist:u-peer:shared";
    let peer_private_spec = "bot:specialist:u-peer:priv";
    let remote_spec = "bot:specialist:u-me:remote";
    let archived_spec = "bot:specialist:u-me:arch";
    let forged_spec = "bot:specialist:u-peer:forged";
    let wrong_ws_primary = "bot:primary:lw_other:u-me";

    seed_bot(
        &hub,
        &ws,
        own_primary,
        json!({
            "v": 1,
            "id": own_primary,
            "kind": "primary",
            "ownerUserId": "u-me",
            "visibility": "workspace",
            "name": "My Bot",
            "activeSessionId": "s-own-primary",
            "machineId": "m-local",
            "agentConfigId": "ag-1",
            "avatarRev": "rev-1",
            "memory": { "providerId": "mem-p", "memoryId": "secret-mem-id" },
            "runConfig": { "modelId": "claude", "configOptionValues": { "thought_level": "high" } },
            "mcpServerIds": ["mcp-1", "mcp-1", "mcp-2"],
            "skillNames": ["review"],
            "createdAt": 100,
            "updatedAt": 200,
            "revision": 3
        }),
    );
    seed_bot(
        &hub,
        &ws,
        own_spec,
        json!({
            "v": 1,
            "id": own_spec,
            "kind": "specialist",
            "ownerUserId": "u-me",
            "visibility": "private",
            "name": "Private Helper",
            "activeSessionId": "s-own-spec",
            "machineId": "m-local",
            "createdAt": 150,
            "updatedAt": 150,
            "revision": 1
        }),
    );
    seed_bot(
        &hub,
        &ws,
        peer_primary,
        json!({
            "v": 1,
            "id": peer_primary,
            "kind": "primary",
            "ownerUserId": "u-peer",
            "visibility": "workspace",
            "name": "Peer Primary",
            "activeSessionId": "s-peer-primary-secret",
            "machineId": "m-local",
            "agentConfigId": "ag-peer-secret",
            "createdAt": 120,
            "updatedAt": 120,
            "revision": 2
        }),
    );
    seed_bot(
        &hub,
        &ws,
        peer_shared_spec,
        json!({
            "v": 1,
            "id": peer_shared_spec,
            "kind": "specialist",
            "ownerUserId": "u-peer",
            "visibility": "workspace",
            "name": "Shared Specialist",
            "activeSessionId": "s-peer-spec-secret",
            "machineId": "m-local",
            "agentConfigId": "ag-peer-spec",
            "createdAt": 130,
            "updatedAt": 130,
            "revision": 1
        }),
    );
    seed_bot(
        &hub,
        &ws,
        peer_private_spec,
        json!({
            "v": 1,
            "id": peer_private_spec,
            "kind": "specialist",
            "ownerUserId": "u-peer",
            "visibility": "private",
            "name": "Peer Secret",
            "activeSessionId": "s-peer-priv",
            "machineId": "m-local"
        }),
    );
    seed_bot(
        &hub,
        &ws,
        remote_spec,
        json!({
            "v": 1,
            "id": remote_spec,
            "kind": "specialist",
            "ownerUserId": "u-me",
            "visibility": "private",
            "name": "Remote",
            "activeSessionId": "s-remote",
            "machineId": "m-other"
        }),
    );
    seed_bot(
        &hub,
        &ws,
        archived_spec,
        json!({
            "v": 1,
            "id": archived_spec,
            "kind": "specialist",
            "ownerUserId": "u-me",
            "visibility": "private",
            "name": "Archived",
            "activeSessionId": "s-arch",
            "machineId": "m-local",
            "isArchived": true
        }),
    );
    seed_bot(
        &hub,
        &ws,
        forged_spec,
        json!({
            "v": 1,
            "id": forged_spec,
            "kind": "specialist",
            "ownerUserId": "u-me",
            "visibility": "private",
            "name": "Forged",
            "activeSessionId": "s-forged",
            "machineId": "m-local"
        }),
    );
    seed_bot(
        &hub,
        &ws,
        wrong_ws_primary,
        json!({
            "v": 1,
            "id": wrong_ws_primary,
            "kind": "primary",
            "ownerUserId": "u-me",
            "visibility": "workspace",
            "name": "Wrong WS",
            "activeSessionId": "s-wrong-ws",
            "machineId": "m-local"
        }),
    );

    let sessions = |sid: &str| -> Result<Option<Map<String, Value>>, Error> {
        match sid {
            "s-own-primary" => Ok(Some(owned_session_meta(
                own_primary,
                "u-me",
                "m-local",
                "running",
            ))),
            "s-own-spec" => Ok(Some(owned_session_meta(
                own_spec, "u-peer", "m-local", "running",
            ))),
            "s-peer-primary-secret" | "s-peer-spec-secret" => {
                panic!("must never read another member's active session: {sid}")
            }
            _ => Ok(None),
        }
    };

    // Page 1 (limit 2) over the 4 eligible local Bots, ordered deterministically by id.
    let page1 = list_bots(
        &hub,
        &ws,
        "u-me",
        "m-local",
        ListQuery {
            kind_filter: None,
            after: None,
            limit: 2,
        },
        sessions,
    )
    .expect("page1");
    assert_eq!(page1["total"], 4);
    assert_eq!(page1["capabilities"]["canWrite"], false);
    assert_eq!(page1["capabilities"]["canExecute"], false);
    assert_eq!(page1["capabilities"]["cloudSync"], false);
    let ids1: Vec<&str> = page1["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids1, vec![own_primary, peer_primary]);
    let cursor = page1["next"].as_str().expect("next cursor");

    // Verify own primary projection exposes redacted summaries only (no raw secrets/memoryId).
    let mine = &page1["items"][0];
    assert_eq!(mine["isOwner"], true);
    assert_eq!(mine["canDirectChat"], true);
    assert_eq!(mine["canManage"], true);
    assert_eq!(mine["sessionStatus"], "running");
    assert_eq!(mine["activeSessionId"], "s-own-primary");
    assert_eq!(mine["pendingDecision"]["title"], "Approve deploy");
    assert_eq!(mine["hasAvatar"], true);
    assert_eq!(mine["hasMemory"], true);
    assert_eq!(mine["hasRunConfig"], true);
    assert_eq!(mine["mcpServerCount"], 2);
    assert_eq!(mine["skillCount"], 1);
    let mine_raw = mine.to_string();
    assert!(!mine_raw.contains("secret-mem-id"));
    assert!(!mine_raw.contains("rev-1"));

    // Peer primary is discoverable but never exposes activeSessionId, status, or direct chat.
    let peer = &page1["items"][1];
    assert_eq!(peer["isOwner"], false);
    assert_eq!(peer["canDirectChat"], false);
    assert_eq!(peer["canManage"], false);
    assert_eq!(peer["sessionStatus"], "unavailable");
    assert!(peer.get("activeSessionId").is_none());
    assert!(peer.get("pendingDecision").is_none());

    // Page 2 completes the deterministic cursor walk.
    let page2 = list_bots(
        &hub,
        &ws,
        "u-me",
        "m-local",
        ListQuery {
            kind_filter: None,
            after: Some(cursor),
            limit: 2,
        },
        sessions,
    )
    .expect("page2");
    assert!(page2["next"].is_null());
    let ids2: Vec<&str> = page2["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids2, vec![own_spec, peer_shared_spec]);
    // Mismatched session owner fails closed to unavailable.
    assert_eq!(page2["items"][0]["sessionStatus"], "unavailable");
    // Shared specialist allows teammate direct chat via own session, never owner session.
    assert_eq!(page2["items"][1]["canDirectChat"], true);
    assert_eq!(page2["items"][1]["canManage"], false);
    assert_eq!(page2["items"][1]["sessionStatus"], "unavailable");
    assert!(page2["items"][1].get("activeSessionId").is_none());

    // Kind filter works deterministically.
    let specs_only = list_bots(
        &hub,
        &ws,
        "u-me",
        "m-local",
        ListQuery {
            kind_filter: Some(BotKind::Specialist),
            after: None,
            limit: 10,
        },
        sessions,
    )
    .expect("specialists");
    assert_eq!(specs_only["total"], 2);

    // Status checks: own includes agentConfigId; peer omits it; denied/stale fail closed.
    let own_detail =
        bot_status(&hub, &ws, "u-me", "m-local", own_primary, sessions).expect("own status");
    assert_eq!(own_detail["item"]["agentConfigId"], "ag-1");

    let peer_detail =
        bot_status(&hub, &ws, "u-me", "m-local", peer_shared_spec, sessions).expect("peer status");
    assert!(peer_detail["item"].get("agentConfigId").is_none());
    assert!(peer_detail["item"].get("activeSessionId").is_none());

    assert_eq!(
        bot_status(&hub, &ws, "u-me", "m-local", peer_private_spec, sessions).unwrap_err(),
        Error::Unauthorized
    );
    assert_eq!(
        bot_status(&hub, &ws, "u-me", "m-local", remote_spec, sessions).unwrap_err(),
        Error::Unauthorized
    );
    assert_eq!(
        bot_status(&hub, &ws, "u-me", "m-local", forged_spec, sessions).unwrap_err(),
        Error::Unauthorized
    );
    assert_eq!(
        bot_status(&hub, &ws, "u-me", "m-local", wrong_ws_primary, sessions).unwrap_err(),
        Error::Unauthorized
    );
    assert_eq!(
        bot_status(&hub, &ws, "u-me", "m-local", archived_spec, sessions).unwrap_err(),
        Error::Stale
    );
    assert_eq!(
        bot_status(
            &hub,
            &ws,
            "u-me",
            "m-local",
            "bot:specialist:u-me:missing",
            sessions
        )
        .unwrap_err(),
        Error::Stale
    );
}

#[test]
fn list_bots_rejects_over_row_budget_without_partial_page() {
    let hub = LoroEngineHub::in_memory(MachineId("m-local".into()));
    let ws = WorkspaceId("lw_local".into());
    for i in 0..=MAX_SCANNED_ROWS {
        let id = format!("bot:specialist:u-me:s-{i:04}");
        seed_bot(
            &hub,
            &ws,
            &id,
            json!({
                "v": 1,
                "id": id,
                "kind": "specialist",
                "ownerUserId": "u-me",
                "visibility": "private",
                "name": "Bot",
                "activeSessionId": "s-unused",
                "machineId": "m-local"
            }),
        );
    }
    let err = list_bots(
        &hub,
        &ws,
        "u-me",
        "m-local",
        ListQuery {
            kind_filter: None,
            after: None,
            limit: 10,
        },
        |_| panic!("must not read session meta when scan budget is exceeded"),
    )
    .unwrap_err();
    assert_eq!(err, Error::Busy);
}
