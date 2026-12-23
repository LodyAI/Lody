use super::{Connection, local_auth_failure};
use lody_ports::{ControlPlanePort, MachineId, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use zeroize::Zeroizing;

pub(crate) const MCP_AUTH_DIR_NAME: &str = "mcp-auth";

/// Callback for refreshing an expired OAuth credential during mount, returning updated JSON bytes.
pub(crate) type OAuthRefreshFn = std::sync::Arc<
    dyn Fn(
            &std::path::Path,
            &str,
            &[u8],
            &str,
            u64,
        ) -> Result<Zeroizing<Vec<u8>>, CredentialFailure>
        + Send
        + Sync,
>;

/// Read-only access to the local private file store shared with the TypeScript MCP authentication service.
pub(crate) trait LocalMcpCredentialResolver: Send + Sync {
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure>;

    fn refresh_oauth(
        &self,
        _key: &str,
        _raw: &[u8],
        _url: &str,
        _now_ms: u64,
    ) -> Result<Zeroizing<Vec<u8>>, CredentialFailure> {
        Err(CredentialFailure::Expired)
    }
}

pub(super) struct SystemMcpCredentialResolver<'a> {
    pub(super) account: &'a UserId,
    pub(super) backend: &'a dyn ControlPlanePort,
    pub(super) data_dir: Option<PathBuf>,
    pub(super) verified: OnceLock<bool>,
    pub(super) refresh_oauth_fn: Option<&'a OAuthRefreshFn>,
}

impl LocalMcpCredentialResolver for SystemMcpCredentialResolver<'_> {
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        if !self.verified.get_or_init(|| {
            matches!(self.backend.authenticated_user_id(), Ok(Some(owner)) if &owner == self.account)
        }) {
            return Err(CredentialFailure::AccountUnverified);
        }
        let dir = self
            .data_dir
            .as_deref()
            .ok_or(CredentialFailure::Unavailable)?
            .join(MCP_AUTH_DIR_NAME);
        file_vault::read(&dir, key)
    }

    fn refresh_oauth(
        &self,
        key: &str,
        raw: &[u8],
        url: &str,
        now_ms: u64,
    ) -> Result<Zeroizing<Vec<u8>>, CredentialFailure> {
        let Some(refresher) = self.refresh_oauth_fn else {
            return Err(CredentialFailure::Expired);
        };
        let data_dir = self
            .data_dir
            .as_deref()
            .ok_or(CredentialFailure::Unavailable)?;
        refresher(data_dir, key, raw, url, now_ms)
    }
}

/// Test fixture for seeding and inspecting the shared private files without a daemon.
#[cfg(test)]
#[allow(dead_code, reason = "used by the mount integration tests")]
pub(crate) struct SystemMcpCredentialStore {
    root: PathBuf,
}

#[cfg(test)]
#[allow(dead_code, reason = "used by the mount integration tests")]
impl SystemMcpCredentialStore {
    pub(crate) fn from_data_dir(data_dir: &std::path::Path) -> Self {
        Self {
            root: data_dir.join(MCP_AUTH_DIR_NAME),
        }
    }

    pub(crate) fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        file_vault::read(&self.root, key)
    }

    pub(crate) fn write(&self, key: &str, value: &[u8]) -> Result<(), CredentialFailure> {
        file_vault::write(&self.root, key, value)
    }

    pub(crate) fn remove(&self, key: &str) -> Result<(), CredentialFailure> {
        file_vault::remove(&self.root, key)
    }
}

/// Owner-only private file storage shared with the TS CLI (`<LodyDataDir>/mcp-auth/<sha256(key)>.secret`).
#[cfg_attr(
    test,
    allow(
        dead_code,
        reason = "integration tests include this module without the daemon composition"
    )
)]
pub(crate) mod file_vault {
    use super::CredentialFailure;
    use sha2::{Digest, Sha256};
    use std::fs::{self, OpenOptions};
    use std::io::{ErrorKind, Read};
    use std::path::{Path, PathBuf};
    use zeroize::Zeroizing;

    #[cfg(unix)]
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

    const MAX_SECRET_BYTES: usize = 1024 * 1024;

