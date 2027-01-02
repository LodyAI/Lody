/**
 * Durable protocols understood by a Machine daemon.
 *
 * Values are positive integer protocol versions so clients can negotiate a
 * compatible workflow without coupling behavior to a CLI release version.
 * Unknown keys must be preserved by readers for forward compatibility.
 */
export type MachineProtocolCapabilities = Record<string, number>;

export const MACHINE_PROTOCOL_CAPABILITIES = {
  machineIdentityRestore: 'machineIdentityRestore',
  multiRepoProject: 'multiRepoProject',
  projectFolderSelection: 'projectFolderSelection',
  projectFileRoots: 'projectFileRoots',
  projectRepositoryMembers: 'projectRepositoryMembers',
  operationInbox: 'operationInbox',
  sessionCancelPolicy: 'sessionCancelPolicy',
  magpieImport: 'magpieImport',
  magpieCodexSkills: 'magpieCodexSkills',
  dshProviderIsolation: 'dshProviderIsolation',
  terminalNotifications: 'terminalNotifications',
  memoryProviders: 'memoryProviders',
  mcpToolDiscovery: 'mcpToolDiscovery',
  mcpLocalAuthentication: 'mcpLocalAuthentication',
  sorbetCredentials: 'sorbetCredentials',
  sorbetCredentialsRemote: 'sorbetCredentialsRemote',
  sorbetProviders: 'sorbetProviders',
  sorbetProvidersRemote: 'sorbetProvidersRemote',
  sorbetProviderEndpoints: 'sorbetProviderEndpoints',
  sorbetProviderEndpointsRemote: 'sorbetProviderEndpointsRemote',
  sorbetLocalProviders: 'sorbetLocalProviders',
  sorbetLocalProvidersRemote: 'sorbetLocalProvidersRemote',
  sorbetHostSettings: 'sorbetHostSettings',
  sorbetHostSettingsRemote: 'sorbetHostSettingsRemote',
  sorbetPlugins: 'sorbetPlugins',
  sorbetPluginsRemote: 'sorbetPluginsRemote',
  sorbetRemoteRpc: 'sorbetRemoteRpc',
  localProjectHistoryProvider: 'localProjectHistoryProvider',
  codexAuthProfiles: 'codexAuthProfiles',
  agentAccountProfiles: 'agentAccountProfiles',
  builtinPi: 'builtinPi',
  subagentCancellation: 'subagentCancellation',
  subagentEvents: 'subagentEvents',
  acpAuthenticationInteractions: 'acpAuthenticationInteractions',
  e2eeAcpInteraction: 'e2eeAcpInteraction',
  e2eeSessionFork: 'e2eeSessionFork',
  e2eeSessionEditAndResend: 'e2eeSessionEditAndResend',
  e2eeRemoteControl: 'e2eeRemoteControl',
  e2eeRoostStreams: 'e2eeRoostStreams',
  acpAuthenticationMethodSelection: 'acpAuthenticationMethodSelection',
  localProjectRemoval: 'localProjectRemoval',
  localProjectCreateDirectory: 'localProjectCreateDirectory',
  localProjectBranchListing: 'localProjectBranchListing',
  providerSetup: 'providerSetup',
  managedRuntimeUpdates: 'managedRuntimeUpdates',
  schedules: 'schedules',
  managedCloudSchedules: 'managedCloudSchedules',
  sessionAutomations: 'sessionAutomations',
  remoteAutomationControl: 'remoteAutomationControl',
  preparedSessionInput: 'preparedSessionInput',
  messageQuotes: 'messageQuotes',
  inlineAttachments: 'inlineAttachments',
  sessionInputAttachments: 'sessionInputAttachments',
  localAttachmentDownload: 'localAttachmentDownload',
  localFileResources: 'localFileResources',
  fileDownload: 'fileDownload',
  sessionDirectoryListing: 'sessionDirectoryListing',
  markdownFileLinks: 'markdownFileLinks',
  acpProtocolAuthentication: 'acpProtocolAuthentication',
  previewControl: 'previewControl',
  previewStopProcess: 'previewStopProcess',
  androidEmulator: 'androidEmulator',
  androidEmulatorQuality: 'androidEmulatorQuality',
  androidEmulatorShutdown: 'androidEmulatorShutdown',
  iosSimulator: 'iosSimulator',
  iosSimulatorControls: 'iosSimulatorControls',
  iosSimulatorExterior: 'iosSimulatorExterior',
  iosSimulatorShutdown: 'iosSimulatorShutdown',
  piExtensions: 'piExtensions',
  antigravitySkipPermissions: 'antigravitySkipPermissions',
  acpCapabilityRefreshCache: 'acpCapabilityRefreshCache',
  acpModelOptionsRead: 'acpModelOptionsRead',
  providerRateLimitsRefresh: 'providerRateLimitsRefresh',
  codeCollabAllChangesScope: 'codeCollabAllChangesScope',
  codeCollabDiffBlobs: 'codeCollabDiffBlobs',
  codeCollabOnDemandQueries: 'codeCollabOnDemandQueries',
  codeCollabV3LocalBrowse: 'codeCollabV3LocalBrowse',
  codeCollabV3LocalDiffList: 'codeCollabV3LocalDiffList',
  codeCollabV3LocalFiles: 'codeCollabV3LocalFiles',
  codeCollabV3LocalDiff: 'codeCollabV3LocalDiff',
  codeCollabV3LocalSave: 'codeCollabV3LocalSave',
  codeCollabV3LocalBinary: 'codeCollabV3LocalBinary',
  codeCollabV3StreamsBrowse: 'codeCollabV3StreamsBrowse',
  codeCollabV3StreamsDiffList: 'codeCollabV3StreamsDiffList',
  codeCollabV3StreamsFiles: 'codeCollabV3StreamsFiles',
  codeCollabV3StreamsDiff: 'codeCollabV3StreamsDiff',
  codeCollabV3StreamsSave: 'codeCollabV3StreamsSave',
  codeCollabV3E2eeBrowse: 'codeCollabV3E2eeBrowse',
  codeCollabV3E2eeDiffList: 'codeCollabV3E2eeDiffList',
  codeCollabV3E2eeFiles: 'codeCollabV3E2eeFiles',
  codeCollabV3E2eeDiff: 'codeCollabV3E2eeDiff',
  codeCollabV3E2eeSave: 'codeCollabV3E2eeSave',
  sessionHistory: 'sessionHistory',
  sessionHistoryIncremental: 'sessionHistoryIncremental',
  sessionHistorySubscription: 'sessionHistorySubscription',
  sessionHistoryInspection: 'sessionHistoryInspection',
  sessionHistoryPatches: 'sessionHistoryPatches',
  sessionInputAcceptance: 'sessionInputAcceptance',
  sessionInputDispatch: 'sessionInputDispatch',
  sessionQueueOperations: 'sessionQueueOperations',
  sessionInputOwnership: 'sessionInputOwnership',
  sessionCollaborationControl: 'sessionCollaborationControl',
  bugReportClientLog: 'bugReportClientLog',
  sessionLiveActivity: 'sessionLiveActivity',
  sessionLiveActiveTurn: 'sessionLiveActiveTurn',
  pendingInteractions: 'pendingInteractions',
  machineDiskStatus: 'machineDiskStatus',
  managedDaemonUpdates: 'managedDaemonUpdates',
  sessionInputWithdraw: 'sessionInputWithdraw',
  botSessions: 'botSessions',
  botTriggersControl: 'botTriggersControl',
  botRequestsControl: 'botRequestsControl',
  localProjectFileSearch: 'localProjectFileSearch',
  localProjectSkillsFingerprint: 'localProjectSkillsFingerprint',
  rpcSecretV2: 'rpcSecretV2',
  sessionTitleRegeneration: 'sessionTitleRegeneration',
  gitHostControl: 'gitHostControl',
  sessionAgentSwitch: 'sessionAgentSwitch',
  sessionForkNewSession: 'sessionForkNewSession',
  machineAgentConfig: 'machineAgentConfig',
} as const;

