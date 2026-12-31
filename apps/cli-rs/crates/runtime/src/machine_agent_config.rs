//! Local/ordinary workspace `machine/agent-config` control over the machine's private store.

use crate::text::non_empty_str;
use crate::{DaemonRuntime, ProviderSetupChecker};

impl DaemonRuntime {
    pub fn set_provider_setup_checker(&self, checker: ProviderSetupChecker) {
        *self.provider_setup_checker.write() = Some(checker);
    }

    pub fn enable_default_provider_setup(self: &Arc<Self>) {
        let host = lody_env::HostEnv::from_process()
            .map(|env| env.agent_spawn_env(Path::new("npx"), None))
            .unwrap_or_default();
        let weak = Arc::downgrade(self);
        self.set_provider_setup_checker(Arc::new(move |ws, params| {
            let rt = weak
                .upgrade()
                .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "daemon stopping"))?;
            rt.provider_rpc(
                ws,
                "machine/acp-capabilities-refresh",
                params,
                &host,
                &|_| {},
                &|_| {},
            )
        }));
    }
}
use lody_app::{
    ParsedMachineAgentConfigRpc, authorize_machine_agent_config_caller,
    parse_machine_agent_config_rpc_params,
};
use lody_ports::{
    ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind,
    PortResult, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
    classify_provider_setup_outcome,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
#[cfg(test)]
#[path = "capability_parity_tests.rs"]
mod capability_parity_tests;

const LOCAL_WORKSPACE_ID: &str = "local";
const LOCAL_AGENT_CONFIG_CAPABILITIES: &[&str] = &["machineAgentConfig"];
const LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES: &[&str] =
    &["machineAgentConfig", "providerSetup", "magpieImport"];
const PROVIDER_SETUP_UNSUPPORTED_MSG: &str =
    "Provider setup is not supported on local machine RPC.";
const PROVIDER_SETUP_JOB_TIMEOUT: Duration = Duration::from_secs(310);
const LOCAL_AGENT_RENAME_MAX_ID_BYTES: usize = 256;
const LOCAL_AGENT_RENAME_MAX_NAME_BYTES: usize = 128;
pub(crate) fn list_dsh_providers(
    runtime: &DaemonRuntime,
    workspace_id: Option<&WorkspaceId>,
) -> PortResult<Vec<(String, String)>> {
    let Some(dp) = runtime.data_plane.as_ref() else {
        return Ok(Vec::new());
    };
    let mut workspace_ids: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    workspace_ids.insert(LOCAL_WORKSPACE_ID.to_string());
    if let Some(ws) = workspace_id
        && !ws.0.trim().is_empty()
        && ws.0.trim() != "*"
    {
        workspace_ids.insert(ws.0.clone());
    }
    if let Some(runner) = &runtime.loro_runner {
        for ws in runner.known_workspace_ids() {
            if !ws.trim().is_empty() && ws.trim() != "*" {
                workspace_ids.insert(ws);
            }
        }
    }

    let machine_id = runtime.deps.machine_id.0.as_str();
    let mut providers = std::collections::BTreeMap::<String, String>::new();
    for ws_id in workspace_ids {
        let Ok(configs) = dp.list_machine_agent_configs(&WorkspaceId(ws_id), machine_id) else {
            continue;
        };
        for cfg in configs {
            if cfg.get("machineId").and_then(Value::as_str) == Some(machine_id)
                && cfg.get("cliType").and_then(Value::as_str) == Some("builtin")
                && cfg.get("agentType").and_then(Value::as_str) == Some("deepseek")
                && let Some(id) = cfg.get("id").and_then(Value::as_str)
                && let Some(name) = cfg.get("name").and_then(Value::as_str)
            {
                providers.insert(id.to_string(), name.to_string());
            }
        }
    }
    let mut out: Vec<(String, String)> = providers.into_iter().collect();
    out.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    Ok(out)
}

pub(crate) fn control_machine_agent_config(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: Value,
) -> PortResult<Value> {
    runtime.ensure_not_shutting_down()?;
    authorize_machine_agent_config_caller(caller, workspace_id)?;

    let parsed = parse_machine_agent_config_rpc_params(&params)?;
    let (action, normalized, setup_requested) = match parsed {
        ParsedMachineAgentConfigRpc::Exchange { .. } => {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "e2ee_feature_unavailable",
            ));
        }
        ParsedMachineAgentConfigRpc::Operation {
            action,
            normalized,
            setup_requested,
        } => (action, normalized, setup_requested),
    };

    let dp = runtime.data_plane.as_ref().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "local data plane is not attached to runtime",
        )
    })?;

    if matches!(caller, VerifiedPrincipal::EncryptedMember { .. }) {
        if !matches!(
            runtime.resolve_workspace_mode(workspace_id)?,
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "encrypted machine/agent-config requires an encrypted workspace",
            ));
        }
    } else {
        verify_workspace_and_owner(runtime, dp.as_ref(), caller, workspace_id)?;
    }

    let has_setup_checker = runtime.provider_setup_checker.read().is_some();
    if !has_setup_checker
        && (setup_requested || matches!(action.as_str(), "setup-retry" | "setup-cancel"))
    {
        return Ok(json!({
            "ok": false,
            "code": "unavailable",
            "error": PROVIDER_SETUP_UNSUPPORTED_MSG,
        }));
    }

    let notify_on_ok = !matches!(action.as_str(), "list" | "approvals");
    let outcome = execute_agent_config_op(
        runtime,
        dp.as_ref(),
        workspace_id,
        normalized,
        notify_on_ok,
        true,
    )?;
    if notify_on_ok
        && outcome.get("ok").and_then(Value::as_bool) == Some(true)
        && has_setup_checker
        && (setup_requested || matches!(action.as_str(), "setup-retry" | "setup-cancel"))
    {
        kick_provider_setup_worker(runtime, workspace_id, Arc::clone(dp));
    }

    Ok(outcome)
}

