#![forbid(unsafe_code)]

pub mod acp_failure;
pub mod attachments;
pub mod backend;
pub mod code_collab;
pub mod data_plane;
pub mod effects;
pub mod error;
pub mod error_map;
pub mod execution;
pub mod identity;
pub mod machine_monitor;
pub mod monitor_lease;
pub mod operations;
pub mod session_fork;
pub mod session_history;
pub mod session_title_goal;
pub mod storage;
pub mod workspace_bundle;
pub mod workspace_catalog;

pub use acp_failure::{AcpFailure, AcpOp, AcpPhase, AcpUserAction, MissingRuntime};
pub use attachments::{
    CloudAttachmentUploadPort, LocalImageSource, PrepareAttachmentRequest,
    PrepareLocalImageRequest, PreparedAttachmentResult, PreparedSessionImage,
    ResolveLocalAttachmentRequest, ResolveLocalImageRequest, ResolvedLocalAttachment,
    SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES, SESSION_FILE_PART_SIZE_BYTES,
    SESSION_FILE_PREVIEW_SNIFF_BYTES, SESSION_IMAGE_MAX_COUNT, SESSION_IMAGE_MAX_SIZE_BYTES,
    SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES, SendLocalFilesRequest, SentLocalFileRecord,
    SessionAttachmentPort, UploadedSessionFile, UploadedSessionImage,
};
pub use backend::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile,
    CANONICAL_LODY_CLOUD_ORIGIN, CloudMachineWakeDecision, CloudMachineWakeRequest,
    CloudScheduleAlarmDeleteRequest, CloudScheduleAlarmDeleteResult,
    CloudScheduleAlarmUpsertRequest, CloudScheduleAlarmUpsertResult, CloudScheduleRequesterCheck,
    ControlPlanePort, E2eeControlPort, EntitlementPort, EntitlementStatus, IceServerConfig,
    IrohRelaySet, MachineAccessCheck, MachineAccessDecision, PullRequestAssociation,
    ScmProviderKind, ScmProviderPort, ScmRepoCredential, StreamsSyncToken, TunnelProviderPort,
    WellKnownDiscoveryDocument, derive_recovery_service_locator,
};
pub use code_collab::{
    CODE_COLLAB_DIFF_MANIFEST_PATHS, CODE_COLLAB_DIFF_MAX_RAW_BYTES, CODE_COLLAB_DIFF_PAGE_BYTES,
    CODE_COLLAB_MAX_CHECK_PATHS, CodeCollabAllChangesScope, CodeCollabCallContext,
    CodeCollabChangeSet, CodeCollabChangedPath, CodeCollabCheckPathsOk,
    CodeCollabCheckPathsRequest, CodeCollabDiffBlob, CodeCollabDiffEntryStatus,
    CodeCollabDiffManifestEntry, CodeCollabDiffUnavailableReason, CodeCollabDirEntryKind,
    CodeCollabEncodedTextPayload, CodeCollabErrorCode, CodeCollabFileIndexSnapshot,
    CodeCollabFileRead, CodeCollabFilesPort, CodeCollabInitDirectoryOk,
    CodeCollabInitDirectoryRequest, CodeCollabListDirEntry, CodeCollabListDirOk,
    CodeCollabOpenDiffManifestRequest, CodeCollabOpenDiffManifestResponse, CodeCollabOpenTextOk,
    CodeCollabReadBlobOk, CodeCollabReadBlobRequest, CodeCollabRefreshTextRequest,
    CodeCollabRefreshTextResponse, CodeCollabRpcError, CodeCollabRpcPort, CodeCollabRpcResult,
    CodeCollabSaveConflictReason, CodeCollabSaveTextRequest, CodeCollabSaveTextResponse,
    CodeCollabSearchFilesOk, CodeCollabTextFormat,
};
pub use data_plane::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    EnginePort, EpochKeyMaterial, HistoryBlock, HistoryPort, HistoryTurnRecord,
    LocalMachineRegistration, LoroMetaSessionInfo, LoroPendingUserTurn, LoroSessionControlSnapshot,
    LoroSessionDocMutation, LoroSessionWriter, LoroUserTurnRepairOutcome, LoroUserTurnStatusRepair,
    MAX_SCHEDULE_PROMPT_BYTES, MachineFlockSessionCommand, MachineHostType, MachineSignTurnRequest,
    MachineSignedTurnIntent, QueuedDraftItem, RemoteCatalogBootstrap, RemoteCatalogWorkspace,
    RemoteCloudDiagnostics, RemoteMachinePresence, RemoteRegistrationState,
    RemoteRoomConnectionSyncStatus, RemoteSyncBridge, RemoteSyncContext, RemoteSyncHandle,
    RemoteWorkspaceDiagnostic, RoomChangedNotifier, RoomObserverGeneration, RoostExportFramesBatch,
    RoostImportFramesOutcome, RoostRawEntryRecord, RpcTurnState, ScheduleDestination,
    ScheduleEditPatch, ScheduleListResult, ScheduleMisfirePolicy, ScheduleOverlapPolicy,
    ScheduleProposalInput, ScheduleProposalOutcome, ScheduleRecord, ScheduleRepoPort,
    ScheduleRetryPolicy, ScheduleRunAuthority, ScheduleRunExpectation, ScheduleSummary,
    SessionDocAutomationTurnProbe, SessionDocReadSnapshot, SessionMetaSnapshot,
    SessionPullRequestLink, SessionRunStatus, TsExecutableSchedule, TsManualRunRequest,
    TsScheduleAuthSnapshot, TurnTerminalOutcome, UnavailableScheduleRepo,
    WorkspaceCatalogBaselineStatus, WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncHealth,
    WorkspaceRemoteSyncOutcome, is_meta_map_excluding_turn, is_user_turn_repair_candidate_entry,
    read_turn_agent_config_id, read_turn_mcp_server_ids, validate_schedule_identifier,
    validate_schedule_prompt, validate_schedule_rule, validate_schedule_title,
};
pub use effects::{
    ClockPort, EpochMs, IdGeneratorPort, MonotonicMs, SequentialIdGenerator, VirtualClock,
    encode_uri_component,
};
pub use error::{ErrorCode, ErrorDisposition, PortError, PortErrorKind, PortResult};
pub use error_map::ErrorClass;
pub use execution::{
    AcpAuthMethodSummary, AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus,
    AcpCapabilityRefreshOutcome, AcpCapabilityRefreshRequest, AcpCommandSummary,
    AcpConfigOptionChoice, AcpConfigOptionSummary, AcpEventSink, AcpForkRequest, AcpInboundEvent,
    AcpLauncherPort, AcpModeSummary, AcpModelSummary, AcpNativeActivity,
    AcpObservedSessionCapabilities, AcpPromptBlock, AcpProtocolVersion, AcpSessionArchiveMode,
    AcpSessionArchiveOutcome, AcpSessionPort, AcpSessionStartupConfig, AcpSpawnSpec,
    ActiveInvocationContext, AgentConfigRecord, ArtifactRegistryPort, AutomationHostOps,
    AutomationProgramContext, AutomationProgramEvaluation, AutomationSandboxPort, BranchListPage,
    BranchListQuery, BrowseDirectoryEntry, BrowseDirectoryPage, BrowseDirectoryQuery,
    BrowseEntryHints, BrowseRootsInfo, CHILD_CREDENTIAL_ENV_BLOCKLIST, CheckoutBranchOutcome,
    CustomCommandSpec, DirectoryChildEntry, DirectoryListPage, FileSearchResult, GithubPollError,
    GithubPollerClientPort, GithubPullRequestSnapshot, GithubWorkflowRunItem,
    GithubWorkflowRunsSnapshot, InstalledArtifact, LocalProjectGitSummary,
    LocalProjectRemovalPreflight, LocalProjectWorktreeCleanupItem, ManagedArtifactSource,
    McpEnvVar, McpHttpHeader, McpServerMount, McpServerTransport, PermissionDecision,
    PreparedProjectAdd, PreviewCandidateRecord, ProjectFileReadResult, ProjectLocalMemberProbe,
    ProjectSkillEntry, ProjectSkillGroupEntry, ProjectSkillsListing, ProjectSubmoduleProbe,
    PtyPort, ScannedFileEntry, ScannedFileIndex, SteerVerdict, TERMINAL_MAX_PER_SESSION,
    TerminalAttachReplay, TerminalEventSink, TerminalOpenOutcome, TerminalOpenSpec,
    TerminalOutboundEvent, TerminalSnapshot, UnavailableAutomationSandbox,
    UnavailableGithubPollerClient, UnavailablePtyPort, WorktreeLease, WorktreePort,
};
pub use identity::{
    AnchorSyncStatus, CapabilitySet, LocalProjectId, MAX_MACHINE_ID_LENGTH, MachineId,
    MachineIdentityPort, MachineIdentityRestoreOutcome, PlatformCapability, ProfileId, SessionId,
    StaticMachineIdentity, TurnId, UserId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
    parse_machine_id,
};
pub use machine_monitor::{
    AcpSessionMonitorSnapshot, LODY_MACHINE_MONITOR_MACOS_SAMPLE_MS,
    LODY_MACHINE_MONITOR_MAX_SESSION_ROWS, LODY_MACHINE_MONITOR_STATE_TTL_MS,
    LODY_MACHINE_MONITOR_UNIX_SAMPLE_MS, LODY_MACHINE_MONITOR_WINDOWS_SAMPLE_MS, MachineDiskInfo,
    MachineLifecycleCapability, MachineMonitorObserverState, MachineMonitorResourceUsage,
    MachineMonitorSampler, MachineMonitorSnapshot, MachineResourceInfo, MachineStatusSnapshot,
    get_machine_monitor_observer_key, get_machine_monitor_snapshot_key,
    platform_machine_monitor_sample_ms,
};
pub use monitor_lease::{MonitorLeaseEffect, MonitorLeaseMachine, MonitorLeasePhase};
pub use operations::{
    AcceptOperationOutcome, AcceptOperationRequest, CHAIN_DEPTH_MAX, CHAIN_DEPTH_WARN_THRESHOLD,
    OPERATION_DEFAULT_DEADLINE_MS, OPERATION_MAX_DEADLINE_MS, OPERATION_MIN_DEADLINE_MS,
    OperationItemError, OperationItemRecord, OperationItemStatus, OperationKind, OperationState,
    SettledOperationNotice, StoredOperationRecord, build_operation_completion_value,
    extract_frozen_source_turn_id, format_iso_millis, operation_retry_identity_matches,
};
pub use session_fork::{
    SessionForkDisposition, SessionForkError, SessionForkErrorCode, SessionForkPort,
    SessionForkResponse, SessionForkSpec, SessionForkTargetContext, SessionForkWarning,
    SessionForkWarningCode,
};
pub use session_history::{
    SessionHistoryReadResult, SessionHistoryRpcPort, SessionHistorySubscriptionSink,
    SessionHistoryWriteResult, SessionLiveActivity, SessionLiveStatus,
};
pub use session_title_goal::{
    AcpGoalCapability, AcpGoalControlResult, AcpGoalPromptControl, AcpGoalSnapshot, AcpGoalUpdate,
    SessionGenerateTitleErrorCode, SessionGenerateTitleOutcome, SessionGenerateTitleRequest,
    SessionGoalDisposition, SessionGoalOutcome, SessionGoalRequest, SessionTitleGoalPort,
};
pub use storage::{
    AdmissionVerdict, AdmittedTurnInput, AutomationActivityCursor, AutomationActivityPage,
    AutomationEvidenceEntry, AutomationManagedRun, AutomationMatchResult,
    AutomationReadObservation, AutomationReceiptPatch, AutomationReceiptRecord,
    AutomationReceiptState, AutomationRegistrationInput, AutomationRunExit, AutomationRunInput,
    AutomationRunOutcome, AutomationStorePort, AutomationWaitCompletion, AutomationWaitRecord,
    AutomationWaitState, AutomationWorkspaceScope, DelegatedResultRecord, DiffCaptureScope,
    DiffFileEntry, DiffStorePort, InboxCategory, InboxInputPresence, InboxStorePort,
    LocalProjectRecord, PendingInboxInputSummary, PrPollerRepoCooldown, PrPollerScopeBucket,
    PrPollerStorePort, ProjectStorePort, ScheduleCursorRecord, ScheduleLedgerPort,
    ScheduleLedgerRunRecord, ScheduleRunState, StorageLeaseMode, StorageLeasePort, SubmissionStage,
    TurnDiffCompression, TurnDiffEventInput, TurnDiffSummary, TurnFileTexts,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnreadCompletedItemSummary,
};
pub use workspace_bundle::{
    BUNDLE_META_ROOM_ID, BUNDLE_ROOST_ROOM_PREFIX, BundleCodecTraits, BundleRoomClass,
    WorkspaceBundleApplyRoomRequest, WorkspaceBundleAttachmentRef, WorkspaceBundleEngineExport,
    WorkspaceBundleExportRoom, WorkspaceBundleExportSummary, WorkspaceBundleGap,
    WorkspaceBundleImportCounts, WorkspaceBundleImportOutcome, WorkspaceBundleImportPlanRequest,
    WorkspaceBundleImportPlanResult, WorkspaceBundleImportRoomInput, WorkspaceBundlePlan,
    WorkspaceBundlePlanRoom, WorkspaceBundlePlannedRoom, WorkspaceBundlePort,
    WorkspaceBundleRoomModel, bundle_codec_traits, bundle_room_matches_id, classify_bundle_room,
    map_bundle_room_id,
};
pub use workspace_catalog::{
    PURE_LOCAL_FORBIDDEN_FILES, has_e2ee_catalog_evidence, pure_local_catalog_owner,
};
