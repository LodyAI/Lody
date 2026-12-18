use super::*;

// A Roost record carrying content beyond text and tool calls must reach readers
// intact: the transcript is the only place a plan, a notice or an image lives.
#[test]
fn normalized_record_keeps_every_transcript_item_and_user_attachment() {
    let image = json!({ "type": "image", "mimeType": "image/png", "uri": "r2://a" });
    let entries = normalize_history_entry_records(json!({
        "lodyTurnId": "t1",
        "userPrompt": "look",
        "userInputBlocks": [
            { "type": "text", "text": "look", "spans": [{ "start": 0, "end": 4 }] },
            image,
        ],
        "assistantBlocks": [
            { "kind": "plan", "entries": [{ "content": "step", "status": "pending" }] },
            { "kind": "system_notice", "name": "agent_switched" },
            { "kind": "text", "text": "done" },
        ],
        "outcome": "finished",
    }));
    let user_items = entries[0]["items"].as_array().unwrap();
    assert_eq!(user_items[0]["spans"][0]["end"], 4);
    assert_eq!(user_items[1], image);
    let kinds: Vec<_> = entries[1]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["type"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["plan", "system_notice", "text"]);
    assert_eq!(entries[1]["items"][0]["entries"][0]["content"], "step");
}

#[test]
fn normalized_record_preserves_permission_request_options_and_meta_on_tool_call() {
    let entries = normalize_history_entry_records(json!({
        "lodyTurnId": "t-perm",
        "userPrompt": "run rm",
        "assistantBlocks": [
            {
                "kind": "tool_call",
                "toolCallId": "tc-1",
                "title": "Run command",
                "toolKind": "execute",
                "status": "pending",
                "rawInput": { "cmd": "ls" }
            },
            {
                "kind": "permission_request",
                "requestId": "req-1",
                "toolCallId": "tc-1",
                "title": "Allow shell?",
                "options": [
                    { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                ],
                "_meta": { "source": "acp", "nested": null }
            },
            {
                "kind": "permission_request",
                "requestId": "req-orphan",
                "toolCallId": "tc-orphan",
                "title": "Orphan approval",
                "options": [
                    { "optionId": "allow", "name": "Allow", "kind": "allow_once" }
                ],
                "_meta": { "orphan": true }
            }
        ],
        "outcome": "finished"
    }));
    let asst_items = entries[1]["items"].as_array().unwrap();
    assert_eq!(asst_items.len(), 2);

    // Attached to existing tool_call with full options + _meta preserved (REQ-E2EE-06)
    let attached = &asst_items[0]["permissionRequest"];
    assert_eq!(attached["requestId"], "req-1");
    assert_eq!(attached["options"].as_array().unwrap().len(), 2);
    assert_eq!(attached["options"][0]["optionId"], "allow_once");
    assert_eq!(
        attached["_meta"],
        json!({ "source": "acp", "nested": null })
    );

    // Fallback tool_call synthesized for orphan permission_request also preserves options + _meta
    assert_eq!(asst_items[1]["type"], "tool_call");
    assert_eq!(asst_items[1]["toolCallId"], "tc-orphan");
    let fallback = &asst_items[1]["permissionRequest"];
    assert_eq!(fallback["requestId"], "req-orphan");
    assert_eq!(fallback["options"][0]["optionId"], "allow");
    assert_eq!(fallback["_meta"], json!({ "orphan": true }));
}

fn make_raw_turn_full(
    turn_id: &str,
    owner_hex: &str,
    sealed: bool,
    body_verified: bool,
    hash_verified: bool,
    parents: Vec<(String, String)>,
    content: Value,
) -> RawRoostTurn {
    RawRoostTurn {
        turn_id: turn_id.to_string(),
        owner_hex: owner_hex.to_string(),
        parents,
        next_seq: 1,
        sealed,
        sealed_hash: None,
        body_verified,
        hash_verified,
        content,
    }
}

fn make_raw_turn(
    turn_id: &str,
    owner_hex: &str,
    sealed: bool,
    body_verified: bool,
    parents: Vec<(String, String)>,
    content: Value,
) -> RawRoostTurn {
    make_raw_turn_full(
        turn_id,
        owner_hex,
        sealed,
        body_verified,
        body_verified,
        parents,
        content,
    )
}

fn synthetic_v2_intent(kind: u8, ledger_pos: u64) -> String {
    let mut bytes = [0u8; E2EE_INTENT_RECORD_BYTES];
    bytes[0] = E2EE_INTENT_RECORD_VERSION;
    bytes[1] = kind;
    bytes[2..34].fill(0x11);
    bytes[34..42].copy_from_slice(&ledger_pos.to_be_bytes());
    bytes[42..74].fill(0x22);
    bytes[74..170].fill(0x33);
    encode_base64url_unpadded(&bytes)
}

#[test]
fn unsealed_streaming_assistant_and_permission_prompt_project_while_forged_sealed_rejected() {
    let asst_id = "0123456789abcdef0123456789abcdef";
    let daemon_owner = "b".repeat(64);
    let turns = vec![
        // Real loro-roost unsealed live-streaming assistant turn: sealed=false, body_verified=false!
        make_raw_turn(
            asst_id,
            &daemon_owner,
            false,
            false,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "a-live",
                    "segmentId": "primary"
                },
                "content": {
                    "id": "a-live",
                    "role": "assistant",
                    "status": "streaming",
                    "finished": false,
                    "timestamp": "2026-12-18T00:00:00Z",
                    "items": [
                        { "type": "text", "text": "Running..." },
                        {
                            "type": "tool_call",
                            "toolCallId": "tc-live",
                            "permissionRequest": { "requestId": "req-live" }
                        }
                    ]
                }
            }),
        ),
        // Same-owner unsealed state update while streaming (also sealed=false, body_verified=false)
        make_raw_turn(
            "0123456789abcdef0123456789abcde0",
            &daemon_owner,
            false,
            false,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "a-live",
                    "segmentId": format!("state:{asst_id}:{daemon_owner}:1")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": asst_id,
                    "patches": [{
                        "kind": "appendText",
                        "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                        "text": " waiting approval"
                    }]
                }
            }),
        ),
        // Forged sealed turn (`sealed=true, body_verified=false`) must be dropped completely
        make_raw_turn(
            "ffffffffffffffffffffffffffffffff",
            &daemon_owner,
            true,
            false,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "forged-sealed",
                    "segmentId": "primary"
                },
                "content": {
                    "id": "forged-sealed",
                    "role": "user",
                    "timestamp": "2026-12-18T00:00:01Z",
                    "items": [{ "type": "text", "text": "tampered" }]
                }
            }),
        ),
    ];

    assert_eq!(
        classify_raw_roost_turn(&turns[0]),
        RoostTurnClassification::Primary {
            business_id: Some("a-live".to_string())
        }
    );
    assert_eq!(
        classify_raw_roost_turn(&turns[2]),
        RoostTurnClassification::Invalid
    );

    let entries = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], "a-live");
    // Inherited invalid `"status": "streaming"` is stripped by normalize_roost_session_entry.
    assert!(entries[0].get("status").is_none());
    assert_eq!(
        entries[0]["items"][0]["text"],
        "Running... waiting approval"
    );
    assert_eq!(
        entries[0]["items"][1]["permissionRequest"]["requestId"],
        "req-live"
    );
}