export const AGENT_ACCOUNT_PROFILES_PROTOCOL_VERSION = 1;
export const PROJECT_FOLDER_SELECTION_PROTOCOL_VERSION = 1;
export const RPC_SECRET_V2_PROTOCOL_VERSION = 1;
/** Encrypted feature RPC accepts `session/fork` from the owner and shared members. */
export const E2EE_SESSION_FORK_PROTOCOL_VERSION = 1;
/** Encrypted feature RPC accepts `session/edit-and-resend` from the machine owner. */
export const E2EE_SESSION_EDIT_AND_RESEND_PROTOCOL_VERSION = 1;
/** Encrypted feature RPC accepts `E2EE_REMOTE_CONTROL_METHODS` (`e2ee-rpc.ts`). */
export const E2EE_REMOTE_CONTROL_PROTOCOL_VERSION = 1;
/** Encrypted workspace Roost history syncs directly over `lody-ec` Streams (`LSCE v2` `roost-update`). */
export const E2EE_ROOST_STREAMS_PROTOCOL_VERSION = 1;
/**
 * This machine keeps its Agent configurations itself and changes them only through
 * `machine/agent-config`; rows written to its shared document have no effect. Advertised per
 * workspace, so it is not in `CURRENT_MACHINE_PROTOCOL_CAPABILITIES`.
 */
export const MACHINE_AGENT_CONFIG_PROTOCOL_VERSION = 1;
export const SESSION_DIRECTORY_LISTING_PROTOCOL_VERSION = 1;

export const OPERATION_INBOX_PROTOCOL_VERSION = 2;
/**
 * v1 serves identity providers (Nowledge Mem). v2 adds account providers
 * (EverMe): sign-in, install, connect/disconnect; v3 adds uninstall; v4 lets
 * an explicit refresh ask a provider that caches its probe for a fresh read;
 * v5 adds first-party Lody Memory repositories (`machine/memory-repo`).
 */
export const MEMORY_PROVIDERS_PROTOCOL_VERSION = 5;
export const MEMORY_REPOS_PROTOCOL_VERSION = 5;
const MEMORY_PROVIDER_FRESH_READ_PROTOCOL_VERSION = 4;
const MEMORY_PROVIDER_UNINSTALL_PROTOCOL_VERSION = 3;
const ACCOUNT_MEMORY_PROVIDERS_PROTOCOL_VERSION = 2;
const MEMORY_IDENTITY_PROVIDERS_PROTOCOL_VERSION = 1;
export const MCP_TOOL_DISCOVERY_PROTOCOL_VERSION = 1;
/** v1: status/configure/authorize/cancel/signout. */
export const MCP_LOCAL_AUTHENTICATION_PROTOCOL_VERSION = 1;
/** v2 adds `complete`: finish a waiting sign-in from a pasted callback URL. */
export const MCP_AUTHENTICATION_CALLBACK_PASTE_PROTOCOL_VERSION = 2;
/** v2 adds machine-wide authentication discovery before Provider publication. */
export const SORBET_CREDENTIALS_PROTOCOL_VERSION = 2;
export const SORBET_CREDENTIALS_REMOTE_PROTOCOL_VERSION = 2;
/** v2 (the page's minimum): list, create, delete, refresh, models. v3 adds update. v4 adds authMode/kind/presetId. */
export const SORBET_PROVIDERS_PROTOCOL_VERSION = 4;
export const SORBET_PROVIDERS_CATALOG_PROTOCOL_VERSION = 2;
export const SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION = 3;
export const SORBET_PROVIDERS_AUTH_MODE_PROTOCOL_VERSION = 4;
/**
 * The encrypted feature path forwards every `sorbet/providers-*` and `sorbet/models-list`
 * method to the same owner-scoped handler, so the remote version tracks the local one.
 */
export const SORBET_PROVIDERS_REMOTE_PROTOCOL_VERSION = SORBET_PROVIDERS_PROTOCOL_VERSION;
/** `sorbet/provider-endpoints-{list,set,reset}` over Local Machine RPC. */
export const SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION = 1;
export const SORBET_PROVIDER_ENDPOINTS_REMOTE_PROTOCOL_VERSION =
  SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION;
/** `sorbet/local-providers-probe` over Local Machine RPC. */
export const SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION = 1;
export const SORBET_LOCAL_PROVIDERS_REMOTE_PROTOCOL_VERSION =
  SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION;
/** `sorbet/host-settings-get`/`sorbet/host-settings-update` over Local Machine RPC. */
export const SORBET_HOST_SETTINGS_PROTOCOL_VERSION = 1;
export const SORBET_HOST_SETTINGS_HARNESS_FEEDBACK_PROTOCOL_VERSION = 2;
/** Update patches may null `defaultChildModel`/`approvalReviewer` to clear them; older daemons reject null. */
export const SORBET_HOST_SETTINGS_CLEAR_PROTOCOL_VERSION = 3;
/** Host settings carry optional `locale` (nullable in updates to clear to system locale); older daemons reject it. */
export const SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION = 4;
/** The encrypted feature path forwards the same machine-wide host-settings methods. */
export const SORBET_HOST_SETTINGS_REMOTE_PROTOCOL_VERSION =
  SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION;
