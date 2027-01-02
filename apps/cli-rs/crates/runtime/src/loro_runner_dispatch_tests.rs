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

type OpFailHook = Box<dyn FnOnce(&dyn DataPlaneSyncPort) + Send>;

/// Fault-injecting `DataPlaneSyncPort` wrapper for deterministic read-failure and
/// fixed-seed randomized replay tests.
struct ReadFaultDp {
    inner: Arc<dyn DataPlaneSyncPort>,
    /// Global read counter (1-based on each intercepted read).
    read_count: std::sync::atomic::AtomicU64,
    /// `(target_read_index, persistent)`: fail at read #`target` (and every subsequent read if `persistent`).
    fail_read_at: Mutex<Option<(u64, bool)>>,
    /// Per-op call counters and targeted `(target_call_index, Option<hook>)` fault injections.
    op_counts: Mutex<BTreeMap<&'static str, u64>>,
    fail_op_at: Mutex<BTreeMap<&'static str, std::collections::BTreeSet<u64>>>,
    on_op_fail: Mutex<Option<OpFailHook>>,
    /// Recorded `(global_read_idx, op_name)` for every injected failure.
    failed_ops: Mutex<Vec<(u64, &'static str)>>,
    fault_tx: tokio::sync::watch::Sender<usize>,
    fault_count: std::sync::atomic::AtomicUsize,
}

impl ReadFaultDp {
    fn new(inner: Arc<dyn DataPlaneSyncPort>) -> (Arc<Self>, tokio::sync::watch::Receiver<usize>) {
        let (fault_tx, fault_rx) = tokio::sync::watch::channel(0usize);
        let dp = Arc::new(Self {
            inner,
            read_count: std::sync::atomic::AtomicU64::new(0),
            fail_read_at: Mutex::new(None),
            op_counts: Mutex::new(BTreeMap::new()),
            fail_op_at: Mutex::new(BTreeMap::new()),
            on_op_fail: Mutex::new(None),
            failed_ops: Mutex::new(Vec::new()),
            fault_tx,
            fault_count: std::sync::atomic::AtomicUsize::new(0),
        });
        (dp, fault_rx)
    }

    fn fail_op_at_call(&self, op: &'static str, call_index: u64) {
        self.fail_op_at
            .lock()
            .entry(op)
            .or_default()
            .insert(call_index);
    }

    fn set_on_op_fail(&self, f: impl FnOnce(&dyn DataPlaneSyncPort) + Send + 'static) {
        *self.on_op_fail.lock() = Some(Box::new(f));
    }

    #[allow(dead_code)]
    fn set_fail_read_at(&self, target: Option<(u64, bool)>) {
        *self.fail_read_at.lock() = target;
    }

    #[allow(dead_code)]
    fn total_reads(&self) -> u64 {
        self.read_count.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[allow(dead_code)]
    fn failed_ops(&self) -> Vec<(u64, &'static str)> {
        self.failed_ops.lock().clone()
    }

    fn check_read_fault(&self, op: &'static str) -> PortResult<()> {
        let read_idx = self
            .read_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let op_idx = {
            let mut counts = self.op_counts.lock();
            let entry = counts.entry(op).or_insert(0);
            *entry += 1;
            *entry
        };
        let targeted = {
            let mut targets = self.fail_op_at.lock();
            if let Some(set) = targets.get_mut(op) {
                set.remove(&op_idx)
            } else {
                false
            }
        };
        let global = match *self.fail_read_at.lock() {
            Some((target, persistent)) => {
                if persistent {
                    read_idx >= target
                } else {
                    read_idx == target
                }
            }
            None => false,
        };
        if targeted || global {
            if targeted && let Some(hook) = self.on_op_fail.lock().take() {
                hook(self.inner.as_ref());
            }
            self.failed_ops.lock().push((read_idx, op));
            let count = self
                .fault_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.fault_tx.send_replace(count);
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("injected read fault at #{read_idx} ({op} call #{op_idx})"),
            ));
        }
        Ok(())
    }
}