fn execute_agent_config_op(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    mut op: Value,
    notify_on_ok: bool,
    include_error_msg: bool,
) -> PortResult<Value> {
    op["_now"] = json!(runtime.deps.clock.now_epoch_ms().as_u64());
    let capabilities = if runtime.provider_setup_checker.read().is_some() {
        LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES
    } else {
        LOCAL_AGENT_CONFIG_CAPABILITIES
    };
    let outcome = match dp.control_machine_agents_with_capabilities(workspace_id, op, capabilities)
    {
        Ok(val) => val,
        Err(err) if err.kind == PortErrorKind::Unavailable => {
            let mut body = json!({ "ok": false, "code": "unavailable" });
            if include_error_msg {
                body["error"] = json!(err.message);
            }
            return Ok(body);
        }
        Err(err) => return Err(err),
    };
    if notify_on_ok && outcome.get("ok").and_then(Value::as_bool) == Some(true) {
        runtime.schedule_workspace_profile_reconcile(workspace_id);
        notify_agent_config_rooms_changed(runtime, workspace_id);
    }
    Ok(outcome)
}

fn validate_rename_text<'a>(raw: &'a str, max_bytes: usize, label: &str) -> PortResult<&'a str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_bytes || trimmed.chars().any(char::is_control) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{label} must be 1..={max_bytes} UTF-8 bytes without control characters"),
        ));
    }
    Ok(trimmed)
}

