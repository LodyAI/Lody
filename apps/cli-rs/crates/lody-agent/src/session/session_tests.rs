use super::*;

#[test]
fn ask_user_question_elicitation_bridges_answer_cancel_and_decline() {
    let mut st = ConnState::new("claude");
    st.phase = ConnPhase::InTurn {
        version: AcpProtocolVersion::V2,
        session_id: "s-1".into(),
        prompt_rpc_id: 1,
        v2_prompt_accepted: true,
    };
    let params = json!({
        "mode": "form",
        "sessionId": "s-1",
        "toolCallId": "tc-q",
        "message": "Pick a branch",
        "_meta": { "ai.lody/elicitation": { "version": 1 } },
        "requestedSchema": {
            "type": "object",
            "properties": {
                "branch": {
                    "type": "string",
                    "title": "Branch",
                    "description": "Target branch?",
                    "oneOf": [
                        { "const": "main", "title": "main" },
                        { "const": "dev", "title": "dev" }
                    ]
                }
            }
        }
    });
    let emitted = st
        .apply(ConnEvent::ElicitationRequested {
            request_id: "e1".into(),
            raw_id: json!(90),
            params: params.clone(),
            property_order: Vec::new(),
            now_ms: 1_000,
        })
        .unwrap();
    assert!(matches!(
        emitted.as_slice(),
        [ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
            request_id,
            tool_call_id,
            title,
            kind: None,
            options,
            meta: Some(meta),
        })] if request_id == "e1"
            && tool_call_id == "tc-q"
            && title == "Target branch?"
            && options[0]["optionId"] == "answer"
            && meta["ai.lody/elicitation"]["questions"][0]["id"] == "branch"
    ));
    let replied = st
        .apply(ConnEvent::ReplyPermission {
            request_id: "e1".into(),
            outcome_json: json!({
                "outcome": "selected",
                "optionId": "answer",
                "_meta": {
                    "lody": {
                        "elicitation": {
                            "version": 1,
                            "answers": { "branch": "main" }
                        }
                    }
                }
            }),
        })
        .unwrap();
    assert!(matches!(
        replied.as_slice(),
        [ConnEffect::WriteJson(msg)]
            if msg["id"] == 90
                && msg["result"]["action"] == "accept"
                && msg["result"]["content"]["branch"] == "main"
    ));

    // Url-mode elicitation is declined immediately.
    let declined = st
        .apply(ConnEvent::ElicitationRequested {
            request_id: "e2".into(),
            raw_id: json!(91),
            params: json!({ "mode": "url", "url": "https://example.com" }),
            property_order: Vec::new(),
            now_ms: 1_000,
        })
        .unwrap();
    assert!(matches!(
        declined.as_slice(),
        [ConnEffect::WriteJson(msg)] if msg["id"] == 91 && msg["result"]["action"] == "decline"
    ));

    // Pending elicitation is cancelled when the turn is cancelled.
    drop(
        st.apply(ConnEvent::ElicitationRequested {
            request_id: "e3".into(),
            raw_id: json!(92),
            params,
            property_order: Vec::new(),
            now_ms: 1_000,
        })
        .unwrap(),
    );
    let cancelled = st.apply(ConnEvent::CancelTurn).unwrap();
    assert!(cancelled.iter().any(|e| matches!(
        e,
        ConnEffect::ReplyElicitationCancelled { raw_id } if raw_id == &json!(92)
    )));
}

#[test]
fn async_elicitation_survives_turn_cancel_and_cancels_on_close() {
    let mut st = ConnState::new("codex");
    st.phase = ConnPhase::InTurn {
        version: AcpProtocolVersion::V2,
        session_id: "s-async".into(),
        prompt_rpc_id: 1,
        v2_prompt_accepted: true,
    };
    let params = json!({
        "mode": "form",
        "sessionId": "s-async",
        "toolCallId": "tc-async",
        "message": "Input requested",
        "_meta": {
            "ai.lody/elicitation": { "version": 1 },
            "codex": { "delivery": "async" }
        },
        "requestedSchema": {
            "type": "object",
            "properties": {
                "choice": {
                    "type": "string",
                    "title": "Choice",
                    "description": "Which option?",
                    "oneOf": [{ "const": "a", "title": "A" }, { "const": "b", "title": "B" }]
                }
            }
        }
    });
    let emitted = st
        .apply(ConnEvent::ElicitationRequested {
            request_id: "e-async-1".into(),
            raw_id: json!(101),
            params: params.clone(),
            property_order: Vec::new(),
            now_ms: 1_000,
        })
        .unwrap();
    assert!(matches!(
        emitted.as_slice(),
        [ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
            meta: Some(meta),
            ..
        })] if meta["codex"]["delivery"] == "async"
    ));

    let cancelled = st.apply(ConnEvent::CancelTurn).unwrap();
    assert!(
        !cancelled
            .iter()
            .any(|e| matches!(e, ConnEffect::ReplyElicitationCancelled { raw_id } if raw_id == &json!(101))),
        "async elicitation must survive CancelTurn"
    );

    let replied = st
        .apply(ConnEvent::ReplyPermission {
            request_id: "e-async-1".into(),
            outcome_json: json!({
                "outcome": "selected",
                "optionId": "answer",
                "_meta": {
                    "lody": { "elicitation": { "version": 1, "answers": { "choice": "a" } } }
                }
            }),
        })
        .unwrap();
    assert!(matches!(
        replied.as_slice(),
        [ConnEffect::WriteJson(msg)]
            if msg["id"] == 101 && msg["result"]["action"] == "accept"
    ));

    // A still-open async elicitation received after the turn settles is cancelled when the connection closes.
    let _ = st
        .apply(ConnEvent::FinishTurn {
            rpc_id: None,
            outcome: Ok("cancelled".into()),
        })
        .unwrap();
    drop(
        st.apply(ConnEvent::ElicitationRequested {
            request_id: "e-async-2".into(),
            raw_id: json!(102),
            params,
            property_order: Vec::new(),
            now_ms: 2_000,
        })
        .unwrap(),
    );
    let closed = st.apply(ConnEvent::BeginClosing).unwrap();
    assert!(closed.iter().any(|e| matches!(
        e,
        ConnEffect::ReplyElicitationCancelled { raw_id } if raw_id == &json!(102)
    )));
}

