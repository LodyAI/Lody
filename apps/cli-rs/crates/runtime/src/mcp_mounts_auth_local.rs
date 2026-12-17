use super::{Connection, local_auth_failure};
#[cfg(any(unix, windows))]
use lody_agent::mcp_file::McpFile;
use lody_ports::{ControlPlanePort, MachineId, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;
#[cfg(any(unix, windows))]
use zeroize::Zeroizing;

#[cfg(any(target_os = "macos", target_os = "linux"))]
const SERVICE: &str = "Lody MCP Authentication";

/// Read-only access to credentials scoped to the executing machine and account.
pub(crate) trait LocalMcpCredentialResolver: Send + Sync {
    fn read(&self, key: &str) -> Result<Option<StoredCredential>, CredentialFailure>;
}

pub(super) struct SystemMcpCredentialResolver<'a> {
    pub(super) data_dir: Option<&'a Path>,
    pub(super) account: &'a UserId,
    pub(super) backend: &'a dyn ControlPlanePort,
    pub(super) verified: OnceLock<bool>,
}

impl LocalMcpCredentialResolver for SystemMcpCredentialResolver<'_> {
    fn read(&self, key: &str) -> Result<Option<StoredCredential>, CredentialFailure> {
        if !self.verified.get_or_init(|| {
            matches!(self.backend.authenticated_user_id(), Ok(Some(owner)) if &owner == self.account)
        }) {
            return Err(CredentialFailure::AccountUnverified);
        }
        let root = self.data_dir;
        #[cfg(windows)]
        {
            read_file(root.ok_or(CredentialFailure::Unavailable)?, key)
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            #[cfg(target_os = "macos")]
            let (program, args) = (
                "/usr/bin/security",
                &["find-generic-password", "-s", SERVICE, "-a", key, "-w"][..],
            );
            #[cfg(target_os = "linux")]
            let (program, args) = (
                "/usr/bin/secret-tool",
                &["lookup", "service", SERVICE, "username", key][..],
            );

            #[cfg(target_os = "linux")]
            let directory = lody_env::mcp_credentials_directory();
            #[cfg(target_os = "macos")]
            let directory: Option<std::path::PathBuf> = None;
            read_with_helper(
                key,
                std::path::Path::new(program),
                args,
                directory.as_deref(),
                root,
            )
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        {
            let _key = key;
            Err(CredentialFailure::Unavailable)
        }
    }
}

fn credential_key(
    machine: &str,
    workspace: &str,
    user: &str,
    server: &str,
) -> Result<String, CredentialFailure> {
    // TS hashes JSON.stringify([JSON.stringify([machine, workspace, user]), entry]).
    let namespace = serde_json::to_string(&[machine, workspace, user])
        .map_err(|_| CredentialFailure::Invalid)?;
    let slot = serde_json::to_vec(&[namespace.as_str(), server])
        .map_err(|_| CredentialFailure::Invalid)?;
    Ok(hex::encode(Sha256::digest(slot)))
}