/** `sorbet/plugins-{scan,config-get,config-update,entry-configure}` over Local Machine RPC. */
export const SORBET_PLUGINS_PROTOCOL_VERSION = 1;
/** v2 adds opt-in `includeCompatibility` to `sorbet/plugins-scan` for `'degraded'` status and Pi compatibility reports. */
export const SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION = 2;
/** The encrypted feature path forwards the same machine-wide Sorbet plugins methods. */
export const SORBET_PLUGINS_REMOTE_PROTOCOL_VERSION = SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION;
/** Closed Sorbet management operations over encrypted payloads on ordinary workspace RPC. */
export const SORBET_REMOTE_RPC_PROTOCOL_VERSION = 1;
export const LOCAL_PROJECT_HISTORY_PROVIDER_PROTOCOL_VERSION = 1;

/**
 * Encrypted `machine/acp-interaction`. v2: its secret keys and envelopes are
 * `rpc-secret` (X-Wing). Clients require exactly this version.
 */
export const E2EE_ACP_INTERACTION_PROTOCOL_VERSION = 2;
export const ACP_AUTHENTICATION_INTERACTIONS_PROTOCOL_VERSION = 2;
/** `start` accepts the `methodId` the reader picked from the agent's advertised methods. */
export const ACP_AUTHENTICATION_METHOD_SELECTION_PROTOCOL_VERSION = 1;
export const SUBAGENT_CANCELLATION_PROTOCOL_VERSION = 1;
export const SUBAGENT_EVENTS_PROTOCOL_VERSION = 1;
export const LOCAL_PROJECT_REMOVAL_PROTOCOL_VERSION = 1;
export const LOCAL_PROJECT_CREATE_DIRECTORY_PROTOCOL_VERSION = 1;
export const LOCAL_PROJECT_BRANCH_LISTING_PROTOCOL_VERSION = 1;
export const PROVIDER_SETUP_PROTOCOL_VERSION = 1;
// v2 preserves ACP string/boolean values and reads legacy stringified booleans.
const SCHEDULES_PROMPT_PROTOCOL_VERSION = 2;
// v3 supports frozen full-message one-time schedules.
const SCHEDULED_MESSAGES_PROTOCOL_VERSION = 3;
// v4 supports optional per-schedule `mcpServerIds` selection on `ScheduleDefinition`.
const SCHEDULE_MCP_PROTOCOL_VERSION = 4;
// v5 supports optional Agent Role binding on `ScheduleDefinition.agent`.
const SCHEDULE_AGENT_ROLE_PROTOCOL_VERSION = 5;
export const SCHEDULES_PROTOCOL_VERSION = SCHEDULE_AGENT_ROLE_PROTOCOL_VERSION;
export const MANAGED_CLOUD_SCHEDULES_PROTOCOL_VERSION = 1;
export const PREPARED_SESSION_INPUT_PROTOCOL_VERSION = 1;
export const MESSAGE_QUOTES_PROTOCOL_VERSION = 1;
export const INLINE_ATTACHMENTS_PROTOCOL_VERSION = 1;
export const SESSION_INPUT_ATTACHMENTS_PROTOCOL_VERSION = 1;
export const LOCAL_FILE_RESOURCES_PROTOCOL_VERSION = 1;
export const ACP_PROTOCOL_AUTHENTICATION_VERSION = 2;
/** v1: dedicated preview-control handshake. v2: direct workspace Web preview create/status/revoke without handshake. */
export const PREVIEW_CONTROL_HANDSHAKE_PROTOCOL_VERSION = 1;
export const PREVIEW_CONTROL_DIRECT_WEB_PROTOCOL_VERSION = 2;
export const PREVIEW_CONTROL_PROTOCOL_VERSION = PREVIEW_CONTROL_DIRECT_WEB_PROTOCOL_VERSION;
export const IOS_SIMULATOR_PROTOCOL_VERSION = 1;
export const IOS_SIMULATOR_CONTROLS_PROTOCOL_VERSION = 2;
export const PI_EXTENSIONS_PROTOCOL_VERSION = 1;
/** `runtimeOverrides.antigravitySkipPermissions`; older strict schemas reject the field. */
export const ANTIGRAVITY_SKIP_PERMISSIONS_PROTOCOL_VERSION = 1;
export const ACP_CAPABILITY_REFRESH_CACHE_PROTOCOL_VERSION = 1;
/** `machine/acp-capabilities-refresh` accepts `readModelOptions` and reports `reading-model-options`. */
export const ACP_MODEL_OPTIONS_READ_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_ALL_CHANGES_SCOPE_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_DIFF_BLOBS_PROTOCOL_VERSION = 1;
/** Daemon serves pure-read on-demand session queries (`code-collab/search-files`, `code-collab/list-dir`, `code-collab/check-paths`). */
export const CODE_COLLAB_ON_DEMAND_QUERIES_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_LOCAL_BROWSE_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_LOCAL_DIFF_LIST_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_LOCAL_FILES_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_LOCAL_DIFF_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_LOCAL_SAVE_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_LOCAL_BINARY_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_STREAMS_BROWSE_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_STREAMS_DIFF_LIST_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_STREAMS_FILES_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_STREAMS_DIFF_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_STREAMS_SAVE_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_E2EE_BROWSE_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_E2EE_DIFF_LIST_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_E2EE_FILES_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_E2EE_DIFF_PROTOCOL_VERSION = 1;
export const CODE_COLLAB_V3_E2EE_SAVE_PROTOCOL_VERSION = 1;
/** v5 switches Roost history pages and incremental deltas to message-ID keys without global position/count. */
export const SESSION_HISTORY_PROTOCOL_VERSION = 5;
export const SESSION_HISTORY_INCREMENTAL_PROTOCOL_VERSION = 2;
export const SESSION_HISTORY_SUBSCRIPTION_PROTOCOL_VERSION = 1;
export const SESSION_HISTORY_INSPECTION_PROTOCOL_VERSION = 2;
export const SESSION_HISTORY_PATCHES_PROTOCOL_VERSION = 1;
export const SESSION_INPUT_ACCEPTANCE_PROTOCOL_VERSION = 1;
export const SESSION_INPUT_DISPATCH_PROTOCOL_VERSION = 1;
/** Only a host implementing owner-serialized queue decisions advertises v1. */
export const SESSION_QUEUE_OPERATIONS_PROTOCOL_VERSION = 1;
export const SESSION_INPUT_OWNERSHIP_PROTOCOL_VERSION = 1;
/** `machine/bug-report` accepts an optional `clientLog` and merges it into the upload. */
export const BUG_REPORT_CLIENT_LOG_PROTOCOL_VERSION = 1;
/** Daemon honors `SessionMeta.bot`, Bot MCP tools, structured replies, and thread roots. */
const BOT_SESSIONS_PROTOCOL_VERSION = 1;
/** Daemon serves `machine/bot-triggers` (local IPC, owner-verified E2EE, and sealed `rpc-secret` v2 remote control). */
export const BOT_TRIGGERS_CONTROL_PROTOCOL_VERSION = 1;
/** Daemon serves `machine/bot-requests`, so the owner can decide from any device. */
export const BOT_REQUESTS_CONTROL_PROTOCOL_VERSION = 1;
/**
 * `local-project/search-files` exists. An older daemon's strict request schema
 * drops the unknown type without replying, so a caller must check before sending.
 */