#[test]
fn one_permission_prompt_can_be_rejected_immediately_and_replied_to_only_once() {
    let mut st = ConnState::new("custom:test");
    let options = vec![
        json!({"optionId": "allow-once", "name": "Allow", "kind": "allow_once"}),
        json!({"optionId": "reject-once", "name": "Reject", "kind": "reject_once"}),
    ];
    let emitted = st
        .apply(ConnEvent::PermissionRequested {
            request_id: "41".into(),
            raw_id: json!(41),
            tool_call_id: "tc".into(),
            title: "Approve".into(),
            kind: Some("edit".into()),
            options: options.clone(),
            meta: None,
        })
        .unwrap();
    assert!(
        matches!(emitted.as_slice(), [
            ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
                request_id, tool_call_id, kind, options: published, ..
            })
        ] if request_id == "41" && tool_call_id == "tc" && kind.as_deref() == Some("edit") && published == &options),
        "the first observable request must be the only prompt and contain both choices"
    );
    let rejection = json!({"outcome": "selected", "optionId": "reject-once"});
    let reply = st
        .apply(ConnEvent::ReplyPermission {
            request_id: "41".into(),
            outcome_json: rejection.clone(),
        })
        .unwrap();
    assert!(matches!(reply.as_slice(), [ConnEffect::WriteJson(message)]
            if message["id"] == 41 && message["result"]["outcome"] == rejection));
    assert!(
        st.apply(ConnEvent::ReplyPermission {
            request_id: "41".into(),
            outcome_json: json!({"outcome": "cancelled"}),
        })
        .unwrap()
        .is_empty()
    );
}

