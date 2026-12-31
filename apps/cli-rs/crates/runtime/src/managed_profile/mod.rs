//! Managed isolated agent and Codex account profiles (`accountProfile` for Claude,
//! Grok, and MiniMax; `codexAuth` with `chatgpt` and `api-key` + `baseUrl` for Codex).
//!
//! Designed as the single Rust entry point matching `apps/cli/src/agent/managed-profile.ts`,
//! `agent-profile-store.ts`, `codex-profile-store.ts`, and `codex-credential-broker.ts`,
//! reusable by session launch, capability probes, authentication, title generation,
//! provider deletion, rate-limit refresh, and history import.

pub mod codex_broker;
pub mod codex_store;
pub mod process_lease;
pub mod storage;

use lody_ports::{AgentConfigRecord, PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use self::codex_broker::CodexCredentialBroker;
use self::codex_store::{
    CodexAuthProfileSpec, CodexProfileStore, ResolvedCodexProfile, codex_profile_config,
    parse_codex_auth_spec, run_codex_profile_logout,
};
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
    pub codex_auth: Option<CodexAuthProfileSpec>,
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

    pub fn home_env_key(&self) -> &'static str {
        match self.agent_type.as_str() {
            "grok" => "GROK_HOME",
            "minimax" => "MINIMAX_DATA_DIR",
            _ => "CLAUDE_CONFIG_DIR",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedManagedProfile {
    AgentOauth(ResolvedAgentProfile),
    Codex(ResolvedCodexProfile),
}

impl ResolvedManagedProfile {
    pub fn profile_id(&self) -> &str {
        match self {
            Self::AgentOauth(p) => &p.profile.profile_id,
            Self::Codex(p) => p.profile.profile_id(),
        }
    }

    pub fn profile_dir(&self) -> &Path {
        match self {
            Self::AgentOauth(p) => &p.profile_dir,
            Self::Codex(p) => &p.profile_dir,
        }
    }

    pub fn home_string(&self) -> String {
        match self {
            Self::AgentOauth(p) => p.home_string(),
            Self::Codex(p) => p.home_string(),
        }
    }

    pub fn uses_lease(&self) -> bool {
        match self {
            Self::AgentOauth(_) => true,
            Self::Codex(p) => p.profile.is_chatgpt(),
        }
    }

    pub fn error_subject(&self) -> &'static str {
        match self {
            Self::AgentOauth(_) => "agent account",
            Self::Codex(_) => "Codex account",
        }
    }

    pub fn apply_config_env(
        &self,
        env: &mut BTreeMap<String, String>,
        broker_base_url: Option<&str>,
        broker_capability: Option<&str>,
    ) {
        match self {
            Self::AgentOauth(p) => {
                env.insert(p.home_env_key().to_string(), p.home_string());
            }
            Self::Codex(p) => {
                let config = codex_profile_config(p, broker_base_url).to_string();
                env.insert("CODEX_HOME".to_string(), p.home_string());
                env.insert("CODEX_CONFIG".to_string(), config.clone());
                env.insert("LODY_CODEX_PROFILE_CONFIG".to_string(), config);
                if let Some(cap) = broker_capability {
                    env.insert("LODY_CODEX_API_KEY".to_string(), cap.to_string());
                }
            }
        }
    }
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
    let codex_auth = match raw.get("codexAuth") {
        None | Some(Value::Null) => None,
        Some(val) => Some(parse_codex_auth_spec(val)?),
    };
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

        if let Err(err) = fs::remove_dir_all(directory.join("home"))
            && err.kind() != std::io::ErrorKind::NotFound
        {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!("Failed to remove agent account home: {err}"),
            ));
        }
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
    if let Some(ref codex_spec) = binding.codex_auth {
        let codex_store = CodexProfileStore::from_data_dir(data_dir);
        let resolved = codex_store.resolve(
            workspace_id,
            machine_id,
            cfg,
            codex_spec,
            binding.profile_shared_assets,
            allow_pending,
        )?;
        return Ok(Some(ResolvedManagedProfile::Codex(resolved)));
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
    if cfg.agent_type == "codex"
        && CodexProfileStore::from_data_dir(data_dir).is_account_bound(&owner)?
    {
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

/// Produces the complete isolated environment for a managed agent profile
/// (`claude`, `grok`, or `minimax`), delegating key scrubbing and runtime-locator
/// preservation to `lody_agent::launch::env_pipeline::scrub_managed_profile_env`.
pub fn prepare_profile_env(
    profile: &ResolvedAgentProfile,
    inherited: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut env = inherited.clone();
    let mut explicit = BTreeMap::new();
    let key = profile.home_env_key().to_string();
    let home = profile.home_string();
    explicit.insert(key.clone(), home.clone());
    env.insert(key, home);
    lody_agent::launch::env_pipeline::scrub_managed_profile_env(
        "builtin",
        &profile.agent_type,
        &mut env,
        &explicit,
    );
    env
}

/// Produces the complete isolated environment for any managed profile (`AgentOauth` or `Codex`),
/// matching TS `buildProfileEnvironment` + `restoreVerifiedRuntimeEnv`.
pub fn prepare_managed_profile_env(
    profile: &ResolvedManagedProfile,
    inherited: &BTreeMap<String, String>,
    broker_base_url: Option<&str>,
    broker_capability: Option<&str>,
) -> BTreeMap<String, String> {
    match profile {
        ResolvedManagedProfile::AgentOauth(p) => prepare_profile_env(p, inherited),
        ResolvedManagedProfile::Codex(_) => {
            let mut env = BTreeMap::new();
            for (k, v) in inherited {
                let upper = k.to_ascii_uppercase();
                if upper.starts_with("CODEX_")
                    || upper.starts_with("OPENAI_")
                    || upper.starts_with("LODY_CODEX_")
                    || upper.starts_with("DYLD_")
                    || upper == "MODEL_PROVIDER"
                    || upper == "DEFAULT_AUTH_REQUEST"
                    || upper == "NODE_OPTIONS"
                    || upper == "LD_PRELOAD"
                    || upper == "LD_LIBRARY_PATH"
                {
                    continue;
                }
                env.insert(k.clone(), v.clone());
            }
            profile.apply_config_env(&mut env, broker_base_url, broker_capability);
            if let Some(codex_path) = inherited.get("CODEX_PATH").filter(|s| {
                !s.trim().is_empty() && *s != lody_ports::CODEX_PROFILE_LEGACY_LAUNCH_GUARD
            }) {
                env.insert("CODEX_PATH".to_string(), codex_path.clone());
            }
            env
        }
    }
}

/// Wraps a spawned `AcpSessionPort` with an optional live `ProfileProcessLease` and
/// optional `CodexCredentialBroker` so deletion waits for live processes and loopback
/// credential brokers close cleanly when the session exits.
pub(crate) struct LeasedAcpSessionPort {
    inner: Box<dyn lody_ports::AcpSessionPort>,
    _lease: parking_lot::Mutex<Option<ProfileProcessLease>>,
    _broker: parking_lot::Mutex<Option<CodexCredentialBroker>>,
}

impl LeasedAcpSessionPort {
    pub(crate) fn new(
        inner: Box<dyn lody_ports::AcpSessionPort>,
        mut lease: Option<ProfileProcessLease>,
        broker: Option<CodexCredentialBroker>,
    ) -> Self {
        if let (Some(l), Some(pid)) = (lease.as_mut(), inner.process_id()) {
            l.record_native_pid(pid);
        }
        Self {
            inner,
            _lease: parking_lot::Mutex::new(lease),
            _broker: parking_lot::Mutex::new(broker),
        }
    }
}

impl lody_ports::AcpSessionPort for LeasedAcpSessionPort {
    fn acp_session_id(&self) -> &str {
        self.inner.acp_session_id()
    }
    fn advertises_session_activity(&self) -> bool {
        self.inner.advertises_session_activity()
    }
    fn goal_capability(&self) -> Option<lody_ports::AcpGoalCapability> {
        self.inner.goal_capability()
    }
    fn control_goal(&self, action: &str) -> PortResult<lody_ports::AcpGoalControlResult> {
        self.inner.control_goal(action)
    }
    fn set_config_option(&self, config_id: &str, value: &Value) -> PortResult<()> {
        self.inner.set_config_option(config_id, value)
    }
    fn send_prompt(&self, prompt_text: &str) -> PortResult<()> {
        self.inner.send_prompt(prompt_text)
    }
    fn send_prompt_blocks(&self, blocks: &[lody_ports::AcpPromptBlock]) -> PortResult<()> {
        self.inner.send_prompt_blocks(blocks)
    }
    fn send_prompt_blocks_with_meta(
        &self,
        blocks: &[lody_ports::AcpPromptBlock],
        meta: Option<&Value>,
    ) -> PortResult<()> {
        self.inner.send_prompt_blocks_with_meta(blocks, meta)
    }
    fn steer(&self, prompt_text: &str) -> PortResult<lody_ports::SteerVerdict> {
        self.inner.steer(prompt_text)
    }
    fn steer_blocks(
        &self,
        blocks: &[lody_ports::AcpPromptBlock],
    ) -> PortResult<lody_ports::SteerVerdict> {
        self.inner.steer_blocks(blocks)
    }
    fn steer_config_policy(&self) -> Option<lody_ports::SteerConfigPolicy> {
        self.inner.steer_config_policy()
    }
    fn current_config_options(&self) -> Vec<lody_ports::AcpLiveConfigOption> {
        self.inner.current_config_options()
    }
    fn reply_permission(&self, decision: &lody_ports::PermissionDecision) -> PortResult<()> {
        self.inner.reply_permission(decision)
    }
    fn cancel_turn(&self) -> PortResult<()> {
        self.inner.cancel_turn()
    }
    fn cancel_subagent(&self, task_id: &str) -> PortResult<()> {
        self.inner.cancel_subagent(task_id)
    }
    fn terminate(&self) -> PortResult<()> {
        self.inner.terminate()
    }
    fn process_id(&self) -> Option<u32> {
        self.inner.process_id()
    }
    fn last_adapter_turn_id(&self) -> Option<String> {
        self.inner.last_adapter_turn_id()
    }
    fn observed_capabilities(&self) -> Option<lody_ports::AcpObservedSessionCapabilities> {
        self.inner.observed_capabilities()
    }
    fn latest_usage(&self) -> Option<Value> {
        self.inner.latest_usage()
    }
    fn delete_session(&self) -> PortResult<bool> {
        self.inner.delete_session()
    }
}

/// Single spawn helper matching TS `prepareProfileSpawn`: resolves launch spec,
/// merges host env, and when a managed account profile (`AgentOauth` or `Codex`) is
/// bound, registers a live process lease (where applicable), starts a loopback
/// `CodexCredentialBroker` for Codex API-key profiles, syncs shared assets, builds
/// the isolated env, and wraps the spawned `AcpSessionPort` in `LeasedAcpSessionPort`.
pub(crate) fn launch_acp_session_with_profile<F>(
    deps: &crate::DaemonDependencies,
    cfg: &AgentConfigRecord,
    cwd: &Path,
    mcp_mounts: Vec<lody_ports::McpServerMount>,
    profile: Option<&ResolvedManagedProfile>,
    customize_spec: impl FnOnce(&mut lody_ports::AcpSpawnSpec) -> PortResult<()>,
    launch_fn: F,
) -> PortResult<Box<dyn lody_ports::AcpSessionPort>>
where
    F: FnOnce(&lody_ports::AcpSpawnSpec) -> PortResult<Box<dyn lody_ports::AcpSessionPort>>,
{
    let mut broker: Option<CodexCredentialBroker> = None;
    if let Some(ResolvedManagedProfile::Codex(codex)) = profile
        && let CodexAuthProfileSpec::ApiKey { ref base_url, .. } = codex.profile
    {
        let root = codex
            .profile_dir
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Managed Codex profile data directory unavailable",
                )
            })?;
        let api_key = CodexProfileStore::from_data_dir(root).api_key(codex)?;
        broker = Some(CodexCredentialBroker::start(base_url, &api_key)?);
    }

    let mut effective_cfg = cfg.clone();
    if let Some(p) = profile {
        p.apply_config_env(
            &mut effective_cfg.env,
            broker.as_ref().map(|b| b.base_url.as_str()),
            broker.as_ref().map(|b| b.capability.as_str()),
        );
    }
    let mut spec = deps
        .artifacts
        .resolve_acp_launch_spec(&effective_cfg, cwd, mcp_mounts)?;
    let host_env = (deps.agent_env_builder)(&spec.command);
    spec.env = crate::acp_helpers::merge_agent_spawn_env(&effective_cfg, host_env, spec.env);
    customize_spec(&mut spec)?;

    let Some(p) = profile else {
        return launch_fn(&spec);
    };

    let mut lease = if p.uses_lease() {
        Some(register_profile_process(
            p.profile_dir(),
            true,
            false,
            p.error_subject(),
        )?)
    } else {
        None
    };
    if let ResolvedManagedProfile::AgentOauth(agent) = p
        && agent.agent_type == "claude"
        && let Some(host_home) = lody_env::home_dir()
    {
        sync_claude_shared_assets(agent, &host_home);
    }
    spec.env = prepare_managed_profile_env(
        p,
        &spec.env,
        broker.as_ref().map(|b| b.base_url.as_str()),
        broker.as_ref().map(|b| b.capability.as_str()),
    );
    match launch_fn(&spec) {
        Ok(port) => Ok(Box::new(LeasedAcpSessionPort::new(port, lease, broker))),
        Err(err) => {
            if let Some(ref mut l) = lease {
                l.abandon_before_spawn();
            }
            drop(broker);
            Err(err)
        }
    }
}

