use super::*;

#[tokio::test(flavor = "current_thread")]
async fn memory_pressure_refusal_emits_diagnostic_and_finishes_without_spawning_acp()
-> PortResult<()> {
    use crate::session_gc::{
        MemoryPressurePlatform, MemoryPressureProbe, MemoryPressureSnapshot, SessionGcConfig,
    };
    use lody_telemetry::tracing::field::{Field, Visit};
    use lody_telemetry::tracing::{Event, Level, Metadata, Subscriber};
    use std::sync::atomic::Ordering;

    struct LowMemoryProbe(u64);
    impl MemoryPressureProbe for LowMemoryProbe {
        fn sample(&self) -> MemoryPressureSnapshot {
            MemoryPressureSnapshot {
                available_memory_bytes: self.0,
                host_available_bytes: Some(self.0),
                ..Default::default()
            }
        }
    }

    #[derive(Default)]
    struct StepVisitor {
        message: Option<String>,
        step: Option<String>,
        session_id: Option<String>,
        turn_id: Option<String>,
    }
    impl Visit for StepVisitor {
        fn record_str(&mut self, field: &Field, value: &str) {
            match field.name() {
                "message" => self.message = Some(value.to_owned()),
                "step" => self.step = Some(value.to_owned()),
                "session_id" => self.session_id = Some(value.to_owned()),
                "turn_id" => self.turn_id = Some(value.to_owned()),
                _ => {}
            }
        }
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            let formatted = format!("{value:?}");
            match field.name() {
                "message" => self.message = Some(formatted),
                "step" => self.step = Some(formatted),
                "session_id" => self.session_id = Some(formatted),
                "turn_id" => self.turn_id = Some(formatted),
                _ => {}
            }
        }
    }

    struct CaptureSteps(Arc<Mutex<Vec<(Level, StepVisitor)>>>);
    impl Subscriber for CaptureSteps {
        fn enabled(&self, metadata: &Metadata<'_>) -> bool {
            *metadata.level() <= Level::WARN
        }
        fn new_span(
            &self,
            _span: &lody_telemetry::tracing::span::Attributes<'_>,
        ) -> lody_telemetry::tracing::span::Id {
            lody_telemetry::tracing::span::Id::from_u64(1)
        }
        fn record(
            &self,
            _span: &lody_telemetry::tracing::span::Id,
            _values: &lody_telemetry::tracing::span::Record<'_>,
        ) {
        }
        fn record_follows_from(
            &self,
            _span: &lody_telemetry::tracing::span::Id,
            _follows: &lody_telemetry::tracing::span::Id,
        ) {
        }
        fn event(&self, event: &Event<'_>) {
            let mut visitor = StepVisitor::default();
            event.record(&mut visitor);
            if visitor.message.as_deref() == Some("turn_dispatch_step") {
                self.0.lock().push((*event.metadata().level(), visitor));
            }
        }
        fn enter(&self, _span: &lody_telemetry::tracing::span::Id) {}
        fn exit(&self, _span: &lody_telemetry::tracing::span::Id) {}
    }

    let sid = "s_mem_pressure_diag";
    let tid = "t_mem_pressure_1";
    let temp = tempfile::tempdir().unwrap();
    let (hub, runner, acp, _prompts, _term, _sync, _meta, ws) =
        setup_handoff_runner(temp.path(), &MachineId("owner".into()), sid);
    let gib = 1024 * 1024 * 1024;
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 20 * 60 * 1_000,
        sweep_interval_ms: 60 * 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: gib,
        max_evictions_per_call: 3,
        pressure_recheck_attempts: 0,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Linux,
    });
    runner.set_memory_probe_for_test(Arc::new(LowMemoryProbe(512 * 1024 * 1024)));

    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": tid, "task": "hello", "userId": "u_host"}),
        },
    )?;

    let slot = runner.slot_for(&ws, sid);
    let mut active = slot.lock().drain_active_tx.subscribe();
    let events = Arc::new(Mutex::new(Vec::new()));
    let subscriber = CaptureSteps(Arc::clone(&events));
    struct NoopSub;
    impl Subscriber for NoopSub {
        fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
            false
        }
        fn new_span(
            &self,
            _span: &lody_telemetry::tracing::span::Attributes<'_>,
        ) -> lody_telemetry::tracing::span::Id {
            lody_telemetry::tracing::span::Id::from_u64(1)
        }
        fn record(
            &self,
            _span: &lody_telemetry::tracing::span::Id,
            _values: &lody_telemetry::tracing::span::Record<'_>,
        ) {
        }
        fn record_follows_from(
            &self,
            _span: &lody_telemetry::tracing::span::Id,
            _follows: &lody_telemetry::tracing::span::Id,
        ) {
        }
        fn event(&self, _event: &Event<'_>) {}
        fn enter(&self, _span: &lody_telemetry::tracing::span::Id) {}
        fn exit(&self, _span: &lody_telemetry::tracing::span::Id) {}
    }

    // Keep two dispatchers registered so tracing-core does not take the JustOne fast path
    // and let a parallel test thread without a subscriber poison shared callsite interest.
    let _keep_multi = lody_telemetry::tracing::Dispatch::new(NoopSub);
    let _guard = lody_telemetry::tracing::subscriber::set_default(subscriber);

    runner.schedule_session_drain(ws.clone(), sid.to_owned());
    let bound = Duration::from_secs(5);
    tokio::time::timeout(bound, active.wait_for(|running| !*running))
        .await
        .expect("drain finished under memory pressure")
        .expect("drain watch");

    assert_eq!(acp.launch_count.load(Ordering::SeqCst), 0);
    assert!(acp.prompts.lock().is_empty());
    let entries = hub.read_loro_session_history_entries(&ws, sid)?;
    let refusal_written = entries.iter().any(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("assistant")
            && entry.to_string().contains(
                "The machine is under memory pressure (512MB available, safety margin 1024MB).",
            )
    });
    assert!(
        refusal_written,
        "assistant refusal message must be persisted: {entries:?}"
    );
    {
        let captured = events.lock();
        assert!(
            captured.iter().any(|(level, v)| {
                *level == Level::WARN
                    && v.step.as_deref() == Some("memory_pressure_blocked")
                    && v.session_id.as_deref() == Some(sid)
                    && v.turn_id.as_deref() == Some(tid)
            }),
            "expected memory_pressure_blocked WARN diagnostic, got steps: {:?}",
            captured
                .iter()
                .map(|(_, v)| v.step.as_deref())
                .collect::<Vec<_>>()
        );
        assert!(
            captured.iter().any(|(level, v)| {
                *level == Level::WARN
                    && v.step.as_deref() == Some("finalize_turn_before_start")
                    && v.session_id.as_deref() == Some(sid)
                    && v.turn_id.as_deref() == Some(tid)
            }),
            "expected finalize_turn_before_start WARN diagnostic, got steps: {:?}",
            captured
                .iter()
                .map(|(_, v)| v.step.as_deref())
                .collect::<Vec<_>>()
        );
    }
    tokio::time::timeout(bound, runner.shutdown())
        .await
        .expect("runner shut down");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn transient_fresh_meta_error_retains_rpc_offer_and_dispatches_once() -> PortResult<()> {
    use std::sync::atomic::Ordering;

    let sid = "s_transient_fresh_meta";
    let tid = "t_transient_fresh_meta_1";
    let temp = tempfile::tempdir().unwrap();
    let mid_a = MachineId("owner".into());
    let mut gated_holder: Option<Arc<GatedForeignMetaDp>> = None;
    let mut override_rx_holder: Option<tokio::sync::watch::Receiver<usize>> = None;
    let (_hub, runner, acp, mut prompt_rx, _term, _sync, _meta, ws) =
        setup_handoff_runner_with_dp(temp.path(), &mid_a, sid, |hub| {
            let (dp, _foreign_rx, override_rx) =
                GatedForeignMetaDp::new(Arc::clone(hub), "foreign".into());
            gated_holder = Some(Arc::clone(&dp));
            override_rx_holder = Some(override_rx);
            dp as Arc<dyn DataPlaneSyncPort>
        });
    let gated = gated_holder.unwrap();
    let mut override_rx = override_rx_holder.unwrap();

    // `read_agent_config` runs inside `prepare_loro_turn_start` right before `execute_turn_body`'s
    // second `dp_read_session_meta_entry` (after `take_next_rpc_pending_turn` has already popped
    // the offer).
    *gated.fail_meta_on_agent_config_read.lock() = Some(PortError::new(
        PortErrorKind::Unavailable,
        "transient meta read error",
    ));

    let disposition = runner.offer_rpc_turn(&ws, sid, make_rpc_turn(tid, "hello-once"))?;
    assert_eq!(disposition, "accepted");

    let bound = Duration::from_secs(5);
    tokio::time::timeout(bound, override_rx.wait_for(|&c| c >= 1))
        .await
        .expect("execute_turn_body consumed transient meta read error")
        .expect("override watch");

    // The transient read error must retain the popped offer and retry until it dispatches once.
    tokio::time::timeout(bound, prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("offered turn must retry and dispatch once after transient meta read error")
        .expect("prompt watch");
    assert_eq!(acp.launch_count.load(Ordering::SeqCst), 1);
    assert_eq!(*acp.prompts.lock(), vec!["hello-once".to_string()]);

    tokio::time::timeout(bound, runner.shutdown())
        .await
        .expect("runner shut down");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_offer_before_meta_becomes_visible_dispatches_once_after_meta_scan() -> PortResult<()> {
    use std::sync::atomic::Ordering;

    let sid = "s_offer_before_meta";
    let tid = "t_offer_before_meta_1";
    let temp = tempfile::tempdir().unwrap();
    let mid_a = MachineId("owner".into());
    let mut gated_holder: Option<Arc<GatedForeignMetaDp>> = None;
    let mut override_rx_holder: Option<tokio::sync::watch::Receiver<usize>> = None;
    let (_hub, runner, acp, mut prompt_rx, _term, _sync, _meta, ws) =
        setup_handoff_runner_with_dp(temp.path(), &mid_a, sid, |hub| {
            let (dp, _foreign_rx, override_rx) =
                GatedForeignMetaDp::new(Arc::clone(hub), "foreign".into());
            gated_holder = Some(Arc::clone(&dp));
            override_rx_holder = Some(override_rx);
            dp as Arc<dyn DataPlaneSyncPort>
        });
    let gated = gated_holder.unwrap();
    let mut override_rx = override_rx_holder.unwrap();

    // #1 consumed by `offer_rpc_turn_with_verification`, #2 consumed by `drain_session_loop`.
    gated.push_meta_override(Ok(None));
    gated.push_meta_override(Ok(None));

    let disposition = runner.offer_rpc_turn(&ws, sid, make_rpc_turn(tid, "after-meta"))?;
    assert_eq!(disposition, "accepted");

    let bound = Duration::from_secs(5);
    tokio::time::timeout(bound, override_rx.wait_for(|&c| c >= 2))
        .await
        .expect("offer and initial drain saw missing meta")
        .expect("override watch");

    let slot = runner.slot_for(&ws, sid);
    let mut active = slot.lock().drain_active_tx.subscribe();
    tokio::time::timeout(bound, active.wait_for(|running| !*running))
        .await
        .expect("initial drain exited while meta was absent")
        .expect("drain watch");
    assert_eq!(acp.launch_count.load(Ordering::SeqCst), 0);

    // Once Meta becomes visible and notifies the runner, the retained offer runs exactly once.
    runner.notify_room_changed(&ws, &lody_ports::DataPlaneRoom::Meta);
    tokio::time::timeout(bound, prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("retained offer dispatched after Meta scan")
        .expect("prompt watch");
    assert_eq!(acp.launch_count.load(Ordering::SeqCst), 1);
    assert_eq!(*acp.prompts.lock(), vec!["after-meta".to_string()]);

    tokio::time::timeout(bound, runner.shutdown())
        .await
        .expect("runner shut down");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owned_queue_enqueue_followed_by_stop_stays_paused_and_does_not_execute() -> PortResult<()>
{
    use lody_ports::input_queue::{QueueBody, QueueCommand, QueueRequest, QueueStep};
    use std::sync::atomic::Ordering;

    let sid = "s_enqueue_then_stop_paused";
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("owner".into());
    let mut gate = None;
    let (_hub, runner, acp, mut prompts, _term, _sync, _meta, ws) =
        setup_handoff_runner_with_dp(temp.path(), &mid, sid, |hub| {
            let (dp, _, _) = GatedForeignMetaDp::new(Arc::clone(hub), "other".into());
            gate = Some(Arc::clone(&dp));
            dp
        });
    let gated = gate.unwrap();
    let bound = Duration::from_secs(5);
    let slot = runner.slot_for(&ws, sid);

    assert_eq!(
        runner.offer_rpc_turn(&ws, sid, make_rpc_turn("t_stop", "hold"))?,
        "accepted"
    );
    tokio::time::timeout(bound, prompts.wait_for(|&n| n == 1))
        .await
        .expect("held turn started")
        .expect("prompt watch");

    // Enqueue is accepted FIRST, while the running turn is active.
    let receipt = runner
        .decide_queue_operation(
            &ws,
            &QueueRequest {
                session_id: sid.to_string(),
                machine_id: mid.0.clone(),
                user_id: "u_host".to_string(),
                operation_id: "op:t_before_stop".to_string(),
                command: QueueCommand::Enqueue {
                    input_id: "t_before_stop".to_string(),
                    body: QueueBody {
                        task: "before-stop".to_string(),
                        acp_session_config: json!({ "prompt": "before-stop" }),
                        user_name: None,
                    },
                },
            },
        )
        .await?;
    assert_eq!(receipt.state, "accepted");

    // Stop AFTER Enqueue must pause the accepted row and keep it from executing.
    let stop = tokio::time::timeout(
        bound,
        runner.apply_cancel_event_targeted(&ws, sid, None, true, None, false),
    )
    .await
    .expect("Stop applied");
    assert!(stop.paused_inbox);
    acp.next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });

    let mut active = slot.lock().drain_active_tx.subscribe();
    tokio::time::timeout(bound, active.wait_for(|running| !*running))
        .await
        .expect("cancelled drain exited")
        .expect("drain watch");

    assert!(slot.lock().state.inbox.paused);
    assert_eq!(*acp.prompts.lock(), vec!["hold".to_string()]);
    assert_eq!(acp.launch_count.load(Ordering::SeqCst), 1);

    // Even a subsequent drain wakeup must leave the paused row untouched.
    let (release, entered) = gated.arm_pending_exit_gate();
    runner.schedule_session_drain(ws.clone(), sid.to_owned());
    tokio::time::timeout(bound, entered)
        .await
        .expect("rescan drain ran and reached trailing pending check")
        .expect("pending exit gate");
    release.send(()).expect("pending exit gate still waiting");
    tokio::time::timeout(bound, active.wait_for(|running| !*running))
        .await
        .expect("rescan drain exited")
        .expect("drain watch");

    let lookup = runner.queue_step(
        &ws,
        sid,
        "u_host",
        QueueStep::Lookup {
            input_id: "t_before_stop",
        },
    )?;
    assert!(lookup.receipt.is_some(), "enqueued row must stay queued");
    assert_eq!(*acp.prompts.lock(), vec!["hold".to_string()]);
    assert_eq!(acp.launch_count.load(Ordering::SeqCst), 1);

    tokio::time::timeout(bound, runner.shutdown())
        .await
        .expect("runner shut down");
    Ok(())
}
