//! The local agent Host lease shared with the TypeScript CLI and the desktop app.
//!
//! One process per installation may host the local agent runtime. The holder listens on a fixed
//! endpoint and answers every connection with one JSON line naming itself, so the operating system
//! frees the lease when the holder dies. The endpoint, the record and the `<socket>.lock` startup
//! guard must stay in sync with `packages/shared/src/node/local-cli-host-lease.ts`.
//!
//! Rust answers identity only. Its shutdown and upgrade controls stay on the daemon's own control
//! socket, so a peer that sends a Host control request sees the connection close.

use lody_env::{HostEnv, HostLeaseLender};
use lody_ports::{PortError, PortErrorKind, PortResult};
use lody_telemetry::ResultObserveExt as _;
use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use std::thread::JoinHandle;
use std::time::Duration;
use tokio::io::{
    AsyncBufReadExt as _, AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _,
};
use tokio::sync::oneshot;

const PROBE_TIMEOUT: Duration = Duration::from_millis(800);
/// A lender is known to be alive, so a busy one gets longer to answer than a stranger.
const LENDER_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RECORD_BYTES: u64 = 8 * 1024;
const ACCEPT_BACKOFF: Duration = Duration::from_millis(25);
#[cfg(unix)]
const STARTUP_GUARD_STALE: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostMode {
    Daemon,
    Electron,
    Foreground,
}

/// Identity line the holder sends. `runtime` is absent from TypeScript holders.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecord {
    pub version: u32,
    pub instance_id: String,
    pub pid: u32,
    pub mode: HostMode,
    pub started_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
}

impl HostRecord {
    /// A record for this process.
    pub fn current(instance_id: String, mode: HostMode, started_at_ms: i64) -> Self {
        Self {
            version: 1,
            instance_id,
            pid: std::process::id(),
            mode,
            started_at_ms,
            runtime: Some("rust".to_string()),
        }
    }

