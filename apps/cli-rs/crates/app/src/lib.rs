#![forbid(unsafe_code)]

pub mod error;
pub mod history_query;
pub mod local_roost;
pub mod machine_agent_config;
pub mod mcp_catalog;
pub mod mcp_extra_tools;
pub mod mcp_session_orchestration;
pub mod mcp_session_read;

pub use error::{IntoPortError, kernel_error_to_port_error};
pub use lody_kernel::KernelError;
pub use lody_ports::{
    AcpAuthMethodSummary, AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus,
    AcpCapabilityRefreshOutcome, AcpCapabilityRefreshRequest, AcpCommandSummary,
    AcpConfigOptionChoice, AcpConfigOptionSummary, AcpGoalCapability, AcpGoalControlResult,
    AcpGoalPromptControl, AcpGoalSnapshot, AcpGoalUpdate, AcpModeSummary, AcpModelSummary,
    AcpPromptBlock, AcpProtocolVersion, AcpSessionMonitorSnapshot, ActiveInvocationContext,
    AgentConfigRecord, AnchorSyncStatus, AutomationActivityCursor, AutomationActivityPage,
    AutomationRegistrationInput, AutomationRunInput, AutomationWaitRecord, BackendProfile,
    BranchListPage, BranchListQuery, BrowseDirectoryEntry, BrowseDirectoryPage,
    BrowseDirectoryQuery, BrowseEntryHints, BrowseRootsInfo, CODE_COLLAB_MAX_CHECK_PATHS,
    CODE_COLLAB_V3_CAPABILITY_GENERATION, CODE_COLLAB_V3_DEFAULT_LIMIT,
    CODE_COLLAB_V3_LOCAL_ENVELOPE_OVERHEAD_BYTES, CODE_COLLAB_V3_MAX_ACCEPT_ENCODINGS,
    CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES, CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
    CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE, CODE_COLLAB_V3_MAX_CANDIDATES_PER_STEP,
    CODE_COLLAB_V3_MAX_CHECK_PATHS, CODE_COLLAB_V3_MAX_DIFF_PATHS, CODE_COLLAB_V3_MAX_DIFF_READS,
    CODE_COLLAB_V3_MAX_FILE_READ_BYTES, CODE_COLLAB_V3_MAX_KNOWN_KEYS, CODE_COLLAB_V3_MAX_LIMIT,
    CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CODE_COLLAB_V3_MAX_PATH_BYTES,
    CODE_COLLAB_V3_MAX_QUERY_BYTES, CODE_COLLAB_V3_MAX_READ_RAW_BYTES,
    CODE_COLLAB_V3_MAX_SAFE_JS_INT, CODE_COLLAB_V3_MAX_SAVE_BLOCKS, CODE_COLLAB_V3_MAX_TEXT_BYTES,
    CODE_COLLAB_V3_MAX_TOKEN_LEN, CODE_COLLAB_V3_SAVE_BITMAP_MAX_BYTES, CapabilitySet,
    CheckoutBranchOutcome, ClockPort, CloudAttachmentUploadPort, CodeCollabCallContext,
    CodeCollabCheckPathsOk, CodeCollabCheckPathsRequest, CodeCollabDirEntryKind,
    CodeCollabEncodedTextPayload, CodeCollabErrorCode, CodeCollabFileIndexSnapshot,
    CodeCollabInitDirectoryOk, CodeCollabInitDirectoryRequest, CodeCollabListDirEntry,
    CodeCollabListDirOk, CodeCollabOpenDiffManifestRequest, CodeCollabOpenDiffManifestResponse,
    CodeCollabOpenTextOk, CodeCollabReadBlobOk, CodeCollabReadBlobRequest,
    CodeCollabRefreshTextRequest, CodeCollabRefreshTextResponse, CodeCollabRpcError,
    CodeCollabRpcPort, CodeCollabRpcResult, CodeCollabSaveTextRequest, CodeCollabSaveTextResponse,
    CodeCollabSearchFilesOk, CodeCollabTextFormat, CodeCollabV3AbortedStatus,
    CodeCollabV3BlockEncoding, CodeCollabV3Capabilities, CodeCollabV3CheckEntry,
    CodeCollabV3CheckEntryKind, CodeCollabV3CheckPage, CodeCollabV3CommittingStatus,
    CodeCollabV3CommonParams, CodeCollabV3ConflictStatus, CodeCollabV3Consistency,
    CodeCollabV3ContentMatchesStatus, CodeCollabV3ContextOk, CodeCollabV3ContextRequest,
    CodeCollabV3ContextResponse, CodeCollabV3Coverage, CodeCollabV3DataBlock,
    CodeCollabV3DiffBlobDescriptor, CodeCollabV3DiffDetail, CodeCollabV3DiffDetailStatus,
    CodeCollabV3DiffDetailsOk, CodeCollabV3DiffEntry, CodeCollabV3DiffEntryStatus,
    CodeCollabV3DiffInlineBlocks, CodeCollabV3DiffInlinePatch, CodeCollabV3DiffPage,
    CodeCollabV3DiffPatchDescriptor, CodeCollabV3DiffReadItem, CodeCollabV3DiffReadItemErr,
    CodeCollabV3DiffReadItemError, CodeCollabV3DiffReadItemOk, CodeCollabV3DiffReadItemResult,
    CodeCollabV3DiffReadOk, CodeCollabV3DiffReadRequest, CodeCollabV3DiffReadResponse,
    CodeCollabV3DiffRequest, CodeCollabV3DiffResponse, CodeCollabV3DiffSide,
    CodeCollabV3DiffSource, CodeCollabV3DirEntry, CodeCollabV3DirPage, CodeCollabV3DiskState,
    CodeCollabV3EncodedBlock, CodeCollabV3EntryOrTooLarge, CodeCollabV3ErrorCode,
    CodeCollabV3ErrorResponse, CodeCollabV3ErrorStatus, CodeCollabV3FileDescriptor,
    CodeCollabV3FileIdentity, CodeCollabV3FileInspection, CodeCollabV3FileKind, CodeCollabV3FileOk,
    CodeCollabV3FileUnchanged, CodeCollabV3InlineRange, CodeCollabV3ItemTooLarge,
    CodeCollabV3LocateLineFound, CodeCollabV3LocateLineSeeking, CodeCollabV3LocateStepResult,
    CodeCollabV3MessageBudget, CodeCollabV3MessageEncoding, CodeCollabV3OkStatus,
    CodeCollabV3PatchSegmentDescriptor, CodeCollabV3PatchStatus, CodeCollabV3QueryFileParams,
    CodeCollabV3QueryKind, CodeCollabV3QueryRequest, CodeCollabV3QueryResponse,
    CodeCollabV3ReadBlock, CodeCollabV3ReadOk, CodeCollabV3ReadRequest, CodeCollabV3ReadResponse,
    CodeCollabV3RichErrorResponse, CodeCollabV3SaveAborted, CodeCollabV3SaveBeginOk,
    CodeCollabV3SaveClaimOutcome, CodeCollabV3SaveCommitting, CodeCollabV3SaveConflict,
    CodeCollabV3SaveContentMatches, CodeCollabV3SaveFaultMode, CodeCollabV3SaveLedgerRecord,
    CodeCollabV3SaveLedgerState, CodeCollabV3SaveOk, CodeCollabV3SavePutOk,
    CodeCollabV3SaveRequest, CodeCollabV3SaveResponse, CodeCollabV3SaveUnknown,
    CodeCollabV3SaveUploadExpired, CodeCollabV3SaveUploading, CodeCollabV3SaveWriteOutcome,
    CodeCollabV3ScanError, CodeCollabV3SearchEntry, CodeCollabV3SearchOrder,
    CodeCollabV3SearchPage, CodeCollabV3StreamsAuthKind, CodeCollabV3StreamsAuthPort,
    CodeCollabV3StreamsAuthRequest, CodeCollabV3StreamsContextSnapshot,
    CodeCollabV3StreamsVerifiedGrant, CodeCollabV3UnchangedResponse, CodeCollabV3UnchangedStatus,
    CodeCollabV3UnknownStatus, CodeCollabV3UploadExpiredStatus, CodeCollabV3UploadingStatus,
    CodeCollabV3VerifiedFileRead, CodeCollabV3VerifiedStreamsCaller, CustomCommandSpec,
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    DelegatedResultRecord, DiffCaptureScope, DiffFileEntry, DirectoryChildEntry, DirectoryListPage,
    EntitlementStatus, EpochMs, ErrorCode, ErrorDisposition, FileSearchResult, HistoryBlock,
    HistoryTurnRecord, IdGeneratorPort, InboxCategory, LODY_MACHINE_MONITOR_STATE_TTL_MS,
    LocalImageSource, LocalMachineRegistration, LocalProjectGitSummary, LocalProjectId,
    LocalProjectRecord, LocalProjectRemovalPreflight, LocalProjectWorktreeCleanupItem,
    LocalWorkspace, LocalWorkspaceState, LocalWorkspacesPort, LoroMetaSessionInfo,
    LoroPendingUserTurn, LoroSessionControlSnapshot, LoroSessionDocMutation,
    MAX_SCHEDULE_PROMPT_BYTES, MachineDiskInfo, MachineId, MachineIdentityRestoreOutcome,
    MachineLifecycleCapability, MachineMonitorObserverState, MachineMonitorResourceUsage,
    MachineMonitorSampler, MachineMonitorSnapshot, MachineResourceInfo, MachineStatusSnapshot,
    McpEnvVar, McpHttpHeader, McpServerMount, McpServerTransport, MonitorLeaseEffect,
    MonitorLeaseMachine, MonitorLeasePhase, MonotonicMs, PendingInboxInputSummary,
    PermissionDecision, PlatformCapability, PortError, PortErrorKind, PortResult,
    PrepareAttachmentRequest, PrepareLocalImageRequest, PreparedAttachmentResult,
    PreparedProjectAdd, PreparedSessionImage, PreviewCandidateRecord, ProfileId,
    ProjectFileReadResult, ProjectHistoryAction, ProjectHistoryPort, ProjectHistoryProvider,
    ProjectHistoryRequest, ProjectLocalMemberProbe, ProjectSkillEntry, ProjectSkillGroupEntry,
    ProjectSkillsListing, ProjectSubmoduleProbe, RemoteCatalogBootstrap, RemoteCatalogWorkspace,
    RemoteCloudDiagnostics, RemoteMachinePresence, RemoteRegistrationState, RemoteSyncBridge,
    RemoteSyncContext, RemoteSyncHandle, RemoteWorkspaceDiagnostic, ResolveLocalAttachmentRequest,
    ResolveLocalImageRequest, ResolvedLocalAttachment, RoomChangedNotifier, RoomObserverGeneration,
    RoostRawEntryRecord, SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES,
    SESSION_FILE_PART_SIZE_BYTES, SESSION_FILE_PREVIEW_SNIFF_BYTES, SESSION_IMAGE_MAX_COUNT,
    SESSION_IMAGE_MAX_SIZE_BYTES, SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES, ScannedFileEntry,
    ScannedFileIndex, ScheduleEditPatch, ScheduleListResult, ScheduleProposalOutcome,
    ScheduleRecord, SendLocalFilesRequest, SentLocalFileRecord, SequentialIdGenerator,
    SessionAttachmentPort, SessionForkErrorCode, SessionForkPort, SessionForkResponse,
    SessionForkSpec, SessionGenerateTitleErrorCode, SessionGenerateTitleOutcome,
    SessionGenerateTitleRequest, SessionGoalDisposition, SessionGoalOutcome, SessionGoalRequest,
    SessionHistoryReadResult, SessionHistoryRpcPort, SessionHistorySubscriptionSink,
    SessionHistoryWriteResult, SessionId, SessionLiveActivity, SessionLiveStatus,
    SessionMetaSnapshot, SessionTitleGoalPort, SteerVerdict, StorageLeaseMode,
    TERMINAL_MAX_PER_SESSION, TerminalAttachReplay, TerminalEventSink, TerminalOpenOutcome,
    TerminalOutboundEvent, TerminalSnapshot, TurnDiffSummary, TurnId, TurnTerminalOutcome,
    UploadedSessionFile, UploadedSessionImage, UserId, VerifiedPrincipal, VirtualClock,
    WorkspaceBundleExportSummary, WorkspaceBundleGap, WorkspaceBundleImportCounts,
    WorkspaceBundleImportOutcome, WorkspaceBundlePlan, WorkspaceBundlePlanRoom,
    WorkspaceBundlePort, WorkspaceCatalogBaselineStatus, WorkspaceId, WorkspaceMove,
    WorkspaceMoveProgress, WorkspaceSecurityMode, encode_uri_component,
    get_machine_monitor_observer_key, get_machine_monitor_snapshot_key, is_local_workspace_id,
    is_valid_v3_accept_encodings, is_valid_v3_content_key, is_valid_v3_diff_rel_path,
    is_valid_v3_rel_file_path, is_valid_v3_root_id, is_valid_v3_save_id, is_valid_v3_sha256_digest,
    is_valid_v3_text_format, parse_v3_diff_read_request, parse_v3_diff_request,
    platform_machine_monitor_sample_ms, validate_v3_diff_read_request, validate_v3_diff_request,
    validate_v3_query_file_params, validate_v3_query_request, validate_v3_read_request,
    validate_v3_save_request,
};
pub use machine_agent_config::{
    ParsedMachineAgentConfigRpc, authorize_machine_agent_config_caller,
    parse_machine_agent_config_rpc_params,
};
pub use mcp_catalog::{
    DEFAULT_MCP_CATALOG_LIMIT, DEFAULT_MCP_SCHEDULE_LIMIT, MAX_MCP_CATALOG_CURSOR_CHARS,
    MAX_MCP_CATALOG_LIMIT, MAX_MCP_CATALOG_QUERY_CHARS, MAX_MCP_SCHEDULE_OFFSET, McpCatalogBotKind,
    McpCatalogBotScope, McpCatalogBotsQuery, McpCatalogMachineQuery,
    McpCatalogMachineScopedListQuery, McpCatalogMcpQuery, McpCatalogOutcome,
    McpCatalogProjectQuery, McpCatalogQuery, McpCatalogResourceQuery, McpCatalogScheduleAction,
    McpCatalogSource, McpMachineOnlineStatus, McpProjectKind, ParsedMcpCatalogCall,
    parse_lody_catalog_call,
};
pub use mcp_extra_tools::{
    MAX_MCP_CATALOG_ENTRIES, MAX_MCP_COMMAND_BATCH_SIZE, MAX_MCP_CONFIG_BYTES,
    MAX_MCP_DESCRIPTION_LENGTH, MAX_MCP_NAME_LENGTH, MAX_MCP_SESSION_TITLE_CHARS,
    MAX_MCP_STRING_LENGTH, MAX_PR_URL_LEN, McpAgentRolePatch, McpAgentRoleProposalCommand,
    McpAgentRoleProposalRequest, McpConfigureConnection, McpConfigureServerRequest,
    McpOperationCancelRequest, McpSessionCreateOptionsRequest, McpSessionManageAction,
    McpSessionManageRequest, McpSessionRenameItem, is_valid_env_var_name,
    normalize_agent_role_mention_slug, parse_lody_agent_role_call, parse_lody_mcp_configure_call,
    parse_lody_operation_cancel_call, parse_lody_session_create_options_call,
    parse_lody_session_manage_call,
};
pub use mcp_session_orchestration::{
    McpChatRequest, McpCreateRequest, McpOperationGetRequest, McpOperationListRequest,
    McpOrchestrationOutcome,
};
pub use mcp_session_read::{
    DEFAULT_MCP_SESSION_HISTORY_LIMIT, DEFAULT_MCP_SESSION_HISTORY_TOKENS,
    DEFAULT_MCP_SESSION_LIST_LIMIT, MAX_MCP_SESSION_HISTORY_BYTES, MAX_MCP_SESSION_HISTORY_CHARS,
    MAX_MCP_SESSION_HISTORY_LIMIT, MAX_MCP_SESSION_HISTORY_TOKENS, MAX_MCP_SESSION_LIST_LIMIT,
    MAX_MCP_STATUS_BATCH_SIZE, McpErrorEnvelope, McpExecutionContextFilter, McpPullRequestFilter,
    McpSessionArchiveScope, McpSessionCancelOutcome, McpSessionHistoryQuery, McpSessionListQuery,
    McpSessionReadOutcome, McpSessionStatusItem, McpSessionStatusesPayload, McpStructuredError,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpHttpEndpointConfig {
    pub url: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionRuntimeStatus {
    pub session_id: SessionId,
    pub execution_state: String,
    pub phase: String,
    pub active_turn_id: Option<TurnId>,
}

/// Verified active invocation context resolved by the daemon runtime for `session/call-tool`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionToolInvocationContext {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub machine_id: MachineId,
    pub turn_id: Option<TurnId>,
    pub requester_user_id: UserId,
    pub workdir: Option<PathBuf>,
    pub fallback_workdir: PathBuf,
}

/// Trusted daemon account source for `session/call-tool`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionToolAccountBinding {
    /// Pure local-only daemon without a connected backend; binds to local daemon identity.
    LocalOnly,
    /// Connected backend with a verified current login account (ignores stale machine owner).
    Authenticated(UserId),
    /// Connected backend with no active login session (must fail closed).
    Unauthenticated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum AppCommand {
    ConfigureBackendProfile {
        profile: Box<BackendProfile>,
    },
    ClearBackendProfile,
    RestoreMachineId {
        target_machine_id: String,
        active_host_pid: Option<u32>,
    },
    AttachWorkspace {
        workspace_id: WorkspaceId,
        security_mode: Option<WorkspaceSecurityMode>,
    },
    DetachWorkspace {
        workspace_id: WorkspaceId,
        erase_local_state: bool,
    },
    RegisterProject {
        name: String,
        root_path: PathBuf,
    },
    RegisterWorkspaceProject {
        workspace_id: WorkspaceId,
        /// Absent: a registered project keeps its name, a new one takes its folder's.
        name: Option<String>,
        root_path: PathBuf,
    },
    RenameProject {
        workspace_id: WorkspaceId,
        local_project_id: LocalProjectId,
        name: String,
    },
    DeleteProject {
        workspace_id: WorkspaceId,
        local_project_id: LocalProjectId,
    },
    CreateLocalDirectory {
        parent_path: PathBuf,
        name: String,
    },
    CheckoutProjectBranch {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        branch_name: String,
    },
    CreateSession {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: TurnId,
        local_project_id: Option<LocalProjectId>,
        base_branch: Option<String>,
        #[serde(default)]
        new_branch: Option<String>,
        use_worktree: bool,
        adapter_id: String,
        custom_acp: Option<CustomCommandSpec>,
        #[serde(default)]
        mcp_server_ids: Vec<String>,
        prompt: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        mode_id: Option<String>,
        #[serde(default)]
        model_id: Option<String>,
    },
    SendChat {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: TurnId,
        custom_acp: Option<CustomCommandSpec>,
        #[serde(default)]
        mcp_server_ids: Vec<String>,
        prompt: String,
        #[serde(default)]
        mode_id: Option<String>,
        #[serde(default)]
        model_id: Option<String>,
    },
    SteerTurn {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: TurnId,
        prompt: String,
    },
    CancelSession {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        #[serde(default)]
        turn_id: Option<TurnId>,
        #[serde(default)]
        subagent_task_id: Option<String>,
        #[serde(default)]
        cancel_id: Option<String>,
        pause_inbox: bool,
    },
    McpCancelSession {
        workspace_id: WorkspaceId,
        #[serde(default)]
        invoking_session_id: Option<SessionId>,
        session_id: String,
        #[serde(default)]
        turn_id: Option<TurnId>,
        #[serde(default)]
        subagent_task_id: Option<String>,
    },
    ReplyPermission {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        decision: PermissionDecision,
    },
    McpSessionCreate {
        req: McpCreateRequest,
    },
    McpSessionChat {
        req: McpChatRequest,
    },
    McpOperationCancel {
        req: McpOperationCancelRequest,
    },
    McpConfigureServer {
        req: McpConfigureServerRequest,
    },
    McpAgentRolePropose {
        req: McpAgentRoleProposalRequest,
    },
    McpSessionManage {
        req: McpSessionManageRequest,
    },
    ArchiveSession {
        workspace_id: WorkspaceId,
        session_id: SessionId,
    },
    DeliverSessionInbox {
        req: SessionInboxDeliverRequest,
    },
    ProposeSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: SessionId,
        request_id: String,
        title: String,
        prompt_text: String,
        rule: Value,
    },
    ProposeScheduleEdit {
        workspace_id: WorkspaceId,
        invoking_session_id: SessionId,
        schedule_id: String,
        request_id: String,
        patch: ScheduleEditPatch,
    },
    PauseSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
    },
    CreateSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    },
    EditSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    },
    ResumeSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
    },
    DeleteSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
    },
    RunSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
    },
    AutomationRegister {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        target_session_id: Option<SessionId>,
        registration: AutomationRegistrationInput,
    },
    AutomationRun {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        target_session_id: Option<SessionId>,
        run_spec: AutomationRunInput,
    },
    AutomationConfigure {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        target_session_id: Option<SessionId>,
        settings: Value,
    },
    AutomationCancel {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        item_id: String,
    },
    TickWorkspaceSchedulers {
        workspace_id: WorkspaceId,
        now_ms: Option<i64>,
    },
    TerminalOpen {
        session_id: SessionId,
        cols: u16,
        rows: u16,
    },
    TerminalAttach {
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    TerminalInput {
        terminal_id: String,
        data: String,
    },
    TerminalResize {
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    TerminalClose {
        terminal_id: String,
    },
    TerminalCloseSession {
        session_id: SessionId,
    },
    WithdrawQueuedInput {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: TurnId,
    },
    ReportPreviewCandidate {
        workspace_id: WorkspaceId,
        candidate: PreviewCandidateRecord,
    },
}

impl AppCommand {
    pub fn target_workspace(&self) -> Option<&WorkspaceId> {
        match self {
            Self::AttachWorkspace { workspace_id, .. }
            | Self::DetachWorkspace { workspace_id, .. }
            | Self::CreateSession { workspace_id, .. }
            | Self::SendChat { workspace_id, .. }
            | Self::SteerTurn { workspace_id, .. }
            | Self::CancelSession { workspace_id, .. }
            | Self::McpCancelSession { workspace_id, .. }
            | Self::ReplyPermission { workspace_id, .. }
            | Self::McpSessionCreate {
                req: McpCreateRequest { workspace_id, .. },
            }
            | Self::McpSessionChat {
                req: McpChatRequest { workspace_id, .. },
            }
            | Self::McpOperationCancel {
                req: McpOperationCancelRequest { workspace_id, .. },
            }
            | Self::McpConfigureServer {
                req: McpConfigureServerRequest { workspace_id, .. },
            }
            | Self::McpAgentRolePropose {
                req: McpAgentRoleProposalRequest { workspace_id, .. },
            }
            | Self::McpSessionManage {
                req: McpSessionManageRequest { workspace_id, .. },
            }
            | Self::ArchiveSession { workspace_id, .. }
            | Self::ProposeSchedule { workspace_id, .. }
            | Self::ProposeScheduleEdit { workspace_id, .. }
            | Self::PauseSchedule { workspace_id, .. }
            | Self::CreateSchedule { workspace_id, .. }
            | Self::EditSchedule { workspace_id, .. }
            | Self::ResumeSchedule { workspace_id, .. }
            | Self::DeleteSchedule { workspace_id, .. }
            | Self::RunSchedule { workspace_id, .. }
            | Self::AutomationRegister { workspace_id, .. }
            | Self::AutomationRun { workspace_id, .. }
            | Self::AutomationConfigure { workspace_id, .. }
            | Self::AutomationCancel { workspace_id, .. }
            | Self::TickWorkspaceSchedulers { workspace_id, .. }
            | Self::CheckoutProjectBranch { workspace_id, .. }
            | Self::RegisterWorkspaceProject { workspace_id, .. }
            | Self::DeleteProject { workspace_id, .. }
            | Self::RenameProject { workspace_id, .. }
            | Self::WithdrawQueuedInput { workspace_id, .. }
            | Self::ReportPreviewCandidate { workspace_id, .. } => Some(workspace_id),
            Self::ConfigureBackendProfile { .. }
            | Self::ClearBackendProfile
            | Self::RestoreMachineId { .. }
            | Self::RegisterProject { .. }
            | Self::CreateLocalDirectory { .. }
            | Self::TerminalOpen { .. }
            | Self::TerminalAttach { .. }
            | Self::TerminalInput { .. }
            | Self::TerminalResize { .. }
            | Self::TerminalClose { .. }
            | Self::TerminalCloseSession { .. }
            | Self::DeliverSessionInbox { .. } => None,
        }
    }

    /// Returns `true` unless the command is explicitly allowlisted for non-local-host principals.
    ///
    /// Fail-closed: any newly added `AppCommand` variant defaults to requiring `LocalHost`
    /// authority until intentionally admitted here.
    pub fn requires_local_host_authority(&self) -> bool {
        !matches!(
            self,
            Self::CreateSession { .. }
                | Self::SendChat { .. }
                | Self::SteerTurn { .. }
                | Self::CancelSession { .. }
                | Self::McpCancelSession { .. }
                | Self::ReplyPermission { .. }
                | Self::McpSessionCreate { .. }
                | Self::McpSessionChat { .. }
                | Self::McpOperationCancel { .. }
                | Self::McpConfigureServer { .. }
                | Self::McpAgentRolePropose { .. }
                | Self::McpSessionManage { .. }
                | Self::ArchiveSession { .. }
                | Self::ProposeSchedule { .. }
                | Self::ProposeScheduleEdit { .. }
                | Self::PauseSchedule { .. }
                | Self::AutomationRegister { .. }
                | Self::AutomationRun { .. }
                | Self::AutomationConfigure { .. }
                | Self::AutomationCancel { .. }
                | Self::WithdrawQueuedInput { .. }
                | Self::ReportPreviewCandidate { .. }
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "query", rename_all = "snake_case")]
pub enum AppQuery {
    DaemonStatus,
    MachineIdentity,
    ListAttachedWorkspaces,
    ListProjects,
    ResolveProjectWorkspace {
        requested: Option<WorkspaceId>,
    },
    /// The host can list projects grouped by workspace without selecting a write target.
    ListProjectCatalog {
        requested: Option<WorkspaceId>,
    },
    ListWorkspaceProjects {
        workspace_id: WorkspaceId,
    },
    PrepareProjectAdd {
        root_path: PathBuf,
        inspect: bool,
    },
    PreflightProjectRemoval {
        workspace_id: WorkspaceId,
        local_project_id: LocalProjectId,
    },
    ListBrowseRoots {
        home_dir: PathBuf,
    },
    BrowseLocalDirectory {
        home_dir: PathBuf,
        browse_query: BrowseDirectoryQuery,
    },
    InspectProjectGitSummary {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
    },
    ProbeLocalProjectMember {
        workspace_id: WorkspaceId,
        local_project_id: LocalProjectId,
    },
    ListProjectBranches {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        branch_query: BranchListQuery,
    },
    SearchProjectFiles {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        search_query: String,
        limit: usize,
    },
    ListProjectFiles {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        max_files: usize,
    },
    ListProjectDirectory {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        relative_path: String,
        limit: usize,
    },
    ReadProjectFile {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        relative_path: String,
        max_bytes: usize,
    },
    ListProjectSkills {
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        root_path: Option<PathBuf>,
        skill_dirs: Vec<String>,
        known_fingerprint: Option<String>,
        include_display_names: bool,
    },
    ListGlobalSkills {
        home_dir: PathBuf,
        known_fingerprint: Option<String>,
        data_dir: Option<PathBuf>,
        magpie_gateway_url: Option<String>,
        include_display_names: bool,
    },
    ListWorktreeFiles {
        workspace_id: WorkspaceId,
        repo_key: String,
        session_id: SessionId,
        max_files: usize,
    },
    ReadWorktreeFile {
        workspace_id: WorkspaceId,
        repo_key: String,
        session_id: SessionId,
        relative_path: String,
        max_bytes: usize,
    },
    ListSessions {
        workspace_id: WorkspaceId,
    },
    GetSessionStatuses {
        workspace_id: WorkspaceId,
        session_ids: Vec<SessionId>,
    },
    GetSessionHistory {
        workspace_id: WorkspaceId,
        session_id: SessionId,
    },
    /// Visible CLI transcript. Only a local host can request a CLI-sized page.
    /// Keeping this out of serialized queries leaves the MCP limits unconditional.
    #[serde(skip)]
    CliSessionHistory {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        window: history_query::CliHistoryWindow,
    },
    McpListSessions {
        workspace_id: WorkspaceId,
        params: McpSessionListQuery,
    },
    McpGetSessionStatuses {
        workspace_id: WorkspaceId,
        session_ids: Vec<String>,
    },
    McpGetSessionHistory {
        workspace_id: WorkspaceId,
        params: McpSessionHistoryQuery,
    },
    McpCatalog {
        workspace_id: WorkspaceId,
        params: McpCatalogQuery,
    },
    McpOperationGet {
        req: McpOperationGetRequest,
    },
    McpOperationList {
        req: McpOperationListRequest,
    },
    McpSessionCreateOptions {
        req: McpSessionCreateOptionsRequest,
    },
    GetTurnDiff {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: TurnId,
    },
    ScanProjectFiles {
        root_path: PathBuf,
    },
    ListSchedules {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        filter_query: Option<String>,
        limit: usize,
        offset: usize,
    },
    GetSchedule {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
    },
    AutomationSettings {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        target_session_id: Option<SessionId>,
    },
    AutomationList {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        target_session_id: Option<SessionId>,
    },
    AutomationShow {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        item_id: String,
    },
    AutomationActivities {
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        target_session_id: Option<SessionId>,
        limit: usize,
        before: Option<AutomationActivityCursor>,
    },
    ListTerminals {
        session_id: SessionId,
    },
    ListSessionQueue {
        workspace_id: WorkspaceId,
        session_id: SessionId,
    },
    McpListSessionQueue {
        workspace_id: WorkspaceId,
        invoking_session_id: SessionId,
        session_id: String,
    },
    ListPreviewCandidates {
        workspace_id: WorkspaceId,
    },
}

impl AppQuery {
    pub fn target_workspace(&self) -> Option<&WorkspaceId> {
        match self {
            Self::InspectProjectGitSummary { workspace_id, .. }
            | Self::ProbeLocalProjectMember { workspace_id, .. }
            | Self::PreflightProjectRemoval { workspace_id, .. }
            | Self::ListWorkspaceProjects { workspace_id }
            | Self::ListProjectBranches { workspace_id, .. }
            | Self::SearchProjectFiles { workspace_id, .. }
            | Self::ListProjectFiles { workspace_id, .. }
            | Self::ListProjectDirectory { workspace_id, .. }
            | Self::ReadProjectFile { workspace_id, .. }
            | Self::ListProjectSkills { workspace_id, .. }
            | Self::ListWorktreeFiles { workspace_id, .. }
            | Self::ReadWorktreeFile { workspace_id, .. }
            | Self::ListSessions { workspace_id }
            | Self::GetSessionStatuses { workspace_id, .. }
            | Self::GetSessionHistory { workspace_id, .. }
            | Self::CliSessionHistory { workspace_id, .. }
            | Self::McpListSessions { workspace_id, .. }
            | Self::McpGetSessionStatuses { workspace_id, .. }
            | Self::McpGetSessionHistory { workspace_id, .. }
            | Self::McpCatalog { workspace_id, .. }
            | AppQuery::McpOperationGet {
                req: McpOperationGetRequest { workspace_id, .. },
            }
            | AppQuery::McpOperationList {
                req: McpOperationListRequest { workspace_id, .. },
            }
            | AppQuery::McpSessionCreateOptions {
                req: McpSessionCreateOptionsRequest { workspace_id, .. },
            }
            | Self::GetTurnDiff { workspace_id, .. }
            | Self::ListSchedules { workspace_id, .. }
            | Self::GetSchedule { workspace_id, .. }
            | Self::AutomationSettings { workspace_id, .. }
            | Self::AutomationList { workspace_id, .. }
            | Self::AutomationShow { workspace_id, .. }
            | Self::AutomationActivities { workspace_id, .. }
            | Self::ListSessionQueue { workspace_id, .. }
            | Self::McpListSessionQueue { workspace_id, .. }
            | Self::ListPreviewCandidates { workspace_id } => Some(workspace_id),
            Self::DaemonStatus
            | Self::MachineIdentity
            | Self::ListAttachedWorkspaces
            | Self::ListProjects
            | Self::ResolveProjectWorkspace { .. }
            | Self::ListProjectCatalog { .. }
            | Self::PrepareProjectAdd { .. }
            | Self::ListBrowseRoots { .. }
            | Self::BrowseLocalDirectory { .. }
            | Self::ListGlobalSkills { .. }
            | Self::ScanProjectFiles { .. }
            | Self::ListTerminals { .. } => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonStatusView {
    pub machine_id: MachineId,
    pub connected: bool,
    pub active_profile_id: ProfileId,
    pub server_origin: Option<String>,
    pub storage_lease_mode: StorageLeaseMode,
    pub capabilities: CapabilitySet,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachedWorkspaceView {
    pub workspace_id: WorkspaceId,
    pub security_mode: WorkspaceSecurityMode,
    pub active_session_count: usize,
}

/// Optional provenance metadata attached to an external `/session-inbox-deliver` message.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInboxDeliverMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_type: Option<String>,
}

/// Request payload for `POST /session-inbox-deliver`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInboxDeliverRequest {
    pub source: String,
    pub session_id: SessionId,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<SessionInboxDeliverMetadata>,
}

/// Wire-compatible response for `POST /session-inbox-deliver`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SessionInboxDeliverOutcome {
    Queued {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "userTurnId")]
        user_turn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deduplicated: Option<bool>,
    },
    Retry {
        reason: String,
    },
    Unsubscribe {
        reason: String,
    },
}

/// Projects registered on this machine in a single visible workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceProjects {
    pub workspace_id: WorkspaceId,
    pub workspace_name: String,
    pub projects: Vec<LocalProjectRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AppResponse {
    DaemonStatus(DaemonStatusView),
    MachineIdentity {
        machine_id: MachineId,
    },
    MachineIdRestored(MachineIdentityRestoreOutcome),
    ProfileConfigured {
        profile_id: ProfileId,
    },
    ProfileCleared,
    WorkspaceAttached(AttachedWorkspaceView),
    WorkspaceDetached {
        workspace_id: WorkspaceId,
        drained_sessions: usize,
    },
    AttachedWorkspacesListed {
        workspaces: Vec<AttachedWorkspaceView>,
    },
    ProjectWorkspaceResolved {
        workspace_id: WorkspaceId,
        name: String,
    },
    ProjectCatalogListed {
        workspaces: Vec<WorkspaceProjects>,
    },
    ProjectRegistered(LocalProjectRecord),
    ProjectDeleted(LocalProjectRecord),
    ProjectRenamed(LocalProjectRecord),
    ProjectAddPrepared(PreparedProjectAdd),
    ProjectRemovalPreflight(LocalProjectRemovalPreflight),
    BrowseRootsListed(BrowseRootsInfo),
    LocalDirectoryBrowsed(BrowseDirectoryPage),
    LocalDirectoryCreated {
        path: PathBuf,
    },
    ProjectsListed {
        projects: Vec<LocalProjectRecord>,
    },
    ProjectGitSummary(LocalProjectGitSummary),
    ProjectLocalMemberProbe(lody_ports::ProjectLocalMemberProbe),
    ProjectBranchesListed(BranchListPage),
    ProjectBranchCheckedOut(CheckoutBranchOutcome),
    ProjectFilesSearched(FileSearchResult),
    ProjectFilesListed(FileSearchResult),
    ProjectDirectoryListed(DirectoryListPage),
    ProjectFileRead {
        file: Option<ProjectFileReadResult>,
    },
    ProjectSkillsListed(ProjectSkillsListing),
    SessionAccepted {
        session_id: SessionId,
        turn_id: TurnId,
    },
    TurnSteered {
        session_id: SessionId,
        verdict: SteerVerdict,
    },
    SessionCancelled {
        session_id: SessionId,
        #[serde(default)]
        applied: bool,
    },
    McpSessionCancel(McpSessionCancelOutcome),
    PermissionReplied {
        session_id: SessionId,
        request_id: String,
    },
    SessionArchived {
        session_id: SessionId,
    },
    SessionInboxDelivered(SessionInboxDeliverOutcome),
    SessionsListed {
        sessions: Vec<SessionMetaSnapshot>,
    },
    SessionStatuses {
        statuses: Vec<SessionRuntimeStatus>,
    },
    SessionHistory {
        turns: Vec<HistoryTurnRecord>,
    },
    McpSessionRead(McpSessionReadOutcome),
    McpCatalog(McpCatalogOutcome),
    McpOrchestration(McpOrchestrationOutcome),
    TurnDiff {
        diff: Option<TurnDiffSummary>,
    },
    ProjectFilesScanned {
        index: ScannedFileIndex,
    },
    SchedulesListed {
        result: ScheduleListResult,
    },
    ScheduleRead {
        schedule: Option<ScheduleRecord>,
    },
    ScheduleProposed(ScheduleProposalOutcome),
    SchedulePaused {
        schedule_id: String,
        changed: bool,
    },
    ScheduleMutated {
        schedule_id: String,
    },
    AutomationResult {
        payload: Value,
    },
    SchedulersTicked {
        next_wake_ms: Option<i64>,
    },
    TerminalsListed {
        session_id: SessionId,
        terminals: Vec<TerminalSnapshot>,
    },
    TerminalOpened(TerminalOpenOutcome),
    TerminalAttached(TerminalAttachReplay),
    TerminalAck,
    SessionQueueListed {
        session_id: SessionId,
        items: Vec<PendingInboxInputSummary>,
    },
    QueuedInputWithdrawn {
        session_id: SessionId,
        turn_id: TurnId,
        withdrawn: bool,
    },
    PreviewCandidateReported(PreviewCandidateRecord),
    PreviewCandidatesListed {
        candidates: Vec<PreviewCandidateRecord>,
    },
}

/// Result of a daemon `session/steer` RPC including optional execution recovery ownership.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSteerRpcOutcome {
    pub applied: bool,
    pub recovery_owned: bool,
    pub disposition: &'static str,
    pub error: Option<String>,
}

