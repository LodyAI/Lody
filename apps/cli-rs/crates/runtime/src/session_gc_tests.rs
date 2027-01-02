#![expect(clippy::disallowed_methods, reason = "test helper task")]
use crate::kernel_action_exec::WarmLoroAgent;
use crate::loro_session_runner::LoroSessionRunner;
use crate::session_gc::{
    CgroupMemoryState, DARWIN_PRESSURE_CRITICAL, DARWIN_PRESSURE_WARNING, MemoryPressurePlatform,
    MemoryPressureProbe, MemoryPressureReason, MemoryPressureSnapshot, MemoryPressureThresholds,
    SessionGcConfig, evaluate_memory_pressure, format_memory_pressure_failure_message,
};
use crate::{DaemonDependencies, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_kernel::{
    FrozenTurnInvocation, Generation, KernelEvent, NativeSessionActivity, TurnSourceKind,
    WarmAgentHandle,
};
use lody_ports::{
    AcpSessionPort, ClockPort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, EpochMs, MonotonicMs, PermissionDecision, PortResult, SteerVerdict,
};
use parking_lot::{Mutex, RwLock};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

struct ManualClock {
    now_ms: AtomicU64,
}

impl ManualClock {
    fn new(start_ms: u64) -> Arc<Self> {
        Arc::new(Self {
            now_ms: AtomicU64::new(start_ms),
        })
    }

    fn advance_ms(&self, delta_ms: u64) {
        self.now_ms.fetch_add(delta_ms, Ordering::SeqCst);
    }
}

impl ClockPort for ManualClock {
    fn now_epoch_ms(&self) -> EpochMs {
        EpochMs(self.now_ms.load(Ordering::SeqCst))
    }

    fn now_monotonic_ms(&self) -> MonotonicMs {
        MonotonicMs(self.now_ms.load(Ordering::SeqCst))
    }

    fn now_iso_utc(&self) -> String {
        "2026-01-01T00:00:00.000Z".to_string()
    }
}

struct RecordingPort {
    terminate_calls: AtomicUsize,
}

impl RecordingPort {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            terminate_calls: AtomicUsize::new(0),
        })
    }
}

impl AcpSessionPort for RecordingPort {
    fn acp_session_id(&self) -> &str {
        "acp-gc-test"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::NotApplied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        self.terminate_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[derive(Default)]
struct NoopDataPlane;
impl DataPlaneSyncPort for NoopDataPlane {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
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
}

struct SequenceProbe {
    samples: Mutex<VecDeque<MemoryPressureSnapshot>>,
    fallback: MemoryPressureSnapshot,
}

impl SequenceProbe {
    fn new(samples: Vec<MemoryPressureSnapshot>, fallback: MemoryPressureSnapshot) -> Arc<Self> {
        Arc::new(Self {
            samples: Mutex::new(samples.into()),
            fallback,
        })
    }
}

impl MemoryPressureProbe for SequenceProbe {
    fn sample(&self) -> MemoryPressureSnapshot {
        self.samples
            .lock()
            .pop_front()
            .unwrap_or_else(|| self.fallback.clone())
    }
}

fn build_runner_with_clock(clock: Arc<dyn ClockPort>) -> LoroSessionRunner {
    let mid = MachineId("m1".to_string());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-gc-attachments"),
        Arc::clone(&clock),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        clock,
        ..crate::test_support::noop_deps(mid.clone())
    });
    LoroSessionRunner::new(
        deps,
        Arc::new(NoopDataPlane),
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    )
}

