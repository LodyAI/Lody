use crate::DaemonRuntime;
use crate::mcp_catalog_helpers::*;
use crate::mcp_catalog_official_mcp::{summarize_discovery_mcp, summarize_official_mcp_templates};
use crate::project_ops;
use lody_app::{
    AppResponse, McpCatalogMachineQuery, McpCatalogMachineScopedListQuery, McpCatalogMcpQuery,
    McpCatalogProjectQuery, McpCatalogQuery, McpCatalogResourceQuery, McpCatalogSource,
    McpProjectKind, McpStructuredError, PortError, PortErrorKind, PortResult, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_ports::backend::GithubRepository;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, MachineAccessCheck, MachineAccessDecision,
    MachineId, MachineMonitorSampler as _, RemoteMachinePresence,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Debug, Clone)]
pub(super) struct MachineEntry {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) owner_user_id: Option<String>,
    pub(super) host_type: Option<String>,
    pub(super) protocol_capabilities: Value,
}

#[derive(Debug, Clone)]
pub(super) struct RawAgentConfig {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) machine_id: String,
    pub(super) description: Option<String>,
    pub(super) cli_type: String,
    pub(super) agent_type: String,
    pub(super) runtime_overrides: Option<Value>,
}

#[derive(Debug, Clone)]
struct ProjectRow {
    id: String,
    name: String,
    machine_id: String,
    root_path: String,
    availability: Value,
}

impl DaemonRuntime {
    pub(crate) async fn mcp_catalog(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        query: McpCatalogQuery,
    ) -> PortResult<AppResponse> {
        let (requester_user_id, caller_sid) =
            self.authorize_mcp_caller(caller, &workspace_id).await?;
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();

        match query {
            McpCatalogQuery::Machines(q) => {
                self.catalog_list_machines(&workspace_id, &requester_user_id, &q, now_ms)
                    .await
            }
            McpCatalogQuery::Projects(q) => {
                self.catalog_list_projects(&workspace_id, &requester_user_id, &q)
                    .await
            }
            McpCatalogQuery::McpServers(q) => {
                let selected_ids = (!caller_sid.0.is_empty())
                    .then(|| {
                        let ctx = crate::invocation_context::resolve_active_invocation_context(
                            self,
                            caller,
                            &workspace_id,
                            &caller_sid,
                        )
                        .ok()
                        .flatten()?;
                        let arr = ctx.input_config.get("mcpServerIds")?.as_array()?;
                        Some(
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(ToOwned::to_owned)
                                .collect::<Vec<_>>(),
                        )
                    })
                    .flatten();
                self.catalog_list_mcp_servers(
                    &workspace_id,
                    &requester_user_id,
                    &q,
                    selected_ids.as_deref(),
                )
            }
            McpCatalogQuery::AgentConfigs(McpCatalogResourceQuery::List(q)) => {
                self.catalog_list_agent_configs(&workspace_id, &requester_user_id, &q, now_ms)
            }
            McpCatalogQuery::AgentConfigs(McpCatalogResourceQuery::Get { id }) => {
                self.catalog_get_agent_config(&workspace_id, &requester_user_id, &id, now_ms)
            }
            McpCatalogQuery::AgentRoles(McpCatalogResourceQuery::List(q)) => {
                self.catalog_list_agent_roles(&workspace_id, &requester_user_id, &q)
            }
            McpCatalogQuery::AgentRoles(McpCatalogResourceQuery::Get { id }) => {
                self.catalog_get_agent_role(&workspace_id, &requester_user_id, &id)
            }
            McpCatalogQuery::Members => {
                self.catalog_list_members(&workspace_id, &requester_user_id)
            }
            McpCatalogQuery::Bots(q) => {
                self.catalog_list_bots(&workspace_id, &requester_user_id, &caller_sid, &q)
            }
        }
    }