    /// Whether the holder is a Rust daemon runner, which starting the daemon again may join.
    pub fn is_rust_daemon(&self) -> bool {
        self.mode == HostMode::Daemon && self.runtime.as_deref() == Some("rust")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostEndpoint {
    Unix(PathBuf),
    Tcp(u16),
    Pipe(String),
}

impl HostEndpoint {
    /// The endpoint the TypeScript CLI uses for the same installation.
    ///
    /// Returns `None` on Windows for a server profile's own data directory: the pipe there names
    /// the user, not the directory, and no TypeScript host ever uses such a directory.
    pub fn resolve(env: &HostEnv, data_dir: &Path) -> io::Result<Option<Self>> {
        let namespace = env.platform.namespace();
        #[cfg(windows)]
        {
            if data_dir != env.data_dir {
                return Ok(None);
            }
            Ok(Some(Self::Pipe(env.e2e_host_pipe().unwrap_or_else(|| {
                windows_pipe_name(namespace, &env.windows_host_pipe_identity())
            }))))
        }
        #[cfg(not(windows))]
        {
            if data_dir == env.data_dir
                && let Some(port) = env.e2e_host_port()
            {
                return Ok(Some(Self::Tcp(port)));
            }
            unix_socket_path(data_dir, namespace, env.home_dir.as_deref())
                .map(|path| Some(Self::Unix(path)))
        }
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn windows_pipe_name(namespace: &str, identity: &str) -> String {
    use sha2::{Digest as _, Sha256};
    let digest = hex::encode(Sha256::digest(identity.as_bytes()));
    format!(r"\\.\pipe\{namespace}-agent-host-{}", &digest[..16])
}

#[cfg(unix)]
fn unix_socket_path(
    data_dir: &Path,
    namespace: &str,
    home_dir: Option<&Path>,
) -> io::Result<PathBuf> {
    use crate::socket_paths::{
        MAX_UNIX_SOCKET_PATH_BYTES, path_byte_len, resolve_private_short_socket_dir,
    };
    let run_dir = data_dir.join("run");
    for name in [format!("{namespace}-agent-host.sock"), "h.sock".to_string()] {
        let candidate = run_dir.join(name);
        if path_byte_len(&candidate) <= MAX_UNIX_SOCKET_PATH_BYTES {
            return Ok(candidate);
        }
    }
    let runtime_dir = lody_env::xdg_runtime_dir();
    let temp_dir = std::env::temp_dir();
    resolve_private_short_socket_dir(
        data_dir,
        "h.sock",
        runtime_dir.as_deref(),
        Some(temp_dir.as_path()),
        home_dir,
    )
    .map(|dir| dir.join("h.sock"))
}

/// What one connection attempt to the endpoint showed.
#[derive(Debug, Default)]
struct HostProbe {
    record: Option<HostRecord>,
    access_denied: bool,
    /// Nothing listens there, so a leftover socket file may be replaced.
    unowned: bool,
}

/// The Host lease, held until dropped, or proof that the launching process holds it.
#[derive(Debug)]
pub struct HostLease {
    listener: Option<ListenerThread>,
}

impl HostLease {
    /// Takes the lease, or relies on `lender` when that exact process answers on the endpoint.
    ///
    /// Taking a lease the launcher already holds would make every supervised child refuse to
    /// start, so a verified lender is used as is. A lender that no longer answers lends nothing.
    pub fn acquire(
        endpoint: &HostEndpoint,
        record: HostRecord,
        lender: Option<&HostLeaseLender>,
    ) -> PortResult<Self> {
        if let Some(lender) = lender {
            let holder = probe(endpoint, LENDER_PROBE_TIMEOUT)?.record;
            if holder.is_some_and(|holder| {
                holder.instance_id == lender.instance_id && holder.pid == lender.pid
            }) {
                return Ok(Self { listener: None });
            }
        }
        #[cfg(unix)]
        let _startup_guard = match endpoint {
            HostEndpoint::Unix(path) => {
                if let Some(run_dir) = path.parent() {
                    crate::socket_paths::ensure_private_dir_entry(run_dir)
                        .map_err(|err| host_error("prepare Host socket directory", err))?;
                }
                match StartupGuard::take(path).map_err(|err| host_error("lock Host socket", err))? {
                    Some(guard) => Some(guard),
                    None => return Err(occupied(&probe(endpoint, PROBE_TIMEOUT)?)),
                }
            }
            _ => None,
        };
        let observed = probe(endpoint, PROBE_TIMEOUT)?;
        if !observed.unowned {
            return Err(occupied(&observed));
        }
        #[cfg(unix)]
        if let HostEndpoint::Unix(path) = endpoint {
            remove_dead_socket(path).map_err(|err| host_error("replace Host socket", err))?;
        }
        match ListenerThread::start(endpoint.clone(), &record) {
            Ok(listener) => Ok(Self {
                listener: Some(listener),
            }),
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                ) =>
            {
                Err(occupied(&probe(endpoint, PROBE_TIMEOUT)?))
            }
            Err(err) => Err(host_error("listen on Host endpoint", err)),
        }
    }

    /// Whether the launching process holds the lease instead of this one.
    pub fn is_borrowed(&self) -> bool {
        self.listener.is_none()
    }
}

/// Returns the current Host, if one answers.
pub fn inspect_host(endpoint: &HostEndpoint) -> PortResult<Option<HostRecord>> {
    Ok(probe(endpoint, PROBE_TIMEOUT)?.record)
}

fn host_error(action: &str, err: io::Error) -> PortError {
    PortError::from_source(PortErrorKind::Unavailable, format!("{action}: {err}"), err)
}

/// The conflict reported when another process holds the lease.
pub fn occupied_by(record: &HostRecord) -> PortError {
    let (owner, action) = match record.mode {
        HostMode::Daemon => ("a Lody daemon", "stop it with `lody daemon stop`"),
        HostMode::Electron => ("the Lody desktop app", "quit the desktop app"),
        HostMode::Foreground => ("a foreground `lody start`", "stop it"),
    };
    PortError::new(
        PortErrorKind::Conflict,
        format!(
            "{owner} (PID {}) already owns the local agent runtime; {action} first",
            record.pid
        ),
    )
}

fn occupied(probe: &HostProbe) -> PortError {
    if let Some(record) = &probe.record {
        return occupied_by(record);
    }
    PortError::new(
        PortErrorKind::Conflict,
        if probe.access_denied {
            "a local agent Host started by another user or with elevated rights owns the local agent runtime"
        } else {
            "another local agent Host owns the local agent runtime"
        },
    )
}

/// Runs `future` on its own thread: callers include both plain threads and async workers, and
/// blocking inside an async worker would panic.
fn block_on_own_thread<T: Send + 'static>(
    future: impl Future<Output = T> + Send + 'static,
) -> io::Result<T> {
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map(|runtime| runtime.block_on(future))
    })
    .join()
    .map_err(|_| io::Error::other("Host lease thread panicked"))?
}

