use std::collections::{BTreeMap, HashMap, HashSet};

use lody_mobile_projection::roost_history::{RawRoostTurn, RoostProjectionOptions};
use lody_mobile_projection::{
    CloseSessionParams, DetailValue, EnsureSessionParams, ItemDetailParams, LoadOlderSessionParams,
    MachinePresence, MachinePresenceState, OpenSessionParams, ReleaseReserveParams,
    RestoreSessionSubscriptionsParams, RoostHistorySyncState, SessionBackgroundWork,
    SessionBackgroundWorkState, SessionCacheEventPayload, SessionEventPayload, SessionLiveDetail,
    SessionLiveReason, SessionLiveSource, SessionLiveState, SessionLiveStatusParams,
    SessionProjectionInput, SessionProjectionTracker, SessionSubscriptionsEventPayload,
    build_item_detail, build_item_detail_with_options, inspect_session_live_status,
    next_older_window_start, present_message_text, project_session_snapshot,
    resolve_session_presence_detail, session_cache_event_envelope, session_event_envelope,
    session_subscriptions_envelope, split_message_quotes,
};
use serde_json::json;

#[test]
fn projects_user_attachments_quotes_assistant_streaming_tools_permissions_and_errors() {
    let mut tracker = SessionProjectionTracker::new();
    let doc = json!({
        "session": {
            "awaitingUserSince": 1_765_800_000_000i64,
            "liveStatus": { "type": "running", "activity": "streaming" }
        },
        "acpRuntimeConfig": {
            "modelId": "claude-sonnet-4",
            "modeId": "agent"
        },
        "history": [
            {
                "id": "u1",
                "role": "user",
                "status": "complete",
                "finished": true,
                "userId": "usr-1",
                "timestamp": "2026-12-15T10:00:00Z",
                "inputConfig": {
                    "modelId": "claude-sonnet-4",
                    "inputBlocks": [
                        {
                            "type": "text",
                            "text": "<lody-quote id=\"q1\" comment=\"Fix bug\">fn foo() {}</lody-quote>\nPlease inspect <lody-file-ref path=\"src/lib.rs\" />"
                        },
                        {
                            "type": "image",
                            "imageId": "img-1",
                            "mimeType": "image/png",
                            "width": 320,
                            "height": 200
                        }
                    ]
                }
            },
            {
                "id": "a1",
                "role": "assistant",
                "userTurnId": "u1",
                "status": "streaming",
                "finished": false,
                "items": [
                    {
                        "itemId": "th1",
                        "type": "thought",
                        "text": "Reading workspace files..."
                    },
                    {
                        "itemId": "txt1",
                        "type": "text",
                        "text": "Echo: checking src/lib.rs now."
                    },
                    {
                        "itemId": "tc1",
                        "type": "tool_call",
                        "toolCallId": "tc1",
                        "kind": "execute",
                        "title": "cargo test",
                        "status": "in_progress",
                        "rawInput": { "command": "cargo test" },
                        "content": [
                            { "type": "text", "text": "running 4 tests" }
                        ],
                        "permissionRequest": {
                            "requestId": "req-1",
                            "kind": "permission",
                            "title": "Allow cargo test?",
                            "options": [
                                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                                { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
                            ],
                            "outcome": null
                        }
                    },
                    {
                        "itemId": "err1",
                        "type": "system_notice",
                        "name": "chat_failed",
                        "meta": {
                            "code": "agent_error",
                            "message": "transient rate limit"
                        }
                    }
                ]
            }
        ],
        "mq": [
            {
                "$cid": "mq-1",
                "userTurnId": "u-queued",
                "task": "Follow up check",
                "timestamp": "2026-12-15T10:01:00Z"
            }
        ]
    });

    let steer = HashMap::new();
    let rpc_turns = HashSet::new();
    let out = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: Some(&doc),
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
            history_sync: Some(RoostHistorySyncState {
                source: "streams".to_string(),
                phase: "ready".to_string(),
                http_status: None,
                write_blocked: None,
            }),
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &steer,
            rpc_delivered_turns: &rpc_turns,
            context_window: Some((12_000, 200_000)),
            model_id: None,
            model_label: Some("Claude Sonnet 4".to_string()),
        },
    );

    assert!(out.synced);
    assert!(out.is_working);
    assert_eq!(out.envelope.v, 1);
    assert_eq!(out.envelope.status, "live");
    assert_eq!(out.envelope.revision, 1);
    assert_eq!(out.envelope.send_ready, Some(true));
    assert_eq!(out.envelope.control_ready, Some(true));
    assert_eq!(out.envelope.billable_turn_count, Some(2));
    assert_eq!(out.envelope.awaiting_user_since, Some(1_765_800_000_000));
    // Queue/background work and a durable "running" row do not imply a live prompt.
    assert!(out.envelope.live_status.is_none());
    assert_eq!(out.envelope.entries.len(), 3);

    // User entry preserves quoted span, reference, and image item
    let u1 = &out.envelope.entries[0];
    assert_eq!(u1["id"], json!("u1"));
    assert_eq!(u1["role"], json!("user"));
    let u1_items = u1["items"].as_array().expect("u1 items array");
    assert_eq!(u1_items[0]["type"], json!("text"));
    assert!(u1_items[0]["text"].as_str().unwrap().contains("src/lib.rs"));
    assert_eq!(u1_items[1]["type"], json!("image"));
    assert_eq!(u1_items[1]["image"]["id"], json!("img-1"));

    // Assistant entry preserves thought, Echo text, tool_call with pending permissionRequest, system_notice
    let a1 = &out.envelope.entries[1];
    assert_eq!(a1["id"], json!("a1"));
    assert_eq!(a1["userTurnId"], json!("u1"));
    assert_eq!(a1["finished"], json!(false));
    let a1_items = a1["items"].as_array().expect("a1 items array");
    assert_eq!(a1_items[0]["type"], json!("thought"));
    assert_eq!(a1_items[1]["type"], json!("text"));
    assert_eq!(a1_items[1]["text"], json!("Echo: checking src/lib.rs now."));
    let tc = &a1_items[2];
    assert_eq!(tc["type"], json!("tool_call"));
    assert_eq!(tc["itemId"], json!("tc1"));
    assert_eq!(tc["hasDetail"], json!(true));
    assert_eq!(tc["permission"]["requestId"], json!("req-1"));
    assert_eq!(tc["permission"]["pending"], json!(true));
    assert_eq!(
        tc["permission"]["options"][0]["optionId"],
        json!("allow_once")
    );
    assert_eq!(a1_items[3]["type"], json!("system_notice"));
    assert_eq!(a1_items[3]["name"], json!("chat_failed"));

    // Queued entry synthesized cleanly
    let q = &out.envelope.entries[2];
    assert_eq!(q["id"], json!("u-queued"));
    assert_eq!(q["status"], json!("queued"));

    // Item detail matches `ItemDetail` Swift contract (with `DetailValue` wrapper)
    let detail = build_item_detail(
        Some(&doc),
        &[],
        &tracker,
        &ItemDetailParams {
            session_id: "sess-1".to_string(),
            entry_id: "a1".to_string(),
            item_id: "tc1".to_string(),
            cursor: None,
        },
    )
    .expect("item detail found");
    assert_eq!(detail.item_id, "tc1");
    assert_eq!(
        detail.raw_input,
        Some(DetailValue {
            value: json!({ "command": "cargo test" })
        })
    );
    assert_eq!(
        detail.blocks,
        vec![json!({ "type": "text", "text": "running 4 tests" })]
    );
    assert!(!detail.truncated);
    assert_eq!(detail.options.as_ref().map(Vec::len), Some(2));
}