    pub(super) fn require_data_plane(&self) -> PortResult<&Arc<dyn DataPlaneSyncPort>> {
        self.data_plane.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "workspace data plane is unavailable",
            )
        })
    }

    pub(super) fn machine_presence_status(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> &'static str {
        if machine_id == self.deps.machine_id.0 {
            "online"
        } else if let Some(remote_sync) = self.remote_sync_handle_cloned() {
            match remote_sync.machine_presence(&workspace_id.0, machine_id) {
                RemoteMachinePresence::Online => "online",
                RemoteMachinePresence::Offline => "offline",
                RemoteMachinePresence::Unknown => "unknown",
            }
        } else if !self.is_connected_composition() {
            "offline"
        } else {
            "unknown"
        }
    }

    pub(super) fn machine_availability(
        &self,
        workspace_id: &WorkspaceId,
        machine: &MachineEntry,
    ) -> Value {
        match self.machine_presence_status(workspace_id, &machine.id) {
            "online" => json!({ "state": "available" }),
            "offline" => {
                if self.is_connected_composition() && machine.host_type.as_deref() == Some("cloud")
                {
                    json!({ "state": "available", "reason": "cloud_machine_auto_wake" })
                } else {
                    json!({ "state": "unavailable", "reason": "machine_offline" })
                }
            }
            _ => json!({ "state": "unknown", "reason": "presence_unavailable" }),
        }
    }

    pub(super) fn can_access_machine(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        machine: &MachineEntry,
        local_project_id: Option<&str>,
    ) -> PortResult<bool> {
        if let Some(backend) = &self.deps.backend {
            let decision = backend
                .control_plane()
                .verify_machine_access(&MachineAccessCheck {
                    workspace_id: workspace_id.clone(),
                    requester_user_id: requester_user_id.clone(),
                    machine_id: Some(MachineId(machine.id.clone())),
                    local_project_id: local_project_id.map(|p| LocalProjectId(p.to_string())),
                })?;
            return Ok(matches!(decision, MachineAccessDecision::Allowed));
        }
        if self.is_connected_composition() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "authorization control plane is unavailable",
            ));
        }
        // In local-only mode without a control plane, only this host machine is reachable;
        // never trust synced MachineMeta.ownerUserId for remote machines.
        if machine.id != self.deps.machine_id.0 {
            return Ok(false);
        }
        if let Some(owner) = machine.owner_user_id.as_deref()
            && requester_user_id.0 != "local-host"
            && owner != requester_user_id.0
        {
            return Ok(false);
        }
        Ok(true)
    }

    pub(super) fn load_workspace_machines(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<MachineEntry>> {
        let existence_rows = dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["e"])?;
        let mut active_rooms = BTreeSet::new();
        let mut tombstoned_rooms = BTreeSet::new();
        for (key, val) in existence_rows {
            if key.len() == 2 && key[1].starts_with("machine-") {
                if val.as_bool() == Some(true) {
                    active_rooms.insert(key[1].clone());
                } else if val.as_bool() == Some(false) {
                    tombstoned_rooms.insert(key[1].clone());
                }
            }
        }

        let mut grouped: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
        for room_id in &active_rooms {
            grouped.insert(room_id.clone(), Map::new());
        }
        if !active_rooms.is_empty() {
            let meta_rows = dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["m"])?;
            for (key, val) in meta_rows {
                if key.len() < 2 || !active_rooms.contains(&key[1]) {
                    continue;
                }
                let fields = grouped.entry(key[1].clone()).or_default();
                if key.len() == 2
                    && let Some(obj) = val.as_object()
                {
                    for (k, v) in obj {
                        fields.insert(k.clone(), v.clone());
                    }
                } else if key.len() >= 3 {
                    fields.insert(key[2].clone(), val);
                }
            }
        }

        let mut machines = Vec::new();
        for (room_id, fields) in grouped {
            let Some(fallback_id) = room_id.strip_prefix("machine-") else {
                continue;
            };
            let id = fields
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_id)
                .to_string();
            let name = fields
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id)
                .to_string();
            let owner_user_id = fields
                .get("ownerUserId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let host_type = fields
                .get("hostType")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let protocol_capabilities = fields
                .get("protocolCapabilities")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            machines.push(MachineEntry {
                id,
                name,
                owner_user_id,
                host_type,
                protocol_capabilities,
            });
        }

        let self_room = format!("machine-{}", self.deps.machine_id.0);
        if !self.is_connected_composition()
            && !active_rooms.contains(&self_room)
            && !tombstoned_rooms.contains(&self_room)
            && !machines.iter().any(|m| m.id == self.deps.machine_id.0)
        {
            machines.push(MachineEntry {
                id: self.deps.machine_id.0.clone(),
                name: self.deps.machine_id.0.clone(),
                owner_user_id: None,
                host_type: None,
                protocol_capabilities: json!({}),
            });
        }

        Ok(machines)
    }

    pub(super) fn resolve_machine_filter(
        &self,
        selector: Option<&str>,
        authorized: &[MachineEntry],
    ) -> Result<Option<String>, McpStructuredError> {
        let Some(sel) = selector.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if authorized.iter().any(|m| m.id == sel) {
            return Ok(Some(sel.to_string()));
        }
        match resolve_named_or_prefixed_index(
            sel,
            authorized.len(),
            |i| &authorized[i].id,
            |i| &authorized[i].name,
            "MACHINE_AMBIGUOUS",
            "Machine",
        ) {
            Ok(Some(idx)) => Ok(Some(authorized[idx].id.clone())),
            Ok(None) => Ok(Some(sel.to_string())),
            Err(err) => Err(err),
        }
    }

    pub(super) fn load_machine_rate_limits(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<ParsedRateLimitEntry>> {
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{machine_id}", workspace_id.0),
        };
        let mut out = Vec::new();
        for (key, value) in dp.flock_scan_prefix(workspace_id, &room, &["rateLimit"])? {
            if key.len() >= 4 && !key[1].trim().is_empty() {
                out.push(ParsedRateLimitEntry {
                    agent_config_id: Some(key[1].clone()),
                    value,
                });
            }
        }
        for (_key, value) in dp.flock_scan_prefix(workspace_id, &room, &["legacyRateLimit"])? {
            out.push(ParsedRateLimitEntry {
                agent_config_id: None,
                value,
            });
        }
        Ok(out)
    }

    pub(super) fn load_legacy_meta_agent_configs(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
    ) -> PortResult<BTreeMap<String, Value>> {
        let existence_rows = dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["e"])?;
        let mut active = BTreeSet::new();
        for (key, val) in existence_rows {
            if key.len() == 2 && key[1].starts_with("agent-") && val.as_bool() == Some(true) {
                active.insert(key[1].clone());
            }
        }
        if active.is_empty() {
            return Ok(BTreeMap::new());
        }
        let mut by_doc: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
        for doc_id in &active {
            by_doc.insert(doc_id.clone(), Map::new());
        }
        for (key, val) in dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["m"])? {
            if key.len() < 2 || !active.contains(&key[1]) {
                continue;
            }
            let fields = by_doc.entry(key[1].clone()).or_default();
            if key.len() == 2
                && let Some(obj) = val.as_object()
            {
                for (k, v) in obj {
                    fields.insert(k.clone(), v.clone());
                }
            } else if key.len() >= 3 {
                fields.insert(key[2].clone(), val);
            }
        }
        let mut out = BTreeMap::new();
        for (doc_id, fields) in by_doc {
            if let Some(cid) = doc_id.strip_prefix("agent-")
                && !cid.is_empty()
                && !fields.is_empty()
            {
                out.insert(cid.to_string(), Value::Object(fields));
            }
        }
        Ok(out)
    }

    pub(super) fn load_machine_configs_and_caps(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        legacy_meta: &BTreeMap<String, Value>,
    ) -> PortResult<(Vec<RawAgentConfig>, BTreeMap<String, Value>)> {
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{machine_id}", workspace_id.0),
        };
        let mut merged: BTreeMap<String, Value> = BTreeMap::new();
        for (cid, raw) in legacy_meta {
            if raw.get("machineId").and_then(Value::as_str).map(str::trim) == Some(machine_id) {
                merged.insert(cid.clone(), raw.clone());
            }
        }
        for (key, raw) in dp.flock_scan_prefix(workspace_id, &room, &["agentConfig"])? {
            if key.len() == 2 && !key[1].trim().is_empty() && raw.is_object() {
                merged.insert(key[1].clone(), raw);
            }
        }

        let mut configs = Vec::new();
        for (fallback_id, raw) in merged {
            let Some(obj) = raw.as_object() else {
                continue;
            };
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&fallback_id)
                .to_string();
            let row_machine = obj
                .get("machineId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(machine_id);
            if row_machine != machine_id {
                continue;
            }
            let Some(cli_type) = obj
                .get("cliType")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(agent_type) = obj
                .get("agentType")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(agent_type)
                .to_string();
            let description = obj
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            configs.push(RawAgentConfig {
                id,
                name,
                machine_id: row_machine.to_string(),
                description,
                cli_type: cli_type.to_string(),
                agent_type: agent_type.to_string(),
                runtime_overrides: obj.get("runtimeOverrides").cloned(),
            });
        }

        let mut caps = BTreeMap::new();
        for (key, raw) in dp.flock_scan_prefix(workspace_id, &room, &["acpCapability"])? {
            if key.len() == 2 && !key[1].trim().is_empty() && raw.is_object() {
                caps.insert(key[1].clone(), raw);
            }
        }
        Ok((configs, caps))
    }

    fn local_machine_resources(&self) -> Value {
        let Ok(snap) = self.machine_monitor.sample_machine_status(
            self.project_catalog_data_dir.as_deref(),
            true,
            &self.launch_mode,
        ) else {
            return Value::String("unavailable".to_string());
        };
        let mut obj = Map::new();
        if let Some(res) = snap.resources {
            obj.insert(
                "memory".to_string(),
                json!({
                    "totalGB": res.total_memory_gb,
                    "freeGB": res.free_memory_gb,
                }),
            );
            obj.insert("cpuUsagePercent".to_string(), json!(res.cpu_usage_percent));
        }
        if let Some(disk) = snap.disk {
            obj.insert(
                "disk".to_string(),
                json!({
                    "totalGB": disk.total_gb,
                    "freeGB": disk.free_gb,
                    "usedPercent": disk.used_percent,
                }),
            );
        }
        if obj.is_empty() {
            Value::String("unavailable".to_string())
        } else {
            Value::Object(obj)
        }
    }

    async fn catalog_list_machines(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        q: &McpCatalogMachineQuery,
        now_ms: i64,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let all_machines = self.load_workspace_machines(dp.as_ref(), workspace_id)?;

        let mut rows = Vec::new();
        for m in all_machines {
            if !self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                continue;
            }
            let status = self.machine_presence_status(workspace_id, &m.id);
            if let Some(wanted) = q.online_status
                && status != wanted.as_str()
            {
                continue;
            }
            if !matches_discovery_query(q.query.as_deref(), &[Some(&m.id), Some(&m.name)]) {
                continue;
            }
            rows.push(m);
        }

        let scope = json!(["machine", workspace_id.0, requester_user_id.0]);
        let mut filters = Map::new();
        if let Some(ref query_str) = q.query {
            filters.insert("query".to_string(), json!(query_str));
        }
        if let Some(status) = q.online_status {
            filters.insert("onlineStatus".to_string(), json!(status.as_str()));
        }
        if let Some(inc) = q.include_resources {
            filters.insert("includeResources".to_string(), json!(inc));
        }
        if let Some(v) = q.verbose {
            filters.insert("verbose".to_string(), json!(v));
        }

        let page = match discovery_page(
            rows,
            q.limit,
            q.cursor.as_deref(),
            &scope,
            &Value::Object(filters),
            |m| row_sort_key("machine", Some(&m.id), &m.id),
        )? {
            Ok(page) => page,
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };

        let include_resources = q.include_resources == Some(true);
        let verbose = q.verbose == Some(true);
        let remote_handle = if include_resources {
            self.remote_sync_handle.read().clone()
        } else {
            None
        };
        let mut items = Vec::with_capacity(page.items.len());
        let mut remote_resource_jobs: Vec<(usize, String, bool)> = Vec::new();
        for m in page.items {
            let status = self.machine_presence_status(workspace_id, &m.id);
            let has_disk_cap = m
                .protocol_capabilities
                .get("machineDiskStatus")
                .and_then(Value::as_u64)
                .is_some_and(|v| v >= 1);
            let mut obj = Map::new();
            obj.insert("id".to_string(), json!(m.id));
            obj.insert("name".to_string(), json!(m.name));
            obj.insert("onlineStatus".to_string(), json!(status));
            obj.insert("canUse".to_string(), json!(true));
            obj.insert(
                "availability".to_string(),
                self.machine_availability(workspace_id, &m),
            );
            if verbose {
                obj.insert("protocolCapabilities".to_string(), m.protocol_capabilities);
            }
            if let Ok(rate_limits) = self.load_machine_rate_limits(dp.as_ref(), workspace_id, &m.id)
            {
                let quota = summarize_machine_quota(&rate_limits, now_ms);
                if !quota.is_empty() {
                    obj.insert("quota".to_string(), Value::Array(quota));
                }
            }
            if include_resources {
                let res = if m.id == self.deps.machine_id.0 && status != "offline" {
                    self.local_machine_resources()
                } else {
                    if status != "offline" && remote_handle.is_some() {
                        remote_resource_jobs.push((items.len(), m.id.clone(), has_disk_cap));
                    }
                    Value::String("unavailable".to_string())
                };
                obj.insert("resources".to_string(), res);
            }
            items.push(Value::Object(obj));
        }

        if let Some(rh) = remote_handle
            && !remote_resource_jobs.is_empty()
        {
            let ws_id = workspace_id.0.clone();
            let requester_id = requester_user_id.0.clone();
            let mut fetched = Vec::with_capacity(remote_resource_jobs.len());
            for chunk in remote_resource_jobs.chunks(4) {
                let mut handles = Vec::with_capacity(chunk.len());
                for &(idx, ref mid, include_disk) in chunk {
                    let rh = Arc::clone(&rh);
                    let ws_id = ws_id.clone();
                    let requester_id = requester_id.clone();
                    let mid = mid.clone();
                    handles.push(tokio::task::spawn_blocking(move || {
                        let params = if include_disk {
                            json!({ "includeDisk": true })
                        } else {
                            json!({})
                        };
                        let rpc_input = lody_ports::RemoteMachineRpcProxyInput {
                            workspace_id: ws_id,
                            target_machine_id: mid,
                            method: "machine/status".to_string(),
                            params,
                            timeout_ms: 5_000,
                            verified_session_control: false,
                            requester_user_id: requester_id,
                        };
                        let res = rh.proxy_remote_machine_rpc(rpc_input).ok().and_then(|v| {
                            let inner = v.get("result").unwrap_or(&v);
                            if inner.get("success").and_then(Value::as_bool) != Some(true) {
                                return None;
                            }
                            let mut out = Map::new();
                            if let Some(r) = inner.get("resources").and_then(Value::as_object) {
                                out.insert(
                                    "memory".to_string(),
                                    json!({
                                        "totalGB": r.get("totalMemoryGB"),
                                        "freeGB": r.get("freeMemoryGB"),
                                    }),
                                );
                                if let Some(cpu) = r.get("cpuUsagePercent") {
                                    out.insert("cpuUsagePercent".to_string(), cpu.clone());
                                }
                            }
                            if let Some(disk) = inner.get("disk") {
                                out.insert("disk".to_string(), disk.clone());
                            }
                            (!out.is_empty()).then_some(Value::Object(out))
                        });
                        (idx, res)
                    }));
                }
                for handle in handles {
                    if let Ok(pair) = handle.await {
                        fetched.push(pair);
                    }
                }
            }
            for (idx, maybe_res) in fetched {
                if let Some(res) = maybe_res
                    && let Some(obj) = items.get_mut(idx).and_then(Value::as_object_mut)
                {
                    obj.insert("resources".to_string(), res);
                }
            }
        }

        let mut payload = Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("workspaceId".to_string(), json!(workspace_id.0));
        payload.insert("items".to_string(), Value::Array(items));
        payload.insert("hasMore".to_string(), json!(page.has_more));
        if let Some(next_cursor) = page.next_cursor {
            payload.insert("nextCursor".to_string(), json!(next_cursor));
        }
        Ok(ok_catalog_json(Value::Object(payload)))
    }

    pub(crate) async fn github_repositories(
        &self,
        workspace: &WorkspaceId,
        requester: &UserId,
        query: Option<&str>,
        limit: Option<usize>,
    ) -> PortResult<Vec<GithubRepository>> {
        let Some(backend) = self.deps.backend.clone() else {
            return Ok(Vec::new());
        };
        let workspace = workspace.clone();
        let requester = requester.clone();
        let query = query.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            backend.list_github_repositories(&workspace, &requester, query.as_deref(), limit)
        })
        .await
        .map_err(|_| PortError::new(PortErrorKind::Internal, "GitHub catalog task failed"))?
    }

    async fn catalog_list_projects(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        q: &McpCatalogProjectQuery,
    ) -> PortResult<AppResponse> {
        let scope = json!(["project", workspace_id.0, requester_user_id.0]);
        let mut filters = Map::new();
        if let Some(ref query_str) = q.query {
            filters.insert("query".to_string(), json!(query_str));
        }
        if let Some(ref mid) = q.machine_id {
            filters.insert("machineId".to_string(), json!(mid));
        }
        if let Some(kind) = q.kind {
            filters.insert("kind".to_string(), json!(kind));
        }

        let mut rows = Vec::new();
        if q.kind != Some(McpProjectKind::Github) {
            let local = match self.local_project_rows(workspace_id, requester_user_id, q)? {
                Ok(rows) => rows,
                Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
            };
            rows.extend(local.into_iter().map(|p| (
                row_sort_key("local", Some(&p.machine_id), &p.id),
                json!({
                    "id": p.id, "name": p.name, "kind": "local",
                    "machineId": p.machine_id, "rootPath": p.root_path, "availability": p.availability,
                }),
            )));
        }
        if q.kind != Some(McpProjectKind::Local) && q.machine_id.is_none() {
            // A backend without a repository catalog can still list local projects.
            let repos = match self
                .github_repositories(workspace_id, requester_user_id, q.query.as_deref(), None)
                .await
            {
                Err(err)
                    if q.kind.is_none() && err.kind() == PortErrorKind::CapabilityUnavailable =>
                {
                    Vec::new()
                }
                result => result?,
            };
            rows.extend(repos.into_iter().map(|repo| {
                (
                    row_sort_key("github", None, &repo.full_name),
                    json!({
                        "id": repo.full_name, "name": repo.full_name,
                        "kind": "github", "repoFullName": repo.full_name,
                    }),
                )
            }));
        }
        let page = match discovery_page(
            rows,
            q.limit,
            q.cursor.as_deref(),
            &scope,
            &Value::Object(filters),
            |(key, _)| key.clone(),
        )? {
            Ok(page) => page,
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };
        let items: Vec<Value> = page.items.into_iter().map(|(_, item)| item).collect();

        let mut payload = Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("workspaceId".to_string(), json!(workspace_id.0));
        payload.insert("items".to_string(), Value::Array(items));
        payload.insert("hasMore".to_string(), json!(page.has_more));
        if let Some(next_cursor) = page.next_cursor {
            payload.insert("nextCursor".to_string(), json!(next_cursor));
        }
        Ok(ok_catalog_json(Value::Object(payload)))
    }

    fn local_project_rows(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        q: &McpCatalogProjectQuery,
    ) -> PortResult<Result<Vec<ProjectRow>, McpStructuredError>> {
        let all_machines = if let Some(dp) = &self.data_plane {
            self.load_workspace_machines(dp.as_ref(), workspace_id)?
        } else {
            vec![MachineEntry {
                id: self.deps.machine_id.0.clone(),
                name: self.deps.machine_id.0.clone(),
                owner_user_id: None,
                host_type: None,
                protocol_capabilities: json!({}),
            }]
        };
        let mut authorized = Vec::new();
        for m in all_machines {
            if self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                authorized.push(m);
            }
        }
        let effective_machine_id =
            match self.resolve_machine_filter(q.machine_id.as_deref(), &authorized) {
                Ok(mid) => mid,
                Err(err) => return Ok(Err(err)),
            };

        let mut rows = Vec::new();
        for m in &authorized {
            if let Some(ref wanted_mid) = effective_machine_id
                && &m.id != wanted_mid
            {
                continue;
            }
            let availability = self.machine_availability(workspace_id, m);
            if m.id == self.deps.machine_id.0 {
                let local_projects =
                    project_ops::with_project_store(&self.deps, workspace_id, |store| {
                        store.list_projects()
                    })?;
                for proj in local_projects {
                    if !self.can_access_machine(
                        workspace_id,
                        requester_user_id,
                        m,
                        Some(&proj.project_id.0),
                    )? {
                        continue;
                    }
                    let root_path = proj.root_path.to_string_lossy().into_owned();
                    if matches_discovery_query(
                        q.query.as_deref(),
                        &[Some(&proj.project_id.0), Some(&proj.name), Some(&root_path)],
                    ) {
                        rows.push(ProjectRow {
                            id: proj.project_id.0,
                            name: proj.name,
                            machine_id: m.id.clone(),
                            root_path,
                            availability: availability.clone(),
                        });
                    }
                }
            } else if let Some(dp) = &self.data_plane {
                let room = DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:{}", workspace_id.0, m.id),
                };
                for (key, val) in dp.flock_scan_prefix(workspace_id, &room, &["localProject"])? {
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
                    let (Some(pid), Some(name), Some(root_path)) = (pid, name, root_path) else {
                        continue;
                    };
                    if !self.can_access_machine(workspace_id, requester_user_id, m, Some(pid))? {
                        continue;
                    }
                    if matches_discovery_query(
                        q.query.as_deref(),
                        &[Some(pid), Some(name), Some(root_path)],
                    ) {
                        rows.push(ProjectRow {
                            id: pid.to_string(),
                            name: name.to_string(),
                            machine_id: m.id.clone(),
                            root_path: root_path.to_string(),
                            availability: availability.clone(),
                        });
                    }
                }
            }
        }

        Ok(Ok(rows))
    }

    fn catalog_list_mcp_servers(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        q: &McpCatalogMcpQuery,
        selected_ids: Option<&[String]>,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
        };
        let mut servers: Vec<(String, Value)> = Vec::new();
        for (key, raw) in dp.flock_scan_prefix(workspace_id, &wf_room, &["mcpServer"])? {
            if key.len() == 2 && !key[1].trim().is_empty() && raw.is_object() {
                servers.push((key[1].clone(), raw));
            }
        }

        let rows: Vec<Value> = if q.source == Some(McpCatalogSource::Official) {
            summarize_official_mcp_templates(&servers)
        } else {
            servers
                .iter()
                .filter_map(|(id, raw)| summarize_discovery_mcp(id, raw, selected_ids))
                .collect()
        };

        let filtered: Vec<Value> = rows
            .into_iter()
            .filter(|row| {
                matches_discovery_query(
                    q.query.as_deref(),
                    &[
                        row.get("id").and_then(Value::as_str),
                        row.get("name").and_then(Value::as_str),
                        row.get("description").and_then(Value::as_str),
                    ],
                )
            })
            .collect();

        let scope = json!(["mcp", workspace_id.0, requester_user_id.0]);
        let mut filters = Map::new();
        if let Some(ref query_str) = q.query {
            filters.insert("query".to_string(), json!(query_str));
        }
        if let Some(source) = q.source {
            filters.insert("source".to_string(), json!(source));
        }

        let page = match discovery_page(
            filtered,
            q.limit,
            q.cursor.as_deref(),
            &scope,
            &Value::Object(filters),
            |row| {
                let id = row.get("id").and_then(Value::as_str).unwrap_or("");
                row_sort_key("mcp", None, id)
            },
        )? {
            Ok(page) => page,
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };

        let mut payload = Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("workspaceId".to_string(), json!(workspace_id.0));
        payload.insert("items".to_string(), Value::Array(page.items));
        payload.insert("hasMore".to_string(), json!(page.has_more));
        if let Some(next_cursor) = page.next_cursor {
            payload.insert("nextCursor".to_string(), json!(next_cursor));
        }
        Ok(ok_catalog_json(Value::Object(payload)))
    }

    fn build_agent_config_rows(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        machine_filter: Option<&str>,
        now_ms: i64,
    ) -> PortResult<Vec<(RawAgentConfig, Value)>> {
        let all_machines = self.load_workspace_machines(dp, workspace_id)?;
        let mut authorized = Vec::new();
        for m in all_machines {
            if self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                authorized.push(m);
            }
        }
        let legacy_meta = self.load_legacy_meta_agent_configs(dp, workspace_id)?;
        let mut rows = Vec::new();
        for m in &authorized {
            if let Some(wanted) = machine_filter
                && m.id != wanted
            {
                continue;
            }
            let (configs, caps) =
                self.load_machine_configs_and_caps(dp, workspace_id, &m.id, &legacy_meta)?;
            let rate_limits = self
                .load_machine_rate_limits(dp, workspace_id, &m.id)
                .unwrap_or_default();
            let base_avail = self.machine_availability(workspace_id, m);
            for cfg in configs {
                let cap = readable_acp_capability_for_config(
                    caps.get(&cfg.id),
                    &cfg.cli_type,
                    &cfg.agent_type,
                    cfg.runtime_overrides.as_ref(),
                );
                let avail = if base_avail.get("state").and_then(Value::as_str) == Some("available")
                    && let Some(reset_at) =
                        agent_config_quota_reset_at(&rate_limits, &cfg.id, now_ms)
                {
                    json!({
                        "state": "unavailable",
                        "reason": "quota_exhausted",
                        "availableAt": reset_at,
                    })
                } else {
                    base_avail.clone()
                };
                let summary = summarize_discovery_agent(
                    crate::mcp_catalog_helpers::DiscoveryAgentSummaryInput {
                        id: &cfg.id,
                        name: &cfg.name,
                        machine_id: &cfg.machine_id,
                        description: cfg.description.as_deref(),
                        cli_type: &cfg.cli_type,
                        agent_type: &cfg.agent_type,
                        capability: cap,
                        availability: avail,
                    },
                );
                rows.push((cfg, summary));
            }
        }
        Ok(rows)
    }

    fn catalog_list_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        q: &McpCatalogMachineScopedListQuery,
        now_ms: i64,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let all_machines = self.load_workspace_machines(dp.as_ref(), workspace_id)?;
        let mut authorized = Vec::new();
        for m in all_machines {
            if self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                authorized.push(m);
            }
        }
        let effective_machine_id =
            match self.resolve_machine_filter(q.machine_id.as_deref(), &authorized) {
                Ok(mid) => mid,
                Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
            };
        let rows = self.build_agent_config_rows(
            dp.as_ref(),
            workspace_id,
            requester_user_id,
            effective_machine_id.as_deref(),
            now_ms,
        )?;

        let filtered: Vec<Value> = rows
            .into_iter()
            .filter(|(cfg, _)| {
                matches_discovery_query(
                    q.query.as_deref(),
                    &[Some(&cfg.id), Some(&cfg.name), cfg.description.as_deref()],
                ) && effective_machine_id
                    .as_deref()
                    .is_none_or(|mid| cfg.machine_id == mid)
            })
            .map(|(_, summary)| summary)
            .collect();

        let scope = json!(["agent_config", workspace_id.0, requester_user_id.0]);
        let mut filters = Map::new();
        if let Some(ref query_str) = q.query {
            filters.insert("query".to_string(), json!(query_str));
        }
        if let Some(ref mid) = q.machine_id {
            filters.insert("machineId".to_string(), json!(mid));
        }

        let page = match discovery_page(
            filtered,
            q.limit,
            q.cursor.as_deref(),
            &scope,
            &Value::Object(filters),
            |row| {
                let mid = row.get("machineId").and_then(Value::as_str);
                let id = row.get("id").and_then(Value::as_str).unwrap_or("");
                row_sort_key("agent_config", mid, id)
            },
        )? {
            Ok(page) => page,
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };

        let mut payload = Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("workspaceId".to_string(), json!(workspace_id.0));
        payload.insert("items".to_string(), Value::Array(page.items));
        payload.insert("hasMore".to_string(), json!(page.has_more));
        if let Some(next_cursor) = page.next_cursor {
            payload.insert("nextCursor".to_string(), json!(next_cursor));
        }
        Ok(ok_catalog_json(Value::Object(payload)))
    }

    fn catalog_get_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        id_selector: &str,
        now_ms: i64,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let rows = self.build_agent_config_rows(
            dp.as_ref(),
            workspace_id,
            requester_user_id,
            None,
            now_ms,
        )?;
        let resolved_idx = match resolve_named_or_prefixed_index(
            id_selector,
            rows.len(),
            |i| &rows[i].0.id,
            |i| &rows[i].0.name,
            "AGENT_CONFIG_AMBIGUOUS",
            "Agent config",
        ) {
            Ok(Some(idx)) => idx,
            Ok(None) => {
                let cands: Vec<HintCandidate> = rows
                    .iter()
                    .map(|(cfg, _)| HintCandidate {
                        id: cfg.id.clone(),
                        name: Some(cfg.name.clone()),
                        slug: None,
                        alias: None,
                    })
                    .collect();
                let suffix = format_did_you_mean_suffix(id_selector, &cands);
                return Ok(catalog_err(
                    "RESOURCE_NOT_FOUND",
                    format!(
                        "RESOURCE_NOT_FOUND: resource does not exist or is not readable.{suffix}"
                    ),
                    false,
                ));
            }
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };
        let item = rows[resolved_idx].1.clone();
        Ok(ok_catalog_json(json!({
            "ok": true,
            "workspaceId": workspace_id.0,
            "item": item,
        })))
    }

    fn build_agent_role_rows(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        roles: &[ParsedAgentRole],
        machine_filter: Option<&str>,
        include_prompt_prefix: bool,
    ) -> PortResult<(Vec<MachineEntry>, BTreeSet<String>, Vec<Value>)> {
        let all_machines = self.load_workspace_machines(dp, workspace_id)?;
        let role_machines: BTreeSet<&str> = roles
            .iter()
            .flat_map(|r| r.targets.iter().map(|t| t.machine_id.as_str()))
            .collect();

        let mut authorized = Vec::new();
        let mut authorized_ids = BTreeSet::new();
        for m in all_machines {
            if let Some(wanted) = machine_filter
                && m.id != wanted
            {
                continue;
            }
            if !role_machines.contains(m.id.as_str()) {
                continue;
            }
            if self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                authorized_ids.insert(m.id.clone());
                authorized.push(m);
            }
        }

        let legacy_meta = self.load_legacy_meta_agent_configs(dp, workspace_id)?;
        let mut configs_by_id: BTreeMap<String, RawAgentConfig> = BTreeMap::new();
        let mut caps_by_machine_cfg: BTreeMap<(String, String), Value> = BTreeMap::new();
        for m in &authorized {
            let (configs, caps) =
                self.load_machine_configs_and_caps(dp, workspace_id, &m.id, &legacy_meta)?;
            for cfg in configs {
                configs_by_id.insert(cfg.id.clone(), cfg);
            }
            for (cid, cap) in caps {
                caps_by_machine_cfg.insert((m.id.clone(), cid), cap);
            }
        }

        let mut rows = Vec::new();
        for role in roles {
            let machine_count = role.targets.len();
            for target in &role.targets {
                if let Some(wanted) = machine_filter
                    && target.machine_id != wanted
                {
                    continue;
                }
                let availability = if !authorized_ids.contains(&target.machine_id) {
                    json!({ "state": "unavailable", "reason": "machine_inaccessible_or_missing" })
                } else if let Some(cfg) = configs_by_id.get(&target.agent_config_id) {
                    if cfg.machine_id != target.machine_id {
                        json!({ "state": "unavailable", "reason": "agent_config_machine_mismatch" })
                    } else {
                        let base = authorized
                            .iter()
                            .find(|m| m.id == target.machine_id)
                            .map(|m| self.machine_availability(workspace_id, m))
                            .unwrap_or_else(|| {
                                json!({ "state": "unavailable", "reason": "machine_inaccessible_or_missing" })
                            });
                        let cap = readable_acp_capability_for_config(
                            caps_by_machine_cfg.get(&(target.machine_id.clone(), cfg.id.clone())),
                            &cfg.cli_type,
                            &cfg.agent_type,
                            cfg.runtime_overrides.as_ref(),
                        );
                        if base.get("state").and_then(Value::as_str) == Some("available") {
                            if let Some(cap_val) = cap {
                                if let Some(issue) =
                                    find_agent_role_run_config_issue(&target.run_config, cap_val)
                                {
                                    json!({ "state": "unavailable", "reason": issue })
                                } else {
                                    base
                                }
                            } else {
                                json!({ "state": "unknown", "reason": "capabilities_unreported" })
                            }
                        } else {
                            base
                        }
                    }
                } else {
                    json!({ "state": "unavailable", "reason": "agent_config_missing" })
                };

                let mut obj = Map::new();
                obj.insert("id".to_string(), json!(role.id));
                obj.insert("name".to_string(), json!(role.name));
                if let Some(ref alias) = target.alias {
                    obj.insert("alias".to_string(), json!(alias));
                }
                obj.insert("description".to_string(), json!(role.description));
                obj.insert("machineId".to_string(), json!(target.machine_id));
                obj.insert("machineCount".to_string(), json!(machine_count));
                obj.insert("agentConfigId".to_string(), json!(target.agent_config_id));
                obj.insert("visibility".to_string(), json!(role.visibility));
                obj.insert("revision".to_string(), json!(role.revision));
                obj.insert("runConfig".to_string(), target.run_config.clone());
                obj.insert("availability".to_string(), availability);
                if include_prompt_prefix && let Some(ref prefix) = role.prompt_prefix {
                    obj.insert("promptPrefix".to_string(), json!(prefix));
                }
                rows.push(Value::Object(obj));
            }
        }
        Ok((authorized, authorized_ids, rows))
    }

    pub(super) fn load_readable_agent_roles(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
    ) -> PortResult<Vec<ParsedAgentRole>> {
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
        };
        let mut out = Vec::new();
        for (key, raw) in dp.flock_scan_prefix(workspace_id, &wf_room, &["agentRole"])? {
            if key.len() != 2 || key[1].trim().is_empty() {
                continue;
            }
            let Some(parsed) = parse_agent_role(&key[1], &raw) else {
                continue;
            };
            if can_read_agent_role(&parsed, &requester_user_id.0) {
                out.push(parsed);
            }
        }
        Ok(out)
    }

    fn catalog_list_agent_roles(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        q: &McpCatalogMachineScopedListQuery,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let all_machines = self.load_workspace_machines(dp.as_ref(), workspace_id)?;
        let mut authorized_machines = Vec::new();
        for m in all_machines {
            if self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                authorized_machines.push(m);
            }
        }
        let effective_machine_id =
            match self.resolve_machine_filter(q.machine_id.as_deref(), &authorized_machines) {
                Ok(mid) => mid,
                Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
            };
        let readable_roles =
            self.load_readable_agent_roles(dp.as_ref(), workspace_id, requester_user_id)?;
        let (_, _, rows) = self.build_agent_role_rows(
            dp.as_ref(),
            workspace_id,
            requester_user_id,
            &readable_roles,
            effective_machine_id.as_deref(),
            false,
        )?;

        let filtered: Vec<Value> = rows
            .into_iter()
            .filter(|row| {
                matches_discovery_query(
                    q.query.as_deref(),
                    &[
                        row.get("id").and_then(Value::as_str),
                        row.get("name").and_then(Value::as_str),
                        row.get("description").and_then(Value::as_str),
                    ],
                ) && effective_machine_id
                    .as_deref()
                    .is_none_or(|mid| row.get("machineId").and_then(Value::as_str) == Some(mid))
            })
            .collect();

        let scope = json!(["agent_role", workspace_id.0, requester_user_id.0]);
        let mut filters = Map::new();
        if let Some(ref query_str) = q.query {
            filters.insert("query".to_string(), json!(query_str));
        }
        if let Some(ref mid) = q.machine_id {
            filters.insert("machineId".to_string(), json!(mid));
        }

        let page = match discovery_page(
            filtered,
            q.limit,
            q.cursor.as_deref(),
            &scope,
            &Value::Object(filters),
            |row| {
                let mid = row.get("machineId").and_then(Value::as_str);
                let id = row.get("id").and_then(Value::as_str).unwrap_or("");
                row_sort_key("agent_role", mid, id)
            },
        )? {
            Ok(page) => page,
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };

        let mut payload = Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("workspaceId".to_string(), json!(workspace_id.0));
        payload.insert("items".to_string(), Value::Array(page.items));
        payload.insert("hasMore".to_string(), json!(page.has_more));
        if let Some(next_cursor) = page.next_cursor {
            payload.insert("nextCursor".to_string(), json!(next_cursor));
        }
        Ok(ok_catalog_json(Value::Object(payload)))
    }

    fn catalog_get_agent_role(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        selector: &str,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let readable_roles =
            self.load_readable_agent_roles(dp.as_ref(), workspace_id, requester_user_id)?;
        let all_machines = self.load_workspace_machines(dp.as_ref(), workspace_id)?;
        let mut machine_names = BTreeMap::new();
        let mut authorized_ids = BTreeSet::new();
        for m in all_machines {
            machine_names.insert(m.id.clone(), m.name.clone());
            if self.can_access_machine(workspace_id, requester_user_id, &m, None)? {
                authorized_ids.insert(m.id);
            }
        }

        let (resolved_id, preferred_machine) = match resolve_agent_role_selector(
            selector,
            &readable_roles,
            &machine_names,
            &authorized_ids,
        ) {
            Ok(res) => res,
            Err(err) => return Ok(catalog_err(err.code, err.message, err.retryable)),
        };

        let matched_roles: Vec<ParsedAgentRole> = readable_roles
            .into_iter()
            .filter(|r| r.id == resolved_id)
            .collect();
        let (_, _, rows) = self.build_agent_role_rows(
            dp.as_ref(),
            workspace_id,
            requester_user_id,
            &matched_roles,
            None,
            true,
        )?;
        if rows.is_empty() {
            return Ok(catalog_err(
                "RESOURCE_NOT_FOUND",
                "RESOURCE_NOT_FOUND: resource does not exist or is not readable.",
                false,
            ));
        }

        let item = preferred_machine
            .as_deref()
            .and_then(|mid| {
                rows.iter()
                    .find(|row| row.get("machineId").and_then(Value::as_str) == Some(mid))
                    .cloned()
            })
            .unwrap_or_else(|| rows[0].clone());

        let mut payload = Map::new();
        payload.insert("ok".to_string(), json!(true));
        payload.insert("workspaceId".to_string(), json!(workspace_id.0));
        payload.insert("item".to_string(), item);
        if rows.len() > 1 {
            payload.insert("targets".to_string(), Value::Array(rows));
        }
        Ok(ok_catalog_json(Value::Object(payload)))
    }

    fn catalog_list_members(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        #[derive(Default)]
        struct MemberAcc {
            today_page_count: usize,
            latest_today_date: Option<String>,
        }
        let mut by_user: BTreeMap<String, MemberAcc> = BTreeMap::new();
        by_user.entry(requester_user_id.0.clone()).or_default();

        for (key, val) in dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["e"])? {
            if key.len() != 2 || val.as_bool() != Some(true) {
                continue;
            }
            if let Some((uid, date)) = parse_today_doc_id(&key[1]) {
                let entry = by_user.entry(uid).or_default();
                entry.today_page_count += 1;
                if entry
                    .latest_today_date
                    .as_deref()
                    .is_none_or(|cur| date.as_str() > cur)
                {
                    entry.latest_today_date = Some(date);
                }
            }
        }

        for (_sid, fields) in dp.list_workspace_session_meta_fields(workspace_id)? {
            let uid = fields
                .get("userId")
                .or_else(|| fields.get("ownerUserId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(uid) = uid {
                by_user.entry(uid.to_string()).or_default();
            }
        }

        let mut entries: Vec<(String, MemberAcc)> = by_user.into_iter().collect();
        entries.sort_by(|a, b| {
            let a_cur = a.0 == requester_user_id.0;
            let b_cur = b.0 == requester_user_id.0;
            b_cur.cmp(&a_cur).then_with(|| a.0.cmp(&b.0))
        });

        let members: Vec<Value> = entries
            .into_iter()
            .map(|(uid, acc)| {
                let mut obj = Map::new();
                obj.insert("userId".to_string(), json!(uid));
                obj.insert(
                    "isCurrentUser".to_string(),
                    json!(uid == requester_user_id.0),
                );
                obj.insert("todayPageCount".to_string(), json!(acc.today_page_count));
                if let Some(latest) = acc.latest_today_date {
                    obj.insert("latestTodayDate".to_string(), json!(latest));
                }
                Value::Object(obj)
            })
            .collect();

        Ok(ok_catalog_json(json!({
            "ok": true,
            "workspaceId": workspace_id.0,
            "members": members,
        })))
    }
}