#[test]
fn conn_phase_enforces_i1_i2_and_i3_invariants() {
    let mut st = ConnState::new("custom:test");
    assert_eq!(st.phase.name(), "spawned");
    assert!(st.apply(ConnEvent::BeginNegotiating).is_ok());
    assert!(
        st.apply(ConnEvent::NegotiationSucceeded {
            version: AcpProtocolVersion::V2,
            supports_resume: true,
            supports_load: false,
            agent_info_name: None,
            advertises_session_activity: true,
            advertises_subagent_events: false,
            steer_capability: None,
        })
        .is_ok()
    );
    assert!(st.apply(ConnEvent::BeginOpening).is_ok());
    assert!(
        st.apply(ConnEvent::SessionOpened {
            session_id: "sid-1".to_string(),
        })
        .is_ok()
    );

    // I1: at most one prompt_rpc at a time.
    let effs1 = st
        .apply(ConnEvent::StartPrompt {
            rpc_id: 10,
            payload: json!({ "id": 10 }),
        })
        .expect("first prompt succeeds");
    assert_eq!(effs1.len(), 1);
    let err_second = st
        .apply(ConnEvent::StartPrompt {
            rpc_id: 11,
            payload: json!({ "id": 11 }),
        })
        .err()
        .expect("concurrent prompt must fail I1");
    assert_eq!(err_second.from, "in_turn");

    let without_options = st
        .apply(ConnEvent::PermissionRequested {
            request_id: "7".to_string(),
            raw_id: json!(7),
            tool_call_id: "tc-0".to_string(),
            title: "Approve".to_string(),
            kind: None,
            options: vec![],
            meta: None,
        })
        .unwrap();
    assert!(matches!(without_options.as_slice(), [
            ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest { request_id, options, .. })
        ] if request_id == "7" && options.is_empty()));
    let replied = st
        .apply(ConnEvent::ReplyPermission {
            request_id: "7".to_string(),
            outcome_json: json!({"outcome": "cancelled"}),
        })
        .unwrap();
    assert!(matches!(replied.as_slice(), [ConnEffect::WriteJson(reply)]
            if reply["id"] == json!(7) && reply["result"]["outcome"]["outcome"] == "cancelled"));
    assert!(st.pending_permissions.is_empty());

    // A client can reply to the very first prompt it sees. A second
    // publication for the same request would race that reply in history.
    let options = vec![json!({"optionId": "once", "kind": "allow_once"})];
    let permission = st
        .apply(ConnEvent::PermissionRequested {
            request_id: "perm-1".to_string(),
            raw_id: json!("perm-1"),
            tool_call_id: "tc-1".to_string(),
            title: "Approve".to_string(),
            kind: Some("execute".to_string()),
            options: options.clone(),
            meta: None,
        })
        .unwrap();
    assert!(matches!(
        permission.as_slice(),
        [ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
            request_id, tool_call_id, options: published, ..
        })] if request_id == "perm-1" && tool_call_id == "tc-1" && published == &options
    ));
    assert_eq!(st.pending_permissions.len(), 1);

    // I3: entering Cancelling auto-replies all pending permissions as cancelled.
    let cancel_effs = st.apply(ConnEvent::CancelTurn).expect("cancel succeeds");
    assert_eq!(st.phase.name(), "cancelling");
    assert!(st.pending_permissions.is_empty());
    assert!(cancel_effs.iter().any(|e| matches!(
        e,
        ConnEffect::ReplyPermissionCancelled { raw_id } if raw_id == &json!("perm-1")
    )));
    assert!(cancel_effs.iter().any(|e| matches!(
        e,
        ConnEffect::SendCancelNotification { session_id } if session_id == "sid-1"
    )));

    // Late permission arriving in Cancelling is auto-cancelled too.
    let late_effs = st
        .apply(ConnEvent::PermissionRequested {
            request_id: "perm-2".to_string(),
            raw_id: json!(99),
            tool_call_id: "tc-2".to_string(),
            title: "Late".to_string(),
            kind: None,
            options: vec![],
            meta: None,
        })
        .unwrap();
    assert!(st.pending_permissions.is_empty());
    assert!(matches!(
        late_effs.as_slice(),
        [ConnEffect::ReplyPermissionCancelled { raw_id }] if raw_id == &json!(99)
    ));

    // I2: entering Closed drains pending_rpc, permissions, and steers with terminal outcomes.
    let (tx, rx) = mpsc::channel();
    st.pending_rpc.waiters.insert(
        RpcId::Uint(55),
        PendingRpcWaiter {
            method: "custom/op".to_string(),
            tx,
        },
    );
    let (stx, srx) = mpsc::channel();
    st.steer_waiters.waiters.insert(
        "steer-1".to_string(),
        SteerWaiter {
            session_id: "sid-1".to_string(),
            applied_notification_method: "lody/session/steer_applied".to_string(),
            rpc_id: 56,
            target_prompt_id: 10,
            is_prompt_transport: false,
            submission_settled: false,
            turn_completed: false,
            verdict_tx: stx,
        },
    );
    let close_effs = st
        .apply(ConnEvent::ProcessExited {
            exit_code: Some(9),
            stderr_tail: "boom".to_string(),
        })
        .unwrap();
    assert_eq!(st.phase.name(), "closed");
    assert!(st.pending_rpc.waiters.is_empty());
    assert!(st.pending_permissions.is_empty());
    assert!(st.steer_waiters.waiters.is_empty());
    execute_effects(
        &ProcessSupervisor::spawn(
            std::path::Path::new("true"),
            &[],
            None,
            &std::collections::BTreeMap::new(),
            "test",
        )
        .unwrap()
        .0,
        &crate::NoopAcpEventSink,
        close_effs,
    );
    assert!(matches!(
        rx.try_recv().unwrap(),
        Err(AcpFailure::ProcessCrashed { exit: Some(9), .. })
    ));
    assert!(matches!(
        srx.try_recv().unwrap(),
        Err(AcpFailure::ProcessCrashed { exit: Some(9), .. })
    ));
}