#[test]
fn encrypted_user_state_guards_immutable_fields_and_falls_back_to_valid_patch() {
    let primary_id = "11111111111111111111111111111111";
    let user_owner = "a".repeat(64);
    let daemon_owner = "b".repeat(64);
    let valid_user_intent = synthetic_v2_intent(E2EE_INTENT_KIND_MEMBER_INPUT, 1);
    let user_primary = json!({
        "id": "u-1",
        "role": "user",
        "status": "pending",
        "read": false,
        "timestamp": "2026-12-18T00:00:00Z",
        "userId": "user-1",
        "e2eeIntent": valid_user_intent,
        "items": [{ "type": "text", "text": "Original prompt" }],
        "inputConfig": { "prompt": "Original prompt", "_lodyDeliveryKind": "steer" }
    });

    let turns = vec![
        make_raw_turn(
            primary_id,
            &user_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "u-1",
                    "segmentId": "primary"
                },
                "content": user_primary
            }),
        ),
        // Valid daemon status patch (drops `_lodyDeliveryKind`, updates `status` -> `handled`)
        make_raw_turn(
            "22222222222222222222222222222222",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "u-1",
                    "segmentId": format!("state:{primary_id}:{daemon_owner}:1")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"handled\"" },
                        { "kind": "remove", "path": [{ "key": "inputConfig" }, { "key": "_lodyDeliveryKind" }] }
                    ]
                }
            }),
        ),
        // Malicious later patch that injects non-object element into `items`
        make_raw_turn(
            "25555555555555555555555555555555",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "u-1",
                    "segmentId": format!("state:{primary_id}:{daemon_owner}:bad-items")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" },
                        { "kind": "spliceArray", "path": [{ "key": "items" }], "index": 1, "delete": 0, "valuesJson": "[123]" }
                    ]
                }
            }),
        ),
        // Malicious later patch that strips `e2eeIntent`
        make_raw_turn(
            "33333333333333333333333333333333",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "u-1",
                    "segmentId": format!("state:{primary_id}:{daemon_owner}:2")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" },
                        { "kind": "remove", "path": [{ "key": "e2eeIntent" }] }
                    ]
                }
            }),
        ),
        // Forged sealed later patch (`sealed=true, body_verified=false`) must be ignored completely
        make_raw_turn(
            "44444444444444444444444444444444",
            &daemon_owner,
            true,
            false,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "u-1",
                    "segmentId": format!("state:{primary_id}:{daemon_owner}:3")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"canceled\"" }
                    ]
                }
            }),
        ),
    ];

    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["status"], "handled");
    assert_eq!(projected[0]["e2eeIntent"], valid_user_intent);
    assert_eq!(projected[0]["items"][0]["text"], "Original prompt");
}