/// Reconciles local agent and Codex profiles for a workspace against the live provider
/// config snapshot, matching TS `reconcileWorkspaceProfiles`. Never deletes anything if
/// `load_live_configs` fails. Returns `Ok(true)` if any removal was deferred for retry.
pub fn reconcile_workspace_agent_profiles<S, L>(
    data_dir: &Path,
    workspace_id: &str,
    machine_id: &str,
    load_live_configs: S,
    logout_claude: L,
) -> PortResult<bool>
where
    S: FnOnce() -> PortResult<BTreeMap<String, Value>>,
    L: FnMut(&ResolvedAgentProfile, &mut ProfileProcessLease) -> PortResult<()>,
{
    reconcile_workspace_profiles(
        data_dir,
        workspace_id,
        machine_id,
        load_live_configs,
        logout_claude,
        |_, _| {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "Codex account cleanup is unavailable",
            ))
        },
    )
}

pub fn reconcile_workspace_profiles<S, LA, LC>(
    data_dir: &Path,
    workspace_id: &str,
    machine_id: &str,
    load_live_configs: S,
    mut logout_claude: LA,
    mut logout_codex: LC,
) -> PortResult<bool>
where
    S: FnOnce() -> PortResult<BTreeMap<String, Value>>,
    LA: FnMut(&ResolvedAgentProfile, &mut ProfileProcessLease) -> PortResult<()>,
    LC: FnMut(&ResolvedCodexProfile, &mut ProfileProcessLease) -> PortResult<()>,
{
    let agent_store = AgentProfileStore::from_data_dir(data_dir);
    let codex_store = CodexProfileStore::from_data_dir(data_dir);
    let local_agents: Vec<ResolvedAgentProfile> = agent_store
        .list(workspace_id)?
        .into_iter()
        .filter(|p| p.machine_id == machine_id)
        .collect();
    let local_codex: Vec<ResolvedCodexProfile> = codex_store
        .list(workspace_id)?
        .into_iter()
        .filter(|p| p.machine_id == machine_id)
        .collect();
    if local_agents.is_empty() && local_codex.is_empty() {
        return Ok(false);
    }

    let live_configs = load_live_configs()?;
    let mut needs_retry = false;
    for profile in local_agents {
        let still_referenced = match live_configs.get(&profile.config_id) {
            None => false,
            Some(raw) => match parse_provider_account_binding(raw) {
                Err(_) => true,
                Ok(binding) => binding
                    .account_profile
                    .is_some_and(|spec| spec.profile_id == profile.profile.profile_id),
            },
        };
        if still_referenced || profile.credentials_removed {
            continue;
        }
        match agent_store.remove_with_logout(&profile, |p, lease| logout_claude(p, lease)) {
            Ok(true) => {}
            Ok(false) | Err(_) => {
                needs_retry = true;
            }
        }
    }
    for profile in local_codex {
        let still_referenced = match live_configs.get(&profile.config_id) {
            None => false,
            Some(raw) => match parse_provider_account_binding(raw) {
                Err(_) => true,
                Ok(binding) => binding
                    .codex_auth
                    .is_some_and(|spec| spec.profile_id() == profile.profile.profile_id()),
            },
        };
        if still_referenced {
            drop(codex_store.reconcile_generations(&profile));
            continue;
        }
        if profile.credentials_removed {
            continue;
        }
        match codex_store.remove_with_logout(&profile, |p, lease| logout_codex(p, lease)) {
            Ok(true) => {}
            Ok(false) | Err(_) => {
                needs_retry = true;
            }
        }
    }
    Ok(needs_retry)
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
    let env = prepare_profile_env(profile, inherited_env);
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
    const POLL_INTERVAL: Duration = Duration::from_millis(25);
    const MAX_POLLS: u32 = 800; // 20 s timeout matching TS agent-profile-store.ts
    let mut final_status = None;
    for _ in 0..MAX_POLLS {
        match child.try_wait() {
            Ok(Some(status)) => {
                final_status = Some(status);
                break;
            }
            Ok(None) => std::thread::sleep(POLL_INTERVAL),
            Err(_) => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "Claude account logout could not complete",
                ));
            }
        }
    }
    let Some(status) = final_status else {
        drop(child.kill());
        drop(child.wait());
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Claude account logout timed out",
        ));
    };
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