fn roost_turn_with_owner(
    turn_id: &str,
    owner_hex: &str,
    next_seq: u64,
    sealed: bool,
    content: serde_json::Value,
) -> RawRoostTurn {
    RawRoostTurn {
        turn_id: turn_id.to_string(),
        owner_hex: owner_hex.to_string(),
        parents: Vec::new(),
        next_seq,
        sealed,
        sealed_hash: None,
        body_verified: true,
        hash_verified: true,
        content,
    }
}

#[test]
fn reconstructs_roost_history_turn_records_patches_and_permission_responses() {
    let mut tracker = SessionProjectionTracker::new();
    let assistant_primary_id = "0123456789abcdef0123456789abcdef";
    let user_owner = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let agent_owner = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    let turns = vec![
        // 1) Daemon HistoryTurnRecord written directly into `{ws}:sh:{sid}`
        roost_turn_with_owner(
            "1111111111111111",
            agent_owner,
            1,
            false,
            json!({
                "id": "turn-0",
                "lodyTurnId": "turn-0",
                "userPrompt": "Hello daemon",
                "assistantBlocks": [
                    { "kind": "text", "text": "Echo: Hello daemon" }
                ],
                "outcome": "completed"
            }),
        ),
        // 2) Roost `lodyHistory` v1 assistant primary + `lody-message-state` patch + `permission_response`
        roost_turn_with_owner(
            assistant_primary_id,
            agent_owner,
            2,
            false,
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "asst-2",
                    "segmentId": "primary"
                },
                "content": {
                    "id": "asst-2",
                    "role": "assistant",
                    "userTurnId": "turn-0",
                    "status": "streaming",
                    "finished": false,
                    "items": [
                        { "type": "text", "text": "Running ls" },
                        {
                            "type": "tool_call",
                            "toolCallId": "tool-9",
                            "kind": "execute",
                            "title": "ls -la",
                            "status": "in_progress",
                            "rawInput": { "cmd": "ls -la" },
                            "permissionRequest": {
                                "requestId": "perm-9",
                                "kind": "permission",
                                "title": "Run ls -la?",
                                "options": [
                                    { "optionId": "allow", "name": "Allow", "kind": "allow_once" }
                                ]
                            }
                        }
                    ]
                }
            }),
        ),
        roost_turn_with_owner(
            "2222222222222222",
            agent_owner,
            3,
            false,
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "asst-2",
                    "segmentId": format!("state:{assistant_primary_id}:{agent_owner}:1")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": assistant_primary_id,
                    "patches": [
                        {
                            "kind": "appendText",
                            "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                            "text": " (done)"
                        },
                        {
                            "kind": "set",
                            "path": [{ "key": "finished" }],
                            "contentJson": "true"
                        }
                    ]
                }
            }),
        ),
        roost_turn_with_owner(
            "3333333333333333",
            user_owner,
            4,
            true,
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "permission_response",
                    "businessId": "perm-9",
                    "segmentId": format!("response:{user_owner}")
                },
                "content": {
                    "assistantBusinessId": "asst-2",
                    "outcome": { "outcome": "selected", "optionId": "allow" }
                }
            }),
        ),
    ];

    let steer = HashMap::new();
    let rpc = HashSet::new();
    let out = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: None,
            roost_turns: &turns,
            roost_options: RoostProjectionOptions::default(),
            session_meta: None,
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: Some(true),
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &steer,
            rpc_delivered_turns: &rpc,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );

    assert_eq!(out.envelope.history_has_more, Some(true));
    assert_eq!(out.history_anchor_id.as_deref(), Some("turn-0"));
    assert_eq!(out.envelope.entries.len(), 3);
    assert_eq!(out.envelope.entries[0]["role"], json!("user"));
    assert_eq!(
        out.envelope.entries[0]["items"][0]["text"],
        json!("Hello daemon")
    );

    assert_eq!(out.envelope.entries[1]["role"], json!("assistant"));
    assert_eq!(
        out.envelope.entries[1]["items"][0]["text"],
        json!("Echo: Hello daemon")
    );

    let assistant = &out.envelope.entries[2];
    assert_eq!(assistant["id"], json!("asst-2"));
    assert_eq!(assistant["finished"], json!(true));
    assert_eq!(assistant["items"][0]["text"], json!("Running ls (done)"));
    let tc = &assistant["items"][1];
    assert_eq!(tc["itemId"], json!("tool-9"));
    assert_eq!(tc["permission"]["pending"], json!(false));
    assert_eq!(tc["permission"]["chosenOptionId"], json!("allow"));
}

