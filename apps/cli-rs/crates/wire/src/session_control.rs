#![forbid(unsafe_code)]

use lody_ports::{
    AcpAuthMethodSummary, AcpCommandSummary, AcpConfigOptionSummary, AcpModeSummary,
    AcpModelSummary, ErrorCode, MachineDiskInfo, MachineLifecycleCapability, MachineResourceInfo,
    PreparedAttachmentResult, PreparedSessionImage, SentLocalFileRecord,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionControlHttpResponse<T> {
    pub ok: bool,
    pub responses: Vec<T>,
}

impl<T> SessionControlHttpResponse<T> {
    pub fn new(responses: Vec<T>) -> Self {
        Self {
            ok: true,
            responses,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NdjsonResponseFrame<T> {
    pub kind: String,
    pub response: T,
}

impl<T> NdjsonResponseFrame<T> {
    pub fn response(response: T) -> Self {
        Self {
            kind: "response".to_string(),
            response,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinePingRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinePingResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub request_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl MachinePingResponse {
    pub fn pong(machine_id: impl Into<String>, request_id: impl Into<String>) -> Self {
        Self {
            kind: "machine/ping_response".to_string(),
            machine_id: machine_id.into(),
            request_id: request_id.into(),
            success: true,
            message: Some("pong".to_string()),
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineResourceInfoWire {
    #[serde(rename = "totalMemoryGB")]
    pub total_memory_gb: f64,
    #[serde(rename = "usedMemoryGB")]
    pub used_memory_gb: f64,
    #[serde(rename = "freeMemoryGB")]
    pub free_memory_gb: f64,
    pub total_cpus: u32,
    pub cpu_usage_percent: f64,
}

impl From<MachineResourceInfo> for MachineResourceInfoWire {
    fn from(value: MachineResourceInfo) -> Self {
        Self {
            total_memory_gb: value.total_memory_gb,
            used_memory_gb: value.used_memory_gb,
            free_memory_gb: value.free_memory_gb,
            total_cpus: value.total_cpus,
            cpu_usage_percent: value.cpu_usage_percent,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineDiskInfoWire {
    #[serde(rename = "totalGB")]
    pub total_gb: f64,
    #[serde(rename = "freeGB")]
    pub free_gb: f64,
    pub used_percent: f64,
}

impl From<MachineDiskInfo> for MachineDiskInfoWire {
    fn from(value: MachineDiskInfo) -> Self {
        Self {
            total_gb: value.total_gb,
            free_gb: value.free_gb,
            used_percent: value.used_percent,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineLifecycleCapabilityWire {
    pub launch_mode: String,
    pub can_remote_restart: bool,
    pub can_remote_upgrade: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl From<MachineLifecycleCapability> for MachineLifecycleCapabilityWire {
    fn from(value: MachineLifecycleCapability) -> Self {
        Self {
            launch_mode: value.launch_mode,
            can_remote_restart: value.can_remote_restart,
            can_remote_upgrade: value.can_remote_upgrade,
            reason: value.reason,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedDaemonUpdateStatusWire {
    pub service_instance_id: String,
    pub request_id: String,
    pub phase: String,
    pub target_version: String,
    pub previous_version: String,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineStatusRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineStatusResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resources: Option<MachineResourceInfoWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk: Option<MachineDiskInfoWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<MachineLifecycleCapabilityWire>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub daemon_update: Option<Option<ManagedDaemonUpdateStatusWire>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl MachineStatusResponse {
    pub fn ok(
        machine_id: impl Into<String>,
        resources: Option<MachineResourceInfoWire>,
        lifecycle: Option<MachineLifecycleCapabilityWire>,
    ) -> Self {
        Self {
            kind: "machine/status_response".to_string(),
            machine_id: machine_id.into(),
            success: true,
            resources,
            disk: None,
            lifecycle,
            daemon_update: None,
            error: None,
        }
    }

    pub fn err(
        machine_id: impl Into<String>,
        lifecycle: Option<MachineLifecycleCapabilityWire>,
        error: impl Into<String>,
    ) -> Self {
        Self {
            kind: "machine/status_response".to_string(),
            machine_id: machine_id.into(),
            success: false,
            resources: None,
            disk: None,
            lifecycle,
            daemon_update: None,
            error: Some(error.into()),
        }
    }

    pub fn with_disk(mut self, disk: Option<MachineDiskInfoWire>) -> Self {
        self.disk = disk;
        self
    }

    pub fn with_daemon_update(
        mut self,
        daemon_update: Option<Option<ManagedDaemonUpdateStatusWire>>,
    ) -> Self {
        self.daemon_update = daemon_update;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshProviderItemWire {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineDshProvidersRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineDshProvidersResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub providers: Vec<DshProviderItemWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpBinaryStatusRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_runtime_update: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpBinaryRuntimeUpdate {
    pub target_version: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpBinaryStatusResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub agent_type: String,
    pub success: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_arch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_update: Option<MachineAcpBinaryRuntimeUpdate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpBinaryInstallResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub agent_type: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpBinaryProgressEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub agent_type: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_arch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_index: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpCapabilitiesRefreshRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub config_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_model_options: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigOptionBriefWire {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub option_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpCapabilitiesRefreshResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub config_id: String,
    pub cli_type: String,
    pub agent_type: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modes: Option<Vec<AcpModeSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_mode_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<AcpModelSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commands: Option<Vec<AcpCommandSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_commands: Option<Vec<AcpCommandSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_options: Option<Vec<AcpConfigOptionBriefWire>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_options_by_model: Option<BTreeMap<String, Vec<AcpConfigOptionSummary>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_methods: Option<Vec<AcpAuthMethodSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpAuthenticateRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub request_id: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authentication_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interaction_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authentication_input: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpAuthenticateResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub request_id: String,
    pub agent_type: String,
    pub success: bool,
    pub disposition: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities_refreshed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_methods: Option<Vec<AcpAuthMethodSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAcpAuthenticationProgressEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub request_id: String,
    pub agent_type: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepts_authorization_code: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_methods: Option<Vec<AcpAuthMethodSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interaction_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub form: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCancelResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl SessionCancelResponse {
    pub fn ok(session_id: impl Into<String>) -> Self {
        Self {
            kind: "session/cancel_response".to_string(),
            session_id: session_id.into(),
            success: true,
            error: None,
        }
    }

    pub fn err(session_id: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            kind: "session/cancel_response".to_string(),
            session_id: session_id.into(),
            success: false,
            error: Some(error.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SessionImagePrepareSourceWire {
    Path { path: String },
    Base64 { base64: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImagePrepareLocalRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub image_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub source: SessionImagePrepareSourceWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImagePrepareLocalResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<PreparedSessionImage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImageResolveLocalRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub image: PreparedSessionImage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImageResolveLocalResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAttachmentPrepareRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub path: String,
    #[serde(rename = "kind")]
    pub attachment_kind: String,
    pub file_name: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAttachmentPrepareResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachment: Option<PreparedAttachmentResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFileSendLocalRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFileSendLocalResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<SentLocalFileRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewTargetWire {
    pub protocol: String,
    pub host: String,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewSourceWire {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dev_server_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewCandidateWire {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<SessionPreviewTargetWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<SessionPreviewSourceWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewConnectionWire {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<SessionPreviewTargetWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_by_user_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewCandidateReportRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub target: SessionPreviewTargetWire,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<SessionPreviewSourceWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewCandidateReportResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<SessionPreviewCandidateWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewStatusRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub requested_by_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub renew_endpoint_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewStatusResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<SessionPreviewConnectionWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewRevokeRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub requested_by_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_process: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewRevokeResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<SessionPreviewConnectionWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryReadRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryReadResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_change: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_turns: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryWriteRequest {
    #[serde(rename = "type")]
    pub kind: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub operation: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryWriteResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub operation: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_change: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistorySubscriptionResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub subscription_id: String,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publication: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_status_response_serializes_optional_disk_and_nullable_daemon_update() {
        let base = MachineStatusResponse::ok(
            "m-wire",
            None,
            Some(MachineLifecycleCapabilityWire {
                launch_mode: "daemon".to_string(),
                can_remote_restart: false,
                can_remote_upgrade: false,
                reason: Some("unsupported_install".to_string()),
            }),
        );
        let base_json = serde_json::to_value(&base).expect("serialize base");
        assert!(base_json.get("disk").is_none());
        assert!(base_json.get("daemonUpdate").is_none());

        let with_null_update =
            base.clone()
                .with_daemon_update(Some(None))
                .with_disk(Some(MachineDiskInfoWire {
                    total_gb: 256.0,
                    free_gb: 120.5,
                    used_percent: 52.9,
                }));
        let null_json = serde_json::to_value(&with_null_update).expect("serialize null update");
        assert_eq!(null_json["disk"]["totalGB"], 256.0);
        assert_eq!(null_json["disk"]["freeGB"], 120.5);
        assert_eq!(null_json["disk"]["usedPercent"], 52.9);
        assert_eq!(null_json.get("daemonUpdate"), Some(&Value::Null));
        let roundtrip: MachineStatusResponse =
            serde_json::from_value(null_json).expect("deserialize null update");
        assert_eq!(roundtrip.daemon_update, Some(None));
    }
}
