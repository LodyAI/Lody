use super::*;
use lody_agent::StdioAcpLauncher;
use lody_engine::LoroEngineHub;
use lody_kernel::{
    FrozenTurnInvocation, Generation, KernelAction, KernelEvent, SessionState, TurnSourceKind,
    WarmAgentHandle, step,
};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSpawnSpec, MachineId, VirtualClock,
};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

#[tokio::test]
async fn a_partial_owned_input_or_newer_activation_cannot_trigger_legacy_continuation() {
    let hub = LoroEngineHub::in_memory(MachineId("machine".to_owned()));
    let ws = WorkspaceId("workspace".to_owned());
    let sid = "recover-superseded";
    let room = format!("session-{sid}");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &room], &json!(true)),
            (&["m", &room, "machineId"], &json!("machine")),
            (&["m", &room, "historyBackend"], &json!("roost")),
            (&["m", &room, "processingOwnedInputId"], &json!("started")),
        ],
    )
    .expect("owned processing marker is visible before its proof");
    hub.roost_append_raw_entry(
        &ws,
        sid,
        &json!({
            "id":"started", "role":"user", "status":"processing", "items":[]
        }),
    )
    .expect("save interrupted request");
    let meta = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
    let sink = LoroHistorySink {
        writer: None,
        data_plane: hub.clone(),
        push_sink: Arc::new(RwLock::new(None)),
        roost_mutated: Arc::new(RwLock::new(None)),
        clock: Arc::new(VirtualClock::new(2_000)),
        workspace_id: ws.clone(),
        session_id: sid.to_string(),
        is_roost: true,
        unconfirmed_write_error: Arc::new(Mutex::new(None)),
        pending_tool_details: Arc::new(Mutex::new(Default::default())),
        worktree: None,
        data_dir: None,
    };
    // A legacy processing copy may arrive before the queue revision
    // and receipt. Neither terminal status nor a new prompt is justified.
    assert!(!reconcile_loro_session_startup_processing(&sink, false, &meta, "started", None).await);
    let entries = hub.roost_read_raw_entries(&ws, sid).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["status"], "processing");
    hub.update_loro_session_meta_fields(
        &ws,
        sid,
        &BTreeMap::from([
            ("processingOwnedInputId".into(), Value::Null),
            ("processingUserMsgId".into(), json!("started")),
            ("latestUserMsgId".into(), json!("newer")),
        ]),
    )
    .unwrap();
    let meta = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
    assert!(reconcile_loro_session_startup_processing(&sink, false, &meta, "started", None).await);
    let updated = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
    assert_eq!(updated.latest_user_msg_id.as_deref(), Some("newer"));
    assert!(updated.processing_user_msg_id.is_none());
    let entries = hub.roost_read_raw_entries(&ws, sid).unwrap();
    assert_eq!(entries[0]["status"], "canceled");
    assert!(
        !entries
            .iter()
            .any(|row| row["id"] == "lody-continue-started")
    );
}