export const LOCAL_PROJECT_FILE_SEARCH_PROTOCOL_VERSION = 1;
/** `local-project/list-skills` / `list-global-skills` accept `knownFingerprint`. */
export const LOCAL_PROJECT_SKILLS_FINGERPRINT_PROTOCOL_VERSION = 1;
const LOCAL_PROJECT_SKILLS_DISPLAY_NAMES_PROTOCOL_VERSION = 2;
/** Daemon answers `session/generate-title` to draft a title from recent session history. */
export const SESSION_TITLE_REGENERATION_PROTOCOL_VERSION = 1;
/** Base `machine/git-host-control` protocol (list/discover/upsert/remove/test). */
export const GIT_HOST_CONTROL_BASE_PROTOCOL_VERSION = 1;
/** `machine/git-host-control` v2 (MR details/actions, repo/branch browsing, and managed GitLab worktrees). */
export const GIT_HOST_CONTROL_MR_PROTOCOL_VERSION = 2;
/** `machine/git-host-control` v3 (adds read-only `list-github-prs` and `list-gitlab-mrs` overview queries). */
export const GIT_HOST_CONTROL_LIST_PROTOCOL_VERSION = 3;
/** Daemon answers `machine/git-host-control` v4 (adds owner-only read-only GitHub PR details/diff via local `gh`). */
export const GIT_HOST_CONTROL_PROTOCOL_VERSION = 4;
/** Daemon supports switching to another Agent Config on the same machine for the next turn. */
export const SESSION_AGENT_SWITCH_PROTOCOL_VERSION = 1;
/** Daemon accepts `session/fork` with `targetContext: { kind: 'new-session' }` for non-worktree sessions. */
export const SESSION_FORK_NEW_SESSION_PROTOCOL_VERSION = 1;
/** v1 serves list/respond; v2 adds `session/hold-interaction` to pause provider auto-resolve deadlines. */
export const PENDING_INTERACTIONS_HOLD_PROTOCOL_VERSION = 2;
export const PENDING_INTERACTIONS_PROTOCOL_VERSION = PENDING_INTERACTIONS_HOLD_PROTOCOL_VERSION;

export type MachineProtocolCapabilityCarrier = {
  protocolCapabilities?: MachineProtocolCapabilities;
};

export function getMachineProtocolCapabilityVersion(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  capability: string
): number {
  const version = machine?.protocolCapabilities?.[capability];
  return typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : 0;
}

export function machineSupportsProtocolCapability(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  capability: string,
  minimumVersion = 1
): boolean {
  return getMachineProtocolCapabilityVersion(machine, capability) >= minimumVersion;
}

export function machineOwnsAgentConfig(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.machineAgentConfig,
    MACHINE_AGENT_CONFIG_PROTOCOL_VERSION
  );
}

export function machineSupportsMemoryProviders(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.memoryProviders,
    MEMORY_IDENTITY_PROVIDERS_PROTOCOL_VERSION
  );
}

/** Whether the daemon supports `machine/git-host-control` (v1: host settings; v2: MR review + managed repos; v3: repo PR/MR listing; v4: local `gh` GitHub PR details/diff). */
export function machineSupportsGitHostControl(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  minimumVersion: 1 | 2 | 3 | 4 = GIT_HOST_CONTROL_BASE_PROTOCOL_VERSION
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.gitHostControl,
    minimumVersion
  );
}

/** Whether the daemon understands account providers' sign-in, install and connect requests. */
export function machineSupportsAccountMemoryProviders(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.memoryProviders,
    ACCOUNT_MEMORY_PROVIDERS_PROTOCOL_VERSION
  );
}

/** Whether the daemon can remove an installable provider's global package again. */
export function machineSupportsMemoryProviderUninstall(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.memoryProviders,
    MEMORY_PROVIDER_UNINSTALL_PROTOCOL_VERSION
  );
}

/** Whether the daemon accepts `fresh` on a `list` request; older ones reject the field. */
export function machineSupportsFreshMemoryRead(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.memoryProviders,
    MEMORY_PROVIDER_FRESH_READ_PROTOCOL_VERSION
  );
}

/** Whether the daemon serves first-party Lody Memory repository RPC (`machine/memory-repo`). */
export function machineSupportsMemoryRepos(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.memoryProviders,
    MEMORY_REPOS_PROTOCOL_VERSION
  );
}

export function machineSupportsSubagentCancellation(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.subagentCancellation,
    SUBAGENT_CANCELLATION_PROTOCOL_VERSION
  );
}

/**
 * The capability set this build advertises, and the checks that read it.
 *
 * Advertiser and checker share these bindings on purpose: a key and its
 * required version must never travel apart, because a mismatch fails silently
 * in the "supported" direction and there is no version fallback to catch it.
 */
export const MULTI_REPO_PROJECT_PROTOCOL_VERSION = 1;
export const PROJECT_FILE_ROOTS_PROTOCOL_VERSION = 1;
export const PROJECT_REPOSITORY_MEMBERS_PROTOCOL_VERSION = 1;
export const SESSION_CANCEL_POLICY_PROTOCOL_VERSION = 1;

export function machineSupportsSessionCancelPolicy(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionCancelPolicy,
    SESSION_CANCEL_POLICY_PROTOCOL_VERSION
  );
}

