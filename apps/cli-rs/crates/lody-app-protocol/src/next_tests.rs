use super::*;

fn sample_page(
    revision: u32,
    items: Vec<Message>,
    before: Option<&str>,
    after: Option<&str>,
) -> Page {
    Page {
        revision: Revision(revision),
        items,
        info: PageInfo {
            before: before.map(str::to_string),
            after: after.map(str::to_string),
            consistency: Consistency::Snapshot,
            coverage: Coverage::Complete,
            sync: Sync::Local,
            coverage_reason: None,
            anchor: None,
            sync_detail: None,
        },
    }
}

fn sample_message(id: &str, body: &str) -> Message {
    Message {
        id: TurnId(id.to_string()),
        version: Revision(1),
        body: body.to_string(),
        detail: None,
    }
}

fn sample_submit(mode: SendMode) -> Submit {
    Submit {
        target: Target {
            workspace_id: WorkspaceId("ws-1".to_string()),
            session_id: SessionId("s-1".to_string()),
            machine_id: MachineId("m-1".to_string()),
        },
        input_id: InputId("in-1".to_string()),
        text: "hello".to_string(),
        prompt: None,
        attachments: Vec::new(),
        quotes: Vec::new(),
        run_config: None,
        create_session: None,
        mode,
    }
}

#[test]
fn submit_optional_execution_prompt_roundtrips_and_rejects_blank() {
    let mut input = sample_submit(SendMode::Send {});
    let plain_json = serde_json::to_string(&input).unwrap();
    assert!(!plain_json.contains("\"prompt\""));

    input.prompt = Some("hello\n\n---\nLody GenUI state: {}".to_string());
    input.validate(submit_caps()).unwrap();
    let encoded = serde_json::to_string(&input).unwrap();
    let decoded: Submit = serde_json::from_str(&encoded).unwrap();
    assert_eq!(decoded, input);

    input.prompt = Some("   \n\t ".to_string());
    assert_eq!(input.validate(submit_caps()), Err(Error::InvalidRequest));
}

fn submit_caps() -> Capabilities {
    Capabilities {
        role: ClientRole::UiClient,
        history: true,
        submit: true,
        input_receipt: true,
        turn_stop: true,
        view_delta: None,
    }
}