/// Resolve an exact enabled repository before emitting a local or remote ProjectRef.
/// No filesystem work belongs on the dispatching host.
impl DaemonRuntime {
    pub(crate) async fn resolve_github_project(
        &self,
        workspace: &WorkspaceId,
        requester: &UserId,
        context: &Map<String, Value>,
    ) -> Result<Value, McpStructuredError> {
        let (name, branch, new_branch) = github_context(context)?;
        let repos = self
            .github_repositories(workspace, requester, Some(name), None)
            .await
            .map_err(crate::mcp_session_orchestration::map_port_err)?;
        let project = github_project_ref(name, branch, new_branch, repos)?;
        if let Some(repo_full_name) = project.get("repoFullName").and_then(Value::as_str) {
            Box::pin(crate::session_branch_preflight::preflight_github_branches(
                self,
                workspace,
                requester,
                repo_full_name,
                branch,
                new_branch,
            ))
            .await?;
        }
        Ok(project)
    }
}

fn github_context(
    context: &Map<String, Value>,
) -> Result<(&str, Option<&str>, Option<&str>), McpStructuredError> {
    let invalid = || {
        McpStructuredError::new(
            "INVALID_INPUT",
            "Expected GitHub owner/repo and optional base branch / newBranch",
            false,
        )
    };
    if context.get("kind").and_then(Value::as_str) != Some("github")
        || context
            .keys()
            .any(|k| !matches!(k.as_str(), "kind" | "repo" | "branch" | "newBranch"))
    {
        return Err(invalid());
    }
    let repo = context
        .get("repo")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| GithubRepository::valid_full_name(name))
        .ok_or_else(invalid)?;
    let branch = match context.get("branch") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if lody_ports::is_valid_git_branch_name(s.trim()) => Some(s.trim()),
        _ => return Err(invalid()),
    };
    let new_branch = match context.get("newBranch") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if lody_ports::is_valid_git_branch_name(s.trim()) => Some(s.trim()),
        _ => return Err(invalid()),
    };
    Ok((repo, branch, new_branch))
}