impl SessionSteerRpcOutcome {
    /// Maps a local host/non-Roost `SteerVerdict` result to an unowned wire outcome.
    pub fn from_unowned_verdict_result(res: PortResult<SteerVerdict>) -> PortResult<Self> {
        match res {
            Ok(SteerVerdict::Applied) => Ok(Self {
                applied: true,
                recovery_owned: false,
                disposition: "applied",
                error: None,
            }),
            Ok(SteerVerdict::NotApplied) => Ok(Self {
                applied: false,
                recovery_owned: false,
                disposition: "no-active-turn",
                error: None,
            }),
            Ok(SteerVerdict::Unknown) => Ok(Self {
                applied: false,
                recovery_owned: false,
                disposition: "delivery-unknown",
                error: None,
            }),
            Err(err) if err.kind == PortErrorKind::NotFound => Ok(Self {
                applied: false,
                recovery_owned: false,
                disposition: "no-active-turn",
                error: None,
            }),
            Err(err) if err.kind == PortErrorKind::Conflict => {
                let (disposition, error) = match err.message.as_str() {
                    "session_not_running" | "session_cancelling" => ("no-active-turn", None),
                    _ => ("busy", Some(err.message)),
                };
                Ok(Self {
                    applied: false,
                    recovery_owned: false,
                    disposition,
                    error,
                })
            }
            Err(err) => Err(err),
        }
    }
}

