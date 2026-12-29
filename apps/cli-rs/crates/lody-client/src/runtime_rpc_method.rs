//! Exhaustive catalog and role-policy access classification for unified `runtime` JSON-RPC methods (`R02`).

/// Exhaustive role-policy access classification for unified `runtime` RPC methods (`R02`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeRpcAccessClass {
    /// Read-only local or remote read; permitted online, offline, and under `ReadOnlyRole`.
    ReadOnly,
    /// Workspace content/session/project/settings mutation; blocked under `ReadOnlyRole`
    /// identically in both `Online` and `OfflineLocalOnly` connectivity modes.
    WorkspaceWrite,
    /// E2EE custody/unlock/sync control; permitted under `ReadOnlyRole` so viewers/guests
    /// can unlock and verify encrypted workspaces.
    E2eeControl,
}

/// Exhaustive catalog of every unified `runtime` JSON-RPC method (`R02`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeRpcMethod {
    Hello,
    Ping,
    Capabilities,
    RequestCatalog,
    RenameSession,
    ArchiveSession,
    DeleteSession,
    RestoreSessions,
    PinSession,
    MarkSessionRead,
    MarkSessionUnread,
    CreationOptions,
    LocalProjects,
    ProjectGroups,
    AgentProviders,
    AgentProviderOperation,
    AgentProviderDetail,
    AgentProviderProbe,
    AgentProviderAuth,
    AgentRoles,
    McpCatalog,
    OpenSession,
    CloseSession,
    EnsureSession,
    LoadOlderSession,
    ReleaseReserve,
    ItemDetail,
    SessionLiveStatus,
    CheckTurnQuota,
    SendTurn,
    ManageMessageQueue,
    RetryPendingInput,
    ForgetPendingInput,
    CreateSession,
    CreateTab,
    ControlTurn,
    RespondPermission,
    SetCollaborationStopped,
    ForkSession,
    EditSession,
    GenerateSessionTitle,
    SetParentConversation,
    SetSessionOwner,
    SetTabClosed,
    E2eeStatus,
    E2eeRefresh,
    E2eeCreateWorkspace,
    E2eeAutoPair,
    E2eePairStart,
    E2eePairPoll,
    E2eePairListPending,
    E2eePairApprove,
    E2eeInviteCreate,
    E2eeInviteJoin,
    E2eeInviteListPending,
    E2eeInviteDecide,
    E2eeInviteRevoke,
    E2eeMachineOffer,
    E2eeMachineSharingList,
    E2eeMachineSharingUpdate,
    E2eeManageList,
    E2eeLedgerHistory,
    E2eeManageAction,
    E2eeMemberRetire,
    E2eeRecovery,
    E2eeReplaceCheckpoint,
    ParentConversationCandidates,
    MentionCatalog,
    PromptShortcuts,
    ConversationMarkdown,
    ConversationShareMessages,
    SessionSharing,
    SessionAutomation,
    SessionPreview,
    SessionWorkspacePath,
    UnlinkPullRequest,
    InspectProposal,
    DecideProposal,
    Schedules,
    ScheduleDetail,
    ScheduleCommand,
    MachineSettings,
    ProjectSettings,
    RemoteSettings,
    SnoozePresets,
    StatusViewCommand,
    ListDir,
    ReadFile,
    ReadFileChunk,
    FileDiff,
    WorkspaceChanges,
    TurnDiff,
}

