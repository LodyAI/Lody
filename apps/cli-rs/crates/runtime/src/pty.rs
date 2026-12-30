use lody_ports::{
    PortError, PortErrorKind, PortResult, PtyPort, SessionId, TERMINAL_MAX_PER_SESSION,
    TerminalAttachReplay, TerminalEventSink, TerminalOpenOutcome, TerminalOpenSpec,
    TerminalOutboundEvent, TerminalSnapshot,
};
use parking_lot::{Condvar, Mutex};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

const SCROLLBACK_MAX_BYTES: usize = 512 * 1024;
const TITLE_PARSE_TAIL_BYTES: usize = 4096;
#[cfg(unix)]
const PTY_KILL_WAIT_MS: u64 = 500;
const PTY_REAP_WAIT_MS: u64 = 250;

struct ExitSignalGuard(Arc<(Mutex<bool>, Condvar)>);

impl Drop for ExitSignalGuard {
    fn drop(&mut self) {
        let mut done = self.0.0.lock();
        *done = true;
        self.0.1.notify_all();
    }
}

struct TerminalEntry {
    session_id: SessionId,
    cwd: String,
    title: String,
    scrollback: String,
    output_seq: u64,
    title_parse_tail: String,
    master: Box<dyn MasterPty + Send>,
    writer: Option<Box<dyn Write + Send>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    exit_signal: Arc<(Mutex<bool>, Condvar)>,
}

struct PtySharedState {
    records: HashMap<String, TerminalEntry>,
    session_index: HashMap<String, BTreeSet<String>>,
    sinks: BTreeMap<u64, Arc<dyn TerminalEventSink>>,
}

pub struct PortablePtyManager {
    shared: Arc<Mutex<PtySharedState>>,
    next_seq: AtomicU64,
}

impl Default for PortablePtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PortablePtyManager {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Mutex::new(PtySharedState {
                records: HashMap::new(),
                session_index: HashMap::new(),
                sinks: BTreeMap::new(),
            })),
            next_seq: AtomicU64::new(1),
        }
    }
}

fn basename_for_title(cwd: &Path) -> String {
    cwd.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| cwd.to_string_lossy().into_owned())
}

fn append_bounded_utf8(current: &mut String, addition: &str, max_bytes: usize) {
    current.push_str(addition);
    if current.len() <= max_bytes {
        return;
    }
    let mut cut = current.len() - max_bytes;
    while cut < current.len() && !current.is_char_boundary(cut) {
        cut += 1;
    }
    current.drain(..cut);
}

fn extract_latest_osc_title(tail: &str) -> Option<String> {
    let bytes = tail.as_bytes();
    let mut idx = 0usize;
    let mut latest: Option<String> = None;

    while idx + 4 <= bytes.len() {
        if bytes[idx] == 0x1b
            && bytes[idx + 1] == b']'
            && (bytes[idx + 2] == b'0' || bytes[idx + 2] == b'2')
            && bytes[idx + 3] == b';'
        {
            let start = idx + 4;
            let mut cursor = start;
            while cursor < bytes.len() {
                if bytes[cursor] == 0x07 {
                    let candidate = tail[start..cursor].trim();
                    if !candidate.is_empty() {
                        latest = Some(candidate.to_string());
                    }
                    idx = cursor + 1;
                    break;
                }
                if cursor + 1 < bytes.len() && bytes[cursor] == 0x1b && bytes[cursor + 1] == b'\\' {
                    let candidate = tail[start..cursor].trim();
                    if !candidate.is_empty() {
                        latest = Some(candidate.to_string());
                    }
                    idx = cursor + 2;
                    break;
                }
                if bytes[cursor] == 0x1b {
                    break;
                }
                cursor += 1;
            }
            if cursor >= bytes.len() || bytes.get(cursor) == Some(&0x1b) {
                idx += 1;
            }
        } else {
            idx += 1;
        }
    }

    latest
}

fn broadcast_event(sinks: &[Arc<dyn TerminalEventSink>], event: TerminalOutboundEvent) {
    for sink in sinks {
        sink.on_terminal_event(event.clone());
    }
}

#[cfg(unix)]
fn pgid_of(pid: u32) -> Option<rustix::process::Pid> {
    i32::try_from(pid)
        .ok()
        .filter(|&raw| raw > 0)
        .and_then(rustix::process::Pid::from_raw)
}

