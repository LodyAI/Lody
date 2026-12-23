use super::types::{
    DEFAULT_GITLAB_BASE_URL, GitHostAuthMode, GitHostInstanceSource, GitHostKind, GitHostTlsConfig,
    GitHostUpsertInput, GitLabInstanceConfig, derive_git_host_instance_id, is_valid_env_var_name,
    normalize_git_host_base_url, normalize_user_git_host_url,
};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use url::Url;

const CONFIG_FILE_NAME: &str = "git-hosts.json";
const CREDENTIALS_FILE_NAME: &str = "git-host-credentials.json";
const STORE_VERSION: u32 = 1;
const GLAB_REFRESH_MS: u64 = 60_000;
const GLAB_CLI_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedGitHostsFile {
    version: u32,
    instances: Vec<GitLabInstanceConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedGitHostCredentialsFile {
    version: u32,
    tokens: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct StoredGitHostEntry {
    pub config: GitLabInstanceConfig,
    pub source: GitHostInstanceSource,
    pub has_token: bool,
}

#[derive(Debug, Clone)]
pub struct DiscoveredGlabHost {
    pub raw_host: String,
    pub config: GitLabInstanceConfig,
    pub inline_token: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedFile<T> {
    mtime: Option<SystemTime>,
    data: T,
}

#[derive(Debug, Clone)]
struct CachedGlabToken {
    token: Option<String>,
    at_ms: u64,
}

pub struct GitHostStore {
    config_path: PathBuf,
    credentials_path: PathBuf,
    clock: Arc<dyn ClockPort>,
    env_override: Option<BTreeMap<String, String>>,
    home_override: Option<PathBuf>,
    config_cache: Mutex<Option<CachedFile<Vec<GitLabInstanceConfig>>>>,
    tokens_cache: Mutex<Option<CachedFile<BTreeMap<String, String>>>>,
    glab_hosts_cache: Mutex<(u64, Vec<DiscoveredGlabHost>)>,
    glab_token_cache: Mutex<HashMap<String, CachedGlabToken>>,
    disable_glab_cli: bool,
}

impl GitHostStore {
    pub fn new(data_dir: PathBuf, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            config_path: data_dir.join(CONFIG_FILE_NAME),
            credentials_path: data_dir.join(CREDENTIALS_FILE_NAME),
            clock,
            env_override: None,
            home_override: None,
            config_cache: Mutex::new(None),
            tokens_cache: Mutex::new(None),
            glab_hosts_cache: Mutex::new((0, Vec::new())),
            glab_token_cache: Mutex::new(HashMap::new()),
            disable_glab_cli: false,
        }
    }

    #[cfg(test)]
    pub fn with_overrides(
        mut self,
        env: BTreeMap<String, String>,
        home: PathBuf,
        disable_glab_cli: bool,
    ) -> Self {
        self.env_override = Some(env);
        self.home_override = Some(home);
        self.disable_glab_cli = disable_glab_cli;
        self
    }

    pub fn env_var(&self, name: &str) -> Option<String> {
        if let Some(ref map) = self.env_override {
            return map
                .get(name)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }
        lody_env::env_var_trimmed(name)
    }

    pub fn home_dir(&self) -> Option<PathBuf> {
        if let Some(ref home) = self.home_override {
            return Some(home.clone());
        }
        self.env_var(lody_env::keys::HOME)
            .or_else(|| self.env_var(lody_env::keys::USERPROFILE))
            .map(PathBuf::from)
    }

    fn read_manual_configs(&self) -> Vec<GitLabInstanceConfig> {
        let mtime = read_mtime(&self.config_path);
        {
            let guard = self.config_cache.lock();
            if let Some(cached) = guard.as_ref()
                && cached.mtime == mtime
            {
                return cached.data.clone();
            }
        }
        let data = match mtime {
            None => Vec::new(),
            Some(_) => match fs::read_to_string(&self.config_path) {
                Ok(text) => parse_persisted_configs(&text),
                Err(_) => Vec::new(),
            },
        };
        *self.config_cache.lock() = Some(CachedFile {
            mtime,
            data: data.clone(),
        });
        data
    }

    fn write_manual_configs(&self, instances: &[GitLabInstanceConfig]) -> PortResult<()> {
        let file = PersistedGitHostsFile {
            version: STORE_VERSION,
            instances: instances.to_vec(),
        };
        let mut payload = serde_json::to_string_pretty(&file).map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "serialize git-hosts.json", err)
        })?;
        payload.push('\n');
        write_file_atomic(&self.config_path, payload.as_bytes(), false)?;
        *self.config_cache.lock() = Some(CachedFile {
            mtime: read_mtime(&self.config_path),
            data: instances.to_vec(),
        });
        Ok(())
    }

    fn read_stored_tokens(&self) -> BTreeMap<String, String> {
        let mtime = read_mtime(&self.credentials_path);
        {
            let guard = self.tokens_cache.lock();
            if let Some(cached) = guard.as_ref()
                && cached.mtime == mtime
            {
                return cached.data.clone();
            }
        }
        let data = match mtime {
            None => BTreeMap::new(),
            Some(_) => match fs::read_to_string(&self.credentials_path) {
                Ok(text) => parse_persisted_tokens(&text),
                Err(_) => BTreeMap::new(),
            },
        };
        *self.tokens_cache.lock() = Some(CachedFile {
            mtime,
            data: data.clone(),
        });
        data
    }

    fn write_stored_tokens(&self, tokens: &BTreeMap<String, String>) -> PortResult<()> {
        let file = PersistedGitHostCredentialsFile {
            version: STORE_VERSION,
            tokens: tokens.clone(),
        };
        let mut payload = serde_json::to_string_pretty(&file).map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                "serialize git-host-credentials.json",
                err,
            )
        })?;
        payload.push('\n');
        write_file_atomic(&self.credentials_path, payload.as_bytes(), true)?;
        *self.tokens_cache.lock() = Some(CachedFile {
            mtime: read_mtime(&self.credentials_path),
            data: tokens.clone(),
        });
        Ok(())
    }

    pub fn get_stored_token(&self, instance_id: &str) -> Option<String> {
        self.read_stored_tokens().get(instance_id).cloned()
    }

    pub fn list_glab_hosts(&self, force_refresh: bool) -> Vec<DiscoveredGlabHost> {
        let now = self.clock.now_epoch_ms().as_u64();
        {
            let guard = self.glab_hosts_cache.lock();
            if !force_refresh && guard.0 > 0 && now.saturating_sub(guard.0) < GLAB_REFRESH_MS {
                return guard.1.clone();
            }
        }
        let paths = self.default_glab_config_paths();
        let mut merged: BTreeMap<String, DiscoveredGlabHost> = BTreeMap::new();
        for file_path in paths {
            let Ok(text) = fs::read_to_string(&file_path) else {
                continue;
            };
            for entry in parse_glab_config_yaml(&text) {
                merged.entry(entry.config.id.clone()).or_insert(entry);
            }
        }
        let result: Vec<DiscoveredGlabHost> = merged.into_values().collect();
        *self.glab_hosts_cache.lock() = (now, result.clone());
        result
    }

    fn default_glab_config_paths(&self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        if let Some(dir) = self.env_var(lody_env::keys::GLAB_CONFIG_DIR) {
            paths.push(PathBuf::from(dir).join("config.yml"));
        }
        if let Some(xdg) = self.env_var(lody_env::keys::XDG_CONFIG_HOME) {
            paths.push(PathBuf::from(xdg).join("glab-cli").join("config.yml"));
        }
        if let Some(home) = self.home_dir() {
            if cfg!(target_os = "macos") {
                paths.push(
                    home.join("Library")
                        .join("Application Support")
                        .join("glab-cli")
                        .join("config.yml"),
                );
            }
            if cfg!(target_os = "windows") {
                if let Some(appdata) = self.env_var(lody_env::keys::APPDATA) {
                    paths.push(PathBuf::from(appdata).join("glab-cli").join("config.yml"));
                }
                if let Some(local) = self.env_var(lody_env::keys::LOCALAPPDATA) {
                    paths.push(PathBuf::from(local).join("glab-cli").join("config.yml"));
                }
            }
            paths.push(home.join(".config").join("glab-cli").join("config.yml"));
        }
        let mut seen = HashSet::new();
        paths.retain(|p| seen.insert(p.clone()));
        paths
    }

    fn merge_configured_instances(
        &self,
        force_refresh_discovery: bool,
    ) -> Vec<(GitLabInstanceConfig, GitHostInstanceSource)> {
        let mut by_id: Vec<(String, GitLabInstanceConfig, GitHostInstanceSource)> = Vec::new();
        let mut index_by_id: HashMap<String, usize> = HashMap::new();

        let builtin = builtin_gitlab_instance();
        index_by_id.insert(builtin.id.clone(), 0);
        by_id.push((builtin.id.clone(), builtin, GitHostInstanceSource::Builtin));

        for discovered in self.list_glab_hosts(force_refresh_discovery) {
            if !index_by_id.contains_key(&discovered.config.id) {
                let idx = by_id.len();
                index_by_id.insert(discovered.config.id.clone(), idx);
                by_id.push((
                    discovered.config.id.clone(),
                    discovered.config,
                    GitHostInstanceSource::Cli,
                ));
            }
        }
        for manual in self.read_manual_configs() {
            if let Some(&idx) = index_by_id.get(&manual.id) {
                by_id[idx] = (manual.id.clone(), manual, GitHostInstanceSource::Manual);
            } else {
                let idx = by_id.len();
                index_by_id.insert(manual.id.clone(), idx);
                by_id.push((manual.id.clone(), manual, GitHostInstanceSource::Manual));
            }
        }
        by_id
            .into_iter()
            .map(|(_, config, source)| (config, source))
            .collect()
    }

    /// Non-secret host list for remote URL recognition; never reads `git-host-credentials.json`.
    pub fn list_descriptors(
        &self,
        force_refresh_discovery: bool,
    ) -> Vec<lody_ports::GitHostInstanceDescriptor> {
        let mut descriptors: Vec<lody_ports::GitHostInstanceDescriptor> = self
            .merge_configured_instances(force_refresh_discovery)
            .into_iter()
            .map(|(config, _)| lody_ports::GitHostInstanceDescriptor {
                id: config.id,
                kind: config.kind.as_str().to_owned(),
                base_url: config.base_url,
                ssh_hosts: config.ssh_hosts.unwrap_or_default(),
            })
            .collect();
        if !descriptors.iter().any(|item| item.id == "github.com") {
            descriptors.push(lody_ports::GitHostInstanceDescriptor {
                id: "github.com".to_owned(),
                kind: GitHostKind::Github.as_str().to_owned(),
                base_url: super::types::DEFAULT_GITHUB_BASE_URL.to_owned(),
                ssh_hosts: Vec::new(),
            });
        }
        descriptors
    }

    pub fn list_entries(&self, force_refresh_discovery: bool) -> Vec<StoredGitHostEntry> {
        let tokens = self.read_stored_tokens();
        self.merge_configured_instances(force_refresh_discovery)
            .into_iter()
            .map(|(config, source)| {
                let has_token = tokens.contains_key(&config.id);
                StoredGitHostEntry {
                    config,
                    source,
                    has_token,
                }
            })
            .collect()
    }

    pub fn find_by_id(&self, instance_id: &str) -> Option<StoredGitHostEntry> {
        self.list_entries(false)
            .into_iter()
            .find(|entry| entry.config.id == instance_id)
    }

    pub fn find_by_base_url(
        &self,
        kind: GitHostKind,
        base_url: &str,
    ) -> Option<StoredGitHostEntry> {
        let id = derive_git_host_instance_id(kind, base_url)?;
        self.find_by_id(&id)
    }

    pub fn build_candidate_config(
        &self,
        input: &GitHostUpsertInput,
        previous: Option<&GitLabInstanceConfig>,
    ) -> Result<GitLabInstanceConfig, String> {
        let kind = input.kind.unwrap_or(GitHostKind::Gitlab);
        if kind != GitHostKind::Gitlab {
            return Err(format!(
                "Unsupported locally stored Git host kind: {}",
                kind.as_str()
            ));
        }
        let base_url = normalize_git_host_base_url(&input.base_url)
            .ok_or_else(|| format!("Invalid Git host URL: {}", input.base_url))?;
        let id = derive_git_host_instance_id(GitHostKind::Gitlab, &base_url)
            .ok_or_else(|| format!("Invalid Git host URL: {}", input.base_url))?;
        let env_var = match input
            .env_var
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => {
                if !is_valid_env_var_name(raw) {
                    return Err(format!("Invalid environment variable name: {raw}"));
                }
                Some(raw.to_owned())
            }
            None => None,
        };
        let display_name = input
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let ssh_hosts = sanitize_ssh_hosts(input.ssh_hosts.as_deref());
        let tls = match &input.tls {
            None => previous.and_then(|p| p.tls.clone()),
            Some(None) => None,
            Some(Some(cfg)) => sanitize_tls(cfg),
        };
        let auth_mode = input
            .auth_mode
            .or_else(|| previous.map(|p| p.auth_mode))
            .unwrap_or(GitHostAuthMode::Auto);
        Ok(GitLabInstanceConfig {
            id,
            kind: GitHostKind::Gitlab,
            display_name,
            base_url,
            ssh_hosts,
            auth_mode,
            env_var,
            tls,
        })
    }

    pub fn upsert_instance(
        &self,
        input: &GitHostUpsertInput,
    ) -> Result<StoredGitHostEntry, String> {
        let mut manual = self.read_manual_configs();
        let base_url = normalize_git_host_base_url(&input.base_url)
            .ok_or_else(|| format!("Invalid Git host URL: {}", input.base_url))?;
        let kind = input.kind.unwrap_or(GitHostKind::Gitlab);
        let id = derive_git_host_instance_id(kind, &base_url)
            .ok_or_else(|| format!("Invalid Git host URL: {}", input.base_url))?;
        let previous = manual.iter().find(|item| item.id == id).cloned();
        let next_config = self.build_candidate_config(input, previous.as_ref())?;

        manual.retain(|item| item.id != id);
        manual.push(next_config);
        self.write_manual_configs(&manual)
            .map_err(|err| err.message)?;

        if let Some(token_action) = &input.token {
            let mut tokens = self.read_stored_tokens();
            match token_action
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                None => {
                    tokens.remove(&id);
                }
                Some(tok) => {
                    tokens.insert(id.clone(), tok.to_owned());
                }
            }
            self.write_stored_tokens(&tokens)
                .map_err(|err| err.message)?;
        }

        self.invalidate_credential(&id);
        self.find_by_id(&id)
            .ok_or_else(|| format!("Failed to reload saved Git host instance: {id}"))
    }

    pub fn remove_instance(&self, instance_id: &str) -> Result<bool, String> {
        let existing_manual = self.read_manual_configs();
        let next_manual: Vec<GitLabInstanceConfig> = existing_manual
            .iter()
            .filter(|item| item.id != instance_id)
            .cloned()
            .collect();
        let mut tokens = self.read_stored_tokens();
        let had_token = tokens.remove(instance_id).is_some();
        let had_manual = next_manual.len() != existing_manual.len();
        if !had_manual && !had_token {
            return Ok(false);
        }
        if had_manual {
            self.write_manual_configs(&next_manual)
                .map_err(|err| err.message)?;
        }
        if had_token {
            self.write_stored_tokens(&tokens)
                .map_err(|err| err.message)?;
        }
        self.invalidate_credential(instance_id);
        Ok(true)
    }

    pub fn resolve_env_token(&self, instance: &GitLabInstanceConfig) -> Option<String> {
        if let Some(ref env_var) = instance.env_var {
            return self.env_var(env_var);
        }
        let configured_host = self
            .env_var(lody_env::keys::GITLAB_HOST)
            .or_else(|| self.env_var(lody_env::keys::GITLAB_API_HOST));
        let host_matches = match configured_host {
            None => instance
                .base_url
                .eq_ignore_ascii_case(DEFAULT_GITLAB_BASE_URL),
            Some(ref host) => normalize_user_git_host_url(host)
                .is_some_and(|u| u.eq_ignore_ascii_case(&instance.base_url)),
        };
        if !host_matches {
            return None;
        }
        self.env_var(lody_env::keys::GITLAB_TOKEN)
            .or_else(|| self.env_var(lody_env::keys::GITLAB_ACCESS_TOKEN))
            .or_else(|| self.env_var(lody_env::keys::OAUTH_TOKEN))
            .or_else(|| self.env_var(lody_env::keys::GL_TOKEN))
    }

    async fn resolve_glab_token(&self, instance: &GitLabInstanceConfig) -> Option<String> {
        let now = self.clock.now_epoch_ms().as_u64();
        {
            let guard = self.glab_token_cache.lock();
            if let Some(cached) = guard.get(&instance.id)
                && now.saturating_sub(cached.at_ms) < GLAB_REFRESH_MS
            {
                return cached.token.clone();
            }
        }
        let matched = self
            .list_glab_hosts(false)
            .into_iter()
            .find(|entry| entry.config.id == instance.id);
        if let Some(inline) = matched.as_ref().and_then(|m| m.inline_token.clone()) {
            self.glab_token_cache.lock().insert(
                instance.id.clone(),
                CachedGlabToken {
                    token: Some(inline.clone()),
                    at_ms: now,
                },
            );
            return Some(inline);
        }
        if self.disable_glab_cli {
            self.glab_token_cache.lock().insert(
                instance.id.clone(),
                CachedGlabToken {
                    token: None,
                    at_ms: now,
                },
            );
            return None;
        }
        let cli_host = match matched {
            Some(m) => m.raw_host,
            None => match Url::parse(&instance.base_url) {
                Ok(parsed) => match (parsed.host_str(), parsed.port()) {
                    (Some(h), Some(p)) => format!("{h}:{p}"),
                    (Some(h), None) => h.to_owned(),
                    _ => return None,
                },
                Err(_) => return None,
            },
        };
        let token = fetch_glab_cli_token(&cli_host).await;
        self.glab_token_cache.lock().insert(
            instance.id.clone(),
            CachedGlabToken {
                token: token.clone(),
                at_ms: now,
            },
        );
        token
    }

    pub async fn resolve_raw_token(&self, instance: &GitLabInstanceConfig) -> Option<String> {
        if matches!(
            instance.auth_mode,
            GitHostAuthMode::Pat | GitHostAuthMode::Auto
        ) && let Some(stored) = self.get_stored_token(&instance.id)
        {
            return Some(stored);
        }
        if matches!(
            instance.auth_mode,
            GitHostAuthMode::Env | GitHostAuthMode::Auto
        ) && let Some(from_env) = self.resolve_env_token(instance)
        {
            return Some(from_env);
        }
        if matches!(
            instance.auth_mode,
            GitHostAuthMode::Cli | GitHostAuthMode::Auto
        ) && let Some(from_glab) = self.resolve_glab_token(instance).await
        {
            return Some(from_glab);
        }
        None
    }

    pub fn invalidate_credential(&self, instance_id: &str) {
        self.glab_hosts_cache.lock().0 = 0;
        self.glab_token_cache.lock().remove(instance_id);
    }
}

