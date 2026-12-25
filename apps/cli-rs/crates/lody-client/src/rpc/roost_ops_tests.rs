use super::*;
use lody_mobile_projection::roost_history::reconstruct_roost_entries_with_options;

fn sample_turn(turn_id: &str, owner_hex: &str, content: Value) -> RawRoostTurn {
    RawRoostTurn {
        turn_id: turn_id.to_string(),
        owner_hex: owner_hex.to_string(),
        next_seq: 1,
        sealed: true,
        sealed_hash: Some("ee".repeat(32)),
        body_verified: true,
        hash_verified: true,
        parents: Vec::new(),
        content,
    }
}

#[test]
fn notice_state_patch_envelope_reconstructs_and_passes_encrypted_proposal_guard() {
    let daemon_owner = "11".repeat(32);
    let client_owner = "22".repeat(32);
    let primary_tid = "aa".repeat(16);

    let primary_entry = json!({
        "id": "sys-notice-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00.000Z",
        "items": [
            {
                "type": "system_notice",
                "itemId": "n-role-1",
                "name": "agent_role_proposal",
                "meta": {
                    "roleId": "role-1",
                    "requesterUserId": "u1",
                    "command": { "action": "save", "role": { "id": "role-1", "name": "Dev" } }
                }
            },
            {
                "type": "system_notice",
                "itemId": "n-sched-1",
                "name": "schedule_proposal",
                "meta": {
                    "proposalId": "prop-1",
                    "title": "Daily"
                }
            }
        ]
    });

    // First decide item 0 (`saved`).
    let mut after_first = primary_entry.clone();
    after_first["items"][0]["meta"]["outcome"] = json!("saved");
    assert!(is_valid_encrypted_proposal_outcome_update(
        &primary_entry,
        &after_first
    ));
    let (seg1, env1) = build_roost_notice_state_envelope(
        &primary_tid,
        None,
        "sys-notice-1",
        &client_owner,
        &primary_entry,
        &after_first,
        0,
    )
    .expect("build first notice state patch");
    assert!(seg1.starts_with(&format!("state:{primary_tid}:{client_owner}:notice-")));
    assert_eq!(env1["lodyHistory"]["version"], json!("1"));
    assert_eq!(env1["content"]["format"], json!("lody-message-state"));
    assert_eq!(env1["content"]["version"], json!(1));
    assert_eq!(env1["content"]["primaryTurnId"], json!(primary_tid));

    // Now decide sibling item 1 (`created` + `scheduleId`) and verify item 0's outcome stays!
    let mut after_second = after_first.clone();
    after_second["items"][1]["meta"]["outcome"] = json!("created");
    after_second["items"][1]["meta"]["scheduleId"] = json!("sched-42");
    assert!(is_valid_encrypted_proposal_outcome_update(
        &primary_entry,
        &after_second
    ));
    let (seg2, env2) = build_roost_notice_state_envelope(
        &primary_tid,
        Some(&"bb".repeat(16)),
        "sys-notice-1",
        &client_owner,
        &primary_entry,
        &after_second,
        1,
    )
    .expect("build second notice state patch");
    assert_ne!(seg1, seg2);

    let raw_turns = vec![
        sample_turn(
            &primary_tid,
            &daemon_owner,
            build_lody_message_envelope("sys-notice-1", "primary", &primary_entry),
        ),
        sample_turn(&"bb".repeat(16), &client_owner, env1),
        sample_turn(&"cc".repeat(16), &client_owner, env2),
    ];
    let opts = RoostProjectionOptions {
        encrypted: true,
        local_owner_hex: Some(client_owner),
        ..Default::default()
    };
    let entries = reconstruct_roost_entries_with_options(&raw_turns, &opts);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["items"][0]["meta"]["outcome"], json!("saved"));
    assert_eq!(entries[0]["items"][1]["meta"]["outcome"], json!("created"));
    assert_eq!(
        entries[0]["items"][1]["meta"]["scheduleId"],
        json!("sched-42")
    );
}

