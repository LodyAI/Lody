//! Machine KEK custody deep module aligned with `apps/cli/src/lib/e2ee/custody.ts`,
//! `apps/cli/src/lib/e2ee/AGENTS.md:5-19`, and `loro_e2ee::KekCustody`:
//! - Strictly lazy: construction never probes OS keystores or touches disk.
//! - Permanent `CustodyProtection` (`os-keystore` | `file`) fixed via exclusive lock file
//!   on first creation; reopen never re-probes or silently downgrades `OsKeystore` to `File`.
//! - Controlled OS keyring subprocess backend (`stdin` secrets only, 10s bounded timeout,
//!   guaranteed termination) plus injectable [`OsKeyringDriver`] trait.
//! - Owner-only file fallback (`0700` dirs, `0600` files, Unix `O_NOFOLLOW` + symlink rejection).
//! - Non-release [`DeterministicDevCustody`] gated behind `#[cfg(any(test, feature = "dev-custody"))]`
//!   with a compile-time error if `dev-custody` is ever enabled in release builds.

#[cfg(all(feature = "dev-custody", not(debug_assertions), not(test)))]
compile_error!("dev-custody must never be enabled in release builds");

use super::decode_hex_array;
use super::machine_pairing::{MachineKeyProtection, MachineProtection};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead as AesAead, KeyInit as AesKeyInit, Payload as AesPayload},
};
use async_trait::async_trait;
use chacha20poly1305::{XChaCha20Poly1305, XNonce, aead::Payload as ChaChaPayload};
use lody_ports::{PortError, PortErrorKind};
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::str::FromStr;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use thiserror::Error;
use zeroize::Zeroizing;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

/// OS keychain service name matching `apps/cli/src/lib/e2ee/custody.ts:37`.
pub const MACHINE_KEYRING_SERVICE: &str = "Lody E2EE Machine Custody";

/// Provider identifier returned by [`MachineCustody::provider_id`].
pub const MACHINE_CUSTODY_PROVIDER_ID: &str = "machine-kek-custody";

/// Default bounded timeout for OS keyring subprocess helpers (`10s`, `AGENTS.md`).
pub const DEFAULT_KEYRING_TIMEOUT: Duration = Duration::from_secs(10);

const CLI_KEK_WRAPPER_AAD: &[u8] = b"lody-e2ee/cli-kek-wrapper/v1\0";
const MACHINE_SUBKEK_DOMAIN: &[u8] = b"lody-e2ee/machine-subkek/v1\0";
const MACHINE_KEK_WRAP_DOMAIN: &[u8] = b"lody-e2ee/machine-kek-wrap/v1\0";
const MAX_CUSTODY_FILE_BYTES: usize = 8_192;
const MAX_KEYRING_STDIO_BYTES: usize = 16_384;
const LOCK_RETRY_ATTEMPTS: usize = 200;
const LOCK_RETRY_STEP: Duration = Duration::from_millis(25);
const SUBPROCESS_POLL_STEP: Duration = Duration::from_millis(20);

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
// Linux aarch64/m68k/powerpc `O_NOFOLLOW` is octal 0o100000 (0x8000), not hex 0x10000 (which is O_DIRECT).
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

/// Permanent protection mode selected once on first custody initialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CustodyProtection {
    OsKeystore,
    File,
}

impl CustodyProtection {
    /// Canonical persisted selector string (`"os-keystore"` or `"file"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OsKeystore => "os-keystore",
            Self::File => "file",
        }
    }
}

impl fmt::Display for CustodyProtection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for CustodyProtection {
    type Err = MachineKekCustodyError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "os-keystore" => Ok(Self::OsKeystore),
            "file" => Ok(Self::File),
            _ => Err(MachineKekCustodyError::Corrupt(
                "invalid custody protection selector".to_string(),
            )),
        }
    }
}

impl From<CustodyProtection> for MachineKeyProtection {
    fn from(value: CustodyProtection) -> Self {
        match value {
            CustodyProtection::OsKeystore => Self::OsKeystore,
            CustodyProtection::File => Self::File,
        }
    }
}

impl From<MachineKeyProtection> for CustodyProtection {
    fn from(value: MachineKeyProtection) -> Self {
        match value {
            MachineKeyProtection::OsKeystore => Self::OsKeystore,
            MachineKeyProtection::File => Self::File,
        }
    }
}

impl From<CustodyProtection> for MachineProtection {
    fn from(value: CustodyProtection) -> Self {
        match value {
            CustodyProtection::OsKeystore => Self::OsKeystore,
            CustodyProtection::File => Self::File,
        }
    }
}

impl From<MachineProtection> for CustodyProtection {
    fn from(value: MachineProtection) -> Self {
        match value {
            MachineProtection::OsKeystore => Self::OsKeystore,
            MachineProtection::File => Self::File,
        }
    }
}

/// Opaque wrapped DEK blob mirroring `loro_e2ee::WrappedKekBlob`.
#[derive(Clone, PartialEq, Eq)]
pub struct WrappedKekBlob {
    pub provider_id: String,
    pub ciphertext: Vec<u8>,
}

impl fmt::Debug for WrappedKekBlob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WrappedKekBlob")
            .field("provider_id", &self.provider_id)
            .field(
                "ciphertext",
                &format!("[REDACTED; {} bytes]", self.ciphertext.len()),
            )
            .finish()
    }
}

/// Content-free errors returned by [`MachineKekCustody`] and [`OsKeyringDriver`].
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum MachineKekCustodyError {
    #[error("e2ee_not_found")]
    NotFound,
    #[error("e2ee_unwrap_failed: {0}")]
    UnwrapFailed(String),
    #[error("e2ee_permissions: {0}")]
    Permissions(String),
    #[error("e2ee_identity-lost: {0}")]
    IdentityLost(String),
    #[error("e2ee_corrupt: {0}")]
    Corrupt(String),
    #[error("e2ee_unavailable: {0}")]
    Unavailable(String),
    #[error("e2ee_invalid_input: {0}")]
    InvalidInput(String),
    #[error("e2ee_platform: {0}")]
    Platform(String),
    #[error("e2ee_unsupported: {0}")]
    Unsupported(&'static str),
}

impl From<MachineKekCustodyError> for PortError {
    fn from(err: MachineKekCustodyError) -> Self {
        let kind = match &err {
            MachineKekCustodyError::NotFound => PortErrorKind::NotFound,
            MachineKekCustodyError::UnwrapFailed(_) => PortErrorKind::Unauthorized,
            MachineKekCustodyError::Permissions(_) => PortErrorKind::Forbidden,
            MachineKekCustodyError::IdentityLost(_) | MachineKekCustodyError::Corrupt(_) => {
                PortErrorKind::Conflict
            }
            MachineKekCustodyError::Unavailable(_) | MachineKekCustodyError::Platform(_) => {
                PortErrorKind::Unavailable
            }
            MachineKekCustodyError::InvalidInput(_) => PortErrorKind::InvalidInput,
            MachineKekCustodyError::Unsupported(_) => PortErrorKind::CapabilityUnavailable,
        };
        Self::new(kind, err.to_string())
    }
}

/// Machine KEK wrapping contract matching `loro_e2ee::KekCustody`.
#[async_trait]
pub trait MachineKekCustody: Send + Sync {
    fn provider_id(&self) -> &str;

    async fn wrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<WrappedKekBlob, MachineKekCustodyError>;

    async fn unwrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        blob: &WrappedKekBlob,
    ) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError>;

    async fn delete_kek(&self, key_id: &str) -> Result<(), MachineKekCustodyError>;
}

/// Injectable OS keyring driver so tests cover all OsKeystore/fallback/failure paths without OS prompts.
#[async_trait]
pub trait OsKeyringDriver: Send + Sync {
    async fn get_password(
        &self,
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<String>>, MachineKekCustodyError>;

    async fn set_password(
        &self,
        service: &str,
        account: &str,
        secret: &str,
    ) -> Result<(), MachineKekCustodyError>;

    async fn delete_password(
        &self,
        service: &str,
        account: &str,
    ) -> Result<(), MachineKekCustodyError>;
}

/// Production OS keyring driver invoking platform helpers via `stdin` with a bounded timeout.
///
/// Secrets are never placed on process command-line arguments:
/// - macOS: `security -i` (`stdin` commands) / `security find-generic-password` / `delete-generic-password`
/// - Linux: `secret-tool store` (`stdin` secret) / `lookup` / `clear`
/// - Windows: `powershell.exe -NoProfile -NonInteractive -Command -` driving Credential Manager
///   (`CredReadW`/`CredWriteW`/`CredDeleteW`, `stdin` payload) in the `@napi-rs/keyring` layout,
///   reading legacy DPAPI files only as a one-way migration source
#[derive(Debug, Clone)]
pub struct SubprocessOsKeyringDriver {
    timeout: Duration,
    #[cfg(target_os = "macos")]
    keychain: Option<String>,
}

impl Default for SubprocessOsKeyringDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl SubprocessOsKeyringDriver {
    /// Creates a driver with the standard 10-second timeout.
    #[must_use]
    pub const fn new() -> Self {
        Self::with_timeout(DEFAULT_KEYRING_TIMEOUT)
    }

