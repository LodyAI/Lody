#![forbid(unsafe_code)]

//! End-to-end persistence, restart recovery, duplicate-trigger protection, authorization,
//! and real bidirectional Stable TS <-> Next Rust Bot storage interoperability tests.

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, ClockPort, DataPlaneRoom,
    DataPlaneSyncPort, EpochMs, IdGeneratorPort, MachineId, McpCatalogBotsQuery, McpCatalogOutcome,
    McpCatalogQuery, MonotonicMs, PortError, PortErrorKind, PortResult, ProfileId, SessionId,
    StorageLeaseMode, UserId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
};
use lody_engine::LoroEngineHub;
use lody_entry::mcp_http::{McpDispatcher, McpRequestContext};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmittedTurnInput,
    ArtifactRegistryPort, BotKind, BotTriggerStorePort, BotTriggerStoreScope, BotVisibility,
    DiffCaptureScope, DiffStorePort, EnginePort, HistoryPort, HistoryTurnRecord, InboxStorePort,
    InstalledArtifact, LocalProjectId, LocalProjectRecord, LoroSessionDocMutation,
    ManagedArtifactSource, ProjectStorePort, SessionMetaSnapshot, StaticMachineIdentity,
    SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, WorkspaceBot,
    WorktreeLease, WorktreePort, create_session_bot_marker, derive_primary_bot_id,
    normalize_workspace_bot, verify_workspace_bot_ownership,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime, SystemIdGenerator};
use lody_sqlite::{SqliteBotTriggerStore, SqliteDataLayout};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

struct ManualClock(AtomicI64);
impl ManualClock {
    fn new(ms: i64) -> Self {
        Self(AtomicI64::new(ms))
    }
    fn set(&self, ms: i64) {
        self.0.store(ms, Ordering::SeqCst);
    }
}
impl ClockPort for ManualClock {
    fn now_epoch_ms(&self) -> EpochMs {
        EpochMs(u64::try_from(self.0.load(Ordering::SeqCst).max(0)).unwrap_or(0))
    }
    fn now_monotonic_ms(&self) -> MonotonicMs {
        MonotonicMs(u64::try_from(self.0.load(Ordering::SeqCst).max(0)).unwrap_or(0))
    }
    fn now_iso_utc(&self) -> String {
        "2026-01-02T00:00:00.000Z".to_string()
    }
}

struct PlainEngine;
impl EnginePort for PlainEngine {
    fn is_connected(&self) -> bool {
        true
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
    }
    fn read_session_meta(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        Ok(None)
    }
    fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
        Ok(())
    }
    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

struct NoopHistory;
impl HistoryPort for NoopHistory {
    fn backend_name(&self) -> &'static str {
        "noop"
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        Ok(())
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(Vec::new())
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(true)
    }
}

struct NoopInbox;
impl InboxStorePort for NoopInbox {
    fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        Ok(None)
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

struct NoopProjects;
impl ProjectStorePort for NoopProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p1".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

struct NoopDiff;
impl DiffStorePort for NoopDiff {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        _: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        Ok(TurnDiffSummary {
            session_id: sid.clone(),
            turn_id: tid.clone(),
            files: Vec::new(),
        })
    }
    fn read_turn_diff(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        Ok(None)
    }
}

