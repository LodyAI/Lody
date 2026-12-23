//! Lists and reads the conversations an agent already stored on this machine.
//!
//! The initialize parameters match the TypeScript history client: client capabilities change
//! what an adapter replays, and both engines must derive the same turns from one conversation.

use crate::extensions::{lody_extension_methods, lody_meta_keys, read_lody_extension_meta};
use crate::session::ConnState;
use crate::session::handshake::{is_v2_downgrade_error, is_valid_v2_init_result};
use crate::session::process::ProcessSupervisor;
use crate::session::reader::{ReaderCallbacks, spawn_stdout_reader};
use crate::session::rpc::RpcChannel;
use lody_ports::{
    AcpEventSink, AcpFailure, AcpInboundEvent, AcpProtocolVersion, AcpSpawnSpec,
    AgentHistoryListQuery, AgentHistoryReplay, AgentHistorySession,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, mpsc};
use std::time::Duration;

const OPERATION_TIMEOUT: Duration = Duration::from_secs(120);
/// How long to wait for `replay_complete` once the agent answered the resume request.
const REPLAY_COMPLETE_GRACE: Duration = Duration::from_millis(250);

struct NoEvents;
impl AcpEventSink for NoEvents {
    fn on_acp_event(&self, _event: AcpInboundEvent) {}
}

/// One short-lived agent process; stopped when dropped.
struct HistoryConnection {
    rpc: Arc<RpcChannel>,
    updates: Arc<Mutex<Vec<Value>>>,
    replay_complete: mpsc::Receiver<()>,
    protocol_version: AcpProtocolVersion,
    capabilities: Value,
}

impl Drop for HistoryConnection {
    fn drop(&mut self) {
        self.rpc.shutdown();
    }
}

impl HistoryConnection {
    fn open(spec: &AcpSpawnSpec) -> Result<Self, AcpFailure> {
        let (supervisor, stdout) = ProcessSupervisor::spawn(
            &spec.command,
            &spec.args,
            Some(&spec.cwd),
            &spec.env,
            &spec.adapter_id,
        )?;
        let state = Arc::new(Mutex::new(ConnState::new(&spec.adapter_id)));
        let rpc = RpcChannel::new(supervisor, state, Arc::new(NoEvents));
        let updates = Arc::new(Mutex::new(Vec::new()));
        let (complete_tx, replay_complete) = mpsc::channel();
        let received = Arc::clone(&updates);
        drop(spawn_stdout_reader(
            stdout,
            Arc::clone(&rpc),
            ReaderCallbacks {
                on_history_update: Some(Arc::new(move |params: Value| {
                    if params
                        .pointer("/update/sessionUpdate")
                        .and_then(Value::as_str)
                        == Some("replay_complete")
                        && complete_tx.send(()).is_err()
                    {
                        lody_telemetry::tracing::debug!(
                            "history replay completed after the reader stopped"
                        );
                    }
                    received.lock().push(params);
                })),
                ..ReaderCallbacks::default()
            },
        ));
        // Built before the handshake so that a failed handshake also stops the process.
        let mut connection = Self {
            rpc,
            updates,
            replay_complete,
            protocol_version: AcpProtocolVersion::V2,
            capabilities: Value::Null,
        };
        connection.initialize()?;
        Ok(connection)
    }

    fn initialize(&mut self) -> Result<(), AcpFailure> {
        let v2 = json!({
            "protocolVersion": 2,
            "info": { "name": "lody-history-sync", "title": "Lody", "version": "2.0.0" },
            "capabilities": {},
        });
        let v1 = json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "terminal": false,
                "fs": { "readTextFile": false, "writeTextFile": false },
            },
        });
        let mut result = match self.call("initialize", v2) {
            Err(AcpFailure::AgentRpc { code, data, .. })
                if is_v2_downgrade_error(code, data.as_ref()) =>
            {
                self.call("initialize", v1)?
            }
            other => other?,
        };
        let capabilities = if is_valid_v2_init_result(&result) {
            "capabilities"
        } else {
            self.protocol_version = AcpProtocolVersion::V1;
            "agentCapabilities"
        };
        self.capabilities = result[capabilities].take();
        Ok(())
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, AcpFailure> {
        self.rpc.call_blocking(method, params, OPERATION_TIMEOUT)
    }

    fn unsupported(&self, capability: &str) -> AcpFailure {
        AcpFailure::ProtocolNegotiation {
            detail: format!("ACP agent does not advertise {capability}"),
        }
    }

    /// Lody's read-only replay, which does not open the conversation.
    fn reads_without_opening(&self) -> bool {
        read_lody_extension_meta(
            &self.capabilities["_meta"],
            lody_meta_keys::SESSION_HISTORY,
            "sessionHistory",
        )
        .is_some_and(|value| value["version"] == 1)
    }
}