#[test]
fn finish_turn_flushes_codex_retry_across_all_paths_and_clears_antigravity_tracker() {
    // A-06: Codex retry synthetic tool_call must flush to completed on V1 FinishTurn and error FinishTurn.
    for outcome in [
        Ok("end_turn".to_string()),
        Err(AcpFailure::Timeout {
            operation: "session/prompt".to_string(),
            timeout_ms: 1000,
        }),
    ] {
        let mut st = ConnState::new("builtin:codex");
        st.apply(ConnEvent::BeginNegotiating).unwrap();
        st.apply(ConnEvent::NegotiationSucceeded {
            version: AcpProtocolVersion::V1,
            supports_resume: false,
            supports_load: false,
            agent_info_name: None,
            advertises_session_activity: false,
            advertises_subagent_events: false,
            steer_capability: None,
        })
        .unwrap();
        st.apply(ConnEvent::BeginOpening).unwrap();
        st.apply(ConnEvent::SessionOpened {
            session_id: "codex-s1".to_string(),
        })
        .unwrap();
        st.apply(ConnEvent::StartPrompt {
            rpc_id: 1,
            payload: json!({ "id": 1 }),
        })
        .unwrap();

        let retry_update = json!({
            "sessionUpdate": "session_info_update",
            "_meta": {
                "codex": {
                    "error": {
                        "turnId": "turn-a06",
                        "willRetry": true,
                        "message": "rate limited"
                    }
                }
            }
        });
        let routed = router::route_session_update(
            &mut st.quirks,
            &mut st.router_obs,
            "codex-s1",
            &retry_update,
            false,
        );
        assert!(routed.events.iter().any(|ev| matches!(
            ev,
            AcpInboundEvent::ToolCallDetail {
                tool_call_id,
                status,
                ..
            } if tool_call_id == "codex-retry:turn-a06" && status == "in_progress"
        )));

        let finish_effs = st
            .apply(ConnEvent::FinishTurn {
                rpc_id: Some(1),
                outcome,
            })
            .unwrap();
        let completed_idx = finish_effs
            .iter()
            .position(|eff| {
                matches!(
                    eff,
                    ConnEffect::EmitEvent(AcpInboundEvent::ToolCallDetail {
                        tool_call_id,
                        status,
                        ..
                    }) if tool_call_id == "codex-retry:turn-a06" && status == "completed"
                )
            })
            .expect("A-06: FinishTurn must flush active codex retry to completed");
        let terminal_idx = finish_effs
            .iter()
            .position(|eff| {
                matches!(
                    eff,
                    ConnEffect::EmitEvent(
                        AcpInboundEvent::PromptFinished { .. }
                            | AcpInboundEvent::PromptFailed { .. }
                    )
                )
            })
            .expect("terminal prompt event emitted");
        assert!(completed_idx < terminal_idx);
    }

    // A-07: Antigravity tracker state must be cleared at turn end so Turn 2 is not dropped.
    let mut agy = ConnState::new("builtin:antigravity");
    agy.apply(ConnEvent::BeginNegotiating).unwrap();
    agy.apply(ConnEvent::NegotiationSucceeded {
        version: AcpProtocolVersion::V1,
        supports_resume: false,
        supports_load: false,
        agent_info_name: Some("Antigravity ACP Server".to_string()),
        advertises_session_activity: false,
        advertises_subagent_events: false,
        steer_capability: None,
    })
    .unwrap();
    agy.apply(ConnEvent::BeginOpening).unwrap();
    agy.apply(ConnEvent::SessionOpened {
        session_id: "agy-s1".to_string(),
    })
    .unwrap();

    let step_update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": "tc-plan-1",
        "name": "update_steps",
        "status": "in_progress",
        "rawInput": {
            "steps": [{ "title": "Inspect bug", "status": "in_progress" }]
        }
    });

    agy.apply(ConnEvent::StartPrompt {
        rpc_id: 1,
        payload: json!({ "id": 1 }),
    })
    .unwrap();
    let turn1_routed = router::route_session_update(
        &mut agy.quirks,
        &mut agy.router_obs,
        "agy-s1",
        &step_update,
        false,
    );
    assert!(
        turn1_routed
            .events
            .iter()
            .any(|e| matches!(e, AcpInboundEvent::PlanUpdated { .. }))
    );
    agy.apply(ConnEvent::FinishTurn {
        rpc_id: Some(1),
        outcome: Ok("end_turn".to_string()),
    })
    .unwrap();

    agy.apply(ConnEvent::StartPrompt {
        rpc_id: 2,
        payload: json!({ "id": 2 }),
    })
    .unwrap();
    let turn2_routed = router::route_session_update(
        &mut agy.quirks,
        &mut agy.router_obs,
        "agy-s1",
        &step_update,
        false,
    );
    assert!(
        turn2_routed
            .events
            .iter()
            .any(|e| matches!(e, AcpInboundEvent::PlanUpdated { .. })),
        "A-07: Antigravity tracker leaked across turn boundary and dropped Turn 2 plan"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn stdio_acp_session_with_initialized_mcp_bridge_drops_in_async_context_without_panic() {
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 4096];
            drop(stream.read(&mut buf));
            let body = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            drop(stream.write_all(resp.as_bytes()));
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("v2-mcp-drop.mjs");
    std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "mock-v2", version: "1.0" }, capabilities: { mcpTransports: { acp: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-async-drop" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } });
    send({ jsonrpc: "2.0", id: "mcp-1", method: "mcp/message", params: { serverId: "lody", method: "tools/list", requestId: 1, params: {} } });
  } else if (msg.id === "mcp-1") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-async-drop", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
"#,
        )
        .unwrap();

    struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChanSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            drop(self.0.send(event));
        }
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let session = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "custom:async-drop".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: vec![lody_ports::McpServerMount {
                name: "lody".to_string(),
                transport: lody_ports::McpServerTransport::Http {
                    url: format!("http://{addr}/mcp"),
                    bearer_token: None,
                    headers: Vec::new(),
                },
            }],
            resume_session_id: None,
            session_config: None,
        },
        Arc::new(ChanSink(tx)),
        Duration::from_secs(10),
    )
    .expect("spawn session");

    AcpSessionPort::send_prompt(&session, "trigger mcp").unwrap();
    let mut finished = false;
    for _ in 0..50 {
        if let Ok(AcpInboundEvent::PromptFinished { .. }) =
            rx.recv_timeout(Duration::from_millis(100))
        {
            finished = true;
            break;
        }
    }
    assert!(finished, "prompt did not finish after mcp bridge call");

    // Drop directly in Tokio current_thread async context without explicit terminate():
    // must neither block indefinitely nor panic on nested Runtime drop.
    drop(session);
    drop(server.join());
}

