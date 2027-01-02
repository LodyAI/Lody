//! Lazy Node.js worker supervisor for Lody's internal plugin system.
//!
//! Reuses the TypeScript plugin runtime (`apps/cli/src/plugins/rust-worker.ts`,
//! bundled as `lody-plugin-worker.mjs`) over NDJSON stdio so both TS and Rust
//! engines share the exact same `catalog.json`, `plugin-state.sqlite`, and
//! `plugin-config` vault without format drift.

use crate::DaemonRuntime;
use crate::e2ee_gateway::ContinuationSourceTurn;
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, ManagedArtifactSource, PortError,
    PortErrorKind, PortResult, WorkspaceId, format_iso_millis,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::thread::JoinHandle;
use std::time::Duration;

const MACHINE_RPC_TIMEOUT: Duration = Duration::from_secs(60);
const PLUGIN_CONTROL_TIMEOUT: Duration = Duration::from_secs(120);
const PLUGIN_REQUEST_MAX_BYTES: usize = 262_144;
const SHUTDOWN_DRAIN_POLLS: usize = 40;
const SHUTDOWN_DRAIN_STEP: Duration = Duration::from_millis(50);

fn validate_plugin_machine_rpc_request(
    workspace_id: &WorkspaceId,
    machine_id: &str,
    machine_owner: bool,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    let request = json!({
        "method": method,
        "workspaceId": workspace_id.0,
        "machineId": machine_id,
        "params": params,
    });
    if serde_json::to_vec(&request).is_ok_and(|bytes| bytes.len() > PLUGIN_REQUEST_MAX_BYTES) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Plugin request exceeds 256 KiB",
        ));
    }
    if let Some(scope) = params.get("scope") {
        let target_machine = params
            .get("target")
            .and_then(|t| t.get("machineId"))
            .and_then(Value::as_str);
        let target_workspace = params
            .get("target")
            .and_then(|t| t.get("workspaceId"))
            .and_then(Value::as_str);
        if target_machine != Some(machine_id)
            || target_workspace != Some(workspace_id.0.as_str())
            || (!machine_owner && scope.as_str() == Some("machine"))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Plugin target forbidden",
            ));
        }
    }
    Ok(request)
}

enum WorkerOutcome {
    Ok(Value),
    Err(PortError),
}

type PendingMap = Arc<Mutex<BTreeMap<u64, mpsc::Sender<WorkerOutcome>>>>;

/// Parameters passed by the Node plugin worker when verifying a signed declared workflow
/// grant on the Rust host.
pub struct DeclaredWorkflowGrantCheck<'a> {
    pub workspace_id: &'a WorkspaceId,
    pub machine_id: &'a str,
    pub plugin_id: &'a str,
    pub installation_id: &'a str,
    pub machine_digest: &'a str,
    pub project_id: &'a str,
    pub role_id: &'a str,
    pub signature: &'a str,
}

/// Resolves the active encrypted identity plugin root (`<identity.repositoryDirectory>/plugins`)
/// for an unlocked encrypted workspace. Returns `Ok(None)` when the workspace is locked,
/// unpaired, revoked, reset, or removed.
pub trait EncryptedPluginRootResolver: Send + Sync {
    fn encrypted_plugin_root(&self, workspace_id: &WorkspaceId) -> PortResult<Option<PathBuf>>;

    /// Verifies a signed declared workflow grant for an encrypted workspace. May block on a
    /// latest ledger read, so never call it from an async task.
    /// Defaults to fail-closed (`Ok(false)`).
    fn verify_declared_workflow_grant(
        &self,
        _check: &DeclaredWorkflowGrantCheck<'_>,
    ) -> PortResult<bool> {
        Ok(false)
    }
}

fn write_host_rpc_reply(stdin: &Mutex<Option<ChildStdin>>, reply: &Value) {
    if let Some(stdin) = stdin.lock().as_mut() {
        drop(writeln!(stdin, "{reply}"));
        drop(stdin.flush());
    }
}

fn workflow_grant_reply(
    resolver: Option<&dyn EncryptedPluginRootResolver>,
    req_id: &str,
    params: &Value,
) -> Value {
    let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or("");
    let error = |message: &str| {
        json!({
            "type": "host-rpc-response",
            "id": req_id,
            "error": message,
        })
    };
    let Some(resolver) = resolver else {
        return error("Workflow authorization unavailable");
    };
    let workspace_id = WorkspaceId(text("workspaceId").to_owned());
    match resolver.verify_declared_workflow_grant(&DeclaredWorkflowGrantCheck {
        workspace_id: &workspace_id,
        machine_id: text("machineId"),
        plugin_id: text("pluginId"),
        installation_id: text("installationId"),
        machine_digest: text("machineDigest"),
        project_id: text("projectId"),
        role_id: text("roleId"),
        signature: text("signature"),
    }) {
        Ok(true) => json!({
            "type": "host-rpc-response",
            "id": req_id,
            "result": { "approved": true },
        }),
        Ok(false) => error("Workflow approval mismatch"),
        Err(err) => error(&err.message),
    }
}

pub(crate) fn validate_encrypted_plugin_root(data_dir: &Path, root: &Path) -> PortResult<PathBuf> {
    if !root.is_absolute()
        || root
            .as_os_str()
            .to_string_lossy()
            .split(['/', '\\'])
            .any(|seg| seg == "." || seg == "..")
        || root.components().any(|c| {
            !matches!(
                c,
                std::path::Component::Prefix(_)
                    | std::path::Component::RootDir
                    | std::path::Component::Normal(_)
            )
        })
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Encrypted plugin root required",
        ));
    }
    let e2ee_base = data_dir.join("e2ee");
    let Ok(rel) = root.strip_prefix(&e2ee_base) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Encrypted plugin root must reside under encrypted workspace directory",
        ));
    };
    let mut rel_parts = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(part) => rel_parts.push(part),
            _ => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Encrypted plugin root must not contain traversal segments",
                ));
            }
        }
    }
    if rel_parts.len() < 2 || rel_parts.last().copied() != Some(std::ffi::OsStr::new("plugins")) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Encrypted plugin root must reside under e2ee/<identity>/plugins",
        ));
    }
    let normalized = rel_parts.iter().fold(e2ee_base, |acc, part| acc.join(part));
    let mut current = data_dir.to_path_buf();
    for segment in std::iter::once(std::ffi::OsStr::new("e2ee")).chain(rel_parts) {
        current.push(segment);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Encrypted plugin root must not traverse symlinks",
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
            Err(_) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Encrypted plugin root validation failed",
                ));
            }
        }
    }
    Ok(normalized)
}

