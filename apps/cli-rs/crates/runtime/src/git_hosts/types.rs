use serde::{Deserialize, Deserializer, Serialize};
use url::Url;

pub const DEFAULT_GITHUB_BASE_URL: &str = "https://github.com";
pub const DEFAULT_GITLAB_BASE_URL: &str = "https://gitlab.com";
const MAX_BASE_URL_LEN: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitHostKind {
    Github,
    Gitlab,
}

impl GitHostKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Gitlab => "gitlab",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitHostAuthMode {
    Pat,
    Env,
    Cli,
    #[default]
    Auto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitHostInstanceSource {
    Builtin,
    Manual,
    Cli,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitHostConnectionStatus {
    Connected,
    Unauthenticated,
    Unreachable,
    Unconfigured,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitHostTlsConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ca_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insecure_skip_verify: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabInstanceConfig {
    pub id: String,
    pub kind: GitHostKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_hosts: Option<Vec<String>>,
    #[serde(default)]
    pub auth_mode: GitHostAuthMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_var: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<GitHostTlsConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineGitHostSummary {
    pub id: String,
    pub kind: GitHostKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_hosts: Option<Vec<String>>,
    pub auth_mode: GitHostAuthMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_var: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<GitHostTlsConfig>,
    pub source: GitHostInstanceSource,
    pub has_token: bool,
    pub status: GitHostConnectionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graphql_supported: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHostConnectionTestResult {
    pub ok: bool,
    pub status: GitHostConnectionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graphql_supported: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitHostUpsertInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub kind: Option<GitHostKind>,
    #[serde(default)]
    pub display_name: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub ssh_hosts: Option<Vec<String>>,
    #[serde(default)]
    pub auth_mode: Option<GitHostAuthMode>,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub tls: Option<Option<GitHostTlsConfig>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub token: Option<Option<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum DiscoveredGitHostSource {
    #[serde(rename = "local-project")]
    LocalProject,
    #[serde(rename = "glab")]
    Glab,
    #[serde(rename = "ssh-config")]
    SshConfig,
    #[serde(rename = "env")]
    Env,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiscoveredGitHostProbeStatus {
    #[serde(rename = "gitlab-ready")]
    GitlabReady,
    #[serde(rename = "gitlab-auth-required")]
    GitlabAuthRequired,
    #[serde(rename = "tls-error")]
    TlsError,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "unprobed")]
    Unprobed,
}

impl DiscoveredGitHostProbeStatus {
    pub fn sort_rank(self) -> u8 {
        match self {
            Self::GitlabReady => 0,
            Self::GitlabAuthRequired => 1,
            Self::TlsError => 2,
            Self::Unprobed => 3,
            Self::Unreachable => 4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredGitHostCandidate {
    pub id: String,
    pub kind: GitHostKind,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub ssh_hosts: Vec<String>,
    pub sources: Vec<DiscoveredGitHostSource>,
    pub project_names: Vec<String>,
    pub has_credential: bool,
    pub probe_status: DiscoveredGitHostProbeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub already_configured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalProjectDiscoveryHint {
    pub name: String,
    pub root_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteScheme {
    Http,
    Https,
    Ssh,
    Scp,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedGitRemoteUrl {
    pub scheme: RemoteScheme,
    pub host: String,
    pub hostname: String,
    pub path: String,
}

fn format_host_port(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    match url.port() {
        Some(port) => Some(format!("{host}:{port}")),
        None => Some(host),
    }
}

pub fn normalize_git_host_base_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_BASE_URL_LEN {
        return None;
    }
    let parsed = match Url::parse(trimmed) {
        Ok(url) => url,
        Err(_) => return None,
    };
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return None;
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host_port = format_host_port(&parsed)?;
    let pathname = parsed.path().trim_end_matches('/');
    let origin = format!("{scheme}://{host_port}");
    if !pathname.is_empty() && pathname != "/" {
        Some(format!("{origin}{pathname}"))
    } else {
        Some(origin)
    }
}

pub fn normalize_user_git_host_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        normalize_git_host_base_url(trimmed)
    } else {
        normalize_git_host_base_url(&format!("https://{trimmed}"))
    }
}

pub fn derive_git_host_instance_id(kind: GitHostKind, base_url: &str) -> Option<String> {
    let normalized = normalize_git_host_base_url(base_url)?;
    let parsed = match Url::parse(&normalized) {
        Ok(url) => url,
        Err(_) => return None,
    };
    if kind == GitHostKind::Github && normalized == DEFAULT_GITHUB_BASE_URL {
        return Some("github.com".to_owned());
    }
    if kind == GitHostKind::Gitlab && normalized == DEFAULT_GITLAB_BASE_URL {
        return Some("gitlab.com".to_owned());
    }
    let host_part = format_host_port(&parsed)?;
    let path_suffix = parsed.path().trim_matches('/');
    let base = if path_suffix.is_empty() {
        host_part
    } else {
        format!("{host_part}/{}", path_suffix.to_ascii_lowercase())
    };
    if parsed.scheme() == "http" {
        Some(format!("{}:http://{base}", kind.as_str()))
    } else {
        Some(format!("{}:{base}", kind.as_str()))
    }
}

pub fn is_valid_env_var_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn strip_git_suffix(raw: &str) -> &str {
    let trimmed = raw.trim_matches('/');
    if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".git") {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    }
}

pub fn parse_git_remote_url(remote_url: &str) -> Option<ParsedGitRemoteUrl> {
    let trimmed = remote_url.trim().trim_matches(|c| c == '\'' || c == '"');
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("ssh://")
    {
        let parsed = match Url::parse(trimmed) {
            Ok(url) => url,
            Err(_) => return None,
        };
        let scheme = match parsed.scheme() {
            "http" => RemoteScheme::Http,
            "https" => RemoteScheme::Https,
            "ssh" => RemoteScheme::Ssh,
            _ => return None,
        };
        let hostname = parsed.host_str()?.to_ascii_lowercase();
        if hostname.is_empty() {
            return None;
        }
        let host = format_host_port(&parsed)?;
        let path = strip_git_suffix(parsed.path()).to_owned();
        if path.is_empty() {
            return None;
        }
        return Some(ParsedGitRemoteUrl {
            scheme,
            host,
            hostname,
            path,
        });
    }

    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return None;
    }

    let (left, right) = trimmed.split_once(':')?;
    let host_part = match left.rsplit_once('@') {
        Some((user, host)) => {
            if user.contains('/') || user.chars().any(char::is_whitespace) {
                return None;
            }
            host
        }
        None => left,
    };
    if host_part.is_empty() || host_part.contains('/') || host_part.chars().any(char::is_whitespace)
    {
        return None;
    }
    let host = host_part.to_ascii_lowercase();
    let path = strip_git_suffix(right).to_owned();
    if path.is_empty() {
        return None;
    }
    Some(ParsedGitRemoteUrl {
        scheme: RemoteScheme::Scp,
        hostname: host.clone(),
        host,
        path,
    })
}