/// A missing Linux helper can use a host-mounted secret. Never override a vault
/// miss (including sign-out), denial, locked store, invalid record or timeout.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn read_with_helper(
    key: &str,
    program: &std::path::Path,
    args: &[&str],
    directory: Option<&std::path::Path>,
    root: Option<&Path>,
) -> Result<Option<StoredCredential>, CredentialFailure> {
    use std::process::Stdio;
    use std::time::Duration;
    // The catalog reader calls this on a blocking thread with a Tokio handle.
    let runtime =
        tokio::runtime::Handle::try_current().map_err(|_| CredentialFailure::Unavailable)?;
    let output = runtime.block_on(async {
        let mut command = tokio::process::Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        tokio::time::timeout(Duration::from_secs(30), command.output()).await
    });
    let output = output.map_err(|_| CredentialFailure::Unavailable)?;
    let output = match output {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && absent(program)? => {
            if let Some(dir) = directory
                && !absent(&dir.join("LODY_MCP_CREDENTIALS"))?
            {
                return read_mounted_credentials(key, dir);
            }
            return read_file(root.ok_or(CredentialFailure::Unavailable)?, key);
        }
        Err(_) => return Err(CredentialFailure::Unavailable),
    };
    let raw = Zeroizing::new(output.stdout);
    if output.status.success() {
        return serde_json::from_slice(&raw)
            .map(Some)
            .map_err(|_| CredentialFailure::Invalid);
    }
    #[cfg(target_os = "macos")]
    let missing = output.status.code() == Some(44);
    #[cfg(target_os = "linux")]
    let missing = output.status.code() == Some(1) && output.stderr.is_empty();
    if missing {
        Ok(None)
    } else {
        Err(CredentialFailure::Unavailable)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn read_mounted_credentials(
    key: &str,
    directory: &std::path::Path,
) -> Result<Option<StoredCredential>, CredentialFailure> {
    use rustix::fs::{Mode, OFlags, open, openat};
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    const LIMIT: u64 = 256 * 1024;
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let dir = open(directory, flags | OFlags::DIRECTORY, Mode::empty())
        .map_err(|_| CredentialFailure::Unavailable)?;
    let file = std::fs::File::from(
        openat(&dir, "LODY_MCP_CREDENTIALS", flags, Mode::empty())
            .map_err(|_| CredentialFailure::Unavailable)?,
    );
    let meta = file
        .metadata()
        .map_err(|_| CredentialFailure::Unavailable)?;
    if !meta.is_file()
        || meta.len() > LIMIT
        || meta.mode() & 0o077 != 0
        || !(meta.uid() == 0 || meta.uid() == rustix::process::geteuid().as_raw())
    {
        return Err(CredentialFailure::Invalid);
    }
    let mut raw = Zeroizing::new(Vec::with_capacity(meta.len() as usize));
    file.take(LIMIT + 1)
        .read_to_end(&mut raw)
        .map_err(|_| CredentialFailure::Unavailable)?;
    if raw.len() as u64 > LIMIT {
        return Err(CredentialFailure::Invalid);
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Entry {
        machine_id: String,
        workspace_id: String,
        user_id: String,
        server_id: String,
        target: serde_json::Value,
        settings: Settings,
        tokens: Option<OAuthToken>,
        expires_at: Option<f64>,
    }
    let entries: Vec<Entry> =
        serde_json::from_slice(&raw).map_err(|_| CredentialFailure::Invalid)?;
    let mut found = None;
    for entry in entries {
        if credential_key(
            &entry.machine_id,
            &entry.workspace_id,
            &entry.user_id,
            &entry.server_id,
        )? != key
        {
            continue;
        }
        if found.is_some() || !entry.target.is_object() {
            return Err(CredentialFailure::Invalid);
        }
        found = Some(StoredCredential {
            target: entry.target.to_string(),
            settings: entry.settings,
            tokens: entry.tokens,
            expires_at: entry.expires_at,
        });
    }
    Ok(found)
}

pub(crate) struct LocalAuth<'a> {
    pub(crate) machine: &'a MachineId,
    pub(crate) workspace: &'a WorkspaceId,
    pub(crate) account: &'a UserId,
    pub(crate) now_ms: &'a dyn Fn() -> u64,
    pub(crate) resolver: &'a dyn LocalMcpCredentialResolver,
}

#[derive(Clone, Copy)]
pub(crate) enum CredentialFailure {
    Missing,
    Expired,
    Unavailable,
    Invalid,
    AccountUnverified,
}

impl CredentialFailure {
    pub(super) fn reason(self) -> &'static str {
        match self {
            Self::Missing => "local MCP credentials are missing or no longer match this connection",
            Self::Expired => "local MCP credentials have expired",
            Self::Unavailable => "the local MCP credential store is unavailable",
            Self::Invalid => "the local MCP credential record is invalid",
            Self::AccountUnverified => "local MCP credentials require the verified machine account",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredCredential {
    target: String,
    settings: Settings,
    tokens: Option<OAuthToken>,
    expires_at: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    mode: AuthMode,
    bearer_token: Option<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum AuthMode {
    Manual,
    OAuth,
}

#[derive(Deserialize)]
struct OAuthToken {
    access_token: String,
    token_type: String,
}

pub(super) enum Credential {
    Stdio(BTreeMap<String, String>),
    Remote {
        headers: BTreeMap<String, String>,
        bearer_token: Option<String>,
    },
}

impl LocalAuth<'_> {
    pub(super) fn resolve(
        &self,
        server_id: &str,
        target: &serde_json::Value,
        transport: &str,
    ) -> Result<Credential, super::MountFailure> {
        self.read_credential(server_id, target, transport)
            .map_err(local_auth_failure)
    }

    fn read_credential(
        &self,
        server_id: &str,
        target: &serde_json::Value,
        transport: &str,
    ) -> Result<Credential, CredentialFailure> {
        let key = credential_key(
            &self.machine.0,
            &self.workspace.0,
            &self.account.0,
            server_id,
        )?;
        let record = self
            .resolver
            .read(&key)?
            .ok_or(CredentialFailure::Missing)?;
        let stored_target: serde_json::Value =
            serde_json::from_str(&record.target).map_err(|_| CredentialFailure::Invalid)?;
        if &stored_target != target {
            return Err(CredentialFailure::Missing);
        }
        let settings = record.settings;
        if transport == "stdio" {
            return match settings.mode {
                AuthMode::Manual if !settings.env.is_empty() => Ok(Credential::Stdio(settings.env)),
                _ => Err(CredentialFailure::Missing),
            };
        }
        let bearer_token = match settings.mode {
            AuthMode::Manual => settings.bearer_token,
            AuthMode::OAuth => {
                if record
                    .expires_at
                    .is_some_and(|expiry| expiry <= (self.now_ms)() as f64)
                {
                    return Err(CredentialFailure::Expired);
                }
                let token = record.tokens.ok_or(CredentialFailure::Missing)?;
                if !token.token_type.eq_ignore_ascii_case("bearer") {
                    return Err(CredentialFailure::Invalid);
                }
                Some(token.access_token)
            }
        };
        if bearer_token.is_none() && settings.headers.is_empty() {
            return Err(CredentialFailure::Missing);
        }
        Ok(Credential::Remote {
            headers: settings.headers,
            bearer_token,
        })
    }
}

// Match the public fields in TS splitMcpAuthentication and connectionTarget.
// The destination/command is expanded, while shared credential references stay unexpanded.
#[derive(Serialize)]
#[serde(
    tag = "transport",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Target<'a> {
    Stdio {
        command: &'a str,
        args: &'a [String],
        #[serde(skip_serializing_if = "Option::is_none")]
        env_passthrough: Option<&'a [String]>,
        authentication: &'static str,
        #[serde(skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<&'a str, &'a str>,
    },
    Http {
        url: &'a str,
        authentication: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        bearer_token: Option<&'a str>,
        #[serde(skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<&'a str, &'a str>,
    },
}

fn shared_reference(value: &str) -> bool {
    value
        .strip_prefix("${")
        .and_then(|key| key.strip_suffix('}'))
        .is_some_and(lody_app::is_valid_env_var_name)
}

fn shared_refs(values: &BTreeMap<String, String>) -> BTreeMap<&str, &str> {
    values
        .iter()
        .filter(|(_, value)| shared_reference(value))
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect()
}

pub(super) fn stdio_target(
    connection: &Connection,
    command: &str,
    args: &[String],
) -> Result<serde_json::Value, CredentialFailure> {
    serde_json::to_value(&Target::Stdio {
        command,
        args,
        env_passthrough: connection.env_passthrough.as_deref(),
        authentication: "local",
        env: shared_refs(&connection.env),
    })
    .map_err(|_| CredentialFailure::Invalid)
}

pub(super) fn http_target(
    connection: &Connection,
    url: &str,
) -> Result<serde_json::Value, CredentialFailure> {
    if connection.transport != "http" {
        return Err(CredentialFailure::Invalid);
    }
    serde_json::to_value(&Target::Http {
        url,
        authentication: "local",
        bearer_token: connection
            .bearer_token
            .as_deref()
            .filter(|token| shared_reference(token)),
        headers: shared_refs(&connection.headers),
    })
    .map_err(|_| CredentialFailure::Invalid)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn absent(path: &Path) -> Result<bool, CredentialFailure> {
    match path.symlink_metadata() {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(_) => Err(CredentialFailure::Unavailable),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn read_file(root: &Path, key: &str) -> Result<Option<StoredCredential>, CredentialFailure> {
    let bytes = match McpFile::open(root, key, false).and_then(|f| f.read()) {
        Ok(value) => Zeroizing::new(value),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CredentialFailure::Unavailable),
    };
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Record {
        version: u8,
        slot: String,
        credential: StoredCredential,
    }
    let record: Record = serde_json::from_slice(&bytes).map_err(|_| CredentialFailure::Invalid)?;
    if record.version != 1 || record.slot != key {
        return Err(CredentialFailure::Invalid);
    }
    Ok(Some(record.credential))
}

/// Only the local CLI constructs a grant, using the machine's authenticated account.
/// A file grant never copies a system vault entry or host-managed secret.
#[cfg(any(unix, windows))]
pub struct McpFileGrant<'a> {
    root: &'a Path,
    key: String,
}

#[cfg(any(unix, windows))]
impl<'a> McpFileGrant<'a> {
    pub fn new(
        root: &'a Path,
        machine: &str,
        workspace: &str,
        user: &str,
        server: &str,
    ) -> Result<Self, &'static str> {
        if [machine, workspace, user, server]
            .iter()
            .any(|s| s.trim().is_empty() || s.trim() != *s)
        {
            return Err("Missing MCP credential identity");
        }
        let key =
            credential_key(machine, workspace, user, server).map_err(|_| "Invalid MCP identity")?;
        Ok(Self { root, key })
    }

    pub fn ensure_file_store() -> Result<(), &'static str> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            #[cfg(target_os = "linux")]
            let helper = "/usr/bin/secret-tool";
            #[cfg(target_os = "macos")]
            let helper = "/usr/bin/security";
            if !absent(Path::new(helper)).unwrap_or(false) {
                return Err("Use Settings → MCP to manage the system vault on this machine");
            }
            #[cfg(target_os = "linux")]
            if let Some(dir) = lody_env::mcp_credentials_directory()
                && !absent(&dir.join("LODY_MCP_CREDENTIALS")).unwrap_or(false)
            {
                return Err("Manage the mounted LODY_MCP_CREDENTIALS secret on this machine");
            }
        }
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        return Err("Unsupported credential storage platform");
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        Ok(())
    }

    pub fn save_token(&self, url: &str, token: &str) -> Result<(), &'static str> {
        Self::ensure_file_store()?;
        self.persist(url, token)
    }

    pub(crate) fn persist(&self, url: &str, token: &str) -> Result<(), &'static str> {
        let invalid = "Expected an HTTPS MCP URL without credentials, query or fragment";
        let parsed = reqwest::Url::parse(url).map_err(|_| invalid)?;
        if parsed.scheme() != "https"
            || parsed.host().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.fragment().is_some()
            || parsed.query().is_some()
            || url.chars().any(char::is_whitespace)
        {
            return Err(invalid);
        }
        if token.is_empty() || token.len() > 16384 || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("Expected one non-empty bearer token on stdin");
        }
        // Bind the grant to an explicitly supplied destination. A subsequent change
        // to the catalog URL or header references must require a new authorization.
        let target = serde_json::to_string(&Target::Http {
            url,
            authentication: "local",
            bearer_token: None,
            headers: BTreeMap::new(),
        })
        .map_err(|_| invalid)?;
        #[derive(Serialize)]
        struct Record<'a> {
            version: u8,
            slot: &'a str,
            credential: Grant<'a>,
        }
        #[derive(Serialize)]
        struct Grant<'a> {
            target: String,
            settings: Manual<'a>,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Manual<'a> {
            mode: &'static str,
            bearer_token: &'a str,
        }
        let record = Record {
            version: 1,
            slot: &self.key,
            credential: Grant {
                target,
                settings: Manual {
                    mode: "manual",
                    bearer_token: token,
                },
            },
        };
        let bytes =
            Zeroizing::new(serde_json::to_vec(&record).map_err(|_| "Invalid MCP credential")?);
        McpFile::open(self.root, &self.key, true)
            .and_then(|f| f.save(&bytes))
            .map_err(|_| "Unable to save a private MCP credential under auth/mcp")
    }

    /// Always erase a previous local grant, even after installing a vault helper.
    pub fn remove(&self) -> Result<bool, &'static str> {
        match McpFile::open(self.root, &self.key, false).and_then(|f| f.remove()) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err("Unable to remove the local MCP credential"),
        }
    }
}
