//! Pure command-line and environment builders enforcing Drive9 mount security and OS rules.

use cloudfs_core::{
    CloudFsError, CloudFsResult, FsCredential, MountMode, MountProfile, MountRequest,
    RequestedMountMode, VolumeTarget,
};
use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Environment variable passing the regional TiDB Cloud Filesystem URL to `drive9`.
pub const ENV_DRIVE9_SERVER: &str = "DRIVE9_SERVER";
/// Environment variable passing the short-lived scoped token to `drive9` (never via argv).
pub const ENV_DRIVE9_API_KEY: &str = "DRIVE9_API_KEY";

const STRIPPED_AMBIENT_ENV_KEYS: &[&str] = &[
    "DRIVE9_BASE",
    "DRIVE9_CONFIG",
    "DRIVE9_VAULT_TOKEN",
    "DRIVE9_PUBLIC_KEY",
    "DRIVE9_PRIVATE_KEY",
    "TI_FS_TOKEN",
    "TI_REGION_CODE",
];

/// Host OS classification used for deterministic mount-mode negotiation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostOs {
    Linux,
    MacOs,
    Windows,
    Other,
}

impl HostOs {
    /// Returns the compile-time target OS.
    pub const fn current() -> Self {
        if cfg!(target_os = "linux") {
            Self::Linux
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Other
        }
    }
}

/// Fully constructed child-process specification for `drive9` mount/drain/unmount commands.
#[derive(Clone, PartialEq, Eq)]
pub struct MountCommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env_set: BTreeMap<String, String>,
    pub env_remove: Vec<String>,
    pub resolved_mode: MountMode,
}

impl fmt::Debug for MountCommandSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let redacted_env: BTreeMap<&str, &str> = self
            .env_set
            .iter()
            .map(|(k, v)| {
                let display_val = if k == ENV_DRIVE9_API_KEY {
                    "[REDACTED]"
                } else {
                    v.as_str()
                };
                (k.as_str(), display_val)
            })
            .collect();
        f.debug_struct("MountCommandSpec")
            .field("program", &self.program)
            .field("args", &self.args)
            .field("env_set", &redacted_env)
            .field("env_remove", &self.env_remove)
            .field("resolved_mode", &self.resolved_mode)
            .finish()
    }
}

impl MountCommandSpec {
    /// Converts this specification into a configured [`tokio::process::Command`].
    pub fn to_tokio_command(&self) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(&self.program);
        cmd.args(&self.args);
        for key in &self.env_remove {
            cmd.env_remove(key);
        }
        for (key, val) in &self.env_set {
            cmd.env(key, val);
        }
        cmd
    }
}

/// Builds a validated `drive9 mount` command specification for a managed TiDB FS target.
///
/// Security and platform guarantees enforced here:
/// - Rejects non-`TiDbFs` targets, `api.drive9.ai`, and non-HTTPS non-loopback URLs.
/// - Pins the regional server explicitly via `--server` AND isolates `HOME`/`USERPROFILE`
///   to `isolated_home_dir` so an existing user `~/.drive9/config` can never override the
///   target server or receive Lody's scoped token.
/// - Passes tokens strictly via [`ENV_DRIVE9_API_KEY`] — never in `args`.
/// - Keeps both FUSE (`--supervise-foreground`) and WebDAV (`--foreground`) attached to the
///   supervising parent process.
/// - Rejects `--mode=fuse` on Windows and withholds FUSE-only flags (`--durability`, `--profile`,
///   `--local-root`) when mounting in WebDAV/auto non-Linux mode.
pub fn build_mount_command(
    binary: &Path,
    req: &MountRequest,
    credential: &FsCredential,
    isolated_home_dir: &Path,
    host_os: HostOs,
) -> CloudFsResult<MountCommandSpec> {
    req.target.validate()?;
    let VolumeTarget::TiDbFs {
        ref endpoint,
        ref root_prefix,
        ..
    } = req.target
    else {
        return Err(CloudFsError::InvalidTarget {
            reason: "TiDB FS mount requires VolumeTarget::TiDbFs".to_owned(),
        });
    };

    if req.mountpoint.as_os_str().is_empty() {
        return Err(CloudFsError::InvalidArgument {
            reason: "mountpoint must not be empty".to_owned(),
        });
    }
    if isolated_home_dir.as_os_str().is_empty() {
        return Err(CloudFsError::InvalidArgument {
            reason: "isolated_home_dir must not be empty".to_owned(),
        });
    }
    if credential.token.is_empty() {
        return Err(CloudFsError::TokenExpired {
            message: "empty filesystem token supplied for mount".to_owned(),
        });
    }

    let server_url = endpoint.as_str().trim_end_matches('/').to_owned();
    let (resolved_mode, mode_flag) = resolve_mode(req.requested_mode, host_os)?;
    let mut args = vec![
        "mount".to_owned(),
        "--server".to_owned(),
        server_url.clone(),
        format!("--mode={mode_flag}"),
    ];

    if resolved_mode == MountMode::Fuse {
        args.push("--supervise-foreground".to_owned());
        match req.profile {
            MountProfile::ImmediateSync => {
                args.push("--durability=close-sync".to_owned());
            }
            MountProfile::CodingWorkspace => {
                let local_root = req.local_overlay_root.as_ref().ok_or_else(|| {
                    CloudFsError::InvalidArgument {
                        reason: "CodingWorkspace FUSE mount requires local_overlay_root".to_owned(),
                    }
                })?;
                if local_root.as_os_str().is_empty() {
                    return Err(CloudFsError::InvalidArgument {
                        reason: "local_overlay_root must not be empty".to_owned(),
                    });
                }
                args.push("--profile=coding-agent".to_owned());
                args.push("--local-root".to_owned());
                args.push(local_root.to_string_lossy().into_owned());
            }
        }
    } else {
        args.push("--foreground".to_owned());
    }

    let remote_spec = format!(":{}", root_prefix.to_remote_absolute());
    args.push(remote_spec);
    args.push(req.mountpoint.to_string_lossy().into_owned());

    let mut env_set = isolated_home_env(isolated_home_dir, host_os);
    env_set.insert(ENV_DRIVE9_SERVER.to_owned(), server_url);
    env_set.insert(
        ENV_DRIVE9_API_KEY.to_owned(),
        credential.token.expose_secret().to_owned(),
    );

    let env_remove = STRIPPED_AMBIENT_ENV_KEYS
        .iter()
        .map(|k| (*k).to_owned())
        .collect();

    Ok(MountCommandSpec {
        program: binary.to_path_buf(),
        args,
        env_set,
        env_remove,
        resolved_mode,
    })
}

