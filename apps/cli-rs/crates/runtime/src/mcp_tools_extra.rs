use crate::DaemonRuntime;
use crate::mcp_catalog::MachineEntry;
use crate::mcp_catalog_helpers::{
    DiscoveryAgentSummaryInput, ParsedAgentRole, agent_config_quota_reset_at, can_read_agent_role,
    matches_discovery_query, parse_agent_role, readable_acp_capability_for_config,
    summarize_discovery_agent,
};
use crate::mcp_session_orchestration::{
    err_resp, err_struct, has_collaboration_stopped, map_port_err, ok_json,
};
use crate::mcp_session_read_helpers::{
    NormalizedSessionMeta, format_iso_millis, non_empty_str, resolve_logical_parent_id,
    resolve_root_conversation_id,
};
use crate::project_ops;
use lody_app::{
    AppResponse, MAX_MCP_CATALOG_ENTRIES, McpAgentRoleProposalCommand, McpAgentRoleProposalRequest,
    McpConfigureConnection, McpConfigureServerRequest, McpOrchestrationOutcome,
    McpSessionCreateOptionsRequest, McpSessionManageAction, McpSessionManageRequest,
    McpStructuredError, normalize_agent_role_mention_slug,
};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation, PortResult, SessionId, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use url::Url;

const MAX_CREATE_OPTIONS_MATCHES: usize = 20;
const MAX_SESSION_PR_LINKS: usize = 32;
const WORKDIR_GIT_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1_500);
const MCP_CONFIGURE_SYNC_TIMEOUT_MS: u64 = 8_000;

#[derive(Debug, Clone, PartialEq, Eq)]
struct WorkdirGitStatus {
    branch_name: Option<String>,
    detached: bool,
    head_commit: Option<String>,
    remote_branch: Option<String>,
    ahead_count: Option<u64>,
    dirty: bool,
    dirty_file_count: usize,
}

/// Pure parser mirroring TS `parseGitStatusPorcelainV2Branch`.
fn parse_git_status_porcelain_v2_branch(stdout: &str) -> WorkdirGitStatus {
    let mut branch_name = None;
    let mut detached = false;
    let mut head_commit = None;
    let mut remote_branch = None;
    let mut ahead_count = None;
    let mut dirty_file_count = 0usize;

    for raw_line in stdout.split('\n') {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if line.starts_with("# ") {
            if let Some(oid) = line.strip_prefix("# branch.oid ").map(str::trim) {
                if !oid.is_empty() && oid != "(initial)" {
                    head_commit = Some(oid.chars().take(7).collect());
                }
            } else if let Some(head) = line.strip_prefix("# branch.head ").map(str::trim) {
                if head == "(detached)" {
                    detached = true;
                } else if !head.is_empty() {
                    branch_name = Some(head.to_string());
                }
            } else if let Some(upstream) = line.strip_prefix("# branch.upstream ").map(str::trim) {
                if !upstream.is_empty() {
                    remote_branch = Some(upstream.to_string());
                }
            } else if let Some(ab) = line.strip_prefix("# branch.ab ").map(str::trim)
                && let Some(ahead_part) = ab.strip_prefix('+').and_then(|s| s.split(' ').next())
                && let Ok(parsed) = ahead_part.parse::<u64>()
            {
                ahead_count = Some(parsed);
            }
            continue;
        }
        dirty_file_count += 1;
    }

    WorkdirGitStatus {
        branch_name,
        detached,
        head_commit,
        remote_branch,
        ahead_count,
        dirty: dirty_file_count > 0,
        dirty_file_count,
    }
}

async fn probe_workdir_git_status(workdir: &Path) -> Option<WorkdirGitStatus> {
    if !workdir.is_dir() {
        return None;
    }
    let output = tokio::time::timeout(
        WORKDIR_GIT_PROBE_TIMEOUT,
        tokio::process::Command::new("git")
            .args(["status", "--porcelain=v2", "--branch"])
            .current_dir(workdir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Some(parse_git_status_porcelain_v2_branch(&stdout))
}

fn mcp_outcome_err(err: McpStructuredError) -> AppResponse {
    AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error: err })
}

fn canonicalize_mcp_name(raw: &str) -> String {
    raw.trim().to_lowercase()
}

fn parse_github_pr_url_strict(raw: &str) -> Option<(String, String)> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https" || !parsed.host_str()?.eq_ignore_ascii_case("github.com") {
        return None;
    }
    let path = parsed.path().trim_start_matches('/');
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    let kind = parts.next()?;
    let num_str = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() || kind != "pull" {
        return None;
    }
    let num = num_str.parse::<u64>().ok().filter(|n| *n > 0)?;
    let canonical = format!("https://github.com/{owner}/{repo}/pull/{num}");
    let key = canonical.to_ascii_lowercase();
    Some((key, canonical))
}

fn read_pr_link_record(val: &Value) -> Option<(String, String, i64)> {
    let obj = val.as_object()?;
    let k = obj.get("k").and_then(Value::as_str)?;
    let o = obj.get("o").and_then(Value::as_str)?;
    let t = obj.get("t").and_then(Value::as_i64)?;
    if !matches!(k, "l" | "u") || !matches!(o, "s" | "u" | "a") {
        return None;
    }
    Some((k.to_string(), o.to_string(), t))
}

fn source_name_for_code(code: &str) -> &'static str {
    match code {
        "s" => "shim",
        "u" => "user",
        _ => "agent",
    }
}

fn collect_archive_targets(
    root_id: &str,
    metas: &BTreeMap<String, NormalizedSessionMeta>,
) -> Vec<String> {
    let mut descendants = Vec::new();
    let mut queue = vec![root_id.to_string()];
    let mut seen = BTreeSet::from([root_id.to_string()]);
    while let Some(parent) = queue.pop() {
        let mut children: Vec<String> = metas
            .values()
            .filter(|m| m.parent_session_id.as_deref() == Some(parent.as_str()))
            .map(|m| m.id.clone())
            .collect();
        children.sort();
        for cid in children {
            if seen.insert(cid.clone()) {
                descendants.push(cid.clone());
                queue.push(cid);
            }
        }
    }
    descendants
}

impl DaemonRuntime {
    pub(crate) async fn archive_single_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<()> {
        crate::session_cleanup::close_session_local_resources(
            &*self.deps.pty,
            || {
                self.preview_worker.close_session_if_running(
                    self,
                    workspace_id,
                    session_id,
                    "session_ended",
                );
            },
            Some(&self.code_collab_v3_host_instance),
            workspace_id,
            session_id,
        );
        self.record_archive_tombstone(workspace_id, session_id)
            .await;
        let removed = self
            .workspaces
            .write()
            .remove_session(workspace_id, session_id);
        if let Some(handle) = removed {
            match handle.archive().await {
                Ok(()) => {}
                // The actor may already have observed the archive tombstone recorded above
                // and exited cleanly before receiving ControlCommand::Archive.
                Err(err)
                    if err.kind == lody_ports::PortErrorKind::Unavailable
                        && err.message == "session actor closed" => {}
                Err(err) => return Err(err),
            }
        }
        if let Some(runner) = &self.loro_runner {
            runner.archive_session(workspace_id, &session_id.0).await;
        }
        Ok(())
    }