impl RuntimeRpcMethod {
    /// Parses a runtime RPC method name into its exhaustive [`RuntimeRpcMethod`] variant.
    pub fn parse(method: &str) -> Option<Self> {
        Some(match method {
            "hello" => Self::Hello,
            "ping" => Self::Ping,
            "capabilities" => Self::Capabilities,
            "requestCatalog" => Self::RequestCatalog,
            "renameSession" => Self::RenameSession,
            "archiveSession" => Self::ArchiveSession,
            "deleteSession" => Self::DeleteSession,
            "restoreSessions" => Self::RestoreSessions,
            "pinSession" => Self::PinSession,
            "markSessionRead" => Self::MarkSessionRead,
            "markSessionUnread" => Self::MarkSessionUnread,
            "creationOptions" => Self::CreationOptions,
            "localProjects" => Self::LocalProjects,
            "projectGroups" => Self::ProjectGroups,
            "agentProviders" => Self::AgentProviders,
            "agentProviderOperation" => Self::AgentProviderOperation,
            "agentProviderDetail" => Self::AgentProviderDetail,
            "agentProviderProbe" => Self::AgentProviderProbe,
            "agentProviderAuth" => Self::AgentProviderAuth,
            "agentRoles" => Self::AgentRoles,
            "mcpCatalog" => Self::McpCatalog,
            "openSession" => Self::OpenSession,
            "closeSession" => Self::CloseSession,
            "ensureSession" => Self::EnsureSession,
            "loadOlderSession" => Self::LoadOlderSession,
            "releaseReserve" => Self::ReleaseReserve,
            "itemDetail" => Self::ItemDetail,
            "sessionLiveStatus" => Self::SessionLiveStatus,
            "checkTurnQuota" => Self::CheckTurnQuota,
            "sendTurn" => Self::SendTurn,
            "manageMessageQueue" => Self::ManageMessageQueue,
            "retryPendingInput" => Self::RetryPendingInput,
            "forgetPendingInput" => Self::ForgetPendingInput,
            "createSession" => Self::CreateSession,
            "createTab" => Self::CreateTab,
            "controlTurn" => Self::ControlTurn,
            "respondPermission" => Self::RespondPermission,
            "setCollaborationStopped" => Self::SetCollaborationStopped,
            "forkSession" => Self::ForkSession,
            "editSession" => Self::EditSession,
            "generateSessionTitle" => Self::GenerateSessionTitle,
            "setParentConversation" => Self::SetParentConversation,
            "setSessionOwner" => Self::SetSessionOwner,
            "setTabClosed" => Self::SetTabClosed,
            "e2eeStatus" => Self::E2eeStatus,
            "e2eeRefresh" => Self::E2eeRefresh,
            "e2eeCreateWorkspace" => Self::E2eeCreateWorkspace,
            "e2eeAutoPair" => Self::E2eeAutoPair,
            "e2eePairStart" => Self::E2eePairStart,
            "e2eePairPoll" => Self::E2eePairPoll,
            "e2eePairListPending" => Self::E2eePairListPending,
            "e2eePairApprove" => Self::E2eePairApprove,
            "e2eeInviteCreate" => Self::E2eeInviteCreate,
            "e2eeInviteJoin" => Self::E2eeInviteJoin,
            "e2eeInviteListPending" => Self::E2eeInviteListPending,
            "e2eeInviteDecide" => Self::E2eeInviteDecide,
            "e2eeInviteRevoke" => Self::E2eeInviteRevoke,
            "e2eeMachineOffer" => Self::E2eeMachineOffer,
            "e2eeMachineSharingList" => Self::E2eeMachineSharingList,
            "e2eeMachineSharingUpdate" => Self::E2eeMachineSharingUpdate,
            "e2eeManageList" => Self::E2eeManageList,
            "e2eeLedgerHistory" => Self::E2eeLedgerHistory,
            "e2eeManageAction" => Self::E2eeManageAction,
            "e2eeMemberRetire" => Self::E2eeMemberRetire,
            "e2eeRecovery" => Self::E2eeRecovery,
            "e2eeReplaceCheckpoint" => Self::E2eeReplaceCheckpoint,
            "parentConversationCandidates" => Self::ParentConversationCandidates,
            "mentionCatalog" => Self::MentionCatalog,
            "promptShortcuts" => Self::PromptShortcuts,
            "conversationMarkdown" => Self::ConversationMarkdown,
            "conversationShareMessages" => Self::ConversationShareMessages,
            "sessionSharing" => Self::SessionSharing,
            "sessionAutomation" => Self::SessionAutomation,
            "sessionPreview" => Self::SessionPreview,
            "sessionWorkspacePath" => Self::SessionWorkspacePath,
            "unlinkPullRequest" => Self::UnlinkPullRequest,
            "inspectProposal" => Self::InspectProposal,
            "decideProposal" => Self::DecideProposal,
            "schedules" => Self::Schedules,
            "scheduleDetail" => Self::ScheduleDetail,
            "scheduleCommand" => Self::ScheduleCommand,
            "machineSettings" => Self::MachineSettings,
            "projectSettings" => Self::ProjectSettings,
            "remoteSettings" => Self::RemoteSettings,
            "snoozePresets" => Self::SnoozePresets,
            "statusViewCommand" => Self::StatusViewCommand,
            "listDir" => Self::ListDir,
            "readFile" => Self::ReadFile,
            "readFileChunk" => Self::ReadFileChunk,
            "fileDiff" => Self::FileDiff,
            "workspaceChanges" => Self::WorkspaceChanges,
            "turnDiff" => Self::TurnDiff,
            _ => return None,
        })
    }