    /// Creates a driver with a custom bounded timeout.
    #[must_use]
    pub const fn with_timeout(timeout: Duration) -> Self {
        Self {
            timeout,
            #[cfg(target_os = "macos")]
            keychain: None,
        }
    }

    /// Scope every macOS operation to an explicit file keychain, including stdin writes.
    #[cfg(target_os = "macos")]
    pub fn with_keychain(path: &Path) -> Result<Self, MachineKekCustodyError> {
        let Some(path) = path
            .to_str()
            .filter(|s| path.is_absolute() && !s.contains('\\'))
        else {
            return Err(MachineKekCustodyError::InvalidInput(
                "invalid keychain path".into(),
            ));
        };
        validate_keyring_arg(path, "keychain path")?;
        Ok(Self {
            keychain: Some(path.to_owned()),
            ..Self::new()
        })
    }

    #[cfg(target_os = "macos")]
    fn security(&self, args: &[&str]) -> Result<SubprocessOutput, MachineKekCustodyError> {
        let mut args = args.to_vec();
        args.extend(self.keychain.as_deref());
        run_subprocess_with_stdin("/usr/bin/security", &args, None, self.timeout)
    }
}

fn validate_keyring_arg(value: &str, field: &str) -> Result<(), MachineKekCustodyError> {
    if value.is_empty()
        || value.len() > 512
        || value
            .bytes()
            .any(|b| b.is_ascii_control() || b == b'"' || b == b'\'')
    {
        return Err(MachineKekCustodyError::InvalidInput(format!(
            "invalid {field} for OS keyring"
        )));
    }
    Ok(())
}

struct SubprocessOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    #[cfg_attr(windows, allow(dead_code))]
    stderr: Vec<u8>,
}

fn read_bounded_pipe(
    pipe: impl Read + Send + 'static,
    limit: usize,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = pipe.take(limit as u64);
        if let Err(_err) = limited.read_to_end(&mut buf) {
            return Vec::new();
        }
        buf
    })
}

fn run_subprocess_with_stdin(
    program: &str,
    args: &[&str],
    stdin_payload: Option<&[u8]>,
    timeout: Duration,
) -> Result<SubprocessOutput, MachineKekCustodyError> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|err| {
        MachineKekCustodyError::Unavailable(format!("failed to spawn OS keyring helper: {err}"))
    })?;

    if let Some(payload) = stdin_payload
        && let Some(mut stdin) = child.stdin.take()
    {
        stdin.write_all(payload).map_err(|err| {
            if let Err(kill_err) = child.kill() {
                return MachineKekCustodyError::Unavailable(format!(
                    "failed to write keyring stdin ({err}) and kill helper ({kill_err})"
                ));
            }
            if let Err(wait_err) = child.wait() {
                return MachineKekCustodyError::Unavailable(format!(
                    "failed to write keyring stdin ({err}) and reap helper ({wait_err})"
                ));
            }
            MachineKekCustodyError::Unavailable(format!("failed to write keyring stdin: {err}"))
        })?;
        drop(stdin);
    }

    let stdout_handle = child
        .stdout
        .take()
        .map(|out| read_bounded_pipe(out, MAX_KEYRING_STDIO_BYTES));
    let stderr_handle = child
        .stderr
        .take()
        .map(|err| read_bounded_pipe(err, MAX_KEYRING_STDIO_BYTES));

    let (done_tx, done_rx) = mpsc::channel::<Result<ExitStatus, std::io::Error>>();
    let (cancel_tx, cancel_rx) = mpsc::channel::<()>();

    let waiter = std::thread::spawn(move || {
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if let Err(_send_err) = done_tx.send(Ok(status)) {
                        return;
                    }
                    return;
                }
                Ok(None) => match cancel_rx.recv_timeout(SUBPROCESS_POLL_STEP) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                        if let Err(_kill_err) = child.kill() {
                            // Process may have exited between try_wait and kill.
                        }
                        if let Err(_wait_err) = child.wait() {
                            // Best-effort zombie reap.
                        }
                        return;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                },
                Err(err) => {
                    if let Err(_send_err) = done_tx.send(Err(err)) {
                        return;
                    }
                    return;
                }
            }
        }
    });

    let status = match done_rx.recv_timeout(timeout) {
        Ok(Ok(status)) => {
            if let Err(_join_err) = waiter.join() {
                return Err(MachineKekCustodyError::Unavailable(
                    "OS keyring helper waiter panicked".to_string(),
                ));
            }
            status
        }
        Ok(Err(err)) => {
            if let Err(_join_err) = waiter.join() {
                return Err(MachineKekCustodyError::Unavailable(
                    "OS keyring helper waiter panicked".to_string(),
                ));
            }
            return Err(MachineKekCustodyError::Unavailable(format!(
                "OS keyring helper wait failed: {err}"
            )));
        }
        Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {
            if let Err(_send_err) = cancel_tx.send(()) {
                // Waiter already exited.
            }
            if let Err(_join_err) = waiter.join() {
                return Err(MachineKekCustodyError::Unavailable(
                    "OS keyring helper timed out and waiter panicked".to_string(),
                ));
            }
            if let Some(handle) = stdout_handle
                && let Err(_join_err) = handle.join()
            {
                return Err(MachineKekCustodyError::Unavailable(
                    "OS keyring helper timed out".to_string(),
                ));
            }
            if let Some(handle) = stderr_handle
                && let Err(_join_err) = handle.join()
            {
                return Err(MachineKekCustodyError::Unavailable(
                    "OS keyring helper timed out".to_string(),
                ));
            }
            return Err(MachineKekCustodyError::Unavailable(
                "OS keyring helper timed out".to_string(),
            ));
        }
    };

    let stdout = match stdout_handle {
        Some(handle) => handle.join().map_err(|_| {
            MachineKekCustodyError::Unavailable("failed joining stdout reader".to_string())
        })?,
        None => Vec::new(),
    };
    let stderr = match stderr_handle {
        Some(handle) => handle.join().map_err(|_| {
            MachineKekCustodyError::Unavailable("failed joining stderr reader".to_string())
        })?,
        None => Vec::new(),
    };

    Ok(SubprocessOutput {
        status,
        stdout,
        stderr,
    })
}

#[async_trait]
impl OsKeyringDriver for SubprocessOsKeyringDriver {
    async fn get_password(
        &self,
        service: &str,
        account: &str,
    ) -> Result<Option<Zeroizing<String>>, MachineKekCustodyError> {
        validate_keyring_arg(service, "service")?;
        validate_keyring_arg(account, "account")?;

        #[cfg(target_os = "macos")]
        {
            let output =
                self.security(&["find-generic-password", "-s", service, "-a", account, "-w"])?;
            if output.status.success() {
                let mut raw = Zeroizing::new(String::from_utf8(output.stdout).map_err(|_| {
                    MachineKekCustodyError::Corrupt(
                        "keychain returned non-UTF-8 secret".to_string(),
                    )
                })?);
                let len = raw.trim_end_matches(['\r', '\n']).len();
                raw.truncate(len);
                return Ok(Some(raw));
            }
            if output.status.code() == Some(44) {
                return Ok(None);
            }
            Err(MachineKekCustodyError::Unavailable(
                "macOS keychain lookup failed".to_string(),
            ))
        }

        #[cfg(target_os = "linux")]
        {
            let output = run_subprocess_with_stdin(
                "secret-tool",
                &["lookup", "service", service, "account", account],
                None,
                self.timeout,
            )?;
            if output.status.success() {
                let raw = String::from_utf8(output.stdout).map_err(|_| {
                    MachineKekCustodyError::Corrupt(
                        "secret-tool returned non-UTF-8 secret".to_string(),
                    )
                })?;
                let trimmed = raw.trim_end_matches(&['\r', '\n'][..]).to_string();
                return Ok(Some(Zeroizing::new(trimmed)));
            }
            if output.status.code() == Some(1) && output.stderr.is_empty() {
                return Ok(None);
            }
            Err(MachineKekCustodyError::Unavailable(
                "Linux Secret Service lookup failed".to_string(),
            ))
        }

        #[cfg(windows)]
        {
            let script =
                Zeroizing::new(windows_credman_script(WindowsCredOp::Get, service, account));
            let output = run_subprocess_with_stdin(
                "powershell.exe",
                &["-NoProfile", "-NonInteractive", "-Command", "-"],
                Some(script.as_bytes()),
                self.timeout,
            )?;
            if output.status.success() {
                return decode_windows_credential_blob(&output.stdout).map(Some);
            }
            if output.status.code() == Some(44) {
                return Ok(None);
            }
            Err(MachineKekCustodyError::Unavailable(
                "Windows Credential Manager lookup failed".to_string(),
            ))
        }

        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        {
            Err(MachineKekCustodyError::Unsupported(
                "OS keyring driver unsupported on this platform",
            ))
        }
    }

