//! Managed isolated agent account profiles (`accountProfile` for Claude; fail-closed
//! guard for `codexAuth` until Codex profiles land in PR 2).
//!
//! Designed as the single Rust entry point matching `apps/cli/src/agent/managed-profile.ts`
//! and `agent-profile-store.ts`, reusable by session launch, capability probes,
//! authentication, title generation, provider deletion, rate-limit refresh, and history import.

pub mod process_lease;
pub mod storage;

use lody_ports::{AgentConfigRecord, PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use uuid::Uuid;

use self::process_lease::{
    ProfileProcessLease, reconcile_profile_processes, register_profile_process,
};
use self::storage::{
    ProfileOwner, canonical_home_string, claim_or_verify_binding, ensure_private_child_dir,
    ensure_private_home, ensure_private_root, has_binding_marker, owner_identity,
    path_exists_no_follow, read_json_record, scan_uuid_directories, write_json_atomic,
};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderAccountBinding {
    pub account_profile: Option<AgentAccountProfileSpec>,
    pub codex_auth: Option<Value>,
    pub profile_shared_assets: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentAccountProfileSpec {
    pub mode: String,
    pub profile_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentProfileRecord {
    version: u8,
    workspace_id: String,
    machine_id: String,
    config_id: String,
    agent_type: String,
    profile: AgentAccountProfileSpec,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    credentials_removed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentBindingMarker {
    agent_type: String,
    profile_id: String,
}

#[derive(Debug, Clone, Serialize)]
struct RemovingTombstone {
    version: u8,
    removing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAgentProfile {
    pub workspace_id: String,
    pub machine_id: String,
    pub config_id: String,
    pub agent_type: String,
    pub profile: AgentAccountProfileSpec,
    pub profile_dir: PathBuf,
    pub home: PathBuf,
    pub share_host_assets: bool,
    pub credentials_removed: bool,
}

impl ResolvedAgentProfile {
    pub fn owner(&self) -> ProfileOwner {
        ProfileOwner {
            workspace_id: self.workspace_id.clone(),
            machine_id: self.machine_id.clone(),
            config_id: self.config_id.clone(),
        }
    }

    pub fn home_string(&self) -> String {
        canonical_home_string(&self.home)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedManagedProfile {
    AgentOauth(ResolvedAgentProfile),
}

pub fn parse_provider_account_binding(raw: &Value) -> PortResult<ProviderAccountBinding> {
    let account_profile = match raw.get("accountProfile") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let parsed: AgentAccountProfileSpec =
                serde_json::from_value(val.clone()).map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Invalid accountProfile: {err}"),
                    )
                })?;
            if parsed.mode != "oauth" || Uuid::parse_str(&parsed.profile_id).is_err() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Invalid accountProfile mode or profileId",
                ));
            }
            Some(parsed)
        }
    };
    let codex_auth = raw.get("codexAuth").filter(|v| !v.is_null()).cloned();
    let profile_shared_assets = raw
        .get("profileSharedAssets")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(ProviderAccountBinding {
        account_profile,
        codex_auth,
        profile_shared_assets,
    })
}

pub fn is_managed_account_profile_agent_type(agent_type: &str) -> bool {
    matches!(agent_type, "claude" | "grok" | "minimax")
}

/// Manages `<data_dir>/agent-profiles/<agentType>/<profileId>/` with exact TS layout parity.
pub struct AgentProfileStore {
    root: PathBuf,
}

impl AgentProfileStore {
    pub fn from_data_dir(data_dir: &Path) -> Self {
        Self {
            root: data_dir.join("agent-profiles"),
        }
    }

    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn ensure_root(&self) -> PortResult<PathBuf> {
        ensure_private_root(
            &self.root,
            "Agent profile storage cannot be a symbolic link",
        )
    }

