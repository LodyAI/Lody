//! Isolated Codex account profile storage (`chatgpt` and `api-key` + custom `baseUrl`)
//! matching `apps/cli/src/agent/codex-profile-store.ts` and `codex-credential-vault.ts`
//! + `private-secret-store.ts` on disk.

use super::process_lease::{
    ProfileProcessLease, reconcile_profile_processes, register_profile_process,
};
use super::storage::{
    ProfileOwner, canonical_home_string, claim_or_verify_binding, ensure_private_child_dir,
    ensure_private_home, ensure_private_root, has_binding_marker, owner_identity,
    path_exists_no_follow, read_json_record, scan_uuid_directories, write_json_atomic,
};
use lody_ports::{AgentConfigRecord, PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case", deny_unknown_fields)]
pub enum CodexAuthProfileSpec {
    #[serde(rename_all = "camelCase")]
    Chatgpt { profile_id: String },
    #[serde(rename_all = "camelCase")]
    ApiKey {
        profile_id: String,
        base_url: String,
    },
}

impl CodexAuthProfileSpec {
    pub fn profile_id(&self) -> &str {
        match self {
            Self::Chatgpt { profile_id } | Self::ApiKey { profile_id, .. } => profile_id,
        }
    }

    pub fn is_chatgpt(&self) -> bool {
        matches!(self, Self::Chatgpt { .. })
    }

    pub fn base_url(&self) -> Option<&str> {
        match self {
            Self::ApiKey { base_url, .. } => Some(base_url.as_str()),
            Self::Chatgpt { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodexProfileRecord {
    version: u8,
    workspace_id: String,
    machine_id: String,
    config_id: String,
    profile: CodexAuthProfileSpec,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    auth_store: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_generation: Option<String>,
    generations: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credentials_removed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodexBindingMarker {
    profile_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCodexProfile {
    pub workspace_id: String,
    pub machine_id: String,
    pub config_id: String,
    pub profile: CodexAuthProfileSpec,
    pub profile_dir: PathBuf,
    pub home: PathBuf,
    pub auth_store: String,
    pub share_host_assets: bool,
    pub credentials_removed: bool,
}

impl ResolvedCodexProfile {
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

fn resolve_auth_store(record: &CodexProfileRecord) -> String {
    if let Some(ref s) = record.auth_store {
        return s.clone();
    }
    if record.profile.is_chatgpt() && record.state != "pending" {
        "keyring".to_string()
    } else {
        "codex-default".to_string()
    }
}

/// Deterministic filename matching TS `privateSecretFileName` (`sha256(key).secret`).
pub fn private_secret_file_name(key: &str) -> String {
    format!("{}.secret", hex::encode(Sha256::digest(key.as_bytes())))
}

/// Owner-only file-backed credential vault matching TS `FileCodexCredentialVault`.
#[derive(Debug, Clone)]
pub struct FileCodexCredentialVault {
    dir: PathBuf,
}

impl FileCodexCredentialVault {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn ensure_dir(&self) -> PortResult<PathBuf> {
        ensure_private_root(&self.dir, "Secret storage directory cannot be a symlink")
    }

    pub fn get(&self, id: &str) -> PortResult<Option<String>> {
        if !path_exists_no_follow(&self.dir)? {
            return Ok(None);
        }
        let dir = self.ensure_dir()?;
        let path = dir.join(private_secret_file_name(id));
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "The local credential store is unavailable",
                ));
            }
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "The local credential store is unavailable",
            ));
        }
        #[cfg(unix)]
        if (meta.permissions().mode() & 0o077) != 0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "The local credential store is unavailable",
            ));
        }
        let raw = fs::read_to_string(&path).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "The local credential store is unavailable",
            )
        })?;
        Ok(Some(raw))
    }

    pub fn set(&self, id: &str, value: &str) -> PortResult<()> {
        let dir = self.ensure_dir()?;
        let name = private_secret_file_name(id);
        let target = dir.join(&name);
        let temp = dir.join(format!(".{name}.{}.tmp", Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut file = opts.open(&temp).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Could not save the credential in the local credential store",
            )
        })?;
        if file.write_all(value.as_bytes()).is_err() || file.sync_all().is_err() {
            drop(fs::remove_file(&temp));
            return Err(PortError::new(
                PortErrorKind::Internal,
                "Could not save the credential in the local credential store",
            ));
        }
        drop(file);
        if fs::rename(&temp, &target).is_err() {
            drop(fs::remove_file(&temp));
            return Err(PortError::new(
                PortErrorKind::Internal,
                "Could not save the credential in the local credential store",
            ));
        }
        Ok(())
    }

    pub fn delete(&self, id: &str) -> PortResult<()> {
        if !path_exists_no_follow(&self.dir)? {
            return Ok(());
        }
        let dir = self.ensure_dir()?;
        let path = dir.join(private_secret_file_name(id));
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "Could not remove the credential from the local credential store",
            )),
        }
    }
}