    async fn set_password(
        &self,
        service: &str,
        account: &str,
        secret: &str,
    ) -> Result<(), MachineKekCustodyError> {
        validate_keyring_arg(service, "service")?;
        validate_keyring_arg(account, "account")?;
        validate_keyring_arg(secret, "secret")?;

        #[cfg(target_os = "macos")]
        {
            // Add only: overwriting an existing wrapping key would strand its sealed master KEK.
            let target = self
                .keychain
                .as_deref()
                .map(|path| format!(" \"{path}\""))
                .unwrap_or_default();
            let stdin_cmd = Zeroizing::new(format!(
                "add-generic-password -s \"{service}\" -a \"{account}\" -w \"{secret}\"{target}\n"
            ));
            let output = run_subprocess_with_stdin(
                "/usr/bin/security",
                &["-i"],
                Some(stdin_cmd.as_bytes()),
                self.timeout,
            )?;
            if output.status.success() && output.stderr.is_empty() {
                return Ok(());
            }
            Err(MachineKekCustodyError::Unavailable(
                "macOS keychain write failed".to_string(),
            ))
        }

        #[cfg(target_os = "linux")]
        {
            let output = run_subprocess_with_stdin(
                "secret-tool",
                &[
                    "store",
                    &format!("--label={service}"),
                    "service",
                    service,
                    "account",
                    account,
                ],
                Some(secret.as_bytes()),
                self.timeout,
            )?;
            if output.status.success() {
                return Ok(());
            }
            Err(MachineKekCustodyError::Unavailable(
                "Linux Secret Service store failed".to_string(),
            ))
        }

        #[cfg(windows)]
        {
            let script = Zeroizing::new(windows_credman_script(
                WindowsCredOp::Set { secret },
                service,
                account,
            ));
            let output = run_subprocess_with_stdin(
                "powershell.exe",
                &["-NoProfile", "-NonInteractive", "-Command", "-"],
                Some(script.as_bytes()),
                self.timeout,
            )?;
            if output.status.success() {
                return Ok(());
            }
            Err(MachineKekCustodyError::Unavailable(
                "Windows Credential Manager store failed".to_string(),
            ))
        }

        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        {
            Err(MachineKekCustodyError::Unsupported(
                "OS keyring driver unsupported on this platform",
            ))
        }
    }

    async fn delete_password(
        &self,
        service: &str,
        account: &str,
    ) -> Result<(), MachineKekCustodyError> {
        validate_keyring_arg(service, "service")?;
        validate_keyring_arg(account, "account")?;

        #[cfg(target_os = "macos")]
        {
            let output =
                self.security(&["delete-generic-password", "-s", service, "-a", account])?;
            if output.status.success() || output.status.code() == Some(44) {
                return Ok(());
            }
            Err(MachineKekCustodyError::Unavailable(
                "macOS keychain delete failed".to_string(),
            ))
        }

        #[cfg(target_os = "linux")]
        {
            let output = run_subprocess_with_stdin(
                "secret-tool",
                &["clear", "service", service, "account", account],
                None,
                self.timeout,
            )?;
            if output.status.success() {
                return Ok(());
            }
            Err(MachineKekCustodyError::Unavailable(
                "Linux Secret Service delete failed".to_string(),
            ))
        }

        #[cfg(windows)]
        {
            let script = windows_credman_script(WindowsCredOp::Delete, service, account);
            let output = run_subprocess_with_stdin(
                "powershell.exe",
                &["-NoProfile", "-NonInteractive", "-Command", "-"],
                Some(script.as_bytes()),
                self.timeout,
            )?;
            if output.status.success() {
                return Ok(());
            }
            Err(MachineKekCustodyError::Unavailable(
                "Windows Credential Manager delete failed".to_string(),
            ))
        }

        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        {
            Err(MachineKekCustodyError::Unsupported(
                "OS keyring driver unsupported on this platform",
            ))
        }
    }
}

/// Credential Manager target used by keyring-rs (and so `@napi-rs/keyring` in the TS CLI) for
/// `Entry::new(service, account)` without an explicit target.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_credential_target(service: &str, account: &str) -> String {
    format!("{account}.{service}")
}

/// keyring-rs stores Windows passwords as a UTF-16LE blob without a terminator.
#[cfg_attr(not(windows), allow(dead_code))]
fn encode_windows_credential_blob(secret: &str) -> Zeroizing<Vec<u8>> {
    Zeroizing::new(secret.encode_utf16().flat_map(u16::to_le_bytes).collect())
}

/// Decodes the helper's base64 stdout back into the UTF-16LE password.
#[cfg_attr(not(windows), allow(dead_code))]
fn decode_windows_credential_blob(
    stdout: &[u8],
) -> Result<Zeroizing<String>, MachineKekCustodyError> {
    use base64::Engine as _;
    let corrupt = || MachineKekCustodyError::Corrupt("malformed Windows credential blob".into());
    let text = std::str::from_utf8(stdout).map_err(|_| corrupt())?;
    let blob = Zeroizing::new(
        base64::engine::general_purpose::STANDARD
            .decode(text.trim())
            .map_err(|_| corrupt())?,
    );
    if blob.len() % 2 != 0 {
        return Err(corrupt());
    }
    let units: Zeroizing<Vec<u16>> = Zeroizing::new(
        blob.as_chunks::<2>()
            .0
            .iter()
            .map(|&c| u16::from_le_bytes(c))
            .collect(),
    );
    String::from_utf16(&units)
        .map(Zeroizing::new)
        .map_err(|_| corrupt())
}

#[cfg_attr(not(windows), allow(dead_code))]
enum WindowsCredOp<'a> {
    Get,
    Set { secret: &'a str },
    Delete,
}

#[cfg_attr(not(windows), allow(dead_code))]
const WINDOWS_CREDMAN_PRELUDE: &str = r#"$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LodyCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public UInt32 Flags; public UInt32 Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize; public IntPtr CredentialBlob; public UInt32 Persist;
    public UInt32 AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL c, UInt32 flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, UInt32 type, UInt32 flags, out IntPtr c);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, UInt32 type, UInt32 flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr p);
  public static byte[] Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 1168) return null;
      throw new System.ComponentModel.Win32Exception(e);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      if (b.Length > 0) Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
      return b;
    } finally { CredFree(p); }
  }
  public static void Write(string target, string user, byte[] blob) {
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.Persist = 3; c.TargetName = target; c.UserName = user;
    c.CredentialBlobSize = (UInt32)blob.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static void Delete(string target) {
    if (CredDeleteW(target, 1, 0)) return;
    int e = Marshal.GetLastWin32Error();
    if (e != 1168) throw new System.ComponentModel.Win32Exception(e);
  }
}
'@
"#;

/// PowerShell script for one Credential Manager operation. `service`/`account` are pre-validated
/// by [`validate_keyring_arg`] (no quotes or control characters) and the secret travels as base64
/// of its UTF-16LE blob, so no caller value can break out of a single-quoted literal. A miss in
/// Credential Manager falls back to the pre-CredMan DPAPI file and copies it into Credential
/// Manager without touching the file; delete removes both.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_credman_script(op: WindowsCredOp<'_>, service: &str, account: &str) -> String {
    use base64::Engine as _;
    let target = windows_credential_target(service, account);
    let legacy_hash = hex::encode(Sha256::digest(format!("{service}\0{account}").as_bytes()));
    let legacy_path = format!(
        "$legacy = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'Lody', 'e2ee-keyring', '{legacy_hash}.dpapi')\n"
    );
    let body = match op {
        WindowsCredOp::Get => format!(
            concat!(
                "$b = [LodyCred]::Read('{target}')\n",
                "if ($null -eq $b) {{\n",
                "  if (-not (Test-Path -LiteralPath $legacy)) {{ exit 44 }}\n",
                "  $entropy = [Text.Encoding]::UTF8.GetBytes('{service}' + [char]0 + '{account}')\n",
                "  $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($legacy), $entropy, 'CurrentUser')\n",
                "  $b = [Text.Encoding]::Unicode.GetBytes([Text.Encoding]::UTF8.GetString($plain))\n",
                "  [LodyCred]::Write('{target}', '{account}', $b)\n",
                "}}\n",
                "[Console]::Out.Write([Convert]::ToBase64String($b))\n"
            ),
            target = target,
            service = service,
            account = account,
        ),
        WindowsCredOp::Set { secret } => {
            let blob = encode_windows_credential_blob(secret);
            let b64 = Zeroizing::new(base64::engine::general_purpose::STANDARD.encode(&*blob));
            format!(
                "[LodyCred]::Write('{target}', '{account}', [Convert]::FromBase64String('{}'))\n",
                b64.as_str()
            )
        }
        WindowsCredOp::Delete => format!(
            concat!(
                "[LodyCred]::Delete('{target}')\n",
                "if (Test-Path -LiteralPath $legacy) {{ Remove-Item -LiteralPath $legacy -Force }}\n"
            ),
            target = target,
        ),
    };
    format!("{WINDOWS_CREDMAN_PRELUDE}{legacy_path}{body}")
}