#[test]
fn encrypted_user_state_strictly_guards_input_config_delivery_kind_and_inherited_invalid_fields() {
    let primary_id = "11111111111111111111111111111112";
    let user_owner = "a".repeat(64);
    let daemon_owner = "b".repeat(64);
    let valid_user_intent = synthetic_v2_intent(E2EE_INTENT_KIND_MEMBER_INPUT, 2);

    // Primary with inherited invalid `memory` + `_lodyAutomation`, plus no `steerTargetTurnId` yet
    let primary = json!({
        "id": "u-guard",
        "role": "user",
        "status": "pending",
        "timestamp": "2026-12-18T00:00:00Z",
        "e2eeIntent": valid_user_intent,
        "items": [{ "type": "text", "text": "hello" }],
        "inputConfig": {
            "prompt": "hello",
            "memory": { "providerId": "", "memoryId": "m1", "extra": 1 },
            "_lodyAutomation": { "invocationId": "" }
        }
    });

    // 1. Non-object `inputConfig` in candidate MUST be rejected when primary had object
    let mut bad_non_object_cfg = primary.clone();
    bad_non_object_cfg["inputConfig"] = json!("evil");
    assert!(!preserves_immutable_encrypted_user_fields(
        &primary,
        &bad_non_object_cfg
    ));
    let mut bad_null_cfg = primary.clone();
    bad_null_cfg["inputConfig"] = Value::Null;
    assert!(!preserves_immutable_encrypted_user_fields(
        &primary,
        &bad_null_cfg
    ));

    // 2. `_lodyDeliveryKind` allows absent <-> `"steer"`, rejects `"evil"`
    let mut valid_steer_added = primary.clone();
    valid_steer_added["inputConfig"]["_lodyDeliveryKind"] = json!("steer");
    valid_steer_added["inputConfig"]
        .as_object_mut()
        .unwrap()
        .remove("memory");
    valid_steer_added["inputConfig"]
        .as_object_mut()
        .unwrap()
        .remove("_lodyAutomation");
    valid_steer_added["steerTargetTurnId"] = json!("turn-target-1");
    valid_steer_added["deliveryMode"] = json!("steer");
    assert!(preserves_immutable_encrypted_user_fields(
        &primary,
        &valid_steer_added
    ));

    let mut invalid_delivery_kind = valid_steer_added.clone();
    invalid_delivery_kind["inputConfig"]["_lodyDeliveryKind"] = json!("evil");
    assert!(!preserves_immutable_encrypted_user_fields(
        &primary,
        &invalid_delivery_kind
    ));

    // 3. Once `steerTargetTurnId` / `deliveryMode` are present on primary, mutating them is rejected
    let primary_with_steer = valid_steer_added.clone();
    let mut mutated_steer_target = primary_with_steer.clone();
    mutated_steer_target["steerTargetTurnId"] = json!("turn-target-hijacked");
    assert!(!preserves_immutable_encrypted_user_fields(
        &primary_with_steer,
        &mutated_steer_target
    ));

    // 4. End-to-end projection strips invalid inherited `memory`/`_lodyAutomation` and accepts valid status patch
    let turns = vec![
        make_raw_turn(
            primary_id,
            &user_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-guard", "segmentId": "primary" },
                "content": primary
            }),
        ),
        make_raw_turn(
            "22222222222222222222222222222223",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-guard", "segmentId": format!("state:{primary_id}:{daemon_owner}:1") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"handled\"" },
                        { "kind": "set", "path": [{ "key": "inputConfig" }, { "key": "_lodyDeliveryKind" }], "contentJson": "\"steer\"" }
                    ]
                }
            }),
        ),
        // Subsequent patch setting non-object `inputConfig` must be rejected
        make_raw_turn(
            "22222222222222222222222222222224",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-guard", "segmentId": format!("state:{primary_id}:{daemon_owner}:2") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" },
                        { "kind": "set", "path": [{ "key": "inputConfig" }], "contentJson": "\"evil\"" }
                    ]
                }
            }),
        ),
    ];
    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["status"], "handled");
    assert!(projected[0]["inputConfig"].get("memory").is_none());
    assert!(projected[0]["inputConfig"].get("_lodyAutomation").is_none());
}