#[cfg(unix)]
#[test]
fn session_startup_meta_and_set_config_option_emits_updated_options_and_resolves_kimi_permission_mode()
 {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("mock-config-acp.mjs");
    let log_path = temp.path().join("rpc-log.jsonl");
    std::fs::write(
            &script,
            format!(
                r#"
import readline from "node:readline";
import {{ appendFileSync }} from "node:fs";
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
let currentModel = "kimi-a";
let currentPerm = "default";
let currentEffort = "low";
const snapshotOpts = () => [
  {{ id: "model", category: "model", name: "Model", type: "select", currentValue: currentModel, options: [{{ value: "kimi-a", name: "Kimi A" }}, {{ value: "gpt-5.4", name: "GPT 5.4" }}] }},
  {{ id: "permission_mode", category: "_permission", name: "Permission", type: "select", currentValue: currentPerm, options: [{{ value: "default", name: "Default" }}, {{ value: "auto", name: "Auto" }}] }},
  {{ id: "reasoning_effort", category: "thought_level", name: "Effort", type: "select", currentValue: currentEffort, options: [{{ value: "low", name: "Low" }}, {{ value: "medium", name: "Medium" }}] }}
];
rl.on("line", (line) => {{
  if (!line.trim()) return;
  appendFileSync({:?}, line + "\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{}} }} }});
  }} else if (msg.method === "session/new") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ sessionId: "sess-cfg-1", configOptions: snapshotOpts() }} }});
  }} else if (msg.method === "session/set_config_option") {{
    if (msg.params?.configId === "model") currentModel = msg.params.value;
    if (msg.params?.configId === "permission_mode") currentPerm = msg.params.value;
    if (msg.params?.configId === "reasoning_effort") currentEffort = msg.params.value;
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ configOptions: snapshotOpts() }} }});
  }} else if (msg.method === "session/close") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{}} }});
  }}
}});
"#,
                log_path.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

    struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChanSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            drop(self.0.send(event));
        }
    }

    let mut startup_extra = std::collections::BTreeMap::new();
    startup_extra.insert("agent_preset".to_string(), json!("minimal"));
    let (tx, rx) = std::sync::mpsc::channel();
    let session = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "builtin:kimi".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: vec![],
            resume_session_id: None,
            session_config: Some(lody_ports::AcpSessionStartupConfig {
                model_id: Some("kimi-a".to_string()),
                mode_id: Some("auto".to_string()),
                config_option_values: startup_extra,
                system_prompt: None,
                resolve_additional_directories: None,
            }),
        },
        Arc::new(ChanSink(tx)),
        Duration::from_secs(10),
    )
    .expect("spawn session");

    // Resolve Kimi `_permission` category (`permission_mode`) via `"mode"`,
    // and split legacy bracketed model `gpt-5.4[medium]`.
    session
        .set_config_option("mode", &json!("auto"))
        .expect("mode maps to permission_mode");
    session
        .set_config_option("model", &json!("gpt-5.4[medium]"))
        .expect("legacy bracketed model splits into model + reasoning_effort");

    let mut latest_model = None;
    let mut latest_perm = None;
    let mut latest_effort = None;
    while let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
        if let AcpInboundEvent::ConfigOptionsUpdated { config_options } = ev {
            for opt in config_options {
                let id = opt.get("id").and_then(Value::as_str);
                let cur = opt.get("currentValue").cloned();
                match id {
                    Some("model") => latest_model = cur,
                    Some("permission_mode") => latest_perm = cur,
                    Some("reasoning_effort") => latest_effort = cur,
                    _ => {}
                }
            }
        }
    }
    assert_eq!(latest_perm, Some(json!("auto")));
    assert_eq!(latest_model, Some(json!("gpt-5.4")));
    assert_eq!(latest_effort, Some(json!("medium")));

    let logged = std::fs::read_to_string(&log_path).unwrap();
    let rpc_lines: Vec<Value> = logged
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .collect();
    let new_req = rpc_lines
        .iter()
        .find(|v| v["method"] == "session/new")
        .expect("session/new");
    assert_eq!(
        new_req["params"]["_meta"]["lody"]["sessionConfig"]["modelId"],
        json!("kimi-a")
    );
    let set_calls: Vec<(&str, &str)> = rpc_lines
        .iter()
        .filter(|v| v["method"] == "session/set_config_option")
        .map(|v| {
            (
                v["params"]["configId"].as_str().unwrap(),
                v["params"]["value"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        set_calls,
        vec![
            ("permission_mode", "auto"),
            ("model", "gpt-5.4"),
            ("reasoning_effort", "medium")
        ]
    );
}

#[cfg(unix)]
#[test]
fn codex_split_model_unlocks_reasoning_effort_after_switch_and_rejects_unsupported_effort() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("mock-codex-effort-acp.mjs");
    std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
let currentModel = "gpt-5.3-codex";
let currentEffort = "medium";
const optsForModel = () => {
  const opts = [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gpt-6.2-sol", name: "6.2 Sol" },
        { value: "no-effort-model", name: "No Effort Model" }
      ]
    }
  ];
  if (currentModel === "gpt-6.2-sol") {
    opts.push({
      id: "reasoning_effort",
      category: "thought_level",
      name: "Reasoning effort",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" }
      ]
    });
  }
  return opts;
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cdx-effort", configOptions: optsForModel() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") currentModel = msg.params.value;
    if (msg.params?.configId === "reasoning_effort") currentEffort = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: optsForModel() } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