fn builtin_gitlab_instance() -> GitLabInstanceConfig {
    GitLabInstanceConfig {
        id: "gitlab.com".to_owned(),
        kind: GitHostKind::Gitlab,
        display_name: Some("GitLab".to_owned()),
        base_url: DEFAULT_GITLAB_BASE_URL.to_owned(),
        ssh_hosts: None,
        auth_mode: GitHostAuthMode::Auto,
        env_var: None,
        tls: None,
    }
}

fn sanitize_ssh_hosts(raw: Option<&[String]>) -> Option<Vec<String>> {
    let entries = raw?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        let trimmed = entry.trim().to_ascii_lowercase();
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            out.push(trimmed);
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

fn sanitize_tls(raw: &GitHostTlsConfig) -> Option<GitHostTlsConfig> {
    let ca_file = raw
        .ca_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let insecure_skip_verify = if raw.insecure_skip_verify == Some(true) {
        Some(true)
    } else {
        None
    };
    if ca_file.is_none() && insecure_skip_verify.is_none() {
        return None;
    }
    Some(GitHostTlsConfig {
        ca_file,
        insecure_skip_verify,
    })
}

fn parse_persisted_configs(text: &str) -> Vec<GitLabInstanceConfig> {
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(text) else {
        return Vec::new();
    };
    let Some(items) = raw.get("instances").and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut deduped: BTreeMap<String, GitLabInstanceConfig> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    for item in items {
        let Ok(cfg) = serde_json::from_value::<GitLabInstanceConfig>(item.clone()) else {
            continue;
        };
        if cfg.kind != GitHostKind::Gitlab {
            continue;
        }
        let Some(base_url) = normalize_git_host_base_url(&cfg.base_url) else {
            continue;
        };
        let Some(id) = derive_git_host_instance_id(GitHostKind::Gitlab, &base_url) else {
            continue;
        };
        let env_var = cfg
            .env_var
            .as_deref()
            .map(str::trim)
            .filter(|s| is_valid_env_var_name(s))
            .map(ToOwned::to_owned);
        let display_name = cfg
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let normalized = GitLabInstanceConfig {
            id: id.clone(),
            kind: GitHostKind::Gitlab,
            display_name,
            base_url,
            ssh_hosts: sanitize_ssh_hosts(cfg.ssh_hosts.as_deref()),
            auth_mode: cfg.auth_mode,
            env_var,
            tls: cfg.tls.as_ref().and_then(sanitize_tls),
        };
        if !deduped.contains_key(&id) {
            order.push(id.clone());
        }
        deduped.insert(id, normalized);
    }
    order
        .into_iter()
        .filter_map(|id| deduped.remove(&id))
        .collect()
}

fn parse_persisted_tokens(text: &str) -> BTreeMap<String, String> {
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(text) else {
        return BTreeMap::new();
    };
    let Some(map) = raw.get("tokens").and_then(serde_json::Value::as_object) else {
        return BTreeMap::new();
    };
    let mut clean = BTreeMap::new();
    for (k, v) in map {
        if let Some(tok) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            clean.insert(k.clone(), tok.to_owned());
        }
    }
    clean
}

