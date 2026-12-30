use super::*;
use crate::next::{
    DesktopNextAction::Rewrite,
    test_support::{Window, seed_session, server},
};
use lody_ports::DataPlaneSyncPort as _;
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desktop_rewrite_confirms_one_durable_replacement_across_windows() {
    let home = tempfile::tempdir().expect("isolated home");
    let state = server(home.path()).await;
    let sid = "edit-original";
    let ws = seed_session(&state, sid);
    let hub = state.owned_engine_hub.as_ref().expect("real engine");
    let original = json!({
        "id":"original", "role":"user", "userId":"local:owner", "status":"handled",
        "items":[{"type":"text","text":"old"}],
        "inputConfig":{"prompt":"old","modelId":"chosen",
            "inputBlocks":[{"type":"text","text":"old"}]}
    });
    hub.roost_upsert_raw_entry(&ws, sid, &original)
        .expect("original message");
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id":"reply", "role":"assistant", "userTurnId":"original", "finished":true,
            "items":[{"type":"text","text":"old reply"}]
        }),
    )
    .expect("old reply");
    let left = Window::attach(&state, "edit-left").await;
    let right = Window::attach(&state, "edit-right").await;
    let open = json!({"op":"prepareEdit","sessionId":sid,"expectedUserTurnId":"original"});
    let draft = left.request(Rewrite, open.clone()).await;
    assert_eq!(draft["value"]["prompt"], "old", "{draft}");
    assert!(draft["value"].get("inputConfig").is_none());
    let competing = right.request(Rewrite, open).await;
    let replacement = &draft["value"]["replacementUserTurnId"];
    assert_ne!(replacement, &competing["value"]["replacementUserTurnId"]);
    let submit = json!({
        "op":"editAndResend","sessionId":sid,"expectedUserTurnId":"original",
        "replacementUserTurnId":replacement,"prompt":"edited"
    });
    let check = json!({
        "op":"checkEdit","sessionId":sid,"expectedUserTurnId":"original",
        "replacementUserTurnId":replacement,"expectedPrompt":"edited"
    });
    let absent = right.request(Rewrite, check.clone()).await;
    assert_eq!(absent["value"]["present"], false, "{absent}");
    let result = left.request(Rewrite, submit.clone()).await;
    assert_eq!(result["value"]["accepted"], true, "{result}");
    assert_eq!(result["value"]["deduplicated"], false);
    let proof = right.request(Rewrite, check.clone()).await;
    assert_eq!(proof["value"]["matchesPrompt"], true, "{proof}");
    let replay = right.request(Rewrite, submit.clone()).await;
    assert_eq!(replay["value"]["deduplicated"], true, "{replay}");
    let mut conflict = submit.clone();
    conflict["prompt"] = json!("different");
    assert_eq!(right.request(Rewrite, conflict).await["error"], "stale");
    let mut stale = submit;
    stale["replacementUserTurnId"] = competing["value"]["replacementUserTurnId"].clone();
    assert_eq!(right.request(Rewrite, stale).await["error"], "stale");
    let history = hub
        .roost_read_raw_entries(&ws, sid)
        .expect("durable history");
    assert!(
        !history
            .iter()
            .any(|row| row["id"] == "original" || row["id"] == "reply")
    );
    let users: Vec<_> = history.iter().filter(|row| row["role"] == "user").collect();
    assert_eq!(users.len(), 1);
    assert_eq!(&users[0]["id"], replacement);
    assert_eq!(users[0]["inputConfig"]["modelId"], "chosen");
    assert_eq!(users[0]["inputConfig"]["inputBlocks"][0]["text"], "edited");

    drop((left, right));
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    let state = server(home.path()).await;
    let reopened = Window::attach(&state, "edit-reopened").await;
    let proof = reopened.request(Rewrite, check).await;
    assert_eq!(proof["value"]["matchesPrompt"], true, "{proof}");
    drop(reopened);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[test]