export const CURRENT_MACHINE_PROTOCOL_CAPABILITIES: MachineProtocolCapabilities = {
  [MACHINE_PROTOCOL_CAPABILITIES.machineIdentityRestore]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.codeCollabDiffBlobs]: CODE_COLLAB_DIFF_BLOBS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.codeCollabOnDemandQueries]:
    CODE_COLLAB_ON_DEMAND_QUERIES_PROTOCOL_VERSION,
  // `session/live-status` accepts `includeActivity` and may answer with `activity`.
  [MACHINE_PROTOCOL_CAPABILITIES.sessionLiveActivity]: 1,
  // `session/live-status` accepts `includeActiveTurnId` and may answer with `activeTurnId`.
  [MACHINE_PROTOCOL_CAPABILITIES.sessionLiveActiveTurn]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.pendingInteractions]: PENDING_INTERACTIONS_PROTOCOL_VERSION,
  // `machine/status` accepts `includeDisk` and may answer with `disk`.
  [MACHINE_PROTOCOL_CAPABILITIES.machineDiskStatus]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.managedDaemonUpdates]: 1,
  // Daemon answers `session/withdraw-input` for queued Agent inputs.
  [MACHINE_PROTOCOL_CAPABILITIES.sessionInputWithdraw]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.projectRepositoryMembers]:
    PROJECT_REPOSITORY_MEMBERS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.multiRepoProject]: MULTI_REPO_PROJECT_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.projectFileRoots]: PROJECT_FILE_ROOTS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.operationInbox]: OPERATION_INBOX_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionCancelPolicy]: SESSION_CANCEL_POLICY_PROTOCOL_VERSION,
  providerRateLimitsRefresh: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.magpieImport]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.magpieCodexSkills]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.dshProviderIsolation]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.terminalNotifications]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionCollaborationControl]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.memoryProviders]: MEMORY_PROVIDERS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.gitHostControl]: GIT_HOST_CONTROL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.mcpToolDiscovery]: MCP_TOOL_DISCOVERY_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.mcpLocalAuthentication]:
    MCP_AUTHENTICATION_CALLBACK_PASTE_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectHistoryProvider]:
    LOCAL_PROJECT_HISTORY_PROVIDER_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.subagentEvents]: SUBAGENT_EVENTS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.codexAuthProfiles]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.agentAccountProfiles]: AGENT_ACCOUNT_PROFILES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.subagentCancellation]: SUBAGENT_CANCELLATION_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.acpAuthenticationInteractions]:
    ACP_AUTHENTICATION_INTERACTIONS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.acpAuthenticationMethodSelection]:
    ACP_AUTHENTICATION_METHOD_SELECTION_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectRemoval]: LOCAL_PROJECT_REMOVAL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.projectFolderSelection]: PROJECT_FOLDER_SELECTION_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectCreateDirectory]:
    LOCAL_PROJECT_CREATE_DIRECTORY_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectBranchListing]:
    LOCAL_PROJECT_BRANCH_LISTING_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.providerSetup]: PROVIDER_SETUP_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.managedRuntimeUpdates]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.schedules]: SCHEDULES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.managedCloudSchedules]: MANAGED_CLOUD_SCHEDULES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionAutomations]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.preparedSessionInput]: PREPARED_SESSION_INPUT_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.messageQuotes]: MESSAGE_QUOTES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.inlineAttachments]: INLINE_ATTACHMENTS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localAttachmentDownload]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionInputAttachments]:
    SESSION_INPUT_ATTACHMENTS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localFileResources]: LOCAL_FILE_RESOURCES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.fileDownload]: 1,
  // `file/list-dir` lists one folder of the session's own workspace (its worktree when it has one).
  [MACHINE_PROTOCOL_CAPABILITIES.sessionDirectoryListing]:
    SESSION_DIRECTORY_LISTING_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.markdownFileLinks]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.acpProtocolAuthentication]: ACP_PROTOCOL_AUTHENTICATION_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.previewControl]: PREVIEW_CONTROL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.previewStopProcess]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.androidEmulator]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.androidEmulatorQuality]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.androidEmulatorShutdown]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.iosSimulator]: IOS_SIMULATOR_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.iosSimulatorControls]: IOS_SIMULATOR_CONTROLS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.iosSimulatorExterior]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.iosSimulatorShutdown]: 1,
  [MACHINE_PROTOCOL_CAPABILITIES.acpCapabilityRefreshCache]:
    ACP_CAPABILITY_REFRESH_CACHE_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.acpModelOptionsRead]: ACP_MODEL_OPTIONS_READ_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.antigravitySkipPermissions]:
    ANTIGRAVITY_SKIP_PERMISSIONS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.codeCollabAllChangesScope]:
    CODE_COLLAB_ALL_CHANGES_SCOPE_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionHistory]: SESSION_HISTORY_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionHistoryPatches]: SESSION_HISTORY_PATCHES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionHistoryIncremental]:
    SESSION_HISTORY_INCREMENTAL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionHistorySubscription]:
    SESSION_HISTORY_SUBSCRIPTION_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionHistoryInspection]:
    SESSION_HISTORY_INSPECTION_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionInputAcceptance]: SESSION_INPUT_ACCEPTANCE_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionInputDispatch]: SESSION_INPUT_DISPATCH_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.bugReportClientLog]: BUG_REPORT_CLIENT_LOG_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.botSessions]: BOT_SESSIONS_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.botTriggersControl]: BOT_TRIGGERS_CONTROL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.botRequestsControl]: BOT_REQUESTS_CONTROL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectFileSearch]:
    LOCAL_PROJECT_FILE_SEARCH_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectSkillsFingerprint]:
    LOCAL_PROJECT_SKILLS_DISPLAY_NAMES_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.rpcSecretV2]: RPC_SECRET_V2_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionTitleRegeneration]:
    SESSION_TITLE_REGENERATION_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionAgentSwitch]: SESSION_AGENT_SWITCH_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionForkNewSession]: SESSION_FORK_NEW_SESSION_PROTOCOL_VERSION,
};

/**
 * Whether the target daemon honors `SessionMeta.bot`. An older daemon
 * ignores the marker and would run the conversation without its system prompt,
 * so creators must not write it there.
 */
export function machineSupportsBotSessions(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.botSessions,
    BOT_SESSIONS_PROTOCOL_VERSION
  );
}

/** Whether the daemon serves `machine/bot-requests` for owner decisions on collaboration requests. */
export function machineSupportsBotRequestsControl(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.botRequestsControl,
    BOT_REQUESTS_CONTROL_PROTOCOL_VERSION
  );
}

