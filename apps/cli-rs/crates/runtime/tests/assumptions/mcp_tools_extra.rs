use super::*;
use crate::support::UnresolvedArtifacts;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService as _, McpOrchestrationOutcome,
    McpSessionManageAction, McpStructuredError, parse_lody_agent_role_call,
    parse_lody_mcp_configure_call, parse_lody_operation_cancel_call,
    parse_lody_session_create_options_call, parse_lody_session_manage_call,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LocalProjectGitSummary, LocalProjectId, LocalProjectRecord,
    MachineId, OperationItemRecord, OperationItemStatus, OperationKind, OperationState, PortResult,
    ProjectStorePort, SequentialIdGenerator, StoredOperationRecord, UserId, VirtualClock,
    WorkspaceId, WorktreeLease, WorktreePort,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct ExtraTestProjects {
    projects: Mutex<Vec<LocalProjectRecord>>,
}
impl ExtraTestProjects {
    fn new(projects: Vec<LocalProjectRecord>) -> Self {
        Self {
            projects: Mutex::new(projects),
        }
    }
}
impl ProjectStorePort for ExtraTestProjects {
    fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(ExtraTestProjects {
            projects: Mutex::new(self.projects.lock().expect("projects").clone()),
        }))
    }
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_reg".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self
            .projects
            .lock()
            .expect("projects")
            .iter()
            .find(|p| &p.project_id == id)
            .cloned())
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self.projects.lock().expect("projects").clone())
    }
}

struct ExtraGitWorktree;
impl WorktreePort for ExtraGitWorktree {
    fn supports_git_worktree(&self) -> bool {
        true
    }
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name: format!("session/{}", session_id.0),
            base_branch: base_branch.map(ToOwned::to_owned),
            worktree_path: project_root.join("wt").join(&session_id.0),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
    fn inspect_git_summary(&self, root: &Path) -> LocalProjectGitSummary {
        if root == Path::new("/tmp/extra-git-proj") {
            LocalProjectGitSummary {
                git: true,
                current_branch: Some("feat/d20".to_string()),
                default_branch: Some("main".to_string()),
                github_repo_full_name: Some("lodyai/lody".to_string()),
                remote_repo: None,
                unmatched_remote_host: None,
            }
        } else {
            LocalProjectGitSummary::non_git()
        }
    }
}

#[derive(Default)]
struct ExtraOpInbox {
    inner: MemoryInbox,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
}
impl ExtraOpInbox {
    fn insert_op(&self, op: StoredOperationRecord) {
        self.ops.lock().expect("ops").insert(
            (op.requester_session_id.clone(), op.operation_id.clone()),
            op,
        );
    }
}
impl InboxStorePort for ExtraOpInbox {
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
    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        self.inner.is_input_ended(ws, sid, tid)
    }
    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        self.inner.input_presence(ws, sid, tid)
    }
    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        self.inner.set_inbox_paused(ws, sid, paused)
    }
    fn get_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) -> PortResult<Option<StoredOperationRecord>> {
        Ok(self
            .ops
            .lock()
            .expect("ops")
            .get(&(requester_session_id.to_string(), operation_id.to_string()))
            .cloned())
    }
    fn cancel_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        now_ms: i64,
    ) -> PortResult<Option<(StoredOperationRecord, bool)>> {
        let mut ops = self.ops.lock().expect("ops");
        let Some(op) = ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
        else {
            return Ok(None);
        };
        if op.state == OperationState::Finished {
            return Ok(Some((op.clone(), false)));
        }
        let items: Vec<Value> = op
            .items
            .iter()
            .map(OperationItemRecord::to_public_json)
            .collect();
        let completion = if items.is_empty() {
            json!({ "type": "cancelled" })
        } else {
            json!({ "type": "cancelled", "partial": { "items": items } })
        };
        op.state = OperationState::Finished;
        op.completion_json = Some(completion.to_string());
        op.finished_at = Some(format!("t-{now_ms}"));
        Ok(Some((op.clone(), true)))
    }
    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_inbox(ws)
    }
}