#[cfg(unix)]
fn send_pgid_signal(
    pgid: rustix::process::Pid,
    signal: rustix::process::Signal,
    event: &'static str,
) {
    use lody_telemetry::ResultObserveExt as _;
    rustix::process::kill_process_group(pgid, signal).log_trace_if_err(event);
}

#[cfg(unix)]
fn pgid_alive(pgid: rustix::process::Pid) -> bool {
    rustix::process::test_kill_process_group(pgid).is_ok()
}

fn wait_for_reader_reap(exit_signal: &Arc<(Mutex<bool>, Condvar)>) {
    let (done_mu, cvar) = &**exit_signal;
    let mut done = done_mu.lock();
    if !*done
        && cvar
            .wait_for(&mut done, Duration::from_millis(PTY_REAP_WAIT_MS))
            .timed_out()
        && !*done
    {
        lody_telemetry::tracing::warn!("pty reader did not exit within the shutdown budget");
    }
}

fn terminate_entry(mut entry: TerminalEntry) {
    use lody_telemetry::ResultObserveExt as _;
    drop(entry.writer.take());
    #[cfg(unix)]
    if let Some(pgid) = entry.pid.and_then(pgid_of) {
        use rustix::process::Signal;
        send_pgid_signal(pgid, Signal::HUP, "pty.terminate_hup_pgid");
        send_pgid_signal(pgid, Signal::TERM, "pty.terminate_term_pgid");
        let steps = PTY_KILL_WAIT_MS.div_ceil(15).max(1);
        let mut exited = false;
        for _ in 0..steps {
            if !pgid_alive(pgid) {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        if !exited {
            send_pgid_signal(pgid, Signal::KILL, "pty.terminate_kill_pgid");
            entry.killer.kill().log_trace_if_err("pty.terminate_kill");
        }
        drop(entry.master);
        wait_for_reader_reap(&entry.exit_signal);
        return;
    }

    entry.killer.kill().log_trace_if_err("pty.terminate_kill");
    drop(entry.master);
    wait_for_reader_reap(&entry.exit_signal);
}

fn decode_streaming_utf8(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    pending.extend_from_slice(chunk);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    if let Ok(valid_prefix) = std::str::from_utf8(&pending[..valid_up_to]) {
                        out.push_str(valid_prefix);
                    }
                    pending.drain(..valid_up_to);
                }
                match err.error_len() {
                    Some(invalid_len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..invalid_len);
                    }
                    None => break,
                }
            }
        }
    }
    out
}

impl PtyPort for PortablePtyManager {
    fn list_session_terminals(&self, session_id: &SessionId) -> Vec<TerminalSnapshot> {
        let guard = self.shared.lock();
        let Some(ids) = guard.session_index.get(&session_id.0) else {
            return Vec::new();
        };
        ids.iter()
            .filter_map(|tid| {
                let rec = guard.records.get(tid)?;
                Some(TerminalSnapshot {
                    terminal_id: tid.clone(),
                    title: rec.title.clone(),
                    cwd: Some(rec.cwd.clone()),
                })
            })
            .collect()
    }

    fn list_session_terminal_pids(&self, session_id: &SessionId) -> Vec<u32> {
        let guard = self.shared.lock();
        let Some(ids) = guard.session_index.get(&session_id.0) else {
            return Vec::new();
        };
        ids.iter()
            .filter_map(|tid| guard.records.get(tid).and_then(|rec| rec.pid))
            .filter(|&pid| pid > 1)
            .collect()
    }

