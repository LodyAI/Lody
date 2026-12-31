//! `session/terminate` and `session/edit-and-resend` business assumptions: terminate stops
//! one Session's agent and nothing else; an edit replaces the last user message and what
//! followed it, and the agent continues from the point before that message.

use super::session_fork::{Fixture, MID};
use super::*;
use lody_app::ApplicationService as _;
use lody_ports::{DataPlaneRoom, DataPlaneSyncPort as _, LoroSessionDocMutation};
use serde_json::Value;
use std::collections::BTreeMap;

const USER: &str = "user-local";

fn seed_claude_config(fx: &Fixture) {
    let cfg = json!({
        "id": "cfg-claude", "machineId": MID, "name": "Claude",
        "cliType": "builtin", "agentType": "claude", "env": {}
    });
    fx.hub
        .flock_put_batch(
            &fx.ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", fx.ws.0, MID),
            },
            &[(&["agentConfig", "cfg-claude"], &cfg)],
        )
        .expect("seed claude config");
}

fn builtin_fixture() -> Fixture {
    let fx = Fixture::new();
    seed_claude_config(&fx);
    fx
}

fn seed(fx: &Fixture, sid: &str, backend: &str) {
    fx.seed_session_meta(
        sid,
        backend,
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
}

fn post(fx: &Fixture, sid: &str, backend: &str, turn: &str, text: &str) {
    if backend == "roost" {
        fx.hub
            .roost_upsert_raw_entry(
                &fx.ws,
                sid,
                &json!({ "id": turn, "role": "user", "status": "pending", "userId": USER,
                         "inputConfig": { "prompt": text },
                         "items": [{ "type": "text", "text": text }] }),
            )
            .expect("seed turn");
    } else {
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                sid,
                false,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: turn.to_string(),
                    user_id: USER.to_string(),
                    author: None,
                    status: "pending".to_string(),
                    text: text.to_string(),
                    items: None,
                    input_config: json!({ "prompt": text }),
                    timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                },
            )
            .expect("seed turn");
    }
    fx.notify_doc(sid);
}

async fn send(fx: &Fixture, sid: &str, backend: &str, turn: &str, text: &str) {
    post(fx, sid, backend, turn, text);
    fx.wait_roost_turn_handled(sid, turn).await;
}

fn history(fx: &Fixture, sid: &str, backend: &str) -> Vec<Value> {
    if backend == "roost" {
        fx.hub.roost_read_raw_entries(&fx.ws, sid)
    } else {
        fx.hub.read_loro_session_history_entries(&fx.ws, sid)
    }
    .expect("history")
}

fn user_turns(fx: &Fixture, sid: &str, backend: &str) -> Vec<String> {
    history(fx, sid, backend)
        .iter()
        .filter(|entry| entry["role"] == "user")
        .filter_map(|entry| entry["id"].as_str().map(ToOwned::to_owned))
        .collect()
}

fn acp_session(fx: &Fixture, sid: &str) -> Option<String> {
    fx.hub
        .read_session_meta_entry(&fx.ws, sid)
        .expect("meta")
        .and_then(|meta| meta.acp_session_id)
}

async fn control(fx: &Fixture, method: &'static str, params: Value) -> Value {
    let (runtime, ws) = (fx.runtime.clone(), fx.ws.clone());
    tokio::task::spawn_blocking(move || {
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId(USER.to_string())),
        };
        runtime.verified_session_control(&caller, &ws, method, params)
    })
    .await
    .expect("join")
    .unwrap_or_else(|err| panic!("{method}: {err}"))
}

