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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desktop_rewrite_preserves_attachments_and_quotes_with_fingerprint() {
    use lody_app::ApplicationService as _;
    use lody_ports::{LocalImageSource, PrepareLocalImageRequest};
    let home = tempfile::tempdir().expect("isolated home");
    let state = server(home.path()).await;
    let sid = "edit-rich";
    let ws = seed_session(&state, sid);
    let hub = state.owned_engine_hub.as_ref().expect("real engine");
    let machine_id = state.agent_subsystem.active_machine_id().expect("machine");
    let quote = Quote {
        id: "q-1".to_owned(),
        text: "quoted line 1\nquoted line 2".to_owned(),
    };
    let composed = super::super::input::compose_input("old prose", &[quote]).expect("compose");
    let attachment_dir = home
        .path()
        .join("d")
        .join("session-files")
        .join(sid)
        .join("attachments");
    std::fs::create_dir_all(&attachment_dir).expect("session files");
    let path = attachment_dir.join("file-1.data");
    std::fs::write(&path, b"original.txt").expect("attachment");
    let att_path = path
        .canonicalize()
        .expect("canonical path")
        .to_string_lossy()
        .into_owned();
    let machine_key = format!("machine-{machine_id}");
    let set_owner = |user: &str| {
        hub.flock_put_batch(
            &ws,
            &lody_ports::DataPlaneRoom::Meta,
            &[(&["m", &machine_key, "ownerUserId"], &json!(user))],
        )
        .expect("store machine owner");
    };
    set_owner("local:owner");
    let att = json!({
        "type": "local_attachment",
        "machineId": machine_id,
        "path": att_path,
        "kind": "file",
        "fileName": "report.txt",
        "mimeType": "text/plain",
        "sizeBytes": 12
    });
    let stored = state
        .agent_subsystem
        .active_runtime()
        .unwrap()
        .session_attachments()
        .unwrap()
        .prepare_local_image(&PrepareLocalImageRequest {
            workspace_id: ws.clone(),
            session_id: lody_ports::SessionId(sid.to_owned()),
            image_id: "12345678-1234-4abc-8def-0123456789ab".to_owned(),
            source: LocalImageSource::Base64 {
                base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=".to_owned(),
            },
            file_name: "plot.png".to_owned(),
            mime_type: "image/png".to_owned(),
        })
        .expect("store synthetic image");
    let mut image = json!(stored);
    image["type"] = json!("image");
    let blocks = json!([composed.text_block.clone().expect("text block"), att, image]);
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "orig-rich",
            "role": "user",
            "userId": "local:owner",
            "status": "handled",
            "items": blocks,
            "inputConfig": {
                "prompt": composed.prompt,
                "modelId": "chosen",
                "inputBlocks": blocks
            }
        }),
    )
    .expect("seed rich turn");

    // Both files exist, with the same name, length and bytes. The attachment
    // in this row is outside the authorized data root. Preview can resolve a
    // local copy by suffix, but resend must never forward the outside path.
    let other = "edit-foreign-root";
    seed_session(&state, other);
    let relative = std::path::Path::new("session-files")
        .join(other)
        .join("attachments")
        .join("file-1.data");
    let foreign_path = home.path().join("other").join(&relative);
    for file in [home.path().join("d").join(relative), foreign_path.clone()] {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, b"original.txt").unwrap();
    }
    let mut forged = json!([blocks[0], blocks[1]]);
    forged[1]["path"] = json!(foreign_path);
    hub.roost_upsert_raw_entry(
        &ws,
        other,
        &json!({
            "id": "foreign", "role": "user", "userId": "local:owner", "status": "handled",
            "items": forged, "inputConfig": { "prompt": composed.prompt, "inputBlocks": forged }
        }),
    )
    .expect("seed outside path");

    let win = Window::attach(&state, "edit-rich-win").await;
    let refused = win
        .request(
            Rewrite,
            json!({
                "op": "prepareEdit", "sessionId": other, "expectedUserTurnId": "foreign"
            }),
        )
        .await;
    assert_eq!(refused["error"], "unsupported", "{refused}");
    assert!(!refused.to_string().contains("session-files"));
    assert_eq!(
        hub.roost_read_raw_entries(&ws, other).unwrap()[0]["items"],
        forged
    );
    let draft = win
        .request(
            Rewrite,
            json!({
                "op": "prepareEdit",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich"
            }),
        )
        .await;
    assert_eq!(draft["value"]["prompt"], "old prose", "{draft}");
    assert_eq!(draft["value"]["preserved"]["quoteCount"], 1, "{draft}");
    assert_eq!(
        draft["value"]["preserved"]["attachments"],
        json!([
            { "kind": "file", "name": "report.txt" },
            { "kind": "image", "name": "plot.png" },
        ]),
        "{draft}"
    );
    assert!(
        !draft.to_string().contains(&att_path),
        "raw path leaked: {draft}"
    );
    let replacement = draft["value"]["replacementUserTurnId"].clone();
    let fp = draft["value"]["fingerprint"]
        .as_str()
        .expect("fingerprint")
        .to_owned();
    assert!(valid_fingerprint(&fp));

    // Missing or mismatched fingerprint is rejected on rich turns.
    assert_eq!(
        win.request(
            Rewrite,
            json!({
                "op": "editAndResend",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich",
                "replacementUserTurnId": replacement,
                "prompt": "new prose"
            })
        )
        .await["error"],
        "invalidRequest"
    );
    let wrong_fp = "0".repeat(64);
    assert_eq!(
        win.request(
            Rewrite,
            json!({
                "op": "editAndResend",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich",
                "replacementUserTurnId": replacement,
                "prompt": "new prose",
                "expectedFingerprint": wrong_fp
            })
        )
        .await["error"],
        "stale"
    );

    let submit = json!({
        "op": "editAndResend",
        "sessionId": sid,
        "expectedUserTurnId": "orig-rich",
        "replacementUserTurnId": replacement,
        "prompt": "new prose",
        "expectedVersion": draft["value"]["sourceVersion"],
        "expectedFingerprint": fp
    });
    let version = submit["expectedVersion"].as_u64().unwrap();
    let mut changed_prose = submit.clone();
    changed_prose["expectedVersion"] = json!(version ^ 1);
    assert_eq!(win.request(Rewrite, changed_prose).await["error"], "stale");
    let mut no_version = submit.clone();
    no_version
        .as_object_mut()
        .unwrap()
        .remove("expectedVersion");
    assert_eq!(
        win.request(Rewrite, no_version).await["error"],
        "invalidRequest"
    );
    set_owner("local:other");
    let refused = win.request(Rewrite, submit.clone()).await;
    assert_eq!(refused["error"], "unauthorized", "{refused}");
    set_owner("local:owner");
    // Same path, same length, different file. Refuse before replacing the
    // source, even if the text and the attachment ID still match.
    std::fs::write(&path, b"tampered.txt").unwrap();
    let stale = win.request(Rewrite, submit.clone()).await;
    assert_eq!(stale["error"], "stale", "{stale}");
    let before = hub.roost_read_raw_entries(&ws, sid).unwrap();
    assert_eq!(before.len(), 1);
    assert_eq!(before[0]["id"], "orig-rich");
    assert_eq!(before[0]["items"], blocks);
    std::fs::write(&path, b"original.txt").unwrap();
    let res = win.request(Rewrite, submit.clone()).await;
    assert_eq!(res["value"]["accepted"], true, "{res}");
    assert_eq!(res["value"]["deduplicated"], false, "{res}");

    // Dedup/check requires matching fingerprint on rich replacements.
    assert_eq!(
        win.request(
            Rewrite,
            json!({
                "op": "checkEdit",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich",
                "replacementUserTurnId": replacement,
                "expectedPrompt": "new prose"
            })
        )
        .await["error"],
        "unconfirmed"
    );
    assert_eq!(
        win.request(
            Rewrite,
            json!({
                "op": "checkEdit",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich",
                "replacementUserTurnId": replacement,
                "expectedPrompt": "new prose",
                "expectedFingerprint": wrong_fp
            })
        )
        .await["value"]["matchesPrompt"],
        false
    );
    assert_eq!(
        win.request(
            Rewrite,
            json!({
                "op": "checkEdit",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich",
                "replacementUserTurnId": replacement,
                "expectedPrompt": "new prose",
                "expectedFingerprint": fp
            })
        )
        .await["value"]["matchesPrompt"],
        true
    );
    assert_eq!(
        win.request(Rewrite, submit).await["value"]["deduplicated"],
        true
    );
    assert_eq!(
        win.request(
            Rewrite,
            json!({
                "op": "editAndResend",
                "sessionId": sid,
                "expectedUserTurnId": "orig-rich",
                "replacementUserTurnId": replacement,
                "prompt": "new prose"
            })
        )
        .await["error"],
        "unconfirmed"
    );

    let history = hub.roost_read_raw_entries(&ws, sid).expect("history");
    let users: Vec<_> = history.iter().filter(|row| row["role"] == "user").collect();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0]["items"], users[0]["inputConfig"]["inputBlocks"]);
    assert_eq!(users[0]["items"][1], att);
    assert_eq!(users[0]["items"][2], image);
    assert_eq!(users[0]["items"][0]["spans"][0]["target"], "q-1");
    assert_eq!(users[0]["inputConfig"]["inputBlocks"][1], att);
    assert_eq!(
        users[0]["inputConfig"]["inputBlocks"][0]["spans"][0]["target"],
        "q-1"
    );
    assert!(
        users[0]["inputConfig"]["prompt"]
            .as_str()
            .is_some_and(|p| p.starts_with("new prose\n\n<message-quote>"))
    );

    // Real reopen regression: replacement, items, and fingerprint stay durable.
    drop(win);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    let state = server(home.path()).await;
    let reopened = Window::attach(&state, "edit-rich-reopened").await;
    assert_eq!(
        reopened
            .request(
                Rewrite,
                json!({
                    "op": "checkEdit",
                    "sessionId": sid,
                    "expectedUserTurnId": "orig-rich",
                    "replacementUserTurnId": replacement,
                    "expectedPrompt": "new prose"
                })
            )
            .await["error"],
        "unconfirmed"
    );
    assert_eq!(
        reopened
            .request(
                Rewrite,
                json!({
                    "op": "checkEdit",
                    "sessionId": sid,
                    "expectedUserTurnId": "orig-rich",
                    "replacementUserTurnId": replacement,
                    "expectedPrompt": "new prose",
                    "expectedFingerprint": wrong_fp
                })
            )
            .await["value"]["matchesPrompt"],
        false
    );
    assert_eq!(
        reopened
            .request(
                Rewrite,
                json!({
                    "op": "checkEdit",
                    "sessionId": sid,
                    "expectedUserTurnId": "orig-rich",
                    "replacementUserTurnId": replacement,
                    "expectedPrompt": "new prose",
                    "expectedFingerprint": fp
                })
            )
            .await["value"]["matchesPrompt"],
        true
    );
    let reopened_hub = state.owned_engine_hub.as_ref().expect("reopened engine");
    let reopened_history = reopened_hub
        .roost_read_raw_entries(&ws, sid)
        .expect("reopened history");
    let reopened_users: Vec<_> = reopened_history
        .iter()
        .filter(|row| row["role"] == "user")
        .collect();
    assert_eq!(reopened_users.len(), 1);
    assert_eq!(
        reopened_users[0]["items"],
        reopened_users[0]["inputConfig"]["inputBlocks"]
    );
    assert_eq!(reopened_users[0]["items"][1], att);
    assert_eq!(reopened_users[0]["items"][0]["spans"][0]["target"], "q-1");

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
fn extract_preserved_turn_and_fingerprint_validate_safe_reuse_and_reject_unsafe_blocks() {
    use lody_ports::{MachineId, UserId, WorkspaceId};
    let owner = Owner {
        ws: WorkspaceId("lw_test".to_owned()),
        machine: MachineId("m-1".to_owned()),
        user: UserId("local:alice".to_owned()),
    };
    let sid = SessionId("s-1".to_owned());

    // Plain turn with no inputBlocks -> allowed, has_input_blocks = false.
    let plain_no_blocks = json!({
        "id": "u-1",
        "role": "user",
        "text": "old",
        "items": [{ "type": "text", "text": "old" }],
        "inputConfig": { "prompt": "old", "modelId": "m-1" }
    });
    let parsed_plain = extract_preserved_turn(&plain_no_blocks, "u-1", "s-1", "m-1").unwrap();
    assert!(!parsed_plain.has_input_blocks);
    assert!(!parsed_plain.has_preserved());

    // Plain turn with text-only inputBlocks -> allowed, has_input_blocks = true.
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
    let parsed_with_blocks =
        extract_preserved_turn(&plain_with_blocks, "u-1", "s-1", "m-1").unwrap();
    assert!(parsed_with_blocks.has_input_blocks);

    // Valid local_attachment + message_quote v1 -> preserved, redacted summary omits path.
    let quote = Quote {
        id: "q-1".to_owned(),
        text: "quoted".to_owned(),
    };
    let composed = super::super::input::compose_input("old", &[quote]).unwrap();
    let att = json!({
        "type": "local_attachment",
        "machineId": "m-1",
        "path": "/secret/session-files/s-1/attachments/a.data",
        "kind": "file",
        "fileName": "../dir/secret.txt",
        "mimeType": "text/plain",
        "sizeBytes": 7
    });
    let rich = json!({
        "id": "u-1",
        "role": "user",
        "items": [composed.text_block.clone().unwrap(), att],
        "inputConfig": {
            "prompt": composed.prompt,
            "inputBlocks": [composed.text_block.clone().unwrap(), att]
        }
    });
    let parsed_rich = extract_preserved_turn(&rich, "u-1", "s-1", "m-1").unwrap();
    assert!(parsed_rich.has_preserved());
    assert_eq!(parsed_rich.prose, "old");
    assert_eq!(
        parsed_rich.redacted_summary(),
        json!({ "attachments": [{ "kind": "file", "name": "secret.txt" }], "quoteCount": 1 })
    );
    let fp1 = parsed_rich.fingerprint(&owner, &sid, "u-1");
    assert!(valid_fingerprint(&fp1));
    assert_ne!(fp1, parsed_plain.fingerprint(&owner, &sid, "u-1"));

    // Canonical media identity ignores display/read-model fields (`fileName`, `mimeType`,
    // `sizeBytes`, `itemId`) while strictly binding path/ids/machine/sha256.
    let mut att_with_item_id = att.clone();
    att_with_item_id["itemId"] = json!("item-99");
    att_with_item_id["fileName"] = json!("renamed-display.txt");
    att_with_item_id["mimeType"] = json!("application/octet-stream");
    att_with_item_id["sizeBytes"] = json!(999);
    let mut rich_norm = json!({
        "id": "u-1",
        "role": "user",
        "items": [composed.text_block.clone().unwrap(), att_with_item_id],
        "inputConfig": {
            "prompt": composed.prompt,
            "inputBlocks": [composed.text_block.clone().unwrap(), att]
        }
    });
    // Explicit JSON null `mark`/`quote` emitted by TS writers is tolerated; non-null is rejected.
    rich_norm["items"][0]["spans"][0]["mark"] = Value::Null;
    rich_norm["items"][0]["spans"][0]["quote"] = Value::Null;
    rich_norm["inputConfig"]["inputBlocks"][0]["spans"][0]["mark"] = Value::Null;
    rich_norm["inputConfig"]["inputBlocks"][0]["spans"][0]["quote"] = Value::Null;
    let parsed_norm = extract_preserved_turn(&rich_norm, "u-1", "s-1", "m-1").unwrap();
    assert_eq!(parsed_norm.fingerprint(&owner, &sid, "u-1"), fp1);

    let mut rich_comment = rich_norm.clone();
    rich_comment["inputConfig"]["inputBlocks"][0]["spans"][0]["quote"] = json!("note");
    rich_comment["items"][0]["spans"][0]["quote"] = json!("note");
    assert_eq!(
        extract_preserved_turn(&rich_comment, "u-1", "s-1", "m-1").unwrap_err(),
        Error::Unsupported
    );

    // Dropped media or quote spans in `items` must fail closed (no relaxed parity).
    let missing_items_media = json!({
        "id": "u-1",
        "role": "user",
        "items": [composed.text_block.clone().unwrap()],
        "inputConfig": {
            "prompt": composed.prompt,
            "inputBlocks": [composed.text_block.clone().unwrap(), att]
        }
    });
    assert_eq!(
        extract_preserved_turn(&missing_items_media, "u-1", "s-1", "m-1").unwrap_err(),
        Error::Unsupported
    );
    let missing_items_spans = json!({
        "id": "u-1",
        "role": "user",
        "items": [{ "type": "text", "text": composed.prompt }, att],
        "inputConfig": {
            "prompt": composed.prompt,
            "inputBlocks": [composed.text_block.unwrap(), att]
        }
    });
    assert_eq!(
        extract_preserved_turn(&missing_items_spans, "u-1", "s-1", "m-1").unwrap_err(),
        Error::Unsupported
    );

    // Steered or pending/unknown turns fail InvalidRequest.
    for non_editable in [
        json!({ "id": "u-1", "role": "assistant", "text": "old" }),
        json!({ "id": "u-1", "role": "user", "status": "pending_apply" }),
        json!({ "id": "u-1", "role": "user", "status": "delivery_unknown" }),
        json!({ "id": "u-1", "role": "user", "inputConfig": { "_lodyDeliveryKind": "steer" } }),
    ] {
        assert_eq!(
            extract_preserved_turn(&non_editable, "u-1", "s-1", "m-1").unwrap_err(),
            Error::InvalidRequest
        );
    }

    // A local disk reference must be the only execution source. The older
    // file transport can fall back to text when materialization fails.
    let image = json!({
        "type": "image", "machineId": "m-1", "transport": "local",
        "imageId": "i-1", "localImageId": "i-1", "storageSessionId": "s-1",
    });
    for (key, value) in [
        ("data", json!("replacement")),
        ("base64", json!("replacement")),
        ("imageId", json!("other")),
        ("storageSessionId", json!("s-other")),
        ("transport", json!("remote")),
        ("localImageId", Value::Null),
    ] {
        let mut ambiguous = image.clone();
        ambiguous[key] = value;
        assert_eq!(
            validate_preserved_media_block(&ambiguous, "s-1", "m-1"),
            Err(Error::Unsupported)
        );
    }
    let file = json!({ "type": "file", "machineId": "m-1", "fileId": "f-1", "transport": "local" });
    assert_eq!(
        validate_preserved_media_block(&file, "s-1", "m-1"),
        Err(Error::Unsupported)
    );
    let mut changed_name = rich.clone();
    changed_name["inputConfig"]["inputBlocks"][1]["fileName"] = json!("other.txt");
    let parsed_renamed = extract_preserved_turn(&changed_name, "u-1", "s-1", "m-1").unwrap();
    assert_ne!(parsed_renamed.fingerprint(&owner, &sid, "u-1"), fp1);

    // Remote, cross-session, cross-machine, traversal, non-quote spans, or legacy top-level fields fail Unsupported.
    for unsafe_turn in [
        json!({"id":"u-1","role":"user","author":{"kind":"external"}}),
        json!({"id":"u-1","role":"user","inputConfig":{"_lodyAutomation":{"id":"wait"}}}),
        json!({"id":"u-1","role":"user","inputConfig":{"attachments":{"path":"private"}}}),
        json!({"id":"u-1","role":"user","inputConfig":{"quotes":[{"id":"q-1","text":"quoted"}]}}),
        json!({"id":"u-1","role":"user","inputConfig":{"attachments":[{"fileName":"a.txt"}]}}),
        json!({
            "id": "u-1", "role": "user",
            "items": [{ "type": "image", "localImageId": "img-1" }]
        }),
        json!({
            "id": "u-1", "role": "user",
            "items": [{ "type": "text", "text": "hi", "spans": [{ "kind": "mention" }] }]
        }),
        json!({
            "id": "u-1", "role": "user",
            "inputConfig": {
                "inputBlocks": [{ "type": "text", "text": "hi", "spans": [{ "kind": "quote" }] }]
            }
        }),
        json!({
            "id": "u-1", "role": "user",
            "inputConfig": {
                "inputBlocks": [{
                    "type": "local_attachment", "machineId": "m-other",
                    "path": "/tmp/session-files/s-1/attachments/a.data"
                }]
            }
        }),
        json!({
            "id": "u-1", "role": "user",
            "inputConfig": {
                "inputBlocks": [{
                    "type": "local_attachment", "machineId": "m-1",
                    "path": "/tmp/session-files/s-other/attachments/a.data"
                }]
            }
        }),
        json!({
            "id": "u-1", "role": "user",
            "inputConfig": {
                "inputBlocks": [{
                    "type": "local_attachment", "machineId": "m-1",
                    "path": "/tmp/session-files/s-1/attachments/../secret"
                }]
            }
        }),
        json!({
            "id": "u-1", "role": "user",
            "inputConfig": {
                "inputBlocks": [{
                    "type": "file", "machineId": "m-1", "fileId": "f-1",
                    "url": "https://example.invalid/a"
                }]
            }
        }),
    ] {
        assert_eq!(
            extract_preserved_turn(&unsafe_turn, "u-1", "s-1", "m-1").unwrap_err(),
            Error::Unsupported
        );
    }

    // Build params recomposes prose + shifted quote spans + preserved media block.
    let params = build_edit_params(
        &sid,
        "u-1",
        "u-2",
        "local:alice",
        "2026-12-31T00:00:00Z",
        "你好",
        &parsed_rich,
    )
    .unwrap();
    assert_eq!(params["requestedByUserId"], "local:alice");
    assert_eq!(params["inputConfig"]["inputBlocks"][1], att);
    assert_eq!(
        params["inputConfig"]["inputBlocks"][0]["spans"][0]["start"],
        "你好\n\n".encode_utf16().count()
    );
    assert!(params.get("userId").is_none());

    let plain_params = build_edit_params(
        &sid,
        "u-1",
        "u-2",
        "local:alice",
        "2026-12-31T00:00:00Z",
        "hello",
        &parsed_plain,
    )
    .unwrap();
    assert_eq!(plain_params["inputConfig"], json!({ "prompt": "hello" }));
}

#[test]
fn map_edit_response_translates_codes_safely_and_rejects_mismatched_identities() {
    let ok = json!({
        "type": "session/edit-and-resend_response",
        "sessionId": "sess-1",
        "replacementUserTurnId": "u-2",
        "success": true
    });
    assert_eq!(map_edit_response(&ok, "sess-1", "u-2"), Ok(false));
    let mut ok_dedup = ok.clone();
    ok_dedup["deduplicated"] = json!(true);
    assert_eq!(map_edit_response(&ok_dedup, "sess-1", "u-2"), Ok(true));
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