impl DaemonRuntime {
    /// Renames a local machine Agent config for the plaintext local owner without
    /// expanding the public `machine/agent-config` RPC surface.
    pub fn rename_local_machine_agent(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        operation_id: &str,
        config_id: &str,
        expected_revision: u64,
        name: &str,
    ) -> PortResult<Value> {
        self.ensure_not_shutting_down()?;
        if !caller.has_local_host_authority()
            || !(workspace_id.0 == LOCAL_WORKSPACE_ID
                || lody_ports::is_local_workspace_id(&workspace_id.0))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local agent rename requires local host authority",
            ));
        }
        authorize_machine_agent_config_caller(caller, workspace_id)?;
        let op_id = uuid::Uuid::parse_str(operation_id)
            .ok()
            .filter(|_| operation_id.len() == 36)
            .map(|u| u.hyphenated().to_string())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "operationId must be a valid UUID",
                )
            })?;
        let id = validate_rename_text(config_id, LOCAL_AGENT_RENAME_MAX_ID_BYTES, "configId")?;
        if expected_revision == 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "expectedRevision must be a positive integer",
            ));
        }
        let trimmed_name = validate_rename_text(name, LOCAL_AGENT_RENAME_MAX_NAME_BYTES, "name")?;

        let dp = self.data_plane.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            )
        })?;
        verify_workspace_and_owner(self, dp.as_ref(), caller, workspace_id)?;
        if !matches!(
            self.resolve_workspace_mode(workspace_id)?,
            WorkspaceSecurityMode::Plaintext
        ) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local agent rename requires a plaintext workspace",
            ));
        }

        let op = json!({
            "action": "_rename",
            "operationId": op_id,
            "id": id,
            "expectedRevision": expected_revision,
            "name": trimmed_name,
        });
        let outcome = execute_agent_config_op(self, dp.as_ref(), workspace_id, op, true, false)?;
        let mut out = serde_json::Map::new();
        out.insert(
            "ok".to_string(),
            Value::Bool(outcome.get("ok").and_then(Value::as_bool).unwrap_or(false)),
        );
        if let Some(rev) = outcome.get("revision").and_then(Value::as_u64) {
            out.insert("revision".to_string(), Value::from(rev));
        }
        if let Some(code) = outcome.get("code").and_then(Value::as_str) {
            out.insert("code".to_string(), Value::String(code.to_string()));
        }
        Ok(Value::Object(out))
    }
}

fn kick_provider_setup_worker(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    dp: Arc<dyn DataPlaneSyncPort>,
) {
    let mut workers = runtime.provider_setup_workers.lock();
    if let Some(notify) = workers.get(workspace_id) {
        notify.notify_one();
        return;
    }
    let Some(handle) = tokio::runtime::Handle::try_current()
        .ok()
        .or_else(|| runtime.owned_tokio.as_ref().map(|rt| rt.handle().clone()))
    else {
        return;
    };
    let notify = Arc::new(tokio::sync::Notify::new());
    workers.insert(workspace_id.clone(), Arc::clone(&notify));
    drop(workers);

    let ws = workspace_id.clone();
    let cancel = runtime.root_cancel.clone();
    let checker_slot = Arc::clone(&runtime.provider_setup_checker);
    let clock: Arc<dyn ClockPort> = Arc::clone(&runtime.deps.clock);
    let push_sink_slot: Arc<parking_lot::RwLock<Option<Arc<dyn DataPlanePushSink>>>> =
        Arc::clone(&runtime.push_sink_slot);
    let runner = runtime.loro_runner.clone();
    let machine_id = runtime.deps.machine_id.0.clone();
    let workers_map = Arc::clone(&runtime.provider_setup_workers);

    notify.notify_one();
    let worker_notify = Arc::clone(&notify);
    handle.spawn(async move {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = worker_notify.notified() => {}
            }
            let Some(checker) = checker_slot.read().clone() else {
                continue;
            };
            let dp_jobs = Arc::clone(&dp);
            let ws_jobs = ws.clone();
            let now = clock.now_epoch_ms().as_u64();
            let jobs = tokio::task::spawn_blocking(move || {
                dp_jobs
                    .control_machine_agents_with_capabilities(
                        &ws_jobs,
                        json!({ "action": "_jobs", "_now": now }),
                        LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES,
                    )
                    .ok()
            })
            .await
            .ok()
            .flatten();
            let Some(Value::Array(jobs)) = jobs else {
                continue;
            };
            for job in jobs {
                if cancel.is_cancelled() {
                    break;
                }
                let check = Arc::clone(&checker);
                let ws_check = ws.clone();
                let params = json!({ "configId": job["id"], "force": true, "providerSetup": true });
                let task = tokio::task::spawn_blocking(move || check(&ws_check, &params));
                let outcome = tokio::select! {
                    _ = cancel.cancelled() => break,
                    v = tokio::time::timeout(PROVIDER_SETUP_JOB_TIMEOUT, task) => {
                        v.ok().and_then(Result::ok).and_then(Result::ok)
                    }
                };
                if cancel.is_cancelled() {
                    break;
                }
                let (status, failure_code) = classify_provider_setup_outcome(outcome.as_ref());
                let dp_settle = Arc::clone(&dp);
                let ws_settle = ws.clone();
                let settle_now = clock.now_epoch_ms().as_u64();
                let settle_op = json!({
                    "action": "_settle",
                    "id": job["id"],
                    "attempt": job["attempt"],
                    "status": status,
                    "failureCode": failure_code,
                    "_now": settle_now,
                });
                let settled = tokio::task::spawn_blocking(move || {
                    dp_settle
                        .control_machine_agents_with_capabilities(
                            &ws_settle,
                            settle_op,
                            LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES,
                        )
                        .ok()
                })
                .await
                .ok()
                .flatten()
                .is_some_and(|v| v["ok"] == true);
                if settled {
                    let mf_room = DataPlaneRoom::FlockDoc {
                        flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
                    };
                    if let Some(sink) = push_sink_slot.read().clone() {
                        sink.notify_room_updated(&ws.0, mf_room.clone());
                    }
                    if let Some(ref r) = runner {
                        r.notify_room_changed(&ws, &mf_room);
                    }
                }
            }
        }
        workers_map.lock().remove(&ws);
    });
}

