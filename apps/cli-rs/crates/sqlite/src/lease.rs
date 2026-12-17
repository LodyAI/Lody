use fd_lock::RwLock;
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, StorageLeaseMode, StorageLeasePort,
};
use lody_telemetry::ResultObserveExt as _;
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

fn join_lock_holder(handle: JoinHandle<()>) {
    if handle.join().is_err() {
        lody_telemetry::tracing::warn!(op = "lease.holder_join", "fd lock holder thread panicked");
    }
}

struct HeldFdLock {
    release_tx: Option<mpsc::Sender<()>>,
    holder_thread: Option<JoinHandle<()>>,
}

impl HeldFdLock {
    fn try_acquire(lock_path: &Path) -> PortResult<Option<Self>> {
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        }
        let path_owned = lock_path.to_path_buf();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<bool, String>>(1);
        let (release_tx, release_rx) = mpsc::channel::<()>();

        let handle = thread::spawn(move || {
            let file = match OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&path_owned)
            {
                Ok(f) => f,
                Err(e) => {
                    ready_tx
                        .send(Err(e.to_string()))
                        .log_trace_if_err("lease.ready_open_err_send");
                    return;
                }
            };
            let mut lock = RwLock::new(file);
            match lock.try_write() {
                Ok(_guard) => {
                    if ready_tx.send(Ok(true)).is_ok() {
                        release_rx.recv().log_trace_if_err("lease.release_recv");
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    ready_tx
                        .send(Ok(false))
                        .log_trace_if_err("lease.ready_would_block_send");
                }
                Err(err) => {
                    ready_tx
                        .send(Err(err.to_string()))
                        .log_trace_if_err("lease.ready_lock_err_send");
                }
            }
        });

        match ready_rx.recv() {
            Ok(Ok(true)) => Ok(Some(Self {
                release_tx: Some(release_tx),
                holder_thread: Some(handle),
            })),
            Ok(Ok(false)) => {
                join_lock_holder(handle);
                Ok(None)
            }
            Ok(Err(msg)) => {
                join_lock_holder(handle);
                Err(PortError::new(PortErrorKind::Unavailable, msg))
            }
            Err(e) => {
                join_lock_holder(handle);
                Err(PortError::new(PortErrorKind::Internal, e.to_string()))
            }
        }
    }

    fn is_currently_locked(lock_path: &Path) -> bool {
        let Ok(file) = File::options().read(true).write(true).open(lock_path) else {
            return false;
        };
        let lock = RwLock::new(file);
        match lock.try_read() {
            Ok(guard) => {
                drop(guard);
                false
            }
            Err(err) => err.kind() == ErrorKind::WouldBlock,
        }
    }
}

impl Drop for HeldFdLock {
    fn drop(&mut self) {
        drop(self.release_tx.take());
        if let Some(handle) = self.holder_thread.take() {
            join_lock_holder(handle);
        }
    }
}

fn online_host_owns_or_requests_lease(online_lock_path: &Path, yield_signal_path: &Path) -> bool {
    if HeldFdLock::is_currently_locked(online_lock_path) {
        return true;
    }
    if yield_signal_path.exists() {
        // `OnlineHost` acquires `online-host.lock` before creating `storage-yield.signal`.
        // Re-check once before removing so a concurrent startup is never mistaken for stale.
        if HeldFdLock::is_currently_locked(online_lock_path) {
            return true;
        }
        fs::remove_file(yield_signal_path).log_debug_if_err("lease.remove_stale_yield_signal");
    }
    false
}

pub struct FileStorageLease {
    mode: StorageLeaseMode,
    online_lock_path: PathBuf,
    yield_signal_path: PathBuf,
    // Release `storage.lock` before `online-host.lock` (LIFO relative to acquisition).
    _storage_guard: HeldFdLock,
    _online_host_guard: Option<HeldFdLock>,
}

impl FileStorageLease {
    pub fn acquire(
        locks_dir: &Path,
        mode: StorageLeaseMode,
        wait_timeout: Duration,
        clock: &dyn ClockPort,
    ) -> PortResult<Self> {
        fs::create_dir_all(locks_dir)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

        let online_lock_path = locks_dir.join("online-host.lock");
        let storage_lock_path = locks_dir.join("storage.lock");
        let yield_signal_path = locks_dir.join("storage-yield.signal");
        let wait_ms = u64::try_from(wait_timeout.as_millis()).unwrap_or(u64::MAX);
        let deadline = clock.now_monotonic_ms().add_ms(wait_ms);

        match mode {
            StorageLeaseMode::OnlineHost => {
                // Retry briefly so a concurrent `StorageOnly::yield_requested()` probe
                // holding a microsecond shared lock on `online-host.lock` never causes a
                // spurious Conflict during OnlineHost startup.
                let probe_grace_deadline = clock.now_monotonic_ms().add_ms(wait_ms.min(25));
                let online_guard = loop {
                    if let Some(guard) = HeldFdLock::try_acquire(&online_lock_path)? {
                        break guard;
                    }
                    if clock.now_monotonic_ms() >= probe_grace_deadline {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "an online lody daemon already holds the host lease",
                        ));
                    }
                    thread::sleep(Duration::from_millis(5));
                };

                fs::write(&yield_signal_path, std::process::id().to_string())
                    .log_debug_if_err("lease.write_yield_signal");

                loop {
                    if let Some(storage_guard) = HeldFdLock::try_acquire(&storage_lock_path)? {
                        fs::remove_file(&yield_signal_path)
                            .log_trace_if_err("lease.remove_yield_signal");
                        return Ok(Self {
                            mode,
                            online_lock_path,
                            yield_signal_path,
                            _online_host_guard: Some(online_guard),
                            _storage_guard: storage_guard,
                        });
                    }
                    if clock.now_monotonic_ms() >= deadline {
                        fs::remove_file(&yield_signal_path)
                            .log_trace_if_err("lease.remove_yield_signal_timeout");
                        return Err(PortError::new(
                            PortErrorKind::Timeout,
                            "timed out waiting for storage-only holder to yield storage lease",
                        ));
                    }
                    thread::sleep(Duration::from_millis(10));
                }
            }
            StorageLeaseMode::StorageOnly => loop {
                if online_host_owns_or_requests_lease(&online_lock_path, &yield_signal_path) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "online lody daemon owns or requested the storage lease",
                    ));
                }
                if let Some(storage_guard) = HeldFdLock::try_acquire(&storage_lock_path)? {
                    if online_host_owns_or_requests_lease(&online_lock_path, &yield_signal_path) {
                        drop(storage_guard);
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "online lody daemon claimed the storage lease during handoff",
                        ));
                    }
                    return Ok(Self {
                        mode,
                        online_lock_path,
                        yield_signal_path,
                        _online_host_guard: None,
                        _storage_guard: storage_guard,
                    });
                }
                if clock.now_monotonic_ms() >= deadline {
                    return Err(PortError::new(
                        PortErrorKind::Timeout,
                        "timed out waiting for local storage lease",
                    ));
                }
                thread::sleep(Duration::from_millis(10));
            },
        }
    }
}

impl StorageLeasePort for FileStorageLease {
    fn mode(&self) -> StorageLeaseMode {
        self.mode
    }

    fn yield_requested(&self) -> bool {
        self.mode == StorageLeaseMode::StorageOnly
            && online_host_owns_or_requests_lease(&self.online_lock_path, &self.yield_signal_path)
    }
}