#[test]
fn paginates_loro_history_six_user_turns_per_page_and_loads_older() {
    let mut history = Vec::new();
    for i in 1..=10 {
        history.push(json!({
            "id": format!("u-{i}"),
            "role": "user",
            "status": "complete",
            "finished": true,
            "items": [{ "type": "text", "text": format!("Prompt {i}") }]
        }));
        history.push(json!({
            "id": format!("a-{i}"),
            "role": "assistant",
            "userTurnId": format!("u-{i}"),
            "status": "complete",
            "finished": true,
            "items": [{ "type": "text", "text": format!("Reply {i}") }]
        }));
    }
    let doc = json!({ "history": history });
    let mut tracker = SessionProjectionTracker::new();
    let steer = HashMap::new();
    let rpc = HashSet::new();

    // First window shows last 6 user turns (u-5..u-10 = 12 entries)
    let first = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: Some(&doc),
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
            steer_receipts: &steer,
            rpc_delivered_turns: &rpc,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    assert_eq!(first.envelope.history_has_more, Some(true));
    assert_eq!(first.history_start, Some(8));
    assert_eq!(first.history_anchor_id.as_deref(), Some("u-5"));
    assert_eq!(first.envelope.entries.len(), 12);
    assert_eq!(first.envelope.entries[0]["id"], json!("u-5"));

    // Stepping older loads remaining turns back to 0
    let older_start = next_older_window_start(
        doc["history"].as_array().unwrap(),
        first.history_start.unwrap() as usize,
    );
    assert_eq!(older_start, 0);

    let older = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: Some(&doc),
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
            history_start: Some(older_start as u64),
            history_anchor_id: None,
            steer_receipts: &steer,
            rpc_delivered_turns: &rpc,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    assert_eq!(older.envelope.history_has_more, Some(false));
    assert_eq!(older.history_start, Some(0));
    assert_eq!(older.envelope.entries.len(), 20);
    assert_eq!(older.envelope.entries[0]["id"], json!("u-1"));
}

