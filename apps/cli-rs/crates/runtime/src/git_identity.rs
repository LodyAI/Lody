//! Per-member Git commit identity resolution matching TS `packages/shared/src/git-commit-identity.ts`,
//! `apps/cli/src/session/git-identity.ts`, and `apps/cli/src/session/git-identity-policy.ts`.

use lody_env::GitIdentityEnv;
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort, UserId, WorkspaceId, WorkspaceUserProfile,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

pub const DEFAULT_AI_GIT_AUTHOR_NAME: &str = "LodyAI";
pub const DEFAULT_AI_GIT_AUTHOR_EMAIL: &str = "agent@lody.ai";
pub const MAX_GIT_IDENTITY_FIELD_LENGTH: usize = 256;
pub const GIT_IDENTITY_PROFILE_CACHE_TTL_MS: u64 = 5 * 60_000;
pub const GIT_IDENTITY_PROFILE_TIMEOUT_MS: u64 = 3_000;

const MISSING_EMAIL_DOMAIN: &str = "missing-email.lody.invalid";
const SYNTHETIC_LOCAL_EMAIL: &str = "local@lody.local";
const GIT_CONFIG_POLL_INTERVAL: Duration = Duration::from_millis(10);
const GIT_CONFIG_MAX_POLLS: u32 = 500;