struct NoopArtifacts;
impl ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct NoopAcp;
impl AcpLauncherPort for NoopAcp {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        root: &Path,
        sid: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            project_id: pid.clone(),
            session_id: sid.clone(),
            worktree_path: root.to_path_buf(),
            branch_name: format!("branch-{}", sid.0),
            base_branch: base_branch.map(ToOwned::to_owned),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct RealBotStack {
    hub: Arc<LoroEngineHub>,
    trigger_store: Arc<SqliteBotTriggerStore>,
    runtime: Arc<DaemonRuntime>,
    dispatcher: McpDispatcher,
}

async fn open_real_stack(
    data_dir: &Path,
    machine_id: &MachineId,
    clock: Arc<ManualClock>,
) -> RealBotStack {
    let hub = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match LoroEngineHub::open_dir(data_dir, machine_id.clone()) {
                Err(err) if err.message().contains("in use by another") => {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                opened => return opened.expect("open LoroEngineHub"),
            }
        }
    })
    .await
    .expect("LoroEngineHub lock released");

    let layout = SqliteDataLayout::with_machine_id(data_dir, machine_id.0.clone());
    let trigger_store = Arc::new(SqliteBotTriggerStore::new(layout));
    let deps = DaemonDependencies {
        identity: Arc::new(StaticMachineIdentity(machine_id.clone())),
        machine_id: machine_id.clone(),
        default_cwd: data_dir.to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        engine: Arc::new(PlainEngine),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: clock as Arc<dyn ClockPort>,
        ids: Arc::new(SystemIdGenerator::new()) as Arc<dyn IdGeneratorPort>,
        storage_lease: None,
    };
    let runtime = Arc::new(
        DaemonRuntime::new(deps)
            .with_data_dir(data_dir.to_path_buf())
            .with_bot_trigger_store(Arc::clone(&trigger_store) as Arc<dyn BotTriggerStorePort>)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
    );
    let dispatcher = McpDispatcher::new(
        Arc::clone(&runtime) as Arc<dyn ApplicationService>,
        "0.121.0-test",
    );
    RealBotStack {
        hub,
        trigger_store,
        runtime,
        dispatcher,
    }
}

fn seed_primary_bot_and_sorbet(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    owner: &str,
    primary_sid: &str,
    is_roost: bool,
) -> String {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    let sorbet_cfg = json!({
        "id": "agent-sorbet",
        "machineId": mid,
        "name": "Lody Agent",
        "cliType": "builtin",
        "agentType": "sorbet",
        "env": {}
    });
    hub.flock_put_batch(
        ws,
        &mf_room,
        &[(&["agentConfig", "agent-sorbet"], &sorbet_cfg)],
    )
    .expect("seed sorbet");

    let primary_id = derive_primary_bot_id(&ws.0, owner);
    let primary = WorkspaceBot {
        v: 1,
        id: primary_id.clone(),
        kind: BotKind::Primary,
        owner_user_id: owner.to_string(),
        visibility: BotVisibility::Workspace,
        name: "Alice Bot".to_string(),
        description: None,
        avatar_rev: None,
        active_session_id: primary_sid.to_string(),
        machine_id: mid.to_string(),
        agent_config_id: Some("agent-sorbet".to_string()),
        run_config: None,
        memory: None,
        mcp_server_ids: None,
        skill_names: None,
        is_archived: None,
        created_at: 1_767_312_000_000,
        updated_at: 1_767_312_000_000,
        revision: 1,
    };
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    let primary_val = serde_json::to_value(&primary).expect("bot json");
    hub.flock_put_batch(
        ws,
        &wf_room,
        &[(&["bot", primary_id.as_str()], &primary_val)],
    )
    .expect("seed primary bot");

    let mut meta = BTreeMap::new();
    meta.insert("id".to_string(), json!(primary_sid));
    meta.insert("machineId".to_string(), json!(mid));
    meta.insert("userId".to_string(), json!(owner));
    meta.insert("cliType".to_string(), json!("builtin"));
    meta.insert("agentType".to_string(), json!("sorbet"));
    if is_roost {
        meta.insert("historyBackend".to_string(), json!("roost"));
    }
    meta.insert(
        "bot".to_string(),
        create_session_bot_marker(Some(&primary_id), None, None, None, None),
    );
    hub.create_loro_session_meta_if_absent(ws, primary_sid, &meta)
        .expect("seed primary meta");
    primary_id
}