/// Owner-only DACL for a newly created custody directory (mode bits do not restrict a Windows
/// DACL), matching TS `windowsAcl(path, create = true)`.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_owner_only_acl_script(dir: &Path) -> String {
    use base64::Engine as _;
    let encoded =
        base64::engine::general_purpose::STANDARD.encode(dir.to_string_lossy().as_bytes());
    format!(
        concat!(
            "$ErrorActionPreference = 'Stop'\n",
            "$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{encoded}'))\n",
            "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User\n",
            "$a = New-Object Security.AccessControl.DirectorySecurity\n",
            "$a.SetOwner($sid)\n",
            "$a.SetAccessRuleProtection($true, $false)\n",
            "$r = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')\n",
            "$a.AddAccessRule($r)\n",
            "Set-Acl -LiteralPath $p -AclObject $a\n"
        ),
        encoded = encoded,
    )
}

/// Configuration for [`MachineCustody`].
#[derive(Clone)]
pub struct MachineCustodyConfig {
    pub directory: PathBuf,
    pub require_os_protection: bool,
    pub remember_keyring: bool,
    pub driver: Arc<dyn OsKeyringDriver>,
}

impl fmt::Debug for MachineCustodyConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MachineCustodyConfig")
            .field("directory", &self.directory)
            .field("require_os_protection", &self.require_os_protection)
            .field("remember_keyring", &self.remember_keyring)
            .finish()
    }
}

impl MachineCustodyConfig {
    /// Creates a production config backed by [`SubprocessOsKeyringDriver`].
    #[must_use]
    pub fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            require_os_protection: false,
            remember_keyring: true,
            driver: Arc::new(SubprocessOsKeyringDriver::new()),
        }
    }
}

#[derive(Clone)]
struct InitializedCustody {
    protection: CustodyProtection,
    master_kek: Zeroizing<[u8; 32]>,
}

/// Disk- and OS-keystore-backed machine KEK custody.
///
/// Construction is strictly lazy: [`MachineCustody::new`] performs zero disk I/O
/// and zero OS keyring calls until the first cryptographic or status operation.
pub struct MachineCustody {
    config: MachineCustodyConfig,
    state: Mutex<Option<InitializedCustody>>,
    keyring_cache: Mutex<Option<Zeroizing<[u8; 32]>>>,
}

impl fmt::Debug for MachineCustody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MachineCustody")
            .field("directory", &self.config.directory)
            .field("require_os_protection", &self.config.require_os_protection)
            .field("cached_protection", &self.cached_protection())
            .finish()
    }
}

impl MachineCustody {
    /// Lazily constructs a [`MachineCustody`] handle without touching disk or OS keystores.
    #[must_use]
    pub fn new(config: MachineCustodyConfig) -> Self {
        Self {
            config,
            state: Mutex::new(None),
            keyring_cache: Mutex::new(None),
        }
    }

    /// Returns the cached protection mode if already initialized, or `None` if still lazy.
    #[must_use]
    pub fn cached_protection(&self) -> Option<CustodyProtection> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|s| s.protection)
    }

    /// Clears the in-memory cached OS keyring wrapping key (for reset/erase flows).
    pub fn clear_cached_keyring(&self) {
        let mut cache = self.keyring_cache.lock().unwrap_or_else(|e| e.into_inner());
        *cache = None;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *state = None;
    }

    /// Ensures the custody directory, permanent protection selector, and master KEK are initialized.
    pub async fn protection(&self) -> Result<CustodyProtection, MachineKekCustodyError> {
        let init = self.ensure_initialized().await?;
        Ok(init.protection)
    }

    fn keyring_account(&self) -> String {
        hex::encode(Sha256::digest(
            self.config.directory.as_os_str().as_encoded_bytes(),
        ))
    }

    fn read_cached_wrapping_key(&self) -> Option<Zeroizing<[u8; 32]>> {
        if !self.config.remember_keyring {
            return None;
        }
        let guard = self.keyring_cache.lock().unwrap_or_else(|e| e.into_inner());
        guard.clone()
    }

    fn store_cached_wrapping_key(&self, key: Zeroizing<[u8; 32]>) {
        if !self.config.remember_keyring {
            return;
        }
        let mut guard = self.keyring_cache.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(key);
    }

    fn read_cached_state(&self) -> Option<InitializedCustody> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.clone()
    }

    fn store_cached_state(&self, init: InitializedCustody) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(init);
    }

    async fn read_or_create_keyring_key(
        &self,
        account: &str,
        allow_create: bool,
    ) -> Result<Option<Zeroizing<[u8; 32]>>, MachineKekCustodyError> {
        if let Some(cached) = self.read_cached_wrapping_key() {
            return Ok(Some(cached));
        }
        let existing = self
            .config
            .driver
            .get_password(MACHINE_KEYRING_SERVICE, account)
            .await?;
        if let Some(secret_hex) = existing {
            let key = decode_hex_secret(&secret_hex)?;
            self.store_cached_wrapping_key(key.clone());
            return Ok(Some(key));
        }
        if !allow_create {
            return Ok(None);
        }

        let fresh = random_32_bytes()?;
        let fresh_hex = Zeroizing::new(hex::encode(fresh.as_ref()));
        self.config
            .driver
            .set_password(MACHINE_KEYRING_SERVICE, account, fresh_hex.as_str())
            .await?;
        let readback = self
            .config
            .driver
            .get_password(MACHINE_KEYRING_SERVICE, account)
            .await?
            .ok_or_else(|| {
                MachineKekCustodyError::Unavailable(
                    "OS keyring readback missing after write".to_string(),
                )
            })?;
        if !ct_eq_bytes(readback.as_bytes(), fresh_hex.as_bytes()) {
            return Err(MachineKekCustodyError::Unavailable(
                "OS keyring readback mismatch".to_string(),
            ));
        }
        self.store_cached_wrapping_key(fresh.clone());
        Ok(Some(fresh))
    }

    async fn ensure_initialized(&self) -> Result<InitializedCustody, MachineKekCustodyError> {
        if let Some(init) = self.read_cached_state() {
            return Ok(init);
        }
        if !self.config.directory.is_absolute() {
            return Err(MachineKekCustodyError::InvalidInput(
                "custody directory must be absolute".to_string(),
            ));
        }

        ensure_owner_directory(&self.config.directory)?;
        let lock_path = self.config.directory.join("selection.lock");
        let _lock = acquire_exclusive_lock_file(&lock_path)?;

        if let Some(init) = self.read_cached_state() {
            return Ok(init);
        }

        let marker_path = self.config.directory.join("protection");
        let kek_path = self.config.directory.join("kek.safe-storage");
        let account = self.keyring_account();

        let existing_marker = match read_private_file(&marker_path, 64) {
            Ok(bytes) => Some(bytes),
            Err(MachineKekCustodyError::NotFound) => None,
            Err(err) => return Err(err),
        };

        let (protection, wrapping_key) = match existing_marker {
            Some(bytes) => {
                let text = std::str::from_utf8(&bytes).map_err(|_| {
                    MachineKekCustodyError::Corrupt(
                        "protection selector is not valid UTF-8".to_string(),
                    )
                })?;
                let protection = CustodyProtection::from_str(text)?;
                let kek_exists = path_exists_nofollow(&kek_path)?;
                if !kek_exists && has_device_or_sealed_originals(&self.config.directory)? {
                    return Err(MachineKekCustodyError::IdentityLost(
                        "missing kek.safe-storage with existing originals".to_string(),
                    ));
                }
                let wrapping_key = match protection {
                    CustodyProtection::File => None,
                    CustodyProtection::OsKeystore => {
                        let key = self
                            .read_or_create_keyring_key(&account, !kek_exists)
                            .await?;
                        match key {
                            Some(k) => Some(k),
                            None => {
                                return Err(MachineKekCustodyError::IdentityLost(
                                    "missing OS keyring entry for existing os-keystore custody"
                                        .to_string(),
                                ));
                            }
                        }
                    }
                };
                (protection, wrapping_key)
            }
            None => {
                if has_non_lock_entries(&self.config.directory)? {
                    return Err(MachineKekCustodyError::IdentityLost(
                        "missing protection selector for existing custody files".to_string(),
                    ));
                }
                let probed = self.read_or_create_keyring_key(&account, true).await;
                let (protection, wrapping_key) = match probed {
                    Ok(Some(key)) => (CustodyProtection::OsKeystore, Some(key)),
                    Ok(None) | Err(_) => {
                        if self.config.require_os_protection {
                            return Err(MachineKekCustodyError::Unavailable(
                                "OS keyring unavailable and require_os_protection is enabled"
                                    .to_string(),
                            ));
                        }
                        (CustodyProtection::File, None)
                    }
                };
                publish_new_private_file(&marker_path, protection.as_str().as_bytes())?;
                (protection, wrapping_key)
            }
        };

        let master_kek = match read_private_file(&kek_path, MAX_CUSTODY_FILE_BYTES) {
            Ok(blob) => unwrap_master_kek(protection, wrapping_key.as_ref(), &blob)?,
            Err(MachineKekCustodyError::NotFound) => {
                if has_device_or_sealed_originals(&self.config.directory)? {
                    return Err(MachineKekCustodyError::IdentityLost(
                        "missing kek.safe-storage with existing originals".to_string(),
                    ));
                }
                let fresh = random_32_bytes()?;
                let encoded = wrap_master_kek(protection, wrapping_key.as_ref(), &fresh)?;
                publish_new_private_file(&kek_path, &encoded)?;
                let readback = read_private_file(&kek_path, MAX_CUSTODY_FILE_BYTES)?;
                unwrap_master_kek(protection, wrapping_key.as_ref(), &readback)?
            }
            Err(err) => return Err(err),
        };

        let init = InitializedCustody {
            protection,
            master_kek,
        };
        self.store_cached_state(init.clone());
        Ok(init)
    }

    fn subkek_path(&self, key_id: &str) -> PathBuf {
        let key_hash = hex::encode(Sha256::digest(key_id.as_bytes()));
        self.config
            .directory
            .join("keks")
            .join(format!("{key_hash}.kek"))
    }
}

