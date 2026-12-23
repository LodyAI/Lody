use base64::Engine as _;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AutostartPlatform {
    Darwin,
    Linux,
    Windows,
}

impl AutostartPlatform {
    pub fn current() -> PortResult<Self> {
        if cfg!(target_os = "macos") {
            Ok(Self::Darwin)
        } else if cfg!(target_os = "linux") {
            Ok(Self::Linux)
        } else if cfg!(target_os = "windows") {
            Ok(Self::Windows)
        } else {
            Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "Autostart is unavailable on this operating system",
            ))
        }
    }
}

#[derive(Debug, Clone)]
pub struct AutostartTarget {
    pub service: PathBuf,
    pub data_dir: PathBuf,
    pub platform: AutostartPlatform,
    pub home: PathBuf,
    pub systemd_directory: Option<PathBuf>,
    pub system: bool,
    pub system_root: Option<String>,
    pub uid: u32,
}

impl AutostartTarget {
    pub fn for_current_host(service: PathBuf, data_dir: PathBuf) -> PortResult<Self> {
        let platform = AutostartPlatform::current()?;
        let home = lody_env::home_dir().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Unable to resolve home directory for autostart",
            )
        })?;
        #[cfg(unix)]
        let uid = rustix::process::getuid().as_raw();
        #[cfg(not(unix))]
        let uid = 0;
        let system = cfg!(unix) && uid == 0;
        Ok(Self {
            service,
            data_dir,
            platform,
            home,
            systemd_directory: None,
            system,
            system_root: None,
            uid,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutostartDefinition {
    Launchd {
        id: String,
        name: String,
        system: bool,
        label: String,
        file: PathBuf,
        content: String,
    },
    Systemd {
        id: String,
        name: String,
        system: bool,
        flags: Vec<String>,
        file: PathBuf,
        content: String,
    },
    ScheduledTask {
        id: String,
        name: String,
        marker: String,
        executable: String,
        arguments_text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AutostartRemoval {
    Removed {
        description: String,
        warnings: Vec<String>,
    },
    Absent {
        description: String,
    },
    Preserved {
        description: String,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AutostartInspection {
    Installed {
        description: String,
        path: Option<String>,
    },
    Absent {
        description: String,
        path: Option<String>,
    },
    Modified {
        description: String,
        path: Option<String>,
        reason: String,
    },
}

pub trait AutostartCommandRunner {
    fn run_checked(&self, command: &str, args: &[String]) -> PortResult<String>;
}

pub struct SystemAutostartRunner;

impl AutostartCommandRunner for SystemAutostartRunner {
    fn run_checked(&self, command: &str, args: &[String]) -> PortResult<String> {
        let output = Command::new(command).args(args).output().map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to execute `{command}`: {err}"),
            )
        })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("`{command}` exited with {}: {detail}", output.status),
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn systemd_unit_quote(value: &str) -> String {
    let doubled = value.replace('%', "%%");
    serde_json::to_string(&doubled).unwrap_or_else(|_| format!("\"{doubled}\""))
}

fn ps_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn encode_utf16le_base64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn encoded_powershell_args(script: &str) -> Vec<String> {
    vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-EncodedCommand".to_string(),
        encode_utf16le_base64(script),
    ]
}

fn profile_id(data_dir: &str) -> String {
    let digest = Sha256::digest(data_dir.as_bytes());
    hex::encode(digest)[..12].to_string()
}

/// Computes the exact service definition for `target`, matching TS `autostartDefinition`
/// in `apps/cli/src/commands/daemon-autostart.ts`.
pub fn autostart_definition(target: &AutostartTarget) -> PortResult<AutostartDefinition> {
    let service = target.service.to_string_lossy();
    let data_dir = target.data_dir.to_string_lossy();
    if has_control_chars(&service) || has_control_chars(&data_dir) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Autostart paths cannot contain control characters",
        ));
    }
    let id = profile_id(&data_dir);
    let name = format!("lody-daemon-{id}");
    match target.platform {
        AutostartPlatform::Darwin => {
            let label = format!("ai.lody.{name}");
            let dir = if target.system {
                PathBuf::from("/Library/LaunchDaemons")
            } else {
                target.home.join("Library").join("LaunchAgents")
            };
            let file = dir.join(format!("{label}.plist"));
            let content = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\"><dict>\n\
<key>Label</key><string>{label}</string>\n\
<key>ProgramArguments</key><array><string>{service_xml}</string><string>daemon-runner</string></array>\n\
<key>EnvironmentVariables</key><dict><key>LODY_DATA_DIR</key><string>{data_dir_xml}</string></dict>\n\
<key>RunAtLoad</key><true/>\n\
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n\
<key>ThrottleInterval</key><integer>10</integer>\n\
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string>\n\
</dict></plist>\n",
                service_xml = xml_escape(&service),
                data_dir_xml = xml_escape(&data_dir),
            );
            Ok(AutostartDefinition::Launchd {
                id,
                name,
                system: target.system,
                label,
                file,
                content,
            })
        }
        AutostartPlatform::Linux => {
            let dir = target.systemd_directory.clone().unwrap_or_else(|| {
                if target.system {
                    PathBuf::from("/etc/systemd/system")
                } else {
                    target.home.join(".config").join("systemd").join("user")
                }
            });
            let file = dir.join(format!("{name}.service"));
            let wanted_by = if target.system {
                "multi-user.target"
            } else {
                "default.target"
            };
            let content = format!(
                "[Unit]\nDescription=Lody managed daemon\n[Service]\nType=simple\nExecStart={} daemon-runner\nEnvironment={}\nRestart=on-failure\nRestartSec=10\n[Install]\nWantedBy={wanted_by}\n",
                systemd_unit_quote(&service),
                systemd_unit_quote(&format!("LODY_DATA_DIR={data_dir}")),
            );
            Ok(AutostartDefinition::Systemd {
                id,
                name,
                system: target.system,
                flags: if target.system {
                    Vec::new()
                } else {
                    vec!["--user".to_string()]
                },
                file,
                content,
            })
        }
        AutostartPlatform::Windows => {
            let launch = format!(
                "$env:LODY_DATA_DIR={}; & {} daemon-runner; exit $LASTEXITCODE",
                ps_single_quote(&data_dir),
                ps_single_quote(&service),
            );
            let sys_root = target
                .system_root
                .as_deref()
                .unwrap_or("C:\\Windows")
                .trim_end_matches('\\');
            let executable =
                format!("{sys_root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
            let arguments_text = format!(
                "-NoProfile -NonInteractive -EncodedCommand {}",
                encode_utf16le_base64(&launch)
            );
            Ok(AutostartDefinition::ScheduledTask {
                id: id.clone(),
                name,
                marker: format!("Lody managed daemon {id}"),
                executable,
                arguments_text,
            })
        }
    }
}

pub fn describe_daemon_autostart(target: &AutostartTarget) -> PortResult<String> {
    let def = autostart_definition(target)?;
    Ok(describe_definition(&def))
}

fn describe_definition(def: &AutostartDefinition) -> String {
    match def {
        AutostartDefinition::Launchd { system, file, .. } => format!(
            "launchd {} {}",
            if *system { "daemon" } else { "agent" },
            file.display()
        ),
        AutostartDefinition::Systemd { system, file, .. } => format!(
            "systemd {} unit {}",
            if *system { "system" } else { "user" },
            file.display()
        ),
        AutostartDefinition::ScheduledTask { name, .. } => {
            format!("Windows scheduled task {name}")
        }
    }
}

/// Resolves the fixed binary entry path that boot autostart should register so remote upgrades
/// (`<data_dir>/rust/bin/lody` or a stable symlink like `/usr/local/bin/lody`) take effect after
/// reboot even when `std::env::current_exe()` resolves symlinks to a versioned release directory.
pub fn resolve_autostart_program_path(
    data_dir: &Path,
    argv0: Option<&Path>,
    current_exe: &Path,
) -> PathBuf {
    let bin_name = if cfg!(windows) { "lody.exe" } else { "lody" };
    let managed_bin = data_dir.join("rust").join("bin").join(bin_name);
    let releases_dir = data_dir.join("rust").join("releases");
    if fs::symlink_metadata(&managed_bin).is_ok() {
        let same_target = fs::canonicalize(&managed_bin)
            .ok()
            .zip(fs::canonicalize(current_exe).ok())
            .is_some_and(|(a, b)| a == b);
        let inside_releases = current_exe.starts_with(&releases_dir)
            || fs::canonicalize(current_exe)
                .ok()
                .zip(fs::canonicalize(&releases_dir).ok())
                .is_some_and(|(exe, rel)| exe.starts_with(rel));
        if same_target || inside_releases {
            return managed_bin;
        }
    }
    if let Some(arg0) = argv0
        && arg0.is_absolute()
        && fs::symlink_metadata(arg0).is_ok()
    {
        let same_target = fs::canonicalize(arg0)
            .ok()
            .zip(fs::canonicalize(current_exe).ok())
            .is_some_and(|(a, b)| a == b);
        if same_target {
            return arg0.to_path_buf();
        }
    }
    current_exe.to_path_buf()
}

/// Atomically publishes `content` to `file` without replacing a user-modified or foreign file.
fn publish_owned_file(file: &Path, content: &str) -> PortResult<()> {
    let parent = file.parent().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid autostart path: {}", file.display()),
        )
    })?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder.create(parent).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("create autostart directory {}: {err}", parent.display()),
        )
    })?;

    let tmp_name = format!(
        "{}.{}.tmp",
        file.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("autostart"),
        std::process::id()
    );
    let tmp_path = parent.join(tmp_name);
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _rm = fs::remove_file(&tmp_path);
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("write temporary autostart file: {err}"),
        ));
    }

    let link_res = fs::hard_link(&tmp_path, file);
    let _rm = fs::remove_file(&tmp_path);
    match link_res {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(file).map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("inspect existing autostart file {}: {e}", file.display()),
                )
            })?;
            let existing = if meta.is_file() && !meta.file_type().is_symlink() {
                fs::read_to_string(file).ok()
            } else {
                None
            };
            if existing.as_deref() == Some(content) {
                Ok(())
            } else {
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "Existing service configuration was preserved: {}",
                        file.display()
                    ),
                ))
            }
        }
        Err(err) => Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("install autostart file {}: {err}", file.display()),
        )),
    }
}