pub fn normalize_codex_endpoint(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.contains('\0') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid Codex baseUrl",
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "Invalid Codex baseUrl"))?;
    let scheme = parsed.scheme();
    let is_loopback = matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    );
    if scheme != "https" && !(scheme == "http" && is_loopback) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Codex baseUrl must use https (or http for loopback)",
        ));
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Codex baseUrl cannot contain credentials, query, or fragment",
        ));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

pub fn parse_codex_auth_spec(raw: &Value) -> PortResult<CodexAuthProfileSpec> {
    let parsed: CodexAuthProfileSpec = serde_json::from_value(raw.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid codexAuth: {err}"),
        )
    })?;
    if Uuid::parse_str(parsed.profile_id()).is_err() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid codexAuth profileId",
        ));
    }
    if let CodexAuthProfileSpec::ApiKey { ref base_url, .. } = parsed {
        normalize_codex_endpoint(base_url)?;
    }
    Ok(parsed)
}

/// Generates the `CODEX_CONFIG` JSON matching TS `codexProfileConfig`.
pub fn codex_profile_config(
    profile: &ResolvedCodexProfile,
    broker_base_url: Option<&str>,
) -> Value {
    let mut obj = serde_json::Map::new();
    if profile.auth_store == "keyring" {
        obj.insert("cli_auth_credentials_store".to_string(), json!("keyring"));
    }
    obj.insert("check_for_update_on_startup".to_string(), json!(false));
    obj.insert(
        "shell_environment_policy".to_string(),
        json!({
            "inherit": "all",
            "exclude": ["LODY_CODEX_API_KEY"]
        }),
    );
    match profile.profile {
        CodexAuthProfileSpec::Chatgpt { .. } => {
            obj.insert("forced_login_method".to_string(), json!("chatgpt"));
            obj.insert("model_provider".to_string(), json!("openai"));
            obj.insert("model_providers".to_string(), json!({}));
        }
        CodexAuthProfileSpec::ApiKey { .. } => {
            obj.insert("model_provider".to_string(), json!("lody"));
            obj.insert(
                "model_providers".to_string(),
                json!({
                    "lody": {
                        "name": "Lody custom endpoint",
                        "base_url": broker_base_url.unwrap_or("http://127.0.0.1:1"),
                        "env_key": "LODY_CODEX_API_KEY",
                        "wire_api": "responses",
                        "requires_openai_auth": false
                    }
                }),
            );
        }
    }
    Value::Object(obj)
}

#[derive(Debug, Clone)]
pub struct CodexProfileStore {
    root: PathBuf,
    vault: FileCodexCredentialVault,
}

impl CodexProfileStore {
    pub fn from_data_dir(data_dir: &Path) -> Self {
        let root = data_dir.join("codex-profiles");
        let vault = FileCodexCredentialVault::new(root.join("credentials"));
        Self { root, vault }
    }