fn probe(endpoint: &HostEndpoint, timeout: Duration) -> PortResult<HostProbe> {
    let endpoint = endpoint.clone();
    block_on_own_thread(async move {
        tokio::time::timeout(timeout, probe_once(&endpoint))
            .await
            .unwrap_or_default()
    })
    .map_err(|err| host_error("inspect Host endpoint", err))
}

async fn probe_once(endpoint: &HostEndpoint) -> HostProbe {
    let connected: io::Result<Box<dyn AsyncRead + Send + Unpin>> = match endpoint {
        #[cfg(unix)]
        HostEndpoint::Unix(path) => tokio::net::UnixStream::connect(path)
            .await
            .map(|stream| Box::new(stream) as _),
        HostEndpoint::Tcp(port) => {
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, *port))
                .await
                .map(|stream| Box::new(stream) as _)
        }
        #[cfg(windows)]
        HostEndpoint::Pipe(name) => crate::named_pipe::connect_named_pipe_client(name)
            .await
            .map(|stream| Box::new(stream) as _),
        #[allow(unreachable_patterns)]
        _ => Err(io::ErrorKind::Unsupported.into()),
    };
    let stream = match connected {
        Ok(stream) => stream,
        Err(err) => {
            return HostProbe {
                record: None,
                access_denied: err.kind() == io::ErrorKind::PermissionDenied,
                unowned: matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ),
            };
        }
    };
    let mut line = Vec::new();
    let read = tokio::io::BufReader::new(stream.take(MAX_RECORD_BYTES))
        .read_until(b'\n', &mut line)
        .await;
    HostProbe {
        record: read
            .ok()
            .and_then(|_| serde_json::from_slice::<HostRecord>(&line).ok())
            .filter(|record| {
                record.version == 1 && record.pid > 0 && !record.instance_id.is_empty()
            }),
        ..HostProbe::default()
    }
}

/// `<socket>.lock`, held only while one starter checks for and binds the socket. Removing a dead
/// socket is otherwise a race in which two starters can each delete the other's live one.
#[cfg(unix)]
struct StartupGuard(PathBuf);

#[cfg(unix)]
impl StartupGuard {
    fn take(socket: &Path) -> io::Result<Option<Self>> {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;

        let mut path = socket.as_os_str().to_os_string();
        path.push(".lock");
        let path = PathBuf::from(path);
        for _ in 0..3 {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
            {
                Ok(mut file) => {
                    let guard = Self(path);
                    writeln!(file, "{}", std::process::id())?;
                    return Ok(Some(guard));
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                    let modified = match std::fs::symlink_metadata(&path) {
                        Ok(meta) => meta.modified()?,
                        Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                        Err(err) => return Err(err),
                    };
                    // A clock set back leaves the age unknown; wait it out as a live guard.
                    if !modified
                        .elapsed()
                        .is_ok_and(|age| age > STARTUP_GUARD_STALE)
                    {
                        return Ok(None);
                    }
                    ignore_missing(std::fs::remove_file(&path))?;
                }
                Err(err) => return Err(err),
            }
        }
        Ok(None)
    }
}