pub fn register_daemon_autostart(
    target: &AutostartTarget,
    runner: &dyn AutostartCommandRunner,
) -> PortResult<String> {
    let def = autostart_definition(target)?;
    match def {
        AutostartDefinition::Launchd {
            system,
            file,
            content,
            ..
        } => {
            publish_owned_file(&file, &content)?;
            Ok(format!(
                "{} autostart registered: {}",
                if system { "Boot" } else { "Login" },
                file.display()
            ))
        }
        AutostartDefinition::Systemd {
            system,
            flags,
            file,
            name,
            content,
            ..
        } => {
            let mut show_args = flags.clone();
            show_args.extend(["show", "--property=Version", "--value"].map(str::to_string));
            runner.run_checked("systemctl", &show_args)?;
            publish_owned_file(&file, &content)?;
            let mut reload_args = flags.clone();
            reload_args.push("daemon-reload".to_string());
            runner.run_checked("systemctl", &reload_args)?;
            let mut enable_args = flags;
            enable_args.extend(["enable".to_string(), format!("{name}.service")]);
            runner.run_checked("systemctl", &enable_args)?;
            if system {
                Ok(format!("Boot autostart registered: {}", file.display()))
            } else {
                Ok(format!(
                    "Login autostart registered: {}. Headless persistence after logout requires user lingering.",
                    file.display()
                ))
            }
        }
        AutostartDefinition::ScheduledTask {
            name,
            marker,
            executable,
            arguments_text,
            ..
        } => {
            let script = format!(
                "$ErrorActionPreference='Stop'\n\
$name={}; $marker={}; $exe={}; $argsText={}\n\
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value\n\
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue\n\
if($existing) {{\n\
  $owner=$existing.Principal.UserId\n\
  if($owner -notlike 'S-1-*'){{$owner=([System.Security.Principal.NTAccount]::new($owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value}}\n\
  if($owner -ne $sid -or $existing.Settings.ExecutionTimeLimit -ne 'PT0S' -or $existing.Settings.DisallowStartIfOnBatteries -or $existing.Settings.StopIfGoingOnBatteries){{throw 'Existing scheduled task was preserved'}}\n\
  if($existing.Description -ne $marker -or @($existing.Actions).Count -ne 1 -or $existing.Actions[0].Execute -ne $exe -or $existing.Actions[0].Arguments -ne $argsText){{throw 'Existing scheduled task was preserved'}}\n\
}} else {{\n\
  $action=New-ScheduledTaskAction -Execute $exe -Argument $argsText\n\
  $trigger=New-ScheduledTaskTrigger -AtLogOn -User $sid\n\
  $principal=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited\n\
  $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)\n\
  Register-ScheduledTask -TaskName $name -Description $marker -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null\n\
}}",
                ps_single_quote(&name),
                ps_single_quote(&marker),
                ps_single_quote(&executable),
                ps_single_quote(&arguments_text),
            );
            runner.run_checked(&executable, &encoded_powershell_args(&script))?;
            Ok(format!("Login autostart registered: {name}"))
        }
    }
}