fn attach_warm_agent(
    runner: &LoroSessionRunner,
    ws: &WorkspaceId,
    sid: &str,
    port: Arc<RecordingPort>,
    last_activity_ms: u64,
    native_activity: NativeSessionActivity,
) {
    let slot = runner.slot_for(ws, sid);
    let mut guard = slot.lock();
    let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
    guard.warm = Some(WarmLoroAgent {
        instance_id: format!("w-{sid}"),
        fingerprint: "fp-1".to_string(),
        mcp_selection_digest: String::new(),
        cwd: PathBuf::from("/tmp"),
        port: port as Arc<dyn AcpSessionPort>,
        active_generation: Arc::new(AtomicU64::new(1)),
        events_rx: Arc::new(tokio::sync::Mutex::new(rx)),
        exited: Arc::new(AtomicBool::new(false)),
        is_builtin_grok: false,
        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
        github_credential_lease: None,
        _mcp_relay_leases: Vec::new(),
        credential_owner_user_id: None,
    });
    guard.last_activity_ms = Some(last_activity_ms);
    guard.state.native_activity = native_activity;
}

async fn make_running_turn(runner: &LoroSessionRunner, ws: &WorkspaceId, sid: &str, turn_id: &str) {
    drop(
        runner
            .handle_kernel_event(
                ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: turn_id.to_string(),
                        requester_user_id: "u1".to_string(),
                        prompt_text: "hello".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: String::new(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: format!("w-{sid}"),
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: String::new(),
                        owner_user_id: "u1".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
}

#[tokio::test]
async fn idle_sweep_closes_only_eligible_idle_sessions_and_allows_clean_resume() {
    let start_ms = 100_000_000u64;
    let clock = ManualClock::new(start_ms);
    let runner = build_runner_with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>);
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 20 * 60 * 1_000,
        sweep_interval_ms: 60 * 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: 1024 * 1024 * 1024,
        max_evictions_per_call: 3,
        pressure_recheck_attempts: 0,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Linux,
    });
    let ws = WorkspaceId("ws-1".to_string());

    let p_idle = RecordingPort::new();
    let p_fresh = RecordingPort::new();
    let p_running = RecordingPort::new();
    let p_perm = RecordingPort::new();
    let p_bg = RecordingPort::new();
    let p_bg_old = RecordingPort::new();
    let p_native_run = RecordingPort::new();

    // Advance clock to 25 minutes after start.
    clock.advance_ms(25 * 60 * 1_000);
    let now = clock.now_epoch_ms().as_u64();

    attach_warm_agent(
        &runner,
        &ws,
        "s-idle",
        Arc::clone(&p_idle),
        now - 25 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-fresh",
        Arc::clone(&p_fresh),
        now - 5 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-running",
        Arc::clone(&p_running),
        now - 30 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );
    make_running_turn(&runner, &ws, "s-running", "t-run").await;
    runner.slot_for(&ws, "s-running").lock().last_activity_ms = Some(now - 30 * 60 * 1_000);

    attach_warm_agent(
        &runner,
        &ws,
        "s-perm",
        Arc::clone(&p_perm),
        now - 30 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );
    make_running_turn(&runner, &ws, "s-perm", "t-perm").await;
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-perm",
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "perm-1".to_string(),
                    tool_call_id: "tc-1".to_string(),
                    requested_at_ms: now - 30 * 60 * 1_000,
                    auto_resolve_at_ms: None,
                },
            )
            .await,
    );
    runner.slot_for(&ws, "s-perm").lock().last_activity_ms = Some(now - 30 * 60 * 1_000);

    attach_warm_agent(
        &runner,
        &ws,
        "s-bg",
        Arc::clone(&p_bg),
        now - 25 * 60 * 1_000,
        NativeSessionActivity::Background,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-bg-old",
        Arc::clone(&p_bg_old),
        now - 25 * 60 * 60 * 1_000,
        NativeSessionActivity::Background,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-native-run",
        Arc::clone(&p_native_run),
        now - 25 * 60 * 60 * 1_000,
        NativeSessionActivity::Running,
    );

    let evicted = runner.sweep_idle_sessions().await;
    assert_eq!(evicted, vec!["s-bg-old".to_string(), "s-idle".to_string()]);
    assert!(!runner.has_session(&ws, "s-idle"));
    assert!(!runner.has_session(&ws, "s-bg-old"));
    assert_eq!(p_idle.terminate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(p_bg_old.terminate_calls.load(Ordering::SeqCst), 1);

    // Protected sessions must remain alive.
    for sid in ["s-fresh", "s-running", "s-perm", "s-bg", "s-native-run"] {
        assert!(runner.has_session(&ws, sid), "{sid} must not be evicted");
    }
    assert_eq!(p_fresh.terminate_calls.load(Ordering::SeqCst), 0);
    assert_eq!(p_running.terminate_calls.load(Ordering::SeqCst), 0);
    assert_eq!(p_perm.terminate_calls.load(Ordering::SeqCst), 0);
    assert_eq!(p_bg.terminate_calls.load(Ordering::SeqCst), 0);
    assert_eq!(p_native_run.terminate_calls.load(Ordering::SeqCst), 0);

    // Next message on evicted session creates a fresh non-archived slot and starts normally.
    let fresh_slot = runner.slot_for(&ws, "s-idle");
    assert!(!fresh_slot.lock().state.is_archived());
    make_running_turn(&runner, &ws, "s-idle", "t-resume").await;
    assert!(fresh_slot.lock().state.is_busy());
}