    #[cfg(all(
        unix,
        any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        )
    ))]
    const UNIX_O_NOFOLLOW: i32 = 0x0100;

    #[cfg(all(
        unix,
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "aarch64",
            target_arch = "m68k",
            target_arch = "powerpc",
            target_arch = "powerpc64"
        )
    ))]
    const UNIX_O_NOFOLLOW: i32 = 0o100000;

    #[cfg(all(
        unix,
        any(target_os = "linux", target_os = "android"),
        not(any(
            target_arch = "aarch64",
            target_arch = "m68k",
            target_arch = "powerpc",
            target_arch = "powerpc64"
        ))
    ))]
    const UNIX_O_NOFOLLOW: i32 = 0x20000;

    fn secret_file_name(key: &str) -> String {
        format!("{}.secret", hex::encode(Sha256::digest(key.as_bytes())))
    }

    fn secret_file_path(dir: &Path, key: &str) -> PathBuf {
        dir.join(secret_file_name(key))
    }

    fn is_not_found(err: &std::io::Error) -> bool {
        err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory
    }

    #[cfg_attr(not(unix), allow(unused_variables))]
    fn check_owner_only(meta: &fs::Metadata) -> Result<(), CredentialFailure> {
        #[cfg(unix)]
        {
            if (meta.permissions().mode() & 0o077) != 0
                || meta.uid() != rustix::process::getuid().as_raw()
            {
                return Err(CredentialFailure::Unavailable);
            }
        }
        Ok(())
    }

    fn stat_existing_dir(dir: &Path) -> Result<bool, CredentialFailure> {
        if !dir.is_absolute() {
            return Err(CredentialFailure::Unavailable);
        }
        match fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(CredentialFailure::Unavailable);
                }
                check_owner_only(&meta)?;
                Ok(true)
            }
            Err(err) if is_not_found(&err) => Ok(false),
            Err(_) => Err(CredentialFailure::Unavailable),
        }
    }

    #[cfg(windows)]
    fn dir_is_empty(dir: &Path) -> Result<bool, CredentialFailure> {
        let mut entries = fs::read_dir(dir).map_err(|_| CredentialFailure::Unavailable)?;
        Ok(entries.next().is_none())
    }

    /// Windows PowerShell DACL script matching TS `buildWindowsOwnerAclScript`:
    /// initializes owner-only DACL when `initialize` is true (newly created or empty directory),
    /// and always verifies no reparse points, matching owner SID, and no foreign Allow ACEs.
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub(crate) fn windows_owner_acl_script(dir: &Path, initialize: bool) -> String {
        use base64::Engine as _;

        let encoded =
            base64::engine::general_purpose::STANDARD.encode(dir.to_string_lossy().as_bytes());
        let set_acl = if initialize {
            concat!(
                "$a = New-Object Security.AccessControl.DirectorySecurity\n",
                "$a.SetOwner($sid)\n",
                "$a.SetAccessRuleProtection($true, $false)\n",
                "$r = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')\n",
                "$a.AddAccessRule($r)\n",
                "Set-Acl -LiteralPath $p -AclObject $a\n",
            )
        } else {
            ""
        };
        format!(
            concat!(
                "$ErrorActionPreference = 'Stop'\n",
                "$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{encoded}'))\n",
                "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User\n",
                "{set_acl}",
                "$paths = @($p) + @(Get-ChildItem -LiteralPath $p -Force | ForEach-Object {{ $_.FullName }})\n",
                "foreach ($path in $paths) {{\n",
                "  if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {{ throw 'link' }}\n",
                "  $a = Get-Acl -LiteralPath $path\n",
                "  if ($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) {{ throw 'owner' }}\n",
                "  foreach ($r in $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {{\n",
                "    if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne $sid.Value) {{ throw 'access' }}\n",
                "  }}\n",
                "}}\n",
            ),
            encoded = encoded,
            set_acl = set_acl,
        )
    }

    #[cfg(windows)]
    fn enforce_windows_owner_acl(dir: &Path, initialize: bool) -> Result<(), CredentialFailure> {
        use base64::Engine as _;
        use std::process::{Command, Stdio};

        let script = windows_owner_acl_script(dir, initialize);
        let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let encoded_command = base64::engine::general_purpose::STANDARD.encode(utf16);
        let status = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand",
                &encoded_command,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| CredentialFailure::Unavailable)?;
        if status.success() {
            Ok(())
        } else {
            Err(CredentialFailure::Unavailable)
        }
    }

    #[cfg(not(windows))]
    fn enforce_windows_owner_acl(_dir: &Path, _initialize: bool) -> Result<(), CredentialFailure> {
        Ok(())
    }

    fn validate_existing_dir(dir: &Path) -> Result<bool, CredentialFailure> {
        if !stat_existing_dir(dir)? {
            return Ok(false);
        }
        enforce_windows_owner_acl(dir, false)?;
        Ok(true)
    }

    fn ensure_private_dir(dir: &Path) -> Result<(), CredentialFailure> {
        #[cfg(unix)]
        use std::os::unix::fs::DirBuilderExt;

        let existed = stat_existing_dir(dir)?;
        if !existed {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                builder.mode(0o700);
            }
            builder
                .create(dir)
                .map_err(|_| CredentialFailure::Unavailable)?;
            #[cfg(unix)]
            {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                    .map_err(|_| CredentialFailure::Unavailable)?;
            }
            if !stat_existing_dir(dir)? {
                return Err(CredentialFailure::Unavailable);
            }
        }
        #[cfg(windows)]
        {
            let initialize = !existed || dir_is_empty(dir)?;
            enforce_windows_owner_acl(dir, initialize)?;
        }
        Ok(())
    }

    pub(crate) fn read(
        dir: &Path,
        key: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        if !validate_existing_dir(dir)? {
            return Ok(None);
        }
        let path = secret_file_path(dir, key);
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(CredentialFailure::Unavailable);
                }
                check_owner_only(&meta)?;
            }
            Err(err) if is_not_found(&err) => return Ok(None),
            Err(_) => return Err(CredentialFailure::Unavailable),
        }

        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            opts.custom_flags(UNIX_O_NOFOLLOW);
        }
        let file = match opts.open(&path) {
            Ok(file) => file,
            Err(err) if is_not_found(&err) => return Ok(None),
            Err(_) => return Err(CredentialFailure::Unavailable),
        };
        let meta = file
            .metadata()
            .map_err(|_| CredentialFailure::Unavailable)?;
        if !meta.is_file() || meta.len() > MAX_SECRET_BYTES as u64 {
            return Err(CredentialFailure::Unavailable);
        }
        check_owner_only(&meta)?;

        let mut raw = Zeroizing::new(Vec::new());
        let read_len = file
            .take(MAX_SECRET_BYTES as u64 + 1)
            .read_to_end(&mut raw)
            .map_err(|_| CredentialFailure::Unavailable)?;
        if read_len > MAX_SECRET_BYTES {
            return Err(CredentialFailure::Unavailable);
        }
        Ok(Some(raw))
    }

    pub(crate) fn write(dir: &Path, key: &str, value: &[u8]) -> Result<(), CredentialFailure> {
        use std::io::Write;

        if value.len() > MAX_SECRET_BYTES {
            return Err(CredentialFailure::Unavailable);
        }
        ensure_private_dir(dir)?;
        let file_name = secret_file_name(key);
        let path = dir.join(&file_name);

        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(CredentialFailure::Unavailable);
                }
                check_owner_only(&meta)?;
            }
            Err(err) if is_not_found(&err) => {}
            Err(_) => return Err(CredentialFailure::Unavailable),
        }

        let tmp_path = dir.join(format!("{file_name}.{}.tmp", uuid::Uuid::new_v4().simple()));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|_| CredentialFailure::Unavailable)?;
        if file
            .write_all(value)
            .and_then(|()| file.sync_all())
            .is_err()
        {
            drop(file);
            if let Err(_cleanup) = fs::remove_file(&tmp_path) {
                // Best-effort temp cleanup on failed write.
            }
            return Err(CredentialFailure::Unavailable);
        }
        drop(file);
        #[cfg(unix)]
        if fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)).is_err() {
            if let Err(_cleanup) = fs::remove_file(&tmp_path) {
                // Best-effort temp cleanup on failed chmod.
            }
            return Err(CredentialFailure::Unavailable);
        }
        if fs::rename(&tmp_path, &path).is_err() {
            if let Err(_cleanup) = fs::remove_file(&tmp_path) {
                // Best-effort temp cleanup on failed rename.
            }
            return Err(CredentialFailure::Unavailable);
        }
        Ok(())
    }

    pub(crate) fn remove(dir: &Path, key: &str) -> Result<(), CredentialFailure> {
        if !validate_existing_dir(dir)? {
            return Ok(());
        }
        let path = secret_file_path(dir, key);
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(CredentialFailure::Unavailable);
                }
                check_owner_only(&meta)?;
            }
            Err(err) if is_not_found(&err) => return Ok(()),
            Err(_) => return Err(CredentialFailure::Unavailable),
        }
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if is_not_found(&err) => Ok(()),
            Err(_) => Err(CredentialFailure::Unavailable),
        }
    }
}