/** Whether the daemon serves `machine/bot-triggers` for remote Bot trigger and connector control. */
export function machineSupportsBotTriggersControl(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.botTriggersControl,
    BOT_TRIGGERS_CONTROL_PROTOCOL_VERSION
  );
}

/**
 * Whether the daemon takes part in `rpc-secret`. Released daemons drop requests they
 * cannot parse without replying, so a client sends only after this returns true.
 */
export function machineSupportsRpcSecretV2(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.rpcSecretV2,
    RPC_SECRET_V2_PROTOCOL_VERSION
  );
}

/**
 * Fits a local-project control request to what the target daemon understands:
 * `knownFingerprint` is dropped for a daemon without it (the request still
 * works, it just returns everything), and a file search the daemon cannot
 * answer returns `null` so the caller never sends it.
 */
export function adaptLocalProjectControlRequestToMachine<
  TRequest extends {
    type: string;
    knownFingerprint?: string;
    magpieGatewayUrl?: string;
    includeDisplayNames?: boolean;
  },
>(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  request: TRequest
): TRequest | null {
  if (
    request.type === 'local-project/search-files' &&
    !machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.localProjectFileSearch,
      LOCAL_PROJECT_FILE_SEARCH_PROTOCOL_VERSION
    )
  ) {
    return null;
  }
  if (
    request.type === 'local-project/list-global-skills' &&
    request.magpieGatewayUrl &&
    !machineSupportsProtocolCapability(machine, MACHINE_PROTOCOL_CAPABILITIES.magpieCodexSkills)
  ) {
    request = { ...request };
    delete request.magpieGatewayUrl;
  }
  if (
    request.includeDisplayNames !== undefined &&
    !machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.localProjectSkillsFingerprint,
      LOCAL_PROJECT_SKILLS_DISPLAY_NAMES_PROTOCOL_VERSION
    )
  ) {
    request = { ...request };
    delete request.includeDisplayNames;
  }
  if (
    request.knownFingerprint !== undefined &&
    !machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.localProjectSkillsFingerprint,
      LOCAL_PROJECT_SKILLS_FINGERPRINT_PROTOCOL_VERSION
    )
  ) {
    const { knownFingerprint: _dropped, ...rest } = request;
    return rest as TRequest;
  }
  return request;
}

/**
 * Whether `machine/bug-report` may carry `clientLog`. Its request schema is
 * strict, so an older daemon rejects the whole report when the field is present.
 */
export function machineSupportsBugReportClientLog(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.bugReportClientLog,
    BUG_REPORT_CLIENT_LOG_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionQueueOperations(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionQueueOperations,
    SESSION_QUEUE_OPERATIONS_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionInputOwnership(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    machineSupportsSessionQueueOperations(machine) &&
    machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.sessionInputOwnership,
      SESSION_INPUT_OWNERSHIP_PROTOCOL_VERSION
    )
  );
}

export function machineSupportsSessionInputDispatch(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionInputDispatch,
    SESSION_INPUT_DISPATCH_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionHistorySubscription(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.sessionHistorySubscription,
      SESSION_HISTORY_SUBSCRIPTION_PROTOCOL_VERSION
    ) && machineSupportsSessionHistoryIncremental(machine)
  );
}

export function machineSupportsSessionHistoryInspection(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionHistoryInspection,
    SESSION_HISTORY_INSPECTION_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionInputAcceptance(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionInputAcceptance,
    SESSION_INPUT_ACCEPTANCE_PROTOCOL_VERSION
  );
}

/** Whether the target daemon exposes the Roost-backed session history RPC. */
export function machineSupportsSessionHistoryProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionHistory,
    SESSION_HISTORY_PROTOCOL_VERSION
  );
}

/** Whether the target daemon syncs encrypted Roost history over `lody-ec` Streams (`LSCE v2`). */
export function machineSupportsE2eeRoostStreams(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.e2eeRoostStreams,
    E2EE_ROOST_STREAMS_PROTOCOL_VERSION
  );
}

/** Negotiate only a new session's preference, before persisting its immutable choice. */
export function resolveNewSessionHistoryBackend(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  options: {
    requested?: import('./schema').SessionHistoryBackendKind;
    preferred?: import('./schema').SessionHistoryBackendKind;
  }
): import('./schema').SessionHistoryBackendKind {
  const backend = options.requested ?? options.preferred ?? 'loro';
  if (backend !== 'roost' || machineSupportsSessionHistoryProtocol(machine)) return backend;
  if (options.requested === 'roost') {
    throw new Error('This machine does not support Roost session history. Update the machine.');
  }
  return 'loro';
}

export function machineSupportsSubagentEvents(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.subagentEvents,
    SUBAGENT_EVENTS_PROTOCOL_VERSION
  );
}

/** Whether the daemon supports Quick Tunnel remote preview control (v1+ handshake or v2 direct Web preview). */
export function machineSupportsPreviewControlProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.previewControl,
    PREVIEW_CONTROL_HANDSHAKE_PROTOCOL_VERSION
  );
}

/** Whether the daemon accepts Web preview create/status/revoke directly over workspace RPC without a proof handshake. */
export function machineSupportsDirectWebPreviewControl(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.previewControl,
    PREVIEW_CONTROL_DIRECT_WEB_PROTOCOL_VERSION
  );
}

/** Whether the target daemon supports interactive Custom/Registry ACP authentication. */
export function machineSupportsAcpAuthenticationInteractionsProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.acpAuthenticationInteractions,
    ACP_AUTHENTICATION_INTERACTIONS_PROTOCOL_VERSION
  );
}

/**
 * Whether `machine/acp-authenticate` accepts a `methodId` the reader picked
 * before starting. Its request schema is strict, so an older daemon rejects the
 * whole start when the field is present; callers omit it there and let the
 * daemon show its own picker after the sign-in has started.
 */
export function machineSupportsAcpAuthenticationMethodSelectionProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.acpAuthenticationMethodSelection,
    ACP_AUTHENTICATION_METHOD_SELECTION_PROTOCOL_VERSION
  );
}

/** Whether the target daemon supports preflighted local-project worktree cleanup and results. */
export function machineSupportsLocalProjectRemovalProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.localProjectRemoval,
    LOCAL_PROJECT_REMOVAL_PROTOCOL_VERSION
  );
}

export function machineSupportsLocalProjectBranchListing(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.localProjectBranchListing,
    LOCAL_PROJECT_BRANCH_LISTING_PROTOCOL_VERSION
  );
}

