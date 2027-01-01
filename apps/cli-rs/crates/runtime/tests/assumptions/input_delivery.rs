//! Authenticated storage, document wake-ups and Agent outcomes exercise the
//! same daemon and real underlying session stores as queue and edit tests.
use super::*;
use lody_ports::{
    AcpInboundEvent, DataPlanePushSink,
    input_queue::{QueueContext, QueueReceipt, QueueRequest, QueueStep},
};

#[derive(Default)]
struct Changes(tokio::sync::Notify);
impl DataPlanePushSink for Changes {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
        self.0.notify_one();
    }
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {
        self.0.notify_one();
    }
}
impl Changes {
    async fn until<T>(&self, mut check: impl FnMut() -> Option<T>) -> T {
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let changed = self.0.notified();
                if let Some(result) = check() {
                    return result;
                }
                changed.await;
            }
        })
        .await
        .expect("timed out waiting for a durable session change")
    }
}

fn request(sid: &str, backend: &str, id: &str, target: Option<&str>) -> Value {
    json!({"sessionId":sid,"machineId":MID,"userId":USER,"operationId":format!("dispatch:{id}"),
           "command":{"action":"dispatch","inputId":id,"historyBackend":backend,"expectedTurnId":target,
           "body":{"task":id,"acpSessionConfig":{"prompt":id,"inputBlocks":[{"type":"text","text":id}]}}}})
}

fn checkpoint(fx: &Fixture, sid: &str, step: QueueStep<'_>) -> Option<QueueReceipt> {
    fx.hub
        .session_input_queue(
            &QueueContext {
                workspace_id: &fx.ws,
                session_id: sid,
                machine_id: MID,
                user_id: USER,
                now_ms: 1,
                timestamp: "2026-01-01T00:00:00.000Z",
            },
            step,
        )
        .unwrap()
        .receipt
}

fn inspect(fx: &Fixture, params: &Value) -> QueueReceipt {
    let req: QueueRequest = serde_json::from_value(params.clone()).unwrap();
    checkpoint(fx, &req.session_id, QueueStep::Inspect { request: &req })
        .expect("the host retained this operation")
}