pub(crate) fn pending_provider_setup_attempt(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    config_id: &str,
) -> Option<Value> {
    if runtime.provider_setup_checker.read().is_none() {
        return None;
    }
    let dp = runtime.data_plane.as_ref()?;
    let now = runtime.deps.clock.now_epoch_ms().as_u64();
    dp.control_machine_agents_with_capabilities(
        workspace_id,
        json!({ "action": "_attempt", "id": config_id, "_now": now }),
        LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES,
    )
    .ok()
    .filter(Value::is_number)
}

pub(crate) fn settle_provider_setup_after_auth(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    config_id: &str,
    attempt: Value,
    status: &str,
) {
    if runtime.provider_setup_checker.read().is_none() {
        return;
    }
    let Some(dp) = runtime.data_plane.as_ref() else {
        return;
    };
    let now = runtime.deps.clock.now_epoch_ms().as_u64();
    if dp
        .control_machine_agents_with_capabilities(
            workspace_id,
            json!({
                "action": "_settle",
                "id": config_id,
                "attempt": attempt,
                "status": status,
                "failureCode": Value::Null,
                "_now": now,
            }),
            LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES,
        )
        .is_ok_and(|v| v["ok"] == true)
    {
        notify_agent_config_rooms_changed(runtime, workspace_id);
    }
}

impl DaemonRuntime {
    pub fn set_default_builtin_cli_types(&self, cli_types: Vec<String>) {
        *self.default_builtin_cli_types.write() = Some(cli_types);
    }
    /// Triggers encrypted private agent store migration and resumes any pending
    /// provider setup jobs once the workspace is unlocked (gated on first Machine Flock sync).
    pub fn notify_e2ee_workspace_unlocked(&self, workspace_id: &WorkspaceId) {
        resume_pending_provider_setups(self, workspace_id);
    }
}