/** Whether the target daemon can consume a durable `providerSetup` Flock row. */
export function machineSupportsProviderSetupProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.providerSetup,
    PROVIDER_SETUP_PROTOCOL_VERSION
  );
}

/**
 * Whether the target daemon can run the baseline standard ACP `authenticate`
 * exchange for a registry or custom agent. Interactive method/form/URL replies
 * additionally require `acpAuthenticationInteractions`; older daemons answer
 * "Authentication is not supported", so sign-in is not offered at all.
 */
export function machineSupportsAcpProtocolAuthentication(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.acpProtocolAuthentication,
    ACP_PROTOCOL_AUTHENTICATION_VERSION
  );
}

export function machineSupportsLocalFileResourcesProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.localFileResources,
    LOCAL_FILE_RESOURCES_PROTOCOL_VERSION
  );
}

export function machineSupportsPiExtensions(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.piExtensions,
    PI_EXTENSIONS_PROTOCOL_VERSION
  );
}

/** Whether the target daemon launches builtin agy with `--dangerously-skip-permissions` on request. */
export function machineSupportsAntigravitySkipPermissions(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.antigravitySkipPermissions,
    ANTIGRAVITY_SKIP_PERMISSIONS_PROTOCOL_VERSION
  );
}

/** Whether the target daemon owns and runs machine-scheduled automation. */
export function machineSupportsSchedulesProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.schedules,
    SCHEDULES_PROMPT_PROTOCOL_VERSION
  );
}

/** Whether a managed cloud machine daemon claims and runs workspace-member schedules. */
export function machineSupportsManagedCloudSchedules(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.managedCloudSchedules,
    MANAGED_CLOUD_SCHEDULES_PROTOCOL_VERSION
  );
}

/** Whether the target daemon accepts inert `prepared` user turns. */
export function machineSupportsPreparedSessionInputProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.preparedSessionInput,
    PREPARED_SESSION_INPUT_PROTOCOL_VERSION
  );
}

export function machineSupportsMessageQuotes(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.messageQuotes,
    MESSAGE_QUOTES_PROTOCOL_VERSION
  );
}

export function machineSupportsInlineAttachments(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.inlineAttachments,
    INLINE_ATTACHMENTS_PROTOCOL_VERSION
  );
}

/**
 * Whether the target daemon may answer `machine/acp-capabilities-refresh` from
 * its persisted entry, and therefore understands the `force` field that opts out.
 *
 * Both facts arrive together in one build, so they share one capability: a daemon
 * that never caches is exactly a daemon that rejects `force`.
 */
export function machineSupportsAcpCapabilityRefreshCacheProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.acpCapabilityRefreshCache,
    ACP_CAPABILITY_REFRESH_CACHE_PROTOCOL_VERSION
  );
}

/**
 * The `force` field to put in a `machine/acp-capabilities-refresh` request,
 * spread into the request so an unsupported target gets no key at all.
 *
 * Omission is required, not cosmetic: a daemon without this capability parses the
 * request with a strict schema, so a `force` key — even one whose value is
 * `undefined` but present — makes it drop the RPC request without a reply or
 * reject the local-control request outright. Omission is also the behavior a
 * forced caller wants, because such a daemon has no cache and always probes.
 */
export function negotiatedAcpCapabilitiesRefreshForce(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  force: boolean | undefined
): { force?: true } {
  return force === true && machineSupportsAcpCapabilityRefreshCacheProtocol(machine)
    ? { force: true }
    : {};
}

/**
 * The `readModelOptions` field to put in a `machine/acp-capabilities-refresh`
 * request. Like `force`, it is omitted for a daemon that did not advertise
 * `acpModelOptionsRead`: its strict request schema rejects the key.
 */
export function negotiatedAcpModelOptionsRead(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  readModelOptions: boolean | undefined
): { readModelOptions?: true } {
  return readModelOptions === true &&
    machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.acpModelOptionsRead,
      ACP_MODEL_OPTIONS_READ_PROTOCOL_VERSION
    )
    ? { readModelOptions: true }
    : {};
}

export function machineSupportsIosSimulatorProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.iosSimulator,
    IOS_SIMULATOR_PROTOCOL_VERSION
  );
}

export function machineSupportsIosSimulatorControls(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  minimumVersion = 1
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.iosSimulatorControls,
    minimumVersion
  );
}

export function machineSupportsHistoryProviderSelection(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.localProjectHistoryProvider,
    LOCAL_PROJECT_HISTORY_PROVIDER_PROTOCOL_VERSION
  );
}

export function machineSupportsIosSimulatorExterior(
  machine: Parameters<typeof machineSupportsIosSimulatorProtocol>[0]
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.iosSimulatorExterior,
    1
  );
}

export function machineSupportsMultiRepoProject(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.multiRepoProject,
    MULTI_REPO_PROJECT_PROTOCOL_VERSION
  );
}

/** Non-Git Project group members and root-aware file RPCs require this capability. */
export function machineSupportsProjectFileRoots(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.projectFileRoots,
    PROJECT_FILE_ROOTS_PROTOCOL_VERSION
  );
}

/**
 * Project group repository Members (`preferLocal`): the daemon uses its own
 * copy of the repository when it has one. Older daemons would clone instead.
 */
export function machineSupportsProjectRepositoryMembers(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.projectRepositoryMembers,
    PROJECT_REPOSITORY_MEMBERS_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionHistoryIncremental(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionHistoryIncremental,
    SESSION_HISTORY_INCREMENTAL_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionHistoryPatches(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    machineSupportsSessionHistoryIncremental(machine) &&
    machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.sessionHistoryPatches,
      SESSION_HISTORY_PATCHES_PROTOCOL_VERSION
    )
  );
}

/** Frozen input blocks must never be downgraded to a plain-text prompt. */
export function machineSupportsScheduledMessagesProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.schedules,
    SCHEDULED_MESSAGES_PROTOCOL_VERSION
  );
}

/** Older strict schedule schemas reject `definition.mcpServerIds`, so explicit selections require v4. */
export function machineSupportsScheduleMcpProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.schedules,
    SCHEDULE_MCP_PROTOCOL_VERSION
  );
}

/** Older strict schedule schemas reject `definition.agent.agentRole`, so Role bindings require v5. */
export function machineSupportsScheduleAgentRoleProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.schedules,
    SCHEDULE_AGENT_ROLE_PROTOCOL_VERSION
  );
}

