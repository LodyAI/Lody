use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_edit_and_resend_signs_replacement_and_mounts_selected_mcp() {
    for backend in ["loro", "roost"] {
        let fx = builtin_fixture();
        configure_encrypted_workspace(&fx, true);

        // First prove an unsigned synced turn in an encrypted workspace does NOT mount docs-mcp.
        let unsigned_sid = format!("sess-unsigned-{backend}");
        seed(&fx, &unsigned_sid, backend);
        if backend == "roost" {
            fx.hub
                .roost_upsert_raw_entry(
                    &fx.ws,
                    &unsigned_sid,
                    &json!({
                        "id": "u-unsigned",
                        "role": "user",
                        "status": "pending",
                        "userId": USER,
                        "inputConfig": { "prompt": "unsigned", "mcpServerIds": ["docs-mcp"] },
                        "items": [{ "type": "text", "text": "unsigned" }],
                    }),
                )
                .expect("seed unsigned roost turn");
        } else {
            fx.hub
                .mutate_loro_session_doc(
                    &fx.ws,
                    &unsigned_sid,
                    false,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: "u-unsigned".to_string(),
                        user_id: USER.to_string(),
                        author: None,
                        status: "pending".to_string(),
                        text: "unsigned".to_string(),
                        items: None,
                        input_config: json!({
                            "prompt": "unsigned",
                            "mcpServerIds": ["docs-mcp"],
                        }),
                        timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                    },
                )
                .expect("seed unsigned loro turn");
        }
        fx.notify_doc(&unsigned_sid);
        fx.wait_roost_turn_handled(&unsigned_sid, "u-unsigned")
            .await;
        assert_eq!(
            fx.acp.fresh_launches.load(Ordering::SeqCst),
            0,
            "{backend}: unsigned encrypted turn must be refused before launching an agent"
        );

        let sid = format!("sess-edit-e2ee-{backend}");
        seed(&fx, &sid, backend);
        if backend == "roost" {
            fx.hub
                .roost_upsert_raw_entry(
                    &fx.ws,
                    &sid,
                    &json!({
                        "id": "u1",
                        "role": "user",
                        "status": "handled",
                        "userId": USER,
                        "inputConfig": { "prompt": "first", "mcpServerIds": ["docs-mcp"] },
                        "items": [{ "type": "text", "text": "first" }],
                    }),
                )
                .expect("seed u1 roost");
        } else {
            fx.hub
                .mutate_loro_session_doc(
                    &fx.ws,
                    &sid,
                    false,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: "u1".to_string(),
                        user_id: USER.to_string(),
                        author: None,
                        status: "handled".to_string(),
                        text: "first".to_string(),
                        items: None,
                        input_config: json!({
                            "prompt": "first",
                            "mcpServerIds": ["docs-mcp"],
                        }),
                        timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                    },
                )
                .expect("seed u1 loro");
        }

        let response = control(
            &fx,
            "session/edit-and-resend",
            json!({
                "sessionId": sid,
                "expectedUserTurnId": "u1",
                "replacementUserTurnId": "u2",
                "requestedByUserId": USER,
                "timestamp": "2026-01-02T00:00:00.000Z",
                "inputConfig": {
                    "prompt": "first, edited",
                    "inputBlocks": [{ "type": "text", "text": "first, edited" }],
                },
            }),
        )
        .await;
        assert_eq!(
            response["success"], true,
            "{backend} edit response: {response}"
        );
        fx.wait_roost_turn_handled(&sid, "u2").await;

        let stored_u2 = history(&fx, &sid, backend)
            .into_iter()
            .find(|entry| entry["id"] == "u2")
            .expect("stored u2");
        assert!(
            stored_u2
                .get("e2eeIntent")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            "{backend}: replacement turn u2 must carry machine-signed e2eeIntent: {stored_u2}"
        );
        let launched = fx.acp.launched_mcp_names.lock().expect("mcp names").clone();
        assert!(
            launched
                .last()
                .is_some_and(|names| names.iter().any(|n| n == "docs-mcp")),
            "{backend}: edited encrypted turn must mount selected external MCP server docs-mcp; got {launched:?}"
        );
        fx.runtime.shutdown().await;
    }

    // Fail closed when machine signing key is unavailable: history stays untouched.
    let fx = builtin_fixture();
    configure_encrypted_workspace(&fx, false);
    let sid = "sess-edit-e2ee-nokey";
    seed(&fx, sid, "loro");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid,
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "u1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "handled".to_string(),
                text: "keep me".to_string(),
                items: None,
                input_config: json!({ "prompt": "keep me", "mcpServerIds": ["docs-mcp"] }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("seed u1");
    let before = history(&fx, sid, "loro");
    let failed = control(
        &fx,
        "session/edit-and-resend",
        json!({
            "sessionId": sid,
            "expectedUserTurnId": "u1",
            "replacementUserTurnId": "u2",
            "requestedByUserId": USER,
            "timestamp": "2026-01-02T00:00:00.000Z",
            "inputConfig": { "prompt": "edited" },
        }),
    )
    .await;
    assert_eq!(failed["success"], false, "expected fail-closed: {failed}");
    assert_eq!(failed["error"]["code"], "E2EE_SIGNATURE_UNAVAILABLE");
    assert_eq!(history(&fx, sid, "loro"), before);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_agent_and_cli_written_turns_sign_and_mount_selected_mcp() {
    use lody_app::{
        AppCommand, AppResponse, McpChatRequest, McpCreateRequest, McpOrchestrationOutcome,
    };
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use sha2::{Digest, Sha256};

    let fx = Fixture::new_with_sqlite_inbox();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        member_device_id,
        ledger_head,
        member_scalar,
    } = configure_encrypted_workspace(&fx, true);

    let caller_sid = "sess-invoker";
    fx.seed_session_meta(
        caller_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("processingUserMsgId", json!("invoker-u1")),
            ("latestUserMsgId", json!("invoker-u1")),
        ],
    );
    let agent_caller = VerifiedPrincipal::AgentSession {
        workspace_id: fx.ws.clone(),
        session_id: SessionId(caller_sid.to_string()),
        machine_id: MachineId(MID.to_string()),
        account_id: Some(UserId(USER.to_string())),
    };

    // 0. Unsigned driving turn MUST be refused (cannot escalate into a machine-signed child turn).
    let unsigned_resp = exec_cmd(
        &fx,
        agent_caller.clone(),
        AppCommand::McpSessionCreate {
            req: McpCreateRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(caller_sid.to_string()),
                operation_id: Some("op-create-unsigned-parent".to_string()),
                prompt: Some("should fail".to_string()),
                resume: None,
                standalone: Some(true),
                parent_conversation_id: None,
                use_current_session_as_parent: Some(false),
                work_context: Some(json!({ "kind": "chat" })),
                agent_config_id: Some("cfg-claude".to_string()),
                agent_role_id: None,
                agent_role_machine_id: None,
                title: Some("Should Fail".to_string()),
                machine_id: Some(MID.to_string()),
                delivery_mode: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                session_id: None,
                adapter_id: None,
                source_turn_id: None,
            },
        },
    )
    .await;
    match unsigned_resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
            assert!(
                error.message.contains("e2ee_derivation_root_unverified"),
                "expected e2ee_derivation_root_unverified, got {error:?}"
            );
        }
        other => panic!("expected error for unsigned driving turn, got {other:?}"),
    }

    // Seed a validly signed owner MemberMessage driving turn `invoker-u1` on `sess-invoker`.
    let invoker_input_cfg = json!({
        "prompt": "delegate work",
        "cliType": "builtin",
        "agentType": "claude",
    });
    let invoker_canon =
        lody_core::turn_execution_content(&invoker_input_cfg, None, None).expect("canonical");
    let invoker_digest: [u8; 32] = Sha256::digest(invoker_canon.as_bytes()).into();
    let invoker_subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: caller_sid.to_string(),
        message_id: "invoker-u1".to_string(),
        content_digest: invoker_digest,
        ledger_position: 1,
        ledger_head,
    };
    let invoker_sig = invoker_subject
        .sign_with_p384_scalar(&member_scalar)
        .expect("sign invoker turn");
    let invoker_intent = ExecutionIntentV2::new(
        IntentKind::MemberMessage,
        member_device_id,
        1,
        ledger_head,
        invoker_sig,
    )
    .encode_base64url()
    .expect("encode invoker intent");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            caller_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "invoker-u1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "handled".to_string(),
                text: "delegate work".to_string(),
                items: None,
                input_config: invoker_input_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(invoker_intent),
                derived_from: None,
            },
        )
        .expect("seed signed driving turn");
    let expected_derived_from = json!({
        "sessionId": caller_sid,
        "userTurnId": "invoker-u1",
    });

    // 1. Agent-initiated lody_session_create signs initial user turn with derivedFrom and mounts docs-mcp.
    let create_resp = exec_cmd(
        &fx,
        agent_caller.clone(),
        AppCommand::McpSessionCreate {
            req: McpCreateRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(caller_sid.to_string()),
                operation_id: Some("op-create-e2ee".to_string()),
                prompt: Some("delegated start".to_string()),
                resume: None,
                standalone: Some(true),
                parent_conversation_id: None,
                use_current_session_as_parent: Some(false),
                work_context: Some(json!({ "kind": "chat" })),
                agent_config_id: Some("cfg-claude".to_string()),
                agent_role_id: None,
                agent_role_machine_id: None,
                title: Some("Delegated E2EE".to_string()),
                machine_id: Some(MID.to_string()),
                delivery_mode: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                session_id: None,
                adapter_id: None,
                source_turn_id: None,
            },
        },
    )
    .await;
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) = create_resp
    else {
        panic!("expected json outcome from mcp_session_create: {create_resp:?}");
    };
    fn op_target(p: &Value) -> &Value {
        if !p["items"][0]["target"].is_null() {
            &p["items"][0]["target"]
        } else {
            &p["completion"]["value"]["items"][0]["target"]
        }
    }
    let child_sid = op_target(&payload)["sessionId"]
        .as_str()
        .unwrap_or_else(|| panic!("child sessionId missing in {payload}"))
        .to_string();
    let child_turn_1 = op_target(&payload)["userTurnId"]
        .as_str()
        .unwrap_or_else(|| panic!("child userTurnId missing in {payload}"))
        .to_string();
    fx.wait_roost_turn_handled(&child_sid, &child_turn_1).await;
    let backend = fx
        .hub
        .read_session_meta_entry(&fx.ws, &child_sid)
        .expect("child meta")
        .and_then(|m| m.history_backend)
        .unwrap_or_else(|| "loro".to_string());
    let stored_create = history(&fx, &child_sid, &backend)
        .into_iter()
        .find(|e| e["id"] == child_turn_1)
        .expect("stored create turn");
    assert!(
        stored_create
            .get("e2eeIntent")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        "lody_session_create must sign initial turn: {stored_create}"
    );
    assert_eq!(
        stored_create["derivedFrom"], expected_derived_from,
        "lody_session_create must store derivedFrom pointing to human root: {stored_create}"
    );
    assert!(
        fx.acp
            .launched_mcp_names
            .lock()
            .expect("mcp names")
            .last()
            .is_some_and(|names| names.iter().any(|n| n == "docs-mcp")),
        "lody_session_create turn must mount docs-mcp"
    );

    // 2. Agent-initiated lody_session_chat on idle session signs direct turn with derivedFrom.
    let chat_resp = exec_cmd(
        &fx,
        agent_caller.clone(),
        AppCommand::McpSessionChat {
            req: McpChatRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(caller_sid.to_string()),
                session_id: child_sid.clone(),
                operation_id: Some("op-chat-idle".to_string()),
                prompt: "delegated followup".to_string(),
                delivery_mode: None,
                steer_active_turn: None,
                quotes: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                source_turn_id: None,
            },
        },
    )
    .await;
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) = chat_resp else {
        panic!("expected json outcome from mcp_session_chat: {chat_resp:?}");
    };
    let chat_turn = op_target(&payload)["userTurnId"]
        .as_str()
        .unwrap_or_else(|| panic!("chat userTurnId missing in {payload}"))
        .to_string();
    fx.wait_roost_turn_handled(&child_sid, &chat_turn).await;
    let stored_chat = history(&fx, &child_sid, &backend)
        .into_iter()
        .find(|e| e["id"] == chat_turn)
        .expect("stored chat turn");
    assert!(
        stored_chat
            .get("e2eeIntent")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        "lody_session_chat (idle) must sign turn: {stored_chat}"
    );
    assert_eq!(
        stored_chat["derivedFrom"], expected_derived_from,
        "lody_session_chat (idle) must store derivedFrom: {stored_chat}"
    );

    // 3. Agent-initiated lody_session_chat when a ready mq item exists enqueues a signed mq item
    //    carrying derivedFrom that preserves both into history upon promotion.
    let busy_sid = "sess-busy-e2ee";
    seed(&fx, busy_sid, "loro");
    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    let busy_cfg = json!({ "prompt": "hold me" });
    let busy_canon = lody_core::turn_execution_content(&busy_cfg, None, None).expect("canon");
    let busy_digest: [u8; 32] = Sha256::digest(busy_canon.as_bytes()).into();
    let busy_sig = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: busy_sid.to_string(),
        message_id: "u-busy-1".to_string(),
        content_digest: busy_digest,
        ledger_position: 1,
        ledger_head,
    }
    .sign_with_p384_scalar(&member_scalar)
    .expect("sign busy turn");
    let busy_intent = ExecutionIntentV2::new(
        IntentKind::MemberMessage,
        member_device_id,
        1,
        ledger_head,
        busy_sig,
    )
    .encode_base64url()
    .expect("encode busy intent");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            busy_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-busy-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "hold me".to_string(),
                items: None,
                input_config: busy_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(busy_intent),
                derived_from: None,
            },
        )
        .expect("seed signed busy turn");
    fx.notify_doc(busy_sid);
    fx.wait_until("busy prompt active", || {
        fx.acp
            .prompts
            .lock()
            .expect("prompts")
            .iter()
            .any(|(_, text)| text == "hold me")
    })
    .await;
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            busy_sid,
            false,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "task": "first queued",
                    "userTurnId": "u-q-0",
                    "operationId": "op-q-0",
                    "userId": USER,
                    "acpSessionConfig": { "prompt": "first queued" },
                    "paused": false,
                    "createdAt": 1_000,
                }),
            },
        )
        .expect("seed existing ready mq item");
    let queued_resp = exec_cmd(
        &fx,
        agent_caller,
        AppCommand::McpSessionChat {
            req: McpChatRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(caller_sid.to_string()),
                session_id: busy_sid.to_string(),
                operation_id: Some("op-chat-queued".to_string()),
                prompt: "queued delegated".to_string(),
                delivery_mode: Some("queue".to_string()),
                steer_active_turn: Some(false),
                quotes: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                source_turn_id: None,
            },
        },
    )
    .await;
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) = queued_resp
    else {
        panic!("expected json outcome from queued mcp_session_chat: {queued_resp:?}");
    };
    let queued_turn = op_target(&payload)["userTurnId"]
        .as_str()
        .unwrap_or_else(|| panic!("queued userTurnId missing in {payload}"))
        .to_string();
    let mq_items = fx
        .hub
        .read_loro_session_mq_entries(&fx.ws, busy_sid)
        .expect("read mq");
    let mq_entry = mq_items
        .iter()
        .find(|item| item["userTurnId"] == queued_turn)
        .unwrap_or_else(|| panic!("queued mq item missing in {mq_items:?}"));
    let mq_intent = mq_entry
        .get("e2eeIntent")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            panic!("queued mq item must carry machine-signed e2eeIntent: {mq_entry}")
        })
        .to_string();
    assert_eq!(
        mq_entry["derivedFrom"], expected_derived_from,
        "queued mq item must store derivedFrom: {mq_entry}"
    );
    // Promote u-q-0 then queued_turn and confirm promotion preserves e2eeIntent and derivedFrom.
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            busy_sid,
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "fallback-0".to_string(),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                now_ms: Some(2_000),
                expected_user_turn_id: None,
            },
        )
        .expect("promote first queued");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            busy_sid,
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "fallback-1".to_string(),
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
                now_ms: Some(3_000),
                expected_user_turn_id: None,
            },
        )
        .expect("promote second queued");
    let promoted = history(&fx, busy_sid, "loro")
        .into_iter()
        .find(|e| e["id"] == queued_turn)
        .expect("promoted queued turn");
    assert_eq!(
        promoted["e2eeIntent"].as_str(),
        Some(mq_intent.as_str()),
        "PromoteFirstQueuedMessage must preserve signed e2eeIntent into history"
    );
    assert_eq!(
        promoted["derivedFrom"], expected_derived_from,
        "PromoteFirstQueuedMessage must preserve derivedFrom into history"
    );
    fx.acp.hold_prompts.store(false, Ordering::SeqCst);

    // 4. Local CLI AppCommand::SendChat on a data-plane session signs the turn and mounts docs-mcp.
    let cli_sid = "sess-cli-e2ee";
    seed(&fx, cli_sid, "loro");
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(USER.to_string())),
    };
    exec_cmd(
        &fx,
        host_caller,
        AppCommand::SendChat {
            workspace_id: fx.ws.clone(),
            session_id: SessionId(cli_sid.to_string()),
            turn_id: TurnId("cli-turn-1".to_string()),
            custom_acp: None,
            mcp_server_ids: vec!["docs-mcp".to_string()],
            prompt: "cli chat hello".to_string(),
            mode_id: None,
            model_id: None,
        },
    )
    .await;
    fx.wait_roost_turn_handled(cli_sid, "cli-turn-1").await;
    let stored_cli = history(&fx, cli_sid, "loro")
        .into_iter()
        .find(|e| e["id"] == "cli-turn-1")
        .expect("stored cli turn");
    assert!(
        stored_cli
            .get("e2eeIntent")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        "local CLI SendChat must sign turn: {stored_cli}"
    );
    assert!(
        fx.acp
            .launched_mcp_names
            .lock()
            .expect("mcp names")
            .last()
            .is_some_and(|names| names.iter().any(|n| n == "docs-mcp")),
        "local CLI SendChat turn must mount docs-mcp"
    );

    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_session_fork_preserves_member_signature_untouched() {
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use sha2::{Digest, Sha256};

    let fx = builtin_fixture();
    let EncryptedTestTrust {
        genesis,
        member_device_id,
        ledger_head,
        member_scalar,
    } = configure_encrypted_workspace(&fx, true);

    let src_sid = "sess-fork-src-e2ee";
    seed(&fx, src_sid, "loro");
    let input_cfg = json!({
        "prompt": "member turn",
        "cliType": "builtin",
        "agentType": "claude",
        "mcpServerIds": ["docs-mcp"],
    });
    let canonical = lody_core::turn_execution_content(&input_cfg, None, None).expect("canonical");
    let digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
    let member_subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: src_sid.to_string(),
        message_id: "m-u1".to_string(),
        content_digest: digest,
        ledger_position: 1,
        ledger_head,
    };
    let member_sig = member_subject
        .sign_with_p384_scalar(&member_scalar)
        .expect("sign member intent");
    let member_intent = ExecutionIntentV2::new(
        IntentKind::MemberMessage,
        member_device_id,
        1,
        ledger_head,
        member_sig,
    )
    .encode_base64url()
    .expect("encode member intent");

    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            src_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "m-u1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "member turn".to_string(),
                items: None,
                input_config: input_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(member_intent.clone()),
                derived_from: None,
            },
        )
        .expect("seed member-signed turn");
    fx.notify_doc(src_sid);
    fx.wait_roost_turn_handled(src_sid, "m-u1").await;
    let assistant_id = history(&fx, src_sid, "loro")
        .iter()
        .find(|e| e["role"] == "assistant" && e["finished"] == true)
        .and_then(|e| e["id"].as_str().map(ToOwned::to_owned))
        .expect("completed assistant turn");

    let fork_resp = fx
        .fork(json!({
            "sourceSessionId": src_sid,
            "sourceTurnId": assistant_id,
            "targetSessionId": "sess-fork-dst-e2ee",
            "requestedByUserId": USER,
            "targetContext": { "kind": "new-worktree" },
        }))
        .await;
    assert!(fork_resp.success, "fork response: {fork_resp:?}");
    let copied = history(&fx, "sess-fork-dst-e2ee", "loro")
        .into_iter()
        .find(|e| e["id"] == "m-u1")
        .expect("copied m-u1");
    assert_eq!(
        copied["e2eeIntent"].as_str(),
        Some(member_intent.as_str()),
        "session/fork must preserve member e2eeIntent verbatim"
    );
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_delegation_flattens_human_root_and_never_elevates_unshared_member_to_owner() {
    use lody_app::{AppCommand, AppResponse, McpCreateRequest, McpOrchestrationOutcome};
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use lody_runtime::E2eeLedgerDeviceRecord;
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use sha2::{Digest, Sha256};

    let fx = Fixture::new_with_sqlite_inbox();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        member_device_id,
        ledger_head,
        member_scalar,
    } = configure_encrypted_workspace(&fx, true);

    // Register a non-owner member device on the verified ledger with no machine sharing grant.
    let unshared_device_id = [0x14u8; 32];
    let unshared_mem = hex::encode([0x24u8; 16]);
    let unshared_key = derive_device_p384_key(&[0x58u8; 32], &ProtocolProfile::lody_v1());
    let trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::new());
    let local_device_id = [0x11u8; 32];
    let owner_mem = hex::encode([0x22u8; 16]);
    let machine_key = derive_device_p384_key(&[0x55u8; 32], &ProtocolProfile::lody_v1());
    let owner_member_key = derive_device_p384_key(&[0x56u8; 32], &ProtocolProfile::lody_v1());
    trust.set_workspace_trust(lody_runtime::E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: hex::encode([0x66u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.set_local_machine_device_id(fx.ws.clone(), local_device_id);
    trust.set_local_machine_signing_key(
        fx.ws.clone(),
        *machine_key.private_scalar(),
        1,
        ledger_head,
    );
    trust.insert_ledger_head(fx.ws.clone(), 1, ledger_head);
    for rec in [
        E2eeLedgerDeviceRecord {
            device_id: local_device_id,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: machine_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: member_device_id,
            membership_id: owner_mem,
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner_member_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: unshared_device_id,
            membership_id: unshared_mem,
            user_id: UserId("user-unshared".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: unshared_key.public_key().to_vec(),
        },
    ] {
        trust.upsert_device(fx.ws.clone(), rec);
    }
    fx.runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);

    let sign_member = |sid: &str,
                       tid: &str,
                       input_cfg: &Value,
                       device_id: [u8; 32],
                       scalar: &[u8; 48]|
     -> String {
        let canon = lody_core::turn_execution_content(input_cfg, None, None).expect("canon");
        let digest: [u8; 32] = Sha256::digest(canon.as_bytes()).into();
        let subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: fx.ws.0.clone(),
            target_machine_id: MID.to_string(),
            scope: sid.to_string(),
            message_id: tid.to_string(),
            content_digest: digest,
            ledger_position: 1,
            ledger_head,
        };
        let sig = subject.sign_with_p384_scalar(scalar).expect("sign");
        ExecutionIntentV2::new(IntentKind::MemberMessage, device_id, 1, ledger_head, sig)
            .encode_base64url()
            .expect("encode")
    };

    // 1. Unshared member driving turn -> McpSessionCreate is refused.
    let unshared_sid = "sess-unshared-root";
    fx.seed_session_meta(
        unshared_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("processingUserMsgId", json!("unshared-u1")),
            ("latestUserMsgId", json!("unshared-u1")),
        ],
    );
    let unshared_cfg =
        json!({ "prompt": "from unshared member", "cliType": "builtin", "agentType": "claude" });
    let unshared_intent = sign_member(
        unshared_sid,
        "unshared-u1",
        &unshared_cfg,
        unshared_device_id,
        unshared_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            unshared_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "unshared-u1".to_string(),
                user_id: "user-unshared".to_string(),
                author: None,
                status: "processing".to_string(),
                text: "from unshared member".to_string(),
                items: None,
                input_config: unshared_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(unshared_intent),
                derived_from: None,
            },
        )
        .expect("seed unshared root turn");

    let unshared_create = exec_cmd(
        &fx,
        VerifiedPrincipal::AgentSession {
            workspace_id: fx.ws.clone(),
            session_id: SessionId(unshared_sid.to_string()),
            machine_id: MachineId(MID.to_string()),
            account_id: Some(UserId(USER.to_string())),
        },
        AppCommand::McpSessionCreate {
            req: McpCreateRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(unshared_sid.to_string()),
                operation_id: Some("op-unshared-create".to_string()),
                prompt: Some("try escalate".to_string()),
                resume: None,
                standalone: Some(true),
                parent_conversation_id: None,
                use_current_session_as_parent: Some(false),
                work_context: Some(json!({ "kind": "chat" })),
                agent_config_id: Some("cfg-claude".to_string()),
                agent_role_id: None,
                agent_role_machine_id: None,
                title: Some("Escalation Attempt".to_string()),
                machine_id: Some(MID.to_string()),
                delivery_mode: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                session_id: None,
                adapter_id: None,
                source_turn_id: None,
            },
        },
    )
    .await;
    assert!(
        matches!(
            unshared_create,
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { .. })
        ),
        "unshared member turn must not spawn a machine-signed child session: {unshared_create:?}"
    );

    // 2. Even if a MachineDerived child turn points via derivedFrom to an unshared member's root,
    //    it must NOT inherit owner rights to mount external MCP servers.
    let derived_unshared_sid = "sess-derived-unshared";
    seed(&fx, derived_unshared_sid, "loro");
    let child_cfg = json!({
        "prompt": "child of revoked member",
        "cliType": "builtin",
        "agentType": "claude",
        "mcpServerIds": ["docs-mcp"],
    });
    let unshared_derived = json!({
        "sessionId": unshared_sid,
        "userTurnId": "unshared-u1",
    });
    let child_canon = lody_core::turn_execution_content(&child_cfg, Some(&unshared_derived), None)
        .expect("canon");
    let child_digest: [u8; 32] = Sha256::digest(child_canon.as_bytes()).into();
    let child_subject = ExecutionIntentSubject {
        kind: IntentKind::MachineDerived,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: derived_unshared_sid.to_string(),
        message_id: "child-u1".to_string(),
        content_digest: child_digest,
        ledger_position: 1,
        ledger_head,
    };
    let child_sig = child_subject
        .sign_with_p384_scalar(machine_key.private_scalar())
        .expect("sign child");
    let child_intent = ExecutionIntentV2::new(
        IntentKind::MachineDerived,
        local_device_id,
        1,
        ledger_head,
        child_sig,
    )
    .encode_base64url()
    .expect("encode child");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            derived_unshared_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "child-u1".to_string(),
                user_id: "user-unshared".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "child of revoked member".to_string(),
                items: None,
                input_config: child_cfg,
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                e2ee_intent: Some(child_intent),
                derived_from: Some(unshared_derived),
            },
        )
        .expect("seed derived child");
    fx.notify_doc(derived_unshared_sid);
    fx.wait_roost_turn_handled(derived_unshared_sid, "child-u1")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        0,
        "machine-signed child rooted in an unshared member must be refused before launching an agent"
    );
    let derived_unshared_entries = history(&fx, derived_unshared_sid, "loro");
    assert!(
        derived_unshared_entries.iter().any(|e| {
            e["role"] == "system"
                && e["items"].as_array().is_some_and(|items| {
                    items.iter().any(|it| {
                        it["name"] == "chat_failed"
                            && it["meta"]["reason"] == "e2ee_machine_not_shared"
                    })
                })
        }),
        "derived child of unshared member must record e2ee_machine_not_shared refusal: {derived_unshared_entries:?}"
    );

    // 3. Multi-hop delegation flattens derivedFrom directly to the human root (root -> child -> grandchild).
    let root_sid = "sess-owner-root";
    let mid_sid = "sess-owner-child";
    seed(&fx, root_sid, "loro");
    let root_cfg = json!({ "prompt": "owner root", "cliType": "builtin", "agentType": "claude" });
    let root_intent = sign_member(
        root_sid,
        "root-u1",
        &root_cfg,
        member_device_id,
        &member_scalar,
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            root_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "root-u1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "handled".to_string(),
                text: "owner root".to_string(),
                items: None,
                input_config: root_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(root_intent),
                derived_from: None,
            },
        )
        .expect("seed owner root");
    fx.seed_session_meta(
        mid_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("processingUserMsgId", json!("mid-u1")),
            ("latestUserMsgId", json!("mid-u1")),
        ],
    );
    let mid_derived = json!({ "sessionId": root_sid, "userTurnId": "root-u1" });
    let mid_cfg = json!({ "prompt": "middle hop", "cliType": "builtin", "agentType": "claude" });
    let mid_canon =
        lody_core::turn_execution_content(&mid_cfg, Some(&mid_derived), None).expect("canon");
    let mid_digest: [u8; 32] = Sha256::digest(mid_canon.as_bytes()).into();
    let mid_sig = ExecutionIntentSubject {
        kind: IntentKind::MachineDerived,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: mid_sid.to_string(),
        message_id: "mid-u1".to_string(),
        content_digest: mid_digest,
        ledger_position: 1,
        ledger_head,
    }
    .sign_with_p384_scalar(machine_key.private_scalar())
    .expect("sign mid");
    let mid_intent = ExecutionIntentV2::new(
        IntentKind::MachineDerived,
        local_device_id,
        1,
        ledger_head,
        mid_sig,
    )
    .encode_base64url()
    .expect("encode mid");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            mid_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "mid-u1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "processing".to_string(),
                text: "middle hop".to_string(),
                items: None,
                input_config: mid_cfg,
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                e2ee_intent: Some(mid_intent),
                derived_from: Some(mid_derived.clone()),
            },
        )
        .expect("seed mid turn");

    let grand_resp = exec_cmd(
        &fx,
        VerifiedPrincipal::AgentSession {
            workspace_id: fx.ws.clone(),
            session_id: SessionId(mid_sid.to_string()),
            machine_id: MachineId(MID.to_string()),
            account_id: Some(UserId(USER.to_string())),
        },
        AppCommand::McpSessionCreate {
            req: McpCreateRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(mid_sid.to_string()),
                operation_id: Some("op-grandchild".to_string()),
                prompt: Some("grandchild task".to_string()),
                resume: None,
                standalone: Some(true),
                parent_conversation_id: None,
                use_current_session_as_parent: Some(false),
                work_context: Some(json!({ "kind": "chat" })),
                agent_config_id: Some("cfg-claude".to_string()),
                agent_role_id: None,
                agent_role_machine_id: None,
                title: Some("Grandchild".to_string()),
                machine_id: Some(MID.to_string()),
                delivery_mode: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                session_id: None,
                adapter_id: None,
                source_turn_id: None,
            },
        },
    )
    .await;
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) = grand_resp
    else {
        panic!("expected json outcome from grandchild create: {grand_resp:?}");
    };
    let target = if !payload["items"][0]["target"].is_null() {
        &payload["items"][0]["target"]
    } else {
        &payload["completion"]["value"]["items"][0]["target"]
    };
    let grand_sid = target["sessionId"].as_str().expect("grand sid");
    let grand_tid = target["userTurnId"].as_str().expect("grand tid");
    fx.wait_roost_turn_handled(grand_sid, grand_tid).await;
    let grand_backend = fx
        .hub
        .read_session_meta_entry(&fx.ws, grand_sid)
        .expect("grand meta")
        .and_then(|m| m.history_backend)
        .unwrap_or_else(|| "loro".to_string());
    let stored_grand = history(&fx, grand_sid, &grand_backend)
        .into_iter()
        .find(|e| e["id"] == grand_tid)
        .expect("stored grandchild");
    assert_eq!(
        stored_grand["derivedFrom"], mid_derived,
        "grandchild must point directly to human root {mid_derived}, not intermediate child: {stored_grand}"
    );
    assert!(
        fx.acp
            .launched_mcp_names
            .lock()
            .expect("mcp names")
            .last()
            .is_some_and(|names| names.iter().any(|n| n == "docs-mcp")),
        "owner-rooted grandchild must mount docs-mcp"
    );

    // 4. A driving MemberMessage signed by this machine's own device (owner) is allowed with no
    //    `derivedFrom` (matching TS `resolveDerivationOrigin`).
    let self_member_sid = "sess-self-device-member";
    fx.seed_session_meta(
        self_member_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("processingUserMsgId", json!("self-m-u1")),
            ("latestUserMsgId", json!("self-m-u1")),
        ],
    );
    let self_member_cfg = json!({
        "prompt": "self device member msg",
        "cliType": "builtin",
        "agentType": "claude",
    });
    let self_member_intent = sign_member(
        self_member_sid,
        "self-m-u1",
        &self_member_cfg,
        local_device_id,
        machine_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            self_member_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "self-m-u1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "handled".to_string(),
                text: "self device member msg".to_string(),
                items: None,
                input_config: self_member_cfg,
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
                e2ee_intent: Some(self_member_intent),
                derived_from: None,
            },
        )
        .expect("seed self-device MemberMessage turn");
    let self_child_resp = exec_cmd(
        &fx,
        VerifiedPrincipal::AgentSession {
            workspace_id: fx.ws.clone(),
            session_id: SessionId(self_member_sid.to_string()),
            machine_id: MachineId(MID.to_string()),
            account_id: Some(UserId(USER.to_string())),
        },
        AppCommand::McpSessionCreate {
            req: McpCreateRequest {
                workspace_id: fx.ws.clone(),
                invoking_session_id: SessionId(self_member_sid.to_string()),
                operation_id: Some("op-self-device-member".to_string()),
                prompt: Some("self-device child".to_string()),
                resume: None,
                standalone: Some(true),
                parent_conversation_id: None,
                use_current_session_as_parent: Some(false),
                work_context: Some(json!({ "kind": "chat" })),
                agent_config_id: Some("cfg-claude".to_string()),
                agent_role_id: None,
                agent_role_machine_id: None,
                title: Some("Self Device Child".to_string()),
                machine_id: Some(MID.to_string()),
                delivery_mode: None,
                mode_id: None,
                model_id: None,
                config_option_values: None,
                mcp_server_ids: Some(vec!["docs-mcp".to_string()]),
                deadline_seconds: None,
                attachments: None,
                items: None,
                defaults: None,
                wait: Some(false),
                session_id: None,
                adapter_id: None,
                source_turn_id: None,
            },
        },
    )
    .await;
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) = self_child_resp
    else {
        panic!("expected json outcome from self-device member create: {self_child_resp:?}");
    };
    let target = if !payload["items"][0]["target"].is_null() {
        &payload["items"][0]["target"]
    } else {
        &payload["completion"]["value"]["items"][0]["target"]
    };
    let self_child_sid = target["sessionId"].as_str().expect("self child sid");
    let self_child_tid = target["userTurnId"].as_str().expect("self child tid");
    fx.wait_roost_turn_handled(self_child_sid, self_child_tid)
        .await;
    let self_child_backend = fx
        .hub
        .read_session_meta_entry(&fx.ws, self_child_sid)
        .expect("self child meta")
        .and_then(|m| m.history_backend)
        .unwrap_or_else(|| "loro".to_string());
    let stored_self_child = history(&fx, self_child_sid, &self_child_backend)
        .into_iter()
        .find(|e| e["id"] == self_child_tid)
        .expect("stored self child");
    assert!(
        stored_self_child
            .get("derivedFrom")
            .is_none_or(Value::is_null),
        "self-device owner MemberMessage must yield no derivedFrom: {stored_self_child}"
    );
    assert!(
        fx.acp
            .launched_mcp_names
            .lock()
            .expect("mcp names")
            .last()
            .is_some_and(|names| names.iter().any(|n| n == "docs-mcp")),
        "self-device owner child must mount docs-mcp"
    );
    fx.runtime.shutdown().await;
}