pub fn enforce_command_policy(caller: &VerifiedPrincipal, cmd: &AppCommand) -> PortResult<()> {
    if cmd.requires_local_host_authority() && !caller.has_local_host_authority() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "host configuration, machine identity restore, workspace mount control, local terminals, and local project registration require local host authority",
        ));
    }

    if let VerifiedPrincipal::AgentSession {
        workspace_id: caller_ws,
        session_id: caller_sid,
        ..
    } = caller
    {
        if let Some(target_ws) = cmd.target_workspace()
            && target_ws != caller_ws
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot execute commands in another workspace",
            ));
        }

        match cmd {
            AppCommand::McpCancelSession {
                invoking_session_id: Some(invoking_session_id),
                ..
            } if invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal cannot spoof invoking_session_id",
                ));
            }
            AppCommand::McpSessionCreate { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only invoke lody_session_create from its own session",
                ));
            }
            AppCommand::McpSessionChat { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only invoke lody_session_chat from its own session",
                ));
            }
            AppCommand::McpOperationCancel { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only cancel its own operations",
                ));
            }
            AppCommand::McpConfigureServer { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only invoke lody_mcp_configure from its own session",
                ));
            }
            AppCommand::McpAgentRolePropose { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only invoke lody_agent_role from its own session",
                ));
            }
            AppCommand::McpSessionManage { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only invoke lody_session_manage from its own session",
                ));
            }
            AppCommand::ProposeSchedule {
                invoking_session_id,
                ..
            }
            | AppCommand::ProposeScheduleEdit {
                invoking_session_id,
                ..
            } if invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            }
            AppCommand::PauseSchedule {
                invoking_session_id,
                ..
            } if invoking_session_id.as_ref() != Some(caller_sid) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            }
            AppCommand::CreateSchedule { .. }
            | AppCommand::EditSchedule { .. }
            | AppCommand::ResumeSchedule { .. }
            | AppCommand::DeleteSchedule { .. }
            | AppCommand::RunSchedule { .. } => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule enablement requires a human action",
                ));
            }
            AppCommand::AutomationRegister {
                invoking_session_id,
                ..
            }
            | AppCommand::AutomationRun {
                invoking_session_id,
                ..
            }
            | AppCommand::AutomationConfigure {
                invoking_session_id,
                ..
            }
            | AppCommand::AutomationCancel {
                invoking_session_id,
                ..
            } if invoking_session_id.as_ref() != Some(caller_sid) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AUTOMATION_PERMISSION_DENIED",
                ));
            }
            _ => {}
        }
    }

    Ok(())
}