fn build_extra_runtime(
    machine_id: &str,
    now_ms: u64,
    projects: Arc<dyn ProjectStorePort>,
    inbox: Arc<ExtraOpInbox>,
) -> (DaemonRuntime, Arc<LoroEngineHub>) {
    let mid = MachineId(machine_id.to_string());
    let clock = Arc::new(VirtualClock::new(now_ms));
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: PathBuf::from("/tmp/lody-extra-test"),
            shell_command: ("sh".to_string(), vec!["-c".to_string()]),
            engine,
            history: Arc::new(MemoryHistory::default()),
            inbox,
            projects,
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(UnresolvedArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            worktree: Arc::new(ExtraGitWorktree),
            clock,
            ids: Arc::new(SequentialIdGenerator::new(1)),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, hub)
}

fn seed_extra_machine(hub: &LoroEngineHub, ws: &WorkspaceId, mid: &str, name: &str, owner: &str) {
    let room = format!("machine-{mid}");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &room], &json!(true)),
            (
                &["m", &room],
                &json!({
                    "id": mid,
                    "name": name,
                    "ownerUserId": owner,
                    "hostType": "user",
                    "cliVersion": "0.120.0",
                    "os": "darwin",
                    "protocolCapabilities": {},
                }),
            ),
        ],
    )
    .expect("seed machine");
}

fn seed_extra_session(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    fields_in: Vec<(&str, Value)>,
) {
    let room = format!("session-{sid}");
    hub.flock_put_batch(ws, &DataPlaneRoom::Meta, &[(&["e", &room], &json!(true))])
        .expect("seed session alive");
    let mut fields = BTreeMap::new();
    for (k, v) in fields_in {
        fields.insert(k.to_string(), v);
    }
    hub.update_loro_session_meta_fields(ws, sid, &fields)
        .expect("seed session fields");
}

fn seed_extra_agent_config(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    cid: &str,
    name: &str,
) {
    let mf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.flock_put_batch(
        ws,
        &mf,
        &[(
            &["agentConfig", cid],
            &json!({
                "id": cid,
                "name": name,
                "machineId": mid,
                "cliType": "builtin",
                "agentType": "claude",
                "env": {},
            }),
        )],
    )
    .expect("seed agent config");
}

fn extra_agent_caller(ws: &WorkspaceId, sid: &str, mid: &str, uid: &str) -> VerifiedPrincipal {
    VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId(sid.to_string()),
        machine_id: MachineId(mid.to_string()),
        account_id: Some(UserId(uid.to_string())),
    }
}

fn unwrap_orch_json(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
        other => panic!("expected McpOrchestration Json, got {other:?}"),
    }
}

fn unwrap_orch_err(resp: AppResponse) -> McpStructuredError {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => error,
        other => panic!("expected McpOrchestration Error, got {other:?}"),
    }
}