#[test]
fn evaluate_memory_pressure_matches_platform_rules() {
    let gib = 1024 * 1024 * 1024u64;
    let darwin = MemoryPressureThresholds {
        platform: MemoryPressurePlatform::Darwin,
        threshold_bytes: gib,
        commit_threshold_bytes: gib,
        commit_refusal_floor_bytes: 200 * 1024 * 1024,
        psi_stall_avg10: 10.0,
        cgroup_hard_floor_bytes: 128 * 1024 * 1024,
    };
    // macOS ignores raw byte counts and uses only kernel pressure level.
    let v_warn = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 0,
            memory_pressure_level: Some(DARWIN_PRESSURE_WARNING),
            ..Default::default()
        },
        &darwin,
    );
    assert!(v_warn.evict && !v_warn.block);
    assert_eq!(
        v_warn.reason,
        Some(MemoryPressureReason::DarwinPressureWarning)
    );

    let v_crit = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 16 * gib,
            memory_pressure_level: Some(DARWIN_PRESSURE_CRITICAL),
            ..Default::default()
        },
        &darwin,
    );
    assert!(v_crit.evict && v_crit.block);
    assert_eq!(
        v_crit.reason,
        Some(MemoryPressureReason::DarwinPressureCritical)
    );

    let v_unknown = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 0,
            memory_pressure_level: None,
            ..Default::default()
        },
        &darwin,
    );
    assert!(!v_unknown.evict && !v_unknown.block);

    // Linux cgroup: low headroom without stall evicts without blocking; with stall blocks.
    let linux = MemoryPressureThresholds {
        platform: MemoryPressurePlatform::Linux,
        ..darwin.clone()
    };
    let v_cg_low = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 8 * gib,
            host_available_bytes: Some(8 * gib),
            cgroup: Some(CgroupMemoryState {
                path: "/sys/fs/cgroup/test".to_string(),
                current_bytes: 3_584 * 1024 * 1024,
                max_bytes: 4 * gib,
                hard_headroom_bytes: 256 * 1024 * 1024,
                reclaimable_bytes: 256 * 1024 * 1024,
                psi_some_avg10: Some(2.0),
            }),
            ..Default::default()
        },
        &linux,
    );
    assert!(v_cg_low.evict && !v_cg_low.block);
    assert_eq!(
        v_cg_low.reason,
        Some(MemoryPressureReason::CgroupLowHeadroom)
    );

    let v_cg_stalled = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 8 * gib,
            host_available_bytes: Some(8 * gib),
            cgroup: Some(CgroupMemoryState {
                path: "/sys/fs/cgroup/test".to_string(),
                current_bytes: 3_584 * 1024 * 1024,
                max_bytes: 4 * gib,
                hard_headroom_bytes: 256 * 1024 * 1024,
                reclaimable_bytes: 256 * 1024 * 1024,
                psi_some_avg10: Some(15.0),
            }),
            ..Default::default()
        },
        &linux,
    );
    assert!(v_cg_stalled.evict && v_cg_stalled.block);
    assert_eq!(
        v_cg_stalled.reason,
        Some(MemoryPressureReason::CgroupStalled)
    );

    // Windows: low physical evicts without blocking; exhausted effective commit blocks.
    let win = MemoryPressureThresholds {
        platform: MemoryPressurePlatform::Windows,
        ..darwin
    };
    let v_win_phys = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 256 * 1024 * 1024,
            ..Default::default()
        },
        &win,
    );
    assert!(v_win_phys.evict && !v_win_phys.block);

    let v_win_commit = evaluate_memory_pressure(
        &MemoryPressureSnapshot {
            available_memory_bytes: 4 * gib,
            effective_available_commit_bytes: Some(100 * 1024 * 1024),
            ..Default::default()
        },
        &win,
    );
    assert!(v_win_commit.evict && v_win_commit.block);
}