    fn directory(&self, profile_id: &str) -> PortResult<PathBuf> {
        if Uuid::parse_str(profile_id).is_err() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid Codex profileId",
            ));
        }
        let root = ensure_private_root(
            &self.root,
            "Codex profile storage cannot be a symbolic link",
        )?;
        ensure_private_child_dir(
            &root,
            profile_id,
            "Codex profile directory is not a private directory",
        )
    }

    fn read_record(&self, directory: &Path) -> PortResult<Option<CodexProfileRecord>> {
        read_json_record(
            &directory.join("profile.json"),
            "Codex profile metadata could not be read",
        )
    }

    fn write_record(&self, directory: &Path, record: &CodexProfileRecord) -> PortResult<()> {
        write_json_atomic(directory, "profile.json", record)
    }

    fn credential_id(owner: &ProfileOwner, profile_id: &str, generation: &str) -> String {
        format!("{}:{profile_id}:{generation}", owner_identity(owner))
    }

    fn assert_binding(
        record: &CodexProfileRecord,
        owner: &ProfileOwner,
        profile: &CodexAuthProfileSpec,
    ) -> PortResult<()> {
        let rec_owner = ProfileOwner {
            workspace_id: record.workspace_id.clone(),
            machine_id: record.machine_id.clone(),
            config_id: record.config_id.clone(),
        };
        if owner_identity(&rec_owner) != owner_identity(owner) || record.profile != *profile {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "This Codex account belongs to a different provider connection; add a new provider",
            ));
        }
        if record.state == "removed" {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "This Codex account was removed; add a new provider",
            ));
        }
        Ok(())
    }

    pub fn resolve(
        &self,
        workspace_id: &str,
        machine_id: &str,
        cfg: &AgentConfigRecord,
        profile: &CodexAuthProfileSpec,
        share_host_assets: bool,
        allow_pending: bool,
    ) -> PortResult<ResolvedCodexProfile> {
        if cfg.cli_type != "builtin" || cfg.agent_type != "codex" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Managed Codex account profiles are only supported for builtin codex providers",
            ));
        }
        if !cfg.env.is_empty() || cfg.custom_acp.is_some() || cfg.runtime_overrides.is_some() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Managed Codex account profiles cannot combine custom env or runtime overrides",
            ));
        }
        let owner = ProfileOwner {
            workspace_id: workspace_id.to_string(),
            machine_id: machine_id.to_string(),
            config_id: cfg.id.clone(),
        };
        let directory = self.directory(profile.profile_id())?;
        claim_or_verify_binding(
            directory.parent().unwrap_or(&self.root),
            &owner,
            &CodexBindingMarker {
                profile_id: profile.profile_id().to_string(),
            },
            |stored: &CodexBindingMarker, expected| stored.profile_id == expected.profile_id,
            "Invalid Codex provider binding",
            "This provider is bound to another Codex account; add a new provider",
        )?;

        let mut record = match self.read_record(&directory)? {
            Some(rec) => rec,
            None => {
                if !allow_pending {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "This Codex account has not been authenticated on this machine",
                    ));
                }
                let created = CodexProfileRecord {
                    version: 1,
                    workspace_id: owner.workspace_id.clone(),
                    machine_id: owner.machine_id.clone(),
                    config_id: owner.config_id.clone(),
                    profile: profile.clone(),
                    state: "pending".to_string(),
                    auth_store: Some("codex-default".to_string()),
                    active_generation: None,
                    generations: Vec::new(),
                    credentials_removed: None,
                };
                self.write_record(&directory, &created)?;
                created
            }
        };
        Self::assert_binding(&record, &owner, profile)?;
        if !allow_pending && record.state != "ready" {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Authenticate this Codex account before starting a session",
            ));
        }
        let home = ensure_private_home(&directory, "Invalid Codex account home")?;
        let auth_store = resolve_auth_store(&record);
        record.auth_store = Some(auth_store.clone());
        Ok(ResolvedCodexProfile {
            workspace_id: owner.workspace_id,
            machine_id: owner.machine_id,
            config_id: owner.config_id,
            profile: profile.clone(),
            profile_dir: directory,
            home,
            auth_store,
            share_host_assets,
            credentials_removed: record.credentials_removed.unwrap_or(false),
        })
    }

    pub fn is_ready(&self, resolved: &ResolvedCodexProfile) -> PortResult<bool> {
        let directory = self.directory(resolved.profile.profile_id())?;
        let Some(record) = self.read_record(&directory)? else {
            return Ok(false);
        };
        Self::assert_binding(&record, &resolved.owner(), &resolved.profile)?;
        Ok(record.state == "ready")
    }

    pub fn mark_chatgpt_ready(&self, resolved: &ResolvedCodexProfile) -> PortResult<()> {
        if !resolved.profile.is_chatgpt() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "This profile does not use ChatGPT",
            ));
        }
        let directory = self.directory(resolved.profile.profile_id())?;
        let mut record = self.read_record(&directory)?.ok_or_else(|| {
            PortError::new(PortErrorKind::NotFound, "Codex account is unavailable")
        })?;
        Self::assert_binding(&record, &resolved.owner(), &resolved.profile)?;
        record.state = "ready".to_string();
        record.auth_store = Some(resolved.auth_store.clone());
        self.write_record(&directory, &record)
    }

    pub fn with_api_key_candidate<T, F>(
        &self,
        resolved: &ResolvedCodexProfile,
        key: &str,
        probe: F,
    ) -> PortResult<T>
    where
        F: FnOnce(&str) -> PortResult<T>,
    {
        if resolved.profile.is_chatgpt() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "This profile does not use an API key",
            ));
        }
        let trimmed = key.trim();
        if trimmed.is_empty() || key.len() > 8192 || key.contains(['\r', '\n', '\0']) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Enter a valid API key",
            ));
        }
        let directory = self.directory(resolved.profile.profile_id())?;
        let record = self.read_record(&directory)?.ok_or_else(|| {
            PortError::new(PortErrorKind::NotFound, "Codex account is unavailable")
        })?;
        Self::assert_binding(&record, &resolved.owner(), &resolved.profile)?;

        let generation = Uuid::new_v4().to_string();
        let cred_id = Self::credential_id(
            &resolved.owner(),
            resolved.profile.profile_id(),
            &generation,
        );
        let mut candidate = record.clone();
        candidate.generations.push(generation.clone());
        self.write_record(&directory, &candidate)?;

        let attempt = (|| -> PortResult<T> {
            self.vault.set(&cred_id, trimmed)?;
            let out = probe(trimmed)?;
            candidate.active_generation = Some(generation.clone());
            candidate.state = "ready".to_string();
            self.write_record(&directory, &candidate)?;
            Ok(out)
        })();
        if attempt.is_err() {
            drop(self.vault.delete(&cred_id));
        }
        attempt
    }

    pub fn api_key(&self, resolved: &ResolvedCodexProfile) -> PortResult<String> {
        let directory = self.directory(resolved.profile.profile_id())?;
        let record = self.read_record(&directory)?.ok_or_else(|| {
            PortError::new(PortErrorKind::NotFound, "Codex account is unavailable")
        })?;
        Self::assert_binding(&record, &resolved.owner(), &resolved.profile)?;
        let Some(active_gen) = record.active_generation.as_deref() else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Authenticate this Codex account before starting a session",
            ));
        };
        if record.state != "ready" {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Authenticate this Codex account before starting a session",
            ));
        }
        let cred_id =
            Self::credential_id(&resolved.owner(), resolved.profile.profile_id(), active_gen);
        self.vault.get(&cred_id)?.ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                "The saved API key is unavailable; authenticate this provider again",
            )
        })
    }

    pub fn reconcile_generations(&self, resolved: &ResolvedCodexProfile) -> PortResult<()> {
        let directory = self.directory(resolved.profile.profile_id())?;
        let Some(mut record) = self.read_record(&directory)? else {
            return Ok(());
        };
        if record.profile.is_chatgpt() {
            return Ok(());
        }
        Self::assert_binding(&record, &resolved.owner(), &resolved.profile)?;
        let active = record.active_generation.clone();
        let unused: Vec<String> = record
            .generations
            .iter()
            .filter(|g| active.as_deref() != Some(g.as_str()))
            .cloned()
            .collect();
        if unused.is_empty() {
            return Ok(());
        }
        for generation in &unused {
            let cred_id =
                Self::credential_id(&resolved.owner(), resolved.profile.profile_id(), generation);
            self.vault.delete(&cred_id)?;
        }
        record.generations = active.into_iter().collect();
        self.write_record(&directory, &record)
    }

    pub fn remove_with_logout<F>(
        &self,
        resolved: &ResolvedCodexProfile,
        logout_codex: F,
    ) -> PortResult<bool>
    where
        F: FnOnce(&ResolvedCodexProfile, &mut ProfileProcessLease) -> PortResult<()>,
    {
        let directory = self.directory(resolved.profile.profile_id())?;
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
                "Codex account owner mismatch",
            ));
        }
        if record.credentials_removed == Some(true) {
            return Ok(true);
        }
        record.state = "removed".to_string();
        record.auth_store = Some(resolved.auth_store.clone());
        self.write_record(&directory, &record)?;

        if record.profile.is_chatgpt() {
            if !reconcile_profile_processes(&directory)? {
                return Ok(false);
            }
            let mut lease = register_profile_process(&directory, true, true, "Codex account")?;
            let res = logout_codex(resolved, &mut lease);
            lease.release();
            res?;
        }
        for generation in &record.generations {
            let cred_id = Self::credential_id(&rec_owner, record.profile.profile_id(), generation);
            self.vault.delete(&cred_id)?;
        }
        drop(fs::remove_dir_all(directory.join("shared-asset-markers")));
        record.generations.clear();
        record.active_generation = None;
        record.credentials_removed = Some(true);
        self.write_record(&directory, &record)?;
        Ok(true)
    }

    pub fn is_account_bound(&self, owner: &ProfileOwner) -> PortResult<bool> {
        if has_binding_marker(&self.root, owner)? {
            return Ok(true);
        }
        Ok(self
            .list(&owner.workspace_id)?
            .iter()
            .any(|p| p.config_id == owner.config_id && p.machine_id == owner.machine_id))
    }

    pub fn list(&self, workspace_id: &str) -> PortResult<Vec<ResolvedCodexProfile>> {
        let mut out = Vec::new();
        for profile_id in scan_uuid_directories(&self.root)? {
            let Ok(directory) = self.directory(&profile_id) else {
                continue;
            };
            let Ok(Some(record)) = self.read_record(&directory) else {
                continue;
            };
            if record.workspace_id == workspace_id {
                let auth_store = resolve_auth_store(&record);
                out.push(ResolvedCodexProfile {
                    workspace_id: record.workspace_id,
                    machine_id: record.machine_id,
                    config_id: record.config_id,
                    profile: record.profile,
                    home: directory.join("home"),
                    profile_dir: directory,
                    auth_store,
                    share_host_assets: false,
                    credentials_removed: record.credentials_removed.unwrap_or(false),
                });
            }
        }
        Ok(out)
    }
}