    fn assert_session_manage_access(
        &self,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        meta: &NormalizedSessionMeta,
        machines_by_id: &BTreeMap<String, MachineEntry>,
    ) -> Result<(), McpStructuredError> {
        let machine = machines_by_id
            .get(&meta.machine_id)
            .cloned()
            .unwrap_or_else(|| MachineEntry {
                id: meta.machine_id.clone(),
                name: meta.machine_id.clone(),
                owner_user_id: None,
                host_type: None,
                protocol_capabilities: json!({}),
            });
        let local_project_id =
            if meta.execution_context.get("kind").and_then(Value::as_str) == Some("local") {
                meta.execution_context
                    .get("projectId")
                    .and_then(Value::as_str)
            } else {
                None
            };
        let allowed = self
            .can_access_machine(workspace_id, requester_uid, &machine, local_project_id)
            .map_err(map_port_err)?;
        if !allowed {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Session management access denied",
                false,
            ));
        }
        Ok(())
    }

    pub(crate) async fn mcp_session_create_options(
        &self,
        caller: &VerifiedPrincipal,
        req: McpSessionCreateOptionsRequest,
    ) -> PortResult<AppResponse> {
        let (requester_uid, dp, metas, raw_fields, _active_tid, _depth) = match self
            .resolve_invoking_state_with_collab_check(
                caller,
                &req.workspace_id,
                &req.invoking_session_id,
                false,
                false,
            )
            .await
        {
            Ok(state) => state,
            Err(err) => return Ok(mcp_outcome_err(err)),
        };

        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let current_meta = metas.get(&req.invoking_session_id.0).cloned();
        let current_fields = raw_fields.get(&req.invoking_session_id.0);
        let current_machine_id = current_meta
            .as_ref()
            .map(|m| m.machine_id.clone())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| self.deps.machine_id.0.clone());

        let all_machines = self.load_workspace_machines(dp.as_ref(), &req.workspace_id)?;
        let mut authorized_machines = Vec::new();
        for m in all_machines {
            let status = self.machine_presence_status(&req.workspace_id, &m.id);
            let auto_wake_cloud =
                self.is_connected_composition() && m.host_type.as_deref() == Some("cloud");
            if req.machine_id.is_none() && status == "offline" && !auto_wake_cloud {
                continue;
            }
            if self.can_access_machine(&req.workspace_id, &requester_uid, &m, None)? {
                authorized_machines.push(m);
            }
        }

        let selected_machine_id =
            match self.resolve_machine_filter(req.machine_id.as_deref(), &authorized_machines) {
                Ok(Some(mid)) => {
                    if !authorized_machines.iter().any(|m| m.id == mid) {
                        return Ok(err_resp(
                            "MACHINE_NOT_FOUND",
                            format!("Machine '{mid}' is unavailable or unauthorized"),
                            false,
                        ));
                    }
                    mid
                }
                Ok(None) => {
                    if authorized_machines
                        .iter()
                        .any(|m| m.id == current_machine_id)
                    {
                        current_machine_id.clone()
                    } else if let Some(first) = authorized_machines.first() {
                        first.id.clone()
                    } else {
                        return Ok(err_resp(
                            "MACHINE_NOT_FOUND",
                            "No authorized machines are available",
                            false,
                        ));
                    }
                }
                Err(err) => return Ok(mcp_outcome_err(err)),
            };

        let selected_machine = authorized_machines
            .iter()
            .find(|m| m.id == selected_machine_id)
            .cloned()
            .unwrap_or_else(|| MachineEntry {
                id: selected_machine_id.clone(),
                name: selected_machine_id.clone(),
                owner_user_id: None,
                host_type: None,
                protocol_capabilities: json!({}),
            });

        let machines_json: Vec<Value> = authorized_machines
            .iter()
            .filter(|m| req.machine_id.is_none() || m.id == selected_machine_id)
            .map(|m| {
                let status = self.machine_presence_status(&req.workspace_id, &m.id);
                let availability = self.machine_availability(&req.workspace_id, m);
                json!({
                    "id": m.id,
                    "name": m.name,
                    "online": status == "online",
                    "onlineStatus": status,
                    "canUse": true,
                    "availability": availability,
                })
            })
            .collect();

        let legacy_meta = self.load_legacy_meta_agent_configs(dp.as_ref(), &req.workspace_id)?;
        let (all_configs, caps) = self.load_machine_configs_and_caps(
            dp.as_ref(),
            &req.workspace_id,
            &selected_machine_id,
            &legacy_meta,
        )?;
        let rate_limits = self
            .load_machine_rate_limits(dp.as_ref(), &req.workspace_id, &selected_machine_id)
            .unwrap_or_default();

        let default_agent_config_id = current_meta
            .as_ref()
            .filter(|m| m.machine_id == selected_machine_id)
            .and_then(|m| m.agent_config_id.clone())
            .filter(|cid| all_configs.iter().any(|c| &c.id == cid))
            .or_else(|| all_configs.first().map(|c| c.id.clone()));

        let agent_configs_json: Vec<Value> = all_configs
            .iter()
            .filter(|cfg| {
                if let Some(ref q) = req.agent_config_query {
                    matches_discovery_query(
                        Some(q),
                        &[Some(&cfg.id), Some(&cfg.name), cfg.description.as_deref()],
                    )
                } else {
                    default_agent_config_id
                        .as_deref()
                        .is_some_and(|def| cfg.id == def)
                }
            })
            .take(MAX_CREATE_OPTIONS_MATCHES)
            .map(|cfg| {
                let cap = readable_acp_capability_for_config(
                    caps.get(&cfg.id),
                    &cfg.cli_type,
                    &cfg.agent_type,
                    cfg.runtime_overrides.as_ref(),
                );
                let avail = if let Some(reset_at) =
                    agent_config_quota_reset_at(&rate_limits, &cfg.id, now_ms)
                {
                    json!({
                        "state": "unavailable",
                        "reason": "quota_exhausted",
                        "availableAt": reset_at,
                    })
                } else {
                    json!({ "state": "available" })
                };
                summarize_discovery_agent(DiscoveryAgentSummaryInput {
                    id: &cfg.id,
                    name: &cfg.name,
                    machine_id: &cfg.machine_id,
                    description: cfg.description.as_deref(),
                    cli_type: &cfg.cli_type,
                    agent_type: &cfg.agent_type,
                    capability: cap,
                    availability: avail,
                })
            })
            .collect();

        let current_local_project_id = current_meta
            .as_ref()
            .filter(|m| m.machine_id == selected_machine_id)
            .and_then(|m| {
                (m.execution_context.get("kind").and_then(Value::as_str) == Some("local"))
                    .then(|| {
                        m.execution_context
                            .get("projectId")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    })
                    .flatten()
            });

        struct RemoteProjectGit {
            is_git: bool,
            current_branch: Option<String>,
            default_branch: Option<String>,
        }
        let mut raw_projects: Vec<(String, String, String, Option<RemoteProjectGit>)> = Vec::new();
        if selected_machine_id == self.deps.machine_id.0 {
            let local_projects =
                project_ops::with_project_store(&self.deps, &req.workspace_id, |store| {
                    store.list_projects()
                })?;
            for proj in local_projects {
                raw_projects.push((
                    proj.project_id.0,
                    proj.name,
                    proj.root_path.to_string_lossy().into_owned(),
                    None,
                ));
            }
        } else {
            let room = DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{selected_machine_id}", req.workspace_id.0),
            };
            for (key, val) in dp.flock_scan_prefix(&req.workspace_id, &room, &["localProject"])? {
                let Some(obj) = val.as_object() else {
                    continue;
                };
                let pid = obj
                    .get("id")
                    .and_then(Value::as_str)
                    .or_else(|| key.get(1).map(String::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let root_path = obj
                    .get("rootPath")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let (Some(pid), Some(name), Some(root_path)) = (pid, name, root_path) {
                    let is_git = obj.get("git").and_then(Value::as_bool).unwrap_or(false);
                    let cur_branch = obj
                        .get("currentBranch")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    let def_branch = obj
                        .get("defaultBranch")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    raw_projects.push((
                        pid.to_string(),
                        name.to_string(),
                        root_path.to_string(),
                        Some(RemoteProjectGit {
                            is_git,
                            current_branch: cur_branch,
                            default_branch: def_branch,
                        }),
                    ));
                }
            }
        }

        let mut local_projects_json = Vec::new();
        for (pid, name, root_path, remote_git) in raw_projects {
            let matches = if let Some(ref q) = req.local_project_query {
                matches_discovery_query(Some(q), &[Some(&pid), Some(&name), Some(&root_path)])
            } else {
                current_local_project_id.as_deref() == Some(pid.as_str())
            };
            if !matches {
                continue;
            }
            if !self.can_access_machine(
                &req.workspace_id,
                &requester_uid,
                &selected_machine,
                Some(&pid),
            )? {
                continue;
            }
            let mut row = Map::new();
            row.insert("id".to_string(), json!(pid));
            row.insert("machineId".to_string(), json!(selected_machine_id));
            row.insert("name".to_string(), json!(name));
            row.insert("rootPath".to_string(), json!(root_path));
            if selected_machine_id == self.deps.machine_id.0 {
                let summary = self
                    .deps
                    .worktree
                    .inspect_git_summary(Path::new(&root_path));
                row.insert("isGit".to_string(), json!(summary.git));
                if summary.git {
                    if let Some(cur_branch) = summary.current_branch {
                        row.insert("currentBranch".to_string(), json!(cur_branch));
                    }
                    if let Some(def_branch) = summary.default_branch {
                        row.insert("defaultBranch".to_string(), json!(def_branch));
                    }
                }
            } else if let Some(rg) = remote_git {
                row.insert("isGit".to_string(), json!(rg.is_git));
                if rg.is_git {
                    if let Some(cur) = rg.current_branch {
                        row.insert("currentBranch".to_string(), json!(cur));
                    }
                    if let Some(def) = rg.default_branch {
                        row.insert("defaultBranch".to_string(), json!(def));
                    }
                }
            } else {
                row.insert("isGit".to_string(), json!(false));
            }
            row.insert("shared".to_string(), json!(true));
            local_projects_json.push(Value::Object(row));
            if local_projects_json.len() >= MAX_CREATE_OPTIONS_MATCHES {
                break;
            }
        }

        let mut current_obj = Map::new();
        current_obj.insert("workspaceId".to_string(), json!(req.workspace_id.0));
        current_obj.insert("sessionId".to_string(), json!(req.invoking_session_id.0));
        current_obj.insert("machineId".to_string(), json!(current_machine_id));
        if let Some(meta) = &current_meta {
            if let Some(ref psid) = meta.parent_session_id {
                current_obj.insert("parentSessionId".to_string(), json!(psid));
            }
            if let Some(ref obs) = meta.opened_by_session_id {
                current_obj.insert("openedBySessionId".to_string(), json!(obs));
            }
            if let Some(ref obrs) = meta.opened_by_root_session_id {
                current_obj.insert("openedByRootSessionId".to_string(), json!(obrs));
            }
            if let Some(ref arid) = meta.agent_role_id {
                current_obj.insert("agentRoleId".to_string(), json!(arid));
            }
            current_obj.insert("workContext".to_string(), meta.execution_context.clone());

            let live_git = if current_machine_id == self.deps.machine_id.0 {
                if let Ok(Some(loro_meta)) =
                    dp.read_session_meta_entry(&req.workspace_id, &req.invoking_session_id.0)
                {
                    match crate::loro_workdir::resolve_loro_session_workdir(
                        &self.deps,
                        &dp,
                        self.project_catalog_data_dir.as_deref(),
                        &req.workspace_id,
                        &loro_meta,
                        false,
                    )
                    .await
                    {
                        Ok(resolved) => probe_workdir_git_status(&resolved.cwd).await,
                        Err(_) => None,
                    }
                } else {
                    None
                }
            } else {
                None
            };
            let mut git_obj = Map::new();
            let effective_branch = if let Some(ref live) = live_git {
                if live.detached {
                    None
                } else {
                    live.branch_name.as_deref()
                }
            } else {
                meta.branch.as_deref()
            };
            if let Some(b) = effective_branch {
                git_obj.insert("branchName".to_string(), json!(b));
            }
            if let Some(base) = current_fields.and_then(|f| non_empty_str(f, "baseBranch")) {
                git_obj.insert("baseBranch".to_string(), json!(base));
            }
            if let Some(ref live) = live_git {
                if let Some(ref sha) = live.head_commit {
                    git_obj.insert("headCommit".to_string(), json!(sha));
                }
                if let Some(ref remote) = live.remote_branch {
                    git_obj.insert("remoteBranch".to_string(), json!(remote));
                }
                if let Some(ahead) = live.ahead_count {
                    git_obj.insert("aheadCount".to_string(), json!(ahead));
                }
                git_obj.insert("dirty".to_string(), json!(live.dirty));
                git_obj.insert("dirtyFileCount".to_string(), json!(live.dirty_file_count));
            }
            let open_prs: Vec<Value> = meta
                .pull_requests
                .iter()
                .filter(|pr| matches!(pr.status.as_str(), "open" | "draft"))
                .map(|pr| json!({ "url": pr.url, "status": pr.status }))
                .collect();
            if !open_prs.is_empty() {
                git_obj.insert("pullRequests".to_string(), Value::Array(open_prs));
            }
            current_obj.insert("git".to_string(), Value::Object(git_obj));

            let mut agent_obj = Map::new();
            if let Some(ref acid) = meta.agent_config_id {
                agent_obj.insert("agentConfigId".to_string(), json!(acid));
            }
            if let Some(cli) = current_fields.and_then(|f| non_empty_str(f, "cliType")) {
                agent_obj.insert("cliType".to_string(), json!(cli));
            }
            if let Some(agent_type) = current_fields.and_then(|f| non_empty_str(f, "agentType")) {
                agent_obj.insert("agentType".to_string(), json!(agent_type));
            }
            current_obj.insert("agent".to_string(), Value::Object(agent_obj));
        } else {
            current_obj.insert("workContext".to_string(), json!({ "kind": "chat" }));
            current_obj.insert("git".to_string(), json!({}));
            current_obj.insert("agent".to_string(), json!({}));
        }

        let mut resp = Map::new();
        resp.insert("ok".to_string(), json!(true));
        resp.insert("current".to_string(), Value::Object(current_obj));
        resp.insert("defaultMachineId".to_string(), json!(current_machine_id));
        if let Some(def_cfg) = default_agent_config_id {
            resp.insert("defaultAgentConfigId".to_string(), json!(def_cfg));
        }
        resp.insert("machines".to_string(), Value::Array(machines_json));
        resp.insert("agentConfigs".to_string(), Value::Array(agent_configs_json));
        resp.insert(
            "localProjects".to_string(),
            Value::Array(local_projects_json),
        );
        let repo_query = req
            .repo_query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut repos = Vec::new();
        if let Some(query) = repo_query {
            let matches = self
                .github_repositories(
                    &req.workspace_id,
                    &requester_uid,
                    Some(query),
                    Some(MAX_CREATE_OPTIONS_MATCHES),
                )
                .await?;
            repos.extend(matches.into_iter().take(MAX_CREATE_OPTIONS_MATCHES).map(|repo| {
                // enabledOnly is enforced by the requester-scoped catalog.
                json!({"fullName":repo.full_name, "defaultBranch":repo.default_branch, "linked":true})
            }));
        }
        resp.insert(
            "githubRepos".to_string(),
            json!({"queryRequired": repo_query.is_none(), "items": repos}),
        );
        Ok(ok_json(Value::Object(resp)))
    }

    pub(crate) async fn mcp_configure_server(
        &self,
        caller: &VerifiedPrincipal,
        req: McpConfigureServerRequest,
    ) -> PortResult<AppResponse> {
        let (requester_uid, dp, _metas, _raw_fields, _active_tid, _depth) = match self
            .resolve_invoking_state_with_collab_check(
                caller,
                &req.workspace_id,
                &req.invoking_session_id,
                false,
                false,
            )
            .await
        {
            Ok(state) => state,
            Err(err) => return Ok(mcp_outcome_err(err)),
        };

        use crate::mcp_mounts::{contains_reserved_mcp_env_reference, reserved_mcp_env};
        let references_reserved_env = match &req.connection {
            McpConfigureConnection::Stdio {
                command,
                args,
                env,
                env_passthrough,
            } => {
                env.keys()
                    .chain(env_passthrough)
                    .any(|name| reserved_mcp_env(name))
                    || std::iter::once(command)
                        .chain(args)
                        .chain(env.values())
                        .any(|value| contains_reserved_mcp_env_reference(value))
            }
            McpConfigureConnection::Http {
                url,
                bearer_token,
                headers,
            } => std::iter::once(url)
                .chain(bearer_token)
                .chain(headers.values())
                .any(|value| contains_reserved_mcp_env_reference(value)),
        };
        if references_reserved_env {
            return Ok(err_resp(
                "COMMAND_REJECTED",
                "External MCP servers cannot use reserved daemon environment variables.".to_owned(),
                false,
            ));
        }

        let _lock = self
            .acquire_mcp_op_lock(&req.workspace_id.0, "__mcp_configure__")
            .await;

        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", req.workspace_id.0),
        };
        let existing_rows = dp.flock_scan_prefix(&req.workspace_id, &wf_room, &["mcpServer"])?;
        let mut count = 0usize;
        let target_canonical = canonicalize_mcp_name(&req.name);
        for (key, raw) in &existing_rows {
            if key.len() != 2 || key[1].trim().is_empty() {
                continue;
            }
            let Some(obj) = raw.as_object() else {
                continue;
            };
            count += 1;
            if let Some(existing_name) = obj.get("name").and_then(Value::as_str)
                && canonicalize_mcp_name(existing_name) == target_canonical
            {
                return Ok(err_resp(
                    "COMMAND_REJECTED",
                    format!(
                        "A workspace MCP server named {} already exists. Review and update it in Settings -> MCP or with lody mcp set.",
                        req.name
                    ),
                    false,
                ));
            }
        }
        if count >= MAX_MCP_CATALOG_ENTRIES {
            return Ok(err_resp(
                "COMMAND_REJECTED",
                format!(
                    "The workspace MCP catalog already contains {MAX_MCP_CATALOG_ENTRIES} entries. Remove one before adding another."
                ),
                false,
            ));
        }

        let server_id = self.deps.ids.next_uuid();
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let (transport_str, connection_val) = match &req.connection {
            McpConfigureConnection::Stdio {
                command,
                args,
                env,
                env_passthrough,
            } => {
                let mut conn = Map::new();
                conn.insert("transport".to_string(), json!("stdio"));
                conn.insert("command".to_string(), json!(command));
                if !args.is_empty() {
                    conn.insert("args".to_string(), json!(args));
                }
                if !env.is_empty() {
                    conn.insert("env".to_string(), json!(env));
                }
                if !env_passthrough.is_empty() {
                    conn.insert("envPassthrough".to_string(), json!(env_passthrough));
                }
                ("stdio", Value::Object(conn))
            }
            McpConfigureConnection::Http {
                url,
                bearer_token,
                headers,
            } => {
                let mut conn = Map::new();
                conn.insert("transport".to_string(), json!("http"));
                conn.insert("url".to_string(), json!(url));
                if let Some(tok) = bearer_token {
                    conn.insert("bearerToken".to_string(), json!(tok));
                }
                if !headers.is_empty() {
                    conn.insert("headers".to_string(), json!(headers));
                }
                ("http", Value::Object(conn))
            }
        };

        let mut meta_entry = Map::new();
        meta_entry.insert("id".to_string(), json!(server_id));
        meta_entry.insert("name".to_string(), json!(req.name));
        meta_entry.insert("transport".to_string(), json!(transport_str));
        meta_entry.insert("connection".to_string(), connection_val);
        meta_entry.insert("enabledByDefault".to_string(), json!(false));
        meta_entry.insert("createdAt".to_string(), json!(now_ms));
        meta_entry.insert("updatedAt".to_string(), json!(now_ms));
        meta_entry.insert("createdBy".to_string(), json!(requester_uid.0));
        if let Some(ref desc) = req.description {
            meta_entry.insert("description".to_string(), json!(desc));
        }

        let entry_val = Value::Object(meta_entry);
        dp.flock_put_batch(
            &req.workspace_id,
            &wf_room,
            &[(&["mcpServer", server_id.as_str()], &entry_val)],
        )?;

        let mut server_summary = Map::new();
        server_summary.insert("id".to_string(), json!(server_id));
        server_summary.insert("name".to_string(), json!(req.name));
        server_summary.insert("transport".to_string(), json!(transport_str));
        if let Some(ref desc) = req.description {
            server_summary.insert("description".to_string(), json!(desc));
        }
        server_summary.insert("enabledByDefault".to_string(), json!(false));

        let push_sink = self.push_sink_slot.read().clone();
        let (synced, sync_error) = if !self.is_connected_composition() {
            (true, None)
        } else if let Some(sink) = push_sink {
            let ws_push = req.workspace_id.0.clone();
            let room_push = wf_room.clone();
            match tokio::task::spawn_blocking(move || {
                sink.push_room_blocking(&ws_push, room_push, MCP_CONFIGURE_SYNC_TIMEOUT_MS)
            })
            .await
            {
                Ok(Ok(())) => (true, None),
                Ok(Err(err)) => (false, Some(err.to_string())),
                Err(err) => (false, Some(err.to_string())),
            }
        } else {
            (
                false,
                Some("Remote workspace synchronization is pending".to_string()),
            )
        };
        let mut resp = Map::new();
        resp.insert("ok".to_string(), json!(true));
        resp.insert("changed".to_string(), json!(true));
        resp.insert("synced".to_string(), json!(synced));
        if !synced {
            resp.insert(
                "syncError".to_string(),
                json!(
                    sync_error.unwrap_or_else(
                        || "Remote workspace synchronization is pending".to_string()
                    )
                ),
            );
            resp.insert(
                "warning".to_string(),
                json!("Saved on this machine but not synced to the workspace yet. Other machines will not see it until synchronization succeeds."),
            );
        }
        resp.insert("action".to_string(), json!("created"));
        resp.insert("server".to_string(), Value::Object(server_summary));
        resp.insert(
            "note".to_string(),
            json!("The server was saved without default selection. After the user reviews and selects it in trusted UI/CLI, it is available to later turns or sessions; it was not loaded into this already-running agent."),
        );
        Ok(ok_json(Value::Object(resp)))
    }

    pub(crate) async fn mcp_agent_role_propose(
        &self,
        caller: &VerifiedPrincipal,
        req: McpAgentRoleProposalRequest,
    ) -> PortResult<AppResponse> {
        let (requester_uid, dp, metas, _raw_fields, _active_tid, _depth) = match self
            .resolve_invoking_state_with_collab_check(
                caller,
                &req.workspace_id,
                &req.invoking_session_id,
                false,
                false,
            )
            .await
        {
            Ok(state) => state,
            Err(err) => return Ok(mcp_outcome_err(err)),
        };

        let _lock = self
            .acquire_mcp_op_lock(
                &req.workspace_id.0,
                &format!("__role_proposal:{}", req.invoking_session_id.0),
            )
            .await;

        let request_id = match &req.command {
            McpAgentRoleProposalCommand::Create { request_id, .. }
            | McpAgentRoleProposalCommand::Update { request_id, .. } => request_id.clone(),
        };
        let entry_id = format!("agent-role-proposal-{request_id}");
        let invoking_meta = metas.get(&req.invoking_session_id.0);
        let history_backend = invoking_meta.and_then(|m| m.history_backend.as_deref());
        let is_roost = history_backend == Some("roost");

        let (entries, _) = self
            .read_session_raw_history_entries(
                &req.workspace_id,
                &req.invoking_session_id.0,
                history_backend,
            )
            .await
            .unwrap_or_default();

        let requested_cmd_val = crate::mcp_session_orchestration::canonicalize_json(
            &serde_json::to_value(&req.command).unwrap_or(Value::Null),
        );
        if let Some(existing_entry) = entries.iter().find(|e| {
            e.get("id")
                .or_else(|| e.get("lodyTurnId"))
                .and_then(Value::as_str)
                == Some(entry_id.as_str())
        }) {
            let prior_meta = existing_entry
                .get("items")
                .and_then(Value::as_array)
                .and_then(|items| {
                    items.iter().find(|item| {
                        item.get("type").and_then(Value::as_str) == Some("system_notice")
                            && item.get("name").and_then(Value::as_str)
                                == Some("agent_role_proposal")
                    })
                })
                .and_then(|item| item.get("meta"));
            let Some(prior) = prior_meta else {
                return Ok(err_resp("CONFLICT", "Idempotency key conflict", false));
            };
            let prior_uid = prior.get("requesterUserId").and_then(Value::as_str);
            let prior_cmd = prior
                .get("command")
                .map(crate::mcp_session_orchestration::canonicalize_json)
                .unwrap_or(Value::Null);
            if prior_uid != Some(requester_uid.0.as_str()) || prior_cmd != requested_cmd_val {
                return Ok(err_resp("CONFLICT", "Idempotency key conflict", false));
            }
            let outcome = prior.get("outcome").and_then(Value::as_str);
            let role_id = prior
                .get("roleId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mut out = Map::new();
            out.insert("pending".to_string(), json!(outcome.is_none()));
            if let Some(o) = outcome {
                out.insert("outcome".to_string(), json!(o));
            }
            out.insert("roleId".to_string(), json!(role_id));
            return Ok(ok_json(Value::Object(out)));
        }

        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", req.workspace_id.0),
        };
        let mut all_roles: Vec<ParsedAgentRole> = Vec::new();
        for (key, raw) in dp.flock_scan_prefix(&req.workspace_id, &wf_room, &["agentRole"])? {
            if key.len() == 2
                && !key[1].trim().is_empty()
                && let Some(parsed) = parse_agent_role(&key[1], &raw)
            {
                all_roles.push(parsed);
            }
        }
        let accessible_roles: Vec<&ParsedAgentRole> = all_roles
            .iter()
            .filter(|r| can_read_agent_role(r, &requester_uid.0))
            .collect();

        let (role_id, before_val) = match &req.command {
            McpAgentRoleProposalCommand::Create {
                name,
                machine_id,
                agent_config_id,
                ..
            } => {
                let machines = self.load_workspace_machines(dp.as_ref(), &req.workspace_id)?;
                let Some(machine) = machines.iter().find(|m| &m.id == machine_id) else {
                    return Ok(err_resp(
                        "RESOURCE_NOT_FOUND",
                        format!("Machine '{machine_id}' not found"),
                        false,
                    ));
                };
                if !self.can_access_machine(&req.workspace_id, &requester_uid, machine, None)? {
                    return Ok(err_resp(
                        "SESSION_PERMISSION_DENIED",
                        "Machine access denied",
                        false,
                    ));
                }
                let legacy_meta =
                    self.load_legacy_meta_agent_configs(dp.as_ref(), &req.workspace_id)?;
                let (configs, _) = self.load_machine_configs_and_caps(
                    dp.as_ref(),
                    &req.workspace_id,
                    machine_id,
                    &legacy_meta,
                )?;
                let Some(cfg) = configs.iter().find(|c| &c.id == agent_config_id) else {
                    return Ok(err_resp(
                        "RESOURCE_NOT_FOUND",
                        format!(
                            "Agent configuration '{agent_config_id}' not found on machine '{machine_id}'"
                        ),
                        false,
                    ));
                };
                if &cfg.machine_id != machine_id {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "Agent configuration does not belong to the selected machine",
                        false,
                    ));
                }
                let new_id = self.deps.ids.next_uuid();
                let target_slug = normalize_agent_role_mention_slug(name);
                if accessible_roles.iter().any(|r| {
                    r.id != new_id && normalize_agent_role_mention_slug(&r.name) == target_slug
                }) {
                    return Ok(err_resp(
                        "COMMAND_REJECTED",
                        "Agent Role name is already in use",
                        false,
                    ));
                }
                (new_id, None)
            }
            McpAgentRoleProposalCommand::Update { role_id, patch, .. } => {
                let Some(existing) = all_roles.iter().find(|r| &r.id == role_id) else {
                    return Ok(err_resp(
                        "RESOURCE_NOT_FOUND",
                        "Agent Role no longer exists",
                        false,
                    ));
                };
                if existing.owner_user_id != requester_uid.0 {
                    return Ok(err_resp(
                        "SESSION_PERMISSION_DENIED",
                        "Agent Role is not editable",
                        false,
                    ));
                }
                let effective_name = patch.name.as_deref().unwrap_or(&existing.name);
                let target_slug = normalize_agent_role_mention_slug(effective_name);
                if accessible_roles.iter().any(|r| {
                    r.id != *role_id && normalize_agent_role_mention_slug(&r.name) == target_slug
                }) {
                    return Ok(err_resp(
                        "COMMAND_REJECTED",
                        "Agent Role name is already in use",
                        false,
                    ));
                }
                let mut before = Map::new();
                before.insert("name".to_string(), json!(existing.name));
                if patch.description.is_some() {
                    before.insert("description".to_string(), json!(existing.description));
                }
                if patch.prompt_prefix.is_some()
                    && let Some(ref prefix) = existing.prompt_prefix
                {
                    before.insert("promptPrefix".to_string(), json!(prefix));
                }
                (role_id.clone(), Some(Value::Object(before)))
            }
        };

        let mut proposal_meta = Map::new();
        proposal_meta.insert(
            "command".to_string(),
            serde_json::to_value(&req.command).unwrap_or(Value::Null),
        );
        proposal_meta.insert("roleId".to_string(), json!(role_id));
        proposal_meta.insert("requesterUserId".to_string(), json!(requester_uid.0));
        if let Some(before) = before_val {
            proposal_meta.insert("before".to_string(), before);
        }

        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let entry = json!({
            "id": entry_id,
            "role": "system",
            "timestamp": format_iso_millis(now_ms),
            "items": [{
                "type": "system_notice",
                "name": "agent_role_proposal",
                "meta": Value::Object(proposal_meta),
            }],
            "fileDiff": [],
            "finished": true,
        });

        drop(dp.mutate_loro_session_doc(
            &req.workspace_id,
            &req.invoking_session_id.0,
            is_roost,
            &LoroSessionDocMutation::UpsertSystemNotice {
                notice_id: entry_id,
                entry,
                before_turn_id: None,
            },
        )?);

        Ok(ok_json(json!({
            "pending": true,
            "roleId": role_id,
        })))
    }

    pub(crate) async fn mcp_session_manage(
        &self,
        caller: &VerifiedPrincipal,
        req: McpSessionManageRequest,
    ) -> PortResult<AppResponse> {
        if matches!(req.action, McpSessionManageAction::Share { .. })
            && (!crate::cloud_mounts::is_cloud_workspace_id(&req.workspace_id)
                || self
                    .deps
                    .backend
                    .as_ref()
                    .is_none_or(|b| !share::enabled(b.profile())))
        {
            return Ok(err_resp(
                "INTERNAL_ERROR",
                "Sharing is unavailable on this platform",
                false,
            ));
        }
        // Cross-machine E2EE/connected RPC callers pass the requester session from the
        // remote peer machine as `invoking_session_id`, so do not require it to live on
        // `self.deps.machine_id` or hold an active turn on this machine.
        if let McpSessionManageAction::WithdrawInput {
            session_id,
            user_turn_id,
        } = &req.action
            && matches!(
                caller,
                VerifiedPrincipal::EncryptedMember { .. }
                    | VerifiedPrincipal::ConnectedMember { .. }
            )
        {
            return self
                .mcp_remote_withdraw_input(
                    caller,
                    &req.workspace_id,
                    &req.invoking_session_id,
                    session_id,
                    user_turn_id,
                )
                .await;
        }
        let (requester_uid, dp, metas, raw_fields, _active_tid, _depth) = match self
            .resolve_invoking_state_with_collab_check(
                caller,
                &req.workspace_id,
                &req.invoking_session_id,
                false,
                false,
            )
            .await
        {
            Ok(state) => state,
            Err(err) => return Ok(mcp_outcome_err(err)),
        };

        let machines_by_id: BTreeMap<String, MachineEntry> = self
            .load_workspace_machines(dp.as_ref(), &req.workspace_id)?
            .into_iter()
            .map(|m| (m.id.clone(), m))
            .collect();

        match req.action {
            McpSessionManageAction::WithdrawInput {
                session_id,
                user_turn_id,
            } => {
                // On a shared machine a Session owner need not be the driving human.
                let active = crate::invocation_context::resolve_active_invocation_context(
                    self,
                    caller,
                    &req.workspace_id,
                    &req.invoking_session_id,
                )?;
                let requester_uid = match active {
                    Some(ctx) if !ctx.requester_user_id.trim().is_empty() => {
                        UserId(ctx.requester_user_id)
                    }
                    None if !self.is_connected_composition() => requester_uid,
                    _ => {
                        return Ok(err_resp(
                            "SESSION_NOT_ACTIVE",
                            "Withdrawal requires an active turn",
                            false,
                        ));
                    }
                };
                self.execute_withdraw_input_on_target(
                    dp.as_ref(),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    &requester_uid,
                    (&metas, &machines_by_id),
                    (&session_id, &user_turn_id),
                )
                .await
            }
            McpSessionManageAction::Share {
                request_id,
                purpose,
                session_ids,
            } => {
                let Some(backend) = &self.deps.backend else {
                    return Ok(err_resp(
                        "INTERNAL_ERROR",
                        "Sharing is unavailable on this platform",
                        false,
                    ));
                };
                let Some(active) = crate::invocation_context::resolve_active_invocation_context(
                    self,
                    caller,
                    &req.workspace_id,
                    &req.invoking_session_id,
                )?
                else {
                    return Ok(err_resp(
                        "SESSION_NOT_ACTIVE",
                        "Sharing requires an active turn",
                        false,
                    ));
                };
                if active.requester_user_id != requester_uid.0
                    || backend.control_plane().authenticated_user_id()?.as_ref()
                        != Some(&requester_uid)
                {
                    return Ok(err_resp(
                        "INTERNAL_ERROR",
                        "MCP sharing requires the active user and CLI signed-in account to match. Use a machine signed in to your account, or share manually in the app.",
                        false,
                    ));
                }
                for id in &session_ids {
                    let Some(meta) = metas.get(id) else {
                        return Ok(err_resp(
                            "SESSION_NOT_FOUND",
                            "Target session not found",
                            false,
                        ));
                    };
                    if let Err(error) = self.authorize_session_history_read(
                        &req.workspace_id,
                        &requester_uid,
                        meta,
                        &metas,
                    ) {
                        return Ok(mcp_outcome_err(error));
                    }
                }
                let Some(dir) = self.project_catalog_data_dir.as_deref() else {
                    return Ok(err_resp(
                        "INTERNAL_ERROR",
                        "Sharing is unavailable on this platform",
                        false,
                    ));
                };
                let intent = share::Intent {
                    workspace_id: req.workspace_id.0,
                    requester_user_id: requester_uid.0,
                    source_session_id: req.invoking_session_id.0,
                    source_turn_id: active.source_turn_id,
                    request_id,
                    purpose,
                    session_ids,
                };
                Ok(
                    match Box::pin(share::request(backend.profile(), dir, intent)).await {
                        Ok(result) => ok_json(result),
                        Err(error) => mcp_outcome_err(error),
                    },
                )
            }
            McpSessionManageAction::RenameSingle { session_id, title } => {
                let resolved_sid = match self.resolve_session_selector(
                    session_id.as_deref(),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    &requester_uid,
                    &metas,
                ) {
                    Ok(sid) => sid,
                    Err(err) => return Ok(mcp_outcome_err(err)),
                };
                let Some(meta) = metas.get(&resolved_sid) else {
                    return Ok(err_resp(
                        "SESSION_NOT_FOUND",
                        format!("Session not found: {resolved_sid}"),
                        false,
                    ));
                };
                if let Err(err) = self.assert_session_manage_access(
                    &req.workspace_id,
                    &requester_uid,
                    meta,
                    &machines_by_id,
                ) {
                    return Ok(mcp_outcome_err(err));
                }
                self.persist_session_rename(&req.workspace_id, &resolved_sid, &title)?;
                Ok(ok_json(json!({
                    "sessionId": resolved_sid,
                    "ok": true,
                    "title": title,
                })))
            }
            McpSessionManageAction::RenameMany { items } => {
                let mut resolved_items = Vec::with_capacity(items.len());
                let mut seen = BTreeSet::new();
                for item in items {
                    let resolved_sid = match self.resolve_session_selector(
                        Some(&item.session_id),
                        &req.workspace_id,
                        &req.invoking_session_id,
                        &requester_uid,
                        &metas,
                    ) {
                        Ok(sid) => sid,
                        Err(err) => return Ok(mcp_outcome_err(err)),
                    };
                    if !seen.insert(resolved_sid.clone()) {
                        return Ok(err_resp(
                            "DUPLICATE_SESSION",
                            "A session may appear only once in a rename batch.",
                            false,
                        ));
                    }
                    resolved_items.push((resolved_sid, item.title));
                }
                let mut results = Vec::with_capacity(resolved_items.len());
                for (sid, title) in resolved_items {
                    let res: Result<(), McpStructuredError> = (|| {
                        let Some(meta) = metas.get(&sid) else {
                            return Err(err_struct(
                                "SESSION_NOT_FOUND",
                                format!("Session not found: {sid}"),
                                false,
                            ));
                        };
                        self.assert_session_manage_access(
                            &req.workspace_id,
                            &requester_uid,
                            meta,
                            &machines_by_id,
                        )?;
                        self.persist_session_rename(&req.workspace_id, &sid, &title)
                            .map_err(map_port_err)
                    })();
                    match res {
                        Ok(()) => results.push(json!({
                            "sessionId": sid,
                            "ok": true,
                            "title": title,
                        })),
                        Err(err) => results.push(json!({
                            "sessionId": sid,
                            "ok": false,
                            "error": err,
                        })),
                    }
                }
                Ok(ok_json(json!({ "items": results })))
            }
            McpSessionManageAction::ArchiveSingle { session_id } => {
                let resolved_sid = match self.resolve_session_selector(
                    Some(&session_id),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    &requester_uid,
                    &metas,
                ) {
                    Ok(sid) => sid,
                    Err(err) => return Ok(mcp_outcome_err(err)),
                };
                match self
                    .archive_session_with_children(
                        &req.workspace_id,
                        &requester_uid,
                        &resolved_sid,
                        &metas,
                        &machines_by_id,
                    )
                    .await
                {
                    Ok(val) => Ok(ok_json(val)),
                    Err(err) => Ok(mcp_outcome_err(err)),
                }
            }
            McpSessionManageAction::ArchiveMany { session_ids } => {
                let mut results = Vec::with_capacity(session_ids.len());
                for raw_sid in session_ids {
                    let res = async {
                        let resolved_sid = self.resolve_session_selector(
                            Some(&raw_sid),
                            &req.workspace_id,
                            &req.invoking_session_id,
                            &requester_uid,
                            &metas,
                        )?;
                        self.archive_session_with_children(
                            &req.workspace_id,
                            &requester_uid,
                            &resolved_sid,
                            &metas,
                            &machines_by_id,
                        )
                        .await
                    }
                    .await;
                    match res {
                        Ok(val) => results.push(val),
                        Err(err) => results.push(json!({
                            "ok": false,
                            "sessionId": raw_sid,
                            "error": err,
                        })),
                    }
                }
                Ok(ok_json(json!({ "items": results })))
            }
            McpSessionManageAction::SetParent {
                session_id,
                parent_conversation_id,
            } => {
                if has_collaboration_stopped(&req.invoking_session_id.0, &metas, &raw_fields) {
                    return Ok(err_resp(
                        "COLLABORATION_STOPPED",
                        "The user stopped this conversation tree. Only the user can restore collaboration.",
                        false,
                    ));
                }
                let target_sid = match self.resolve_session_selector(
                    session_id.as_deref(),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    &requester_uid,
                    &metas,
                ) {
                    Ok(sid) => sid,
                    Err(err) => return Ok(mcp_outcome_err(err)),
                };
                let Some(target_meta) = metas.get(&target_sid) else {
                    return Ok(err_resp(
                        "SESSION_NOT_FOUND",
                        format!("Session not found: {target_sid}"),
                        false,
                    ));
                };
                if let Err(err) = self.assert_session_manage_access(
                    &req.workspace_id,
                    &requester_uid,
                    target_meta,
                    &machines_by_id,
                ) {
                    return Ok(mcp_outcome_err(err));
                }
                if has_collaboration_stopped(&target_sid, &metas, &raw_fields) {
                    return Ok(err_resp(
                        "COLLABORATION_STOPPED",
                        "Cannot change the parent of a conversation in a stopped conversation tree. Only the user can restore collaboration.",
                        false,
                    ));
                }
                if target_meta.archived {
                    return Ok(err_resp(
                        "COMMAND_REJECTED",
                        "Restore an archived conversation before changing its parent.",
                        false,
                    ));
                }
                if target_meta.parent_session_id.is_some() {
                    return Ok(err_resp(
                        "COMMAND_REJECTED",
                        "Child tabs share a workspace with their root conversation and cannot change parent conversation.",
                        false,
                    ));
                }

                let resolved_parent_id = match parent_conversation_id {
                    None => None,
                    Some(raw_parent) => {
                        let sel_sid = match self.resolve_session_selector(
                            Some(&raw_parent),
                            &req.workspace_id,
                            &req.invoking_session_id,
                            &requester_uid,
                            &metas,
                        ) {
                            Ok(sid) => sid,
                            Err(err) => return Ok(mcp_outcome_err(err)),
                        };
                        let Some(sel_meta) = metas.get(&sel_sid) else {
                            return Ok(err_resp(
                                "COMMAND_REJECTED",
                                format!("Parent conversation not found: {sel_sid}"),
                                false,
                            ));
                        };
                        if let Err(err) = self.assert_session_manage_access(
                            &req.workspace_id,
                            &requester_uid,
                            sel_meta,
                            &machines_by_id,
                        ) {
                            return Ok(mcp_outcome_err(err));
                        }
                        let root_sid = resolve_root_conversation_id(&sel_sid, &metas)
                            .unwrap_or_else(|| sel_sid.clone());
                        let Some(root_meta) = metas.get(&root_sid) else {
                            return Ok(err_resp(
                                "COMMAND_REJECTED",
                                format!("Parent conversation not found: {root_sid}"),
                                false,
                            ));
                        };
                        if root_sid != sel_sid
                            && let Err(err) = self.assert_session_manage_access(
                                &req.workspace_id,
                                &requester_uid,
                                root_meta,
                                &machines_by_id,
                            )
                        {
                            return Ok(mcp_outcome_err(err));
                        }
                        if root_meta.archived {
                            return Ok(err_resp(
                                "COMMAND_REJECTED",
                                "Cannot attach to an archived conversation.",
                                false,
                            ));
                        }
                        if root_sid == target_sid {
                            return Ok(err_resp(
                                "COMMAND_REJECTED",
                                "A conversation cannot be its own parent.",
                                false,
                            ));
                        }
                        let mut visited = BTreeSet::from([root_sid.clone()]);
                        let mut cursor = resolve_logical_parent_id(root_meta);
                        while let Some(c) = cursor {
                            let c_root = resolve_root_conversation_id(&c, &metas)
                                .unwrap_or_else(|| c.clone());
                            if c_root == target_sid {
                                return Ok(err_resp(
                                    "COMMAND_REJECTED",
                                    "Cannot attach a conversation under one of its own sub-conversations.",
                                    false,
                                ));
                            }
                            if !visited.insert(c_root.clone()) {
                                break;
                            }
                            cursor = metas.get(&c_root).and_then(resolve_logical_parent_id);
                        }
                        if has_collaboration_stopped(&root_sid, &metas, &raw_fields) {
                            return Ok(err_resp(
                                "COLLABORATION_STOPPED",
                                "Cannot attach a conversation under a stopped conversation tree. Only the user can restore collaboration.",
                                false,
                            ));
                        }
                        Some(root_sid)
                    }
                };

                let mut fields = BTreeMap::new();
                fields.insert(
                    "parentConversationId".to_string(),
                    resolved_parent_id
                        .as_deref()
                        .map(|s| json!(s))
                        .unwrap_or(Value::Null),
                );
                dp.update_loro_session_meta_fields(&req.workspace_id, &target_sid, &fields)?;

                Ok(ok_json(json!({
                    "ok": true,
                    "sessionId": target_sid,
                    "parentConversationId": resolved_parent_id,
                })))
            }
            McpSessionManageAction::SettleSingle { session_id } => {
                let resolved_sid = match self.resolve_session_selector(
                    session_id.as_deref(),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    &requester_uid,
                    &metas,
                ) {
                    Ok(sid) => sid,
                    Err(err) => return Ok(mcp_outcome_err(err)),
                };
                match self.settle_one_session(
                    dp.as_ref(),
                    &req.workspace_id,
                    &requester_uid,
                    &resolved_sid,
                    &metas,
                    &machines_by_id,
                ) {
                    Ok(val) => Ok(ok_json(val)),
                    Err(err) => Ok(mcp_outcome_err(err)),
                }
            }
            McpSessionManageAction::SettleMany { session_ids } => {
                let mut seen = BTreeSet::new();
                let mut items = Vec::with_capacity(session_ids.len());
                for raw_sid in session_ids {
                    let res: Result<Value, McpStructuredError> = (|| {
                        let resolved_sid = self.resolve_session_selector(
                            Some(&raw_sid),
                            &req.workspace_id,
                            &req.invoking_session_id,
                            &requester_uid,
                            &metas,
                        )?;
                        if !seen.insert(resolved_sid.clone()) {
                            return Err(err_struct(
                                "DUPLICATE_SESSION",
                                format!("Duplicate session in batch: {resolved_sid}"),
                                false,
                            ));
                        }
                        self.settle_one_session(
                            dp.as_ref(),
                            &req.workspace_id,
                            &requester_uid,
                            &resolved_sid,
                            &metas,
                            &machines_by_id,
                        )
                    })();
                    match res {
                        Ok(val) => items.push(val),
                        Err(err) => items.push(json!({
                            "ok": false,
                            "sessionId": raw_sid,
                            "error": err,
                        })),
                    }
                }
                Ok(ok_json(json!({ "items": items })))
            }
            McpSessionManageAction::PrLink { url } => self.handle_pr_link_write(
                dp.as_ref(),
                &req.workspace_id,
                &req.invoking_session_id.0,
                &url,
                true,
                &metas,
                &raw_fields,
            ),
            McpSessionManageAction::PrUnlink { url } => self.handle_pr_link_write(
                dp.as_ref(),
                &req.workspace_id,
                &req.invoking_session_id.0,
                &url,
                false,
                &metas,
                &raw_fields,
            ),
            McpSessionManageAction::PrList => {
                let items =
                    self.list_session_pr_links(&req.invoking_session_id.0, &metas, &raw_fields);
                Ok(ok_json(json!({ "items": items })))
            }
        }
    }

    fn persist_session_rename(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        title: &str,
    ) -> PortResult<()> {
        let dp = self.require_data_plane()?;
        let mut fields = BTreeMap::new();
        fields.insert("title".to_string(), json!(title));
        fields.insert("titleSource".to_string(), json!("user"));
        dp.update_loro_session_meta_fields(workspace_id, session_id, &fields)?;
        Ok(())
    }

    async fn archive_session_with_children(
        &self,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        target_sid: &str,
        metas: &BTreeMap<String, NormalizedSessionMeta>,
        machines_by_id: &BTreeMap<String, MachineEntry>,
    ) -> Result<Value, McpStructuredError> {
        let Some(root_meta) = metas.get(target_sid) else {
            return Err(err_struct(
                "SESSION_NOT_FOUND",
                format!("Session not found: {target_sid}"),
                false,
            ));
        };
        self.assert_session_manage_access(workspace_id, requester_uid, root_meta, machines_by_id)?;
        if root_meta.archived {
            return Ok(json!({
                "ok": true,
                "sessionId": target_sid,
            }));
        }
        let children = collect_archive_targets(target_sid, metas);
        for cid in &children {
            if let Some(child_meta) = metas.get(cid) {
                self.assert_session_manage_access(
                    workspace_id,
                    requester_uid,
                    child_meta,
                    machines_by_id,
                )?;
            }
        }
        self.archive_single_session(workspace_id, &SessionId(target_sid.to_string()))
            .await
            .map_err(map_port_err)?;
        for cid in &children {
            self.archive_single_session(workspace_id, &SessionId(cid.clone()))
                .await
                .map_err(map_port_err)?;
        }
        self.settle_after_archive(workspace_id, target_sid, &children)
            .await;
        Ok(json!({
            "ok": true,
            "sessionId": target_sid,
            "archivedChildSessionIds": children,
        }))
    }

    fn settle_one_session(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        target_sid: &str,
        metas: &BTreeMap<String, NormalizedSessionMeta>,
        machines_by_id: &BTreeMap<String, MachineEntry>,
    ) -> Result<Value, McpStructuredError> {
        let Some(meta) = metas.get(target_sid) else {
            return Err(err_struct(
                "SESSION_NOT_FOUND",
                format!("Session not found: {target_sid}"),
                false,
            ));
        };
        self.assert_session_manage_access(workspace_id, requester_uid, meta, machines_by_id)?;
        if meta.archived {
            return Err(err_struct(
                "COMMAND_REJECTED",
                "Cannot settle an archived conversation.",
                false,
            ));
        }
        if meta.parent_session_id.is_some() {
            return Err(err_struct(
                "COMMAND_REJECTED",
                "Child tabs follow their root conversation in the Status view; settle the root conversation instead.",
                false,
            ));
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let settled_at = now_ms
            .max(meta.last_activity_ms)
            .max(meta.settled_at_ms.unwrap_or(0))
            .max(meta.created_at_ms);
        let mut fields = BTreeMap::new();
        fields.insert("settledAt".to_string(), json!(settled_at));
        fields.insert("snoozedUntil".to_string(), Value::Null);
        dp.update_loro_session_meta_fields(workspace_id, target_sid, &fields)
            .map_err(map_port_err)?;
        Ok(json!({
            "ok": true,
            "sessionId": target_sid,
            "settledAt": settled_at,
        }))
    }

    fn resolve_pr_link_owner<'a>(
        &self,
        session_id: &str,
        metas: &'a BTreeMap<String, NormalizedSessionMeta>,
    ) -> Result<(&'a str, &'a NormalizedSessionMeta), &'static str> {
        let Some(meta) = metas.get(session_id) else {
            return Err("session_not_found");
        };
        let owner_sid = meta.parent_session_id.as_deref().unwrap_or(session_id);
        let Some(owner) = metas.get(owner_sid) else {
            return Err("session_not_found");
        };
        if owner.machine_id != self.deps.machine_id.0 {
            return Err("not_this_machine");
        }
        if owner.archived {
            return Err("session_archived");
        }
        Ok((owner.id.as_str(), owner))
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_pr_link_write(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        calling_session_id: &str,
        url: &str,
        link: bool,
        metas: &BTreeMap<String, NormalizedSessionMeta>,
        raw_fields: &BTreeMap<String, Map<String, Value>>,
    ) -> PortResult<AppResponse> {
        let owner_sid = match self.resolve_pr_link_owner(calling_session_id, metas) {
            Ok((sid, _)) => sid,
            Err(reason) => {
                return Ok(err_resp(
                    "COMMAND_REJECTED",
                    format!("Pull request link rejected: {reason}"),
                    false,
                ));
            }
        };
        let Some((key, canonical_url)) = parse_github_pr_url_strict(url) else {
            return Ok(err_resp(
                "COMMAND_REJECTED",
                "Pull request link rejected: unsupported",
                false,
            ));
        };
        let field = format!("prLink:{key}");
        let owner_fields = raw_fields.get(owner_sid);
        let mut existing_count = 0usize;
        let mut has_field = false;
        let mut prev_t = 0i64;
        if let Some(map) = owner_fields {
            for (name, value) in map {
                if name.starts_with("prLink:")
                    && let Some((_, _, t)) = read_pr_link_record(value)
                {
                    existing_count += 1;
                    if name == &field {
                        has_field = true;
                        prev_t = t;
                    }
                }
            }
        }
        if !has_field && existing_count >= MAX_SESSION_PR_LINKS {
            return Ok(err_resp(
                "COMMAND_REJECTED",
                "Pull request link rejected: limit",
                false,
            ));
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let t = now_ms.max(prev_t.saturating_add(1));
        let mut patch = BTreeMap::new();
        patch.insert(
            field,
            json!({
                "k": if link { "l" } else { "u" },
                "o": "a",
                "t": t,
            }),
        );
        dp.update_loro_session_meta_fields(workspace_id, owner_sid, &patch)?;
        if link {
            self.wake_workspace_supervisor(workspace_id);
            Ok(ok_json(json!({
                "linked": true,
                "sessionId": owner_sid,
                "url": canonical_url,
            })))
        } else {
            Ok(ok_json(json!({
                "linked": false,
                "unlinked": true,
                "sessionId": owner_sid,
                "url": canonical_url,
            })))
        }
    }

    fn list_session_pr_links(
        &self,
        calling_session_id: &str,
        metas: &BTreeMap<String, NormalizedSessionMeta>,
        raw_fields: &BTreeMap<String, Map<String, Value>>,
    ) -> Vec<Value> {
        let Ok((owner_sid, _)) = self.resolve_pr_link_owner(calling_session_id, metas) else {
            return Vec::new();
        };
        let Some(fields) = raw_fields.get(owner_sid) else {
            return Vec::new();
        };
        let mut items = Vec::new();
        for (name, value) in fields {
            let Some(raw_key) = name.strip_prefix("prLink:") else {
                continue;
            };
            let Some((k, o, t)) = read_pr_link_record(value) else {
                continue;
            };
            if k != "l" {
                continue;
            }
            let canonical_url = parse_github_pr_url_strict(raw_key)
                .map(|(_, u)| u)
                .unwrap_or_else(|| raw_key.to_string());
            items.push(json!({
                "url": canonical_url,
                "source": source_name_for_code(&o),
                "at": t,
                "status": "pending",
            }));
        }
        items
    }

    async fn mcp_remote_withdraw_input(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        target_session_id: &str,
        user_turn_id: &str,
    ) -> PortResult<AppResponse> {
        let (requester_uid, _auth_sid) = match self.authorize_mcp_caller(caller, workspace_id).await
        {
            Ok(pair) => pair,
            Err(err) => return Ok(mcp_outcome_err(map_port_err(err))),
        };
        let Some(dp) = self.data_plane.as_ref() else {
            return Ok(mcp_outcome_err(err_struct(
                "UNAVAILABLE",
                "Local data plane is not attached",
                true,
            )));
        };
        let (metas, _raw_fields) = match self
            .load_workspace_session_metas_with_raw(dp.as_ref(), workspace_id)
            .await
        {
            Ok(pair) => pair,
            Err(err) => return Ok(mcp_outcome_err(map_port_err(err))),
        };
        if let Some(requester_meta) = metas.get(&invoking_session_id.0) {
            if requester_meta.has_explicit_owner && requester_meta.owner_user_id != requester_uid.0
            {
                return Ok(mcp_outcome_err(err_struct(
                    "SESSION_PERMISSION_DENIED",
                    "Caller does not own the invoking session",
                    false,
                )));
            }
            if requester_meta.archived {
                return Ok(mcp_outcome_err(err_struct(
                    "SESSION_ARCHIVED",
                    format!(
                        "Archived session '{}' cannot withdraw inputs",
                        invoking_session_id.0
                    ),
                    false,
                )));
            }
        }
        let machines_by_id: BTreeMap<String, MachineEntry> = self
            .load_workspace_machines(dp.as_ref(), workspace_id)?
            .into_iter()
            .map(|m| (m.id.clone(), m))
            .collect();
        self.execute_withdraw_input_on_target(
            dp.as_ref(),
            workspace_id,
            invoking_session_id,
            &requester_uid,
            (&metas, &machines_by_id),
            (target_session_id, user_turn_id),
        )
        .await
    }

    async fn execute_withdraw_input_on_target(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        requester_uid: &UserId,
        (metas, machines_by_id): (
            &BTreeMap<String, NormalizedSessionMeta>,
            &BTreeMap<String, MachineEntry>,
        ),
        (session_id, user_turn_id): (&str, &str),
    ) -> PortResult<AppResponse> {
        let sid = match self.resolve_session_selector(
            Some(session_id),
            workspace_id,
            invoking_session_id,
            requester_uid,
            metas,
        ) {
            Ok(id) => id,
            Err(err) => return Ok(mcp_outcome_err(err)),
        };
        let Some(meta) = metas.get(&sid) else {
            return Ok(err_resp(
                "SESSION_NOT_FOUND",
                "Target session not found",
                false,
            ));
        };
        if let Err(err) =
            self.assert_session_manage_access(workspace_id, requester_uid, meta, machines_by_id)
        {
            return Ok(mcp_outcome_err(err));
        }
        if meta.archived {
            return Ok(err_resp(
                "SESSION_ARCHIVED",
                "Target session is archived",
                false,
            ));
        }
        let mut response = json!({
            "type": "session/withdraw-input_response",
            "sessionId": sid,
            "userTurnId": user_turn_id,
        });
        // Only the executing machine can serialize withdrawal against dispatch.
        if meta.machine_id != self.deps.machine_id.0 {
            let supports_withdraw = machines_by_id
                .get(&meta.machine_id)
                .and_then(|m| m.protocol_capabilities.get("sessionInputWithdraw"))
                .and_then(Value::as_u64)
                .is_some_and(|v| v >= 1);
            if !supports_withdraw {
                response["outcome"] = json!("error");
                response["error"] =
                    json!("Update the target machine daemon to withdraw queued inputs");
                return Ok(ok_json(response));
            }
            let Some(rh) = self.remote_sync_handle.read().clone() else {
                response["outcome"] = json!("error");
                response["error"] = json!("Target machine did not answer");
                return Ok(ok_json(response));
            };
            let rpc_input = lody_ports::RemoteMachineRpcProxyInput {
                workspace_id: workspace_id.0.clone(),
                target_machine_id: meta.machine_id.clone(),
                method: "session/withdraw-input".to_string(),
                params: json!({
                    "sessionId": sid,
                    "userTurnId": user_turn_id,
                    "requesterSessionId": invoking_session_id.0,
                    "userId": requester_uid.0,
                }),
                timeout_ms: 10_000,
                verified_session_control: true,
                requester_user_id: requester_uid.0.clone(),
            };
            let reply = tokio::task::spawn_blocking(move || rh.proxy_remote_machine_rpc(rpc_input))
                .await
                .ok()
                .and_then(Result::ok);
            let inner = reply.and_then(|v| {
                let candidate = v.get("result").cloned().unwrap_or(v);
                (candidate.get("type").and_then(Value::as_str)
                    == Some("session/withdraw-input_response"))
                .then_some(candidate)
            });
            if let Some(remote_resp) = inner {
                return Ok(ok_json(remote_resp));
            }
            response["outcome"] = json!("error");
            response["error"] = json!("Target machine did not answer");
        } else {
            let (outcome, changed) =
                withdraw_input(dp, workspace_id, meta, invoking_session_id, user_turn_id)?;
            response["outcome"] = json!(outcome);
            if let Some(room) = changed
                && let Some(sink) = self.push_sink_slot.read().clone()
            {
                sink.notify_room_updated(&workspace_id.0, room);
            }
        }
        Ok(ok_json(response))
    }
}