impl DataPlaneSyncPort for ReadFaultDp {
    fn export_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        self.inner.export_room_delta(ws, room, have_version)
    }

    fn import_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.inner.import_room_delta(ws, room, payload)
    }

    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_provider_config(ws, mid, id)
    }

    fn read_agent_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_agent_config(ws, mid, config_id)
    }

    fn read_private_machine_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Option<Vec<Value>>> {
        self.inner.read_private_machine_agent_configs(ws, mid)
    }

    fn read_unmigrated_private_machine_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<Value>> {
        self.inner
            .read_unmigrated_private_machine_agent_configs(ws, mid)
    }

    fn list_machine_agent_configs(&self, ws: &WorkspaceId, mid: &str) -> PortResult<Vec<Value>> {
        self.inner.list_machine_agent_configs(ws, mid)
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        self.check_read_fault("list_machine_sessions_needing_dispatch")?;
        self.inner.list_machine_sessions_needing_dispatch(ws, mid)
    }

    fn scan_machine_session_lifecycle(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
        self.check_read_fault("scan_machine_session_lifecycle")?;
        self.inner.scan_machine_session_lifecycle(ws, mid)
    }

    fn list_machine_mcp_servers(&self, ws: &WorkspaceId, mid: &str) -> PortResult<Vec<Value>> {
        self.inner.list_machine_mcp_servers(ws, mid)
    }

    fn read_pending_loro_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<lody_ports::LoroPendingUserTurn>> {
        self.check_read_fault("read_pending_loro_session_turns")?;
        self.inner.read_pending_loro_session_turns(ws, sid)
    }

    fn rpc_turn_state(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) -> PortResult<lody_ports::RpcTurnState> {
        self.check_read_fault("rpc_turn_state")?;
        self.inner.rpc_turn_state(ws, sid, turn_id)
    }

    fn read_loro_session_mq_entries(&self, ws: &WorkspaceId, sid: &str) -> PortResult<Vec<Value>> {
        self.check_read_fault("read_loro_session_mq_entries")?;
        self.inner.read_loro_session_mq_entries(ws, sid)
    }

    fn session_input_queue(
        &self,
        context: &lody_ports::input_queue::QueueContext<'_>,
        step: lody_ports::input_queue::QueueStep<'_>,
    ) -> PortResult<lody_ports::input_queue::QueueProgress> {
        if matches!(step, lody_ports::input_queue::QueueStep::Advance { .. }) {
            self.check_read_fault("session_input_queue_advance")?;
        }
        self.inner.session_input_queue(context, step)
    }

    fn read_loro_session_control(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<lody_ports::LoroSessionControlSnapshot> {
        self.check_read_fault("read_loro_session_control")?;
        self.inner.read_loro_session_control(ws, sid)
    }

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        self.inner.update_loro_session_meta_fields(ws, sid, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        self.inner
            .mutate_loro_session_doc(ws, sid, is_roost, mutation)
    }

    fn encode_session_presence(
        &self,
        mid: &str,
        instance_id: &str,
        sid: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        self.inner
            .encode_session_presence(mid, instance_id, sid, status, now_ms)
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        self.check_read_fault("read_session_meta_entry")?;
        self.inner.read_session_meta_entry(ws, sid)
    }

    fn read_loro_session_history_entries(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<Value>> {
        self.check_read_fault("read_loro_session_history_entries")?;
        self.inner.read_loro_session_history_entries(ws, sid)
    }

    fn read_loro_session_history_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) -> PortResult<Option<Value>> {
        self.check_read_fault("read_loro_session_history_entry")?;
        self.inner.read_loro_session_history_entry(ws, sid, turn_id)
    }

    fn roost_read_raw_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        entry_id: &str,
    ) -> PortResult<Option<Value>> {
        self.check_read_fault("roost_read_raw_entry")?;
        self.inner.roost_read_raw_entry(ws, sid, entry_id)
    }

    fn list_workspace_session_meta_fields(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        self.inner.list_workspace_session_meta_fields(ws)
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        self.check_read_fault("read_session_meta_fields_map")?;
        self.inner.read_session_meta_fields_map(ws, sid)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::SessionDocReadSnapshot>> {
        self.check_read_fault("read_session_doc_snapshot_fields")?;
        self.inner.read_session_doc_snapshot_fields(ws, sid)
    }

    fn has_ready_loro_mq_entry(&self, ws: &WorkspaceId, sid: &str) -> PortResult<bool> {
        self.check_read_fault("has_ready_loro_mq_entry")?;
        self.inner.has_ready_loro_mq_entry(ws, sid)
    }

    fn repair_user_turn_status_if_matches(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        request: &lody_ports::LoroUserTurnStatusRepair,
    ) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
        self.inner
            .repair_user_turn_status_if_matches(ws, sid, request)
    }
}

