//! `session/terminate` and `session/edit-and-resend` business assumptions: terminate stops
//! one Session's agent and nothing else; an edit replaces the last user message and what
//! followed it, and the agent continues from the point before that message.

#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::session_fork::{Fixture, MID};
use super::*;
use lody_app::ApplicationService as _;
use lody_ports::{DataPlaneRoom, DataPlaneSyncPort as _, LoroSessionDocMutation};
use serde_json::Value;
use std::collections::BTreeMap;

const USER: &str = "user-local";

#[path = "input_delivery.rs"]
mod input_delivery;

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
async fn local_edit_retains_its_own_file_and_runs_once_across_lost_replies() {
    let mut fx = Fixture::new();
    fx.ws = WorkspaceId("lw_edit".to_owned());
    seed_claude_config(&fx);
    let sid = "local-edit-replay";
    let uid = "local:owner";
    fx.seed_session_meta(
        sid,
        "roost",
        vec![
            ("userId", json!(uid)),
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    fx.hub
        .flock_put_batch(
            &fx.ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", &format!("machine-{MID}"), "ownerUserId"],
                &json!(uid),
            )],
        )
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let prepare = |name: &str| {
        let path = dir.path().join(name);
        std::fs::write(&path, name.as_bytes()).unwrap();
        let prepared = fx
            .runtime
            .session_attachments()
            .unwrap()
            .prepare_attachment(&lody_ports::PrepareAttachmentRequest {
                workspace_id: fx.ws.clone(),
                session_id: lody_ports::SessionId(sid.to_owned()),
                path,
                kind: "file".to_owned(),
                file_name: name.to_owned(),
                mime_type: "text/plain".to_owned(),
            })
            .unwrap();
        json!(prepared)
    };
    let kept = prepare("kept.txt");
    let other = prepare("other.txt");
    let blocks = json!([{"type":"text","text":"before"}, kept]);
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid,
            &json!({
                "id":"u1", "role":"user", "status":"handled", "userId":uid,
                "items":blocks, "inputConfig":{"prompt":"before","inputBlocks":blocks}
            }),
        )
        .unwrap();
    let before = history(&fx, sid, "roost");
    let submit = |file: &Value, text: &str| {
        let params = json!({
            "sessionId":sid, "expectedUserTurnId":"u1", "replacementUserTurnId":"edit-u2",
            "requestedByUserId":uid, "timestamp":"2026-01-02T00:00:00.000Z",
            "inputConfig":{"prompt":text, "inputBlocks":[{"type":"text","text":text},file]}
        });
        let (runtime, ws, original) = (fx.runtime.clone(), fx.ws.clone(), before[0].clone());
        tokio::task::spawn_blocking(move || {
            let caller = VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId(uid.to_owned())),
            };
            runtime
                .edit_local_roost(&caller, &MachineId(MID.to_owned()), &ws, &original, params)
                .unwrap()
        })
    };
    let denied = submit(&other, "after").await.unwrap();
    assert_eq!(
        denied["error"]["code"], "USER_TURN_NOT_EDITABLE",
        "{denied}"
    );
    assert_eq!(history(&fx, sid, "roost"), before);
    let first = submit(&kept, "after").await.unwrap();
    assert_eq!(first["success"], true, "{first}");
    fx.wait_roost_turn_handled(sid, "edit-u2").await;
    let replay = submit(&kept, "after").await.unwrap();
    assert_eq!(replay["deduplicated"], true, "{replay}");
    let changed = submit(&kept, "different").await.unwrap();
    assert_eq!(changed["error"]["code"], "STALE_USER_TURN", "{changed}");
    assert_eq!(user_turns(&fx, sid, "roost"), ["edit-u2"]);
    let rows = history(&fx, sid, "roost");
    assert_eq!(rows[0]["items"][1], kept);
    assert_eq!(
        rows.iter().filter(|row| row["role"] == "assistant").count(),
        1
    );
    let prompts = fx.acp.prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].1.ends_with("after"));
    fx.runtime.shutdown().await;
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

#[path = "session_edit/encrypted_writes.rs"]
mod encrypted_writes;

#[path = "session_edit/encrypted_auth_gates.rs"]
mod encrypted_auth_gates;