/// Match the stored sender before the status check, including retries. The storage
/// write rechecks the row stamp, pending status, machine and processing pointer.
fn withdraw_input(
    dp: &dyn DataPlaneSyncPort,
    workspace: &WorkspaceId,
    meta: &NormalizedSessionMeta,
    sender: &SessionId,
    tid: &str,
) -> PortResult<(&'static str, Option<DataPlaneRoom>)> {
    let roost = meta.history_backend.as_deref() == Some("roost");
    let room_for_meta = |is_roost: bool| {
        if is_roost {
            DataPlaneRoom::RoostStream {
                session_id: meta.id.clone(),
            }
        } else {
            DataPlaneRoom::Doc {
                doc_id: format!("session-{}", meta.id),
            }
        }
    };
    let row = if roost {
        dp.roost_read_raw_entries(workspace, &meta.id)?
            .into_iter()
            .rev()
            .find(|row| row["id"] == tid)
    } else {
        dp.read_loro_session_history_entry(workspace, &meta.id, tid)?
    };
    let Some(row) = row.filter(|row| row["role"] == "user") else {
        let mq_entry = dp
            .read_loro_session_mq_entries(workspace, &meta.id)?
            .into_iter()
            .find(|mq| mq.get("userTurnId").and_then(Value::as_str) == Some(tid));
        let Some(mq_entry) = mq_entry else {
            return Ok(("not_found", None));
        };
        if mq_entry["author"]["kind"] != "agent" || mq_entry["author"]["sessionId"] != sender.0 {
            return Ok(("not_owner", None));
        }
        let op_id = mq_entry["operationId"].as_str().unwrap_or("").to_string();
        if let Ok(Some(_)) = dp.mutate_loro_session_doc(
            workspace,
            &meta.id,
            roost,
            &lody_ports::LoroSessionDocMutation::WithdrawMqMessage {
                operation_id: op_id,
                turn_id: tid.to_string(),
            },
        ) {
            return Ok(("withdrawn", Some(room_for_meta(roost))));
        }
        let promoted_row = if roost {
            dp.roost_read_raw_entries(workspace, &meta.id)?
                .into_iter()
                .rev()
                .find(|row| row["id"] == tid)
        } else {
            dp.read_loro_session_history_entry(workspace, &meta.id, tid)?
        };
        if promoted_row.as_ref().is_some_and(|r| r["role"] == "user") {
            return Ok(("already_started", None));
        }
        return Ok(("already_withdrawn", None));
    };
    if row["author"]["kind"] != "agent" || row["author"]["sessionId"] != sender.0 {
        return Ok(("not_owner", None));
    }
    match row["status"].as_str() {
        Some("canceled") => return Ok(("already_withdrawn", None)),
        Some("pending" | "seen") => {}
        _ => return Ok(("already_started", None)),
    }
    let changed = dp.repair_user_turn_status_if_matches(
        workspace,
        &meta.id,
        &lody_ports::LoroUserTurnStatusRepair {
            turn_id: tid.into(),
            target_status: "canceled".into(),
            mark_read: false,
            expected_machine_id: meta.machine_id.clone(),
            fallback_is_roost: roost,
            expected_row_status: row["status"].as_str().map(str::to_owned),
            exact_row_status: true,
            expected_turn_stamp: row.get("timestamp").cloned(),
            check_turn_stamp: true,
        },
    )?;
    if !changed.applied {
        return Ok(("already_started", None));
    }
    let room = if changed.is_roost {
        DataPlaneRoom::RoostStream {
            session_id: meta.id.clone(),
        }
    } else {
        DataPlaneRoom::Doc {
            doc_id: format!("session-{}", meta.id),
        }
    };
    Ok(("withdrawn", Some(room)))
}