#[test]
fn deterministic_notice_suffix_is_idempotent_across_key_order_and_tracks_base_state() {
    let p_a = vec![json!({
        "kind": "set",
        "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
        "contentJson": serde_json::to_string(&canonicalize_json(&json!({
            "outcome": "created",
            "scheduleId": "s-1"
        }))).unwrap()
    })];
    let p_b = vec![json!({
        "kind": "set",
        "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
        "contentJson": serde_json::to_string(&canonicalize_json(&json!({
            "scheduleId": "s-1",
            "outcome": "created"
        }))).unwrap()
    })];
    let a = deterministic_notice_state_suffix(None, &p_a);
    let b = deterministic_notice_state_suffix(None, &p_b);
    assert_eq!(a, b);
    assert!(a.starts_with("notice-"));
    assert_eq!(a.len(), "notice-".len() + 16);

    // Observing a newer peer sibling state turn must mint a distinct suffix so retries do
    // not silently no-op on a stale `CreateOnce` receipt.
    let c = deterministic_notice_state_suffix(Some(&"bb".repeat(16)), &p_a);
    assert_ne!(a, c);
}

#[test]
fn find_roost_permission_supports_both_tool_call_and_standalone_items() {
    let owner = "11".repeat(32);
    let standalone = sample_turn(
        &"01".repeat(16),
        &owner,
        build_lody_message_envelope(
            "asst-1",
            "primary",
            &json!({
                "id": "asst-1",
                "role": "assistant",
                "items": [{
                    "type": "permission_request",
                    "itemId": "perm-item-1",
                    "requestId": "req-standalone",
                    "options": [{ "optionId": "allow", "name": "Allow" }]
                }]
            }),
        ),
    );
    let found = find_roost_permission_turn(
        &[standalone],
        Some("asst-1"),
        Some("perm-item-1"),
        "req-standalone",
        &RoostProjectionOptions::default(),
    )
    .expect("standalone permission_request must match");
    assert_eq!(found.assistant_id, "asst-1");
    assert_eq!(found.request["requestId"], json!("req-standalone"));
}

#[test]
fn find_roost_notice_in_turns_picks_authoritative_primary_over_later_duplicate_in_encrypted_mode() {
    let daemon_owner = "11".repeat(32);
    let spoof_owner = "99".repeat(32);
    let auth_tid = "aa".repeat(16);
    let dup_tid = "bb".repeat(16);

    let auth_entry = json!({
        "id": "sys-dup-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00.000Z",
        "items": [{
            "type": "system_notice",
            "itemId": "item-1",
            "name": "agent_role_proposal",
            "meta": { "roleId": "r-auth", "requesterUserId": "u1", "command": {} }
        }]
    });
    let dup_entry = json!({
        "id": "sys-dup-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:01.000Z",
        "items": [{
            "type": "system_notice",
            "itemId": "item-1",
            "name": "agent_role_proposal",
            "meta": { "roleId": "r-spoof", "requesterUserId": "u1", "command": {} }
        }]
    });

    let turns = vec![
        sample_turn(
            &auth_tid,
            &daemon_owner,
            build_lody_message_envelope("sys-dup-1", "primary", &auth_entry),
        ),
        sample_turn(
            &dup_tid,
            &spoof_owner,
            build_lody_message_envelope("sys-dup-1", "primary", &dup_entry),
        ),
    ];
    let opts = RoostProjectionOptions {
        encrypted: true,
        local_owner_hex: Some("22".repeat(32)),
        ..Default::default()
    };
    let found = find_roost_notice_in_turns(&turns, "sys-dup-1", "item-1", &opts, 0)
        .expect("must locate authoritative primary");
    assert_eq!(found.primary_turn_id, auth_tid);
    assert_eq!(found.meta["roleId"], json!("r-auth"));
    assert_eq!(
        found.primary_entry["items"][0]["meta"]["roleId"],
        json!("r-auth")
    );
}

