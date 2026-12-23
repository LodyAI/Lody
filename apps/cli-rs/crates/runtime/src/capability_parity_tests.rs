use crate::machine_agent_config::{control_machine_agent_config, list_dsh_providers};
use crate::{DaemonDependencies, DaemonRuntime, SystemClock};
use lody_app::{ApplicationService as _, PortError, PortResult};
use lody_engine::{
    EngineScheduleRepo, FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore,
};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpPromptBlock, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
    AdmittedTurnInput, ArtifactRegistryPort, AutomationMatchResult, AutomationRegistrationInput,
    AutomationStorePort, AutomationWaitCompletion, AutomationWorkspaceScope, DataPlaneSyncPort,
    InboxStorePort, InstalledArtifact, LocalMachineRegistration, MachineHostType, MachineId,
    ManagedArtifactSource, PtyPort, SequentialIdGenerator, SessionId, StaticMachineIdentity,
    StorageLeaseMode, SubmissionStage, TurnId, UnavailableAutomationSandbox,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailableScheduleLedger, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

struct DisabledAgentAndInbox;

impl InboxStorePort for DisabledAgentAndInbox {
    fn store_name(&self) -> &'static str {
        "disabled"
    }
    fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        Err(PortError::capability_unavailable("inbox"))
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        Ok(None)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("inbox"))
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Err(PortError::capability_unavailable("inbox"))
    }
}

impl ArtifactRegistryPort for DisabledAgentAndInbox {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::capability_unavailable("artifacts"))
    }
}

impl AcpLauncherPort for DisabledAgentAndInbox {
    fn max_concurrent_starts(&self) -> usize {
        1
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::capability_unavailable("acp"))
    }
}

fn build_test_runtime(
    dir: &Path,
    machine_id: &str,
    ws_id: &str,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    Arc<SqliteAutomationStore>,
) {
    let machine = MachineId(machine_id.to_string());
    let ws = WorkspaceId(ws_id.to_string());
    let hub = LoroEngineHub::open_dir(dir, machine.clone()).expect("open hub");
    let pty = Arc::new(crate::pty::PortablePtyManager::new());
    let automation_store = Arc::new(SqliteAutomationStore::new(SqliteDataLayout::new(
        dir.to_path_buf(),
    )));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: machine.clone(),
            identity: Arc::new(StaticMachineIdentity(machine)),
            default_cwd: dir.to_path_buf(),
            shell_command: ("/bin/sh".into(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
            inbox: Arc::new(DisabledAgentAndInbox),
            projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), ws)),
            schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&hub))),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&automation_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(LocalTurnDiffStore::new(dir)),
            artifacts: Arc::new(DisabledAgentAndInbox),
            acp: Arc::new(DisabledAgentAndInbox),
            pty: Arc::clone(&pty) as Arc<dyn PtyPort>,
            worktree: Arc::new(GitWorktreeManager::new(dir)),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_secs(2),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_data_dir(dir.to_path_buf());
    (runtime, hub, automation_store)
}