fn drive_tool_call_events_through_kernel_and_sink<'a>(
    state: &mut SessionState,
    events: impl IntoIterator<Item = AcpInboundEvent>,
    generation: Generation,
    sink: &'a LoroHistorySink,
    turn_id: &'a str,
    assistant_id: &'a str,
) -> impl std::future::Future<Output = ()> + 'a {
    let mut actions_to_run = Vec::new();
    for ev in events {
        if let AcpInboundEvent::ToolCallDetail {
            tool_call_id,
            title,
            status,
            kind,
            raw_input,
            raw_output,
            content,
            meta,
            locations,
            tool_name,
        } = ev
        {
            let (next_state, actions) = step(
                state.clone(),
                KernelEvent::AgentToolCallDetail {
                    generation,
                    tool_call_id,
                    title,
                    status,
                    kind,
                    raw_input,
                    raw_output,
                    content,
                    meta,
                    locations,
                    tool_name,
                    observed_at_ms: 2_000,
                },
            );
            *state = next_state;
            actions_to_run.extend(actions);
        }
    }
    async move {
        for action in actions_to_run {
            if let KernelAction::RecordToolCallDetail {
                tool_call_id,
                title,
                status,
                kind,
                raw_input,
                raw_output,
                content,
                meta,
                locations,
                tool_name,
                ..
            } = action
            {
                sink.upsert_tool_detail(
                    turn_id,
                    assistant_id,
                    ToolCallDetailInput {
                        tool_call_id,
                        title,
                        status,
                        kind,
                        raw_input,
                        raw_output,
                        content,
                        meta,
                        locations,
                        tool_name,
                        now_ms: 2_000,
                    },
                )
                .await;
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_call_meta_claude_tool_response_survives_agent_kernel_sink_to_session_loro() {
    let temp = tempfile::tempdir().unwrap();
    let script_path = temp.path().join("mock-claude-tool-meta.mjs");
    let script = r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {} }
    }) + "\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-claude-meta-1" }
    }) + "\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-claude-meta-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-claude-1",
          title: "Read src/main.rs",
          status: "in_progress",
          kind: "read",
          locations: [{ path: "src/main.rs", line: 42 }],
          _meta: { lody: { toolName: "Read" } }
        }
      }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-claude-meta-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-claude-1",
          status: "completed",
          rawOutput: { ok: true },
          _meta: {
            claudeCode: {
              toolResponse: { file: { filePath: "src/main.rs", numLines: 10 } }
            }
          }
        }
      }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" }
    }) + "\n");
  }
});
"#;
    std::fs::write(&script_path, script).unwrap();

    struct ChanSink(mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChanSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            drop(self.0.send(event));
        }
    }

    let (tx, rx) = mpsc::channel::<AcpInboundEvent>();
    let launcher = StdioAcpLauncher::new(1);
    let session = launcher
        .launch_session(
            &AcpSpawnSpec {
                adapter_id: "claude".to_string(),
                command: PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(ChanSink(tx)),
        )
        .expect("launch mock acp");

    session.send_prompt("read main.rs").expect("send prompt");
    let mut inbound = Vec::new();
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        let done = matches!(ev, AcpInboundEvent::PromptFinished { .. });
        inbound.push(ev);
        if done {
            break;
        }
    }
    assert!(
        inbound
            .iter()
            .any(|e| matches!(e, AcpInboundEvent::ToolCallDetail { .. })),
        "expected ToolCallDetail events from lody-agent"
    );
    drop(session.terminate());

    let hub =
        LoroEngineHub::open_dir(temp.path().join("engine"), MachineId("m1".to_string())).unwrap();
    let dp: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
    let ws = WorkspaceId("local".to_string());
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(2_000));

    for is_roost in [true, false] {
        let sid = if is_roost {
            "sess-meta-roost"
        } else {
            "sess-meta-loro"
        };
        let turn_id = "turn-1";
        let assistant_id = "assistant-turn-1";
        if is_roost {
            dp.roost_upsert_raw_entry(
                &ws,
                sid,
                &json!({
                    "id": turn_id,
                    "role": "user",
                    "status": "pending",
                    "items": [{ "type": "text", "text": "read main.rs" }]
                }),
            )
            .unwrap();
        }

        let sink = LoroHistorySink {
            data_plane: Arc::clone(&dp),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            clock: Arc::clone(&clock),
            workspace_id: ws.clone(),
            session_id: sid.to_string(),
            is_roost,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Arc::new(Mutex::new(Default::default())),
            worktree: None,
            data_dir: None,
        };
        sink.mark_turn_processing(turn_id, assistant_id, 2_000, "2026-12-12T00:00:00Z", None)
            .await;

        let state = SessionState::new(sid, false, 0);
        let (next_state, _) = step(
            state,
            KernelEvent::SubmitInput {
                invocation: FrozenTurnInvocation {
                    turn_id: turn_id.to_string(),
                    requester_user_id: "u1".to_string(),
                    prompt_text: "read main.rs".to_string(),
                    source: TurnSourceKind::Human,
                    adapter_id: "claude".to_string(),
                    mcp_selection_digest: String::new(),
                    signed_intent_verified: true,
                    from_inbox: false,
                },
            },
        );
        let (next_state, _) = step(
            next_state,
            KernelEvent::UserTurnBecameDurable {
                turn_id: turn_id.to_string(),
            },
        );
        let (mut next_state, _) = step(
            next_state,
            KernelEvent::AgentPrepared {
                generation: Generation(1),
                agent: WarmAgentHandle {
                    agent_instance_id: "agent-1".to_string(),
                    adapter_id: "claude".to_string(),
                    mcp_selection_digest: String::new(),
                    owner_user_id: "u1".to_string(),
                    advertises_session_activity: false,
                    reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                },
            },
        );

        drive_tool_call_events_through_kernel_and_sink(
            &mut next_state,
            inbound.clone(),
            Generation(1),
            &sink,
            turn_id,
            assistant_id,
        )
        .await;

        let entries = dp.read_history_entries(&ws, sid, is_roost).unwrap();
        let assistant_entry = entries
            .iter()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id))
            .expect("persisted assistant rawEntry");
        let tc_item = assistant_entry
            .get("items")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|it| it.get("toolCallId").and_then(Value::as_str) == Some("tc-claude-1"))
            })
            .expect("persisted tool_call item");
        assert_eq!(
            tc_item.get("status").and_then(Value::as_str),
            Some("completed")
        );
        assert_eq!(
            tc_item.get("toolName").and_then(Value::as_str),
            Some("Read")
        );
        assert_eq!(
            tc_item.pointer("/locations/0/path").and_then(Value::as_str),
            Some("src/main.rs")
        );
        assert_eq!(
            tc_item.pointer("/rawOutput/ok").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            tc_item
                .pointer("/_meta/lody/toolName")
                .and_then(Value::as_str),
            Some("Read")
        );
        assert_eq!(
            tc_item
                .pointer("/_meta/claudeCode/toolResponse/file/filePath")
                .and_then(Value::as_str),
            Some("src/main.rs")
        );
        assert_eq!(
            tc_item
                .pointer("/_meta/claudeCode/toolResponse/file/numLines")
                .and_then(Value::as_i64),
            Some(10)
        );
    }
}

