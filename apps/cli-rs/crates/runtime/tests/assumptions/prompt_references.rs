use super::*;
use lody_ports::{LocalImageSource, PrepareAttachmentRequest, PrepareLocalImageRequest};

fn append_loro_user_turn_doc_update(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    user_id: &str,
    prompt: &str,
    input_blocks: &[Value],
) {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText};

    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    let doc = LoroDoc::new();
    if let Ok(existing) = hub.export_room_delta(ws, &room, None)
        && let Some(DataPlaneDelta::DocUpdate { data_base64 }) = existing.payload
    {
        let bytes = STANDARD.decode(data_base64).expect("decode existing delta");
        doc.import(&bytes).expect("import existing loro snapshot");
    }

    let session_map = doc.get_map("session");
    session_map.insert("id", sid).expect("session id");
    let history = doc.get_list("history");
    let turn_map = history.push_container(LoroMap::new()).expect("turn map");
    turn_map.insert("id", turn_id).expect("id");
    turn_map.insert("role", "user").expect("role");
    turn_map.insert("userId", user_id).expect("userId");
    turn_map
        .insert("timestamp", "2026-01-01T00:00:00.000Z")
        .expect("timestamp");
    turn_map.insert("status", "pending").expect("status");
    turn_map.insert("finished", true).expect("finished");

    let items = turn_map
        .insert_container("items", LoroList::new())
        .expect("items");
    if !prompt.is_empty() {
        let item_map = items.push_container(LoroMap::new()).expect("text item");
        item_map.insert("type", "text").expect("type");
        let text = item_map
            .insert_container("text", LoroText::new())
            .expect("text container");
        text.insert(0, prompt).expect("insert text");
    }

    let cfg = turn_map
        .insert_container("inputConfig", LoroMap::new())
        .expect("inputConfig");
    cfg.insert("prompt", prompt).expect("prompt");
    cfg.insert("cliType", "custom").expect("cliType");
    cfg.insert("agentType", "mock-d10").expect("agentType");
    cfg.insert("agentConfigId", "cfg-d10")
        .expect("agentConfigId");
    cfg.insert("modelId", "v2-pro").expect("modelId");
    cfg.insert("modeId", "agent").expect("modeId");
    let blocks_json = serde_json::to_string(input_blocks).expect("serialize blocks");
    let loro_blocks: loro::LoroValue =
        serde_json::from_str(&blocks_json).expect("convert blocks to LoroValue");
    cfg.insert("inputBlocks", loro_blocks).expect("inputBlocks");
    doc.commit();

    let bytes = doc
        .export(ExportMode::Snapshot)
        .expect("export loro snapshot");
    hub.import_room_delta(
        ws,
        &room,
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(bytes),
        },
    )
    .expect("import loro user turn");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(
            &["m", &format!("session-{sid}"), "latestUserMsgId"],
            &json!(turn_id),
        )],
    )
    .expect("update latestUserMsgId in Meta");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_and_roost_dispatch_align_references_local_images_attachments_and_continuation() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    let temp = tempfile::tempdir().expect("temp dir");
    let ws = WorkspaceId("ws_d10_e2e".to_string());
    let mid = MachineId("m_rec".to_string());
    let sid_loro = "s_d10_loro";
    let sid_roost = "s_d10_roost";
    let owner_uid = "u_host";

    let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "11111111-1111-4111-8111-222222222201",
                "config": {
                    "id": "cfg-d10",
                    "machineId": mid.0,
                    "name": "Mock D10",
                    "cliType": "custom",
                    "agentType": "mock-d10",
                    "customAcp": {
                        "command": "/opt/lody-test/mock-d10",
                        "args": ["--acp"],
                    },
                    "env": {},
                },
            }),
        )
        .expect("save agent config");
    assert_eq!(saved["ok"], true);

    let machine_key = format!("machine-{}", mid.0);
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["m", &machine_key, "ownerUserId"], &json!(owner_uid)),
            (&["e", &format!("session-{sid_loro}")], &json!(true)),
            (
                &["m", &format!("session-{sid_loro}")],
                &json!({
                    "id": sid_loro,
                    "machineId": mid.0,
                    "userId": owner_uid,
                    "cliType": "custom",
                    "agentType": "mock-d10",
                    "agentConfigId": "cfg-d10",
                    "historyBackend": "loro",
                }),
            ),
            (&["e", &format!("session-{sid_roost}")], &json!(true)),
            (
                &["m", &format!("session-{sid_roost}")],
                &json!({
                    "id": sid_roost,
                    "machineId": mid.0,
                    "userId": owner_uid,
                    "cliType": "custom",
                    "agentType": "mock-d10",
                    "agentConfigId": "cfg-d10",
                    "historyBackend": "roost",
                }),
            ),
        ],
    )
    .expect("seed machine owner and session metas");

    let acp = Arc::new(RecordingAcpState::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime = runtime
        .with_data_dir(temp.path().to_path_buf())
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let att_port = runtime
        .session_attachments()
        .expect("runtime attachment port");

    // 68-byte PNG bytes
    let mut png_68 = vec![0x89u8, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];
    png_68.resize(68, 0x55);
    let prepared_loro_img = att_port
        .prepare_local_image(&PrepareLocalImageRequest {
            workspace_id: ws.clone(),
            session_id: SessionId(sid_loro.to_string()),
            image_id: "img-loro-68-0001".to_string(),
            source: LocalImageSource::Base64 {
                base64: STANDARD.encode(&png_68),
            },
            file_name: "屏幕截图.png".to_string(),
            mime_type: "image/png".to_string(),
        })
        .expect("prepare loro local image");
    let prepared_roost_img = att_port
        .prepare_local_image(&PrepareLocalImageRequest {
            workspace_id: ws.clone(),
            session_id: SessionId(sid_roost.to_string()),
            image_id: "img-roost-68-001".to_string(),
            source: LocalImageSource::Base64 {
                base64: STANDARD.encode(&png_68),
            },
            file_name: "标注图.png".to_string(),
            mime_type: "image/png".to_string(),
        })
        .expect("prepare roost local image");

    // Two distinct-byte Chinese files sharing identical basename "报告.txt".
    let dir_a = temp.path().join("src-a");
    let dir_b = temp.path().join("src-b");
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b).unwrap();
    let f1 = dir_a.join("报告.txt");
    let f2 = dir_b.join("报告.txt");
    std::fs::write(&f1, b"loro-chinese-file-1").unwrap();
    std::fs::write(&f2, b"loro-chinese-file-two-distinct").unwrap();
    let att_1 = att_port
        .prepare_attachment(&PrepareAttachmentRequest {
            workspace_id: ws.clone(),
            session_id: SessionId(sid_loro.to_string()),
            path: f1,
            kind: "file".to_string(),
            file_name: "报告.txt".to_string(),
            mime_type: "text/plain".to_string(),
        })
        .expect("prepare att 1");
    let att_2 = att_port
        .prepare_attachment(&PrepareAttachmentRequest {
            workspace_id: ws.clone(),
            session_id: SessionId(sid_loro.to_string()),
            path: f2,
            kind: "file".to_string(),
            file_name: "报告.txt".to_string(),
            mime_type: "text/plain".to_string(),
        })
        .expect("prepare att 2");

    // 1) Loro Turn 1: comment_reference ONLY (empty prompt must still send formatted reference to ACP).
    let turn1_blocks = vec![json!({
        "type": "comment_reference",
        "path": "src/main.rs",
        "lineNumber": 12,
        "side": "additions",
        "commentBody": "Keep this check",
        "authorName": "alice",
    })];
    let p1 = acp.prompt_blocks_notify.subscribe_next();
    append_loro_user_turn_doc_update(
        &hub,
        &ws,
        sid_loro,
        "turn-loro-comment-only",
        owner_uid,
        "",
        &turn1_blocks,
    );
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_loro = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(3), p1)
        .await
        .expect("loro comment-only reached ACP");
    {
        let recorded = acp.prompt_blocks.lock().expect("prompt_blocks");
        assert_eq!(recorded.len(), 1);
        assert_eq!(
            recorded[0],
            vec![AcpPromptBlock::Text {
                text: "<comment-reference path=\"src/main.rs\" line=\"12\" side=\"additions\">\n@alice:\nKeep this check\n</comment-reference>".to_string(),
            }]
        );
    }
    sink_loro.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    // Wait for Turn 1 status in Loro to become handled before submitting Turn 2.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let meta = hub.read_session_meta_entry(&ws, sid_loro).ok().flatten();
            if meta.and_then(|m| m.last_handled_user_msg_id).as_deref()
                == Some("turn-loro-comment-only")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("turn 1 handled in Loro");

    // Verify stored Loro history entry kept structured comment_reference intact.
    let hist_1 = hub
        .read_loro_session_history_entries(&ws, sid_loro)
        .expect("read loro entries");
    let stored_t1 = hist_1
        .iter()
        .find(|e| e["id"] == "turn-loro-comment-only")
        .expect("stored turn 1");
    assert_eq!(
        stored_t1["inputConfig"]["inputBlocks"][0]["type"],
        "comment_reference"
    );

    // 2) Loro Turn 2: transport=local missing snapshot must fail explicitly (NOT send text-only & NOT mark handled).
    append_loro_user_turn_doc_update(
        &hub,
        &ws,
        sid_loro,
        "turn-loro-missing-img",
        owner_uid,
        "do not send text alone",
        &[
            json!({
                "type": "image",
                "imageId": "missing-local-img",
                "localImageId": "missing-local-img",
                "machineId": mid.0,
                "transport": "local",
                "mimeType": "image/png",
            }),
            json!({ "type": "text", "text": "do not send text alone" }),
        ],
    );
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_loro}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let entries = hub
                .read_loro_session_history_entries(&ws, sid_loro)
                .unwrap_or_default();
            let entry_failed = entries
                .iter()
                .find(|e| e["id"] == "turn-loro-missing-img")
                .and_then(|e| e["status"].as_str())
                == Some("failed");
            let meta_failed = hub
                .flock_get_value(
                    &ws,
                    &DataPlaneRoom::Meta,
                    &["m", &format!("session-{sid_loro}"), "lastFailedUserMsgId"],
                )
                .ok()
                .flatten()
                == Some(json!("turn-loro-missing-img"));
            if entry_failed && meta_failed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("missing transport=local image turn must transition to failed");
    assert_eq!(
        acp.prompt_blocks.lock().expect("prompt_blocks").len(),
        1,
        "missing transport=local image must never invoke ACP send_prompt_blocks"
    );
    assert_eq!(
        hub.flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["m", &format!("session-{sid_loro}"), "lastFailedUserMsgId"],
        )
        .expect("read lastFailedUserMsgId"),
        Some(json!("turn-loro-missing-img")),
        "failed local image turn must set lastFailedUserMsgId"
    );

    // 3) Loro Turn 3: 68B PNG local image + 2 Chinese same-name attachments + visual annotation + user text.
    let p3 = acp.prompt_blocks_notify.subscribe_next();
    append_loro_user_turn_doc_update(
        &hub,
        &ws,
        sid_loro,
        "turn-loro-mixed",
        owner_uid,
        "inspect all",
        &[
            serde_json::to_value(&att_1).unwrap(),
            serde_json::to_value(&att_2).unwrap(),
            json!({
                "type": "image",
                "imageId": prepared_loro_img.image_id,
                "localImageId": prepared_loro_img.local_image_id,
                "machineId": prepared_loro_img.machine_id,
                "transport": "local",
                "mimeType": "image/png",
                "fileName": "屏幕截图.png",
                "storageSessionId": sid_loro,
            }),
            json!({
                "type": "visual_annotation_reference",
                "body": "Fix alignment",
                "anchor": {
                    "page": { "url": "http://localhost/?a=1&b=2", "pathname": "/ui" },
                    "target": { "selector": ".btn", "tag": "button", "text": "Go" },
                    "click": { "viewportXRatio": 0.4, "viewportYRatio": 0.6 },
                    "context": { "nearbyText": ["Top"] }
                }
            }),
            json!({ "type": "text", "text": "inspect all" }),
        ],
    );
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_loro}"),
        },
    );
    let sink_loro_2 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(3), p3)
        .await
        .expect("loro mixed turn reached ACP");
    {
        let recorded = acp.prompt_blocks.lock().expect("prompt_blocks");
        assert_eq!(recorded.len(), 2);
        let blocks = &recorded[1];
        assert_eq!(
            blocks.len(),
            5,
            "expected 2 att links + img + img link + text: {blocks:?}"
        );
        assert!(
            matches!(blocks[0], AcpPromptBlock::ResourceLink { ref name, .. } if name == "报告.txt")
        );
        assert!(
            matches!(blocks[1], AcpPromptBlock::ResourceLink { ref name, .. } if name == "报告.txt")
        );
        assert_ne!(blocks[0], blocks[1]);
        assert_eq!(
            blocks[2],
            AcpPromptBlock::Image {
                data: STANDARD.encode(&png_68),
                mime_type: "image/png".to_string(),
            }
        );
        assert!(matches!(
            blocks[3],
            AcpPromptBlock::ResourceLink { ref name, size: Some(68), .. } if name == "屏幕截图.png"
        ));
        assert_eq!(
            blocks[4],
            AcpPromptBlock::Text {
                text: "<visual-annotation-reference url=\"http://localhost/?a=1&amp;b=2\" pathname=\"/ui\" selector=\".btn\" tag=\"button\" viewport-x-ratio=\"0.4\" viewport-y-ratio=\"0.6\">\n@Reviewer:\nFix alignment\n\nTarget text: Go\n\nNearby text:\n- Top\n</visual-annotation-reference>\n\ninspect all".to_string(),
            }
        );
    }
    sink_loro_2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let meta = hub.read_session_meta_entry(&ws, sid_loro).ok().flatten();
            if meta.and_then(|m| m.last_handled_user_msg_id).as_deref() == Some("turn-loro-mixed") {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("turn 3 handled");

    // 4) Continuation after interruption sends ONLY `continue` (no prior image/attachments/refs).
    let p_cont = acp.prompt_blocks_notify.subscribe_next();
    hub.mutate_loro_session_doc(
        &ws,
        sid_loro,
        false,
        &LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id: "turn-loro-mixed".to_string(),
            continuation_turn_id: "cont-loro-3".to_string(),
            user_id: Some(owner_uid.to_string()),
            text: "continue".to_string(),
            timestamp: "2026-01-01T00:00:02.000Z".to_string(),
        },
    )
    .expect("append continuation turn");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &["m", &format!("session-{sid_loro}"), "latestUserMsgId"],
            &json!("cont-loro-3"),
        )],
    )
    .expect("update latestUserMsgId for continuation");
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_loro}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), p_cont)
        .await
        .expect("continuation reached ACP");
    {
        let recorded = acp.prompt_blocks.lock().expect("prompt_blocks");
        assert_eq!(recorded.len(), 3);
        assert_eq!(
            recorded[2],
            vec![AcpPromptBlock::Text {
                text: "continue".to_string(),
            }]
        );
    }
    sink_loro_2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    // 5) Roost backend session with mixed comment_reference + visual_annotation_reference + 68B PNG local image + text.
    let p_roost = acp.prompt_blocks_notify.subscribe_next();
    let roost_entry = json!({
        "id": "turn-roost-1",
        "role": "user",
        "userId": owner_uid,
        "status": "pending",
        "finished": true,
        "timestamp": "2026-01-01T00:00:03.000Z",
        "items": [{ "type": "text", "text": "roost inspect" }],
        "inputConfig": {
            "prompt": "roost inspect",
            "cliType": "custom",
            "agentType": "mock-d10",
            "agentConfigId": "cfg-d10",
            "inputBlocks": [
                {
                    "type": "visual_annotation_reference",
                    "authorName": "bob",
                    "body": "Roost visual",
                    "anchor": {
                        "page": { "url": "http://localhost", "pathname": "/r" },
                        "target": { "selector": "#id", "tag": "div" },
                        "click": { "viewportXRatio": 0.1, "viewportYRatio": 0.2 },
                        "context": {}
                    }
                },
                {
                    "type": "image",
                    "imageId": prepared_roost_img.image_id,
                    "localImageId": prepared_roost_img.local_image_id,
                    "machineId": prepared_roost_img.machine_id,
                    "transport": "local",
                    "mimeType": "image/png",
                    "fileName": "标注图.png",
                    "storageSessionId": sid_roost,
                },
                {
                    "type": "comment_reference",
                    "path": "lib.rs",
                    "lineNumber": 7,
                    "side": "LEFT",
                    "commentBody": "Roost comment",
                    "authorName": "eve",
                },
                { "type": "text", "text": "roost inspect" }
            ]
        }
    });
    hub.roost_append_raw_entry(&ws, sid_roost, &roost_entry)
        .expect("append roost entry");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &["m", &format!("session-{sid_roost}"), "latestUserMsgId"],
            &json!("turn-roost-1"),
        )],
    )
    .expect("update latestUserMsgId for roost");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_roost = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(3), p_roost)
        .await
        .expect("roost turn reached ACP");
    {
        let recorded = acp.prompt_blocks.lock().expect("prompt_blocks");
        assert_eq!(recorded.len(), 4);
        let blocks = &recorded[3];
        assert_eq!(blocks.len(), 3);
        assert_eq!(
            blocks[0],
            AcpPromptBlock::Image {
                data: STANDARD.encode(&png_68),
                mime_type: "image/png".to_string(),
            }
        );
        assert!(matches!(
            blocks[1],
            AcpPromptBlock::ResourceLink { ref name, size: Some(68), .. } if name == "标注图.png"
        ));
        assert_eq!(
            blocks[2],
            AcpPromptBlock::Text {
                text: "<comment-reference path=\"lib.rs\" line=\"7\" side=\"LEFT\">\n@eve:\nRoost comment\n</comment-reference>\n\n<visual-annotation-reference url=\"http://localhost\" pathname=\"/r\" selector=\"#id\" tag=\"div\" viewport-x-ratio=\"0.1\" viewport-y-ratio=\"0.2\">\n@bob:\nRoost visual\n</visual-annotation-reference>\n\nroost inspect".to_string(),
            }
        );
    }
    let stored_roost = hub
        .roost_read_raw_entries(&ws, sid_roost)
        .expect("read roost entries");
    assert_eq!(
        stored_roost[0]["inputConfig"]["inputBlocks"][0]["type"],
        "visual_annotation_reference"
    );

    sink_roost.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    runtime.shutdown().await;
}