    fn directory(&self, agent_type: &str, profile_id: &str) -> PortResult<PathBuf> {
        if Uuid::parse_str(profile_id).is_err() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid agent profileId",
            ));
        }
        let root = self.ensure_root()?;
        let agent_root = ensure_private_child_dir(
            &root,
            agent_type,
            "Agent profile storage is not a private directory",
        )?;
        ensure_private_child_dir(
            &agent_root,
            profile_id,
            "Agent profile directory is not a private directory",
        )
    }

    fn read_record(&self, directory: &Path) -> PortResult<Option<AgentProfileRecord>> {
        read_json_record(
            &directory.join("profile.json"),
            "Agent profile metadata could not be read",
        )
    }

    fn write_record(&self, directory: &Path, record: &AgentProfileRecord) -> PortResult<()> {
        write_json_atomic(directory, "profile.json", record)
    }

    fn assert_binding(
        record: &AgentProfileRecord,
        owner: &ProfileOwner,
        agent_type: &str,
        profile: &AgentAccountProfileSpec,
    ) -> PortResult<()> {
        let rec_owner = ProfileOwner {
            workspace_id: record.workspace_id.clone(),
            machine_id: record.machine_id.clone(),
            config_id: record.config_id.clone(),
        };
        if owner_identity(&rec_owner) != owner_identity(owner)
            || record.agent_type != agent_type
            || &record.profile != profile
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "This agent account belongs to a different provider connection; add a new provider",
            ));
        }
        if record.state == "removed" {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "This agent account was removed; add a new provider",
            ));
        }
        Ok(())
    }

    pub fn resolve(
        &self,
        workspace_id: &str,
        machine_id: &str,
        cfg: &AgentConfigRecord,
        binding: &ProviderAccountBinding,
        allow_pending: bool,
    ) -> PortResult<Option<ResolvedAgentProfile>> {
        let Some(profile) = binding.account_profile.as_ref() else {
            return Ok(None);
        };
        if cfg.cli_type != "builtin" || !is_managed_account_profile_agent_type(&cfg.agent_type) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unsupported agent account profile type: {}", cfg.agent_type),
            ));
        }
        if cfg.custom_acp.is_some()
            || cfg
                .runtime_overrides
                .as_ref()
                .is_some_and(|v| !v.is_null() && !v.as_object().is_some_and(|m| m.is_empty()))
            || !cfg.env.is_empty()
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Managed account profile cannot combine custom ACP, overrides, or env keys",
            ));
        }
        let owner = ProfileOwner {
            workspace_id: workspace_id.to_string(),
            machine_id: machine_id.to_string(),
            config_id: cfg.id.clone(),
        };
        let root = self.ensure_root()?;
        let directory = self.directory(&cfg.agent_type, &profile.profile_id)?;
        claim_or_verify_binding(
            &root,
            &owner,
            &AgentBindingMarker {
                agent_type: cfg.agent_type.clone(),
                profile_id: profile.profile_id.clone(),
            },
            |stored, expected| {
                stored.agent_type == expected.agent_type && stored.profile_id == expected.profile_id
            },
            "Invalid agent provider binding",
            "This provider is bound to another account; add a new provider",
        )?;

        if path_exists_no_follow(&directory.join("removing.json"))? {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "This agent account was removed; add a new provider",
            ));
        }
        let record = match self.read_record(&directory)? {
            Some(rec) => rec,
            None => {
                if !allow_pending {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        "This agent account has not been authenticated on this machine",
                    ));
                }
                let created = AgentProfileRecord {
                    version: 1,
                    workspace_id: owner.workspace_id.clone(),
                    machine_id: owner.machine_id.clone(),
                    config_id: owner.config_id.clone(),
                    agent_type: cfg.agent_type.clone(),
                    profile: profile.clone(),
                    state: "pending".to_string(),
                    credentials_removed: None,
                };
                self.write_record(&directory, &created)?;
                created
            }
        };
        Self::assert_binding(&record, &owner, &cfg.agent_type, profile)?;
        if !allow_pending && record.state != "ready" {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "Authenticate this agent account before starting a session",
            ));
        }
        let home = ensure_private_home(&directory, "Invalid agent account home")?;
        Ok(Some(ResolvedAgentProfile {
            workspace_id: owner.workspace_id,
            machine_id: owner.machine_id,
            config_id: owner.config_id,
            agent_type: cfg.agent_type.clone(),
            profile: profile.clone(),
            profile_dir: directory,
            home,
            share_host_assets: binding.profile_shared_assets,
            credentials_removed: record.credentials_removed.unwrap_or(false),
        }))
    }

    pub fn is_ready(&self, resolved: &ResolvedAgentProfile) -> PortResult<bool> {
        let directory = self.directory(&resolved.agent_type, &resolved.profile.profile_id)?;
        if path_exists_no_follow(&directory.join("removing.json"))? {
            return Ok(false);
        }
        let Some(record) = self.read_record(&directory)? else {
            return Ok(false);
        };
        Self::assert_binding(
            &record,
            &resolved.owner(),
            &resolved.agent_type,
            &resolved.profile,
        )?;
        Ok(record.state == "ready")
    }

    pub fn mark_ready(&self, resolved: &ResolvedAgentProfile) -> PortResult<()> {
        let directory = self.directory(&resolved.agent_type, &resolved.profile.profile_id)?;
        if path_exists_no_follow(&directory.join("removing.json"))? {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "This agent account was removed; add a new provider",
            ));
        }
        let mut record = self.read_record(&directory)?.ok_or_else(|| {
            PortError::new(PortErrorKind::NotFound, "Agent account is unavailable")
        })?;
        Self::assert_binding(
            &record,
            &resolved.owner(),
            &resolved.agent_type,
            &resolved.profile,
        )?;
        record.state = "ready".to_string();
        self.write_record(&directory, &record)
    }

    pub fn is_account_bound(&self, owner: &ProfileOwner) -> PortResult<bool> {
        has_binding_marker(&self.root, owner)
    }

    /// Fail-closed teardown matching TS `AgentProfileStore.remove`:
    /// runs `logout_claude` before deleting `home/`; if logout fails, leaves `home/`
    /// and `credentialsRemoved` intact for retry so macOS Keychain entries are never stranded.
    pub fn remove_with_logout<F>(
        &self,
        resolved: &ResolvedAgentProfile,
        logout_claude: F,
    ) -> PortResult<bool>
    where
        F: FnOnce(&ResolvedAgentProfile, &mut ProfileProcessLease) -> PortResult<()>,
    {
        let directory = self.directory(&resolved.agent_type, &resolved.profile.profile_id)?;
        let Some(mut record) = self.read_record(&directory)? else {
            return Ok(true);
        };
        let rec_owner = ProfileOwner {
            workspace_id: record.workspace_id.clone(),
            machine_id: record.machine_id.clone(),
            config_id: record.config_id.clone(),
        };
        if owner_identity(&rec_owner) != owner_identity(&resolved.owner()) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Agent account owner mismatch",
            ));
        }
        if record.credentials_removed == Some(true) {
            return Ok(true);
        }

        if !path_exists_no_follow(&directory.join("removing.json"))? {
            write_json_atomic(
                &directory,
                "removing.json",
                &RemovingTombstone {
                    version: 1,
                    removing: true,
                },
            )?;
        }
        record.state = "removed".to_string();
        self.write_record(&directory, &record)?;

        if !reconcile_profile_processes(&directory)? {
            return Ok(false);
        }

        if record.agent_type == "claude" {
            let mut lease = register_profile_process(&directory, true, true, "agent account")?;
            let res = logout_claude(resolved, &mut lease);
            lease.release();
            res?;
        }

        drop(fs::remove_dir_all(directory.join("home")));
        drop(fs::remove_dir_all(directory.join("shared-asset-markers")));
        drop(fs::remove_dir_all(directory.join("processes")));
        drop(fs::remove_file(directory.join("removing.json")));
        record.credentials_removed = Some(true);
        self.write_record(&directory, &record)?;
        Ok(true)
    }

    pub fn list(&self, workspace_id: &str) -> PortResult<Vec<ResolvedAgentProfile>> {
        let mut out = Vec::new();
        for agent_type in ["claude", "grok", "minimax"] {
            let ids = scan_uuid_directories(&self.root.join(agent_type))?;
            for profile_id in ids {
                let Ok(directory) = self.directory(agent_type, &profile_id) else {
                    continue;
                };
                let Ok(Some(record)) = self.read_record(&directory) else {
                    continue;
                };
                if record.workspace_id == workspace_id {
                    out.push(ResolvedAgentProfile {
                        workspace_id: record.workspace_id,
                        machine_id: record.machine_id,
                        config_id: record.config_id,
                        agent_type: record.agent_type,
                        profile: record.profile,
                        home: directory.join("home"),
                        profile_dir: directory,
                        share_host_assets: false,
                        credentials_removed: record.credentials_removed.unwrap_or(false),
                    });
                }
            }
        }
        Ok(out)
    }
}

