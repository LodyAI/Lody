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
        self.deps.pty.close_session_terminals(session_id);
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
            if req.machine_id.is_none() && self.machine_presence_status(&m.id) == "offline" {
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
                protocol_capabilities: json!({}),
            });

        let machines_json: Vec<Value> = authorized_machines
            .iter()
            .filter(|m| req.machine_id.is_none() || m.id == selected_machine_id)
            .map(|m| {
                let status = self.machine_presence_status(&m.id);
                json!({
                    "id": m.id,
                    "name": m.name,
                    "online": status == "online",
                    "onlineStatus": status,
                    "canUse": true,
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

        let mut raw_projects: Vec<(String, String, String)> = Vec::new();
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
                    raw_projects.push((pid.to_string(), name.to_string(), root_path.to_string()));
                }
            }
        }

        let mut local_projects_json = Vec::new();
        for (pid, name, root_path) in raw_projects {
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

            let mut git_obj = Map::new();
            if let Some(ref b) = meta.branch {
                git_obj.insert("branchName".to_string(), json!(b));
            }
            if let Some(base) = current_fields.and_then(|f| non_empty_str(f, "baseBranch")) {
                git_obj.insert("baseBranch".to_string(), json!(base));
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

        let synced = !self.is_connected_composition();
        let mut resp = Map::new();
        resp.insert("ok".to_string(), json!(true));
        resp.insert("changed".to_string(), json!(true));
        resp.insert("synced".to_string(), json!(synced));
        if !synced {
            resp.insert(
                "syncError".to_string(),
                json!("Remote workspace synchronization is pending"),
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
}