#[test]
fn machine_dsh_providers_lists_sorted_local_builtin_deepseek_configs_and_antigravity_skip_permissions()
 {
    let dir = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("local".to_string());
    let (runtime, _hub, _store) = build_test_runtime(dir.path(), "m-parity", &ws.0);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local".to_string())),
    };

    for (idx, (id, name, agent_type, overrides)) in [
        ("dsh-b", "Zeta DeepSeek", "deepseek", None),
        ("dsh-a", "Alpha DeepSeek", "deepseek", None),
        ("claude-1", "Claude Main", "claude", None),
        (
            "agy-1",
            "Antigravity Fast",
            "antigravity",
            Some(json!({ "antigravitySkipPermissions": true })),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let mut cfg = json!({
            "id": id,
            "name": name,
            "machineId": "m-parity",
            "cliType": "builtin",
            "agentType": agent_type,
            "env": {},
        });
        if let Some(ov) = overrides {
            cfg["runtimeOverrides"] = ov;
        }
        let saved = control_machine_agent_config(
            &runtime,
            &caller,
            &ws,
            json!({
                "action": "save",
                "operationId": format!("00000000-0000-4000-8000-00000000000{}", idx + 1),
                "expectedRevision": null,
                "config": cfg,
            }),
        )
        .unwrap();
        assert_eq!(saved["ok"], true, "save {id} failed: {saved}");
    }

    // 1. machine/dsh-providers returns ONLY builtin deepseek configs sorted by (name, id).
    let providers = list_dsh_providers(&runtime, Some(&ws)).unwrap();
    assert_eq!(
        providers,
        vec![
            ("dsh-a".to_string(), "Alpha DeepSeek".to_string()),
            ("dsh-b".to_string(), "Zeta DeepSeek".to_string()),
        ]
    );
    assert_eq!(
        runtime.list_dsh_providers(&caller, Some(&ws)).unwrap(),
        providers
    );

    // 2. antigravitySkipPermissions persisted cleanly in list output.
    let listed =
        control_machine_agent_config(&runtime, &caller, &ws, json!({ "action": "list" })).unwrap();
    let agy = listed["configs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "agy-1")
        .expect("antigravity config listed");
    assert_eq!(agy["runtimeOverrides"]["antigravitySkipPermissions"], true);

    // 3. magpieImport setup=true is still rejected (so magpieImport must NOT be advertised).
    let setup_resp = control_machine_agent_config(
        &runtime,
        &caller,
        &ws,
        json!({
            "action": "save",
            "operationId": "00000000-0000-4000-8000-000000000099",
            "expectedRevision": null,
            "setup": true,
            "config": {
                "id": "magpie-1",
                "name": "Magpie",
                "machineId": "m-parity",
                "cliType": "builtin",
                "agentType": "claude",
                "env": {},
            },
        }),
    )
    .unwrap();
    assert_eq!(setup_resp["ok"], false);
    assert_eq!(setup_resp["code"], "unavailable");
}

#[test]
fn public_wait_json_omits_null_continuation_reason_for_electron_schema() {
    let dir = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-auto".to_string());
    let sid = SessionId("sess-1".to_string());
    let uid = UserId("u-1".to_string());
    let scope = AutomationWorkspaceScope {
        machine_id: MachineId("m-auto".to_string()),
        workspace_id: ws.clone(),
    };
    let (runtime, _hub, store) = build_test_runtime(dir.path(), "m-auto", &ws.0);

    let wait = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "export default () => ({ ready: true })".to_string(),
                key: None,
                reason: Some("wait for CI".to_string()),
                interval_ms: 30_000,
                expires_at: None,
            },
            1_000,
        )
        .unwrap();
    let _claimed = store.claim_wait(&scope, &wait.id, 1_100).unwrap();
    let _receipt = store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait.id.clone(),
                now_ms: 1_200,
                reads: Vec::new(),
                evidence: Vec::new(),
            },
            &AutomationMatchResult {
                resume_text: "CI green".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .expect("matched receipt created");
    let matched_wait = store.get_wait(&scope, &wait.id).unwrap().unwrap();

    let out = runtime.public_wait_json(&scope, &matched_wait).unwrap();
    let cont = out["continuation"]
        .as_object()
        .expect("continuation object");
    assert!(cont["state"].is_string());
    assert!(
        !cont.contains_key("reason"),
        "None continuation.reason must be omitted (not null) for Electron Zod schema: {out}"
    );
    assert!(cont["turnId"].is_string());
    assert!(cont["retryAt"].is_number());
    assert!(!out.as_object().unwrap().contains_key("expiresAt"));
}