#[test]
fn mcp_create_options_and_configure_server_contracts() {
    let ws = WorkspaceId("ws-extra-1".to_string());
    let mid = "m-extra-1";
    let projects = Arc::new(ExtraTestProjects::new(vec![LocalProjectRecord {
        project_id: LocalProjectId("proj-git".to_string()),
        name: "Lody Repo".to_string(),
        root_path: PathBuf::from("/tmp/extra-git-proj"),
        git_summary: None,
    }]));
    let inbox = Arc::new(ExtraOpInbox::default());
    let (runtime, hub) = build_extra_runtime(mid, 1_760_000_000_000, projects, inbox);
    seed_extra_machine(&hub, &ws, mid, "Local Host", "user-1");
    seed_extra_agent_config(&hub, &ws, mid, "cfg-default", "Claude Default");
    seed_extra_agent_config(&hub, &ws, mid, "cfg-codex", "Codex Review");
    seed_extra_session(
        &hub,
        &ws,
        "sess-inv",
        vec![
            ("machineId", json!(mid)),
            ("ownerUserId", json!("user-1")),
            ("agentConfigId", json!("cfg-default")),
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("branchName", json!("feat/d20")),
            ("baseBranch", json!("main")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj-git" }),
            ),
            (
                "pullRequests",
                json!([
                    { "url": "https://github.com/lodyai/lody/pull/10", "status": "open" },
                    { "url": "https://github.com/lodyai/lody/pull/9", "status": "merged" }
                ]),
            ),
        ],
    );

    let caller = extra_agent_caller(&ws, "sess-inv", mid, "user-1");
    let opts_req = parse_lody_session_create_options_call(
        ws.clone(),
        SessionId("sess-inv".to_string()),
        &json!({ "agentConfigQuery": "Codex", "localProjectQuery": "Lody" }),
    )
    .expect("parse create options");
    let opts = unwrap_orch_json(
        runtime
            .query(&caller, AppQuery::McpSessionCreateOptions { req: opts_req })
            .expect("query create options"),
    );
    assert_eq!(opts["ok"], true);
    assert_eq!(opts["defaultMachineId"], mid);
    assert_eq!(opts["defaultAgentConfigId"], "cfg-default");
    assert_eq!(opts["current"]["git"]["branchName"], "feat/d20");
    assert_eq!(
        opts["current"]["workContext"],
        json!({ "kind": "local", "projectId": "proj-git" })
    );
    assert_eq!(
        opts["current"]["git"]["pullRequests"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(opts["agentConfigs"].as_array().unwrap().len(), 1);
    assert_eq!(opts["agentConfigs"][0]["id"], "cfg-codex");
    assert_eq!(opts["localProjects"][0]["isGit"], true);
    assert_eq!(opts["localProjects"][0]["defaultBranch"], "main");
    assert_eq!(opts["githubRepos"]["queryRequired"], true);

    // lody_mcp_configure saves disabled-by-default and blocks case-insensitive duplicate names.
    let cfg_req = parse_lody_mcp_configure_call(
        ws.clone(),
        SessionId("sess-inv".to_string()),
        &json!({
            "name": "Linear",
            "description": "Issue sync",
            "connection": {
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", "@linear/mcp"],
                "env": { "LINEAR_KEY": "${LINEAR_KEY}" },
                "envPassthrough": ["HOME"]
            }
        }),
    )
    .expect("parse configure");
    let created = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpConfigureServer { req: cfg_req })
            .expect("configure mcp server"),
    );
    assert_eq!(created["ok"], true);
    assert_eq!(created["server"]["enabledByDefault"], false);
    assert_eq!(created["server"]["transport"], "stdio");

    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    let stored = DataPlaneSyncPort::flock_scan_prefix(&*hub, &ws, &wf_room, &["mcpServer"])
        .expect("scan mcpServer");
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].1["enabledByDefault"], false);
    assert_eq!(
        stored[0].1["connection"]["env"]["LINEAR_KEY"],
        "${LINEAR_KEY}"
    );

    let dup_req = parse_lody_mcp_configure_call(
        ws,
        SessionId("sess-inv".to_string()),
        &json!({
            "name": "  linear  ",
            "connection": { "transport": "http", "url": "https://example.com/mcp" }
        }),
    )
    .expect("parse dup configure");
    let dup_err = unwrap_orch_err(
        runtime
            .execute(&caller, AppCommand::McpConfigureServer { req: dup_req })
            .expect("dup execute"),
    );
    assert_eq!(dup_err.code, "COMMAND_REJECTED");
}