#[tokio::test]
async fn memory_pressure_evicts_purely_idle_before_background_respects_cap_and_exclude() {
    let now = 50_000_000u64;
    let clock = ManualClock::new(now);
    let runner = build_runner_with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>);
    let gib = 1024 * 1024 * 1024u64;
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 20 * 60 * 1_000,
        sweep_interval_ms: 60 * 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: gib,
        max_evictions_per_call: 2,
        pressure_recheck_attempts: 1,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Linux,
    });
    let low = MemoryPressureSnapshot {
        available_memory_bytes: 256 * 1024 * 1024,
        ..Default::default()
    };
    let healthy = MemoryPressureSnapshot {
        available_memory_bytes: 4 * gib,
        ..Default::default()
    };
    // Initial sample: low -> evict 1st -> still low -> evict 2nd -> healthy!
    runner.set_memory_probe_for_test(SequenceProbe::new(
        vec![low.clone(), low.clone(), healthy.clone()],
        healthy,
    ));

    let ws = WorkspaceId("ws-1".to_string());
    attach_warm_agent(
        &runner,
        &ws,
        "s-starting",
        RecordingPort::new(),
        now - 10 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-bg-older",
        RecordingPort::new(),
        now - 60 * 60 * 1_000,
        NativeSessionActivity::Background,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-idle-1",
        RecordingPort::new(),
        now - 15 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );
    attach_warm_agent(
        &runner,
        &ws,
        "s-idle-2",
        RecordingPort::new(),
        now - 5 * 60 * 1_000,
        NativeSessionActivity::Idle,
    );

    let res = runner.evict_for_memory_pressure(Some("s-starting")).await;
    assert!(res.had_memory_pressure);
    assert!(!res.still_under_pressure);
    // Purely idle sessions (longest idle first) evicted before background-work session.
    assert_eq!(
        res.evicted_session_ids,
        vec!["s-idle-1".to_string(), "s-idle-2".to_string()]
    );
    assert!(runner.has_session(&ws, "s-starting"));
    assert!(runner.has_session(&ws, "s-bg-older"));

    // When pressure persists on macOS CRITICAL, before_spawn refuses the turn.
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 20 * 60 * 1_000,
        sweep_interval_ms: 60 * 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: gib,
        max_evictions_per_call: 3,
        pressure_recheck_attempts: 1,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Darwin,
    });
    let crit = MemoryPressureSnapshot {
        memory_pressure_level: Some(DARWIN_PRESSURE_CRITICAL),
        ..Default::default()
    };
    runner.set_memory_probe_for_test(SequenceProbe::new(vec![], crit));
    let block_msg = runner
        .evict_for_memory_pressure_before_spawn("s-starting")
        .await;
    assert_eq!(
        block_msg.as_deref(),
        Some(
            "The machine is at critical memory pressure — macOS is reclaiming memory and terminating processes to keep up. The turn was not started; free memory and retry."
        )
    );
    assert!(!runner.has_session(&ws, "s-bg-older"));

    // Verify TS-matching refusal text for physical memory pressure.
    let phys_msg =
        format_memory_pressure_failure_message(&crate::session_gc::MemoryPressureEvictionResult {
            available_memory_bytes: 512 * 1024 * 1024,
            threshold_bytes: gib,
            had_memory_pressure: true,
            still_under_pressure: true,
            evicted_session_ids: Vec::new(),
            pressure_reason: Some(MemoryPressureReason::Physical),
            cgroup: None,
            host_available_bytes: None,
            available_commit_bytes: None,
            commit_growth_bytes: None,
            effective_available_commit_bytes: None,
            commit_refusal_floor_bytes: None,
        });
    assert_eq!(
        phys_msg,
        "The machine is under memory pressure (512MB available, safety margin 1024MB). The turn was not started; free memory and retry."
    );
}