/// Detects which default builtin CLI types (`kimi`, `grok`, `claude`, `codex`, `deepseek`,
/// `antigravity`, `devin`, `pi`) have local credentials/config on this machine, matching TS `apps/cli/src/commands/start.ts`,
/// `builtin-agent-credentials.ts`, and `packages/shared/src/node/cli-detection.ts`.
pub fn detect_available_default_builtin_cli_types(
    home_dir: Option<&Path>,
    env: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut available = Vec::new();
    let non_empty_env = |key: &str| {
        env.get(key)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };

    // kimi: (KIMI_CODE_HOME || home/.kimi-code)/credentials/kimi-code.json
    if let Some(dir) =
        non_empty_env("KIMI_CODE_HOME").or_else(|| home_dir.map(|h| h.join(".kimi-code")))
        && dir.join("credentials").join("kimi-code.json").is_file()
    {
        available.push("kimi".to_string());
    }
    // grok: (GROK_HOME || home/.grok)/auth.json
    if let Some(dir) = non_empty_env("GROK_HOME").or_else(|| home_dir.map(|h| h.join(".grok")))
        && dir.join("auth.json").is_file()
    {
        available.push("grok".to_string());
    }
    // claude: home/.claude.json (file) || home/.claude (dir)
    if let Some(home) = home_dir
        && (home.join(".claude.json").is_file() || home.join(".claude").is_dir())
    {
        available.push("claude".to_string());
    }
    // codex: (CODEX_HOME || home/.codex)/auth.json
    if let Some(dir) = non_empty_env("CODEX_HOME").or_else(|| home_dir.map(|h| h.join(".codex")))
        && dir.join("auth.json").is_file()
    {
        available.push("codex".to_string());
    }
    // deepseek: non-empty DEEPSEEK_API_KEY || (DSH_HOME || home/.dsh)/settings.yaml
    let has_deepseek_api_key = env
        .get("DEEPSEEK_API_KEY")
        .is_some_and(|v| !v.trim().is_empty());
    let dsh_dir = env
        .get("DSH_HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|configured| expand_agent_home_path(configured, home_dir))
        .or_else(|| home_dir.map(|h| h.join(".dsh")));
    if has_deepseek_api_key || dsh_dir.is_some_and(|dir| dir.join("settings.yaml").is_file()) {
        available.push("deepseek".to_string());
    }
    // antigravity: home/.gemini/antigravity-cli (dir); the login itself is in the OS keychain
    if home_dir.is_some_and(|h| h.join(".gemini").join("antigravity-cli").is_dir()) {
        available.push("antigravity".to_string());
    }
    // devin: (XDG_DATA_HOME || home/.local/share)/devin/credentials.toml, or
    // (APPDATA || home/AppData/Roaming)/devin/credentials.toml on Windows
    let data_home = if cfg!(windows) {
        non_empty_env("APPDATA").or_else(|| home_dir.map(|h| h.join("AppData").join("Roaming")))
    } else {
        non_empty_env("XDG_DATA_HOME").or_else(|| home_dir.map(|h| h.join(".local").join("share")))
    };
    if data_home.is_some_and(|dir| dir.join("devin").join("credentials.toml").is_file()) {
        available.push("devin".to_string());
    }
    // pi: PI_CODING_AGENT_DIR || home/.pi/agent (dir); API keys from the environment also work
    let pi_dir = env
        .get("PI_CODING_AGENT_DIR")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|configured| expand_agent_home_path(configured, home_dir))
        .or_else(|| home_dir.map(|h| h.join(".pi").join("agent")));
    if pi_dir.is_some_and(|dir| dir.is_dir()) {
        available.push("pi".to_string());
    }
    available
}

fn expand_agent_home_path(configured: &str, home_dir: Option<&Path>) -> PathBuf {
    if configured == "~" {
        return home_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(configured));
    }
    if let Some(rest) = configured
        .strip_prefix("~/")
        .or_else(|| configured.strip_prefix("~\\"))
        && let Some(home) = home_dir
    {
        return home.join(rest);
    }
    PathBuf::from(configured)
}

fn ensure_default_builtin_agents(
    runtime: &DaemonRuntime,
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
) {
    let cli_types = match runtime.default_builtin_cli_types.read().clone() {
        Some(configured) => configured,
        None => detect_available_default_builtin_cli_types(
            lody_env::home_dir().as_deref(),
            &lody_env::process_env_map(),
        ),
    };
    if cli_types.is_empty() {
        return;
    }
    let defaults: Vec<Value> = cli_types
        .into_iter()
        .map(|cli_type| {
            json!({
                "cliType": cli_type,
                "id": uuid::Uuid::new_v4().to_string(),
            })
        })
        .collect();
    let now = runtime.deps.clock.now_epoch_ms().as_u64();
    if let Ok(res) = dp.control_machine_agents_with_capabilities(
        workspace_id,
        json!({
            "action": "_ensure_defaults",
            "defaults": defaults,
            "_now": now,
        }),
        LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES,
    ) && res["created"].as_array().is_some_and(|arr| !arr.is_empty())
    {
        notify_agent_config_rooms_changed(runtime, workspace_id);
    }
}
pub(crate) fn resume_pending_provider_setups(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) {
    if runtime.root_cancel.is_cancelled() {
        return;
    }
    let Some(dp) = runtime.data_plane.as_ref() else {
        return;
    };
    if let Err(err) = dp.ensure_machine_agent_store_migrated(workspace_id) {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            error = %err,
            "encrypted machine agent store migration failed on workspace attach"
        );
        return;
    }
    ensure_default_builtin_agents(runtime, dp, workspace_id);
    if runtime.deps.storage_lease_mode != lody_ports::StorageLeaseMode::OnlineHost
        || runtime.provider_setup_checker.read().is_none()
    {
        return;
    }
    if runtime
        .provider_setup_workers
        .lock()
        .contains_key(workspace_id)
    {
        return;
    }
    let now = runtime.deps.clock.now_epoch_ms().as_u64();
    let has_jobs = dp
        .control_machine_agents_with_capabilities(
            workspace_id,
            json!({ "action": "_jobs", "_now": now }),
            LOCAL_AGENT_CONFIG_SETUP_CAPABILITIES,
        )
        .ok()
        .and_then(|v| v.as_array().map(|arr| !arr.is_empty()))
        .unwrap_or(false);
    if has_jobs {
        kick_provider_setup_worker(runtime, workspace_id, Arc::clone(dp));
    }
}