pub fn unregister_daemon_autostart(
    target: &AutostartTarget,
    runner: &dyn AutostartCommandRunner,
) -> PortResult<AutostartRemoval> {
    let def = autostart_definition(target)?;
    let description = describe_definition(&def);
    match def {
        AutostartDefinition::ScheduledTask {
            name,
            marker,
            executable,
            arguments_text,
            ..
        } => {
            let script = format!(
                "$ErrorActionPreference='Stop'\n\
$name={}; $marker={}; $exe={}; $argsText={}\n\
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value\n\
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue\n\
if(-not $existing){{'absent'; exit 0}}\n\
$owner=$existing.Principal.UserId\n\
if($owner -notlike 'S-1-*'){{$owner=([System.Security.Principal.NTAccount]::new($owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value}}\n\
if($owner -ne $sid -or $existing.Description -ne $marker -or @($existing.Actions).Count -ne 1 -or $existing.Actions[0].Execute -ne $exe -or $existing.Actions[0].Arguments -ne $argsText){{'preserved'; exit 0}}\n\
Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue\n\
Unregister-ScheduledTask -TaskName $name -Confirm:$false\n\
'removed'",
                ps_single_quote(&name),
                ps_single_quote(&marker),
                ps_single_quote(&executable),
                ps_single_quote(&arguments_text),
            );
            let outcome = runner
                .run_checked(&executable, &encoded_powershell_args(&script))?
                .trim()
                .to_string();
            match outcome.as_str() {
                "removed" => Ok(AutostartRemoval::Removed {
                    description,
                    warnings: Vec::new(),
                }),
                "absent" => Ok(AutostartRemoval::Absent { description }),
                _ => Ok(AutostartRemoval::Preserved {
                    description,
                    reason: "it was changed or belongs to another account".to_string(),
                }),
            }
        }
        AutostartDefinition::Launchd {
            system,
            label,
            file,
            content,
            ..
        } => {
            if let Some(early) = check_owned_file_for_removal(&file, &content, &description)? {
                return Ok(early);
            }
            let domain = if system {
                "system".to_string()
            } else {
                format!("gui/{}", target.uid)
            };
            let _bootout = runner.run_checked(
                "launchctl",
                &["bootout".to_string(), format!("{domain}/{label}")],
            );
            fs::remove_file(&file).map_err(|err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("remove autostart file {}: {err}", file.display()),
                )
            })?;
            Ok(AutostartRemoval::Removed {
                description,
                warnings: Vec::new(),
            })
        }
        AutostartDefinition::Systemd {
            flags,
            file,
            name,
            content,
            ..
        } => {
            if let Some(early) = check_owned_file_for_removal(&file, &content, &description)? {
                return Ok(early);
            }
            let mut warnings = Vec::new();
            let mut disable_args = flags.clone();
            disable_args.extend([
                "disable".to_string(),
                "--now".to_string(),
                format!("{name}.service"),
            ]);
            if runner.run_checked("systemctl", &disable_args).is_err() {
                warnings.push(format!("`systemctl {}` failed", disable_args.join(" ")));
            }
            fs::remove_file(&file).map_err(|err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("remove autostart file {}: {err}", file.display()),
                )
            })?;
            let mut reload_args = flags;
            reload_args.push("daemon-reload".to_string());
            if runner.run_checked("systemctl", &reload_args).is_err() {
                warnings.push(format!("`systemctl {}` failed", reload_args.join(" ")));
            }
            Ok(AutostartRemoval::Removed {
                description,
                warnings,
            })
        }
    }
}