fn setup_fault_runner(
    temp_path: &Path,
    mid: &MachineId,
    sid: &str,
) -> (
    Arc<ReadFaultDp>,
    tokio::sync::watch::Receiver<usize>,
    HandoffRunnerHarness,
) {
    let mut dp_holder = None;
    let mut fault_rx_holder = None;
    let harness = setup_handoff_runner_with_dp(temp_path, mid, sid, |hub| {
        let (dp, fault_rx) = ReadFaultDp::new(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>);
        dp_holder = Some(Arc::clone(&dp));
        fault_rx_holder = Some(fault_rx);
        dp as Arc<dyn DataPlaneSyncPort>
    });
    (dp_holder.unwrap(), fault_rx_holder.unwrap(), harness)
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn drain_retries_after_initial_pending_turns_read_failure() -> PortResult<()> {
    let temp = tempfile::tempdir().unwrap();
    let sid = "s_retry_pending_init";
    let mid = MachineId("owner".into());
    let (fault_dp, mut fault_rx, (hub, runner, acp, mut prompts, _term, _sync, _meta, ws)) =
        setup_fault_runner(temp.path(), &mid, sid);

    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": "t_1", "task": "hello-pending-init", "userId": "u_host"}),
        },
    )?;
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::PromoteFirstQueuedMessage {
            new_turn_id: "t_1".to_string(),
            timestamp: "2027-01-01T00:00:00Z".to_string(),
            now_ms: Some(1_000),
            expected_user_turn_id: None,
        },
    )?;
    // Enqueue a second draft so swallowing the initial pending-turn error as empty
    // would promote `t_2` ahead of the already-promoted `t_1`.
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": "t_2", "task": "hello-second", "userId": "u_host"}),
        },
    )?;

    fault_dp.fail_op_at_call("read_pending_loro_session_turns", 1);
    runner.schedule_session_drain(ws.clone(), sid.to_owned());

    fault_rx.wait_for(|&c| c >= 1).await.expect("fault watch");
    tokio::time::timeout(Duration::from_secs(10), prompts.wait_for(|&n| n >= 1))
        .await
        .expect("drain must retry after initial pending turns read failure")
        .expect("prompt watch");
    assert_eq!(*acp.prompts.lock(), vec!["hello-pending-init".to_string()]);
    runner.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn drain_retries_after_meta_read_failure() -> PortResult<()> {
    let temp = tempfile::tempdir().unwrap();
    let sid = "s_retry_meta_read";
    let mid = MachineId("owner".into());
    let (fault_dp, mut fault_rx, (hub, runner, acp, mut prompts, _term, _sync, _meta, ws)) =
        setup_fault_runner(temp.path(), &mid, sid);

    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": "t_1", "task": "hello-meta", "userId": "u_host"}),
        },
    )?;

    fault_dp.fail_op_at_call("read_session_meta_entry", 1);
    runner.schedule_session_drain(ws.clone(), sid.to_owned());

    fault_rx.wait_for(|&c| c >= 1).await.expect("fault watch");
    tokio::time::timeout(Duration::from_secs(10), prompts.wait_for(|&n| n >= 1))
        .await
        .expect("drain must retry after meta read failure")
        .expect("prompt watch");
    assert_eq!(*acp.prompts.lock(), vec!["hello-meta".to_string()]);
    runner.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn drain_retries_after_promote_meta_lookup_failure() -> PortResult<()> {
    let temp = tempfile::tempdir().unwrap();
    let sid = "s_retry_promote_meta";
    let mid = MachineId("owner".into());
    let (fault_dp, mut fault_rx, (hub, runner, acp, mut prompts, _term, _sync, _meta, ws)) =
        setup_fault_runner(temp.path(), &mid, sid);

    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": "t_1", "task": "hello-promote-meta", "userId": "u_host"}),
        },
    )?;

    // Call #1 succeeds in drain_session_loop; calls #2 & #3 fail both promote attempts
    // in the first drain iteration so pre-fix silent swallowing stalls permanently.
    fault_dp.fail_op_at_call("read_session_meta_entry", 2);
    fault_dp.fail_op_at_call("read_session_meta_entry", 3);
    runner.schedule_session_drain(ws.clone(), sid.to_owned());

    fault_rx.wait_for(|&c| c >= 1).await.expect("fault watch");
    tokio::time::timeout(Duration::from_secs(10), prompts.wait_for(|&n| n >= 1))
        .await
        .expect("drain must retry after promote_first_queued meta lookup failure")
        .expect("prompt watch");
    assert_eq!(*acp.prompts.lock(), vec!["hello-promote-meta".to_string()]);
    runner.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn drain_retries_after_trailing_pending_turns_read_failure() -> PortResult<()> {
    let temp = tempfile::tempdir().unwrap();
    let sid = "s_retry_pending_tail";
    let mid = MachineId("owner".into());
    let (fault_dp, mut fault_rx, (_hub, runner, acp, mut prompts, _term, _sync, _meta, ws)) =
        setup_fault_runner(temp.path(), &mid, sid);

    let ws_hook = ws.clone();
    fault_dp.set_on_op_fail(move |dp| {
        dp.mutate_loro_session_doc(
            &ws_hook,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({"userTurnId": "t_tail", "task": "hello-tail", "userId": "u_host"}),
            },
        )
        .expect("enqueue tail message");
    });
    // Call #1 is the initial empty read; call #2 is the trailing idle check.
    fault_dp.fail_op_at_call("read_pending_loro_session_turns", 2);
    runner.schedule_session_drain(ws.clone(), sid.to_owned());

    fault_rx.wait_for(|&c| c >= 1).await.expect("fault watch");
    tokio::time::timeout(Duration::from_secs(10), prompts.wait_for(|&n| n >= 1))
        .await
        .expect("drain must retry after trailing pending turns read failure")
        .expect("prompt watch");
    assert_eq!(*acp.prompts.lock(), vec!["hello-tail".to_string()]);
    runner.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn drain_retries_after_owned_queue_advance_failure() -> PortResult<()> {
    use lody_ports::input_queue::{QueueBody, QueueCommand, QueueRequest};

    let temp = tempfile::tempdir().unwrap();
    let sid = "s_retry_owned_queue";
    let mid = MachineId("owner".into());
    let (fault_dp, mut fault_rx, (_hub, runner, acp, mut prompts, _term, _sync, _meta, ws)) =
        setup_fault_runner(temp.path(), &mid, sid);

    let receipt = runner
        .decide_queue_operation(
            &ws,
            &QueueRequest {
                session_id: sid.to_string(),
                machine_id: mid.0.clone(),
                user_id: "u_host".to_string(),
                operation_id: "op:t_owned_1".to_string(),
                command: QueueCommand::Enqueue {
                    input_id: "t_owned_1".to_string(),
                    body: QueueBody {
                        task: "hello-owned-retry".to_string(),
                        acp_session_config: json!({ "prompt": "hello-owned-retry" }),
                        user_name: None,
                    },
                },
            },
        )
        .await?;
    assert_eq!(receipt.state, "accepted");

    // Fail both promote attempts in the first drain iteration so pre-fix `Err -> false`
    // exits idle silently without retrying.
    fault_dp.fail_op_at_call("session_input_queue_advance", 1);
    fault_dp.fail_op_at_call("session_input_queue_advance", 2);
    runner.schedule_session_drain(ws.clone(), sid.to_owned());

    fault_rx.wait_for(|&c| c >= 1).await.expect("fault watch");
    tokio::time::timeout(Duration::from_secs(10), prompts.wait_for(|&n| n >= 1))
        .await
        .expect("drain must retry after owned queue advance failure")
        .expect("prompt watch");
    assert_eq!(*acp.prompts.lock(), vec!["hello-owned-retry".to_string()]);
    runner.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn meta_scan_retries_after_lifecycle_scan_failure() -> PortResult<()> {
    let temp = tempfile::tempdir().unwrap();
    let sid = "s_retry_meta_scan";
    let mid = MachineId("owner".into());
    let (fault_dp, mut fault_rx, (hub, runner, acp, mut prompts, _term, _sync, _meta, ws)) =
        setup_fault_runner(temp.path(), &mid, sid);

    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": "t_scan", "task": "hello-meta-scan", "userId": "u_host"}),
        },
    )?;
    // Mirror the Meta-room queue wake field that `scan_machine_session_lifecycle` checks.
    hub.update_loro_session_meta_fields(
        &ws,
        sid,
        &BTreeMap::from([("messageQueueUpdatedAt".to_string(), json!(1_000))]),
    )?;

    fault_dp.fail_op_at_call("scan_machine_session_lifecycle", 1);
    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);

    fault_rx.wait_for(|&c| c >= 1).await.expect("fault watch");
    tokio::time::timeout(Duration::from_secs(10), prompts.wait_for(|&n| n >= 1))
        .await
        .expect("meta scan must retry after scan_machine_session_lifecycle failure")
        .expect("prompt watch");
    assert_eq!(*acp.prompts.lock(), vec!["hello-meta-scan".to_string()]);
    runner.shutdown().await;
    Ok(())
}