fn verify_workspace_and_owner(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
) -> PortResult<()> {
    let mounted = {
        let guard = runtime.workspaces.read();
        guard
            .get(workspace_id)
            .map(|mount| mount.security_mode().clone())
    };
    let mut known_active = workspace_id.0 == LOCAL_WORKSPACE_ID
        || mounted.is_some()
        || matches!(
            runtime
                .deps
                .engine
                .read_workspace_security_mode(workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. })
        );
    let mut catalog_owner: Option<String> = None;

    if let Some(dir) = runtime.project_catalog_data_dir.as_deref() {
        let catalog = read_workspace_catalog(dir)?;
        catalog_owner = read_expected_machine_owner(
            dir,
            catalog.as_ref(),
            workspace_id,
            &runtime.deps.machine_id.0,
        )?;
        if let Some(catalog) = catalog {
            let rows = catalog["workspaces"].as_array().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "workspace catalog is missing workspaces",
                )
            })?;
            if let Some(row) = rows.iter().find(|r| {
                r.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
            }) {
                let state = row.get("state").and_then(Value::as_str).unwrap_or("active");
                if state != "active" {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("workspace '{}' is not active", workspace_id.0),
                    ));
                }
                if is_local_workspace_row(row, &workspace_id.0)
                    && let Some(ws_owner) =
                        non_empty_str(row.pointer("/accessSnapshot/ownerUserId"))
                    && let Some(ref owner) = catalog_owner
                    && ws_owner != owner
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "workspace owner does not match local machine owner",
                    ));
                }
                known_active = true;
            }
        }
    }

    if !known_active {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!(
                "workspace '{}' is not active on this machine",
                workspace_id.0
            ),
        ));
    }

    match runtime.resolve_workspace_mode(workspace_id)? {
        WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Encrypted { .. } => {}
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "workspace security mode is unknown",
            ));
        }
    }

    let meta_machine_key = format!("machine-{}", runtime.deps.machine_id.0);
    let meta_owner = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &meta_machine_key, "ownerUserId"],
        )?
        .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
        .filter(|s| !s.is_empty());

    if let VerifiedPrincipal::LocalHost {
        account_id: Some(caller_uid),
        ..
    } = caller
    {
        if let Some(ref owner) = catalog_owner
            && caller_uid.0 != *owner
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "caller user does not own this machine",
            ));
        }
        if let Some(ref owner) = meta_owner
            && caller_uid.0 != *owner
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "caller user does not own this machine in workspace",
            ));
        }
    }

    Ok(())
}

fn notify_agent_config_rooms_changed(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", workspace_id.0, runtime.deps.machine_id.0),
    };
    if let Some(sink) = runtime.push_sink_slot.read().clone() {
        sink.notify_room_updated(&workspace_id.0, mf_room.clone());
    }
    if let Some(runner) = &runtime.loro_runner {
        runner.notify_room_changed(workspace_id, &mf_room);
    }
}

