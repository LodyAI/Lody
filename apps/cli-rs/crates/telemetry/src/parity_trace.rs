use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::Context;

pub const PARITY_TRACE_TARGET: &str = "lody_parity_trace";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum ParityTraceEvent {
    DaemonStarted {
        machine_id: String,
        version: String,
        pid: u32,
    },
    DaemonStopped {
        machine_id: String,
        pid: u32,
    },
    MachineRegistered {
        workspace_id: String,
        machine_id: String,
        machine_name: String,
    },
    PresencePublished {
        workspace_id: String,
        machine_id: String,
        online: bool,
    },
    MonitorSnapshotPublished {
        workspace_id: String,
        machine_id: String,
        source: String,
    },
    TurnAdmitted {
        workspace_id: String,
        session_id: String,
        turn_id: String,
    },
    TurnFinished {
        workspace_id: String,
        session_id: String,
        turn_id: String,
        outcome: String,
    },
    PermissionRequested {
        workspace_id: String,
        session_id: String,
        request_id: String,
    },
    PermissionResolved {
        workspace_id: String,
        session_id: String,
        request_id: String,
        option_id: String,
    },
    CloudStreamBootstrapped {
        machine_id: String,
        workspace_count: usize,
    },
    CloudStreamError {
        machine_id: String,
        op: String,
        message: String,
    },
}

pub fn emit_parity_event(event: &ParityTraceEvent) {
    if let Ok(encoded) = serde_json::to_string(event) {
        tracing::info!(target: PARITY_TRACE_TARGET, parity_json = %encoded);
    }
    match event {
        ParityTraceEvent::DaemonStarted {
            machine_id,
            version,
            pid,
        } => {
            tracing::info!(
                target: "lody_daemon::lifecycle",
                machine_id = %machine_id,
                version = %version,
                pid = pid,
                "daemon started"
            );
        }
        ParityTraceEvent::DaemonStopped { machine_id, pid } => {
            tracing::info!(
                target: "lody_daemon::lifecycle",
                machine_id = %machine_id,
                pid = pid,
                "daemon stopped"
            );
        }
        ParityTraceEvent::MachineRegistered {
            workspace_id,
            machine_id,
            machine_name,
        } => {
            tracing::info!(
                target: "lody_daemon::machine",
                workspace_id = %workspace_id,
                machine_id = %machine_id,
                machine_name = %machine_name,
                "machine registered"
            );
        }
        ParityTraceEvent::PresencePublished {
            workspace_id,
            machine_id,
            online,
        } => {
            tracing::trace!(
                target: "lody_daemon::presence",
                workspace_id = %workspace_id,
                machine_id = %machine_id,
                online = online,
                "presence published"
            );
        }
        ParityTraceEvent::MonitorSnapshotPublished {
            workspace_id,
            machine_id,
            source,
        } => {
            tracing::trace!(
                target: "lody_daemon::monitor",
                workspace_id = %workspace_id,
                machine_id = %machine_id,
                source = %source,
                "monitor snapshot published"
            );
        }
        ParityTraceEvent::TurnAdmitted {
            workspace_id,
            session_id,
            turn_id,
        } => {
            tracing::debug!(
                target: "lody_daemon::turn",
                workspace_id = %workspace_id,
                session_id = %session_id,
                turn_id = %turn_id,
                "turn admitted"
            );
        }
        ParityTraceEvent::TurnFinished {
            workspace_id,
            session_id,
            turn_id,
            outcome,
        } => {
            tracing::debug!(
                target: "lody_daemon::turn",
                workspace_id = %workspace_id,
                session_id = %session_id,
                turn_id = %turn_id,
                outcome = %outcome,
                "turn finished"
            );
        }
        ParityTraceEvent::PermissionRequested {
            workspace_id,
            session_id,
            request_id,
        } => {
            tracing::debug!(
                target: "lody_daemon::permission",
                workspace_id = %workspace_id,
                session_id = %session_id,
                request_id = %request_id,
                "permission requested"
            );
        }
        ParityTraceEvent::PermissionResolved {
            workspace_id,
            session_id,
            request_id,
            option_id,
        } => {
            tracing::debug!(
                target: "lody_daemon::permission",
                workspace_id = %workspace_id,
                session_id = %session_id,
                request_id = %request_id,
                option_id = %option_id,
                "permission resolved"
            );
        }
        ParityTraceEvent::CloudStreamBootstrapped {
            machine_id,
            workspace_count,
        } => {
            tracing::info!(
                target: "lody_daemon::cloud",
                machine_id = %machine_id,
                workspace_count = workspace_count,
                "cloud stream bootstrapped"
            );
        }
        ParityTraceEvent::CloudStreamError {
            machine_id,
            op,
            message,
        } => {
            tracing::warn!(
                target: "lody_daemon::cloud",
                machine_id = %machine_id,
                op = %op,
                error = %message,
                "cloud stream error"
            );
        }
    }
}

#[derive(Clone)]
pub struct ParityTraceLayer {
    writer: Arc<Mutex<BufWriter<File>>>,
}

impl ParityTraceLayer {
    pub fn open(path: &Path) -> io::Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        Ok(Self {
            writer: Arc::new(Mutex::new(BufWriter::new(file))),
        })
    }
}

#[derive(Default)]
struct ParityJsonVisitor {
    parity_json: Option<String>,
}

impl Visit for ParityJsonVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "parity_json" {
            self.parity_json = Some(value.to_string());
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "parity_json" && self.parity_json.is_none() {
            self.parity_json = Some(format!("{value:?}"));
        }
    }
}

impl<S: Subscriber> Layer<S> for ParityTraceLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        if event.metadata().target() != PARITY_TRACE_TARGET {
            return;
        }
        let mut visitor = ParityJsonVisitor::default();
        event.record(&mut visitor);
        if let Some(line) = visitor.parity_json
            && let Ok(mut guard) = self.writer.lock()
            && writeln!(guard, "{line}").is_ok()
        {
            drop(guard.flush());
        }
    }
}