#[test]
fn mcp_agent_role_proposal_writes_idempotent_system_notice_and_guards_ownership() {
    let ws = WorkspaceId("ws-extra-role".to_string());
    let mid = "m-extra-role";
    let projects = Arc::new(ExtraTestProjects::new(Vec::new()));
    let inbox = Arc::new(ExtraOpInbox::default());
    let (runtime, hub) = build_extra_runtime(mid, 1_760_000_000_000, projects, inbox);
    seed_extra_machine(&hub, &ws, mid, "Role Host", "user-1");
    seed_extra_agent_config(&hub, &ws, mid, "cfg-1", "Claude");
    seed_extra_session(
        &hub,
        &ws,
        "sess-role",
        vec![("machineId", json!(mid)), ("ownerUserId", json!("user-1"))],
    );
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    hub.flock_put_batch(
        &ws,
        &wf_room,
        &[(
            &["agentRole", "role-other"],
            &json!({
                "id": "role-other",
                "name": "Other Role",
                "visibility": "workspace",
                "ownerUserId": "user-2",
                "machineId": mid,
                "agentConfigId": "cfg-1",
            }),
        )],
    )
    .expect("seed foreign role");

    let caller = extra_agent_caller(&ws, "sess-role", mid, "user-1");
    let create_req = parse_lody_agent_role_call(
        ws.clone(),
        SessionId("sess-role".to_string()),
        &json!({
            "action": "create",
            "arguments": {
                "requestId": "req-role-1",
                "name": "Security Auditor",
                "machineId": mid,
                "agentConfigId": "cfg-1",
                "promptPrefix": "Inspect auth boundaries."
            }
        }),
    )
    .expect("parse role create");
    let first = unwrap_orch_json(
        runtime
            .execute(
                &caller,
                AppCommand::McpAgentRolePropose {
                    req: create_req.clone(),
                },
            )
            .expect("create role proposal"),
    );
    assert_eq!(first["pending"], true);
    let proposed_role_id = first["roleId"].as_str().expect("roleId").to_string();

    let doc = hub
        .read_session_doc_snapshot_fields(&ws, "sess-role")
        .expect("read doc")
        .expect("doc exists");
    let notices: Vec<&Value> = doc
        .history
        .iter()
        .filter(|e| e["id"] == "agent-role-proposal-req-role-1")
        .collect();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0]["items"][0]["type"], "system_notice");
    assert_eq!(notices[0]["items"][0]["name"], "agent_role_proposal");

    // Replaying identical requestId + command is idempotent.
    let replay = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpAgentRolePropose { req: create_req })
            .expect("replay role proposal"),
    );
    assert_eq!(replay["pending"], true);
    assert_eq!(replay["roleId"], proposed_role_id);

    // Same requestId with different payload conflicts.
    let conflict_req = parse_lody_agent_role_call(
        ws.clone(),
        SessionId("sess-role".to_string()),
        &json!({
            "action": "create",
            "arguments": {
                "requestId": "req-role-1",
                "name": "Different Name",
                "machineId": mid,
                "agentConfigId": "cfg-1"
            }
        }),
    )
    .expect("parse conflict");
    let conflict_err = unwrap_orch_err(
        runtime
            .execute(
                &caller,
                AppCommand::McpAgentRolePropose { req: conflict_req },
            )
            .expect("conflict execute"),
    );
    assert_eq!(conflict_err.code, "CONFLICT");

    // Non-owner role update is rejected.
    let foreign_update = parse_lody_agent_role_call(
        ws,
        SessionId("sess-role".to_string()),
        &json!({
            "action": "update",
            "arguments": {
                "requestId": "req-role-2",
                "roleId": "role-other",
                "patch": { "name": "Hijack" }
            }
        }),
    )
    .expect("parse foreign update");
    let denied = unwrap_orch_err(
        runtime
            .execute(
                &caller,
                AppCommand::McpAgentRolePropose {
                    req: foreign_update,
                },
            )
            .expect("foreign update execute"),
    );
    assert_eq!(denied.code, "SESSION_PERMISSION_DENIED");
}