#[async_trait]
impl MachineKekCustody for MachineCustody {
    fn provider_id(&self) -> &str {
        MACHINE_CUSTODY_PROVIDER_ID
    }

    async fn wrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<WrappedKekBlob, MachineKekCustodyError> {
        if key_id.is_empty() {
            return Err(MachineKekCustodyError::InvalidInput(
                "key_id must not be empty".to_string(),
            ));
        }
        let init = self.ensure_initialized().await?;
        let keks_dir = self.config.directory.join("keks");
        ensure_owner_directory(&keks_dir)?;
        let subkek_path = self.subkek_path(key_id);
        let subkek_aad = build_subkek_aad(key_id);

        let subkek = match read_private_file(&subkek_path, MAX_CUSTODY_FILE_BYTES) {
            Ok(blob) => unwrap_xchacha_32(&init.master_kek, &subkek_aad, &blob)?,
            Err(MachineKekCustodyError::NotFound) => {
                let fresh = random_32_bytes()?;
                let sealed = wrap_xchacha_32(&init.master_kek, &subkek_aad, &fresh)?;
                publish_new_private_file(&subkek_path, &sealed)?;
                let readback = read_private_file(&subkek_path, MAX_CUSTODY_FILE_BYTES)?;
                unwrap_xchacha_32(&init.master_kek, &subkek_aad, &readback)?
            }
            Err(err) => return Err(err),
        };

        let wrap_aad = build_wrap_aad(key_id, aad);
        let ciphertext = wrap_xchacha_32(&subkek, &wrap_aad, plaintext_dek)?;
        Ok(WrappedKekBlob {
            provider_id: MACHINE_CUSTODY_PROVIDER_ID.to_string(),
            ciphertext,
        })
    }

    async fn unwrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        blob: &WrappedKekBlob,
    ) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
        if key_id.is_empty() {
            return Err(MachineKekCustodyError::InvalidInput(
                "key_id must not be empty".to_string(),
            ));
        }
        if blob.provider_id != MACHINE_CUSTODY_PROVIDER_ID {
            return Err(MachineKekCustodyError::UnwrapFailed(format!(
                "provider mismatch: expected {}, got {}",
                MACHINE_CUSTODY_PROVIDER_ID, blob.provider_id
            )));
        }
        let init = self.ensure_initialized().await?;
        let keks_dir = self.config.directory.join("keks");
        ensure_existing_owner_directory(&keks_dir)?;
        let subkek_path = self.subkek_path(key_id);
        let subkek_aad = build_subkek_aad(key_id);

        let sealed_subkek = read_private_file(&subkek_path, MAX_CUSTODY_FILE_BYTES)?;
        let subkek = unwrap_xchacha_32(&init.master_kek, &subkek_aad, &sealed_subkek)?;

        let wrap_aad = build_wrap_aad(key_id, aad);
        unwrap_xchacha_32(&subkek, &wrap_aad, &blob.ciphertext)
    }

    async fn delete_kek(&self, key_id: &str) -> Result<(), MachineKekCustodyError> {
        if key_id.is_empty() {
            return Err(MachineKekCustodyError::InvalidInput(
                "key_id must not be empty".to_string(),
            ));
        }
        if !self.config.directory.is_absolute() {
            return Err(MachineKekCustodyError::InvalidInput(
                "custody directory must be absolute".to_string(),
            ));
        }
        let subkek_path = self.subkek_path(key_id);
        match fs::symlink_metadata(&subkek_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(MachineKekCustodyError::Corrupt(
                        "refusing to delete symlink or non-file subkek".to_string(),
                    ));
                }
                #[cfg(unix)]
                if (meta.permissions().mode() & 0o077) != 0 {
                    return Err(MachineKekCustodyError::Permissions(
                        "subkek file permissions are not owner-only".to_string(),
                    ));
                }
                fs::remove_file(&subkek_path).map_err(|err| {
                    MachineKekCustodyError::Platform(format!("failed to delete subkek: {err}"))
                })?;
                Ok(())
            }
            Err(err) if is_not_found_or_not_dir(&err) => Ok(()),
            Err(err) => Err(MachineKekCustodyError::Platform(format!(
                "failed to inspect subkek: {err}"
            ))),
        }
    }
}

/// Deterministic development/test KEK custody.
///
/// Available strictly in tests or when `--features dev-custody` is enabled in non-release builds.
/// Keys are deterministically derived from `(directory, workspace_id, key_id)`, guaranteeing
/// identical decryption across restarts on the same directory while isolating distinct workspaces.
#[cfg(any(test, feature = "dev-custody"))]
pub struct DeterministicDevCustody {
    directory: PathBuf,
    workspace_id: String,
    deleted_keys: Mutex<std::collections::BTreeSet<String>>,
}

#[cfg(any(test, feature = "dev-custody"))]
impl fmt::Debug for DeterministicDevCustody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeterministicDevCustody")
            .field("directory", &self.directory)
            .field("workspace_id", &self.workspace_id)
            .finish()
    }
}

#[cfg(any(test, feature = "dev-custody"))]
impl DeterministicDevCustody {
    /// Provider identifier for [`DeterministicDevCustody`].
    pub const PROVIDER_ID: &str = "deterministic-dev-custody";

    /// Creates a deterministic dev custody scoped to `(directory, workspace_id)`.
    #[must_use]
    pub fn new(directory: PathBuf, workspace_id: impl Into<String>) -> Self {
        Self {
            directory,
            workspace_id: workspace_id.into(),
            deleted_keys: Mutex::new(std::collections::BTreeSet::new()),
        }
    }

    fn derive_key(&self, key_id: &str) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
        if self.workspace_id.is_empty() || key_id.is_empty() {
            return Err(MachineKekCustodyError::InvalidInput(
                "workspace_id and key_id must not be empty".to_string(),
            ));
        }
        let dir_bytes = self.directory.as_os_str().as_encoded_bytes();
        let mut h = Sha256::new();
        h.update(b"lody-e2ee/deterministic-dev-custody/v1\0");
        h.update((dir_bytes.len() as u64).to_be_bytes());
        h.update(dir_bytes);
        h.update((self.workspace_id.len() as u64).to_be_bytes());
        h.update(self.workspace_id.as_bytes());
        h.update((key_id.len() as u64).to_be_bytes());
        h.update(key_id.as_bytes());
        let digest: [u8; 32] = h.finalize().into();
        Ok(Zeroizing::new(digest))
    }

    fn deleted_marker_path(&self, key_id: &str) -> PathBuf {
        let mut h = Sha256::new();
        h.update(b"lody-e2ee/dev-deleted-marker/v1\0");
        h.update((self.workspace_id.len() as u64).to_be_bytes());
        h.update(self.workspace_id.as_bytes());
        h.update((key_id.len() as u64).to_be_bytes());
        h.update(key_id.as_bytes());
        let hash_hex = hex::encode(h.finalize());
        self.directory
            .join(".dev-custody-deleted")
            .join(format!("{hash_hex}.deleted"))
    }
}

#[cfg(any(test, feature = "dev-custody"))]
#[async_trait]
impl MachineKekCustody for DeterministicDevCustody {
    fn provider_id(&self) -> &str {
        Self::PROVIDER_ID
    }