fn read_mtime(path: &Path) -> Option<SystemTime> {
    match fs::metadata(path) {
        Ok(meta) => Result::ok(meta.modified()),
        Err(_) => None,
    }
}

fn write_file_atomic(path: &Path, payload: &[u8], private_0600: bool) -> PortResult<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "create git-hosts data dir", err)
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            drop(fs::set_permissions(dir, fs::Permissions::from_mode(0o700)));
        }
    }
    let tmp_name = format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("git-hosts"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = dir.join(tmp_name);
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(if private_0600 { 0o600 } else { 0o644 });
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(payload)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        drop(fs::remove_file(&tmp_path));
        return Err(PortError::from_source(
            PortErrorKind::Internal,
            "write git-hosts temp file",
            err,
        ));
    }
    #[cfg(unix)]
    if private_0600 {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            drop(fs::remove_file(&tmp_path));
            return Err(PortError::from_source(
                PortErrorKind::Internal,
                "chmod 0600 git-host-credentials",
                err,
            ));
        }
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        drop(fs::remove_file(&tmp_path));
        return Err(PortError::from_source(
            PortErrorKind::Internal,
            "rename git-hosts file",
            err,
        ));
    }
    Ok(())
}

async fn fetch_glab_cli_token(host: &str) -> Option<String> {
    let mut cmd = tokio::process::Command::new("glab");
    cmd.args(["config", "get", "token", "--host", host])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = match tokio::time::timeout(GLAB_CLI_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => out,
        _ => return None,
    };
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let mut trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("!!null")
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        trimmed = rest.trim();
        if trimmed.is_empty() {
            return String::new();
        }
    }
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        return trimmed[1..trimmed.len() - 1].trim().to_owned();
    }
    let without_comment = match trimmed.find(" #") {
        Some(idx) => &trimmed[..idx],
        None => trimmed,
    };
    without_comment.trim().to_owned()
}

