use super::{Connection, local_auth_failure};
use lody_ports::{ControlPlanePort, MachineId, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::OnceLock;
use zeroize::Zeroizing;

#[path = "mcp_mounts_local_rpc.rs"]
pub(crate) mod local_rpc;

#[cfg(any(target_os = "macos", target_os = "linux"))]
const SERVICE: &str = "Lody MCP Authentication";

/// Read-only access to the OS vault used by the TypeScript MCP authentication service.
pub(crate) trait LocalMcpCredentialResolver: Send + Sync {
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure>;
}

/// Read-write access to the same vault, for the local `mcp/authentication` RPC.
/// The caller verifies the requesting account before any write or removal.
pub(crate) trait LocalMcpCredentialStore: LocalMcpCredentialResolver {
    fn write(&self, key: &str, value: &[u8]) -> Result<(), CredentialFailure>;
    /// Removing an absent entry succeeds.
    fn remove(&self, key: &str) -> Result<(), CredentialFailure>;
}

pub(super) struct SystemMcpCredentialResolver<'a> {
    pub(super) account: &'a UserId,
    pub(super) backend: &'a dyn ControlPlanePort,
    pub(super) verified: OnceLock<bool>,
}

impl LocalMcpCredentialResolver for SystemMcpCredentialResolver<'_> {
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        if !self.verified.get_or_init(|| {
            matches!(self.backend.authenticated_user_id(), Ok(Some(owner)) if &owner == self.account)
        }) {
            return Err(CredentialFailure::AccountUnverified);
        }
        system_vault::read(key)
    }
}

/// The OS vault without an account check; callers verify the account first.
#[cfg_attr(
    test,
    allow(
        dead_code,
        reason = "integration tests include this module without the daemon composition"
    )
)]
pub(crate) struct SystemMcpCredentialStore;

impl LocalMcpCredentialResolver for SystemMcpCredentialStore {
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        system_vault::read(key)
    }
}

impl LocalMcpCredentialStore for SystemMcpCredentialStore {
    fn write(&self, key: &str, value: &[u8]) -> Result<(), CredentialFailure> {
        system_vault::write(key, value)
    }

    fn remove(&self, key: &str) -> Result<(), CredentialFailure> {
        system_vault::remove(key)
    }
}

/// The same entries `@napi-rs/keyring` uses: Keychain generic passwords on macOS and
/// Secret Service items on Linux. Secret values never appear on a command line.
#[cfg_attr(
    test,
    allow(
        dead_code,
        reason = "integration tests include this module without the daemon composition"
    )
)]
mod system_vault {
    use super::CredentialFailure;
    use zeroize::Zeroizing;