/// The agent submits an intent only. The signed-in user's client owns approval
/// and publication. The server never receives the private delivery keys.
mod share {
    use super::{McpStructuredError, Path, Url, Value, err_struct, json};
    use lody_core::e2ee::open_xwing_sealed_box;
    use lody_ports::BackendProfile;
    use loro_e2ee_core::xwing_hpke::XWingSecretSeed;
    use serde::{Deserialize, Serialize};
    use sha2::{Digest, Sha256};
    use std::{fs, io::Write, process::Stdio, time::Duration};
    use tokio::io::AsyncWriteExt;
    use zeroize::Zeroizing;

    type Result<T> = std::result::Result<T, McpStructuredError>;
    fn invalid() -> McpStructuredError {
        err_struct("INTERNAL_ERROR", "Share delivery unavailable", false)
    }
    fn unavailable() -> McpStructuredError {
        err_struct(
            "INTERNAL_ERROR",
            "Sharing is unavailable on this platform",
            false,
        )
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct Intent {
        pub workspace_id: String,
        pub source_session_id: String,
        pub requester_user_id: String,
        pub source_turn_id: String,
        pub request_id: String,
        pub purpose: String,
        pub session_ids: Vec<String>,
    }

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Key {
        public_key: String,
        private_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        xwing_public_key: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        xwing_seed: Option<String>,
    }
    impl Drop for Key {
        fn drop(&mut self) {
            use zeroize::Zeroize;
            self.private_key.zeroize();
            self.xwing_seed.zeroize();
        }
    }
    fn is_hex(s: &str, n: usize) -> bool {
        s.len() == n
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    }

    /// No PATH lookup or inherited configuration. Keys travel through pipes only.
    async fn openssl(args: &[&str], input: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        if !cfg!(unix) {
            return Err(unavailable());
        }
        let mut child = tokio::process::Command::new("/usr/bin/openssl")
            .env_clear()
            .current_dir("/")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| unavailable())?;
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut stdin = child.stdin.take().ok_or_else(invalid)?;
            stdin.write_all(input).await.map_err(|_| invalid())?;
            drop(stdin);
            let out = child.wait_with_output().await.map_err(|_| invalid())?;
            if !out.status.success() {
                return Err(invalid());
            }
            Ok(Zeroizing::new(out.stdout))
        })
        .await
        .map_err(|_| unavailable())?
    }

    async fn generate_key() -> Result<Key> {
        let pem = openssl(
            &[
                "genpkey",
                "-algorithm",
                "RSA",
                "-pkeyopt",
                "rsa_keygen_bits:2048",
            ],
            &[],
        )
        .await?;
        let private = openssl(&["pkcs8", "-topk8", "-nocrypt", "-outform", "DER"], &pem).await?;
        let public = openssl(&["pkey", "-pubout", "-outform", "DER"], &pem).await?;
        let seed = openssl(&["rand", "32"], &[]).await?;
        let secret =
            XWingSecretSeed::from_bytes(seed.as_slice().try_into().map_err(|_| invalid())?);
        let pk = secret.derive_public_key().map_err(|_| invalid())?;
        Ok(Key {
            public_key: hex::encode(&*public),
            private_key: hex::encode(&*private),
            xwing_seed: Some(hex::encode(&*seed)),
            xwing_public_key: Some(hex::encode(pk)),
        })
    }

    fn write_exclusive(path: &Path, bytes: &[u8]) -> Result<()> {
        let mut opts = fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| invalid())?;
        if file
            .write_all(bytes)
            .and_then(|()| file.sync_all())
            .is_err()
        {
            drop(file);
            fs::remove_file(path).map_err(|_| invalid())?;
            return Err(invalid());
        }
        Ok(())
    }

    // Identical scope and file encoding to the TS CLI. Never replace an existing
    // key, even after an interrupted submission or concurrent first request.
    async fn load_key(dir: &Path, intent: &Intent) -> Result<Key> {
        let scope = json!([
            intent.requester_user_id,
            intent.workspace_id,
            intent.requester_user_id,
            intent.source_session_id,
            intent.request_id
        ]);
        let path = dir.join(format!(
            "{}.json",
            hex::encode(Sha256::digest(scope.to_string().as_bytes()))
        ));
        if !path.try_exists().map_err(|_| invalid())? {
            let mut opts = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                opts.mode(0o700);
            }
            opts.recursive(true).create(dir).map_err(|_| invalid())?;
            let key = generate_key().await?;
            let tmp = dir.join(uuid::Uuid::new_v4().to_string());
            let bytes = Zeroizing::new(serde_json::to_vec(&key).map_err(|_| invalid())?);
            write_exclusive(&tmp, &bytes)?;
            let linked = fs::hard_link(&tmp, &path);
            fs::remove_file(tmp).map_err(|_| invalid())?;
            if let Err(e) = linked
                && e.kind() != std::io::ErrorKind::AlreadyExists
            {
                return Err(invalid());
            }
        }
        let metadata = fs::symlink_metadata(&path).map_err(|_| invalid())?;
        if !metadata.is_file() || metadata.len() > 16384 {
            return Err(invalid());
        }
        let bytes = Zeroizing::new(fs::read(path).map_err(|_| invalid())?);
        let key: Key = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if !is_hex(&key.public_key, 588)
            || !(2000..=8192).contains(&key.private_key.len())
            || !is_hex(&key.private_key, key.private_key.len())
        {
            return Err(invalid());
        }
        match (&key.xwing_public_key, &key.xwing_seed) {
            (None, None) => {}
            (Some(pk), Some(seed)) if is_hex(pk, 2432) && is_hex(seed, 64) => {}
            _ => return Err(invalid()),
        }
        Ok(key)
    }

    async fn delivery_url(dir: &Path, key: &Key, outcome: &Value) -> Result<String> {
        let envelope = &outcome["delivery"];
        let origin = envelope["origin"]
            .as_str()
            .filter(|s| s.len() <= 2048 && !s.contains(['?', '#']))
            .ok_or_else(invalid)?;
        let url = Url::parse(origin).map_err(|_| invalid())?;
        if !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || !(url.scheme() == "https"
                || (url.scheme() == "http"
                    && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        {
            return Err(invalid());
        }
        let id = outcome["shareId"]
            .as_str()
            .filter(|id| {
                (1..=128).contains(&id.len())
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
            .ok_or_else(invalid)?;
        let request = &outcome["shareRequestId"];
        let plaintext = match envelope["version"].as_u64() {
            Some(2) => {
                let seed = key.xwing_seed.as_ref().ok_or_else(invalid)?;
                let seed = Zeroizing::new(hex::decode(seed).map_err(|_| invalid())?);
                let sealed = envelope["sealed"]
                    .as_str()
                    .filter(|v| is_hex(v, 2496))
                    .ok_or_else(invalid)?;
                let aad = json!(["lody-share-delivery-v2", request, origin]).to_string();
                open_xwing_sealed_box(
                    seed.as_slice().try_into().map_err(|_| invalid())?,
                    b"lody-share-delivery/v2\0",
                    aad.as_bytes(),
                    &hex::decode(sealed).map_err(|_| invalid())?,
                )
                .map_err(|_| invalid())?
            }
            Some(1) => {
                let cipher = envelope["ciphertext"]
                    .as_str()
                    .filter(|v| is_hex(v, 512))
                    .ok_or_else(invalid)?;
                let label =
                    hex::encode(json!(["lody-share-delivery-v1", request, origin]).to_string());
                let private = Zeroizing::new(hex::decode(&key.private_key).map_err(|_| invalid())?);
                // LibreSSL pkeyutl expects PEM on stdin even with -keyform DER.
                let pem = openssl(&["pkcs8", "-inform", "DER", "-nocrypt"], &private).await?;
                let tmp = dir.join(uuid::Uuid::new_v4().to_string());
                let path = tmp.to_str().ok_or_else(invalid)?;
                write_exclusive(&tmp, &hex::decode(cipher).map_err(|_| invalid())?)?;
                let result = openssl(
                    &[
                        "pkeyutl",
                        "-decrypt",
                        "-inkey",
                        "/dev/stdin",
                        "-in",
                        path,
                        "-pkeyopt",
                        "rsa_padding_mode:oaep",
                        "-pkeyopt",
                        "rsa_oaep_md:sha256",
                        "-pkeyopt",
                        "rsa_mgf1_md:sha256",
                        "-pkeyopt",
                        &format!("rsa_oaep_label:{label}"),
                    ],
                    &pem,
                )
                .await;
                fs::remove_file(tmp).map_err(|_| invalid())?;
                result?
            }
            _ => return Err(invalid()),
        };
        let secret = std::str::from_utf8(&plaintext).map_err(|_| invalid())?;
        if !is_hex(secret, 64) {
            return Err(invalid());
        }
        Ok(format!(
            "{}/s/{id}#access=v1.{secret}",
            url.origin().ascii_serialization()
        ))
    }

    async fn call(
        client: &reqwest::Client,
        base: &str,
        method: &str,
        path: &str,
        args: &Value,
    ) -> Result<Value> {
        let offline = || {
            err_struct(
                "INTERNAL_ERROR",
                "Session sharing service unavailable",
                false,
            )
        };
        let mut response = client
            .post(format!("{base}/{method}"))
            .json(&json!({"path":path,"args":args,"format":"json"}))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| offline())?;
        let mut raw = Vec::new();
        while let Some(bytes) = response.chunk().await.map_err(|_| offline())? {
            if raw.len() + bytes.len() > 65536 {
                return Err(invalid());
            }
            raw.extend_from_slice(&bytes);
        }
        let mut env: Value = serde_json::from_slice(&raw).map_err(|_| invalid())?;
        if env["status"] != "success" {
            return Err(offline());
        }
        Ok(env["value"].take())
    }

    fn official(profile: &BackendProfile) -> bool {
        let id = lody_core::profile::ServerId::official_cloud();
        profile.profile_id.0 == id.0
            && lody_core::profile::ServerId::from_origin(&profile.server_origin)
                .is_ok_and(|origin| origin == id)
    }

    pub(super) fn enabled(profile: &BackendProfile) -> bool {
        use lody_ports::PlatformCapability;
        let discovery = &profile.discovery;
        // The built-in cloud profile declares only CloudSync. Submitting consent
        // is separate from publishing a share through the team sharing port.
        discovery.capabilities.has(PlatformCapability::TeamSharing)
            || (official(profile)
                && discovery.instance_id == profile.profile_id.0
                && discovery.capabilities.has(PlatformCapability::CloudSync))
    }

    fn credential_matches(creds: &Value, profile: &BackendProfile, intent: &Intent) -> bool {
        let matches = |field: &str, expected: &str| {
            creds
                .pointer(field)
                .is_none_or(|v| v.as_str() == Some(expected))
        };
        let mut bound = official(profile);
        for field in [
            "/serverOrigin",
            "/serverUrl",
            "/server/origin",
            "/server/url",
        ] {
            if let Some(value) = creds.pointer(field) {
                if value.as_str().is_none_or(|s| {
                    s.trim_end_matches('/') != profile.server_origin.trim_end_matches('/')
                }) {
                    return false;
                }
                bound = true;
            }
        }
        bound
            && matches("/user/id", &intent.requester_user_id)
            && ["/serverId", "/server/id", "/server/serverId"]
                .iter()
                .all(|field| matches(field, &profile.profile_id.0))
            && ["/workspaceId", "/workspace/id", "/workspace/workspaceId"]
                .iter()
                .all(|field| matches(field, &intent.workspace_id))
            && intent
                .requester_user_id
                .strip_prefix("svc_ws_")
                .is_none_or(|ws| ws == intent.workspace_id)
    }

    pub(super) async fn request(
        profile: &BackendProfile,
        data: &Path,
        intent: Intent,
    ) -> Result<Value> {
        let raw =
            Zeroizing::new(fs::read(data.join("credentials.json")).map_err(|_| unavailable())?);
        let creds: Value = serde_json::from_slice(&raw).map_err(|_| unavailable())?;
        let token = creds["token"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(unavailable)?;
        if !credential_matches(&creds, profile, &intent) {
            return Err(unavailable());
        }
        let endpoint = Url::parse(&profile.discovery.control_api_url).map_err(|_| unavailable())?;
        if !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(unavailable());
        }
        if endpoint.scheme() != "https"
            && !(endpoint.scheme() == "http"
                && matches!(
                    endpoint.host_str(),
                    Some("localhost" | "127.0.0.1" | "[::1]")
                ))
        {
            return Err(unavailable());
        }
        let base = endpoint
            .as_str()
            .trim_end_matches('/')
            .trim_end_matches("/api");
        let base = format!("{base}/api");
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| unavailable())?;
        // Check the exact token used for the mutation, including across account rotation.
        let identity = call(
            &client,
            &base,
            "query",
            "deviceAuth:listMyWorkspacesForCliToken",
            &json!({"token":token}),
        )
        .await?;
        if identity["valid"] != true || identity["userId"] != intent.requester_user_id {
            return Err(err_struct(
                "INTERNAL_ERROR",
                "MCP sharing requires the active user and CLI signed-in account to match. Use a machine signed in to your account, or share manually in the app.",
                false,
            ));
        }
        let dir = data.join("share-delivery-keys");
        let key = load_key(&dir, &intent).await?;
        let mut args = json!(intent);
        args["cliToken"] = json!(token);
        args["deliveryPublicKey"] = json!(key.public_key);
        if let Some(pk) = &key.xwing_public_key {
            args["deliveryXWingPublicKey"] = json!(pk)
        }
        let accepted = call(
            &client,
            &base,
            "mutation",
            "sessionSharing:requestFromCli",
            &args,
        )
        .await?;
        let record = accepted["shareRequestId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 512)
            .ok_or_else(invalid)?;
        if accepted["requestId"] != intent.request_id {
            return Err(invalid());
        }
        let query = json!({"cliToken":token,"workspaceId":intent.workspace_id,"sourceSessionId":intent.source_session_id,
            "requesterUserId":intent.requester_user_id,"shareRequestId":record,"deliveryPublicKey":key.public_key});
        let mut result = json!({"requestId":intent.request_id,"shareRequestId":record});
        let poll = async {
            loop {
                let outcome = call(
                    &client,
                    &base,
                    "query",
                    "sessionSharing:getRequestResultFromCli",
                    &query,
                )
                .await?;
                if outcome["requestId"] != intent.request_id || outcome["shareRequestId"] != record
                {
                    return Err(invalid());
                }
                result["status"] = outcome["status"].clone();
                match outcome["status"].as_str() {
                    Some("published") => {
                        result["url"] = json!(delivery_url(&dir, &key, &outcome).await?);
                        result["shareId"] = outcome["shareId"].clone();
                        return Ok(());
                    }
                    Some("cancelled" | "expired") => return Ok(()),
                    Some("confirmed" | "pending") => {
                        tokio::time::sleep(Duration::from_secs(1)).await
                    }
                    _ => return Err(invalid()),
                }
            }
        };
        match tokio::time::timeout(Duration::from_secs(25), poll).await {
            Ok(done) => done?,
            Err(_) if matches!(result["status"].as_str(), Some("pending" | "confirmed")) => {
                result["next"] = json!(
                    "Call lody_session_manage action share again with the same requestId, purpose and sessionIds to receive the result. No further user action is needed after approval."
                );
            }
            Err(_) => return Err(invalid()),
        }
        Ok(result)
    }

    #[cfg(test)]
    #[tokio::test]
    async fn published_share_binds_server_record_and_origin() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../../packages/e2ee-core/test/session-share-delivery-v2-vector.json"
        ))
        .unwrap();
        let case = &vectors["validCases"][0];
        let key = Key {
            public_key: String::new(),
            private_key: String::new(),
            xwing_public_key: None,
            xwing_seed: Some(case["xwingSeed"].as_str().unwrap().into()),
        };
        let mut outcome = json!({"shareRequestId":case["shareRequestId"],"shareId":"example","delivery":case["envelope"]});
        let dir = Path::new(".");
        let url = delivery_url(dir, &key, &outcome).await.unwrap();
        assert_eq!(
            url,
            format!(
                "https://app.lody.ai/s/example#access=v1.{}",
                case["secret"].as_str().unwrap()
            )
        );
        outcome["shareRequestId"] = case["callerRetryRequestId"].clone();
        assert!(delivery_url(dir, &key, &outcome).await.is_err());
        outcome["shareRequestId"] = case["shareRequestId"].clone();
        outcome["delivery"]["origin"] = json!("https://other.example");
        assert!(delivery_url(dir, &key, &outcome).await.is_err());
    }

    #[cfg(test)]
    #[cfg(unix)]
    #[tokio::test]
    async fn share_retry_reopens_the_same_key_and_never_replaces_unreadable_material() {
        let dir = tempfile::tempdir().unwrap();
        let intent = Intent {
            workspace_id: "ws".into(),
            requester_user_id: "uid".into(),
            source_session_id: "sender".into(),
            source_turn_id: "turn".into(),
            request_id: "req".into(),
            purpose: "review".into(),
            session_ids: vec!["sender".into()],
        };
        let key = load_key(dir.path(), &intent).await.unwrap();
        let retry = load_key(dir.path(), &intent).await.unwrap();
        assert_eq!(retry.public_key, key.public_key);
        assert_eq!(retry.xwing_public_key, key.xwing_public_key);
        let file = fs::read_dir(dir.path())
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let public = openssl(
            &["pkey", "-pubin", "-inform", "DER", "-pubout"],
            &hex::decode(&key.public_key).unwrap(),
        )
        .await
        .unwrap();
        let public_file = dir.path().join("public.pem");
        fs::write(&public_file, &*public).unwrap();
        let origin = "https://app.lody.ai";
        let label = hex::encode(json!(["lody-share-delivery-v1", "record", origin]).to_string());
        let secret = "a".repeat(64);
        let ciphertext = openssl(
            &[
                "pkeyutl",
                "-encrypt",
                "-pubin",
                "-inkey",
                public_file.to_str().unwrap(),
                "-pkeyopt",
                "rsa_padding_mode:oaep",
                "-pkeyopt",
                "rsa_oaep_md:sha256",
                "-pkeyopt",
                "rsa_mgf1_md:sha256",
                "-pkeyopt",
                &format!("rsa_oaep_label:{label}"),
            ],
            secret.as_bytes(),
        )
        .await
        .unwrap();
        let result = json!({"shareRequestId":"record","shareId":"published","delivery":{"version":1,"origin":origin,"ciphertext":hex::encode(&*ciphertext)}});
        assert_eq!(
            delivery_url(dir.path(), &retry, &result).await.unwrap(),
            format!("{origin}/s/published#access=v1.{secret}")
        );
        fs::write(&file, b"invalid").unwrap();
        assert!(load_key(dir.path(), &intent).await.is_err());
        assert_eq!(fs::read(file).unwrap(), b"invalid");
    }
}

