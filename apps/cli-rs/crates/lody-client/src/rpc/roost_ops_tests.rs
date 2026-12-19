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
    let found = find_roost_notice_in_turns(&turns, "sys-dup-1", "item-1", &opts)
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

mod r15_regression_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use async_trait::async_trait;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_mobile_projection::{
        ControlTurnResult, CreateSessionResult, EditSessionResult, ManageMessageQueueResult,
        ManageMessageQueueResultState, SendTurnResult,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
        SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
    };
    use loro_repo_client::loro_repo_types::{
        AtRestErrorKind, ClientEnvelope, ClientRequest, FlockEntry, FlockStateEntry,
        ProtectFailureKind, RepoError, RoostQuery, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use crate::ClientStartConfig;
    use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
    use crate::e2ee_runtime::{ROOST_WRITER_SEED, SIGN_MEMBER_TURN};
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{flock_key, session_doc_id, wire_value_from_json};
    use crate::rpc::roost_access::{
        assert_roost_write_allowed, check_encrypted_e2ee_write_gate,
        check_mid_call_local_write_block_reason, check_workspace_e2ee_read_pregate,
        check_workspace_e2ee_write_pregate, pregate_workspace_write,
    };
    use crate::runtime::LodyClientRuntime;

    struct R15Backend(ServerProfile);
    #[async_trait]
    impl AuthAndAccessPort for R15Backend {
        async fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("user-r15".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for R15Backend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for R15Backend {
        fn profile(&self) -> &ServerProfile {
            &self.0
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    struct R15Bridge;
    #[async_trait]
    impl ClientHostBridge for R15Bridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-r15".to_string()))
        }
    }

    fn r15_profile(with_streams: bool) -> ServerProfile {
        ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-r15".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: with_streams.then(|| "https://streams.lody.ai".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    fn r15_temp_dir(label: &str) -> std::path::PathBuf {
        let id = crate::util::random_uuid_v4().expect("uuid");
        let dir = std::env::temp_dir().join(format!("lody-r15-{label}-{id}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[derive(Clone, Copy)]
    enum StateV2Hook {
        None,
        MarkReceiveHalted,
        FlipReadOnlyRole,
    }

    struct HookedE2ee {
        mode: Mutex<WorkspaceSecurityMode>,
        state: Mutex<Option<E2eeStateV2>>,
        hook: Mutex<StateV2Hook>,
        runtime_slot: Mutex<Option<Arc<LodyClientRuntime>>>,
    }
    impl HookedE2ee {
        fn new(mode: WorkspaceSecurityMode, state: Option<E2eeStateV2>) -> Self {
            Self {
                mode: Mutex::new(mode),
                state: Mutex::new(state),
                hook: Mutex::new(StateV2Hook::None),
                runtime_slot: Mutex::new(None),
            }
        }
    }
    #[async_trait]
    impl ClientE2eeEngine for HookedE2ee {
        fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.mode.lock().clone())
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            m: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            *self.mode.lock() = m.clone();
            Ok(())
        }
        async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            let h = *self.hook.lock();
            if let Some(rt) = self.runtime_slot.lock().clone() {
                match h {
                    StateV2Hook::None => {}
                    StateV2Hook::MarkReceiveHalted => rt.mark_workspace_receive_halted(ws),
                    StateV2Hook::FlipReadOnlyRole => {
                        rt.set_workspace_role_policy(ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                }
            }
            Ok(self.state.lock().clone())
        }
        async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
            match method {
                ROOST_WRITER_SEED => Ok(json!({ "seedB64": STANDARD.encode([0x55u8; 32]) })),
                SIGN_MEMBER_TURN => Ok(json!({ "e2eeIntent": "sig-r15" })),
                _ => Err(PortError::capability_unavailable(method)),
            }
        }
    }

    /// Regression for `#549` P1-1: all 5 pre-gates sample `is_workspace_receive_halted` and
    /// `role_policy_for`/`read_only_offline` AFTER `resolve_e2ee_custody_state(...).await`,
    /// and `assert_roost_write_allowed` re-samples them after `:meta`/`:mf:` pulls/scans.
    #[tokio::test]
    async fn r15_p1_1_post_await_sampling_in_pregates_and_assert_roost_write_allowed() {
        let ws = WorkspaceId("ws-r15-p1-1".to_string());
        let (client_io, server_io) = duplex(64 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                        statuses: Vec::new(),
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                };
                let reply = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let unlocked = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "aa".repeat(32),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };
        let e2ee = Arc::new(HookedE2ee::new(
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
            Some(unlocked),
        ));
        let profile = r15_profile(false);
        let rt = Arc::new(LodyClientRuntime::new(
            repo_client,
            Arc::new(R15Backend(profile.clone())),
            Arc::new(R15Bridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        *e2ee.runtime_slot.lock() = Some(Arc::clone(&rt));
        let dir = r15_temp_dir("p1-1");
        rt.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start");

        // (a) ReceiveHalted latched DURING `state_v2().await` blocks ALL 5 pre-gates with
        //     `e2ee_upgrade_required` (both ReadWrite AND ReadOnlyRole), starting strictly
        //     unhalted on a fresh workspace before every single gate call.
        *e2ee.hook.lock() = StateV2Hook::MarkReceiveHalted;
        for (ri, role) in [
            WorkspaceRolePolicy::ReadWrite,
            WorkspaceRolePolicy::ReadOnlyRole,
        ]
        .into_iter()
        .enumerate()
        {
            let ws_0 = WorkspaceId(format!("ws-r15-p1-1-a0-{ri}"));
            let ws_1 = WorkspaceId(format!("ws-r15-p1-1-a1-{ri}"));
            let ws_2 = WorkspaceId(format!("ws-r15-p1-1-a2-{ri}"));
            let ws_3 = WorkspaceId(format!("ws-r15-p1-1-a3-{ri}"));
            let ws_4 = WorkspaceId(format!("ws-r15-p1-1-a4-{ri}"));
            for w in [&ws_0, &ws_1, &ws_2, &ws_3, &ws_4] {
                rt.set_workspace_role_policy(w, role);
                assert!(!rt.is_workspace_receive_halted(w));
            }
            assert_eq!(
                check_encrypted_e2ee_write_gate(&rt, &ws_0)
                    .await
                    .expect_err("encrypted gate")
                    .message,
                "e2ee_upgrade_required"
            );
            assert_eq!(
                check_workspace_e2ee_write_pregate(&rt, &ws_1)
                    .await
                    .expect_err("write pregate")
                    .message,
                "e2ee_upgrade_required"
            );
            assert_eq!(
                check_mid_call_local_write_block_reason(&rt, &ws_2)
                    .await
                    .as_deref(),
                Some("e2ee_upgrade_required")
            );
            assert_eq!(
                pregate_workspace_write(&rt, &ws_3)
                    .await
                    .expect_err("pregate write")
                    .message,
                "e2ee_upgrade_required"
            );
            assert_eq!(
                check_workspace_e2ee_read_pregate(&rt, &ws_4)
                    .await
                    .expect_err("read pregate")
                    .message,
                "e2ee_upgrade_required"
            );
        }

        // (b) ReadOnlyRole flipped DURING `state_v2().await` on `SealingHeld` &
        //     `Unlocked { can_seal_writes: false }` yields `workspace_read_only`, not locked.
        let ws_b = WorkspaceId("ws-r15-p1-1b".to_string());
        for state in [
            E2eeStateV2::SealingHeld {
                workspace_id: ws_b.clone(),
                epoch: Some(1),
            },
            E2eeStateV2::Unlocked {
                workspace_id: ws_b.clone(),
                genesis_hash: "aa".repeat(32),
                epoch: Some(1),
                can_seal_writes: false,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            },
        ] {
            *e2ee.state.lock() = Some(state);
            *e2ee.hook.lock() = StateV2Hook::FlipReadOnlyRole;
            rt.set_workspace_role_policy(&ws_b, WorkspaceRolePolicy::ReadWrite);
            assert_eq!(
                check_encrypted_e2ee_write_gate(&rt, &ws_b)
                    .await
                    .expect_err("encrypted gate ro")
                    .message,
                "workspace_read_only"
            );
            rt.set_workspace_role_policy(&ws_b, WorkspaceRolePolicy::ReadWrite);
            assert_eq!(
                pregate_workspace_write(&rt, &ws_b)
                    .await
                    .expect_err("pregate write ro")
                    .message,
                "workspace_read_only"
            );
        }

        // (c) Role / ReceiveHalted flip DURING `:meta` pull in `assert_roost_write_allowed`.
        let ws_c = WorkspaceId("ws-r15-p1-1c".to_string());
        *e2ee.mode.lock() = WorkspaceSecurityMode::Plaintext;
        *e2ee.hook.lock() = StateV2Hook::None;
        let meta_fields = BTreeMap::from([("machineId".to_string(), json!("m-r15"))]);
        // Force online remote check by marking workspace remote configured via stream profile.
        let (client_io2, server_io2) = duplex(64 * 1024);
        let ws_c_srv = ws_c.clone();
        let ro_flag2 = Arc::new(AtomicBool::new(true));
        let halt_flag2 = Arc::new(AtomicBool::new(false));
        let ro_f = Arc::clone(&ro_flag2);
        let halt_f = Arc::clone(&halt_flag2);
        let rt2_slot: Arc<Mutex<Option<Arc<LodyClientRuntime>>>> = Arc::new(Mutex::new(None));
        let rt2_srv = Arc::clone(&rt2_slot);
        let srv2 = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io2);
            let mut len_buf = [0u8; 4];
            let entries = vec![
                FlockEntry {
                    key: flock_key(&["e", "machine-m-r15"]),
                    value: wire_value_from_json(&json!(true)).expect("wv"),
                },
                FlockEntry {
                    key: flock_key(&["m", "machine-m-r15", "protocolCapabilities"]),
                    value: wire_value_from_json(&json!({ "sessionHistory": 5 })).expect("wv"),
                },
            ];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::SyncRooms { .. } => {
                        if let Some(rt) = rt2_srv.lock().clone() {
                            if ro_f.swap(false, Ordering::SeqCst) {
                                rt.set_workspace_role_policy(
                                    &ws_c_srv,
                                    WorkspaceRolePolicy::ReadOnlyRole,
                                );
                            }
                            if halt_f.swap(false, Ordering::SeqCst) {
                                rt.mark_workspace_receive_halted(&ws_c_srv);
                            }
                        }
                        RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pulled_frames: 1,
                            pushed_frames: 0,
                            blocked_rooms: 0,
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                        statuses: Vec::new(),
                    },
                    ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        entries: entries.clone(),
                    },
                    ClientRequest::FlockScanPage { .. } => {
                        let page_entries: Vec<FlockStateEntry> = entries
                            .iter()
                            .map(|e| FlockStateEntry {
                                key: e.key.clone(),
                                value: e.value.clone(),
                                deleted: false,
                            })
                            .collect();
                        let examined_rows = page_entries.len();
                        RpcResult::FlockPage {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries: page_entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 128,
                            },
                        }
                    }
                    _ => RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                };
                let reply = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });
        let e2ee2 = Arc::new(HookedE2ee::new(WorkspaceSecurityMode::Plaintext, None));
        let profile2 = r15_profile(true);
        let rt2 = Arc::new(LodyClientRuntime::new(
            RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io2)),
                ClientOptions::default(),
            ),
            Arc::new(R15Backend(profile2.clone())),
            Arc::new(R15Bridge),
            e2ee2 as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        *rt2_slot.lock() = Some(Arc::clone(&rt2));
        let dir2 = r15_temp_dir("p1-1c");
        rt2.start(ClientStartConfig {
            server_profile: profile2,
            base_data_dir: dir2.clone(),
            initial_workspace_id: Some(ws_c.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start2");
        rt2.set_workspace_role_policy(&ws_c, WorkspaceRolePolicy::ReadWrite);
        assert_eq!(
            assert_roost_write_allowed(&rt2, &ws_c, &meta_fields, None)
                .await
                .expect_err("mid-pull ReadOnlyRole flip must reject")
                .message,
            "workspace_read_only"
        );
        rt2.set_workspace_role_policy(&ws_c, WorkspaceRolePolicy::ReadWrite);
        halt_flag2.store(true, Ordering::SeqCst);
        assert_eq!(
            assert_roost_write_allowed(&rt2, &ws_c, &meta_fields, None)
                .await
                .expect_err("mid-pull ReceiveHalted flip must reject")
                .message,
            "e2ee_upgrade_required"
        );

        srv.abort();
        srv2.abort();
        drop(std::fs::remove_dir_all(&dir));
        drop(std::fs::remove_dir_all(&dir2));
    }

    /// Regression for `#549` P1-2, P1-3, and P1-4:
    /// - P1-2: post-doc `Forbidden` in `createSession` returns `Unknown { session: Some(created) }`,
    ///   while `:meta` CAS 8-retry exhaustion strictly preserves `Err(PortErrorKind::Conflict)`.
    /// - P1-3: `manageMessageQueue` post-supersession `Forbidden` returns canonical `Unknown`,
    ///   post-supersession CAS exhaustion returns `Unknown("session_doc_cas_conflict")`, while
    ///   pre-supersession CAS exhaustion strictly preserves `Err(PortErrorKind::Conflict)`.
    /// - P1-4: raw `AtRest(KeyMismatch)` / `ProtectionBlocked` `Forbidden` messages across
    ///   `sendTurn`, `manageMessageQueue`, `controlTurn(steer)`, and `editSession(Send)` are
    ///   canonicalized (zero raw engine strings leaked).
    #[tokio::test]
    async fn r15_p1_2_3_4_create_session_mq_and_canonical_forbidden_reasons() {
        #[derive(Clone, Copy)]
        enum Case {
            CreateRoostForbidden,
            CreateMetaForbidden,
            CreateMetaCasExhaust,
            MqBurnedForbiddenAfterSup,
            MqBurnedCasExhaustAfterSup,
            MqUnburnedCasExhaust,
            SendTurnAtRestForbidden,
            ControlTurnSteerProtectionBlocked,
            EditSessionQuotaUnavailable,
        }

        let run_case = |label: &'static str, case: Case| async move {
            let ws = WorkspaceId(format!("ws-r15-{label}"));
            let sid = SessionId("51515151-5151-4515-8515-515151515101".to_string());
            let doc_id = session_doc_id(&sid);
            let is_roost_case = matches!(
                case,
                Case::CreateRoostForbidden
                    | Case::CreateMetaForbidden
                    | Case::CreateMetaCasExhaust
                    | Case::MqBurnedForbiddenAfterSup
                    | Case::MqBurnedCasExhaustAfterSup
                    | Case::EditSessionQuotaUnavailable
            );
            let mut meta_entries = vec![
                FlockEntry {
                    key: flock_key(&["e", "machine-m-r15"]),
                    value: wire_value_from_json(&json!(true)).expect("wv"),
                },
                FlockEntry {
                    key: flock_key(&["m", "machine-m-r15", "protocolCapabilities"]),
                    value: wire_value_from_json(&json!({ "sessionHistory": 5 })).expect("wv"),
                },
                FlockEntry {
                    key: flock_key(&["m", "machine-m-r15", "agents"]),
                    value: wire_value_from_json(&json!([{
                        "id": "cfg-1",
                        "cliType": "builtin",
                        "agentType": "claude-code",
                        "name": "Claude",
                    }]))
                    .expect("wv"),
                },
            ];
            if !matches!(
                case,
                Case::CreateRoostForbidden | Case::CreateMetaForbidden | Case::CreateMetaCasExhaust
            ) {
                meta_entries.extend([
                    FlockEntry {
                        key: flock_key(&["e", &doc_id]),
                        value: wire_value_from_json(&json!(true)).expect("wv"),
                    },
                    FlockEntry {
                        key: flock_key(&["m", &doc_id, "id"]),
                        value: wire_value_from_json(&json!(sid.0)).expect("wv"),
                    },
                    FlockEntry {
                        key: flock_key(&["m", &doc_id, "machineId"]),
                        value: wire_value_from_json(&json!("m-r15")).expect("wv"),
                    },
                    FlockEntry {
                        key: flock_key(&["m", &doc_id, "agentConfigId"]),
                        value: wire_value_from_json(&json!("cfg-1")).expect("wv"),
                    },
                ]);
                if is_roost_case {
                    meta_entries.push(FlockEntry {
                        key: flock_key(&["m", &doc_id, "historyBackend"]),
                        value: wire_value_from_json(&json!("roost")).expect("wv"),
                    });
                }
            }
            let doc_val = json!({
                "meta": { "sessionId": sid.0, "queuePaused": false },
                "history": [{
                    "id": "asst-1",
                    "role": "assistant",
                    "status": "running",
                    "timestamp": "2026-12-19T00:00:00.000Z",
                    "items": []
                }],
                "mq": [{
                    "userTurnId": "q-r15",
                    "operationId": "queue:q-r15",
                    "userId": "user-r15",
                    "task": "hello",
                    "timestamp": "2026-12-19T00:00:00.000Z",
                    "acpSessionConfig": {
                        "prompt": "hello",
                        "cliType": "builtin",
                        "agentType": "claude-code"
                    }
                }],
                "humanInputReceipts": { "q-r15": { "userId": "user-r15" } }
            });
            let burn_record = json!({
                "logical_turn_id": "q-r15",
                "physical_turn_id": "aa".repeat(16),
                "owner_hex": "bb".repeat(32),
                "sealed_hash": "cc".repeat(32),
                "burned_at_ms": 1_760_000_000_000u64,
            });
            let doc_patch_calls = Arc::new(AtomicUsize::new(0));
            let dp_srv = Arc::clone(&doc_patch_calls);
            let (client_io, server_io) = duplex(64 * 1024);

            let srv = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut tx = 1u64;
                let mut len_buf = [0u8; 4];
                while reader.read_exact(&mut len_buf).await.is_ok() {
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        continue;
                    };
                    let req_id = env.req_id;
                    let reply = match env.request {
                        ClientRequest::DocRead { .. } => {
                            let wv: WireValue =
                                serde_json::from_value(doc_val.clone()).expect("wv");
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                    value: wv,
                                },
                            }
                        }
                        ClientRequest::DocApplyPatch { .. } => {
                            let call = dp_srv.fetch_add(1, Ordering::SeqCst);
                            tx += 1;
                            match case {
                                Case::MqBurnedForbiddenAfterSup if call == 0 => {
                                    ServerMessage::Err {
                                        req_id,
                                        error: RepoError::PreconditionFailed {
                                            expected: TxId(tx - 1),
                                            actual: TxId(tx),
                                        },
                                    }
                                }
                                Case::MqBurnedForbiddenAfterSup | Case::SendTurnAtRestForbidden => {
                                    ServerMessage::Err {
                                        req_id,
                                        error: RepoError::AtRest {
                                            kind: AtRestErrorKind::KeyMismatch,
                                            message: "raw_at_rest_key_mismatch_secret".to_string(),
                                        },
                                    }
                                }
                                Case::MqBurnedCasExhaustAfterSup | Case::MqUnburnedCasExhaust => {
                                    ServerMessage::Err {
                                        req_id,
                                        error: RepoError::PreconditionFailed {
                                            expected: TxId(tx - 1),
                                            actual: TxId(tx),
                                        },
                                    }
                                }
                                Case::ControlTurnSteerProtectionBlocked => ServerMessage::Err {
                                    req_id,
                                    error: RepoError::ProtectionBlocked {
                                        kind: ProtectFailureKind::Unauthorized,
                                        message: "revoked:raw_detail".to_string(),
                                    },
                                },
                                _ => ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::Ack {
                                        tx_id: TxId(tx),
                                        room_tx_id: TxId(tx),
                                    },
                                },
                            }
                        }
                        ClientRequest::RoostWriteBatch { .. } => {
                            tx += 1;
                            if matches!(case, Case::CreateRoostForbidden) {
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::ProtectionBlocked {
                                        kind: ProtectFailureKind::Unauthorized,
                                        message: "raw_roost_protect_error".to_string(),
                                    },
                                }
                            } else {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::RoostBatch {
                                        tx_id: TxId(tx),
                                        updates: Vec::new(),
                                        before: "0".to_string(),
                                        through: "1".to_string(),
                                        metadata_attached: false,
                                        derived_indexes_applied: false,
                                        replayed: Vec::new(),
                                        once_results: Vec::new(),
                                    },
                                }
                            }
                        }
                        ClientRequest::RoostRead { query, .. } => match (case, query) {
                            (
                                Case::EditSessionQuotaUnavailable,
                                RoostQuery::Headers { .. } | RoostQuery::Turns { .. },
                            ) => {
                                // First read (edit tail) returns one user turn; quota count fails
                                // via `RepoError::Suspended` (Unavailable) on index/read.
                                let count = dp_srv.fetch_add(1, Ordering::SeqCst);
                                if count == 0 {
                                    let hdr = json!({
                                        "data": {
                                            "headers": [{
                                                "turn_id": "aa".repeat(16),
                                                "owner": "bb".repeat(32),
                                                "next_seq": 1,
                                                "sealed": true,
                                                "sealed_hash": "cc".repeat(32),
                                                "parents": []
                                            }]
                                        }
                                    });
                                    let wv: WireValue = serde_json::from_value(hdr).expect("wv");
                                    ServerMessage::Ok {
                                        req_id,
                                        data: RpcResult::DocSnapshot {
                                            tx_id: TxId(tx),
                                            room_tx_id: TxId(tx),
                                            value: wv,
                                        },
                                    }
                                } else if count == 1 {
                                    let entry = json!({
                                        "lodyHistory": { "version": "1" },
                                        "content": {
                                            "id": "u-edit-1",
                                            "role": "user",
                                            "timestamp": "2026-12-19T00:00:00.000Z",
                                            "items": [{ "type": "text", "text": "old" }],
                                            "inputConfig": { "prompt": "old" }
                                        }
                                    });
                                    let payload = json!({
                                        "data": {
                                            "turns": [{
                                                "turn_id": "aa".repeat(16),
                                                "owner": "bb".repeat(32),
                                                "next_seq": 1,
                                                "sealed": true,
                                                "sealed_hash": "cc".repeat(32),
                                                "parents": [],
                                                "records": [{ "seq": 0, "payload": STANDARD.encode(entry.to_string().as_bytes()) }]
                                            }]
                                        }
                                    });
                                    let wv: WireValue =
                                        serde_json::from_value(payload).expect("wv");
                                    ServerMessage::Ok {
                                        req_id,
                                        data: RpcResult::DocSnapshot {
                                            tx_id: TxId(tx),
                                            room_tx_id: TxId(tx),
                                            value: wv,
                                        },
                                    }
                                } else {
                                    ServerMessage::Err {
                                        req_id,
                                        error: RepoError::Suspended,
                                    }
                                }
                            }
                            (_, RoostQuery::IndexRead { keys }) => {
                                let has_burn = matches!(
                                    case,
                                    Case::MqBurnedForbiddenAfterSup
                                        | Case::MqBurnedCasExhaustAfterSup
                                );
                                let vals: Vec<Value> = keys
                                    .iter()
                                    .map(|k| {
                                        if has_burn && k.table == "lody_mc_supp_v1" {
                                            Value::String(
                                                STANDARD.encode(burn_record.to_string().as_bytes()),
                                            )
                                        } else {
                                            Value::Null
                                        }
                                    })
                                    .collect();
                                let wv: WireValue = serde_json::from_value(
                                    json!({ "data": { "values_b64": vals } }),
                                )
                                .expect("wv");
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(tx),
                                        room_tx_id: TxId(tx),
                                        value: wv,
                                    },
                                }
                            }
                            (_, RoostQuery::Headers { .. }) => {
                                let wv: WireValue =
                                    serde_json::from_value(json!({ "data": { "headers": [] } }))
                                        .expect("wv");
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(tx),
                                        room_tx_id: TxId(tx),
                                        value: wv,
                                    },
                                }
                            }
                            _ => {
                                let wv: WireValue =
                                    serde_json::from_value(json!({ "data": { "rows": [] } }))
                                        .expect("wv");
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(tx),
                                        room_tx_id: TxId(tx),
                                        value: wv,
                                    },
                                }
                            }
                        },
                        ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockEntries {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                entries: meta_entries.clone(),
                            },
                        },
                        ClientRequest::FlockScanPage { .. } => {
                            let page_entries: Vec<FlockStateEntry> = meta_entries
                                .iter()
                                .map(|e| FlockStateEntry {
                                    key: e.key.clone(),
                                    value: e.value.clone(),
                                    deleted: false,
                                })
                                .collect();
                            let examined_rows = page_entries.len();
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::FlockPage {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                    page: loro_repo_client::loro_repo_types::FlockReadPage {
                                        entries: page_entries,
                                        cursor: None,
                                        eof: true,
                                        examined_rows,
                                        examined_bytes: 256,
                                    },
                                },
                            }
                        }
                        ClientRequest::FlockBatch { .. } => {
                            tx += 1;
                            match case {
                                Case::CreateMetaForbidden => ServerMessage::Err {
                                    req_id,
                                    error: RepoError::ProtectionBlocked {
                                        kind: ProtectFailureKind::Unauthorized,
                                        message: "raw_meta_protect_error".to_string(),
                                    },
                                },
                                Case::CreateMetaCasExhaust => ServerMessage::Err {
                                    req_id,
                                    error: RepoError::PreconditionFailed {
                                        expected: TxId(tx - 1),
                                        actual: TxId(tx),
                                    },
                                },
                                _ => ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::Ack {
                                        tx_id: TxId(tx),
                                        room_tx_id: TxId(tx),
                                    },
                                },
                            }
                        }
                        _ => {
                            tx += 1;
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                },
                            }
                        }
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });

            let e2ee = Arc::new(HookedE2ee::new(WorkspaceSecurityMode::Plaintext, None));
            let profile = r15_profile(false);
            let rt = Arc::new(LodyClientRuntime::new(
                RepoClient::new(
                    Box::new(FramedStreamTransport::new(client_io)),
                    ClientOptions::default(),
                ),
                Arc::new(R15Backend(profile.clone())),
                Arc::new(R15Bridge),
                e2ee as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_000_000)),
            ));
            let dir = r15_temp_dir(label);
            rt.start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: Some(ws.clone()),
                read_only_offline: false,
            })
            .await
            .expect("start");
            (ws, sid, rt, srv, dir)
        };

        // P1-2a/b: post-doc Forbidden in createSession (RoostWriteBatch & MetaBatch) -> Unknown { session: Some }
        for (label, case) in [
            ("create-roost-forb", Case::CreateRoostForbidden),
            ("create-meta-forb", Case::CreateMetaForbidden),
        ] {
            let (ws, _, rt, srv, dir) = run_case(label, case).await;
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "createSession",
                    json!({
                        "workspaceId": ws.0,
                        "machineId": "m-r15",
                        "agentConfigId": "cfg-1",
                        "preferRoost": true,
                        "prompt": "hi",
                        "userId": "user-r15",
                    }),
                )
                .await
                .expect("post-doc Forbidden must return CreateSessionResult::Unknown");
            let parsed: CreateSessionResult = serde_json::from_value(raw).expect("decode");
            assert!(
                matches!(parsed, CreateSessionResult::Unknown { session: Some(_) }),
                "{label}: expected Unknown {{ session: Some(_) }}, got {parsed:?}"
            );
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-2c: `:meta` CAS 8-retry exhaustion strictly stays Err(PortErrorKind::Conflict) (`REQ-WRITE-23`).
        {
            let (ws, _, rt, srv, dir) =
                run_case("create-meta-cas", Case::CreateMetaCasExhaust).await;
            let err = rt
                .runtime_call(
                    Some(&ws),
                    "createSession",
                    json!({
                        "workspaceId": ws.0,
                        "machineId": "m-r15",
                        "agentConfigId": "cfg-1",
                        "preferRoost": true,
                        "prompt": "hi",
                        "userId": "user-r15",
                    }),
                )
                .await
                .expect_err(":meta CAS exhaustion must preserve Err(Conflict)");
            assert_eq!(err.kind, PortErrorKind::Conflict);
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-3a: manageMessageQueue post-supersession Forbidden -> Unknown + canonical reason.
        {
            let (ws, sid, rt, srv, dir) =
                run_case("mq-burned-forb", Case::MqBurnedForbiddenAfterSup).await;
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "manageMessageQueue",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid.0,
                        "action": "save",
                        "itemId": "q-r15",
                        "userId": "user-r15",
                        "text": "updated"
                    }),
                )
                .await
                .expect("post-supersession Forbidden must return structured Unknown");
            let parsed: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
            assert_eq!(parsed.state, ManageMessageQueueResultState::Unknown);
            assert_eq!(parsed.reason.as_deref(), Some("forbidden"));
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-3b: manageMessageQueue post-supersession CAS exhaustion -> Unknown("session_doc_cas_conflict").
        {
            let (ws, sid, rt, srv, dir) =
                run_case("mq-burned-cas", Case::MqBurnedCasExhaustAfterSup).await;
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "manageMessageQueue",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid.0,
                        "action": "save",
                        "itemId": "q-r15",
                        "userId": "user-r15",
                        "text": "updated"
                    }),
                )
                .await
                .expect("post-supersession CAS exhaustion must return Unknown");
            let parsed: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
            assert_eq!(parsed.state, ManageMessageQueueResultState::Unknown);
            assert_eq!(parsed.reason.as_deref(), Some("session_doc_cas_conflict"));
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-3c: manageMessageQueue pre-supersession CAS exhaustion strictly stays Err(Conflict).
        {
            let (ws, sid, rt, srv, dir) =
                run_case("mq-unburned-cas", Case::MqUnburnedCasExhaust).await;
            let err = rt
                .runtime_call(
                    Some(&ws),
                    "manageMessageQueue",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid.0,
                        "action": "save",
                        "itemId": "q-r15",
                        "userId": "user-r15",
                        "text": "updated"
                    }),
                )
                .await
                .expect_err("pre-supersession CAS exhaustion must preserve Err(Conflict)");
            assert_eq!(err.kind, PortErrorKind::Conflict);
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-4a: sendTurn raw AtRest(KeyMismatch) -> canonical "forbidden" (never raw string).
        {
            let (ws, sid, rt, srv, dir) =
                run_case("send-at-rest", Case::SendTurnAtRestForbidden).await;
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid.0,
                        "prompt": "hello",
                        "userId": "user-r15",
                    }),
                )
                .await
                .expect("sendTurn structured NotSent");
            let parsed: SendTurnResult = serde_json::from_value(raw).expect("decode");
            assert!(
                matches!(parsed, SendTurnResult::NotSent { ref reason, .. } if reason == "forbidden"),
                "expected canonical forbidden, got {parsed:?}"
            );
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-4b: controlTurn(steer) raw ProtectionBlocked -> canonical "e2ee_device_revoked".
        {
            let (ws, sid, rt, srv, dir) =
                run_case("steer-protect", Case::ControlTurnSteerProtectionBlocked).await;
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "controlTurn",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid.0,
                        "action": "steer",
                        "machineId": "m-r15",
                        "turnId": "asst-1",
                        "messageId": "q-r15",
                    }),
                )
                .await
                .expect("controlTurn structured NotApplied");
            let parsed: ControlTurnResult = serde_json::from_value(raw).expect("decode");
            assert_eq!(
                parsed,
                ControlTurnResult::NotApplied {
                    reason: Some("e2ee_device_revoked".to_string())
                }
            );
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }

        // P1-4c: editSession(Send) quota Unavailable -> canonical "session_not_ready".
        {
            let (ws, sid, rt, srv, dir) =
                run_case("edit-quota", Case::EditSessionQuotaUnavailable).await;
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "editSession",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid.0,
                        "action": "send",
                        "expectedUserTurnId": "u-edit-1",
                        "userId": "user-r15",
                        "text": "edited",
                        "billingEntitlement": {
                            "effectivePlanTier": "free",
                            "checkoutPending": false
                        }
                    }),
                )
                .await
                .expect("editSession structured NotSent");
            let parsed: EditSessionResult = serde_json::from_value(raw).expect("decode");
            assert_eq!(
                parsed,
                EditSessionResult::NotSent {
                    reason: "session_not_ready".to_string()
                }
            );
            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }
    }
}

#[cfg(test)]
#[path = "roost_r16_tests.rs"]
mod r16_regression_tests;
