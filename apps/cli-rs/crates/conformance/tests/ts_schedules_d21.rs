#![forbid(unsafe_code)]

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flock::{Flock, FormatConfig};
use lody_app::{AppCommand, AppResponse};
use lody_engine::{EngineScheduleRepo, LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_kernel::parse_rfc3339_millis;
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AgentConfigRecord,
    ArtifactRegistryPort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope,
    DiffStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord, MachineId,
    ManagedArtifactSource, McpServerMount, PortError, PortErrorKind, PortResult, ProjectStorePort,
    ScheduleCursorRecord, ScheduleDestination, ScheduleLedgerPort, ScheduleLedgerRunRecord,
    ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleRecord, ScheduleRepoPort,
    ScheduleRetryPolicy, ScheduleRunState, SequentialIdGenerator, SessionId, StaticMachineIdentity,
    StorageLeaseMode, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UserId, VerifiedPrincipal, VirtualClock, WorkspaceId, WorktreeLease,
    WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sqlite::{SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore};
use loro::{LoroDoc, LoroMap, LoroValue};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

fn json_to_loro_value(val: &Value) -> LoroValue {
    match val {
        Value::Null => LoroValue::Null,
        Value::Bool(b) => LoroValue::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i > i32::MAX as i64 || i < i32::MIN as i64 {
                    LoroValue::Double(i as f64)
                } else {
                    LoroValue::I64(i)
                }
            } else if let Some(u) = n.as_u64() {
                LoroValue::Double(u as f64)
            } else {
                LoroValue::Double(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => LoroValue::String(s.clone().into()),
        Value::Array(arr) => {
            LoroValue::from(arr.iter().map(json_to_loro_value).collect::<Vec<_>>())
        }
        Value::Object(map) => {
            let mut out = std::collections::HashMap::new();
            for (k, v) in map {
                out.insert(k.as_str(), json_to_loro_value(v));
            }
            LoroValue::from(out)
        }
    }
}

fn write_json_into_loro_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
    for (k, v) in obj {
        match v {
            Value::Object(nested) => {
                let sub = map.insert_container(k, LoroMap::new()).unwrap();
                write_json_into_loro_map(&sub, nested);
            }
            _ => {
                map.insert(k, json_to_loro_value(v)).unwrap();
            }
        }
    }
}

fn build_ts_schedule_doc_snapshot_b64(
    definition: &Value,
    prompt_text: &str,
    timeline: &[Value],
) -> String {
    let doc = LoroDoc::new();
    let def_map = doc.get_map("definition");
    write_json_into_loro_map(&def_map, definition.as_object().unwrap());

    let prompt = doc.get_text("prompt");
    if !prompt_text.is_empty() {
        prompt.insert(0, prompt_text).unwrap();
    }

    let tl_list = doc.get_list("timeline");
    for entry in timeline {
        let item = tl_list.push_container(LoroMap::new()).unwrap();
        write_json_into_loro_map(&item, entry.as_object().unwrap());
    }

    doc.commit();
    STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap())
}

fn compute_ts_definition_fingerprint(definition: &Value, prompt_text: &str) -> String {
    fn normalize(val: &Value) -> Value {
        match val {
            Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
            Value::Object(map) => {
                let mut entries: Vec<(&String, &Value)> = map.iter().collect();
                entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                let mut out = serde_json::Map::new();
                for (k, v) in entries {
                    out.insert(k.clone(), normalize(v));
                }
                Value::Object(out)
            }
            _ => val.clone(),
        }
    }

    let mut exec = definition.as_object().unwrap().clone();
    for stripped in ["title", "createdAt", "updatedAt", "createdBy"] {
        exec.remove(stripped);
    }
    if !exec.contains_key("destination") {
        exec.insert("destination".to_string(), json!({ "kind": "new_session" }));
    }
    let mut payload = serde_json::Map::new();
    payload.insert("definition".to_string(), Value::Object(exec));
    payload.insert("prompt".to_string(), Value::String(prompt_text.to_string()));
    let canonical = serde_json::to_string(&normalize(&Value::Object(payload))).unwrap();
    hex::encode(Sha256::digest(canonical.as_bytes()))
}

