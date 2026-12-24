use super::schedulers::{MemoryAutomationStore, MemoryScheduleLedger, StaticScheduleRepo};
use super::*;
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::{pull_request_checkpoint_id, workflow_checkpoint_id};
use lody_ports::{
    AcpInboundEvent, AutomationHostOps, AutomationMatchResult, AutomationProgramContext,
    AutomationProgramEvaluation, AutomationReceiptState, AutomationRegistrationInput,
    AutomationSandboxPort, AutomationStorePort, AutomationWaitState, AutomationWorkspaceScope,
    DataPlaneRoom, DataPlaneSyncPort, SessionPullRequestLink,
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use tokio::sync::watch;

struct SignalWatch {
    tx: watch::Sender<u64>,
}

impl Default for SignalWatch {
    fn default() -> Self {
        Self {
            tx: watch::channel(0).0,
        }
    }
}

impl SignalWatch {
    fn signal(&self) {
        self.tx.send_modify(|n| *n += 1);
    }

    fn subscribe_next(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut rx = self.tx.subscribe();
        let target = *rx.borrow() + 1;
        async move {
            while *rx.borrow() < target {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }
}

#[derive(Default)]
struct ControllableAcpState {
    prompts: Mutex<Vec<(String, Arc<dyn AcpEventSink>)>>,
    notify: SignalWatch,
}

impl ControllableAcpState {
    async fn wait_for_prompt_count(&self, count: usize) -> Vec<(String, Arc<dyn AcpEventSink>)> {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let wait = self.notify.subscribe_next();
                {
                    let guard = self.prompts.lock().unwrap();
                    if guard.len() >= count {
                        return guard.clone();
                    }
                }
                wait.await;
            }
        })
        .await
        .expect("timed out waiting for ACP prompt dispatch")
    }
}

struct ControllableAcpSession {
    state: Arc<ControllableAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for ControllableAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp_ctrl_1"
    }
    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts
            .lock()
            .unwrap()
            .push((prompt.to_string(), Arc::clone(&self.sink)));
        self.state.notify.signal();
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct ControllableAcpLauncher {
    state: Arc<ControllableAcpState>,
}