#[tokio::test]
async fn idle_eviction_keeps_slot_in_map_when_turn_arms_drain_active_during_terminate() {
    struct BarrierPort {
        entered_tx: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        terminate_calls: AtomicUsize,
    }

    impl AcpSessionPort for BarrierPort {
        fn acp_session_id(&self) -> &str {
            "acp-barrier"
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            self.terminate_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(tx) = self.entered_tx.lock().take() {
                let _sent = tx.send(());
            }
            if let Some(rx) = self.release_rx.lock().take() {
                let _recv = rx.recv();
            }
            Ok(())
        }
    }

    let now = 100_000_000u64;
    let clock = ManualClock::new(now);
    let runner = build_runner_with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>);
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 20 * 60 * 1_000,
        sweep_interval_ms: 60 * 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: 1024 * 1024 * 1024,
        max_evictions_per_call: 3,
        pressure_recheck_attempts: 0,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Linux,
    });
    let ws = WorkspaceId("ws-1".to_string());

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let port = Arc::new(BarrierPort {
        entered_tx: Mutex::new(Some(entered_tx)),
        release_rx: Mutex::new(Some(release_rx)),
        terminate_calls: AtomicUsize::new(0),
    });

    let slot = runner.slot_for(&ws, "s-race");
    {
        let mut guard = slot.lock();
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w-race".to_string(),
            fingerprint: "fp-1".to_string(),
            mcp_selection_digest: String::new(),
            cwd: PathBuf::from("/tmp"),
            port: Arc::clone(&port) as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(rx)),
            exited: Arc::new(AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
        guard.last_activity_ms = Some(now - 25 * 60 * 1_000);
        guard.state.native_activity = NativeSessionActivity::Idle;
    }

    let runner_sweep = runner.clone();
    let sweep_task = tokio::spawn(async move { runner_sweep.sweep_idle_sessions().await });

    // Wait until `evict_idle_slot` has taken the warm agent and entered `port.terminate()`.
    assert!(
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .is_ok(),
        "timed out waiting for terminate barrier"
    );

    // Simulate a new message arriving and arming `drain_active` on the mapped slot.
    {
        let slots = runner.slots.lock();
        let mapped = slots.get(&(ws.0.clone(), "s-race".to_string()));
        assert!(mapped.is_some());
        if let Some(mapped_slot) = mapped {
            let mut guard = mapped_slot.lock();
            assert!(
                guard.warm.is_none(),
                "warm agent must already be detached under the eligibility lock"
            );
            guard.drain_active = true;
        }
    }

    // Release `terminate()` and let the sweep finish.
    let _sent = release_tx.send(());
    let evicted = tokio::time::timeout(Duration::from_secs(5), sweep_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    assert_eq!(evicted, vec!["s-race".to_string()]);
    assert_eq!(port.terminate_calls.load(Ordering::SeqCst), 1);

    // The slot MUST remain in `runner.slots` because `drain_active` was armed before removal.
    let mapped_after = runner
        .slots
        .lock()
        .get(&(ws.0.clone(), "s-race".to_string()))
        .cloned();
    assert!(
        mapped_after
            .as_ref()
            .is_some_and(|after| Arc::ptr_eq(after, &slot)),
        "slot with armed drain_active must not be evicted from the map"
    );
}