struct TsOnceSpec<'a> {
    schedule_id: &'a str,
    title: &'a str,
    owner_id: &'a str,
    machine_id: &'a str,
    enabled: bool,
    activation_id: &'a str,
    active_from: i64,
    at_iso: &'a str,
    prompt: &'a str,
}

fn make_ts_once_artifacts(spec: TsOnceSpec<'_>) -> (Value, Value, String, String) {
    let TsOnceSpec {
        schedule_id,
        title,
        owner_id,
        machine_id,
        enabled,
        activation_id,
        active_from,
        at_iso,
        prompt,
    } = spec;
    let def = json!({
        "scheduleId": schedule_id,
        "title": title,
        "ownerId": owner_id,
        "machineId": machine_id,
        "enabled": enabled,
        "activationId": activation_id,
        "activeFrom": active_from,
        "trigger": { "kind": "once", "at": at_iso },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 },
        "createdAt": active_from,
        "updatedAt": active_from,
        "createdBy": owner_id
    });
    let fp = compute_ts_definition_fingerprint(&def, prompt);
    let row = json!({
        "scheduleId": schedule_id,
        "title": title,
        "ownerId": owner_id,
        "machineId": machine_id,
        "enabled": enabled,
        "activationId": activation_id,
        "activeFrom": active_from,
        "trigger": { "kind": "once", "at": at_iso },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "createdAt": active_from,
        "updatedAt": active_from,
        "elevatedPermissions": false,
        "definitionFingerprint": fp
    });
    let doc_b64 = build_ts_schedule_doc_snapshot_b64(
        &def,
        prompt,
        &[json!({
            "id": format!("actv_{activation_id}"),
            "kind": "created",
            "actorId": owner_id,
            "createdAt": active_from,
        })],
    );
    (def, row, fp, doc_b64)
}

struct CountingAcp(AtomicU32);
impl AcpLauncherPort for CountingAcp {
    fn max_concurrent_starts(&self) -> usize {
        1
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "unexpected ACP launch in synthetic schedule test",
        ))
    }
}

struct DummyProjects;
impl ProjectStorePort for DummyProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_unused".to_string()),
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

struct DummyDiff;
impl DiffStorePort for DummyDiff {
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

struct DummyArtifacts;
impl ArtifactRegistryPort for DummyArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn resolve_acp_launch_spec(
        &self,
        cfg: &AgentConfigRecord,
        cwd: &Path,
        _: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.to_path_buf(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
        })
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct DummyWorktree;
impl WorktreePort for DummyWorktree {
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

fn build_test_runtime(
    data_dir: &Path,
    mid: &MachineId,
    hub: &Arc<LoroEngineHub>,
    schedule_repo: Arc<dyn ScheduleRepoPort>,
    schedule_ledger: Arc<dyn ScheduleLedgerPort>,
    now_ms: u64,
) -> (DaemonRuntime, Arc<SqliteStore>, Arc<CountingAcp>) {
    let layout = SqliteDataLayout::with_machine_id(data_dir, &mid.0);
    let sqlite = Arc::new(SqliteStore::open(layout).unwrap());
    let acp = Arc::new(CountingAcp(AtomicU32::new(0)));
    let clock = Arc::new(VirtualClock::new(now_ms));

    let runtime = DaemonRuntime::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid.clone())),
        default_cwd: data_dir.to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(RepoEngineClient::new(Arc::clone(hub))),
        history: Arc::new(RoostHistoryStore::new(Arc::clone(hub))),
        inbox: Arc::clone(&sqlite) as Arc<dyn lody_ports::InboxStorePort>,
        projects: Arc::new(DummyProjects),
        schedule_repo,
        schedule_ledger,
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(DummyDiff),
        artifacts: Arc::new(DummyArtifacts),
        acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
        pty: Arc::new(UnavailablePtyPort),
        worktree: Arc::new(DummyWorktree),
        backend: None,
        clock,
        ids: Arc::new(SequentialIdGenerator::new(1)),
    })
    .with_data_dir(data_dir.to_path_buf())
    .with_data_plane(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>);

    (runtime, sqlite, acp)
}