pub fn enforce_query_policy(caller: &VerifiedPrincipal, query: &AppQuery) -> PortResult<()> {
    if matches!(query, AppQuery::CliSessionHistory { .. }) && !caller.has_local_host_authority() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "CLI transcript reads require local host authority",
        ));
    }
    if matches!(
        query,
        AppQuery::ResolveProjectWorkspace { .. } | AppQuery::ListProjectCatalog { .. }
    ) && !caller.has_local_host_authority()
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "project workspace selection requires local host authority",
        ));
    }
    if caller.is_remote()
        && matches!(
            query,
            AppQuery::ListProjects | AppQuery::ListWorkspaceProjects { .. }
        )
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "the local project catalog requires a local host or agent session",
        ));
    }
    if let VerifiedPrincipal::AgentSession {
        workspace_id: caller_ws,
        session_id: caller_sid,
        ..
    } = caller
    {
        if let Some(target_ws) = query.target_workspace()
            && target_ws.0 != "*"
            && target_ws != caller_ws
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot query another workspace",
            ));
        }

        match query {
            AppQuery::PrepareProjectAdd { .. }
            | AppQuery::ListBrowseRoots { .. }
            | AppQuery::BrowseLocalDirectory { .. }
            | AppQuery::ListGlobalSkills { .. } => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "host filesystem browse queries require local host or workspace member authority",
                ));
            }
            AppQuery::ListSchedules {
                invoking_session_id,
                ..
            }
            | AppQuery::GetSchedule {
                invoking_session_id,
                ..
            } if invoking_session_id.as_ref() != Some(caller_sid) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedule tools require the invoking Session owner",
                ));
            }
            AppQuery::McpOperationGet { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only query its own operations",
                ));
            }
            AppQuery::McpOperationList { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only list its own operations",
                ));
            }
            AppQuery::McpSessionCreateOptions { req } if &req.invoking_session_id != caller_sid => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal can only query create options from its own session",
                ));
            }
            AppQuery::AutomationSettings {
                invoking_session_id,
                ..
            }
            | AppQuery::AutomationList {
                invoking_session_id,
                ..
            }
            | AppQuery::AutomationShow {
                invoking_session_id,
                ..
            }
            | AppQuery::AutomationActivities {
                invoking_session_id,
                ..
            } if invoking_session_id.as_ref() != Some(caller_sid) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AUTOMATION_PERMISSION_DENIED",
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Host-verified workflow grant context for encrypted `plugin/catalog` and `plugin/control` RPCs.
#[derive(Debug, Clone, Default)]
pub struct EncryptedPluginWorkflowContext {
    pub target_device: Option<String>,
    pub grant_signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteE2eeRpcEnvelope {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub request_id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    pub requester_device_id_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e2ee_intent: Option<String>,
}

/// Host-local E2EE control-plane port injected into [`DaemonRuntime`].
pub trait LocalE2eeControlPort: Send + Sync {
    /// Prepare or activate a machine identity through the authenticated local control socket.
    fn handle_local_e2ee_pairing(&self, payload: Value) -> PortResult<Value>;