fn request_parsing_enforces_closed_ops_rejects_forged_fields_and_bounds() {
    let edit: RewriteRequest = parse(json!({
        "op": "editAndResend",
        "sessionId": "sess-1",
        "expectedUserTurnId": "u-1",
        "replacementUserTurnId": "u-2",
        "prompt": "  updated prompt  "
    }))
    .expect("valid editAndResend");
    assert!(validate_request(&edit).is_ok());

    let check: RewriteRequest = parse(json!({
        "op": "prepareEdit",
        "sessionId": "sess-1",
        "expectedUserTurnId": "u-1"
    }))
    .expect("valid prepareEdit");
    assert!(validate_request(&check).is_ok());

    let check_with_prompt: RewriteRequest = parse(json!({
        "op": "checkEdit",
        "sessionId": "sess-1",
        "expectedUserTurnId": "u-1",
        "replacementUserTurnId": "u-2",
        "expectedPrompt": "updated prompt"
    }))
    .expect("valid checkEdit with prompt");
    assert!(validate_request(&check_with_prompt).is_ok());

    // `undoStatus` is intentionally removed (no durable undo primitive exists).
    assert_eq!(
        parse::<RewriteRequest>(json!({
            "op": "undoStatus",
            "sessionId": "sess-1",
            "operationId": "op-1"
        }))
        .unwrap_err(),
        Error::InvalidRequest
    );

    // Renderer must never supply identity, timestamp, or arbitrary inputConfig.
    for forged in [
        json!({
            "op": "editAndResend",
            "sessionId": "sess-1",
            "expectedUserTurnId": "u-1",
            "replacementUserTurnId": "u-2",
            "prompt": "hi",
            "requestedByUserId": "local:other"
        }),
        json!({
            "op": "editAndResend",
            "sessionId": "sess-1",
            "expectedUserTurnId": "u-1",
            "replacementUserTurnId": "u-2",
            "prompt": "hi",
            "inputConfig": { "cliType": "evil" }
        }),
        json!({
            "op": "editAndResend",
            "sessionId": "sess-1",
            "expectedUserTurnId": "u-1",
            "replacementUserTurnId": "u-2",
            "prompt": "hi",
            "timestamp": "1970-01-01T00:00:00Z"
        }),
    ] {
        assert_eq!(
            parse::<RewriteRequest>(forged).unwrap_err(),
            Error::InvalidRequest
        );
    }

    // Same replacement id, blank/NUL/oversized prompt, or control chars in IDs are rejected.
    let same_id: RewriteRequest = parse(json!({
        "op": "editAndResend",
        "sessionId": "sess-1",
        "expectedUserTurnId": "u-1",
        "replacementUserTurnId": "u-1",
        "prompt": "hi"
    }))
    .expect("parsed");
    assert_eq!(validate_request(&same_id), Err(Error::InvalidRequest));

    for bad_prompt in [
        "".to_owned(),
        "   \n\t ".to_owned(),
        "hi\x00there".to_owned(),
        "x".repeat(MAX_PROMPT_BYTES + 1),
    ] {
        let req: RewriteRequest = parse(json!({
            "op": "editAndResend",
            "sessionId": "sess-1",
            "expectedUserTurnId": "u-1",
            "replacementUserTurnId": "u-2",
            "prompt": bad_prompt
        }))
        .expect("parsed");
        assert_eq!(validate_request(&req), Err(Error::InvalidRequest));
    }

    let padded: RewriteRequest = parse(json!({
        "op": "checkEdit",
        "sessionId": " sess-1 ",
        "expectedUserTurnId": "u-1",
        "expectedPrompt": "edited",
        "replacementUserTurnId": "u-2"
    }))
    .expect("parsed");
    assert_eq!(validate_request(&padded), Err(Error::InvalidRequest));
}