#[test]
fn machine_protocol_capabilities_advertise_verified_parity_and_e2ee_fork_only_when_encrypted() {
    let hub = LoroEngineHub::in_memory(MachineId("m-caps".to_string()));
    let plain_ws = WorkspaceId("ws-plain".to_string());
    let e2ee_ws = WorkspaceId("ws-e2ee".to_string());
    hub.configure_workspace_e2ee(&e2ee_ws, [0xaa; 32], [0xbb; 32], &[])
        .unwrap();

    let reg = LocalMachineRegistration {
        machine_id: "m-caps".to_string(),
        owner_user_id: "u-1".to_string(),
        host_type: MachineHostType::default(),
        cli_version: "0.121.0".to_string(),
        os: "darwin".to_string(),
        machine_name: "Test".to_string(),
    };
    hub.register_local_machine(&plain_ws, &reg).unwrap();
    hub.register_local_machine(&e2ee_ws, &reg).unwrap();

    let (_, plain_caps) = hub
        .read_e2ee_code_collab_v3_context(&plain_ws, "m-caps")
        .unwrap();
    let plain_caps = plain_caps.expect("plain capabilities");
    let (_, e2ee_caps) = hub
        .read_e2ee_code_collab_v3_context(&e2ee_ws, "m-caps")
        .unwrap();
    let e2ee_caps = e2ee_caps.expect("e2ee capabilities");

    for cap in [
        "antigravitySkipPermissions",
        "dshProviderIsolation",
        "inlineAttachments",
        "messageQuotes",
        "preparedSessionInput",
        "sessionInputAttachments",
        "subagentCancellation",
        "sessionAutomations",
    ] {
        assert_eq!(plain_caps[cap], 1, "plaintext must advertise {cap}=1");
        assert_eq!(e2ee_caps[cap], 1, "encrypted must advertise {cap}=1");
    }

    assert!(
        plain_caps.get("e2eeSessionFork").is_none(),
        "plaintext must not advertise e2eeSessionFork"
    );
    assert_eq!(
        e2ee_caps["e2eeSessionFork"], 1,
        "encrypted must advertise e2eeSessionFork=1"
    );

    for cap in ["providerSetup", "magpieImport"] {
        assert_eq!(plain_caps[cap], 1, "plaintext must advertise {cap}=1");
        assert!(
            e2ee_caps.get(cap).is_none(),
            "encrypted must not advertise {cap}"
        );
    }
}

#[test]
fn message_quote_span_delivers_quoted_text_and_inline_attachment_interleaves_at_span() {
    use crate::loro_prompt_references::{
        PreparedAttachmentSlot, try_interleave_inline_attachment_spans,
    };

    let quoted_text = "Check this:\n\n> Quoted line from assistant\n\nAnd see [img] here.";
    let raw_blocks = vec![json!({
        "type": "text",
        "text": quoted_text,
        "spans": [
            {
                "kind": "message_quote",
                "start": 13,
                "end": 41,
                "label": "Quote",
                "quoteVersion": 1
            },
            {
                "kind": "attachment",
                "start": 51,
                "end": 56,
                "label": "[img]",
                "target": "0"
            }
        ]
    })];
    let slots = vec![PreparedAttachmentSlot {
        primary_blocks: vec![AcpPromptBlock::Text {
            text: "<attachment-0/>".to_string(),
        }],
        repeat_blocks: vec![AcpPromptBlock::Text {
            text: "<attachment-0-ref/>".to_string(),
        }],
    }];
    let text_parts = vec![quoted_text.to_string()];
    let blocks = try_interleave_inline_attachment_spans(
        &raw_blocks,
        &slots,
        &[],
        &text_parts,
        quoted_text,
        quoted_text,
    )
    .expect("inline attachment interleaved alongside message_quote span");
    let rendered: Vec<&str> = blocks
        .iter()
        .filter_map(|b| match b {
            AcpPromptBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(rendered.len(), 3);
    assert!(rendered[0].contains("> Quoted line from assistant"));
    assert_eq!(rendered[1], "<attachment-0/>");
    assert_eq!(rendered[2], " here.");
}