    /// Archive the explicitly selected machine identity after checking account and workspace binding.
    fn handle_local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value>;

    /// Claim a signed desktop offer and install the workspace key.
    fn pair_remote_machine_offer(&self, offer_token: &str, json_output: bool) -> PortResult<Value>;

    /// Summarizes local E2EE custody and workspace state for diagnostics.
    fn e2ee_doctor_summary(&self) -> Value {
        json!({ "enabled": false, "workspaces": [] })
    }

    /// Returns whether `workspace_id` is currently managed as an encrypted workspace.
    fn is_workspace_encrypted(&self, _workspace_id: &str) -> bool {
        false
    }

    /// Streams, encrypts (4 MiB AES-256-GCM chunks), and uploads an attachment for an E2EE session.
    fn upload_encrypted_file(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _kind: &str,
        _file_path: &std::path::Path,
        _file_name: &str,
        _mime_type: &str,
    ) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_attachment_unavailable",
        ))
    }

    /// Returns the plaintext cloud attachment upload/download port if configured and authenticated.
    fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
        None
    }

    /// Persists uploaded image or file items into session history when the session exists in
    /// workspace metadata, returning `Ok(Some((history_entry_id, attached_to)))`, or `Ok(None)`
    /// when the session has no metadata doc yet.
    fn record_uploaded_session_attachments(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _kind: &str,
        _items: &[Value],
    ) -> PortResult<Option<(String, String)>> {
        Ok(None)
    }

    /// Downloads, AEAD-verifies, and decrypts an encrypted attachment manifest to `dest_path`.
    fn download_encrypted_file(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _manifest: &Value,
        _dest_path: &std::path::Path,
    ) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_attachment_unavailable",
        ))
    }

    /// Uploads one opaque encrypted Today image chunk (`today-assets/:assetId/chunks/:n`).
    fn put_today_asset_chunk(
        &self,
        _workspace_id: &str,
        _asset_id: &str,
        _index: u32,
        _ciphertext: &[u8],
    ) -> PortResult<()> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_attachment_unavailable",
        ))
    }

    /// Downloads one opaque encrypted Today image chunk.
    fn get_today_asset_chunk(
        &self,
        _workspace_id: &str,
        _asset_id: &str,
        _index: u32,
    ) -> PortResult<Vec<u8>> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_attachment_unavailable",
        ))
    }
}

