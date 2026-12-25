#![forbid(unsafe_code)]

pub mod controls;
pub mod fixtures;
pub mod health;
pub mod machine_rpc;
pub mod monitor;
pub mod presence;
pub mod session_control;

pub use controls::{
    ControlErrResponse, ControlOkResponse, ControlResponseEnvelope, ScheduleCommandWire,
    ScheduleControlRequest, ScheduleListResult, ScheduleMutationResult, SchedulePauseResult,
    ScheduleShowResult, WorkspaceBundleControlRequest,
};
pub use fixtures::{export_contract_fixtures, validate_ts_fixtures};
pub use health::{
    DaemonShutdownResponse, DaemonStateResponse, HealthzResponse, ProtocolCapabilitiesWire,
};
pub use machine_rpc::{
    LocalMachineRpcEnvelope, LocalMachineRpcErrResponse, LocalMachineRpcOkResponse,
    LocalMachineRpcRequest, LocalProjectBranchListPayloadWire, LocalProjectGitStatePayloadWire,
    LocalProjectGitStateRpcResponse, LocalProjectListBranchesRpcResponse,
    MachineAcpBinaryStatusParams, MachineAgentConfigRpcResult, MachinePingParams,
    MachineStatusParams, SessionActiveInvocationContextResponse, SessionDispatchTurnResponse,
    SessionLiveActivityWire, SessionLiveStateWire, SessionLiveStatusErrResponse,
    SessionLiveStatusOkResponse, SessionLiveStatusParams, SessionLiveStatusResponse,
    SessionToolContentItemWire, SessionToolResultResponse,
};
pub use monitor::{
    AcpSessionMonitorSnapshot, MachineMonitorObserverState, MachineMonitorResourceUsage,
    MachineMonitorSnapshot, MachineMonitorStateWire,
};
pub use presence::{
    ActiveSessionStatusWire, LodyMachinePresenceResourcesWire, LodyPresenceStateWire,
};
pub use session_control::{
    AcpConfigOptionBriefWire, DshProviderItemWire, MachineAcpAuthenticateRequest,
    MachineAcpAuthenticateResponse, MachineAcpAuthenticationProgressEvent,
    MachineAcpBinaryInstallResponse, MachineAcpBinaryProgressEvent, MachineAcpBinaryRuntimeUpdate,
    MachineAcpBinaryStatusRequest, MachineAcpBinaryStatusResponse,
    MachineAcpCapabilitiesRefreshRequest, MachineAcpCapabilitiesRefreshResponse,
    MachineDiskInfoWire, MachineDshProvidersRequest, MachineDshProvidersResponse,
    MachineLifecycleCapabilityWire, MachinePingRequest, MachinePingResponse,
    MachineResourceInfoWire, MachineStatusRequest, MachineStatusResponse,
    ManagedDaemonUpdateStatusWire, NdjsonResponseFrame, SessionAttachmentPrepareRequest,
    SessionAttachmentPrepareResponse, SessionCancelResponse, SessionControlHttpResponse,
    SessionFileSendLocalRequest, SessionFileSendLocalResponse, SessionHistoryReadRequest,
    SessionHistoryReadResponse, SessionHistorySubscriptionResponse, SessionHistoryWriteRequest,
    SessionHistoryWriteResponse, SessionImagePrepareLocalRequest, SessionImagePrepareLocalResponse,
    SessionImagePrepareSourceWire, SessionImageResolveLocalRequest,
    SessionImageResolveLocalResponse, SessionPreviewCandidateReportRequest,
    SessionPreviewCandidateReportResponse, SessionPreviewCandidateWire,
    SessionPreviewConnectionWire, SessionPreviewRevokeRequest, SessionPreviewRevokeResponse,
    SessionPreviewSourceWire, SessionPreviewStatusRequest, SessionPreviewStatusResponse,
    SessionPreviewTargetWire,
};