/** Minimum `schedules` protocol version required for a schedule's feature set. */
export function requiredSchedulesProtocolVersion(features: {
  hasMessage?: boolean;
  hasMcpServers?: boolean;
  hasAgentRole?: boolean;
}): number {
  if (features.hasAgentRole) return SCHEDULE_AGENT_ROLE_PROTOCOL_VERSION;
  if (features.hasMcpServers) return SCHEDULE_MCP_PROTOCOL_VERSION;
  if (features.hasMessage) return SCHEDULED_MESSAGES_PROTOCOL_VERSION;
  return SCHEDULES_PROMPT_PROTOCOL_VERSION;
}

export function machineSupportsAndroidEmulatorProtocol(
  machine: Parameters<typeof machineSupportsIosSimulatorProtocol>[0]
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.androidEmulator,
    1
  );
}

export function machineSupportsAndroidEmulatorQuality(
  machine: Parameters<typeof machineSupportsIosSimulatorProtocol>[0]
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.androidEmulatorQuality,
    1
  );
}

export function machineSupportsPreviewStopProcess(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.previewStopProcess,
    1
  );
}

export function machineSupportsIosSimulatorShutdown(
  machine: Parameters<typeof machineSupportsIosSimulatorProtocol>[0]
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.iosSimulatorShutdown,
    1
  );
}

export function machineSupportsAndroidEmulatorShutdown(
  machine: Parameters<typeof machineSupportsIosSimulatorProtocol>[0]
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.androidEmulatorShutdown,
    1
  );
}

export function machineSupportsSessionTitleRegeneration(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionTitleRegeneration,
    SESSION_TITLE_REGENERATION_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionAgentSwitch(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionAgentSwitch,
    SESSION_AGENT_SWITCH_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionForkNewSession(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionForkNewSession,
    SESSION_FORK_NEW_SESSION_PROTOCOL_VERSION
  );
}

export function machineSupportsAgentAccountProfiles(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.agentAccountProfiles,
    AGENT_ACCOUNT_PROFILES_PROTOCOL_VERSION
  );
}

export function machineSupportsCodeCollabOnDemandQueries(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.codeCollabOnDemandQueries,
    CODE_COLLAB_ON_DEMAND_QUERIES_PROTOCOL_VERSION
  );
}

export type CodeCollabV3Plane = 'local' | 'streams' | 'e2ee';
export type CodeCollabV3Feature = 'browse' | 'diffList' | 'files' | 'diff' | 'save';

const CODE_COLLAB_V3_CAPABILITY_KEYS = {
  local: {
    browse: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalBrowse,
    diffList: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalDiffList,
    files: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalFiles,
    diff: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalDiff,
    save: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalSave,
  },
  streams: {
    browse: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsBrowse,
    diffList: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsDiffList,
    files: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsFiles,
    diff: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsDiff,
    save: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsSave,
  },
  e2ee: {
    browse: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeBrowse,
    diffList: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeDiffList,
    files: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeFiles,
    diff: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeDiff,
    save: MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3E2eeSave,
  },
} as const;

export type CodeCollabV3PlaneCapabilityKey =
  (typeof CODE_COLLAB_V3_CAPABILITY_KEYS)[CodeCollabV3Plane][CodeCollabV3Feature];

export function getCodeCollabV3CapabilityKey(
  plane: CodeCollabV3Plane,
  feature: CodeCollabV3Feature
): CodeCollabV3PlaneCapabilityKey {
  return CODE_COLLAB_V3_CAPABILITY_KEYS[plane][feature];
}

export function machineSupportsCodeCollabV3Feature(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  plane: CodeCollabV3Plane,
  feature: CodeCollabV3Feature
): boolean {
  const exact = (candidate: CodeCollabV3Feature) =>
    getMachineProtocolCapabilityVersion(
      machine,
      CODE_COLLAB_V3_CAPABILITY_KEYS[plane][candidate]
    ) === 1;
  if (feature === 'browse') return exact('browse') || exact('files');
  if (feature === 'diffList') return exact('diffList') || exact('diff');
  if (feature === 'save') return exact('save') && exact('files');
  return exact(feature);
}

export function machineSupportsCodeCollabV3LocalBrowse(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsCodeCollabV3Feature(machine, 'local', 'browse');
}

export function machineSupportsCodeCollabV3LocalDiffList(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsCodeCollabV3Feature(machine, 'local', 'diffList');
}

export function machineSupportsCodeCollabV3LocalFiles(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsCodeCollabV3Feature(machine, 'local', 'files');
}

export function machineSupportsCodeCollabV3LocalDiff(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsCodeCollabV3Feature(machine, 'local', 'diff');
}

export function machineSupportsCodeCollabV3LocalSave(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsCodeCollabV3Feature(machine, 'local', 'save');
}

export function machineSupportsCodeCollabV3LocalBinary(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    getMachineProtocolCapabilityVersion(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3LocalBinary
    ) === CODE_COLLAB_V3_LOCAL_BINARY_PROTOCOL_VERSION
  );
}

export function machineSupportsCodeCollabV3StreamsBrowse(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    getMachineProtocolCapabilityVersion(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsBrowse
    ) === CODE_COLLAB_V3_STREAMS_BROWSE_PROTOCOL_VERSION ||
    machineSupportsCodeCollabV3StreamsFiles(machine)
  );
}

export function machineSupportsCodeCollabV3StreamsDiffList(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    getMachineProtocolCapabilityVersion(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsDiffList
    ) === CODE_COLLAB_V3_STREAMS_DIFF_LIST_PROTOCOL_VERSION ||
    machineSupportsCodeCollabV3StreamsDiff(machine)
  );
}

export function machineSupportsCodeCollabV3StreamsFiles(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    getMachineProtocolCapabilityVersion(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsFiles
    ) === CODE_COLLAB_V3_STREAMS_FILES_PROTOCOL_VERSION
  );
}

export function machineSupportsCodeCollabV3StreamsDiff(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    getMachineProtocolCapabilityVersion(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsDiff
    ) === CODE_COLLAB_V3_STREAMS_DIFF_PROTOCOL_VERSION
  );
}

export function machineSupportsCodeCollabV3StreamsSave(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return (
    machineSupportsCodeCollabV3StreamsFiles(machine) &&
    getMachineProtocolCapabilityVersion(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabV3StreamsSave
    ) === CODE_COLLAB_V3_STREAMS_SAVE_PROTOCOL_VERSION
  );
}

/** Whether the daemon accepts `session/hold-interaction` to pause provider auto-resolve deadlines. */
export function machineSupportsPendingInteractionHold(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.pendingInteractions,
    PENDING_INTERACTIONS_HOLD_PROTOCOL_VERSION
  );
}