#[test]
fn inspects_live_status_and_emits_swift_matching_runtime_envelopes() {
    let now_ms = 1_765_800_000_000i64;
    let presence_raw = json!({
        "kind": "session",
        "sessionId": "s-busy",
        "status": "running",
        "updatedAt": (now_ms - 5_000) as f64
    });
    let detail = resolve_session_presence_detail(
        vec![("session:s-busy", Some(&presence_raw))],
        "s-busy",
        now_ms as u64,
    );
    assert_eq!(detail, Some(SessionLiveDetail::Running));
    for offset in [85_000, -95_000] {
        assert_eq!(
            resolve_session_presence_detail(
                [("session:s-busy", Some(&presence_raw))],
                "s-busy",
                (now_ms + offset) as u64,
            ),
            None
        );
    }

    let online_presence = MachinePresence {
        state: MachinePresenceState::Live,
        online_machine_ids: vec!["m1".to_string()],
        machine_resources: None,
    };

    let busy = inspect_session_live_status(
        "s-busy",
        Some("m1"),
        Some(&online_presence),
        detail,
        None,
        now_ms,
    );
    assert_eq!(busy.state, SessionLiveState::Busy);
    assert_eq!(busy.detail, Some(SessionLiveDetail::Running));
    assert_eq!(busy.source, Some(SessionLiveSource::Presence));

    // Pending activation pointer on idle presence -> initializing via pointer
    let mut meta = BTreeMap::new();
    meta.insert("latestUserMsgId".to_string(), json!("u-fresh"));
    meta.insert("lastMessageAt".to_string(), json!((now_ms - 1_500) as f64));
    let pointer_busy = inspect_session_live_status(
        "s-ptr",
        Some("m1"),
        Some(&online_presence),
        None,
        Some(&meta),
        now_ms,
    );
    assert_eq!(pointer_busy.state, SessionLiveState::Busy);
    assert_eq!(pointer_busy.detail, Some(SessionLiveDetail::Initializing));
    assert_eq!(pointer_busy.source, Some(SessionLiveSource::Pointer));

    // Offline machine -> unknown / machine_offline
    let offline = inspect_session_live_status(
        "s-off",
        Some("m2"),
        Some(&online_presence),
        None,
        None,
        now_ms,
    );
    assert_eq!(offline.state, SessionLiveState::Unknown);
    assert_eq!(offline.reason, Some(SessionLiveReason::MachineOffline));

    // Verify S2 RuntimeEventEnvelopes & Param serialization match Swift Codable keys
    let session_env = session_event_envelope(
        4,
        Some("ws-1".to_string()),
        Some(now_ms as u64),
        &SessionEventPayload {
            session_id: "s-1".to_string(),
            session: "{}".to_string(),
            synced: true,
            history_start: Some(0),
            history_anchor_id: Some("u-1".to_string()),
            background_work: Some(SessionBackgroundWork {
                id: "u-1".to_string(),
                state: SessionBackgroundWorkState::Receiving,
            }),
        },
    )
    .expect("session envelope");
    let session_val = serde_json::to_value(&session_env).unwrap();
    assert_eq!(session_val["v"], json!(1));
    assert_eq!(session_val["gen"], json!(4));
    assert_eq!(session_val["kind"], json!("event"));
    assert_eq!(session_val["method"], json!("session"));
    assert_eq!(session_val["payload"]["sessionId"], json!("s-1"));
    assert_eq!(session_val["payload"]["historyStart"], json!(0));
    assert_eq!(session_val["payload"]["historyAnchorId"], json!("u-1"));
    assert_eq!(
        session_val["payload"]["backgroundWork"],
        json!({ "id": "u-1", "state": "receiving" })
    );

    let cache_env = session_cache_event_envelope(
        4,
        Some("ws-1".to_string()),
        None,
        &SessionCacheEventPayload {
            session_id: "s-2".to_string(),
            session: Some("{}".to_string()),
            synced: Some(false),
            background_work: None,
        },
    )
    .expect("sessionCache envelope");
    assert_eq!(cache_env.method, "sessionCache");
    assert_eq!(cache_env.payload["sessionId"], json!("s-2"));

    let subs_env = session_subscriptions_envelope(
        4,
        Some("ws-1".to_string()),
        None,
        &SessionSubscriptionsEventPayload {
            ids: vec!["s-1".to_string(), "s-2".to_string()],
            reserved: vec!["s-3".to_string()],
        },
    )
    .expect("sessionSubscriptions envelope");
    assert_eq!(subs_env.method, "sessionSubscriptions");
    assert_eq!(subs_env.payload["ids"], json!(["s-1", "s-2"]));
    assert_eq!(subs_env.payload["reserved"], json!(["s-3"]));

    // Deserialize checks for S2 RPC params
    let _: OpenSessionParams =
        serde_json::from_value(json!({ "sessionId": "s1", "historyStart": 2 })).unwrap();
    let _: CloseSessionParams = serde_json::from_value(json!({})).unwrap();
    let _: EnsureSessionParams = serde_json::from_value(json!({ "sessionId": "s1" })).unwrap();
    let _: LoadOlderSessionParams = serde_json::from_value(json!({ "sessionId": "s1" })).unwrap();
    let _: ReleaseReserveParams = serde_json::from_value(json!({ "sessionId": "s1" })).unwrap();
    let _: RestoreSessionSubscriptionsParams = serde_json::from_value(json!({
        "ids": ["s1"],
        "current": "s1",
        "reserved": []
    }))
    .unwrap();
    let _: SessionLiveStatusParams = serde_json::from_value(json!({
        "workspaceId": "ws-1",
        "sessionId": "s1"
    }))
    .unwrap();
}