#[test]
fn proof_requires_the_original_identity_and_dispatch_evidence() {
    use lody_ports::{MachineId, UserId, WorkspaceId};
    let owner = Owner {
        ws: WorkspaceId("lw_test".to_owned()),
        machine: MachineId("m1".to_owned()),
        user: UserId("local:alice".to_owned()),
    };
    let sid = SessionId("s1".to_owned());
    let id = replacement_id(&owner, &sid, "u1", Uuid::from_u128(7));
    verify_replacement(&owner, &sid, "u1", &id).unwrap();
    assert_eq!(
        verify_replacement(&owner, &sid, "u2", &id),
        Err(Error::Stale)
    );
    assert_eq!(
        verify_replacement(&owner, &sid, "u1", "ordinary"),
        Err(Error::InvalidRequest)
    );
    let other = Owner {
        user: UserId("local:bob".to_owned()),
        ..owner.clone()
    };
    assert_eq!(
        verify_replacement(&other, &sid, "u1", &id),
        Err(Error::Stale)
    );
    let pending = json!({"role":"user", "userId":"local:alice", "status":"pending"});
    let mut meta = Map::new();
    meta.insert("latestUserMsgId".into(), json!("u1"));
    assert!(!dispatch_confirmed(&meta, &pending, &id));
    meta.insert("latestUserMsgId".into(), json!(id));
    assert!(dispatch_confirmed(&meta, &pending, &id));
    assert_eq!(require_author(&pending, &other), Err(Error::Unauthorized));
    assert_eq!(
        require_author(&json!({"role":"user"}), &owner),
        Err(Error::Unauthorized)
    );
}

#[test]
fn editable_plain_turn_and_dedup_reject_unsafe_blocks_and_payload_collisions() {
    // Plain turn with no inputBlocks -> allowed, no inputBlocks injected.
    let plain_no_blocks = json!({
        "id": "u-1",
        "role": "user",
        "text": "old",
        "items": [{ "type": "text", "text": "old" }],
        "inputConfig": { "prompt": "old", "modelId": "m-1" }
    });
    assert_eq!(
        check_editable_plain_turn(&plain_no_blocks, "u-1"),
        Ok(false)
    );

    // Plain turn with text-only inputBlocks -> allowed, must replace inputBlocks.
    let plain_with_blocks = json!({
        "id": "u-1",
        "role": "user",
        "text": "old",
        "items": [{ "type": "text", "text": "old" }],
        "inputConfig": {
            "prompt": "old",
            "inputBlocks": [{ "type": "text", "text": "old" }]
        }
    });
    assert_eq!(
        check_editable_plain_turn(&plain_with_blocks, "u-1"),
        Ok(true)
    );

    // Steered or pending/unknown turns fail InvalidRequest.
    for non_editable in [
        json!({ "id": "u-1", "role": "assistant", "text": "old" }),
        json!({ "id": "u-1", "role": "user", "status": "pending_apply" }),
        json!({ "id": "u-1", "role": "user", "status": "delivery_unknown" }),
        json!({ "id": "u-1", "role": "user", "inputConfig": { "_lodyDeliveryKind": "steer" } }),
    ] {
        assert_eq!(
            check_editable_plain_turn(&non_editable, "u-1"),
            Err(Error::InvalidRequest)
        );
    }

    // Turns with attachments, images, quotes, spans, or extra keys on blocks fail Unsupported.
    for unsafe_turn in [
        json!({"id":"u-1","role":"user","author":{"kind":"external"}}),
        json!({"id":"u-1","role":"user","inputConfig":{"_lodyAutomation":{"id":"wait"}}}),
        json!({"id":"u-1","role":"user","inputConfig":{"attachments":{"path":"private"}}}),
        json!({
            "id": "u-1",
            "role": "user",
            "items": [{ "type": "image", "localImageId": "img-1" }]
        }),
        json!({
            "id": "u-1",
            "role": "user",
            "items": [{ "type": "text", "text": "hi", "spans": [{ "kind": "mention" }] }]
        }),
        json!({
            "id": "u-1",
            "role": "user",
            "inputConfig": {
                "inputBlocks": [
                    { "type": "text", "text": "hi" },
                    { "type": "image", "localImageId": "img-1" }
                ]
            }
        }),
        json!({
            "id": "u-1",
            "role": "user",
            "inputConfig": {
                "inputBlocks": [{ "type": "text", "text": "hi", "spans": [{ "kind": "quote" }] }]
            }
        }),
        json!({
            "id": "u-1",
            "role": "user",
            "inputConfig": { "quotes": [{ "id": "q-1", "text": "quoted" }] }
        }),
        json!({
            "id": "u-1",
            "role": "user",
            "inputConfig": { "attachments": [{ "fileName": "a.txt" }] }
        }),
    ] {
        assert_eq!(
            check_editable_plain_turn(&unsafe_turn, "u-1"),
            Err(Error::Unsupported)
        );
    }

    // Payload-bound dedup: exact match passes, collision fails.
    let existing = json!({
        "id": "u-2",
        "role": "user",
        "text": "updated prompt",
        "inputConfig": { "prompt": "updated prompt" }
    });
    assert!(existing_replacement_matches_prompt(
        &existing,
        "updated prompt"
    ));
    assert!(!existing_replacement_matches_prompt(
        &existing,
        "different prompt"
    ));
    assert!(!existing_replacement_matches_prompt(
        &json!({ "id": "u-2", "role": "assistant", "text": "updated prompt" }),
        "updated prompt"
    ));
}