static PENDING_CODEX_API_KEY_AUTH: OnceLock<
    parking_lot::Mutex<HashMap<String, mpsc::Sender<Option<String>>>>,
> = OnceLock::new();

fn pending_codex_auth_map()
-> &'static parking_lot::Mutex<HashMap<String, mpsc::Sender<Option<String>>>> {
    PENDING_CODEX_API_KEY_AUTH.get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
}

pub(crate) fn try_complete_codex_api_key_auth(
    auth_req_id: &str,
    submitted_input: Option<String>,
) -> bool {
    let tx = pending_codex_auth_map().lock().remove(auth_req_id);
    if let Some(tx) = tx {
        drop(tx.send(submitted_input));
        true
    } else {
        false
    }
}

fn extract_submitted_api_key(raw: &str) -> String {
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw)
        && let Some(key) = map.get("apiKey").and_then(Value::as_str)
    {
        return key.to_string();
    }
    raw.to_string()
}

struct ReconcileSlot {
    notify: tokio::sync::Notify,
    rescan: AtomicBool,
}

fn active_profile_reconcilers() -> &'static parking_lot::Mutex<BTreeMap<String, Arc<ReconcileSlot>>>
{
    static SLOTS: OnceLock<parking_lot::Mutex<BTreeMap<String, Arc<ReconcileSlot>>>> =
        OnceLock::new();
    SLOTS.get_or_init(|| parking_lot::Mutex::new(BTreeMap::new()))
}