"#,
        )
        .unwrap();

    struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChanSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            drop(self.0.send(event));
        }
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let session = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "builtin:codex".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: vec![],
            resume_session_id: None,
            session_config: None,
        },
        Arc::new(ChanSink(tx)),
        Duration::from_secs(10),
    )
    .expect("spawn codex effort session");

    // Initial session (`gpt-5.3-codex`) omits `reasoning_effort`; switching to
    // `gpt-6.2-sol[low]` switches `model` first, discovers `reasoning_effort`, then sets `low`.
    session
        .set_config_option("model", &json!("gpt-6.2-sol[low]"))
        .expect("gpt-6.2-sol[low] switches model and unlocks reasoning_effort=low");

    let mut observed_effort = None;
    while let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
        if let AcpInboundEvent::ConfigOptionsUpdated { config_options } = ev {
            for opt in config_options {
                if opt.get("id").and_then(Value::as_str) == Some("reasoning_effort") {
                    observed_effort = opt.get("currentValue").cloned();
                }
            }
        }
    }
    assert_eq!(observed_effort, Some(json!("low")));

    // Unsupported effort value on `gpt-6.2-sol` must fail explicitly with allowed choices.
    let bad_choice = session
        .set_config_option("model", &json!("gpt-6.2-sol[minimal]"))
        .expect_err("unsupported effort choice must return explicit error");
    assert!(bad_choice.message().contains("minimal"));
    assert!(bad_choice.message().contains("low, medium, high"));

    // Model with no `thought_level` option at all must return explicit diagnostic error.
    let no_effort = session
        .set_config_option("model", &json!("no-effort-model[low]"))
        .expect_err("model without thought_level option must fail explicitly");
    assert!(no_effort.message().contains("no-effort-model"));
    assert!(
        no_effort
            .message()
            .contains("does not offer a reasoning effort option")
    );
}

#[cfg(unix)]
#[test]
fn codex_refresh_contention_retries_once_in_fresh_process() {
    let dir = tempfile::tempdir().expect("tempdir");
    let counter = dir.path().join("attempts.txt");
    let script_path = dir.path().join("fake-codex-refresh.js");
    let script = format!(
        r#"const fs = require('fs');
const readline = require('readline');
const counterPath = {};
const count = fs.existsSync(counterPath) ? parseInt(fs.readFileSync(counterPath, 'utf8'), 10) + 1 : 1;
fs.writeFileSync(counterPath, String(count));
const rl = readline.createInterface({{ input: process.stdin }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{}} }} }});
  }} else if (msg.method === 'session/new') {{
    if (count === 1) {{
      send({{ jsonrpc: '2.0', id: msg.id, error: {{ code: -32000, message: 'token refresh contention', data: {{ kind: 'codex_refresh_contention' }} }} }});
    }} else {{
      send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'codex-recovered' }} }});
    }}
  }}
}});
"#,
        serde_json::to_string(&counter.to_string_lossy().to_string()).expect("json")
    );
    std::fs::write(&script_path, script).expect("write script");

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _: AcpInboundEvent) {}
    }
    let session = StdioAcpSession::spawn_with_policy_retry_delay(
        &AcpSpawnSpec {
            adapter_id: "builtin:codex:cfg-1".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
        None,
        None,
        true,
        None,
        Duration::ZERO,
    )
    .expect("second attempt after codex_refresh_contention must succeed");
    assert_eq!(session.acp_session_id(), "codex-recovered");
    assert_eq!(
        std::fs::read_to_string(&counter).expect("read counter"),
        "2"
    );
    drop(session.terminate());
}

#[test]
fn stdio_session_delete_sends_rpc_only_when_advertised() {
    let temp = tempfile::tempdir().unwrap();
    let make_script = |name: &str, advertise_delete: bool, log_path: &std::path::Path| {
        let script = temp.path().join(name);
        let delete_cap = if advertise_delete {
            r#""delete": {}"#
        } else {
            ""
        };
        std::fs::write(
                &script,
                format!(
                    r#"
import fs from "node:fs";
import readline from "node:readline";
const log = {log:?};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{ sessionCapabilities: {{ {delete_cap} }} }} }} }});
  }} else if (msg.method === "session/new") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ sessionId: "ephemeral-1" }} }});
  }} else if (msg.method === "session/delete") {{
    fs.appendFileSync(log, msg.params.sessionId + "\n");
    send({{ jsonrpc: "2.0", id: msg.id, result: {{}} }});
  }}
}});
"#,
                    log = log_path.to_string_lossy()
                ),
            )
            .unwrap();
        script
    };

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _event: AcpInboundEvent) {}
    }

    let log_yes = temp.path().join("yes.log");
    let script_yes = make_script("del-yes.mjs", true, &log_yes);
    let sess_yes = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "custom:del-yes".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_yes.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
    )
    .unwrap();
    assert!(sess_yes.delete_session().unwrap());
    assert_eq!(std::fs::read_to_string(&log_yes).unwrap(), "ephemeral-1\n");
    drop(sess_yes.terminate());

    let log_no = temp.path().join("no.log");
    let script_no = make_script("del-no.mjs", false, &log_no);
    let sess_no = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "custom:del-no".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_no.to_string_lossy().into_owned()],
            cwd: temp.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
    )
    .unwrap();
    assert!(!sess_no.delete_session().unwrap());
    assert!(!log_no.exists());
    drop(sess_no.terminate());
}