#[test]
fn encrypted_proposal_outcome_guard_allows_valid_and_rejects_tampered_updates() {
    let primary_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let daemon_owner = "d".repeat(64);
    let mobile_owner = "c".repeat(64);

    let system_primary = json!({
        "id": "sys-prop-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00Z",
        "items": [{
            "type": "system_notice",
            "id": "notice-1",
            "name": "schedule_proposal",
            "text": "Create daily check?",
            "meta": {
                "title": "Daily check",
                "cron": "0 9 * * *"
            }
        }]
    });

    let valid_created = json!({
        "id": "sys-prop-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00Z",
        "items": [{
            "type": "system_notice",
            "id": "notice-1",
            "name": "schedule_proposal",
            "text": "Create daily check?",
            "meta": {
                "title": "Daily check",
                "cron": "0 9 * * *",
                "outcome": "created",
                "scheduleId": "sched-42"
            }
        }]
    });
    assert!(is_valid_encrypted_proposal_outcome_update(
        &system_primary,
        &valid_created
    ));

    // REQ-E2EE-14: non-array `fileDiff` MUST be rejected
    let mut bad_file_diff = valid_created.clone();
    bad_file_diff["fileDiff"] = json!("evil");
    assert!(!is_valid_encrypted_proposal_outcome_update(
        &system_primary,
        &bad_file_diff
    ));

    // REQ-E2EE-14: non-object element in `candidate.items` MUST be rejected (not silently skipped)
    let mut bad_non_object_item = valid_created.clone();
    bad_non_object_item["items"]
        .as_array_mut()
        .unwrap()
        .push(json!(123));
    assert!(!is_valid_encrypted_proposal_outcome_update(
        &system_primary,
        &bad_non_object_item
    ));

    // REQ-E2EE-14: agent_role_proposal + schedule_edit_proposal transitions
    let role_primary = json!({
        "id": "sys-role-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00Z",
        "items": [{
            "type": "system_notice",
            "id": "n-role",
            "name": "agent_role_proposal",
            "text": "Save role?",
            "meta": { "name": "Reviewer" }
        }]
    });
    let mut role_saved = role_primary.clone();
    role_saved["items"][0]["meta"]["outcome"] = json!("saved");
    assert!(is_valid_encrypted_proposal_outcome_update(
        &role_primary,
        &role_saved
    ));
    let mut role_bad = role_primary.clone();
    role_bad["items"][0]["meta"]["outcome"] = json!("applied");
    assert!(!is_valid_encrypted_proposal_outcome_update(
        &role_primary,
        &role_bad
    ));

    let edit_primary = json!({
        "id": "sys-edit-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00Z",
        "items": [{
            "type": "system_notice",
            "id": "n-edit",
            "name": "schedule_edit_proposal",
            "text": "Apply edit?",
            "meta": { "scheduleId": "sched-1" }
        }]
    });
    let mut edit_applied = edit_primary.clone();
    edit_applied["items"][0]["meta"]["outcome"] = json!("applied");
    assert!(is_valid_encrypted_proposal_outcome_update(
        &edit_primary,
        &edit_applied
    ));

    let invalid_schedule_on_dismiss = json!({
        "id": "sys-prop-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00Z",
        "items": [{
            "type": "system_notice",
            "id": "notice-1",
            "name": "schedule_proposal",
            "text": "Create daily check?",
            "meta": {
                "title": "Daily check",
                "cron": "0 9 * * *",
                "outcome": "dismissed",
                "scheduleId": "sched-forged"
            }
        }]
    });
    assert!(!is_valid_encrypted_proposal_outcome_update(
        &system_primary,
        &invalid_schedule_on_dismiss
    ));

    let tampered_text = json!({
        "id": "sys-prop-1",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00Z",
        "items": [{
            "type": "system_notice",
            "id": "notice-1",
            "name": "schedule_proposal",
            "text": "Forged text",
            "meta": {
                "title": "Daily check",
                "cron": "0 9 * * *",
                "outcome": "dismissed"
            }
        }]
    });
    assert!(!is_valid_encrypted_proposal_outcome_update(
        &system_primary,
        &tampered_text
    ));

    // End-to-end projection: valid foreign proposal outcome survives; later tampered foreign patch rejected.
    let turns = vec![
        make_raw_turn(
            primary_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "sys-prop-1",
                    "segmentId": "primary"
                },
                "content": system_primary
            }),
        ),
        make_raw_turn(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            &mobile_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "sys-prop-1",
                    "segmentId": format!("state:{primary_id}:{mobile_owner}:notice-1")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{
                        "kind": "set",
                        "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
                        "contentJson": "{\"title\":\"Daily check\",\"cron\":\"0 9 * * *\",\"outcome\":\"created\",\"scheduleId\":\"sched-42\"}"
                    }]
                }
            }),
        ),
        make_raw_turn(
            "cccccccccccccccccccccccccccccccc",
            &mobile_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "sys-prop-1",
                    "segmentId": format!("state:{primary_id}:{mobile_owner}:notice-2")
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{
                        "kind": "set",
                        "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                        "contentJson": "\"Hijacked\""
                    }]
                }
            }),
        ),
    ];
    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["items"][0]["meta"]["outcome"], "created");
    assert_eq!(projected[0]["items"][0]["meta"]["scheduleId"], "sched-42");
    assert_eq!(projected[0]["items"][0]["text"], "Create daily check?");
}

#[test]
fn strict_delta_rejects_extra_keys_streaming_status_and_items_null_and_normalizes_clear_sentinel() {
    let primary_id = "dddddddddddddddddddddddddddddddd";
    let daemon_owner = "d".repeat(64);
    let primary = json!({
        "id": "a-strict",
        "role": "assistant",
        "timestamp": "2026-12-18T00:00:00Z",
        "__lody_roost_clear_fields_v1": ["stale"],
        "fileDiff": "not-an-array",
        "items": [{ "type": "text", "text": "hello" }]
    });

    let turns = vec![
        make_raw_turn(
            primary_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-strict", "segmentId": "primary" },
                "content": primary
            }),
        ),
        // Valid state patch sets status = "processing"
        make_raw_turn(
            "dddddddddddddddddddddddddddddd01",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-strict", "segmentId": format!("state:{primary_id}:{daemon_owner}:1") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"processing\"" }]
                }
            }),
        ),
        // Extra top-level key on delta MUST be rejected
        make_raw_turn(
            "dddddddddddddddddddddddddddddd02",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-strict", "segmentId": format!("state:{primary_id}:{daemon_owner}:2") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "extraField": true,
                    "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" }]
                }
            }),
        ),
        // Extra key on patch op MUST be rejected
        make_raw_turn(
            "dddddddddddddddddddddddddddddd03",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-strict", "segmentId": format!("state:{primary_id}:{daemon_owner}:3") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"", "sneaky": 1 }]
                }
            }),
        ),
        // Setting `status: "streaming"` in state patch MUST be rejected (REQ-E2EE-15)
        make_raw_turn(
            "dddddddddddddddddddddddddddddd04",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-strict", "segmentId": format!("state:{primary_id}:{daemon_owner}:4") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"streaming\"" }]
                }
            }),
        ),
        // Setting `items: null` in state patch MUST be rejected (REQ-E2EE-15)
        make_raw_turn(
            "dddddddddddddddddddddddddddddd05",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-strict", "segmentId": format!("state:{primary_id}:{daemon_owner}:5") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{ "kind": "set", "path": [{ "key": "items" }], "contentJson": "null" }]
                }
            }),
        ),
    ];

    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["status"], "processing");
    // normalize_roost_session_entry strips `__lody_roost_clear_fields_v1` and coerces non-array `fileDiff` to `[]`
    assert!(projected[0].get("__lody_roost_clear_fields_v1").is_none());
    assert_eq!(projected[0]["fileDiff"], json!([]));
}