struct ReconcileSlotGuard {
    workspace_id: String,
    slot: Arc<ReconcileSlot>,
}

impl Drop for ReconcileSlotGuard {
    fn drop(&mut self) {
        let mut map = active_profile_reconcilers().lock();
        if map
            .get(&self.workspace_id)
            .is_some_and(|existing| Arc::ptr_eq(existing, &self.slot))
        {
            map.remove(&self.workspace_id);
        }
    }
}

pub(crate) fn reconcile_workspace_agent_profiles_once(
    dp: &dyn lody_ports::DataPlaneSyncPort,
    deps: &crate::DaemonDependencies,
    override_data_dir: Option<&Path>,
    workspace_id: &lody_ports::WorkspaceId,
) -> bool {
    let Some(data_dir) = resolve_profile_data_dir(override_data_dir) else {
        return false;
    };
    let mid = &deps.machine_id.0;
    let load_live = || -> PortResult<BTreeMap<String, Value>> {
        let mut live = BTreeMap::new();
        if let Some(private_configs) = dp.read_private_machine_agent_configs(workspace_id, mid)? {
            for raw in private_configs {
                if let Some(id) = raw.get("id").and_then(Value::as_str).map(str::trim)
                    && !id.is_empty()
                {
                    live.insert(id.to_string(), raw);
                }
            }
            for raw in dp.read_private_machine_provider_setup_configs(workspace_id, mid)? {
                if let Some(id) = raw.get("id").and_then(Value::as_str).map(str::trim)
                    && !id.is_empty()
                {
                    live.entry(id.to_string()).or_insert(raw);
                }
            }
            return Ok(live);
        }
        let machine_room = lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{mid}", workspace_id.0),
        };
        let bundle = match dp
            .export_room_delta(workspace_id, &machine_room, None)?
            .payload
        {
            Some(lody_ports::DataPlaneDelta::FlockJson { bundle }) => bundle,
            None => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Machine Flock snapshot not synced yet",
                ));
            }
            _ => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "expected FlockJson export for workspace profile reconciliation",
                ));
            }
        };
        let configs =
            crate::session_history_sink::session_config_resolution::machine_flock_live_provider_configs(
                &bundle,
            )?;
        for (config_id, fallback_raw) in configs {
            let raw = dp
                .read_agent_config(workspace_id, mid, &config_id)?
                .unwrap_or(fallback_raw);
            live.insert(config_id, raw);
        }
        Ok(live)
    };
    let inherited = lody_env::process_env_map();
    match reconcile_workspace_profiles(
        &data_dir,
        &workspace_id.0,
        mid,
        load_live,
        |p, lease| {
            let dummy_cfg = AgentConfigRecord {
                id: p.config_id.clone(),
                cli_type: "builtin".to_string(),
                agent_type: p.agent_type.clone(),
                name: p.agent_type.clone(),
                env: BTreeMap::new(),
                custom_acp: None,
                runtime_overrides: None,
            };
            let claude_bin = deps
                .artifacts
                .resolve_acp_launch_spec(&dummy_cfg, Path::new("."), Vec::new())
                .ok()
                .and_then(|spec| {
                    spec.env
                        .get("CLAUDE_CODE_EXECUTABLE")
                        .map(PathBuf::from)
                        .filter(|path| path.is_file())
                })
                .or_else(|| {
                    lody_env::env_var_trimmed("CLAUDE_CODE_EXECUTABLE")
                        .map(PathBuf::from)
                        .filter(|path| path.is_file())
                });
            run_claude_profile_logout(claude_bin.as_deref(), &inherited, p, lease)
        },
        |p, lease| {
            let dummy_cfg = AgentConfigRecord {
                id: p.config_id.clone(),
                cli_type: "builtin".to_string(),
                agent_type: "codex".to_string(),
                name: "codex".to_string(),
                env: BTreeMap::new(),
                custom_acp: None,
                runtime_overrides: None,
            };
            let codex_bin = deps
                .artifacts
                .resolve_acp_launch_spec(&dummy_cfg, Path::new("."), Vec::new())
                .ok()
                .and_then(|spec| {
                    spec.env
                        .get("CODEX_PATH")
                        .map(PathBuf::from)
                        .filter(|path| path.is_file())
                })
                .or_else(|| {
                    lody_env::env_var_trimmed("CODEX_PATH")
                        .map(PathBuf::from)
                        .filter(|path| path.is_file())
                });
            run_codex_profile_logout(codex_bin.as_deref(), &inherited, p, lease)
        },
    ) {
        Ok(needs_retry) => needs_retry,
        Err(err) => {
            lody_telemetry::tracing::warn!(
                op = "managed_profile.reconcile",
                error = %err.message,
                "Skipped workspace profile reconciliation; config snapshot unavailable"
            );
            false
        }
    }
}