    fn open_terminal(&self, spec: TerminalOpenSpec) -> PortResult<TerminalOpenOutcome> {
        if !spec.cwd.is_dir() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("workdir_unavailable:{:?}", spec.cwd),
            ));
        }

        {
            let guard = self.shared.lock();
            let current_count = guard
                .session_index
                .get(&spec.session_id.0)
                .map_or(0, BTreeSet::len);
            if current_count >= TERMINAL_MAX_PER_SESSION {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("terminal_limit_exceeded:{}", spec.session_id.0),
                ));
            }
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: spec.rows.max(1),
                cols: spec.cols.max(1),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| {
                PortError::new(PortErrorKind::Unavailable, format!("terminal_error:{e}"))
            })?;

        let mut cmd = CommandBuilder::new(&spec.shell_program);
        cmd.args(&spec.shell_args);
        cmd.cwd(&spec.cwd);
        for blocked in lody_ports::CHILD_CREDENTIAL_ENV_BLOCKLIST {
            cmd.env_remove(blocked);
        }
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }

        let mut child = pair.slave.spawn_command(cmd).map_err(|e| {
            PortError::new(PortErrorKind::Unavailable, format!("terminal_error:{e}"))
        })?;
        drop(pair.slave);

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("terminal_error:{e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("terminal_error:{e}")))?;
        let killer = child.clone_killer();
        let pid = child.process_id();

        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let terminal_id = format!("term-{}-{seq}", std::process::id());
        let cwd_str = spec.cwd.to_string_lossy().into_owned();
        let initial_title = basename_for_title(&spec.cwd);

        let exit_signal = Arc::new((Mutex::new(false), Condvar::new()));
        let reader_exit_signal = Arc::clone(&exit_signal);
        {
            let mut guard = self.shared.lock();
            let current_count = guard
                .session_index
                .get(&spec.session_id.0)
                .map_or(0, BTreeSet::len);
            if current_count >= TERMINAL_MAX_PER_SESSION {
                use lody_telemetry::ResultObserveExt as _;
                drop(writer);
                child.kill().log_trace_if_err("pty.limit_exceeded_kill");
                child.wait().log_trace_if_err("pty.limit_exceeded_wait");
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("terminal_limit_exceeded:{}", spec.session_id.0),
                ));
            }
            guard
                .session_index
                .entry(spec.session_id.0.clone())
                .or_default()
                .insert(terminal_id.clone());
            guard.records.insert(
                terminal_id.clone(),
                TerminalEntry {
                    session_id: spec.session_id,
                    cwd: cwd_str.clone(),
                    title: initial_title,
                    scrollback: String::new(),
                    output_seq: 0,
                    title_parse_tail: String::new(),
                    master: pair.master,
                    writer: Some(writer),
                    killer,
                    pid,
                    exit_signal,
                },
            );
        }

        let reader_shared = Arc::clone(&self.shared);
        let reader_tid = terminal_id.clone();
        thread::spawn(move || {
            let _exit_guard = ExitSignalGuard(reader_exit_signal);
            let mut rdr = reader;
            let mut buf = [0u8; 4096];
            let mut utf8_pending = Vec::with_capacity(4);

            loop {
                match rdr.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let decoded = decode_streaming_utf8(&mut utf8_pending, &buf[..n]);
                        if decoded.is_empty() {
                            continue;
                        }
                        let (sinks, title_update, data_seq) = {
                            let mut guard = reader_shared.lock();
                            let sinks: Vec<Arc<dyn TerminalEventSink>> =
                                guard.sinks.values().cloned().collect();
                            let mut title_changed = None;
                            let mut data_seq = None;
                            if let Some(entry) = guard.records.get_mut(&reader_tid) {
                                append_bounded_utf8(
                                    &mut entry.scrollback,
                                    &decoded,
                                    SCROLLBACK_MAX_BYTES,
                                );
                                entry.output_seq = entry.output_seq.saturating_add(1);
                                data_seq = Some(entry.output_seq);
                                append_bounded_utf8(
                                    &mut entry.title_parse_tail,
                                    &decoded,
                                    TITLE_PARSE_TAIL_BYTES,
                                );
                                if let Some(new_title) =
                                    extract_latest_osc_title(&entry.title_parse_tail)
                                    && new_title != entry.title
                                {
                                    entry.title.clone_from(&new_title);
                                    title_changed = Some(new_title);
                                }
                            }
                            (sinks, title_changed, data_seq)
                        };
                        if let Some(title) = title_update {
                            broadcast_event(
                                &sinks,
                                TerminalOutboundEvent::Title {
                                    terminal_id: reader_tid.clone(),
                                    title,
                                },
                            );
                        }
                        if let Some(seq) = data_seq {
                            broadcast_event(
                                &sinks,
                                TerminalOutboundEvent::Data {
                                    terminal_id: reader_tid.clone(),
                                    data: decoded,
                                    replay: None,
                                    seq,
                                },
                            );
                        }
                    }
                }
            }

            let status = child.wait().ok();
            let exit_code = status
                .as_ref()
                .and_then(|s| i32::try_from(s.exit_code()).ok())
                .unwrap_or(-1);
            let signal = status
                .as_ref()
                .and_then(|s| s.signal().map(ToOwned::to_owned));

            let sinks = {
                let mut guard = reader_shared.lock();
                if let Some(removed) = guard.records.remove(&reader_tid)
                    && let Some(set) = guard.session_index.get_mut(&removed.session_id.0)
                {
                    set.remove(&reader_tid);
                    if set.is_empty() {
                        guard.session_index.remove(&removed.session_id.0);
                    }
                }
                guard.sinks.values().cloned().collect::<Vec<_>>()
            };

            broadcast_event(
                &sinks,
                TerminalOutboundEvent::Exit {
                    terminal_id: reader_tid,
                    exit_code,
                    signal,
                },
            );
        });

        Ok(TerminalOpenOutcome {
            terminal_id,
            cwd: cwd_str,
        })
    }

    fn attach_terminal(
        &self,
        terminal_id: &str,
        cols: u16,
        rows: u16,
    ) -> PortResult<TerminalAttachReplay> {
        let guard = self.shared.lock();
        let entry = guard.records.get(terminal_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("terminal_not_found:{terminal_id}"),
            )
        })?;
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            entry.master.resize(PtySize {
                rows: rows.max(1),
                cols: cols.max(1),
                pixel_width: 0,
                pixel_height: 0,
            }),
            "pty.attach_resize",
        );
        Ok(TerminalAttachReplay {
            title: entry.title.clone(),
            scrollback: entry.scrollback.clone(),
            seq: entry.output_seq,
        })
    }

    fn write_terminal_input(&self, terminal_id: &str, data: &str) -> PortResult<()> {
        let mut guard = self.shared.lock();
        let entry = guard.records.get_mut(terminal_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("terminal_not_found:{terminal_id}"),
            )
        })?;
        let Some(writer) = entry.writer.as_mut() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("terminal_not_found:{terminal_id}"),
            ));
        };
        writer
            .write_all(data.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("terminal_error:{e}")))
    }

    fn resize_terminal(&self, terminal_id: &str, cols: u16, rows: u16) -> PortResult<()> {
        let guard = self.shared.lock();
        let entry = guard.records.get(terminal_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("terminal_not_found:{terminal_id}"),
            )
        })?;
        entry
            .master
            .resize(PtySize {
                rows: rows.max(1),
                cols: cols.max(1),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("terminal_error:{e}")))
    }

    fn close_terminal(&self, terminal_id: &str) -> PortResult<()> {
        let removed = {
            let mut guard = self.shared.lock();
            let entry = guard.records.remove(terminal_id);
            if let Some(ref e) = entry
                && let Some(set) = guard.session_index.get_mut(&e.session_id.0)
            {
                set.remove(terminal_id);
                if set.is_empty() {
                    guard.session_index.remove(&e.session_id.0);
                }
            }
            entry
        };
        if let Some(entry) = removed {
            terminate_entry(entry);
        }
        Ok(())
    }

    fn close_session_terminals(&self, session_id: &SessionId) {
        let entries = {
            let mut guard = self.shared.lock();
            let Some(ids) = guard.session_index.remove(&session_id.0) else {
                return;
            };
            ids.into_iter()
                .filter_map(|tid| guard.records.remove(&tid))
                .collect::<Vec<_>>()
        };
        for entry in entries {
            terminate_entry(entry);
        }
    }

    fn close_all_terminals(&self) {
        let entries = {
            let mut guard = self.shared.lock();
            guard.session_index.clear();
            guard.records.drain().map(|(_, v)| v).collect::<Vec<_>>()
        };
        for entry in entries {
            terminate_entry(entry);
        }
    }

    fn register_sink(&self, sink_id: u64, sink: Arc<dyn TerminalEventSink>) {
        self.shared.lock().sinks.insert(sink_id, sink);
    }

    fn unregister_sink(&self, sink_id: u64) {
        self.shared.lock().sinks.remove(&sink_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn pgid_of_rejects_zero_and_overflow_pids() {
        assert!(pgid_of(0).is_none());
        assert!(pgid_of(u32::MAX).is_none());
        assert!(pgid_of(1).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn attach_seq_matches_live_data_sequence_without_wire_field() {
        use std::sync::mpsc;

        let dir = tempfile::tempdir().unwrap();
        let mgr = PortablePtyManager::new();
        let (tx, rx) = mpsc::channel::<(u64, String)>();
        struct CaptureSink(Mutex<mpsc::Sender<(u64, String)>>);
        impl TerminalEventSink for CaptureSink {
            fn on_terminal_event(&self, event: TerminalOutboundEvent) {
                if let TerminalOutboundEvent::Data { data, seq, .. } = event {
                    drop(self.0.lock().send((seq, data)));
                }
            }
        }
        mgr.register_sink(1, Arc::new(CaptureSink(Mutex::new(tx))));

        let outcome = mgr
            .open_terminal(TerminalOpenSpec {
                session_id: SessionId("sess-pty-seq".to_string()),
                cwd: dir.path().to_path_buf(),
                cols: 80,
                rows: 24,
                shell_program: "/bin/sh".to_string(),
                shell_args: vec![
                    "-c".to_string(),
                    "printf one; IFS= read -r _ || exit 0; printf two; IFS= read -r _ || exit 0"
                        .to_string(),
                ],
                env: BTreeMap::new(),
            })
            .expect("open pty terminal");

        let mut events = Vec::<(u64, String)>::new();
        let mut combined = String::new();
        let recv_marker = |marker: &str, events: &mut Vec<(u64, String)>, combined: &mut String| {
            while !combined.contains(marker) {
                assert!(events.len() < 32, "unexpected output from the scripted PTY");
                let ev = rx
                    .recv_timeout(Duration::from_secs(5))
                    .expect("receive PTY data before deadline");
                combined.push_str(&ev.1);
                events.push(ev);
            }
        };

        recv_marker("one", &mut events, &mut combined);
        let first_seq = events.last().expect("seq for 'one'").0;
        let replay = mgr
            .attach_terminal(&outcome.terminal_id, 80, 24)
            .expect("attach after 'one'");
        assert!(replay.scrollback.contains("one"));
        assert!(replay.seq >= first_seq);
        let wire = serde_json::to_value(&replay).expect("serialize replay");
        assert!(wire.get("seq").is_none());

        mgr.write_terminal_input(&outcome.terminal_id, "\n")
            .expect("release shell to emit 'two'");
        recv_marker("two", &mut events, &mut combined);
        let two_seq = events.last().expect("seq for 'two'").0;
        assert!(two_seq > replay.seq);
        assert!(events.windows(2).all(|w| w[0].0 < w[1].0));

        let wire_ev = serde_json::to_value(&TerminalOutboundEvent::Data {
            terminal_id: outcome.terminal_id.clone(),
            data: "x".to_string(),
            replay: None,
            seq: 99,
        })
        .expect("serialize event");
        assert!(wire_ev.get("seq").is_none());

        mgr.unregister_sink(1);
        mgr.close_terminal(&outcome.terminal_id)
            .expect("close terminal");
    }

    #[cfg(unix)]
    #[test]
    fn close_terminal_reclaims_process_group_ignoring_sighup() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("grandchild.pid");
        let mgr = PortablePtyManager::new();

        let script = format!(
            "trap '' HUP; /bin/sh -c 'trap \"\" HUP; exec sleep 30' & echo $! > {:?}; wait",
            pid_file
        );
        let outcome = mgr
            .open_terminal(TerminalOpenSpec {
                session_id: SessionId("sess-pty-hup".to_string()),
                cwd: dir.path().to_path_buf(),
                shell_program: "/bin/sh".to_string(),
                shell_args: vec!["-c".to_string(), script],
                env: BTreeMap::new(),
                cols: 80,
                rows: 24,
            })
            .expect("open pty terminal");

        let mut gc_pid = None;
        for _ in 0..100 {
            if let Ok(raw) = std::fs::read_to_string(&pid_file)
                && let Ok(parsed) = raw.trim().parse::<u32>()
            {
                gc_pid = Some(parsed);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let gc_pid = gc_pid.expect("grandchild pid file written");
        let gc_rustix_pid = pgid_of(gc_pid).expect("valid grandchild pid");
        assert!(
            rustix::process::test_kill_process(gc_rustix_pid).is_ok(),
            "grandchild {gc_pid} must be alive before close_terminal"
        );

        mgr.close_terminal(&outcome.terminal_id)
            .expect("close terminal");

        let mut reaped = false;
        for _ in 0..100 {
            if rustix::process::test_kill_process(gc_rustix_pid).is_err() {
                reaped = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            reaped,
            "SIGHUP-ignoring grandchild {gc_pid} survived close_terminal process-group escalation"
        );
    }
}