#[cfg(unix)]
impl Drop for StartupGuard {
    fn drop(&mut self) {
        ignore_missing(std::fs::remove_file(&self.0)).log_debug_if_err("host_lease.startup_guard");
    }
}

#[cfg(unix)]
fn ignore_missing(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

#[cfg(unix)]
fn remove_dead_socket(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::FileTypeExt as _;
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() => ignore_missing(std::fs::remove_file(path)),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Host socket path is not a socket: {}", path.display()),
        )),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Answers on the endpoint from its own thread, so the lease works for the synchronous daemon
/// runner and keeps answering while an async host is busy.
#[derive(Debug)]
struct ListenerThread {
    endpoint: HostEndpoint,
    stop: Option<oneshot::Sender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl ListenerThread {
    fn start(endpoint: HostEndpoint, record: &HostRecord) -> io::Result<Self> {
        let mut line = serde_json::to_vec(record)?;
        line.push(b'\n');
        let (stop, stopped) = oneshot::channel();
        let (ready, started) = std::sync::mpsc::sync_channel(1);
        let served = endpoint.clone();
        let thread = std::thread::Builder::new()
            .name("lody-host-lease".to_string())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(err) => {
                        ready.send(Err(err)).log_debug_if_err("host_lease.ready");
                        return;
                    }
                };
                runtime.block_on(async move {
                    let listener = match HostListener::bind(&served).await {
                        Ok(listener) => listener,
                        Err(err) => {
                            ready.send(Err(err)).log_debug_if_err("host_lease.ready");
                            return;
                        }
                    };
                    ready.send(Ok(())).log_debug_if_err("host_lease.ready");
                    tokio::select! {
                        _ = stopped => {}
                        () = serve(listener, line.into()) => {}
                    }
                });
            })?;
        started
            .recv()
            .map_err(|_| io::Error::other("Host lease thread stopped before listening"))??;
        Ok(Self {
            endpoint,
            stop: Some(stop),
            thread: Some(thread),
        })
    }
}

impl Drop for ListenerThread {
    fn drop(&mut self) {
        // Unlink while still listening: afterwards the path may already belong to a successor.
        #[cfg(unix)]
        if let HostEndpoint::Unix(path) = &self.endpoint {
            ignore_missing(std::fs::remove_file(path)).log_debug_if_err("host_lease.unlink");
        }
        drop(self.stop.take());
        if self
            .thread
            .take()
            .is_some_and(|thread| thread.join().is_err())
        {
            lody_telemetry::tracing::warn!(endpoint = ?self.endpoint, "Host lease thread panicked");
        }
    }
}

enum HostListener {
    #[cfg(unix)]
    Unix(tokio::net::UnixListener),
    Tcp(tokio::net::TcpListener),
    #[cfg(windows)]
    Pipe(crate::named_pipe::NamedPipeListener),
}

impl HostListener {
    async fn bind(endpoint: &HostEndpoint) -> io::Result<Self> {
        match endpoint {
            #[cfg(unix)]
            HostEndpoint::Unix(path) => tokio::net::UnixListener::bind(path).map(Self::Unix),
            HostEndpoint::Tcp(port) => {
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, *port))
                    .await
                    .map(Self::Tcp)
            }
            #[cfg(windows)]
            HostEndpoint::Pipe(name) => {
                crate::named_pipe::NamedPipeListener::bind(name).map(Self::Pipe)
            }
            #[allow(unreachable_patterns)]
            _ => Err(io::ErrorKind::Unsupported.into()),
        }
    }

    async fn accept(&mut self) -> io::Result<Box<dyn AsyncWrite + Send + Unpin>> {
        match self {
            #[cfg(unix)]
            Self::Unix(listener) => listener.accept().await.map(|(s, _)| Box::new(s) as _),
            Self::Tcp(listener) => listener.accept().await.map(|(s, _)| Box::new(s) as _),
            #[cfg(windows)]
            Self::Pipe(listener) => listener.accept_stream().await.map(|s| Box::new(s) as _),
        }
    }
}