#[test]
fn detailed_projection_keeps_live_primary_when_later_duplicate_is_superseded() {
    let owner = "11".repeat(32);
    let live_tid = "01".repeat(16);
    let dup_tid = "02".repeat(16);
    let sup_tid = "03".repeat(16);

    let live = sample_turn(
        &live_tid,
        &owner,
        build_lody_message_envelope(
            "turn-dup",
            "primary",
            &json!({
                "id": "turn-dup",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:00.000Z",
            }),
        ),
    );
    let dup = sample_turn(
        &dup_tid,
        &"22".repeat(32),
        build_lody_message_envelope(
            "turn-dup",
            "primary",
            &json!({
                "id": "turn-dup",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:01.000Z",
            }),
        ),
    );
    let sup = RawRoostTurn {
        turn_id: sup_tid,
        owner_hex: "22".repeat(32),
        next_seq: 1,
        sealed: true,
        sealed_hash: Some("cc".repeat(32)),
        body_verified: true,
        hash_verified: true,
        parents: vec![(dup_tid.clone(), "dd".repeat(32))],
        content: json!({
            "lodyHistory": {
                "version": "1",
                "kind": "supersession",
                "businessId": "sup-dup",
                "segmentId": "supersession",
            },
            "content": { "version": "1", "supersedes": [dup_tid] },
            "attachments": [],
        }),
    };

    let opts = RoostProjectionOptions {
        encrypted: true,
        local_owner_hex: Some(owner.clone()),
        ..Default::default()
    };
    let (projected, superseded) =
        reconstruct_roost_entries_detailed_with_options(&[live, dup, sup], &opts);
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0].primary_turn_id, live_tid);
    assert_eq!(projected[0].primary_owner_hex, owner);
    assert!(!superseded.contains(&live_tid));
}