/// Runs `codex logout` under isolated `CODEX_HOME`, failing closed on error.
pub fn run_codex_profile_logout(
    codex_binary: Option<&Path>,
    inherited_env: &BTreeMap<String, String>,
    profile: &ResolvedCodexProfile,
    lease: &mut ProfileProcessLease,
) -> PortResult<()> {
    let binary = codex_binary.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Codex account cleanup is unavailable",
        )
    })?;
    let mut env = BTreeMap::new();
    for (k, v) in inherited_env {
        let upper = k.to_ascii_uppercase();
        if upper.starts_with("CODEX_")
            || upper.starts_with("OPENAI_")
            || upper.starts_with("LODY_CODEX_")
            || upper.starts_with("DYLD_")
            || upper == "NODE_OPTIONS"
            || upper == "LD_PRELOAD"
            || upper == "LD_LIBRARY_PATH"
        {
            continue;
        }
        env.insert(k.clone(), v.clone());
    }
    env.insert("CODEX_HOME".to_string(), profile.home_string());
    let mut args = Vec::new();
    if profile.auth_store == "keyring" {
        args.push("-c");
        args.push("cli_auth_credentials_store=\"keyring\"");
    }
    args.push("logout");
    let mut child = Command::new(binary)
        .args(&args)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Codex account cleanup is unavailable",
            )
        })?;
    lease.record_native_pid(child.id());
    const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(25);
    const MAX_POLLS: u32 = 800; // 20 s timeout matching TS codex-profile-store.ts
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
                    "Codex account cleanup could not complete",
                ));
            }
        }
    }
    let Some(status) = final_status else {
        drop(child.kill());
        drop(child.wait());
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Codex account cleanup timed out",
        ));
    };
    if !status.success() {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Codex account cleanup could not complete",
        ));
    }
    Ok(())
}