    async fn wrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<WrappedKekBlob, MachineKekCustodyError> {
        {
            let mut deleted = self.deleted_keys.lock().unwrap_or_else(|e| e.into_inner());
            deleted.remove(key_id);
        }
        let marker = self.deleted_marker_path(key_id);
        if marker.exists()
            && let Err(err) = fs::remove_file(&marker)
            && err.kind() != ErrorKind::NotFound
        {
            return Err(MachineKekCustodyError::Platform(format!(
                "failed removing dev-custody delete marker: {err}"
            )));
        }

        let key = self.derive_key(key_id)?;
        let full_aad = build_wrap_aad(key_id, aad);
        let nonce_bytes = random_12_bytes()?;
        let cipher = Aes256Gcm::new_from_slice(key.as_ref())
            .map_err(|_| MachineKekCustodyError::Platform("invalid AES key length".to_string()))?;
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                AesPayload {
                    msg: plaintext_dek.as_slice(),
                    aad: &full_aad,
                },
            )
            .map_err(|_| {
                MachineKekCustodyError::Platform("dev-custody AES-GCM wrap failed".to_string())
            })?;
        let mut blob = Vec::with_capacity(12 + ct.len());
        blob.extend_from_slice(&nonce_bytes);
        blob.extend_from_slice(&ct);
        Ok(WrappedKekBlob {
            provider_id: Self::PROVIDER_ID.to_string(),
            ciphertext: blob,
        })
    }

    async fn unwrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        blob: &WrappedKekBlob,
    ) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
        if blob.provider_id != Self::PROVIDER_ID {
            return Err(MachineKekCustodyError::UnwrapFailed(format!(
                "provider mismatch: expected {}, got {}",
                Self::PROVIDER_ID,
                blob.provider_id
            )));
        }
        {
            let deleted = self.deleted_keys.lock().unwrap_or_else(|e| e.into_inner());
            if deleted.contains(key_id) {
                return Err(MachineKekCustodyError::NotFound);
            }
        }
        if self.deleted_marker_path(key_id).exists() {
            return Err(MachineKekCustodyError::NotFound);
        }
        if blob.ciphertext.len() != 12 + 32 + 16 {
            return Err(MachineKekCustodyError::UnwrapFailed(
                "invalid wrapped dev-custody blob length".to_string(),
            ));
        }
        let key = self.derive_key(key_id)?;
        let full_aad = build_wrap_aad(key_id, aad);
        let cipher = Aes256Gcm::new_from_slice(key.as_ref())
            .map_err(|_| MachineKekCustodyError::Platform("invalid AES key length".to_string()))?;
        let pt = Zeroizing::new(
            cipher
                .decrypt(
                    Nonce::from_slice(&blob.ciphertext[..12]),
                    AesPayload {
                        msg: &blob.ciphertext[12..],
                        aad: &full_aad,
                    },
                )
                .map_err(|_| {
                    MachineKekCustodyError::UnwrapFailed(
                        "dev-custody AEAD authentication failed".to_string(),
                    )
                })?,
        );
        let arr: [u8; 32] = pt.as_slice().try_into().map_err(|_| {
            MachineKekCustodyError::UnwrapFailed("unwrapped DEK is not 32 bytes".to_string())
        })?;
        Ok(Zeroizing::new(arr))
    }

    async fn delete_kek(&self, key_id: &str) -> Result<(), MachineKekCustodyError> {
        let _key = self.derive_key(key_id)?;
        {
            let mut deleted = self.deleted_keys.lock().unwrap_or_else(|e| e.into_inner());
            deleted.insert(key_id.to_string());
        }
        let marker = self.deleted_marker_path(key_id);
        if let Some(parent) = marker.parent() {
            ensure_owner_directory(parent)?;
        }
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&marker)
        {
            Ok(_) => Ok(()),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(()),
            Err(err) => Err(MachineKekCustodyError::Platform(format!(
                "failed recording dev-custody delete marker: {err}"
            ))),
        }
    }
}

fn random_32_bytes() -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
    let mut buf = Zeroizing::new([0u8; 32]);
    getrandom::fill(buf.as_mut()).map_err(|err| {
        MachineKekCustodyError::Unavailable(format!("CSPRNG failed generating KEK: {err}"))
    })?;
    Ok(buf)
}

fn random_12_bytes() -> Result<[u8; 12], MachineKekCustodyError> {
    let mut buf = [0u8; 12];
    getrandom::fill(&mut buf).map_err(|err| {
        MachineKekCustodyError::Unavailable(format!("CSPRNG failed generating nonce: {err}"))
    })?;
    Ok(buf)
}

fn random_24_bytes() -> Result<[u8; 24], MachineKekCustodyError> {
    let mut buf = [0u8; 24];
    getrandom::fill(&mut buf).map_err(|err| {
        MachineKekCustodyError::Unavailable(format!("CSPRNG failed generating nonce: {err}"))
    })?;
    Ok(buf)
}

fn ct_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn decode_hex_secret(secret_hex: &str) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
    let arr: [u8; 32] = decode_hex_array(secret_hex).map_err(|_| {
        MachineKekCustodyError::Corrupt(
            "OS keyring entry is not 64 lowercase hex chars".to_string(),
        )
    })?;
    Ok(Zeroizing::new(arr))
}

/// Wraps the master KEK in `kek.safe-storage` (`custody.ts:408-460`).
/// - `File`: raw 32-byte KEK
/// - `OsKeystore`: `nonce[12] || tag[16] || ct[32]` AES-256-GCM with `CLI_KEK_WRAPPER_AAD`
fn wrap_master_kek(
    protection: CustodyProtection,
    wrapping_key: Option<&Zeroizing<[u8; 32]>>,
    master_kek: &[u8; 32],
) -> Result<Vec<u8>, MachineKekCustodyError> {
    match protection {
        CustodyProtection::File => Ok(master_kek.to_vec()),
        CustodyProtection::OsKeystore => {
            let key = wrapping_key.ok_or_else(|| {
                MachineKekCustodyError::Unavailable("missing OS keyring wrapping key".to_string())
            })?;
            let nonce = random_12_bytes()?;
            let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| {
                MachineKekCustodyError::Platform("invalid wrapping key".to_string())
            })?;
            let ct_and_tag = cipher
                .encrypt(
                    Nonce::from_slice(&nonce),
                    AesPayload {
                        msg: master_kek.as_slice(),
                        aad: CLI_KEK_WRAPPER_AAD,
                    },
                )
                .map_err(|_| {
                    MachineKekCustodyError::Platform("AES-256-GCM KEK wrap failed".to_string())
                })?;
            if ct_and_tag.len() != 48 {
                return Err(MachineKekCustodyError::Platform(
                    "unexpected AES-256-GCM ciphertext length".to_string(),
                ));
            }
            let mut out = Vec::with_capacity(60);
            out.extend_from_slice(&nonce);
            out.extend_from_slice(&ct_and_tag[32..48]);
            out.extend_from_slice(&ct_and_tag[..32]);
            Ok(out)
        }
    }
}

fn unwrap_master_kek(
    protection: CustodyProtection,
    wrapping_key: Option<&Zeroizing<[u8; 32]>>,
    blob: &[u8],
) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
    match protection {
        CustodyProtection::File => {
            let arr: [u8; 32] = blob.try_into().map_err(|_| {
                MachineKekCustodyError::Corrupt(
                    "file kek.safe-storage must be 32 bytes".to_string(),
                )
            })?;
            Ok(Zeroizing::new(arr))
        }
        CustodyProtection::OsKeystore => {
            if blob.len() != 60 {
                return Err(MachineKekCustodyError::Corrupt(
                    "os-keystore kek.safe-storage must be 60 bytes".to_string(),
                ));
            }
            let key = wrapping_key.ok_or_else(|| {
                MachineKekCustodyError::Unavailable("missing OS keyring wrapping key".to_string())
            })?;
            let nonce = &blob[..12];
            let mut ct_and_tag = Zeroizing::new([0u8; 48]);
            ct_and_tag[..32].copy_from_slice(&blob[28..60]);
            ct_and_tag[32..48].copy_from_slice(&blob[12..28]);
            let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| {
                MachineKekCustodyError::Platform("invalid wrapping key".to_string())
            })?;
            let pt = Zeroizing::new(
                cipher
                    .decrypt(
                        Nonce::from_slice(nonce),
                        AesPayload {
                            msg: ct_and_tag.as_slice(),
                            aad: CLI_KEK_WRAPPER_AAD,
                        },
                    )
                    .map_err(|_| {
                        MachineKekCustodyError::UnwrapFailed(
                            "AES-256-GCM kek.safe-storage authentication failed".to_string(),
                        )
                    })?,
            );
            let arr: [u8; 32] = pt.as_slice().try_into().map_err(|_| {
                MachineKekCustodyError::Corrupt("unwrapped master KEK length != 32".to_string())
            })?;
            Ok(Zeroizing::new(arr))
        }
    }
}

fn build_subkek_aad(key_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(MACHINE_SUBKEK_DOMAIN.len() + key_id.len());
    out.extend_from_slice(MACHINE_SUBKEK_DOMAIN);
    out.extend_from_slice(key_id.as_bytes());
    out
}