fn read_workspace_catalog(data_dir: &Path) -> PortResult<Option<Value>> {
    let path = data_dir.join("workspace-catalog.json");
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<Value>(&raw)
            .map(Some)
            .map_err(|err| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    "cannot parse workspace catalog",
                    err,
                )
            }),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(PortError::from_source(
            PortErrorKind::Unavailable,
            "cannot read workspace catalog",
            err,
        )),
    }
}

fn read_expected_machine_owner(
    data_dir: &Path,
    catalog: Option<&Value>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<Option<String>> {
    let catalog_uid = catalog.and_then(|cat| non_empty_str(cat.pointer("/identity/userId")));
    if lody_ports::is_local_workspace_id(&workspace_id.0) {
        // Local workspaces belong to the machine's local:* identity regardless of sign-in/pairing.
        if let Some(uid) = catalog_uid.filter(|uid| uid.starts_with("local:")) {
            return Ok(Some(uid.to_string()));
        }
        return read_local_identity_owner(data_dir);
    }
    if workspace_id.0 == LOCAL_WORKSPACE_ID {
        if let Some(uid) = catalog_uid {
            return Ok(Some(uid.to_string()));
        }
        if let Some(uid) = read_credentials_owner(data_dir, machine_id)? {
            return Ok(Some(uid));
        }
        return read_local_identity_owner(data_dir);
    }
    // Non-local cloud or paired workspaces are never owned by local-identity.json.
    if let Some(uid) = read_paired_workspace_owner(data_dir, workspace_id, machine_id) {
        return Ok(Some(uid));
    }
    if let Some(uid) = catalog_uid.filter(|uid| !uid.starts_with("local:")) {
        return Ok(Some(uid.to_string()));
    }
    read_credentials_owner(data_dir, machine_id)
}

fn read_local_identity_owner(data_dir: &Path) -> PortResult<Option<String>> {
    let identity_path = data_dir.join("local-identity.json");
    match fs::read_to_string(&identity_path) {
        Ok(raw) => {
            let parsed = serde_json::from_str::<Value>(&raw).map_err(|err| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    "cannot parse local identity",
                    err,
                )
            })?;
            Ok(non_empty_str(parsed.get("userId")).map(ToOwned::to_owned))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(PortError::from_source(
            PortErrorKind::Unavailable,
            "cannot read local identity",
            err,
        )),
    }
}