/// Builds a `drive9 mount drain` command specification sharing the mount's isolated home directory.
pub fn build_drain_command(
    binary: &Path,
    mountpoint: &Path,
    timeout: Duration,
    isolated_home_dir: &Path,
    host_os: HostOs,
) -> MountCommandSpec {
    let ms = timeout.as_millis().max(1);
    MountCommandSpec {
        program: binary.to_path_buf(),
        args: vec![
            "mount".to_owned(),
            "drain".to_owned(),
            "--timeout".to_owned(),
            format!("{ms}ms"),
            "--json".to_owned(),
            mountpoint.to_string_lossy().into_owned(),
        ],
        env_set: isolated_home_env(isolated_home_dir, host_os),
        env_remove: STRIPPED_AMBIENT_ENV_KEYS
            .iter()
            .map(|k| (*k).to_owned())
            .collect(),
        resolved_mode: MountMode::Fuse,
    }
}

/// Builds a `drive9 umount` command specification sharing the mount's isolated home directory.
///
/// When `drain_before_stop` is `true`, passes `--require-drain` so a failed drain aborts
/// unmount instead of silently dropping uncommitted writes.
pub fn build_unmount_command(
    binary: &Path,
    mountpoint: &Path,
    drain_before_stop: bool,
    drain_timeout: Duration,
    isolated_home_dir: &Path,
    host_os: HostOs,
) -> MountCommandSpec {
    let mut args = vec!["umount".to_owned()];
    if drain_before_stop {
        let ms = drain_timeout.as_millis().max(1);
        args.push("--drain=true".to_owned());
        args.push("--require-drain".to_owned());
        args.push("--drain-timeout".to_owned());
        args.push(format!("{ms}ms"));
    } else {
        args.push("--drain=false".to_owned());
    }
    args.push(mountpoint.to_string_lossy().into_owned());

    MountCommandSpec {
        program: binary.to_path_buf(),
        args,
        env_set: isolated_home_env(isolated_home_dir, host_os),
        env_remove: STRIPPED_AMBIENT_ENV_KEYS
            .iter()
            .map(|k| (*k).to_owned())
            .collect(),
        resolved_mode: if drain_before_stop {
            MountMode::Fuse
        } else {
            MountMode::WebDav
        },
    }
}

fn isolated_home_env(isolated_home_dir: &Path, host_os: HostOs) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    let home_str = isolated_home_dir.to_string_lossy().into_owned();
    match host_os {
        HostOs::Windows => {
            env.insert("USERPROFILE".to_owned(), home_str.clone());
            env.insert("APPDATA".to_owned(), home_str);
        }
        HostOs::Linux | HostOs::MacOs | HostOs::Other => {
            env.insert("HOME".to_owned(), home_str.clone());
            env.insert(
                "XDG_CONFIG_HOME".to_owned(),
                isolated_home_dir
                    .join(".config")
                    .to_string_lossy()
                    .into_owned(),
            );
            env.insert(
                "XDG_STATE_HOME".to_owned(),
                isolated_home_dir
                    .join(".state")
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
    env
}

fn resolve_mode(
    requested: RequestedMountMode,
    host_os: HostOs,
) -> CloudFsResult<(MountMode, &'static str)> {
    match (requested, host_os) {
        (RequestedMountMode::Fuse, HostOs::Windows) => Err(CloudFsError::Unsupported {
            operation: "mount(fuse)".to_owned(),
            reason: "drive9 FUSE mounts are not supported on Windows; use Auto or WebDav"
                .to_owned(),
        }),
        (RequestedMountMode::Fuse, _) => Ok((MountMode::Fuse, "fuse")),
        (RequestedMountMode::WebDav, _) => Ok((MountMode::WebDav, "webdav")),
        (RequestedMountMode::Auto, HostOs::Linux) => Ok((MountMode::Fuse, "fuse")),
        (RequestedMountMode::Auto, _) => Ok((MountMode::WebDav, "auto")),
    }
}