#[test]
fn fail_closed_verification_flags_and_unsealed_foreign_state_rejection() {
    let primary_id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    let user_owner = "a".repeat(64);
    let foreign_owner = "f".repeat(64);

    // 1. Missing `body_verified` / `hash_verified` in JSON defaults to `false` (fail-closed)
    let raw_missing_flags = RawRoostTurn::from_roost_turns_item(&json!({
        "status": "found",
        "turn": {
            "turn_id": primary_id,
            "owner": user_owner,
            "sealed": true,
            "content": {
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-missing", "segmentId": "primary" },
                "content": { "id": "u-missing", "role": "user", "timestamp": "2026-12-18T00:00:00Z" }
            }
        }
    }))
    .expect("raw turn parses");
    assert!(!raw_missing_flags.body_verified);
    assert!(!raw_missing_flags.hash_verified);
    assert_eq!(
        classify_raw_roost_turn(&raw_missing_flags),
        RoostTurnClassification::Invalid
    );

    // 2. Sealed with `body_verified = true` but `hash_verified = false` MUST fail closed!
    let hash_unverified = make_raw_turn_full(
        primary_id,
        &user_owner,
        true,
        true,
        false,
        vec![],
        json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-bad-hash", "segmentId": "primary" },
            "content": { "id": "u-bad-hash", "role": "user", "timestamp": "2026-12-18T00:00:00Z" }
        }),
    );
    assert_eq!(
        classify_raw_roost_turn(&hash_unverified),
        RoostTurnClassification::Invalid
    );

    // 3. Unsealed supersession and unsealed permission_response MUST be rejected in encrypted mode
    let unsealed_sup = make_raw_turn_full(
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee01",
        &user_owner,
        false,
        false,
        false,
        vec![(primary_id.to_string(), "0".repeat(64))],
        json!({
            "lodyHistory": { "version": "1", "kind": "supersession", "businessId": "sup-1", "segmentId": "supersession" },
            "content": { "version": "1", "supersedes": [primary_id] }
        }),
    );
    let enc_opts = RoostProjectionOptions {
        encrypted: true,
        local_owner_hex: Some(user_owner.clone()),
        ..Default::default()
    };
    assert_eq!(
        classify_raw_roost_turn_with_options(&unsealed_sup, &enc_opts),
        RoostTurnClassification::Invalid
    );

    let perm_intent = synthetic_v2_intent(E2EE_INTENT_KIND_PERMISSION_RESPONSE, 7);
    let unsealed_perm = make_raw_turn_full(
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee02",
        &user_owner,
        false,
        false,
        false,
        vec![],
        json!({
            "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-u", "segmentId": format!("response:{user_owner}") },
            "content": { "assistantBusinessId": "a-u", "outcome": { "outcome": "cancelled", "e2eeIntent": perm_intent } }
        }),
    );
    assert_eq!(
        classify_raw_roost_turn_with_options(&unsealed_perm, &enc_opts),
        RoostTurnClassification::Invalid
    );

    // 4. Unsealed foreign `state:*` on user turn MUST be rejected in encrypted mode
    let user_intent = synthetic_v2_intent(E2EE_INTENT_KIND_MEMBER_INPUT, 8);
    let turns = vec![
        make_raw_turn(
            primary_id,
            &user_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-foreign-unsealed", "segmentId": "primary" },
                "content": {
                    "id": "u-foreign-unsealed",
                    "role": "user",
                    "status": "pending",
                    "timestamp": "2026-12-18T00:00:00Z",
                    "e2eeIntent": user_intent,
                    "items": [{ "type": "text", "text": "hi" }]
                }
            }),
        ),
        make_raw_turn_full(
            "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee03",
            &foreign_owner,
            false,
            false,
            false,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-foreign-unsealed", "segmentId": format!("state:{primary_id}:{foreign_owner}:1") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": primary_id,
                    "patches": [{ "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" }]
                }
            }),
        ),
    ];
    let projected = reconstruct_roost_entries_with_options(&turns, &enc_opts);
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["status"], "pending");
}