#[derive(Clone, Default)]
struct PluginHostDeps {
    deps: Weak<crate::DaemonDependencies>,
    e2ee_gateway: Weak<crate::e2ee_gateway::E2eeRemoteRpcGateway>,
}

#[derive(Clone)]
pub(crate) struct PluginLaunchContext {
    pub(crate) project_catalog_data_dir: Option<PathBuf>,
    pub(crate) artifact_source: ManagedArtifactSource,
    pub(crate) data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    pub(crate) data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
}

impl PluginLaunchContext {
    pub(crate) fn from_runtime(rt: &DaemonRuntime) -> Self {
        rt.plugin_worker.set_host_deps(PluginHostDeps {
            deps: Arc::downgrade(&rt.deps),
            e2ee_gateway: Arc::downgrade(&rt.e2ee_gateway),
        });
        Self {
            project_catalog_data_dir: rt.project_catalog_data_dir.clone(),
            artifact_source: rt.deps.artifacts.source().clone(),
            data_plane_slot: Arc::clone(&rt.data_plane_slot),
            data_plane: rt.data_plane.clone(),
        }
    }

    fn resolve_data_plane(&self) -> Option<Arc<dyn DataPlaneSyncPort>> {
        self.data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
    }
}

struct ActiveWorker {
    owner_key: (String, PathBuf),
    ctx: Arc<RwLock<PluginLaunchContext>>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Option<Child>>>,
    pending: PendingMap,
    alive: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
}

impl ActiveWorker {
    fn is_alive(&self) -> bool {
        if !self.alive.load(Ordering::Acquire) {
            return false;
        }
        let mut guard = self.child.lock();
        let Some(child) = guard.as_mut() else {
            return false;
        };
        match child.try_wait() {
            Ok(None) => true,
            _ => {
                self.alive.store(false, Ordering::Release);
                false
            }
        }
    }

    fn shutdown(mut self, shutdown_id: u64) {
        if self.alive.load(Ordering::Acquire) {
            let line = json!({ "id": shutdown_id, "kind": "shutdown" }).to_string();
            let mut stdin_guard = self.stdin.lock();
            if let Some(stdin) = stdin_guard.as_mut() {
                drop(writeln!(stdin, "{line}"));
                drop(stdin.flush());
            }
            drop(stdin_guard.take());
        } else {
            drop(self.stdin.lock().take());
        }

        for _ in 0..SHUTDOWN_DRAIN_POLLS {
            let exited = {
                let mut guard = self.child.lock();
                match guard.as_mut() {
                    Some(child) => matches!(child.try_wait(), Ok(Some(_)) | Err(_)),
                    None => true,
                }
            };
            if exited {
                break;
            }
            std::thread::sleep(SHUTDOWN_DRAIN_STEP);
        }

        if let Some(mut child) = self.child.lock().take()
            && matches!(child.try_wait(), Ok(None))
        {
            drop(child.kill());
            drop(child.wait());
        }
        self.alive.store(false, Ordering::Release);
        fail_all_pending(
            &self.pending,
            PortError::new(PortErrorKind::Unavailable, "Plugin worker stopped"),
        );
        if let Some(handle) = self.reader.take() {
            drop(handle.join());
        }
        if let Some(handle) = self.stderr_thread.take() {
            drop(handle.join());
        }
    }
}

pub(crate) type WorkflowProviderRevokeHook = Arc<dyn Fn(&str, &str, &str) + Send + Sync>;

#[derive(Default)]
pub(crate) struct PluginWorkerSupervisor {
    active: Mutex<Option<ActiveWorker>>,
    next_id: AtomicU64,
    script_override: Mutex<Option<(PathBuf, PathBuf)>>,
    provider_revoke_hook: RwLock<Option<WorkflowProviderRevokeHook>>,
    encrypted_root_resolver: Arc<RwLock<Option<Arc<dyn EncryptedPluginRootResolver>>>>,
    host_deps: Arc<RwLock<PluginHostDeps>>,
}

impl Drop for PluginWorkerSupervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn fail_all_pending(pending: &PendingMap, err: PortError) {
    let waiters: Vec<_> = {
        let mut guard = pending.lock();
        std::mem::take(&mut *guard).into_values().collect()
    };
    for tx in waiters {
        drop(tx.send(WorkerOutcome::Err(err.clone())));
    }
}

fn unavailable(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Unavailable, msg)
}

fn map_worker_error(code: Option<&str>, message: &str) -> PortError {
    let kind = match code {
        Some("invalid_input" | "validation_failed") => PortErrorKind::InvalidInput,
        Some("forbidden") => PortErrorKind::Forbidden,
        Some("capability_unavailable") => PortErrorKind::CapabilityUnavailable,
        Some("unavailable") => PortErrorKind::Unavailable,
        Some("not_found") => PortErrorKind::NotFound,
        _ => PortErrorKind::Internal,
    };
    PortError::new(kind, message)
}

pub(crate) fn resolve_worker_host_env(
    data_dir_override: Option<&Path>,
) -> PortResult<lody_env::HostEnv> {
    let mut host = lody_env::HostEnv::from_process()
        .map_err(|err| unavailable(format!("Plugin worker host env unavailable: {err}")))?;
    if let Some(dir) = data_dir_override {
        host.data_dir = dir.to_path_buf();
    }
    Ok(host)
}