#[test]
fn handshake_passes_additional_directories_only_when_agent_advertises_capability() {
    let dir = tempfile::tempdir().expect("tempdir");
    let log_file = dir.path().join("session-new.json");
    let script_path = dir.path().join("fake-add-dir-acp.mjs");
    let script = format!(
        r#"
import fs from 'node:fs';
import readline from 'node:readline';
const logFile = {log};
const advertise = process.env.ADVERTISE_ADD_DIRS === '1';
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    const sessionCapabilities = advertise ? {{ additionalDirectories: {{}}, fork: {{}} }} : {{}};
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{ protocolVersion: 1, agentCapabilities: {{ sessionCapabilities }} }}
    }}) + '\n');
  }} else if (msg.method === 'session/new' || msg.method === 'session/fork') {{
    fs.writeFileSync(logFile, JSON.stringify(msg.params));
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{ sessionId: 'sess-add-dir' }}
    }}) + '\n');
  }}
}});
"#,
        log = serde_json::to_string(&log_file.to_string_lossy().to_string()).expect("json")
    );
    std::fs::write(&script_path, script).expect("write script");

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _: AcpInboundEvent) {}
    }

    // Case 1: Agent advertises `sessionCapabilities.additionalDirectories`.
    let saw_supported = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_clone = Arc::clone(&saw_supported);
    let session = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "fake".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::from([(
                "ADVERTISE_ADD_DIRS".to_string(),
                "1".to_string(),
            )]),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: Some(lody_ports::AcpSessionStartupConfig {
                resolve_additional_directories: Some(
                    lody_ports::AcpAdditionalDirectoriesResolver::new(move |supported| {
                        saw_clone.store(supported, std::sync::atomic::Ordering::SeqCst);
                        Ok(if supported {
                            vec!["/tmp/extra-notes".to_string()]
                        } else {
                            Vec::new()
                        })
                    }),
                ),
                ..Default::default()
            }),
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
    )
    .expect("spawn with additionalDirectories");
    drop(session.terminate());
    assert!(saw_supported.load(std::sync::atomic::Ordering::SeqCst));
    let params: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
            .expect("parse params");
    assert_eq!(params["additionalDirectories"], json!(["/tmp/extra-notes"]));

    // Case 2: Agent does NOT advertise `additionalDirectories`.
    let saw_unsupported = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let saw_clone = Arc::clone(&saw_unsupported);
    let session2 = StdioAcpSession::spawn(
        &AcpSpawnSpec {
            adapter_id: "fake".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: Some(lody_ports::AcpSessionStartupConfig {
                resolve_additional_directories: Some(
                    lody_ports::AcpAdditionalDirectoriesResolver::new(move |supported| {
                        saw_clone.store(supported, std::sync::atomic::Ordering::SeqCst);
                        Ok(Vec::new())
                    }),
                ),
                ..Default::default()
            }),
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
    )
    .expect("spawn without additionalDirectories");
    drop(session2.terminate());
    assert!(!saw_unsupported.load(std::sync::atomic::Ordering::SeqCst));
    let params2: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
            .expect("parse params");
    assert!(params2.get("additionalDirectories").is_none());

    // Case 3: a forked session keeps the same folders.
    let forked = StdioAcpSession::spawn_fork_with_cache(
        &AcpSpawnSpec {
            adapter_id: "fake".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::from([(
                "ADVERTISE_ADD_DIRS".to_string(),
                "1".to_string(),
            )]),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: Some(lody_ports::AcpSessionStartupConfig {
                resolve_additional_directories: Some(
                    lody_ports::AcpAdditionalDirectoriesResolver::new(|_| {
                        Ok(vec!["/tmp/extra-notes".to_string()])
                    }),
                ),
                ..Default::default()
            }),
        },
        &lody_ports::AcpForkRequest {
            source_session_id: "parent".to_string(),
            fork_at_turn_id: None,
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
        None,
    )
    .expect("fork with additionalDirectories");
    drop(forked.terminate());
    let params3: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
            .expect("parse params");
    assert_eq!(params3["sessionId"], "parent");
    assert_eq!(
        params3["additionalDirectories"],
        json!(["/tmp/extra-notes"])
    );
}

#[cfg(unix)]
#[test]
fn session_new_retries_once_without_initial_config_on_invalid_params() {
    let dir = tempfile::tempdir().expect("tempdir");
    let log_file = dir.path().join("new-session-params.json");
    let script_path = dir.path().join("fake-model-fallback.js");
    let script = format!(
        r#"const fs = require('fs');
const readline = require('readline');
const logPath = {};
const calls = [];
const rl = readline.createInterface({{ input: process.stdin }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{}} }} }});
  }} else if (msg.method === 'session/new') {{
    calls.push(msg.params);
    fs.writeFileSync(logPath, JSON.stringify(calls));
    if (calls.length === 1) {{
      send({{ jsonrpc: '2.0', id: msg.id, error: {{ code: -32602, message: 'Invalid params: unsupported model' }} }});
    }} else {{
      send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'fallback-default-session' }} }});
    }}
  }}
}});
"#,
        serde_json::to_string(&log_file.to_string_lossy().to_string()).expect("json")
    );
    std::fs::write(&script_path, script).expect("write script");

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _: AcpInboundEvent) {}
    }

    let session_cfg = lody_ports::AcpSessionStartupConfig {
        model_id: Some("retired-model".to_string()),
        ..Default::default()
    };
    let session = StdioAcpSession::spawn_with_cache(
        &AcpSpawnSpec {
            adapter_id: "fake".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: Some(session_cfg),
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
        None,
    )
    .expect("session/new should recover without initial model config");
    assert_eq!(session.acp_session_id(), "fallback-default-session");
    drop(session.terminate());

    let calls: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
            .expect("parse calls");
    assert_eq!(calls.len(), 2);
    assert_eq!(
        calls[0]["_meta"]["lody"]["sessionConfig"]["modelId"],
        "retired-model"
    );
    assert!(calls[1].pointer("/_meta/lody/sessionConfig").is_none());

    let err = match StdioAcpSession::spawn_with_cache(
        &AcpSpawnSpec {
            adapter_id: "fake".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: Some(lody_ports::AcpSessionStartupConfig {
                system_prompt: Some("Identity\n\n- Your name is \"Lody\".".to_string()),
                ..Default::default()
            }),
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
        None,
    ) {
        Ok(sess) => {
            drop(sess.terminate());
            panic!("agent without systemPrompt capability must fail closed");
        }
        Err(err) => err,
    };
    assert!(
        err.to_string().contains("[ACP_SYSTEM_PROMPT_UNSUPPORTED]"),
        "expected [ACP_SYSTEM_PROMPT_UNSUPPORTED], got {err}"
    );
}

#[cfg(unix)]
#[test]
fn session_new_forwards_system_prompt_and_preserves_across_initial_config_fallback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let log_file = dir.path().join("system-prompt-calls.json");
    let script_path = dir.path().join("fake-bot-agent.js");
    let script = format!(
        r#"const fs = require('fs');
const readline = require('readline');
const logPath = {};
const calls = [];
const rl = readline.createInterface({{ input: process.stdin }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{ sessionCapabilities: {{ systemPrompt: {{}} }} }} }} }});
  }} else if (msg.method === 'session/new') {{
    calls.push(msg.params);
    fs.writeFileSync(logPath, JSON.stringify(calls));
    if (calls.length === 1) {{
      send({{ jsonrpc: '2.0', id: msg.id, error: {{ code: -32602, message: 'Invalid params: unsupported model' }} }});
    }} else {{
      send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'bot-session-1' }} }});
    }}
  }}
}});
"#,
        serde_json::to_string(&log_file.to_string_lossy().to_string()).expect("json")
    );
    std::fs::write(&script_path, script).expect("write script");

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _: AcpInboundEvent) {}
    }

    let session = StdioAcpSession::spawn_with_cache(
        &AcpSpawnSpec {
            adapter_id: "sorbet".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![script_path.to_string_lossy().to_string()],
            cwd: dir.path().to_path_buf(),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: Some(lody_ports::AcpSessionStartupConfig {
                model_id: Some("retired-model".to_string()),
                system_prompt: Some("Identity\n\n- Your name is \"Lody\".".to_string()),
                ..Default::default()
            }),
        },
        Arc::new(NoopSink),
        Duration::from_secs(10),
        None,
    )
    .expect("session/new should forward systemPrompt and recover from invalid model");
    drop(session.terminate());

    let calls: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
            .expect("parse calls");
    assert_eq!(calls.len(), 2);
    for call in &calls {
        assert_eq!(
            call["systemPrompt"],
            json!({ "mode": "append", "content": "Identity\n\n- Your name is \"Lody\"." })
        );
    }
}