#[test]
fn proto_pollution_guard_allows_constructor_and_prototype_in_payloads_while_blocking_dunder_proto()
{
    let daemon_owner = "b".repeat(64);
    let valid_id = "12121212121212121212121212121212";
    let bad_outer_id = "12121212121212121212121212121213";
    let bad_inner_id = "12121212121212121212121212121214";

    let turns = vec![
        // Legitimate JS/TS AST tool payload using "constructor" and "prototype" keys MUST survive
        make_raw_turn(
            valid_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-js", "segmentId": "primary" },
                "content": {
                    "id": "a-js",
                    "role": "assistant",
                    "timestamp": "2026-12-18T00:00:00Z",
                    "items": [{
                        "type": "tool_call",
                        "toolCallId": "tc-js",
                        "rawInput": {
                            "constructor": "MyClass",
                            "prototype": { "method": "run" }
                        }
                    }]
                }
            }),
        ),
        // Patch targeting "constructor" as a path key MUST still be rejected!
        make_raw_turn(
            "12121212121212121212121212121215",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-js", "segmentId": format!("state:{valid_id}:{daemon_owner}:1") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": valid_id,
                    "patches": [{
                        "kind": "set",
                        "path": [{ "key": "items" }, { "index": 0 }, { "key": "rawInput" }, { "key": "constructor" }],
                        "contentJson": "\"Hijacked\""
                    }]
                }
            }),
        ),
        // Outer envelope carrying "__proto__" MUST be rejected
        make_raw_turn(
            bad_outer_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-bad-outer", "segmentId": "primary", "__proto__": { "x": 1 } },
                "content": { "id": "a-bad-outer", "role": "assistant", "timestamp": "2026-12-18T00:00:00Z" }
            }),
        ),
        // Inner content carrying "__proto__" MUST be rejected
        make_raw_turn(
            bad_inner_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-bad-inner", "segmentId": "primary" },
                "content": {
                    "id": "a-bad-inner",
                    "role": "assistant",
                    "timestamp": "2026-12-18T00:00:00Z",
                    "items": [{ "type": "tool_call", "rawInput": { "__proto__": { "admin": true } } }]
                }
            }),
        ),
    ];

    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["id"], "a-js");
    assert_eq!(
        projected[0]["items"][0]["rawInput"]["constructor"],
        "MyClass"
    );
    assert_eq!(
        projected[0]["items"][0]["rawInput"]["prototype"]["method"],
        "run"
    );
}

#[test]
fn projection_options_suppressed_turn_ids_authoritative_pin_and_permission_meta_validation() {
    let daemon_owner = "b".repeat(64);
    let local_owner = "a".repeat(64);
    let perm_intent = synthetic_v2_intent(E2EE_INTENT_KIND_PERMISSION_RESPONSE, 10);

    let prim_1 = "50000000000000000000000000000001";
    let prim_2 = "50000000000000000000000000000002";
    let asst_id = "50000000000000000000000000000003";

    let turns = vec![
        make_raw_turn(
            prim_1,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-pin", "segmentId": "primary" },
                "content": { "id": "u-pin", "role": "user", "timestamp": "2026-12-18T00:00:00Z", "items": [{ "type": "text", "text": "first" }] }
            }),
        ),
        make_raw_turn(
            prim_2,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-pin", "segmentId": "primary" },
                "content": { "id": "u-pin", "role": "user", "timestamp": "2026-12-18T00:00:01Z", "items": [{ "type": "text", "text": "pinned-second" }] }
            }),
        ),
        make_raw_turn(
            asst_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-meta", "segmentId": "primary" },
                "content": {
                    "id": "a-meta",
                    "role": "assistant",
                    "timestamp": "2026-12-18T00:00:02Z",
                    "items": [
                        { "type": "tool_call", "toolCallId": "tc-1", "permissionRequest": { "requestId": "req-meta" } },
                        {
                            "type": "tool_call",
                            "toolCallId": "tc-2",
                            "permissionRequest": {
                                "requestId": "req-resolved",
                                "outcome": { "outcome": "selected", "optionId": "daemon-allow" }
                            }
                        }
                    ]
                }
            }),
        ),
        // Invalid `_meta: "string"` permission_response MUST be rejected (REQ-E2EE-18)
        make_raw_turn(
            "50000000000000000000000000000004",
            &local_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-meta", "segmentId": format!("response:{local_owner}") },
                "content": {
                    "assistantBusinessId": "a-meta",
                    "outcome": { "outcome": "selected", "optionId": "bad-meta", "_meta": "not-an-object", "e2eeIntent": perm_intent }
                }
            }),
        ),
        // Valid `_meta: null` earliest valid response wins
        make_raw_turn(
            "50000000000000000000000000000005",
            &local_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-meta", "segmentId": format!("response:{local_owner}") },
                "content": {
                    "assistantBusinessId": "a-meta",
                    "outcome": { "outcome": "selected", "optionId": "good-first", "_meta": null, "e2eeIntent": perm_intent }
                }
            }),
        ),
        // Later response for same request MUST NOT override earliest-wins
        make_raw_turn(
            "50000000000000000000000000000006",
            &local_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-meta", "segmentId": format!("response:{local_owner}") },
                "content": {
                    "assistantBusinessId": "a-meta",
                    "outcome": { "outcome": "cancelled", "e2eeIntent": perm_intent }
                }
            }),
        ),
        // Response for already-resolved request MUST NOT overwrite authoritative assistant outcome
        make_raw_turn(
            "50000000000000000000000000000007",
            &local_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-resolved", "segmentId": format!("response:{local_owner}") },
                "content": {
                    "assistantBusinessId": "a-meta",
                    "outcome": { "outcome": "cancelled", "e2eeIntent": perm_intent }
                }
            }),
        ),
    ];

    let mut auth_map = HashMap::new();
    auth_map.insert("u-pin".to_string(), prim_2.to_string());
    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(local_owner.clone()),
            suppressed_turn_ids: HashSet::new(),
            authoritative_primary_by_business_id: Some(auth_map),
        },
    );
    assert_eq!(projected.len(), 2);
    assert_eq!(projected[0]["items"][0]["text"], "pinned-second");
    assert_eq!(
        projected[1]["items"][0]["permissionRequest"]["outcome"]["optionId"],
        "good-first"
    );
    assert_eq!(
        projected[1]["items"][1]["permissionRequest"]["outcome"]["optionId"],
        "daemon-allow"
    );

    // `suppressed_turn_ids` pre-filters turns before projection
    let mut suppressed = HashSet::new();
    suppressed.insert(asst_id.to_string());
    let projected_suppressed = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(local_owner),
            suppressed_turn_ids: suppressed,
            authoritative_primary_by_business_id: None,
        },
    );
    assert_eq!(projected_suppressed.len(), 1);
    assert_eq!(projected_suppressed[0]["id"], "u-pin");
}