fn github_project_ref(
    name: &str,
    branch: Option<&str>,
    new_branch: Option<&str>,
    repos: Vec<GithubRepository>,
) -> Result<Value, McpStructuredError> {
    let repo = repos
        .into_iter()
        .find(|r| r.full_name.eq_ignore_ascii_case(name))
        .ok_or_else(|| {
            McpStructuredError::new(
                "PROJECT_NOT_FOUND",
                "GitHub repository unavailable in this workspace",
                false,
            )
        })?;
    // ProjectRefSchema requires a branch. Match the TS sender's synthesized
    // value for older catalogs. The execution host resolves omitted bases via HEAD.
    let base = branch.or(repo.default_branch.as_deref()).unwrap_or("main");
    let mut out = Map::from_iter([
        ("kind".to_string(), json!("github")),
        ("repoFullName".to_string(), json!(repo.full_name)),
        ("branch".to_string(), json!(base)),
    ]);
    if let Some(nb) = new_branch {
        out.insert("newBranch".to_string(), json!(nb));
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod github_tests {
    use super::*;
    use crate::loro_workdir::{GithubWorktreeRequest, prepare_github_worktree};

    #[tokio::test]
    async fn target_port_uses_managed_cache_and_reports_missing_branches() {
        use lody_ports::{SessionId, WorktreePort};
        use lody_worktree::GitWorktreeManager;
        use std::path::Path;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let run = |dir: &Path, args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(dir)
                .args([
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&root, &["init", "-b", "trunk", "seed"]);
        run(
            &root.join("seed"),
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "seed",
            ],
        );
        run(&root, &["clone", "--bare", "seed", "origin.git"]);
        run(
            &root,
            &[
                "clone",
                "--bare",
                "origin.git",
                "github---org---repo/bare.git",
            ],
        );
        let bare = root.join("github---org---repo/bare.git");
        let url = "https://github.com/org/repo.git";
        run(&bare, &["config", "protocol.https.allow", "never"]);
        run(&bare, &["config", "remote.origin.url", url]);
        run(
            &bare,
            &[
                "config",
                &format!("url.{}.insteadOf", root.join("origin.git").display()),
                url,
            ],
        );
        let port: Arc<dyn WorktreePort> = Arc::new(GitWorktreeManager::new(&root));
        let sid = SessionId("child".into());
        let lease = prepare_github_worktree(
            port.clone(),
            GithubWorktreeRequest {
                session: sid.clone(),
                repo: "Org/Repo",
                branch: None,
                restore: None,
                credential: None,
                local_fork_source: None,
                new_branch: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(lease.base_branch.as_deref(), Some("trunk"));
        assert_eq!(
            lease.worktree_path,
            port.resolve_session_worktree_path("github---Org---Repo", &sid)
                .unwrap()
        );
        let err = prepare_github_worktree(
            port,
            GithubWorktreeRequest {
                session: SessionId("next".into()),
                repo: "Org/Repo",
                branch: Some("main"),
                restore: None,
                credential: None,
                local_fork_source: None,
                new_branch: None,
            },
        )
        .await
        .unwrap_err();
        assert!(err.message().contains("BRANCH_NOT_FOUND"));
    }

    #[test]
    fn dispatch_requires_exact_enabled_name_and_sends_only_project_fields() {
        let enabled = || {
            vec![GithubRepository {
                full_name: "Org/Repo".into(),
                default_branch: Some("trunk".into()),
            }]
        };
        let wc = json!({"kind":"github","repo":"org/repo","branch":"feature/topic"});
        let (repo, branch, new_branch) = github_context(wc.as_object().unwrap()).unwrap();
        assert_eq!(new_branch, None);
        assert_eq!(
            github_project_ref(repo, branch, new_branch, enabled()).unwrap(),
            json!({"kind":"github","repoFullName":"Org/Repo","branch":"feature/topic"})
        );
        assert_eq!(
            github_project_ref(repo, None, None, enabled()).unwrap()["branch"],
            "trunk"
        );
        assert_eq!(
            github_project_ref("org/rep", None, None, enabled())
                .unwrap_err()
                .code,
            "PROJECT_NOT_FOUND"
        );
        for invalid in [
            json!({"kind":"github","repo":"../repo"}),
            json!({"kind":"github","repo":"org/repo","worktree":false}),
            json!({"kind":"github","repo":"org/repo","branch":"--detach"}),
        ] {
            assert_eq!(
                github_context(invalid.as_object().unwrap())
                    .unwrap_err()
                    .code,
                "INVALID_INPUT"
            );
        }
    }
}