#[test]
fn overlapping_58b_message_quote_never_panics_and_standalone_permission_projects_without_fabricating_title()
 {
    // C1-2 / C4-12: 58-byte overlapping header/footer quote must not panic in session_items.
    let overlapping = "<message-quote>\nQuoted message (context):\n</message-quote>";
    assert_eq!(overlapping.len(), 58);
    let spans = json!([{
        "start": 0,
        "end": overlapping.len(),
        "kind": "message_quote",
        "label": "Quote",
        "quoteVersion": 1,
    }]);
    let (body, quotes) = split_message_quotes(overlapping, Some(&spans));
    assert!(quotes.is_empty());
    assert_eq!(body, overlapping);
    let (presented, refs, _) = present_message_text(overlapping, Some(&spans));
    assert_eq!(presented, overlapping);
    assert!(refs.is_empty());

    // Standalone `permission_request` item AND sparse `tool_call` (no title/kind) projection:
    // - `session_items.rs` emits `"kind": "other"`, `"title": ""` (matching TS `project.ts:728-729`,
    //   NEVER fabricating English `"Permission"` so Swift localization works!)
    // - Standalone `permission_request` projects display `tool_call` with `permission`, triggers
    //   `entry_has_segment_blocker`, and resolves options/outcome in `build_item_detail_with_options`.
    let doc = json!({
        "history": [
            {
                "id": "asst-perm",
                "role": "assistant",
                "finished": false,
                "items": [
                    {
                        "type": "permission_request",
                        "requestId": "req-standalone",
                        "toolCallId": "tc-standalone",
                        "options": [
                            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
                        ],
                        "rawInput": { "cmd": "ls" }
                    }
                ]
            }
        ]
    });
    let mut tracker = SessionProjectionTracker::default();
    let steer = HashMap::new();
    let rpc = HashSet::new();
    let out = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: Some(&doc),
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
            steer_receipts: &steer,
            rpc_delivered_turns: &rpc,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    assert_eq!(out.envelope.entries.len(), 1);
    let item = &out.envelope.entries[0]["items"][0];
    assert_eq!(item["itemId"], json!("tc-standalone"));
    assert_eq!(item["type"], json!("tool_call"));
    assert_eq!(item["kind"], json!("other"));
    assert_eq!(
        item["title"],
        json!(""),
        "must emit empty title (never hardcoded English 'Permission')"
    );
    assert_eq!(item["permission"]["requestId"], json!("req-standalone"));
    assert_eq!(item["permission"]["pending"], json!(true));
    assert_eq!(
        item["permission"]["options"].as_array().map(Vec::len),
        Some(1)
    );

    let detail = build_item_detail_with_options(
        Some(&doc),
        &[],
        &RoostProjectionOptions::default(),
        &tracker,
        &ItemDetailParams {
            session_id: "s1".to_string(),
            entry_id: "asst-perm".to_string(),
            item_id: "tc-standalone".to_string(),
            cursor: None,
        },
    )
    .expect("standalone permission_request detail");
    assert_eq!(detail.options.as_ref().map(Vec::len), Some(1));
    assert!(detail.outcome.is_none());
}