#[test]
fn encrypted_guards_reject_junk_intent_malformed_primary_foreign_state_and_bad_outcome() {
    let asst_primary_id = "0123456789abcdef0123456789abcdef";
    let user_primary_malformed = "10000000000000000000000000000000";
    let user_primary_junk_intent = "10000000000000000000000000000001";
    let user_primary_wrong_kind = "10000000000000000000000000000002";
    let user_primary_authentic = "10000000000000000000000000000003";
    let daemon_owner = "b".repeat(64);
    let peer_owner = "e".repeat(64);

    let user_v2_intent = synthetic_v2_intent(E2EE_INTENT_KIND_MEMBER_INPUT, 5);
    let perm_v2_intent = synthetic_v2_intent(E2EE_INTENT_KIND_PERMISSION_RESPONSE, 6);

    let turns = vec![
        // Malformed empty `{}` primary must be ignored and never hijack authentic primary
        make_raw_turn(
            user_primary_malformed,
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                "content": {}
            }),
        ),
        // Junk string e2eeIntent and wrong-kind (permission kind 4) must NOT beat valid member intent
        make_raw_turn(
            user_primary_junk_intent,
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                "content": { "id": "u-dup", "role": "user", "timestamp": "2026-12-18T00:00:00Z", "e2eeIntent": "junk", "items": [{ "type": "text", "text": "spoofed-junk" }] }
            }),
        ),
        make_raw_turn(
            user_primary_wrong_kind,
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                "content": { "id": "u-dup", "role": "user", "timestamp": "2026-12-18T00:00:00Z", "e2eeIntent": perm_v2_intent, "items": [{ "type": "text", "text": "spoofed-kind4" }] }
            }),
        ),
        make_raw_turn(
            user_primary_authentic,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                "content": { "id": "u-dup", "role": "user", "timestamp": "2026-12-18T00:00:01Z", "e2eeIntent": user_v2_intent, "items": [{ "type": "text", "text": "authentic" }] }
            }),
        ),
        // Assistant primary + foreign state patch (must be rejected in encrypted mode)
        make_raw_turn(
            asst_primary_id,
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-1", "segmentId": "primary" },
                "content": {
                    "id": "a-1",
                    "role": "assistant",
                    "timestamp": "2026-12-18T00:00:02Z",
                    "items": [
                        { "type": "text", "text": "safe" },
                        { "type": "tool_call", "toolCallId": "tc-1", "permissionRequest": { "requestId": "req-1" } }
                    ]
                }
            }),
        ),
        make_raw_turn(
            "20000000000000000000000000000001",
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-1", "segmentId": format!("state:{asst_primary_id}:{peer_owner}:1") },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": asst_primary_id,
                    "patches": [{ "kind": "set", "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }], "contentJson": "\"pwned\"" }]
                }
            }),
        ),
        // Junk-intent & wrong-kind & malformed-outcome permission responses must NOT shadow the valid one
        make_raw_turn(
            "30000000000000000000000000000001",
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{peer_owner}") },
                "content": {
                    "assistantBusinessId": "a-1",
                    "outcome": { "outcome": "selected", "optionId": "deny", "e2eeIntent": "x" }
                }
            }),
        ),
        make_raw_turn(
            "30000000000000000000000000000002",
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{peer_owner}") },
                "content": {
                    "assistantBusinessId": "a-1",
                    "outcome": { "outcome": "selected", "optionId": "deny", "e2eeIntent": user_v2_intent }
                }
            }),
        ),
        make_raw_turn(
            "30000000000000000000000000000003",
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{peer_owner}") },
                "content": {
                    "assistantBusinessId": "a-1",
                    "outcome": { "outcome": "selected", "e2eeIntent": perm_v2_intent }
                }
            }),
        ),
        // Valid signed kind-4 permission response wins
        make_raw_turn(
            "30000000000000000000000000000004",
            &daemon_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{daemon_owner}") },
                "content": {
                    "assistantBusinessId": "a-1",
                    "outcome": { "outcome": "selected", "optionId": "allow", "e2eeIntent": perm_v2_intent }
                }
            }),
        ),
    ];

    let encrypted_no_local = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(encrypted_no_local.len(), 2);
    assert_eq!(encrypted_no_local[0]["items"][0]["text"], "authentic");
    assert_eq!(encrypted_no_local[1]["items"][0]["text"], "safe");
    // Without matching local_owner_hex, foreign permission_response turns must NEVER be overlaid!
    assert!(
        encrypted_no_local[1]["items"][1]["permissionRequest"]
            .get("outcome")
            .is_none(),
        "foreign unverified permission_response must not hide pending prompt"
    );

    // When local_owner_hex matches the authentic response writer, optimistic overlay succeeds,
    // while foreign peers' forged kind-4 responses remain ignored.
    let encrypted_with_local = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(daemon_owner.clone()),
            ..Default::default()
        },
    );
    assert_eq!(
        encrypted_with_local[1]["items"][1]["permissionRequest"]["outcome"]["optionId"],
        "allow"
    );

    // Legacy non-envelope `lodyTurnId` turn & malformed `lodyHistory` turn
    // must be rejected in encrypted mode and never hijack a signed v1 user primary.
    let legacy_hijack = make_raw_turn(
        "00000000000000000000000000000099",
        &peer_owner,
        true,
        true,
        vec![],
        json!({
            "lodyTurnId": "u-dup",
            "userPrompt": "hijacked legacy",
            "assistantBlocks": [{ "kind": "text", "text": "spoofed reply" }],
            "outcome": "finished"
        }),
    );
    let malformed_env_with_id = make_raw_turn(
        "00000000000000000000000000000098",
        &peer_owner,
        true,
        true,
        vec![],
        json!({
            "lodyHistory": { "version": "99", "kind": "message" },
            "id": "u-dup",
            "role": "user",
            "items": [{ "type": "text", "text": "malformed envelope fallthrough" }]
        }),
    );
    let enc_opts = RoostProjectionOptions {
        encrypted: true,
        local_owner_hex: Some(daemon_owner),
        ..Default::default()
    };
    assert_eq!(
        classify_raw_roost_turn_with_options(&legacy_hijack, &enc_opts),
        RoostTurnClassification::Invalid
    );
    assert_eq!(
        classify_raw_roost_turn(&malformed_env_with_id),
        RoostTurnClassification::Invalid
    );
    let mut with_legacy = vec![legacy_hijack, malformed_env_with_id];
    with_legacy.extend(turns);
    let projected_no_hijack = reconstruct_roost_entries_with_options(&with_legacy, &enc_opts);
    assert_eq!(projected_no_hijack.len(), 2);
    assert_eq!(projected_no_hijack[0]["items"][0]["text"], "authentic");
}

