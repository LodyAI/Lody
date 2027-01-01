//! Boundary unit tests for `nextInteraction` request parsing and reply validation.

use super::*;
use serde_json::json;

#[test]
fn parses_list_and_reply_and_rejects_unknown_fields() {
    let list_req: Request = parse(json!({
        "op": "list",
        "sessionId": "sess-1"
    }))
    .expect("valid list");
    assert_eq!(list_req.session_id.0, "sess-1");
    assert!(matches!(list_req.op, Op::List {}));

    // Renderer must not sneak arbitrary `meta` or extra keys into `reply`.
    assert_eq!(
        parse::<Request>(json!({
            "op": "reply",
            "sessionId": "sess-1",
            "requestId": "req-1",
            "toolCallId": "tc-1",
            "userTurnId": "u-1",
            "assistantId": "a-1",
            "generation": 1,
            "cancelled": false,
            "selectedOptionId": "once",
            "meta": { "forged": true }
        }))
        .unwrap_err(),
        Error::InvalidRequest
    );
    assert_eq!(
        parse::<Request>(json!({
            "op": "list",
            "sessionId": "sess-1",
            "extra": 1
        }))
        .unwrap_err(),
        Error::InvalidRequest
    );
}

#[test]
fn validates_ids_selection_cancellation_and_notes_bounds() {
    let ok = validate_reply(ReplyInput {
        request_id: "req-1".into(),
        tool_call_id: "tc-1".into(),
        user_turn_id: "u-1".into(),
        assistant_id: "a-1".into(),
        generation: 3,
        cancelled: false,
        selected_option_id: Some("allow_once".into()),
        notes: Some("ok".into()),
        meta: None,
    })
    .expect("valid selected reply");
    assert_eq!(ok.generation, 3);
    assert_eq!(
        ok.decision.selected_option_id.as_deref(),
        Some("allow_once")
    );
    assert!(ok.decision.meta.is_none());

    let ask_ok = validate_reply(ReplyInput {
        request_id: "req-ask".into(),
        tool_call_id: "tc-ask".into(),
        user_turn_id: "u-1".into(),
        assistant_id: "a-1".into(),
        generation: 3,
        cancelled: false,
        selected_option_id: Some("answer".into()),
        notes: None,
        meta: Some(json!({
            "codex": { "requestUserInput": { "answers": { "q1": { "answers": ["Yes"] } } } }
        })),
    })
    .expect("valid AskUserQuestion meta reply");
    assert!(ask_ok.decision.meta.is_some());

    // Arbitrary/forged meta keys are rejected.
    assert_eq!(
        validate_reply(ReplyInput {
            request_id: "req-forged".into(),
            tool_call_id: "tc-1".into(),
            user_turn_id: "u-1".into(),
            assistant_id: "a-1".into(),
            generation: 3,
            cancelled: false,
            selected_option_id: Some("allow_once".into()),
            notes: None,
            meta: Some(json!({ "forged": true })),
        })
        .unwrap_err(),
        Error::InvalidRequest
    );

    let cancelled = validate_reply(ReplyInput {
        request_id: "req-2".into(),
        tool_call_id: "tc-2".into(),
        user_turn_id: "u-2".into(),
        assistant_id: "a-2".into(),
        generation: 4,
        cancelled: true,
        selected_option_id: None,
        notes: None,
        meta: None,
    })
    .expect("valid cancel reply");
    assert!(cancelled.decision.cancelled);
    assert!(cancelled.decision.selected_option_id.is_none());

    // Cannot pass selectedOptionId when cancelled.
    assert_eq!(
        validate_reply(ReplyInput {
            request_id: "req-2".into(),
            tool_call_id: "tc-2".into(),
            user_turn_id: "u-2".into(),
            assistant_id: "a-2".into(),
            generation: 4,
            cancelled: true,
            selected_option_id: Some("allow_once".into()),
            notes: None,
            meta: None,
        })
        .unwrap_err(),
        Error::InvalidRequest
    );
    // Must pass selectedOptionId when not cancelled.
    assert_eq!(
        validate_reply(ReplyInput {
            request_id: "req-2".into(),
            tool_call_id: "tc-2".into(),
            user_turn_id: "u-2".into(),
            assistant_id: "a-2".into(),
            generation: 4,
            cancelled: false,
            selected_option_id: None,
            notes: None,
            meta: None,
        })
        .unwrap_err(),
        Error::InvalidRequest
    );
    // Reject blank, leading/trailing whitespace, NUL, and oversized IDs / notes.
    for bad in ["", " req", "req ", "re\0q", &"x".repeat(MAX_ID_BYTES + 1)] {
        assert_eq!(
            validate_reply(ReplyInput {
                request_id: bad.into(),
                tool_call_id: "tc-1".into(),
                user_turn_id: "u-1".into(),
                assistant_id: "a-1".into(),
                generation: 1,
                cancelled: true,
                selected_option_id: None,
                notes: None,
                meta: None,
            })
            .unwrap_err(),
            Error::InvalidRequest
        );
    }
    assert_eq!(
        validate_reply(ReplyInput {
            request_id: "req-1".into(),
            tool_call_id: "tc-1".into(),
            user_turn_id: "u-1".into(),
            assistant_id: "a-1".into(),
            generation: 1,
            cancelled: true,
            selected_option_id: None,
            notes: Some("n".repeat(MAX_NOTES_BYTES + 1)),
            meta: None,
        })
        .unwrap_err(),
        Error::InvalidRequest
    );
    assert_eq!(
        validate_reply(ReplyInput {
            request_id: "req-1".into(),
            tool_call_id: "tc-1".into(),
            user_turn_id: "u-1".into(),
            assistant_id: "a-1".into(),
            generation: 1,
            cancelled: true,
            selected_option_id: None,
            notes: Some("bad\0note".into()),
            meta: None,
        })
        .unwrap_err(),
        Error::InvalidRequest
    );
}