#[test]
fn port_history_sink_block_merge_preserves_raw_output_locations_and_meta() {
    let mut blocks = Vec::new();
    apply_tool_detail_to_blocks(
        &mut blocks,
        ToolCallDetailInput {
            tool_call_id: "tc-1".to_string(),
            title: Some("Read".to_string()),
            status: "in_progress".to_string(),
            kind: Some("read".to_string()),
            raw_input: Some(json!({ "path": "a.rs" })),
            raw_output: None,
            content: None,
            meta: Some(json!({ "lody": { "toolName": "Read" } })),
            locations: vec![json!({ "path": "a.rs", "line": 1 })],
            tool_name: Some("Read".to_string()),
            now_ms: 100,
        },
    );
    apply_tool_detail_to_blocks(
        &mut blocks,
        ToolCallDetailInput {
            tool_call_id: "tc-1".to_string(),
            title: None,
            status: "completed".to_string(),
            kind: None,
            raw_input: None,
            raw_output: Some(json!({ "ok": true })),
            content: None,
            meta: Some(json!({ "claudeCode": { "toolResponse": { "lines": 5 } } })),
            locations: Vec::new(),
            tool_name: None,
            now_ms: 200,
        },
    );
    assert_eq!(blocks.len(), 1);
    match &blocks[0] {
        HistoryBlock::ToolCall {
            status,
            raw_output,
            meta,
            locations,
            tool_name,
            ..
        } => {
            assert_eq!(status, "completed");
            assert_eq!(
                raw_output
                    .as_ref()
                    .and_then(|v| v.get("ok"))
                    .and_then(Value::as_bool),
                Some(true)
            );
            assert_eq!(
                meta.as_ref()
                    .and_then(|m| m.pointer("/claudeCode/toolResponse/lines"))
                    .and_then(Value::as_i64),
                Some(5)
            );
            assert_eq!(
                meta.as_ref()
                    .and_then(|m| m.pointer("/lody/toolName"))
                    .and_then(Value::as_str),
                Some("Read")
            );
            assert_eq!(locations.len(), 1);
            assert_eq!(tool_name.as_deref(), Some("Read"));
        }
        other => panic!("expected ToolCall block, got {other:?}"),
    }
}