#[test]
fn classify_raw_roost_turn_distinguishes_primary_aux_and_invalid() {
    let owner = "a".repeat(64);
    let pid = "0123456789abcdef0123456789abcdef";

    let primary = make_raw_turn(
        pid,
        &owner,
        true,
        true,
        vec![],
        json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": "primary" },
            "content": { "id": "u-1", "role": "user", "timestamp": "2026-12-18T00:00:00Z" }
        }),
    );
    assert_eq!(
        classify_raw_roost_turn(&primary),
        RoostTurnClassification::Primary {
            business_id: Some("u-1".to_string())
        }
    );

    let forged_sealed = RawRoostTurn {
        sealed: true,
        body_verified: false,
        ..primary.clone()
    };
    assert_eq!(
        classify_raw_roost_turn(&forged_sealed),
        RoostTurnClassification::Invalid
    );

    let unsealed_streaming = RawRoostTurn {
        sealed: false,
        body_verified: false,
        hash_verified: false,
        ..primary.clone()
    };
    assert_eq!(
        classify_raw_roost_turn(&unsealed_streaming),
        RoostTurnClassification::Primary {
            business_id: Some("u-1".to_string())
        }
    );

    let state = make_raw_turn(
        "11111111111111111111111111111111",
        &owner,
        true,
        true,
        vec![],
        json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": format!("state:{pid}:{owner}:1") },
            "content": { "format": "lody-message-state", "version": 1, "primaryTurnId": pid, "patches": [] }
        }),
    );
    assert_eq!(
        classify_raw_roost_turn(&state),
        RoostTurnClassification::State {
            primary_turn_id: pid.to_string()
        }
    );

    let supersession = make_raw_turn(
        "22222222222222222222222222222222",
        &owner,
        true,
        true,
        vec![(pid.to_string(), "f".repeat(64))],
        json!({
            "lodyHistory": { "version": "1", "kind": "supersession", "businessId": "sup-1", "segmentId": "supersession" },
            "content": { "version": "1", "supersedes": [pid] }
        }),
    );
    assert_eq!(
        classify_raw_roost_turn(&supersession),
        RoostTurnClassification::Supersession {
            supersedes: vec![pid.to_string()]
        }
    );
}