#[test]
fn classify_prompt_rpc_error_prioritizes_auth_over_missing_session() {
    let missing = "Session not found";
    let resource = "Resource not found";
    let run = |code, message: &str, details: Option<&str>| {
        let data = details.map(|s| json!({"details":s,"methodId":"oauth"}));
        classify_prompt_rpc_error(Some("s"), code, message.into(), data)
    };
    let expected = AcpFailure::SessionNotFound {
        session_id: "s".into(),
        detail: missing.into(),
    };
    let secret = "Session not found: secret=x";
    assert_eq!(run(-32002, "Session not found: s", None), expected);
    assert_eq!(run(-32002, resource, Some(secret)), expected);
    assert_eq!(run(-32603, "Internal error", Some(missing)), expected);
    for (code, message) in [
        (-32002, "Resource not found: /missing/file"),
        (-32002, "Resource not found: /missing/Session not found.txt"),
        (-32602, missing),
    ] {
        assert!(
            matches!(run(code, message, None), AcpFailure::AgentRpc { code: c, .. } if c == code)
        );
    }
    for details in [
        "OAuth session expired",
        "OAuth expired",
        "Access token has expired",
        "API key revoked",
        "Session expired. Log in",
        "Access token could not be refreshed",
        "Please sign in",
        "Authentication required",
    ] {
        for code in [-32002, -32603] {
            assert!(
                matches!(run(code, missing, Some(details)),
                AcpFailure::AuthRequired { method_hint: Some(hint), .. } if hint == "oauth"),
                "{details}"
            );
        }
    }
}