fn resolve_worker_binary_and_script(
    override_pair: Option<(PathBuf, PathBuf)>,
    host: &lody_env::HostEnv,
    artifact_source: &ManagedArtifactSource,
) -> PortResult<(PathBuf, PathBuf)> {
    if let Some(pair) = override_pair {
        return Ok(pair);
    }
    if lody_agent::node_runtime::EMBEDDED {
        let root = host.data_dir.join("agent-binaries");
        let node =
            lody_agent::node_runtime::ensure(&root, artifact_source, host.https_proxy.as_deref())?;
        let script = lody_agent::node_runtime::bundle(&root)?.join("lody-plugin-worker.mjs");
        return Ok((node, script));
    }
    let exe = std::env::current_exe()
        .map_err(|err| unavailable(format!("Plugin worker executable lookup failed: {err}")))?;
    Ok((
        PathBuf::from("node"),
        exe.with_file_name("lody-plugin-worker.mjs"),
    ))
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn current_now_ms(host_deps: &PluginHostDeps) -> i64 {
    if let Some(deps) = host_deps.deps.upgrade() {
        return deps.clock.now_epoch_ms().as_i64();
    }
    crate::system_effects::SystemClock::new()
        .now_epoch_ms()
        .as_i64()
}

fn handle_plugin_session_status(
    dp: Option<&Arc<dyn DataPlaneSyncPort>>,
    params: &Value,
) -> Result<Value, String> {
    let Some(dp) = dp else {
        return Err("Workspace session service unavailable".to_string());
    };
    let workspace_id =
        non_empty_trimmed_str(params.get("workspaceId")).ok_or("Missing workspaceId")?;
    let session_id = non_empty_trimmed_str(params.get("sessionId")).ok_or("Missing sessionId")?;
    let ws = WorkspaceId(workspace_id.to_owned());
    let room_id = format!("session-{session_id}");
    let is_deleted = dp
        .is_meta_doc_deleted(&ws, &room_id)
        .map_err(|e| e.message)?;
    let fields = dp
        .read_session_meta_fields_map(&ws, session_id)
        .map_err(|e| e.message)?;
    let is_archived = is_deleted
        || fields
            .as_ref()
            .and_then(|f| f.get("isArchived"))
            .and_then(Value::as_bool)
            == Some(true);
    let exists = is_deleted || fields.is_some();
    Ok(json!({
        "exists": exists,
        "archived": is_archived,
    }))
}

fn verify_encrypted_origin_turn(
    host_deps: &PluginHostDeps,
    workspace_id: &WorkspaceId,
    origin_session_id: &str,
    origin_turn_id: &str,
) -> Result<(), String> {
    let deps = host_deps
        .deps
        .upgrade()
        .ok_or_else(|| "Signed turn origin unavailable".to_string())?;
    let gateway = host_deps
        .e2ee_gateway
        .upgrade()
        .ok_or_else(|| "Signed turn origin unavailable".to_string())?;
    let trust = gateway.trust_port();
    let trust_state = trust
        .workspace_trust(workspace_id)
        .map_err(|_| "Signed turn origin unavailable".to_string())?
        .ok_or_else(|| "Signed turn origin unavailable".to_string())?;
    let quota = gateway
        .member_derivation_quota()
        .ok_or_else(|| "Signed turn origin unavailable".to_string())?;
    let source = ContinuationSourceTurn {
        session_id: origin_session_id.to_owned(),
        turn_id: origin_turn_id.to_owned(),
    };
    let root = quota
        .resolve_human_root(workspace_id, &source)
        .map_err(|_| "Signed turn origin forbidden".to_string())?
        .ok_or_else(|| "Signed turn origin forbidden".to_string())?;
    if root.workspace_id != *workspace_id
        || root.genesis != trust_state.genesis
        || root.target_machine_id != deps.machine_id
        || root.session_id != origin_session_id
        || root.turn_id != origin_turn_id
    {
        return Err("Signed turn origin forbidden".to_string());
    }
    Ok(())
}

fn resolve_workspace_flock_role(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    user_id: &str,
    role_id: &str,
) -> Result<(Value, String, u64, String), String> {
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
    };
    let rows = dp
        .flock_scan_prefix(workspace_id, &wf_room, &["agentRole"])
        .map_err(|e| e.message)?;
    let mut matched = None;
    for (key, raw) in rows {
        if key.len() != 2 || key[1].trim().is_empty() {
            continue;
        }
        let Some(parsed) = crate::mcp_catalog_helpers::parse_agent_role(&key[1], &raw) else {
            continue;
        };
        if parsed.id == role_id {
            matched = Some(parsed);
            break;
        }
    }
    let Some(parsed) = matched else {
        return Err("Plugin role unavailable".to_string());
    };
    if !crate::mcp_catalog_helpers::can_read_agent_role(&parsed, user_id) {
        return Err("Plugin role unavailable".to_string());
    }
    let Some(target) = parsed.targets.iter().find(|t| t.machine_id == machine_id) else {
        return Err("Plugin role unavailable".to_string());
    };
    let mut role_map = serde_json::Map::new();
    role_map.insert(
        "snapshot".to_string(),
        json!({
            "id": parsed.id,
            "revision": parsed.revision,
            "name": parsed.name,
            "emoji": parsed.emoji,
        }),
    );
    if let Some(prefix) = parsed.prompt_prefix.as_ref().filter(|s| !s.is_empty()) {
        role_map.insert("prefix".to_string(), json!(prefix));
    }
    if let Some(rc) = target.run_config.as_object() {
        for key in ["modeId", "modelId", "memory", "configOptionValues"] {
            if let Some(val) = rc.get(key) {
                role_map.insert(key.to_string(), val.clone());
            }
        }
    }
    Ok((
        Value::Object(role_map),
        parsed.id,
        parsed.revision,
        target.agent_config_id.clone(),
    ))
}

fn select_plugin_agent_config(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    requested_provider_id: Option<&str>,
    resolved_workflow_provider: Option<&Value>,
) -> Result<(String, String, String), String> {
    if let Some(wf_prov) = resolved_workflow_provider.and_then(Value::as_object)
        && let (Some(id), Some(cli_type), Some(agent_type)) = (
            non_empty_trimmed_str(wf_prov.get("id")),
            non_empty_trimmed_str(wf_prov.get("cliType")),
            non_empty_trimmed_str(wf_prov.get("agentType")),
        )
        && requested_provider_id.is_none_or(|req| req == id)
    {
        return Ok((id.to_owned(), cli_type.to_owned(), agent_type.to_owned()));
    }

    let extract_valid =
        |cfg: &Value, fallback_id: Option<&str>| -> Option<(String, String, String)> {
            let cfg_mid = non_empty_trimmed_str(cfg.get("machineId")).unwrap_or(machine_id);
            if cfg_mid != machine_id {
                return None;
            }
            let id = non_empty_trimmed_str(cfg.get("id")).or(fallback_id)?;
            let cli_type = non_empty_trimmed_str(cfg.get("cliType"))?;
            if !matches!(cli_type, "builtin" | "custom" | "registry") {
                return None;
            }
            let agent_type = non_empty_trimmed_str(cfg.get("agentType"))?;
            Some((id.to_owned(), cli_type.to_owned(), agent_type.to_owned()))
        };

    if let Some(pid) = requested_provider_id
        && let Ok(Some(exact)) = dp.read_agent_config(workspace_id, machine_id, pid)
        && let Some(found) = extract_valid(&exact, Some(pid))
    {
        return Ok(found);
    }

    let configs = dp
        .list_machine_agent_configs(workspace_id, machine_id)
        .map_err(|e| e.message)?;
    for cfg in &configs {
        let Some((id, cli_type, agent_type)) = extract_valid(cfg, None) else {
            continue;
        };
        if requested_provider_id.is_none_or(|pid| pid == id) {
            return Ok((id, cli_type, agent_type));
        }
    }

    Err("No matching agent configuration".to_string())
}