fn parse_mcp_json(res: &Value) -> Value {
    let text = res["content"][0]["text"].as_str().expect("mcp text");
    serde_json::from_str(text).expect("mcp json")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rust_bot_restart_dedup_and_authorization_over_real_disk_storage() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let mid = MachineId("m-interop-1".to_string());
    let ws = WorkspaceId("ws-interop-1".to_string());
    let primary_sid = SessionId("s-primary-1".to_string());
    let t0: i64 = 1_767_312_000_000; // 2026-01-02T00:00:00.000Z
    let clock = Arc::new(ManualClock::new(t0));

    let owner_agent = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: primary_sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(UserId("alice".to_string())),
    };
    let owner_local = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("alice".to_string())),
    };
    let stranger = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("p-bob".to_string()),
        user_id: UserId("bob".to_string()),
    };
    let mcp_ctx = McpRequestContext {
        session_id: primary_sid.clone(),
        workspace_id: ws.clone(),
        machine_id: mid.0.clone(),
        workdir: tmp.path().to_string_lossy().into_owned(),
        source_turn_id: None,
    };

    let spec_id: String;
    let trigger_id: String;
    let scope = BotTriggerStoreScope {
        workspace_id: ws.clone(),
        machine_id: mid.clone(),
    };

    {
        let stack = open_real_stack(&data_dir, &mid, Arc::clone(&clock)).await;
        seed_primary_bot_and_sorbet(&stack.hub, &ws, &mid.0, "alice", &primary_sid.0, true);

        // 1. Create Specialist Bot through real McpDispatcher
        let create_raw = stack
            .dispatcher
            .call_tool(
                &mcp_ctx,
                &owner_agent,
                "lody_bot_manage",
                &json!({
                    "action": "create",
                    "name": "Ops Watcher",
                    "description": "Watches deploy schedules",
                    "visibility": "workspace"
                }),
            )
            .await;
        assert_eq!(create_raw["isError"], json!(false));
        let create_payload = parse_mcp_json(&create_raw);
        spec_id = create_payload["bot"]["botId"]
            .as_str()
            .expect("spec botId")
            .to_string();

        // 2. Propose trigger via lody_bot_trigger -> 0 SQLite rows until confirmed
        stack
            .hub
            .mutate_loro_session_doc(
                &ws,
                &primary_sid.0,
                true,
                &LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: "a-propose".to_string(),
                    user_turn_id: "u-propose".to_string(),
                    timestamp: "2026-01-02T00:00:00.000Z".to_string(),
                    started_at: t0 as u64,
                    model_info: None,
                },
            )
            .expect("open assistant");
        let propose_raw = stack
            .dispatcher
            .call_tool(
                &mcp_ctx,
                &owner_agent,
                "lody_bot_trigger",
                &json!({
                    "action": "propose",
                    "title": "Every Minute Digest",
                    "instruction": "Report status",
                    "config": {
                        "pluginId": "schedule",
                        "trigger": {
                            "kind": "interval",
                            "everyMs": 60000,
                            "anchorAt": "2026-01-02T00:00:00.000Z"
                        }
                    }
                }),
            )
            .await;
        assert_eq!(propose_raw["isError"], json!(false));
        let propose_payload = parse_mcp_json(&propose_raw);
        trigger_id = propose_payload["proposedTriggerId"]
            .as_str()
            .expect("proposedTriggerId")
            .to_string();
        assert!(
            stack
                .trigger_store
                .list_triggers(&scope)
                .expect("list")
                .is_empty(),
            "propose must not write SQLite rows before confirmation"
        );

        // 3. Unauthorized non-owner denied on machine/bot-triggers
        let denied = stack
            .runtime
            .control_machine_bot_triggers(
                &stranger,
                &ws,
                json!({ "sessionId": primary_sid.0, "action": { "kind": "status" } }),
            )
            .expect("response");
        assert_eq!(denied["ok"], json!(false));

        // 4. Owner confirms trigger via machine/bot-triggers upsert
        let upserted = stack
            .runtime
            .control_machine_bot_triggers(
                &owner_local,
                &ws,
                json!({
                    "sessionId": primary_sid.0,
                    "action": {
                        "kind": "upsert",
                        "payload": {
                            "triggerId": trigger_id,
                            "title": "Every Minute Digest",
                            "enabled": true,
                            "config": {
                                "pluginId": "schedule",
                                "trigger": {
                                    "kind": "interval",
                                    "everyMs": 60000,
                                    "anchorAt": "2026-01-02T00:00:00.000Z"
                                }
                            },
                            "instruction": "Report status",
                            "policy": { "mode": "summarize_and_notify", "maxChildrenPerRun": 2 }
                        }
                    }
                }),
            )
            .expect("upsert");
        assert_eq!(upserted["ok"], json!(true));

        // 5. Tick twice at slot 1 -> strictly 1 context session created
        let slot_1 = t0 + 60_000;
        clock.set(slot_1);
        stack
            .runtime
            .execute(
                &owner_local,
                AppCommand::TickWorkspaceSchedulers {
                    workspace_id: ws.clone(),
                    now_ms: Some(slot_1),
                },
            )
            .expect("tick 1");
        stack
            .runtime
            .execute(
                &owner_local,
                AppCommand::TickWorkspaceSchedulers {
                    workspace_id: ws.clone(),
                    now_ms: Some(slot_1 + 50),
                },
            )
            .expect("tick 1 duplicate");

        let sessions = stack
            .hub
            .list_workspace_session_meta_fields(&ws)
            .expect("list metas");
        let trigger_ctx_sessions: Vec<_> = sessions
            .iter()
            .filter(|(_, m)| {
                m.get("bot")
                    .and_then(|b| b.get("contextKind"))
                    .and_then(Value::as_str)
                    == Some("trigger")
            })
            .collect();
        assert_eq!(
            trigger_ctx_sessions.len(),
            1,
            "duplicate tick at same slot must spawn strictly 1 context session"
        );
        stack.runtime.shutdown().await;
    }

    // 6. Full cold restart on the exact same data_dir
    let reopened = open_real_stack(&data_dir, &mid, Arc::clone(&clock)).await;

    // Specialist Bot persisted across restart
    let AppResponse::McpCatalog(McpCatalogOutcome::Json { payload: cat }) = reopened
        .runtime
        .query(
            &owner_agent,
            AppQuery::McpCatalog {
                workspace_id: ws.clone(),
                params: McpCatalogQuery::Bots(McpCatalogBotsQuery::default()),
            },
        )
        .expect("catalog bots after restart")
    else {
        panic!("expected json catalog");
    };
    let bot_ids: Vec<&str> = cat["items"]
        .as_array()
        .expect("items")
        .iter()
        .filter_map(|b| b["botId"].as_str())
        .collect();
    assert!(
        bot_ids.contains(&spec_id.as_str()),
        "Specialist Bot must survive restart"
    );

    // Re-ticking slot 1 after restart must NOT duplicate
    let slot_1 = t0 + 60_000;
    clock.set(slot_1 + 500);
    reopened
        .runtime
        .execute(
            &owner_local,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(slot_1 + 500),
            },
        )
        .expect("post-restart duplicate tick");
    let after_dup = reopened
        .hub
        .list_workspace_session_meta_fields(&ws)
        .expect("list metas")
        .into_iter()
        .filter(|(_, m)| {
            m.get("bot")
                .and_then(|b| b.get("contextKind"))
                .and_then(Value::as_str)
                == Some("trigger")
        })
        .count();
    assert_eq!(
        after_dup, 1,
        "post-restart tick at settled slot must not re-fire"
    );

    // Advancing to slot 2 after restart fires cleanly once
    let slot_2 = t0 + 120_000;
    clock.set(slot_2);
    reopened
        .runtime
        .execute(
            &owner_local,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(slot_2),
            },
        )
        .expect("slot 2 tick");
    let after_slot_2 = reopened
        .hub
        .list_workspace_session_meta_fields(&ws)
        .expect("list metas")
        .into_iter()
        .filter(|(_, m)| {
            m.get("bot")
                .and_then(|b| b.get("contextKind"))
                .and_then(Value::as_str)
                == Some("trigger")
        })
        .count();
    assert_eq!(after_slot_2, 2, "slot 2 after restart must fire once");
    reopened.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bidirectional_stable_ts_and_next_rust_bot_storage_interop() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let isolated_home = tmp.path().join("home");
    std::fs::create_dir_all(&isolated_home).expect("mkdir home");
    let mid = MachineId("m-bi-1".to_string());
    let ws = WorkspaceId("ws-bi-1".to_string());
    let primary_sid = SessionId("s-bi-primary".to_string());
    let t0: i64 = 1_767_312_000_000;
    let clock = Arc::new(ManualClock::new(t0));

    let owner_agent = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: primary_sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(UserId("alice".to_string())),
    };
    let owner_local = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("alice".to_string())),
    };
    let mcp_ctx = McpRequestContext {
        session_id: primary_sid.clone(),
        workspace_id: ws.clone(),
        machine_id: mid.0.clone(),
        workdir: tmp.path().to_string_lossy().into_owned(),
        source_turn_id: None,
    };

    let rust_db_path: PathBuf;
    let rust_artifacts_path = tmp.path().join("rust-artifacts.json");
    let ts_written_bot_path = tmp.path().join("ts-bot.json");

    // === PHASE 1: Next Rust writes Specialist Bot, Trigger SQLite, bot_message card, wake prompt ===
    {
        let stack = open_real_stack(&data_dir, &mid, Arc::clone(&clock)).await;
        seed_primary_bot_and_sorbet(&stack.hub, &ws, &mid.0, "alice", &primary_sid.0, true);

        let create_raw = stack
            .dispatcher
            .call_tool(
                &mcp_ctx,
                &owner_agent,
                "lody_bot_manage",
                &json!({
                    "action": "create",
                    "name": "Rust Specialist",
                    "description": "Created by Rust daemon",
                    "visibility": "workspace"
                }),
            )
            .await;
        assert_eq!(create_raw["isError"], json!(false));
        let create_json = parse_mcp_json(&create_raw);
        let spec_id = create_json["bot"]["botId"]
            .as_str()
            .expect("spec id")
            .to_string();

        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        let raw_rust_bot = stack
            .hub
            .flock_get_value(&ws, &wf_room, &["bot", &spec_id])
            .expect("read rust bot")
            .expect("rust bot exists");

        // Write bot_message with decision card via lody_bot_send_message
        stack
            .hub
            .mutate_loro_session_doc(
                &ws,
                &primary_sid.0,
                true,
                &LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: "a-bi-1".to_string(),
                    user_turn_id: "u-bi-1".to_string(),
                    timestamp: "2026-01-02T00:00:00.000Z".to_string(),
                    started_at: t0 as u64,
                    model_info: None,
                },
            )
            .expect("assistant");
        let send_raw = stack
            .dispatcher
            .call_tool(
                &mcp_ctx,
                &owner_agent,
                "lody_bot_send_message",
                &json!({
                    "markdown": "Release checklist ready.",
                    "card": {
                        "kind": "decision",
                        "title": "Publish v2?",
                        "actions": [{
                            "id": "pub_yes",
                            "label": "Publish",
                            "tone": "primary",
                            "intent": { "kind": "bot_prompt", "prompt": "Publish v2", "mode": "send" }
                        }]
                    }
                }),
            )
            .await;
        assert_eq!(send_raw["isError"], json!(false));
        let primary_hist = stack
            .hub
            .read_history_entries(&ws, &primary_sid.0, true)
            .expect("hist");
        let rust_card = primary_hist
            .iter()
            .find_map(|e| {
                e.get("items")?
                    .as_array()?
                    .iter()
                    .find(|i| i.get("type").and_then(Value::as_str) == Some("bot_message"))?
                    .get("card")
                    .cloned()
            })
            .expect("rust bot_message card");

        // Upsert Rust trigger & fire slot 1 so <bot_trigger_wake> prompt is generated
        let up = stack
            .runtime
            .control_machine_bot_triggers(
                &owner_local,
                &ws,
                json!({
                    "sessionId": primary_sid.0,
                    "action": {
                        "kind": "upsert",
                        "payload": {
                            "triggerId": "trg_rust_sched",
                            "title": "Rust Schedule",
                            "enabled": true,
                            "config": {
                                "pluginId": "schedule",
                                "trigger": {
                                    "kind": "interval",
                                    "everyMs": 60000,
                                    "anchorAt": "2026-01-02T00:00:00.000Z"
                                }
                            },
                            "instruction": "Check CI status",
                            "policy": { "mode": "summarize_and_notify", "maxChildrenPerRun": 2 }
                        }
                    }
                }),
            )
            .expect("upsert rust trigger");
        assert_eq!(up["ok"], json!(true));
        let rust_trigger_doc = up["triggers"][0].clone();

        let slot_1 = t0 + 60_000;
        clock.set(slot_1);
        stack
            .runtime
            .execute(
                &owner_local,
                AppCommand::TickWorkspaceSchedulers {
                    workspace_id: ws.clone(),
                    now_ms: Some(slot_1),
                },
            )
            .expect("fire slot 1");

        // Extract the <bot_trigger_wake> prompt enqueued by Rust into the context session
        let ctx_sid = stack
            .hub
            .list_workspace_session_meta_fields(&ws)
            .expect("metas")
            .into_iter()
            .find_map(|(sid, m)| {
                (m.get("bot")
                    .and_then(|b| b.get("contextKind"))
                    .and_then(Value::as_str)
                    == Some("trigger"))
                .then_some(sid)
            })
            .expect("trigger context session");
        let snap = stack
            .hub
            .read_session_doc_snapshot_fields(&ws, &ctx_sid)
            .expect("read ctx snap")
            .expect("snap exists");
        assert_eq!(
            snap.queued_count, 1,
            "expected 1 enqueued trigger wake item"
        );
        stack
            .hub
            .mutate_loro_session_doc(
                &ws,
                &ctx_sid,
                true,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id: "promoted-wake-1".to_string(),
                    timestamp: "2026-01-02T00:01:00.000Z".to_string(),
                    now_ms: Some(slot_1 as u64),
                    expected_user_turn_id: None,
                },
            )
            .expect("promote queued wake item");
        let ctx_hist = stack
            .hub
            .read_history_entries(&ws, &ctx_sid, true)
            .expect("read ctx history");
        let wake_prompt = ctx_hist
            .iter()
            .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
            .and_then(|e| {
                e.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| e.pointer("/inputConfig/prompt").and_then(Value::as_str))
                    .or_else(|| {
                        e.get("items")?
                            .as_array()?
                            .iter()
                            .find(|it| it.get("type").and_then(Value::as_str) == Some("text"))?
                            .get("text")?
                            .as_str()
                    })
            })
            .expect("promoted wake prompt in ctx history")
            .to_string();

        let scope = BotTriggerStoreScope {
            workspace_id: ws.clone(),
            machine_id: mid.clone(),
        };
        rust_db_path = stack.trigger_store.db_path(&scope);
        assert!(rust_db_path.exists());

        let artifacts = json!({
            "machineId": mid.0,
            "workspaceId": ws.0,
            "primarySessionId": primary_sid.0,
            "rustDbPath": rust_db_path.to_string_lossy(),
            "dataDir": data_dir.to_string_lossy(),
            "rustBot": raw_rust_bot,
            "rustTriggerDoc": rust_trigger_doc,
            "rustCard": rust_card,
            "wakePrompt": wake_prompt,
            "tsBotOutPath": ts_written_bot_path.to_string_lossy(),
            "slotBaseMs": t0,
        });
        std::fs::write(
            &rust_artifacts_path,
            serde_json::to_string_pretty(&artifacts).expect("serialize artifacts"),
        )
        .expect("write artifacts");
        stack.runtime.shutdown().await;
    }

    // === PHASE 2: Stable TS reads & validates Rust's DB/Bot/Card/Wake, then writes TS Bot & Triggers ===
    let cli_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../cli");
    let output = Command::new("pnpm")
        .args([
            "exec",
            "vitest",
            "run",
            "src/automations/connectors/bot-rust-interop.test.ts",
        ])
        .current_dir(&cli_dir)
        .env("HOME", &isolated_home)
        .env("LODY_DATA_DIR", &data_dir)
        .env("LODY_BOT_INTEROP_ARTIFACTS", &rust_artifacts_path)
        .env_remove("FORCE_COLOR")
        .output()
        .expect("spawn pnpm exec vitest");
    assert!(
        output.status.success(),
        "TS interop vitest failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    // === PHASE 3: Next Rust reopens the SAME DB, verifies TS Bot, reads & fires TS Trigger ===
    let ts_bot_raw: Value =
        serde_json::from_str(&std::fs::read_to_string(&ts_written_bot_path).expect("read ts bot"))
            .expect("parse ts bot");
    let ts_bot = normalize_workspace_bot(&ts_bot_raw).expect("Rust normalizes TS bot");
    assert!(
        verify_workspace_bot_ownership(&ts_bot, Some(&ws.0)),
        "Rust must verify ownership of TS-created Specialist Bot"
    );
    assert_eq!(ts_bot.name, "TS Specialist");

    let slot_ts = t0 + 120_000;
    clock.set(slot_ts);
    let reopened = open_real_stack(&data_dir, &mid, Arc::clone(&clock)).await;

    // Seed TS-authored Bot into Workspace Flock and confirm Rust lists it via lody_catalog
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    reopened
        .hub
        .flock_put_batch(
            &ws,
            &wf_room,
            &[(&["bot", ts_bot.id.as_str()], &ts_bot_raw)],
        )
        .expect("write ts bot to flock");
    let AppResponse::McpCatalog(McpCatalogOutcome::Json { payload: cat }) = reopened
        .runtime
        .query(
            &owner_agent,
            AppQuery::McpCatalog {
                workspace_id: ws.clone(),
                params: McpCatalogQuery::Bots(McpCatalogBotsQuery::default()),
            },
        )
        .expect("catalog bots after TS write")
    else {
        panic!("expected json catalog");
    };
    let catalog_bot_ids: Vec<&str> = cat["items"]
        .as_array()
        .expect("items")
        .iter()
        .filter_map(|b| b["botId"].as_str())
        .collect();
    assert!(
        catalog_bot_ids.contains(&ts_bot.id.as_str()),
        "Rust lody_catalog must list TS-authored Specialist Bot: {catalog_bot_ids:?}"
    );

    let status = reopened
        .runtime
        .control_machine_bot_triggers(
            &owner_local,
            &ws,
            json!({ "sessionId": primary_sid.0, "action": { "kind": "status" } }),
        )
        .expect("status after TS write");
    assert_eq!(status["ok"], json!(true));
    let trigger_ids: Vec<&str> = status["triggers"]
        .as_array()
        .expect("triggers")
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert!(
        trigger_ids.contains(&"trg_rust_sched") && trigger_ids.contains(&"trg_ts_sched"),
        "Rust must read both its own trigger and TS-written trigger: {trigger_ids:?}"
    );

    // Tick at TS trigger's due slot -> Rust fires TS-written trigger cleanly
    reopened
        .runtime
        .execute(
            &owner_local,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(slot_ts),
            },
        )
        .expect("fire TS trigger in Rust");
    let ts_ctx_found = reopened
        .hub
        .list_workspace_session_meta_fields(&ws)
        .expect("metas")
        .into_iter()
        .any(|(_, m)| {
            m.get("bot")
                .and_then(|b| b.get("contextKey"))
                .and_then(Value::as_str)
                .is_some_and(|k| k.starts_with("trigger:trg_ts_sched"))
        });
    assert!(
        ts_ctx_found,
        "Rust must evaluate and dispatch TS-written trigger into hidden context session"
    );
    reopened.runtime.shutdown().await;
}