pub(crate) fn schedule_workspace_profile_reconcile_parts(
    dp: Arc<dyn lody_ports::DataPlaneSyncPort>,
    deps: Arc<crate::DaemonDependencies>,
    override_data_dir: Option<PathBuf>,
    workspace_id: lody_ports::WorkspaceId,
    cancel: CancellationToken,
) {
    if cancel.is_cancelled() {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let ws_key = workspace_id.0.clone();
    let slot = {
        let mut map = active_profile_reconcilers().lock();
        if let Some(existing) = map.get(&ws_key) {
            existing.rescan.store(true, Ordering::Release);
            existing.notify.notify_one();
            return;
        }
        let slot = Arc::new(ReconcileSlot {
            notify: tokio::sync::Notify::new(),
            rescan: AtomicBool::new(false),
        });
        map.insert(ws_key.clone(), Arc::clone(&slot));
        slot
    };
    drop(handle.spawn(async move {
        let _guard = ReconcileSlotGuard {
            workspace_id: ws_key.clone(),
            slot: Arc::clone(&slot),
        };
        const RETRY_INTERVAL: Duration = Duration::from_secs(30);
        loop {
            if cancel.is_cancelled() {
                break;
            }
            slot.rescan.store(false, Ordering::Release);
            let dp_c = Arc::clone(&dp);
            let deps_c = Arc::clone(&deps);
            let dir_c = override_data_dir.clone();
            let ws_c = workspace_id.clone();
            let needs_retry = tokio::task::spawn_blocking(move || {
                reconcile_workspace_agent_profiles_once(
                    dp_c.as_ref(),
                    deps_c.as_ref(),
                    dir_c.as_deref(),
                    &ws_c,
                )
            })
            .await
            .unwrap_or(false);
            if slot.rescan.swap(false, Ordering::AcqRel) {
                continue;
            }
            if !needs_retry {
                let mut map = active_profile_reconcilers().lock();
                if slot.rescan.swap(false, Ordering::AcqRel) {
                    continue;
                }
                if map
                    .get(&ws_key)
                    .is_some_and(|existing| Arc::ptr_eq(existing, &slot))
                {
                    map.remove(&ws_key);
                }
                break;
            }
            tokio::select! {
                () = cancel.cancelled() => break,
                () = slot.notify.notified() => {}
                () = tokio::time::sleep(RETRY_INTERVAL) => {}
            }
        }
    }));
}

impl crate::DaemonRuntime {
    pub(crate) fn schedule_workspace_profile_reconcile(
        &self,
        workspace_id: &lody_ports::WorkspaceId,
    ) {
        let Some(dp) = self.data_plane.as_ref() else {
            return;
        };
        schedule_workspace_profile_reconcile_parts(
            Arc::clone(dp),
            Arc::clone(&self.deps),
            self.project_catalog_data_dir.clone(),
            workspace_id.clone(),
            self.root_cancel.clone(),
        );
    }

    pub(crate) fn resolve_agent_config_with_profile(
        &self,
        workspace_id: &lody_ports::WorkspaceId,
        config_id: &str,
        allow_pending: bool,
    ) -> PortResult<(AgentConfigRecord, Option<ResolvedManagedProfile>)> {
        let dp = self.data_plane.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            )
        })?;
        let raw = match dp.read_agent_config(workspace_id, &self.deps.machine_id.0, config_id)? {
            Some(v) => v,
            None => dp
                .read_provider_config(workspace_id, &self.deps.machine_id.0, config_id)?
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::NotFound,
                        format!("agent config '{config_id}' not found on machine"),
                    )
                })?,
        };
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
        let Some(profile) = resolved else {
            return Ok((cfg, None));
        };
        if let ResolvedManagedProfile::AgentOauth(ref agent) = profile
            && agent.agent_type == "claude"
            && let Some(host_home) = lody_env::home_dir()
        {
            sync_claude_shared_assets(agent, &host_home);
        }
        profile.apply_config_env(&mut cfg.env, None, None);
        Ok((cfg, Some(profile)))
    }

    pub(crate) fn resolve_loro_profile_from_raw(
        data_dir: Option<&Path>,
        workspace_id: &str,
        machine_id: &str,
        cfg: &AgentConfigRecord,
        raw: Option<&Value>,
    ) -> PortResult<Option<ResolvedManagedProfile>> {
        let binding = match raw {
            Some(raw) => parse_provider_account_binding(raw)?,
            None => ProviderAccountBinding::default(),
        };
        if let Some(dir) = resolve_profile_data_dir(data_dir) {
            resolve_profile_for_provider(&dir, workspace_id, machine_id, cfg, &binding, false)
        } else if binding.account_profile.is_some() || binding.codex_auth.is_some() {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "Managed account profile data directory unavailable",
            ))
        } else {
            Ok(None)
        }
    }

    pub(crate) fn start_codex_broker_if_api_key(
        &self,
        profile: Option<&ResolvedManagedProfile>,
        cfg: &mut AgentConfigRecord,
    ) -> PortResult<Option<CodexCredentialBroker>> {
        let Some(ResolvedManagedProfile::Codex(codex)) = profile else {
            return Ok(None);
        };
        let CodexAuthProfileSpec::ApiKey { ref base_url, .. } = codex.profile else {
            return Ok(None);
        };
        let data_dir = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Managed Codex profile data directory unavailable",
                )
            })?;
        let api_key = CodexProfileStore::from_data_dir(&data_dir).api_key(codex)?;
        let broker = CodexCredentialBroker::start(base_url, &api_key)?;
        if let Some(p) = profile {
            p.apply_config_env(
                &mut cfg.env,
                Some(broker.base_url.as_str()),
                Some(broker.capability.as_str()),
            );
        }
        Ok(Some(broker))
    }

    pub(crate) fn authenticate_codex_api_key_interactive(
        &self,
        cfg: &AgentConfigRecord,
        codex: &ResolvedCodexProfile,
        request_id: &str,
        on_progress: &(dyn Fn(lody_ports::AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<lody_ports::AcpAuthenticateOutcome> {
        let CodexAuthProfileSpec::ApiKey { ref base_url, .. } = codex.profile else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "This profile does not use an API key",
            ));
        };
        let data_dir = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Managed Codex profile data directory unavailable",
                )
            })?;
        let interaction_id = Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel::<Option<String>>();
        pending_codex_auth_map()
            .lock()
            .insert(request_id.to_string(), tx);
        on_progress(lody_ports::AcpAuthenticationProgress {
            request_id: request_id.to_string(),
            agent_type: "codex".to_string(),
            status: "input-required".to_string(),
            stream: None,
            authorization_url: None,
            user_code: None,
            accepts_authorization_code: None,
            auth_methods: None,
            interaction_id: Some(interaction_id),
            message: Some(format!("Enter an API Key for {base_url}")),
            form: Some(serde_json::json!({
                "title": "Codex API Key",
                "description": format!("Confirm the destination: {base_url}. The key is stored only on this machine."),
                "fields": [{ "id": "apiKey", "type": "secret", "label": "API Key", "required": true }],
            })),
            expires_in_seconds: Some(300),
            runtime_name: None,
            runtime_phase: None,
            runtime_percent: None,
            output: None,
            error: None,
        });

        let submitted = rx.recv_timeout(std::time::Duration::from_secs(300));
        pending_codex_auth_map().lock().remove(request_id);
        let raw_input = match submitted {
            Ok(Some(input)) => input,
            Ok(None) => {
                return Ok(lody_ports::AcpAuthenticateOutcome {
                    request_id: request_id.to_string(),
                    agent_type: "codex".to_string(),
                    success: false,
                    disposition: "cancelled".to_string(),
                    capabilities_refreshed: None,
                    auth_required: None,
                    auth_methods: None,
                    error: Some("Authentication cancelled".to_string()),
                });
            }
            Err(_) => {
                return Ok(lody_ports::AcpAuthenticateOutcome {
                    request_id: request_id.to_string(),
                    agent_type: "codex".to_string(),
                    success: false,
                    disposition: "failed".to_string(),
                    capabilities_refreshed: None,
                    auth_required: None,
                    auth_methods: None,
                    error: Some("Timed out waiting for API key input".to_string()),
                });
            }
        };

        let key = extract_submitted_api_key(&raw_input);
        let store = CodexProfileStore::from_data_dir(&data_dir);
        let probe_res = store.with_api_key_candidate(codex, &key, |candidate| {
            codex_broker::verify_codex_api_key_endpoint(base_url, candidate, &[])?;
            let broker = CodexCredentialBroker::start(base_url, candidate)?;
            let mut probe_cfg = cfg.clone();
            ResolvedManagedProfile::Codex(codex.clone()).apply_config_env(
                &mut probe_cfg.env,
                Some(broker.base_url.as_str()),
                Some(broker.capability.as_str()),
            );
            let out = self
                .deps
                .artifacts
                .probe_acp_capabilities(&probe_cfg, false, &|_| {})?;
            drop(broker);
            if !out.success || out.auth_required {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    out.error
                        .unwrap_or_else(|| "Codex API key verification failed".to_string()),
                ));
            }
            Ok(())
        });

        match probe_res {
            Ok(()) => Ok(lody_ports::AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: "codex".to_string(),
                success: true,
                disposition: "authenticated".to_string(),
                capabilities_refreshed: None,
                auth_required: Some(false),
                auth_methods: None,
                error: None,
            }),
            Err(err) => Ok(lody_ports::AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: "codex".to_string(),
                success: false,
                disposition: "failed".to_string(),
                capabilities_refreshed: None,
                auth_required: Some(true),
                auth_methods: None,
                error: Some(err.message),
            }),
        }
    }
    pub(crate) fn is_agent_profile_ready(
        &self,
        profile: &ResolvedManagedProfile,
    ) -> PortResult<bool> {
        let data_dir = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Managed account profile data directory unavailable",
                )
            })?;
        match profile {
            ResolvedManagedProfile::AgentOauth(p) => {
                AgentProfileStore::from_data_dir(&data_dir).is_ready(p)
            }
            // An API-key profile has no sign-in step.
            ResolvedManagedProfile::Codex(p) if !p.profile.is_chatgpt() => Ok(true),
            ResolvedManagedProfile::Codex(p) => {
                CodexProfileStore::from_data_dir(&data_dir).is_ready(p)
            }
        }
    }

    pub(crate) fn mark_agent_profile_ready(
        &self,
        profile: &ResolvedManagedProfile,
    ) -> PortResult<()> {
        let data_dir = resolve_profile_data_dir(self.project_catalog_data_dir.as_deref())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Managed account profile data directory unavailable",
                )
            })?;
        match profile {
            ResolvedManagedProfile::AgentOauth(p) => {
                AgentProfileStore::from_data_dir(&data_dir).mark_ready(p)
            }
            ResolvedManagedProfile::Codex(p) => {
                if p.profile.is_chatgpt() {
                    CodexProfileStore::from_data_dir(&data_dir).mark_chatgpt_ready(p)
                } else {
                    Ok(())
                }
            }
        }
    }
}