#[cfg(test)]
mod queue_tests {
    use super::*;
    use lody_engine::LoroEngineHub;
    use lody_ports::MachineId;

    #[test]
    fn only_own_unclaimed_input_can_transition_to_canceled() {
        for backend in ["loro", "roost"] {
            let hub = LoroEngineHub::in_memory(MachineId("host".into()));
            let ws = WorkspaceId("ws".into());
            let fields = json!({"id":"target","machineId":"host","historyBackend":backend,"processingUserMsgId":"claimed"});
            let fields = fields.as_object().unwrap();
            let meta =
                crate::mcp_session_read_helpers::normalize_meta_from_fields("target", fields, 0);
            hub.create_loro_session_meta(&ws, "target", &fields.clone().into_iter().collect())
                .unwrap();
            for (id, status) in [
                ("claimed", "pending"),
                ("active", "processing"),
                ("queued", "pending"),
                ("read", "seen"),
            ] {
                hub.mutate_loro_session_doc(&ws,"target",backend=="roost",&LoroSessionDocMutation::AppendUserTurn{
                    turn_id:id.into(),user_id:"user".into(),
                    author:Some(json!({"v":1,"kind":"agent","sessionId":"sender","turnId":"source","name":"agent"})),
                    status:status.into(),text:"work".into(),items:None,input_config:json!({}),timestamp:"2026-12-15T00:00:00.000Z".into()
                }).unwrap();
            }
            let withdraw = |caller: &str, tid: &str| {
                withdraw_input(hub.as_ref(), &ws, &meta, &SessionId(caller.into()), tid).unwrap()
            };
            for (id, expected) in [
                ("absent", "not_found"),
                ("active", "already_started"),
                ("claimed", "already_started"),
            ] {
                assert_eq!(withdraw("sender", id), (expected, None), "{backend} {id}");
            }
            for id in ["queued", "read"] {
                assert_eq!(withdraw("other", id), ("not_owner", None));
                let (result, room) = withdraw("sender", id);
                assert_eq!(result, "withdrawn", "{backend} {id}");
                assert!(room.is_some());
                assert_eq!(withdraw("sender", id), ("already_withdrawn", None));
                assert_eq!(withdraw("other", id), ("not_owner", None));
            }
        }
    }