fn handle_plugin_session_create(
    ctx: &PluginLaunchContext,
    host_deps: &PluginHostDeps,
    params: &Value,
) -> Result<Value, String> {
    let dp = ctx
        .resolve_data_plane()
        .ok_or_else(|| "Workspace session service unavailable".to_string())?;
    let workspace_id_str =
        non_empty_trimmed_str(params.get("workspaceId")).ok_or("Invalid plugin target")?;
    let machine_id =
        non_empty_trimmed_str(params.get("machineId")).ok_or("Invalid plugin target")?;
    let user_id = non_empty_trimmed_str(params.get("userId")).ok_or("Invalid plugin target")?;
    let session_id =
        non_empty_trimmed_str(params.get("sessionId")).ok_or("Missing reserved sessionId")?;
    let plugin_id =
        non_empty_trimmed_str(params.get("pluginId")).ok_or("Invalid plugin session input")?;
    let scope = non_empty_trimmed_str(params.get("scope")).ok_or("Plugin create forbidden")?;
    let machine_owner = params
        .get("machineOwner")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let encrypted = params
        .get("encrypted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let scope_grant_project = params
        .get("scopeGrant")
        .and_then(|g| non_empty_trimmed_str(g.get("projectId")));
    let target = params
        .get("target")
        .and_then(Value::as_object)
        .ok_or("Plugin create forbidden")?;
    let input = params
        .get("input")
        .and_then(Value::as_object)
        .ok_or("Invalid plugin session input")?;

    let target_ws = non_empty_trimmed_str(target.get("workspaceId"));
    let target_mid = non_empty_trimmed_str(target.get("machineId"));
    let target_pid = non_empty_trimmed_str(target.get("projectId"));
    let has_target_sid = target.get("sessionId").is_some_and(|v| !v.is_null());
    if target_ws != Some(workspace_id_str) || target_mid != Some(machine_id) || has_target_sid {
        return Err("Plugin create forbidden".to_string());
    }
    match scope {
        "machine" => {
            if !machine_owner || target_pid.is_some() {
                return Err("Plugin create forbidden".to_string());
            }
        }
        "project" => {
            if target_pid.is_none() || scope_grant_project != target_pid {
                return Err("Plugin create forbidden".to_string());
            }
        }
        _ => return Err("Plugin create forbidden".to_string()),
    }

    let ws = WorkspaceId(workspace_id_str.to_owned());

    let validate_session_ref =
        |ref_val: &Value| -> Result<(String, serde_json::Map<String, Value>), String> {
            let ref_obj = ref_val
                .as_object()
                .ok_or_else(|| "Plugin session reference forbidden".to_string())?;
            let ref_ws = non_empty_trimmed_str(ref_obj.get("workspaceId"));
            let ref_mid = non_empty_trimmed_str(ref_obj.get("machineId"));
            let ref_sid = non_empty_trimmed_str(ref_obj.get("sessionId"))
                .ok_or_else(|| "Plugin session reference forbidden".to_string())?;
            let ref_pid = non_empty_trimmed_str(ref_obj.get("projectId"));
            if ref_ws != Some(workspace_id_str)
                || ref_mid != Some(machine_id)
                || (!machine_owner && ref_pid != scope_grant_project)
            {
                return Err("Plugin session reference forbidden".to_string());
            }
            let meta = dp
                .read_session_meta_fields_map(&ws, ref_sid)
                .map_err(|e| e.message)?
                .ok_or_else(|| "Plugin session reference forbidden".to_string())?;
            if non_empty_trimmed_str(meta.get("machineId")) != Some(machine_id) {
                return Err("Plugin session reference forbidden".to_string());
            }
            if let Some(req_pid) = ref_pid {
                let actual_pid = meta
                    .get("project")
                    .and_then(Value::as_object)
                    .filter(|p| p.get("kind").and_then(Value::as_str) == Some("local"))
                    .and_then(|p| non_empty_trimmed_str(p.get("localProjectId")));
                if actual_pid != Some(req_pid) {
                    return Err("Plugin session reference forbidden".to_string());
                }
            }
            if !machine_owner {
                let touched = crate::machine_input_intent::extract_touched_local_project_ids(
                    Some(&meta),
                    None,
                );
                if touched.is_empty()
                    || !touched
                        .iter()
                        .all(|p| Some(p.0.as_str()) == scope_grant_project)
                {
                    return Err("Plugin session reference forbidden".to_string());
                }
            }
            Ok((ref_sid.to_owned(), meta))
        };

    let parent_session = match input.get("parentSession").filter(|v| !v.is_null()) {
        Some(parent_ref) => Some(validate_session_ref(parent_ref)?),
        None => None,
    };

    let origin_turn = if let Some(origin_val) = input.get("originTurn").filter(|v| !v.is_null()) {
        let origin_obj = origin_val
            .as_object()
            .ok_or_else(|| "Signed turn origin forbidden".to_string())?;
        let origin_sess = origin_obj
            .get("session")
            .ok_or_else(|| "Signed turn origin forbidden".to_string())?;
        let origin_tid = non_empty_trimmed_str(origin_obj.get("userTurnId"))
            .ok_or_else(|| "Signed turn origin forbidden".to_string())?;
        let (origin_sid, _) = validate_session_ref(origin_sess)?;
        if !encrypted {
            return Err("Signed turn origin unavailable".to_string());
        }
        verify_encrypted_origin_turn(host_deps, &ws, &origin_sid, origin_tid)?;
        Some((origin_sid, origin_tid.to_owned()))
    } else {
        None
    };

    if let Some(non_plugin_skills) = params
        .get("nonPluginSkillIds")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        let deps = host_deps
            .deps
            .upgrade()
            .ok_or_else(|| "Plugin skill unavailable".to_string())?;
        let host_env = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())
            .map_err(|e| e.message)?;
        let mut available_skills: HashSet<String> = HashSet::new();
        if let Some(ref home_dir) = host_env.home_dir {
            let global_listing = deps
                .worktree
                .list_global_skills(home_dir, None, Some(&host_env.data_dir), None, false)
                .map_err(|e| e.message)?;
            for g in global_listing.groups {
                for s in g.skills {
                    available_skills.insert(s.id);
                }
            }
        }

        if let Some(pid) = target_pid {
            let root_from_dp = dp
                .read_local_project_entry(&ws, machine_id, pid)
                .ok()
                .flatten()
                .and_then(|entry| non_empty_trimmed_str(entry.get("rootPath")).map(PathBuf::from));
            let project_root = match root_from_dp {
                Some(p) => p,
                None => crate::project_ops::with_project_store(&deps, &ws, |store| {
                    store.get_project(&LocalProjectId(pid.to_owned()))
                })
                .ok()
                .flatten()
                .map(|rec| rec.root_path)
                .ok_or_else(|| "Plugin project unavailable".to_string())?,
            };
            let skill_dirs: Vec<String> = params
                .get("skillScanDirs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let project_listing = deps
                .worktree
                .list_project_skills(&project_root, &skill_dirs, None, false)
                .map_err(|e| e.message)?;
            for g in project_listing.groups {
                for s in g.skills {
                    available_skills.insert(s.id);
                }
            }
        }

        for req_skill in non_plugin_skills {
            let Some(sid) = non_empty_trimmed_str(Some(req_skill)) else {
                return Err("Plugin skill unavailable".to_string());
            };
            if !available_skills.contains(sid) {
                return Err("Plugin skill unavailable".to_string());
            }
        }
    }

    let (effective_role, role_meta, role_provider_id) = if let Some(wf_role) =
        params.get("resolvedRole").filter(|v| !v.is_null())
    {
        let rid = wf_role
            .pointer("/snapshot/id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let rrev = wf_role
            .pointer("/snapshot/revision")
            .and_then(Value::as_u64)
            .unwrap_or(1);
        let role_prov = non_empty_trimmed_str(params.get("roleDefaultProvider"))
            .map(str::to_owned)
            .or_else(|| {
                params
                    .get("resolvedProvider")
                    .and_then(|p| non_empty_trimmed_str(p.get("id")))
                    .map(str::to_owned)
            });
        (Some(wf_role.clone()), rid.map(|id| (id, rrev)), role_prov)
    } else if let Some(requested_role_id) = non_empty_trimmed_str(input.get("roleId")) {
        let (role_val, rid, rrev, cid) =
            resolve_workspace_flock_role(dp.as_ref(), &ws, machine_id, user_id, requested_role_id)?;
        (Some(role_val), Some((rid, rrev)), Some(cid))
    } else {
        (None, None, None)
    };

    let requested_provider_id = role_provider_id
        .or_else(|| non_empty_trimmed_str(input.get("providerId")).map(str::to_owned));
    let (config_id, cli_type, agent_type) = select_plugin_agent_config(
        dp.as_ref(),
        &ws,
        machine_id,
        requested_provider_id.as_deref(),
        params.get("resolvedProvider"),
    )?;

    let mut provenance = BTreeMap::from([("createdByPluginId".to_string(), json!(plugin_id))]);
    if let Some(bk) = non_empty_trimmed_str(input.get("businessKey")) {
        provenance.insert("businessKey".to_string(), json!(bk));
    }

    let existing = dp
        .read_session_meta_fields_map(&ws, session_id)
        .map_err(|e| e.message)?;
    if let Some(ref saved) = existing {
        if !saved.contains_key("createdByPluginId")
            && non_empty_trimmed_str(saved.get("userId")) == Some(user_id)
            && non_empty_trimmed_str(saved.get("machineId")) == Some(machine_id)
        {
            dp.update_loro_session_meta_fields(&ws, session_id, &provenance)
                .map_err(|e| e.message)?;
        }
    } else {
        let created_at = format_iso_millis(current_now_ms(host_deps));
        let mut meta_fields = BTreeMap::from([
            ("id".to_string(), json!(session_id)),
            ("userId".to_string(), json!(user_id)),
            ("machineId".to_string(), json!(machine_id)),
            ("createdAt".to_string(), json!(created_at)),
            ("agentConfigId".to_string(), json!(config_id)),
            ("cliType".to_string(), json!(cli_type)),
            ("agentType".to_string(), json!(agent_type)),
            ("historyBackend".to_string(), json!("loro")),
        ]);
        meta_fields.extend(provenance);
        if let Some(pr_obj) = params.get("prLink").and_then(Value::as_object)
            && let (Some(field), Some(val)) = (
                non_empty_trimmed_str(pr_obj.get("field")),
                pr_obj.get("value"),
            )
        {
            meta_fields.insert(field.to_owned(), val.clone());
        }
        if let Some((rid, rrev)) = role_meta {
            meta_fields.insert("agentRoleId".to_string(), json!(rid));
            meta_fields.insert("agentRoleRevision".to_string(), json!(rrev));
        }
        if let Some((parent_sid, parent_meta)) = parent_session {
            meta_fields.insert("openedBySessionId".to_string(), json!(parent_sid));
            if let Some(root_sid) = non_empty_trimmed_str(parent_meta.get("parentSessionId")) {
                meta_fields.insert("openedByRootSessionId".to_string(), json!(root_sid));
            }
        }
        if let Some((origin_sid, origin_tid)) = origin_turn {
            meta_fields.insert(
                "pluginOriginTurn".to_string(),
                json!({
                    "sessionId": origin_sid,
                    "userTurnId": origin_tid,
                }),
            );
        }
        if let Some(pid) = target_pid {
            meta_fields.insert(
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": pid,
                }),
            );
        }
        dp.create_loro_session_meta(&ws, session_id, &meta_fields)
            .map_err(|e| e.message)?;
    }

    let stored = dp
        .read_session_meta_fields_map(&ws, session_id)
        .map_err(|e| e.message)?
        .ok_or_else(|| "Session receipt mismatch".to_string())?;
    if non_empty_trimmed_str(stored.get("userId")) != Some(user_id)
        || non_empty_trimmed_str(stored.get("machineId")) != Some(machine_id)
    {
        return Err("Session receipt mismatch".to_string());
    }
    let stored_created_at = non_empty_trimmed_str(stored.get("createdAt"))
        .ok_or_else(|| "Session receipt mismatch".to_string())?;
    let stored_cli_type = non_empty_trimmed_str(stored.get("cliType"))
        .ok_or_else(|| "Session receipt mismatch".to_string())?;
    let stored_agent_type = non_empty_trimmed_str(stored.get("agentType"))
        .ok_or_else(|| "Session receipt mismatch".to_string())?;
    let archived = stored
        .get("isArchived")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut out = serde_json::Map::from_iter([
        ("sessionId".to_string(), json!(session_id)),
        ("userId".to_string(), json!(user_id)),
        ("createdAt".to_string(), json!(stored_created_at)),
        ("cliType".to_string(), json!(stored_cli_type)),
        ("agentType".to_string(), json!(stored_agent_type)),
        ("archived".to_string(), json!(archived)),
    ]);
    if let Some(role_val) = effective_role {
        out.insert("role".to_string(), role_val);
    }
    if let Some(skill_prompt) = non_empty_trimmed_str(params.get("resolvedSkillPrompt")) {
        out.insert("skillPrompt".to_string(), json!(skill_prompt));
    }
    Ok(Value::Object(out))
}