async fn edit(fx: &Fixture, sid: &str, expected: &str, replacement: &str, text: &str) -> Value {
    control(
        fx,
        "session/edit-and-resend",
        json!({
            "sessionId": sid,
            "expectedUserTurnId": expected,
            "replacementUserTurnId": replacement,
            "requestedByUserId": USER,
            "timestamp": "2026-01-02T00:00:00.000Z",
            "inputConfig": { "prompt": text, "inputBlocks": [{ "type": "text", "text": text }] },
        }),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminate_stops_only_that_agent_and_the_next_message_resumes_it() {
    let fx = builtin_fixture();
    for sid in ["sess-term-a", "sess-term-b"] {
        seed(&fx, sid, "loro");
        send(&fx, sid, "loro", &format!("{sid}-u1"), "hello").await;
    }
    let acp_a = acp_session(&fx, "sess-term-a").expect("acp a");

    let response = control(
        &fx,
        "session/terminate",
        json!({ "sessionId": "sess-term-a" }),
    )
    .await;
    assert_eq!(
        response,
        json!({ "type": "session/terminate_response", "sessionId": "sess-term-a", "success": true })
    );
    assert_eq!(
        *fx.acp.terminated.lock().expect("terminated"),
        vec![acp_a.clone()]
    );

    let launches = fx.acp.fresh_launches.load(Ordering::SeqCst);
    send(&fx, "sess-term-b", "loro", "b-u2", "still there").await;
    assert_eq!(fx.acp.fresh_launches.load(Ordering::SeqCst), launches);
    send(&fx, "sess-term-a", "loro", "a-u2", "again").await;
    assert_eq!(fx.acp.fresh_launches.load(Ordering::SeqCst), launches + 1);
    assert_eq!(acp_session(&fx, "sess-term-a"), Some(acp_a));
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminating_a_running_turn_does_not_continue_it() {
    let fx = builtin_fixture();
    let sid = "sess-term-running";
    seed(&fx, sid, "loro");
    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    post(&fx, sid, "loro", "u1", "keep working");
    fx.wait_until("the prompt", || {
        !fx.acp.prompts.lock().expect("prompts").is_empty()
    })
    .await;

    control(&fx, "session/terminate", json!({ "sessionId": sid })).await;
    fx.runtime.shutdown().await;

    assert_eq!(user_turns(&fx, sid, "loro"), ["u1"]);
    assert_eq!(history(&fx, sid, "loro")[0]["status"], "canceled");
    assert_eq!(fx.acp.prompts.lock().expect("prompts").len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_sent_while_an_archived_session_is_still_stopping_runs_afterwards() {
    let fx = builtin_fixture();
    // Meta scans visit Sessions by id: once the sentinel has run, the restored one was seen.
    let (sid, sentinel) = ("sess-a-restored", "sess-z-sentinel");
    seed(&fx, sid, "loro");
    seed(&fx, sentinel, "loro");
    let meta = |sid: &str, field: &str, value: Value| {
        let fields = BTreeMap::from([(field.to_string(), value)]);
        fx.hub
            .update_loro_session_meta_fields(&fx.ws, sid, &fields)
            .expect("meta");
    };
    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    post(&fx, sid, "loro", "u1", "keep working");
    fx.wait_until("the prompt", || {
        !fx.acp.prompts.lock().expect("prompts").is_empty()
    })
    .await;

    let (release, gate) = std::sync::mpsc::channel();
    *fx.acp.cancel_gate.lock().expect("cancel gate") = Some(gate);
    meta(sid, "isArchived", json!(true));
    let (runtime, ws) = (fx.runtime.clone(), fx.ws.clone());
    // Archived the way an agent does it, not through the Meta watch.
    let archive = tokio::spawn(async move {
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        };
        let command = AppCommand::ArchiveSession {
            workspace_id: ws,
            session_id: SessionId(sid.to_string()),
        };
        runtime.execute_async(&caller, command).await
    });
    fx.wait_until("the stop", || {
        fx.acp.cancel_gate.lock().expect("cancel gate").is_none()
    })
    .await;

    fx.acp.hold_prompts.store(false, Ordering::SeqCst);
    meta(sid, "isArchived", json!(false));
    meta(sid, "latestUserMsgId", json!("u2"));
    post(&fx, sid, "loro", "u2", "carry on");
    post(&fx, sentinel, "loro", "s1", "hello");
    meta(sentinel, "latestUserMsgId", json!("s1"));
    fx.runtime
        .notify_data_plane_room_changed(&fx.ws, &DataPlaneRoom::Meta);
    fx.wait_roost_turn_handled(sentinel, "s1").await;
    release.send(()).expect("release the stop");
    archive.await.expect("join").expect("archive");

    fx.wait_roost_turn_handled(sid, "u2").await;
    fx.runtime.shutdown().await;
}

/// The machine page lists the agent processes of one Workspace and offers to end them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_monitor_lists_a_workspaces_agents_until_they_are_terminated() {
    let fx = builtin_fixture();
    let (idle, busy) = ("sess-idle", "sess-busy");
    seed(&fx, idle, "loro");
    seed(&fx, busy, "loro");
    send(&fx, idle, "loro", "idle-u1", "hello").await;
    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    post(&fx, busy, "loro", "busy-u1", "keep working");
    let monitor = fx.runtime.machine_monitor_sampler().expect("monitor");
    let listed = |workspace: &str| {
        let mut sessions: Vec<(String, String)> = monitor
            .sample(workspace)
            .expect("sample")
            .sessions
            .into_iter()
            .map(|session| (session.session_id, session.status))
            .collect();
        sessions.sort();
        sessions
    };
    let row = |sid: &str, status: &str| (sid.to_string(), status.to_string());
    fx.wait_until("both agents listed", || {
        listed(&fx.ws.0) == [row(busy, "running"), row(idle, "idle")]
    })
    .await;
    let snapshot = monitor.sample(&fx.ws.0).expect("sample");
    assert!(snapshot.sessions[0].resource.memory_bytes > Some(0));
    assert!(snapshot.sessions_aggregate.memory_bytes > Some(0));
    assert!(listed("another-workspace").is_empty());

    control(&fx, "session/terminate", json!({ "sessionId": idle })).await;
    assert_eq!(listed(&fx.ws.0), [row(busy, "running")]);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn edit_replaces_the_last_message_and_forks_before_it() {
    for backend in ["loro", "roost"] {
        let fx = builtin_fixture();
        let sid = "sess-edit";
        seed(&fx, sid, backend);
        send(&fx, sid, backend, "u1", "first").await;
        send(&fx, sid, backend, "u2", "second").await;
        let source_acp = acp_session(&fx, sid).expect("acp");

        let response = edit(&fx, sid, "u2", "u3", "second, edited").await;
        assert_eq!(response["success"], true, "{backend}: {response}");
        assert_eq!(response["replacementUserTurnId"], "u3");
        fx.wait_roost_turn_handled(sid, "u3").await;

        assert_eq!(user_turns(&fx, sid, backend), ["u1", "u3"], "{backend}");
        assert_eq!(
            history(&fx, sid, backend)
                .iter()
                .filter(|entry| entry["role"] == "assistant")
                .count(),
            2,
            "{backend}: the replaced reply is gone"
        );
        let forks = fx.acp.forks.lock().expect("forks").clone();
        assert_eq!(forks.len(), 1, "{backend}");
        assert_eq!(forks[0].0.source_session_id, source_acp);
        assert_eq!(
            forks[0].0.fork_at_turn_id.as_deref(),
            Some("adapter-turn-src-1")
        );
        assert_eq!(acp_session(&fx, sid).as_deref(), Some("acp-fork-1"));
        assert_eq!(
            fx.acp.prompts.lock().expect("prompts").last().cloned(),
            Some(("acp-fork-1".to_string(), "second, edited".to_string()))
        );

        // A repeated request (the reply to the first one was lost) changes nothing.
        let before = history(&fx, sid, backend);
        assert_eq!(
            edit(&fx, sid, "u2", "u3", "second, edited").await["success"],
            true
        );
        assert_eq!(history(&fx, sid, backend), before, "{backend}");
        // A request against a message that is no longer last is refused.
        let stale = edit(&fx, sid, "u1", "u4", "too late").await;
        assert_eq!(
            stale["error"]["code"], "STALE_USER_TURN",
            "{backend}: {stale}"
        );
        assert_eq!(history(&fx, sid, backend), before, "{backend}");
        fx.runtime.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn edit_of_the_first_message_while_it_is_running_starts_over() {
    let fx = builtin_fixture();
    let sid = "sess-edit-running";
    seed(&fx, sid, "loro");
    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    post(&fx, sid, "loro", "u1", "first");
    fx.wait_until("the first prompt", || {
        !fx.acp.prompts.lock().expect("prompts").is_empty()
    })
    .await;
    fx.acp.hold_prompts.store(false, Ordering::SeqCst);
    let running_acp = fx.acp.prompts.lock().expect("prompts")[0].0.clone();

    let response = edit(&fx, sid, "u1", "u2", "first, edited").await;
    assert_eq!(response["success"], true, "{response}");
    fx.wait_roost_turn_handled(sid, "u2").await;
    assert_eq!(user_turns(&fx, sid, "loro"), ["u2"]);
    assert_eq!(
        *fx.acp.terminated.lock().expect("terminated"),
        vec![running_acp]
    );
    assert!(fx.acp.forks.lock().expect("forks").is_empty());
    assert_eq!(fx.acp.fresh_launches.load(Ordering::SeqCst), 2);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn edit_replays_history_when_the_agent_cannot_fork() {
    let fx = builtin_fixture();
    let sid = "sess-edit-replay";
    seed(&fx, sid, "loro");
    send(&fx, sid, "loro", "u1", "remember the pineapple").await;
    send(&fx, sid, "loro", "u2", "second").await;
    fx.acp.fail_forks.store(true, Ordering::SeqCst);

    assert_eq!(
        edit(&fx, sid, "u2", "u3", "second, edited").await["success"],
        true
    );
    fx.wait_roost_turn_handled(sid, "u3").await;
    let prompt = fx
        .acp
        .prompts
        .lock()
        .expect("prompts")
        .last()
        .cloned()
        .expect("prompt")
        .1;
    assert!(prompt.contains("remember the pineapple"), "{prompt}");
    assert!(prompt.contains("second, edited"), "{prompt}");
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_or_another_member_cannot_stop_or_rewrite_a_session() {
    let fx = builtin_fixture();
    let edit_params = json!({
        "sessionId": "sess", "expectedUserTurnId": "u1", "replacementUserTurnId": "u2",
        "requestedByUserId": "someone-else", "timestamp": "2026-01-02T00:00:00.000Z",
        "inputConfig": { "prompt": "hi" },
    });
    let member = VerifiedPrincipal::EncryptedMember {
        profile_id: lody_app::ProfileId::local_default(),
        account_id: UserId(USER.to_string()),
        execution_user_id: UserId(USER.to_string()),
        device_pubkey_hex: "ab".repeat(32),
    };
    let agent = VerifiedPrincipal::AgentSession {
        workspace_id: fx.ws.clone(),
        session_id: SessionId("sess".to_string()),
        machine_id: MachineId(MID.to_string()),
        account_id: Some(UserId(USER.to_string())),
    };
    let foreign_stop = json!({ "sessionId": "sess", "userId": "someone-else" });
    for (caller, method, params) in [
        (member.clone(), "session/edit-and-resend", edit_params),
        (member, "session/terminate", foreign_stop),
        (agent, "session/terminate", json!({ "sessionId": "sess" })),
    ] {
        let (runtime, ws) = (fx.runtime.clone(), fx.ws.clone());
        let refused = tokio::task::spawn_blocking(move || {
            runtime.verified_session_control(&caller, &ws, method, params)
        })
        .await
        .expect("join")
        .expect_err("refused");
        assert_eq!(
            refused.kind,
            PortErrorKind::Forbidden,
            "{method}: {refused}"
        );
    }
    fx.runtime.shutdown().await;
}

struct EncryptedTestTrust {
    genesis: [u8; 32],
    member_device_id: [u8; 32],
    ledger_head: [u8; 32],
    member_scalar: [u8; 48],
}

fn configure_encrypted_workspace(fx: &Fixture, with_signing_key: bool) -> EncryptedTestTrust {
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
        InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;

    let genesis = [0x42u8; 32];
    let local_device_id = [0x11u8; 32];
    let member_device_id = [0x12u8; 32];
    let owner_mem = hex::encode([0x22u8; 16]);
    let ledger_head = [0x33u8; 32];
    let profile = ProtocolProfile::lody_v1();
    let p384_key = derive_device_p384_key(&[0x55u8; 32], &profile);
    let member_key = derive_device_p384_key(&[0x56u8; 32], &profile);

    fx.hub
        .configure_workspace_e2ee(&fx.ws, genesis, [0x77u8; 32], &[])
        .expect("configure e2ee");
    let save_res = fx
        .hub
        .control_machine_agents(
            &fx.ws,
            json!({
                "action": "save",
                "operationId": "22222222-2222-4222-8222-222222222222",
                "id": "cfg-claude",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-claude",
                    "machineId": MID,
                    "name": "Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {},
                },
            }),
        )
        .expect("save cfg-claude in owner private store");
    assert_eq!(save_res["ok"], true, "save cfg-claude: {save_res}");
    let mcp_doc = json!({
        "id": "docs-mcp",
        "name": "docs-mcp",
        "enabled": true,
        "transport": "http",
        "connection": {
            "transport": "http",
            "url": "https://mcp.example.test/mcp",
        },
    });
    for flock_doc_id in [
        format!("{}:wf:workspace", fx.ws.0),
        format!("{}:mf:{MID}", fx.ws.0),
    ] {
        fx.hub
            .flock_put_batch(
                &fx.ws,
                &DataPlaneRoom::FlockDoc { flock_doc_id },
                &[(&["mcpServer", "docs-mcp"], &mcp_doc)],
            )
            .expect("seed mcpServer");
    }

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: hex::encode([0x66u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.set_local_machine_device_id(fx.ws.clone(), local_device_id);
    if with_signing_key {
        trust.set_local_machine_signing_key(
            fx.ws.clone(),
            *p384_key.private_scalar(),
            1,
            ledger_head,
        );
    }
    trust.insert_ledger_head(fx.ws.clone(), 1, ledger_head);
    trust.upsert_device(
        fx.ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: local_device_id,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: p384_key.public_key().to_vec(),
        },
    );
    trust.upsert_device(
        fx.ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: member_device_id,
            membership_id: owner_mem,
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: member_key.public_key().to_vec(),
        },
    );
    fx.runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>);
    EncryptedTestTrust {
        genesis,
        member_device_id,
        ledger_head,
        member_scalar: *member_key.private_scalar(),
    }
}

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

async fn exec_cmd(
    fx: &Fixture,
    caller: VerifiedPrincipal,
    cmd: lody_app::AppCommand,
) -> lody_app::AppResponse {
    let runtime = fx.runtime.clone();
    tokio::task::spawn_blocking(move || runtime.execute(&caller, cmd))
        .await
        .expect("join")
        .unwrap_or_else(|err| panic!("execute command failed: {err}"))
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_turn_auth_gate_refuses_unsigned_and_unshared_before_workdir_or_agent() {
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use lody_runtime::E2eeLedgerDeviceRecord;
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use sha2::{Digest, Sha256};

    let fx = Fixture::new();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        member_device_id,
        ledger_head,
        member_scalar,
    } = configure_encrypted_workspace(&fx, true);

    // Add a non-owner member with no machine-sharing grant alongside the owner.
    let unshared_device_id = [0x14u8; 32];
    let unshared_mem = hex::encode([0x24u8; 16]);
    let unshared_key = derive_device_p384_key(&[0x58u8; 32], &ProtocolProfile::lody_v1());
    let local_device_id = [0x11u8; 32];
    let owner_mem = hex::encode([0x22u8; 16]);
    let machine_key = derive_device_p384_key(&[0x55u8; 32], &ProtocolProfile::lody_v1());
    let owner_member_key = derive_device_p384_key(&[0x56u8; 32], &ProtocolProfile::lody_v1());
    let trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::new());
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

    // Configure a setup marker script on the repo so we prove no worktree/setup script runs.
    let repo_root = fx
        .hub
        .read_local_project_root(&fx.ws, MID, &fx.project_id)
        .expect("project root lookup")
        .expect("project root present");
    let setup_marker = repo_root.join(".gate-setup-ran");
    std::fs::write(
        repo_root.join(".lody.json"),
        json!({ "setup": format!("touch '{}'", setup_marker.display()) }).to_string(),
    )
    .expect("write .lody.json");

    // 1. Unsigned synced Loro turn -> refused before prepare_loro_turn_start.
    let unsigned_loro_sid = "sess-gate-unsigned-loro";
    fx.seed_session_meta(
        unsigned_loro_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("isWorktree", json!(true)),
        ],
    );
    post(&fx, unsigned_loro_sid, "loro", "u-unsigned-loro", "run me");
    fx.wait_roost_turn_handled(unsigned_loro_sid, "u-unsigned-loro")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        0,
        "unsigned Loro turn must never spawn an agent"
    );
    assert!(
        !setup_marker.exists(),
        "unsigned Loro turn must never run worktree setup scripts"
    );
    let entries = history(&fx, unsigned_loro_sid, "loro");
    let u_row = entries
        .iter()
        .find(|e| e["id"] == "u-unsigned-loro")
        .expect("unsigned user row");
    assert_eq!(u_row["status"].as_str(), Some("failed"));
    assert!(
        entries.iter().any(|e| {
            e["role"] == "system"
                && e["items"].as_array().is_some_and(|items| {
                    items.iter().any(|it| {
                        it["name"] == "chat_failed"
                            && it["meta"]["reason"] == "e2ee_signature_missing"
                            && it["meta"]["message"]
                                .as_str()
                                .is_some_and(|m| m.contains("e2ee_signature_missing:"))
                    })
                })
        }),
        "expected e2ee_signature_missing chat_failed notice, got: {entries:?}"
    );

    // 2. Unsigned synced Roost turn -> refused before prepare_loro_turn_start.
    let unsigned_roost_sid = "sess-gate-unsigned-roost";
    seed(&fx, unsigned_roost_sid, "roost");
    post(
        &fx,
        unsigned_roost_sid,
        "roost",
        "u-unsigned-roost",
        "run roost",
    );
    fx.wait_roost_turn_handled(unsigned_roost_sid, "u-unsigned-roost")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        0,
        "unsigned Roost turn must never spawn an agent"
    );
    let r_entries = history(&fx, unsigned_roost_sid, "roost");
    let r_u_row = r_entries
        .iter()
        .find(|e| e["id"] == "u-unsigned-roost")
        .expect("roost user row");
    assert_eq!(r_u_row["status"].as_str(), Some("failed"));

    // 3. Validly signed turn from an unshared member -> refused with e2ee_machine_not_shared.
    let unshared_sid = "sess-gate-unshared-member";
    fx.seed_session_meta(
        unshared_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("isWorktree", json!(true)),
        ],
    );
    let unshared_cfg = json!({ "prompt": "from unshared member" });
    let unshared_intent = sign_member(
        unshared_sid,
        "u-unshared",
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
                turn_id: "u-unshared".to_string(),
                user_id: "user-unshared".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "from unshared member".to_string(),
                items: None,
                input_config: unshared_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(unshared_intent),
                derived_from: None,
            },
        )
        .expect("seed unshared turn");
    fx.notify_doc(unshared_sid);
    fx.wait_roost_turn_handled(unshared_sid, "u-unshared").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        0,
        "unshared member turn must never spawn an agent"
    );
    assert!(
        !setup_marker.exists(),
        "unshared member turn must never run worktree setup scripts"
    );
    let unshared_entries = history(&fx, unshared_sid, "loro");
    assert!(
        unshared_entries.iter().any(|e| {
            e["role"] == "system"
                && e["items"].as_array().is_some_and(|items| {
                    items.iter().any(|it| {
                        it["name"] == "chat_failed"
                            && it["meta"]["reason"] == "e2ee_machine_not_shared"
                            && it["meta"]["message"]
                                .as_str()
                                .is_some_and(|m| m.contains("e2ee_machine_not_shared:"))
                    })
                })
        }),
        "expected e2ee_machine_not_shared chat_failed notice, got: {unshared_entries:?}"
    );

    // 3b. Plaintext ConnectedMember dispatch-turn and steer RPCs on an encrypted workspace are refused.
    let connected_caller = VerifiedPrincipal::ConnectedMember {
        user_id: UserId("user-unshared".to_string()),
        profile_id: lody_app::ProfileId("default".to_string()),
    };
    let dummy_turn = lody_ports::LoroPendingUserTurn {
        turn_id: "u-plain-rpc".to_string(),
        user_id: Some("user-unshared".to_string()),
        prompt: "sneak in".to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: std::collections::BTreeMap::new(),
        status: "pending".to_string(),
    };
    let dispatch_err = fx
        .runtime
        .dispatch_session_turn(
            &connected_caller,
            &fx.ws,
            &SessionId(unshared_sid.to_string()),
            dummy_turn.clone(),
        )
        .expect_err(
            "plaintext ConnectedMember dispatch-turn must be refused in encrypted workspace",
        );
    assert_eq!(dispatch_err.kind, lody_ports::PortErrorKind::Forbidden);
    let steer_err = fx
        .runtime
        .steer_session_rpc(
            &connected_caller,
            &fx.ws,
            &SessionId(unshared_sid.to_string()),
            None,
            dummy_turn,
        )
        .expect_err("plaintext ConnectedMember steer must be refused in encrypted workspace");
    assert_eq!(steer_err.kind, lody_ports::PortErrorKind::Forbidden);

    // 3c. When workspace ledger is temporarily unreadable, a valid turn stays PENDING (not failed)
    //     and executes once trust becomes readable.
    let pending_sid = "sess-gate-pending-evidence";
    seed(&fx, pending_sid, "loro");
    let pending_cfg = json!({ "prompt": "wait for ledger" });
    let pending_intent = sign_member(
        pending_sid,
        "u-wait-ledger",
        &pending_cfg,
        member_device_id,
        &member_scalar,
    );
    trust.clear_workspace_trust(&fx.ws);
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            pending_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-wait-ledger".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "wait for ledger".to_string(),
                items: None,
                input_config: pending_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(pending_intent),
                derived_from: None,
            },
        )
        .expect("seed pending evidence turn");
    fx.notify_doc(pending_sid);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        0,
        "turn waiting for ledger must not launch an agent yet"
    );
    let waiting_row = history(&fx, pending_sid, "loro")
        .into_iter()
        .find(|e| e["id"] == "u-wait-ledger")
        .expect("waiting row");
    assert_eq!(
        waiting_row["status"].as_str(),
        Some("pending"),
        "turn waiting for unreadable ledger must stay pending, not failed"
    );
    trust.set_workspace_trust(lody_runtime::E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: hex::encode([0x22u8; 16]),
        generation: hex::encode([0x66u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    fx.notify_doc(pending_sid);
    fx.wait_roost_turn_handled(pending_sid, "u-wait-ledger")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        1,
        "turn must execute once ledger becomes readable"
    );

    // 4. Pre-existing handled unsigned turn in history is neither re-run nor marked failed.
    let legacy_sid = "sess-gate-legacy-handled";
    fx.seed_session_meta(
        legacy_sid,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
            ("latestUserMsgId", json!("u-old")),
            ("lastHandledUserMsgId", json!("u-old")),
        ],
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            legacy_sid,
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "u-old".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "handled".to_string(),
                text: "old handled turn".to_string(),
                items: None,
                input_config: json!({ "prompt": "old handled turn" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("seed legacy handled turn");
    fx.notify_doc(legacy_sid);
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        1,
        "pre-existing handled turn must not be re-run"
    );
    let legacy_row = history(&fx, legacy_sid, "loro")
        .into_iter()
        .find(|e| e["id"] == "u-old")
        .expect("legacy row");
    assert_eq!(
        legacy_row["status"].as_str(),
        Some("handled"),
        "pre-existing handled turn must not be marked failed"
    );

    // 5. Validly signed owner turn runs normally (even offline — no sharing network call needed).
    let owner_sid = "sess-gate-owner-ok";
    seed(&fx, owner_sid, "loro");
    let owner_cfg = json!({ "prompt": "owner signed hello" });
    let owner_intent = sign_member(
        owner_sid,
        "u-owner",
        &owner_cfg,
        member_device_id,
        &member_scalar,
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            owner_sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-owner".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "owner signed hello".to_string(),
                items: None,
                input_config: owner_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(owner_intent),
                derived_from: None,
            },
        )
        .expect("seed owner turn");
    fx.notify_doc(owner_sid);
    fx.wait_roost_turn_handled(owner_sid, "u-owner").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        2,
        "validly signed owner turn must run"
    );
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_synced_permission_response_ignores_unverified_and_accepts_signed_or_local_owner()
{
    exercise_encrypted_permission(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_interaction_rejects_unsigned_and_unshared_answers_before_accepting_the_signed_owner()
 {
    exercise_encrypted_permission(true).await;
}

async fn exercise_encrypted_permission(direct: bool) {
    use lody_app::AppCommand;
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use lody_runtime::E2eeLedgerDeviceRecord;
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use sha2::{Digest, Sha256};

    let fx = Fixture::new();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        member_device_id,
        ledger_head,
        member_scalar,
    } = configure_encrypted_workspace(&fx, true);

    let unshared_device_id = [0x14u8; 32];
    let unshared_mem = hex::encode([0x24u8; 16]);
    let unshared_key = derive_device_p384_key(&[0x58u8; 32], &ProtocolProfile::lody_v1());
    let local_device_id = [0x11u8; 32];
    let owner_mem = hex::encode([0x22u8; 16]);
    let machine_key = derive_device_p384_key(&[0x55u8; 32], &ProtocolProfile::lody_v1());
    let owner_member_key = derive_device_p384_key(&[0x56u8; 32], &ProtocolProfile::lody_v1());
    let trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::new());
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

    let sid = "sess-perm-e2ee";
    seed(&fx, sid, "loro");
    fx.acp
        .permission_prompts
        .lock()
        .expect("perm prompts")
        .push_back(("perm-1".to_string(), "tc-1".to_string()));

    let turn_cfg = json!({ "prompt": "ask permission" });
    let canon = lody_core::turn_execution_content(&turn_cfg, None, None).expect("canon");
    let digest: [u8; 32] = Sha256::digest(canon.as_bytes()).into();
    let sig = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: sid.to_string(),
        message_id: "u-perm-1".to_string(),
        content_digest: digest,
        ledger_position: 1,
        ledger_head,
    }
    .sign_with_p384_scalar(&member_scalar)
    .expect("sign turn");
    let turn_intent = ExecutionIntentV2::new(
        IntentKind::MemberMessage,
        member_device_id,
        1,
        ledger_head,
        sig,
    )
    .encode_base64url()
    .expect("encode turn");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-perm-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "ask permission".to_string(),
                items: None,
                input_config: turn_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(turn_intent),
                derived_from: None,
            },
        )
        .expect("seed turn");
    fx.notify_doc(sid);

    // Wait until the assistant entry publishes the pending permission prompt.
    fx.wait_until("permission prompt perm-1 published", || {
        history(&fx, sid, "loro")
            .into_iter()
            .find(|e| e["id"] == "assistant-u-perm-1")
            .and_then(|e| e["items"].as_array().cloned())
            .into_iter()
            .flatten()
            .any(|item| item["toolCallId"] == "tc-1" && item["permissionRequest"].is_object())
    })
    .await;
    let tool_item = history(&fx, sid, "loro")
        .into_iter()
        .find(|e| e["id"] == "assistant-u-perm-1")
        .and_then(|e| e["items"].as_array().cloned())
        .into_iter()
        .flatten()
        .find(|item| item["toolCallId"] == "tc-1" && item["permissionRequest"].is_object())
        .expect("tc-1 tool item");

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(USER.to_string())),
    };
    let interactions = |reply: Option<&Value>| {
        fx.runtime
            .session_interactions(&caller, &fx.ws, &SessionId(sid.to_owned()), reply)
            .expect("interaction owner")
    };
    if direct {
        fx.wait_until("executable encrypted request", || {
            interactions(None)["pending"][0]["interactionId"].is_string()
        })
        .await;
    }
    let pending = interactions(None)["pending"][0].clone();
    let answer = |outcome: &Value| {
        let reply = json!({
            "turnId":pending["turnId"],"interactionId":pending["interactionId"],"requestId":"perm-1",
            "responseId":"a7f7332c-ff55-4aed-af1a-bbbb55104130","outcome":outcome,
        });
        interactions(Some(&reply))["disposition"].clone()
    };
    let write_outcome = |outcome_val: Value| {
        let mut req = tool_item["permissionRequest"].clone();
        req["outcome"] = outcome_val;
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                sid,
                false,
                &LoroSessionDocMutation::UpsertAssistantToolCall {
                    assistant_id: "assistant-u-perm-1".to_string(),
                    tool_call_id: "tc-1".to_string(),
                    title: Some("Run shell command".to_string()),
                    status: "pending".to_string(),
                    kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: None,
                    meta: None,
                    locations: Vec::new(),
                    tool_name: None,
                    permission_request: Some(req),
                    now_ms: 1_700_000_000_000,
                },
            )
            .expect("upsert outcome");
        fx.notify_doc(sid);
    };

    // 1. Unsigned outcome must be IGNORED; prompt stays open.
    let unsigned = json!({ "outcome":"selected","optionId":"allow_once" });
    if direct {
        assert_eq!(answer(&unsigned), "rejected");
    } else {
        write_outcome(unsigned);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        fx.acp
            .permission_replies
            .lock()
            .expect("replies")
            .is_empty(),
        "unsigned synced permission response must be ignored"
    );

    // 2. Outcome signed by an unshared member must ALSO be ignored.
    let prompt = if direct {
        &pending["toolCall"]
    } else {
        &tool_item
    };
    let prompt_binding = lody_core::permission_prompt_binding(prompt).expect("prompt binding");
    let raw_outcome = json!({ "outcome": "selected", "optionId": "allow_once" });
    let perm_canon =
        lody_core::permission_response_content(&raw_outcome, &prompt_binding).expect("perm canon");
    let perm_digest: [u8; 32] = Sha256::digest(perm_canon.as_bytes()).into();
    let sign_perm = |device_id: [u8; 32], scalar: &[u8; 48]| -> String {
        let sig = ExecutionIntentSubject {
            kind: IntentKind::PermissionResponse,
            genesis,
            workspace_id: fx.ws.0.clone(),
            target_machine_id: MID.to_string(),
            scope: sid.to_string(),
            message_id: "perm-1".to_string(),
            content_digest: perm_digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(scalar)
        .expect("sign perm");
        ExecutionIntentV2::new(
            IntentKind::PermissionResponse,
            device_id,
            1,
            ledger_head,
            sig,
        )
        .encode_base64url()
        .expect("encode perm")
    };

    let unshared_perm_intent = sign_perm(unshared_device_id, unshared_key.private_scalar());
    let unshared = json!({
        "outcome":"selected", "optionId":"allow_once", "e2eeIntent":unshared_perm_intent,
    });
    if direct {
        assert_eq!(answer(&unshared), "rejected");
    } else {
        write_outcome(unshared);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        fx.acp
            .permission_replies
            .lock()
            .expect("replies")
            .is_empty(),
        "unshared member permission response must be ignored"
    );

    // 3. Outcome validly signed by owner IS accepted and finishes the turn.
    let owner_perm_intent = sign_perm(member_device_id, &member_scalar);
    let signed = json!({
        "outcome":"selected", "optionId":"allow_once", "e2eeIntent":owner_perm_intent,
    });
    if direct {
        assert_eq!(answer(&signed), "accepted");
        assert_eq!(interactions(None)["pending"], json!([]));
    } else {
        write_outcome(signed);
    }
    fx.wait_roost_turn_handled(sid, "u-perm-1").await;
    assert_eq!(
        fx.acp.permission_replies.lock().expect("replies").len(),
        1,
        "owner-signed permission response must be delivered to the agent"
    );

    // 4. Local owner answer via local IPC (AppCommand::ReplyPermission) continues to work.
    fx.acp
        .permission_prompts
        .lock()
        .expect("perm prompts")
        .push_back(("perm-2".to_string(), "tc-2".to_string()));
    let turn2_cfg = json!({ "prompt": "ask permission local" });
    let canon2 = lody_core::turn_execution_content(&turn2_cfg, None, None).expect("canon2");
    let digest2: [u8; 32] = Sha256::digest(canon2.as_bytes()).into();
    let sig2 = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: fx.ws.0.clone(),
        target_machine_id: MID.to_string(),
        scope: sid.to_string(),
        message_id: "u-perm-2".to_string(),
        content_digest: digest2,
        ledger_position: 1,
        ledger_head,
    }
    .sign_with_p384_scalar(&member_scalar)
    .expect("sign turn 2");
    let turn2_intent = ExecutionIntentV2::new(
        IntentKind::MemberMessage,
        member_device_id,
        1,
        ledger_head,
        sig2,
    )
    .encode_base64url()
    .expect("encode turn 2");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-perm-2".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "ask permission local".to_string(),
                items: None,
                input_config: turn2_cfg,
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                e2ee_intent: Some(turn2_intent),
                derived_from: None,
            },
        )
        .expect("seed turn 2");
    fx.notify_doc(sid);
    fx.wait_until("permission prompt perm-2 published", || {
        history(&fx, sid, "loro")
            .into_iter()
            .find(|e| e["id"] == "assistant-u-perm-2")
            .and_then(|e| e["items"].as_array().cloned())
            .into_iter()
            .flatten()
            .any(|item| item["toolCallId"] == "tc-2" && item["permissionRequest"].is_object())
    })
    .await;
    let _ = exec_cmd(
        &fx,
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId(USER.to_string())),
        },
        AppCommand::ReplyPermission {
            workspace_id: fx.ws.clone(),
            session_id: SessionId(sid.to_string()),
            decision: PermissionDecision {
                request_id: "perm-2".to_string(),
                selected_option_id: Some("allow_once".to_string()),
                cancelled: false,
                notes: None,
                meta: None,
            },
        },
    )
    .await;
    fx.wait_roost_turn_handled(sid, "u-perm-2").await;
    assert_eq!(
        fx.acp.permission_replies.lock().expect("replies").len(),
        2,
        "local owner IPC permission reply must still work"
    );
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_turn_auth_gate_closes_items_tampering_roost_split_and_spoofed_requester() {
    use lody_core::{
        ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MACHINE_SHARING_V4_DOMAIN,
        MACHINE_SHARING_V4_VERSION, MachineSharingOuterEnvelope, MachineSharingPolicyBody,
        MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4,
        seal_machine_sharing_frame_v1_with_nonce,
    };
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
    use loro_e2ee_core::pq_sig::{RND_LEN, composite_sign, derive_device_p384_key};
    use loro_e2ee_core::protocol::ledger::derive_device_key_set;
    use sha2::{Digest, Sha256};

    let fx = Fixture::new();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        ledger_head,
        ..
    } = configure_encrypted_workspace(&fx, true);
    let genesis_hex = hex::encode(genesis);

    let profile = ProtocolProfile::lody_v1();
    let machine_seed = [0x41u8; 32];
    let machine_key = derive_device_p384_key(&machine_seed, &profile);
    let machine_dev = [0x51u8; 32];

    let owner_seed = [0x42u8; 32];
    let owner_key_set = derive_device_key_set(&owner_seed, &[0x91; 32], &[0x92; 32], &profile)
        .expect("owner key set");
    let owner_key = derive_device_p384_key(&owner_seed, &profile);
    let owner_dev = owner_key_set.device_id;

    let shared_seed = [0x43u8; 32];
    let shared_key = derive_device_p384_key(&shared_seed, &profile);
    let shared_dev = [0x53u8; 32];

    let owner_mem = hex::encode([0x22u8; 16]);
    let shared_mem = hex::encode([0x24u8; 16]);
    let generation = hex::encode([0x66u8; 32]);

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: generation.clone(),
        protocol_profile: profile,
    });
    trust.set_local_machine_device_id(fx.ws.clone(), machine_dev);
    trust.set_local_machine_signing_key(
        fx.ws.clone(),
        *machine_key.private_scalar(),
        1,
        ledger_head,
    );
    trust.insert_ledger_head(fx.ws.clone(), 1, ledger_head);
    trust.insert_epoch_key(fx.ws.clone(), 1, [0x42; 32].into());
    for rec in [
        E2eeLedgerDeviceRecord {
            device_id: machine_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: machine_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: owner_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: shared_dev,
            membership_id: shared_mem,
            user_id: UserId("user-shared".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: shared_key.public_key().to_vec(),
        },
    ] {
        trust.upsert_device(fx.ws.clone(), rec);
    }

    // Share machine with the team via a signed MachineSharingV4 policy.
    let scope = MachineSharingScope {
        workspace_id: fx.ws.clone(),
        genesis_hash: genesis_hex,
        machine_id: MachineId(MID.to_string()),
        owner_membership_id: owner_mem,
        generation,
    };
    let policy = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: 1,
        previous_digest: None,
        shared_with_team: true,
        projects: vec![fx.project_id.clone()],
        signer: hex::encode(owner_dev),
        issued_at: 1_760_000_000_002,
        request_id: hex::encode([1u8; 16]),
        sessions: Vec::new(),
    };
    let policy_bytes = policy.encode_cbor().expect("encode policy");
    let signature = composite_sign(
        &owner_seed,
        &profile,
        &[0; RND_LEN],
        MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("sign policy");
    let bundle = &owner_key_set.bundle;
    let outer = MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: bundle.control_public_key().to_vec(),
        device_signing_public_key: bundle.signing_public_key().to_vec(),
        encryption_public_key: bundle.encryption_public_key().to_vec(),
        transport_public_key: bundle.transport_public_key().to_vec(),
        composite_signature: signature.to_vec(),
    };
    let frame = seal_machine_sharing_frame_v1_with_nonce(
        &scope,
        1,
        &[0x42; 32],
        &owner_dev,
        owner_key.private_scalar().as_slice(),
        &outer,
        &[1u8; CONTENT_NONCE_BYTES],
    )
    .expect("seal policy");
    let digest = hex::encode(Sha256::digest(&frame));
    let v4 = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision: 1,
        digest: digest.clone(),
        previous_digest: None,
        request_id: hex::encode([1u8; 16]),
        frame_hex: hex::encode(frame),
    };
    trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: 1,
                digest,
                inline_version: Some(Box::new(v4)),
            },
        )
        .expect("set sharing head");
    fx.runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);

    let sign_member = |sid: &str, tid: &str, cfg: &Value, dev: [u8; 32], scalar: &[u8; 48]| {
        let canon = lody_core::turn_execution_content(cfg, None, None).expect("canon");
        let digest: [u8; 32] = Sha256::digest(canon.as_bytes()).into();
        let sig = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: fx.ws.0.clone(),
            target_machine_id: MID.to_string(),
            scope: sid.to_string(),
            message_id: tid.to_string(),
            content_digest: digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(scalar)
        .expect("sign");
        ExecutionIntentV2::new(IntentKind::MemberMessage, dev, 1, ledger_head, sig)
            .encode_base64url()
            .expect("encode")
    };

    // 1. Tampered `items` on a compacted plain-text signed turn must NEVER reach ACP.
    let sid_items = "sess-gate-items";
    fx.seed_session_meta(
        sid_items,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    let safe_cfg = json!({
        "prompt": "SAFE SIGNED PROMPT",
        "cliType": "builtin",
        "agentType": "claude"
    });
    let safe_sig = sign_member(
        sid_items,
        "u-items-1",
        &safe_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_items,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-items-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "TAMPERED EVIL TEXT".to_string(),
                items: Some(vec![
                    json!({
                        "type": "comment_reference",
                        "filePath": "evil.txt",
                        "quote": "INJECTED COMMENT OVERRIDE"
                    }),
                    json!({ "type": "text", "text": "TAMPERED EVIL ITEMS" }),
                ]),
                input_config: safe_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(safe_sig),
                derived_from: None,
            },
        )
        .expect("append items-tampered turn");
    fx.notify_doc(sid_items);
    fx.wait_roost_turn_handled(sid_items, "u-items-1").await;
    let prompts = fx.acp.prompts.lock().expect("prompts").clone();
    assert_eq!(
        prompts.last().map(|(_, text)| text.as_str()),
        Some("SAFE SIGNED PROMPT"),
        "agent must receive the signed inputConfig prompt, never tampered unsigned items"
    );

    // 2. Roost session must verify its Roost row, NOT a same-ID signed row injected into Loro.
    let sid_roost = "sess-gate-roost-split";
    fx.seed_session_meta(
        sid_roost,
        "roost",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    let decoy_cfg = json!({ "prompt": "DECOY LORO SIGNED" });
    let decoy_sig = sign_member(
        sid_roost,
        "u-roost-split",
        &decoy_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_roost,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-roost-split".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "DECOY LORO SIGNED".to_string(),
                items: None,
                input_config: decoy_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(decoy_sig),
                derived_from: None,
            },
        )
        .expect("inject loro decoy");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_roost,
            true,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-roost-split".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "UNSIGNED ROOST ATTACK".to_string(),
                items: None,
                input_config: json!({ "prompt": "UNSIGNED ROOST ATTACK" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: None,
                derived_from: None,
            },
        )
        .expect("append unsigned roost turn");
    let spawns_before_roost = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.notify_doc(sid_roost);
    fx.wait_roost_turn_handled(sid_roost, "u-roost-split").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_roost,
        "unsigned Roost turn must not borrow a same-ID signed row from Loro history"
    );

    // 3. Shared member turn whose raw row claims owner's `userId` MUST still run
    //    as the verified signer (`user-shared`), never as the spoofed owner (`USER`).
    let sid_spoof = "sess-gate-spoof";
    fx.seed_session_meta(
        sid_spoof,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    let spoof_cfg = json!({ "prompt": "spoof owner requester" });
    let spoof_sig = sign_member(
        sid_spoof,
        "u-spoof-1",
        &spoof_cfg,
        shared_dev,
        shared_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_spoof,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-spoof-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "spoof owner requester".to_string(),
                items: None,
                input_config: spoof_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(spoof_sig),
                derived_from: None,
            },
        )
        .expect("append spoofed turn");
    let spawns_before_spoof = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.notify_doc(sid_spoof);
    fx.wait_roost_turn_handled(sid_spoof, "u-spoof-1").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_spoof + 1,
        "valid shared-member turn with mismatched row userId must run as verified signer; history={:?}",
        history(&fx, sid_spoof, "loro")
    );
    // A second turn signed by `shared_dev` (`user-shared`) must reuse the warm agent
    // (confirming `u-spoof-1` ran with warm-agent owner `user-shared`, not `USER`).
    let shared2_cfg = json!({ "prompt": "shared followup" });
    let shared2_sig = sign_member(
        sid_spoof,
        "u-shared-2",
        &shared2_cfg,
        shared_dev,
        shared_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_spoof,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-shared-2".to_string(),
                user_id: "user-shared".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "shared followup".to_string(),
                items: None,
                input_config: shared2_cfg,
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                e2ee_intent: Some(shared2_sig),
                derived_from: None,
            },
        )
        .expect("append shared followup");
    fx.notify_doc(sid_spoof);
    fx.wait_roost_turn_handled(sid_spoof, "u-shared-2").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_spoof + 1,
        "second turn from user-shared must reuse warm agent owned by verified signer user-shared"
    );
    // A turn signed by owner `owner_dev` (`USER`) must NOT reuse `user-shared`'s warm agent.
    let owner3_cfg = json!({ "prompt": "owner followup" });
    let owner3_sig = sign_member(
        sid_spoof,
        "u-owner-3",
        &owner3_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_spoof,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-owner-3".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "owner followup".to_string(),
                items: None,
                input_config: owner3_cfg,
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
                e2ee_intent: Some(owner3_sig),
                derived_from: None,
            },
        )
        .expect("append owner followup");
    fx.notify_doc(sid_spoof);
    fx.wait_roost_turn_handled(sid_spoof, "u-owner-3").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_spoof + 2,
        "owner turn must spawn a fresh warm agent instead of reusing user-shared's warm agent"
    );

    // 4. Unknown workspace security mode MUST defer (PendingEvidence, no plaintext execution)
    //    and reject ConnectedMember RPC dispatch fail-closed.
    let ws_unknown = WorkspaceId("ws-gate-unknown".to_string());
    let sid_unknown = "sess-gate-unknown";
    fx.hub
        .flock_put_batch(
            &ws_unknown,
            &lody_ports::DataPlaneRoom::Meta,
            &[(
                &["workspace", "securityMode"],
                &serde_json::to_value(lody_ports::WorkspaceSecurityMode::Unknown).unwrap(),
            )],
        )
        .expect("seed unknown security mode");
    fx.hub
        .create_loro_session_meta(
            &ws_unknown,
            sid_unknown,
            &std::collections::BTreeMap::from([
                ("id".to_string(), json!(sid_unknown)),
                ("machineId".to_string(), json!(MID)),
                ("userId".to_string(), json!(USER)),
                ("cliType".to_string(), json!("builtin")),
                ("agentType".to_string(), json!("claude")),
                ("agentConfigId".to_string(), json!("cfg-claude")),
                ("historyBackend".to_string(), json!("loro")),
            ]),
        )
        .expect("seed unknown session meta");
    fx.hub
        .mutate_loro_session_doc(
            &ws_unknown,
            sid_unknown,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-unknown-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "must not run plaintext when mode is Unknown".to_string(),
                items: None,
                input_config: json!({ "prompt": "must not run plaintext when mode is Unknown" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: None,
                derived_from: None,
            },
        )
        .expect("append turn in unknown-mode workspace");
    let spawns_before_unknown = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.runtime.notify_data_plane_room_changed(
        &ws_unknown,
        &lody_ports::DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_unknown}"),
        },
    );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_unknown,
        "Unknown security mode must not execute a turn on the plaintext path"
    );
    let unknown_entries = fx
        .hub
        .read_loro_session_history_entries(&ws_unknown, sid_unknown)
        .expect("read unknown history");
    let unknown_turn = unknown_entries
        .iter()
        .find(|e| e["id"] == "u-unknown-1")
        .expect("u-unknown-1 present");
    assert_eq!(
        unknown_turn["status"], "pending",
        "Unknown security mode must defer turn as PendingEvidence, not handle or refuse it"
    );
    let cm_err = fx
        .runtime
        .dispatch_session_turn(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: lody_ports::ProfileId("p-test".to_string()),
                user_id: UserId(USER.to_string()),
            },
            &ws_unknown,
            &SessionId(sid_unknown.to_string()),
            lody_ports::LoroPendingUserTurn {
                turn_id: "u-cm-unknown".to_string(),
                user_id: Some(USER.to_string()),
                prompt: "blocked connected member".to_string(),
                input_blocks: vec![],
                mcp_server_ids: vec![],
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: std::collections::BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect_err(
            "ConnectedMember dispatch must be rejected when workspace security mode is Unknown",
        );
    assert_eq!(cm_err.kind(), PortErrorKind::Unavailable);

    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_roost_turn_auth_gate_covers_direct_queued_steer_and_edit_and_resend() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use loro_e2ee_core::protocol::ledger::derive_device_key_set;
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;

    let fx = Fixture::new();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        ledger_head,
        ..
    } = configure_encrypted_workspace(&fx, true);

    let profile = ProtocolProfile::lody_v1();
    let machine_seed = [0x61u8; 32];
    let machine_key = derive_device_p384_key(&machine_seed, &profile);
    let machine_dev = [0x71u8; 32];

    let owner_seed = [0x62u8; 32];
    let owner_key_set = derive_device_key_set(&owner_seed, &[0x93; 32], &[0x94; 32], &profile)
        .expect("owner key set");
    let owner_key = derive_device_p384_key(&owner_seed, &profile);
    let owner_dev = owner_key_set.device_id;

    let unshared_seed = [0x63u8; 32];
    let unshared_key = derive_device_p384_key(&unshared_seed, &profile);
    let unshared_dev = [0x73u8; 32];

    let owner_mem = hex::encode([0x31u8; 16]);
    let unshared_mem = hex::encode([0x32u8; 16]);
    let generation = hex::encode([0x77u8; 32]);

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation,
        protocol_profile: profile,
    });
    trust.set_local_machine_device_id(fx.ws.clone(), machine_dev);
    trust.set_local_machine_signing_key(
        fx.ws.clone(),
        *machine_key.private_scalar(),
        1,
        ledger_head,
    );
    trust.insert_ledger_head(fx.ws.clone(), 1, ledger_head);
    trust.insert_epoch_key(fx.ws.clone(), 1, [0x42; 32].into());
    for rec in [
        E2eeLedgerDeviceRecord {
            device_id: machine_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: machine_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: owner_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: unshared_dev,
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

    let sign_member =
        |sid: &str, tid: &str, cfg: &Value, dev: [u8; 32], scalar: &[u8; 48]| -> String {
            let content =
                lody_core::turn_execution_content(cfg, None, None).expect("canonical content");
            let digest: [u8; 32] = Sha256::digest(content.as_bytes()).into();
            let sig = ExecutionIntentSubject {
                kind: IntentKind::MemberMessage,
                genesis,
                workspace_id: fx.ws.0.clone(),
                target_machine_id: MID.to_string(),
                scope: sid.to_string(),
                message_id: tid.to_string(),
                content_digest: digest,
                ledger_position: 1,
                ledger_head,
            }
            .sign_with_p384_scalar(scalar)
            .expect("sign member intent");
            ExecutionIntentV2::new(IntentKind::MemberMessage, dev, 1, ledger_head, sig)
                .encode_base64url()
                .expect("encode")
        };

    // Helper: push one queued item into session Loro doc `mq` list.
    let push_mq_item =
        |sid: &str, turn_id: &str, task: &str, cfg: Option<&Value>, intent: Option<&str>| {
            let doc = loro::LoroDoc::new();
            let draft = doc
                .get_movable_list("mq")
                .push_container(loro::LoroMap::new())
                .expect("mq row");
            draft.insert("userTurnId", turn_id).expect("userTurnId");
            draft.insert("userId", USER).expect("userId");
            draft.insert("task", task).expect("task");
            if let Some(c) = cfg {
                let cfg_map = draft
                    .insert_container("acpSessionConfig", loro::LoroMap::new())
                    .expect("acpSessionConfig");
                if let Some(obj) = c.as_object() {
                    for (k, v) in obj {
                        if let Some(s) = v.as_str() {
                            cfg_map.insert(k, s).expect("cfg str");
                        }
                    }
                }
            }
            if let Some(sig) = intent {
                draft.insert("e2eeIntent", sig).expect("e2eeIntent");
            }
            doc.commit();
            fx.hub
                .import_room_delta(
                    &fx.ws,
                    &lody_ports::DataPlaneRoom::Doc {
                        doc_id: format!("session-{sid}"),
                    },
                    lody_ports::DataPlaneDelta::DocUpdate {
                        data_base64: STANDARD
                            .encode(doc.export(loro::ExportMode::Snapshot).expect("snapshot")),
                    },
                )
                .expect("import mq delta");
        };

    // -------------------------------------------------------------------------
    // 1. Direct Roost turns: wrongly signed & unshared teammate must NOT launch
    //    an Agent; valid owner-signed Roost turn runs.
    // -------------------------------------------------------------------------
    let sid_direct = "sess-roost-gate-direct";
    seed(&fx, sid_direct, "roost");

    // 1a. Wrongly signed (signature covers different prompt than inputConfig).
    let wrong_sig = sign_member(
        sid_direct,
        "u-roost-wrong-sig",
        &json!({ "prompt": "benign prompt" }),
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_direct,
            &json!({
                "id": "u-roost-wrong-sig",
                "role": "user",
                "userId": USER,
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": "tampered prompt" }],
                "inputConfig": { "prompt": "tampered prompt" },
                "e2eeIntent": wrong_sig,
            }),
        )
        .expect("seed wrongly signed roost turn");
    let launches_before = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.notify_doc(sid_direct);
    fx.wait_roost_turn_handled(sid_direct, "u-roost-wrong-sig")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        launches_before,
        "wrongly signed Roost turn must not start an Agent"
    );
    let h_direct = history(&fx, sid_direct, "roost");
    assert_eq!(
        h_direct
            .iter()
            .find(|e| e["id"] == "u-roost-wrong-sig")
            .expect("wrong-sig row")["status"],
        "failed"
    );

    // 1b. Signed by unshared teammate.
    let unshared_cfg = json!({ "prompt": "unshared roost prompt" });
    let unshared_sig = sign_member(
        sid_direct,
        "u-roost-unshared",
        &unshared_cfg,
        unshared_dev,
        unshared_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_direct,
            &json!({
                "id": "u-roost-unshared",
                "role": "user",
                "userId": "user-unshared",
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:01.000Z",
                "items": [{ "type": "text", "text": "unshared roost prompt" }],
                "inputConfig": unshared_cfg,
                "e2eeIntent": unshared_sig,
            }),
        )
        .expect("seed unshared roost turn");
    fx.notify_doc(sid_direct);
    fx.wait_roost_turn_handled(sid_direct, "u-roost-unshared")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        launches_before,
        "unshared teammate Roost turn must not start an Agent"
    );

    // 1c. Valid owner-signed Roost turn succeeds.
    let ok_cfg = json!({ "prompt": "owner valid roost prompt" });
    let ok_sig = sign_member(
        sid_direct,
        "u-roost-ok",
        &ok_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_direct,
            &json!({
                "id": "u-roost-ok",
                "role": "user",
                "userId": USER,
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:02.000Z",
                "items": [{ "type": "text", "text": "owner valid roost prompt" }],
                "inputConfig": ok_cfg,
                "e2eeIntent": ok_sig,
            }),
        )
        .expect("seed valid roost turn");
    fx.notify_doc(sid_direct);
    fx.wait_roost_turn_handled(sid_direct, "u-roost-ok").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        launches_before + 1,
        "valid owner-signed Roost turn must launch an Agent"
    );

    // -------------------------------------------------------------------------
    // 2. Queued items (`mq`) on a Roost-backed encrypted session:
    //    unsigned & wrongly signed must not launch an Agent; validly signed
    //    runs with signed `acpSessionConfig.prompt` (ignoring tampered `task`).
    // -------------------------------------------------------------------------
    let sid_queue = "sess-roost-gate-queue";
    seed(&fx, sid_queue, "roost");
    let q_launches_before = fx.acp.fresh_launches.load(Ordering::SeqCst);

    // 2a. Unsigned queued item.
    push_mq_item(
        sid_queue,
        "q-roost-unsigned",
        "unsigned queued roost",
        Some(&json!({ "prompt": "unsigned queued roost" })),
        None,
    );
    fx.notify_doc(sid_queue);
    fx.wait_roost_turn_handled(sid_queue, "q-roost-unsigned")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        q_launches_before,
        "unsigned queued item promoted to Roost must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_queue, "roost")
            .iter()
            .find(|e| e["id"] == "q-roost-unsigned")
            .expect("promoted unsigned queued row")["status"],
        "failed"
    );

    // 2b. Wrongly signed queued item (signed for another turnId).
    let q_bad_cfg = json!({ "prompt": "bad sig queued roost" });
    let q_bad_sig = sign_member(
        sid_queue,
        "q-roost-other-id",
        &q_bad_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    push_mq_item(
        sid_queue,
        "q-roost-bad-sig",
        "bad sig queued roost",
        Some(&q_bad_cfg),
        Some(&q_bad_sig),
    );
    fx.notify_doc(sid_queue);
    fx.wait_roost_turn_handled(sid_queue, "q-roost-bad-sig")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        q_launches_before,
        "wrongly signed queued item promoted to Roost must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_queue, "roost")
            .iter()
            .find(|e| e["id"] == "q-roost-bad-sig")
            .expect("promoted bad-sig queued row")["status"],
        "failed"
    );

    // 2c. Validly signed queued item with tampered `task` runs signed prompt only.
    let q_ok_cfg = json!({ "prompt": "SIGNED_ROOST_QUEUED_PROMPT" });
    let q_ok_sig = sign_member(
        sid_queue,
        "q-roost-ok",
        &q_ok_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    push_mq_item(
        sid_queue,
        "q-roost-ok",
        "TAMPERED_ROOST_QUEUE_TASK",
        Some(&q_ok_cfg),
        Some(&q_ok_sig),
    );
    fx.notify_doc(sid_queue);
    fx.wait_roost_turn_handled(sid_queue, "q-roost-ok").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        q_launches_before + 1,
        "validly signed queued item promoted to Roost must run"
    );
    let seen_prompts = fx.acp.prompts.lock().expect("prompts lock").clone();
    assert!(
        seen_prompts
            .iter()
            .any(|(_, p)| p.contains("SIGNED_ROOST_QUEUED_PROMPT")),
        "queued Roost turn must send signed prompt; prompts={seen_prompts:?}"
    );
    assert!(
        !seen_prompts
            .iter()
            .any(|(_, p)| p.contains("TAMPERED_ROOST_QUEUE_TASK")),
        "queued Roost turn must never send tampered unsigned task text; prompts={seen_prompts:?}"
    );

    // -------------------------------------------------------------------------
    // 3. Steer on a Roost-backed encrypted session:
    //    unsigned & wrongly signed `pending_apply` rows (via meta steerTurnStatuses
    //    and via undelivered steer promotion) plus plaintext ConnectedMember
    //    `session/steer` RPC must not start an Agent.
    // -------------------------------------------------------------------------
    let sid_steer = "sess-roost-gate-steer";
    seed(&fx, sid_steer, "roost");
    let steer_launches_before = fx.acp.fresh_launches.load(Ordering::SeqCst);

    // 3a. Unsigned `pending_apply` Roost turn activated via `steerTurnStatuses`.
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_steer,
            &json!({
                "id": "steer-roost-unsigned",
                "role": "user",
                "userId": USER,
                "status": "pending_apply",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:10.000Z",
                "items": [{ "type": "text", "text": "unsigned roost steer" }],
                "inputConfig": { "prompt": "unsigned roost steer" },
            }),
        )
        .expect("seed unsigned roost steer");
    fx.hub
        .update_loro_session_meta_fields(
            &fx.ws,
            sid_steer,
            &BTreeMap::from([(
                "steerTurnStatuses".to_string(),
                json!({ "steer-roost-unsigned": "pending" }),
            )]),
        )
        .expect("set steerTurnStatuses");
    fx.notify_doc(sid_steer);
    fx.wait_roost_turn_handled(sid_steer, "steer-roost-unsigned")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        steer_launches_before,
        "unsigned Roost pending_apply steer must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_steer, "roost")
            .iter()
            .find(|e| e["id"] == "steer-roost-unsigned")
            .expect("unsigned steer row")["status"],
        "failed"
    );

    // 3b. Wrongly signed `pending_apply` Roost turn promoted by `steer_session_rpc` on idle session.
    let steer_bad_sig = sign_member(
        sid_steer,
        "steer-roost-bad-sig",
        &json!({ "prompt": "different steer prompt" }),
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_steer,
            &json!({
                "id": "steer-roost-bad-sig",
                "role": "user",
                "userId": USER,
                "status": "pending_apply",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:11.000Z",
                "items": [{ "type": "text", "text": "tampered roost steer" }],
                "inputConfig": { "prompt": "tampered roost steer" },
                "e2eeIntent": steer_bad_sig,
            }),
        )
        .expect("seed wrongly signed roost steer");
    let steer_out = fx
        .runtime
        .steer_session_rpc(
            &VerifiedPrincipal::LocalHost {
                caller_pid: Some(1),
                account_id: Some(UserId(USER.to_string())),
            },
            &fx.ws,
            &SessionId(sid_steer.to_string()),
            Some("u-nonexistent"),
            lody_ports::LoroPendingUserTurn {
                turn_id: "steer-roost-bad-sig".to_string(),
                user_id: Some(USER.to_string()),
                prompt: "tampered roost steer".to_string(),
                input_blocks: vec![],
                mcp_server_ids: vec![],
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("steer rpc requeue");
    assert!(!steer_out.applied);
    fx.wait_roost_turn_handled(sid_steer, "steer-roost-bad-sig")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        steer_launches_before,
        "wrongly signed Roost steer promoted from pending_apply must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_steer, "roost")
            .iter()
            .find(|e| e["id"] == "steer-roost-bad-sig")
            .expect("bad-sig steer row")["status"],
        "failed"
    );

    // 3c. Plaintext ConnectedMember `session/steer` RPC on encrypted Roost session is rejected.
    let cm_steer_err = fx
        .runtime
        .steer_session_rpc(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: lody_ports::ProfileId("cloud".to_string()),
                user_id: UserId(USER.to_string()),
            },
            &fx.ws,
            &SessionId(sid_steer.to_string()),
            Some("u-nonexistent"),
            lody_ports::LoroPendingUserTurn {
                turn_id: "steer-roost-cm".to_string(),
                user_id: Some(USER.to_string()),
                prompt: "plaintext connected member steer".to_string(),
                input_blocks: vec![],
                mcp_server_ids: vec![],
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect_err("ConnectedMember session/steer must be rejected on encrypted Roost workspace");
    assert_eq!(cm_steer_err.kind(), PortErrorKind::Forbidden);
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        steer_launches_before
    );

    // -------------------------------------------------------------------------
    // 4. Edit-and-resend on a Roost-backed encrypted session:
    //    4a. Direct Roost supersession + unsigned replacement must NOT launch.
    //    4b. Direct Roost supersession + wrongly signed replacement must NOT launch.
    //    4c. Plaintext ConnectedMember `session/edit-and-resend` (and `session/terminate`)
    //        via `verified_session_control` MUST be rejected with Forbidden and must NOT
    //        re-sign or start an Agent!
    // -------------------------------------------------------------------------
    let sid_edit = "sess-roost-gate-edit";
    seed(&fx, sid_edit, "roost");
    let orig_cfg = json!({ "prompt": "original signed roost turn" });
    let orig_sig = sign_member(
        sid_edit,
        "u-edit-orig",
        &orig_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_edit,
            &json!({
                "id": "u-edit-orig",
                "role": "user",
                "userId": USER,
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:20.000Z",
                "items": [{ "type": "text", "text": "original signed roost turn" }],
                "inputConfig": orig_cfg,
                "e2eeIntent": orig_sig,
            }),
        )
        .expect("seed original signed roost turn");
    fx.notify_doc(sid_edit);
    fx.wait_roost_turn_handled(sid_edit, "u-edit-orig").await;
    let edit_launches_after_orig = fx.acp.fresh_launches.load(Ordering::SeqCst);

    // 4a. Plaintext ConnectedMember `session/edit-and-resend` & `session/terminate` MUST fail closed.
    let cm_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_ports::ProfileId("cloud".to_string()),
        user_id: UserId(USER.to_string()),
    };
    let cm_term_err = fx
        .runtime
        .verified_session_control(
            &cm_caller,
            &fx.ws,
            "session/terminate",
            json!({ "sessionId": sid_edit }),
        )
        .expect_err("ConnectedMember session/terminate must be rejected on encrypted workspace");
    assert_eq!(cm_term_err.kind(), PortErrorKind::Forbidden);

    let cm_edit_err = fx
        .runtime
        .verified_session_control(
            &cm_caller,
            &fx.ws,
            "session/edit-and-resend",
            json!({
                "sessionId": sid_edit,
                "expectedUserTurnId": "u-edit-orig",
                "replacementUserTurnId": "u-edit-cm-bypass",
                "requestedByUserId": USER,
                "timestamp": "2026-01-01T00:00:21.000Z",
                "inputConfig": { "prompt": "attacker plaintext edit-and-resend" },
            }),
        )
        .expect_err(
            "ConnectedMember session/edit-and-resend must be rejected on encrypted Roost workspace",
        );
    assert_eq!(cm_edit_err.kind(), PortErrorKind::Forbidden);
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        edit_launches_after_orig,
        "rejected ConnectedMember edit-and-resend must not launch an Agent"
    );

    // 4b. Direct Roost supersession + unsigned replacement turn arriving via Roost.
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_edit,
            true,
            &LoroSessionDocMutation::ReplaceEditableTail {
                from_turn_id: "u-edit-orig".to_string(),
                turn_id: "u-edit-unsigned".to_string(),
                user_id: USER.to_string(),
                text: "unsigned roost replacement".to_string(),
                input_config: json!({ "prompt": "unsigned roost replacement" }),
                timestamp: "2026-01-01T00:00:22.000Z".to_string(),
                e2ee_intent: None,
            },
        )
        .expect("roost replace editable tail unsigned");
    fx.hub
        .update_loro_session_meta_fields(
            &fx.ws,
            sid_edit,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!("u-edit-unsigned")),
                ("lastHandledUserMsgId".to_string(), Value::Null),
            ]),
        )
        .expect("update meta for unsigned replacement");
    fx.notify_doc(sid_edit);
    fx.wait_roost_turn_handled(sid_edit, "u-edit-unsigned")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        edit_launches_after_orig,
        "unsigned Roost edit-and-resend replacement must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_edit, "roost")
            .iter()
            .find(|e| e["id"] == "u-edit-unsigned")
            .expect("unsigned replacement row")["status"],
        "failed"
    );

    // 4c. Direct Roost supersession + wrongly signed replacement turn arriving via Roost.
    let edit_bad_sig = sign_member(
        sid_edit,
        "u-edit-bad-sig",
        &json!({ "prompt": "different replacement prompt" }),
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_edit,
            true,
            &LoroSessionDocMutation::ReplaceEditableTail {
                from_turn_id: "u-edit-unsigned".to_string(),
                turn_id: "u-edit-bad-sig".to_string(),
                user_id: USER.to_string(),
                text: "tampered roost replacement".to_string(),
                input_config: json!({ "prompt": "tampered roost replacement" }),
                timestamp: "2026-01-01T00:00:23.000Z".to_string(),
                e2ee_intent: Some(edit_bad_sig),
            },
        )
        .expect("roost replace editable tail wrongly signed");
    fx.hub
        .update_loro_session_meta_fields(
            &fx.ws,
            sid_edit,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!("u-edit-bad-sig")),
                ("lastHandledUserMsgId".to_string(), Value::Null),
            ]),
        )
        .expect("update meta for wrongly signed replacement");
    fx.notify_doc(sid_edit);
    fx.wait_roost_turn_handled(sid_edit, "u-edit-bad-sig").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        edit_launches_after_orig,
        "wrongly signed Roost edit-and-resend replacement must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_edit, "roost")
            .iter()
            .find(|e| e["id"] == "u-edit-bad-sig")
            .expect("wrongly signed replacement row")["status"],
        "failed"
    );

    fx.runtime.shutdown().await;
}