#[test]
fn mcp_session_manage_and_operation_cancel_contracts() {
    let ws = WorkspaceId("ws-extra-manage".to_string());
    let mid = "m-extra-manage";
    let projects = Arc::new(ExtraTestProjects::new(Vec::new()));
    let inbox = Arc::new(ExtraOpInbox::default());
    inbox.insert_op(StoredOperationRecord {
        workspace_id: ws.0.clone(),
        owner_machine_id: mid.to_string(),
        requester_session_id: "sess-root".to_string(),
        requester_user_id: "user-1".to_string(),
        operation_id: "op-active-1".to_string(),
        kind: OperationKind::SessionChat,
        fingerprint: "fp".to_string(),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at: "2026-12-01T00:00:00.000Z".to_string(),
        deadline_at: "2026-12-01T12:00:00.000Z".to_string(),
        state: OperationState::Active,
        items: vec![OperationItemRecord {
            index: 0,
            key: "k0".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some("sess-target".to_string()),
            user_turn_id: None,
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone: false,
            input_durable: false,
        }],
        completion_json: None,
        finished_at: None,
    });
    let (runtime, hub) = build_extra_runtime(mid, 1_760_000_005_000, projects, inbox);
    seed_extra_machine(&hub, &ws, mid, "Manage Host", "user-1");
    seed_extra_session(
        &hub,
        &ws,
        "sess-root",
        vec![
            ("machineId", json!(mid)),
            ("ownerUserId", json!("user-1")),
            ("createdAt", json!(1_760_000_000_000_i64)),
            ("lastActivityAt", json!(1_760_000_002_000_i64)),
        ],
    );
    seed_extra_session(
        &hub,
        &ws,
        "sess-target",
        vec![
            ("machineId", json!(mid)),
            ("ownerUserId", json!("user-1")),
            ("createdAt", json!(1_760_000_000_000_i64)),
        ],
    );
    seed_extra_session(
        &hub,
        &ws,
        "sess-tab",
        vec![
            ("machineId", json!(mid)),
            ("ownerUserId", json!("user-1")),
            ("parentSessionId", json!("sess-target")),
        ],
    );

    let caller = extra_agent_caller(&ws, "sess-root", mid, "user-1");

    // 1. lody_operation_cancel cancels active op & replays idempotently.
    let cancel_req = parse_lody_operation_cancel_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "operationId": "op-active-1" }),
    )
    .expect("parse op cancel");
    let cancelled = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpOperationCancel { req: cancel_req })
            .expect("cancel op"),
    );
    assert_eq!(cancelled["state"], "finished");
    assert_eq!(cancelled["completion"]["type"], "cancelled");

    // 2. rename updates Loro meta title.
    let rename_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "rename", "arguments": { "title": "Renamed Root" } }),
    )
    .expect("parse rename");
    let renamed = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: rename_req })
            .expect("rename"),
    );
    assert_eq!(renamed["title"], "Renamed Root");
    assert_eq!(
        hub.read_session_meta_fields_map(&ws, "sess-root")
            .unwrap()
            .unwrap()
            .get("title")
            .and_then(Value::as_str),
        Some("Renamed Root")
    );

    // 3. set_parent attaches sess-target -> sess-root, rejects attaching sess-root -> sess-target (cycle).
    let attach_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({
            "action": "set_parent",
            "arguments": { "sessionId": "sess-target", "parentConversationId": "sess-root" }
        }),
    )
    .expect("parse set_parent");
    let attached = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: attach_req })
            .expect("attach"),
    );
    assert_eq!(attached["parentConversationId"], "sess-root");

    let cycle_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({
            "action": "set_parent",
            "arguments": { "sessionId": "sess-root", "parentConversationId": "sess-target" }
        }),
    )
    .expect("parse cycle");
    let cycle_err = unwrap_orch_err(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: cycle_req })
            .expect("cycle execute"),
    );
    assert_eq!(cycle_err.code, "COMMAND_REJECTED");

    // Detaching with parentConversationId: null must persist explicit null (not delete the key).
    let detach_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({
            "action": "set_parent",
            "arguments": { "sessionId": "sess-target", "parentConversationId": null }
        }),
    )
    .expect("parse detach set_parent");
    let detached = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: detach_req })
            .expect("detach"),
    );
    assert_eq!(detached["parentConversationId"], Value::Null);
    let detached_meta = hub
        .read_session_meta_fields_map(&ws, "sess-target")
        .expect("read detached meta")
        .expect("detached meta present");
    assert_eq!(
        detached_meta.get("parentConversationId"),
        Some(&Value::Null),
        "set_parent(null) must persist parentConversationId: null rather than deleting the key"
    );

    // 4. settle sets settledAt >= now_ms and rejects child tabs.
    let settle_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "settle", "arguments": {} }),
    )
    .expect("parse settle");
    let settled = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: settle_req })
            .expect("settle"),
    );
    assert_eq!(settled["settledAt"], 1_760_000_005_000_i64);

    // 5. pr_link / pr_list / pr_unlink round-trip on invoking session.
    let pr_url = "https://github.com/LodyAI/lody/pull/42/files";
    let link_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "pr_link", "arguments": { "url": pr_url } }),
    )
    .expect("parse pr_link");
    let linked = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: link_req })
            .expect("pr_link"),
    );
    assert_eq!(linked["linked"], true);
    assert_eq!(linked["url"], "https://github.com/LodyAI/lody/pull/42");

    let list_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "pr_list", "arguments": {} }),
    )
    .expect("parse pr_list");
    let listed = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: list_req })
            .expect("pr_list"),
    );
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
    assert_eq!(listed["items"][0]["source"], "agent");

    let unlink_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "pr_unlink", "arguments": { "url": pr_url } }),
    )
    .expect("parse pr_unlink");
    let unlinked = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: unlink_req })
            .expect("pr_unlink"),
    );
    assert_eq!(unlinked["unlinked"], true);

    let list_after_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "pr_list", "arguments": {} }),
    )
    .expect("parse pr_list after");
    let listed_after = unwrap_orch_json(
        runtime
            .execute(
                &caller,
                AppCommand::McpSessionManage {
                    req: list_after_req,
                },
            )
            .expect("pr_list after"),
    );
    assert_eq!(listed_after["items"], json!([]));

    // 6. share validates required inputs and parses requestId/purpose/sessionIds.
    let bad_share = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "share", "arguments": {} }),
    )
    .expect_err("share missing requestId/purpose must be rejected");
    assert_eq!(bad_share.code, "INVALID_INPUT");

    let share_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "share", "arguments": { "requestId": "req-share-1", "purpose": "review" } }),
    )
    .expect("share should parse cleanly");
    assert_eq!(
        share_req.action,
        McpSessionManageAction::Share {
            request_id: "req-share-1".to_string(),
            purpose: "review".to_string(),
            session_ids: vec!["sess-root".to_string()],
        }
    );

    let wrong_caller = extra_agent_caller(&ws, "sess-root", mid, "user-wrong");
    let mismatch_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "rename", "arguments": { "title": "Unauthorized" } }),
    )
    .expect("parse unauthorized rename");
    let mismatch_err = unwrap_orch_err(
        runtime
            .execute(
                &wrong_caller,
                AppCommand::McpSessionManage { req: mismatch_req },
            )
            .expect("unauthorized caller rejected"),
    );
    assert_eq!(mismatch_err.code, "SESSION_PERMISSION_DENIED");
    assert!(
        mismatch_err
            .message
            .contains("MCP caller account does not match invoking session owner")
    );

    // 7. archive cascades to child tabs (sess-tab under sess-target).
    let target = "sess-target";
    let latest = json!(1_760_000_009_000_i64);
    let url = "https://github.com/org/repo/pull/1";
    let pr = |status: &str| ("pullRequests", json!([{"url":url,"status":status}]));
    let message = json!(1_760_000_008_000_i64);
    let later = json!(1_760_000_006_000_i64);
    let active = json!({"status":"active"});
    let permission = json!({"type": "requestPermission"});
    for (id, parent, extra) in [
        ("idle", "sess-tab", ("snoozedUntil", json!(1))),
        ("done", "idle", ("settledAt", json!(50))),
        ("leaf", "done", ("lastMessageAt", message.clone())),
        ("busy", target, ("status", permission)),
        ("open", target, pr("open")),
        ("draft", target, pr("draft")),
        ("later", target, ("snoozedUntil", later)),
        ("detached", target, ("parentConversationId", Value::Null)),
        ("foreign", target, ("ownerUserId", json!("user-2"))),
        ("group", target, ("settledAt", json!(10))),
        ("group-tab", "group", ("latestGoal", active)),
        ("protected", "group-tab", ("createdAt", json!(1))),
        ("idle-tab", "idle", ("lastMessageAt", latest.clone())),
        ("from-idle", "idle-tab", ("userId", json!("user-1"))),
        ("queue", target, ("queuedCount", json!(1))),
        ("blocked", "busy", ("createdAt", json!(1))),
    ] {
        let edge = if id.ends_with("-tab") {
            "parentSessionId"
        } else {
            "openedBySessionId"
        };
        seed_extra_session(
            &hub,
            &ws,
            id,
            vec![
                ("machineId", json!(mid)),
                ("ownerUserId", json!("user-1")),
                ("createdAt", json!(1)),
                (edge, json!(parent)),
                extra,
            ],
        );
    }
    let archive_req = parse_lody_session_manage_call(
        ws.clone(),
        SessionId("sess-root".to_string()),
        &json!({ "action": "archive", "arguments": { "sessionId": "sess-target" } }),
    )
    .expect("parse archive");
    let archived = unwrap_orch_json(
        runtime
            .execute(&caller, AppCommand::McpSessionManage { req: archive_req })
            .expect("archive"),
    );
    assert_eq!(archived["archivedChildSessionIds"], json!(["sess-tab"]));
    let fields = |id| hub.read_session_meta_fields_map(&ws, id).unwrap().unwrap();
    assert_eq!(fields("idle")["settledAt"], latest);
    assert_eq!(
        fields("from-idle")["settledAt"],
        json!(1_760_000_005_000_i64)
    );
    assert_eq!(fields("group")["settledAt"], json!(10));
    assert_ne!(fields("idle").get("isArchived"), Some(&json!(true)));
    assert!(
        fields("idle")
            .get("snoozedUntil")
            .is_none_or(Value::is_null)
    );
    assert_eq!(fields("done")["settledAt"], json!(50));
    assert_eq!(fields("leaf")["settledAt"], message);
    let protected = ["busy", "open", "later", "detached", "queue", "blocked"];
    for id in protected
        .into_iter()
        .chain(["protected", "foreign", "draft", "idle-tab"])
    {
        assert!(!fields(id).contains_key("settledAt"), "{id}");
    }
    assert!(
        DataPlaneSyncPort::read_session_meta_entry(&*hub, &ws, "sess-target")
            .expect("read target meta")
            .expect("target meta exists")
            .is_archived
    );
    assert!(
        DataPlaneSyncPort::read_session_meta_entry(&*hub, &ws, "sess-tab")
            .expect("read tab meta")
            .expect("tab meta exists")
            .is_archived
    );

    for (sid, field, parent) in [
        ("ipc-root", "parentConversationId", Value::Null),
        ("ipc-tab", "parentSessionId", json!("ipc-root")),
        ("ipc-worker", "openedBySessionId", json!("ipc-tab")),
    ] {
        seed_extra_session(
            &hub,
            &ws,
            sid,
            vec![
                ("machineId", json!(mid)),
                ("userId", json!("user-1")),
                (field, parent),
            ],
        );
    }
    runtime
        .execute(
            &VerifiedPrincipal::LocalHost {
                caller_pid: Some(1),
                account_id: None,
            },
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: SessionId("ipc-root".into()),
            },
        )
        .expect("IPC archive");
    assert_eq!(fields("ipc-tab")["isArchived"], json!(true));
    assert_eq!(
        fields("ipc-worker")["settledAt"],
        json!(1_760_000_005_000_i64)
    );
    assert_ne!(fields("ipc-worker").get("isArchived"), Some(&json!(true)));
}