#[test]
fn input_receipt_is_a_point_read_and_stop_requires_the_observed_turn() {
    let input = sample_submit(SendMode::Send {});
    let key = input.key();
    let stop = StopTurn {
        target: input.target,
        expected_turn_id: TurnId("observed".into()),
    };
    let read = Call {
        id: 8,
        request: Request::Read(Read::Point(PointRead {
            query: PointQuery::InputReceipt(key.clone()),
        })),
    };
    let mut value = serde_json::to_value(&read).unwrap();
    assert_eq!(value["method"], "view/read");
    assert_eq!(value["params"]["query"]["kind"], "inputReceipt");
    assert_eq!(serde_json::from_value::<Call>(value.clone()).unwrap(), read);
    value["params"]["window"] = serde_json::json!({"bytes":1024,"rows":1,"at":"tail"});
    assert!(serde_json::from_value::<Call>(value).is_err());

    let command = Call {
        id: 9,
        request: Request::StopTurn(stop.clone()),
    };
    let mut value = serde_json::to_value(&command).unwrap();
    assert_eq!(value["method"], "turn/stop");
    assert_eq!(value["params"]["expectedTurnId"], "observed");
    assert_eq!(
        serde_json::from_value::<Call>(value.clone()).unwrap(),
        command
    );
    value["params"]["pauseInbox"] = serde_json::json!(false);
    assert!(serde_json::from_value::<Call>(value).is_err());

    let mut caps = submit_caps();
    caps.turn_stop = false;
    assert_eq!(stop.validate(caps), Err(Error::Unsupported));
    assert_eq!(key.validate(caps), Ok(()));
    caps.input_receipt = false;
    assert_eq!(key.validate(caps), Err(Error::Unsupported));
    caps.role = ClientRole::AgentRunner;
    assert_eq!(stop.validate(caps), Err(Error::Unauthorized));
    assert_eq!(key.validate(caps), Err(Error::Unauthorized));

    let reply = CommandReply {
        id: 7,
        scope_id: ScopeId(1),
        key,
        result: Receipt::Accepted,
    };
    let legacy: Reply<Receipt> =
        decode(&encode(&reply, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap();
    assert_eq!(legacy.id, 7);
    assert_eq!(legacy.result, Receipt::Accepted);
}

#[test]
fn next_media_accepts_attachment_only_but_never_steer_paths_or_client_hashes() {
    let mut request = sample_submit(SendMode::Queue {});
    request.text.clear();
    request.attachments.push(Attachment {
        kind: AttachmentKind::File,
        file_name: "文件.txt".into(),
        mime_type: "text/plain".into(),
        size_bytes: 50,
    });
    assert_eq!(request.validate(submit_caps()), Ok(()));
    for field in ["path", "machineId", "sha256"] {
        let mut raw = serde_json::to_value(&request).unwrap();
        raw["attachments"][0][field] = serde_json::json!("not trusted");
        assert!(serde_json::from_value::<Submit>(raw).is_err());
    }
    request.mode = SendMode::Steer {
        expected_turn_id: TurnId("active".into()),
    };
    assert_eq!(request.validate(submit_caps()), Ok(()));
    request.mode = SendMode::Send {};
    request.attachments[0].size_bytes = lody_ports::SESSION_FILE_MAX_SIZE_BYTES;
    request.attachments.push(Attachment {
        kind: AttachmentKind::Image,
        file_name: "last.png".into(),
        mime_type: "image/png".into(),
        size_bytes: 1,
    });
    assert_eq!(request.validate(submit_caps()), Err(Error::InvalidRequest));
}

#[test]
fn push_replace_defaults_false_and_rejects_unknown_fields() {
    let legacy: Push = decode(br#"{"frames":2,"bytes":1024}"#, MESSAGE_BYTES).unwrap();
    assert_eq!(
        legacy,
        Push {
            frames: 2,
            bytes: 1024,
            replace: false,
        }
    );

    let encoded_legacy = encode(&legacy, MESSAGE_BYTES).unwrap();
    let legacy_json: serde_json::Value = serde_json::from_slice(&encoded_legacy).unwrap();
    assert!(legacy_json.get("replace").is_none());

    let opt_in = Push {
        frames: 2,
        bytes: 1024,
        replace: true,
    };
    let encoded_opt_in = encode(&opt_in, MESSAGE_BYTES).unwrap();
    let opt_in_json: serde_json::Value = serde_json::from_slice(&encoded_opt_in).unwrap();
    assert_eq!(opt_in_json.get("replace"), Some(&serde_json::json!(true)));
    assert_eq!(
        decode::<Push>(&encoded_opt_in, MESSAGE_BYTES).unwrap(),
        opt_in
    );

    assert_eq!(
        decode::<Push>(
            br#"{"frames":2,"bytes":1024,"replace":"yes"}"#,
            MESSAGE_BYTES
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        decode::<Push>(br#"{"frames":2,"bytes":1024,"extra":true}"#, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
}

#[test]
fn change_replace_round_trips_and_rejects_malformed_json() {
    let page = sample_page(2, vec![sample_message("t1", "hi")], Some("c0"), None);
    let changed = Changed {
        watch_id: WatchId(1),
        seq: 2,
        change: Change::Replace {
            base: Revision(1),
            page,
        },
    };
    let notice = Notice::Changed(changed);
    let encoded = encode(&notice, MESSAGE_BYTES).unwrap();
    assert_eq!(decode::<Notice>(&encoded, MESSAGE_BYTES).unwrap(), notice);

    let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(value["params"]["state"], serde_json::json!("replace"));
    assert_eq!(value["params"]["base"], serde_json::json!(1));

    let missing_base = br#"{"watchId":1,"seq":2,"state":"replace","page":{"revision":2,"items":[],"before":null,"after":null,"consistency":"snapshot","coverage":"complete","sync":"local"}}"#;
    assert_eq!(
        decode::<Changed>(missing_base, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    let missing_page = br#"{"watchId":1,"seq":2,"state":"replace","base":1}"#;
    assert_eq!(
        decode::<Changed>(missing_page, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    let unknown_field = br#"{"watchId":1,"seq":2,"state":"replace","base":1,"page":{"revision":2,"items":[],"before":null,"after":null,"consistency":"snapshot","coverage":"complete","sync":"local"},"extra":1}"#;
    assert_eq!(
        decode::<Changed>(unknown_field, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
}

#[test]
fn send_mode_variants_round_trip_and_reject_blank_targets_or_extra_fields() {
    let caps = submit_caps();
    for (mode, tag) in [
        (SendMode::Send {}, "send"),
        (SendMode::Queue {}, "queue"),
        (
            SendMode::Steer {
                expected_turn_id: TurnId("t1".to_string()),
            },
            "steer",
        ),
        (
            SendMode::InterruptAndSend {
                expected_turn_id: TurnId("t2".to_string()),
            },
            "interruptAndSend",
        ),
    ] {
        let submit = sample_submit(mode);
        assert_eq!(submit.validate(caps), Ok(()));
        let call = Call {
            id: 7,
            request: Request::Submit(submit),
        };
        let encoded = encode(&call, MESSAGE_BYTES).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(value["params"]["mode"], serde_json::json!(tag));
        assert_eq!(decode::<Call>(&encoded, MESSAGE_BYTES).unwrap(), call);
    }

    for blank in ["", "   ", "\t\n"] {
        assert_eq!(
            sample_submit(SendMode::Steer {
                expected_turn_id: TurnId(blank.to_string()),
            })
            .validate(caps),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            sample_submit(SendMode::InterruptAndSend {
                expected_turn_id: TurnId(blank.to_string()),
            })
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    for raw in [
        br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"queue","expectedTurnId":"t1"}"#.as_slice(),
        br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"send","expectedTurnId":"t1"}"#.as_slice(),
        br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"interruptAndSend"}"#.as_slice(),
        br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"interruptAndSend","expectedTurnId":"t1","extra":1}"#.as_slice(),
        br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"interrupt_and_send","expectedTurnId":"t1"}"#.as_slice(),
    ] {
        assert_eq!(decode::<Submit>(raw, MESSAGE_BYTES), Err(Error::InvalidRequest));
    }
}

#[test]
fn submit_quotes_default_skip_empty_combine_and_enforce_bounds() {
    let caps = submit_caps();
    let legacy: Submit = decode(
        br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"send"}"#,
        MESSAGE_BYTES,
    )
    .unwrap();
    assert!(legacy.quotes.is_empty());
    let encoded_legacy: serde_json::Value =
        serde_json::from_slice(&encode(&legacy, MESSAGE_BYTES).unwrap()).unwrap();
    assert!(encoded_legacy.get("quotes").is_none());

    // Quotes alone are valid, and quotes may combine with text or attachments.
    let mut quotes_only = sample_submit(SendMode::Send {});
    quotes_only.text.clear();
    quotes_only.quotes = vec![Quote {
        id: "msg-1".to_string(),
        text: "quoted snapshot".to_string(),
    }];
    assert_eq!(quotes_only.validate(caps), Ok(()));
    let wire = encode(&quotes_only, MESSAGE_BYTES).unwrap();
    assert_eq!(decode::<Submit>(&wire, MESSAGE_BYTES).unwrap(), quotes_only);

    let mut with_attachment = quotes_only.clone();
    with_attachment.attachments = vec![Attachment {
        kind: AttachmentKind::File,
        file_name: "note.txt".to_string(),
        mime_type: "text/plain".to_string(),
        size_bytes: 4,
    }];
    assert_eq!(with_attachment.validate(caps), Ok(()));

    // Exact limits pass: 8 quotes totaling 8192 UTF-8 bytes and 256-byte IDs.
    let mut at_limit = quotes_only.clone();
    at_limit.quotes = (0..QUOTE_MAX_COUNT)
        .map(|i| Quote {
            id: format!("q{i:0255}"),
            text: "a".repeat(QUOTE_MAX_TOTAL_BYTES / QUOTE_MAX_COUNT),
        })
        .collect();
    assert_eq!(at_limit.validate(caps), Ok(()));

    // Reject unknown fields on Quote (e.g. forged authority/scope).
    assert_eq!(
        decode::<Quote>(br#"{"id":"m1","text":"hi","role":"system"}"#, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );

    let bad_cases = [
        // 9 quotes (> 8)
        (0..=QUOTE_MAX_COUNT)
            .map(|i| Quote {
                id: format!("q-{i}"),
                text: "x".to_string(),
            })
            .collect::<Vec<_>>(),
        // Duplicate IDs
        vec![
            Quote {
                id: "dup".to_string(),
                text: "a".to_string(),
            },
            Quote {
                id: "dup".to_string(),
                text: "b".to_string(),
            },
        ],
        // Blank ID / control char / oversized ID
        vec![Quote {
            id: "   ".to_string(),
            text: "a".to_string(),
        }],
        vec![Quote {
            id: "bad\nid".to_string(),
            text: "a".to_string(),
        }],
        vec![Quote {
            id: "i".repeat(QUOTE_MAX_ID_BYTES + 1),
            text: "a".to_string(),
        }],
        // Blank text / total bytes > 8192
        vec![Quote {
            id: "q-1".to_string(),
            text: " \t ".to_string(),
        }],
        vec![
            Quote {
                id: "q-1".to_string(),
                text: "a".repeat(QUOTE_MAX_TOTAL_BYTES),
            },
            Quote {
                id: "q-2".to_string(),
                text: "b".to_string(),
            },
        ],
        // Multi-byte UTF-8 overflow (2731 * 3 = 8193 > 8192)
        vec![Quote {
            id: "q-utf8".to_string(),
            text: "中".repeat(2_731),
        }],
    ];
    for quotes in bad_cases {
        let mut bad = quotes_only.clone();
        bad.quotes = quotes;
        assert_eq!(bad.validate(caps), Err(Error::InvalidRequest));
    }
}

#[test]
fn row_detail_session_flags_default_false_skip_when_false_and_reject_invalid() {
    let legacy: RowDetail = decode(
        br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false}"#,
        MESSAGE_BYTES,
    )
    .unwrap();
    assert_eq!(
        legacy,
        RowDetail::Session {
            machine_id: "m-1".to_string(),
            project_id: None,
            project_name: None,
            updated_at: 2,
            created_at: 1,
            status: "idle".to_string(),
            archived: false,
            active_turn_id: None,
            is_pinned: false,
            unread: false,
            failed_user_msg_id: None,
            read_only: false,
        }
    );

    let encoded_legacy = encode(&legacy, MESSAGE_BYTES).unwrap();
    let legacy_json: serde_json::Value = serde_json::from_slice(&encoded_legacy).unwrap();
    assert!(legacy_json.get("isPinned").is_none());
    assert!(legacy_json.get("unread").is_none());
    assert!(legacy_json.get("failedUserMsgId").is_none());
    assert!(legacy_json.get("readOnly").is_none());

    let flagged = RowDetail::Session {
        machine_id: "m-1".to_string(),
        project_id: None,
        project_name: None,
        updated_at: 2,
        created_at: 1,
        status: "idle".to_string(),
        archived: false,
        active_turn_id: None,
        is_pinned: true,
        unread: true,
        failed_user_msg_id: Some("err-1".to_string()),
        read_only: true,
    };
    let encoded_flagged = encode(&flagged, MESSAGE_BYTES).unwrap();
    let flagged_json: serde_json::Value = serde_json::from_slice(&encoded_flagged).unwrap();
    assert_eq!(flagged_json.get("isPinned"), Some(&serde_json::json!(true)));
    assert_eq!(flagged_json.get("unread"), Some(&serde_json::json!(true)));
    assert_eq!(
        flagged_json.get("failedUserMsgId"),
        Some(&serde_json::json!("err-1"))
    );
    assert_eq!(flagged_json.get("readOnly"), Some(&serde_json::json!(true)));
    assert_eq!(
        decode::<RowDetail>(&encoded_flagged, MESSAGE_BYTES).unwrap(),
        flagged
    );

    for raw in [
        br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"isPinned":"yes"}"#.as_slice(),
        br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"unread":1}"#.as_slice(),
        br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"is_pinned":true}"#.as_slice(),
        br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"readOnly":"yes"}"#.as_slice(),
        br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"read_only":true}"#.as_slice(),
    ] {
        assert_eq!(
            decode::<RowDetail>(raw, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
    }
}

#[test]
fn position_anchor_round_trips_and_validates_bounds_and_replies() {
    let caps = submit_caps();
    let history = Query::History {
        workspace_id: WorkspaceId("ws-1".to_string()),
        session_id: SessionId("s-1".to_string()),
        projection: Projection::Messages,
    };
    let anchor = Position::Anchor(TurnId("t1".to_string()));
    let encoded = encode(&anchor, MESSAGE_BYTES).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&encoded).unwrap(),
        serde_json::json!({ "anchor": "t1" })
    );
    assert_eq!(decode::<Position>(&encoded, MESSAGE_BYTES).unwrap(), anchor);

    let window = Window {
        at: anchor.clone(),
        rows: 4,
        bytes: MESSAGE_BYTES,
    };
    assert_eq!(
        PageRequest {
            query: history.clone(),
            window: window.clone(),
        }
        .validate(caps),
        Ok(())
    );
    assert_eq!(
        Watch {
            query: history.clone(),
            window: window.clone(),
            push: None,
            replace: None,
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        Watch {
            query: history.clone(),
            window: Window {
                at: Position::Before("c0".to_string()),
                ..window.clone()
            },
            push: None,
            replace: None,
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );
    for non_history in [
        Query::Badge {
            workspace_id: WorkspaceId("ws-1".to_string()),
        },
        Query::Session {
            workspace_id: WorkspaceId("ws-1".to_string()),
            session_id: SessionId("s-1".to_string()),
        },
        Query::Sessions {
            workspace_id: WorkspaceId("ws-1".to_string()),
            filter: SessionFilter::default(),
            sort: SessionSort::Updated,
            group: SessionGroup::None,
        },
    ] {
        assert_eq!(
            PageRequest {
                query: non_history,
                window: window.clone(),
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    let max_id = "a".repeat(MAX_ANCHOR_ID_BYTES);
    assert_eq!(
        PageRequest {
            query: history.clone(),
            window: Window {
                at: Position::Anchor(TurnId(max_id)),
                ..window.clone()
            },
        }
        .validate(caps),
        Ok(())
    );
    let over_id = "a".repeat(MAX_ANCHOR_ID_BYTES + 1);
    for bad in ["", " t1", "t1 ", "t\x001", over_id.as_str()] {
        assert_eq!(
            PageRequest {
                query: history.clone(),
                window: Window {
                    at: Position::Anchor(TurnId(bad.to_string())),
                    ..window.clone()
                },
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    let snapshot = |items| Snapshot {
        scope_id: ScopeId(1),
        push: None,
        page: sample_page(1, items, Some("b0"), Some("a1")),
    };
    assert_eq!(
        snapshot(vec![sample_message("t0", "a"), sample_message("t1", "b")]).validate(1, &window),
        Ok(())
    );
    for bad_items in [
        vec![],
        vec![sample_message("t0", "a")],
        vec![sample_message("t1", "b"), sample_message("t2", "c")],
    ] {
        assert_eq!(snapshot(bad_items).validate(1, &window), Err(Error::Stale));
    }
}

#[test]
fn desktop_next_action_classifies_cloud_only_and_rejects_retired_local_actions() {
    assert_eq!(
        DesktopNextAction::classify("nextCloud", 1),
        Ok(Some(DesktopNextAction::Cloud))
    );
    assert_eq!(
        DesktopNextAction::classify("nextCloud", 2),
        Err(Error::Unsupported)
    );
    assert_eq!(
        DesktopNextAction::classify("nextCloudExtra", 1),
        Err(Error::Unsupported)
    );
    assert_eq!(DesktopNextAction::classify("cloud", 1), Ok(None));
    for removed in [
        "nextStatus",
        "nextBlocks",
        "nextBody",
        "nextManage",
        "nextQueue",
        "nextDrafts",
        "nextAttachments",
        "nextInteraction",
        "nextRewrite",
        "nextDoc",
        "nextSchedule",
        "nextAutomation",
        "nextCatalog",
        "nextBots",
        "nextGoals",
        "nextProposals",
        "nextProjects",
        "nextAgents",
        "nextProvider",
        "nextFiles",
        "nextDiff",
        "nextBranch",
        "nextRepository",
        "nextPreferences",
        "nextSearch",
        "nextInbox",
        "nextWorkflow",
        "nextDiagnostics",
        "nextAssets",
        "nextRelations",
        "nextComposer",
        "nextPending",
        "nextChoices",
        "nextNew",
        "nextTerminal",
        "nextAttach",
        "nextCall",
        "nextReady",
        "nextAck",
        "nextClose",
        "nextStop",
        "nextLookup",
    ] {
        assert_eq!(
            DesktopNextAction::classify(removed, 1),
            Err(Error::Unsupported),
            "{removed} must fail closed"
        );
    }
}

#[test]
fn badge_query_and_detail_round_trip_and_validate_tail_only() {
    let caps = submit_caps();
    let query = Query::Badge {
        workspace_id: WorkspaceId("ws-1".to_string()),
    };
    let encoded_query = encode(&query, MESSAGE_BYTES).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&encoded_query).unwrap(),
        serde_json::json!({ "kind": "badge", "workspaceId": "ws-1" })
    );
    assert_eq!(
        decode::<Query>(&encoded_query, MESSAGE_BYTES).unwrap(),
        query
    );

    let detail = RowDetail::Badge {
        unread: 3,
        waiting: 1,
    };
    let encoded_detail = encode(&detail, MESSAGE_BYTES).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&encoded_detail).unwrap(),
        serde_json::json!({ "kind": "badge", "unread": 3, "waiting": 1 })
    );
    assert_eq!(
        decode::<RowDetail>(&encoded_detail, MESSAGE_BYTES).unwrap(),
        detail
    );

    for bad in [
        br#"{"kind":"badge","workspaceId":"ws-1","extra":true}"#.as_slice(),
        br#"{"kind":"badge","workspace_id":"ws-1"}"#.as_slice(),
    ] {
        assert_eq!(
            decode::<Query>(bad, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
    }
    for bad in [
        br#"{"kind":"badge","unread":-1,"waiting":0}"#.as_slice(),
        br#"{"kind":"badge","unread":"1","waiting":0}"#.as_slice(),
        br#"{"kind":"badge","unread":1,"waiting":0,"extra":1}"#.as_slice(),
    ] {
        assert_eq!(
            decode::<RowDetail>(bad, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
    }

    let valid_window = Window::tail(1, MESSAGE_BYTES);
    assert_eq!(
        PageRequest {
            query: query.clone(),
            window: valid_window.clone(),
        }
        .validate(caps),
        Ok(())
    );
    assert_eq!(
        Watch {
            query: query.clone(),
            window: valid_window,
            push: None,
            replace: None,
        }
        .validate(caps),
        Ok(())
    );
    for bad_window in [
        Window::tail(2, MESSAGE_BYTES),
        Window {
            at: Position::Before("c0".to_string()),
            rows: 1,
            bytes: MESSAGE_BYTES,
        },
        Window {
            at: Position::After("c0".to_string()),
            rows: 1,
            bytes: MESSAGE_BYTES,
        },
        Window {
            at: Position::Anchor(TurnId("badge".to_string())),
            rows: 1,
            bytes: MESSAGE_BYTES,
        },
    ] {
        assert_eq!(
            PageRequest {
                query: query.clone(),
                window: bad_window,
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }
    assert_eq!(
        PageRequest {
            query: Query::Badge {
                workspace_id: WorkspaceId(" ".to_string()),
            },
            window: Window::tail(1, MESSAGE_BYTES),
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );
}

#[test]
fn catching_up_error_round_trips_as_camel_case() {
    let encoded = encode(&Error::CatchingUp, MESSAGE_BYTES).unwrap();
    assert_eq!(encoded, br#""catchingUp""#);
    assert_eq!(
        decode::<Error>(&encoded, MESSAGE_BYTES).unwrap(),
        Error::CatchingUp
    );
}

#[test]
fn canonical_error_codes_retryability_and_new_variants_round_trip() {
    assert_eq!(Error::Cancelled.to_jsonrpc_code(), error_codes::CANCELLED);
    assert_eq!(Error::NotFound.to_jsonrpc_code(), error_codes::NOT_FOUND);
    assert_eq!(
        Error::Unauthorized.to_jsonrpc_code(),
        error_codes::UNAUTHORIZED
    );
    assert_eq!(Error::Busy.to_jsonrpc_code(), error_codes::BUSY);
    assert_eq!(
        Error::InvalidRequest.to_jsonrpc_code(),
        error_codes::INVALID_PARAMS
    );
    assert_eq!(
        Error::BudgetTooSmall.to_jsonrpc_code(),
        error_codes::PAYLOAD_TOO_LARGE
    );
    assert_eq!(Error::Stale.to_jsonrpc_code(), error_codes::CONFLICT);
    assert_eq!(Error::Closed.to_jsonrpc_code(), error_codes::CONFLICT);
    assert_eq!(Error::Gap.to_jsonrpc_code(), error_codes::CONFLICT);
    assert_eq!(
        Error::Unconfirmed.to_jsonrpc_code(),
        error_codes::UNAVAILABLE
    );
    assert_eq!(
        Error::CatchingUp.to_jsonrpc_code(),
        error_codes::UNAVAILABLE
    );
    assert_eq!(
        Error::Unsupported.to_jsonrpc_code(),
        error_codes::UNAVAILABLE
    );

    for err in [
        Error::Unauthorized,
        Error::Unconfirmed,
        Error::InvalidRequest,
        Error::Unsupported,
        Error::BudgetTooSmall,
        Error::Busy,
        Error::CatchingUp,
        Error::Stale,
        Error::Closed,
        Error::Gap,
        Error::Cancelled,
        Error::NotFound,
    ] {
        let encoded = encode(&err, MESSAGE_BYTES).unwrap();
        assert_eq!(decode::<Error>(&encoded, MESSAGE_BYTES).unwrap(), err);
        assert_eq!(encoded, format!("\"{}\"", err.wire_code()).as_bytes());
        assert_eq!(
            err.is_retryable(),
            matches!(err, Error::Busy | Error::CatchingUp)
        );
    }
    assert!(!Error::Unconfirmed.is_retryable());
}

#[test]
fn next_error_implements_display_std_error_and_internal_code() {
    let err: Error = Error::Internal;
    assert_eq!(err.to_jsonrpc_code(), error_codes::INTERNAL_ERROR);
    assert_eq!(err.wire_code(), "internal");
    assert!(!err.is_retryable());
    assert_eq!(err.to_string(), "internal");
    let std_err: &dyn std::error::Error = &err;
    assert!(std_err.source().is_none());
    let encoded = encode(&err, MESSAGE_BYTES).unwrap();
    assert_eq!(encoded, br#""internal""#);
    assert_eq!(decode::<Error>(&encoded, MESSAGE_BYTES).unwrap(), err);
    for variant in [
        Error::Unauthorized,
        Error::Unconfirmed,
        Error::InvalidRequest,
        Error::Unsupported,
        Error::BudgetTooSmall,
        Error::Busy,
        Error::CatchingUp,
        Error::Stale,
        Error::Closed,
        Error::Gap,
        Error::Cancelled,
        Error::NotFound,
        Error::Internal,
    ] {
        assert_eq!(variant.to_string(), variant.wire_code());
    }
}

#[test]
fn canonical_attach_control_range_refresh_and_turn_detail_round_trip() {
    let caps = submit_caps();

    // Workspace attach / detach / scoped result
    let attach = WorkspaceAttachResult {
        scope_id: ScopeId(3),
        workspace_id: WorkspaceId("ws-1".into()),
        machine_id: MachineId("m-1".into()),
        user_id: UserId("u-1".into()),
        capabilities: AttachCapabilities {
            page_replace: true,
            view_delta: Some(1),
            turn_stop: true,
            input_submit: true,
            input_receipt: true,
            range_read: true,
            replace_watch: true,
        },
    };
    let encoded = encode(&attach, MESSAGE_BYTES).unwrap();
    assert_eq!(
        decode::<WorkspaceAttachResult>(&encoded, MESSAGE_BYTES).unwrap(),
        attach
    );
    let scoped = ScopedResult {
        scope_id: ScopeId(3),
        key: StopTurn {
            target: Target {
                workspace_id: WorkspaceId("ws-1".into()),
                session_id: SessionId("s-1".into()),
                machine_id: MachineId("m-1".into()),
            },
            expected_turn_id: TurnId("t-1".into()),
        },
        result: StopOutcome::Applied,
    };
    assert_eq!(
        decode::<ScopedResult<StopTurn, StopOutcome>>(
            &encode(&scoped, MESSAGE_BYTES).unwrap(),
            MESSAGE_BYTES
        )
        .unwrap(),
        scoped
    );

    // Control requests reject zero IDs and fit CONTROL_BYTES.
    let close_call = Call {
        id: 11,
        request: Request::WatchClose(WatchCloseParams {
            watch_id: WatchId(4),
        }),
    };
    assert_eq!(close_call.request.validate(caps), Ok(()));
    assert_eq!(
        decode::<Call>(&encode(&close_call, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
        close_call
    );
    assert_eq!(
        Request::WatchClose(WatchCloseParams {
            watch_id: WatchId(0),
        })
        .validate(caps),
        Err(Error::InvalidRequest)
    );
    let cancel_call = Call {
        id: 12,
        request: Request::CallCancel(CallCancelParams { id: 9 }),
    };
    assert_eq!(cancel_call.request.validate(caps), Ok(()));
    assert_eq!(
        decode::<Call>(&encode(&cancel_call, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
        cancel_call
    );
    assert_eq!(
        Request::CallCancel(CallCancelParams { id: 0 }).validate(caps),
        Err(Error::InvalidRequest)
    );

    // Range read and validation
    let range = RangeRead {
        query: RangeQuery {
            workspace_id: WorkspaceId("ws-1".into()),
            session_id: SessionId("s-1".into()),
            id: TurnId("t-1".into()),
            version: Revision(2),
            field: FieldTarget::BlockDetail {
                item_index: 1,
                sub_field: BlockSubField::Output,
            },
        },
        range: RangeWindow {
            start: RangeStart::Offset(0),
            bytes: 256,
            rows: Some(16),
        },
    };
    let read_call = Call {
        id: 13,
        request: Request::Read(Read::Range(range.clone())),
    };
    assert_eq!(read_call.request.validate(caps), Ok(()));
    assert_eq!(
        decode::<Call>(&encode(&read_call, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        read_call
    );
    let mut bad_range = range.clone();
    bad_range.range.bytes = 0;
    assert_eq!(bad_range.validate(caps), Err(Error::InvalidRequest));
    let ok_res = RangeResult {
        scope_id: ScopeId(3),
        id: TurnId("t-1".into()),
        version: Revision(2),
        start: 0,
        data: "hi".into(),
        next: Some(RangeStart::Offset(2)),
    };
    assert_eq!(ok_res.validate(13, &range.range), Ok(()));
    let stalled_res = RangeResult {
        next: Some(RangeStart::Offset(0)),
        ..ok_res
    };
    assert_eq!(stalled_res.validate(13, &range.range), Err(Error::Gap));

    // Position::Head, Around, Watch.replace, AnchorStatus
    let history = Query::History {
        workspace_id: WorkspaceId("ws-1".into()),
        session_id: SessionId("s-1".into()),
        projection: Projection::Turns,
    };
    assert_eq!(
        Watch {
            query: history.clone(),
            window: Window {
                at: Position::Head,
                rows: 4,
                bytes: 4096,
            },
            push: None,
            replace: Some(WatchId(2)),
        }
        .validate(caps),
        Ok(())
    );
    assert_eq!(
        Watch {
            query: history.clone(),
            window: Window {
                at: Position::Around(TurnId("t-2".into())),
                rows: 4,
                bytes: 4096,
            },
            push: None,
            replace: Some(WatchId(0)),
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );
    let mut missing_page = sample_page(1, vec![], None, None);
    missing_page.info.anchor = Some(AnchorStatus::Missing {
        neighbor: Some(TurnId("t-1".into())),
    });
    assert_eq!(
        validate_page(
            &missing_page,
            &Window {
                at: Position::Around(TurnId("t-2".into())),
                rows: 4,
                bytes: 4096,
            }
        ),
        Ok(())
    );
    let head_bad = sample_page(1, vec![sample_message("t1", "a")], Some("b"), None);
    assert_eq!(
        validate_page(
            &head_bad,
            &Window {
                at: Position::Head,
                rows: 4,
                bytes: 4096,
            }
        ),
        Err(Error::Gap)
    );
    assert_eq!(
        PageRequest {
            query: Query::Badge {
                workspace_id: WorkspaceId("ws-1".into()),
            },
            window: Window {
                at: Position::Head,
                rows: 1,
                bytes: 4096,
            },
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );

    // RefreshResult round-trips both Unchanged and Snapshot cleanly.
    let unchanged = RefreshResult::Unchanged {
        scope_id: ScopeId(3),
        revision: Revision(9),
    };
    assert_eq!(
        decode::<RefreshResult>(&encode(&unchanged, CONTROL_BYTES).unwrap(), CONTROL_BYTES)
            .unwrap(),
        unchanged
    );
    let snap = RefreshResult::Snapshot(Snapshot {
        scope_id: ScopeId(3),
        push: None,
        page: sample_page(9, vec![sample_message("t1", "ok")], None, None),
    });
    assert_eq!(
        decode::<RefreshResult>(&encode(&snap, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        snap
    );

    // Change::Closed and Change::ReplaceRow
    let closed = Notice::Changed(Changed {
        watch_id: WatchId(4),
        seq: 2,
        change: Change::Closed,
    });
    assert_eq!(
        decode::<Notice>(&encode(&closed, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
        closed
    );
    let row_page = sample_page(2, vec![sample_message("t1", "new")], None, None);
    let replace_row = Notice::Changed(Changed {
        watch_id: WatchId(4),
        seq: 3,
        change: Change::ReplaceRow {
            base: Revision(1),
            revision: Revision(2),
            id: TurnId("t1".into()),
            item: Box::new(sample_message("t1", "new")),
            info: row_page.info,
        },
    });
    assert_eq!(
        decode::<Notice>(&encode(&replace_row, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        replace_row
    );

    // TurnSummaryDetail + PointQuery variants
    let detail = RowDetail::Turn(Box::new(TurnSummaryDetail {
        role: "assistant".into(),
        user_turn_id: Some("u1".into()),
        finished: true,
        item_count: 3,
        author_kind: Some("agent".into()),
        input_tokens: Some(100),
        output_tokens: Some(40),
        cache_read_input_tokens: Some(80),
        cache_creation_input_tokens: Some(15),
        reasoning_output_tokens: Some(25),
        file_diff_count: 1,
        file_diff_add: 10,
        file_diff_del: 2,
        has_turn_metadata: true,
        ..TurnSummaryDetail::default()
    }));
    assert_eq!(
        decode::<RowDetail>(&encode(&detail, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        detail
    );
    let order = PointQuery::TurnOrder {
        workspace_id: WorkspaceId("ws-1".into()),
        session_id: SessionId("s-1".into()),
        left: TurnId("t1".into()),
        right: TurnId("t2".into()),
    };
    assert_eq!(order.validate(caps), Ok(()));
    assert_eq!(
        decode::<PointQuery>(&encode(&order, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
        order
    );
    let facts = PointQuery::SessionFacts {
        workspace_id: WorkspaceId("ws-1".into()),
        session_id: SessionId("s-1".into()),
    };
    assert_eq!(facts.validate(caps), Ok(()));
    assert_eq!(
        decode::<PointQuery>(&encode(&facts, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
        facts
    );
    let facts_res = SessionFactsResult {
        session_id: SessionId("s-1".into()),
        turn_count: 42,
        last_turn_id: Some(TurnId("t42".into())),
        last_user_turn_id: None,
        active_turn_id: None,
        latest_goal: Some("ship phase 1b".into()),
        latest_proposed_plan: None,
        pending_permission_ids: vec!["perm-1".into()],
        scheduled_task_refs: vec![],
        edited_file_count: 3,
        sync: Sync::Local,
        coverage: Coverage::Limited,
        coverage_reason: Some("window".into()),
    };
    assert_eq!(
        decode::<SessionFactsResult>(&encode(&facts_res, CONTROL_BYTES).unwrap(), CONTROL_BYTES)
            .unwrap(),
        facts_res
    );
    let order_res = TurnOrderResult {
        ordering: TurnOrdering::Before,
    };
    assert_eq!(
        decode::<TurnOrderResult>(&encode(&order_res, CONTROL_BYTES).unwrap(), CONTROL_BYTES)
            .unwrap(),
        order_res
    );
}

#[test]
fn navigation_query_and_row_details_round_trip_and_validate_bounds() {
    let caps = submit_caps();

    // Active query with omitted filters vs explicit empty filter arrays (Views §3.1)
    let active = Query::Navigation {
        workspace_id: WorkspaceId("ws-1".into()),
        list: Box::new(NavigationList::Active {
            scope: NavigationScope::Mine,
            owners: None,
            machines: Some(vec![]),
            projects: Some(vec!["repo:lody/app".into()]),
            group_by: NavigationGroupBy::LocalTime,
            zone: "Asia/Shanghai".into(),
            search: Some("router".into()),
        }),
        part: Box::new(NavigationPart::Roots {
            group: "date:today".into(),
            layout: 42,
        }),
    };
    let encoded = encode(&active, MESSAGE_BYTES).unwrap();
    let val: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(val["kind"], "navigation");
    assert_eq!(val["list"]["kind"], "active");
    assert_eq!(val["list"]["scope"], "mine");
    assert_eq!(val["list"]["groupBy"], "localTime");
    assert!(val["list"].get("owners").is_none());
    assert_eq!(val["list"]["machines"], serde_json::json!([]));
    assert_eq!(val["part"]["kind"], "roots");
    assert_eq!(val["part"]["layout"], 42);
    assert_eq!(decode::<Query>(&encoded, MESSAGE_BYTES).unwrap(), active);
    assert_eq!(
        PageRequest {
            query: active.clone(),
            window: Window::tail(NAVIGATION_DEFAULT_PAGE_LIMIT, MESSAGE_BYTES),
        }
        .validate(caps),
        Ok(())
    );

    // Archive query + Locate singleton validation
    let locate = Query::Navigation {
        workspace_id: WorkspaceId("ws-1".into()),
        list: Box::new(NavigationList::Archive {
            scope: NavigationScope::Team,
            project_group: "all".into(),
            search: None,
            sort: ArchiveSort::UpdatedDesc,
        }),
        part: Box::new(NavigationPart::Locate {
            session_id: "s-1".into(),
            layout: Some(7),
        }),
    };
    let enc_loc = encode(&locate, MESSAGE_BYTES).unwrap();
    assert_eq!(decode::<Query>(&enc_loc, MESSAGE_BYTES).unwrap(), locate);
    assert_eq!(
        PageRequest {
            query: locate.clone(),
            window: Window::tail(1, MESSAGE_BYTES),
        }
        .validate(caps),
        Ok(())
    );
    for bad_window in [
        Window::tail(2, MESSAGE_BYTES),
        Window {
            at: Position::Head,
            rows: 1,
            bytes: MESSAGE_BYTES,
        },
    ] {
        assert_eq!(
            PageRequest {
                query: locate.clone(),
                window: bad_window,
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    // Reject Anchor/Around on Query::Navigation
    assert_eq!(
        PageRequest {
            query: active.clone(),
            window: Window {
                at: Position::Anchor(TurnId("t-1".into())),
                rows: 10,
                bytes: MESSAGE_BYTES,
            },
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );

    // Negative validation checks: filter count, empty strings, invalid zone, oversized search
    let too_many = (0..=NAVIGATION_MAX_FILTER_COUNT)
        .map(|i| format!("u-{i}"))
        .collect::<Vec<_>>();
    for bad_list in [
        NavigationList::Active {
            scope: NavigationScope::Mine,
            owners: Some(too_many),
            machines: None,
            projects: None,
            group_by: NavigationGroupBy::Status,
            zone: "UTC".into(),
            search: None,
        },
        NavigationList::Active {
            scope: NavigationScope::Mine,
            owners: None,
            machines: Some(vec!["  ".into()]),
            projects: None,
            group_by: NavigationGroupBy::Recent,
            zone: "UTC".into(),
            search: None,
        },
        NavigationList::Active {
            scope: NavigationScope::Team,
            owners: None,
            machines: None,
            projects: None,
            group_by: NavigationGroupBy::LocalTime,
            zone: "UTC; rm -rf /".into(),
            search: None,
        },
        NavigationList::Active {
            scope: NavigationScope::Team,
            owners: None,
            machines: None,
            projects: None,
            group_by: NavigationGroupBy::Project,
            zone: "UTC".into(),
            search: Some("x".repeat(NAVIGATION_MAX_SEARCH_BYTES + 1)),
        },
    ] {
        assert_eq!(bad_list.validate(), Err(Error::InvalidRequest));
    }
    for bad_part in [
        NavigationPart::Roots {
            group: " ".into(),
            layout: 1,
        },
        NavigationPart::Children {
            parent: "p\x001".into(),
            layout: 1,
        },
        NavigationPart::Locate {
            session_id: "s".repeat(NAVIGATION_MAX_KEY_BYTES + 1),
            layout: None,
        },
    ] {
        assert_eq!(bad_part.validate(), Err(Error::InvalidRequest));
    }

    // Reject unknown fields on NavigationList and NavigationPart
    assert_eq!(
        decode::<NavigationList>(
            br#"{"kind":"active","scope":"mine","groupBy":"status","zone":"UTC","extra":1}"#,
            MESSAGE_BYTES,
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        decode::<NavigationPart>(br#"{"kind":"groups","extra":true}"#, MESSAGE_BYTES,),
        Err(Error::InvalidRequest)
    );

    // RowDetail::NavGroup / NavSession / NavLocate round-trip without kind collision
    let nav_group = RowDetail::NavGroup(Box::new(NavGroupDetail {
        key: "focus".into(),
        kind: NavGroupKind::Focus,
        label: "Focus".into(),
        count: 3,
        count_kind: NavCountKind::Exact,
        collapsed_by_default: Some(false),
        machine_id: None,
        local_project_id: None,
        repo_full_name: None,
        pin_section_id: None,
        order_key: None,
        has_waiting_permission: Some(true),
        has_unread: Some(false),
        can_manage: Some(true),
    }));
    let enc_g = encode(&nav_group, MESSAGE_BYTES).unwrap();
    let val_g: serde_json::Value = serde_json::from_slice(&enc_g).unwrap();
    assert_eq!(val_g["kind"], "navGroup");
    assert_eq!(val_g["group"]["kind"], "focus");
    assert_eq!(val_g["group"]["countKind"], "exact");
    assert_eq!(
        decode::<RowDetail>(&enc_g, MESSAGE_BYTES).unwrap(),
        nav_group
    );

    let nav_session = RowDetail::NavSession(Box::new(NavSessionDetail {
        id: "s-1".into(),
        kind: NavSidebarItemKind::Github,
        title: "Ship nav".into(),
        group_key: "focus".into(),
        section_label: Some("Focus".into()),
        subtitle: None,
        repo_full_name: Some("lody/app".into()),
        repo_provider: Some(NavGitHostKind::Github),
        branch_name: Some("main".into()),
        machine_id: Some("m-1".into()),
        machine_name: Some("Mac".into()),
        local_project_id: None,
        history_backend: Some(NavHistoryBackend::Roost),
        latest_message_at: 1_767_225_660_000,
        opened_by_session_id: None,
        opener_root_session_id: None,
        opened_by_row_session_id: None,
        has_children: true,
        child_count: Some(2),
        child_count_kind: Some(NavCountKind::Exact),
        is_pinned: Some(false),
        follows_parent: Some(false),
        placeholder_for_id: None,
        placeholder_parent_row_id: None,
        order_key: Some("80".into()),
        snoozed_until: None,
        settled_at: None,
        focus_restored_at: None,
        last_read_at: Some(1_767_225_600_000),
        is_working: Some(false),
        has_unread_messages: Some(true),
        is_offline: Some(false),
        is_waiting_permission: Some(false),
        has_failed_turn: Some(false),
        delivery_stalled: Some(false),
        woken: Some(false),
        idle: Some(false),
        tab_summary: Some(NavTabSummary {
            count: 1,
            working_count: Some(1),
            ..NavTabSummary::default()
        }),
        folded_activity: Some(NavFoldedActivity {
            unread: 1,
            ..NavFoldedActivity::default()
        }),
        pr: Some(NavPrSummary {
            status: Some(NavPrStatus::Open),
            ci_state: Some(NavPrCiState::Success),
            readiness: Some(NavPrReadiness::Ready),
            number: Some(42),
            url: Some("https://github.com/lody/app/pull/42".into()),
        }),
        diff_stats: Some(NavDiffStats {
            added_lines: 120,
            deleted_lines: 15,
        }),
        owner: Some(NavOwner {
            id: Some("u-1".into()),
            name: Some("Alice".into()),
            image: None,
        }),
        is_worktree: Some(false),
        external_history_provider: Some(NavExternalHistoryProvider {
            agent_config_id: None,
            cli_type: "claude".into(),
            agent_type: "claude".into(),
        }),
        sharing: Some(NavSharingState {
            visibility: NavSharingVisibility::Private,
            access: Some(NavSharingAccess::Private),
            session_id: Some("s-1".into()),
            owner_user_id: Some("u-1".into()),
            member_user_ids: None,
            private_reason: Some(NavSharingPrivateReason::MachineAndProject),
            can_manage: true,
            machine_id: Some("m-1".into()),
            local_project_id: None,
            machine_name: Some("Mac".into()),
            project_name: None,
        }),
        project_group: Some(false),
        can_manage: Some(true),
        can_prefer: Some(true),
        read_only: Some(false),
    }));
    let enc_s = encode(&nav_session, MESSAGE_BYTES).unwrap();
    let val_s: serde_json::Value = serde_json::from_slice(&enc_s).unwrap();
    assert_eq!(val_s["kind"], "navSession");
    assert_eq!(val_s["session"]["kind"], "github");
    assert_eq!(val_s["session"]["pr"]["ciState"], "s");
    assert_eq!(val_s["session"]["pr"]["readiness"], "y");
    assert_eq!(
        val_s["session"]["sharing"]["privateReason"],
        "machine-and-project"
    );
    assert!(val_s["session"]["sharing"].get("localProjectId").is_some());
    assert!(val_s["session"]["sharing"]["localProjectId"].is_null());
    assert_eq!(
        decode::<RowDetail>(&enc_s, MESSAGE_BYTES).unwrap(),
        nav_session
    );

    let nav_locate = RowDetail::NavLocate(Box::new(NavLocateDetail {
        session_id: "s-1".into(),
        group_key: "focus".into(),
        parent_id: None,
        layout_revision: 99,
        is_placeholder: Some(false),
    }));
    let enc_l = encode(&nav_locate, MESSAGE_BYTES).unwrap();
    let val_l: serde_json::Value = serde_json::from_slice(&enc_l).unwrap();
    assert_eq!(val_l["kind"], "navLocate");
    assert!(val_l["locate"].get("parentId").is_some());
    assert!(val_l["locate"]["parentId"].is_null());
    assert_eq!(
        decode::<RowDetail>(&enc_l, MESSAGE_BYTES).unwrap(),
        nav_locate
    );
}

#[test]
fn submit_keeps_legacy_json_compat_and_validates_run_config_and_create_session() {
    let legacy_json = serde_json::json!({
        "target": { "workspaceId": "ws-1", "sessionId": "s-1", "machineId": "m-1" },
        "inputId": "in-1",
        "text": "hello",
        "mode": "send"
    });
    let parsed: Submit = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(parsed.run_config, None);
    assert_eq!(parsed.create_session, None);
    assert_eq!(parsed.validate(submit_caps()), Ok(()));
    let serialized = serde_json::to_value(&parsed).unwrap();
    assert!(serialized.get("runConfig").is_none());
    assert!(serialized.get("createSession").is_none());

    let mut with_opts = parsed;
    with_opts.run_config = Some(TurnRunConfig {
        model_id: Some("m-1".into()),
        mode_id: Some("plan".into()),
        agent_role_id: Some(Some("role-1".into())),
        agent_role_revision: Some(2),
        ..TurnRunConfig::default()
    });
    with_opts.create_session = Some(CreateSessionParams {
        source: CreateSessionSource::Project {
            project_id: lody_ports::LocalProjectId("proj-1".into()),
        },
        title: Some("First turn".into()),
        base_branch: Some("main".into()),
        use_worktree: None,
    });
    assert_eq!(with_opts.validate(submit_caps()), Ok(()));
    let wire = serde_json::to_value(&with_opts).unwrap();
    assert_eq!(
        serde_json::from_value::<Submit>(wire.clone()).unwrap(),
        with_opts
    );

    let mut forged = wire;
    forged["runConfig"]["agentRoleSnapshot"] = serde_json::json!({ "evil": true });
    assert!(serde_json::from_value::<Submit>(forged).is_err());
}

#[test]
fn phase3e_queries_and_row_details_round_trip_and_validate() {
    let caps = submit_caps();

    // RuntimeState singleton validation + round-trip
    let rt_q = Query::RuntimeState {
        workspace_id: WorkspaceId("ws-1".into()),
    };
    assert_eq!(
        decode::<Query>(&encode(&rt_q, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        rt_q
    );
    assert_eq!(
        PageRequest {
            query: rt_q.clone(),
            window: Window::tail(1, MESSAGE_BYTES),
        }
        .validate(caps),
        Ok(())
    );
    for bad_window in [
        Window::tail(2, MESSAGE_BYTES),
        Window {
            at: Position::Head,
            rows: 1,
            bytes: MESSAGE_BYTES,
        },
    ] {
        assert_eq!(
            PageRequest {
                query: rt_q.clone(),
                window: bad_window,
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    // Interactions query validation + round-trip
    let int_q = Query::Interactions {
        workspace_id: WorkspaceId("ws-1".into()),
        session_id: SessionId("s-1".into()),
    };
    assert_eq!(
        decode::<Query>(&encode(&int_q, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        int_q
    );
    assert_eq!(
        PageRequest {
            query: int_q.clone(),
            window: Window::tail(16, MESSAGE_BYTES),
        }
        .validate(caps),
        Ok(())
    );
    assert_eq!(
        PageRequest {
            query: Query::Interactions {
                workspace_id: WorkspaceId("ws-1".into()),
                session_id: SessionId("  ".into()),
            },
            window: Window::tail(1, MESSAGE_BYTES),
        }
        .validate(caps),
        Err(Error::InvalidRequest)
    );

    // MachineFlock family filter validation + bounds
    let mf_q = Query::MachineFlock {
        workspace_id: WorkspaceId("ws-1".into()),
        machine_id: MachineId("m-1".into()),
        families: Some(vec!["agentConfig".into(), "localProject".into()]),
    };
    assert_eq!(
        decode::<Query>(&encode(&mf_q, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
        mf_q
    );
    assert_eq!(
        PageRequest {
            query: mf_q,
            window: Window::tail(32, MESSAGE_BYTES),
        }
        .validate(caps),
        Ok(())
    );
    let too_many_families = (0..=MAX_MACHINE_FLOCK_FAMILIES)
        .map(|i| format!("f-{i}"))
        .collect::<Vec<_>>();
    for bad_families in [
        too_many_families,
        vec!["agentConfig".into(), "agentConfig".into()],
        vec!["a".repeat(MAX_MACHINE_FLOCK_FAMILY_BYTES + 1)],
        vec!["  ".into()],
    ] {
        assert_eq!(
            PageRequest {
                query: Query::MachineFlock {
                    workspace_id: WorkspaceId("ws-1".into()),
                    machine_id: MachineId("m-1".into()),
                    families: Some(bad_families),
                },
                window: Window::tail(10, MESSAGE_BYTES),
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    // WorkspaceCatalog, Schedules, Bots queries
    for q in [
        Query::WorkspaceCatalog {
            workspace_id: WorkspaceId("ws-1".into()),
        },
        Query::Schedules {
            workspace_id: WorkspaceId("ws-1".into()),
        },
        Query::Bots {
            workspace_id: WorkspaceId("ws-1".into()),
        },
    ] {
        assert_eq!(
            decode::<Query>(&encode(&q, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
            q
        );
        assert_eq!(
            PageRequest {
                query: q,
                window: Window::tail(16, MESSAGE_BYTES),
            }
            .validate(caps),
            Ok(())
        );
    }

    // All 6 new RowDetail variants round-trip without serde tag collision.
    let details = [
        RowDetail::RuntimeState(Box::new(RuntimeStateRow {
            agent: RuntimeAgentPhase::Running,
            access: RuntimeAccessState::Owner,
            meta: RuntimeMetaState::Ready,
            permissions: RuntimePermissionState::ReadWrite,
            cloud: RuntimeCloudState::NotApplicable,
        })),
        RowDetail::Interaction(Box::new(InteractionRow {
            request_id: "req-1".into(),
            binding_token: "bt_0123456789abcdef".into(),
            turn_id: Some("asst-1".into()),
            title: Some("Approve command".into()),
            kind: Some("execute".into()),
            options: vec![InteractionOptionRow {
                option_id: "allow_once".into(),
                name: "Allow once".into(),
                kind: "allow_once".into(),
            }],
            requested_at_ms: 1_767_225_600_000,
            deadline_ms: Some(1_767_225_660_000),
            context_complete: true,
            tool_call: None,
        })),
        RowDetail::WorkspaceCatalog(Box::new(WorkspaceCatalogRow::McpServer {
            id: "mcp-1".into(),
            name: "Docs".into(),
            description: Some("Read docs".into()),
            enabled_by_default: true,
            revision_hash: "a".repeat(64),
            can_edit: true,
            can_delete: true,
        })),
        RowDetail::MachineFlock(Box::new(MachineFlockRow::AgentConfig {
            id: "cfg-1".into(),
            machine_id: MachineId("m-1".into()),
            name: "Claude".into(),
            agent_type: "claude".into(),
            cli_type: "claude".into(),
            model_id: Some("sonnet".into()),
            mode_id: Some("plan".into()),
            enabled: true,
            has_auth: true,
            capability_flags: vec!["stream".into()],
            updated_at_ms: 100,
            revision: 3,
        })),
        RowDetail::Schedule(Box::new(ScheduleRow {
            schedule_id: "sched-1".into(),
            title: "Daily summary".into(),
            machine_id: MachineId("m-1".into()),
            owner_id: "u-1".into(),
            enabled: true,
            status: "scheduled".into(),
            trigger_kind: "cron".into(),
            time_zone: Some("UTC".into()),
            next_run_at_ms: Some(200),
            last_run_at_ms: None,
            last_run_status: None,
            destination_session_id: Some(SessionId("s-1".into())),
            content_revision: 1,
            activation_id: "act-1".into(),
            definition_fingerprint: "fp-1".into(),
            updated_at_ms: 150,
        })),
        RowDetail::Bot(Box::new(BotRow {
            id: "bot-1".into(),
            bot_kind: BotKind::Primary,
            visibility: BotVisibility::Workspace,
            owner_user_id: "u-1".into(),
            name: "Lody".into(),
            description: Some("Primary assistant".into()),
            machine_id: MachineId("m-1".into()),
            is_owner: true,
            can_direct_chat: true,
            can_manage: true,
            session_status: BotSessionStatus::Idle,
            active_session_id: Some(SessionId("s-bot".into())),
            has_avatar: false,
            has_memory: true,
            has_run_config: true,
            mcp_server_count: 2,
            skill_count: 4,
            work_items: vec![BotWorkItemSummary {
                id: "wi-1".into(),
                status: "open".into(),
                updated_at_ms: 300,
                title: Some("Review PR".into()),
            }],
            created_at_ms: 100,
            updated_at_ms: 300,
            revision: 5,
        })),
    ];
    for detail in details {
        let encoded = encode(&detail, MESSAGE_BYTES).unwrap();
        assert_eq!(
            decode::<RowDetail>(&encoded, MESSAGE_BYTES).unwrap(),
            detail
        );
    }
}