#[test]
fn build_edit_params_replaces_plain_input_blocks_and_never_sets_privileged_keys() {
    let without_blocks = build_edit_params(
        &SessionId("sess-1".into()),
        "u-1",
        "u-2",
        "local:owner",
        "2026-12-31T00:00:00Z",
        "hello",
        false,
    );
    assert_eq!(without_blocks["requestedByUserId"], "local:owner");
    assert_eq!(without_blocks["timestamp"], "2026-12-31T00:00:00Z");
    assert_eq!(without_blocks["inputConfig"], json!({ "prompt": "hello" }));
    assert!(without_blocks.get("userId").is_none());

    let with_blocks = build_edit_params(
        &SessionId("sess-1".into()),
        "u-1",
        "u-2",
        "local:owner",
        "2026-12-31T00:00:00Z",
        "new text",
        true,
    );
    assert_eq!(
        with_blocks["inputConfig"],
        json!({
            "prompt": "new text",
            "inputBlocks": [{ "type": "text", "text": "new text" }]
        })
    );
}

#[test]
fn map_edit_response_translates_codes_safely_and_rejects_mismatched_identities() {
    let ok = json!({
        "type": "session/edit-and-resend_response",
        "sessionId": "sess-1",
        "replacementUserTurnId": "u-2",
        "success": true
    });
    assert_eq!(map_edit_response(&ok, "sess-1", "u-2"), Ok(()));
    assert_eq!(
        map_edit_response(&ok, "sess-2", "u-2"),
        Err(Error::Unconfirmed)
    );
    assert_eq!(
        map_edit_response(&ok, "sess-1", "u-3"),
        Err(Error::Unconfirmed)
    );

    for (code, expected) in [
        ("STALE_USER_TURN", Error::Stale),
        ("ACTIVE_AUTOMATION", Error::Busy),
        ("UNSUPPORTED_AGENT", Error::Unsupported),
        ("SESSION_ARCHIVED", Error::InvalidRequest),
        ("USER_TURN_NOT_EDITABLE", Error::InvalidRequest),
        ("SESSION_NOT_FOUND", Error::Unauthorized),
        ("MACHINE_ACCESS_DENIED", Error::Unauthorized),
        ("E2EE_SIGNATURE_UNAVAILABLE", Error::Unauthorized),
        ("HISTORY_WRITE_FAILED", Error::Unconfirmed),
        ("INTERNAL_ERROR", Error::Unconfirmed),
        ("UNKNOWN", Error::Unconfirmed),
    ] {
        let resp = json!({
            "type": "session/edit-and-resend_response",
            "sessionId": "sess-1",
            "replacementUserTurnId": "u-2",
            "success": false,
            "error": { "code": code, "message": "sensitive internal detail" }
        });
        assert_eq!(
            map_edit_response(&resp, "sess-1", "u-2"),
            Err(expected),
            "{code}"
        );
    }
}
