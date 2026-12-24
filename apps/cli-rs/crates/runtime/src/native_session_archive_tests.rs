use crate::loro_session_runner::LoroSessionRunner;
use crate::test_support::{
    NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
};
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionArchiveOutcome, AcpSessionPort, AcpSpawnSpec,
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, EnginePort,
    EpochKeyMaterial, LoroMetaSessionInfo, MachineSessionLifecycleScan, ManagedArtifactSource,
    PortError, PortErrorKind, PortResult, QueuedDraftItem, SessionId, SessionMetaSnapshot,
    StaticMachineIdentity, StorageLeaseMode, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnavailableScheduleRepo, WorkspaceSecurityMode,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

struct RecordingAcpLauncher {
    calls: Mutex<Vec<(String, bool)>>,
    next_result: Mutex<Option<PortResult<AcpSessionArchiveOutcome>>>,
    calls_tx: watch::Sender<usize>,
}

impl Default for RecordingAcpLauncher {
    fn default() -> Self {
        let (calls_tx, _) = watch::channel(0usize);
        Self {
            calls: Mutex::new(Vec::new()),
            next_result: Mutex::new(None),
            calls_tx,
        }
    }
}

impl RecordingAcpLauncher {
    fn calls(&self) -> Vec<(String, bool)> {
        self.calls.lock().clone()
    }
}

impl AcpLauncherPort for RecordingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }

    fn set_session_archived(
        &self,
        _: &AcpSpawnSpec,
        native_session_id: &str,
        archived: bool,
    ) -> PortResult<AcpSessionArchiveOutcome> {
        let count = {
            let mut calls = self.calls.lock();
            calls.push((native_session_id.to_string(), archived));
            calls.len()
        };
        // `send` would drop the count while no test is waiting yet.
        self.calls_tx.send_replace(count);
        self.next_result
            .lock()
            .take()
            .unwrap_or(Ok(AcpSessionArchiveOutcome::Native))
    }
}