/// Single entry point for resolving a managed account profile from a provider config.
///
/// Reused by session launch, capability probes, authentication, title generation,
/// and exposed for future rate-limit refresh (#4984) and history import callers.
pub fn resolve_profile_for_provider(
    data_dir: &Path,
    workspace_id: &str,
    machine_id: &str,
    cfg: &AgentConfigRecord,
    binding: &ProviderAccountBinding,
    allow_pending: bool,
) -> PortResult<Option<ResolvedManagedProfile>> {
    if binding.codex_auth.is_some() {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "Managed Codex account profiles are not yet supported in Rust mode",
        ));
    }
    let store = AgentProfileStore::from_data_dir(data_dir);
    if binding.account_profile.is_some() {
        return store
            .resolve(workspace_id, machine_id, cfg, binding, allow_pending)
            .map(|opt| opt.map(ResolvedManagedProfile::AgentOauth));
    }
    if cfg.cli_type != "builtin" || cfg.id.is_empty() {
        return Ok(None);
    }
    let owner = ProfileOwner {
        workspace_id: workspace_id.to_string(),
        machine_id: machine_id.to_string(),
        config_id: cfg.id.clone(),
    };
    if cfg.agent_type == "codex" && has_binding_marker(&data_dir.join("codex-profiles"), &owner)? {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "This Codex provider account reference is missing; restore its configuration",
        ));
    }
    if is_managed_account_profile_agent_type(&cfg.agent_type) && store.is_account_bound(&owner)? {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "This provider account reference is missing; restore its configuration",
        ));
    }
    Ok(None)
}