#[tokio::test]
async fn publish_permission_prompt_updates_meta_even_when_history_write_fails() {
    struct StubDp {
        fail_meta: bool,
        meta_updates: Mutex<Vec<BTreeMap<String, Value>>>,
    }

    impl DataPlaneSyncPort for StubDp {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            Ok(lody_ports::DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }

        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: bool,
            _: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated history write failure",
            ))
        }

        fn update_loro_session_meta_fields(
            &self,
            _: &WorkspaceId,
            _: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            if self.fail_meta {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "simulated meta write failure",
                ));
            }
            self.meta_updates.lock().push(fields.clone());
            Ok(())
        }
    }

    #[derive(Default)]
    struct StubPush {
        rooms: Mutex<Vec<DataPlaneRoom>>,
        presences: Mutex<Vec<Option<Value>>>,
    }

    impl DataPlanePushSink for StubPush {
        fn notify_room_updated(&self, _: &str, room: DataPlaneRoom) {
            self.rooms.lock().push(room);
        }

        fn push_session_presence(&self, _: &str, _: &str, status: Option<Value>) {
            self.presences.lock().push(status);
        }
    }

    for fail_meta in [false, true] {
        let dp = Arc::new(StubDp {
            fail_meta,
            meta_updates: Mutex::new(Vec::new()),
        });
        let push = Arc::new(StubPush::default());
        let sink = LoroHistorySink {
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            push_sink: Arc::new(RwLock::new(Some(
                Arc::clone(&push) as Arc<dyn DataPlanePushSink>
            ))),
            roost_mutated: Arc::new(RwLock::new(None)),
            clock: Arc::new(VirtualClock::new(5_000)),
            workspace_id: WorkspaceId("ws-perm".to_string()),
            session_id: "sess-perm".to_string(),
            is_roost: true,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Arc::new(Mutex::new(Default::default())),
            worktree: None,
            data_dir: None,
        };

        sink.publish_permission_prompt(
            "turn-1",
            "assistant-1",
            PermissionPromptInput {
                request_id: "req-1".to_string(),
                tool_call_id: "tc-1".to_string(),
                title: Some("Edit file".to_string()),
                options: vec![json!({ "optionId": "allow-once", "kind": "allow_once" })],
                meta: None,
                now_ms: 5_000,
            },
        )
        .await;

        assert!(sink.has_unconfirmed_write_error());
        assert_eq!(
            push.presences.lock().as_slice(),
            &[Some(json!({ "type": "requestPermission" }))]
        );
        let rooms = push.rooms.lock().clone();
        assert!(
            !rooms.iter().any(|r| matches!(r, DataPlaneRoom::Doc { .. })),
            "failed history write must not emit doc room notification"
        );
        if fail_meta {
            assert!(dp.meta_updates.lock().is_empty());
            assert!(!rooms.iter().any(|r| matches!(r, DataPlaneRoom::Meta)));
        } else {
            let updates = dp.meta_updates.lock();
            assert_eq!(updates.len(), 1);
            assert_eq!(
                updates[0].get("status"),
                Some(&json!({ "type": "requestPermission" }))
            );
            assert_eq!(updates[0].get("awaitingUserSince"), Some(&json!(5_000)));
            assert!(rooms.iter().any(|r| matches!(r, DataPlaneRoom::Meta)));
        }
    }
}