#[test]
fn projected_permission_item_ids_match_roost_and_loro_and_merge_sibling_tool_call_for_signing() {
    use lody_mobile_projection::{
        SessionProjectionInput, SessionProjectionTracker, project_session_snapshot,
    };
    use std::collections::HashMap;

    let owner = "11".repeat(32);

    // Counterexample (A): Canonical assistant entry with sibling `tool_call` (idx 0) +
    // `text` (idx 1) + standalone `permission_request` (idx 2) sharing `toolCallId: "tc-1"`.
    let entry_a = json!({
        "id": "a-ts-1",
        "role": "assistant",
        "timestamp": "2026-12-18T00:00:00.000Z",
        "items": [
            {
                "type": "tool_call",
                "toolCallId": "tc-1",
                "title": "Edit config",
                "kind": "edit",
                "status": "pending",
                "content": [{ "type": "diff", "path": "src/app.ts", "oldText": null, "newText": "export const x = 1;" }],
                "locations": [{ "path": "src/app.ts", "line": 1 }],
                "rawInput": { "file": "src/app.ts", "line": null }
            },
            { "type": "text", "text": "Requesting permission..." },
            {
                "type": "permission_request",
                "requestId": "req-1",
                "toolCallId": "tc-1",
                "kind": "permission_request",
                "title": "Edit config",
                "options": [{ "optionId": "allow", "name": "Allow" }],
                "_meta": { "claudeCode": { "toolName": "Edit" } }
            }
        ]
    });
    let turn_a = sample_turn(
        &"aa".repeat(16),
        &owner,
        build_lody_message_envelope("a-ts-1", "primary", &entry_a),
    );

    // Run real `project_session_snapshot` in Roost mode and read the EXACT projected itemId.
    let mut tracker_roost = SessionProjectionTracker::default();
    let empty_receipts = HashMap::new();
    let empty_delivered = HashSet::new();
    let roost_snap = project_session_snapshot(
        &mut tracker_roost,
        SessionProjectionInput {
            doc: None,
            roost_turns: std::slice::from_ref(&turn_a),
            roost_options: RoostProjectionOptions::default(),
            session_meta: None,
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: Some(false),
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &empty_receipts,
            rpc_delivered_turns: &empty_delivered,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    let projected_item_id_a = roost_snap.envelope.entries[0]["items"][2]["itemId"]
        .as_str()
        .expect("projected itemId")
        .to_string();
    assert_eq!(projected_item_id_a, "tc-1#idx:a-ts-1:2");

    // P1-5A + P1-6B (Roost): `find_roost_permission_turn` MUST match `"tc-1#idx:a-ts-1:2"`
    // AND merge sibling `tool_call` fields into `found.item` before `SIGN_PERMISSION_RESPONSE`.
    let found_a = find_roost_permission_turn(
        std::slice::from_ref(&turn_a),
        Some("a-ts-1"),
        Some(&projected_item_id_a),
        "req-1",
        &RoostProjectionOptions::default(),
    )
    .expect("Roost must match deduplicated projected itemId tc-1#idx:a-ts-1:2");
    assert_eq!(found_a.assistant_id, "a-ts-1");
    assert_eq!(found_a.item["type"], "tool_call");
    assert_eq!(found_a.item["kind"], "edit");
    assert_eq!(found_a.item["title"], "Edit config");
    assert_eq!(
        found_a.item["rawInput"],
        json!({ "file": "src/app.ts", "line": null })
    );
    assert_eq!(
        found_a.item["locations"],
        json!([{ "path": "src/app.ts", "line": 1 }])
    );
    assert_eq!(found_a.item["permissionRequest"]["requestId"], "req-1");
    assert_eq!(
        found_a.item["permissionRequest"]["_meta"],
        json!({ "claudeCode": { "toolName": "Edit" } })
    );

    // Binding & response content of merged `found_a.item` MUST equal the canonical merged
    // `tool_call` + `permissionRequest` object (matching TS `mergeToolCallWithPermission`).
    let expected_merged_tc = json!({
        "type": "tool_call",
        "toolCallId": "tc-1",
        "title": "Edit config",
        "kind": "edit",
        "content": [{ "type": "diff", "path": "src/app.ts", "oldText": null, "newText": "export const x = 1;" }],
        "locations": [{ "path": "src/app.ts", "line": 1 }],
        "rawInput": { "file": "src/app.ts", "line": null },
        "permissionRequest": {
            "requestId": "req-1",
            "options": [{ "optionId": "allow", "name": "Allow" }],
            "_meta": { "claudeCode": { "toolName": "Edit" } }
        }
    });
    let outcome = json!({ "outcome": "selected", "optionId": "allow" });
    let actual_prompt = lody_core::permission_prompt_binding(&found_a.item).expect("binding");
    let expected_prompt =
        lody_core::permission_prompt_binding(&expected_merged_tc).expect("expected binding");
    assert_eq!(actual_prompt, expected_prompt);
    // Exact canonical output verified against live Node 24 TS `packages/shared/src/e2ee-execution-intent.ts`:
    let expected_ts_content = r#"{"outcome":{"optionId":"allow","outcome":"selected"},"prompt":{"_meta":{"claudeCode":{"toolName":"Edit"}},"content":[{"newText":"export const x = 1;","oldText":null,"path":"src/app.ts","type":"diff"}],"kind":"edit","locations":[{"line":1,"path":"src/app.ts"}],"options":[{"name":"Allow","optionId":"allow"}],"rawInput":{"file":"src/app.ts","line":null},"title":"Edit config","toolCallId":"tc-1"},"v":1}"#;
    assert_eq!(
        lody_core::permission_response_content(&outcome, &actual_prompt).unwrap(),
        expected_ts_content
    );
    assert_eq!(
        lody_core::permission_response_content(&outcome, &expected_prompt).unwrap(),
        expected_ts_content
    );

    // P1-5A + P1-6B (Loro): `project_session_snapshot` on Loro doc -> `find_loro_permission_item`
    let mut tracker_loro = SessionProjectionTracker::default();
    let loro_doc_a = json!({ "history": [entry_a.clone()] });
    let loro_snap_a = project_session_snapshot(
        &mut tracker_loro,
        SessionProjectionInput {
            doc: Some(&loro_doc_a),
            roost_turns: &[],
            roost_options: RoostProjectionOptions::default(),
            session_meta: None,
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: None,
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &empty_receipts,
            rpc_delivered_turns: &empty_delivered,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    let loro_item_id_a = loro_snap_a.envelope.entries[0]["items"][2]["itemId"]
        .as_str()
        .expect("loro itemId")
        .to_string();
    assert_eq!(loro_item_id_a, "tc-1#idx:0:2");
    let (h_idx, i_idx, is_standalone, perm_a) = find_loro_permission_item(
        std::slice::from_ref(&entry_a),
        Some("a-ts-1"),
        Some(&loro_item_id_a),
        "req-1",
    )
    .expect("Loro must match deduplicated standalone permission itemId");
    assert_eq!((h_idx, i_idx, is_standalone), (0, 2, true));
    assert_eq!(perm_a["requestId"], "req-1");
    let loro_merged = merge_standalone_permission_prompt_item(
        entry_a["items"].as_array().unwrap(),
        &entry_a["items"][i_idx],
    );
    assert_eq!(
        lody_core::permission_prompt_binding(&loro_merged).unwrap(),
        expected_prompt
    );

    // Counterexample (B): Standalone `permission_request` WITHOUT `toolCallId` (carrying
    // `"itemId": "perm-503"`): `summarize_item` emits `"idx:asst-503:0"` (Roost) / `"idx:0:0"` (Loro).
    let entry_b = json!({
        "id": "asst-503",
        "role": "assistant",
        "timestamp": "2026-12-18T00:00:01.000Z",
        "items": [{
            "type": "permission_request",
            "itemId": "perm-503",
            "requestId": "req-503",
            "options": [{ "optionId": "allow", "name": "Allow" }]
        }]
    });
    let turn_b = sample_turn(
        &"bb".repeat(16),
        &owner,
        build_lody_message_envelope("asst-503", "primary", &entry_b),
    );
    let mut tracker_b_roost = SessionProjectionTracker::default();
    let roost_snap_b = project_session_snapshot(
        &mut tracker_b_roost,
        SessionProjectionInput {
            doc: None,
            roost_turns: std::slice::from_ref(&turn_b),
            roost_options: RoostProjectionOptions::default(),
            session_meta: None,
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: Some(false),
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &empty_receipts,
            rpc_delivered_turns: &empty_delivered,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    let projected_item_id_b = roost_snap_b.envelope.entries[0]["items"][0]["itemId"]
        .as_str()
        .expect("projected itemId b")
        .to_string();
    assert_eq!(projected_item_id_b, "idx:asst-503:0");
    let found_b = find_roost_permission_turn(
        std::slice::from_ref(&turn_b),
        Some("asst-503"),
        Some(&projected_item_id_b),
        "req-503",
        &RoostProjectionOptions::default(),
    )
    .expect("Roost must match fallback projected itemId idx:asst-503:0");
    assert_eq!(found_b.assistant_id, "asst-503");
    assert_eq!(found_b.request["requestId"], "req-503");

    let mut tracker_b_loro = SessionProjectionTracker::default();
    let loro_doc_b = json!({ "history": [entry_b.clone()] });
    let loro_snap_b = project_session_snapshot(
        &mut tracker_b_loro,
        SessionProjectionInput {
            doc: Some(&loro_doc_b),
            roost_turns: &[],
            roost_options: RoostProjectionOptions::default(),
            session_meta: None,
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: None,
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &empty_receipts,
            rpc_delivered_turns: &empty_delivered,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    let loro_item_id_b = loro_snap_b.envelope.entries[0]["items"][0]["itemId"]
        .as_str()
        .expect("loro itemId b")
        .to_string();
    assert_eq!(loro_item_id_b, "idx:0:0");
    let (h_b, i_b, standalone_b, perm_b) = find_loro_permission_item(
        std::slice::from_ref(&entry_b),
        Some("asst-503"),
        Some(&loro_item_id_b),
        "req-503",
    )
    .expect("Loro must match fallback projected itemId idx:0:0");
    assert_eq!((h_b, i_b, standalone_b), (0, 0, true));
    assert_eq!(perm_b["requestId"], "req-503");
}