/// Produces the isolated environment for a managed Claude account profile, matching
/// TS `buildProfileEnvironment` + `restoreVerifiedRuntimeEnv`.
pub fn build_isolated_claude_env(
    profile: &ResolvedAgentProfile,
    inherited: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for (k, v) in inherited {
        let upper = k.to_ascii_uppercase();
        if upper.starts_with("DYLD_")
            || upper == "NODE_OPTIONS"
            || upper == "LD_PRELOAD"
            || upper == "LD_LIBRARY_PATH"
            || upper.starts_with("CLAUDE_")
            || upper.starts_with("ANTHROPIC_")
            || upper == "AWS_BEARER_TOKEN_BEDROCK"
            || upper == "CLOUD_ML_REGION"
        {
            continue;
        }
        env.insert(k.clone(), v.clone());
    }
    env.insert("CLAUDE_CONFIG_DIR".to_string(), profile.home_string());
    if let Some(exec_path) = inherited
        .get("CLAUDE_CODE_EXECUTABLE")
        .filter(|s| !s.trim().is_empty())
    {
        env.insert("CLAUDE_CODE_EXECUTABLE".to_string(), exec_path.clone());
    }
    env
}

/// Syncs allowed host Claude assets (`CLAUDE.md`, `skills`, `agents`, `commands`)
/// into `profile.home` when `share_host_assets` is enabled, or removes Lody-created
/// symlinks when disabled.
pub fn sync_claude_shared_assets(profile: &ResolvedAgentProfile, host_home: &Path) {
    let host_claude_dir = host_home.join(".claude");
    for (name, is_dir) in [
        ("CLAUDE.md", false),
        ("skills", true),
        ("agents", true),
        ("commands", true),
    ] {
        let dest = profile.home.join(name);
        let src = host_claude_dir.join(name);
        if !profile.share_host_assets {
            if let Ok(meta) = fs::symlink_metadata(&dest)
                && meta.file_type().is_symlink()
            {
                drop(fs::remove_file(&dest));
            }
            continue;
        }
        let Ok(src_meta) = fs::metadata(&src) else {
            continue;
        };
        if src_meta.is_dir() != is_dir {
            continue;
        }
        if path_exists_no_follow(&dest).unwrap_or(true) {
            continue;
        }
        #[cfg(unix)]
        {
            drop(std::os::unix::fs::symlink(&src, &dest));
        }
    }
}