async fn tick_schedules_via_runtime(
    runtime: &DaemonRuntime,
    ws: &WorkspaceId,
    owner: &str,
    now_ms: i64,
) -> Option<i64> {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(owner.to_string())),
    };
    let resp = runtime
        .execute_async(
            &caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();
    match resp {
        AppResponse::SchedulersTicked { next_wake_ms } => next_wake_ms,
        other => panic!("unexpected response: {other:?}"),
    }
}

#[tokio::test(flavor = "current_thread")]
async fn d21_ts_doc_first_and_summary_first_remain_catalog_only_while_native_rust_plans_cursor() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_d21_local".to_string());
    let ws = WorkspaceId("ws_d21".to_string());
    let owner = "u_d21_owner";
    let active_from = 1_700_000_000_000_i64;
    let due_2099_01_04 = parse_rfc3339_millis("2099-01-04T09:00:00.000Z").unwrap();
    let due_2099_01_07 = parse_rfc3339_millis("2099-01-07T09:00:00.000Z").unwrap();

    let (_def_doc_first, row_doc_first, _fp_doc_first, doc_first_b64) =
        make_ts_once_artifacts(TsOnceSpec {
            schedule_id: "sched_ts_doc_first",
            title: "TS Doc First",
            owner_id: owner,
            machine_id: &mid.0,
            enabled: true,
            activation_id: "act_doc_first_1",
            active_from,
            at_iso: "2099-01-04T09:00:00.000Z",
            prompt: "Run TS doc-first task",
        });
    let (_def_sum_first, row_sum_first, _fp_sum_first, sum_first_b64) =
        make_ts_once_artifacts(TsOnceSpec {
            schedule_id: "sched_ts_sum_first",
            title: "TS Summary First",
            owner_id: owner,
            machine_id: &mid.0,
            enabled: true,
            activation_id: "act_sum_first_1",
            active_from,
            at_iso: "2099-01-04T09:00:00.000Z",
            prompt: "Run TS summary-first task",
        });

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let doc_room_1 = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_ts_doc_first".to_string(),
    };
    let doc_room_2 = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_ts_sum_first".to_string(),
    };

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = Arc::new(EngineScheduleRepo::new(Arc::clone(&hub)));
    let layout = SqliteDataLayout::with_machine_id(&data_dir, &mid.0);
    let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());
    let (runtime, _sqlite, acp) = build_test_runtime(
        &data_dir,
        &mid,
        &hub,
        Arc::clone(&repo) as Arc<dyn ScheduleRepoPort>,
        Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
        due_2099_01_04 as u64,
    );

    // 1. Arrive in opposite orders before becoming consistent:
    //    - doc-first imports LoroDoc first (no Flock summary yet)
    //    - summary-first imports Flock summary first (no LoroDoc yet)
    hub.import_room_delta(
        &ws,
        &doc_room_1,
        DataPlaneDelta::DocUpdate {
            data_base64: doc_first_b64,
        },
    )
    .unwrap();
    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_sum_first")],
            row_sum_first,
            None,
        )
        .unwrap();
    let sr_partial = serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap();
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson { bundle: sr_partial },
    )
    .unwrap();

    let partial_page = repo.list_schedule_page(&ws, None, 20, 0).unwrap();
    assert_eq!(partial_page.matched, 1);
    assert_eq!(partial_page.schedules[0].schedule_id, "sched_ts_sum_first");
    assert!(partial_page.schedules[0].enabled);
    assert!(repo.list_schedules(&ws, None, 20, 0).unwrap().is_empty());
    assert!(repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty());

    // 2. Deliver the remaining halves so both TS definitions are complete and consistent.
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_doc_first")],
            row_doc_first,
            None,
        )
        .unwrap();
    let sr_complete = serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap();
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: sr_complete,
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &doc_room_2,
        DataPlaneDelta::DocUpdate {
            data_base64: sum_first_b64,
        },
    )
    .unwrap();

    let catalog = repo.list_schedules(&ws, None, 20, 0).unwrap();
    assert_eq!(catalog.len(), 2);
    assert!(catalog.iter().all(|s| s.enabled));
    assert!(
        repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty(),
        "TS schedules must not enter Managed execution until ownership/auth/full contract hold"
    );

    // Tick at 2099-01-04: TS schedules produce no cursor and 0 runs in SQLite.
    let wake_before_rust = tick_schedules_via_runtime(&runtime, &ws, owner, due_2099_01_04).await;
    assert_eq!(wake_before_rust, None);
    assert!(
        ledger
            .read_planning_cursor(&ws, "sched_ts_doc_first", "act_doc_first_1")
            .unwrap()
            .is_none()
    );
    assert!(
        ledger
            .read_planning_cursor(&ws, "sched_ts_sum_first", "act_sum_first_1")
            .unwrap()
            .is_none()
    );
    let raw_conn = Connection::open(layout.schedules_db()).unwrap();
    let cursor_count: i64 = raw_conn
        .query_row("SELECT COUNT(*) FROM schedule_cursors", [], |r| r.get(0))
        .unwrap();
    let run_count: i64 = raw_conn
        .query_row("SELECT COUNT(*) FROM schedule_runs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(cursor_count, 0);
    assert_eq!(run_count, 0);
    assert_eq!(acp.0.load(Ordering::SeqCst), 0);

    // 3. In the same process and workspace, add a native Rust ScheduleRecord for 2099-01-07.
    repo.upsert_schedule(&ScheduleRecord {
        schedule_id: "sched_rust_native".to_string(),
        workspace_id: ws.clone(),
        session_id: None,
        author_user_id: UserId(owner.to_string()),
        machine_id: mid.clone(),
        title: "Native Rust 2099-01-07".to_string(),
        rule: json!({ "kind": "once", "at": "2099-01-07T09:00:00.000Z" }),
        prompt_text: "Native Rust future run".to_string(),
        enabled: true,
        activation_id: "act_rust_native_1".to_string(),
        active_from,
        misfire_policy: ScheduleMisfirePolicy::RunOnce,
        overlap_policy: ScheduleOverlapPolicy::Skip,
        destination: ScheduleDestination::NewSession,
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_string(),
        definition_fingerprint: "fp_rust_native_1".to_string(),
        content_revision: 1,
    })
    .unwrap();

    let managed = repo.list_managed_schedules(&ws, 20, 0).unwrap();
    assert_eq!(managed.len(), 1);
    assert_eq!(managed[0].schedule_id, "sched_rust_native");

    let wake_after_rust = tick_schedules_via_runtime(&runtime, &ws, owner, due_2099_01_04).await;
    assert_eq!(wake_after_rust, Some(due_2099_01_07));

    let rust_cursor = ledger
        .read_planning_cursor(&ws, "sched_rust_native", "act_rust_native_1")
        .unwrap()
        .expect("native Rust record immediately writes planning cursor");
    assert_eq!(rust_cursor.next_slot, Some(due_2099_01_07));
    assert_eq!(rust_cursor.last_slot, None);

    let cursor_count_after: i64 = raw_conn
        .query_row("SELECT COUNT(*) FROM schedule_cursors", [], |r| r.get(0))
        .unwrap();
    let run_count_after: i64 = raw_conn
        .query_row("SELECT COUNT(*) FROM schedule_runs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(cursor_count_after, 1);
    assert_eq!(run_count_after, 0);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn d21_shared_sqlite_preserves_active_node_ts_runs_and_skips_revoked_ones() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_shared_sqlite".to_string());
    let ws = WorkspaceId("ws_shared_sqlite".to_string());
    let owner = "u_shared_owner";
    let active_from = 1_700_000_000_000_i64;
    let planned_at = parse_rfc3339_millis("2099-01-04T09:00:00.000Z").unwrap();
    let now_2h_later = planned_at + 7_200_000;

    let (_def_active, row_active, fp_active, doc_active_b64) = make_ts_once_artifacts(TsOnceSpec {
        schedule_id: "sched_ts_active_shared",
        title: "TS Active Shared",
        owner_id: owner,
        machine_id: &mid.0,
        enabled: true,
        activation_id: "act_shared_1",
        active_from,
        at_iso: "2099-01-04T09:00:00.000Z",
        prompt: "Run shared TS schedule",
    });
    let (_def_revoked, row_revoked_paused, _fp_revoked, doc_revoked_paused_b64) =
        make_ts_once_artifacts(TsOnceSpec {
            schedule_id: "sched_ts_revoked_shared",
            title: "TS Revoked Shared",
            owner_id: owner,
            machine_id: &mid.0,
            enabled: false,
            activation_id: "act_revoked_2",
            active_from: active_from + 1_000,
            at_iso: "2099-01-04T09:00:00.000Z",
            prompt: "Paused TS schedule",
        });

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_active_shared")],
            row_active,
            None,
        )
        .unwrap();
    ts_flock
        .put(
            vec![json!("schedule"), json!("sched_ts_revoked_shared")],
            row_revoked_paused,
            None,
        )
        .unwrap();
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap(),
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_active_shared".to_string(),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: doc_active_b64,
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_revoked_shared".to_string(),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: doc_revoked_paused_b64,
        },
    )
    .unwrap();

    let repo = Arc::new(EngineScheduleRepo::new(Arc::clone(&hub)));
    let layout = SqliteDataLayout::with_machine_id(&data_dir, &mid.0);
    let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());

    // Seed shared `schedules.sqlite` with Node-planned TS runs:
    // 1) active pending run (must NOT be destroyed as DEFINITION_CHANGED_OR_DISABLED),
    // 2) active dispatched run with 24h maxAge (must NOT time out after 2h),
    // 3) revoked pending run whose activation was paused (must be skipped).
    let pending_payload = json!({
        "runKey": "rk_node_active_pending",
        "workspaceId": ws.0,
        "scheduleId": "sched_ts_active_shared",
        "activationId": "act_shared_1",
        "machineId": mid.0,
        "agentConfigId": "codex",
        "scheduledFor": planned_at,
        "plannedAt": planned_at,
        "definitionFingerprint": fp_active,
        "state": "pending",
        "manual": false,
        "sessionId": "sess_node_pending_1",
        "userTurnId": "turn_node_pending_1",
        "sourceEntryId": "src_node_pending_1",
        "attempts": 0,
        "definition": {
            "scheduleId": "sched_ts_active_shared",
            "retryPolicy": { "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 }
        },
        "prompt": "Run shared TS schedule"
    });
    let dispatched_payload = json!({
        "runKey": "rk_node_active_dispatched",
        "workspaceId": ws.0,
        "scheduleId": "sched_ts_active_shared",
        "activationId": "act_shared_1",
        "machineId": mid.0,
        "agentConfigId": "codex",
        "scheduledFor": planned_at,
        "plannedAt": planned_at,
        "dispatchedAt": planned_at,
        "definitionFingerprint": fp_active,
        "state": "dispatched",
        "manual": false,
        "sessionId": "sess_node_disp_1",
        "userTurnId": "turn_node_disp_1",
        "sourceEntryId": "src_node_disp_1",
        "attempts": 1,
        "definition": {
            "scheduleId": "sched_ts_active_shared",
            "retryPolicy": { "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 }
        },
        "prompt": "Run shared TS schedule"
    });
    let revoked_payload = json!({
        "runKey": "rk_node_revoked_pending",
        "workspaceId": ws.0,
        "scheduleId": "sched_ts_revoked_shared",
        "activationId": "act_revoked_1",
        "machineId": mid.0,
        "agentConfigId": "codex",
        "scheduledFor": planned_at,
        "plannedAt": planned_at,
        "definitionFingerprint": "0".repeat(64),
        "state": "pending",
        "manual": false,
        "sessionId": "sess_node_revoked_1",
        "userTurnId": "turn_node_revoked_1",
        "sourceEntryId": "src_node_revoked_1",
        "attempts": 0,
        "definition": {
            "scheduleId": "sched_ts_revoked_shared",
            "retryPolicy": { "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 }
        },
        "prompt": "Paused TS schedule"
    });

    ledger
        .commit_planned_slot(
            &ScheduleCursorRecord {
                workspace_id: ws.clone(),
                schedule_id: "sched_ts_active_shared".to_string(),
                activation_id: "act_shared_1".to_string(),
                fingerprint: fp_active,
                last_slot: Some(planned_at),
                next_slot: None,
                updated_at: planned_at,
            },
            Some(&ScheduleLedgerRunRecord {
                run_key: "rk_node_active_pending".to_string(),
                workspace_id: ws.clone(),
                schedule_id: "sched_ts_active_shared".to_string(),
                state: ScheduleRunState::Pending,
                planned_at,
                payload_json: pending_payload.to_string(),
            }),
        )
        .unwrap();
    {
        let conn = Connection::open(layout.schedules_db()).unwrap();
        conn.execute(
            "INSERT INTO schedule_runs (run_key, workspace_id, schedule_id, state, planned_at, payload)
             VALUES (?1, ?2, ?3, 'dispatched', ?4, ?5)",
            params![
                "rk_node_active_dispatched",
                &ws.0,
                "sched_ts_active_shared",
                planned_at,
                dispatched_payload.to_string(),
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO schedule_runs (run_key, workspace_id, schedule_id, state, planned_at, payload)
             VALUES (?1, ?2, ?3, 'pending', ?4, ?5)",
            params![
                "rk_node_revoked_pending",
                &ws.0,
                "sched_ts_revoked_shared",
                planned_at,
                revoked_payload.to_string(),
            ],
        )
        .unwrap();
    }

    let (runtime, _sqlite, acp) = build_test_runtime(
        &data_dir,
        &mid,
        &hub,
        Arc::clone(&repo) as Arc<dyn ScheduleRepoPort>,
        Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
        now_2h_later as u64,
    );

    let _ = tick_schedules_via_runtime(&runtime, &ws, owner, now_2h_later).await;

    assert_eq!(acp.0.load(Ordering::SeqCst), 0);
    assert_eq!(
        ledger
            .get_run("rk_node_active_pending")
            .unwrap()
            .unwrap()
            .state,
        ScheduleRunState::Pending,
        "active matching TS run seeded by Node host must not be destroyed by Rust"
    );
    assert_eq!(
        ledger
            .get_run("rk_node_active_dispatched")
            .unwrap()
            .unwrap()
            .state,
        ScheduleRunState::Dispatched,
        "in-flight TS dispatched run must honor 24h dispatchMaxAgeMs from run payload"
    );
    let revoked_after = ledger.get_run("rk_node_revoked_pending").unwrap().unwrap();
    assert_eq!(revoked_after.state, ScheduleRunState::Skipped);
    let revoked_json: Value = serde_json::from_str(&revoked_after.payload_json).unwrap();
    assert_eq!(
        revoked_json.get("errorCode").and_then(Value::as_str),
        Some("DEFINITION_CHANGED_OR_DISABLED")
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn d21_shared_sqlite_keeps_ts_empty_12000_chinese_and_non_bmp_catalog_visible_and_runs_intact()
 {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("daemon_data");
    let mid = MachineId("m_d21_prompt_compat".to_string());
    let ws = WorkspaceId("ws_d21_prompt_compat".to_string());
    let owner = UserId("u_d21_owner".to_string());
    let planned_at = parse_rfc3339_millis("2099-01-04T09:00:00.000Z").unwrap();
    let now_tick = planned_at + 120_000;

    let zh_12k = "中".repeat(12_000);
    let non_bmp_9k = "😀".repeat(9_000);
    let cases = [
        ("sched_ts_empty", "", "act_empty_1", "rk_ts_empty"),
        (
            "sched_ts_zh12k",
            zh_12k.as_str(),
            "act_zh12k_1",
            "rk_ts_zh12k",
        ),
        (
            "sched_ts_nonbmp",
            non_bmp_9k.as_str(),
            "act_nonbmp_1",
            "rk_ts_nonbmp",
        ),
    ];

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    let mut built = Vec::with_capacity(cases.len());

    for (id, prompt, act_id, run_key) in cases {
        let (_def, row, fp, doc_b64) = make_ts_once_artifacts(TsOnceSpec {
            schedule_id: id,
            title: &format!("TS {id}"),
            owner_id: &owner.0,
            machine_id: &mid.0,
            enabled: true,
            activation_id: act_id,
            active_from: planned_at - 60_000,
            at_iso: "2099-01-04T09:00:00.000Z",
            prompt,
        });
        ts_flock
            .put(vec![json!("schedule"), json!(id)], row, None)
            .unwrap();
        built.push((id, prompt, act_id, run_key, fp, doc_b64));
    }

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap(),
        },
    )
    .unwrap();
    for (id, _, _, _, _, doc_b64) in &built {
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("schedule-{id}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: doc_b64.clone(),
            },
        )
        .unwrap();
    }

    let repo = Arc::new(EngineScheduleRepo::new(Arc::clone(&hub)));
    let layout = SqliteDataLayout::with_machine_id(&data_dir, &mid.0);
    let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());

    for (id, prompt, act_id, run_key, fp, _) in &built {
        let payload = json!({
            "runKey": run_key,
            "workspaceId": ws.0,
            "scheduleId": id,
            "activationId": act_id,
            "machineId": mid.0,
            "agentConfigId": "codex",
            "scheduledFor": planned_at,
            "plannedAt": planned_at,
            "definitionFingerprint": fp,
            "state": "pending",
            "manual": false,
            "sessionId": format!("sess_{id}"),
            "userTurnId": format!("turn_{id}"),
            "sourceEntryId": format!("src_{id}"),
            "attempts": 0,
            "definition": {
                "scheduleId": id,
                "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 }
            },
            "prompt": prompt
        });
        ledger
            .commit_planned_slot(
                &ScheduleCursorRecord {
                    workspace_id: ws.clone(),
                    schedule_id: (*id).to_string(),
                    activation_id: (*act_id).to_string(),
                    fingerprint: fp.clone(),
                    last_slot: Some(planned_at),
                    next_slot: None,
                    updated_at: planned_at,
                },
                Some(&ScheduleLedgerRunRecord {
                    run_key: (*run_key).to_string(),
                    workspace_id: ws.clone(),
                    schedule_id: (*id).to_string(),
                    state: ScheduleRunState::Pending,
                    planned_at,
                    payload_json: payload.to_string(),
                }),
            )
            .unwrap();
    }

    let (runtime, _sqlite, acp) = build_test_runtime(
        &data_dir,
        &mid,
        &hub,
        Arc::clone(&repo) as Arc<dyn ScheduleRepoPort>,
        Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
        now_tick as u64,
    );

    let _ = tick_schedules_via_runtime(&runtime, &ws, &owner.0, now_tick).await;

    assert_eq!(acp.0.load(Ordering::SeqCst), 0);
    assert!(repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty());
    let catalog = repo.list_schedules(&ws, None, 20, 0).unwrap();
    assert_eq!(catalog.len(), built.len());

    for (id, prompt, act_id, run_key, fp, _) in &built {
        let shown = repo.get_schedule(&ws, id).unwrap().unwrap();
        assert!(shown.enabled);
        assert_eq!(shown.prompt_text, *prompt);
        assert_eq!(shown.definition_fingerprint, *fp);

        let run = ledger.get_run(run_key).unwrap().unwrap();
        assert_eq!(
            run.state,
            ScheduleRunState::Pending,
            "pre-existing active TS run for {id} must not be cleared or marked Skipped"
        );
        let cursor = ledger
            .read_planning_cursor(&ws, id, act_id)
            .unwrap()
            .unwrap();
        assert_eq!(cursor.fingerprint, *fp);
    }

    runtime.shutdown().await;
}