fn handle_host_rpc_request(
    ctx: &PluginLaunchContext,
    host_deps: &PluginHostDeps,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let dp = ctx.resolve_data_plane();
    match method {
        "project-config" => {
            if dp.is_none() {
                return Err("Workspace configuration unavailable".to_string());
            }
            if params.get("changes").is_some_and(|v| !v.is_null()) {
                return Err("Project-scoped plugin config writes are unavailable".to_string());
            }
            // No shipped internal extension defines project-scoped config fields today;
            // return an empty object cleanly for reads until Flock project-config writes are needed.
            Ok(json!({}))
        }
        "plugin-session-status" => handle_plugin_session_status(dp.as_ref(), params),
        "plugin-session-create" => handle_plugin_session_create(ctx, host_deps, params),
        other => Err(format!("Unsupported plugin host RPC method: {other}")),
    }
}

impl PluginWorkerSupervisor {
    #[cfg(test)]
    pub(crate) fn set_worker_override_for_test(&self, node: PathBuf, script: PathBuf) {
        *self.script_override.lock() = Some((node, script));
    }

    pub(crate) fn set_workflow_provider_revoke_hook(&self, hook: WorkflowProviderRevokeHook) {
        *self.provider_revoke_hook.write() = Some(hook);
    }

    fn set_host_deps(&self, deps: PluginHostDeps) {
        *self.host_deps.write() = deps;
    }

