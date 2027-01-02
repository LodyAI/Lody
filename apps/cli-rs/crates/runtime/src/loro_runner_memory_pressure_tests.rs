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
    drop(captured);
    tokio::time::timeout(bound, runner.shutdown())
        .await
        .expect("runner shut down");
    Ok(())
}
