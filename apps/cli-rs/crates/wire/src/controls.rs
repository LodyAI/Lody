#![forbid(unsafe_code)]

use lody_ports::ErrorCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action")]
pub enum ScheduleCommandWire {
    #[serde(rename = "list", rename_all = "camelCase")]
    List {
        #[serde(skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default = "default_schedule_list_limit")]
        limit: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        offset: Option<usize>,
    },
    #[serde(rename = "show", rename_all = "camelCase")]
    Show { schedule_id: String },
    #[serde(rename = "create", rename_all = "camelCase")]
    Create {
        schedule_id: String,
        request_id: String,
        draft: Value,
    },
    #[serde(rename = "edit", rename_all = "camelCase")]
    Edit {
        schedule_id: String,
        request_id: String,
        draft: Value,
    },
    #[serde(rename = "pause", rename_all = "camelCase")]
    Pause {
        schedule_id: String,
        request_id: String,
    },
    #[serde(rename = "resume", rename_all = "camelCase")]
    Resume {
        schedule_id: String,
        request_id: String,
    },
    #[serde(rename = "run", rename_all = "camelCase")]
    Run {
        schedule_id: String,
        request_id: String,
    },
    #[serde(rename = "delete", rename_all = "camelCase")]
    Delete { schedule_id: String },
    #[serde(rename = "propose", rename_all = "camelCase")]
    Propose {
        request_id: String,
        title: String,
        prompt: String,
        rule: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        destination: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        target: Option<Value>,
    },
    #[serde(rename = "propose_edit", rename_all = "camelCase")]
    ProposeEdit {
        schedule_id: String,
        request_id: String,
        patch: Value,
    },
}

fn default_schedule_list_limit() -> usize {
    30
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleControlRequest {
    pub machine_id: String,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requester_session_id: Option<String>,
    pub command: ScheduleCommandWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation")]
pub enum WorkspaceBundleControlRequest {
    #[serde(rename = "export", rename_all = "camelCase")]
    Export {
        machine_id: String,
        workspace_id: String,
        out: String,
    },
    #[serde(rename = "import", rename_all = "camelCase")]
    Import {
        machine_id: String,
        workspace_id: String,
        file: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        dry_run: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlOkResponse<T> {
    pub ok: bool,
    pub result: T,
}

impl<T> ControlOkResponse<T> {
    pub fn new(result: T) -> Self {
        Self { ok: true, result }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlErrResponse {
    pub ok: bool,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
}

impl ControlErrResponse {
    pub fn new(error: impl Into<String>, code: Option<ErrorCode>) -> Self {
        Self {
            ok: false,
            error: error.into(),
            code,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ControlResponseEnvelope {
    Ok(ControlOkResponse<Value>),
    Err(ControlErrResponse),
}

pub use lody_ports::ScheduleListResult;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleShowResult<T> {
    pub schedule: Option<T>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulePauseResult {
    pub schedule_id: String,
    pub paused: bool,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleMutationResult {
    pub ok: bool,
    pub schedule_id: String,
}