pub fn inspect_daemon_autostart(
    target: &AutostartTarget,
    runner: &dyn AutostartCommandRunner,
) -> PortResult<AutostartInspection> {
    let def = autostart_definition(target)?;
    let description = describe_definition(&def);
    match def {
        AutostartDefinition::Launchd { file, content, .. }
        | AutostartDefinition::Systemd { file, content, .. } => {
            let path = Some(file.display().to_string());
            let meta = match fs::symlink_metadata(&file) {
                Ok(m) => m,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(AutostartInspection::Absent { description, path });
                }
                Err(err) => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        format!("inspect {}: {err}", file.display()),
                    ));
                }
            };
            if !meta.is_file()
                || meta.file_type().is_symlink()
                || fs::read_to_string(&file).ok().as_deref() != Some(content.as_str())
            {
                return Ok(AutostartInspection::Modified {
                    description,
                    path,
                    reason: "it was changed after installation".to_string(),
                });
            }
            Ok(AutostartInspection::Installed { description, path })
        }
        AutostartDefinition::ScheduledTask {
            name,
            marker,
            executable,
            arguments_text,
            ..
        } => {
            let script = format!(
                "$ErrorActionPreference='Stop'\n\
$name={}; $marker={}; $exe={}; $argsText={}\n\
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value\n\
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue\n\
if(-not $existing){{'absent'; exit 0}}\n\
$owner=$existing.Principal.UserId\n\
if($owner -notlike 'S-1-*'){{$owner=([System.Security.Principal.NTAccount]::new($owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value}}\n\
if($owner -ne $sid -or $existing.Description -ne $marker -or @($existing.Actions).Count -ne 1 -or $existing.Actions[0].Execute -ne $exe -or $existing.Actions[0].Arguments -ne $argsText){{'modified'; exit 0}}\n\
'installed'",
                ps_single_quote(&name),
                ps_single_quote(&marker),
                ps_single_quote(&executable),
                ps_single_quote(&arguments_text),
            );
            let outcome = runner
                .run_checked(&executable, &encoded_powershell_args(&script))?
                .trim()
                .to_string();
            match outcome.as_str() {
                "installed" => Ok(AutostartInspection::Installed {
                    description,
                    path: Some(name),
                }),
                "absent" => Ok(AutostartInspection::Absent {
                    description,
                    path: Some(name),
                }),
                _ => Ok(AutostartInspection::Modified {
                    description,
                    path: Some(name),
                    reason: "it was changed or belongs to another account".to_string(),
                }),
            }
        }
    }
}