/// Lightweight parser for the `hosts:` mapping in `glab-cli/config.yml`.
pub fn parse_glab_config_yaml(content: &str) -> Vec<DiscoveredGlabHost> {
    let mut in_hosts = false;
    let mut host_indent: Option<usize> = None;
    let mut current_host: Option<String> = None;
    let mut current_props: BTreeMap<String, String> = BTreeMap::new();
    let mut raw_entries: Vec<(String, BTreeMap<String, String>)> = Vec::new();

    let flush = |host: &mut Option<String>,
                 props: &mut BTreeMap<String, String>,
                 out: &mut Vec<(String, BTreeMap<String, String>)>| {
        if let Some(h) = host.take() {
            out.push((h, std::mem::take(props)));
        }
    };

    for raw_line in content.lines() {
        let trimmed_start = raw_line.trim_start();
        if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - trimmed_start.len();
        if indent == 0 {
            flush(&mut current_host, &mut current_props, &mut raw_entries);
            let key = trimmed_start.trim_end();
            in_hosts = key == "hosts:" || key.starts_with("hosts: ");
            host_indent = None;
            continue;
        }
        if !in_hosts {
            continue;
        }
        let expected_host_indent = match host_indent {
            Some(i) => i,
            None => {
                host_indent = Some(indent);
                indent
            }
        };
        if indent == expected_host_indent {
            flush(&mut current_host, &mut current_props, &mut raw_entries);
            if let Some(raw_key) = trimmed_start.trim_end().strip_suffix(':') {
                let host_key = unquote_yaml_scalar(raw_key);
                if !host_key.is_empty() {
                    current_host = Some(host_key);
                }
            }
        } else if indent > expected_host_indent
            && current_host.is_some()
            && let Some((raw_key, raw_val)) = trimmed_start.split_once(':')
        {
            let key = unquote_yaml_scalar(raw_key);
            let val = unquote_yaml_scalar(raw_val);
            if !key.is_empty() && !val.is_empty() {
                current_props.insert(key, val);
            }
        }
    }
    flush(&mut current_host, &mut current_props, &mut raw_entries);

    let mut results = Vec::new();
    for (raw_host, props) in raw_entries {
        let protocol = match props.get("api_protocol").map(|s| s.to_ascii_lowercase()) {
            Some(ref p) if p == "http" => "http",
            _ => "https",
        };
        let api_host_raw = props
            .get("api_host")
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&raw_host);
        let api_host = api_host_raw
            .strip_prefix("https://")
            .or_else(|| api_host_raw.strip_prefix("http://"))
            .or_else(|| api_host_raw.strip_prefix("HTTPS://"))
            .or_else(|| api_host_raw.strip_prefix("HTTP://"))
            .unwrap_or(api_host_raw)
            .trim_end_matches('/');
        let subfolder = props
            .get("subfolder")
            .map(|s| s.trim_matches('/'))
            .unwrap_or("");
        let candidate_url = if subfolder.is_empty() {
            format!("{protocol}://{api_host}")
        } else {
            format!("{protocol}://{api_host}/{subfolder}")
        };
        let Some(base_url) = normalize_git_host_base_url(&candidate_url) else {
            continue;
        };
        let Some(id) = derive_git_host_instance_id(GitHostKind::Gitlab, &base_url) else {
            continue;
        };
        let ssh_hosts = if !raw_host.eq_ignore_ascii_case(api_host) {
            Some(vec![raw_host.to_ascii_lowercase()])
        } else {
            None
        };
        let inline_token = props.get("token").filter(|s| !s.is_empty()).cloned();
        results.push(DiscoveredGlabHost {
            raw_host,
            config: GitLabInstanceConfig {
                id,
                kind: GitHostKind::Gitlab,
                display_name: if base_url == DEFAULT_GITLAB_BASE_URL {
                    Some("GitLab".to_owned())
                } else {
                    None
                },
                base_url,
                ssh_hosts,
                auth_mode: GitHostAuthMode::Cli,
                env_var: None,
                tls: None,
            },
            inline_token,
        });
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;

    #[test]
    fn list_descriptors_includes_configured_gitlab_and_builtin_github_without_reading_credentials()
    {
        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock).with_overrides(
            BTreeMap::new(),
            tmp.path().to_path_buf(),
            true,
        );
        let id = derive_git_host_instance_id(GitHostKind::Gitlab, "https://git.corp.internal/gl")
            .unwrap();
        let hosts = serde_json::json!({
            "version": 1,
            "instances": [{
                "id": id,
                "kind": "gitlab",
                "baseUrl": "https://git.corp.internal/gl",
                "sshHosts": ["ssh.git.corp.internal"],
                "authMode": "pat"
            }]
        });
        fs::write(
            tmp.path().join(CONFIG_FILE_NAME),
            serde_json::to_string_pretty(&hosts).unwrap(),
        )
        .unwrap();
        // Deliberately write corrupt credentials to prove list_descriptors never touches it.
        fs::write(tmp.path().join(CREDENTIALS_FILE_NAME), "{not-json").unwrap();
        let descriptors = store.list_descriptors(false);
        assert!(
            descriptors
                .iter()
                .any(|d| d.id == "github.com" && d.kind == "github")
        );
        assert!(descriptors.iter().any(|d| {
            d.kind == "gitlab"
                && d.base_url == "https://git.corp.internal/gl"
                && d.ssh_hosts == vec!["ssh.git.corp.internal"]
        }));
    }
}