    pub(crate) fn set_encrypted_root_resolver(
        &self,
        resolver: Arc<dyn EncryptedPluginRootResolver>,
    ) {
        *self.encrypted_root_resolver.write() = Some(resolver);
    }

    pub(crate) fn is_alive(&self) -> bool {
        self.active
            .lock()
            .as_ref()
            .is_some_and(ActiveWorker::is_alive)
    }

    #[cfg(test)]
    pub(crate) fn is_running(&self) -> bool {
        self.is_alive()
    }

    pub(crate) fn shutdown(&self) {
        let existing = self.active.lock().take();
        if let Some(worker) = existing {
            let shutdown_id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
            worker.shutdown(shutdown_id);
        }
    }

    fn ensure_worker(
        &self,
        ctx: &PluginLaunchContext,
        user_id: &str,
    ) -> PortResult<(Arc<Mutex<Option<ChildStdin>>>, PendingMap)> {
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let owner_key = (user_id.to_string(), host.data_dir.clone());

        let mut guard = self.active.lock();
        if let Some(w) = guard.as_ref()
            && w.owner_key == owner_key
            && w.is_alive()
        {
            *w.ctx.write() = ctx.clone();
            return Ok((Arc::clone(&w.stdin), Arc::clone(&w.pending)));
        }
        if let Some(old) = guard.take() {
            let shutdown_id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
            old.shutdown(shutdown_id);
        }

        let override_pair = self.script_override.lock().clone();
        let (node, script) =
            resolve_worker_binary_and_script(override_pair, &host, &ctx.artifact_source)?;
        if !script.is_file() {
            return Err(unavailable(
                "Plugin worker script is unavailable on this machine",
            ));
        }

        let env = host.agent_spawn_env(&node, None);
        let mut cmd = Command::new(&node);
        cmd.arg(&script)
            .env_clear()
            .envs(env.into_iter().filter(|(k, _)| {
                matches!(
                    k.as_str(),
                    "PATH"
                        | "HOME"
                        | "USERPROFILE"
                        | "SystemRoot"
                        | "WINDIR"
                        | "TMP"
                        | "TEMP"
                        | "TMPDIR"
                        | "LANG"
                        | "DISPLAY"
                        | "WAYLAND_DISPLAY"
                        | "XAUTHORITY"
                        | "XDG_RUNTIME_DIR"
                        | "DBUS_SESSION_BUS_ADDRESS"
                        | "SSL_CERT_FILE"
                        | "SSL_CERT_DIR"
                        | "NODE_EXTRA_CA_CERTS"
                        | "HTTP_PROXY"
                        | "HTTPS_PROXY"
                        | "ALL_PROXY"
                        | "NO_PROXY"
                        | "http_proxy"
                        | "https_proxy"
                        | "all_proxy"
                        | "no_proxy"
                )
            }))
            .env(lody_env::keys::LODY_DATA_DIR, &host.data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if lody_env::plugin_safe_mode_from_process() {
            cmd.env(lody_env::keys::LODY_PLUGIN_SAFE_MODE, "1");
        }

        let mut child = cmd
            .spawn()
            .map_err(|err| unavailable(format!("Plugin worker failed to start: {err}")))?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| unavailable("Plugin worker stdin unavailable"))?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| unavailable("Plugin worker stdout unavailable"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| unavailable("Plugin worker stderr unavailable"))?;

        let stdin_slot = Arc::new(Mutex::new(Some(input)));
        let child_slot = Arc::new(Mutex::new(Some(child)));
        let pending: PendingMap = Arc::default();
        let alive = Arc::new(AtomicBool::new(true));

        let stderr_thread = std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buf = [0u8; 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]);
                        for line in text.lines() {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                lody_telemetry::tracing::warn!(
                                    op = "plugin_worker.stderr",
                                    "Plugin worker logged diagnostic output"
                                );
                            }
                        }
                    }
                }
            }
        });

        let ctx_slot = Arc::new(RwLock::new(ctx.clone()));
        let pending_reader = Arc::clone(&pending);
        let stdin_reader = Arc::clone(&stdin_slot);
        let alive_reader = Arc::clone(&alive);
        let ctx_reader = Arc::clone(&ctx_slot);
        let host_deps_reader = Arc::clone(&self.host_deps);
        let revoke_reader = self.provider_revoke_hook.read().clone();
        let enc_resolver_reader = Arc::clone(&self.encrypted_root_resolver);
        let reader = std::thread::spawn(move || {
            let mut lines = BufReader::new(output).lines();
            while let Some(Ok(line)) = lines.next() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if val.get("type").and_then(Value::as_str) == Some("host-rpc") {
                    let req_id = val.get("id").and_then(Value::as_str).unwrap_or("");
                    let method = val.get("method").and_then(Value::as_str).unwrap_or("");
                    let params = val.get("params").unwrap_or(&Value::Null);
                    if method == "verify-workflow-grant" {
                        // The check may wait for the network, and this thread also carries
                        // every other reply of the worker.
                        let resolver = enc_resolver_reader.read().clone();
                        let stdin = Arc::clone(&stdin_reader);
                        let req_id = req_id.to_owned();
                        let params = params.clone();
                        std::thread::spawn(move || {
                            let reply = workflow_grant_reply(resolver.as_deref(), &req_id, &params);
                            write_host_rpc_reply(&stdin, &reply);
                        });
                        continue;
                    }
                    if matches!(method, "plugin-session-create" | "plugin-session-status") {
                        let ctx_snapshot = ctx_reader.read().clone();
                        let deps_snapshot = host_deps_reader.read().clone();
                        let stdin = Arc::clone(&stdin_reader);
                        let req_id = req_id.to_owned();
                        let method = method.to_owned();
                        let params = params.clone();
                        std::thread::spawn(move || {
                            let reply = match handle_host_rpc_request(
                                &ctx_snapshot,
                                &deps_snapshot,
                                &method,
                                &params,
                            ) {
                                Ok(result) => json!({
                                    "type": "host-rpc-response",
                                    "id": req_id,
                                    "result": result,
                                }),
                                Err(err) => json!({
                                    "type": "host-rpc-response",
                                    "id": req_id,
                                    "error": err,
                                }),
                            };
                            write_host_rpc_reply(&stdin, &reply);
                        });
                        continue;
                    }
                    let reply = if method == "workflow-provider-revoke" {
                        let lease_id = params.get("leaseId").and_then(Value::as_str).unwrap_or("");
                        let workspace_id = params
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let session_id = params
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if let Some(ref hook) = revoke_reader {
                            hook(lease_id, workspace_id, session_id);
                        }
                        json!({
                            "type": "host-rpc-response",
                            "id": req_id,
                            "result": { "revoked": true },
                        })
                    } else {
                        let ctx_snapshot = ctx_reader.read().clone();
                        let deps_snapshot = host_deps_reader.read().clone();
                        match handle_host_rpc_request(&ctx_snapshot, &deps_snapshot, method, params)
                        {
                            Ok(result) => json!({
                                "type": "host-rpc-response",
                                "id": req_id,
                                "result": result,
                            }),
                            Err(err) => json!({
                                "type": "host-rpc-response",
                                "id": req_id,
                                "error": err,
                            }),
                        }
                    };
                    write_host_rpc_reply(&stdin_reader, &reply);
                    continue;
                }
                let Some(id) = val.get("id").and_then(Value::as_u64) else {
                    continue;
                };
                let waiter = pending_reader.lock().remove(&id);
                let Some(tx) = waiter else {
                    continue;
                };
                let outcome = if val.get("ok").and_then(Value::as_bool) == Some(true) {
                    WorkerOutcome::Ok(val.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    let code = val.get("code").and_then(Value::as_str);
                    let msg = val
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Plugin worker request failed");
                    WorkerOutcome::Err(map_worker_error(code, msg))
                };
                drop(tx.send(outcome));
            }
            alive_reader.store(false, Ordering::Release);
            fail_all_pending(
                &pending_reader,
                unavailable("Plugin worker exited unexpectedly"),
            );
        });

        let worker = ActiveWorker {
            owner_key,
            ctx: ctx_slot,
            stdin: Arc::clone(&stdin_slot),
            child: child_slot,
            pending: Arc::clone(&pending),
            alive,
            reader: Some(reader),
            stderr_thread: Some(stderr_thread),
        };
        *guard = Some(worker);
        Ok((stdin_slot, pending))
    }

    pub(crate) fn send_and_wait(
        &self,
        ctx: &PluginLaunchContext,
        user_id: &str,
        mut frame: Value,
        timeout: Duration,
    ) -> PortResult<Value> {
        let (stdin_slot, pending) = self.ensure_worker(ctx, user_id)?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("id".to_string(), json!(id));
        }
        let (tx, rx) = mpsc::channel();
        pending.lock().insert(id, tx);

        let write_res = {
            let mut guard = stdin_slot.lock();
            match guard.as_mut() {
                Some(stdin) => writeln!(stdin, "{frame}").and_then(|()| stdin.flush()),
                None => Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "Plugin worker stdin closed",
                )),
            }
        };
        if let Err(err) = write_res {
            pending.lock().remove(&id);
            self.shutdown();
            return Err(unavailable(format!("Plugin worker write failed: {err}")));
        }

        match rx.recv_timeout(timeout) {
            Ok(WorkerOutcome::Ok(val)) => Ok(val),
            Ok(WorkerOutcome::Err(err)) => Err(err),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                pending.lock().remove(&id);
                Err(unavailable("Plugin worker request timed out"))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                pending.lock().remove(&id);
                Err(unavailable("Plugin worker exited unexpectedly"))
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn call_machine_rpc(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        user_id: &str,
        machine_owner: bool,
        scope_grant: Option<Value>,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        if method == "plugin/control"
            && params.get("action").and_then(Value::as_str) == Some("manage-workflow-grant")
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Signed owner grant required",
            ));
        }
        let request = validate_plugin_machine_rpc_request(
            workspace_id,
            machine_id,
            machine_owner,
            method,
            params,
        )?;
        let mut frame = json!({
            "kind": "machine-rpc",
            "workspaceId": workspace_id.0,
            "machineId": machine_id,
            "userId": user_id,
            "machineOwner": machine_owner,
            "request": request,
        });
        if let Some(grant) = scope_grant
            && let Some(obj) = frame.as_object_mut()
        {
            obj.insert("scopeGrant".to_string(), grant);
        }
        let timeout = if method == "plugin/control" {
            PLUGIN_CONTROL_TIMEOUT
        } else {
            MACHINE_RPC_TIMEOUT
        };
        self.send_and_wait(ctx, user_id, frame, timeout)
    }

    pub(crate) fn call_plugin_control(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        user_id: &str,
        body: &Value,
    ) -> PortResult<Value> {
        let frame = json!({
            "kind": "plugin-control",
            "workspaceId": workspace_id.0,
            "machineId": machine_id,
            "body": body,
        });
        self.send_and_wait(ctx, user_id, frame, PLUGIN_CONTROL_TIMEOUT)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn call_encrypted_machine_rpc(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        user_id: &str,
        machine_owner: bool,
        encrypted_root: &Path,
        scope_grant: Option<Value>,
        workflow_ctx: Option<&lody_app::EncryptedPluginWorkflowContext>,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        let is_manage_workflow_grant = method == "plugin/control"
            && params.get("action").and_then(Value::as_str) == Some("manage-workflow-grant");
        if is_manage_workflow_grant
            && (!machine_owner
                || workflow_ctx
                    .is_none_or(|c| c.target_device.is_none() || c.grant_signature.is_none()))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Signed owner grant required",
            ));
        }
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let valid_root = validate_encrypted_plugin_root(&host.data_dir, encrypted_root)?;
        let request = validate_plugin_machine_rpc_request(
            workspace_id,
            machine_id,
            machine_owner,
            method,
            params,
        )?;
        let mut frame = json!({
            "kind": "machine-rpc",
            "workspaceId": workspace_id.0,
            "machineId": machine_id,
            "userId": user_id,
            "machineOwner": machine_owner,
            "encrypted": true,
            "encryptedRoot": valid_root.to_string_lossy(),
            "request": request,
        });
        if let Some(grant) = scope_grant
            && let Some(obj) = frame.as_object_mut()
        {
            obj.insert("scopeGrant".to_string(), grant);
        }
        if let Some(wf) = workflow_ctx
            && let Some(obj) = frame.as_object_mut()
        {
            if let Some(target_device) = wf.target_device.as_deref() {
                obj.insert("targetDevice".to_string(), json!(target_device));
            }
            if let Some(sig) = wf.grant_signature.as_deref() {
                obj.insert("declaredGrantSignature".to_string(), json!(sig));
            }
        }
        let timeout = if method == "plugin/control" {
            PLUGIN_CONTROL_TIMEOUT
        } else {
            MACHINE_RPC_TIMEOUT
        };
        self.send_and_wait(ctx, user_id, frame, timeout)
    }

    pub(crate) fn call_encrypted_plugin_control(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        user_id: &str,
        encrypted_root: &Path,
        body: &Value,
    ) -> PortResult<Value> {
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let valid_root = validate_encrypted_plugin_root(&host.data_dir, encrypted_root)?;
        let frame = json!({
            "kind": "plugin-control",
            "workspaceId": workspace_id.0,
            "machineId": machine_id,
            "encrypted": true,
            "encryptedRoot": valid_root.to_string_lossy(),
            "body": body,
        });
        self.send_and_wait(ctx, user_id, frame, PLUGIN_CONTROL_TIMEOUT)
    }

    pub(crate) fn stop_workspace(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        user_id: &str,
    ) {
        let running = self
            .active
            .lock()
            .as_ref()
            .is_some_and(ActiveWorker::is_alive);
        if !running {
            return;
        }
        let frame = json!({
            "kind": "stop-workspace",
            "workspaceId": workspace_id.0,
        });
        drop(self.send_and_wait(ctx, user_id, frame, Duration::from_secs(15)));
    }

    pub(crate) fn erase_identity_plugins(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        user_id: &str,
        encrypted_root: &Path,
    ) -> PortResult<()> {
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let valid_root = validate_encrypted_plugin_root(&host.data_dir, encrypted_root)?;
        let running = self
            .active
            .lock()
            .as_ref()
            .is_some_and(ActiveWorker::is_alive);
        let has_vault_markers =
            valid_root.join("settings-v2").exists() || valid_root.join("settings").exists();
        if running || has_vault_markers {
            let frame = json!({
                "kind": "erase-identity-plugins",
                "workspaceId": workspace_id.0,
                "root": valid_root.to_string_lossy(),
            });
            drop(self.send_and_wait(ctx, user_id, frame, Duration::from_secs(30))?);
        } else if valid_root.exists() {
            std::fs::remove_dir_all(&valid_root).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("Failed to erase encrypted plugin directory: {err}"),
                )
            })?;
        }
        Ok(())
    }
}

impl DaemonRuntime {
    pub fn set_encrypted_plugin_root_resolver(
        &self,
        resolver: Arc<dyn EncryptedPluginRootResolver>,
    ) {
        self.plugin_worker
            .set_encrypted_root_resolver(Arc::clone(&resolver));
        *self.encrypted_plugin_root_resolver.write() = Some(resolver);
    }

    pub fn stop_encrypted_workspace_plugins(&self, workspace_id: &WorkspaceId) {
        self.plugin_worker.stop_workspace(
            &PluginLaunchContext::from_runtime(self),
            workspace_id,
            "local-host",
        );
    }

    pub fn erase_encrypted_workspace_plugins(
        &self,
        workspace_id: &WorkspaceId,
        encrypted_root: &Path,
    ) -> PortResult<()> {
        self.plugin_worker.erase_identity_plugins(
            &PluginLaunchContext::from_runtime(self),
            workspace_id,
            "local-host",
            encrypted_root,
        )
    }
}

#[cfg(test)]
#[path = "plugin_worker_tests.rs"]
mod tests;