fn store(fx: &Fixture, params: &Value) -> QueueReceipt {
    let req: QueueRequest = serde_json::from_value(params.clone()).unwrap();
    checkpoint(
        fx,
        &req.session_id,
        QueueStep::Decide {
            request: &req,
            interrupt_target_matches: false,
        },
    )
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn document_and_rpc_wake_one_execution_and_settle_each_owned_input() {
    for backend in ["loro", "roost"] {
        let fx = builtin_fixture();
        let sid = "owned";
        seed(&fx, sid, backend);
        let changes = Arc::new(Changes::default());
        fx.hub.set_push_sink(changes.clone());
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        *fx.acp.held_events.lock().unwrap() = Some(tx);
        fx.acp.hold_prompts.store(true, Ordering::SeqCst);
        let first = request(sid, backend, "a", None);
        // Crash boundary after the durable decision, without the RPC wake.
        assert_eq!(store(&fx, &first).state, "claimed");
        fx.notify_doc(sid);
        let sink = events.recv().await.unwrap();
        let target = "assistant-a";
        let second = request(sid, backend, "b", Some(target));
        let batched = request(sid, backend, "b2", Some(target));
        assert_eq!(store(&fx, &second).state, "claimed");
        assert_eq!(store(&fx, &batched).state, "claimed");
        // A single document notification must drain both claims while the
        // target prompt is still running, without waiting for another RPC.
        fx.notify_doc(sid);
        changes
            .until(|| (inspect(&fx, &batched).outcome.as_deref() == Some("applied")).then_some(()))
            .await;
        let third = request(sid, backend, "c", Some(target));
        let method = "session/queue-operation";
        let accepted = control(&fx, method, third.clone()).await;
        assert_eq!(accepted["receipt"]["destinationId"], "c");
        let replay = control(&fx, method, third.clone()).await;
        assert_eq!(
            replay["receipt"]["revisionId"],
            accepted["receipt"]["revisionId"]
        );
        changes
            .until(|| (inspect(&fx, &third).outcome.as_deref() == Some("applied")).then_some(()))
            .await;
        // The desktop and phone can promote the same mq row through different
        // protocols. Neither order may reserve a second delivery before sync.
        assert_eq!(
            legacy_steer(&fx, sid, "c", target).unwrap_err().kind(),
            lody_ports::PortErrorKind::Conflict
        );
        assert!(legacy_steer(&fx, sid, "late", target).unwrap().applied);
        let competing = request(sid, backend, "late", Some(target));
        let refused = control(&fx, method, competing).await;
        assert_eq!(refused["receipt"]["state"], "rejected", "{refused}");
        assert_eq!(refused["receipt"]["outcome"], "input_conflict");
        assert!(legacy_steer(&fx, sid, "late", target).unwrap().applied);
        post(&fx, sid, backend, "late", "late");

        // The next Steer loses its external ACK. Neither a document event
        // nor another authenticated storage request can repeat this call.
        *fx.acp.steer_result.lock().unwrap() = Some(SteerVerdict::Unknown);
        let fourth = request(sid, backend, "d", Some(target));
        control(&fx, method, fourth.clone()).await;
        changes
            .until(|| {
                (inspect(&fx, &fourth).outcome.as_deref() == Some("delivery-unknown")).then_some(())
            })
            .await;
        fx.notify_doc(sid);
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "answer".into(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        changes
            .until(|| inspect(&fx, &first).delivery?.terminal)
            .await;
        for input in [&first, &second, &batched, &third] {
            let reply = control(&fx, method, input.clone()).await;
            let delivery = &reply["receipt"]["delivery"];
            assert_eq!(delivery["executionId"], target, "{reply}");
            assert_eq!(delivery["terminal"], "handled", "{reply}");
        }
        let unknown = control(&fx, method, fourth).await;
        assert_eq!(unknown["receipt"]["delivery"]["phase"], "unknown");
        assert!(unknown["receipt"]["delivery"]["terminal"].is_null());
        assert_eq!(fx.acp.prompts.lock().unwrap().len(), 1);
        assert_eq!(
            fx.acp.steers.lock().unwrap().as_slice(),
            ["b", "b2", "c", "late", "d"]
        );
        assert_eq!(
            user_turns(&fx, sid, backend),
            ["a", "b", "b2", "c", "late", "d"]
        );
        fx.runtime.shutdown().await;
    }
}

fn legacy_steer(
    fx: &Fixture,
    sid: &str,
    id: &str,
    target: &str,
) -> lody_ports::PortResult<lody_app::SessionSteerRpcOutcome> {
    let legacy = lody_ports::LoroPendingUserTurn {
        turn_id: id.into(),
        user_id: Some(USER.into()),
        prompt: id.into(),
        input_blocks: vec![],
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending_apply".into(),
    };
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(USER.into())),
    };
    fx.runtime.steer_session_rpc(
        &caller,
        &fx.ws,
        &SessionId(sid.into()),
        Some(target),
        legacy,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn refused_legacy_loro_steer_allows_one_follow_up_but_no_second_dispatch() {
    let fx = builtin_fixture();
    let sid = "loro-fallback";
    seed(&fx, sid, "loro");
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    *fx.acp.held_events.lock().unwrap() = Some(tx);
    fx.acp.hold_prompts.store(true, Ordering::SeqCst);
    post(&fx, sid, "loro", "a", "a");
    let current = events.recv().await.unwrap();
    let steer = || legacy_steer(&fx, sid, "b", "assistant-a").unwrap();
    *fx.acp.steer_result.lock().unwrap() = Some(SteerVerdict::NotApplied);
    let refusal = steer();
    assert_eq!(refusal.disposition, "no-active-turn");
    assert!(!refusal.recovery_owned);
    let competing = request(sid, "loro", "b", Some("assistant-a"));
    let reply = control(&fx, "session/queue-operation", competing).await;
    assert_eq!(reply["receipt"]["outcome"], "input_conflict", "{reply}");
    assert_eq!(steer(), refusal);

    fx.acp.hold_prompts.store(false, Ordering::SeqCst);
    current.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".into(),
    });
    send(&fx, sid, "loro", "b", "b").await;
    assert!(steer().recovery_owned);
    assert_eq!(fx.acp.steers.lock().unwrap().as_slice(), ["b"]);
    assert_eq!(fx.acp.prompts.lock().unwrap().len(), 2);
    assert_eq!(user_turns(&fx, sid, "loro"), ["a", "b"]);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn refused_steer_and_stale_target_activate_once_without_injecting_into_the_successor() {
    for backend in ["loro", "roost"] {
        let fx = builtin_fixture();
        let sid = "fallback";
        seed(&fx, sid, backend);
        let changes = Arc::new(Changes::default());
        fx.hub.set_push_sink(changes.clone());
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        *fx.acp.held_events.lock().unwrap() = Some(tx);
        fx.acp.hold_prompts.store(true, Ordering::SeqCst);
        let method = "session/queue-operation";
        let target = "assistant-a";
        let first = request(sid, backend, "a", None);
        let second = request(sid, backend, "b", Some(target));
        let third = request(sid, backend, "c", Some(target));
        control(&fx, method, first.clone()).await;
        let current = events.recv().await.unwrap();

        let (started, entered) = tokio::sync::oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        *fx.acp.steer_result.lock().unwrap() = Some(SteerVerdict::NotApplied);
        *fx.acp.steer_gate.lock().unwrap() = Some((started, gate));
        control(&fx, method, second.clone()).await;
        entered.await.unwrap();
        // A repeated storage request must not wait behind the provider. It
        // reads the existing in-flight claim without authorizing a second call.
        let replay = control(&fx, method, second.clone()).await;
        assert_eq!(replay["receipt"]["delivery"]["executionId"], target);
        assert_eq!(replay["receipt"]["outcome"], "submitting");
        release.send(()).unwrap();
        changes
            .until(|| {
                (inspect(&fx, &second).outcome.as_deref() == Some("not-applied")).then_some(())
            })
            .await;
        assert_eq!(
            legacy_steer(&fx, sid, "b", target).unwrap_err().kind(),
            lody_ports::PortErrorKind::Conflict
        );

        current.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "a done".into(),
        });
        current.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        let next = events.recv().await.unwrap();
        assert_eq!(
            inspect(&fx, &second)
                .delivery
                .unwrap()
                .execution_id
                .as_deref(),
            Some("assistant-b")
        );
        control(&fx, method, third.clone()).await;
        changes
            .until(|| {
                (inspect(&fx, &third).outcome.as_deref() == Some("not-applied")).then_some(())
            })
            .await;
        fx.notify_doc(sid);
        fx.acp.hold_prompts.store(false, Ordering::SeqCst);
        next.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "b done".into(),
        });
        next.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        changes
            .until(|| inspect(&fx, &third).delivery?.terminal)
            .await;
        for (input, id) in [(&first, "a"), (&second, "b"), (&third, "c")] {
            let replay = control(&fx, method, input.clone()).await;
            assert_eq!(
                replay["receipt"]["delivery"]["terminal"], "handled",
                "{replay}"
            );
            assert_eq!(
                replay["receipt"]["delivery"]["executionId"],
                format!("assistant-{id}")
            );
        }
        assert_eq!(fx.acp.steers.lock().unwrap().as_slice(), ["b"]);
        assert_eq!(
            fx.acp
                .prompts
                .lock()
                .unwrap()
                .iter()
                .map(|(_, text)| text.as_str())
                .collect::<Vec<_>>(),
            ["a", "b", "c"]
        );
        assert_eq!(user_turns(&fx, sid, backend), ["a", "b", "c"]);
        fx.runtime.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queue_operation_replay_after_automatic_delivery_preserves_one_original_input() {
    let fx = builtin_fixture();
    let method = "session/queue-operation";
    for backend in ["loro", "roost"] {
        let sid = format!("queued-{backend}");
        seed(&fx, &sid, backend);
        let mut request = json!({
            "sessionId":sid,"userId":USER,"machineId":MID,"operationId":"enqueue:q",
            "command":{"action":"enqueue","inputId":"q","body":{"task":"original",
                "acpSessionConfig":{"prompt":"original","inputBlocks":[{"type":"text","text":"original"}]}}}
        });
        // A local IPC connection without an account cannot borrow the owner
        // named in the request, even if it knows a real session and machine.
        for account_id in [None, Some(UserId("other".into()))] {
            let (runtime, ws, params) = (fx.runtime.clone(), fx.ws.clone(), request.clone());
            let denied = tokio::task::spawn_blocking(move || {
                runtime.verified_session_control(
                    &VerifiedPrincipal::LocalHost {
                        caller_pid: None,
                        account_id,
                    },
                    &ws,
                    method,
                    params,
                )
            })
            .await
            .unwrap()
            .unwrap_err();
            assert_eq!(denied.kind(), lody_ports::PortErrorKind::Forbidden);
        }
        assert!(history(&fx, &sid, backend).is_empty());
        let accepted = control(&fx, method, request.clone()).await;
        assert_eq!(accepted["receipt"]["state"], "accepted");
        fx.wait_roost_turn_handled(&sid, "q").await;
        assert_eq!(control(&fx, method, request.clone()).await, accepted);
        request["command"]["body"]["task"] = json!("replacement");
        assert_eq!(
            control(&fx, method, request.clone()).await["receipt"]["outcome"],
            "operation_conflict"
        );
        request["operationId"] = json!("steer");
        request["command"] = json!({"action":"steer","revisionId":accepted["receipt"]["revisionId"],"expectedTurnId":"another"});
        let late = control(&fx, method, request).await;
        assert_eq!(late["receipt"]["outcome"], "claimed");
        assert_eq!(late["receipt"]["destinationId"], "q");
        assert_eq!(user_turns(&fx, &sid, backend), vec!["q"]);
        let rows = history(&fx, &sid, backend);
        assert_eq!(
            rows.iter()
                .filter(|item| item["role"] == "assistant")
                .count(),
            1
        );
        assert_eq!(rows[0]["inputConfig"]["prompt"], "original");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupt_requires_the_observed_turn_and_never_consumes_an_edited_revision() {
    for backend in ["loro", "roost"] {
        let fx = builtin_fixture();
        let sid = "queue-interrupt";
        seed(&fx, sid, backend);
        fx.acp.hold_prompts.store(true, Ordering::SeqCst);
        post(&fx, sid, backend, "running", "in progress");
        fx.wait_until("the original prompt", || {
            !fx.acp.prompts.lock().unwrap().is_empty()
        })
        .await;
        let selected = history(&fx, sid, backend)
            .into_iter()
            .find(|row| row["role"] == "assistant")
            .expect("active assistant")["id"]
            .clone();
        let request = |id: &str, command: Value| {
            control(
                &fx,
                "session/queue-operation",
                json!({
                    "sessionId":sid,"machineId":MID,"userId":USER,"operationId":id,"command":command,
                }),
            )
        };
        let content = |text: &str| {
            json!({"task":text,"acpSessionConfig":{"prompt":text,
            "inputBlocks":[{"type":"text","text":text}]}})
        };
        let queued = request(
            "enqueue",
            json!({"action":"enqueue","inputId":"q","body":content("before")}),
        )
        .await;
        let v1 = &queued["receipt"]["revisionId"];
        let stale = json!({"action":"interrupt","revisionId":v1,"expectedTurnId":"past"});
        assert_eq!(
            request("stale", stale.clone()).await["receipt"]["outcome"],
            "stale_turn"
        );
        assert_eq!(
            request(
                "edit",
                json!({"action":"lock","revisionId":v1,"leaseId":"mine"})
            )
            .await["receipt"]["state"],
            "accepted"
        );
        let saved = request(
            "save",
            json!({"action":"save","revisionId":v1,"leaseId":"mine","body":content("after")}),
        )
        .await;
        let v2 = &saved["receipt"]["revisionId"];
        assert_ne!(v1, v2);
        assert_eq!(saved["receipt"]["sourceRevisionId"], *v1);
        let outdated = json!({"action":"interrupt","revisionId":v1,"expectedTurnId":selected});
        assert_eq!(
            request("old", outdated).await["receipt"]["outcome"],
            "revision_changed"
        );
        assert_eq!(user_turns(&fx, sid, backend), ["running"]);
        fx.acp.hold_prompts.store(false, Ordering::SeqCst);
        let interrupt = json!({"action":"interrupt","revisionId":v2,"expectedTurnId":selected});
        let moved = request("now", interrupt.clone()).await;
        assert_eq!(moved["receipt"]["destinationId"], "q", "{moved}");
        fx.wait_roost_turn_handled(sid, "q").await;
        assert_eq!(
            request("now", interrupt).await["receipt"]["state"],
            "queue_consumed"
        );
        assert_eq!(
            request("stale", stale).await["receipt"]["outcome"],
            "stale_turn"
        );
        assert_eq!(user_turns(&fx, sid, backend), ["running", "q"]);
        let rows = history(&fx, sid, backend);
        let landed = rows.iter().find(|row| row["id"] == "q").unwrap();
        assert_eq!(landed["queueRevisionId"], *v2);
        assert_eq!(landed["inputConfig"]["prompt"], "after");
        assert_eq!(rows[0]["status"], "canceled");
        fx.runtime.shutdown().await;
    }
}

// The child exits from inside the test, without dropping the runner, flushing
// a host cache on shutdown, or finishing an outstanding provider call.
const CRASH_SESSION: &str = "restart";
const CRASH_EXIT: i32 = 86;

async fn interrupt_host(root: &Path, backend: &str, cut: &str) -> ! {
    let fx = Fixture::open_at(root, true);
    seed_claude_config(&fx);
    seed(&fx, CRASH_SESSION, backend);
    let first = request(CRASH_SESSION, backend, "a", None);
    let changes = Arc::new(Changes::default());
    fx.hub.set_push_sink(changes.clone());
    if matches!(cut, "prompt" | "steer" | "applied" | "terminal") {
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        *fx.acp.held_events.lock().unwrap() = Some(tx);
        fx.acp
            .hold_prompts
            .store(cut != "terminal", Ordering::SeqCst);
        control(&fx, "session/queue-operation", first.clone()).await;
        if cut == "terminal" {
            changes
                .until(|| inspect(&fx, &first).delivery?.terminal)
                .await;
        } else {
            let _pending = events.recv().await.unwrap();
        }
        assert_eq!(fx.acp.prompts.lock().unwrap()[0].1, "a");
        if matches!(cut, "steer" | "applied") {
            let guide = request(CRASH_SESSION, backend, "b", Some("assistant-a"));
            let (entered, received) = tokio::sync::oneshot::channel();
            let (_hold, gate) = std::sync::mpsc::channel();
            if cut == "steer" {
                *fx.acp.steer_gate.lock().unwrap() = Some((entered, gate));
            }
            control(&fx, "session/queue-operation", guide.clone()).await;
            if cut == "steer" {
                received.await.unwrap();
            } else {
                changes
                    .until(|| {
                        (inspect(&fx, &guide).outcome.as_deref() == Some("applied")).then_some(())
                    })
                    .await;
            }
            assert_eq!(fx.acp.steers.lock().unwrap().as_slice(), ["b"]);
            std::process::exit(CRASH_EXIT);
        }
    } else {
        let mut receipt = store(&fx, &first);
        for expected in [
            "claimed",
            "history_accepted",
            "request_published",
            "queue_consumed",
        ] {
            assert_eq!(receipt.state, expected);
            if cut == expected {
                std::process::exit(CRASH_EXIT);
            }
            if expected != "queue_consumed" {
                receipt =
                    checkpoint(&fx, CRASH_SESSION, QueueStep::Advance { automatic: true }).unwrap();
            }
        }
        assert_eq!(cut, "submitting");
        let turn = fx
            .hub
            .read_pending_loro_session_turns(&fx.ws, CRASH_SESSION)
            .unwrap()
            .pop()
            .unwrap();
        checkpoint(
            &fx,
            CRASH_SESSION,
            QueueStep::Submit {
                turn: &turn,
                execution_id: "assistant-a",
            },
        )
        .unwrap();
        assert!(fx.acp.prompts.lock().unwrap().is_empty());
    }
    std::process::exit(CRASH_EXIT)
}

async fn resume_host(root: &Path, backend: &str, cut: &str) {
    use lody_ports::input_queue::DeliveryPhase;
    let fx = Fixture::open_at(root, true);
    let changes = Arc::new(Changes::default());
    fx.hub.set_push_sink(changes.clone());
    let first = request(CRASH_SESSION, backend, "a", None);
    let proof = inspect(&fx, &first);
    // Inspect the rollback view before any repair. Pre-protocol runners
    // treat those activations as fresh work or interrupted legacy calls.
    let raw = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, CRASH_SESSION)
        .unwrap()
        .unwrap();
    for key in ["latestUserMsgId", "processingUserMsgId"] {
        assert!(
            raw.get(key).and_then(Value::as_str).is_none(),
            "{backend} {cut} published {key}"
        );
    }
    assert!(
        !history(&fx, CRASH_SESSION, backend)
            .iter()
            .any(|e| e["role"] == "user"
                && matches!(
                    e["status"].as_str(),
                    Some("pending" | "seen" | "processing")
                ))
    );
    // Startup has no original RPC and no in-memory pending set.
    fx.runtime
        .notify_data_plane_room_changed(&fx.ws, &DataPlaneRoom::Meta);
    let can_start = matches!(
        cut,
        "claimed" | "history_accepted" | "request_published" | "queue_consumed"
    );
    let delivery = changes
        .until(|| {
            let d = inspect(&fx, &first).delivery?;
            (d.terminal.is_some() || d.phase == DeliveryPhase::Unknown).then_some(d)
        })
        .await;
    if can_start || cut == "terminal" {
        assert_eq!(delivery.terminal.as_deref(), Some("handled"));
    } else {
        assert_eq!(delivery.phase, DeliveryPhase::Unknown);
        assert!(delivery.terminal.is_none());
    }
    assert_eq!(delivery.execution_id.as_deref(), Some("assistant-a"));
    fx.notify_doc(CRASH_SESSION);
    let method = "session/queue-operation";
    let replay = control(&fx, method, first.clone()).await;
    assert_eq!(replay["receipt"]["revisionId"], json!(proof.revision_id));
    let guided = matches!(cut, "steer" | "applied");
    if guided {
        let guide = request(CRASH_SESSION, backend, "b", Some("assistant-a"));
        let replay = control(&fx, method, guide).await;
        let expected = if cut == "steer" {
            "delivery-unknown"
        } else {
            "applied"
        };
        assert_eq!(replay["receipt"]["outcome"], expected);
        assert_eq!(replay["receipt"]["delivery"]["executionId"], "assistant-a");
        assert!(replay["receipt"]["delivery"]["terminal"].is_null());
    }
    // Require a real subsequent execution. This also drains late duplicate
    // notifications before we assert the absence of any resubmission.
    let next = request(CRASH_SESSION, backend, "next", None);
    control(&fx, method, next.clone()).await;
    let status = changes
        .until(|| inspect(&fx, &next).delivery?.terminal)
        .await;
    assert_eq!(status, "handled");
    assert!(fx.acp.steers.lock().unwrap().is_empty());
    let prompts = fx
        .acp
        .prompts
        .lock()
        .unwrap()
        .iter()
        .map(|(_, p)| p.clone())
        .collect::<Vec<_>>();
    assert_eq!(
        prompts,
        if can_start {
            vec!["a", "next"]
        } else {
            vec!["next"]
        }
    );
    assert_eq!(
        user_turns(&fx, CRASH_SESSION, backend),
        if guided {
            vec!["a", "b", "next"]
        } else {
            vec!["a", "next"]
        }
    );
    assert_eq!(inspect(&fx, &first).delivery, Some(delivery));
    for row in history(&fx, CRASH_SESSION, backend)
        .iter()
        .filter(|r| r["role"] == "user")
    {
        assert_eq!(row["inputConfig"]["prompt"], row["id"]);
        assert!(row["queueRevisionId"].is_string());
    }
    fx.runtime.shutdown().await;
}

const CRASH_CONFIG: &str = "input-delivery-worker.json";
const CRASH_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[ignore = "internal worker launched by process_exit_at_input_boundaries"]
async fn interrupt_input_delivery_worker() {
    // Only the child runs in the disposable store directory. An inherited
    // environment must never make the test runner exit mid-suite.
    let root = std::env::current_dir().unwrap();
    let config = root.join(CRASH_CONFIG);
    if !config.exists() {
        return;
    }
    let [backend, cut]: [String; 2] =
        serde_json::from_slice(&std::fs::read(config).unwrap()).unwrap();
    tokio::time::timeout(CRASH_WAIT, interrupt_host(&root, &backend, &cut))
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn process_exit_at_input_boundaries() {
    for backend in ["loro", "roost"] {
        for cut in [
            "claimed",
            "history_accepted",
            "request_published",
            "queue_consumed",
            "submitting",
            "prompt",
            "steer",
            "applied",
            "terminal",
        ] {
            let root = tempfile::tempdir().unwrap();
            std::fs::write(
                root.path().join(CRASH_CONFIG),
                serde_json::to_vec(&[backend, cut]).unwrap(),
            )
            .unwrap();
            let result = tokio::time::timeout(
                CRASH_WAIT * 2,
                tokio::process::Command::new(std::env::current_exe().unwrap())
                    .kill_on_drop(true)
                    .current_dir(root.path())
                    .args([
                        "--ignored",
                        "--exact",
                        "session_edit::input_delivery::interrupt_input_delivery_worker",
                        "--nocapture",
                    ])
                    .output(),
            )
            .await
            .unwrap_or_else(|_| panic!("{backend} {cut} child stalled"))
            .unwrap();
            assert_eq!(
                result.status.code(),
                Some(CRASH_EXIT),
                "{backend} {cut}: {result:?}"
            );
            tokio::time::timeout(CRASH_WAIT, resume_host(root.path(), backend, cut))
                .await
                .unwrap_or_else(|_| panic!("{backend} {cut} failed to resume"));
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn legacy_then_two_owned_turns_do_not_reactivate_the_legacy_pointer() {
    for backend in ["loro", "roost"] {
        let fx = builtin_fixture();
        seed(&fx, CRASH_SESSION, backend);
        let changes = Arc::new(Changes::default());
        fx.runtime.set_data_plane_push_sink(changes.clone());
        fx.hub
            .update_loro_session_meta_fields(
                &fx.ws,
                CRASH_SESSION,
                &BTreeMap::from([("latestUserMsgId".into(), json!("old"))]),
            )
            .unwrap();
        post(&fx, CRASH_SESSION, backend, "old", "original");
        let fixture = &fx;
        let wait = |id: &'static str| {
            changes.until(move || {
                let meta = fixture
                    .hub
                    .read_session_meta_entry(&fixture.ws, CRASH_SESSION)
                    .unwrap()?;
                (meta.last_handled_user_msg_id.as_deref() == Some(id)).then_some(())
            })
        };
        let timeout = std::time::Duration::from_secs(10);
        tokio::time::timeout(timeout, wait("old")).await.unwrap();
        for id in ["one", "two"] {
            let params = request(CRASH_SESSION, backend, id, None);
            let reply = control(&fx, "session/queue-operation", params.clone()).await;
            assert_eq!(reply["receipt"]["state"], "claimed");
            tokio::time::timeout(timeout, wait(id))
                .await
                .unwrap_or_else(|_| panic!("{backend} {id}: {:?}", inspect(&fx, &params)));
        }
        assert_eq!(
            user_turns(&fx, CRASH_SESSION, backend),
            ["old", "one", "two"]
        );
        assert_eq!(
            fx.acp
                .prompts
                .lock()
                .unwrap()
                .iter()
                .map(|(_, text)| text.as_str())
                .collect::<Vec<_>>(),
            ["original", "one", "two"]
        );
        fx.runtime.shutdown().await;
    }
}

// Change ownership or stop after the durable submission fence but before the prompt
// crosses ACP. No document notification tells the running slot about the move.
struct BeforePrompt {
    hub: std::sync::Weak<lody_engine::LoroEngineHub>,
    stop: bool,
    injected: std::sync::atomic::AtomicBool,
    released: tokio::sync::Notify,
}
impl DataPlanePushSink for BeforePrompt {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, ws: &str, sid: &str, status: Option<Value>) {
        if sid != CRASH_SESSION {
            return;
        }
        if status.is_none() && self.injected.load(Ordering::SeqCst) {
            self.released.notify_one();
            return;
        }
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        let ws = WorkspaceId(ws.into());
        if status.is_some()
            && hub
                .read_session_meta_fields_map(&ws, sid)
                .unwrap()
                .is_some_and(|fields| fields.get("processingOwnedInputId") == Some(&json!("a")))
            && !self.injected.swap(true, Ordering::SeqCst)
        {
            if self.stop {
                hub.session_input_queue(
                    &QueueContext {
                        workspace_id: &ws,
                        session_id: sid,
                        machine_id: MID,
                        user_id: USER,
                        now_ms: 2,
                        timestamp: "2026-01-01T00:00:01.000Z",
                    },
                    QueueStep::Cancel {
                        target: "a",
                        preserve: false,
                    },
                )
                .unwrap();
            } else {
                hub.update_loro_session_meta_fields(
                    &ws,
                    sid,
                    &BTreeMap::from([("machineId".into(), json!("new-machine"))]),
                )
                .unwrap();
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn transfer_or_stop_before_provider_start_fences_the_original_host() {
    for backend in ["loro", "roost"] {
        for stop in [false, true] {
            let fx = builtin_fixture();
            seed(&fx, CRASH_SESSION, backend);
            let hook = Arc::new(BeforePrompt {
                stop,
                hub: Arc::downgrade(&fx.hub),
                injected: Default::default(),
                released: Default::default(),
            });
            fx.runtime.set_data_plane_push_sink(hook.clone());
            let first = request(CRASH_SESSION, backend, "a", None);
            let receipt = control(&fx, "session/queue-operation", first.clone()).await;
            assert_eq!(receipt["receipt"]["state"], "claimed");
            tokio::time::timeout(std::time::Duration::from_secs(15), hook.released.notified())
                .await
                .unwrap();
            assert!(
                fx.acp.prompts.lock().unwrap().is_empty(),
                "{backend} sent after reassignment or Stop, stop={stop}"
            );
            assert_eq!(user_turns(&fx, CRASH_SESSION, backend), ["a"]);
            assert_eq!(
                history(&fx, CRASH_SESSION, backend)[0]["inputConfig"]["prompt"],
                "a"
            );
            if stop {
                assert_eq!(
                    inspect(&fx, &first).delivery.unwrap().terminal.as_deref(),
                    Some("canceled")
                );
            }
            let sid = "independent";
            seed(&fx, sid, backend);
            let changes = Arc::new(Changes::default());
            fx.hub.set_push_sink(changes.clone());
            let other = request(sid, backend, "unrelated", None);
            control(&fx, "session/queue-operation", other.clone()).await;
            let done = changes
                .until(|| inspect(&fx, &other).delivery?.terminal)
                .await;
            assert_eq!(done, "handled");
            assert_eq!(fx.acp.prompts.lock().unwrap().len(), 1);
            fx.runtime.shutdown().await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_before_loro_initial_queue_promotes_the_stored_message_once() -> PortResult<()> {
    let fx = Fixture::new();
    let (hub, ws, sid) = (&fx.hub, &fx.ws, "session-initial-queue");
    fx.seed_session_meta(sid, "loro", vec![("latestUserMsgId", json!("u1"))]);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let turn = serde_json::from_value(json!({
        "turnId": "u1", "prompt": "old offer", "configOptionValues": {}, "status": "pending",
    }))
    .unwrap();
    let disposition =
        fx.runtime
            .dispatch_session_turn(&caller, ws, &SessionId(sid.into()), turn)?;
    assert_eq!(disposition, "accepted");

    // Mobile createSession syncs the initial user row in mq. Only this drain can promote it.
    let enqueue = LoroSessionDocMutation::EnqueueMqMessage {
        item: json!({
            "userTurnId": "u1", "userId": "user-local", "operationId": "queue:u1",
            "task": "stored message", "acpSessionConfig": { "prompt": "stored message" },
        }),
    };
    hub.mutate_loro_session_doc(ws, sid, false, &enqueue)?;
    fx.notify_doc(sid);
    fx.wait_roost_turn_handled(sid, "u1").await;
    let history = hub.read_loro_session_history_entries(ws, sid)?;
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["id"], "u1");
    assert_eq!(history[1]["userTurnId"], "u1");
    assert!(hub.read_loro_session_mq_entries(ws, sid)?.is_empty());
    let prompts = fx.acp.prompts.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert_eq!(prompts[0].1, "stored message");
    Ok(())
}