/// Vault key shared with TS: `sha256(JSON.stringify([JSON.stringify([machine, workspace, user]), serverId]))`.
pub(crate) fn credential_key(
    machine: &MachineId,
    workspace: &WorkspaceId,
    account: &UserId,
    server_id: &str,
) -> Result<String, CredentialFailure> {
    let namespace = serde_json::to_string(&[&machine.0, &workspace.0, &account.0])
        .map_err(|_| CredentialFailure::Invalid)?;
    let slot = serde_json::to_vec(&[namespace.as_str(), server_id])
        .map_err(|_| CredentialFailure::Invalid)?;
    Ok(hex::encode(Sha256::digest(slot)))
}

pub(crate) struct LocalAuth<'a> {
    pub(crate) machine: &'a MachineId,
    pub(crate) workspace: &'a WorkspaceId,
    pub(crate) account: &'a UserId,
    pub(crate) now_ms: &'a dyn Fn() -> u64,
    pub(crate) resolver: &'a dyn LocalMcpCredentialResolver,
}

#[derive(Clone, Copy, Debug)]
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredCredential {
    pub(crate) target: String,
    pub(crate) settings: Settings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) client: Option<OAuthClientInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) tokens: Option<OAuthToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) expires_at: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    pub(crate) mode: AuthMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) bearer_token: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) client_secret: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AuthMode {
    Manual,
    OAuth,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct OAuthClientInfo {
    pub(crate) client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) client_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) client_secret_expires_at: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct OAuthToken {
    pub(crate) access_token: String,
    pub(crate) token_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) expires_in: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) issuer: Option<String>,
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
        let key = credential_key(self.machine, self.workspace, self.account, server_id)?;
        let raw = self
            .resolver
            .read(&key)?
            .ok_or(CredentialFailure::Missing)?;
        let mut record: StoredCredential =
            serde_json::from_slice(&raw).map_err(|_| CredentialFailure::Invalid)?;
        let mut stored_target: serde_json::Value =
            serde_json::from_str(&record.target).map_err(|_| CredentialFailure::Invalid)?;
        if let Some(obj) = stored_target.as_object_mut()
            && obj.get("transport").and_then(serde_json::Value::as_str) == Some("stdio")
            && !obj.contains_key("args")
        {
            obj.insert("args".to_string(), serde_json::Value::Array(Vec::new()));
        }
        if &stored_target != target {
            return Err(CredentialFailure::Missing);
        }
        if transport == "stdio" {
            let settings = record.settings;
            return match settings.mode {
                AuthMode::Manual if !settings.env.is_empty() => Ok(Credential::Stdio(settings.env)),
                _ => Err(CredentialFailure::Missing),
            };
        }
        let now_ms = (self.now_ms)();
        if matches!(record.settings.mode, AuthMode::OAuth)
            && record
                .expires_at
                .is_some_and(|expiry| expiry <= (now_ms.saturating_add(30_000)) as f64)
            && record
                .tokens
                .as_ref()
                .and_then(|t| t.refresh_token.as_deref())
                .is_some_and(|rt| !rt.is_empty())
            && let Some(url) = target.get("url").and_then(serde_json::Value::as_str)
            && let Ok(refreshed_raw) = self.resolver.refresh_oauth(&key, &raw, url, now_ms)
            && let Ok(refreshed_record) = serde_json::from_slice::<StoredCredential>(&refreshed_raw)
        {
            record = refreshed_record;
        }
        let settings = record.settings;
        let bearer_token = match settings.mode {
            AuthMode::Manual => settings.bearer_token,
            AuthMode::OAuth => {
                if record
                    .expires_at
                    .is_some_and(|expiry| expiry <= now_ms as f64)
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