    #[cfg(target_os = "macos")]
    pub(super) fn read(key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        match security_framework::passwords::get_generic_password(super::SERVICE, key) {
            Ok(value) => Ok(Some(Zeroizing::new(value))),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(_) => Err(CredentialFailure::Unavailable),
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn write(key: &str, value: &[u8]) -> Result<(), CredentialFailure> {
        security_framework::passwords::set_generic_password(super::SERVICE, key, value)
            .map_err(|_| CredentialFailure::Unavailable)
    }

    #[cfg(target_os = "macos")]
    pub(super) fn remove(key: &str) -> Result<(), CredentialFailure> {
        match security_framework::passwords::delete_generic_password(super::SERVICE, key) {
            Ok(()) => Ok(()),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(_) => Err(CredentialFailure::Unavailable),
        }
    }

    #[cfg(target_os = "macos")]
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

    #[cfg(target_os = "linux")]
    const SECRET_TOOL: &str = "/usr/bin/secret-tool";

    /// Run `secret-tool` on the calling blocking thread's Tokio handle.
    #[cfg(target_os = "linux")]
    fn secret_tool(
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> Result<std::process::Output, CredentialFailure> {
        use std::process::Stdio;
        use std::time::Duration;
        use tokio::io::AsyncWriteExt;

        let runtime =
            tokio::runtime::Handle::try_current().map_err(|_| CredentialFailure::Unavailable)?;
        runtime.block_on(async {
            let mut command = tokio::process::Command::new(SECRET_TOOL);
            command
                .args(args)
                .stdin(if stdin.is_some() {
                    Stdio::piped()
                } else {
                    Stdio::null()
                })
                .stderr(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true);
            let run = async {
                let mut child = command.spawn().ok()?;
                if let Some(input) = stdin {
                    let mut pipe = child.stdin.take()?;
                    pipe.write_all(input).await.ok()?;
                    pipe.shutdown().await.ok()?;
                    drop(pipe);
                }
                child.wait_with_output().await.ok()
            };
            tokio::time::timeout(Duration::from_secs(30), run)
                .await
                .ok()
                .flatten()
                .ok_or(CredentialFailure::Unavailable)
        })
    }

    #[cfg(target_os = "linux")]
    pub(super) fn read(key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        let output = secret_tool(
            &["lookup", "service", super::SERVICE, "username", key],
            None,
        )?;
        let raw = Zeroizing::new(output.stdout);
        if output.status.success() {
            return Ok(Some(raw));
        }
        if output.status.code() == Some(1) && output.stderr.is_empty() {
            Ok(None)
        } else {
            Err(CredentialFailure::Unavailable)
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn write(key: &str, value: &[u8]) -> Result<(), CredentialFailure> {
        // Clear every item the TS keyring could have created for this key, then store one
        // item carrying the keyring attribute set so both readers find the same secret.
        remove(key)?;
        let label = format!("{key}@{}:default", super::SERVICE);
        let output = secret_tool(
            &[
                "store",
                "--label",
                &label,
                "service",
                super::SERVICE,
                "username",
                key,
                "target",
                "default",
                "application",
                "rust-keyring",
            ],
            Some(value),
        )?;
        if output.status.success() {
            Ok(())
        } else {
            Err(CredentialFailure::Unavailable)
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn remove(key: &str) -> Result<(), CredentialFailure> {
        let output = secret_tool(&["clear", "service", super::SERVICE, "username", key], None)?;
        // `clear` exits 1 without output when nothing matched.
        if output.status.success() || (output.status.code() == Some(1) && output.stderr.is_empty())
        {
            Ok(())
        } else {
            Err(CredentialFailure::Unavailable)
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    pub(super) fn read(_key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        Err(CredentialFailure::Unavailable)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    pub(super) fn write(_key: &str, _value: &[u8]) -> Result<(), CredentialFailure> {
        Err(CredentialFailure::Unavailable)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    pub(super) fn remove(_key: &str) -> Result<(), CredentialFailure> {
        Err(CredentialFailure::Unavailable)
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
struct StoredCredential {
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
        let key = credential_key(self.machine, self.workspace, self.account, server_id)?;
        let raw = self
            .resolver
            .read(&key)?
            .ok_or(CredentialFailure::Missing)?;
        let record: StoredCredential =
            serde_json::from_slice(&raw).map_err(|_| CredentialFailure::Invalid)?;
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

/// The TS `mcpConnectionIdentity` string a stored credential is bound to.
pub(super) fn stdio_target_json(
    connection: &Connection,
    command: &str,
    args: &[String],
) -> Result<String, CredentialFailure> {
    serde_json::to_string(&Target::Stdio {
        command,
        args,
        env_passthrough: connection.env_passthrough.as_deref(),
        authentication: "local",
        env: shared_refs(&connection.env),
    })
    .map_err(|_| CredentialFailure::Invalid)
}

pub(super) fn stdio_target(
    connection: &Connection,
    command: &str,
    args: &[String],
) -> Result<serde_json::Value, CredentialFailure> {
    serde_json::from_str(&stdio_target_json(connection, command, args)?)
        .map_err(|_| CredentialFailure::Invalid)
}

/// The TS `mcpConnectionIdentity` string a stored credential is bound to.
pub(super) fn http_target_json(
    connection: &Connection,
    url: &str,
) -> Result<String, CredentialFailure> {
    if connection.transport != "http" {
        return Err(CredentialFailure::Invalid);
    }
    serde_json::to_string(&Target::Http {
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

pub(super) fn http_target(
    connection: &Connection,
    url: &str,
) -> Result<serde_json::Value, CredentialFailure> {
    serde_json::from_str(&http_target_json(connection, url)?)
        .map_err(|_| CredentialFailure::Invalid)
}
