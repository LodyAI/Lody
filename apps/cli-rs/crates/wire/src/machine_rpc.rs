#![forbid(unsafe_code)]

use lody_ports::SessionLiveActivity;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLiveStateWire {
    Idle,
    Initializing,
    Running,
    Waiting,
    Unknown,
}

impl SessionLiveStateWire {
    pub fn from_status_str(raw: &str) -> Self {
        match raw {
            "idle" => Self::Idle,
            "initializing" => Self::Initializing,
            "running" => Self::Running,
            "waiting" => Self::Waiting,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveActivityWire {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_output_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    pub queued_inputs: usize,
}

impl From<SessionLiveActivity> for SessionLiveActivityWire {
    fn from(value: SessionLiveActivity) -> Self {
        Self {
            turn_started_at: value.turn_started_at,
            last_output_at: value.last_output_at,
            current_action: value.current_action,
            queued_inputs: value.queued_inputs,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatusOkResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub session_id: String,
    pub success: bool,
    pub state: SessionLiveStateWire,
    pub observed_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<SessionLiveActivityWire>,
}

impl SessionLiveStatusOkResponse {
    pub fn new(
        machine_id: impl Into<String>,
        session_id: impl Into<String>,
        state: SessionLiveStateWire,
        observed_at_ms: u64,
        reason: Option<String>,
        activity: Option<SessionLiveActivityWire>,
    ) -> Self {
        Self {
            kind: "session/live-status_response".to_string(),
            machine_id: machine_id.into(),
            session_id: session_id.into(),
            success: true,
            state,
            observed_at_ms,
            reason,
            activity,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatusErrResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub session_id: String,
    pub success: bool,
    pub state: SessionLiveStateWire,
    pub error: String,
}

impl SessionLiveStatusErrResponse {
    pub fn new(
        machine_id: impl Into<String>,
        session_id: impl Into<String>,
        error: impl Into<String>,
    ) -> Self {
        Self {
            kind: "session/live-status_response".to_string(),
            machine_id: machine_id.into(),
            session_id: session_id.into(),
            success: false,
            state: SessionLiveStateWire::Unknown,
            error: error.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SessionLiveStatusResponse {
    Ok(SessionLiveStatusOkResponse),
    Err(SessionLiveStatusErrResponse),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatusParams {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_activity: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinePingParams {
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineStatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_disk: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_daemon_update: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpBinaryStatusParams {
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_runtime_update: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method")]
pub enum LocalMachineRpcRequest {
    #[serde(rename = "session/live-status", rename_all = "camelCase")]
    SessionLiveStatus {
        machine_id: String,
        workspace_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        params: SessionLiveStatusParams,
    },
    #[serde(rename = "machine/ping", rename_all = "camelCase")]
    MachinePing {
        machine_id: String,
        workspace_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        params: MachinePingParams,
    },
    #[serde(rename = "machine/status", rename_all = "camelCase")]
    MachineStatus {
        machine_id: String,
        workspace_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        params: MachineStatusParams,
    },
    #[serde(rename = "machine/acp-binary-status", rename_all = "camelCase")]
    MachineAcpBinaryStatus {
        machine_id: String,
        workspace_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        owner_session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
        params: MachineAcpBinaryStatusParams,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMachineRpcOkResponse<T> {
    pub ok: bool,
    pub result: T,
}

impl<T> LocalMachineRpcOkResponse<T> {
    pub fn new(result: T) -> Self {
        Self { ok: true, result }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMachineRpcErrResponse {
    pub ok: bool,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDispatchTurnResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub user_turn_id: String,
    pub accepted: bool,
    pub disposition: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl SessionDispatchTurnResponse {
    pub fn with_disposition(
        session_id: impl Into<String>,
        user_turn_id: impl Into<String>,
        disposition: impl Into<String>,
    ) -> Self {
        let disp = disposition.into();
        let accepted = matches!(disp.as_str(), "accepted" | "duplicate" | "already-terminal");
        Self {
            kind: "session/dispatch-turn_response".to_string(),
            session_id: session_id.into(),
            user_turn_id: user_turn_id.into(),
            accepted,
            disposition: disp,
            error: None,
        }
    }

    pub fn err(
        session_id: impl Into<String>,
        user_turn_id: impl Into<String>,
        error: impl Into<String>,
    ) -> Self {
        Self {
            kind: "session/dispatch-turn_response".to_string(),
            session_id: session_id.into(),
            user_turn_id: user_turn_id.into(),
            accepted: false,
            disposition: "error".to_string(),
            error: Some(error.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalMachineRpcEnvelope {
    Ok(LocalMachineRpcOkResponse<Value>),
    Err(LocalMachineRpcErrResponse),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActiveInvocationContextResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requester_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_config: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification_origin_turn_ids: Option<Vec<String>>,
}

impl SessionActiveInvocationContextResponse {
    pub fn inactive(session_id: impl Into<String>) -> Self {
        Self {
            kind: "session/active-invocation-context".to_string(),
            session_id: session_id.into(),
            active: false,
            requester_user_id: None,
            source_turn_id: None,
            input_config: None,
            notification_origin_turn_ids: None,
        }
    }

    pub fn active(
        session_id: impl Into<String>,
        requester_user_id: impl Into<String>,
        source_turn_id: impl Into<String>,
        input_config: Value,
        notification_origin_turn_ids: Option<Vec<String>>,
    ) -> Self {
        Self {
            kind: "session/active-invocation-context".to_string(),
            session_id: session_id.into(),
            active: true,
            requester_user_id: Some(requester_user_id.into()),
            source_turn_id: Some(source_turn_id.into()),
            input_config: Some(input_config),
            notification_origin_turn_ids,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionToolContentItemWire {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionToolResultResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub content: Vec<SessionToolContentItemWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalProjectGitStatePayloadWire {
    Git {
        git: bool,
        branches: Vec<String>,
        #[serde(rename = "currentBranch")]
        current_branch: Option<String>,
        #[serde(rename = "defaultBranch")]
        default_branch: Option<String>,
        #[serde(rename = "githubRepoFullName")]
        github_repo_full_name: Option<String>,
        #[serde(
            rename = "remoteRepo",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        remote_repo: Option<lody_ports::RemoteRepoRef>,
        #[serde(
            rename = "unmatchedRemoteHost",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        unmatched_remote_host: Option<String>,
    },
    NonGit {
        git: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectGitStateRpcResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub local_project_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<LocalProjectGitStatePayloadWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectBranchListPayloadWire {
    pub git: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_branches: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branches: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectListBranchesRpcResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub local_project_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<LocalProjectBranchListPayloadWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAgentConfigRpcResult {
    #[serde(rename = "type")]
    pub kind: String,
    pub action: String,
    pub outcome: Value,
}

impl MachineAgentConfigRpcResult {
    pub fn operation(outcome: Value) -> Self {
        Self {
            kind: "machine/agent-config".to_string(),
            action: "operation".to_string(),
            outcome,
        }
    }
}
