//! Two-file process lease registry (`<token>.json` + `<token>.native.json`) matching
//! `apps/cli/src/agent/profile-process-usage.ts`.

use super::storage::{path_exists_no_follow, read_json_record};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UsageRecord {
    version: u8,
    token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeProof {
    #[serde(skip_serializing_if = "Option::is_none")]
    native_pid: Option<u32>,
    native_exited: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct ProfileStateOnly {
    state: String,
}

pub struct ProfileProcessLease {
    pub token: String,
    record_file: PathBuf,
    proof_file: PathBuf,
    direct_native: bool,
    native_pid: Option<u32>,
    released: bool,
}

impl ProfileProcessLease {
    pub fn record_native_pid(&mut self, pid: u32) {
        self.native_pid = Some(pid);
        let temp = self
            .proof_file
            .with_extension(format!("native.{}.tmp", Uuid::new_v4()));
        let payload = NativeProof {
            native_pid: Some(pid),
            native_exited: false,
        };
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            opts.mode(0o600);
            if let Ok(mut file) = opts.open(&temp)
                && file.write_all(&bytes).is_ok()
                && fs::rename(&temp, &self.proof_file).is_ok()
            {
                return;
            }
            drop(fs::remove_file(&temp));
        }
    }

    pub fn abandon_before_spawn(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        drop(fs::remove_file(&self.record_file));
        drop(fs::remove_file(&self.proof_file));
    }

    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        let proof: Option<NativeProof> = read_json_record(&self.proof_file, "invalid proof")
            .ok()
            .flatten();
        let pid = self
            .native_pid
            .or_else(|| proof.as_ref().and_then(|p| p.native_pid));
        let gone = (self.direct_native && self.native_pid.is_none())
            || proof.as_ref().is_some_and(|p| p.native_exited)
            || pid.is_some_and(|p| !is_pid_alive(p));
        if gone {
            drop(fs::remove_file(&self.record_file));
            drop(fs::remove_file(&self.proof_file));
        }
    }
}

impl Drop for ProfileProcessLease {
    fn drop(&mut self) {
        self.release();
    }
}

/// Checks if an OS process ID is still alive. A PID owned by another user (`EPERM`) counts as alive.
pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(raw_pid) = i32::try_from(pid) else {
            return false;
        };
        let Some(p) = rustix::process::Pid::from_raw(raw_pid) else {
            return false;
        };
        match rustix::process::test_kill_process(p) {
            Ok(()) => true,
            Err(rustix::io::Errno::PERM) => true,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        use sysinfo::{Pid, ProcessesToUpdate, System};
        let mut sys = System::new();
        let target = Pid::from_u32(pid);
        sys.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
        sys.process(target).is_some()
    }
}

/// Reconciles stale process leases under `<profile_dir>/processes/`.
/// Returns `Ok(true)` if no live processes remain, `Ok(false)` if deletion must wait.
pub fn reconcile_profile_processes(profile_dir: &Path) -> PortResult<bool> {
    let dir = profile_dir.join("processes");
    let entries = match fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(true),
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!("read_dir {}: {err}", dir.display()),
            ));
        }
    };
    let mut idle = true;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        if stem.ends_with(".native") || Uuid::parse_str(stem).is_err() {
            continue;
        }
        let record_file = dir.join(&name);
        let proof_file = dir.join(format!("{stem}.native.json"));
        let proof: Option<NativeProof> = read_json_record(&proof_file, "invalid proof")
            .ok()
            .flatten();
        let gone = proof.as_ref().is_some_and(|p| p.native_exited)
            || proof
                .as_ref()
                .and_then(|p| p.native_pid)
                .is_some_and(|pid| !is_pid_alive(pid));
        if gone {
            drop(fs::remove_file(&record_file));
            drop(fs::remove_file(&proof_file));
        } else {
            idle = false;
        }
    }
    Ok(idle)
}

pub fn register_profile_process(
    profile_dir: &Path,
    direct_native: bool,
    cleanup: bool,
    error_subject: &str,
) -> PortResult<ProfileProcessLease> {
    let dir = profile_dir.join("processes");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&dir).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("Invalid {error_subject} process storage: {err}"),
        )
    })?;
    let meta = fs::symlink_metadata(&dir).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("Invalid {error_subject} process storage: {err}"),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("Invalid {error_subject} process storage"),
        ));
    }

    let token = Uuid::new_v4().to_string();
    let record_file = dir.join(format!("{token}.json"));
    let proof_file = dir.join(format!("{token}.native.json"));
    let record_bytes = serde_json::to_vec(&UsageRecord {
        version: 1,
        token: token.clone(),
    })
    .map_err(|err| PortError::new(PortErrorKind::Internal, format!("encode lease: {err}")))?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    opts.open(&record_file)
        .and_then(|mut f| f.write_all(&record_bytes))
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("write lease failed: {err}"),
            )
        })?;

    let check = (|| -> PortResult<()> {
        if !cleanup && path_exists_no_follow(&profile_dir.join("removing.json"))? {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("This {error_subject} was removed; add a new provider"),
            ));
        }
        let state: ProfileStateOnly = read_json_record(
            &profile_dir.join("profile.json"),
            &format!("Invalid {error_subject} metadata"),
        )?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("This {error_subject} has not been authenticated on this machine"),
            )
        })?;
        if state.state == "removed" && !cleanup {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("This {error_subject} was removed; add a new provider"),
            ));
        }
        if state.state != "ready" && !direct_native {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!("Authenticate this {error_subject} before starting a session"),
            ));
        }
        Ok(())
    })();

    if let Err(err) = check {
        drop(fs::remove_file(&record_file));
        return Err(err);
    }

    Ok(ProfileProcessLease {
        token,
        record_file,
        proof_file,
        direct_native,
        native_pid: None,
        released: false,
    })
}
