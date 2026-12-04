#![forbid(unsafe_code)]

pub mod backend;
pub mod data_plane;
pub mod error;
pub mod execution;
pub mod identity;
pub mod storage;

pub use backend::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, BlobTransferPort,
    BlobUploadRequest, CANONICAL_LODY_CLOUD_ORIGIN, ControlPlanePort, E2eeControlPort,
    EntitlementPort, EntitlementStatus, IceServerConfig, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, NegotiatedUploadPlan, PullRequestAssociation, ScmProviderKind,
    ScmProviderPort, ScmRepoCredential, StreamsSyncToken, TunnelProviderPort,
    WellKnownDiscoveryDocument, derive_recovery_service_locator,
};
pub use data_plane::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    EnginePort, EpochKeyMaterial, HistoryBlock, HistoryPort, HistoryTurnRecord,
    LocalMachineRegistration, LoroMetaSessionInfo, LoroPendingUserTurn, LoroSessionControlSnapshot,
    LoroSessionDocMutation, MAX_SCHEDULE_PROMPT_BYTES, MachineFlockSessionCommand,
    MachineSignTurnRequest, MachineSignedTurnIntent, QueuedDraftItem, ScheduleDestination,
    ScheduleEditPatch, ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleProposalInput,
    ScheduleProposalOutcome, ScheduleRecord, ScheduleRepoPort, ScheduleRetryPolicy,
    SessionMetaSnapshot, SessionPullRequestLink, SessionRunStatus, TurnTerminalOutcome,
    UnavailableScheduleRepo, WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncHealth,
    WorkspaceRemoteSyncOutcome, validate_schedule_identifier, validate_schedule_prompt,
    validate_schedule_rule, validate_schedule_title,
};
pub use error::{PortError, PortErrorKind, PortResult};
pub use execution::{
    AcpAuthMethodSummary, AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus,
    AcpCapabilityRefreshOutcome, AcpCapabilityRefreshRequest, AcpCommandSummary,
    AcpConfigOptionChoice, AcpConfigOptionSummary, AcpEventSink, AcpInboundEvent, AcpLauncherPort,
    AcpModeSummary, AcpModelSummary, AcpNativeActivity, AcpProtocolVersion, AcpSessionArchiveMode,
    AcpSessionArchiveOutcome, AcpSessionPort, AcpSpawnSpec, AgentConfigRecord,
    ArtifactRegistryPort, AutomationHostOps, AutomationProgramContext, AutomationProgramEvaluation,
    AutomationSandboxPort, BranchListPage, BranchListQuery, BrowseDirectoryEntry,
    BrowseDirectoryPage, BrowseDirectoryQuery, BrowseEntryHints, BrowseRootsInfo,
    CheckoutBranchOutcome, CustomCommandSpec, DirectoryChildEntry, DirectoryListPage,
    FileSearchResult, GithubPollError, GithubPollerClientPort, GithubPullRequestSnapshot,
    GithubWorkflowRunItem, GithubWorkflowRunsSnapshot, InstalledArtifact, LocalProjectGitSummary,
    ManagedArtifactSource, McpEnvVar, McpHttpHeader, McpServerMount, McpServerTransport,
    PermissionDecision, PreparedProjectAdd, PreviewCandidateRecord, ProjectFileReadResult,
    ProjectSkillEntry, ProjectSkillGroupEntry, ProjectSkillsListing, PtyPort, ScannedFileEntry,
    ScannedFileIndex, SteerVerdict, TERMINAL_MAX_PER_SESSION, TerminalAttachReplay,
    TerminalEventSink, TerminalOpenOutcome, TerminalOpenSpec, TerminalOutboundEvent,
    TerminalSnapshot, UnavailableAutomationSandbox, UnavailableGithubPollerClient,
    UnavailablePtyPort, WorktreeLease, WorktreePort,
};
pub use identity::{
    AnchorSyncStatus, CapabilitySet, LocalProjectId, MAX_MACHINE_ID_LENGTH, MachineId,
    MachineIdentityPort, MachineIdentityRestoreOutcome, PlatformCapability, ProfileId, SessionId,
    StaticMachineIdentity, TurnId, UserId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
    parse_machine_id,
};
pub use storage::{
    AdmissionVerdict, AdmittedTurnInput, AutomationActivityCursor, AutomationActivityPage,
    AutomationEvidenceEntry, AutomationManagedRun, AutomationMatchResult,
    AutomationReadObservation, AutomationReceiptPatch, AutomationReceiptRecord,
    AutomationReceiptState, AutomationRegistrationInput, AutomationRunExit, AutomationRunInput,
    AutomationRunOutcome, AutomationStorePort, AutomationWaitCompletion, AutomationWaitRecord,
    AutomationWaitState, AutomationWorkspaceScope, DelegatedResultRecord, DiffCaptureScope,
    DiffFileEntry, DiffStorePort, InboxCategory, InboxStorePort, LocalProjectRecord,
    PendingInboxInputSummary, PrPollerRepoCooldown, PrPollerScopeBucket, PrPollerStorePort,
    ProjectStorePort, ScheduleCursorRecord, ScheduleLedgerPort, ScheduleLedgerRunRecord,
    ScheduleRunState, StorageLeaseMode, StorageLeasePort, SubmissionStage, TurnDiffCompression,
    TurnDiffEventInput, TurnDiffSummary, UnavailableAutomationStore, UnavailablePrPollerStore,
    UnavailableScheduleLedger,
};