#[test]
fn sanitizes_list_response_strips_secrets_and_requires_title_for_context_complete() {
    let raw = json!({
        "sessionId": "sess-1",
        "items": [
            {
                "requestId": "req-1",
                "toolCallId": "tc-1",
                "userTurnId": "u-1",
                "assistantId": "a-1",
                "generation": 2,
                "requestedAtMs": 1000,
                "deadlineMs": 5000,
                "title": "Run\n  tests\u{0007} safely",
                "kind": "edit",
                "contextComplete": true,
                "rawInput": { "cmd": "env", "apiKey": "sk-secret" },
                "rawOutput": "SECRET_OUT",
                "env": { "TOKEN": "secret-token" },
                "meta": { "internal": true },
                "options": [
                    { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once", "extra": "drop" },
                    { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                ]
            },
            {
                "requestId": "req-no-ctx",
                "toolCallId": "tc-2",
                "userTurnId": "u-1",
                "assistantId": "a-1",
                "generation": 2,
                "requestedAtMs": 1001,
                "deadlineMs": null,
                "title": "   \0  ",
                "contextComplete": true,
                "options": [{ "optionId": "allow_once", "name": "Allow", "kind": "allow_once" }]
            },
            {
                "requestId": "req-fallback-title",
                "toolCallId": "tc-4",
                "userTurnId": "u-1",
                "assistantId": "a-1",
                "generation": 2,
                "requestedAtMs": 1001,
                "deadlineMs": null,
                "title": "Permission request",
                "kind": "edit",
                "contextComplete": true,
                "options": [{ "optionId": "allow_once", "name": "Allow", "kind": "allow_once" }]
            },
            {
                "requestId": "req-missing-opt-kind",
                "toolCallId": "tc-5",
                "userTurnId": "u-1",
                "assistantId": "a-1",
                "generation": 2,
                "requestedAtMs": 1002,
                "deadlineMs": null,
                "title": "Run tool",
                "contextComplete": true,
                "options": [{ "optionId": "allow_once", "name": "Allow" }]
            },
            {
                "requestId": "req-dup-opt",
                "toolCallId": "tc-3",
                "userTurnId": "u-1",
                "assistantId": "a-1",
                "generation": 2,
                "requestedAtMs": 1003,
                "deadlineMs": null,
                "title": "Dup opts",
                "options": [
                    { "optionId": "same", "name": "A", "kind": "allow_once" },
                    { "optionId": "same", "name": "B", "kind": "reject_once" }
                ]
            }
        ]
    });

    let safe = sanitize_list_response(raw, "sess-1").expect("sanitized");
    let items = safe["items"].as_array().expect("items array");
    assert_eq!(items.len(), 5);

    assert_eq!(items[0]["title"], json!("Run tests safely"));
    assert_eq!(items[0]["kind"], json!("edit"));
    assert_eq!(items[0]["contextComplete"], json!(true));
    assert_eq!(items[0]["options"].as_array().expect("opts").len(), 2);

    // Blank title and reader fallback "Permission request" must force contextComplete=false.
    assert_eq!(items[1]["requestId"], json!("req-no-ctx"));
    assert!(items[1].get("title").is_none());
    assert_eq!(items[1]["contextComplete"], json!(false));

    assert_eq!(items[2]["requestId"], json!("req-fallback-title"));
    assert!(items[2].get("title").is_none());
    assert_eq!(items[2]["kind"], json!("edit"));
    assert_eq!(items[2]["contextComplete"], json!(false));

    // Malformed or duplicate options stay visible with empty options so cancel remains safe.
    assert_eq!(items[3]["requestId"], json!("req-missing-opt-kind"));
    assert_eq!(items[3]["contextComplete"], json!(false));
    assert_eq!(items[3]["options"], json!([]));
    assert_eq!(items[4]["requestId"], json!("req-dup-opt"));
    assert_eq!(items[4]["contextComplete"], json!(false));
    assert_eq!(items[4]["options"], json!([]));

    let serialized = serde_json::to_string(&safe).expect("json");
    for forbidden in [
        "rawInput",
        "rawOutput",
        "sk-secret",
        "SECRET_OUT",
        "secret-token",
        "internal",
        "extra",
    ] {
        assert!(!serialized.contains(forbidden), "leaked {forbidden}");
    }

    // Wrong session response fails closed with Stale.
    assert_eq!(
        sanitize_list_response(json!({ "sessionId": "other", "items": [] }), "sess-1"),
        Err(Error::Stale)
    );
}

#[test]
fn sanitize_list_response_bounds_items_options_and_text_bytes() {
    let long_title = "测".repeat(200); // 600 UTF-8 bytes > 256
    let many_opts: Vec<Value> = (0..25)
        .map(|i| json!({ "optionId": format!("opt-{i}"), "name": "ok", "kind": "allow_once" }))
        .collect();
    let many_items: Vec<Value> = (0..40)
        .map(|i| {
            json!({
                "requestId": format!("req-{i}"),
                "toolCallId": format!("tc-{i}"),
                "userTurnId": "u-1",
                "assistantId": "a-1",
                "generation": 1,
                "requestedAtMs": i as u64,
                "deadlineMs": null,
                "title": long_title,
                "kind": "execute\nunsafe!",
                "options": many_opts
            })
        })
        .collect();

    let safe = sanitize_list_response(
        json!({ "sessionId": "sess-1", "items": many_items }),
        "sess-1",
    )
    .expect("bounded");
    let items = safe["items"].as_array().expect("items");
    assert_eq!(items.len(), MAX_LIST_ITEMS);
    let title = items[0]["title"].as_str().expect("title");
    assert!(title.len() <= MAX_PERM_TITLE_BYTES);
    assert!(items[0].get("kind").is_none()); // non-allowlisted kind rejected
    assert_eq!(items[0]["contextComplete"], json!(false));
    assert_eq!(items[0]["options"], json!([]));
}

#[test]
fn sanitize_cloud_interactions_preserves_ask_meta_and_strips_secrets_and_binds_tokens() {
    let pending = vec![json!({
        "interactionId": "int-cloud-1",
        "turnId": "asst-cloud-1",
        "createdAt": 1_760_000_000_000u64,
        "toolCall": {
            "type": "tool_call",
            "toolCallId": "tc-ask-1",
            "title": "Ask deployment question",
            "kind": "other",
            "status": "pending",
            "rawInput": { "cmd": "deploy", "apiKey": "sk-secret", "token": "tok-leak" },
            "rawOutput": "SECRET_OUT",
            "permissionRequest": {
                "requestId": "req-ask-1",
                "options": [
                    { "optionId": "answer", "name": "Submit", "kind": "allow_once" },
                    { "optionId": "cancel", "name": "Cancel", "kind": "reject_once" }
                ],
                "_meta": {
                    "claudeCode": {
                        "askUserQuestion": {
                            "questions": [{
                                "header": "Environment",
                                "question": "Which target?",
                                "options": [{ "label": "Staging" }, { "label": "Prod" }]
                            }]
                        }
                    },
                    "internalSecret": "must-drop"
                }
            }
        }
    })];

    let scope = lody_app_protocol::next::ScopeId(7);
    let sanitized =
        sanitize_cloud_interaction_list("sess-cloud", "m-remote", pending, ("conn-1", scope))
            .expect("sanitized cloud list");
    let rows = InteractionRow::list_from_sanitized(&sanitized).expect("interaction rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].request_id, "req-ask-1");
    assert_eq!(rows[0].turn_id.as_deref(), Some("asst-cloud-1"));
    assert!(rows[0].context_complete);
    let tc = rows[0].tool_call.as_ref().expect("toolCall preserved");
    assert_eq!(
        tc.pointer("/permissionRequest/_meta/claudeCode/askUserQuestion/questions/0/header"),
        Some(&json!("Environment"))
    );
    let wire = serde_json::to_string(&rows).expect("wire json");
    for secret in [
        "sk-secret",
        "tok-leak",
        "SECRET_OUT",
        "must-drop",
        "int-cloud-1",
    ] {
        assert!(!wire.contains(secret), "leaked {secret}");
    }
    let bound = lookup_binding(
        "conn-1",
        scope,
        "sess-cloud",
        "req-ask-1",
        &rows[0].binding_token,
    )
    .expect("binding token resolves");
    assert!(matches!(
        bound.target,
        BindingTarget::Cloud {
            ref interaction_id,
            ref turn_id,
            ref machine_id,
            ..
        } if interaction_id == "int-cloud-1"
            && turn_id == "asst-cloud-1"
            && machine_id == "m-remote"
    ));
}