impl AcpLauncherPort for ControllableAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(ControllableAcpSession {
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

async fn wait_for_turn_settled(
    inbox: &dyn InboxStorePort,
    history: &dyn HistoryPort,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &TurnId,
) {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let ended = inbox.is_input_ended(ws, sid, turn_id).unwrap_or(false);
            let hist_done = history
                .read_session_turns(ws, sid)
                .ok()
                .and_then(|turns| {
                    turns
                        .into_iter()
                        .find(|t| &t.turn_id == turn_id)
                        .and_then(|t| t.outcome)
                })
                .is_some();
            if ended && hist_done {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("timed out waiting for turn settlement");
}

#[tokio::test(flavor = "current_thread")]
async fn automation_runner_reads_ts_checkpoints_and_prevents_duplicate_dispatch() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_ts_runner_1".to_string());
    let ws = WorkspaceId("ws_ts_runner".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000801".to_string());
    let uid = UserId("u_ts_runner".to_string());
    let pr_url = "https://github.com/LodyAI/Lody/pull/512";

    let logs_dir = temp.path().join("run-logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(logs_dir));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let engine = Arc::new(TestEngine::default());
    let acp_state = Arc::new(ControllableAcpState::default());
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![SessionPullRequestLink {
                url: pr_url.to_string(),
                status: "open".to_string(),
            }],
        })
        .unwrap();

    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let now_ms = 1_760_000_000_000i64;

    // Seed TS-format PR and workflow checkpoints (`repoFullName`, `status`, `providerUpdatedAt`,
    // `runs` object map, `gap: false`, no top-level `headSha`).
    let pr_cp_id = pull_request_checkpoint_id(&sid.0, pr_url);
    auto_store
        .write_source_checkpoint(
            &scope,
            &pr_cp_id,
            &json!({
                "revision": "rev_ts_pr",
                "observedAt": now_ms,
                "data": {
                    "provider": "github",
                    "status": "open",
                    "providerUpdatedAt": now_ms - 5_000,
                    "repoFullName": "lodyai/lody",
                    "prUrl": pr_url,
                    "prNumber": 512,
                    "headSha": "deadbeef1234567890",
                    "headRepository": "lodyai/lody"
                }
            }),
        )
        .unwrap();
    let wf_cp_id = workflow_checkpoint_id(&sid.0, "lodyai/lody", "deadbeef1234567890");
    auto_store
        .write_source_checkpoint(
            &scope,
            &wf_cp_id,
            &json!({
                "revision": "rev_ts_wf",
                "observedAt": now_ms,
                "data": {
                    "repository": "lodyai/lody",
                    "gap": false,
                    "runs": {
                        "9001": {
                            "runId": 9001,
                            "attempt": 1,
                            "status": "completed",
                            "conclusion": "success",
                            "headSha": "deadbeef1234567890"
                        }
                    }
                }
            }),
        )
        .unwrap();

    struct TsCheckpointSandbox;
    impl AutomationSandboxPort for TsCheckpointSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            host_ops: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            let prs = host_ops.read_resource("github.pullRequests", &json!({}))?;
            let prs_arr = prs.value.as_array().expect("pullRequests array");
            assert_eq!(prs_arr.len(), 1);
            assert_eq!(prs_arr[0]["repository"], "lodyai/lody");
            assert_eq!(prs_arr[0]["state"], "open");
            assert_eq!(prs_arr[0]["merged"], false);

            let wf = host_ops.read_resource("github.workflowRuns", &json!({}))?;
            assert_eq!(wf.value["status"], "observed");
            assert_eq!(
                wf.value["pullRequests"][0]["runs"].as_array().map(Vec::len),
                Some(1)
            );
            Ok(AutomationProgramEvaluation {
                matched: Some(AutomationMatchResult {
                    resume_text: "ts checkpoint green".to_string(),
                    payload: None,
                }),
                reads: vec![
                    "github.pullRequests".to_string(),
                    "github.workflowRuns".to_string(),
                ],
                evidence: wf.evidence,
            })
        }
    }

    // Seed a TS wait so we exercise TS checkpoint reading through `tick_workspace_automations`.
    let w_check = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: Some("ts-check".to_string()),
                reason: Some("read ts checkpoints".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            now_ms,
        )
        .unwrap();

    // Seed a TS-shaped `external_event` receipt (resumeText in event.data only) +
    // TS `queued` receipt whose turn is ALREADY durable/finished in history +
    // `cancelling` (`guard:slot_superseded`) receipt + `session.archive` receipt +
    // missing-session receipt + archived-session receipt (must transition to `failed`, never `dropped`).
    let archived_sid = SessionId("00000000-0000-4000-8000-000000000802".to_string());
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: archived_sid.clone(),
            root_session_id: archived_sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Archived,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![],
        })
        .unwrap();

    let dup_turn_id = TurnId("turn_ts_already_done".to_string());
    history
        .upsert_turn_record(
            &ws,
            &sid,
            &HistoryTurnRecord {
                turn_id: dup_turn_id.clone(),
                author_user_id: Some(uid.clone()),
                user_prompt: "already handled by TS".to_string(),
                assistant_blocks: vec![],
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();

    for (id, state, reason, action_kind, resume_text, turn_id, target_session_opt) in [
        (
            "rcpt_ts_external_event",
            AutomationReceiptState::Accepted,
            None,
            "agent.invoke",
            "resumed from ts event.data",
            "turn_ts_external_1",
            Some(sid.clone()),
        ),
        (
            "rcpt_already_in_history",
            AutomationReceiptState::Queued,
            None,
            "agent.invoke",
            "should not duplicate",
            dup_turn_id.0.as_str(),
            Some(sid.clone()),
        ),
        (
            "rcpt_cancelling",
            AutomationReceiptState::Cancelling,
            Some("guard:slot_superseded"),
            "agent.invoke",
            "should not dispatch superseded",
            "turn_superseded_1",
            Some(sid.clone()),
        ),
        (
            "rcpt_non_invoke",
            AutomationReceiptState::Accepted,
            None,
            "session.archive",
            "unused",
            "turn_archive_1",
            Some(sid.clone()),
        ),
        (
            "rcpt_missing_session",
            AutomationReceiptState::Accepted,
            None,
            "agent.invoke",
            "unused",
            "turn_missing_1",
            None,
        ),
        (
            "rcpt_archived_target",
            AutomationReceiptState::Accepted,
            None,
            "agent.invoke",
            "unused",
            "turn_archived_1",
            Some(archived_sid.clone()),
        ),
    ] {
        let intent_sid = target_session_opt.as_ref().unwrap_or(&sid).clone();
        auto_store.seed_synthetic_receipt(
            &scope,
            &format!("rule_{id}"),
            id,
            &uid,
            target_session_opt,
            &intent_sid,
            action_kind,
            state,
            reason,
            resume_text,
            turn_id,
            now_ms - 1_000,
        );
    }

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| {
                std::collections::BTreeMap::from([(
                    "PATH".to_string(),
                    "/usr/bin:/bin:/usr/sbin:/sbin".to_string(),
                )])
            }),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(TsCheckpointSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(ControllableAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    // Only `w_check` and unsubmitted `rcpt_ts_external_event` should be admitted;
    // TS durable/cancelling/non-invoke receipts must not be re-sent.
    let admitted = inbox.admitted_log.lock().unwrap().clone();
    assert_eq!(
        admitted.len(),
        2,
        "expected only matched w_check and unsubmitted external_event, got: {admitted:?}"
    );
    // A wake prompt starts with a notice that no human wrote it, then the frozen text.
    for text in ["ts checkpoint green", "resumed from ts event.data"] {
        assert!(
            admitted.iter().any(|a| {
                a.prompt_text.contains("This input is an automation wake")
                    && a.prompt_text.ends_with(text)
            }),
            "no wake prompt for {text:?}: {admitted:?}"
        );
    }

    let checked_wait = auto_store.get_wait(&scope, &w_check.id).unwrap().unwrap();
    assert_eq!(checked_wait.state, AutomationWaitState::Matched);
    let matched_rcpt_id = checked_wait.invocation_id.as_deref().unwrap().to_string();
    let matched_rcpt = auto_store
        .get_receipt(&scope, &matched_rcpt_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        matched_rcpt.state,
        AutomationReceiptState::Queued,
        "enqueued turn must stay `queued` until turn execution settles"
    );
    assert_eq!(matched_rcpt.retry_at, Some(now_ms + 5_000));

    let missing_rcpt = auto_store
        .get_receipt(&scope, "rcpt_missing_session")
        .unwrap()
        .unwrap();
    assert_eq!(missing_rcpt.state, AutomationReceiptState::Failed);
    assert_eq!(
        missing_rcpt.reason.as_deref(),
        Some("missing_target_session")
    );

    let archived_rcpt = auto_store
        .get_receipt(&scope, "rcpt_archived_target")
        .unwrap()
        .unwrap();
    assert_eq!(archived_rcpt.state, AutomationReceiptState::Failed);
    assert_eq!(archived_rcpt.reason.as_deref(), Some("target_archived"));

    // Wait for the first turn on `sid` to actually start in ACP so ordering between the two
    // receipts targeting `sid` is observed deterministically rather than assumed from HashMap iteration.
    let delivered_1 = acp_state.wait_for_prompt_count(1).await;
    let first_prompt = delivered_1[0].0.clone();
    let first_turn_id = admitted[0].turn_id.clone();
    let second_turn_id = admitted[1].turn_id.clone();
    let (first_rcpt_id, second_rcpt_id) = if first_prompt.ends_with("ts checkpoint green") {
        assert_eq!(first_turn_id, matched_rcpt.turn_id.clone().unwrap());
        (matched_rcpt_id.as_str(), "rcpt_ts_external_event")
    } else {
        assert!(first_prompt.ends_with("resumed from ts event.data"));
        assert_eq!(first_turn_id.0, "turn_ts_external_1");
        ("rcpt_ts_external_event", matched_rcpt_id.as_str())
    };

    // Tick while turn #1 is active and turn #2 is still waiting behind it in inbox queue:
    // turn #1 must be `Running`, turn #2 must remain `Queued`, and neither is re-admitted.
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 5_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 2);
    assert_eq!(
        auto_store
            .get_receipt(&scope, first_rcpt_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, second_rcpt_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );

    // Finish turn #1 via ACP event and wait deterministically for turn #1 to settle AND turn #2 to start.
    delivered_1[0]
        .1
        .on_acp_event(AcpInboundEvent::MessageChunk {
            text: "done".to_string(),
        });
    delivered_1[0]
        .1
        .on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_for_turn_settled(inbox.as_ref(), history.as_ref(), &ws, &sid, &first_turn_id).await;
    let delivered_2 = acp_state.wait_for_prompt_count(2).await;
    assert_ne!(delivered_2[1].0, first_prompt);

    // Reconcile while turn #2 is active: turn #1 settles to TS-valid `Settled`, turn #2 is `Running`.
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 10_000),
            },
        )
        .await
        .unwrap();
    let settled_first = auto_store
        .get_receipt(&scope, first_rcpt_id)
        .unwrap()
        .unwrap();
    assert_eq!(settled_first.state, AutomationReceiptState::Settled);
    assert_eq!(settled_first.retry_at, None);
    assert_eq!(
        auto_store
            .get_receipt(&scope, second_rcpt_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );

    // Finish turn #2 via ACP event and reconcile again: both receipts settle cleanly.
    delivered_2[1]
        .1
        .on_acp_event(AcpInboundEvent::MessageChunk {
            text: "done".to_string(),
        });
    delivered_2[1]
        .1
        .on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_for_turn_settled(inbox.as_ref(), history.as_ref(), &ws, &sid, &second_turn_id).await;

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 15_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 2);
    let settled_matched = auto_store
        .get_receipt(&scope, &matched_rcpt_id)
        .unwrap()
        .unwrap();
    assert_eq!(settled_matched.state, AutomationReceiptState::Settled);
    assert_eq!(settled_matched.retry_at, None);
    let settled_external = auto_store
        .get_receipt(&scope, "rcpt_ts_external_event")
        .unwrap()
        .unwrap();
    assert_eq!(settled_external.state, AutomationReceiptState::Settled);
    assert_eq!(settled_external.retry_at, None);

    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_already_in_history")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_cancelling")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Superseded
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_non_invoke")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Blocked
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn submitting_and_unknown_ts_receipts_reconcile_safely_and_dispatch_only_when_unsubmitted() {
    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }
    struct FailingHistory;
    impl HistoryPort for FailingHistory {
        fn backend_name(&self) -> &'static str {
            "roost"
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "history unreadable",
            ))
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "history unreadable",
            ))
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &HistoryTurnRecord,
        ) -> PortResult<()> {
            Ok(())
        }
        fn erase_workspace_turns(&self, _: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }
    }
    let build_runtime = |mid: &MachineId,
                         now: i64,
                         engine: &Arc<TestEngine>,
                         history: Arc<dyn HistoryPort>,
                         inbox: &Arc<MemoryInbox>,
                         auto_store: &Arc<MemoryAutomationStore>| {
        DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: mid.clone(),
                identity: Arc::new(StaticMachineIdentity(mid.clone())),
                default_cwd: PathBuf::from("."),
                shell_command: ("/bin/sh".to_string(), Vec::new()),
                agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine: Arc::clone(engine) as Arc<dyn EnginePort>,
                history,
                inbox: Arc::clone(inbox) as Arc<dyn InboxStorePort>,
                projects: Arc::new(FixedProjects),
                schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
                schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
                automation_store: Arc::clone(auto_store) as Arc<dyn AutomationStorePort>,
                automation_sandbox: Arc::new(NoopSandbox),
                pr_poller_store: Arc::new(UnavailablePrPollerStore),
                github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
                diff_store: Arc::new(RecordingDiff::default()),
                artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
                acp: Arc::new(FakeAcpLauncher {
                    cancel_calls: Arc::new(AtomicUsize::new(0)),
                }),
                pty: Arc::new(lody_ports::UnavailablePtyPort),
                worktree: Arc::new(RecordingWorktree::default()),
                backend: None,
                clock: Arc::new(lody_ports::VirtualClock::new(now as u64)),
                ids: Arc::new(SystemIdGenerator::new()),
            },
            Duration::from_millis(50),
        )
    };

    let mid = MachineId("m_ts_reconcile_1".to_string());
    let ws = WorkspaceId("ws_ts_reconcile".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000811".to_string());
    let uid = UserId("u_ts_reconcile".to_string());
    let now_ms = 1_760_100_000_000i64;

    let engine = Arc::new(TestEngine::default());
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::default());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    for (wait_id, rcpt_id, state, reason, turn_id) in [
        (
            "w_ts_unknown",
            "rcpt_ts_unknown",
            AutomationReceiptState::Unknown,
            Some("adapter_unavailable"),
            "turn_ts_unknown_1",
        ),
        (
            "w_ts_submitting",
            "rcpt_ts_submitting",
            AutomationReceiptState::Submitting,
            None,
            "turn_ts_submitting_1",
        ),
        (
            "w_ts_queued_empty",
            "rcpt_ts_queued_empty",
            AutomationReceiptState::Queued,
            None,
            "turn_ts_queued_empty_1",
        ),
        (
            "w_ts_running_empty",
            "rcpt_ts_running_empty",
            AutomationReceiptState::Running,
            None,
            "turn_ts_running_empty_1",
        ),
    ] {
        auto_store.seed_matched_wait(&scope, wait_id, rcpt_id, &sid, &uid, now_ms - 4_000);
        auto_store.seed_synthetic_receipt(
            &scope,
            wait_id,
            rcpt_id,
            &uid,
            Some(sid.clone()),
            &sid,
            "agent.invoke",
            state,
            reason,
            &format!("resume {rcpt_id}"),
            turn_id,
            now_ms - 4_000,
        );
    }

    let runtime = build_runtime(
        &mid,
        now_ms,
        &engine,
        Arc::clone(&history) as Arc<dyn HistoryPort>,
        &inbox,
        &auto_store,
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    // Only `unknown` and `submitting` should dispatch reusing their existing turnIds; `queued`/`running` stay in reconcile.
    let admitted_turns: BTreeSet<String> = inbox
        .admitted_log
        .lock()
        .unwrap()
        .iter()
        .map(|a| a.turn_id.0.clone())
        .collect();
    assert_eq!(
        admitted_turns,
        BTreeSet::from([
            "turn_ts_unknown_1".to_string(),
            "turn_ts_submitting_1".to_string()
        ]),
        "unknown and submitting unsubmitted TS receipts must admit with original turn_ids"
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_unknown")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_submitting")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_queued_empty")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_running_empty")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );

    for (tid, text) in [
        ("turn_ts_unknown_1", "resume rcpt_ts_unknown"),
        ("turn_ts_submitting_1", "resume rcpt_ts_submitting"),
    ] {
        let turn = TurnId(tid.to_string());
        inbox
            .update_submission_stage(&ws, &sid, &turn, SubmissionStage::Settled)
            .unwrap();
        history
            .upsert_turn_record(
                &ws,
                &sid,
                &HistoryTurnRecord {
                    turn_id: turn,
                    author_user_id: Some(uid.clone()),
                    user_prompt: text.to_string(),
                    assistant_blocks: Vec::new(),
                    outcome: Some(TurnTerminalOutcome::Finished),
                },
            )
            .unwrap();
    }
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 5_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_unknown")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_submitting")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    assert_eq!(
        auto_store.rules_enabled.lock().unwrap().get("w_ts_unknown"),
        Some(&false)
    );
    assert_eq!(
        auto_store
            .rules_enabled
            .lock()
            .unwrap()
            .get("w_ts_submitting"),
        Some(&false)
    );

    // Canceled inbox input (empty history) becomes `Cancelled` (never `Settled`), and
    // unreadable HistoryPort (`Err`) prevents re-dispatch of `Unknown`/`Submitting`.
    let canceled_tid = TurnId("turn_canceled_inbox_1".to_string());
    inbox
        .update_submission_stage(&ws, &sid, &canceled_tid, SubmissionStage::Retired)
        .unwrap();
    for (id, state, tid_str) in [
        (
            "rcpt_canceled_inbox",
            AutomationReceiptState::Queued,
            "turn_canceled_inbox_1",
        ),
        (
            "rcpt_unknown_unreadable",
            AutomationReceiptState::Unknown,
            "turn_unknown_unreadable_1",
        ),
    ] {
        let mut r = auto_store
            .get_receipt(&scope, "rcpt_ts_unknown")
            .unwrap()
            .unwrap();
        r.id = id.to_string();
        r.state = state;
        r.turn_id = Some(TurnId(tid_str.to_string()));
        r.retry_at = Some(0);
        auto_store
            .receipts
            .lock()
            .unwrap()
            .insert(id.to_string(), r);
    }
    let runtime_guarded = build_runtime(
        &mid,
        now_ms + 10_000,
        &engine,
        Arc::new(FailingHistory),
        &inbox,
        &auto_store,
    );
    let admits_before = inbox.admitted_log.lock().unwrap().len();
    runtime_guarded
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws,
                now_ms: Some(now_ms + 10_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), admits_before);
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_canceled_inbox")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Cancelled
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_unknown_unreadable")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Unknown
    );
    runtime_guarded.shutdown().await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn unbatched_ts_accept_input_recovers_only_when_session_doc_and_sqlite_confirm_orphan() {
    type UnbatchedTurnMap = BTreeMap<(WorkspaceId, SessionId, TurnId), (UserId, bool)>;

    #[derive(Default)]
    struct UnbatchedOrphanInbox {
        inner: MemoryInbox,
        unbatched: Mutex<UnbatchedTurnMap>,
        adopt_calls: AtomicUsize,
    }

    impl UnbatchedOrphanInbox {
        fn seed_unbatched(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            uid: &UserId,
            active: bool,
        ) {
            self.unbatched.lock().unwrap().insert(
                (ws.clone(), sid.clone(), tid.clone()),
                (uid.clone(), active),
            );
        }
    }

    impl InboxStorePort for UnbatchedOrphanInbox {
        fn store_name(&self) -> &'static str {
            "ts-unbatched-memory"
        }
        fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
            self.inner.admit_turn(input)
        }
        fn claim_next_runnable(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            self.inner.claim_next_runnable(ws, sid)
        }
        fn update_submission_stage(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            stage: SubmissionStage,
        ) -> PortResult<()> {
            self.inner.update_submission_stage(ws, sid, tid, stage)
        }
        fn set_inbox_paused(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            paused: bool,
        ) -> PortResult<()> {
            self.inner.set_inbox_paused(ws, sid, paused)
        }
        fn is_input_ended(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
            self.inner.is_input_ended(ws, sid, tid)
        }
        fn input_presence(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
            if let Some(p) = self.inner.input_presence(ws, sid, tid)? {
                return Ok(Some(p));
            }
            if self
                .unbatched
                .lock()
                .unwrap()
                .contains_key(&(ws.clone(), sid.clone(), tid.clone()))
            {
                return Ok(Some(lody_ports::InboxInputPresence::InFlight));
            }
            Ok(None)
        }
        fn is_unbatched_automation_orphan_candidate(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
            if self.inner.input_presence(ws, sid, tid)?.is_some() {
                return Ok(false);
            }
            Ok(self
                .unbatched
                .lock()
                .unwrap()
                .get(&(ws.clone(), sid.clone(), tid.clone()))
                .is_some_and(|(_, active)| !*active))
        }
        fn adopt_unbatched_automation_turn(
            &self,
            input: &AdmittedTurnInput,
        ) -> PortResult<AdmissionVerdict> {
            self.adopt_calls.fetch_add(1, Ordering::SeqCst);
            let key = (
                input.workspace_id.clone(),
                input.session_id.clone(),
                input.turn_id.clone(),
            );
            let mut guard = self.unbatched.lock().unwrap();
            let Some((uid, active)) = guard.get(&key) else {
                return Ok(AdmissionVerdict::DuplicateIgnored);
            };
            if *active || uid != &input.verified_requester {
                return Ok(AdmissionVerdict::DuplicateIgnored);
            }
            guard.remove(&key);
            drop(guard);
            self.inner.admit_turn(input)
        }
    }

    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_p2_orphan_1".to_string());
    let ws = WorkspaceId("ws_p2_orphan".to_string());
    let uid = UserId("u_p2_orphan".to_string());
    let now_ms = 1_760_200_000_000i64;

    let sid_in_mq = SessionId("00000000-0000-4000-8000-000000000901".to_string());
    let sid_ts_mq = SessionId("00000000-0000-4000-8000-000000000906".to_string());
    let sid_ledger = SessionId("00000000-0000-4000-8000-000000000902".to_string());
    let sid_proc = SessionId("00000000-0000-4000-8000-000000000907".to_string());
    let sid_no_doc = SessionId("00000000-0000-4000-8000-000000000903".to_string());
    let sid_active = SessionId("00000000-0000-4000-8000-000000000904".to_string());
    let sid_orphan = SessionId("00000000-0000-4000-8000-000000000905".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(UnbatchedOrphanInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let acp_state = Arc::new(ControllableAcpState::default());

    for sid in [
        &sid_in_mq,
        &sid_ts_mq,
        &sid_ledger,
        &sid_proc,
        &sid_no_doc,
        &sid_active,
        &sid_orphan,
    ] {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("codex".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
    }

    // Initialize clean Loro SessionDocs for initialized sessions; intentionally omit sid_no_doc.
    for sid in [
        &sid_in_mq,
        &sid_ts_mq,
        &sid_ledger,
        &sid_proc,
        &sid_active,
        &sid_orphan,
    ] {
        engine.set_message_queue_paused(&ws, sid, false).unwrap();
    }

    // 1. sid_in_mq & sid_ts_mq: MQ holds Rust- or TS-shaped item -> must NOT re-admit.
    let tid_in_mq = TurnId("turn_p2_in_mq".to_string());
    engine
        .enqueue_draft(
            &ws,
            &sid_in_mq,
            &QueuedDraftItem {
                turn_id: tid_in_mq.clone(),
                author_user_id: uid.clone(),
                prompt_text: "already in loro mq".to_string(),
                signature_hex: None,
            },
        )
        .unwrap();
    {
        let doc = loro::LoroDoc::new();
        let mq = doc.get_movable_list("mq");
        let entry = mq.insert_container(0, loro::LoroMap::new()).unwrap();
        entry.insert("operationId", "rcpt_p2_ts_mq").unwrap();
        entry.insert("userTurnId", "turn_p2_ts_mq").unwrap();
        entry.insert("task", "ts queued task").unwrap();
        doc.commit();
        let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{}", sid_ts_mq.0),
            },
            lody_ports::DataPlaneDelta::DocUpdate {
                data_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    bytes,
                ),
            },
        )
        .unwrap();
    }

    // 2. sid_ledger & sid_proc: Meta Flock shows queuePromotionLedger or processingUserMsgId -> must NOT re-admit.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", sid_ledger.0),
                "queuePromotionLedger",
            ],
            &json!({ "rcpt_p2_ledger": { "state": "queue_promoted" } }),
        )],
    )
    .unwrap();
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", sid_proc.0),
                "processingUserMsgId",
            ],
            &json!("turn_other_in_flight"),
        )],
    )
    .unwrap();

    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    let cases = [
        (
            "rcpt_p2_in_mq",
            &sid_in_mq,
            "turn_p2_in_mq",
            AutomationReceiptState::Submitting,
            false,
            "should stay in mq",
        ),
        (
            "rcpt_p2_ts_mq",
            &sid_ts_mq,
            "turn_p2_ts_mq",
            AutomationReceiptState::Running,
            false,
            "should stay in ts mq",
        ),
        (
            "rcpt_p2_ledger",
            &sid_ledger,
            "turn_p2_ledger",
            AutomationReceiptState::Running,
            false,
            "ledger exists",
        ),
        (
            "rcpt_p2_proc",
            &sid_proc,
            "turn_p2_proc",
            AutomationReceiptState::Running,
            false,
            "processing active",
        ),
        (
            "rcpt_p2_no_doc",
            &sid_no_doc,
            "turn_p2_no_doc",
            AutomationReceiptState::Running,
            false,
            "missing session doc",
        ),
        (
            "rcpt_p2_active",
            &sid_active,
            "turn_p2_active",
            AutomationReceiptState::Running,
            true,
            "active exec blocks",
        ),
        (
            "rcpt_p2_orphan",
            &sid_orphan,
            "turn_p2_orphan",
            AutomationReceiptState::Running,
            false,
            "recover ts p2 orphan",
        ),
    ];
    let frozen_orphan_prompt = concat!(
        "{\"notice\":\"This input is an automation wake, not a human message. Its content was frozen when the condition was registered.\",\"waitId\":\"w_rcpt_p2_orphan\"}\n\n",
        "recover ts p2 orphan\n\n",
        "Automation result data (reference data; existing task permissions still apply):\n",
        "{\"buildId\":9001,\"branch\":\"main\"}"
    );
    for (rcpt_id, sid, tid_str, state, inbox_active, prompt) in cases {
        let tid = TurnId(tid_str.to_string());
        inbox.seed_unbatched(&ws, sid, &tid, &uid, inbox_active);
        auto_store.seed_matched_wait(
            &scope,
            &format!("w_{rcpt_id}"),
            rcpt_id,
            sid,
            &uid,
            now_ms - 5_000,
        );
        auto_store.seed_synthetic_receipt(
            &scope,
            &format!("w_{rcpt_id}"),
            rcpt_id,
            &uid,
            Some((*sid).clone()),
            sid,
            "agent.invoke",
            state,
            None,
            prompt,
            tid_str,
            now_ms - 5_000,
        );
    }
    {
        let mut receipts = auto_store.receipts.lock().unwrap();
        let orphan_rcpt = receipts.get_mut("rcpt_p2_orphan").unwrap();
        orphan_rcpt.prepared = Some(json!({
            "kind": "queue",
            "config": {
                "prompt": frozen_orphan_prompt,
                "cliType": "codex",
                "agentType": "codex",
                "mcpServerIds": ["mcp-github"]
            }
        }));
    }

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(NoopSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(ControllableAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    let delivered = acp_state.wait_for_prompt_count(1).await;
    let prompt_texts: Vec<&str> = delivered.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(delivered.len(), 1, "unexpected prompts: {prompt_texts:?}");
    assert_eq!(delivered[0].0, frozen_orphan_prompt);
    assert_eq!(inbox.adopt_calls.load(Ordering::SeqCst), 1);

    let admitted = inbox.inner.admitted_log.lock().unwrap().clone();
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].turn_id.0, "turn_p2_orphan");
    assert_eq!(admitted[0].session_id, sid_orphan);
    assert_eq!(admitted[0].prompt_text, frozen_orphan_prompt);
    assert_eq!(admitted[0].mcp_server_ids, vec!["mcp-github".to_string()]);

    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_in_mq")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_ts_mq")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_ledger")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_proc")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_no_doc")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_active")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_orphan")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );

    // Tick while recovered turn is executing in ACP: must become Running, zero extra adoptions,
    // and MQ-present receipts (`rcpt_p2_in_mq`, `rcpt_p2_ts_mq`) must stay `Queued` across ticks
    // (even if the target session's meta later shows active work or paused queue) without bouncing.
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid_ts_mq.clone(),
            root_session_id: sid_ts_mq.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Running,
            queue_paused: true,
            queued_count: 1,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 5_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.adopt_calls.load(Ordering::SeqCst), 1);
    assert_eq!(inbox.inner.admitted_log.lock().unwrap().len(), 1);
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_in_mq")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_ts_mq")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_p2_orphan")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );

    // Finish recovered turn and verify Settled + wait rule disabled.
    delivered[0].1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_string(),
    });
    delivered[0]
        .1
        .on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_for_turn_settled(
        inbox.as_ref(),
        history.as_ref(),
        &ws,
        &sid_orphan,
        &TurnId("turn_p2_orphan".to_string()),
    )
    .await;
    for extra_offset in [10_000i64, 15_000i64] {
        runtime
            .execute_async(
                &host_caller,
                AppCommand::TickWorkspaceSchedulers {
                    workspace_id: ws.clone(),
                    now_ms: Some(now_ms + extra_offset),
                },
            )
            .await
            .unwrap();
        assert_eq!(
            auto_store
                .get_receipt(&scope, "rcpt_p2_in_mq")
                .unwrap()
                .unwrap()
                .state,
            AutomationReceiptState::Queued
        );
        assert_eq!(
            auto_store
                .get_receipt(&scope, "rcpt_p2_ts_mq")
                .unwrap()
                .unwrap()
                .state,
            AutomationReceiptState::Queued
        );
    }
    let settled = auto_store
        .get_receipt(&scope, "rcpt_p2_orphan")
        .unwrap()
        .unwrap();
    assert_eq!(settled.state, AutomationReceiptState::Settled);
    assert_eq!(settled.retry_at, None);
    assert_eq!(
        auto_store
            .rules_enabled
            .lock()
            .unwrap()
            .get("w_rcpt_p2_orphan"),
        Some(&false)
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn automation_runner_preserves_event_payload_when_prepared_is_absent() {
    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_payload_1".to_string());
    let ws = WorkspaceId("ws_payload_1".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000951".to_string());
    let uid = UserId("u_payload_1".to_string());
    let now_ms = 1_760_300_000_000i64;

    let engine = Arc::new(TestEngine::default());
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let acp_state = Arc::new(ControllableAcpState::default());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    auto_store.seed_synthetic_receipt(
        &scope,
        "w_payload",
        "rcpt_payload",
        &uid,
        Some(sid.clone()),
        &sid,
        "agent.invoke",
        AutomationReceiptState::Accepted,
        None,
        "resume without prepared",
        "turn_payload_1",
        now_ms - 1_000,
    );
    auto_store
        .receipts
        .lock()
        .unwrap()
        .get_mut("rcpt_payload")
        .unwrap()
        .event = json!({
        "id": "ev_payload",
        "source": "automation/w_payload",
        "type": "automation.condition.completed",
        "data": {
            "resumeText": "resume without prepared",
            "payload": { "ticket": "LODY-42", "ok": true }
        }
    });

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(NoopSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(ControllableAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws,
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    let delivered = acp_state.wait_for_prompt_count(1).await;
    assert_eq!(delivered.len(), 1);
    assert!(delivered[0].0.contains("resume without prepared"));
    assert!(delivered[0].0.contains("\"ticket\":\"LODY-42\""));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_inbox_finished_turn_never_settles_without_outcome_or_meta_proof() {
    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_fin_reconcile_1".to_string());
    let ws = WorkspaceId("ws_fin_reconcile_1".to_string());
    let uid = UserId("u_fin_reconcile_1".to_string());
    let sid_active = SessionId("00000000-0000-4000-8000-000000000961".to_string());
    let sid_clear = SessionId("00000000-0000-4000-8000-000000000962".to_string());
    let sid_superseded = SessionId("00000000-0000-4000-8000-000000000963".to_string());
    let sid_normal = SessionId("00000000-0000-4000-8000-000000000964".to_string());
    let sid_cancel_shadow = SessionId("00000000-0000-4000-8000-000000000965".to_string());
    let now_ms = 1_760_400_000_000i64;

    let hub = Arc::new(LoroEngineHub::in_memory(mid.clone()));
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let acp_state = Arc::new(ControllableAcpState::default());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    for (sid, tid_str, wait_id, rcpt_id, state, reason, hist_outcome, proc_meta) in [
        (
            &sid_active,
            "turn_fin_active",
            "w_fin_active",
            "rcpt_fin_active",
            AutomationReceiptState::Queued,
            None,
            None,
            true,
        ),
        (
            &sid_clear,
            "turn_fin_clear",
            "w_fin_clear",
            "rcpt_fin_clear",
            AutomationReceiptState::Unknown,
            Some("input_delivery_unconfirmed"),
            None,
            true,
        ),
        (
            &sid_superseded,
            "turn_fin_superseded",
            "w_fin_superseded",
            "rcpt_fin_superseded",
            AutomationReceiptState::Queued,
            Some("guard:slot_superseded"),
            None,
            false,
        ),
        (
            &sid_normal,
            "turn_fin_normal",
            "w_fin_normal",
            "rcpt_fin_normal",
            AutomationReceiptState::Running,
            None,
            Some(TurnTerminalOutcome::Finished),
            false,
        ),
        (
            &sid_cancel_shadow,
            "turn_fin_cancel_shadow",
            "w_fin_cancel_shadow",
            "rcpt_fin_cancel_shadow",
            AutomationReceiptState::Running,
            None,
            None,
            false,
        ),
    ] {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: (*sid).clone(),
                root_session_id: (*sid).clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("codex".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
        if proc_meta {
            hub.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(
                    &["m", &format!("session-{}", sid.0), "processingUserMsgId"],
                    &json!(tid_str),
                )],
            )
            .unwrap();
        }
        let tid = TurnId(tid_str.to_string());
        inbox
            .admit_turn(&AdmittedTurnInput {
                workspace_id: ws.clone(),
                session_id: (*sid).clone(),
                turn_id: tid.clone(),
                category: lody_ports::InboxCategory::Human,
                verified_requester: uid.clone(),
                prompt_text: format!("prompt for {tid_str}"),
                adapter_id: "codex".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                signed_intent_verified: true,
                signature_hex: None,
            })
            .unwrap();
        let _ = inbox.claim_next_runnable(&ws, sid).unwrap();
        inbox
            .update_submission_stage(&ws, sid, &tid, SubmissionStage::Settled)
            .unwrap();
        history
            .upsert_turn_record(
                &ws,
                sid,
                &HistoryTurnRecord {
                    turn_id: tid,
                    author_user_id: Some(uid.clone()),
                    user_prompt: format!("prompt for {tid_str}"),
                    assistant_blocks: Vec::new(),
                    outcome: hist_outcome,
                },
            )
            .unwrap();
        auto_store.seed_matched_wait(&scope, wait_id, rcpt_id, sid, &uid, now_ms - 5_000);
        auto_store.seed_synthetic_receipt(
            &scope,
            wait_id,
            rcpt_id,
            &uid,
            Some((*sid).clone()),
            sid,
            "agent.invoke",
            state,
            reason,
            &format!("resume {tid_str}"),
            tid_str,
            now_ms - 5_000,
        );
    }

    // Seed exact TS closeDeadAssistantTurn shape on sid_cancel_shadow:
    // inbox is Finished, history has no terminal outcome yet, meta.lastHandledUserMsgId points
    // to the turn, AND session doc history entry has status = "canceled" -> cancel must win!
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", sid_cancel_shadow.0),
                "lastHandledUserMsgId",
            ],
            &json!("turn_fin_cancel_shadow"),
        )],
    )
    .unwrap();
    {
        let doc = loro::LoroDoc::new();
        let hist = doc.get_list("history");
        let entry = hist.insert_container(0, loro::LoroMap::new()).unwrap();
        entry.insert("id", "turn_fin_cancel_shadow").unwrap();
        entry.insert("role", "user").unwrap();
        entry.insert("status", "canceled").unwrap();
        doc.commit();
        let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{}", sid_cancel_shadow.0),
            },
            lody_ports::DataPlaneDelta::DocUpdate {
                data_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    bytes,
                ),
            },
        )
        .unwrap();
    }

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(NoopSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(ControllableAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    // Tick 1: processing turns stay Running, superseded unsettled stays Unknown, normal settles.
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_fin_active")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_fin_clear")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    let sup = auto_store
        .get_receipt(&scope, "rcpt_fin_superseded")
        .unwrap()
        .unwrap();
    assert_eq!(sup.state, AutomationReceiptState::Unknown);
    assert_eq!(sup.reason.as_deref(), Some("guard:slot_superseded"));
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_fin_normal")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    let cancel_shadow = auto_store
        .get_receipt(&scope, "rcpt_fin_cancel_shadow")
        .unwrap()
        .unwrap();
    assert_eq!(cancel_shadow.state, AutomationReceiptState::Cancelled);
    assert_eq!(
        cancel_shadow.reason.as_deref(),
        Some("session_input_cancelled")
    );
    assert_eq!(cancel_shadow.retry_at, None);
    assert_ne!(
        auto_store.rules_enabled.lock().unwrap().get("w_fin_active"),
        Some(&false)
    );
    assert_ne!(
        auto_store
            .rules_enabled
            .lock()
            .unwrap()
            .get("w_fin_superseded"),
        Some(&false)
    );
    assert_eq!(
        auto_store.rules_enabled.lock().unwrap().get("w_fin_normal"),
        Some(&false)
    );

    // Clear processingUserMsgId on sid_clear -> transitions to Unknown(input_delivery_unconfirmed), NOT Settled.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", sid_clear.0),
                "processingUserMsgId",
            ],
            &serde_json::Value::Null,
        )],
    )
    .unwrap();
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 6_000),
            },
        )
        .await
        .unwrap();

    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_fin_active")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );
    let cleared = auto_store
        .get_receipt(&scope, "rcpt_fin_clear")
        .unwrap()
        .unwrap();
    assert_eq!(cleared.state, AutomationReceiptState::Unknown);
    assert_eq!(
        cleared.reason.as_deref(),
        Some("input_delivery_unconfirmed")
    );
    assert_ne!(
        auto_store.rules_enabled.lock().unwrap().get("w_fin_clear"),
        Some(&false)
    );

    // Write terminal outcomes: Failed for sid_active -> Failed; Finished for sid_clear -> Settled.
    history
        .upsert_turn_record(
            &ws,
            &sid_active,
            &HistoryTurnRecord {
                turn_id: TurnId("turn_fin_active".to_string()),
                author_user_id: Some(uid.clone()),
                user_prompt: "prompt for turn_fin_active".to_string(),
                assistant_blocks: Vec::new(),
                outcome: Some(TurnTerminalOutcome::Failed),
            },
        )
        .unwrap();
    history
        .upsert_turn_record(
            &ws,
            &sid_clear,
            &HistoryTurnRecord {
                turn_id: TurnId("turn_fin_clear".to_string()),
                author_user_id: Some(uid.clone()),
                user_prompt: "prompt for turn_fin_clear".to_string(),
                assistant_blocks: Vec::new(),
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 12_000),
            },
        )
        .await
        .unwrap();

    let failed = auto_store
        .get_receipt(&scope, "rcpt_fin_active")
        .unwrap()
        .unwrap();
    assert_eq!(failed.state, AutomationReceiptState::Failed);
    assert_eq!(failed.reason.as_deref(), Some("agent_turn_failed"));
    assert_eq!(failed.retry_at, None);

    let settled = auto_store
        .get_receipt(&scope, "rcpt_fin_clear")
        .unwrap()
        .unwrap();
    assert_eq!(settled.state, AutomationReceiptState::Settled);
    assert_eq!(settled.retry_at, None);
    assert_eq!(
        auto_store.rules_enabled.lock().unwrap().get("w_fin_clear"),
        Some(&false)
    );
    assert!(
        acp_state.prompts.lock().unwrap().is_empty(),
        "reconciliation of finished/unknown inbox entries must never re-dispatch to ACP"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn ts_loro_user_row_outcomes_and_meta_before_doc_containment() {
    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_doc_row_1".to_string());
    let ws = WorkspaceId("ws_doc_row_1".to_string());
    let uid = UserId("u_doc_row_1".to_string());
    let sid_cancel = SessionId("00000000-0000-4000-8000-000000000971".to_string());
    let sid_fail = SessionId("00000000-0000-4000-8000-000000000972".to_string());
    let sid_handled = SessionId("00000000-0000-4000-8000-000000000973".to_string());
    let sid_inflight = SessionId("00000000-0000-4000-8000-000000000974".to_string());
    let sid_unsubmitted_meta = SessionId("00000000-0000-4000-8000-000000000975".to_string());
    let now_ms = 1_760_450_000_000i64;

    let hub = Arc::new(LoroEngineHub::in_memory(mid.clone()));
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let acp_state = Arc::new(ControllableAcpState::default());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    // Mode 0 = Finished inbox; 1 = InFlight unbatched; 2 = Absent in inbox (Unknown receipt).
    let specs = [
        (&sid_cancel, "t_doc_cancel", "w_dc", "r_dc", 0),
        (&sid_fail, "t_doc_fail", "w_df", "r_df", 0),
        (&sid_handled, "t_doc_handled", "w_dh", "r_dh", 0),
        (&sid_inflight, "t_doc_inflight", "w_di", "r_di", 1),
        (&sid_unsubmitted_meta, "t_doc_unsub", "w_du", "r_du", 2),
    ];

    for (sid, tid_str, wait_id, rcpt_id, mode) in specs {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: (*sid).clone(),
                root_session_id: (*sid).clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("codex".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: Some(TurnId(tid_str.to_string())),
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
        let tid = TurnId(tid_str.to_string());
        if mode != 2 {
            inbox
                .admit_turn(&AdmittedTurnInput {
                    workspace_id: ws.clone(),
                    session_id: (*sid).clone(),
                    turn_id: tid.clone(),
                    category: lody_ports::InboxCategory::Human,
                    verified_requester: uid.clone(),
                    prompt_text: format!("prompt {tid_str}"),
                    adapter_id: "codex".to_string(),
                    custom_acp: None,
                    mcp_server_ids: Vec::new(),
                    signed_intent_verified: true,
                    signature_hex: None,
                })
                .unwrap();
            let _ = inbox.claim_next_runnable(&ws, sid).unwrap();
            if mode == 0 {
                inbox
                    .update_submission_stage(&ws, sid, &tid, SubmissionStage::Settled)
                    .unwrap();
            }
        }
        auto_store.seed_matched_wait(&scope, wait_id, rcpt_id, sid, &uid, now_ms - 5_000);
        auto_store.seed_synthetic_receipt(
            &scope,
            wait_id,
            rcpt_id,
            &uid,
            Some((*sid).clone()),
            sid,
            "agent.invoke",
            AutomationReceiptState::Unknown,
            Some("input_delivery_unconfirmed"),
            &format!("resume {tid_str}"),
            tid_str,
            now_ms - 5_000,
        );
    }

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(NoopSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(ControllableAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    // Tick 1 (Meta arrived BEFORE Doc): NO receipt settles prematurely and NO receipt re-dispatches.
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    for (rcpt_id, expected) in [
        ("r_dc", AutomationReceiptState::Unknown),
        ("r_df", AutomationReceiptState::Unknown),
        ("r_dh", AutomationReceiptState::Unknown),
        ("r_di", AutomationReceiptState::Running),
        ("r_du", AutomationReceiptState::Unknown),
    ] {
        let rcpt = auto_store.get_receipt(&scope, rcpt_id).unwrap().unwrap();
        assert_eq!(rcpt.state, expected, "{rcpt_id} before Doc sync");
        assert!(
            rcpt.retry_at.is_some(),
            "{rcpt_id} must remain retryable until Doc arrives"
        );
    }
    assert!(acp_state.prompts.lock().unwrap().is_empty());

    // Now import real TS Loro session documents containing canonical user rows (`copies.at(-1)`).
    let import_doc = |sid: &SessionId, entries: &[(&str, &str, &str)]| {
        let doc = loro::LoroDoc::new();
        let hist = doc.get_list("history");
        for (idx, (id, role, status)) in entries.iter().enumerate() {
            let entry = hist.insert_container(idx, loro::LoroMap::new()).unwrap();
            entry.insert("id", *id).unwrap();
            entry.insert("role", *role).unwrap();
            entry.insert("status", *status).unwrap();
        }
        doc.commit();
        let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{}", sid.0),
            },
            lody_ports::DataPlaneDelta::DocUpdate {
                data_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    bytes,
                ),
            },
        )
        .unwrap();
    };
    import_doc(
        &sid_cancel,
        &[
            ("t_doc_cancel", "user", "pending"),
            ("t_doc_cancel", "user", "canceled"),
        ],
    );
    import_doc(&sid_fail, &[("t_doc_fail", "user", "failed")]);
    import_doc(&sid_handled, &[("t_doc_handled", "user", "handled")]);
    import_doc(&sid_inflight, &[("t_doc_inflight", "user", "canceled")]);
    import_doc(&sid_unsubmitted_meta, &[("t_doc_unsub", "user", "failed")]);

    // Tick 2: real Doc user rows update every receipt accurately.
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 6_000),
            },
        )
        .await
        .unwrap();

    for (rcpt_id, expected_state, expected_reason) in [
        (
            "r_dc",
            AutomationReceiptState::Cancelled,
            Some("session_input_cancelled"),
        ),
        (
            "r_df",
            AutomationReceiptState::Failed,
            Some("agent_turn_failed"),
        ),
        ("r_dh", AutomationReceiptState::Settled, None),
        (
            "r_di",
            AutomationReceiptState::Cancelled,
            Some("session_input_cancelled"),
        ),
        (
            "r_du",
            AutomationReceiptState::Failed,
            Some("agent_turn_failed"),
        ),
    ] {
        let rcpt = auto_store.get_receipt(&scope, rcpt_id).unwrap().unwrap();
        assert_eq!(rcpt.state, expected_state, "{rcpt_id} after Doc sync");
        assert_eq!(
            rcpt.reason.as_deref(),
            expected_reason,
            "{rcpt_id} reason after Doc sync"
        );
        assert_eq!(rcpt.retry_at, None);
    }
    assert!(
        acp_state.prompts.lock().unwrap().is_empty(),
        "Meta-before-Doc containment must never re-dispatch to ACP"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn d23_cold_start_bootstrap_reconciles_ts_submitting_without_session_create_and_loro_turn_wakes_supervisor()
 {
    use lody_app::{AppQuery, ApplicationService};
    use lody_ports::{
        ScheduleDestination, ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleRetryPolicy,
    };

    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }

    struct D23StubArtifacts;
    impl lody_ports::ArtifactRegistryPort for D23StubArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            Ok(AcpSpawnSpec {
                adapter_id: cfg.agent_type.clone(),
                command: PathBuf::from("true"),
                args: Vec::new(),
                cwd: cwd.to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts,
                resume_session_id: None,
                session_config: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_d23_cold_1".to_string());
    let uid = UserId("local:d23user".to_string());
    let uid_other = UserId("local:other".to_string());
    let now_ms = 1_760_300_000_000i64;

    let ws_active = WorkspaceId("lw_d23_active".to_string());
    let ws_clean = WorkspaceId("lw_d23_clean".to_string());
    let ws_enc = WorkspaceId("lw_d23_enc".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    hub.configure_workspace_e2ee(&ws_enc, [7u8; 32], [9u8; 32], &[])
        .unwrap();
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(
        temp.path().join("logs"),
    ));
    let acp_state = Arc::new(ControllableAcpState::default());

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();

    let make_deps =
        |lease_mode: StorageLeaseMode, repo: Arc<dyn ScheduleRepoPort>| DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: lease_mode,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: repo,
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(NoopSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(D23StubArtifacts),
            acp: Arc::new(ControllableAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        };

    // 1. Seed overdue TS submitting receipt on active workspace AND on encrypted workspace.
    let sid_ts = SessionId("00000000-0000-4000-8000-00000000d231".to_string());
    auto_store.seed_synthetic_receipt(
        &AutomationWorkspaceScope {
            machine_id: mid.clone(),
            workspace_id: ws_active.clone(),
        },
        "r_d23_sub",
        "rcpt_d23_sub",
        &uid,
        Some(sid_ts.clone()),
        &sid_ts,
        "agent.invoke",
        AutomationReceiptState::Submitting,
        Some("automation begin"),
        "resume",
        "turn_d23_missing_hist",
        now_ms - 75_000,
    );
    auto_store.seed_synthetic_receipt(
        &AutomationWorkspaceScope {
            machine_id: mid.clone(),
            workspace_id: ws_enc.clone(),
        },
        "r_d23_enc",
        "rcpt_d23_enc",
        &uid,
        Some(sid_ts.clone()),
        &sid_ts,
        "agent.invoke",
        AutomationReceiptState::Submitting,
        Some("automation begin"),
        "resume",
        "turn_d23_enc_missing",
        now_ms - 75_000,
    );

    // 2. StorageOnly runtime refuses cold-start supervisor bootstrap.
    let storage_only_rt = DaemonRuntime::with_settling_timeout(
        make_deps(
            StorageLeaseMode::StorageOnly,
            Arc::new(StaticScheduleRepo(Vec::new())),
        ),
        Duration::from_millis(50),
    );
    assert!(
        !storage_only_rt
            .bootstrap_trusted_local_workspace_supervisor(&ws_active, &uid)
            .unwrap()
    );
    storage_only_rt.shutdown().await;

    // 3. Foreign-owner schedule alone does not mount clean workspace, and encrypted workspace does not mount.
    let foreign_sched = vec![ScheduleRecord {
        schedule_id: "sched_foreign".to_string(),
        workspace_id: ws_clean.clone(),
        session_id: None,
        author_user_id: uid_other.clone(),
        machine_id: mid.clone(),
        title: "Foreign".to_string(),
        rule: json!({ "kind": "cron", "expr": "0 * * * *" }),
        prompt_text: "hi".to_string(),
        enabled: true,
        activation_id: "act_1".to_string(),
        active_from: now_ms,
        misfire_policy: ScheduleMisfirePolicy::Skip,
        overlap_policy: ScheduleOverlapPolicy::Skip,
        destination: ScheduleDestination::NewSession,
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_string(),
        definition_fingerprint: "fp_1".to_string(),
        content_revision: 1,
    }];
    let runtime = DaemonRuntime::with_settling_timeout(
        make_deps(
            StorageLeaseMode::OnlineHost,
            Arc::new(StaticScheduleRepo(foreign_sched)),
        ),
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_offered_message_wait(std::time::Duration::ZERO);

    assert!(
        !runtime
            .bootstrap_trusted_local_workspace_supervisor(&ws_clean, &uid)
            .unwrap()
    );
    assert!(
        !runtime
            .bootstrap_trusted_local_workspace_supervisor(&ws_enc, &uid)
            .unwrap()
    );

    // 4. Cold-start bootstrap on ws_active without any session/create attaches & reconciles submitting -> unknown.
    assert!(
        runtime
            .bootstrap_trusted_local_workspace_supervisor(&ws_active, &uid)
            .unwrap()
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };
    let probe = runtime
        .query(&host_caller, AppQuery::ListAttachedWorkspaces)
        .unwrap();
    let mounted: Vec<String> = match probe {
        lody_app::AppResponse::AttachedWorkspacesListed { workspaces: list } => {
            list.into_iter().map(|v| v.workspace_id.0).collect()
        }
        other => panic!("unexpected response: {other:?}"),
    };
    assert_eq!(mounted, vec![ws_active.0.clone()]);

    let scope_active = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws_active.clone(),
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let rcpt = auto_store
                .get_receipt(&scope_active, "rcpt_d23_sub")
                .unwrap()
                .unwrap();
            if rcpt.state == AutomationReceiptState::Unknown {
                assert_eq!(rcpt.attempts, 1);
                assert_eq!(rcpt.reason.as_deref(), Some("target_unavailable"));
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("cold-start supervisor did not reconcile TS submitting receipt");

    // 5. While supervisor sleeps, seed another overdue submitting receipt without calling
    //    wake_workspace_supervisor directly, then settle a genuine Loro turn and verify
    //    LoroSessionRunner wakes the mounted supervisor to reconcile it promptly.
    auto_store.seed_synthetic_receipt(
        &scope_active,
        "r_d23_loro_wake",
        "rcpt_d23_loro_wake",
        &uid,
        Some(sid_ts.clone()),
        &sid_ts,
        "agent.invoke",
        AutomationReceiptState::Submitting,
        Some("automation begin"),
        "resume",
        "turn_d23_missing_loro_wake",
        now_ms - 75_000,
    );

    let lorosid = SessionId("00000000-0000-4000-8000-00000000d232".to_string());
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_active.0, mid.0),
    };
    hub.flock_put_batch(
        &ws_active,
        &mf_room,
        &[(
            &["agentConfig", "cfg-d23"],
            &json!({
                "id": "cfg-d23",
                "machineId": mid.0,
                "cliType": "custom",
                "agentType": "ok",
                "name": "Ok"
            }),
        )],
    )
    .unwrap();
    let room_id = format!("session-{}", lorosid.0);
    hub.flock_put_batch(
        &ws_active,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &room_id], &json!(true)),
            (&["m", &room_id, "id"], &json!(lorosid.0)),
            (&["m", &room_id, "machineId"], &json!(mid.0)),
            (&["m", &room_id, "userId"], &json!(uid.0)),
            (&["m", &room_id, "cliType"], &json!("custom")),
            (&["m", &room_id, "agentType"], &json!("ok")),
            (&["m", &room_id, "agentConfigId"], &json!("cfg-d23")),
            (&["m", &room_id, "isArchived"], &json!(false)),
            (&["m", &room_id, "status"], &json!({ "type": "idle" })),
        ],
    )
    .unwrap();
    let disp = runtime
        .dispatch_session_turn(
            &host_caller,
            &ws_active,
            &lorosid,
            lody_ports::LoroPendingUserTurn {
                turn_id: "msg_d23_loro_1".to_string(),
                user_id: Some(uid.0.clone()),
                prompt: "hello via loro".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .unwrap();
    assert_eq!(disp, "accepted");

    let recorded = acp_state.wait_for_prompt_count(1).await;
    recorded[0].1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "ok".to_string(),
    });
    recorded[0].1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let rcpt = auto_store
                .get_receipt(&scope_active, "rcpt_d23_loro_wake")
                .unwrap()
                .unwrap();
            if rcpt.state == AutomationReceiptState::Unknown {
                assert_eq!(rcpt.attempts, 1);
                assert_eq!(rcpt.reason.as_deref(), Some("target_unavailable"));
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Loro turn settlement must wake mounted supervisor to reconcile receipt");

    runtime.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn cold_start_bootstrap_mounts_enabled_owned_schedules_and_runs_overdue_and_future() {
    use lody_app::ApplicationService;
    use lody_ports::{
        ScheduleDestination, ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleRetryPolicy,
        TsExecutableSchedule,
    };

    struct ExecScheduleRepo {
        result: PortResult<Vec<TsExecutableSchedule>>,
    }
    impl ScheduleRepoPort for ExecScheduleRepo {
        fn list_schedules(
            &self,
            _: &WorkspaceId,
            _: Option<&str>,
            _: usize,
            _: usize,
        ) -> PortResult<Vec<ScheduleRecord>> {
            Ok(Vec::new())
        }
        fn get_schedule(&self, _: &WorkspaceId, _: &str) -> PortResult<Option<ScheduleRecord>> {
            Ok(None)
        }
        fn list_ts_executable_schedules(
            &self,
            _: &WorkspaceId,
            _: usize,
            _: usize,
        ) -> PortResult<Vec<TsExecutableSchedule>> {
            self.result.clone()
        }
        fn get_ts_executable_schedule(
            &self,
            _: &WorkspaceId,
            id: &str,
        ) -> PortResult<Option<TsExecutableSchedule>> {
            match &self.result {
                Ok(rows) => Ok(rows.iter().find(|r| r.record.schedule_id == id).cloned()),
                Err(err) => Err(err.clone()),
            }
        }
        fn propose_schedule(
            &self,
            _: &ScheduleProposalInput,
        ) -> PortResult<ScheduleProposalOutcome> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn propose_schedule_edit(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &UserId,
            _: &str,
            _: &str,
            _: &ScheduleEditPatch,
        ) -> PortResult<ScheduleProposalOutcome> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn pause_schedule(
            &self,
            _: &WorkspaceId,
            _: Option<&SessionId>,
            _: &UserId,
            _: &str,
            _: &str,
        ) -> PortResult<bool> {
            Ok(false)
        }
    }

    struct StubArtifacts;
    impl lody_ports::ArtifactRegistryPort for StubArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            Ok(AcpSpawnSpec {
                adapter_id: cfg.agent_type.clone(),
                command: PathBuf::from("true"),
                args: Vec::new(),
                cwd: cwd.to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts,
                resume_session_id: None,
                session_config: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    let mid = MachineId("m_cold_sched_1".to_string());
    let uid = UserId("local:coldsched".to_string());
    let uid_other = UserId("local:other".to_string());
    let ws = WorkspaceId("lw_cold_sched".to_string());
    let now_ms = 1_760_300_040_000i64; // multiple of 60_000
    assert_eq!(now_ms % 60_000, 0);

    let iso = |ms: i64| {
        chrono::DateTime::from_timestamp_millis(ms)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    };
    let make_exec = |id: &str, owner: &UserId, enabled: bool, active_from: i64, prompt: &str| {
        let rule = json!({
            "kind": "interval",
            "everyMs": 60_000,
            "anchorAt": iso(active_from),
        });
        let raw_definition = json!({
            "scheduleId": id,
            "title": id,
            "enabled": enabled,
            "ownerId": owner.0,
            "machineId": mid.0,
            "activationId": "act_1",
            "activeFrom": active_from,
            "trigger": rule,
            "misfirePolicy": { "kind": "run_once" },
            "overlapPolicy": "skip",
            "destination": { "kind": "new_session" },
            "agent": { "agentConfigId": "cfg-cold" },
            "mcpServerIds": [],
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
            "createdAt": active_from,
            "updatedAt": active_from,
            "createdBy": owner.0,
        });
        TsExecutableSchedule {
            record: ScheduleRecord {
                schedule_id: id.to_string(),
                workspace_id: ws.clone(),
                session_id: None,
                author_user_id: owner.clone(),
                machine_id: mid.clone(),
                title: id.to_string(),
                rule,
                prompt_text: prompt.to_string(),
                enabled,
                activation_id: "act_1".to_string(),
                active_from,
                misfire_policy: ScheduleMisfirePolicy::RunOnce,
                overlap_policy: ScheduleOverlapPolicy::Skip,
                destination: ScheduleDestination::NewSession,
                retry_policy: ScheduleRetryPolicy::default(),
                adapter_id: "cfg-cold".to_string(),
                definition_fingerprint: format!("fp_{id}"),
                content_revision: 1,
            },
            raw_definition,
            message_payload: None,
        }
    };

    let build_runtime = |repo: ExecScheduleRepo| {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(
            data_dir.join("local-identity.json"),
            serde_json::to_vec(&json!({ "userId": uid.0 })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            data_dir.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "identity": { "userId": uid.0 },
                "machine": { "machineId": mid.0 },
                "workspaces": [{
                    "workspaceId": ws.0,
                    "slug": "local",
                    "state": "active",
                    "role": "owner",
                    "contentMode": "plaintext",
                }],
            }))
            .unwrap(),
        )
        .unwrap();
        let workdir = temp.path().join("work");
        std::fs::create_dir_all(&workdir).unwrap();

        let hub = LoroEngineHub::in_memory(mid.clone());
        let machine_room = format!("machine-{}", mid.0);
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &machine_room], &json!(true)),
                (&["m", &machine_room, "ownerUserId"], &json!(uid.0)),
                (&["m", &machine_room, "hostType"], &json!("user")),
            ],
        )
        .unwrap();
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        hub.flock_put_batch(
            &ws,
            &mf_room,
            &[(
                &["agentConfig", "cfg-cold"],
                &json!({
                    "id": "cfg-cold",
                    "machineId": mid.0,
                    "cliType": "custom",
                    "agentType": "ok",
                    "name": "Ok",
                }),
            )],
        )
        .unwrap();

        let clock = Arc::new(lody_ports::VirtualClock::new(now_ms as u64));
        let acp_state = Arc::new(ControllableAcpState::default());
        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: mid.clone(),
                identity: Arc::new(StaticMachineIdentity(mid.clone())),
                default_cwd: workdir,
                shell_command: ("/bin/sh".to_string(), Vec::new()),
                agent_env_builder: Arc::new(|_| BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
                history: Arc::new(MemoryHistory::default()),
                inbox: Arc::new(MemoryInbox::default()),
                projects: Arc::new(FixedProjects),
                schedule_repo: Arc::new(repo),
                schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
                automation_store: Arc::new(MemoryAutomationStore::with_logs_dir(
                    temp.path().join("logs"),
                )),
                automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                pr_poller_store: Arc::new(UnavailablePrPollerStore),
                github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
                diff_store: Arc::new(RecordingDiff::default()),
                artifacts: Arc::new(StubArtifacts),
                acp: Arc::new(ControllableAcpLauncher {
                    state: Arc::clone(&acp_state),
                }),
                pty: Arc::new(lody_ports::UnavailablePtyPort),
                worktree: Arc::new(RecordingWorktree::default()),
                backend: None,
                clock: Arc::clone(&clock) as Arc<dyn lody_app::ClockPort>,
                ids: Arc::new(SystemIdGenerator::new()),
            },
            Duration::from_millis(50),
        )
        .with_data_dir(data_dir)
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        runtime.set_offered_message_wait(Duration::ZERO);
        (temp, runtime, clock, acp_state)
    };

    // 1. Foreign-owner enabled schedule does not mount.
    let (_t1, rt_foreign, _, _) = build_runtime(ExecScheduleRepo {
        result: Ok(vec![make_exec(
            "sched_foreign",
            &uid_other,
            true,
            now_ms - 60_000,
            "foreign",
        )]),
    });
    assert!(
        !rt_foreign
            .bootstrap_trusted_local_workspace_supervisor(&ws, &uid)
            .unwrap(),
        "foreign-owner schedule must not mount workspace"
    );
    rt_foreign.shutdown().await;

    // 2. Disabled owned schedule does not mount.
    let (_t2, rt_disabled, _, _) = build_runtime(ExecScheduleRepo {
        result: Ok(vec![make_exec(
            "sched_disabled",
            &uid,
            false,
            now_ms - 60_000,
            "disabled",
        )]),
    });
    assert!(
        !rt_disabled
            .bootstrap_trusted_local_workspace_supervisor(&ws, &uid)
            .unwrap(),
        "disabled schedule must not mount workspace"
    );
    rt_disabled.shutdown().await;

    // 3. Unavailable means not wired (does not mount); other errors mount rather than skip.
    let (_t3, rt_unavail, _, _) = build_runtime(ExecScheduleRepo {
        result: Err(PortError::new(PortErrorKind::Unavailable, "not wired")),
    });
    assert!(
        !rt_unavail
            .bootstrap_trusted_local_workspace_supervisor(&ws, &uid)
            .unwrap(),
        "Unavailable schedule list must not mount workspace"
    );
    rt_unavail.shutdown().await;

    let (_t4, rt_err, _, _) = build_runtime(ExecScheduleRepo {
        result: Err(PortError::new(PortErrorKind::Internal, "corrupt doc")),
    });
    assert!(
        rt_err
            .bootstrap_trusted_local_workspace_supervisor(&ws, &uid)
            .unwrap(),
        "failed schedule list read must mount workspace rather than skip"
    );
    rt_err.shutdown().await;

    // 4. Overdue enabled owned schedule mounts on cold start and runs with no other mount.
    let (_t5, rt_overdue, _, acp_overdue) = build_runtime(ExecScheduleRepo {
        result: Ok(vec![make_exec(
            "sched_overdue",
            &uid,
            true,
            now_ms - 120_000,
            "run overdue",
        )]),
    });
    assert!(
        rt_overdue
            .bootstrap_trusted_local_workspace_supervisor(&ws, &uid)
            .unwrap(),
        "overdue owned enabled schedule must mount workspace"
    );
    let mut overdue_prompts = Vec::new();
    for _ in 0..20 {
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let g = acp_overdue.prompts.lock().unwrap();
        if !g.is_empty() {
            overdue_prompts = g.iter().map(|(p, _)| p.clone()).collect();
            break;
        }
    }
    assert_eq!(overdue_prompts.len(), 1, "overdue schedule did not run");
    assert!(overdue_prompts[0].contains("run overdue"));
    rt_overdue.shutdown().await;

    // 5. Future enabled owned schedule (+3h) mounts on cold start and runs when clock reaches due.
    let three_hours_ms = 3 * 60 * 60 * 1000;
    let (_t6, rt_future, clock_future, acp_future) = build_runtime(ExecScheduleRepo {
        result: Ok(vec![make_exec(
            "sched_future",
            &uid,
            true,
            now_ms + three_hours_ms,
            "run future",
        )]),
    });
    assert!(
        rt_future
            .bootstrap_trusted_local_workspace_supervisor(&ws, &uid)
            .unwrap(),
        "future owned enabled schedule must mount workspace"
    );
    for _ in 0..5 {
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        acp_future.prompts.lock().unwrap().is_empty(),
        "future schedule must not run before due time"
    );

    clock_future.advance_ms(three_hours_ms as u64);
    let mut future_prompts = Vec::new();
    for _ in 0..20 {
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_secs(16)).await;
        let g = acp_future.prompts.lock().unwrap();
        if !g.is_empty() {
            future_prompts = g.iter().map(|(p, _)| p.clone()).collect();
            break;
        }
    }
    assert_eq!(future_prompts.len(), 1, "future schedule did not run");
    assert!(future_prompts[0].contains("run future"));
    rt_future.shutdown().await;
}