#[derive(Debug, Clone)]
pub enum SessionInteractionCommand {
    List,
    Respond(Value),
    Hold(Value),
}

pub trait ApplicationService: Send + Sync {
    fn execute(&self, caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse>;
    fn query(&self, caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse>;
    fn set_mcp_http_endpoint(&self, _endpoint: McpHttpEndpointConfig) {}
    fn clear_mcp_http_endpoint(&self, _expected_url: &str) {}
    fn register_terminal_sink(&self, _sink_id: u64, _sink: Arc<dyn TerminalEventSink>) {}
    fn unregister_terminal_sink(&self, _sink_id: u64) {}
    fn drain_for_shutdown(&self) {}
    fn acp_binary_status(
        &self,
        _caller: &VerifiedPrincipal,
        agent_type: &str,
    ) -> PortResult<AcpBinaryStatus> {
        Ok(AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "not-installed".to_string(),
            command: None,
            install_path: None,
            platform_arch: None,
            version: None,
            runtime_update: None,
            current: None,
            required: None,
            error: Some("managed runtime artifacts unavailable".to_string()),
        })
    }
    fn install_acp_binary(
        &self,
        _caller: &VerifiedPrincipal,
        agent_type: &str,
        _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        Ok(AcpBinaryInstallOutcome {
            agent_type: agent_type.to_string(),
            success: false,
            command: None,
            install_path: None,
            version: None,
            error: Some("managed runtime artifacts unavailable".to_string()),
        })
    }
    fn list_machine_pi_extensions(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _config_id: Option<&str>,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("piExtensions"))
    }
    fn proxy_remote_machine_rpc(
        &self,
        _input: lody_ports::RemoteMachineRpcProxyInput,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("machineRpcProxy"))
    }
    fn refresh_local_project_git_metadata(&self) {}
    /// Returns a formatted unread completed-operation notice for MCP tool replies, if any.
    fn mcp_unread_inbox_notice(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> Option<String> {
        None
    }
    /// Workspace RPCs are restricted to approved builtin launch settings.
    fn cloud_provider_check(
        &self,
        _workspace: &WorkspaceId,
        _method: &str,
        _params: &Value,
        _host: &std::collections::BTreeMap<String, String>,
        _binary: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        _auth: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("cloudProviderCheck"))
    }
    /// Handles `machine/memory` RPCs (local, E2EE, or relayed over plaintext Streams).
    fn memory_provider_rpc(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _relayed: bool,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("memoryProviders"))
    }
    fn refresh_acp_capabilities(
        &self,
        _caller: &VerifiedPrincipal,
        _request: &AcpCapabilityRefreshRequest,
        _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        Err(PortError::capability_unavailable("acpCapabilityProbe"))
    }
    fn authenticate_acp(
        &self,
        _caller: &VerifiedPrincipal,
        _request: &AcpAuthenticateRequest,
        _on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        Err(PortError::capability_unavailable("acpAuthentication"))
    }
    fn refresh_provider_rate_limits(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _config_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }
    fn set_data_plane_push_sink(&self, _sink: Arc<dyn DataPlanePushSink>) {}
    fn set_remote_sync_handle(&self, _handle: Arc<dyn RemoteSyncHandle>) {}
    fn mcp_list_tools(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _requester_user_id: Option<&UserId>,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("mcpToolDiscovery"))
    }
    fn mcp_authentication(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _requester_user_id: &UserId,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("mcpLocalAuthentication"))
    }
    fn cloud_diagnostics(&self) -> Option<RemoteCloudDiagnostics> {
        None
    }
    fn trigger_cloud_recheck(&self) -> bool {
        false
    }
    fn notify_data_plane_room_changed(&self, _workspace_id: &WorkspaceId, _room: &DataPlaneRoom) {}
    fn bootstrap_trusted_local_workspace_supervisor(
        &self,
        _workspace_id: &WorkspaceId,
        _owner_user_id: &UserId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    fn machine_monitor_sampler(&self) -> Option<Arc<dyn MachineMonitorSampler>> {
        None
    }
    fn machine_status(
        &self,
        caller: &VerifiedPrincipal,
        _include_disk: bool,
    ) -> PortResult<MachineStatusSnapshot> {
        if caller.is_remote() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "remote principals cannot query local machine status directly",
            ));
        }
        Ok(MachineStatusSnapshot {
            resources: None,
            disk: None,
            lifecycle: MachineLifecycleCapability::unsupported_for_mode("unknown"),
        })
    }
    fn session_interactions(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _command: &SessionInteractionCommand,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "Session interactions unavailable",
        ))
    }
    fn session_live_status(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _include_activity: bool,
    ) -> PortResult<SessionLiveStatus> {
        Ok(SessionLiveStatus {
            state: "unknown".to_string(),
            observed_at_ms: 0,
            reason: None,
            activity: None,
        })
    }
    fn dispatch_session_turn(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn: LoroPendingUserTurn,
    ) -> PortResult<String> {
        Ok("not-owned".to_string())
    }
    fn dispatch_session_turn_with_origin(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn: LoroPendingUserTurn,
        _input_origin: Option<&str>,
    ) -> PortResult<String> {
        self.dispatch_session_turn(caller, workspace_id, session_id, turn)
    }
    /// Handles a daemon `session/steer` RPC with optional Roost recovery ownership.
    fn steer_session_rpc(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        _expected_turn_id: Option<&str>,
        turn: LoroPendingUserTurn,
    ) -> PortResult<SessionSteerRpcOutcome> {
        let res = self.execute(
            caller,
            AppCommand::SteerTurn {
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                turn_id: TurnId(turn.turn_id),
                prompt: turn.prompt,
            },
        );
        match res {
            Ok(AppResponse::TurnSteered { verdict, .. }) => {
                SessionSteerRpcOutcome::from_unowned_verdict_result(Ok(verdict))
            }
            Ok(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected steer response",
            )),
            Err(err) => SessionSteerRpcOutcome::from_unowned_verdict_result(Err(err)),
        }
    }
    fn session_history_rpc(&self) -> Option<Arc<dyn SessionHistoryRpcPort>> {
        None
    }
    /// `session/fork` service; `None` answers every fork with `FORK_UNAVAILABLE`.
    fn session_fork(&self) -> Option<Arc<dyn SessionForkPort>> {
        None
    }
    fn project_history(&self) -> Option<Arc<dyn ProjectHistoryPort>> {
        None
    }
    fn code_collab_rpc(&self) -> Option<Arc<dyn CodeCollabRpcPort>> {
        None
    }
    fn session_title_goal(&self) -> Option<Arc<dyn SessionTitleGoalPort>> {
        None
    }
    fn session_attachments(&self) -> Option<Arc<dyn SessionAttachmentPort>> {
        None
    }
    fn workspace_bundle(&self) -> Option<Arc<dyn WorkspaceBundlePort>> {
        None
    }
    fn local_workspaces(&self) -> Option<Arc<dyn LocalWorkspacesPort>> {
        None
    }
    /// Whether an Agent is working in the workspace.
    fn is_workspace_busy(&self, _workspace_id: &WorkspaceId) -> bool {
        false
    }
    /// Gives `target` a copy of the attachments, images and diffs of `source`.
    fn copy_workspace_files(&self, _source: &WorkspaceId, _target: &WorkspaceId) -> PortResult<()> {
        Err(PortError::capability_unavailable("localWorkspaces"))
    }
    /// Looks for attachments that are only on this machine and uploads them in the background.
    fn upload_workspace_files(&self, _workspace_id: &WorkspaceId) {}
    fn clock(&self) -> Arc<dyn ClockPort> {
        Arc::new(VirtualClock::default())
    }
    fn ids(&self) -> Arc<dyn IdGeneratorPort> {
        Arc::new(SequentialIdGenerator::default())
    }
    /// Prepare or activate a machine identity through the authenticated local control socket.
    /// Implementations verify the account, workspace and handoff pins before changing custody.
    /// Return a v2 pairing receipt or a fixed LocalE2eePairingFailureSchema code as the error message.
    fn local_e2ee_pairing(&self, _payload: Value) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_pairing_unavailable",
        ))
    }

    /// Archive the explicitly selected machine identity after checking account and workspace binding.
    fn local_e2ee_reset_identity(&self, _payload: Value) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_pairing_unavailable",
        ))
    }

    /// Claim a signed desktop offer and install the workspace key. The offer is a secret.
    /// On success return a public receipt with the workspace ID and its account/workspace reference.
    fn pair_remote_machine_offer(
        &self,
        _offer_token: &str,
        _json_output: bool,
    ) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_pairing_unavailable",
        ))
    }

    /// Summarizes local E2EE custody and workspace state for `lody doctor`.
    fn e2ee_doctor_summary(&self) -> Value {
        json!({ "enabled": false, "workspaces": [] })
    }

    /// Returns the last disk-full storage write failure (`SQLITE_FULL` / `ENOSPC`), if any.
    fn storage_write_failure(&self) -> Option<lody_ports::StorageWriteFailureSnapshot> {
        None
    }

    /// Returns whether `workspace_id` is currently managed as an encrypted workspace.
    fn is_workspace_encrypted(&self, _workspace_id: &str) -> bool {
        false
    }

    /// Streams, encrypts (4 MiB AES-256-GCM chunks), and uploads an attachment for an E2EE session.
    fn upload_encrypted_file(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _kind: &str,
        _file_path: &std::path::Path,
        _file_name: &str,
        _mime_type: &str,
    ) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_attachment_unavailable",
        ))
    }

    /// Returns the plaintext cloud attachment upload/download port if configured and authenticated.
    fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
        None
    }

    /// Persists uploaded image or file items into session history when the session exists in
    /// workspace metadata, returning `Ok(Some((history_entry_id, attached_to)))`, or `Ok(None)`
    /// when the session has no metadata doc yet.
    fn record_uploaded_session_attachments(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _kind: &str,
        _items: &[Value],
    ) -> PortResult<Option<(String, String)>> {
        Ok(None)
    }

    /// Downloads, AEAD-verifies, and decrypts an encrypted attachment manifest to `dest_path`.
    fn download_encrypted_file(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _manifest: &Value,
        _dest_path: &std::path::Path,
    ) -> PortResult<Value> {
        Err(PortError::with_code(
            ErrorCode::CapabilityUnavailable,
            "e2ee_attachment_unavailable",
        ))
    }

    fn execute_remote_e2ee_rpc(&self, _request: RemoteE2eeRpcEnvelope) -> PortResult<Value> {
        Err(PortError::capability_unavailable("e2eeRemoteRpc"))
    }
    fn active_invocation_context(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<Option<ActiveInvocationContext>> {
        Ok(None)
    }
    fn session_exists_in_workspace(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    /// An implicit local selector may be rebound only with persisted evidence
    /// of ownership. An actor or a session identifier alone is insufficient.
    fn owns_local_session(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner: &UserId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    /// Verifies whether `requester_user_id` may access `session_id` on this machine, passing
    /// the session's `local_project_id` when present (matching TS `verifySessionMachineAccess`).
    fn verify_session_machine_access(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _requester_user_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }

    /// JSON session controls (cancel, steer, withdraw, terminate, edit-and-resend) for a
    /// caller the transport already authorized.
    fn verified_session_control(
        &self,
        _caller: &VerifiedPrincipal,
        _ws: &WorkspaceId,
        _method: &str,
        _params: Value,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "session control unavailable",
        ))
    }

    /// Cancels every active running turn in `workspace_id` while preserving pending input
    /// (called when remote workspace access or account authentication is revoked).
    fn cancel_active_turns_for_workspace(&self, _workspace_id: &WorkspaceId) {}

    fn has_web_preview(&self) -> bool {
        false
    }
    fn web_preview(
        &self,
        _caller: &VerifiedPrincipal,
        _ws: &WorkspaceId,
        method: &str,
        _params: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        Err(PortError::capability_unavailable(method))
    }

    fn revoke_preview_candidate(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _stop_process: bool,
    ) -> PortResult<bool> {
        Err(PortError::capability_unavailable("session/preview-revoke"))
    }
    fn resolve_session_tool_account_binding(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<SessionToolAccountBinding> {
        Ok(SessionToolAccountBinding::LocalOnly)
    }
    fn resolve_session_tool_invocation_context(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<SessionToolInvocationContext> {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "session tool invocation context is unavailable",
        ))
    }

    fn control_machine_agent_config(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _params: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("machineAgentConfig"))
    }

    /// Runs one `sorbet/*` machine RPC against this machine's Sorbet store.
    fn control_sorbet(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _method: &str,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("sorbetControl"))
    }

    /// Executes machine-scoped Git host control operations (`machine/git-host-control`).
    fn control_machine_git_host(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _params: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("gitHostControl"))
    }

    /// Reads, lists, or searches workspace Today outline notes for MCP `lody_today`.
    fn today_read(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _action: &str,
        _args: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("lody_today"))
    }

    /// Mutates workspace Today outline notes for MCP `lody_today_edit`.
    fn today_edit(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _action: &str,
        _args: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("lody_today_edit"))
    }

    /// Dispatches a `plugin/*` machine RPC through the lazy plugin worker.
    fn plugin_machine_rpc(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _scope_grant: Option<Value>,
        _method: &str,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("pluginHost"))
    }

    /// Derives the authoritative per-session Bot MCP tool exposure tier for `tools/list`,
    /// `tools/call`, and `session/call-tool`.
    fn resolve_bot_tools_exposure(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> lody_ports::BotToolsExposure {
        lody_ports::BotToolsExposure::None
    }

    /// Executes a built-in `lody_bot_*` MCP tool within the authorized Bot session context.
    #[allow(clippy::too_many_arguments)]
    fn mcp_bot_tool(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _workdir: &str,
        _source_turn_id: Option<&str>,
        tool_name: &str,
        _args: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable(tool_name))
    }

    /// Executes `machine/bot-triggers` and `session/bot-triggers` owner-only control actions.
    fn control_machine_bot_triggers(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _params: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("botTriggersControl"))
    }

    /// Dispatches an encrypted-workspace `plugin/*` machine RPC through the lazy plugin worker.
    #[allow(clippy::too_many_arguments)]
    fn plugin_machine_rpc_encrypted(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _machine_owner: bool,
        _scope_grant: Option<Value>,
        _workflow_ctx: Option<&EncryptedPluginWorkflowContext>,
        _method: &str,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("pluginHost"))
    }
    /// Dispatches a local CLI `POST /plugin/control` request through the lazy plugin worker.
    fn plugin_control_http(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _body: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("pluginHost"))
    }

    /// Submits concise product feedback from an MCP agent session (`lody_feedback`).
    fn submit_agent_feedback(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _feedback: &str,
        _cli_version: &str,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("lody_feedback"))
    }

    /// Controls native iOS Simulator or Android Emulator preview for MCP `lody_simulator_preview`.
    fn simulator_preview_control(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _platform: &str,
        _command: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("lody_simulator_preview"))
    }

    /// Handles `ios-simulator/control` and `ios-simulator/agent-control` RPCs.
    fn ios_simulator_control(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _params: Value,
        _path: DevicePreviewCallerPath,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("iosSimulator"))
    }

    /// Handles `android-emulator/control` and `android-emulator/agent-control` RPCs.
    fn android_emulator_control(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _params: Value,
        _path: DevicePreviewCallerPath,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("androidEmulator"))
    }

    /// Proposes a schedule with optional `destination` and `target` routing fields.
    /// Defaults to forwarding the core proposal fields through `AppCommand::ProposeSchedule`.
    #[allow(clippy::too_many_arguments)]
    fn propose_schedule_with_options(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        request_id: String,
        title: String,
        prompt_text: String,
        rule: Value,
        _destination: Option<Value>,
        _target: Option<Value>,
    ) -> PortResult<ScheduleProposalOutcome> {
        match self.execute(
            caller,
            AppCommand::ProposeSchedule {
                workspace_id: workspace_id.clone(),
                invoking_session_id: invoking_session_id.clone(),
                request_id,
                title,
                prompt_text,
                rule,
            },
        )? {
            AppResponse::ScheduleProposed(out) => Ok(out),
            _ => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected schedule proposal response",
            )),
        }
    }

    /// Lists local builtin DeepSeek Harness (`deepseek`) agent configs across mounted workspaces
    /// for `machine/dsh-providers`, returning `(id, name)` sorted by name then id.
    fn list_dsh_providers(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: Option<&WorkspaceId>,
    ) -> PortResult<Vec<(String, String)>> {
        Ok(Vec::new())
    }

    /// Handles extended Code Collab and File Preview v3 RPCs (`file/list-dir`, `file/preview`,
    /// `file/download-chunk`, `code-collab/open-{current,all-changes,turn}-diff`).
    fn code_collab_extended_rpc(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _owner_session_id_hint: Option<&str>,
        _method: &str,
        _params: &Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("codeCollabRpc"))
    }
}

/// Explicit caller transport path for device preview RPCs (`ios-simulator/*`, `android-emulator/*`).
/// Callers must pass this explicitly rather than inferring authority from request payload fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevicePreviewCallerPath {
    /// Local host (`/machine-rpc` or MCP tool).
    Local { from_agent: bool },
    /// Plaintext remote Streams RPC; requires a verified `proof` from the control plane.
    PlaintextRemote,
    /// Encrypted E2EE gateway RPC; already authorized by the E2EE gateway.
    EncryptedRemote,
}