fn read_credentials_owner(data_dir: &Path, machine_id: &str) -> PortResult<Option<String>> {
    let creds_path = data_dir.join("credentials.json");
    match fs::read_to_string(&creds_path) {
        Ok(raw) => {
            let parsed = serde_json::from_str::<Value>(&raw).map_err(|err| {
                PortError::from_source(PortErrorKind::Unavailable, "cannot parse credentials", err)
            })?;
            if let Some(cred_mid) = non_empty_str(parsed.pointer("/machine/machineId"))
                && cred_mid != machine_id
            {
                return Ok(None);
            }
            Ok(non_empty_str(parsed.pointer("/user/id"))
                .filter(|uid| !uid.starts_with("local:"))
                .map(ToOwned::to_owned))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(PortError::from_source(
            PortErrorKind::Unavailable,
            "cannot read credentials",
            err,
        )),
    }
}

fn read_paired_workspace_owner(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    if !crate::ts_schedule_sync_gate::is_safe_workspace_segment(&workspace_id.0) {
        return None;
    }
    let Ok(accounts) = fs::read_dir(data_dir.join("e2ee")) else {
        return None;
    };
    let mut matched_account: Option<String> = None;
    for account_dir in accounts.flatten() {
        let Some(dir_hash) = account_dir.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let ws_dir = account_dir.path().join(&workspace_id.0);
        if ws_dir.join("removed.json").try_exists().unwrap_or(true)
            || ws_dir
                .join("pending_wipe.json")
                .try_exists()
                .unwrap_or(true)
        {
            continue;
        }
        let Ok(raw) = fs::read_to_string(lody_core::e2ee::retained_binding::remote_bootstrap_path(
            &ws_dir,
        )) else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(account_id) =
            non_empty_str(record.get("accountId")).filter(|uid| !uid.starts_with("local:"))
        else {
            continue;
        };
        if non_empty_str(record.get("workspaceId")) != Some(workspace_id.0.as_str()) {
            continue;
        }
        if let Some(boot_mid) = non_empty_str(record.get("machineId"))
            && boot_mid != machine_id
        {
            continue;
        }
        let expected_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
        if dir_hash != expected_hash {
            continue;
        }
        match &matched_account {
            None => matched_account = Some(account_id.to_string()),
            Some(prev) if prev == account_id => {}
            Some(_) => return None,
        }
    }
    matched_account
}

fn is_local_workspace_row(row: &Value, ws_id: &str) -> bool {
    ws_id == LOCAL_WORKSPACE_ID
        || lody_ports::is_local_workspace_id(ws_id)
        || row.get("slug").and_then(Value::as_str) == Some("local")
}

#[cfg(test)]
mod rename_local_agent_tests {
    use super::*;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{MachineId, SessionId, UserId};

    #[test]
    fn rename_enforces_authority_validation_cas_receipts_and_sanitizes_output() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = MachineId("m-ren".to_string());
        let ws = WorkspaceId("local".to_string());
        let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
        let mut deps = crate::test_support::noop_deps(mid);
        deps.engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
            .with_data_dir(dir.path().to_path_buf());
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local".to_string())),
        };
        let saved = control_machine_agent_config(
            &runtime,
            &caller,
            &ws,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000001",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-1",
                    "name": "Old Name",
                    "machineId": "m-ren",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": { "API_KEY": "secret" },
                }
            }),
        )
        .expect("save ok");
        assert_eq!(saved["ok"], true);
        let rev = saved["revision"].as_u64().expect("saved revision");

        let op_id = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
        let renamed = runtime
            .rename_local_machine_agent(&caller, &ws, op_id, " cfg-1 ", rev, "  New Name  ")
            .expect("rename ok");
        assert_eq!(renamed, json!({ "ok": true, "revision": rev + 1 }));
        assert_eq!(
            runtime
                .rename_local_machine_agent(
                    &caller,
                    &ws,
                    &op_id.to_lowercase(),
                    "cfg-1",
                    rev,
                    "New Name"
                )
                .expect("idempotent replay"),
            renamed
        );
        let mismatch = runtime
            .rename_local_machine_agent(&caller, &ws, op_id, "cfg-1", rev, "Different")
            .expect("fingerprint conflict");
        assert_eq!(mismatch["ok"], false);
        assert!(mismatch.get("code").is_some());
        let stale = runtime
            .rename_local_machine_agent(
                &caller,
                &ws,
                "11111111-2222-4333-8444-555555555555",
                "cfg-1",
                rev,
                "Stale",
            )
            .expect("stale cas");
        assert_eq!(stale["ok"], false);

        let listed =
            control_machine_agent_config(&runtime, &caller, &ws, json!({ "action": "list" }))
                .expect("list ok");
        let cfg = listed["configs"]
            .as_array()
            .and_then(|a| a.first())
            .expect("cfg");
        assert_eq!(cfg["name"], "New Name");

        let agent_caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: SessionId("s-1".to_string()),
            machine_id: MachineId("m-ren".to_string()),
            account_id: Some(UserId("local".to_string())),
        };
        assert_eq!(
            runtime
                .rename_local_machine_agent(&agent_caller, &ws, op_id, "cfg-1", rev + 1, "X")
                .expect_err("forbid")
                .kind,
            PortErrorKind::Forbidden
        );
        for (bad_op, bad_rev, bad_name) in [
            ("bad-uuid", 1, "Ok"),
            ("22222222-3333-4444-8555-666666666666", 0, "Ok"),
            ("22222222-3333-4444-8555-666666666666", 1, "   "),
            ("22222222-3333-4444-8555-666666666666", 1, "Bad\nName"),
        ] {
            assert_eq!(
                runtime
                    .rename_local_machine_agent(&caller, &ws, bad_op, "cfg-1", bad_rev, bad_name)
                    .expect_err("invalid")
                    .kind,
                PortErrorKind::InvalidInput
            );
        }
        assert!(parse_machine_agent_config_rpc_params(&json!({
            "action": "_rename", "operationId": op_id, "id": "cfg-1", "expectedRevision": 1, "name": "Ok"
        })).is_err());
    }
}