#[test]
fn projects_the_same_receipts_and_queue_revisions_as_the_webviews() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../packages/shared/src/session-input-vectors.json"
    ))
    .unwrap();
    let base = &vectors["receipt"];
    let op = base["operationId"].as_str().unwrap();
    let revision = base["revisionId"].as_str().unwrap();
    for roost in [false, true] {
        let mut tracker = SessionProjectionTracker::new();
        for event in vectors["events"].as_array().unwrap() {
            let name = &event["name"];
            let mut receipt = base.clone();
            for k in ["state", "destinationId", "outcome", "delivery"] {
                if let Some(v) = event.get(k) {
                    receipt[k] = v.clone();
                }
            }
            if receipt.get("delivery").is_some() {
                receipt["delivery"]["historyFingerprint"] = vectors["historyFingerprint"].clone();
            }
            let mut user = vectors["history"].clone();
            if event["changedRevision"] == true {
                user["queueRevisionId"] = vectors["queued"]["revisionId"].clone();
            }
            let reply = json!({"id":"assistant-active","role":"assistant","userTurnId":"turn","status":"handled","items":[],"finished":true});
            let mut doc = json!({"inputQueue":[vectors["queued"]],"inputQueueClaims":{revision: if event["missingClaim"]==true{"other"}else{op}},
              "inputQueueHeads":{"turn":if event["missingHead"]==true{"next"}else{op}}});
            if event["missingReceipt"] != true {
                doc["inputQueueReceipts"] = json!({op:receipt});
            }
            let mut roost_turns = Vec::new();
            if roost {
                for (i, entry) in [&user, &reply].into_iter().enumerate() {
                    roost_turns.push(roost_turn_with_owner(
                      &format!("{:032x}",i+1),&"a".repeat(64),i as u64+1,true,
                      json!({"lodyHistory":{"version":"1","kind":"message","businessId":entry["id"],"segmentId":"primary"},"content":entry})
                    ));
                }
            } else {
                doc["history"] = json!([user, reply]);
            }
            let steer = HashMap::new();
            let rpc_turns = HashSet::new();
            let out = project_session_snapshot(
                &mut tracker,
                SessionProjectionInput {
                    doc: Some(&doc),
                    roost_turns: &roost_turns,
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
                    history_sync: Some(RoostHistorySyncState {
                        source: "streams".to_string(),
                        phase: "ready".to_string(),
                        http_status: None,
                        write_blocked: None,
                    }),
                    history_start: None,
                    history_anchor_id: None,
                    steer_receipts: &steer,
                    rpc_delivered_turns: &rpc_turns,
                    context_window: Some((12_000, 200_000)),
                    model_id: None,
                    model_label: Some("Claude Sonnet 4".to_string()),
                },
            );

            let row = out
                .envelope
                .entries
                .iter()
                .find(|row| row["id"] == "turn" && row["role"] == "user")
                .unwrap();
            let want = &event["want"];
            assert_eq!(
                row["inputRevision"], user["queueRevisionId"],
                "{name} roost={roost}"
            );
            assert_eq!(
                row["inputResult"], want["inputResult"],
                "{name} roost={roost}"
            );
            assert_eq!(row["delivery"], want["delivery"], "{name} roost={roost}");
            assert_eq!(
                row["delivered"] == true,
                want["delivered"],
                "{name} roost={roost}"
            );
            assert_eq!(
                row["status"],
                want["status"].as_str().unwrap_or("pending_apply"),
                "{name} roost={roost}"
            );
            assert_eq!(
                row["inputTarget"].as_str(),
                want["inputResult"].as_str().map(|_| "assistant-active"),
                "{name} roost={roost}"
            );
            let queue = out.envelope.queued_messages.unwrap();
            assert_eq!(queue.len(), 1);
            assert_eq!(queue[0]["cid"], vectors["queued"]["revisionId"]);
            assert_eq!(queue[0]["editText"], "new");
        }
    }
}