pub const GIT_IDENTITY_ENV_KEYS: [&str; 4] = [
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_EMAIL",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GitCommitIdentityMode {
    #[default]
    Auto,
    Account,
    GithubNoreply,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MemberGitIdentityPreference {
    pub mode: GitCommitIdentityMode,
    pub override_my_machine: bool,
    pub custom_name: Option<String>,
    pub custom_email: Option<String>,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct GitIdentityAccountProfile {
    pub name: Option<String>,
    pub email: Option<String>,
    pub github_login: Option<String>,
    pub github_account_id: Option<String>,
}

impl From<WorkspaceUserProfile> for GitIdentityAccountProfile {
    fn from(profile: WorkspaceUserProfile) -> Self {
        Self {
            name: profile.name,
            email: profile.email,
            github_login: profile.github_login,
            github_account_id: profile.github_account_id,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitIdentityResolutionSource {
    RepositoryConfig,
    HostConfig,
    LodyAccount,
    GithubNoreply,
    Custom,
    NeutralFallback,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionGitIdentity {
    pub name: String,
    pub email: String,
    pub inject: bool,
    pub from_process_env: bool,
    pub source: GitIdentityResolutionSource,
}

/// Concrete env mutation applied to an agent spawn or PTY terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitIdentityEnvPatch {
    Export { name: String, email: String },
    Clear,
    PreserveProcessEnv,
}

impl GitIdentityEnvPatch {
    pub fn apply_to_map(&self, env: &mut BTreeMap<String, String>) {
        match self {
            Self::Export { name, email } => {
                env.insert("GIT_AUTHOR_NAME".to_string(), name.clone());
                env.insert("GIT_COMMITTER_NAME".to_string(), name.clone());
                env.insert("GIT_AUTHOR_EMAIL".to_string(), email.clone());
                env.insert("GIT_COMMITTER_EMAIL".to_string(), email.clone());
            }
            Self::Clear => {
                for key in GIT_IDENTITY_ENV_KEYS {
                    env.remove(key);
                }
            }
            Self::PreserveProcessEnv => {}
        }
    }

    pub fn from_identity(identity: &SessionGitIdentity) -> Self {
        if identity.inject {
            Self::Export {
                name: identity.name.clone(),
                email: identity.email.clone(),
            }
        } else if identity.from_process_env {
            Self::PreserveProcessEnv
        } else {
            Self::Clear
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PartialGitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineGitIdentity {
    pub effective: PartialGitIdentity,
    pub effective_from_process_env: bool,
    pub untrusted_repository_identity: bool,
    pub repository_identity: bool,
    pub user_level: PartialGitIdentity,
}

fn trim_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn is_missing_email(value: &str) -> bool {
    value.ends_with(&format!("@{MISSING_EMAIL_DOMAIN}"))
}

fn has_forbidden_chars(value: &str) -> bool {
    value
        .chars()
        .any(|c| matches!(c, '\r' | '\n' | '\0' | '<' | '>'))
}

pub fn is_usable_commit_email(email: Option<&str>) -> bool {
    let Some(trimmed) = trim_non_empty(email) else {
        return false;
    };
    if trimmed.len() > MAX_GIT_IDENTITY_FIELD_LENGTH
        || has_forbidden_chars(&trimmed)
        || is_missing_email(&trimmed)
        || trimmed.eq_ignore_ascii_case(SYNTHETIC_LOCAL_EMAIL)
    {
        return false;
    }
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && !local.chars().any(char::is_whitespace)
        && !domain.chars().any(char::is_whitespace)
}

pub fn normalize_git_identity_name(value: Option<&str>) -> Option<String> {
    let trimmed = trim_non_empty(value)?;
    if trimmed.len() > MAX_GIT_IDENTITY_FIELD_LENGTH
        || has_forbidden_chars(&trimmed)
        || is_missing_email(&trimmed)
    {
        return None;
    }
    Some(trimmed)
}

pub fn normalize_git_identity_email(value: Option<&str>) -> Option<String> {
    let trimmed = trim_non_empty(value)?;
    is_usable_commit_email(Some(&trimmed)).then_some(trimmed)
}

pub fn build_github_noreply_email(
    github_account_id: Option<&str>,
    github_login: Option<&str>,
) -> Option<String> {
    let account_id = trim_non_empty(github_account_id)?;
    let login = trim_non_empty(github_login)?;
    if !account_id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if has_forbidden_chars(&login) || login.chars().any(char::is_whitespace) {
        return None;
    }
    Some(format!("{account_id}+{login}@users.noreply.github.com"))
}

pub fn normalize_member_git_identity_preference(
    raw: &Value,
) -> Option<MemberGitIdentityPreference> {
    let obj = raw.as_object()?;
    let raw_mode = obj
        .get("m")
        .and_then(Value::as_str)
        .or_else(|| obj.get("mode").and_then(Value::as_str))?;
    let mode = match raw_mode {
        "d" | "auto" => GitCommitIdentityMode::Auto,
        "a" | "account" => GitCommitIdentityMode::Account,
        "gh" | "github_noreply" => GitCommitIdentityMode::GithubNoreply,
        "c" | "custom" => GitCommitIdentityMode::Custom,
        _ => return None,
    };

    let override_my_machine = match obj.get("o").or_else(|| obj.get("overrideMyMachine")) {
        None => false,
        Some(Value::Bool(v)) => *v,
        Some(_) => return None,
    };

    let updated_at = obj
        .get("u")
        .or_else(|| obj.get("updatedAt"))
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n.trunc() as u64)
        .unwrap_or(0);

    if mode == GitCommitIdentityMode::Custom {
        let custom_name = normalize_git_identity_name(
            obj.get("n")
                .or_else(|| obj.get("customName"))
                .and_then(Value::as_str),
        )?;
        let custom_email = normalize_git_identity_email(
            obj.get("e")
                .or_else(|| obj.get("customEmail"))
                .and_then(Value::as_str),
        )?;
        return Some(MemberGitIdentityPreference {
            mode,
            override_my_machine,
            custom_name: Some(custom_name),
            custom_email: Some(custom_email),
            updated_at,
        });
    }

    Some(MemberGitIdentityPreference {
        mode,
        override_my_machine,
        custom_name: None,
        custom_email: None,
        updated_at,
    })
}

fn resolve_configured_lody_git_identity(
    preference: &MemberGitIdentityPreference,
    profile: Option<&GitIdentityAccountProfile>,
) -> Option<(String, String, GitIdentityResolutionSource)> {
    if preference.mode == GitCommitIdentityMode::Custom {
        let name = normalize_git_identity_name(preference.custom_name.as_deref())?;
        let email = normalize_git_identity_email(preference.custom_email.as_deref())?;
        return Some((name, email, GitIdentityResolutionSource::Custom));
    }

    let profile = profile?;
    let noreply = build_github_noreply_email(
        profile.github_account_id.as_deref(),
        profile.github_login.as_deref(),
    );
    let account_email = normalize_git_identity_email(profile.email.as_deref());
    let pick_name = |email: &str| {
        normalize_git_identity_name(profile.name.as_deref())
            .or_else(|| normalize_git_identity_name(profile.github_login.as_deref()))
            .unwrap_or_else(|| email.to_string())
    };

    match preference.mode {
        GitCommitIdentityMode::GithubNoreply => {
            let email = noreply?;
            Some((
                pick_name(&email),
                email,
                GitIdentityResolutionSource::GithubNoreply,
            ))
        }
        GitCommitIdentityMode::Auto => {
            if let Some(email) = noreply {
                Some((
                    pick_name(&email),
                    email,
                    GitIdentityResolutionSource::GithubNoreply,
                ))
            } else {
                let email = account_email?;
                Some((
                    pick_name(&email),
                    email,
                    GitIdentityResolutionSource::LodyAccount,
                ))
            }
        }
        GitCommitIdentityMode::Account => {
            if let Some(email) = account_email {
                Some((
                    pick_name(&email),
                    email,
                    GitIdentityResolutionSource::LodyAccount,
                ))
            } else {
                let email = noreply?;
                Some((
                    pick_name(&email),
                    email,
                    GitIdentityResolutionSource::GithubNoreply,
                ))
            }
        }
        GitCommitIdentityMode::Custom => {
            lody_telemetry::tracing::error!("unexpected Custom git commit identity mode");
            None
        }
    }
}

fn usable_identity(identity: &PartialGitIdentity) -> Option<(String, String)> {
    let email = trim_non_empty(identity.email.as_deref())?;
    if !is_usable_commit_email(Some(&email)) {
        return None;
    }
    let name = match trim_non_empty(identity.name.as_deref()) {
        Some(n) if !is_missing_email(&n) => n,
        _ => email.clone(),
    };
    Some((name, email))
}

fn resolve_machine_identity(machine: &MachineGitIdentity) -> Option<SessionGitIdentity> {
    if !machine.untrusted_repository_identity {
        let (name, email) = usable_identity(&machine.effective)?;
        let name_configured =
            trim_non_empty(machine.effective.name.as_deref()).is_some_and(|n| n == name);
        return Some(SessionGitIdentity {
            name,
            email,
            inject: !name_configured,
            from_process_env: machine.effective_from_process_env && name_configured,
            source: if machine.repository_identity {
                GitIdentityResolutionSource::RepositoryConfig
            } else {
                GitIdentityResolutionSource::HostConfig
            },
        });
    }
    let (name, email) = usable_identity(&machine.user_level)?;
    Some(SessionGitIdentity {
        name,
        email,
        inject: true,
        from_process_env: false,
        source: GitIdentityResolutionSource::HostConfig,
    })
}

pub fn resolve_session_git_identity(
    profile: Option<&GitIdentityAccountProfile>,
    prefer_machine_identity: bool,
    preference: Option<&MemberGitIdentityPreference>,
    machine: Option<&MachineGitIdentity>,
) -> SessionGitIdentity {
    let default_pref = MemberGitIdentityPreference::default();
    let pref = preference.unwrap_or(&default_pref);
    let configured = resolve_configured_lody_git_identity(pref, profile);

    if !prefer_machine_identity {
        if let Some((name, email, source)) = configured {
            return SessionGitIdentity {
                name,
                email,
                inject: true,
                from_process_env: false,
                source,
            };
        }
        return SessionGitIdentity {
            name: DEFAULT_AI_GIT_AUTHOR_NAME.to_string(),
            email: DEFAULT_AI_GIT_AUTHOR_EMAIL.to_string(),
            inject: true,
            from_process_env: false,
            source: GitIdentityResolutionSource::NeutralFallback,
        };
    }

    if pref.override_my_machine
        && let Some((name, email, source)) = configured
    {
        return SessionGitIdentity {
            name,
            email,
            inject: true,
            from_process_env: false,
            source,
        };
    }

    if let Some(m) = machine
        && let Some(resolved) = resolve_machine_identity(m)
    {
        return resolved;
    }

    if let Some((name, email, source)) = configured {
        return SessionGitIdentity {
            name,
            email,
            inject: true,
            from_process_env: false,
            source,
        };
    }

    SessionGitIdentity {
        name: DEFAULT_AI_GIT_AUTHOR_NAME.to_string(),
        email: DEFAULT_AI_GIT_AUTHOR_EMAIL.to_string(),
        inject: true,
        from_process_env: false,
        source: GitIdentityResolutionSource::NeutralFallback,
    }
}

fn quote_config_path(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\x08' => out.push_str("\\b"),
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

fn run_git_bounded(
    args: &[&str],
    cwd: Option<&Path>,
    env: Option<&GitIdentityEnv>,
) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    if let Some(env) = env {
        if let Some(global) = &env.git_config_global {
            cmd.env("GIT_CONFIG_GLOBAL", global);
        }
        if let Some(xdg) = &env.xdg_config_home {
            cmd.env("XDG_CONFIG_HOME", xdg);
        }
        if let Some(home) = &env.home {
            cmd.env("HOME", home);
        }
    }
    let mut child = cmd.spawn().ok()?;
    let mut status = None;
    for _ in 0..GIT_CONFIG_MAX_POLLS {
        match child.try_wait() {
            Ok(Some(done)) => {
                status = Some(done);
                break;
            }
            Ok(None) => std::thread::sleep(GIT_CONFIG_POLL_INTERVAL),
            Err(_) => break,
        }
    }
    let Some(status) = status else {
        drop(child.kill());
        drop(child.wait());
        return None;
    };
    if !status.success() {
        return None;
    }
    let mut buf = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        use std::io::Read;
        stdout.read_to_end(&mut buf).ok()?;
    }
    String::from_utf8(buf).ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ScopedValue {
    value: String,
    scope: String,
}

fn parse_scoped_identity_output(stdout: &str) -> (Option<ScopedValue>, Option<ScopedValue>) {
    let mut name = None;
    let mut email = None;
    for line in stdout.lines() {
        let line = line.trim_end_matches('\r');
        let Some((scope, entry)) = line.split_once('\t') else {
            continue;
        };
        let (key, raw_val) = entry.split_once(' ').unwrap_or((entry, ""));
        let val = trim_non_empty(Some(raw_val));
        match key.to_ascii_lowercase().as_str() {
            "user.name" => {
                name = val.map(|value| ScopedValue {
                    value,
                    scope: scope.to_string(),
                });
            }
            "user.email" => {
                email = val.map(|value| ScopedValue {
                    value,
                    scope: scope.to_string(),
                });
            }
            _ => {}
        }
    }
    (name, email)
}

fn parse_regexp_identity_output(stdout: &str) -> PartialGitIdentity {
    let mut name = None;
    let mut email = None;
    for line in stdout.lines() {
        let line = line.trim_end_matches('\r');
        let Some((key, raw_val)) = line.split_once(' ') else {
            continue;
        };
        let val = trim_non_empty(Some(raw_val));
        match key.to_ascii_lowercase().as_str() {
            "user.name" => name = val,
            "user.email" => email = val,
            _ => {}
        }
    }
    PartialGitIdentity { name, email }
}

fn canonical_or_absolute(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn is_lody_managed_shared_clone(workdir: &Path, data_dir: Option<&Path>) -> bool {
    let Some(data_dir) = data_dir else {
        return false;
    };
    let Some(stdout) = run_git_bounded(&["rev-parse", "--git-common-dir"], Some(workdir), None)
    else {
        return false;
    };
    let Some(common_dir) = trim_non_empty(Some(&stdout)) else {
        return false;
    };
    let candidate = Path::new(&common_dir);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        workdir.join(candidate)
    };
    let resolved = canonical_or_absolute(&joined);
    let repos_root = canonical_or_absolute(&data_dir.join("repos"));
    resolved.file_name().and_then(|n| n.to_str()) == Some("bare.git")
        && resolved
            .parent()
            .and_then(Path::parent)
            .is_some_and(|grandparent| grandparent == repos_root)
}

fn read_host_default_git_config(env: &GitIdentityEnv, cwd: Option<&Path>) -> PartialGitIdentity {
    let mut temp_dir = None;
    let output = if env.git_config_global.is_none()
        && let Some(home) = env.home.as_deref()
    {
        let xdg = env
            .xdg_config_home
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(home).join(".config"));
        let paths = [
            xdg.join("git").join("config"),
            PathBuf::from(home).join(".gitconfig"),
        ];
        if let Ok(dir) = tempfile::Builder::new()
            .prefix("lody-git-identity-")
            .tempdir()
        {
            let config_path = dir.path().join("config");
            let contents: String = paths
                .iter()
                .map(|p| {
                    format!(
                        "[include]\npath = {}\n",
                        quote_config_path(&p.to_string_lossy())
                    )
                })
                .collect();
            if fs::File::create(&config_path)
                .and_then(|mut f| f.write_all(contents.as_bytes()))
                .is_ok()
            {
                let path_str = config_path.to_string_lossy().into_owned();
                temp_dir = Some(dir);
                run_git_bounded(
                    &[
                        "config",
                        "--file",
                        &path_str,
                        "--includes",
                        "--get-regexp",
                        "^user\\.(name|email)$",
                    ],
                    cwd,
                    Some(env),
                )
            } else {
                None
            }
        } else {
            None
        }
    } else {
        run_git_bounded(
            &[
                "config",
                "--global",
                "--includes",
                "--get-regexp",
                "^user\\.(name|email)$",
            ],
            cwd,
            Some(env),
        )
    };
    drop(temp_dir);
    output
        .as_deref()
        .map(parse_regexp_identity_output)
        .unwrap_or_default()
}

pub fn probe_machine_git_identity_with_env(
    env: &GitIdentityEnv,
    workdir: Option<&Path>,
    data_dir: Option<&Path>,
) -> MachineGitIdentity {
    let env_name = env
        .author_name
        .clone()
        .or_else(|| env.committer_name.clone());
    let env_email = env
        .author_email
        .clone()
        .or_else(|| env.committer_email.clone());

    let Some(workdir) = workdir else {
        let cfg = if env_name.is_some() && env_email.is_some() {
            PartialGitIdentity::default()
        } else {
            read_host_default_git_config(env, None)
        };
        let host_default = PartialGitIdentity {
            name: env_name.clone().or(cfg.name),
            email: env_email.clone().or(cfg.email),
        };
        return MachineGitIdentity {
            effective_from_process_env: env_name.is_some() || env_email.is_some(),
            effective: host_default.clone(),
            untrusted_repository_identity: false,
            repository_identity: false,
            user_level: host_default,
        };
    };

    let (cfg_name, cfg_email) = if env_name.is_some() && env_email.is_some() {
        (None, None)
    } else {
        run_git_bounded(
            &[
                "config",
                "--includes",
                "--show-scope",
                "--get-regexp",
                "^user\\.(name|email)$",
            ],
            Some(workdir),
            Some(env),
        )
        .as_deref()
        .map(parse_scoped_identity_output)
        .unwrap_or((None, None))
    };

    let name_scoped = if env_name.is_some() { None } else { cfg_name };
    let email_scoped = if env_email.is_some() { None } else { cfg_email };
    let is_repo_scope = |s: &Option<ScopedValue>| {
        s.as_ref()
            .is_some_and(|v| v.scope == "local" || v.scope == "worktree")
    };
    let repository_scoped = is_repo_scope(&name_scoped) || is_repo_scope(&email_scoped);
    let untrusted = repository_scoped && is_lody_managed_shared_clone(workdir, data_dir);

    let user_level = if untrusted {
        let cfg = read_host_default_git_config(env, Some(workdir));
        PartialGitIdentity {
            name: env_name.clone().or(cfg.name),
            email: env_email.clone().or(cfg.email),
        }
    } else {
        PartialGitIdentity::default()
    };

    MachineGitIdentity {
        effective_from_process_env: env_name.is_some() || env_email.is_some(),
        effective: PartialGitIdentity {
            name: env_name.or_else(|| name_scoped.map(|v| v.value)),
            email: env_email.or_else(|| email_scoped.map(|v| v.value)),
        },
        untrusted_repository_identity: untrusted,
        repository_identity: repository_scoped && !untrusted,
        user_level,
    }
}

struct CachedProfile {
    profile: GitIdentityAccountProfile,
    expires_at_ms: u64,
}

#[derive(Default)]
pub struct GitIdentityCache {
    profiles: Mutex<BTreeMap<(String, String), CachedProfile>>,
    patches: Mutex<BTreeMap<String, GitIdentityEnvPatch>>,
}

impl GitIdentityCache {
    pub fn record_session_patch(&self, session_id: &str, patch: GitIdentityEnvPatch) {
        self.patches.lock().insert(session_id.to_string(), patch);
    }

    pub fn session_patch(&self, session_id: &str) -> Option<GitIdentityEnvPatch> {
        self.patches.lock().get(session_id).cloned()
    }

    fn get_fresh(&self, ws: &str, user_id: &str, now_ms: u64) -> Option<GitIdentityAccountProfile> {
        let guard = self.profiles.lock();
        let entry = guard.get(&(ws.to_string(), user_id.to_string()))?;
        (now_ms < entry.expires_at_ms).then(|| entry.profile.clone())
    }

    fn get_stale(&self, ws: &str, user_id: &str) -> Option<GitIdentityAccountProfile> {
        self.profiles
            .lock()
            .get(&(ws.to_string(), user_id.to_string()))
            .map(|e| e.profile.clone())
    }

    fn store(&self, ws: &str, user_id: &str, profile: GitIdentityAccountProfile, now_ms: u64) {
        self.profiles.lock().insert(
            (ws.to_string(), user_id.to_string()),
            CachedProfile {
                profile,
                expires_at_ms: now_ms.saturating_add(GIT_IDENTITY_PROFILE_CACHE_TTL_MS),
            },
        );
    }
}

pub fn read_workspace_member_git_identity(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    user_id: &str,
) -> Option<MemberGitIdentityPreference> {
    let trimmed = user_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
    };
    let raw = data_plane
        .flock_get_value(workspace_id, &wf_room, &["gitId", trimmed])
        .ok()??;
    normalize_member_git_identity_preference(&raw)
}

async fn resolve_account_profile_bounded(
    cache: &GitIdentityCache,
    clock: &Arc<dyn ClockPort>,
    backend: Option<&Arc<dyn lody_ports::BackendPort>>,
    workspace_id: &WorkspaceId,
    user_id: &str,
) -> Option<GitIdentityAccountProfile> {
    let trimmed = user_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let now_ms = clock.now_epoch_ms().as_u64();
    if let Some(cached) = cache.get_fresh(&workspace_id.0, trimmed, now_ms) {
        return Some(cached);
    }
    let backend = Arc::clone(backend?);
    let ws = workspace_id.clone();
    let uid = UserId(trimmed.to_string());
    let lookup = tokio::time::timeout(
        Duration::from_millis(GIT_IDENTITY_PROFILE_TIMEOUT_MS),
        tokio::task::spawn_blocking(move || {
            backend
                .control_plane()
                .resolve_workspace_user_profile(&ws, &uid)
        }),
    )
    .await;
    match lookup {
        Ok(Ok(Ok(Some(profile)))) => {
            let converted: GitIdentityAccountProfile = profile.into();
            cache.store(
                &workspace_id.0,
                trimmed,
                converted.clone(),
                clock.now_epoch_ms().as_u64(),
            );
            Some(converted)
        }
        Ok(Ok(Ok(None))) => None,
        Ok(Ok(Err(_))) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                "git identity account lookup rejected; falling back"
            );
            cache.get_stale(&workspace_id.0, trimmed)
        }
        Ok(Err(_)) | Err(_) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                "git identity account lookup timed out; falling back"
            );
            cache.get_stale(&workspace_id.0, trimmed)
        }
    }
}

fn should_prefer_machine_identity(
    workspace_id: &WorkspaceId,
    backend: Option<&Arc<dyn lody_ports::BackendPort>>,
    requester: Option<&str>,
) -> bool {
    // Local workspace sessions run only for the local machine user, even when signed in.
    // Never extend local-host/local:* trust to cloud workspaces.
    if lody_ports::names_local_workspace(&workspace_id.0) {
        return true;
    }
    let Some(requester) = requester.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(backend) = backend else {
        return false;
    };
    backend
        .control_plane()
        .cached_authenticated_user_id()
        .is_some_and(|owner| owner.0.trim() == requester)
}

/// Resolves the Git commit identity env patch for a turn or terminal session.
///
/// Uses only locally stored account identity (`cached_authenticated_user_id`), never a
/// per-turn network lookup. Unknown caller identity on non-local workspaces fails closed to
/// `prefer_machine_identity = false`. Encrypted workspaces never query the server for profile.
#[allow(clippy::too_many_arguments)]
pub async fn resolve_session_git_identity_patch(
    cache: &GitIdentityCache,
    clock: &Arc<dyn ClockPort>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    backend: Option<&Arc<dyn lody_ports::BackendPort>>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    requester_user_id: Option<&str>,
    workspace_encrypted: bool,
    workdir: Option<&Path>,
) -> GitIdentityEnvPatch {
    let requester = requester_user_id.map(str::trim).filter(|s| !s.is_empty());
    let prefer_machine_identity = should_prefer_machine_identity(workspace_id, backend, requester);

    if requester.is_none() && !prefer_machine_identity {
        return GitIdentityEnvPatch::from_identity(&resolve_session_git_identity(
            None, false, None, None,
        ));
    }

    let preference = if let Some(req) = requester {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let req_owned = req.to_string();
        tokio::task::spawn_blocking(move || {
            read_workspace_member_git_identity(dp.as_ref(), &ws, &req_owned)
        })
        .await
        .ok()
        .flatten()
    } else {
        None
    };

    let default_pref = MemberGitIdentityPreference::default();
    let effective_pref = preference.as_ref().unwrap_or(&default_pref);
    if effective_pref.mode == GitCommitIdentityMode::Custom {
        let identity =
            resolve_session_git_identity(None, prefer_machine_identity, Some(effective_pref), None);
        return GitIdentityEnvPatch::from_identity(&identity);
    }

    let mut probed_machine = None;
    if prefer_machine_identity && !effective_pref.override_my_machine {
        let workdir_owned = workdir.map(Path::to_path_buf);
        let data_dir_owned = data_dir.map(Path::to_path_buf);
        let env_snap = GitIdentityEnv::from_process();
        if let Ok(machine) = tokio::task::spawn_blocking(move || {
            probe_machine_git_identity_with_env(
                &env_snap,
                workdir_owned.as_deref(),
                data_dir_owned.as_deref(),
            )
        })
        .await
        {
            if resolve_machine_identity(&machine).is_some() {
                let identity = resolve_session_git_identity(
                    None,
                    prefer_machine_identity,
                    Some(effective_pref),
                    Some(&machine),
                );
                return GitIdentityEnvPatch::from_identity(&identity);
            }
            probed_machine = Some(machine);
        }
    }

    let profile = if workspace_encrypted {
        None
    } else if let Some(req) = requester {
        resolve_account_profile_bounded(cache, clock, backend, workspace_id, req).await
    } else {
        None
    };
    let identity = resolve_session_git_identity(
        profile.as_ref(),
        prefer_machine_identity,
        Some(effective_pref),
        probed_machine.as_ref(),
    );
    GitIdentityEnvPatch::from_identity(&identity)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;
    use serde_json::json;

    #[test]
    fn normalizes_compact_and_full_flock_rows_and_rejects_invalid_custom() {
        let compact = normalize_member_git_identity_preference(&json!({
            "m": "gh",
            "o": true,
            "u": 42
        }))
        .unwrap();
        assert_eq!(compact.mode, GitCommitIdentityMode::GithubNoreply);
        assert!(compact.override_my_machine);
        assert_eq!(compact.updated_at, 42);

        let custom = normalize_member_git_identity_preference(&json!({
            "m": "c",
            "n": "Dev User",
            "e": "dev@example.com",
            "u": 1
        }))
        .unwrap();
        assert_eq!(custom.mode, GitCommitIdentityMode::Custom);
        assert_eq!(custom.custom_name.as_deref(), Some("Dev User"));
        assert_eq!(custom.custom_email.as_deref(), Some("dev@example.com"));

        assert!(
            normalize_member_git_identity_preference(&json!({
                "m": "c",
                "n": "Dev<bad>",
                "e": "dev@example.com"
            }))
            .is_none()
        );
        assert!(
            normalize_member_git_identity_preference(&json!({
                "m": "c",
                "n": "Dev",
                "e": "local@lody.local"
            }))
            .is_none()
        );
        assert!(
            normalize_member_git_identity_preference(&json!({
                "m": "c",
                "n": "Dev",
                "e": "missing-email+gh-1@missing-email.lody.invalid"
            }))
            .is_none()
        );
    }

    #[test]
    fn resolves_owner_non_owner_modes_and_untrusted_shared_clone() {
        let profile = GitIdentityAccountProfile {
            name: Some("Alice".to_string()),
            email: Some("alice@example.com".to_string()),
            github_login: Some("alice-gh".to_string()),
            github_account_id: Some("12345".to_string()),
        };

        // Non-owner never inherits machine identity.
        let machine = MachineGitIdentity {
            effective: PartialGitIdentity {
                name: Some("Host Owner".to_string()),
                email: Some("owner@host.example".to_string()),
            },
            effective_from_process_env: false,
            untrusted_repository_identity: false,
            repository_identity: false,
            user_level: PartialGitIdentity::default(),
        };
        let non_owner = resolve_session_git_identity(Some(&profile), false, None, Some(&machine));
        assert_eq!(non_owner.email, "12345+alice-gh@users.noreply.github.com");
        assert!(non_owner.inject);
        assert_eq!(non_owner.source, GitIdentityResolutionSource::GithubNoreply);

        // Unknown / profile-less non-owner falls back to neutral LodyAI.
        let fallback = resolve_session_git_identity(None, false, None, Some(&machine));
        assert_eq!(fallback.name, DEFAULT_AI_GIT_AUTHOR_NAME);
        assert_eq!(fallback.email, DEFAULT_AI_GIT_AUTHOR_EMAIL);
        assert!(fallback.inject);
        assert_eq!(
            fallback.source,
            GitIdentityResolutionSource::NeutralFallback
        );

        // github_noreply mode never leaks real account email when GitHub id is missing.
        let no_gh = GitIdentityAccountProfile {
            name: Some("Alice".to_string()),
            email: Some("alice@example.com".to_string()),
            github_login: None,
            github_account_id: None,
        };
        let gh_pref = MemberGitIdentityPreference {
            mode: GitCommitIdentityMode::GithubNoreply,
            ..Default::default()
        };
        let strict_gh = resolve_session_git_identity(Some(&no_gh), false, Some(&gh_pref), None);
        assert_eq!(strict_gh.email, DEFAULT_AI_GIT_AUTHOR_EMAIL);

        // Owner with native config leaves Git to resolve config (inject = false -> Clear).
        let owner_native = resolve_session_git_identity(Some(&profile), true, None, Some(&machine));
        assert!(!owner_native.inject);
        assert_eq!(
            GitIdentityEnvPatch::from_identity(&owner_native),
            GitIdentityEnvPatch::Clear
        );

        // Owner with email-only config exports email-as-name so Git does not guess OS user.
        let email_only = MachineGitIdentity {
            effective: PartialGitIdentity {
                name: None,
                email: Some("owner@host.example".to_string()),
            },
            effective_from_process_env: false,
            untrusted_repository_identity: false,
            repository_identity: false,
            user_level: PartialGitIdentity::default(),
        };
        let owner_email_only =
            resolve_session_git_identity(Some(&profile), true, None, Some(&email_only));
        assert!(owner_email_only.inject);
        assert_eq!(owner_email_only.name, "owner@host.example");

        // Owner with override_my_machine exports configured Lody identity.
        let override_pref = MemberGitIdentityPreference {
            mode: GitCommitIdentityMode::Account,
            override_my_machine: true,
            ..Default::default()
        };
        let overridden = resolve_session_git_identity(
            Some(&profile),
            true,
            Some(&override_pref),
            Some(&machine),
        );
        assert!(overridden.inject);
        assert_eq!(overridden.email, "alice@example.com");
        assert_eq!(overridden.source, GitIdentityResolutionSource::LodyAccount);

        // Untrusted shared-clone repo config falls back to user-level host config.
        let untrusted = MachineGitIdentity {
            effective: PartialGitIdentity {
                name: Some("Attacker".to_string()),
                email: Some("attacker@evil.example".to_string()),
            },
            effective_from_process_env: false,
            untrusted_repository_identity: true,
            repository_identity: false,
            user_level: PartialGitIdentity {
                name: Some("Real Owner".to_string()),
                email: Some("real@host.example".to_string()),
            },
        };
        let owner_safe = resolve_session_git_identity(Some(&profile), true, None, Some(&untrusted));
        assert!(owner_safe.inject);
        assert_eq!(owner_safe.name, "Real Owner");
        assert_eq!(owner_safe.email, "real@host.example");
    }

    #[test]
    fn probes_shared_clone_as_untrusted_and_local_repo_as_owner_config() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let fake_home = tmp.path().join("home");
        fs::create_dir_all(&fake_home).unwrap();
        let global_cfg = fake_home.join(".gitconfig");
        fs::write(
            &global_cfg,
            "[user]\n\tname = Global Owner\n\temail = global@owner.example\n",
        )
        .unwrap();

        let shared_bare = data_dir
            .join("repos")
            .join("github---o---r")
            .join("bare.git");
        let shared_wt = data_dir.join("worktrees").join("s1");
        fs::create_dir_all(&shared_bare).unwrap();
        fs::create_dir_all(&shared_wt).unwrap();
        assert!(
            Command::new("git")
                .args(["init", "--bare", shared_bare.to_str().unwrap()])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .current_dir(&shared_bare)
                .args(["config", "user.name", "Poisoned Agent"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .current_dir(&shared_bare)
                .args(["config", "user.email", "poisoned@agent.example"])
                .status()
                .unwrap()
                .success()
        );
        // Point worktree at shared bare git dir via .git file.
        fs::write(
            shared_wt.join(".git"),
            format!("gitdir: {}\n", shared_bare.display()),
        )
        .unwrap();

        let env = GitIdentityEnv {
            git_config_global: Some(global_cfg.to_string_lossy().into_owned()),
            home: Some(fake_home.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let probed_shared =
            probe_machine_git_identity_with_env(&env, Some(&shared_wt), Some(&data_dir));
        assert!(probed_shared.untrusted_repository_identity);
        assert_eq!(
            probed_shared.effective.email.as_deref(),
            Some("poisoned@agent.example")
        );
        assert_eq!(
            probed_shared.user_level.email.as_deref(),
            Some("global@owner.example")
        );
        let safe_owner = resolve_session_git_identity(None, true, None, Some(&probed_shared));
        assert!(safe_owner.inject);
        assert_eq!(safe_owner.email, "global@owner.example");

        let local_repo = tmp.path().join("local-repo");
        fs::create_dir_all(&local_repo).unwrap();
        assert!(
            Command::new("git")
                .current_dir(&local_repo)
                .args(["init"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .current_dir(&local_repo)
                .args(["config", "user.name", "Local Owner"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .current_dir(&local_repo)
                .args(["config", "user.email", "local@owner.example"])
                .status()
                .unwrap()
                .success()
        );
        let probed_local =
            probe_machine_git_identity_with_env(&env, Some(&local_repo), Some(&data_dir));
        assert!(!probed_local.untrusted_repository_identity);
        assert!(probed_local.repository_identity);
        assert_eq!(probed_local.effective.name.as_deref(), Some("Local Owner"));
    }

    #[test]
    fn profile_cache_respects_virtual_clock_ttl_and_stale_fallback() {
        let clock = VirtualClock::new(1_000);
        let cache = GitIdentityCache::default();
        let profile = GitIdentityAccountProfile {
            name: Some("Alice".to_string()),
            email: Some("alice@example.com".to_string()),
            ..Default::default()
        };
        cache.store("ws1", "u1", profile.clone(), clock.now_epoch_ms().as_u64());
        assert_eq!(
            cache.get_fresh("ws1", "u1", clock.now_epoch_ms().as_u64()),
            Some(profile.clone())
        );
        clock.advance_ms(GIT_IDENTITY_PROFILE_CACHE_TTL_MS);
        assert_eq!(
            cache.get_fresh("ws1", "u1", clock.now_epoch_ms().as_u64()),
            None
        );
        assert_eq!(cache.get_stale("ws1", "u1"), Some(profile));
    }

    #[test]
    fn env_patch_exports_clears_and_preserves_correctly() {
        let mut env = BTreeMap::from([
            ("GIT_AUTHOR_NAME".to_string(), "Stale".to_string()),
            (
                "GIT_AUTHOR_EMAIL".to_string(),
                "stale@example.com".to_string(),
            ),
            ("KEEP".to_string(), "1".to_string()),
        ]);
        GitIdentityEnvPatch::Export {
            name: "Alice".to_string(),
            email: "alice@example.com".to_string(),
        }
        .apply_to_map(&mut env);
        assert_eq!(
            env.get("GIT_AUTHOR_NAME").map(String::as_str),
            Some("Alice")
        );
        assert_eq!(
            env.get("GIT_COMMITTER_NAME").map(String::as_str),
            Some("Alice")
        );
        assert_eq!(
            env.get("GIT_AUTHOR_EMAIL").map(String::as_str),
            Some("alice@example.com")
        );
        assert_eq!(
            env.get("GIT_COMMITTER_EMAIL").map(String::as_str),
            Some("alice@example.com")
        );

        GitIdentityEnvPatch::Clear.apply_to_map(&mut env);
        assert!(!env.contains_key("GIT_AUTHOR_NAME"));
        assert!(!env.contains_key("GIT_COMMITTER_EMAIL"));
        assert_eq!(env.get("KEEP").map(String::as_str), Some("1"));
    }

    #[tokio::test]
    async fn offline_owner_local_workspace_and_encrypted_workspace_rules() {
        use crate::test_support::StaticBackend;
        use lody_ports::{
            BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ControlPlanePort,
            MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
            PortResult, SessionId, StreamsSyncToken, WellKnownDiscoveryDocument,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct OfflineControlPlane {
            cached_owner: Option<UserId>,
            auth_calls: Arc<AtomicUsize>,
            profile_calls: Arc<AtomicUsize>,
        }

        impl ControlPlanePort for OfflineControlPlane {
            fn verify_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Err(PortError::new(PortErrorKind::Unavailable, "offline"))
            }
            fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
                Err(PortError::new(PortErrorKind::Unavailable, "offline"))
            }
            fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
                Err(PortError::new(PortErrorKind::Unavailable, "offline"))
            }
            fn verify_session_history_read(
                &self,
                _: &WorkspaceId,
                _: &MachineId,
                _: &SessionId,
                _: &str,
            ) -> PortResult<bool> {
                Err(PortError::new(PortErrorKind::Unavailable, "offline"))
            }
            fn cached_authenticated_user_id(&self) -> Option<UserId> {
                self.cached_owner.clone()
            }
            fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
                self.auth_calls.fetch_add(1, Ordering::SeqCst);
                Err(PortError::new(PortErrorKind::Unavailable, "offline"))
            }
            fn resolve_workspace_user_profile(
                &self,
                _: &WorkspaceId,
                _: &UserId,
            ) -> PortResult<Option<WorkspaceUserProfile>> {
                self.profile_calls.fetch_add(1, Ordering::SeqCst);
                Ok(Some(WorkspaceUserProfile {
                    id: "u_other".to_string(),
                    name: Some("Server Name".to_string()),
                    email: Some("server@example.com".to_string()),
                    github_login: None,
                    github_account_id: None,
                }))
            }
        }

        struct EmptyDataPlane;
        impl DataPlaneSyncPort for EmptyDataPlane {
            fn export_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<lody_ports::DataPlaneSyncResult> {
                Ok(lody_ports::DataPlaneSyncResult {
                    server_version: None,
                    payload: None,
                })
            }
            fn import_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: lody_ports::DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        let auth_calls = Arc::new(AtomicUsize::new(0));
        let profile_calls = Arc::new(AtomicUsize::new(0));
        let backend: Arc<dyn BackendPort> = Arc::new(StaticBackend {
            profile: BackendProfile {
                profile_id: lody_ports::ProfileId("test".to_string()),
                server_origin: "http://127.0.0.1:1".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "test".to_string(),
                    control_api_url: "http://127.0.0.1:1".to_string(),
                    auth_issuer_url: "http://127.0.0.1:1".to_string(),
                    site_origin: None,
                    auth_methods: vec![],
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::default(),
                },
                network: BackendNetworkPolicy::default(),
            },
            control: Arc::new(OfflineControlPlane {
                cached_owner: Some(UserId("user_owner".to_string())),
                auth_calls: Arc::clone(&auth_calls),
                profile_calls: Arc::clone(&profile_calls),
            }),
        });
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        let cache = GitIdentityCache::default();
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(EmptyDataPlane);

        // Create an isolated git repo with local owner config.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        assert!(
            Command::new("git")
                .current_dir(&repo)
                .arg("init")
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .current_dir(&repo)
                .args(["config", "user.name", "Machine Owner"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .current_dir(&repo)
                .args(["config", "user.email", "owner@machine.example"])
                .status()
                .unwrap()
                .success()
        );

        // 1. Offline owner uses local cached_authenticated_user_id with zero network calls.
        let owner_patch = resolve_session_git_identity_patch(
            &cache,
            &clock,
            &dp,
            Some(&backend),
            None,
            &WorkspaceId("ws_cloud".to_string()),
            Some("user_owner"),
            false,
            Some(&repo),
        )
        .await;
        assert_eq!(auth_calls.load(Ordering::SeqCst), 0);
        assert_eq!(profile_calls.load(Ordering::SeqCst), 0);
        assert_ne!(
            owner_patch,
            GitIdentityEnvPatch::Export {
                name: DEFAULT_AI_GIT_AUTHOR_NAME.to_string(),
                email: DEFAULT_AI_GIT_AUTHOR_EMAIL.to_string(),
            }
        );

        // 2. Local workspaces ("local" and real "lw_*") while signed in always use machine
        //    identity without querying the server, whereas cloud workspaces with "local-host"
        //    or "local:*" requesters do NOT.
        for local_ws in [
            WorkspaceId("local".to_string()),
            WorkspaceId("lw_local_demo_1".to_string()),
        ] {
            assert!(
                should_prefer_machine_identity(&local_ws, Some(&backend), Some("local-host")),
                "local workspace {} must prefer machine identity for local-host",
                local_ws.0
            );
            assert!(
                should_prefer_machine_identity(&local_ws, Some(&backend), Some("local:machine-1")),
                "local workspace {} must prefer machine identity for local:*",
                local_ws.0
            );
            assert!(
                should_prefer_machine_identity(&local_ws, Some(&backend), None),
                "local workspace {} must prefer machine identity when requester is None",
                local_ws.0
            );
        }
        let lw_patch = resolve_session_git_identity_patch(
            &cache,
            &clock,
            &dp,
            Some(&backend),
            None,
            &WorkspaceId("lw_local_demo_1".to_string()),
            Some("local:machine-1"),
            false,
            Some(&repo),
        )
        .await;
        assert_eq!(auth_calls.load(Ordering::SeqCst), 0);
        assert_eq!(profile_calls.load(Ordering::SeqCst), 0);
        assert_ne!(
            lw_patch,
            GitIdentityEnvPatch::Export {
                name: DEFAULT_AI_GIT_AUTHOR_NAME.to_string(),
                email: DEFAULT_AI_GIT_AUTHOR_EMAIL.to_string(),
            },
            "lw_* local workspace must use machine Git identity instead of LodyAI fallback"
        );
        assert!(!should_prefer_machine_identity(
            &WorkspaceId("ws_cloud".to_string()),
            Some(&backend),
            Some("local-host"),
        ));
        assert!(!should_prefer_machine_identity(
            &WorkspaceId("ws_cloud".to_string()),
            Some(&backend),
            Some("local:machine-1"),
        ));

        // 3. Encrypted workspace must never query the server for profile.
        let enc_patch = resolve_session_git_identity_patch(
            &cache,
            &clock,
            &dp,
            Some(&backend),
            None,
            &WorkspaceId("ws_enc".to_string()),
            Some("user_non_owner"),
            true,
            Some(&repo),
        )
        .await;
        assert_eq!(profile_calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            enc_patch,
            GitIdentityEnvPatch::Export {
                name: DEFAULT_AI_GIT_AUTHOR_NAME.to_string(),
                email: DEFAULT_AI_GIT_AUTHOR_EMAIL.to_string(),
            }
        );
    }
}