fn build_wrap_aad(key_id: &str, aad: &[u8]) -> Vec<u8> {
    let key_bytes = key_id.as_bytes();
    let mut out =
        Vec::with_capacity(MACHINE_KEK_WRAP_DOMAIN.len() + 4 + key_bytes.len() + aad.len());
    out.extend_from_slice(MACHINE_KEK_WRAP_DOMAIN);
    out.extend_from_slice(&(key_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(key_bytes);
    out.extend_from_slice(aad);
    out
}

fn wrap_xchacha_32(
    key: &[u8; 32],
    aad: &[u8],
    plaintext: &[u8; 32],
) -> Result<Vec<u8>, MachineKekCustodyError> {
    let nonce = random_24_bytes()?;
    let cipher = XChaCha20Poly1305::new_from_slice(key)
        .map_err(|_| MachineKekCustodyError::Platform("invalid XChaCha20 key".to_string()))?;
    let ct = cipher
        .encrypt(
            &XNonce::from(nonce),
            ChaChaPayload {
                msg: plaintext.as_slice(),
                aad,
            },
        )
        .map_err(|_| MachineKekCustodyError::Platform("XChaCha20 wrap failed".to_string()))?;
    let mut out = Vec::with_capacity(24 + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn unwrap_xchacha_32(
    key: &[u8; 32],
    aad: &[u8],
    blob: &[u8],
) -> Result<Zeroizing<[u8; 32]>, MachineKekCustodyError> {
    if blob.len() != 24 + 32 + 16 {
        return Err(MachineKekCustodyError::UnwrapFailed(
            "invalid wrapped XChaCha20 blob length".to_string(),
        ));
    }
    let nonce: &[u8; 24] = blob[..24]
        .try_into()
        .map_err(|_| MachineKekCustodyError::UnwrapFailed("bad nonce slice".to_string()))?;
    let cipher = XChaCha20Poly1305::new_from_slice(key)
        .map_err(|_| MachineKekCustodyError::Platform("invalid XChaCha20 key".to_string()))?;
    let pt = Zeroizing::new(
        cipher
            .decrypt(
                &XNonce::from(*nonce),
                ChaChaPayload {
                    msg: &blob[24..],
                    aad,
                },
            )
            .map_err(|_| {
                MachineKekCustodyError::UnwrapFailed(
                    "XChaCha20 AEAD authentication failed".to_string(),
                )
            })?,
    );
    let arr: [u8; 32] = pt.as_slice().try_into().map_err(|_| {
        MachineKekCustodyError::UnwrapFailed("unwrapped key length != 32".to_string())
    })?;
    Ok(Zeroizing::new(arr))
}

fn is_not_found_or_not_dir(err: &std::io::Error) -> bool {
    let base = err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory;
    #[cfg(unix)]
    {
        base || err.raw_os_error() == Some(20)
    }
    #[cfg(not(unix))]
    {
        base
    }
}

fn check_owner_dir_meta(meta: &fs::Metadata) -> Result<(), MachineKekCustodyError> {
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(MachineKekCustodyError::Corrupt(
            "custody directory must not be a symlink".to_string(),
        ));
    }
    #[cfg(unix)]
    if (meta.permissions().mode() & 0o077) != 0 {
        return Err(MachineKekCustodyError::Permissions(
            "custody directory permissions must be owner-only (0700)".to_string(),
        ));
    }
    Ok(())
}

fn ensure_owner_directory(dir: &Path) -> Result<(), MachineKekCustodyError> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => check_owner_dir_meta(&meta),
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                builder.mode(0o700);
            }
            builder.create(dir).map_err(|create_err| {
                MachineKekCustodyError::Platform(format!(
                    "failed to create custody directory: {create_err}"
                ))
            })?;
            #[cfg(unix)]
            {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(
                    |perm_err| {
                        MachineKekCustodyError::Permissions(format!(
                            "failed setting 0700 permissions on custody directory: {perm_err}"
                        ))
                    },
                )?;
            }
            #[cfg(windows)]
            {
                let output = run_subprocess_with_stdin(
                    "powershell.exe",
                    &["-NoProfile", "-NonInteractive", "-Command", "-"],
                    Some(windows_owner_only_acl_script(dir).as_bytes()),
                    DEFAULT_KEYRING_TIMEOUT,
                )?;
                if !output.status.success() {
                    return Err(MachineKekCustodyError::Permissions(
                        "failed to restrict custody directory ACL to the current user".to_string(),
                    ));
                }
            }
            let meta = fs::symlink_metadata(dir).map_err(|stat_err| {
                MachineKekCustodyError::Platform(format!(
                    "failed to stat created custody directory: {stat_err}"
                ))
            })?;
            check_owner_dir_meta(&meta)
        }
        Err(err) => Err(MachineKekCustodyError::Platform(format!(
            "failed to inspect custody directory: {err}"
        ))),
    }
}

fn ensure_existing_owner_directory(dir: &Path) -> Result<(), MachineKekCustodyError> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => check_owner_dir_meta(&meta),
        Err(err) if is_not_found_or_not_dir(&err) => Err(MachineKekCustodyError::NotFound),
        Err(err) => Err(MachineKekCustodyError::Platform(format!(
            "failed to inspect custody directory: {err}"
        ))),
    }
}

struct ExclusiveFileLock {
    file: File,
}

impl Drop for ExclusiveFileLock {
    fn drop(&mut self) {
        if let Err(_err) = self.file.unlock() {
            // File descriptor close also releases the OS flock/LockFileEx handle.
        }
    }
}

fn acquire_exclusive_lock_file(
    lock_path: &Path,
) -> Result<ExclusiveFileLock, MachineKekCustodyError> {
    match fs::symlink_metadata(lock_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(MachineKekCustodyError::Corrupt(
                    "custody lock path must not be a symlink".to_string(),
                ));
            }
            #[cfg(unix)]
            if (meta.permissions().mode() & 0o077) != 0 {
                return Err(MachineKekCustodyError::Permissions(
                    "custody lock file must be owner-only (0600)".to_string(),
                ));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => {
            return Err(MachineKekCustodyError::Platform(format!(
                "failed to inspect custody lock file: {err}"
            )));
        }
    }

    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
        opts.custom_flags(UNIX_O_NOFOLLOW);
    }
    let file = opts.open(lock_path).map_err(|err| {
        MachineKekCustodyError::Platform(format!("failed to open custody lock file: {err}"))
    })?;
    let meta = file.metadata().map_err(|err| {
        MachineKekCustodyError::Platform(format!("failed to stat custody lock file: {err}"))
    })?;
    if !meta.is_file() {
        return Err(MachineKekCustodyError::Corrupt(
            "custody lock file is not a regular file".to_string(),
        ));
    }
    #[cfg(unix)]
    if (meta.permissions().mode() & 0o077) != 0 {
        return Err(MachineKekCustodyError::Permissions(
            "custody lock file permissions must be owner-only (0600)".to_string(),
        ));
    }

    for attempt in 0..LOCK_RETRY_ATTEMPTS {
        match file.try_lock() {
            Ok(()) => return Ok(ExclusiveFileLock { file }),
            Err(fs::TryLockError::WouldBlock) => {
                if attempt + 1 == LOCK_RETRY_ATTEMPTS {
                    return Err(MachineKekCustodyError::Unavailable(
                        "custody initialization lock busy".to_string(),
                    ));
                }
                std::thread::sleep(LOCK_RETRY_STEP);
            }
            Err(fs::TryLockError::Error(err)) => {
                return Err(MachineKekCustodyError::Platform(format!(
                    "custody lock error: {err}"
                )));
            }
        }
    }
    Err(MachineKekCustodyError::Unavailable(
        "custody initialization lock busy".to_string(),
    ))
}

fn path_exists_nofollow(path: &Path) -> Result<bool, MachineKekCustodyError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(MachineKekCustodyError::Corrupt(
                    "custody file must not be a symlink".to_string(),
                ));
            }
            Ok(true)
        }
        Err(err) if is_not_found_or_not_dir(&err) => Ok(false),
        Err(err) => Err(MachineKekCustodyError::Platform(format!(
            "failed to inspect custody path: {err}"
        ))),
    }
}