async fn serve(mut listener: HostListener, line: std::sync::Arc<[u8]>) {
    loop {
        match listener.accept().await {
            Ok(mut stream) => {
                let line = std::sync::Arc::clone(&line);
                lody_task_scope::spawn_named("entry.host_lease_probe_reply", async move {
                    let sent = async {
                        stream.write_all(&line).await?;
                        stream.shutdown().await
                    };
                    // A prober that gave up has already closed its side.
                    match tokio::time::timeout(PROBE_TIMEOUT, sent).await {
                        Ok(sent) => sent.log_debug_if_err("host_lease.answer"),
                        Err(_) => lody_telemetry::tracing::debug!("Host prober did not read"),
                    }
                });
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(error = %err, "Host endpoint accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
            }
        }
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {

    use super::*;

    fn record(instance_id: &str) -> HostRecord {
        HostRecord::current(instance_id.to_string(), HostMode::Daemon, 1)
    }

    fn lender(instance_id: &str, pid: u32) -> HostLeaseLender {
        HostLeaseLender {
            instance_id: instance_id.to_string(),
            pid,
        }
    }

    #[test]
    fn only_one_holder_at_a_time_and_a_dead_holders_socket_is_replaced() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("run").join("lody-agent-host.sock");
        let endpoint = HostEndpoint::Unix(path.clone());

        let first = HostLease::acquire(&endpoint, record("first"), None).expect("first holder");
        let refused = HostLease::acquire(&endpoint, record("second"), None)
            .expect_err("a second holder must be refused");
        assert_eq!(refused.kind, PortErrorKind::Conflict);
        assert_eq!(
            inspect_host(&endpoint).expect("inspect"),
            Some(record("first")),
            "a refused start must leave the holder answering"
        );
        drop(first);
        assert!(!path.exists());

        // A killed holder leaves its socket file behind with nothing listening.
        drop(std::os::unix::net::UnixListener::bind(&path).expect("bind stale socket"));
        assert!(path.exists());
        let after_crash = HostLease::acquire(&endpoint, record("third"), None);
        assert!(after_crash.is_ok_and(|lease| !lease.is_borrowed()));
    }

    #[test]
    fn a_lease_is_borrowed_only_from_the_exact_live_lender() {
        let dir = tempfile::tempdir().expect("tempdir");
        let endpoint = HostEndpoint::Unix(dir.path().join("run").join("h.sock"));
        let pid = std::process::id();
        let desktop = HostLease::acquire(&endpoint, record("desktop"), None).expect("desktop");

        let child = HostLease::acquire(&endpoint, record("child"), Some(&lender("desktop", pid)))
            .expect("a child of the holder must start");
        assert!(child.is_borrowed());
        drop(child);
        assert_eq!(
            inspect_host(&endpoint).expect("inspect"),
            Some(record("desktop")),
            "a borrower must not release the lease it was lent"
        );
        for stranger in [lender("previous-run", pid), lender("desktop", pid + 1)] {
            assert!(HostLease::acquire(&endpoint, record("child"), Some(&stranger)).is_err());
        }

        drop(desktop);
        let orphan = HostLease::acquire(&endpoint, record("child"), Some(&lender("desktop", pid)))
            .expect("a child whose lender is gone takes the lease");
        assert!(!orphan.is_borrowed());
    }

    #[test]
    fn windows_pipe_name_matches_the_node_vector() {
        // Node: sha256("-1:Ada:C:\\Users\\Ada").slice(0, 16), as `getUserPipeSuffix` builds it.
        assert_eq!(
            windows_pipe_name("lody", r"-1:Ada:C:\Users\Ada"),
            r"\\.\pipe\lody-agent-host-8849fbcc0169908d"
        );
    }
}
