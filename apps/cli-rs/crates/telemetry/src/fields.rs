pub const WORKSPACE_ID: &str = "workspace_id";
pub const MACHINE_ID: &str = "machine_id";
pub const SESSION_ID: &str = "session_id";
pub const TURN_ID: &str = "turn_id";
pub const ACP_SESSION_ID: &str = "acp_session_id";
pub const ROOM: &str = "room";
pub const OP: &str = "op";
pub const PHASE: &str = "phase";
pub const ERROR_CODE: &str = "error_code";
pub const ERROR_CLASS: &str = "error_class";
pub const ELAPSED_MS: &str = "elapsed_ms";
pub const DURATION_MS: &str = "duration_ms";
pub const CONN_ID: &str = "conn_id";
pub const ROLE: &str = "role";
pub const REQ_ID: &str = "req_id";
pub const METHOD: &str = "method";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorClass {
    Retryable,
    Actionable,
    Invariant,
}

impl ErrorClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Retryable => "retryable",
            Self::Actionable => "actionable",
            Self::Invariant => "invariant",
        }
    }
}

pub fn ipc_span(op: &str, machine_id: &str) -> tracing::Span {
    tracing::info_span!("lody.ipc", op = op, machine_id = machine_id,)
}

pub fn session_turn_span(workspace_id: &str, session_id: &str, turn_id: &str) -> tracing::Span {
    tracing::info_span!(
        "lody.session_turn",
        workspace_id = workspace_id,
        session_id = session_id,
        turn_id = turn_id,
    )
}

pub fn acp_span(op: &str, acp_session_id: &str) -> tracing::Span {
    tracing::info_span!("lody.acp", op = op, acp_session_id = acp_session_id,)
}

pub fn data_plane_span(op: &str, workspace_id: &str, room: &str) -> tracing::Span {
    tracing::info_span!(
        "lody.data_plane",
        op = op,
        workspace_id = workspace_id,
        room = room,
    )
}

pub fn cloud_sync_span(op: &str, machine_id: &str) -> tracing::Span {
    tracing::info_span!("lody.cloud_sync", op = op, machine_id = machine_id,)
}

pub fn monitor_span(op: &str, machine_id: &str) -> tracing::Span {
    tracing::info_span!("lody.monitor", op = op, machine_id = machine_id,)
}