struct StubEngine;
impl EnginePort for StubEngine {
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
    fn promote_next_queued_draft(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<QueuedDraftItem>> {
        Ok(None)
    }
    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
    fn install_workspace_epoch_keys(
        &self,
        _: &WorkspaceId,
        _: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct FakeArchiveDataPlane {
    sessions: Mutex<BTreeMap<(String, String), LoroMetaSessionInfo>>,
    configs: Mutex<BTreeMap<(String, String, String), Value>>,
}

impl FakeArchiveDataPlane {
    fn put_config(&self, ws: &str, mid: &str, cfg_id: &str, val: Value) {
        self.configs
            .lock()
            .insert((ws.to_string(), mid.to_string(), cfg_id.to_string()), val);
    }

    fn put_session(&self, ws: &str, info: LoroMetaSessionInfo) {
        self.sessions
            .lock()
            .insert((ws.to_string(), info.session_id.clone()), info);
    }
}

impl DataPlaneSyncPort for FakeArchiveDataPlane {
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

    fn read_agent_config(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(self
            .configs
            .lock()
            .get(&(ws.0.clone(), machine_id.to_string(), config_id.to_string()))
            .cloned())
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        Ok(self
            .sessions
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned())
    }

    fn scan_machine_session_lifecycle(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Option<MachineSessionLifecycleScan>> {
        let active = self
            .sessions
            .lock()
            .iter()
            .filter(|((w, _), info)| w == &ws.0 && info.machine_id == machine_id)
            .map(|(_, info)| info.clone())
            .collect();
        Ok(Some(MachineSessionLifecycleScan {
            active,
            tombstoned: Vec::new(),
        }))
    }
}

fn make_meta(
    sid: &str,
    machine_id: &str,
    acp_session_id: Option<&str>,
    is_archived: bool,
    is_deleted: bool,
) -> LoroMetaSessionInfo {
    LoroMetaSessionInfo {
        session_id: sid.to_string(),
        machine_id: machine_id.to_string(),
        owner_user_id: Some("u1".to_string()),
        agent_config_id: Some("cfg-1".to_string()),
        cli_type: "custom".to_string(),
        agent_type: "codex".to_string(),
        project_kind: None,
        local_project_id: None,
        local_project_path: None,
        use_worktree: false,
        is_worktree: false,
        project_branch: None,
        base_branch: None,
        branch_name: None,
        parent_session_id: None,
        repo_full_name: None,
        gitlab_base_url: None,
        gitlab_repo_path: None,
        acp_session_id: acp_session_id.map(ToOwned::to_owned),
        history_backend: None,
        message_queue_updated_at: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        processing_user_msg_id: None,
        last_canceled_turn: None,
        is_archived,
        is_deleted,
    }
}

fn build_runner() -> (
    LoroSessionRunner,
    Arc<FakeArchiveDataPlane>,
    Arc<RecordingAcpLauncher>,
) {
    let mid = MachineId("m1".to_string());
    let dp = Arc::new(FakeArchiveDataPlane::default());
    dp.put_config(
        "ws-1",
        "m1",
        "cfg-1",
        json!({
            "id": "cfg-1",
            "cliType": "custom",
            "agentType": "codex",
            "command": "/bin/echo"
        }),
    );
    let acp = Arc::new(RecordingAcpLauncher::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-native-archive-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(StubEngine),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    (runner, dp, acp)
}

async fn wait_for_calls(acp: &RecordingAcpLauncher, expected: usize) {
    let mut rx = acp.calls_tx.subscribe();
    assert!(
        tokio::time::timeout(Duration::from_secs(5), rx.wait_for(|&c| c >= expected))
            .await
            .is_ok(),
        "timed out waiting for native archive call"
    );
}

#[tokio::test]
async fn meta_archive_and_unarchive_transitions_sync_native_provider() {
    let (runner, dp, acp) = build_runner();
    let ws = WorkspaceId("ws-1".to_string());

    // Initial active session observation must NOT trigger unarchive.
    dp.put_session(
        "ws-1",
        make_meta("s1", "m1", Some("native-1"), false, false),
    );
    runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    assert!(acp.calls().is_empty());

    // Transition active -> archived triggers native archive once.
    dp.put_session("ws-1", make_meta("s1", "m1", Some("native-1"), true, false));
    runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    wait_for_calls(&acp, 1).await;
    assert_eq!(acp.calls(), vec![("native-1".to_string(), true)]);

    // Repeated Meta scan while still archived must not re-fire.
    runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    assert_eq!(acp.calls(), vec![("native-1".to_string(), true)]);

    // Transition archived -> active triggers native unarchive.
    dp.put_session(
        "ws-1",
        make_meta("s1", "m1", Some("native-1"), false, false),
    );
    runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    wait_for_calls(&acp, 2).await;
    assert_eq!(
        acp.calls(),
        vec![
            ("native-1".to_string(), true),
            ("native-1".to_string(), false)
        ]
    );

    runner.shutdown().await;
}

#[tokio::test]
async fn native_archive_skips_deleted_foreign_missing_id_and_recovers_after_failure() {
    let (runner, dp, acp) = build_runner();
    let ws = WorkspaceId("ws-1".to_string());

    // Missing native session id -> skipped.
    dp.put_session("ws-1", make_meta("s-no-id", "m1", None, true, false));
    assert_eq!(
        runner
            .sync_native_session_archive(&ws, "s-no-id", true)
            .await,
        None
    );

    // Deleted session -> skipped.
    dp.put_session("ws-1", make_meta("s-del", "m1", Some("n-del"), true, true));
    assert_eq!(
        runner.sync_native_session_archive(&ws, "s-del", true).await,
        None
    );

    // Foreign machine session -> skipped.
    dp.put_session(
        "ws-1",
        make_meta("s-foreign", "m2", Some("n-for"), true, false),
    );
    assert_eq!(
        runner
            .sync_native_session_archive(&ws, "s-foreign", true)
            .await,
        None
    );
    assert!(acp.calls().is_empty());

    // Unsupported provider outcome is returned cleanly without error.
    dp.put_session("ws-1", make_meta("s-unsup", "m1", Some("n-u"), true, false));
    *acp.next_result.lock() = Some(Ok(AcpSessionArchiveOutcome::Unsupported));
    assert_eq!(
        runner
            .sync_native_session_archive(&ws, "s-unsup", true)
            .await,
        Some(AcpSessionArchiveOutcome::Unsupported)
    );

    // Provider error does not panic or block subsequent restore sync.
    *acp.next_result.lock() = Some(Err(PortError::new(
        PortErrorKind::Unavailable,
        "provider offline",
    )));
    assert_eq!(
        runner
            .sync_native_session_archive(&ws, "s-unsup", true)
            .await,
        None
    );
    dp.put_session(
        "ws-1",
        make_meta("s-unsup", "m1", Some("n-u"), false, false),
    );
    assert_eq!(
        runner
            .sync_native_session_archive(&ws, "s-unsup", false)
            .await,
        Some(AcpSessionArchiveOutcome::Native)
    );

    runner.shutdown().await;
}