pub(crate) fn list_sessions(
    spec: &AcpSpawnSpec,
    query: &AgentHistoryListQuery,
) -> Result<Vec<AgentHistorySession>, AcpFailure> {
    let connection = HistoryConnection::open(spec)?;
    let mut base = json!({ "cwd": spec.cwd });
    if connection.protocol_version == AcpProtocolVersion::V2 {
        let session = &connection.capabilities["session"];
        if session.is_null() {
            return Err(connection.unsupported("capabilities.session"));
        }
        if !session["archive"].is_null() {
            base["archived"] = json!("exclude");
        }
    } else if connection.capabilities["sessionCapabilities"]["list"].is_null() {
        return Err(connection.unsupported("sessionCapabilities.list"));
    }

    let max = query.max_sessions.unwrap_or(usize::MAX);
    let mut missing: HashSet<&str> = query
        .required_session_ids
        .iter()
        .map(String::as_str)
        .collect();
    let mut sessions = Vec::new();
    let mut cursor: Option<String> = None;
    while sessions.len() < max || !missing.is_empty() {
        let mut params = base.clone();
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let page = connection.call("session/list", params)?;
        for item in page["sessions"].as_array().into_iter().flatten() {
            let Some(session_id) = item["sessionId"].as_str() else {
                continue;
            };
            missing.remove(session_id);
            sessions.push(AgentHistorySession {
                session_id: session_id.to_owned(),
                title: item["title"].as_str().map(ToOwned::to_owned),
                updated_at: item["updatedAt"].as_str().map(ToOwned::to_owned),
            });
        }
        let next = page["nextCursor"].as_str().filter(|next| !next.is_empty());
        if next.is_none() || next == cursor.as_deref() {
            break;
        }
        cursor = next.map(ToOwned::to_owned);
    }
    let mut index = 0;
    sessions.retain(|session: &AgentHistorySession| {
        index += 1;
        index <= max || query.required_session_ids.contains(&session.session_id)
    });
    Ok(sessions)
}

pub(crate) fn read_session(
    spec: &AcpSpawnSpec,
    session_id: &str,
) -> Result<AgentHistoryReplay, AcpFailure> {
    let connection = HistoryConnection::open(spec)?;
    let is_v2 = connection.protocol_version == AcpProtocolVersion::V2;
    let mut open = json!({ "sessionId": session_id, "cwd": spec.cwd, "mcpServers": [] });
    let opened = if connection.reads_without_opening() {
        connection.call(
            lody_extension_methods::SESSION_HISTORY_READ,
            json!({ "sessionId": session_id }),
        )?;
        None
    } else if is_v2 {
        if connection.capabilities["session"].is_null() {
            return Err(connection.unsupported("capabilities.session"));
        }
        open["replayFrom"] = json!({ "type": "start" });
        let response = connection.call("session/resume", open)?;
        // A timeout means the agent sent everything before answering.
        if connection
            .replay_complete
            .recv_timeout(REPLAY_COMPLETE_GRACE)
            .is_err()
        {
            lody_telemetry::tracing::debug!("agent sent no history replay completion marker");
        }
        // The process is stopped next, so a refused close loses nothing.
        if connection
            .call("session/close", json!({ "sessionId": session_id }))
            .is_err()
        {
            lody_telemetry::tracing::debug!("agent refused to close the replayed session");
        }
        Some(response)
    } else if matches!(
        spec.adapter_id.as_str(),
        "builtin:codex" | "builtin:deepseek"
    ) {
        // Opening these over v1 does not replay the whole conversation.
        return Err(connection.unsupported("agentCapabilities._meta.lody.sessionHistory"));
    } else if connection.capabilities["loadSession"] == true {
        Some(connection.call("session/load", open)?)
    } else {
        return Err(connection.unsupported("loadSession"));
    };
    let updates = std::mem::take(&mut *connection.updates.lock());
    Ok(AgentHistoryReplay {
        protocol_version: connection.protocol_version,
        updates,
        config_options: opened.map(|response| {
            response["configOptions"]
                .as_array()
                .cloned()
                .unwrap_or_default()
        }),
    })
}