/// Runs `claude auth logout` under the isolated `CLAUDE_CONFIG_DIR`, failing closed
/// if the launcher is unavailable or exits non-zero.
pub fn run_claude_profile_logout(
    claude_binary: Option<&Path>,
    inherited_env: &BTreeMap<String, String>,
    profile: &ResolvedAgentProfile,
    lease: &mut ProfileProcessLease,
) -> PortResult<()> {
    let binary = claude_binary.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Claude account logout is unavailable",
        )
    })?;
    let env = build_isolated_claude_env(profile, inherited_env);
    let mut child = Command::new(binary)
        .args(["auth", "logout"])
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Claude account logout is unavailable",
            )
        })?;
    lease.record_native_pid(child.id());
    let status = child.wait().map_err(|_| {
        PortError::new(
            PortErrorKind::Internal,
            "Claude account logout could not complete",
        )
    })?;
    if !status.success() {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Claude account logout could not complete",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

pub(crate) fn resolve_profile_data_dir(override_dir: Option<&Path>) -> Option<PathBuf> {
    override_dir
        .map(Path::to_path_buf)
        .or_else(|| lody_env::HostEnv::from_process().ok().map(|h| h.data_dir))
}

impl crate::DaemonRuntime {
    pub(crate) fn resolve_agent_config_with_profile(
        &self,
        workspace_id: &lody_ports::WorkspaceId,
        config_id: &str,
        allow_pending: bool,
    ) -> PortResult<(AgentConfigRecord, Option<ResolvedAgentProfile>)> {
        let dp = self.data_plane.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            )
        })?;
        let raw = dp
            .read_agent_config(workspace_id, &self.deps.machine_id.0, config_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("agent config '{config_id}' not found on machine"),
                )
            })?;
        let mut cfg = crate::parse_agent_config_record(config_id, &raw);
        let binding = parse_provider_account_binding(&raw)?;
        let Some(data_dir) = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
        else {
            if binding.account_profile.is_some() || binding.codex_auth.is_some() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Managed account profile data directory unavailable",
                ));
            }
            return Ok((cfg, None));
        };
        let resolved = resolve_profile_for_provider(
            &data_dir,
            &workspace_id.0,
            &self.deps.machine_id.0,
            &cfg,
            &binding,
            allow_pending,
        )?;
        let Some(ResolvedManagedProfile::AgentOauth(profile)) = resolved else {
            return Ok((cfg, None));
        };
        if let Some(host_home) = lody_env::home_dir() {
            sync_claude_shared_assets(&profile, &host_home);
        }
        cfg.env
            .insert("CLAUDE_CONFIG_DIR".to_string(), profile.home_string());
        Ok((cfg, Some(profile)))
    }

    pub(crate) fn mark_agent_profile_ready(
        &self,
        profile: &ResolvedAgentProfile,
    ) -> PortResult<()> {
        let data_dir = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Managed account profile data directory unavailable",
                )
            })?;
        AgentProfileStore::from_data_dir(&data_dir).mark_ready(profile)
    }

    pub(crate) fn cleanup_deleted_agent_profile(
        &self,
        workspace_id: &lody_ports::WorkspaceId,
        config_id: &str,
        raw_before_delete: &Value,
    ) {
        let Ok(binding) = parse_provider_account_binding(raw_before_delete) else {
            return;
        };
        let Some(profile_spec) = binding.account_profile else {
            return;
        };
        let cfg = crate::parse_agent_config_record(config_id, raw_before_delete);
        if cfg.cli_type != "builtin" || !is_managed_account_profile_agent_type(&cfg.agent_type) {
            return;
        }
        let Some(data_dir) = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
        else {
            return;
        };
        let store = AgentProfileStore::from_data_dir(&data_dir);
        let profile_dir = data_dir
            .join("agent-profiles")
            .join(&cfg.agent_type)
            .join(&profile_spec.profile_id);
        let resolved = ResolvedAgentProfile {
            workspace_id: workspace_id.0.clone(),
            machine_id: self.deps.machine_id.0.clone(),
            config_id: config_id.to_string(),
            agent_type: cfg.agent_type.clone(),
            profile: profile_spec,
            home: profile_dir.join("home"),
            profile_dir,
            share_host_assets: false,
            credentials_removed: false,
        };
        let claude_bin = self
            .deps
            .artifacts
            .resolve_acp_launch_spec(&cfg, Path::new("."), Vec::new())
            .ok()
            .and_then(|spec| {
                spec.env
                    .get("CLAUDE_CODE_EXECUTABLE")
                    .map(PathBuf::from)
                    .filter(|p| p.is_file())
            })
            .or_else(|| {
                lody_env::env_var_trimmed("CLAUDE_CODE_EXECUTABLE")
                    .map(PathBuf::from)
                    .filter(|p| p.is_file())
            });
        let inherited = lody_env::process_env_map();
        if let Err(err) = store.remove_with_logout(&resolved, |p, lease| {
            run_claude_profile_logout(claude_bin.as_deref(), &inherited, p, lease)
        }) {
            lody_telemetry::tracing::warn!(
                op = "managed_profile.delete_cleanup",
                error = %err.message,
                "Claude account profile logout/cleanup deferred for retry"
            );
        }
    }
}
