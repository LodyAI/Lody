use lody_app::{PortError, PortErrorKind, PortResult};
use std::fs;
use std::io;
use std::path::Path;

pub(super) struct DaemonDataDirLock {
    release_tx: Option<std::sync::mpsc::Sender<()>>,
    holder: Option<std::thread::JoinHandle<()>>,
}

impl DaemonDataDirLock {
    pub(super) fn acquire(data_dir: &Path) -> PortResult<Self> {
        use std::fs::OpenOptions;

        fs::create_dir_all(data_dir).map_err(|e| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to create data_dir {}: {e}", data_dir.display()),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(data_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("failed to chmod 0700 {}: {e}", data_dir.display()),
                )
            })?;
        }

        let lock_path = data_dir.join("app-server.lock");
        let path_owned = lock_path.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<bool, String>>(1);
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        let holder = std::thread::spawn(move || {
            let mut open_opts = OpenOptions::new();
            open_opts
                .create(true)
                .read(true)
                .write(true)
                .truncate(false);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                open_opts.mode(0o600);
            }
            let file = match open_opts.open(&path_owned) {
                Ok(f) => f,
                Err(e) => {
                    if let Err(send_err) = ready_tx.send(Err(e.to_string())) {
                        lody_telemetry::tracing::debug!(error = %send_err, "daemon lock ready send failed");
                    }
                    return;
                }
            };
            let mut lock = fd_lock::RwLock::new(file);
            match lock.try_write() {
                Ok(_guard) => {
                    if ready_tx.send(Ok(true)).is_ok()
                        && let Err(recv_err) = release_rx.recv()
                    {
                        lody_telemetry::tracing::debug!(error = %recv_err, "daemon data_dir lock released");
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if let Err(send_err) = ready_tx.send(Ok(false)) {
                        lody_telemetry::tracing::debug!(error = %send_err, "daemon lock busy send failed");
                    }
                }
                Err(err) => {
                    if let Err(send_err) = ready_tx.send(Err(err.to_string())) {
                        lody_telemetry::tracing::debug!(error = %send_err, "daemon lock err send failed");
                    }
                }
            }
        });

        match ready_rx.recv() {
            Ok(Ok(true)) => Ok(Self {
                release_tx: Some(release_tx),
                holder: Some(holder),
            }),
            Ok(Ok(false)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("daemon lock holder thread panicked");
                }
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "refusing to start lody daemon: data_dir lock {} is already held by another active instance",
                        lock_path.display()
                    ),
                ))
            }
            Ok(Err(msg)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("daemon lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, msg))
            }
            Err(err) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("daemon lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, err.to_string()))
            }
        }
    }
}

impl Drop for DaemonDataDirLock {
    fn drop(&mut self) {
        drop(self.release_tx.take());
        if let Some(handle) = self.holder.take()
            && handle.join().is_err()
        {
            lody_telemetry::tracing::warn!("daemon lock holder thread panicked during drop");
        }
    }
}