    /// Exhaustively classifies this runtime RPC method for [`WorkspaceRolePolicy`] enforcement (`R02`).
    pub fn access_class(self, params: &serde_json::Value) -> RuntimeRpcAccessClass {
        match self {
            Self::Hello
            | Self::Ping
            | Self::Capabilities
            | Self::RequestCatalog
            | Self::CreationOptions
            | Self::ProjectGroups
            | Self::AgentProviderDetail
            | Self::InspectProposal
            | Self::McpCatalog
            | Self::OpenSession
            | Self::CloseSession
            | Self::EnsureSession
            | Self::LoadOlderSession
            | Self::ReleaseReserve
            | Self::ForgetPendingInput
            | Self::ItemDetail
            | Self::SessionLiveStatus
            | Self::CheckTurnQuota
            | Self::ParentConversationCandidates
            | Self::MentionCatalog
            | Self::ConversationMarkdown
            | Self::ConversationShareMessages
            | Self::SessionWorkspacePath
            | Self::Schedules
            | Self::ScheduleDetail
            | Self::SnoozePresets
            | Self::ListDir
            | Self::ReadFile
            | Self::ReadFileChunk
            | Self::FileDiff
            | Self::WorkspaceChanges
            | Self::RestoreSessions
            | Self::TurnDiff => RuntimeRpcAccessClass::ReadOnly,

            Self::RenameSession
            | Self::ArchiveSession
            | Self::DeleteSession
            | Self::PinSession
            | Self::MarkSessionRead
            | Self::MarkSessionUnread
            | Self::SendTurn
            | Self::ManageMessageQueue
            | Self::RetryPendingInput
            | Self::CreateSession
            | Self::CreateTab
            | Self::ControlTurn
            | Self::RespondPermission
            | Self::SetCollaborationStopped
            | Self::SetParentConversation
            | Self::SetSessionOwner
            | Self::SetTabClosed
            | Self::UnlinkPullRequest
            | Self::AgentProviderOperation
            | Self::AgentProviderProbe
            | Self::AgentProviderAuth
            | Self::DecideProposal
            | Self::ScheduleCommand
            | Self::StatusViewCommand => RuntimeRpcAccessClass::WorkspaceWrite,

            Self::GenerateSessionTitle => {
                if params.get("action").and_then(serde_json::Value::as_str) == Some("cancel") {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::AgentRoles => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    None | Some("list")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::ForkSession => {
                if params.get("action").and_then(serde_json::Value::as_str) == Some("read") {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::SessionPreview => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    None | Some("status")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::EditSession => {
                if params.get("action").and_then(serde_json::Value::as_str) == Some("read") {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::LocalProjects => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    None | Some("machines" | "roots" | "browse" | "cancel")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::AgentProviders => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    None | Some("list" | "reviewRead")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::PromptShortcuts => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    Some("list" | "read" | "select")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::SessionSharing => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    Some("read" | "reset" | "discard" | "close")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::SessionAutomation => {
                if matches!(
                    params
                        .pointer("/command/action")
                        .or_else(|| params.get("action"))
                        .and_then(serde_json::Value::as_str),
                    Some("list" | "settings")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::MachineSettings => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    Some("list" | "ping")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::ProjectSettings => {
                if matches!(
                    params.get("action").and_then(serde_json::Value::as_str),
                    Some("getWorktree" | "getDefaultMcp" | "getHistory")
                ) {
                    RuntimeRpcAccessClass::ReadOnly
                } else {
                    RuntimeRpcAccessClass::WorkspaceWrite
                }
            }
            Self::RemoteSettings => {
                if params.get("edit").is_some_and(|v| !v.is_null()) {
                    RuntimeRpcAccessClass::WorkspaceWrite
                } else {
                    RuntimeRpcAccessClass::ReadOnly
                }
            }

            Self::E2eeStatus
            | Self::E2eeRefresh
            | Self::E2eeCreateWorkspace
            | Self::E2eeAutoPair
            | Self::E2eePairStart
            | Self::E2eePairPoll
            | Self::E2eePairListPending
            | Self::E2eePairApprove
            | Self::E2eeInviteCreate
            | Self::E2eeInviteJoin
            | Self::E2eeInviteListPending
            | Self::E2eeInviteDecide
            | Self::E2eeInviteRevoke
            | Self::E2eeMachineOffer
            | Self::E2eeMachineSharingList
            | Self::E2eeMachineSharingUpdate
            | Self::E2eeManageList
            | Self::E2eeLedgerHistory
            | Self::E2eeManageAction
            | Self::E2eeMemberRetire
            | Self::E2eeRecovery
            | Self::E2eeReplaceCheckpoint => RuntimeRpcAccessClass::E2eeControl,
        }
    }
}