#[test]
fn parses_posix_ps_cpu_times_and_process_table_lines() {
    use crate::session_gc_child_activity::{parse_posix_ps_output, parse_ps_cpu_time_micros};

    assert_eq!(parse_ps_cpu_time_micros("00:01.25"), Some(1_250_000));
    assert_eq!(parse_ps_cpu_time_micros("01:02:03"), Some(3_723_000_000));
    assert_eq!(
        parse_ps_cpu_time_micros("1-00:00:05.5"),
        Some(86_405_500_000)
    );
    assert_eq!(parse_ps_cpu_time_micros("invalid"), None);

    let ps = "\
  100   1 100 00:00.10 Wed Dec 23 20:00:00 2026
  101 100 100 00:02.50 Wed Dec 23 20:00:05 2026
  102 101 100 00:00.00 Wed Dec 23 20:00:06 2026
";
    let entries = parse_posix_ps_output(ps);
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].pid, 100);
    assert_eq!(entries[0].cpu_time_micros, 100_000);
    assert_eq!(entries[1].pid, 101);
    assert_eq!(entries[1].parent_pid, 100);
    assert_eq!(entries[1].cpu_time_micros, 2_500_000);
}

#[test]
fn parses_windows_cim_process_table_json() {
    use crate::session_gc_child_activity::parse_windows_cim_process_output;

    let array_json = "\u{feff}[{\"ProcessId\":100,\"ParentProcessId\":4,\"KernelModeTime\":1500000,\"UserModeTime\":2500000,\"CreationDateMs\":1766520000000},{\"ProcessId\":101,\"ParentProcessId\":100,\"KernelModeTime\":\"5000000\",\"UserModeTime\":\"20000000\",\"CreationDateMs\":1766520005000}]";
    let Ok(entries) = parse_windows_cim_process_output(array_json) else {
        panic!("valid array json");
    };
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].pid, 100);
    assert_eq!(entries[0].parent_pid, 4);
    assert_eq!(entries[0].process_group_id, None);
    assert_eq!(entries[0].started_at_ms, 1_766_520_000_000);
    assert_eq!(entries[0].cpu_time_micros, 400_000);
    assert_eq!(entries[1].pid, 101);
    assert_eq!(entries[1].parent_pid, 100);
    assert_eq!(entries[1].cpu_time_micros, 2_500_000);

    let single_json = "{\"ProcessId\":200,\"ParentProcessId\":100,\"KernelModeTime\":100,\"UserModeTime\":200,\"CreationDateMs\":1766520010000}";
    let Ok(single) = parse_windows_cim_process_output(single_json) else {
        panic!("valid single object");
    };
    assert_eq!(single.len(), 1);
    assert_eq!(single[0].pid, 200);
    assert_eq!(single[0].cpu_time_micros, 30);

    assert_eq!(parse_windows_cim_process_output("   "), Ok(Vec::new()));
    assert!(parse_windows_cim_process_output("{bad json").is_err());
}