    #[test]
    fn parse_git_status_porcelain_v2_branch_matches_ts_semantics() {
        let normal = parse_git_status_porcelain_v2_branch(
            "# branch.oid 0123456789abcdef\n# branch.head feature/demo\n# branch.upstream origin/feature/demo\n# branch.ab +3 -1\n1 .M N... 100644 100644 100644 abc def file.rs\n? untracked.txt\n",
        );
        assert_eq!(normal.branch_name.as_deref(), Some("feature/demo"));
        assert!(!normal.detached);
        assert_eq!(normal.head_commit.as_deref(), Some("0123456"));
        assert_eq!(normal.remote_branch.as_deref(), Some("origin/feature/demo"));
        assert_eq!(normal.ahead_count, Some(3));
        assert!(normal.dirty);
        assert_eq!(normal.dirty_file_count, 2);

        let detached = parse_git_status_porcelain_v2_branch(
            "# branch.oid deadbeefcafebabe\n# branch.head (detached)\n",
        );
        assert!(detached.detached);
        assert!(detached.branch_name.is_none());
        assert_eq!(detached.head_commit.as_deref(), Some("deadbee"));
        assert!(!detached.dirty);
        assert_eq!(detached.dirty_file_count, 0);

        let unborn =
            parse_git_status_porcelain_v2_branch("# branch.oid (initial)\n# branch.head main\n");
        assert!(unborn.head_commit.is_none());
        assert_eq!(unborn.branch_name.as_deref(), Some("main"));
    }

    #[tokio::test]
    async fn probe_workdir_git_status_observes_branch_dirty_and_detached_head() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .status()
                .expect("run git");
            assert!(status.success(), "git {args:?} failed");
        };
        git(&["init", "-b", "main"]);
        std::fs::write(dir.path().join("README.md"), "hello\n").unwrap();
        git(&["add", "README.md"]);
        git(&["commit", "-m", "init"]);

        let clean = probe_workdir_git_status(dir.path()).await.unwrap();
        assert_eq!(clean.branch_name.as_deref(), Some("main"));
        assert!(!clean.detached);
        assert!(clean.head_commit.as_ref().is_some_and(|s| s.len() == 7));
        assert!(!clean.dirty);
        assert_eq!(clean.dirty_file_count, 0);

        std::fs::write(dir.path().join("scratch.txt"), "dirty\n").unwrap();
        let dirty = probe_workdir_git_status(dir.path()).await.unwrap();
        assert!(dirty.dirty);
        assert_eq!(dirty.dirty_file_count, 1);

        git(&["checkout", "--detach", "HEAD"]);
        let detached = probe_workdir_git_status(dir.path()).await.unwrap();
        assert!(detached.detached);
        assert!(detached.branch_name.is_none());
    }
}