fn read_private_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, MachineKekCustodyError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(MachineKekCustodyError::Corrupt(
                    "custody file must not be a symlink".to_string(),
                ));
            }
            #[cfg(unix)]
            if (meta.permissions().mode() & 0o077) != 0 {
                return Err(MachineKekCustodyError::Permissions(
                    "custody file permissions must be owner-only (0600)".to_string(),
                ));
            }
        }
        Err(err) if is_not_found_or_not_dir(&err) => return Err(MachineKekCustodyError::NotFound),
        Err(err) => {
            return Err(MachineKekCustodyError::Platform(format!(
                "failed to stat custody file: {err}"
            )));
        }
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(UNIX_O_NOFOLLOW);
    }
    let file = match opts.open(path) {
        Ok(f) => f,
        Err(err) if is_not_found_or_not_dir(&err) => return Err(MachineKekCustodyError::NotFound),
        Err(err) => {
            return Err(MachineKekCustodyError::Corrupt(format!(
                "failed to open custody file: {err}"
            )));
        }
    };
    let meta = file.metadata().map_err(|err| {
        MachineKekCustodyError::Platform(format!("failed to stat open custody file: {err}"))
    })?;
    if !meta.is_file() {
        return Err(MachineKekCustodyError::Corrupt(
            "custody path is not a regular file".to_string(),
        ));
    }
    #[cfg(unix)]
    if (meta.permissions().mode() & 0o077) != 0 {
        return Err(MachineKekCustodyError::Permissions(
            "custody file permissions must be owner-only (0600)".to_string(),
        ));
    }
    if meta.len() == 0 || meta.len() > max_bytes as u64 {
        return Err(MachineKekCustodyError::Corrupt(
            "custody file size out of range".to_string(),
        ));
    }

    let mut out = Vec::new();
    let read_len = file
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|err| {
            MachineKekCustodyError::Platform(format!("failed reading custody file: {err}"))
        })?;
    if read_len == 0 || read_len > max_bytes {
        return Err(MachineKekCustodyError::Corrupt(
            "custody file size out of range".to_string(),
        ));
    }
    Ok(out)
}

fn publish_new_private_file(dest: &Path, bytes: &[u8]) -> Result<(), MachineKekCustodyError> {
    let parent = dest.parent().ok_or_else(|| {
        MachineKekCustodyError::InvalidInput("custody file path missing parent".to_string())
    })?;
    let file_name = dest.file_name().and_then(|n| n.to_str()).ok_or_else(|| {
        MachineKekCustodyError::InvalidInput("invalid custody file name".to_string())
    })?;
    let mut suffix = [0u8; 16];
    getrandom::fill(&mut suffix).map_err(|err| {
        MachineKekCustodyError::Unavailable(format!("CSPRNG failed creating temp file: {err}"))
    })?;
    let tmp_path = parent.join(format!("{file_name}.{}.tmp", hex::encode(suffix)));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path).map_err(|err| {
        MachineKekCustodyError::Platform(format!("failed creating temp custody file: {err}"))
    })?;
    if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        if let Err(cleanup_err) = fs::remove_file(&tmp_path)
            && cleanup_err.kind() != ErrorKind::NotFound
        {
            return Err(MachineKekCustodyError::Platform(format!(
                "failed writing temp file ({err}) and cleanup ({cleanup_err})"
            )));
        }
        return Err(MachineKekCustodyError::Platform(format!(
            "failed writing temp custody file: {err}"
        )));
    }
    drop(file);

    let link_res = fs::hard_link(&tmp_path, dest);
    if let Err(cleanup_err) = fs::remove_file(&tmp_path)
        && cleanup_err.kind() != ErrorKind::NotFound
    {
        return Err(MachineKekCustodyError::Platform(format!(
            "failed cleaning temp custody file: {cleanup_err}"
        )));
    }
    match link_res {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Err(MachineKekCustodyError::Corrupt(
            "custody target file already exists".to_string(),
        )),
        Err(err) => Err(MachineKekCustodyError::Platform(format!(
            "failed publishing custody file: {err}"
        ))),
    }
}

fn is_lock_or_temp_name(name: &str) -> bool {
    name == "selection.lock"
        || name == "selection.sqlite"
        || name == "selection.sqlite-journal"
        || name == "selection.sqlite-wal"
        || name == "selection.sqlite-shm"
        || (name.starts_with("protection.") && name.ends_with(".tmp"))
}

fn has_non_lock_entries(dir: &Path) -> Result<bool, MachineKekCustodyError> {
    let entries = fs::read_dir(dir).map_err(|err| {
        MachineKekCustodyError::Platform(format!("failed reading custody directory: {err}"))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            MachineKekCustodyError::Platform(format!("failed iterating custody directory: {err}"))
        })?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            return Ok(true);
        };
        if !is_lock_or_temp_name(name_str) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn has_device_or_sealed_originals(dir: &Path) -> Result<bool, MachineKekCustodyError> {
    let entries = fs::read_dir(dir).map_err(|err| {
        MachineKekCustodyError::Platform(format!("failed reading custody directory: {err}"))
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| {
            MachineKekCustodyError::Platform(format!("failed iterating custody directory: {err}"))
        })?;
        let name = entry.file_name();
        if let Some(name_str) = name.to_str()
            && (name_str.ends_with(".device")
                || name_str.ends_with(".sealed")
                || name_str == "keks")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::task::{Context, Poll, Waker};

    fn block_on_ready<F: Future>(fut: F) -> F::Output {
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        let mut pinned = std::pin::pin!(fut);
        match pinned.as_mut().poll(&mut cx) {
            Poll::Ready(val) => val,
            Poll::Pending => panic!("unexpected Pending in synchronous unit test future"),
        }
    }

    #[test]
    fn deterministic_dev_custody_persists_across_restarts_and_isolates_workspaces() {
        let nanos = hex::encode(random_12_bytes().expect("rng"));
        let dir = std::env::temp_dir().join(format!("lody-dev-custody-unit-{nanos}"));
        fs::create_dir_all(&dir).expect("mkdir");

        let dek = [0x42u8; 32];
        let aad = b"server|group|device";

        let custody_a1 = DeterministicDevCustody::new(dir.clone(), "ws_alpha");
        let blob_a = block_on_ready(custody_a1.wrap_kek("kek-1", aad, &dek)).expect("wrap");

        let custody_a2 = DeterministicDevCustody::new(dir.clone(), "ws_alpha");
        let unwrapped =
            block_on_ready(custody_a2.unwrap_kek("kek-1", aad, &blob_a)).expect("reopen unwrap");
        assert_eq!(*unwrapped, dek);

        let custody_b = DeterministicDevCustody::new(dir.clone(), "ws_beta");
        assert!(matches!(
            block_on_ready(custody_b.unwrap_kek("kek-1", aad, &blob_a)),
            Err(MachineKekCustodyError::UnwrapFailed(_))
        ));

        let other_dir = std::env::temp_dir().join(format!("lody-dev-custody-unit-other-{nanos}"));
        let custody_other_dir = DeterministicDevCustody::new(other_dir, "ws_alpha");
        assert!(matches!(
            block_on_ready(custody_other_dir.unwrap_kek("kek-1", aad, &blob_a)),
            Err(MachineKekCustodyError::UnwrapFailed(_))
        ));

        block_on_ready(custody_a2.delete_kek("kek-1")).expect("delete");
        assert!(matches!(
            block_on_ready(custody_a2.unwrap_kek("kek-1", aad, &blob_a)),
            Err(MachineKekCustodyError::NotFound)
        ));

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    /// DC-P0-4: the Rust daemon must read and write the exact Windows Credential Manager entry
    /// the TS CLI (`@napi-rs/keyring` → keyring-rs) uses for the same custody account, and keep
    /// the pre-CredMan DPAPI file as a read-only migration source.
    #[test]
    fn os_keyring_entries_match_ts_cli_layout_and_keep_legacy_dpapi_fallback() {
        use base64::Engine as _;
        let account = "0f".repeat(32);
        let secret = "ab".repeat(32);
        assert_eq!(
            windows_credential_target(MACHINE_KEYRING_SERVICE, &account),
            format!("{account}.Lody E2EE Machine Custody")
        );
        let blob = encode_windows_credential_blob("aé");
        assert_eq!(blob.as_slice(), &[0x61, 0x00, 0xe9, 0x00]);
        let stdout = base64::engine::general_purpose::STANDARD
            .encode(encode_windows_credential_blob(&secret).as_slice());
        assert_eq!(
            decode_windows_credential_blob(stdout.as_bytes())
                .unwrap()
                .as_str(),
            secret
        );
        assert!(matches!(
            decode_windows_credential_blob(b"YQ=="),
            Err(MachineKekCustodyError::Corrupt(_))
        ));

        let set = windows_credman_script(
            WindowsCredOp::Set { secret: &secret },
            MACHINE_KEYRING_SERVICE,
            &account,
        );
        assert!(
            !set.contains(&secret),
            "secret must travel only as a UTF-16LE base64 blob"
        );
        assert!(set.contains(&format!(
            "[LodyCred]::Write('{account}.Lody E2EE Machine Custody', '{account}', [Convert]::FromBase64String('{stdout}'))"
        )));

        let legacy_hash = hex::encode(Sha256::digest(
            format!("{MACHINE_KEYRING_SERVICE}\0{account}").as_bytes(),
        ));
        let get = windows_credman_script(WindowsCredOp::Get, MACHINE_KEYRING_SERVICE, &account);
        assert!(get.contains(&format!("'e2ee-keyring', '{legacy_hash}.dpapi'")));
        assert!(get.contains("ProtectedData]::Unprotect"));
        assert!(
            !get.contains("Remove-Item"),
            "lookup must leave the legacy DPAPI file intact"
        );
        let delete =
            windows_credman_script(WindowsCredOp::Delete, MACHINE_KEYRING_SERVICE, &account);
        assert!(delete.contains("Remove-Item -LiteralPath $legacy"));
    }
}