fn check_owned_file_for_removal(
    file: &Path,
    expected_content: &str,
    description: &str,
) -> PortResult<Option<AutostartRemoval>> {
    let meta = match fs::symlink_metadata(file) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some(AutostartRemoval::Absent {
                description: description.to_string(),
            }));
        }
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("inspect {}: {err}", file.display()),
            ));
        }
    };
    if !meta.is_file()
        || meta.file_type().is_symlink()
        || fs::read_to_string(file).ok().as_deref() != Some(expected_content)
    {
        return Ok(Some(AutostartRemoval::Preserved {
            description: description.to_string(),
            reason: "it was changed after installation".to_string(),
        }));
    }
    Ok(None)
}

/// Runs a `lody daemon autostart` / `install` / `uninstall` action and returns
/// `(stdout_line, stderr_warnings)` for the binary entrypoint to print.
pub fn execute_daemon_autostart_command(
    action: crate::DaemonAutostartAction,
    service: PathBuf,
    data_dir: PathBuf,
    json: bool,
) -> PortResult<(String, Vec<String>)> {
    let target = AutostartTarget::for_current_host(service, data_dir)?;
    let runner = SystemAutostartRunner;
    match action {
        crate::DaemonAutostartAction::Install => {
            #[derive(Serialize)]
            struct InstalledOut<'a> {
                status: &'static str,
                message: &'a str,
            }
            let msg = register_daemon_autostart(&target, &runner)?;
            let out = if json {
                serde_json::to_string(&InstalledOut {
                    status: "installed",
                    message: &msg,
                })
                .unwrap_or_default()
            } else {
                msg
            };
            Ok((out, Vec::new()))
        }
        crate::DaemonAutostartAction::Uninstall => {
            let removal = unregister_daemon_autostart(&target, &runner)?;
            if json {
                let out = serde_json::to_string(&removal).unwrap_or_default();
                return Ok((out, Vec::new()));
            }
            match removal {
                AutostartRemoval::Removed {
                    description,
                    warnings,
                } => Ok((format!("Removed {description}"), warnings)),
                AutostartRemoval::Absent { description } => Ok((
                    format!("Autostart not installed ({description})"),
                    Vec::new(),
                )),
                AutostartRemoval::Preserved {
                    description,
                    reason,
                } => Ok((format!("Preserved {description}: {reason}"), Vec::new())),
            }
        }
        crate::DaemonAutostartAction::Status => {
            let status = inspect_daemon_autostart(&target, &runner)?;
            if json {
                let out = serde_json::to_string(&status).unwrap_or_default();
                return Ok((out, Vec::new()));
            }
            let out = match status {
                AutostartInspection::Installed { description, .. } => {
                    format!("Installed: {description}")
                }
                AutostartInspection::Absent { description, .. } => {
                    format!("Not installed ({description})")
                }
                AutostartInspection::Modified {
                    description,
                    reason,
                    ..
                } => format!("Modified: {description} ({reason})"),
            };
            Ok((out, Vec::new()))
        }
    }
}