#[tokio::test]
async fn idle_sweep_spares_busy_child_processes_up_to_two_hour_cap_and_batches_ps_scan() {
    use crate::session_gc_child_activity::{ProcessTableEntry, ProcessTableProbe};

    struct PidPort {
        pid: u32,
        terminate_calls: AtomicUsize,
    }
    impl AcpSessionPort for PidPort {
        fn acp_session_id(&self) -> &str {
            "acp-pid"
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &lody_ports::PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            self.terminate_calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn process_id(&self) -> Option<u32> {
            Some(self.pid)
        }
    }

    struct ScriptedProcessProbe {
        snapshots: Mutex<Vec<Result<Vec<ProcessTableEntry>, String>>>,
        scan_calls: AtomicUsize,
    }
    impl ProcessTableProbe for ScriptedProcessProbe {
        fn read_process_table(&self) -> Result<Vec<ProcessTableEntry>, String> {
            self.scan_calls.fetch_add(1, Ordering::SeqCst);
            let mut guard = self.snapshots.lock();
            if guard.len() > 1 {
                guard.remove(0)
            } else {
                guard.first().cloned().unwrap_or_else(|| Ok(Vec::new()))
            }
        }
    }

    let start_ms = 200_000_000u64;
    let clock = ManualClock::new(start_ms);
    let runner = build_runner_with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>);
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 20 * 60 * 1_000,
        sweep_interval_ms: 60 * 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: 1024 * 1024 * 1024,
        max_evictions_per_call: 3,
        pressure_recheck_attempts: 0,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Linux,
    });

    let ws = WorkspaceId("ws-child".to_string());
    let p_busy = Arc::new(PidPort {
        pid: 1000,
        terminate_calls: AtomicUsize::new(0),
    });
    let p_dormant = Arc::new(PidPort {
        pid: 2000,
        terminate_calls: AtomicUsize::new(0),
    });

    for (sid, port) in [
        ("s-busy", Arc::clone(&p_busy) as Arc<dyn AcpSessionPort>),
        (
            "s-dormant",
            Arc::clone(&p_dormant) as Arc<dyn AcpSessionPort>,
        ),
    ] {
        let slot = runner.slot_for(&ws, sid);
        let mut guard = slot.lock();
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        guard.warm = Some(WarmLoroAgent {
            instance_id: format!("w-{sid}"),
            fingerprint: "fp-1".to_string(),
            mcp_selection_digest: String::new(),
            cwd: PathBuf::from("/tmp"),
            port,
            active_generation: Arc::new(AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(rx)),
            exited: Arc::new(AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            credential_owner_user_id: None,
            _mcp_relay_leases: Vec::new(),
        });
        // Both sessions have been idle for 25 minutes (> 20m idle timeout).
        guard.last_activity_ms = Some(start_ms - 25 * 60 * 1_000);
        guard.state.native_activity = NativeSessionActivity::Idle;
    }

    let make_snapshot = |busy_child_cpu: u64, dormant_child_cpu: u64| {
        Ok(vec![
            ProcessTableEntry {
                pid: 1000,
                parent_pid: 1,
                process_group_id: Some(1000),
                started_at_ms: 1_000,
                cpu_time_micros: 10_000,
            },
            ProcessTableEntry {
                pid: 1001,
                parent_pid: 1000,
                process_group_id: Some(1000),
                started_at_ms: 2_000,
                cpu_time_micros: busy_child_cpu,
            },
            ProcessTableEntry {
                pid: 2000,
                parent_pid: 1,
                process_group_id: Some(2000),
                started_at_ms: 1_000,
                cpu_time_micros: 10_000,
            },
            ProcessTableEntry {
                pid: 2001,
                parent_pid: 2000,
                process_group_id: Some(2000),
                started_at_ms: 2_000,
                cpu_time_micros: dormant_child_cpu,
            },
        ])
    };

    let probe = Arc::new(ScriptedProcessProbe {
        snapshots: Mutex::new(vec![
            // Sweep 1: baseline (both Pending -> both spared, single scan)
            make_snapshot(100_000, 100_000),
            // Sweep 2 (+60s): s-busy gained 200ms CPU (>= 50ms -> Active), s-dormant gained 0ms -> Inactive
            make_snapshot(300_000, 100_000),
            // Sweep 3 (+60s): transient ps error -> Unknown -> s-busy still spared
            Err("ps failed".to_string()),
        ]),
        scan_calls: AtomicUsize::new(0),
    });
    runner.set_process_table_probe_for_test(Arc::clone(&probe) as Arc<dyn ProcessTableProbe>);

    // Sweep 1: both sessions have descendants -> Pending -> neither evicted; only 1 ps scan.
    let evicted1 = runner.sweep_idle_sessions().await;
    assert!(evicted1.is_empty(), "sweep 1 must defer Pending sessions");
    assert_eq!(probe.scan_calls.load(Ordering::SeqCst), 1);

    // Sweep 2 (+60s): s-dormant is Inactive -> evicted; s-busy is Active -> spared; only 1 scan.
    clock.advance_ms(60 * 1_000);
    let evicted2 = runner.sweep_idle_sessions().await;
    assert_eq!(evicted2, vec!["s-dormant".to_string()]);
    assert_eq!(p_dormant.terminate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(p_busy.terminate_calls.load(Ordering::SeqCst), 0);
    assert_eq!(probe.scan_calls.load(Ordering::SeqCst), 2);

    // Sweep 3 (+60s): transient probe failure -> Unknown -> s-busy still spared.
    clock.advance_ms(60 * 1_000);
    let evicted3 = runner.sweep_idle_sessions().await;
    assert!(
        evicted3.is_empty(),
        "transient probe failure must spare s-busy"
    );
    assert_eq!(p_busy.terminate_calls.load(Ordering::SeqCst), 0);

    // Sweep 4: advance past the 2-hour active_child_process_max_idle_ms cap -> s-busy evicted
    // without even needing another ps scan.
    clock.advance_ms(2 * 60 * 60 * 1_000);
    let scans_before_cap = probe.scan_calls.load(Ordering::SeqCst);
    let evicted4 = runner.sweep_idle_sessions().await;
    assert_eq!(evicted4, vec!["s-busy".to_string()]);
    assert_eq!(p_busy.terminate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        probe.scan_calls.load(Ordering::SeqCst),
        scans_before_cap,
        "sessions past the 2-hour cap must not trigger a ps scan"
    );
}

#[tokio::test(start_paused = true)]
async fn item56_idle_gc_loop_restarts_after_panic_and_stops_on_shutdown() {
    struct PanicOnceGcClock {
        calls: AtomicUsize,
        now_ms: AtomicU64,
    }
    impl ClockPort for PanicOnceGcClock {
        fn now_epoch_ms(&self) -> EpochMs {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                panic!("synthetic idle gc panic");
            }
            EpochMs(self.now_ms.load(Ordering::SeqCst))
        }
        fn now_monotonic_ms(&self) -> MonotonicMs {
            MonotonicMs(self.now_ms.load(Ordering::SeqCst))
        }
        fn now_iso_utc(&self) -> String {
            "2027-01-02T00:00:00.000Z".to_string()
        }
    }

    let clock = Arc::new(PanicOnceGcClock {
        calls: AtomicUsize::new(0),
        now_ms: AtomicU64::new(200_000_000),
    });
    let runner = build_runner_with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>);
    runner.set_gc_config_for_test(SessionGcConfig {
        enabled: true,
        idle_timeout_ms: 1_000,
        sweep_interval_ms: 1_000,
        native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
        active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
        memory_threshold_bytes: 1024 * 1024 * 1024,
        max_evictions_per_call: 3,
        pressure_recheck_attempts: 0,
        pressure_recheck_delay_ms: 0,
        platform: MemoryPressurePlatform::Linux,
    });

    runner.start_idle_gc_loop(&tokio::runtime::Handle::current());
    for _ in 0..20 {
        tokio::time::advance(Duration::from_millis(500)).await;
        tokio::task::yield_now().await;
        if clock.calls.load(Ordering::SeqCst) >= 2 {
            break;
        }
    }
    assert!(
        clock.calls.load(Ordering::SeqCst) >= 2,
        "idle GC loop must restart after panic and keep sweeping, got {} calls",
        clock.calls.load(Ordering::SeqCst)
    );

    runner.shutdown().await;
    let calls_after_shutdown = clock.calls.load(Ordering::SeqCst);
    for _ in 0..5 {
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(clock.calls.load(Ordering::SeqCst), calls_after_shutdown);
}
