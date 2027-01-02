import { cliStreamsHost } from '@/utils/streams-attribution';
import { PluginTurnEvents } from '../plugins/session-turn-events';
import { bindDaemonCommands } from '../plugins/workflow/daemon-command-runtime';
import {
  isPluginMachineRequest,
  type PluginMachineRequest,
  type PluginMachineResult,
} from '@lody/shared/plugins/machine-rpc';
import type { MachineStatusResponse } from '@lody/shared';
import { noopTonboHoldHandle, type TonboHoldHandle } from './tonbo-hold';
import { readManagedOperation } from './managed-daemon-release';
import type { ManagedDaemonUpgradeOptions } from '@lody/shared';
import type { SessionDirectoryListRequest } from '@lody/shared';
import {
  createLoroStreamsWebSocketAuth,
  sessionHistoryWriteIntentDigest,
  SessionHistoryReadResponseSchema,
  SessionHistoryWriteResponseSchema,
  SESSION_HISTORY_SUBSCRIPTION_LEASE_MS,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  type SessionHistoryPublication,
  type SessionHistorySubscription,
  type SessionHistorySubscriptionRequest,
  isBotBackgroundContextSession,
  readSessionBotId,
  isBotWatchdogTurn,
  isContainedSession,
  resolveProjectFromSessionMeta,
  withAgentSessionDefaults,
} from '@lody/shared';
import { dispatchBotTriggersAction } from '@/automations/connectors/service';
import type { BotChannelMediaStore } from '@/automations/connectors/types';
import { createBotChannelMediaStore } from '@/lib/bot-channel-media-store';
import { getDefaultGitHostService, handleMachineGitHostControl } from '@/lib/git-hosts';

export function resolveEffectiveAcpAgentConfigId(args: {
  override: AgentConfigId | null | undefined;
  liveAgentConfigId?: AgentConfigId;
  hasLiveIdentity?: boolean;
  metaAgentConfigId?: AgentConfigId;
}): AgentConfigId | undefined {
  if (args.override !== undefined) {
    return args.override ?? undefined;
  }
  return args.hasLiveIdentity ? args.liveAgentConfigId : args.metaAgentConfigId;
}
import { setTimeout as backfillWait } from 'node:timers/promises';
import { publishRoostHistorySubscription } from '@/session/roost-history-subscription';
import {
  storeLocalSessionImage,
  readLocalSessionImage,
  readLocalSessionImageReceipt,
  writeLocalSessionImageReceipt,
  listLocalSessionImages,
} from './session-file-blob-store';
import { resolveTodayAsset, storeTodayAsset } from './today/today-asset-store';
import {
  prepareLocalAttachment,
  readLocalImageAttachment,
  resolveLocalAttachment,
  downloadLocalAttachment,
} from './session-local-attachments';
import {
  isCodeCollabV3Method,
  type SorbetConfigurePluginEntryInput,
  type SorbetCustomProvider,
  type SorbetCustomProviderEdit,
  type SorbetCustomProviderInput,
  type SorbetHostSettings,
  type SorbetHostSettingsUpdate,
  type SorbetPluginScanOptions,
  type SorbetPluginScanResult,
  type SorbetPluginsConfig,
} from '@lody/shared/local-machine-rpc';
import { recordBotBudgetUsageInRepo } from '@/bot/bot-budget-guard';
import { AndroidEmulatorService } from '@/android-emulator/service';
import {
  readLatestUserId,
  summarizeHistoryQuery,
  type PermissionRequestTarget,
  type SessionTurn,
} from '@lody/shared/session-data';
import {
  readEncryptedAttachment,
  encryptedAttachmentPath,
  type BotId,
  type EncryptedAttachment,
} from '@lody/shared';
import type { EncryptedAgentExecution } from './e2ee/agent-execution';
import { decideEncryptedDerivation } from './e2ee/derivation-limits';
import { isScheduledMessageFile } from './schedules/scheduled-message-files';
import { getWorkspaceFlockDocId, readWorkspaceProjectsFromFlock } from '@lody/shared';
import {
  encodeSessionFilePath,
  isForkedConversationBlock,
  resolveSessionPullRequests,
} from '@lody/shared';
import { SessionAutomationAuthority } from '@/session/session-automation-authority';
import { isWorktreeSessionMeta, type SessionFileRoot } from '@lody/shared';
import type { CodeCollabAllChangesPolicy } from '@/lib/code-collab/file-index-scan-core';
import { resolveProjectFileRoots } from '@/session/worktree/project-member-access';
import { worktreeGitLegacy } from '@/session/worktree/git-execution-legacy';
import { resolveSessionFilePath } from '@lody/shared';
import { projectGroupDirectory } from '@/session/worktree/project-worktrees';
import { archiveProjectGroup } from '@/session/worktree/project-worktree-archive';
import {
  resolveNotificationPresentation,
  type NotificationPresentation,
} from '@lody/shared/notifications';
import type { SessionActivePresencePhase } from './loro/session-active-presence';
import { projectTurnAttention, type TerminalOutcome } from '@lody/shared/notifications';
import { reportIfWasmFault } from './loro/wasm-runtime-health';
import { reportIfLoroMemoryLimit } from './loro/wasm-memory-recovery';
import {
  isStandaloneCreateInputConfig,
  turnNotificationAudience,
} from './notifications/turn-notification-audience';
import { fileLocksLegacy } from '@/utils/file-lock';
import { Effect } from 'effect';
import { awaitSessionHistoryOwner } from '@/session/session-history-owner';
import { ConcurrentQueue } from './concurrent-queue';
import {
  getSessionHistoryRpcRejection,
  putSessionHistoryRpcRejection,
} from '@/session/session-history-rpc-rejections';
import {
  SessionAttachmentTransfer,
  type UploadableImageFile,
  type UploadedSessionImage,
  type ValidatedUploadFile,
  type UploadedSessionFile,
} from './session-attachment-transfer';
import {
  handleMemoryProviderRequest,
  handleRelayedMemoryProviderRequest,
  type MemoryProviderHost,
} from './memory-providers';
import { readPiExtensionSelections, unselectPiExtensions } from './agent-config-machine-flock';
import {
  formatAgentSenderHeader,
  formatBotIncomingTriggerHeader,
  formatHumanSenderHeader,
  isBotSession,
  readMessageAuthor,
  verifyWorkspaceBot,
} from '@lody/shared';
import { HumanSpeakerTracker } from '@/session/human-speaker-tracker';
import { resolveSessionMessageAuthor } from '@/session/message-author';
import { IosSimulatorService } from '@/ios-simulator/service';
import { TurnTokenUsageLedger, turnTokenUsageFromUpdate } from './usage/turn-token-usage';
import os from 'os';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pathToFileURL } from 'url';

import { v4 as uuidV4, v5 as uuidV5 } from 'uuid';
import { materializeToolImages, type ToolImageBytes } from '@/lib/acp-tool-images';
import { describeRoostHistoryFailure } from '@/session/roost-history-diagnostics';
import {
  createLoroStreamsJsonStreamClient,
  DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS,
  getLoroWorkspaceRpcResponseStreamId,
  LoroStreamsMachineRpcClient,
  LoroStreamsMachineRpcServer,
  LoroStreamsRpcHandlerError,
  LoroStreamsRpcResponseDispatcher,
  LORO_STREAMS_RPC_RETENTION_SECONDS,
  LORO_STREAMS_RPC_VERSION,
  verifyBotOwnerProof,
  type LoroStreamsJsonStreamClient,
  type LocalProjectGitStateRpcResponse,
  type LocalProjectListBranchesRpcResponse,
} from '@lody/loro-streams-rpc';
import { resolveCliLoroStreamsWebSocketEnabled } from '@/platform/presence';
import {
  HistoryWriteError,
  HistoryEntryWriteSchema,
  parseHistoryWrite,
  PermissionOutcomeSchema,
  PendingInteractionSchema,
  type PendingInteraction,
  type InteractionReply,
  type InteractionResult,
  type InteractionCommand,
  applyPermissionRequestToToolCall,
  extractPermissionResponsePrompt,
  extractPermissionResponsePromptFromRequest,
  permissionResponsePromptKey,
  planAgentHistoryMutation,
  stripPermissionOutcomeE2eeIntent,
  type PermissionResponsePromptBinding,
  MachineId,
  WorkspaceId,
  SessionId,
  SessionImageUploadRequestValidated,
  SessionImageUploadResponse,
  SessionFileUploadRequestValidated,
  SessionFileUploadResponse,
  SessionFileSendLocalRequestValidated,
  SessionFileSendLocalResponse,
  type SessionFilePayload,
  type LocalSessionControlRequestValidated,
  SessionCreateRequestValidated,
  SessionChatRequestValidated,
  SessionCancelRequestValidated,
  AgentConfigCliType,
  type AgentConfigId,
  type BuiltinRuntimeOverrides,
  type CustomAcpLaunchSpec,
  type TitleGenerationConfig,
  isBuiltinAgentType,
  sanitizeLodyInternalInstructions,
  acpOwnsSessionTitleGeneration,
  SessionCreateResponse,
  SessionChatResponse,
  SessionStatusFactory,
  type MachineHostType,
  type MachineLegacyMetaFields,
  type MachineMeta,
  type MachineResourceInfo,
  SessionMeta,
  patchSessionBotMarker,
  LocalProjectId,
  getMachineRoomId,
  getSessionIdFromRoomId,
  getSessionRoomId,
  type IssuePRMention,
  type SessionImageGroupContent,
  type SessionInputBlock,
  formatCommentReferenceForPrompt,
  formatVisualAnnotationReferenceForPrompt,
  ACPSessionId,
  type SessionContextWindowUsage,
  isSessionHistoryStatusAwaitingStart,
  type SessionDispatchTurnResponse,
  type SessionHistoryInput,
  type SessionHistoryReadResponse,
  type SessionHistoryReadQuery,
  type SessionHistoryWriteOperation,
  type SessionHistoryWriteResponse,
  type PermissionOutcome,
  type SessionLegacyMetaFields,
  type ChatFailedCode,
  type ChatFailedReason,
  type ProjectRef,
  getProjectRefBranch,
  resolveBaseBranchPreference,
  MachineStatusRequestValidated,
  MachinePingRequestValidated,
  MachineRestartRequestValidated,
  MachineRestartResponse,
  MachineUpgradeRequestValidated,
  MachineUpgradeResponse,
  MachineAcpCapabilitiesRefreshRequestValidated,
  MachineAcpCapabilitiesRefreshResponse,
  type MachineAcpAuthenticateRequestValidated,
  type MachineAcpAuthenticateResponse,
  type MachineAcpBinaryStatusRequestValidated,
  type MachineAcpBinaryInstallRequestValidated,
  type LocalProjectControlErrorCode,
  type LocalProjectControlRequest,
  type LocalProjectControlResponse,
  E2EE_ACP_INTERACTION_PROTOCOL_VERSION,
  E2EE_SESSION_EDIT_AND_RESEND_PROTOCOL_VERSION,
  E2EE_REMOTE_CONTROL_PROTOCOL_VERSION,
  MACHINE_AGENT_CONFIG_PROTOCOL_VERSION,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  E2EE_ROOST_STREAMS_PROTOCOL_VERSION,
  E2EE_SESSION_FORK_PROTOCOL_VERSION,
  SORBET_CREDENTIALS_PROTOCOL_VERSION,
  SORBET_CREDENTIALS_REMOTE_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
  SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION,
  SORBET_LOCAL_PROVIDERS_REMOTE_PROTOCOL_VERSION,
  SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION,
  SORBET_PLUGINS_REMOTE_PROTOCOL_VERSION,
  SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION,
  SORBET_PROVIDER_ENDPOINTS_REMOTE_PROTOCOL_VERSION,
  SORBET_PROVIDERS_PROTOCOL_VERSION,
  SORBET_PROVIDERS_REMOTE_PROTOCOL_VERSION,
  SORBET_REMOTE_RPC_PROTOCOL_VERSION,
  MACHINE_PROTOCOL_CAPABILITIES,
  type LocalMachineRpcRequestValidated,
  type LocalMachineRpcResponse,
  type LocalMachineRpcResult,
  type SessionTerminateResponse,
  type SessionForkResponse,
  type SessionForkSpec,
  sessionForkFailure,
  type SessionGenerateTitleResponse,
  type SessionGenerateTitleSpec,
  sessionGenerateTitleFailure,
  type SessionEditAndResendResponse,
  sessionEditAndResendFailure,
  type MachineLifecycleCapability,
  PreviewCandidateReportRequestValidated,
  SessionPreviewCreateRequestValidated,
  SessionPreviewRevokeRequestValidated,
  type SessionStatus,
  buildSessionFileApiUrl,
  getSessionFileDownloadApiPath,
  inputBlocksToHistoryItems,
  SESSION_FILE_MAX_COUNT,
  type AcpConfigOptionSummary,
  SESSION_IMAGE_MAX_COUNT,
  isAsyncAskUserQuestionPermissionRequest,
  getAskUserQuestionDisplayTitle,
  parseAskUserQuestionPermissionMeta,
  stripAskUserQuestionAutoResolveMeta,
  isLoroRepoDocDeleted,
  LORO_STREAMS_BUCKET_ID,
  type MessageContent,
  type AcpSessionNotification,
  getServerNow,
  hasFreshDesktopForegroundPresence,
  type LodyPresenceStateMap,
  CODE_COLLAB_V2_TEXT_LIMITS,
  isSessionGoalActive,
  type SessionGoalAction,
  type SessionGoalResponse,
  resolveProjectGitHubRepo,
  deleteMachineFlockRowFromFlock,
  getMachineFlockDeleteLocalProjectEntries,
  getMachineFlockDocId,
  machineFlockKeys,
  parseMachineFlockKey,
  readMachineFlockRowsFromFlock,
  writeMachineFlockRowToFlock,
  type MachineDeleteLocalProjectCommand,
  type MachineFlockEvent,
  type MachineFlockKey,
  type MachineFlockRow,
  type MachineFlockRowMap,
  buildLiveActivityConversationItems,
  countLiveActivityConversationCandidates,
  countLiveActivityConversationStatuses,
  buildLodyConversationsLiveActivityId,
  LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION,
  isFreshLodyPresenceState,
  isSessionActiveWithHeartbeat,
  type LiveActivityConversationItem,
  type LiveActivityStatusCounts,
  shouldBypassSessionQuota,
  normalizeSessionTurnInputConfig,
  hasAgentRunConfigSelection,
  buildMissingEmail,
  type AgentRunConfigSelection,
  type LodyOperationItemResult,
  type StoredLodyOperation,
  hasPendingUserTurnActivation,
  getDeviceTimeZone,
} from '@lody/shared';
import { getHostMachineProtocolCapabilities } from '../agent/managed-agent-runtime';
import { ISession, SessionManager } from '../session/session-manager';
import { getDefaultSessionWorkdir } from '../session/session';
import { LoroDocumentManager, SessionDocument, subscribeSessionChanges } from './loro/doc';
import {
  createSessionBackend,
  readHistoryEntry,
  type SessionBackend,
} from '@/session/session-backend';
import type {
  ContentBlock,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@/agent/drivers/protocol-driver';
import type { ModelInfo, SessionActiveInvocationContextResult } from '@lody/shared';
import type {
  CloudNotificationsPort,
  CloudPort,
  CloudUsagePort,
  LoroStreamsTokenProviderLegacy,
} from '@lody/platform';
import { Logger } from '@/utils/logger';
import { ProviderSetupManager } from './provider-setup-manager';
import { getBoundMachineAgentStore, getMachineAgentStore } from './machine-agent-rows';
import { mayRunShared, needsOwnerApproval, stdioApprovalItem } from './execution-approval';
import { isMachineOwnedSharedFamily } from './machine-agent-store';
import { MachineFlockCommandWatcher } from './loro/machine-flock-command-watcher';
import {
  EXIT_CODE_REMOTE_RESTART,
  EXIT_CODE_REMOTE_UPGRADE,
  type MachineProcessLifecycleAction,
  normalizeMachineUpgradeTargetVersion,
  verifyMachineLifecycleRequest,
  withMachineEncryption,
} from './machine-lifecycle';
import { formatErrorMessage } from '@/utils/format-error';
import { startTraceSpan, traceAsync } from '@/utils/trace-span';
import { getCliHttpFetch } from '@/utils/http-transport';
import { prepareCliStreamsGatewayBaseUrl } from './loro/streams-access';
import { readTimeoutEnv, withTimeout, SYNC_CONFIRMATION_TIMEOUT_MS } from './loro/timeout-utils';
import {
  copyIntoSessionFileBlobStore,
  getDraftSessionFileBlobMaxAgeMs,
  getSessionFileBlobAgeMs,
  getSessionFileBlobPath,
  listPendingLocalSessionFiles,
  markSessionFileBlobBackfilled,
  readSessionFileBlobBackfillReceipt,
  removeSessionFileBlob,
  sessionFileBlobExists,
  writeSessionFileBlobBackfillMarker,
} from '@/lib/session-file-blob-store';
import {
  SESSION_FILE_BACKFILL_MAX_ATTEMPTS,
  sessionFileBackfillDelayMs,
} from '@/lib/session-file-backfill';
import {
  ATTACHMENTS_DIR_RELATIVE,
  buildAttachmentFileName,
  buildAttachmentPromptText,
  buildUnavailableAttachmentPromptText,
  ensureAttachmentsGitExcluded,
  readForkedConversationPromptText,
} from '@/lib/session-file-attachments';
import { deriveRepoIdFromGitHubRepo } from '@/utils/github';
import { localProjectsLegacy } from '@lody/shared/node/local-project';
import {
  deriveRepoIdFromLocalProjectPath,
  deriveWorktreeRepoId,
  getWorktreeHostPathFromDotlodyPath,
} from '@lody/shared/node/worktree-paths';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  LiveActivitySyncCoordinator,
  type LiveActivitySyncRequestOptions,
  type LiveActivitySummarySyncResult,
  type PermissionRequestNotificationInput,
} from '@/lib/notifications';
import {
  appendACPNotificationsToAssistantEntry,
  ensurePermissionRequestOnToolCall,
  updatePermissionOutcomeInHistory,
  findPermissionOutcomeInHistory,
  upsertThreadGoalInHistory,
  clearThreadGoalFromHistory,
} from '@/lib/acp/history';
import type { AcpAgentEditEvidence, AcpStandardDiffBlockEvidence } from '@/lib/acp/history';
import { getAcpRuntimeConfigPatch, mergeAcpRuntimeConfigUpdates } from '@/lib/acp/runtime-config';
import {
  buildRecentTitleHistoryDigest,
  generateTitleFromHistoryIsolated,
  generateTitleIsolated,
  type IsolatedTitleLaunchOptions,
  sanitizeTitle,
  selectRecentTitleHistoryPositions,
} from '@/agent/title-generator';
import type { AgentSessionWarning, NativeAgentWork } from '@/agent/agent-client';
import { SessionActivePresenceControllerLegacy } from './loro/session-active-presence-legacy';
import {
  resolveImageGenerationPresencePhase,
  resolveStatusAfterPermission,
} from './session-activity-status';
import type { RepoWatchHandle } from 'loro-repo';
import {
  AgentClient,
  type AcpWriteTextFileEvidence,
  type ImageGenerationBeginEvent,
  type ImageGenerationEndEvent,
} from 'src/agent/agent-client';
import type { SessionUsageUpdate } from 'acp-extension-core';
import { getWorktreeManager, WorktreeManager } from '@/session/worktree/worktree-manager';
import { isWorktreeReclaimed } from '@/session/worktree/worktree-reclaim';
import { activeMachineTurnCount } from '@/session/machine-turn-admission';
import {
  resolveReclaimBusyReason,
  resolveSettledSinceMs,
  WorktreeGarbageCollector,
  type WorktreeOwnerState,
} from '@/session/worktree/worktree-gc';
import { createWorktreeScriptHistoryRecorder } from '@/session/worktree/worktree-script-history';
import { runWorktreeCleanup } from '@/session/worktree/worktree-setup-runner';
import {
  SessionTransientStore,
  sameACPUpdateTarget,
  type ACPUpdateTarget,
  type BufferedACPUpdate,
} from '@/lib/session-transient-store';
import {
  fetchAcpCapabilities,
  normalizeConfigOptions,
  type FetchAcpCapabilitiesOptions,
} from '@/agent/acp-capabilities';
import { resolveExpectedAcpCapabilitySourceVersion } from '@/agent/setting';
import type { WorkspaceWatchCoordinatorApi } from './code-collab/workspace-watch-coordinator';
import { appendIssuePrMentionsToPrompt } from '@/session/session-execution-helpers';
import {
  SessionExecutionService,
  type SessionDispatchSource,
} from '@/session/session-execution-service';
import { TurnHistoryGate } from '@/session/turn-history-gate';
import { SessionDispatchWatcher } from '@/session/session-dispatch-watcher';
import { SessionUserResolver } from '@/session/session-user-resolver';
import { SessionForkService } from '@/session/session-fork-service';
import { createFileSessionForkOperationStore } from '@/session/session-fork-operation-store';
import {
  SessionEditAndResendService,
  type SessionEditAndResendInput,
} from '@/session/session-edit-and-resend-service';
import { TARGET_CATCH_UP_TIMEOUT_MS } from '@/orchestration/coordinator-ports';
import { LodyOperationCoordinator } from '@/orchestration/operation-coordinator';
import {
  createBotCollabAttachmentPort,
  type BotCollabAttachmentPort,
} from '@/bot/bot-collab-attachments';
import { BotRuntimeService } from '@/bot/bot-runtime-service';
import { BotTurnController } from '@/bot/bot-turn-controller';
import { patchSessionBotMarkerFresh } from '@/bot/bot-catalog';
import { BotDomainCardService } from '@/bot/bot-domain-card-service';
import { MemoryRepoService } from '@/memory';
import { readBotWorkItemsForSession, readWorkspaceBotForSession } from '@/bot/bot-catalog';
import {
  createLocalSessionCommandEnvironment,
  getSessionCommandEnvironment,
  runWithDaemonWorkspace,
  runWithSessionCommandEnvironment,
  type DaemonWorkspaceAccess,
} from './session-command-environment';
import { getLodyOperationStorePath, LodyOperationStore } from '@/orchestration/operation-store';
import {
  createSessionResult,
  sendSessionChatResult,
  type CreateOptions,
  type ResolvedTurnDispatchConfig,
} from '@/commands/session';
import {
  listAliveSessionMetas,
  resolveWorkspaceOrThrow,
  type AuthContext,
} from '@/lib/command-runtime';
import { makeSessionAccessPolicy } from '@/session/session-access-policy';
import { WorkspaceGitService } from '@/session/workspace-git-service';
import { TurnPostProcessingService } from '@/session/turn-post-processing-service';
import {
  applyAcpSessionRunConfig,
  type AcpSessionRunConfig,
  type AcpSessionRunConfigApplyResult,
} from '@/session/acp-session-config-applier';
import type { MachineAccessVerification } from '@/session/session-access-retry';
import { CodeCollabV3Reader } from './code-collab/v3-reader';
import { createStreamsReadHost } from './code-collab/streams-v3-read';
import {
  CodeCollabV2Service,
  CodeCollabV2ServiceError,
  type CodeCollabV2WorkspaceResolveOptions,
  type CodeCollabV2WorkspaceResolver,
} from '@/lib/code-collab/code-collab-v2-service';
import {
  FilePreviewService,
  type FilePreviewLocalWorkspaceResolver,
  type FilePreviewWorkspaceResolver,
} from '@/lib/file-preview/file-preview-service';
import { listSessionDirectory } from '@/lib/file-preview/session-directory-listing';
import {
  CodeCollabV2DiffStore,
  type CodeCollabV2DiffStoreEvent,
} from '@/lib/code-collab/code-collab-v2-diff-store';
import {
  mergePendingDiffStoreEvents,
  pendingEventsFromAgentEditEvidenceBatch,
  pendingEventFromStandardDiffEvidence,
  pendingEventFromWriteTextFileEvidence,
  resolveCodeCollabV2EvidencePath,
  type CodeCollabV2PendingDiffStoreEvent,
  type CodeCollabV2WriteTextFileEvidence,
} from '@/lib/code-collab/code-collab-v2-diff-evidence';
import {
  readMachineLocalProjects,
  reconcileMissingLocalProjectGitSummaries,
  removeMachineLocalProject,
  isLocalProjectReferenced,
  resolveWorkspaceLocalProject,
  resolveWorkspaceLocalProjectRootPath,
  resolveWorkspaceLocalProjectRootPathWithRetry,
  resolveWorkspaceLocalProjectWithSyncOnMiss,
  isSessionInLocalProjectRemovalScope,
  shouldApplyMachineDeleteLocalProjectCommand,
  updateMachineLocalProjectGitSummaryFields,
  upsertMachineLocalProject,
  readLocalProjectRootResolveSyncTimeoutMs,
} from '@/lib/local-project-meta';
import {
  isACPAgentRichContentNotification,
  materializeACPAgentRichContent,
} from '@/lib/acp-agent-attachments';
import {
  LocalProjectControlService,
  LocalProjectCreateDirectoryError,
  skillGroupForClient,
} from '@/lib/local-project-control-service';
import {
  makeLocalWorkspaceCatalog,
  type LocalCatalogAccessSnapshot,
  type LocalWorkspaceCatalogService,
} from '@/lib/local-workspace-catalog';
import { resolveSessionLiveStatus } from './session-live-status';
import type { SessionLiveActivity } from '@lody/shared/local-machine-rpc';
import {
  parseInlineAttachmentSpanIndex,
  sanitizeMessageTextSpans,
  truncateToolTitleForHistory,
} from '@lody/shared';
import type { SessionWithdrawInputResponse } from '@lody/shared/local-machine-rpc';
import {
  combineGCSessionSources,
  type MemoryPressureEvictionResult,
  type SessionGCDeps,
} from './session-gc-manager';
import { PreviewService } from '@/preview/preview-service';
import { LocalProjectHistorySyncService } from '@/lib/local-project-history-sync-service';
import { precheckLocalProjectHistoryRequest } from '@/lib/local-project-history-precheck';
import {
  cleanupLocalProjectWorktrees,
  preflightLocalProjectWorktreeRemoval,
} from '@/lib/local-project-removal';
import {
  downloadSessionImageForPrompt,
  type DownloadedSessionImagePromptBlock,
} from '@/lib/session-image-download';
import {
  handleLocalProjectWorktreeConfigRequest,
  isLocalProjectWorktreeConfigRequest,
} from '@/session/worktree/worktree-setup-config-store';
import { resolveSessionWorktreeCleanupConfig } from '@/session/worktree/worktree-config-resolver';

type BotOwnerProofRequestMeta = {
  readonly requestId: string;
  readonly runtimeNonce: string;
  readonly signal: AbortSignal;
};

type SessionHistoryReadRequest = Extract<
  LocalSessionControlRequestValidated,
  { type: 'session/history-read' }
>;
type SessionHistoryWriteRequest = Extract<
  LocalSessionControlRequestValidated,
  { type: 'session/history-write' }
>;

type RepoDocMetaPatch = Parameters<LoroDocumentManager['repo']['upsertDocMeta']>[1];
type LocalProjectFileRpcRequest = Extract<
  LocalProjectControlRequest,
  {
    type:
      | 'local-project/list-files'
      | 'local-project/search-files'
      | 'local-project/list-dir'
      | 'local-project/list-skills'
      | 'local-project/read-file';
  }
>;
type LocalProjectGlobalSkillsRpcRequest = Extract<
  LocalProjectControlRequest,
  { type: 'local-project/list-global-skills' }
>;
type LocalProjectOwnerOnlyRpcRequest = Extract<
  LocalProjectControlRequest,
  {
    type:
      | 'local-project/add'
      | 'local-project/prepare-add'
      | 'local-project/list-roots'
      | 'local-project/create-directory'
      | 'local-project/browse-dir';
  }
>;

function isCodeCollabV2ServiceErrorForLocalRpc(error: unknown): error is CodeCollabV2ServiceError {
  return error instanceof CodeCollabV2ServiceError;
}

function isLocalProjectFileRpcRequest(
  request: LocalProjectControlRequest
): request is LocalProjectFileRpcRequest {
  return (
    request.type === 'local-project/list-files' ||
    request.type === 'local-project/search-files' ||
    request.type === 'local-project/list-dir' ||
    request.type === 'local-project/list-skills' ||
    request.type === 'local-project/read-file'
  );
}

function isLocalProjectGlobalSkillsRpcRequest(
  request: LocalProjectControlRequest
): request is LocalProjectGlobalSkillsRpcRequest {
  return request.type === 'local-project/list-global-skills';
}

function isLocalProjectOwnerOnlyRpcRequest(
  request: LocalProjectControlRequest
): request is LocalProjectOwnerOnlyRpcRequest {
  return (
    request.type === 'local-project/add' ||
    request.type === 'local-project/prepare-add' ||
    request.type === 'local-project/list-roots' ||
    request.type === 'local-project/create-directory' ||
    request.type === 'local-project/browse-dir'
  );
}

type CodeCollabWorkspaceRootResolution =
  | {
      readonly ok: true;
      readonly workspaceRoot: string;
      readonly source: string;
      /** Owner session when a child session shares the parent worktree. */
      readonly ownerSessionId?: SessionId;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly message: string;
    };

const CODE_COLLAB_WORKSPACE_WAIT_TIMEOUT_MS = 8_000;
/** The renderer recognises this wording (`session-file-error-state.tsx`); keep them in step. */
const WORKSPACE_RECLAIMED_RESOLUTION: CodeCollabWorkspaceRootResolution = {
  ok: false,
  error: 'workspace_reclaimed',
  message:
    'Session workspace was reclaimed to free disk space. Send a message to restore it from its branch.',
};
const CODE_COLLAB_WORKSPACE_WAIT_INTERVAL_MS = 100;

async function withTimeoutOrUndefined<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type MachineCommandSnapshot = {
  machineMeta: MachineLegacyMetaFields | undefined;
  machineFlockRows: MachineFlockRowMap;
  deleteLocalProjectEntries: [LocalProjectId, MachineDeleteLocalProjectCommand][];
};

function getMachineCommandEventImpact(events: readonly MachineFlockEvent[]): {
  deleteLocalProject: boolean;
  providerSetup: boolean;
  localProject: boolean;
  machineAgents: boolean;
} {
  let deleteLocalProject = false;
  let providerSetup = false;
  let localProject = false;
  let machineAgents = false;
  for (const event of events) {
    if (isMachineOwnedSharedFamily(event.key[0])) machineAgents = true;
    const parsed = parseMachineFlockKey(event.key);
    if (parsed?.kind === 'deleteLocalProjectCommand') {
      deleteLocalProject = true;
    }
    if (parsed?.kind === 'localProject') {
      localProject = true;
    }
    if (
      parsed?.kind === 'providerSetup' ||
      parsed?.kind === 'providerSetupCancellation' ||
      parsed?.kind === 'agentConfig'
    ) {
      providerSetup = true;
    }
  }
  return { deleteLocalProject, providerSetup, localProject, machineAgents };
}

function buildMachineCommandSnapshot(
  machineMeta: MachineLegacyMetaFields | undefined,
  machineFlockRows: MachineFlockRowMap
): MachineCommandSnapshot {
  return {
    machineMeta,
    machineFlockRows,
    deleteLocalProjectEntries: getMachineFlockDeleteLocalProjectEntries(machineFlockRows),
  };
}

/**
 * Session archive and delete requests are no longer commands. Older clients
 * still write them; a new daemon discards the rows so they stop accumulating.
 * The Sessions they name are covered by the archived or deleted state those
 * clients also wrote, which the worktree reconciler and lifecycle watcher use.
 */
const LEGACY_SESSION_COMMAND_FAMILIES = ['archiveSessionCommand', 'deleteSessionCommand'] as const;

const WORKTREE_GC_INTERVAL_MS = 10 * 60_000;

type LiveActivitySummary = {
  activityId: string;
  totalCount: number;
  statusCounts: LiveActivityStatusCounts;
  items: LiveActivityConversationItem[];
  updatedAt: number;
};

function formatLiveActivityUpdatedAt(value: number, nowMs: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  const elapsedMs = Math.max(0, nowMs - value);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (elapsedMs < minute) return 'now';
  if (elapsedMs < hour) return `${Math.max(1, Math.floor(elapsedMs / minute))}m`;
  if (elapsedMs < day) return `${Math.max(1, Math.floor(elapsedMs / hour))}h`;
  return `${Math.max(1, Math.floor(elapsedMs / day))}d`;
}

export interface MessageHandlerConfig {
  pluginRpc?: (
    request: PluginMachineRequest,
    actor: import('../plugins/workflow/plugin-registry').VerifiedPluginGrant,
    signal?: AbortSignal
  ) => Promise<PluginMachineResult>;

  sorbetCredentials?: {
    catalog: (signal?: AbortSignal) => Promise<{
      credentials: Array<{ providerId: string; type: string }>;
      authenticationMethods: import('@lody/shared/local-machine-rpc').SorbetAuthenticationMethod[];
    }>;
    listWithCatalog?: (
      configId: AgentConfigId,
      signal?: AbortSignal
    ) => Promise<{
      credentials: Array<{ providerId: string; type: string }>;
      authenticationMethods: import('@lody/shared/local-machine-rpc').SorbetAuthenticationMethod[];
    }>;
    list: (
      configId: AgentConfigId,
      signal?: AbortSignal
    ) => Promise<Array<{ providerId: string; type: string }>>;
    logout: (configId: AgentConfigId, providerId: string, signal?: AbortSignal) => Promise<void>;
    listProviders: (
      configId: AgentConfigId,
      signal?: AbortSignal
    ) => Promise<SorbetCustomProvider[]>;
    createProvider: (
      configId: AgentConfigId,
      provider: SorbetCustomProviderInput,
      signal?: AbortSignal
    ) => Promise<SorbetCustomProvider>;
    updateProvider: (
      configId: AgentConfigId,
      providerId: string,
      provider: SorbetCustomProviderEdit,
      signal?: AbortSignal
    ) => Promise<SorbetCustomProvider>;
    deleteProvider: (
      configId: AgentConfigId,
      providerId: string,
      signal?: AbortSignal
    ) => Promise<void>;
    refreshProviders: (
      configId: AgentConfigId,
      providerId?: string,
      signal?: AbortSignal
    ) => Promise<void>;
    listModels: (
      configId: AgentConfigId,
      providerId?: string,
      signal?: AbortSignal
    ) => Promise<
      Array<{ selector: string; providerId: string; modelId: string; displayName: string }>
    >;
    listProviderEndpoints?: (
      configId: AgentConfigId | undefined,
      signal?: AbortSignal
    ) => Promise<import('@lody/shared/local-machine-rpc').SorbetConfigurableProvider[]>;
    setProviderEndpoint?: (
      configId: AgentConfigId | undefined,
      providerId: string,
      apiType: string,
      baseUrl: string,
      signal?: AbortSignal
    ) => Promise<void>;
    resetProviderEndpoint?: (
      configId: AgentConfigId | undefined,
      providerId: string,
      signal?: AbortSignal
    ) => Promise<void>;
    probeLocalProviders?: (
      signal?: AbortSignal
    ) => Promise<import('@lody/shared/local-machine-rpc').SorbetLocalGatewayProbeResult[]>;
    /** Machine-wide Sorbet Host settings; not bound to a config. */
    getHostSettings: (
      options: boolean | { includeHarnessFeedback: boolean; includeLocale?: boolean },
      signal?: AbortSignal
    ) => Promise<SorbetHostSettings>;
    updateHostSettings: (
      patch: SorbetHostSettingsUpdate,
      signal?: AbortSignal,
      options?: { includeLocale?: boolean }
    ) => Promise<SorbetHostSettings>;
    /** Machine-wide Sorbet/Pi plugin scan and `plugins.json` configuration. */
    scanPlugins: (
      options?: SorbetPluginScanOptions,
      signal?: AbortSignal
    ) => Promise<SorbetPluginScanResult>;
    getPluginsConfig: (signal?: AbortSignal) => Promise<SorbetPluginsConfig>;
    updatePluginsConfig: (
      patch: SorbetPluginsConfig,
      signal?: AbortSignal
    ) => Promise<SorbetPluginsConfig>;
    configurePluginEntry: (
      input: SorbetConfigurePluginEntryInput,
      signal?: AbortSignal
    ) => Promise<SorbetPluginsConfig>;
  };
  /** Mirrors the machine's Sorbet store into its Flock; runs after every store write. */
  refreshSorbetStoreMirror?: () => Promise<unknown>;
  remoteAutomation?: {
    handshake: () => Promise<import('@lody/shared/automations').RemoteAutomationHandshake>;
    control: (input: {
      sessionId: string;
      requesterUserId: string;
      operation: import('@lody/shared/automations').RemoteAutomationOperation;
      proof: import('@lody/shared/automations').RemoteAutomationProof;
      responseKey: import('@lody/shared').RpcSecretPublicKeyV2;
    }) => Promise<import('@lody/shared/automations').RemoteAutomationRpcResult>;
  };
  encryptedWorkspace?: boolean;
  encryptedExecution?: EncryptedAgentExecution;
  token: string;
  workspaceId: WorkspaceId;
  workspaceSlug?: string;
  userId: string;
  machineId: string;
  machineName: string;
  cliVersion: string;
  machineLifecycleCapability?: MachineLifecycleCapability;
  /** Machine-wide: whether this daemon also hosts any encrypted workspace. */
  hostsEncryptedWorkspace?: () => boolean;
  prepareManagedUpgrade?: (
    requestId: string,
    target: string,
    upgrade?: ManagedDaemonUpgradeOptions
  ) => Promise<string>;
  supportRegistryAgentTypes?: string[];
  closeSessionTerminals?: (sessionId: SessionId) => void;
  hasSessionTerminals?: (sessionId: SessionId, workdir?: string) => boolean;
  /**
   * Presence snapshots of every workspace this daemon hosts, so a desktop focused
   * on another hosted workspace also suppresses this workspace's mobile push.
   * Absent: only this workspace's snapshot is read.
   */
  readHostedPresenceStates?: () => LodyPresenceStateMap[];
  localWorkspaceCatalog?: LocalWorkspaceCatalogService;
  cleanupLocalProjectWorktreeSetupIfUnreferenced?: (
    localProjectId: LocalProjectId
  ) => Promise<void>;
  /**
   * Invoked when a background worker discovers the CLI token has been
   * revoked (e.g. 401/403 from the Loro Streams token endpoint). The
   * process owner should use this to tear the CLI down instead of
   * retrying on a dead credential.
   */
  onFatalAuthFailure?: (error: Error) => void;
  onInboxAvailabilityChange?: (message: string | undefined) => void;
  /**
   * Invoked after a machine lifecycle RPC has been ACKed to the caller. The
   * process boundary owns the actual exit/restart behavior.
   */
  onProcessLifecycleAction?: (action: MachineProcessLifecycleAction) => void;
  isMachineIdentityRestoreIdle?: () => boolean;
  sealMachineIdentityRestore?: () => boolean;
  workspaceWatchCoordinator?: WorkspaceWatchCoordinatorApi;
  /** The fleet's access verdict for this workspace; cloud daemon commands resolve from it. */
  readWorkspaceAccess?: () => DaemonWorkspaceAccess;
  tonboHold?: TonboHoldHandle;
  cloudPort: CloudPort;
}

export type MessageDispatchSource = 'runtime' | 'local';

export type MessageDispatchContext = {
  source: MessageDispatchSource;
  send: (message: unknown) => void;
};

type ActiveInteraction = {
  interaction: PendingInteraction;
  readonly isAsyncElicitation: boolean;
  respond: (reply: InteractionReply) => Promise<boolean>;
  hold: () => boolean;
  cancel: () => Promise<void>;
};

type ACPUpdateGroup = {
  readonly target: ACPUpdateTarget;
  readonly updates: BufferedACPUpdate[];
  /** Only committed or explicitly rejected updates advance this group's ordered prefix. */
  consumed: number;
};

type ControlMessage = LocalSessionControlRequestValidated;
type ConversationTurnGateContext = {
  dispatchSource?: SessionDispatchSource;
  sessionDoc: SessionDocument;
  deferACPUpdateTarget?: boolean;
};

type SessionImageUploadAttachTarget =
  | { kind: 'active_turn'; turnId: string; turnEpoch?: number }
  | { kind: 'new_entry' }
  | { kind: 'unavailable'; statusType: string };
type SessionImageUploadOptions = {
  attachTarget?: SessionImageUploadAttachTarget;
};

/**
 * Persist workspace-relative attachment provenance with one cross-platform
 * separator convention so downstream canonical-path consumers can open it.
 */
export function normalizeSessionFileSourcePath(
  sourcePath: string,
  separator: string = path.sep
): string {
  return separator === '/' ? sourcePath : sourcePath.split(separator).join('/');
}

// ACP ToolCallStatus values that represent a finished image generation.
// `pending`/`in_progress` keep the captured turnId alive for retries; everything
// else is terminal and clears the per-call tracking state.
const IMAGE_GENERATION_TERMINAL_STATUSES = new Set(['completed', 'failed']);
/** Namespace for content-addressed local tool image ids. */
const TOOL_IMAGE_ID_NAMESPACE = '5d3c8f0e-7a41-4c62-9b1e-2f6a4d8c0b17';
const MAX_REMEMBERED_TOOL_IMAGE_UPLOADS = 256;

function isImageGenerationTerminalStatus(status: string): boolean {
  return IMAGE_GENERATION_TERMINAL_STATUSES.has(status.trim().toLowerCase());
}

/**
 * MessageHandler has two responsibilities:
 *
 * 1) Local control plane:
 *    Handles validated local control requests, such as:
 *    - session lifecycle: `session/create`, `session/cancel`,
 *    - chat (non-streaming): `session/chat`
 *    - local status / capability refresh requests
 *
 * 2) ACP notification plane (agent -> machine):
 *    Receives ACP SessionNotification streams emitted by the local agent process per session.
 *    Those updates are applied immediately onto the
 *    session doc history via `handleACPUpdateMessage`.
 *
 * Key invariants:
 * - ACP updates must be flushed before transitioning a session to terminal statuses
 *   (`completed` / `terminated` / `error`) so history is consistent.
 * - Permission requests are cross-plane: ACP tool calls may trigger a server permission UI.
 *   We persist permission metadata into history so the UI can render it deterministically.
 */

export function resolveMachineHostType(env: NodeJS.ProcessEnv = process.env): MachineHostType {
  return env.LODY_MACHINE_HOST_TYPE?.trim() === 'cloud' ? 'cloud' : 'user';
}

type MachineRpcServerConfig = ConstructorParameters<typeof LoroStreamsMachineRpcServer>[0];
type WrappedMachineRpcHandlers = Omit<
  MachineRpcServerConfig,
  | 'logger'
  | 'workspaceId'
  | 'machineId'
  | 'streamClient'
  | 'rpcVersion'
  | 'retentionSeconds'
  | 'now'
  | 'historyRequestRejections'
  | 'onMachineLifecycleResponseSettled'
  | 'onFatalAuthFailure'
  | 'subscribeSessionHistory'
>;

function dispatchReceipt(
  { sessionId, userTurnId }: Pick<SessionDispatchTurnResponse, 'sessionId' | 'userTurnId'>,
  disposition: SessionDispatchTurnResponse['disposition'],
  error?: string
): SessionDispatchTurnResponse {
  return {
    type: 'session/dispatch-turn_response',
    sessionId,
    userTurnId,
    disposition,
    accepted:
      disposition === 'accepted' ||
      disposition === 'duplicate' ||
      disposition === 'already-terminal',
    ...(error && { error }),
  };
}

function wrapMachineRpcHandlers(
  tonboHold: TonboHoldHandle,
  handlers: WrappedMachineRpcHandlers
): WrappedMachineRpcHandlers {
  if (!tonboHold.isEnabled) return handlers;
  let nextCallId = 0;
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(handlers)) {
    if (typeof value === 'function') {
      const fn = value as (...args: unknown[]) => Promise<unknown>;
      wrapped[key] = (...args: unknown[]) =>
        tonboHold.withWork(`rpc:${key}:${++nextCallId}`, () => fn(...args));
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped as WrappedMachineRpcHandlers;
}

export class MessageHandler {
  private sessionManager: SessionManager;
  private logger: Logger;
  private acpInteractionOwner?: Promise<
    ReturnType<typeof import('./e2ee/acp-interaction-owner').createAcpInteractionOwner>
  >;
  private acpInteractionStopping = false;
  private agentConfigExchanges?: import('@lody/loro-streams-rpc').AgentConfigExchanges;

  private readonly pluginTurnEvents: PluginTurnEvents;
  private machineId: MachineId;
  private token: string;
  private userId: string;
  private workspaceId: WorkspaceId;
  private workspaceSlug?: string;
  private machineName: string;
  private cliVersion: string;
  private supportRegistryAgentTypes: string[];
  private closeSessionTerminals?: (sessionId: SessionId) => void;
  private hasSessionTerminals?: (sessionId: SessionId, workdir?: string) => boolean;
  private readHostedPresenceStates?: () => LodyPresenceStateMap[];
  private cleanupLocalProjectWorktreeSetupIfUnreferenced?: (
    localProjectId: LocalProjectId
  ) => Promise<void>;
  private onFatalAuthFailure?: (error: Error) => void;
  private onProcessLifecycleAction?: (action: MachineProcessLifecycleAction) => void;
  private readonly readWorkspaceAccess?: () => DaemonWorkspaceAccess;
  private readonly baseMachineLifecycleCapability: MachineLifecycleCapability;
  private readonly hostsEncryptedWorkspace?: () => boolean;
  private get machineLifecycleCapability(): MachineLifecycleCapability {
    return withMachineEncryption(
      this.baseMachineLifecycleCapability,
      this.hostsEncryptedWorkspace?.() ?? false
    );
  }
  private readonly prepareManagedUpgrade?: (
    requestId: string,
    target: string,
    upgrade?: ManagedDaemonUpgradeOptions
  ) => Promise<string>;
  private pendingProcessLifecycleAction: MachineProcessLifecycleAction | null = null;
  private readonly isMachineIdentityRestoreIdle?: () => boolean;
  private readonly sealMachineIdentityRestore?: () => boolean;
  private readonly store = new SessionTransientStore();
  private readonly historyOwnerAbort = new AbortController();
  private readonly historySubscriptionAbort = new AbortController();
  private readonly historySubscriptionReads = new ConcurrentQueue<string>(8);
  private readonly historySubscriptions = new Map<string, AbortController>();
  private readonly cancelledHistorySubscriptions = new Map<string, number>();
  private sessionActivePresence!: SessionActivePresenceControllerLegacy;
  private readonly titleGenerationInFlight = new Map<SessionId, Promise<string | null>>();
  // Note: titleGenerationInFlight is self-cleaning
  // and stay as independent tracking. All other per-session state lives in this.store.
  private sessionLifecycleWatchHandles: RepoWatchHandle[] = [];
  private readonly deletedSessionIds = new Set<SessionId>();
  /** Machine conditions already written to a conversation since this daemon started. */
  private readonly toldMachineConditions = new Set<string>();
  /**
   * Latest output time and running tool title per Session, for on-demand live
   * activity reads. One small entry per Session; never published.
   */
  private readonly liveActivityBySession = new Map<
    SessionId,
    { lastOutputAt: number; actionToolCallId?: string; actionTitle?: string }
  >();
  private readonly liveActivitySyncCoordinator: LiveActivitySyncCoordinator;
  private readonly worktreeGc: WorktreeGarbageCollector;
  private worktreeGcTimer: NodeJS.Timeout | null = null;
  private detachWorktreeGcSyncListener: (() => void) | null = null;
  private detachUsageOnlineFlushListener: (() => void) | null = null;
  private localProjectWorktreeRemovalInFlight = 0;
  private readonly deleteLocalProjectInFlight = new Set<LocalProjectId>();
  private machineFlockCommandWatcher: MachineFlockCommandWatcher;
  // Desktop local-transport backfill: in-flight task keys (`${sessionId}:${fileId}`)
  // so a file is never backfilled by two concurrent workers (re-enqueue dedupe).
  private readonly sessionFileBackfillInFlight = new Set<string>();
  private sessionFileBackfillStopped = false;
  private readonly localImageBackfills = new Map<string, Promise<void>>();
  /** Tool images uploaded this run, by session and content hash; a re-sent image reuses its reference. */
  private readonly toolImageUploads = new Map<
    string,
    Promise<import('@lody/shared').SessionImagePayload>
  >();
  // Backfill authorization window (S5/D10 撤权不上传): every enable opens a new
  // generation with a fresh AbortController; disable (offline/revoke) aborts
  // in-flight uploads and bumps the generation. A backfill task may only COMMIT
  // (write the `.r2meta` marker / flip history local→r2) inside the exact
  // generation it started in — a revoke landing while an upload is in flight
  // must not let the resumed task adopt the uploaded bytes.
  private remoteBackfillGeneration = 0;
  private remoteBackfillAbort: AbortController | null = null;
  private get remoteBackfillEnabled(): boolean {
    return this.remoteBackfillAbort !== null;
  }
  private hasShownHappyCodingMessage = false;
  private readonly cloudPort: CloudPort;
  private readonly tonboHold?: TonboHoldHandle;
  private getTonboHold(): TonboHoldHandle {
    return this.tonboHold ?? noopTonboHoldHandle;
  }
  private readonly encryptedAttachments: boolean;
  private notificationService: CloudNotificationsPort | null;
  private usageTrackingService: CloudUsagePort | null;
  private readonly turnTokenUsage = new TurnTokenUsageLedger();
  // Backstop bound on how long turn finalization waits for a cloud side
  // effect once it has been allowed to run (see runTurnCloudSideEffect —
  // known-offline skips entirely; this bound covers half-open networks the
  // transport status has not noticed yet). These run inside the session
  // presence scope, so an unbounded Convex call keeps the UI "thinking" after
  // the agent finished (specs/local-first-two-plane.md).
  private static readonly TURN_CLOUD_SIDE_EFFECT_WAIT_MS = 10_000;
  private static readonly CLEANUP_USAGE_FLUSH_WAIT_MS = 2_000;

  private static readonly ACP_INITIAL_UPDATE_BATCH_WINDOW_MS = 10;
  private static readonly ACP_SUBSEQUENT_UPDATE_BATCH_WINDOW_MS = 100;
  private static readonly ACP_MAX_AUTOMATIC_FLUSH_FAILURES = 5;
  private static readonly ACP_FLUSH_RETRY_BASE_DELAY_MS = 100;
  private static readonly ACP_FLUSH_RETRY_MAX_DELAY_MS = 1_600;
  private static readonly CODE_COLLAB_EVIDENCE_MAX_AUTOMATIC_RETRIES = 5;
  private static readonly CODE_COLLAB_EVIDENCE_RETRY_BASE_DELAY_MS = 100;
  private static readonly CODE_COLLAB_EVIDENCE_RETRY_MAX_DELAY_MS = 1_600;
  private static readonly CONTEXT_WINDOW_USAGE_THROTTLE_MS = 10_000;
  private readonly permissionRequestStartTimes = new Map<string, number>();
  private readonly pendingPermissionRequests = new Map<SessionId, Map<string, ActiveInteraction>>();
  private readonly interactionReceipts = new Map<string, string>();
  private readonly interactionResponses = new Map<string, Promise<boolean>>();

  private hasBlockingPermissionRequest(sessionId: SessionId): boolean {
    const pending = this.pendingPermissionRequests.get(sessionId);
    if (!pending) return false;
    for (const wait of pending.values()) {
      if (!wait.isAsyncElicitation) return true;
    }
    return false;
  }

  private async cancelPendingInteractions(sessionId: SessionId): Promise<void> {
    const waits = [...(this.pendingPermissionRequests.get(sessionId)?.values() ?? [])];
    if (waits.length === 0) return;
    await Promise.allSettled(waits.map((wait) => wait.cancel()));
  }

  /** Same registry for RPC, history responses, provider deadlines and Stop. */
  async sessionInteractions(
    sessionId: SessionId,
    command: InteractionCommand
  ): Promise<InteractionResult> {
    const pending = this.pendingPermissionRequests.get(sessionId);
    if (command.action === 'list') {
      return {
        type: 'session/list-interactions_response',
        sessionId,
        pending: Array.from(pending?.values() ?? [], (wait) => wait.interaction),
      };
    }
    if (command.action === 'hold') {
      const { hold } = command;
      const wait = pending?.get(hold.requestId);
      const held = Boolean(
        wait &&
        wait.interaction.interactionId === hold.interactionId &&
        wait.interaction.turnId === hold.turnId &&
        wait.hold()
      );
      return {
        type: 'session/hold-interaction_response',
        sessionId,
        interactionId: hold.interactionId,
        disposition: held ? 'held' : 'stale',
      };
    }
    const { reply } = command;
    const result = {
      type: 'session/respond-interaction_response' as const,
      sessionId,
      responseId: reply.responseId,
    };
    const receipt = crypto
      .createHash('sha256')
      .update(JSON.stringify([sessionId, reply]))
      .digest('hex');
    const prior = this.interactionReceipts.get(reply.interactionId);
    if (prior) return { ...result, disposition: prior === receipt ? 'accepted' : 'stale' };
    const inFlight = this.interactionResponses.get(receipt);
    if (inFlight) return { ...result, disposition: (await inFlight) ? 'accepted' : 'rejected' };
    const wait = pending?.get(reply.requestId);
    if (
      !wait ||
      wait.interaction.interactionId !== reply.interactionId ||
      wait.interaction.turnId !== reply.turnId
    )
      return { ...result, disposition: 'stale' };
    const delivery = wait.respond(reply);
    this.interactionResponses.set(receipt, delivery);
    try {
      if (!(await delivery)) return { ...result, disposition: 'rejected' };
    } finally {
      this.interactionResponses.delete(receipt);
    }
    this.interactionReceipts.set(reply.interactionId, receipt);
    if (this.interactionReceipts.size > 256) {
      const oldest = this.interactionReceipts.keys().next().value;
      if (oldest) this.interactionReceipts.delete(oldest);
    }
    return { ...result, disposition: 'accepted' };
  }
  private readonly authenticToolCallsBySession = new Map<
    SessionId,
    Map<string, SessionHistoryInput>
  >();
  private authenticToolCallListenersBySession?: Map<
    SessionId,
    Map<string, Set<(toolCall: Extract<MessageContent, { type: 'tool_call' }>) => void>>
  >;
  private static readonly MACHINE_ACCESS_REGISTRATION_CACHE_TTL_MS = 20 * 60_000;
  private static readonly MACHINE_ACCESS_REGISTRATION_RETRY_INITIAL_DELAY_MS = 2_000;
  private static readonly MACHINE_ACCESS_REGISTRATION_RETRY_MAX_DELAY_MS = 60_000;
  private machineAccessRegistrationInFlight: Promise<void> | null = null;
  private machineAccessRegistrationExpiresAtMs = 0;
  private machineAccessRegistrationRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private machineAccessRegistrationRetryAttempt = 0;
  private machineAccessRegistrationEnabled = false;
  /** Late-bound memory pressure eviction, set by MachineRuntime after GC init */
  private evictForMemoryPressureFn: (
    excludeSessionId?: SessionId
  ) => Promise<MemoryPressureEvictionResult> = async () => ({
    availableMemoryBytes: 0,
    thresholdBytes: 0,
    hadMemoryPressure: false,
    stillUnderPressure: false,
    evictedSessionIds: [],
    pressureReason: null,
  });
  /** Late-bound memory pressure probe, set by MachineRuntime after GC init */
  private readMemoryPressureReasonFn: () => Promise<string | null> = async () => null;
  private executionService: SessionExecutionService;
  /** Encrypted workspaces only: claims, derivation origins and agent-control grants. */
  private readonly encryptedExecution?: EncryptedAgentExecution;
  private readonly pluginRpc?: MessageHandlerConfig['pluginRpc'];
  private readonly sorbetCredentials?: MessageHandlerConfig['sorbetCredentials'];
  /**
   * Re-reads this machine's Sorbet store into its Machine Flock after a store
   * write, so a client that cannot ask the machine sees the result without
   * waiting for the periodic probe.
   */
  private readonly refreshSorbetStoreMirror?: () => Promise<unknown>;
  private providerSetupManager: ProviderSetupManager;
  private previewService: PreviewService;
  private iosSimulatorService: IosSimulatorService;
  private androidEmulatorService: AndroidEmulatorService;
  private sessionDispatchWatcher: SessionDispatchWatcher;
  private sessionUserResolver: SessionUserResolver;
  private readonly humanSpeakers = new HumanSpeakerTracker();
  private sessionForkService: SessionForkService;
  private sessionEditAndResendService: SessionEditAndResendService;
  private operationCoordinator: LodyOperationCoordinator;
  private botRuntime: BotRuntimeService;
  private readonly botTurnController = new BotTurnController();
  private botDomainCards: BotDomainCardService;
  private memoryRepos: MemoryRepoService;
  private turnPostProcessingService: TurnPostProcessingService;
  private localProjectControlService: LocalProjectControlService;
  /** The session's own workspace (its worktree), shared by `file/preview` and `file/list-dir`. */
  private readonly resolveFilePreviewWorkspace: FilePreviewWorkspaceResolver = async (
    sessionId,
    rootId
  ) => {
    const resolved = await this.resolveCodeCollabV2Workspace(sessionId, { rootId });
    return resolved.ok
      ? {
          ok: true,
          ownerSessionId: resolved.ownerSessionId,
          workspaceRoot: resolved.workspaceRoot,
          fileRoots: resolved.fileRoots,
        }
      : { ok: false, code: resolved.code, message: resolved.message };
  };
  private localWorkspaceCatalog: LocalWorkspaceCatalogService;
  private machineRpcServer: LoroStreamsMachineRpcServer | null = null;
  private machineRpcJsonStreamClient: LoroStreamsJsonStreamClient | null = null;
  private machineRpcResponseDispatcher: LoroStreamsRpcResponseDispatcher | null = null;
  private encryptedQueryServer: LoroStreamsMachineRpcServer | null = null;

  async readEncryptedMachineRequest(
    request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest,
    context: {
      requestId: string;
      expiresAt: number;
      signal: AbortSignal;
      authority?: { isCurrent: () => boolean; signal: AbortSignal };
    }
  ) {
    if (!this.encryptedQueryServer) throw new Error('e2ee_rpc_unavailable');
    const server = this.encryptedQueryServer;
    return await this.getTonboHold().withWork(
      `e2ee-rpc:${request.method}:${context.requestId}`,
      async () => await server.readFeatureQuery(request, context)
    );
  }
  private machineRpcTokenProvider: LoroStreamsTokenProviderLegacy | null = null;
  private machineRpcGatewayBaseUrl: string | null = null;
  private machineRpcServerStartPromise: Promise<void> | null = null;
  private machineRpcServerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private machineRpcServerStartAttempt = 0;
  private machineRpcServerStarted = false;
  private cleanedUp = false;
  private readonly codeCollabV2DiffStore: CodeCollabV2DiffStore;
  private readonly codeCollabV2TurnDiffs = new Map<string, CodeCollabV2PendingDiffStoreEvent[]>();
  // Edit-tool changes (Codex apply_patch et al) for the in-flight turn. These bypass
  // fs/write_text_file + standard ACP diff blocks, so they are gap-filled into the diff
  // store at turn end (old text chained from the prior recorded state). Keyed by turn.
  private readonly codeCollabV2TurnEdits = new Map<string, AcpAgentEditEvidence[]>();
  private readonly codeCollabV2PendingEvidenceWrites = new Map<SessionId, Set<Promise<void>>>();
  private readonly codeCollabV2TurnPersistChains = new Map<string, Promise<void>>();
  private readonly codeCollabV2TurnRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly codeCollabV2TurnRetryFailures = new Map<string, number>();
  private readonly collabReads?: CodeCollabV3Reader;
  private codeCollabV2Service: CodeCollabV2Service;
  // File Preview v3. Separate from Code Collab on purpose: previewing a file must
  // not start a workspace watcher or publish a file index.
  private readonly canDownloadLargeFiles = async () => {
    const entitlement = await this.cloudPort.billing?.getWorkspaceEntitlement(this.workspaceId);
    return Boolean(
      entitlement?.effectivePlanTier &&
      !entitlement.checkoutPending &&
      entitlement.effectivePlanTier !== 'free'
    );
  };
  private filePreviewService: FilePreviewService;
  private encryptedFileReader?: FilePreviewService;
  private encryptedCodeCollabReader?: CodeCollabV2Service;
  private diffBlobReader!: CodeCollabV2Service;
  private diffBlobStoreReader?: CodeCollabV2DiffStore;

  /**
   * Get a logger with session context. Caches loggers per session for efficiency.
   */
  private getSessionLogger(sessionId: SessionId): Logger {
    const state = this.store.get(sessionId);
    if (!state.logger) {
      state.logger = this.logger.child({ sessionId });
    }
    return state.logger;
  }

  /**
   * Update the last activity timestamp for a session.
   * Used by GC to determine which sessions are idle.
   */
  private touchSession(sessionId: SessionId): void {
    this.store.get(sessionId).lastActivityMs = Date.now();
  }

  /** Operator override only; Git diff bases otherwise use the repository default. */
  private readonly configuredBaseBranch = process.env.LODY_BASE_BRANCH?.trim() || undefined;

  private readonly preferredBaseBranch = this.configuredBaseBranch ?? 'main';

  /** Unlike `resolveGitHubProjectBranch`, never assumes `main` for a missing base. */
  private resolveDiffBaseBranch(
    meta: { readonly baseBranch?: string; readonly project?: unknown } | undefined
  ): string | undefined {
    return (
      meta?.baseBranch?.trim() || getProjectRefBranch(meta?.project) || this.configuredBaseBranch
    );
  }

  private resolveGitHubProjectBranch(
    meta: SessionMeta | undefined,
    preferredBranch?: string | null
  ): string {
    return resolveBaseBranchPreference({
      preferredBranch,
      baseBranch: meta?.baseBranch,
      project: meta?.project,
      fallbackBranch: this.preferredBaseBranch,
    });
  }

  private resolveProjectFromMeta(
    meta: SessionMeta | undefined,
    preferredBranch?: string | null
  ): ProjectRef | undefined {
    return resolveProjectFromSessionMeta(meta, preferredBranch, this.preferredBaseBranch);
  }

  /**
   * Create an assistant entry in history for a new conversation turn.
   *
   * Association with the turn is by deterministic entry id (`assistant:<userTurnId>`),
   * not by timing, so creation may be deferred: when the turn's history gate is
   * still pending (RPC fast-path turn whose user entry has not synced locally),
   * writing now would race the user entry's list position. Skip — the gate
   * creates this exact entry the moment it opens, and later calls (finalization
   * patch) find the gate open and take the idempotent update branch.
   */
  private async createAssistantEntryForTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    turnId: string,
    modelInfo: ModelInfo | undefined,
    userTurnId?: string
  ): Promise<void> {
    const gate = this.store.has(sessionId) ? this.store.get(sessionId).turnHistoryGate : null;
    if (gate && !gate.isOpen) {
      this.logger.debug(
        `[${sessionId}] Deferring assistant entry for turn ${turnId} until the user turn syncs`
      );
      return;
    }
    await this.writeAssistantEntryForTurn(sessionId, sessionDoc, turnId, modelInfo, userTurnId);
  }

  private async writeAssistantEntryForTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    turnId: string,
    modelInfo: ModelInfo | undefined,
    userTurnId?: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) return;
    const span = startTraceSpan(this.logger, 'history.write_assistant_entry', {
      sessionId,
      turnId,
      ...(userTurnId ? { userTurnId } : {}),
    });
    this.logger.debug(`[${sessionId}] Creating assistant entry for turn ${turnId}`);
    try {
      // Reopen a reused assistant entry for a live turn, or create it. Assistant
      // entry ids are deterministic (`assistant:<userTurnId>`), so when a turn is
      // re-dispatched after the machine died/restarted mid-turn (durable pointer
      // recovery), execution reuses THIS finalized entry and streams fresh output
      // into it. Without clearing `finished`/`endedAt`/`permissionWaitMs` they stay
      // true from the pre-death teardown finalize, and the web renderer folds the
      // still-streaming turn into a "Worked for …" summary (and shared "active
      // assistant entry" logic treats it as terminal). This only runs at genuine
      // turn (re)start via `openAssistantEntry`. See apps/cli/src/session/AGENTS.md
      // (assistant entry id reuse) and packages/components/src/components/ai-gui/AGENTS.md
      // ("Worked for …").
      const backend = await this.getSessionBackend(sessionDoc);
      const existing = await backend.history.readTurn(turnId);
      let author = existing.state === 'ready' ? readMessageAuthor(existing.turn.author) : undefined;
      if (!author && userTurnId) {
        const input = await backend.history.readTurn(userTurnId);
        if (signal?.aborted) {
          span.end();
          return;
        }
        if (input.state === 'ready' && input.turn.role === 'user') {
          this.executionService.setTurnNotificationAudience(
            sessionId,
            userTurnId,
            turnNotificationAudience(input.turn.author),
            isStandaloneCreateInputConfig(input.turn.inputConfig)
              ? { standaloneCreate: true }
              : undefined
          );
        }
        const meta = await sessionDoc.getMetaState();
        if (meta)
          author = await resolveSessionMessageAuthor(
            this.workspaceDocument,
            { ...meta, id: sessionId },
            userTurnId,
            input.state === 'ready'
              ? normalizeSessionTurnInputConfig(input.turn.inputConfig)
              : undefined,
            modelInfo,
            this.workspaceId
          );
      }
      if (signal?.aborted) {
        span.end();
        return;
      }
      await backend.openAssistantTurn({
        turnId,
        ...(author ? { author } : {}),
        ...(userTurnId !== undefined ? { userTurnId } : {}),
        ...(modelInfo !== undefined ? { modelInfo } : {}),
        timestamp: new Date(getServerNow()).toISOString(),
      });
      span.end();
      this.pluginTurnEvents.publish(
        sessionId,
        () => sessionDoc.getMetaState(),
        async () => {
          await backend.flushLocalWrites();
          return { type: 'session.turn.started', turnId, userTurnId };
        }
      );
      this.logger.debug(`[${sessionId}] Assistant entry created`);
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  /**
   * Run a Lody-cloud side effect attached to a visible turn (usage flush,
   * turn outcome notification, Live Activity sync). Two-layer discipline —
   * cloud work must never hold the turn's presence scope
   * (specs/local-first-two-plane.md):
   *
   * - Known-offline: skip immediately. The Loro Streams transport status is
   *   the CLI's cloud-plane reachability signal; when it is down these Convex
   *   calls cannot succeed and waiting on them only keeps the UI "thinking".
   *   Callers tolerate skipped delivery by contract (usage stays staged for
   *   the next flush; notifications are best-effort).
   * - Otherwise: run with a bounded wait as the backstop for half-open
   *   networks the transport status has not noticed yet. On timeout the call
   *   keeps running in the background with its own error logging.
   *
   * Scope note: this gates LODY-cloud effects only. Third-party reachability
   * (GitHub, model APIs) is a different domain and is bounded by its own
   * tooling, never by this signal.
   */
  private async runTurnCloudSideEffect(
    sessionId: SessionId,
    label: string,
    run: () => Promise<void>
  ): Promise<void> {
    if (!this.workspaceDocument.isTransportConnected()) {
      this.logger.debug(`[${sessionId}] Skipping ${label}: cloud plane is offline`);
      return;
    }
    try {
      await withTimeout(
        run(),
        MessageHandler.TURN_CLOUD_SIDE_EFFECT_WAIT_MS,
        `Timed out waiting for ${label} (session=${sessionId})`
      );
    } catch (error) {
      this.logger.debug(`[${sessionId}] ${label} did not complete: ${formatErrorMessage(error)}`);
    }
  }

  private async flushSessionUsage(sessionId: SessionId): Promise<void> {
    await this.flushSessionContextWindowUsage(sessionId);
    if (!this.usageTrackingService) return;
    const usageTrackingService = this.usageTrackingService;

    // Drain all in-flight onUsageUpdate handlers so that recordSessionUsageUpdate
    // has been called before we flush. Loop because new handlers may be added
    // while we await the current batch.
    for (;;) {
      const state = this.store.get(sessionId);
      if (state.pendingUsageHandlers.size === 0) break;
      await Promise.all([...state.pendingUsageHandlers]);
    }

    // Skipped/failed flushes keep the usage staged in the tracking service;
    // the next flush (later turn, Streams reconnect, or shutdown) sends the
    // merged totals.
    await this.runTurnCloudSideEffect(sessionId, 'session usage flush', async () => {
      await usageTrackingService.flushSessionUsage(sessionId);
    });
  }

  private startUsageOnlineFlush(): void {
    if (!this.usageTrackingService) return;
    this.detachUsageOnlineFlushListener = this.workspaceDocument.onStreamsOnline(() => {
      void this.flushWorkspaceUsageOnOnline();
    });
  }

  private async flushWorkspaceUsageOnOnline(): Promise<void> {
    if (this.cleanedUp || !this.usageTrackingService) return;
    if (!this.workspaceDocument.isTransportConnected()) return;
    try {
      await this.usageTrackingService.flushWorkspaceUsage(this.workspaceId);
    } catch (error) {
      this.logger.debug(
        `[${this.workspaceId}] Workspace usage flush on online did not complete: ${formatErrorMessage(error)}`
      );
    }
  }

  private async drainPendingUsageHandlers(): Promise<void> {
    for (;;) {
      const pending = this.store
        .sessionIds()
        .flatMap((sessionId) => [...this.store.get(sessionId).pendingUsageHandlers]);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  private async flushWorkspaceUsageForCleanup(): Promise<void> {
    if (!this.usageTrackingService) return;
    if (!this.workspaceDocument.isTransportConnected()) return;
    const usageTrackingService = this.usageTrackingService;
    const flushPromise = (async () => {
      await this.drainPendingUsageHandlers();
      await usageTrackingService.flushWorkspaceUsage(this.workspaceId);
    })();
    void flushPromise.catch(() => {});
    try {
      await withTimeout(
        flushPromise,
        MessageHandler.CLEANUP_USAGE_FLUSH_WAIT_MS,
        `Timed out waiting for workspace usage flush during cleanup (workspace=${this.workspaceId})`
      );
    } catch (error) {
      this.logger.debug(
        `[${this.workspaceId}] Workspace usage flush during cleanup did not complete: ${formatErrorMessage(error)}`
      );
    }
  }

  /**
   * Attribute a usage delta to the assistant entry that owns ACP output now. A
   * live turn's usage is written once at finalization; a late report (background
   * work after the turn ended) is added to the finished entry immediately.
   */
  private recordTurnTokenUsage(
    sessionId: SessionId,
    update: SessionUsageUpdate
  ): Promise<void> | undefined {
    const usage = turnTokenUsageFromUpdate(update);
    const target = usage && this.store.getCurrentACPUpdateTarget(sessionId);
    if (!usage || !target) return undefined;
    this.turnTokenUsage.add(sessionId, target.assistantEntryId, usage);
    return target.source === 'finalized_turn'
      ? this.flushTurnTokenUsage(sessionId, target.assistantEntryId)
      : undefined;
  }

  private async getSessionBackend(sessionDoc: SessionDocument): Promise<SessionBackend> {
    return createSessionBackend(sessionDoc);
  }

  private async flushTurnTokenUsage(sessionId: SessionId, assistantEntryId: string) {
    const usage = this.turnTokenUsage.take(sessionId, assistantEntryId);
    if (!usage) return;
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      await backend.applyHistoryAction({
        kind: 'assistant-token-usage',
        turnId: assistantEntryId,
        add: usage,
      });
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to record turn token usage: ${formatErrorMessage(error)}`
      );
    }
  }

  private async handleUsageUpdate(
    sessionId: SessionId,
    acpSessionId: string,
    update: SessionUsageUpdate
  ): Promise<void> {
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      const meta = await backend.getMetaState();
      if (!meta) return;
      const cliType =
        meta.cliType === 'custom'
          ? 'custom'
          : meta.cliType === 'builtin' && isBuiltinAgentType(meta.agentType)
            ? meta.agentType
            : null;
      if (!cliType) return;
      const latestAssistant = await backend.readLatestTurn('assistant');

      let userId = latestAssistant?.userId;
      if (!userId) {
        const history = await backend.readHistoryQuery();
        for (let i = history.length - 1; i >= 0; i--) {
          const entry = history[i];
          if (entry?.userId) {
            userId = entry.userId as string;
            break;
          }
        }
      }

      if (!userId) {
        this.logger.debug(`[${sessionId}] Skipping usage update: missing userId`);
        return;
      }

      if (this.encryptedAttachments && userId !== this.cloudPort.identity.userId) return;

      this.usageTrackingService?.recordSessionUsageUpdate({
        workspaceId: this.workspaceId,
        sessionId,
        acpSessionId,
        userId,
        machineId: this.machineId,
        cliType,
        update,
      });

      const budgetBotId = (readSessionBotId(meta) ?? meta.openedByBotId?.trim()) as
        | BotId
        | undefined;
      if (budgetBotId) {
        const deltaUsage = turnTokenUsageFromUpdate(update);
        if (deltaUsage) {
          const totalTokens =
            deltaUsage.inputTokens +
            deltaUsage.outputTokens +
            deltaUsage.cacheReadInputTokens +
            deltaUsage.cacheCreationInputTokens +
            deltaUsage.reasoningOutputTokens;
          const deltaUsd = deltaUsage.costUSD ?? 0;
          void recordBotBudgetUsageInRepo({
            manager: this.workspaceDocument,
            workspaceId: this.workspaceId,
            botId: budgetBotId,
            deltaUsd,
            deltaTokens: totalTokens,
          }).catch((error) => {
            this.logger.debug(
              `[${sessionId}] Failed to record Bot budget usage: ${formatErrorMessage(error)}`
            );
          });
        }
      }
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to resolve usage update context: ${formatErrorMessage(error)}`
      );
    }
  }

  private trackPendingContextWindowPersist(sessionId: SessionId, promise: Promise<void>): void {
    const state = this.store.get(sessionId);
    state.pendingContextWindowHandlers.add(promise);
    void promise.finally(() => {
      state.pendingContextWindowHandlers.delete(promise);
    });
  }

  private enqueueSessionNoticeHistoryPersist(
    sessionId: SessionId,
    task: () => Promise<void>
  ): void {
    const state = this.store.get(sessionId);
    const promise = state.historyNoticePersistChain.catch(() => undefined).then(task);
    state.historyNoticePersistChain = promise;
    state.pendingHistoryNoticeHandlers.add(promise);
    void promise.finally(() => {
      state.pendingHistoryNoticeHandlers.delete(promise);
      if (state.historyNoticePersistChain === promise) {
        state.historyNoticePersistChain = Promise.resolve();
      }
    });
  }

  private async flushThreadGoalHistoryPersists(sessionId: SessionId): Promise<void> {
    for (;;) {
      const state = this.store.get(sessionId);
      if (state.pendingHistoryNoticeHandlers.size === 0) break;
      await Promise.all([...state.pendingHistoryNoticeHandlers]);
    }
  }

  private async flushCodexGeneratedImageUploads(
    sessionId: SessionId,
    turnId?: string
  ): Promise<void> {
    const uploads = [...this.store.get(sessionId).imageGenerationUploads.values()];
    if (uploads.length === 0) return;
    await this.executionService.waitForImageUploads(sessionId, turnId, Promise.all(uploads));
  }

  private handleImageGenerationBegin(sessionId: SessionId, event: ImageGenerationBeginEvent): void {
    const currentTarget = this.store.getCurrentACPUpdateTarget(sessionId);
    const target = currentTarget?.source === 'active_turn' ? currentTarget : null;
    const turnId = target?.turnId;
    const state = this.store.get(sessionId);
    state.imageGenerationTurnTargets.set(event.callId, target);
    this.recordTurnEvent(sessionId, target?.turnEpoch);
    state.imageGenerationActiveCallIds.add(event.callId);
    this.syncImageGenerationActivityPresence(sessionId);
    this.logger.debug(
      `[${sessionId}] Codex image generation started (callId=${event.callId} turnId=${turnId ?? 'none'})`
    );
  }

  private syncImageGenerationActivityPresence(sessionId: SessionId): void {
    try {
      const state = this.store.get(sessionId);
      // Presence-only and synchronous: image lifecycle events cannot leave a
      // deferred status write that outlives the prompt. The phase owner dedupes
      // unchanged activity and the resolver preserves finalizing/permission.
      const nextPhase = resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: state.imageGenerationActiveCallIds.size > 0,
        current: this.sessionActivePresence.getStatus(sessionId),
      });
      if (nextPhase) {
        this.setSessionActivePresencePhase(sessionId, nextPhase);
      }
    } catch (error) {
      try {
        this.logger.debug(
          `[${sessionId}] Failed to sync Codex image generation activity: ${formatErrorMessage(
            error
          )}`
        );
      } catch {
        // Best-effort activity reporting must not interrupt image handling.
      }
    }
  }

  private handleImageGenerationEnd(sessionId: SessionId, event: ImageGenerationEndEvent): void {
    const state = this.store.get(sessionId);
    const isTerminal = isImageGenerationTerminalStatus(event.status);
    if (isTerminal) {
      state.imageGenerationActiveCallIds.delete(event.callId);
      this.syncImageGenerationActivityPresence(sessionId);
    }

    if (state.imageGenerationUploadedCallIds.has(event.callId)) {
      this.logger.debug(
        `[${sessionId}] Ignoring duplicate Codex image generation upload (callId=${event.callId} status=${event.status})`
      );
      return;
    }
    if (state.imageGenerationUploads.has(event.callId)) {
      this.logger.debug(
        `[${sessionId}] Codex image generation upload already in flight (callId=${event.callId} status=${event.status})`
      );
      return;
    }

    const cachedTarget = state.imageGenerationTurnTargets.get(event.callId);
    const currentTarget = this.store.getCurrentACPUpdateTarget(sessionId);
    const target =
      cachedTarget !== undefined
        ? cachedTarget
        : currentTarget?.source === 'active_turn'
          ? currentTarget
          : null;
    this.recordTurnEvent(sessionId, target?.turnEpoch);

    const savedPath = this.resolveCodexGeneratedImagePath(sessionId, event.savedPath);
    if (!savedPath && !event.image) {
      if (isTerminal) {
        state.imageGenerationTurnTargets.delete(event.callId);
      }
      this.logger.debug(
        `[${sessionId}] Codex image generation has neither a usable savedPath nor inline image data (callId=${event.callId} status=${event.status} terminal=${isTerminal})`
      );
      return;
    }

    const attachTarget: SessionImageUploadAttachTarget = target
      ? { kind: 'active_turn', turnId: target.turnId, turnEpoch: target.turnEpoch }
      : { kind: 'new_entry' };

    const callId = event.callId;
    const uploadPromise = (async () => {
      let pathError: unknown;
      if (savedPath) {
        try {
          await this.uploadCodexGeneratedImage({
            sessionId,
            callId,
            savedPath,
            attachTarget,
          });
          return;
        } catch (error) {
          pathError = error;
          if (!event.image) throw error;
          this.logger.debug(
            `[${sessionId}] Codex generated image path upload failed; falling back to inline ACP image (callId=${callId} path=${savedPath}): ${formatErrorMessage(error)}`
          );
        }
      }

      if (event.image) {
        await this.uploadCodexGeneratedInlineImage({
          sessionId,
          callId,
          image: event.image,
          attachTarget,
        });
        return;
      }
      throw pathError ?? new Error('Codex generated image has no uploadable payload');
    })()
      .then(() => {
        state.imageGenerationUploadedCallIds.add(callId);
        state.imageGenerationTurnTargets.delete(callId);
      })
      .catch((error) => {
        this.logger.debug(
          `[${sessionId}] Failed to upload Codex generated image (callId=${callId} path=${savedPath ?? 'none'}): ${formatErrorMessage(error)}`
        );
        if (isTerminal) {
          state.imageGenerationTurnTargets.delete(callId);
        }
      })
      .finally(() => {
        state.imageGenerationUploads.delete(callId);
      });

    state.imageGenerationUploads.set(callId, uploadPromise);
  }

  private async uploadCodexGeneratedInlineImage(args: {
    sessionId: SessionId;
    callId: string;
    image: NonNullable<ImageGenerationEndEvent['image']>;
    attachTarget?: SessionImageUploadAttachTarget;
  }): Promise<void> {
    const notification: AcpSessionNotification = {
      sessionId: args.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'image',
          data: args.image.data,
          mimeType: args.image.mimeType,
          ...(args.image.uri ? { uri: args.image.uri } : {}),
        },
      },
    };
    const contents = await materializeACPAgentRichContent({
      workspaceId: this.workspaceId,
      sessionId: args.sessionId,
      notification,
      logger: this.logger,
      resolveSessionWorkspaceRoot: (sessionId) => this.resolveSessionWorkspaceRoot(sessionId),
      resolveSessionFileRoots: async (sessionId) => {
        const resolved = await this.resolveCodeCollabV2Workspace(sessionId);
        if (!resolved.ok) throw new Error('Session file roots are unavailable');
        return resolved.fileRoots ?? [{ id: 'main', absolutePath: resolved.workspaceRoot }];
      },
      validateSessionImageUploadPath: async (filePath) =>
        await this.validateSessionImageUploadPath(filePath),
      uploadSessionImageFile: async (uploadArgs) => await this.uploadSessionImageFile(uploadArgs),
      validateSessionFileUploadPath: async (filePath, options) =>
        await this.validateSessionFileUploadPath(filePath, options),
      uploadValidatedSessionFile: async (uploadArgs) =>
        await this.uploadValidatedSessionFile(uploadArgs),
    });
    const content = contents.find(
      (item): item is SessionImageGroupContent => item.type === 'image_group'
    );
    if (!content) {
      throw new Error('Codex inline image could not be materialized as an image');
    }

    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(args.sessionId);
    const initialTarget =
      args.attachTarget ??
      (await this.resolveSessionImageUploadAttachTarget(args.sessionId, sessionDoc));
    let historyEntryId: string;

    if (initialTarget.kind === 'active_turn') {
      const appended = await this.appendAssistantImageGroupToActiveTurn({
        sessionDoc,
        turnId: initialTarget.turnId,
        turnEpoch: initialTarget.turnEpoch,
        content,
      });
      if (appended) {
        historyEntryId = initialTarget.turnId;
      } else {
        if (args.attachTarget)
          throw new Error('Generated image owning turn is unavailable; dropping history write');
        const latestTarget = await this.resolveSessionImageUploadAttachTarget(
          args.sessionId,
          sessionDoc
        );
        if (latestTarget.kind !== 'new_entry') {
          throw new Error('The original assistant turn is no longer available for image upload');
        }
        historyEntryId = await this.createAssistantImageGroupEntry({
          sessionId: args.sessionId,
          sessionDoc,
          content,
        });
      }
    } else if (initialTarget.kind === 'new_entry') {
      historyEntryId = await this.createAssistantImageGroupEntry({
        sessionId: args.sessionId,
        sessionDoc,
        content,
      });
    } else {
      throw new Error(`Session is ${initialTarget.statusType}; image upload is unavailable`);
    }

    await sessionDoc.setLastMessageAt(Date.now(), {
      alertUser: this.executionService.shouldAlertUserForActiveTurn(args.sessionId),
    });
    this.logger.debug(
      `[${args.sessionId}] Codex inline image uploaded (callId=${args.callId} historyEntryId=${historyEntryId})`
    );
  }

  private resolveCodexGeneratedImagePath(
    sessionId: SessionId,
    savedPath: string | undefined
  ): string | null {
    const trimmed = savedPath?.trim();
    if (!trimmed) {
      return null;
    }
    if (path.isAbsolute(trimmed)) {
      return trimmed;
    }

    try {
      const hostWorkdir = this.sessionManager.getSession(sessionId)?.getHostWorkdir();
      if (!hostWorkdir) {
        return null;
      }
      return path.resolve(hostWorkdir, trimmed);
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to resolve Codex generated image path ${trimmed}: ${formatErrorMessage(error)}`
      );
      return null;
    }
  }

  private async uploadCodexGeneratedImage(args: {
    sessionId: SessionId;
    callId: string;
    savedPath: string;
    attachTarget?: SessionImageUploadAttachTarget;
  }): Promise<void> {
    const responses: SessionImageUploadResponse[] = [];
    await this.handleSessionImageUpload(
      {
        type: 'session/image-upload',
        machineId: this.machineId,
        sessionId: args.sessionId,
        workspaceId: this.workspaceId,
        paths: [args.savedPath],
      },
      {
        source: 'runtime',
        send: (message) => {
          if (
            message &&
            typeof message === 'object' &&
            (message as { type?: unknown }).type === 'session/image-upload_response'
          ) {
            responses.push(message as SessionImageUploadResponse);
          }
        },
      },
      { attachTarget: args.attachTarget }
    );

    const response = responses.find((item) => item.sessionId === args.sessionId);
    if (!response?.success) {
      throw new Error(
        response?.message ?? response?.error ?? 'Codex generated image upload failed'
      );
    }

    this.logger.debug(
      `[${args.sessionId}] Codex generated image uploaded (callId=${args.callId} attachedTo=${response.attachedTo ?? 'unknown'} historyEntryId=${response.historyEntryId ?? 'unknown'})`
    );
  }

  private async persistThreadGoalUpdate(
    sessionId: SessionId,
    goal: Extract<MessageContent, { type: 'goal' }>
  ): Promise<void> {
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      await upsertThreadGoalInHistory(sessionDoc, goal, {
        targetEntryId: this.store.getTurnId(sessionId),
        backend,
      });
      await this.workspaceDocument.repo.upsertDocMeta(sessionDoc.roomId, {
        latestGoal: undefined,
      } satisfies Partial<SessionLegacyMetaFields>);
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to persist thread goal update: ${formatErrorMessage(error)}`
      );
    }
  }

  private async persistThreadGoalClear(sessionId: SessionId, threadId: string): Promise<void> {
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      const meta = await backend.getMetaState();
      const legacyMeta = meta as SessionLegacyMetaFields | null | undefined;
      const current = (await backend.readLatestGoal()) ?? legacyMeta?.latestGoal ?? null;
      // Skip both the history sweep and the meta write when the snapshot is
      // already cleared — `clearThreadGoalFromHistory` would otherwise scan
      // every entry to find no work to do.
      if (current?.threadId === threadId && current.status === 'cleared') {
        return;
      }
      await clearThreadGoalFromHistory(sessionDoc, threadId, { backend });
      // Keep the cleared snapshot in history so the UI can render it without
      // carrying another copy in doc meta.
      if (current && current.threadId === threadId) {
        await upsertThreadGoalInHistory(
          sessionDoc,
          {
            ...current,
            status: 'cleared',
            updatedAt: getServerNow(),
          },
          { backend }
        );
      }
      await this.workspaceDocument.repo.upsertDocMeta(sessionDoc.roomId, {
        latestGoal: undefined,
      } satisfies Partial<SessionLegacyMetaFields>);
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to persist thread goal clear: ${formatErrorMessage(error)}`
      );
    }
  }

  private async persistContextWindowUsage(
    sessionId: SessionId,
    usage: SessionContextWindowUsage
  ): Promise<void> {
    try {
      // A final flush must land after an already-started intermediate write.
      await Promise.all([...this.store.get(sessionId).pendingContextWindowHandlers]);
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      await sessionDoc.setContextWindowUsage(usage);
    } catch (error) {
      const state = this.store.get(sessionId);
      if (state.contextWindowUsageLastQueued === usage) {
        state.contextWindowUsageLastQueued = null;
      }
      this.logger.debug(
        `[${sessionId}] Failed to persist context window usage: ${formatErrorMessage(error)}`
      );
    }
  }

  private enqueueContextWindowUsageUpdate(
    sessionId: SessionId,
    usage: SessionContextWindowUsage
  ): void {
    if (
      !Number.isFinite(usage.size) ||
      !Number.isFinite(usage.used) ||
      usage.size < 0 ||
      usage.used < 0
    ) {
      return;
    }
    const state = this.store.get(sessionId);
    state.contextWindowUsageBuffer = usage;
    if (state.contextWindowUsageTimer) {
      return;
    }
    const publish = () => {
      state.contextWindowUsageTimer = null;
      const latest = state.contextWindowUsageBuffer;
      if (!latest) {
        return;
      }
      const previous = state.contextWindowUsageLastQueued;
      // Compare with the last published snapshot, so small deltas accumulate.
      // Keep skipped values buffered for an exact boundary flush.
      if (
        previous &&
        latest.size === previous.size &&
        Math.abs(latest.used - previous.used) < Math.max(1024, latest.size * 0.01)
      ) {
        return;
      }
      this.queueContextWindowUsagePersist(sessionId, latest);
    };
    const delay = state.contextWindowUsageLastQueued
      ? Math.max(
          0,
          MessageHandler.CONTEXT_WINDOW_USAGE_THROTTLE_MS -
            (Date.now() - state.contextWindowUsageLastQueuedAt)
        )
      : 0;
    if (delay === 0) {
      publish();
    } else {
      state.contextWindowUsageTimer = setTimeout(publish, delay);
    }
  }

  private queueContextWindowUsagePersist(
    sessionId: SessionId,
    usage: SessionContextWindowUsage
  ): void {
    const state = this.store.get(sessionId);
    state.contextWindowUsageBuffer = null;
    state.contextWindowUsageLastQueued = usage;
    state.contextWindowUsageLastQueuedAt = Date.now();
    const promise = this.persistContextWindowUsage(sessionId, usage);
    this.trackPendingContextWindowPersist(sessionId, promise);
  }

  private async flushSessionContextWindowUsage(sessionId: SessionId): Promise<void> {
    const state = this.store.get(sessionId);
    if (state.contextWindowUsageTimer) {
      clearTimeout(state.contextWindowUsageTimer);
      state.contextWindowUsageTimer = null;
    }

    const latest = state.contextWindowUsageBuffer;
    if (latest) {
      this.queueContextWindowUsagePersist(sessionId, latest);
    }

    for (;;) {
      const cwState = this.store.get(sessionId);
      if (cwState.pendingContextWindowHandlers.size === 0) break;
      await Promise.all([...cwState.pendingContextWindowHandlers]);
    }
  }

  /**
   * Record a chat failure notice in session history so the user can see what went wrong.
   * This adds a system message with the failure reason instead of silently failing.
   */
  private async recordChatFailure(
    sessionDoc: SessionDocument,
    reason: ChatFailedReason,
    message?: string,
    code?: ChatFailedCode,
    meta?: { resetAt?: string; resetAtEpochSeconds?: number }
  ): Promise<void> {
    // Failure notices append to the history list; order them after the user
    // turn entry for RPC fast-path turns (no-op when no gate is pending).
    await this.awaitTurnHistoryGate(sessionDoc.sessionId);
    type SessionHistoryItemInput = NonNullable<SessionHistoryInput['items']>[number];
    const noticeItem: SessionHistoryItemInput = {
      type: 'system_notice',
      text: undefined,
      name: 'chat_failed',
      meta: {
        reason,
        ...(code ? { code } : {}),
        message,
        ...(meta?.resetAt ? { resetAt: meta.resetAt } : {}),
        ...(meta?.resetAtEpochSeconds !== undefined
          ? { resetAtEpochSeconds: meta.resetAtEpochSeconds }
          : {}),
      },
    };
    const systemNotice: SessionHistoryInput = {
      id: `system-notice-${uuidV4()}`,
      role: 'system',
      timestamp: new Date().toISOString(),
      read: undefined,
      userId: undefined,
      fileDiff: [],
      items: [noticeItem],
    };
    const backend = await this.getSessionBackend(sessionDoc);
    await backend.appendHistoryTurn(systemNotice);
  }

  /**
   * Provider `sessionDefaults` (and Bot-level `runConfig` for Bot sessions)
   * supply defaults for whatever a turn leaves unset — covering CLI, MCP, and
   * Agent Role turns without overriding any value the turn explicitly names.
   */
  private async withProviderSessionDefaults(
    config: AcpSessionRunConfig,
    sessionDoc: SessionDocument,
    agentConfigIdOverride?: AgentConfigId | null
  ): Promise<AcpSessionRunConfig> {
    let resolved = config;
    try {
      const sessionMeta = await sessionDoc.getMetaState();
      if (isBotSession(sessionMeta)) {
        const bot = await readWorkspaceBotForSession(
          this.workspaceDocument.repo,
          this.workspaceId,
          sessionMeta
        );
        const verifiedBot = verifyWorkspaceBot(bot, this.workspaceId);
        if (verifiedBot?.runConfig) {
          resolved = withAgentSessionDefaults(resolved, verifiedBot.runConfig);
        }
      }
      const agentConfigId = resolveEffectiveAcpAgentConfigId({
        override: agentConfigIdOverride,
        metaAgentConfigId:
          agentConfigIdOverride === undefined ? sessionMeta?.agentConfigId : undefined,
      });
      if (!agentConfigId) return resolved;
      const provider = await this.workspaceDocument.getAgentConfigById(
        agentConfigId,
        this.machineId
      );
      return withAgentSessionDefaults(resolved, provider?.sessionDefaults);
    } catch (error) {
      // Defaults are a convenience: an unreadable Provider row must not stop the turn.
      this.logger.debug(
        `[${sessionDoc.sessionId}] Session defaults unavailable: ${formatErrorMessage(error)}`
      );
      return resolved;
    }
  }

  private recordSessionObservedModelConfigOptions(
    sessionId: SessionId,
    configOptions: AcpConfigOptionSummary[] | undefined,
    sessionDocHint?: SessionDocument,
    agentConfigIdOverride?: AgentConfigId | null
  ): void {
    if (!configOptions || configOptions.length === 0) return;
    void (async () => {
      const sessionDoc =
        sessionDocHint ?? (await this.workspaceDocument.getOrCreateSessionDoc(sessionId));
      const liveSession = this.sessionManager.getSession(sessionId);
      const hasLiveIdentity = typeof liveSession?.getAgentIdentity === 'function';
      const agentConfigId = resolveEffectiveAcpAgentConfigId({
        override: agentConfigIdOverride,
        hasLiveIdentity,
        liveAgentConfigId: hasLiveIdentity
          ? liveSession.getAgentIdentity!().agentConfigId
          : undefined,
        metaAgentConfigId:
          agentConfigIdOverride === undefined && !hasLiveIdentity
            ? (await sessionDoc.getMetaState())?.agentConfigId
            : undefined,
      });
      if (!agentConfigId) return;
      const sourceVersion =
        liveSession?.getAcpCapabilitySourceVersion?.() ??
        (await this.workspaceDocument.getAcpCapabilities(this.machineId, agentConfigId))
          ?.sourceVersion;
      if (!sourceVersion) return;
      await this.workspaceDocument.recordObservedAcpModelConfigOptions(
        this.machineId,
        agentConfigId,
        sourceVersion,
        configOptions
      );
    })().catch((error: unknown) => {
      this.logger.debug(
        `[${sessionId}] Failed to record observed model config options: ${formatErrorMessage(error)}`
      );
    });
  }

  private async applyAcpModeAndModel(
    session: {
      sessionId: SessionId;
      acpSessionId: ACPSessionId | null;
      agentClient: AgentClient | null;
      getAgentIdentity?: () => { agentConfigId?: AgentConfigId };
    },
    config: AcpSessionRunConfig,
    context: {
      sessionDoc: SessionDocument;
      basedOnUserTurnId?: string;
      agentConfigId?: AgentConfigId | null;
      skipProviderSessionDefaults?: boolean;
      signal?: AbortSignal;
      deferPublish?: boolean;
    }
  ): Promise<(() => void) | void> {
    const targetAgentConfigId =
      context.agentConfigId !== undefined
        ? context.agentConfigId
        : typeof session.getAgentIdentity === 'function'
          ? (session.getAgentIdentity().agentConfigId ?? null)
          : undefined;
    // Goal-control turns deliberately carry no run configuration so resuming
    // preserves the session's active model/mode/permission instead of resetting
    // them to Provider defaults.
    const resolvedConfig = context.skipProviderSessionDefaults
      ? config
      : await this.withProviderSessionDefaults(config, context.sessionDoc, targetAgentConfigId);
    const state = this.store.get(session.sessionId);
    state.applyingConfigDepth += 1;
    let result: AcpSessionRunConfigApplyResult;
    try {
      result = await applyAcpSessionRunConfig({
        session,
        config: resolvedConfig,
        logger: this.logger,
        signal: context.signal,
      });
    } finally {
      state.applyingConfigDepth -= 1;
    }
    const { runtimeConfigPatch, warningSelections } = result;
    this.recordSessionObservedModelConfigOptions(
      session.sessionId,
      normalizeConfigOptions(session.agentClient?.getConfigOptions?.()),
      context.sessionDoc,
      targetAgentConfigId
    );

    let published = false;
    const publish = (): void => {
      if (published) return;
      published = true;
      if (runtimeConfigPatch && context.basedOnUserTurnId) {
        const basedOnUserTurnId = context.basedOnUserTurnId;
        state.configGeneration += 1;
        const persistRuntimeConfig = async (): Promise<void> => {
          await this.awaitTurnHistoryGate(session.sessionId);
          if (context.signal?.aborted) return;
          const backend = await this.getSessionBackend(context.sessionDoc);
          // Read commands at write time: one advertised after the run config was applied found
          // no snapshot for this ACP session yet, so this write is the one that must carry it.
          const availableCommands = session.agentClient?.getAvailableCommandsForSession(
            runtimeConfigPatch.acpSessionId
          );
          await backend.applyAcpRuntimeConfigPatch(
            basedOnUserTurnId,
            availableCommands === undefined
              ? runtimeConfigPatch
              : { ...runtimeConfigPatch, availableCommands }
          );
        };
        void persistRuntimeConfig().catch((error) => {
          this.logger.warn(
            `[${session.sessionId}] Failed to persist ACP runtime config: ${formatErrorMessage(error)}`
          );
        });
      }

      if (warningSelections.length > 0) {
        // Not awaited: this is reporting, and the prompt hot path must not block
        // on a history write.
        void this.recordAgentWarning(session.sessionId, {
          message: `The agent rejected part of the requested run configuration (${warningSelections.join(
            ', '
          )}) and is using its own values instead. Reasoning effort and fast mode depend on the selected model.`,
          source: 'configWarning',
        });
      }
    };

    if (context.deferPublish) {
      return publish;
    }
    publish();
  }

  private resolveServerBaseUrl(): string {
    const serverUrl = this.cloudPort.attachmentUpload?.serverBaseUrl.trim();
    if (!serverUrl) {
      throw new Error('cloud_attachment_upload_unavailable');
    }
    return serverUrl.endsWith('/') ? serverUrl.slice(0, -1) : serverUrl;
  }

  private attachmentTransfer(): SessionAttachmentTransfer {
    return new SessionAttachmentTransfer(
      this.token,
      this.cloudPort.attachmentUpload?.serverBaseUrl,
      this.encryptedAttachments
        ? { token: () => this.workspaceDocument.getEncryptedAttachmentToken() }
        : undefined
    );
  }

  /** Encrypted manifests carry keys that may not leave protected history, so those get no port. */
  createBotCollabAttachmentPort(): BotCollabAttachmentPort | undefined {
    if (this.encryptedAttachments || !this.cloudPort.attachmentUpload) return undefined;
    return createBotCollabAttachmentPort({
      workspaceId: this.workspaceId,
      serverBaseUrl: this.resolveServerBaseUrl(),
      token: () => this.token,
      transfer: () => this.attachmentTransfer(),
    });
  }

  /** This workspace's settings for this machine, as a memory provider's job sees them. */
  private memoryProviderHost(): MemoryProviderHost {
    const { repo } = this.workspaceDocument;
    return {
      piExtensionSelections: () =>
        readPiExtensionSelections(repo, this.workspaceId, this.machineId),
      unselectPiExtensions: (paths) =>
        unselectPiExtensions(repo, this.workspaceId, this.machineId, paths, {
          sync: this.workspaceDocument,
          reason: 'memory-provider-disconnect',
        }),
    };
  }

  private validateSessionImageUploadPath(filePath: string) {
    return this.attachmentTransfer().validateSessionImageUploadPath(filePath);
  }

  private uploadSessionImageFile(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    file: UploadableImageFile;
    signal?: AbortSignal;
  }): Promise<UploadedSessionImage> {
    return this.attachmentTransfer().uploadSessionImageFile(args);
  }

  private async appendAssistantImageGroupToActiveTurn(args: {
    sessionDoc: SessionDocument;
    turnId: string;
    content: SessionImageGroupContent;
    turnEpoch?: number;
  }): Promise<boolean> {
    const sessionId = args.sessionDoc.sessionId;
    const turn = this.store.has(sessionId) ? this.store.get(sessionId).turn : undefined;
    const turnEpoch =
      args.turnEpoch ??
      (turn?.phase !== 'idle' && turn?.turnId === args.turnId ? turn.turnEpoch : undefined);
    // A reused assistant id does not authorize an older image generation to write into it.
    if (
      args.turnEpoch !== undefined &&
      turn?.phase !== 'idle' &&
      turn?.turnId === args.turnId &&
      turn.turnEpoch !== args.turnEpoch
    )
      return false;
    let appended = false;
    const backend = await this.getSessionBackend(args.sessionDoc);
    await backend
      .applyHistoryAction({
        kind: 'assistant-items',
        turnId: args.turnId,
        mode: 'append',
        items: [args.content],
      })
      .then((result) => {
        appended = result.matched ?? false;
      });
    if (appended && args.content.images.length > 0)
      this.recordTurnEvent(sessionId, turnEpoch, true);
    return appended;
  }

  private async createAssistantImageGroupEntry(args: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    content?: SessionImageGroupContent;
  }): Promise<string> {
    // Pushes a new history entry — subject to the same fast-path ordering gate.
    await this.awaitTurnHistoryGate(args.sessionId);
    const entryId = `assistant-image-${uuidV4()}`;
    const modelInfo = this.sessionManager.getSession(args.sessionId)?.agentClient?.currentModel;
    const backend = await this.getSessionBackend(args.sessionDoc);
    await backend.appendHistoryTurn({
      id: entryId,
      role: 'assistant',
      items: args.content
        ? ([args.content] as unknown as SessionHistoryInput['items'])
        : ([] as unknown as SessionHistoryInput['items']),
      timestamp: new Date().toISOString(),
      userId: undefined,
      read: undefined,
      modelInfo,
      fileDiff: [],
      finished: true,
    });
    return entryId;
  }

  private async replaceAssistantEntryItems(args: {
    sessionDoc: SessionDocument;
    entryId: string;
    content: SessionImageGroupContent;
  }): Promise<boolean> {
    let replaced = false;
    const backend = await this.getSessionBackend(args.sessionDoc);
    await backend
      .applyHistoryAction({
        kind: 'assistant-items',
        turnId: args.entryId,
        mode: 'replace',
        items: [args.content],
      })
      .then((result) => {
        replaced = result.matched ?? false;
      });
    return replaced;
  }

  private async removeHistoryEntryById(args: {
    sessionDoc: SessionDocument;
    entryId: string;
  }): Promise<boolean> {
    let removed = false;
    const backend = await this.getSessionBackend(args.sessionDoc);
    await backend
      .applyHistoryAction({ kind: 'remove-turn', turnId: args.entryId })
      .then((result) => {
        removed = result.matched ?? false;
      });
    return removed;
  }

  private async resolveSessionImageUploadAttachTarget(
    sessionId: SessionId,
    sessionDoc: SessionDocument
  ): Promise<SessionImageUploadAttachTarget> {
    const turnId = this.store.getTurnId(sessionId);
    if (turnId) {
      const turn = this.store.get(sessionId).turn;
      return {
        kind: 'active_turn',
        turnId,
        ...(turn.phase !== 'idle' ? { turnEpoch: turn.turnEpoch } : {}),
      };
    }

    const statusType = (await sessionDoc.getMetaState())?.status?.type;
    if (statusType === undefined || statusType === 'idle') {
      return { kind: 'new_entry' };
    }

    return {
      kind: 'unavailable',
      statusType,
    };
  }

  private async fetchSessionImageForPrompt(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    imageId: string;
    expectedMimeType: string;
    encryption?: EncryptedAttachment;
  }): Promise<DownloadedSessionImagePromptBlock> {
    // Encrypted workspaces never read plaintext relay objects with the account token.
    if (this.encryptedAttachments && !args.encryption)
      throw new Error('e2ee_attachment_unavailable');
    return await downloadSessionImageForPrompt({
      ...args,
      serverBaseUrl: this.resolveServerBaseUrl(),
      attachmentToken: () => this.workspaceDocument.getEncryptedAttachmentToken(),
      token: this.token,
      logger: this.logger,
    });
  }

  /**
   * Resolve the workspace root where agent-facing files live for a session.
   * Prefers the host workdir (the directory the agent actually sees); falls back
   * to the execution workdir.
   */
  private resolveSessionWorkspaceRoot(sessionId: SessionId): string | null {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      return null;
    }
    return session.getHostWorkdir() ?? session.getWorkdir();
  }

  private async ensureSessionAttachmentsDir(sessionId: SessionId): Promise<string | null> {
    const workspaceRoot = this.resolveSessionWorkspaceRoot(sessionId);
    if (!workspaceRoot) {
      this.logger.debug(
        `[${sessionId}] No workspace root resolved; cannot materialize attachments`
      );
      return null;
    }

    const attachmentsDir = path.join(workspaceRoot, ATTACHMENTS_DIR_RELATIVE);
    await fs.promises.mkdir(attachmentsDir, { recursive: true });

    // Keep `.lody/` out of git's untracked set so attachments don't pollute the
    // working tree (worktree-safe via `--git-path`). Best-effort.
    try {
      await ensureAttachmentsGitExcluded(workspaceRoot);
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to update .git/info/exclude for attachments: ${formatErrorMessage(error)}`
      );
    }

    return attachmentsDir;
  }

  private resolveSessionImageAttachmentFileName(
    block: Extract<SessionInputBlock, { type: 'image' }>,
    mimeType: string
  ): string {
    const fileName = block.fileName?.trim();
    if (fileName) {
      return fileName;
    }

    const normalized = mimeType.trim().toLowerCase();
    let extension = '.img';
    switch (normalized) {
      case 'image/jpeg':
        extension = '.jpg';
        break;
      case 'image/png':
        extension = '.png';
        break;
      case 'image/gif':
        extension = '.gif';
        break;
      case 'image/webp':
        extension = '.webp';
        break;
      case 'image/heic':
        extension = '.heic';
        break;
      case 'image/heif':
        extension = '.heif';
        break;
      case 'image/svg+xml':
        extension = '.svg';
        break;
    }
    return `image-${block.imageId.slice(0, 8)}${extension}`;
  }

  private async materializeSessionImageAttachments(args: {
    sessionId: SessionId;
    imageBlocks: Array<{
      inputBlock: Extract<SessionInputBlock, { type: 'image' }>;
      downloaded: DownloadedSessionImagePromptBlock;
    }>;
  }): Promise<ContentBlock[]> {
    if (args.imageBlocks.length === 0) {
      return [];
    }

    const requiresLocalCopy = args.imageBlocks.some(
      ({ inputBlock }) => inputBlock.localImageId && inputBlock.machineId === this.machineId
    );
    let attachmentsDir: string | null;
    try {
      attachmentsDir = await this.ensureSessionAttachmentsDir(args.sessionId);
    } catch (error) {
      if (requiresLocalCopy) throw error;
      this.logger.debug(
        `[${args.sessionId}] Failed to prepare image attachment directory: ${formatErrorMessage(error)}`
      );
      return [];
    }
    if (!attachmentsDir) {
      if (requiresLocalCopy) throw new Error('Local image resource directory is unavailable');
      return [];
    }

    const existingNames = new Set<string>();
    try {
      for (const entry of await fs.promises.readdir(attachmentsDir)) {
        existingNames.add(entry);
      }
    } catch {
      // Directory was just created; treat as empty.
    }

    const promptBlocks: ContentBlock[] = [];
    for (const { inputBlock, downloaded } of args.imageBlocks) {
      const sourceFileName = this.resolveSessionImageAttachmentFileName(
        inputBlock,
        downloaded.mimeType
      );
      const baseName = buildAttachmentFileName(inputBlock.imageId, sourceFileName);
      const basePath = path.join(attachmentsDir, baseName);
      const downloadedSha256 = crypto.createHash('sha256').update(downloaded.bytes).digest('hex');

      let alreadyPresent = false;
      try {
        const stat = await fs.promises.stat(basePath);
        if (stat.size === downloaded.sizeBytes) {
          const hash = crypto.createHash('sha256');
          for await (const chunk of fs.createReadStream(basePath)) {
            hash.update(chunk as Buffer);
          }
          alreadyPresent = hash.digest('hex').toLowerCase() === downloadedSha256.toLowerCase();
        }
      } catch {
        // Not present (or unreadable) → write below.
      }

      let materializedFileName = baseName;
      let destPath = basePath;
      if (alreadyPresent) {
        existingNames.add(baseName);
      } else {
        materializedFileName = buildAttachmentFileName(
          inputBlock.imageId,
          sourceFileName,
          existingNames
        );
        existingNames.add(materializedFileName);
        destPath = path.join(attachmentsDir, materializedFileName);
      }

      if (!alreadyPresent) {
        const tempPath = `${destPath}.${uuidV4()}.part`;
        try {
          await fs.promises.writeFile(tempPath, downloaded.bytes, { flag: 'wx' });
          await fs.promises.rename(tempPath, destPath);
        } catch (error) {
          await fs.promises.unlink(tempPath).catch(() => undefined);
          if (inputBlock.localImageId && inputBlock.machineId === this.machineId) throw error;
          this.logger.debug(
            `[${args.sessionId}] Failed to materialize image attachment ${inputBlock.imageId}: ${formatErrorMessage(error)}`
          );
          continue;
        }
      }

      const relativePath = path.join(ATTACHMENTS_DIR_RELATIVE, materializedFileName);
      promptBlocks.push({
        type: 'resource_link',
        uri: pathToFileURL(destPath).href,
        name: sourceFileName,
        title: sourceFileName,
        mimeType: downloaded.mimeType || inputBlock.mimeType,
        size: downloaded.sizeBytes,
        description: buildAttachmentPromptText({
          fileName: sourceFileName,
          sizeBytes: downloaded.sizeBytes,
          mimeType: downloaded.mimeType || inputBlock.mimeType,
          relativePath,
        }),
      });
    }

    return promptBlocks;
  }

  /**
   * Copy a local-transport file blob (held by THIS machine) from the local blob
   * store to `destPath`, verifying sha256. Returns false if the blob is missing
   * or fails verification so the caller can fall back to the relay download path.
   * Streams to bound memory and renames atomically (matches the download path).
   */
  private async copyLocalSessionFileBlobToDisk(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    fileId: string;
    expectedSha256?: string;
    destPath: string;
  }): Promise<boolean> {
    let blobPath: string;
    try {
      blobPath = getSessionFileBlobPath({
        workspaceId: args.workspaceId,
        sessionId: args.sessionId,
        fileId: args.fileId,
      });
    } catch {
      return false;
    }

    const tempPath = `${args.destPath}.${uuidV4()}.part`;
    const hash = crypto.createHash('sha256');
    const fileHandle = await fs.promises.open(tempPath, 'wx');
    try {
      // Stream must open inside the awaited iteration so a post-handoff rename ENOENT lands in this catch, not as an uncaught 'error'.
      for await (const chunk of fs.createReadStream(blobPath)) {
        const buf = chunk as Buffer;
        hash.update(buf);
        await fileHandle.write(buf);
      }
    } catch (error) {
      await fileHandle.close().catch(() => undefined);
      await fs.promises.unlink(tempPath).catch(() => undefined);
      this.logger.debug(
        `[${args.sessionId}] Local blob copy failed for ${args.fileId}: ${formatErrorMessage(error)}`
      );
      return false;
    }
    await fileHandle.close();

    if (args.expectedSha256) {
      const computed = hash.digest('hex');
      if (computed.toLowerCase() !== args.expectedSha256.toLowerCase()) {
        await fs.promises.unlink(tempPath).catch(() => undefined);
        this.logger.debug(`[${args.sessionId}] Local blob ${args.fileId} failed sha256 check`);
        return false;
      }
    }

    try {
      await fs.promises.rename(tempPath, args.destPath);
    } catch {
      await fs.promises.unlink(tempPath).catch(() => undefined);
      return false;
    }
    return true;
  }

  /**
   * Download a session file (transport: 'r2') to disk, streaming to bound
   * memory. Verifies sha256 if provided. Returns false on a 404 (file not yet
   * available) so the caller can inject a "not available" note instead of
   * failing the whole message.
   */
  private async downloadSessionFileToDisk(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    fileId: string;
    expectedSha256?: string;
    encryption?: EncryptedAttachment;
    destPath: string;
  }): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'error'; message: string }> {
    if (args.encryption) {
      const tempPath = `${args.destPath}.${uuidV4()}.part`;
      let handle: fs.promises.FileHandle | undefined;
      try {
        const token = await this.workspaceDocument.getEncryptedAttachmentToken();
        const chunks = readEncryptedAttachment({
          ...args,
          encryption: args.encryption,
          fetchPart: (fileId) =>
            fetch(
              buildSessionFileApiUrl(
                this.resolveServerBaseUrl(),
                encryptedAttachmentPath(
                  getSessionFileDownloadApiPath(args.workspaceId, args.sessionId, fileId)
                )
              ),
              {
                headers: { Authorization: `Bearer ${token}` },
              }
            ),
        });
        const hash = crypto.createHash('sha256');
        handle = await fs.promises.open(tempPath, 'wx', 0o600);
        for await (const bytes of chunks) {
          hash.update(bytes);
          await handle.writeFile(bytes);
        }
        await handle.close();
        handle = undefined;
        if (args.expectedSha256 && hash.digest('hex') !== args.expectedSha256)
          throw new Error('Downloaded encrypted file failed sha256 verification');
        await fs.promises.rename(tempPath, args.destPath);
        return { ok: true };
      } catch (error) {
        await handle?.close().catch(() => {});
        await fs.promises.unlink(tempPath).catch(() => {});
        return { ok: false, reason: 'error', message: formatErrorMessage(error) };
      }
    }
    if (this.encryptedAttachments)
      return { ok: false, reason: 'error', message: 'e2ee_attachment_unavailable' };
    const serverBaseUrl = this.resolveServerBaseUrl();
    const fileUrl = buildSessionFileApiUrl(
      serverBaseUrl,
      getSessionFileDownloadApiPath(args.workspaceId, args.sessionId, args.fileId)
    );

    let response: Response;
    try {
      response = await fetch(fileUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.token}` },
      });
    } catch (error) {
      return { ok: false, reason: 'error', message: formatErrorMessage(error) };
    }

    if (response.status === 404) {
      return { ok: false, reason: 'not_found', message: 'File not available in relay store yet' };
    }
    if (!response.ok || !response.body) {
      const errorBody = await response.text().catch(() => '');
      const detail = errorBody ? `: ${errorBody.slice(0, 200)}` : '';
      return {
        ok: false,
        reason: 'error',
        message: `Failed to download file (${response.status})${detail}`,
      };
    }

    // Stream the body to a temp file, hashing as we go, then atomically rename.
    const tempPath = `${args.destPath}.${uuidV4()}.part`;
    const hash = crypto.createHash('sha256');
    const fileHandle = await fs.promises.open(tempPath, 'wx');
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.length > 0) {
          hash.update(value);
          await fileHandle.write(value);
        }
      }
    } catch (error) {
      await fileHandle.close().catch(() => undefined);
      await fs.promises.unlink(tempPath).catch(() => undefined);
      return { ok: false, reason: 'error', message: formatErrorMessage(error) };
    }
    await fileHandle.close();

    if (args.expectedSha256) {
      const computed = hash.digest('hex');
      if (computed.toLowerCase() !== args.expectedSha256.toLowerCase()) {
        await fs.promises.unlink(tempPath).catch(() => undefined);
        return {
          ok: false,
          reason: 'error',
          message: 'Downloaded file failed sha256 verification',
        };
      }
    }

    try {
      await fs.promises.rename(tempPath, args.destPath);
    } catch (error) {
      await fs.promises.unlink(tempPath).catch(() => undefined);
      return { ok: false, reason: 'error', message: formatErrorMessage(error) };
    }

    return { ok: true };
  }

  /**
   * Materialize human→agent file attachments under
   * `<workspace>/.lody/attachments/<fileId8>-<sanitized name>` and return ACP
   * resource links that reference each by file URI. Idempotent:
   * an existing file whose sha256 matches is reused without re-downloading
   * (user-resend scenario). File contents are never inlined into the prompt, except
   * a conversation forked as text: its history is the user's input, not a file reference.
   */
  private async materializeSessionFileAttachments(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    fileBlocks: Extract<SessionInputBlock, { type: 'file' }>[];
  }): Promise<ContentBlock[]> {
    if (args.fileBlocks.length === 0) {
      return [];
    }

    const attachmentsDir = await this.ensureSessionAttachmentsDir(args.sessionId);
    if (!attachmentsDir) {
      return args.fileBlocks.map((block) => ({
        type: 'text',
        text: buildUnavailableAttachmentPromptText({
          fileName: block.fileName,
          sizeBytes: block.sizeBytes,
          mimeType: block.mimeType,
        }),
      }));
    }

    // Listing once up front lets buildAttachmentFileName resolve collisions
    // deterministically within this turn.
    const existingNames = new Set<string>();
    try {
      for (const entry of await fs.promises.readdir(attachmentsDir)) {
        existingNames.add(entry);
      }
    } catch {
      // Directory was just created; treat as empty.
    }

    const promptBlocks: ContentBlock[] = [];
    for (const block of args.fileBlocks) {
      const storageSessionId = block.storageSessionId ?? args.sessionId;
      // Deterministic name from fileId+fileName (no collision bump). A resend
      // lands on this same name, so the reuse check below can hit it; bumping
      // up front (against the disk-seeded `existingNames`) would always miss and
      // re-download into a duplicate `-1` copy.
      const baseName = buildAttachmentFileName(block.fileId, block.fileName);
      const basePath = path.join(attachmentsDir, baseName);

      // Idempotency: if the deterministic path already holds the exact bytes
      // (size + sha256), reuse it instead of re-downloading. Size precheck first
      // so a mismatch is never read; the hash is streamed so a matching 100 MB
      // file is never buffered.
      let alreadyPresent = false;
      try {
        const stat = await fs.promises.stat(basePath);
        if (stat.size === block.sizeBytes) {
          const hash = crypto.createHash('sha256');
          for await (const chunk of fs.createReadStream(basePath)) {
            hash.update(chunk as Buffer);
          }
          alreadyPresent = hash.digest('hex').toLowerCase() === block.sha256.toLowerCase();
        }
      } catch {
        // Not present (or unreadable) → download below.
      }

      // Reuse the deterministic name on a content match; otherwise resolve a
      // non-colliding name (bumps only on a genuine fileId8-prefix clash with
      // different content).
      let fileName = baseName;
      let destPath = basePath;
      if (alreadyPresent) {
        existingNames.add(baseName);
      } else {
        fileName = buildAttachmentFileName(block.fileId, block.fileName, existingNames);
        existingNames.add(fileName);
        destPath = path.join(attachmentsDir, fileName);
      }
      const relativePath = path.join(ATTACHMENTS_DIR_RELATIVE, fileName);

      if (!alreadyPresent) {
        // Local-transport blocks held by THIS machine are served from the local
        // blob store directly (no relay round trip): the desktop fast path means
        // the bytes are already on disk before backfill completes. Blocks held by
        // another machine (or already on r2) fall through to the HTTP path, where
        // a 404 from the not-yet-backfilled relay store yields "unavailable".
        const servedLocally =
          block.transport === 'local' &&
          block.machineId === this.machineId &&
          (await this.copyLocalSessionFileBlobToDisk({
            workspaceId: args.workspaceId,
            sessionId: storageSessionId,
            fileId: block.fileId,
            expectedSha256: block.sha256,
            destPath,
          }));

        if (!servedLocally) {
          const result = await this.downloadSessionFileToDisk({
            workspaceId: args.workspaceId,
            sessionId: storageSessionId,
            fileId: block.fileId,
            expectedSha256: block.sha256,
            encryption: block.encryption,
            destPath,
          });
          if (!result.ok) {
            this.logger.debug(
              `[${args.sessionId}] File attachment ${block.fileId} unavailable (${result.reason}): ${result.message}`
            );
            promptBlocks.push({
              type: 'text',
              text: buildUnavailableAttachmentPromptText({
                fileName: block.fileName,
                sizeBytes: block.sizeBytes,
                mimeType: block.mimeType,
              }),
            });
            continue;
          }
        }
      }

      // The dispatched message proves the block is persisted in history, which
      // is what the relay backfill needs to flip it — this is the reliable
      // enqueue point. (At handoff time the user hasn't sent the message yet,
      // so a backfill attempt would find no block.) The runner bails cheaply
      // if the blob is already gone (flipped earlier / cleaned up).
      if (block.transport === 'local' && block.machineId === this.machineId) {
        this.enqueueSessionFileBackfill(storageSessionId, block.fileId);
      }

      const forkedConversation = isForkedConversationBlock(block)
        ? await readForkedConversationPromptText(destPath)
        : undefined;
      if (forkedConversation) {
        promptBlocks.push({ type: 'text', text: forkedConversation });
        continue;
      }

      promptBlocks.push({
        type: 'resource_link',
        uri: pathToFileURL(destPath).href,
        name: block.fileName,
        title: block.fileName,
        mimeType: block.mimeType || 'application/octet-stream',
        size: block.sizeBytes,
        description: buildAttachmentPromptText({
          fileName: block.fileName,
          sizeBytes: block.sizeBytes,
          mimeType: block.mimeType,
          relativePath,
        }),
      });
    }

    return promptBlocks;
  }

  /**
   * Sender header for an input. An agent-authored input always names its source
   * Session. A human input is labelled only when its sender differs from the
   * previous human sender in this Session, so a single-user Session stays
   * unchanged. Best effort: any read failure omits the header and the turn
   * proceeds with its unchanged text.
   */
  private async readSenderHeader(
    sessionId: SessionId,
    userTurnId: string | undefined
  ): Promise<string | undefined> {
    if (!userTurnId) return undefined;
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      const input = await backend.history.readTurn(userTurnId);
      if (input.state !== 'ready' || input.turn.role !== 'user') return undefined;
      const author = readMessageAuthor(input.turn.author);
      const ownDoc = await this.workspaceDocument.repo
        .getDocMeta(getSessionRoomId(sessionId))
        .catch(() => undefined);
      const targetIsBot = isBotSession(ownDoc?.meta as SessionMeta | undefined);
      if (author?.kind === 'agent') {
        const source = await this.workspaceDocument.repo
          .getDocMeta(getSessionRoomId(author.sessionId as SessionId))
          .catch(() => undefined);
        const sourceMeta = source?.meta as SessionMeta | undefined;
        const title = sourceMeta?.title;
        const crossMachine = Boolean(
          sourceMeta?.machineId && sourceMeta.machineId !== this.machineId
        );
        return targetIsBot
          ? formatBotIncomingTriggerHeader(author, {
              sourceTitle: title,
              sourceIsBot: isBotSession(sourceMeta),
              crossMachine,
            })
          : formatAgentSenderHeader(author, title, { crossMachine });
      }
      if (author?.kind === 'external') {
        return targetIsBot ? formatBotIncomingTriggerHeader(author) : undefined;
      }
      /** System inputs reach the agent unchanged without a human-speaker prefix. */
      if (author?.kind === 'system') return undefined;
      const speakerId = (author?.userId ?? input.turn.userId)?.trim();
      if (!speakerId) return undefined;
      return this.humanSpeakers.changed(sessionId, userTurnId, speakerId, this.userId)
        ? formatHumanSenderHeader(author?.name)
        : undefined;
    } catch (error) {
      this.logger.warn(
        `[${sessionId}] Omitting sender provenance for ${userTurnId}: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }

  setBotTriggers(
    service: import('@/automations/connectors/service').BotTriggerService | undefined
  ): void {
    this.botRuntime.setTriggers(service);
  }

  setBotCollabRequests(
    service: import('@/bot/bot-collab-request-service').BotCollabRequestService | undefined
  ): void {
    this.botRuntime.setCollabRequests(service);
  }

  async syncBotPrObservations(
    meta: SessionMeta,
    observations: readonly {
      readonly url: string;
      readonly status: import('@lody/shared').PrStatus;
      readonly headSha?: string;
      readonly mergeState: import('@lody/shared').SessionPullRequestMergeState | null;
    }[],
    members?: readonly SessionMeta[]
  ): Promise<void> {
    if (this.cleanedUp || observations.length === 0) return;
    const seen = new Set<string>();
    const candidates = [meta, ...(members ?? [])];
    for (const candidate of candidates) {
      if (!candidate.id) continue;
      if (candidate.userId && candidate.userId !== this.userId) continue;
      const botId = readSessionBotId(candidate) ?? candidate.openedByBotId?.trim();
      if (!botId) continue;
      const dedupeKey = `${candidate.id}:${botId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      await this.botDomainCards.syncPrObservations({
        sessionId: candidate.id,
        botId,
        sessionTitle: candidate.title,
        observations,
      });
    }
  }

  enqueueSessionCheck(sessionId: SessionId): void {
    if (this.cleanedUp) return;
    void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
  }

  readBotStoreDiagnostics(sessionId: SessionId) {
    return this.botRuntime.readDiagnostics(sessionId);
  }

  getBotChannelMediaStore(): BotChannelMediaStore {
    return createBotChannelMediaStore({
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      encryptedAttachments: this.encryptedAttachments,
      localImageScope: (sessionId) => this.localImageScope(sessionId),
      uploadSessionImageFile: (args) => this.uploadSessionImageFile(args),
      uploadValidatedSessionFile: (args) => this.uploadValidatedSessionFile(args),
      fetchSessionImageForPrompt: (args) => this.fetchSessionImageForPrompt(args),
      downloadSessionFileToDisk: (args) => this.downloadSessionFileToDisk(args),
      resolveSessionImageAttachmentFileName: (image, mimeType) =>
        this.resolveSessionImageAttachmentFileName(image, mimeType),
      enqueueLocalImageBackfill: (sessionId, image) =>
        this.enqueueLocalImageBackfill(sessionId, image),
      enqueueSessionFileBackfill: (sessionId, fileId) =>
        this.enqueueSessionFileBackfill(sessionId, fileId),
    });
  }

  private async buildAcpPromptBlocks(args: {
    requesterUserId?: string;
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    userTurnId?: string;
    inputBlocks: SessionInputBlock[];
    authoredInputBlocks?: readonly SessionInputBlock[];
    issuePRMentions?: IssuePRMention[];
    replayPromptText?: string;
  }): Promise<ContentBlock[]> {
    const localAttachmentBlocks: ContentBlock[] = [];
    const textParts: string[] = [];
    const imageInputBlocks: Extract<SessionInputBlock, { type: 'image' }>[] = [];
    const fileInputBlocks: Extract<SessionInputBlock, { type: 'file' }>[] = [];
    const commentRefTexts: string[] = [];
    const visualAnnotationRefTexts: string[] = [];
    const attachmentSlots: Array<
      | { kind: 'local'; primaryBlocks: ContentBlock[]; repeatBlocks: ContentBlock[] }
      | { kind: 'image'; orderIndex: number }
      | { kind: 'file'; orderIndex: number }
    > = [];

    for (const block of args.inputBlocks) {
      if (block.type === 'local_attachment') {
        if (this.encryptedAttachments || args.requesterUserId !== this.userId)
          throw new Error('Local attachment paths require the machine owner');
        const primary: ContentBlock[] = [];
        let resolvedPath: string;
        let resolvedSizeBytes: number;
        let resolvedMimeType = block.mimeType;
        if (block.kind === 'image') {
          const local = await readLocalImageAttachment(block, this.machineId);
          resolvedPath = local.path;
          resolvedSizeBytes = local.sizeBytes;
          resolvedMimeType = local.mimeType;
          if (local.bytes !== null) {
            const imageBlock: ContentBlock = {
              type: 'image',
              mimeType: resolvedMimeType,
              data: local.bytes.toString('base64'),
            };
            localAttachmentBlocks.push(imageBlock);
            primary.push(imageBlock);
          }
        } else {
          const resolved = await resolveLocalAttachment(block, this.machineId);
          resolvedPath = resolved.path;
          resolvedSizeBytes = resolved.sizeBytes;
        }
        const linkBlock: ContentBlock = {
          type: 'resource_link',
          uri: pathToFileURL(resolvedPath).href,
          name: block.fileName,
          mimeType: resolvedMimeType,
          size: resolvedSizeBytes,
        };
        const forkedConversation = isForkedConversationBlock(block)
          ? await readForkedConversationPromptText(resolvedPath)
          : undefined;
        const contentBlock: ContentBlock = forkedConversation
          ? { type: 'text', text: forkedConversation }
          : linkBlock;
        localAttachmentBlocks.push(contentBlock);
        primary.push(contentBlock);
        attachmentSlots.push({
          kind: 'local',
          primaryBlocks: primary,
          repeatBlocks: [linkBlock],
        });
        continue;
      }
      if (block.type === 'text') {
        const trimmed = block.text.trim();
        if (trimmed) {
          textParts.push(trimmed);
        }
        continue;
      }

      if (block.type === 'comment_reference') {
        commentRefTexts.push(formatCommentReferenceForPrompt(block));
        continue;
      }

      if (block.type === 'visual_annotation_reference') {
        visualAnnotationRefTexts.push(formatVisualAnnotationReferenceForPrompt(block));
        continue;
      }

      if (block.type === 'file') {
        const orderIndex = fileInputBlocks.length;
        fileInputBlocks.push(block);
        attachmentSlots.push({ kind: 'file', orderIndex });
        continue;
      }

      const orderIndex = imageInputBlocks.length;
      imageInputBlocks.push(block);
      attachmentSlots.push({ kind: 'image', orderIndex });
    }

    const imagePromptAttachments = await Promise.all(
      imageInputBlocks.map(async (block) => {
        if (block.localImageId && block.machineId === this.machineId) {
          try {
            if (this.encryptedAttachments || args.requesterUserId !== this.userId)
              throw new Error('Local image paths require the machine owner');
            const storageSessionId = block.storageSessionId ?? args.sessionId;
            const local = await readLocalSessionImage(
              this.localImageScope(storageSessionId),
              block
            );
            this.enqueueLocalImageBackfill(storageSessionId, local.image);
            const downloaded: DownloadedSessionImagePromptBlock = {
              block: {
                type: 'image',
                mimeType: local.image.mimeType,
                data: local.bytes.toString('base64'),
              },
              bytes: local.bytes,
              mimeType: local.image.mimeType,
              sizeBytes: local.bytes.length,
            };
            return { inputBlock: block, downloaded, localPath: local.path };
          } catch (error) {
            if (block.transport === 'local') throw error;
            // Published images retain their ordinary cloud recovery path if the
            // host snapshot is missing; pending-local images never fall through.
          }
        }
        if (block.transport === 'local')
          throw new Error('Image is pending upload on another machine');
        const downloaded = await this.fetchSessionImageForPrompt({
          workspaceId: args.workspaceId,
          sessionId: block.storageSessionId ?? args.sessionId,
          imageId: block.imageId,
          expectedMimeType: block.mimeType,
          encryption: block.encryption,
        });
        return { inputBlock: block, downloaded, localPath: undefined };
      })
    );
    const imageBlocks = imagePromptAttachments.map(({ downloaded }) => downloaded.block);

    // Keep ACP image blocks for visual context, and also expose the same bytes
    // through a baseline ACP resource_link so agents can read/re-upload the file
    // by path when they need to echo or transform it.
    const imageAttachmentBlocks: ContentBlock[] = [];
    const imageResourceLinksPerSlot: ContentBlock[][] = [];
    for (const attachment of imagePromptAttachments) {
      if (attachment.localPath) {
        const linkBlock: ContentBlock = {
          type: 'resource_link',
          uri: pathToFileURL(attachment.localPath).href,
          name: this.resolveSessionImageAttachmentFileName(
            attachment.inputBlock,
            attachment.downloaded.mimeType
          ),
          mimeType: attachment.downloaded.mimeType,
          size: attachment.downloaded.sizeBytes,
        };
        imageAttachmentBlocks.push(linkBlock);
        imageResourceLinksPerSlot.push([linkBlock]);
      } else {
        const links = await this.materializeSessionImageAttachments({
          sessionId: args.sessionId,
          imageBlocks: [attachment],
        });
        imageAttachmentBlocks.push(...links);
        imageResourceLinksPerSlot.push(links);
      }
    }

    // Materialize human→agent file attachments under `<workspace>/.lody/attachments/`
    // and reference them with ACP resource links; only a forked conversation is inlined.
    const fileAttachmentBlocks = await this.materializeSessionFileAttachments({
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      fileBlocks: fileInputBlocks,
    });

    const [senderHeader, botPromptHeaders] = await Promise.all([
      this.readSenderHeader(args.sessionId, args.userTurnId),
      this.botRuntime.resolveTurnPromptHeaders({
        workspaceId: args.workspaceId,
        sessionId: args.sessionId,
        userTurnId: args.userTurnId,
        requesterUserId: args.requesterUserId,
        inputBlocks: args.inputBlocks,
        authoredInputBlocks: args.authoredInputBlocks,
      }),
    ]);
    const {
      replyContextHeader,
      botMentionsHeader,
      groupChatContextHeader,
      openInboxCardsHeader,
      turnGuidanceHeader,
    } = botPromptHeaders;
    const prefixParts = [
      ...(senderHeader ? [senderHeader] : []),
      ...(groupChatContextHeader ? [groupChatContextHeader] : []),
      ...(replyContextHeader ? [replyContextHeader] : []),
      ...(botMentionsHeader ? [botMentionsHeader] : []),
      ...(openInboxCardsHeader ? [openInboxCardsHeader] : []),
      ...commentRefTexts,
      ...visualAnnotationRefTexts,
    ];
    const allTextParts = [...prefixParts, ...textParts];
    const untrimmedTextPrompt = appendIssuePrMentionsToPrompt(
      allTextParts.join('\n\n'),
      args.issuePRMentions
    );
    const textPrompt = untrimmedTextPrompt.trim();

    const hasCurrentRequestContent =
      localAttachmentBlocks.length > 0 ||
      imageBlocks.length > 0 ||
      fileAttachmentBlocks.length > 0 ||
      textPrompt.length > 0;
    const replayText = args.replayPromptText?.trim() ?? '';

    const preparedTurnAttachments = attachmentSlots.map((slot) => {
      if (slot.kind === 'local') {
        return { primaryBlocks: slot.primaryBlocks, repeatBlocks: slot.repeatBlocks };
      }
      if (slot.kind === 'image') {
        const image = imagePromptAttachments[slot.orderIndex]!;
        const links = imageResourceLinksPerSlot[slot.orderIndex] ?? [];
        return {
          primaryBlocks: [image.downloaded.block, ...links],
          repeatBlocks: [...links],
        };
      }
      const fileBlock = fileAttachmentBlocks[slot.orderIndex];
      return {
        primaryBlocks: fileBlock ? [fileBlock] : [],
        repeatBlocks: fileBlock ? [fileBlock] : [],
      };
    });

    const authoredSource = args.authoredInputBlocks ?? args.inputBlocks;
    const authoredTextBlocks = authoredSource.filter(
      (block): block is Extract<SessionInputBlock, { type: 'text' }> =>
        block.type === 'text' && block.text.trim().length > 0
    );
    if (
      preparedTurnAttachments.length > 0 &&
      authoredTextBlocks.length === 1 &&
      textParts.length > 0 &&
      textPrompt.length > 0
    ) {
      const authoredBlock = authoredTextBlocks[0]!;
      const authoredText = authoredBlock.text;
      const sanitizedSpans = sanitizeMessageTextSpans(authoredText, authoredBlock.spans);
      const attachmentSpans = (sanitizedSpans ?? []).flatMap((span) => {
        if (span.kind !== 'attachment') return [];
        const index = parseInlineAttachmentSpanIndex(span.target);
        return index !== null && index >= 0 && index < preparedTurnAttachments.length
          ? [{ span, index }]
          : [];
      });
      if (attachmentSpans.length > 0) {
        const executionBody = textParts.join('\n\n');
        const offsetInBody = executionBody.startsWith(authoredText)
          ? 0
          : executionBody.endsWith(authoredText)
            ? executionBody.length - authoredText.length
            : executionBody.indexOf(authoredText);
        const leadingTrimCount =
          untrimmedTextPrompt.length - untrimmedTextPrompt.trimStart().length;
        const prefixLen = prefixParts.length > 0 ? prefixParts.join('\n\n').length + 2 : 0;
        const authoredOffset = offsetInBody >= 0 ? prefixLen + offsetInBody - leadingTrimCount : -1;
        if (
          authoredOffset >= 0 &&
          textPrompt.slice(authoredOffset, authoredOffset + authoredText.length) === authoredText
        ) {
          const promptBlocks: ContentBlock[] = [];
          if (replayText) {
            promptBlocks.push({
              type: 'text',
              text: hasCurrentRequestContent
                ? `${replayText}\n\n=== Current Request ===`
                : replayText,
            });
          }
          const referencedIndices = new Set(attachmentSpans.map((entry) => entry.index));
          for (let idx = 0; idx < preparedTurnAttachments.length; idx += 1) {
            if (!referencedIndices.has(idx)) {
              promptBlocks.push(...preparedTurnAttachments[idx]!.primaryBlocks);
            }
          }
          const emittedPrimary = new Set<number>();
          let cursor = 0;
          for (const { span, index } of attachmentSpans) {
            const sliceEnd = authoredOffset + span.end;
            const textSlice = textPrompt.slice(cursor, sliceEnd);
            if (textSlice.trim().length > 0) {
              promptBlocks.push({ type: 'text', text: textSlice });
            }
            const prepared = preparedTurnAttachments[index]!;
            if (!emittedPrimary.has(index)) {
              emittedPrimary.add(index);
              promptBlocks.push(...prepared.primaryBlocks);
            } else {
              promptBlocks.push(...prepared.repeatBlocks);
            }
            cursor = sliceEnd;
          }
          const tailSlice = textPrompt.slice(cursor);
          if (tailSlice.trim().length > 0) {
            promptBlocks.push({ type: 'text', text: tailSlice });
          }
          if (turnGuidanceHeader) {
            promptBlocks.push({ type: 'text', text: turnGuidanceHeader });
          }
          if (promptBlocks.length === 0) {
            throw new Error('Prompt content is empty');
          }
          return promptBlocks;
        }
      }
    }

    const promptBlocks: ContentBlock[] = [];
    if (replayText) {
      promptBlocks.push({
        type: 'text',
        text: hasCurrentRequestContent ? `${replayText}\n\n=== Current Request ===` : replayText,
      });
    }

    promptBlocks.push(...localAttachmentBlocks);
    promptBlocks.push(...imageBlocks);
    promptBlocks.push(...imageAttachmentBlocks);
    promptBlocks.push(...fileAttachmentBlocks);

    if (textPrompt) {
      promptBlocks.push({
        type: 'text',
        text: textPrompt,
      });
    }

    if (turnGuidanceHeader) {
      promptBlocks.push({
        type: 'text',
        text: turnGuidanceHeader,
      });
    }

    if (promptBlocks.length === 0) {
      throw new Error('Prompt content is empty');
    }

    return promptBlocks;
  }

  private async probeProjectLocalMember(localProjectId: LocalProjectId) {
    try {
      const rootPath = this.encryptedQueryServer
        ? await this.resolveLocalProjectRootForRpc(localProjectId, 'project-member-probe')
        : await resolveWorkspaceLocalProjectRootPath(
            this.workspaceDocument.repo,
            this.workspaceId,
            this.machineId,
            localProjectId
          );
      if (!rootPath) throw new Error('Project group member is unavailable');
      return {
        type: 'project/probe-local-member' as const,
        ...(await worktreeGitLegacy.probeLocalProjectMember(rootPath)),
      };
    } catch {
      throw new Error('Unable to probe project group member');
    }
  }

  /** Encrypted roots must hash to the requested ID, so a tampered row cannot redirect Git. */
  private async resolveLocalProjectRootForRpc(
    localProjectId: LocalProjectId,
    reason: string
  ): Promise<string | null> {
    if (!this.encryptedQueryServer)
      return await resolveWorkspaceLocalProjectRootPathWithRetry(
        this.workspaceDocument.repo,
        this.workspaceId,
        this.machineId,
        localProjectId,
        {
          requestSync: () =>
            this.workspaceDocument.syncMachineFlockDoc(this.machineId, {
              reason,
              timeoutMs: readLocalProjectRootResolveSyncTimeoutMs(),
            }),
        }
      );
    const peeked = this.workspaceDocument.peekLocalProjectRootPath(this.machineId, localProjectId);
    if (peeked === null) return null;
    try {
      return localProjectsLegacy.createLocalProjectId(peeked) === localProjectId ? peeked : null;
    } catch {
      return null;
    }
  }

  private async getLocalProjectGitStateForRpc(
    signed: { localProjectId: LocalProjectId; requestedByUserId: string },
    executionRequesterUserId = signed.requestedByUserId
  ): Promise<LocalProjectGitStateRpcResponse> {
    const args = { ...signed, requestedByUserId: executionRequesterUserId };
    const failure = (error: string, message: string): LocalProjectGitStateRpcResponse => ({
      type: 'local-project/git-state_response',
      machineId: this.machineId,
      workspaceId: this.workspaceId,
      localProjectId: args.localProjectId,
      success: false,
      error,
      message,
    });

    let access: Awaited<ReturnType<CloudPort['access']['verifyMachineAccess']>>;
    try {
      access = await this.verifyRequesterMachineAccess({
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        requesterUserId: args.requestedByUserId,
        localProjectId: args.localProjectId,
      });
    } catch (error) {
      return failure('access_check_failed', formatErrorMessage(error));
    }

    if (!access.allowed) {
      return failure('access_denied', access.reason);
    }

    const rootPath = await this.resolveLocalProjectRootForRpc(
      args.localProjectId,
      'local-project-git-state-resolve'
    );
    if (!rootPath) {
      return failure('local_project_not_found', `Local project not found: ${args.localProjectId}`);
    }

    try {
      const state = await localProjectsLegacy.getLocalProjectGitStateAtRootPath(rootPath, {
        gitHostInstances: getDefaultGitHostService().listDescriptors(),
      });
      if (!this.encryptedQueryServer)
        void updateMachineLocalProjectGitSummaryFields(
          this.workspaceDocument.repo,
          this.workspaceId,
          this.machineId,
          args.localProjectId,
          state.git
            ? {
                git: true,
                defaultBranch: state.defaultBranch,
                currentBranch: state.currentBranch,
                githubRepoFullName: state.githubRepoFullName,
                remoteRepo: state.remoteRepo ?? null,
              }
            : { git: false },
          this.workspaceDocument
        ).catch(() => undefined);
      return {
        type: 'local-project/git-state_response',
        machineId: this.machineId,
        workspaceId: this.workspaceId,
        localProjectId: args.localProjectId,
        success: true,
        state,
        observedAtMs: getServerNow(),
      };
    } catch (error) {
      return failure('git_state_failed', formatErrorMessage(error));
    }
  }

  private async listLocalProjectBranchesForRpc(
    signed: {
      localProjectId: LocalProjectId;
      requestedByUserId: string;
      query?: string;
      limit?: number;
      cursor?: string;
    },
    executionRequesterUserId = signed.requestedByUserId
  ): Promise<LocalProjectListBranchesRpcResponse> {
    const args = { ...signed, requestedByUserId: executionRequesterUserId };
    const failure = (error: string, message: string): LocalProjectListBranchesRpcResponse => ({
      type: 'local-project/list-branches_response',
      machineId: this.machineId,
      workspaceId: this.workspaceId,
      localProjectId: args.localProjectId,
      success: false,
      error,
      message,
    });

    let access: Awaited<ReturnType<CloudPort['access']['verifyMachineAccess']>>;
    try {
      access = await this.verifyRequesterMachineAccess({
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        requesterUserId: args.requestedByUserId,
        localProjectId: args.localProjectId,
      });
    } catch (error) {
      return failure('access_check_failed', formatErrorMessage(error));
    }

    if (!access.allowed) {
      return failure('access_denied', access.reason);
    }

    const isEncrypted = Boolean(this.encryptedQueryServer);
    const rootPath = await this.resolveLocalProjectRootForRpc(
      args.localProjectId,
      'local-project-list-branches-resolve'
    );
    if (!rootPath) {
      return failure('local_project_not_found', `Local project not found: ${args.localProjectId}`);
    }

    try {
      const result = await localProjectsLegacy.listLocalProjectBranchesAtRootPath(rootPath, {
        query: args.query,
        limit: args.limit,
        cursor: args.cursor,
      });
      if (!isEncrypted) {
        void updateMachineLocalProjectGitSummaryFields(
          this.workspaceDocument.repo,
          this.workspaceId,
          this.machineId,
          args.localProjectId,
          result.git
            ? {
                git: true,
                defaultBranch: result.defaultBranch,
                currentBranch: result.currentBranch,
              }
            : { git: false },
          this.workspaceDocument
        ).catch(() => undefined);
      }
      return {
        type: 'local-project/list-branches_response',
        machineId: this.machineId,
        workspaceId: this.workspaceId,
        localProjectId: args.localProjectId,
        success: true,
        result,
        observedAtMs: getServerNow(),
      };
    } catch (error) {
      return failure('list_branches_failed', formatErrorMessage(error));
    }
  }

  /** Encrypted machine access is decided here, from the verified ledger and sharing policy. */
  private async verifyRequesterMachineAccess(
    input: Parameters<CloudPort['access']['verifyMachineAccess']>[0]
  ): ReturnType<CloudPort['access']['verifyMachineAccess']> {
    const gate = this.encryptedExecution;
    if (!gate) return await this.cloudPort.access.verifyMachineAccess(input);
    return await Effect.runPromise(
      gate.verifyRequesterAccess(input.requesterUserId, input.localProjectId)
    );
  }

  /** See `DaemonWorkspace.checkEncryptedMachineAccess`. */
  private async checkEncryptedMachineAccess(target: {
    machineId: string;
    requesterUserId: string;
    localProjectId?: string;
  }) {
    const gate = this.encryptedExecution;
    if (!gate) throw new Error('e2ee_access_unavailable');
    return await Effect.runPromise(
      target.machineId === this.machineId
        ? gate.verifyRequesterAccess(target.requesterUserId, target.localProjectId)
        : gate.verifyMachineTarget(target.requesterUserId, target.machineId)
    );
  }

  private async verifyMachineAccess(args: {
    requesterUserId: string;
    sessionId: SessionId;
    localProjectId?: string;
    forceBackendVerification?: boolean;
  }): Promise<MachineAccessVerification> {
    // The daemon owner's token already authorizes their own machine. Other
    // workspace members require the backend visibility/project check.
    if (
      !args.forceBackendVerification &&
      args.requesterUserId &&
      args.requesterUserId === this.userId
    ) {
      return { outcome: 'allowed' };
    }
    try {
      const access = await this.verifyRequesterMachineAccess({
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        requesterUserId: args.requesterUserId,
        localProjectId: args.localProjectId,
      });
      return access.allowed ? { outcome: 'allowed' } : { outcome: 'denied', reason: access.reason };
    } catch (error) {
      const message = formatErrorMessage(error);
      const cause = /unauthorized/i.test(message) ? ('auth' as const) : ('network' as const);
      this.logger.error(
        `[${args.sessionId}] Failed to verify machine access (${cause}): ${message}`
      );
      return { outcome: 'indeterminate', cause, error: message };
    }
  }

  private async verifyAutomationEditAccess(
    sessionId: SessionId,
    userId: string
  ): Promise<'yes' | 'no' | 'unknown'> {
    if (userId === this.userId) return 'yes';
    let localProjectId: string | undefined;
    try {
      const meta = (await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId)))
        ?.meta as SessionMeta | undefined;
      if (meta?.project?.kind === 'local') localProjectId = meta.project.localProjectId;
    } catch {
      return 'unknown';
    }
    const access = await this.verifyMachineAccess({
      sessionId,
      requesterUserId: userId,
      ...(localProjectId ? { localProjectId } : {}),
    });
    return access.outcome === 'allowed' ? 'yes' : access.outcome === 'denied' ? 'no' : 'unknown';
  }

  private async verifySessionMachineAccess(
    sessionId: SessionId,
    requesterUserId: string
  ): Promise<MachineAccessVerification> {
    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const meta = await sessionDoc.getMetaState();
    return await this.verifyMachineAccess({
      sessionId,
      requesterUserId,
      ...(meta?.project?.kind === 'local' ? { localProjectId: meta.project.localProjectId } : {}),
    });
  }

  // Single access choke point for prompt-handoff steer: both RPC arrival paths
  // (Loro Streams deps callback and local Machine RPC switch) route through here
  // so neither can bypass machine/local-project verification.
  /**
   * Best-effort withdrawal of a queued Agent input. Only the requesting Session's
   * own input that is still pending is canceled, with the same not-yet-started
   * guard dispatch respects; a dispatch already under way may still run it.
   */
  private async withdrawQueuedInput(args: {
    sessionId: SessionId;
    userTurnId: string;
    requesterSessionId: SessionId;
  }): Promise<SessionWithdrawInputResponse> {
    const response = (
      outcome: SessionWithdrawInputResponse['outcome'],
      error?: string
    ): SessionWithdrawInputResponse => ({
      type: 'session/withdraw-input_response',
      sessionId: args.sessionId,
      userTurnId: args.userTurnId,
      outcome,
      ...(error ? { error } : {}),
    });
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(args.sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      const input = await backend.history.readTurn(args.userTurnId);
      if (input.state !== 'ready' || input.turn.role !== 'user') return response('not_found');
      const author = readMessageAuthor(input.turn.author);
      if (author?.kind !== 'agent' || author.sessionId !== args.requesterSessionId)
        return response('not_owner');
      // Idempotent for a retried withdrawal or replace: the input will not run.
      if (input.turn.status === 'canceled') return response('already_withdrawn');
      // Same guard as `onlyAwaitingStart`: pending or seen means no execution claimed it.
      if (input.turn.status !== 'pending' && input.turn.status !== 'seen')
        return response('already_started');
      const result = await backend.applyHistoryAction({
        kind: 'user-status',
        turnId: args.userTurnId,
        status: 'canceled',
        onlyAwaitingStart: true,
      });
      if (!result.matched) return response('already_started');
      this.sessionDispatchWatcher.discardRpcTurn(args.sessionId, args.userTurnId);
      return response('withdrawn');
    } catch (error) {
      return response('error', formatErrorMessage(error));
    }
  }

  private async steerSessionWithAccessCheck(
    signed: Parameters<SessionExecutionService['steerSession']>[0],
    executionRequesterUserId = signed.userId
  ): ReturnType<SessionExecutionService['steerSession']> {
    const args = { ...signed, userId: executionRequesterUserId };
    const access = await this.verifySessionMachineAccess(args.sessionId, args.userId);
    if (access.outcome !== 'allowed') {
      return {
        type: 'session/steer_response',
        sessionId: args.sessionId,
        userTurnId: args.userTurnId,
        applied: false,
        disposition: 'error',
        error: `Steer access verification ${access.outcome}`,
      };
    }
    return await this.executionService.steerSession(args);
  }

  private async controlSessionGoalWithAccessCheck(
    signed: {
      sessionId: SessionId;
      action: SessionGoalAction;
      objective?: string;
      userId: string;
    },
    executionRequesterUserId = signed.userId
  ): Promise<SessionGoalResponse> {
    const args = { ...signed, userId: executionRequesterUserId };
    const access = await this.verifySessionMachineAccess(args.sessionId, args.userId);
    if (access.outcome !== 'allowed') {
      return {
        type: 'session/goal_response',
        sessionId: args.sessionId,
        action: args.action,
        accepted: false,
        disposition: 'error',
        error: `Goal access verification ${access.outcome}`,
      };
    }
    // Goal turns commit with the requester's identity, exactly like the turns a
    // user message would start.
    const user = await this.sessionUserResolver.resolve(args.userId);
    return await this.executionService.controlSessionGoal({
      sessionId: args.sessionId,
      action: args.action,
      ...(args.objective ? { objective: args.objective } : {}),
      userId: args.userId,
      userName: user.name,
      userEmail: user.email,
    });
  }

  async stopDeclaredWorkflowSession(sessionId: SessionId, turnId: string) {
    const result = await this.executionService.cancelSession(
      {
        type: 'session/cancel',
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        sessionId,
        turnId,
      },
      { pendingInput: 'preserve', prePromptSession: 'discard' }
    );
    if (!result.success) throw Error(result.error ?? 'Session stop failed');
  }
  async forkDeclaredWorkflowSession(
    sourceSessionId: SessionId,
    sourceTurnId: string,
    principal: string,
    authorize: () => Promise<void>
  ) {
    const targetSessionId = crypto.randomUUID() as SessionId;
    const reply = await this.sessionForkService.fork({
      sourceSessionId,
      sourceTurnId,
      targetSessionId,
      requestedByUserId: principal,
      executionRequesterUserId: principal,
      authorizeWorkflow: authorize,
      targetContext: { kind: 'shared' },
    });
    if (
      !reply.success ||
      reply.targetSessionId !== targetSessionId ||
      reply.disposition === 'confirmation-required' ||
      reply.disposition === 'failed'
    )
      throw Error(reply.error?.message ?? 'Workflow fork unavailable');
    return targetSessionId;
  }
  private async forkSessionWithAccessCheck(args: SessionForkSpec): Promise<SessionForkResponse> {
    const access = await this.verifySessionMachineAccess(
      args.sourceSessionId,
      args.requestedByUserId
    );
    if (access.outcome !== 'allowed') {
      return sessionForkFailure(
        args,
        'MACHINE_ACCESS_DENIED',
        `Fork access verification ${access.outcome}.`
      );
    }
    return await this.sessionForkService.fork(args);
  }

  private async generateSessionTitleWithAccessCheck(
    args: SessionGenerateTitleSpec,
    executionRequesterUserId?: string,
    options?: { signal?: AbortSignal }
  ): Promise<SessionGenerateTitleResponse> {
    const requesterUserId = executionRequesterUserId ?? args.requestedByUserId;
    const access = await this.verifySessionMachineAccess(args.sessionId, requesterUserId);
    if (access.outcome !== 'allowed') {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'MACHINE_ACCESS_DENIED',
        `Title generation access verification ${access.outcome}.`
      );
    }

    const roomId = getSessionRoomId(args.sessionId);
    const metaRecord = await this.workspaceDocument.repo.getDocMeta(roomId);
    if (!metaRecord || isLoroRepoDocDeleted(metaRecord)) {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'SESSION_NOT_FOUND',
        'Session was not found.'
      );
    }
    const meta = metaRecord.meta as SessionMeta | undefined;
    if (!meta) {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'SESSION_NOT_FOUND',
        'Session metadata is unavailable.'
      );
    }
    if (meta.machineId !== this.machineId) {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'MACHINE_ACCESS_DENIED',
        'Session belongs to another machine.'
      );
    }
    if (meta.isArchived) {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'SESSION_ARCHIVED',
        'Archived sessions cannot regenerate titles.'
      );
    }

    const resolvedProvider = await this.resolveIsolatedTitleProvider(meta);
    if (!resolvedProvider.ok) {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'PROVIDER_UNAVAILABLE',
        resolvedProvider.message
      );
    }

    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(args.sessionId, {
      ...(meta.historyBackend ? { historyBackend: meta.historyBackend } : {}),
    });
    const backend = await this.getSessionBackend(sessionDoc);
    const recentEntries = await backend.readHistorySelection(selectRecentTitleHistoryPositions);
    const historyDigest = buildRecentTitleHistoryDigest(recentEntries);
    if (!historyDigest) {
      return sessionGenerateTitleFailure(
        args.sessionId,
        'EMPTY_HISTORY',
        'Not enough conversation history to generate a title.'
      );
    }

    const result = await generateTitleFromHistoryIsolated({
      ...resolvedProvider.launch,
      historyDigest,
      logger: this.logger,
      signal: options?.signal,
    });
    if (!result.success) {
      return sessionGenerateTitleFailure(args.sessionId, result.code, result.message);
    }
    return {
      type: 'session/generate-title_response',
      sessionId: args.sessionId,
      success: true,
      title: result.title,
    };
  }

  private async editAndResendSessionWithAccessCheck(
    args: SessionEditAndResendInput
  ): Promise<SessionEditAndResendResponse> {
    const access = await this.verifySessionMachineAccess(args.sessionId, args.requestedByUserId);
    if (access.outcome !== 'allowed') {
      return sessionEditAndResendFailure(
        args,
        'MACHINE_ACCESS_DENIED',
        `Edit and resend access verification ${access.outcome}.`
      );
    }
    return await this.sessionEditAndResendService.editAndResend(args);
  }

  private async materializeOperationTarget(
    operation: StoredLodyOperation,
    item: Extract<LodyOperationItemResult, { status: 'active' }>,
    index: number
  ): Promise<void> {
    const root = operation.canonicalCommand;
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw new Error(`Operation ${operation.operationId} has an invalid recovery Command.`);
    }
    const rootRecord = root as Record<string, unknown>;
    const selected = operation.kind.endsWith('_many')
      ? Array.isArray(rootRecord.items)
        ? rootRecord.items[index]
        : undefined
      : rootRecord;
    if (!selected || typeof selected !== 'object' || Array.isArray(selected)) {
      throw new Error(`Operation ${operation.operationId} item ${index} has no recovery input.`);
    }
    const command = selected as Record<string, unknown>;
    const prompt = typeof command.prompt === 'string' ? command.prompt : undefined;
    if (prompt === undefined || (!prompt && !operation.targetInputAttachments?.[index]?.length)) {
      throw new Error(`Operation ${operation.operationId} item ${index} has no prompt.`);
    }

    const auth: AuthContext = getSessionCommandEnvironment()?.auth ?? {
      token: this.token,
      userId: this.userId,
      userName: this.userId,
      userEmail: buildMissingEmail('lody', this.userId),
      machineId: this.machineId,
      machineName: this.machineName,
    };
    const workspace = await resolveWorkspaceOrThrow(auth, this.workspaceId);
    const requesterRecord = await this.workspaceDocument.repo.getDocMeta(
      getSessionRoomId(operation.requesterSessionId)
    );
    if (!requesterRecord?.meta || isLoroRepoDocDeleted(requesterRecord)) {
      throw new Error(`Requester Session not found: ${operation.requesterSessionId}`);
    }
    const requester = requesterRecord.meta as SessionMeta;
    const delegatedRequester = operation.frozenContinuationConfig.sourceTurnId
      ? ({ userId: operation.requesterUserId, author: operation.author } as const)
      : undefined;

    if (operation.kind === 'session_create' || operation.kind === 'session_create_many') {
      const runConfig: AgentRunConfigSelection = {
        ...(typeof command.modelId === 'string' ? { modelId: command.modelId } : {}),
        ...(typeof command.reasoningEffort === 'string'
          ? { reasoningEffort: command.reasoningEffort }
          : {}),
        ...(typeof command.fastMode === 'boolean' ? { fastMode: command.fastMode } : {}),
        ...(typeof command.planMode === 'boolean' ? { planMode: command.planMode } : {}),
      };
      const frozenTargetDispatchConfig =
        operation.frozenContinuationConfig.targetDispatchConfigs?.[index];
      const frozenInputConfig = operation.frozenContinuationConfig.inputConfig;
      const dispatchConfig =
        frozenTargetDispatchConfig ??
        ({
          mcpServerIds: [],
          frozenInheritedInputConfig: frozenInputConfig,
          inheritSessionDefaults: false,
          ...(hasAgentRunConfigSelection(runConfig) ? { runConfig } : {}),
        } satisfies ResolvedTurnDispatchConfig);
      const options: CreateOptions = {
        workspace: this.workspaceId,
        currentSessionId: operation.requesterSessionId,
        workspaceMetaPrewriteSatisfied: true,
        ...(delegatedRequester
          ? { delegatedRequester }
          : {
              requesterUserId: operation.requesterUserId,
              sessionOwnerUserId: requester.userId,
            }),
        defaultMachineId: requester.machineId,
        sessionId: item.target.sessionId,
        inputAttachments: operation.targetInputAttachments?.[index],
        userTurnId: item.target.userTurnId,
        agentRoleSnapshot: operation.targetRoleSnapshots?.[index] ?? undefined,
        chainDepth: operation.initiatorChainDepth + 1,
        bypassSessionQuota: shouldBypassSessionQuota(operation.kind),
      };
      if (typeof command.machineId === 'string') options.machine = command.machineId;
      if (typeof command.agentConfigId === 'string') options.agentConfig = command.agentConfigId;
      if (typeof command.title === 'string') options.title = command.title;
      if (typeof command.agentRoleId === 'string') options.agentRoleId = command.agentRoleId;
      if (typeof command.agentRoleRevision === 'number') {
        options.agentRoleRevision = command.agentRoleRevision;
      }
      // Operations accepted before the split stored a composed `prompt` and no
      // prefix; replaying them unchanged keeps their execution text.
      if (typeof command.agentRolePromptPrefix === 'string') {
        options.agentRolePromptPrefix = command.agentRolePromptPrefix;
      }
      if (typeof command.useCurrentSessionAsParent === 'boolean') {
        options.useCurrentSessionAsParent = command.useCurrentSessionAsParent;
      }
      if (command.standalone === true) {
        options.conversationPlacement = { kind: 'standalone' };
      } else if (typeof command.parentConversationId === 'string') {
        options.conversationPlacement = {
          kind: 'subconversation',
          parentConversationId: command.parentConversationId as SessionId,
        };
      } else if (command.parentConversationId === null) {
        options.conversationPlacement = { kind: 'standalone' };
      }
      const workContext = command.workContext;
      if (workContext && typeof workContext === 'object' && !Array.isArray(workContext)) {
        const context = workContext as Record<string, unknown>;
        if (context.kind === 'github' && typeof context.repo === 'string') {
          options.repo = context.repo;
        } else if (context.kind === 'local' && typeof context.projectId === 'string') {
          options.localProject = context.projectId;
          if (typeof context.worktree === 'boolean') options.worktree = context.worktree;
        }
        if (typeof context.branch === 'string') options.branch = context.branch;
      }
      await createSessionResult(auth, workspace, this.workspaceDocument, prompt, options, {
        ...dispatchConfig,
        mcpServerIds: dispatchConfig.mcpServerIds ?? [],
      });
      return;
    }

    await sendSessionChatResult(
      auth,
      workspace,
      this.workspaceDocument,
      item.target.sessionId,
      prompt,
      operation.frozenContinuationConfig.targetDispatchConfigs?.[index] ?? { mcpServerIds: [] },
      undefined,
      delegatedRequester ? undefined : operation.requesterUserId,
      {
        userTurnId: item.target.userTurnId,
        chainDepth: operation.initiatorChainDepth + 1,
        bypassSessionQuota: shouldBypassSessionQuota(operation.kind),
      },
      delegatedRequester,
      { attachments: operation.targetInputAttachments?.[index] }
    );
  }

  constructor(
    sessionManager: SessionManager,
    protected workspaceDocument: LoroDocumentManager,
    logger: Logger,
    config: MessageHandlerConfig
  ) {
    this.sessionManager = sessionManager;
    this.pluginRpc = config.pluginRpc;
    sessionManager.capturePluginToolTurn = (sid) => {
      const turn = this.cleanedUp ? undefined : this.executionService?.capturePluginToolTurn(sid);
      if (!turn) return undefined;
      return {
        ...turn,
        executeHostCall: (call, signal) => this.executeLivePluginTool(sid, turn, call, signal),
      };
    };
    this.sorbetCredentials = config.sorbetCredentials;
    this.refreshSorbetStoreMirror = config.refreshSorbetStoreMirror;
    this.encryptedAttachments = config.encryptedWorkspace === true;
    this.logger = logger.child({
      workspaceName: config.workspaceSlug || config.workspaceId,
    });
    this.token = config.token;
    this.userId = config.userId;
    this.workspaceId = config.workspaceId;
    this.workspaceSlug = config.workspaceSlug;
    this.machineName = config.machineName;
    this.cliVersion = config.cliVersion;
    this.machineId = config.machineId as MachineId;
    this.pluginTurnEvents = new PluginTurnEvents(
      workspaceDocument,
      this.workspaceId,
      this.machineId,
      this.userId,
      (id) => this.logger.warn(`[${id}] Plugin turn event unavailable`)
    );
    this.tonboHold = config.tonboHold ?? noopTonboHoldHandle;
    this.sessionActivePresence = new SessionActivePresenceControllerLegacy(
      this.workspaceDocument,
      this.machineId,
      this.logger,
      {
        tonboHold: this.tonboHold,
        workspaceId: this.workspaceId,
      }
    );
    this.supportRegistryAgentTypes = config.supportRegistryAgentTypes ?? [];
    this.closeSessionTerminals = config.closeSessionTerminals;
    this.hasSessionTerminals = config.hasSessionTerminals;
    this.readHostedPresenceStates = config.readHostedPresenceStates;
    this.cleanupLocalProjectWorktreeSetupIfUnreferenced =
      config.cleanupLocalProjectWorktreeSetupIfUnreferenced;
    this.onFatalAuthFailure = config.onFatalAuthFailure;
    this.localWorkspaceCatalog = config.localWorkspaceCatalog ?? makeLocalWorkspaceCatalog();
    this.onProcessLifecycleAction = config.onProcessLifecycleAction;
    this.isMachineIdentityRestoreIdle = config.isMachineIdentityRestoreIdle;
    this.sealMachineIdentityRestore = config.sealMachineIdentityRestore;
    this.readWorkspaceAccess = config.readWorkspaceAccess;
    this.prepareManagedUpgrade = config.prepareManagedUpgrade;
    this.hostsEncryptedWorkspace = config.hostsEncryptedWorkspace;
    this.baseMachineLifecycleCapability = config.encryptedWorkspace
      ? {
          launchMode: config.machineLifecycleCapability?.launchMode ?? 'unknown',
          canRemoteRestart: false,
          canRemoteUpgrade: false,
          reason: 'unsupported_install',
        }
      : (config.machineLifecycleCapability ?? {
          launchMode: 'foreground',
          canRemoteRestart: false,
          canRemoteUpgrade: false,
          reason: 'not_daemon',
        });
    this.logger.debug(
      `[machine-lifecycle] launchMode=${this.machineLifecycleCapability.launchMode} canRestart=${this.machineLifecycleCapability.canRemoteRestart} canUpgrade=${this.machineLifecycleCapability.canRemoteUpgrade}`
    );
    this.cloudPort = config.cloudPort;
    this.notificationService = this.cloudPort.notifications;
    this.liveActivitySyncCoordinator = new LiveActivitySyncCoordinator({
      buildSummary: (userId, previousItems) => this.buildLiveActivitySummary(userId, previousItems),
      sendSummary: async (userId, summary) => {
        if (!this.notificationService) {
          return { sent: false, reason: 'notifications_disabled' };
        }
        return await this.notificationService.syncLiveActivitySummary({
          workspaceId: this.workspaceId,
          userId,
          ...summary,
        });
      },
      onError: (userId, error) => {
        this.logger.debug(
          `[live-activity] Failed to sync summary for user ${userId}: ${formatErrorMessage(error)}`
        );
      },
    });
    this.usageTrackingService = this.cloudPort.usage;
    this.localProjectControlService = new LocalProjectControlService(this.logger);
    this.codeCollabV2DiffStore = new CodeCollabV2DiffStore(this.workspaceId);
    const workspaceGitService = new WorkspaceGitService({
      logger: this.logger,
      workspaceDocument: this.workspaceDocument,
    });
    this.codeCollabV2Service = new CodeCollabV2Service({
      observeWorkspaceGit: async ({ ownerSessionId, workspaceRoot }) => {
        await workspaceGitService.syncLocalWorkspace(ownerSessionId, workspaceRoot);
      },
      resolveWorkspace: this.resolveCodeCollabV2Workspace,
      diffStore: this.codeCollabV2DiffStore,
      workspaceId: this.workspaceId,
      workspaceWatchCoordinator: config.workspaceWatchCoordinator,
      publishFileIndex: async (state) => {
        state.signal?.throwIfAborted();
        if (state.persistAllChangesDiffStats) {
          try {
            await workspaceGitService.publishDiffStats(state);
          } catch (error) {
            this.logger.debug(
              `[code-collab-v2] Failed to persist All Changes diffStats ownerSessionId=${
                state.ownerSessionId
              }: ${formatErrorMessage(error)}`
            );
          }
        }
      },
    });
    this.filePreviewService = new FilePreviewService({
      canDownloadLargeFiles: this.canDownloadLargeFiles,
      onDiagnostic: (event) => this.logger.debug(`[file-preview] ${JSON.stringify(event)}`),
      resolveLocalWorkspace: this.resolveLocalFilePreviewWorkspace,
      resolveWorkspace: this.resolveFilePreviewWorkspace,
    });
    this.diffBlobStoreReader = new CodeCollabV2DiffStore(this.workspaceId, { readOnly: true });
    this.diffBlobReader = new CodeCollabV2Service({
      diffStore: this.diffBlobStoreReader,
      readOnly: true,
      resolveWorkspace: this.resolveEncryptedCodeCollabV2Workspace,
      getPublishedDiffGeneration: (ownerSessionId, fileKey) =>
        this.codeCollabV2Service.getPublishedDiffGeneration(ownerSessionId, fileKey),
      searchCache: this.codeCollabV2Service.getSharedSearchCache(),
    });
    if (config.encryptedWorkspace) {
      this.encryptedCodeCollabReader = this.diffBlobReader;
      this.encryptedFileReader = new FilePreviewService({
        allowGitDiscovery: false,
        canDownloadLargeFiles: this.canDownloadLargeFiles,
        resolveWorkspace: (sessionId, rootId) =>
          this.resolveEncryptedCodeCollabV2Workspace(sessionId, { rootId }),
        resolveLocalWorkspace: (sessionId, rootId) =>
          this.resolveEncryptedCodeCollabV2Workspace(sessionId, { rootId }),
      });
    }
    this.sessionManager.setRequestPermissionHandler(
      (sessionId, requestId, request, agentClient, signal) =>
        this.handleAgentPermissionRequest(
          sessionId,
          requestId,
          request,
          agentClient?.currentModel,
          agentClient,
          signal
        )
    );
    this.turnPostProcessingService = new TurnPostProcessingService({
      logger: this.logger,
      workspaceDocument: this.workspaceDocument,
      workspaceId: this.workspaceId,
      prAssociation: this.cloudPort.prAssociation,
    });
    this.encryptedExecution = config.encryptedWorkspace ? config.encryptedExecution : undefined;
    this.executionService = new SessionExecutionService({
      readMemoryBootstrap: (binding, requesterUserId) =>
        this.memoryRepos.readBootstrapContext(binding, requesterUserId),
      listBotConnectedChannels: (botId) =>
        this.botRuntime.getTriggers()?.listConnectedChannels(botId) ?? [],
      encryptedExecution: this.encryptedExecution,
      encryptedWorkspace: config.encryptedWorkspace,
      ...(this.cloudPort.ensureCloudMachineAwake
        ? { ensureCloudMachineAwake: this.cloudPort.ensureCloudMachineAwake }
        : {}),
      logger: this.logger,
      sessionManager: this.sessionManager,
      workspaceDocument: this.workspaceDocument,
      machineId: this.machineId,
      userId: this.userId,
      workspaceId: this.workspaceId,
      preferredBaseBranch: this.preferredBaseBranch,
      tonboHold: this.tonboHold,
      touchSession: (sessionId) => this.touchSession(sessionId),
      holdSessionActivePresence: (sessionId, phase) =>
        this.sessionActivePresence.native.hold(sessionId, phase),
      clearSessionActivePresence: (sessionId) => this.clearSessionActivePresence(sessionId),
      outOfTurnPresence: this.sessionActivePresence.native,
      setSessionActivePresencePhase: (sessionId, phase, detail) =>
        this.setSessionActivePresencePhase(sessionId, phase, detail),
      beginACPReplaySuppression: (sessionId) => this.beginACPReplaySuppression(sessionId),
      endACPReplaySuppression: (sessionId) => this.endACPReplaySuppression(sessionId),
      beginConversationTurn: (sessionId, userTurnId, gateContext) =>
        this.beginConversationTurn(sessionId, userTurnId, gateContext),
      activateConversationTurnForACPUpdates: (sessionId, turnId) =>
        this.activateConversationTurnForACPUpdates(sessionId, turnId),
      clearConversationTurn: (sessionId, turnId) =>
        this.clearConversationTurnIfMatches(sessionId, turnId),
      clearActiveTurnId: (sessionId, turnId) => this.clearActiveTurnIdIfMatches(sessionId, turnId),
      hasPromptEventsForTurn: (sessionId, turnId) => this.hasPromptEventsForTurn(sessionId, turnId),
      observePromptContentForTurn: (sessionId, turnId) =>
        this.observePromptContentForTurn(sessionId, turnId),
      buildAcpPromptBlocks: async (args) => await this.buildAcpPromptBlocks(args),
      applyAcpModeAndModel: async (session, acpConfig, context) =>
        await this.applyAcpModeAndModel(
          session as {
            sessionId: SessionId;
            acpSessionId: ACPSessionId | null;
            agentClient: AgentClient | null;
            getAgentIdentity?: () => { agentConfigId?: AgentConfigId };
          },
          acpConfig,
          context
        ),
      createAssistantEntryForTurn: async (sessionId, sessionDoc, turnId, modelInfo, userTurnId) =>
        await this.createAssistantEntryForTurn(
          sessionId,
          sessionDoc,
          turnId,
          modelInfo,
          userTurnId
        ),
      syncSessionBranchName: (sessionId, session, signal) =>
        workspaceGitService.syncSession(sessionId, session, signal),
      turnFinalization: {
        onRecoveredTurnFinished: (...args) => this.publishFinishedPluginTurn(...args),
        finalizeACPState: async (sessionId, turnId, stopReason) =>
          await this.finalizeACPState(sessionId, turnId, stopReason),
        persistCodeCollabTurnDiffs: async (sessionId, turnId, signal) =>
          await this.persistCodeCollabTurnDiffs(sessionId, turnId, signal),
        flushSessionUsage: async (sessionId) => await this.flushSessionUsage(sessionId),
        refreshCodeCollabSharedState: async (sessionId, signal) => {
          await this.codeCollabV2Service.refreshSharedStateAfterTurn({ sessionId, signal });
        },
        detectAndAssociatePR: async (ctx) =>
          await this.turnPostProcessingService.detectAndAssociatePR(ctx),
        syncWorkspaceGitState: async (sessionId, session, signal) =>
          await this.turnPostProcessingService.syncWorkspaceGitState(sessionId, session, signal),
        onTurnOutcome: async (fact) => {
          if (this.deletedSessionIds.has(fact.sessionId)) {
            if (fact.scope.recipientId) {
              void this.syncLiveActivitySummary(fact.scope.recipientId);
            }
            return;
          }
          if (this.botRuntime.getTriggers() || this.botRuntime.getCollabRequests()) {
            const outcomeMetaRow = await this.workspaceDocument.repo
              .getDocMeta(getSessionRoomId(fact.sessionId))
              .catch(() => undefined);
            const outcomeMeta =
              outcomeMetaRow && !isLoroRepoDocDeleted(outcomeMetaRow)
                ? (outcomeMetaRow.meta as SessionMeta | undefined)
                : undefined;
            if (isBotBackgroundContextSession(outcomeMeta)) {
              await this.botRuntime.onTurnOutcome({
                sessionId: fact.sessionId,
                turnId: fact.turnId,
                assistantTurnId: fact.assistantTurnId,
                originTurnIds: fact.originTurnIds,
                outcomeKind: fact.outcome.kind,
                errorMessage:
                  'message' in fact.outcome && typeof fact.outcome.message === 'string'
                    ? fact.outcome.message
                    : undefined,
              });
            }
          }
          const attention = projectTurnAttention(fact);
          if (!attention) {
            if (fact.scope.recipientId) {
              void this.syncLiveActivitySummary(fact.scope.recipientId);
            }
            return;
          }
          const { scope, source, outcome } = attention;
          const presentation = await this.buildNotificationPresentation(
            source.sessionId,
            source.originTurnIds ?? [source.turnId],
            fact.assistantTurnId
          );
          // Independent channels: a local projection failure cannot block mobile,
          // and cloud latency/failure cannot prevent desktop publication.
          const attempts = await Promise.allSettled([
            (async () => {
              const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(
                source.sessionId
              );
              if (this.deletedSessionIds.has(source.sessionId)) return;
              await sessionDoc.publishTerminalNotification({
                id: crypto.randomUUID(),
                recipientId: scope.recipientId,
                turnId: source.turnId,
                outcome,
                presentation,
                createdAt: getServerNow(),
              });
            })(),
            this.notifyTurnOutcome(
              source.sessionId,
              scope.recipientId,
              source.turnId,
              outcome,
              presentation
            ),
          ]);
          for (const attempt of attempts) {
            if (attempt.status === 'rejected')
              this.logger.debug(
                `[${source.sessionId}] Notification attempt failed: ${formatErrorMessage(attempt.reason)}`
              );
          }
        },
      },
      awaitTurnHistoryGate: (sessionId) => this.awaitTurnHistoryGate(sessionId),
      recordChatFailure: async (sessionDoc, reason, message, code, meta) =>
        await this.recordChatFailure(sessionDoc, reason, message, code, meta),
      recordSessionStopFailure: async (sessionId, turnId, failure) =>
        await this.recordAgentWarning(
          sessionId,
          {
            message: failure.message,
            source: {
              cancel: 'sessionCancelFailed',
              timeout: 'sessionStopTimedOut',
              terminate: 'sessionTerminationFailed',
            }[failure.phase],
          },
          { noticeId: `session-stop-failure-${turnId}-${failure.phase}` }
        ),
      recordNativeWorkInterrupted: async (sessionId, turnId) => {
        if (
          this.deletedSessionIds.has(sessionId) ||
          this.sessionManager.isArchiveInFlight(sessionId)
        )
          return;
        await this.recordAgentWarning(
          sessionId,
          {
            message: 'The agent process ended while it still reported background work.',
            source: 'nativeWorkInterrupted',
          },
          { noticeId: `native-work-interrupted-${turnId}` }
        );
      },
      recordTurnCancelledByAgent: async (sessionId, turnId) => {
        if (
          this.deletedSessionIds.has(sessionId) ||
          this.sessionManager.isArchiveInFlight(sessionId)
        )
          return;
        await this.recordAgentWarning(
          sessionId,
          {
            message: 'The agent stopped before finishing this turn.',
            source: 'turnCancelledByAgent',
          },
          { noticeId: `turn-cancelled-by-agent:${turnId}` }
        );
      },
      botTurnController: this.botTurnController,
      recordBotSilentTurnWarning: async (sessionId, turnId, continuations) => {
        if (
          this.deletedSessionIds.has(sessionId) ||
          this.sessionManager.isArchiveInFlight(sessionId)
        )
          return;
        await this.recordAgentWarning(
          sessionId,
          {
            message: `Bot ended the turn without sending a visible reply or calling lody_bot_stop after ${continuations} reminder(s).`,
            source: 'botSilentTurn',
          },
          { noticeId: `bot-silent-turn:${turnId}` }
        );
      },
      maybeGenerateAndStoreSessionTitle: async (
        sessionId,
        cliType,
        agentType,
        prompt,
        env,
        customAcp,
        runtimeOverrides
      ) =>
        await this.maybeGenerateAndStoreSessionTitle(
          sessionId,
          cliType,
          agentType,
          prompt,
          env,
          customAcp,
          runtimeOverrides
        ),
      processMessageQueue: async (sessionId) => await this.processMessageQueue(sessionId),
      syncLiveActivitySummary: async (userId) => {
        await this.syncLiveActivitySummary(userId);
      },
      collectMachineResources: async () => await this.collectMachineResources(),
      getMachineLifecycleCapability: () => this.machineLifecycleCapability,
      fetchAcpCapabilities: async (cliType, agentType, env, customAcp, runtimeOverrides, options) =>
        await this.fetchAcpCapabilities(
          cliType,
          agentType,
          env,
          customAcp,
          runtimeOverrides,
          options
        ),
      resolveAcpCapabilitySourceVersion: async (input) =>
        await resolveExpectedAcpCapabilitySourceVersion(input),
      evictForMemoryPressure: async (excludeSessionId) =>
        await this.evictForMemoryPressureFn(excludeSessionId),
    });
    this.providerSetupManager = new ProviderSetupManager({
      repo: this.workspaceDocument.repo,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      execution: this.executionService,
      sync: this.workspaceDocument,
      logger: this.logger,
    });
    this.machineFlockCommandWatcher = new MachineFlockCommandWatcher({
      repo: this.workspaceDocument.repo,
      docId: this.getMachineFlockDocIdForMachine(),
      logContext: this.getMachineFlockLogContext(),
      waitForRemoteAuthority: this.cloudPort.kind !== 'local',
      logger: this.logger,
      onEvents: (events, { authoritative }) =>
        this.rescanMachineCommands(getMachineCommandEventImpact(events), authoritative),
      onReady: () => this.rescanMachineCommands(),
    });
    this.worktreeGc = new WorktreeGarbageCollector({
      reposDir: path.join(getLodyDataDir(), 'repos'),
      chatsDir: path.join(getLodyDataDir(), 'chats'),
      logger: this.logger,
      // Local mode has no remote to lag behind; in cloud mode the first full
      // metadata sync is what separates "deleted" from "not seen yet".
      hasCompleteMetadata: () =>
        this.cloudPort.kind === 'local' || this.workspaceDocument.hasCompletedInitialMetaSync(),
      readOwnerState: (sessionId) => this.readWorktreeOwnerState(sessionId),
      isRuntimeActive: (sessionId, worktreePath) =>
        this.isWorktreeRuntimeActive(sessionId, worktreePath),
      now: () => getServerNow(),
      runCleanupScript: (input) => this.runArchivedWorktreeCleanupScript(input),
      reclaimBusyReason: async () =>
        resolveReclaimBusyReason({
          activeTurns: Math.max(activeMachineTurnCount(), this.getActiveTurnCount()),
          memoryPressure: await this.readMemoryPressureReasonFn().catch(() => null),
        }),
      archiveProjectGroup: (input) =>
        archiveProjectGroup({
          ...input,
          machineId: this.machineId,
          workspaceDocument: this.workspaceDocument,
          logger: this.logger,
          resolveLocalRoot: (id) => this.sessionManager.resolveLocalProjectRootPath(id),
          allowManagedClone: this.cloudPort.githubTokens !== null,
          cleanup: (cleanupInput) => this.runArchivedWorktreeCleanupScript(cleanupInput),
        }),
      // Restore reattaches by `branchName`; a branch renamed in a terminal is
      // only known to git, so the name archiving reports is written back.
      recordWorktreeBranch: async (sessionId, branchName) => {
        await this.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId), {
          branchName,
        } as Partial<SessionMeta>);
      },
    });
    this.previewService = new PreviewService({
      logger: this.logger,
      workspaceDocument: this.workspaceDocument,
      machineId: this.machineId,
      workspaceId: this.workspaceId,
      userId: this.userId,
      runtimeBaseUrl: this.cloudPort.runtimeArtifacts.baseUrl,
      remotePreview: this.cloudPort.remotePreview,
      verifySessionAccess: async ({ sessionId, requesterUserId, localProjectId }) => {
        let scope: readonly string[] = [];
        try {
          scope = await this.resolveSessionExecutionScope(sessionId);
        } catch {
          return {
            allowed: false,
            message: 'Unable to verify session access for preview.',
          };
        }
        const targets: readonly (string | undefined)[] =
          scope.length > 0 || localProjectId
            ? [...new Set([...scope, ...(localProjectId ? [localProjectId] : [])])]
            : [undefined];
        for (const targetProjectId of targets) {
          const access = await this.verifyMachineAccess({
            sessionId,
            requesterUserId,
            ...(targetProjectId ? { localProjectId: targetProjectId } : {}),
          });
          if (access.outcome !== 'allowed') {
            return {
              allowed: false,
              message:
                access.outcome === 'denied'
                  ? 'You do not have access to this machine or project preview.'
                  : 'Unable to verify session access for preview.',
            };
          }
        }
        return { allowed: true };
      },
    });
    const devicePreviewOptions = {
      iceServers: this.cloudPort.remotePreview?.simulatorIceServers
        ? async (sessionId: string) => {
            const record = await this.workspaceDocument.repo.getDocMeta(
              getSessionRoomId(sessionId as SessionId)
            );
            if (
              !record?.meta ||
              isLoroRepoDocDeleted(record) ||
              record.meta.isArchived ||
              record.meta.machineId !== this.machineId ||
              typeof record.meta.userId !== 'string' ||
              !record.meta.userId
            )
              throw new Error('Simulator session access denied.');
            const provider = this.cloudPort.remotePreview?.simulatorIceServers;
            if (!provider) throw new Error('Simulator relay is unavailable.');
            return provider({
              workspaceId: this.workspaceId,
              machineId: this.machineId,
              requesterUserId: record.meta.userId,
              localProjectId:
                typeof record.meta.localProjectId === 'string'
                  ? record.meta.localProjectId
                  : undefined,
            });
          }
        : undefined,
      workspaceId: this.workspaceId,
      logger: this.logger,
      runtimeBaseUrl: this.cloudPort.runtimeArtifacts.baseUrl ?? '',
      authorize: async (request: { sessionId: string; requestedByUserId: string }) => {
        const record = await this.workspaceDocument.repo.getDocMeta(
          getSessionRoomId(request.sessionId as SessionId)
        );
        if (
          !record?.meta ||
          isLoroRepoDocDeleted(record) ||
          record.meta.isArchived ||
          record.meta.machineId !== this.machineId ||
          (!this.encryptedExecution && record.meta.userId !== request.requestedByUserId)
        ) {
          throw new Error('Simulator session access denied.');
        }
        const parentSessionId = record.meta.parentSessionId;
        if (parentSessionId === undefined || parentSessionId === null) return request.sessionId;
        if (typeof parentSessionId !== 'string' || !parentSessionId) {
          throw new Error('Invalid simulator parent session.');
        }
        const parent = await this.workspaceDocument.repo.getDocMeta(
          getSessionRoomId(parentSessionId as SessionId)
        );
        if (
          !parent?.meta ||
          isLoroRepoDocDeleted(parent) ||
          parent.meta.isArchived ||
          parent.meta.parentSessionId ||
          parent.meta.machineId !== this.machineId ||
          (!this.encryptedExecution && parent.meta.userId !== request.requestedByUserId)
        ) {
          throw new Error('Simulator parent session access denied.');
        }
        return parentSessionId;
      },
    };
    this.iosSimulatorService = new IosSimulatorService({
      ...devicePreviewOptions,
      onAgentPreviewStarted: async (sessionId, operationId) => {
        await this.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId as SessionId), {
          iosSimulatorPreviewRequestId: operationId,
        } satisfies Partial<SessionMeta>);
      },
    });
    this.androidEmulatorService = new AndroidEmulatorService({
      ...devicePreviewOptions,
      onAgentPreviewStarted: async (sessionId, operationId) => {
        await this.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId as SessionId), {
          androidEmulatorPreviewRequestId: operationId,
        } satisfies Partial<SessionMeta>);
      },
    });
    if (!config.encryptedWorkspace && process.env.LODY_CODE_COLLAB_V3_STREAMS_READ === '1') {
      this.collabReads = new CodeCollabV3Reader({
        now: getServerNow,
        writer: this.codeCollabV2Service,
        diffStore: this.diffBlobStoreReader,
        resolveWorkspace: this.resolveEncryptedCodeCollabV2Workspace,
        canDownloadLargeFiles: this.canDownloadLargeFiles,
      });
    }
    const streamsTokens = config.encryptedWorkspace ? null : this.cloudPort.streamsTokens;
    if (streamsTokens || config.encryptedWorkspace) {
      const cliHttpFetch = getCliHttpFetch({ logger: this.logger });
      const rpcConnectTimeoutMs = readTimeoutEnv(
        'LODY_LORO_RPC_CONNECT_TIMEOUT_MS',
        DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS
      );
      this.logger.debug(
        `[rpc-server:${this.machineId}] using Loro Streams RPC connect timeout ${rpcConnectTimeoutMs}ms`
      );
      const streamsTokenProvider = streamsTokens?.createTokenProviderLegacy({
        workspaceId: this.workspaceId,
      });
      this.machineRpcTokenProvider = streamsTokenProvider ?? null;
      const streamsWebSocketEnabled = resolveCliLoroStreamsWebSocketEnabled(
        undefined,
        process.env.LODY_LORO_STREAMS_WS_ENABLED
      );
      const authCallback = streamsTokenProvider?.createAuthCallback();
      const jsonStreamClient = streamsTokenProvider
        ? createLoroStreamsJsonStreamClient({
            host: cliStreamsHost,
            bucketId: LORO_STREAMS_BUCKET_ID,
            getToken: async () => await streamsTokenProvider.getToken(),
            ...(authCallback ? { auth: authCallback } : {}),
            getBaseUrl: () =>
              streamsTokenProvider.getGatewayBaseUrl() ??
              this.machineRpcGatewayBaseUrl ??
              undefined,
            ...(streamsWebSocketEnabled
              ? {
                  webSocket: {
                    enabled: true,
                    authPoolKey: this.workspaceId,
                    ...(authCallback ? { auth: createLoroStreamsWebSocketAuth(authCallback) } : {}),
                  },
                }
              : {}),
            fetchImpl: cliHttpFetch,
            timeout: {
              connectTimeoutMs: rpcConnectTimeoutMs,
            },
          })
        : undefined;
      this.machineRpcJsonStreamClient = jsonStreamClient ?? null;
      const fileReader = this.encryptedFileReader ?? this.filePreviewService;
      const codeReader = this.encryptedCodeCollabReader ?? this.codeCollabV2Service;
      const authorize = this.cloudPort.access.authorizeCollabRead;
      const serveCollabRead =
        jsonStreamClient && this.collabReads && authorize
          ? createStreamsReadHost({
              workspaceId: this.workspaceId,
              machineId: this.machineId,
              userId: this.userId,
              now: getServerNow,
              reader: this.collabReads,
              authorize,
              active: () => !this.cleanedUp && this.machineAccessRegistrationEnabled,
              target: this.resolveV3ReadTarget,
            })
          : undefined;
      const queryServer = new LoroStreamsMachineRpcServer({
        serveCollabRead,
        logger: this.logger,
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        streamClient: jsonStreamClient,
        rpcVersion: LORO_STREAMS_RPC_VERSION,
        retentionSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
        now: getServerNow,
        historyRequestRejections: {
          get: (request) =>
            Effect.runPromise(
              getSessionHistoryRpcRejection(
                path.join(getLodyDataDir(), 'session-history-rpc-rejections.sqlite3'),
                request,
                getServerNow()
              )
            ),
          put: (request, rejection, retainUntil) =>
            Effect.runPromise(
              putSessionHistoryRpcRejection(
                path.join(getLodyDataDir(), 'session-history-rpc-rejections.sqlite3'),
                request,
                rejection,
                getServerNow(),
                retainUntil
              )
            ),
        },
        onFatalAuthFailure: (error) => this.onFatalAuthFailure?.(error),
        onMachineLifecycleResponseSettled: ({ response }) => {
          if (response.accepted) {
            this.triggerPendingProcessLifecycleAction(response.requestId);
          }
        },
        subscribeSessionHistory: async (args) => {
          this.getTonboHold().markActivity('rpc:session/history-subscribe');
          return await this.subscribeSessionHistory({
            ...args,
            publish: async (publication, publishSignal) => {
              this.getTonboHold().markActivity('rpc:session/history-publish');
              await args.publish(publication, publishSignal);
            },
          });
        },
        ...wrapMachineRpcHandlers(this.getTonboHold(), {
          controlSorbet:
            this.encryptedAttachments || !this.sorbetCredentials
              ? undefined
              : async (operation) => {
                  const response = await this.handleLocalMachineRpc(
                    {
                      ...operation,
                      machineId: this.machineId,
                      workspaceId: this.workspaceId,
                      timeoutMs: 35_000,
                    } as LocalMachineRpcRequestValidated,
                    undefined,
                    { allowMachineOwnerGitHubCredentials: false }
                  );
                  if (!response.ok) throw new Error('Sorbet remote operation failed.');
                  return response.result;
                },
          controlGitHost: this.encryptedAttachments
            ? undefined
            : async (operation) =>
                await handleMachineGitHostControl(operation, undefined, {
                  listLocalProjects: () => this.listRegisteredLocalProjectsForGitHostDiscovery(),
                  allowMachineOwnerGitHubCredentials: false,
                }),
          controlBotTriggers:
            this.encryptedAttachments || !authorize
              ? undefined
              : (operation, meta) =>
                  this.verifyAndControlRemoteBotTriggers(operation, meta, authorize),
          controlBotRequests:
            this.encryptedAttachments || !authorize
              ? undefined
              : (operation, meta) =>
                  this.verifyAndControlRemoteBotRequests(operation, meta, authorize),
          controlAgentConfig: this.encryptedAttachments
            ? undefined
            : async (operation) => this.controlMachineAgents(operation),
          getMachineStatus: async (args) =>
            await this.readMachineStatus({
              type: 'machine/status',
              machineId: this.machineId,
              workspaceId: this.workspaceId,
              ...(args?.includeDisk ? { includeDisk: true as const } : {}),
              ...(args?.includeDaemonUpdate ? { includeDaemonUpdate: true as const } : {}),
            }),
          getPreviewControl: async () => ({
            type: 'machine/preview-control_response',
            machineId: this.machineId,
            success: true,
            runtimeNonce: this.previewService.controlAuthority.runtimeNonce,
          }),
          getAutomationControl: config.remoteAutomation?.handshake,
          controlAutomation: config.remoteAutomation?.control,
          pingMachine: async ({ requestId }) =>
            await this.executionService.pingMachine({
              type: 'machine/ping',
              machineId: this.machineId,
              workspaceId: this.workspaceId,
              requestId,
            }),
          restartMachine: async ({ requesterUserId, requestToken, requestId, restoreMachineId }) =>
            await this.prepareMachineRestart({
              restoreMachineId,
              requesterUserId,
              requestToken,
              requestId,
            }),
          upgradeMachine: async ({
            requesterUserId,
            requestToken,
            requestId,
            targetVersion,
            upgrade,
          }) =>
            await this.prepareMachineUpgrade({
              requesterUserId,
              requestToken,
              requestId,
              targetVersion,
              upgrade,
            }),
          refreshMachineProviderRateLimits: async (configId) =>
            this.executionService.refreshProviderRateLimits(configId),
          refreshMachineAcpCapabilities: async ({
            configId,
            force,
            readModelOptions,
            onAcpBinaryProgress,
            signal,
          }) =>
            await this.executionService.refreshMachineAcpCapabilities(
              {
                type: 'machine/acp-capabilities-refresh',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
                configId,
                force,
                ...(readModelOptions ? { readModelOptions } : {}),
              },
              { onAcpBinaryProgress, signal }
            ),
          authenticateMachineAcp: async (args) => {
            const common = {
              type: 'machine/acp-authenticate' as const,
              machineId: this.machineId,
              workspaceId: this.workspaceId,
              requestId: args.requestId,
            };
            const message: MachineAcpAuthenticateRequestValidated = (() => {
              switch (args.action) {
                case 'start':
                  return {
                    ...common,
                    action: args.action,
                    configId: args.configId,
                    methodId: args.methodId,
                  };
                case 'cancel':
                  return {
                    ...common,
                    action: args.action,
                    authenticationRequestId: args.authenticationRequestId,
                  };
                case 'submit-code':
                  return {
                    ...common,
                    action: args.action,
                    authenticationRequestId: args.authenticationRequestId,
                    authorizationCode: args.authorizationCode,
                  };
                case 'submit-input':
                  return {
                    ...common,
                    action: args.action,
                    authenticationRequestId: args.authenticationRequestId,
                    interactionId: args.interactionId,
                    authenticationInput: args.authenticationInput,
                  };
                default:
                  throw new Error('Unsupported ACP authentication action');
              }
            })();
            return await this.authenticateMachineAcpAndResumeSetup(message, {
              onProgress: args.onProgress,
            });
          },
          getMachineAcpBinaryStatus: async ({ agentType, includeRuntimeUpdate }) =>
            await this.executionService.getMachineAcpBinaryStatus({
              type: 'machine/acp-binary-status',
              machineId: this.machineId,
              workspaceId: this.workspaceId,
              agentType,
              includeRuntimeUpdate,
            }),
          memoryProvider: (request) =>
            handleRelayedMemoryProviderRequest(request, undefined, this.memoryProviderHost()),
          memoryRepo: (request, options) =>
            this.memoryRepos.handleRpc(request, this.userId, options?.signal),
          listMachinePiExtensions: async ({ configId }) =>
            await this.executionService.listMachinePiExtensions(configId),
          installMachineAcpBinary: async ({ agentType, onAcpBinaryProgress }) =>
            await this.executionService.installMachineAcpBinary(
              {
                type: 'machine/acp-binary-install',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
                agentType,
              },
              { onAcpBinaryProgress }
            ),
          submitBugReport: async ({ description, reporterUserId, requestToken, clientLog }) => {
            if (!this.cloudPort.bugReports) {
              return {
                type: 'machine/bug-report_response' as const,
                machineId: this.machineId,
                success: false,
                error: 'Bug reporting is unavailable on this platform.',
              };
            }
            return await this.cloudPort.bugReports.submit({
              workspaceId: this.workspaceId,
              machineId: this.machineId,
              description,
              reporterUserId,
              requestToken,
              machineUserId: this.userId,
              ...(clientLog ? { clientLog } : {}),
            });
          },
          cancelSession: async ({ sessionId, turnId, subagentTaskId, cancelId, pauseInbox }) => {
            const result = await this.executionService.cancelSession(
              {
                type: 'session/cancel',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
                sessionId,
                turnId,
                subagentTaskId,
                cancelId,
                pauseInbox,
              },
              { pendingInput: 'preserve', prePromptSession: 'discard' }
            );
            return {
              type: 'session/cancel_response' as const,
              sessionId,
              success: result.success,
              error: result.error,
            };
          },
          getSessionLiveStatus: async ({ sessionId, includeActivity }) =>
            await this.readSessionLiveStatus(sessionId, includeActivity === true),
          withdrawSessionInput: async ({ userId, ...args }) =>
            await this.withdrawSessionInputWithAccessCheck(args, userId),
          steerSession: async (args) => await this.steerSessionWithAccessCheck(args),
          controlSessionGoal: async (args) => await this.controlSessionGoalWithAccessCheck(args),
          terminateSession: async ({ sessionId }) => await this.terminateAcpSession(sessionId),
          forkSession: async (args) => await this.forkSessionWithAccessCheck(args),
          generateSessionTitle: async (args, options) =>
            await this.generateSessionTitleWithAccessCheck(args, undefined, options),
          editAndResendSession: async (args) =>
            await this.editAndResendSessionWithAccessCheck(args),
          dispatchSessionTurn: async (offer) =>
            dispatchReceipt(offer, await this.sessionDispatchWatcher.offerRpcTurn(offer)),
          resolveSessionHistoryOwnerSessionId: this.resolveSessionHistoryOwnerSessionId,
          authorizeSessionHistoryRead: async ({ sessionId, readProof }) => {
            if (
              this.encryptedAttachments ||
              !readProof ||
              !this.cloudPort.access.verifySessionHistoryRead
            )
              return false;
            const target = await this.resolveSessionHistoryAccessTarget(sessionId);
            return await this.cloudPort.access.verifySessionHistoryRead({
              workspaceId: this.workspaceId,
              machineId: this.machineId,
              sessionId,
              ...target,
              requestToken: readProof,
            });
          },
          authorizeSessionHistoryWrite: async ({
            sessionId,
            writeProof,
            requestId,
            operation,
            payload,
          }) => {
            if (
              this.encryptedAttachments ||
              !writeProof ||
              !this.cloudPort.access.verifySessionHistoryWrite
            )
              return null;
            const target = await this.resolveSessionHistoryAccessTarget(sessionId);
            return await this.cloudPort.access.verifySessionHistoryWrite({
              workspaceId: this.workspaceId,
              machineId: this.machineId,
              sessionId,
              ...target,
              requestToken: writeProof,
              requestId,
              intentDigest: await sessionHistoryWriteIntentDigest(requestId, operation, payload),
            });
          },
          readSessionHistory: async ({ sessionId, query, signal }) =>
            await this.readSessionHistoryForRpc(sessionId, query, signal),
          writeSessionHistory: async ({ sessionId, operation, payload }) =>
            await this.writeSessionHistoryForRpc(sessionId, operation, payload),
          resolveCodeCollabOwnerSessionId: config.encryptedWorkspace
            ? this.resolveEncryptedCodeCollabOwnerSessionId
            : this.resolveCodeCollabV2OwnerSessionId,
          previewFile: async (request) => await fileReader.previewFile(request),
          listSessionDirectory: async (request: SessionDirectoryListRequest) =>
            await listSessionDirectory(
              {
                resolveWorkspace: config.encryptedWorkspace
                  ? (sessionId, rootId) =>
                      this.resolveEncryptedCodeCollabV2Workspace(sessionId, { rootId })
                  : this.resolveFilePreviewWorkspace,
                listDirectory: async (rootPath, relativePath, limit) =>
                  await this.localProjectControlService.listProjectDirectory(
                    rootPath,
                    relativePath,
                    {
                      limit,
                    }
                  ),
              },
              request
            ),
          downloadFileChunk: async (request) => {
            if (
              request.attachment?.machineId !== undefined &&
              request.attachment.machineId !== this.machineId
            )
              return { status: 'error', code: 'invalid_path' };
            return fileReader.downloadFileChunk(
              request.attachment ? { ...request, path: request.attachment.path } : request
            );
          },
          openCodeCollabText: async (request) => await codeReader.openText(request),
          refreshCodeCollabText: async (request) => await codeReader.refreshText(request),
          saveCodeCollabText: async (request) => await this.codeCollabV2Service.saveText(request),
          openCodeCollabDiffManifest: async (request, context) =>
            await this.diffBlobReader.openDiffManifest(request, context),
          readCodeCollabBlob: async (request, context) =>
            await this.diffBlobReader.readBlob(request, context),
          openCodeCollabCurrentDiff: async (request) =>
            await this.codeCollabV2Service.openCurrentDiff(request),
          openCodeCollabAllChangesDiff: async (request) =>
            await this.codeCollabV2Service.openAllChangesDiff(request),
          openCodeCollabTurnDiff: async (request) =>
            await this.codeCollabV2Service.openTurnDiff(request),
          initCodeCollabDirectory: async (request) =>
            await this.codeCollabV2Service.initDirectory(request),
          searchCodeCollabFiles: async (request) => await this.diffBlobReader.searchFiles(request),
          listCodeCollabDirectory: async (request) => await this.diffBlobReader.listDir(request),
          checkCodeCollabPaths: async (request) => await this.diffBlobReader.checkPaths(request),
          getCodeCollabLspDefinition: async (request) => await codeReader.lspDefinition(request),
          getCodeCollabLspReferences: async (request) => await codeReader.lspReferences(request),
          controlIosSimulator: async ({ proof, responseKey, ...request }) =>
            this.iosSimulatorService.control(request, true, () =>
              this.previewService.authorizeRemoteControl(
                request.sessionId as SessionId,
                request.requestedByUserId,
                { action: 'ios-simulator', command: request.command, responseKey },
                proof
              )
            ),
          controlAndroidEmulator: async ({ proof, responseKey, ...request }) =>
            this.androidEmulatorService.control(request, true, () =>
              this.previewService.authorizeRemoteControl(
                request.sessionId as SessionId,
                request.requestedByUserId,
                { action: 'android-emulator', command: request.command, responseKey },
                proof
              )
            ),
          getSessionPreviewStatus: async ({ proof, ...request }) =>
            this.previewService.getStatus(
              {
                ...request,
                type: 'session/preview-status',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
              },
              { skipAccessCheck: true, includeLegacyToken: proof !== undefined }
            ),
          createSessionPreview: async ({ proof, ...request }) =>
            this.previewService.createPreview(
              {
                ...request,
                type: 'session/preview-create',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
              },
              { skipAccessCheck: true, includeLegacyToken: proof !== undefined }
            ),
          revokeSessionPreview: async ({ proof, ...request }) => {
            if (request.stopProcess) {
              if (!proof) {
                throw new Error(
                  'Stopping the preview process requires preview control authorization.'
                );
              }
              await this.previewService.authorizeRemoteControl(
                request.sessionId,
                request.requestedByUserId,
                { action: 'revoke', stopProcess: true },
                proof
              );
              return this.previewService.revokePreview({
                ...request,
                type: 'session/preview-revoke',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
              });
            }
            return this.previewService.revokePreview(
              {
                ...request,
                type: 'session/preview-revoke',
                machineId: this.machineId,
                workspaceId: this.workspaceId,
              },
              { skipAccessCheck: true }
            );
          },
          probeLocalProjectMember: async ({ localProjectId, requestedByUserId }) => {
            const access = await this.verifyRequesterMachineAccess({
              workspaceId: this.workspaceId,
              machineId: this.machineId,
              requesterUserId: requestedByUserId,
              localProjectId,
            });
            if (!access.allowed) throw new Error('Project group member access denied');
            return this.probeProjectLocalMember(localProjectId);
          },
          getLocalProjectGitState: async ({ localProjectId, requestedByUserId }) =>
            await this.getLocalProjectGitStateForRpc({
              localProjectId,
              requestedByUserId,
            }),
          listLocalProjectBranches: async ({
            localProjectId,
            requestedByUserId,
            query,
            limit,
            cursor,
          }) =>
            await this.listLocalProjectBranchesForRpc({
              localProjectId,
              requestedByUserId,
              query,
              limit,
              cursor,
            }),
          dispatchLocalProjectControl: async (request) =>
            await this.dispatchLocalProjectControlViaRpc(request),
        }),
      });
      if (config.encryptedWorkspace) this.encryptedQueryServer = queryServer;
      else this.machineRpcServer = queryServer;
    } else {
      this.logger.debug('Streams RPC disabled: cloud Streams port unavailable');
    }
    // One resolver instance (and one profile cache) for both the dispatch
    // watcher and the Operation coordinator. Owner turns use local Git identity;
    // other requesters resolve their own profile through the CLI-token query.
    this.sessionUserResolver = new SessionUserResolver(
      this.logger,
      this.workspaceId,
      async (userId) =>
        await this.cloudPort.access.resolveWorkspaceUser({
          workspaceId: this.workspaceId,
          userId,
        }),
      this.userId
    );
    this.sessionDispatchWatcher = new SessionDispatchWatcher({
      reconcileLocalImages: (sessionId, doc, turnId) =>
        this.reconcileLocalImageReceipts(sessionId, doc, { turnId }),
      encryptedWorkspace: config.encryptedWorkspace,
      logger: this.logger,
      machineId: this.machineId,
      workspaceId: this.workspaceId,
      currentUserId: this.userId,
      tonboHold: this.tonboHold,
      userResolver: this.sessionUserResolver,
      workspaceDocument: this.workspaceDocument,
      executionService: this.executionService,
      hasPendingPermissionRequest: (sessionId) => this.hasBlockingPermissionRequest(sessionId),
      accessPolicy: makeSessionAccessPolicy(this.localWorkspaceCatalog),
      canUseMachine: async (args) => await this.verifyMachineAccess(args),
      ...(this.encryptedExecution
        ? {
            resolveEncryptedRequester: async (intent: {
              workspaceId: string;
              sessionId: string;
              userTurnId: string;
              inputConfig?: unknown;
            }) => await Effect.runPromise(this.encryptedExecution!.resolveRequester(intent)),
            ...(this.encryptedExecution.subscribeEvidence
              ? { subscribeExecutionEvidence: this.encryptedExecution.subscribeEvidence }
              : {}),
            retireEncryptedInput: async (intent: { sessionId: string; userTurnId: string }) =>
              await Effect.runPromise(this.encryptedExecution!.retire(intent)),
          }
        : {}),
      // P5/D11 snapshot bookkeeping for the watcher's background owner
      // recheck. Only confirmed online verdicts reach this: an allow refreshes
      // the optimistic-allow snapshot (the sole writer of `verifiedAt`), a
      // definitive deny clears the cached allow so the next dispatch falls
      // back to remote verification instead of trusting a revoked cache.
      recordOwnerAccessSnapshot: async (verdict) => {
        if (verdict === 'allowed') {
          await this.recordOwnerAccessAllowedSnapshot();
          return;
        }
        await this.recordWorkspaceAccessSnapshot(null);
      },
      // Members get a TTL-bounded cached allow refreshed by every confirmed
      // backend allow and cleared by a definitive deny.
      recordMemberAccessSnapshot: async ({ requesterUserId, localProjectId, verdict }) =>
        await fileLocksLegacy.runPromise(
          this.localWorkspaceCatalog.recordMemberAccessSnapshot({
            workspaceId: this.workspaceId,
            requesterUserId,
            ...(localProjectId ? { localProjectId } : {}),
            ownerUserId: this.userId,
            machineId: this.machineId,
            verifiedAt: verdict === 'allowed' ? new Date(getServerNow()).toISOString() : null,
          })
        ),
      recordChatFailure: async (sessionDoc, reason, message) =>
        await this.recordChatFailure(sessionDoc, reason, message),
      onStartupBootstrapComplete: () => {
        void this.resetMachineDisconnectedSessionsToIdle().catch((error: unknown) => {
          this.logger.debug(
            `[dispatch] Failed to reset stale sessions after startup bootstrap: ${formatErrorMessage(
              error,
              { includeStack: true }
            )}`
          );
        });
      },
      onFatalAuthFailure: (error) => this.onFatalAuthFailure?.(error),
    });
    this.sessionForkService = new SessionForkService({
      workspaceDocument: this.workspaceDocument,
      sessionManager: this.sessionManager,
      userResolver: this.sessionUserResolver,
      logger: this.logger,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      forkOperationStore: createFileSessionForkOperationStore(),
      readMemoryBootstrap: (binding, requesterUserId) =>
        this.memoryRepos.readBootstrapContext(binding, requesterUserId),
      listBotConnectedChannels: (botId) =>
        this.botRuntime.getTriggers()?.listConnectedChannels(botId) ?? [],
      isSourceBusy: (sessionId) => {
        const live = resolveSessionLiveStatus({
          presence: this.sessionActivePresence.getStatus(sessionId),
          execution: this.executionService.getExecutionSnapshot(sessionId),
          hasPendingDispatch: this.sessionDispatchWatcher.hasPendingDispatch(sessionId),
        });
        return live.state !== 'unknown';
      },
    });
    void this.sessionForkService.recoverPendingForks().catch((error: unknown) => {
      this.logger.debug(
        `[session-fork] Failed to recover pending forks: ${formatErrorMessage(error)}`
      );
    });
    this.sessionEditAndResendService = new SessionEditAndResendService({
      workspaceDocument: this.workspaceDocument,
      sessionManager: this.sessionManager,
      executionService: this.executionService,
      userResolver: this.sessionUserResolver,
      logger: this.logger,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      enqueueDispatch: (sessionId) => {
        void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
      },
      readMemoryBootstrap: (binding, requesterUserId) =>
        this.memoryRepos.readBootstrapContext(binding, requesterUserId),
      listBotConnectedChannels: (botId) =>
        this.botRuntime.getTriggers()?.listConnectedChannels(botId) ?? [],
    });
    this.operationCoordinator = new LodyOperationCoordinator({
      onAvailabilityChange: config.onInboxAvailabilityChange,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      userId: this.userId,
      workspaceDocument: this.workspaceDocument,
      executionService: this.executionService,
      dispatchWatcher: this.sessionDispatchWatcher,
      userResolver: this.sessionUserResolver,
      logger: this.logger,
      confirmTargetReadable: async (docId, reason, targetMachineId) => {
        if (this.cloudPort.kind === 'local' || targetMachineId === this.machineId) {
          await this.workspaceDocument.repo.flush();
          return;
        }
        await this.workspaceDocument.syncRemoteDocOrThrow(docId, {
          reason,
          timeoutMs: TARGET_CATCH_UP_TIMEOUT_MS,
        });
      },
      materializeTarget: async (operation, item, index) =>
        await this.withDaemonCommandScope(() =>
          this.materializeOperationTarget(operation, item, index)
        ),
      listSessionMetas: async () =>
        (await listAliveSessionMetas(this.workspaceDocument)).map((row) => row.meta),
      readBotWorkItems: (coordinatorSessionId) =>
        readBotWorkItemsForSession(this.workspaceDocument, this.workspaceId, coordinatorSessionId),
    });
    this.botRuntime = new BotRuntimeService({
      machineId: this.machineId,
      workspaceId: this.workspaceId,
      userId: this.userId,
      workspaceDocument: this.workspaceDocument,
      operationCoordinator: this.operationCoordinator,
      turnController: this.botTurnController,
      logger: this.logger,
      hasLocalActiveTurn: (sessionId) =>
        this.executionService.getExecutionSnapshot(sessionId).hasActiveTurn,
      enqueueSessionCheck: (sessionId) => {
        if (this.cleanedUp) return;
        void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
      },
      resolveUserDisplayName: (userId) => this.sessionUserResolver.resolveDisplayName(userId),
    });
    this.botDomainCards = new BotDomainCardService({
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      userId: this.userId,
      manager: this.workspaceDocument,
      logger: this.logger,
    });
    this.memoryRepos = new MemoryRepoService({
      repo: this.workspaceDocument.repo,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      userId: this.userId,
      cloudMemory: this.cloudPort.memoryStorage,
      logger: this.logger,
    });

    this.setupSessionEventHandlers();
    // Machine registration is triggered by the runtime only after SessionManager is initialized.
    // This prevents dispatch from racing ahead of local session startup prerequisites.
    this.setupSessionLifecycleWatchers();
    this.startWorktreeGc();
    this.startUsageOnlineFlush();
    void this.machineFlockCommandWatcher.start();
    void this.discardLegacySessionCommands();
  }

  getMemoryRepos(): MemoryRepoService {
    return this.memoryRepos;
  }

  /**
   * Ensure the machine metadata exists after reconnect.
   * Useful when the runtime disconnects during transport churn and the CRDT
   * metadata was not updated locally.
   */
  async ensureMachineRegistered(): Promise<void> {
    try {
      const machineRoomId = getMachineRoomId(this.machineId);
      const machineMeta = (await this.workspaceDocument.repo.getDocMeta(machineRoomId))?.meta as
        | MachineMeta
        | undefined;
      const supportsStreamsRpc = !!this.machineRpcServer;

      const hasMeta = !!machineMeta;

      if (hasMeta) {
        await this.publishMachineDotlodyPath();
        if (
          this.machineAccessRegistrationEnabled &&
          this.machineAccessRegistrationExpiresAtMs <= Date.now()
        ) {
          void this.attemptMachineAccessRegistration();
        }
        this.logger.debug('Machine already registered in machine meta after reconnect');
        return;
      }

      this.logger.debug('Machine not present after reconnect, re-registering');
      await this.workspaceDocument.registerMachine(this.machineId, {
        id: this.machineId,
        name: this.machineName,
        ownerUserId: this.userId,
        hostType: resolveMachineHostType(),
        cliVersion: this.cliVersion,
        os: process.platform,
        rpcVersion: supportsStreamsRpc ? LORO_STREAMS_RPC_VERSION : undefined,
        supportsLocalProjectHistoryRpc: supportsStreamsRpc,
        protocolCapabilities: {
          ...getHostMachineProtocolCapabilities(),
          ...(this.encryptedAttachments
            ? {
                e2eeAcpInteraction: E2EE_ACP_INTERACTION_PROTOCOL_VERSION,
                e2eeSessionFork: E2EE_SESSION_FORK_PROTOCOL_VERSION,
                e2eeSessionEditAndResend: E2EE_SESSION_EDIT_AND_RESEND_PROTOCOL_VERSION,
                e2eeRemoteControl: E2EE_REMOTE_CONTROL_PROTOCOL_VERSION,
                sessionInputWithdraw: 2,
                e2eePrivateSessions: 1,
                e2eeRoostStreams: E2EE_ROOST_STREAMS_PROTOCOL_VERSION,
              }
            : {}),
          ...(getBoundMachineAgentStore(this.workspaceDocument.repo, this.machineId)
            ? { machineAgentConfig: MACHINE_AGENT_CONFIG_PROTOCOL_VERSION }
            : {}),
          ...(this.sorbetCredentials
            ? {
                sorbetCredentials: SORBET_CREDENTIALS_PROTOCOL_VERSION,
                sorbetProviders: SORBET_PROVIDERS_PROTOCOL_VERSION,
                sorbetProviderEndpoints: SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION,
                sorbetLocalProviders: SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION,
                sorbetHostSettings: SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
                sorbetPlugins: SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION,
                ...(this.encryptedAttachments
                  ? {
                      sorbetCredentialsRemote: SORBET_CREDENTIALS_REMOTE_PROTOCOL_VERSION,
                      sorbetProvidersRemote: SORBET_PROVIDERS_REMOTE_PROTOCOL_VERSION,
                      sorbetProviderEndpointsRemote:
                        SORBET_PROVIDER_ENDPOINTS_REMOTE_PROTOCOL_VERSION,
                      sorbetLocalProvidersRemote: SORBET_LOCAL_PROVIDERS_REMOTE_PROTOCOL_VERSION,
                      sorbetHostSettingsRemote: SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
                      sorbetPluginsRemote: SORBET_PLUGINS_REMOTE_PROTOCOL_VERSION,
                    }
                  : {
                      [MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc]:
                        SORBET_REMOTE_RPC_PROTOCOL_VERSION,
                    }),
              }
            : {}),
          ...(this.cloudPort.remoteAutomation ? { remoteAutomationControl: 1 } : {}),
        },
        timeZone: getDeviceTimeZone(process.env.TZ),
        supportRegistryAgentTypes: this.supportRegistryAgentTypes,
        sessions: [],
      });
      await this.publishMachineDotlodyPath();
      void this.attemptMachineAccessRegistration();
      this.logger.debug('Machine re-registered in machine meta');
    } catch (error) {
      this.logger.error(`Failed to ensure machine registration after reconnect: ${error}`);
    }
  }

  /**
   * After reconnect, reset stale sessions owned by this machine back to idle.
   *
   * Only resets sessions that:
   * 1. Are owned by this machine
   * 2. Are not already idle
   * 3. Have no local active presence (agent is no longer running)
   *
   * Sessions with local active presence are still actively running and should NOT be reset,
   * as that would cause overlapping turns if the UI sends a new prompt.
   */
  async resetMachineDisconnectedSessionsToIdle(): Promise<void> {
    const sessionIds = [...this.workspaceDocument.sessions.keys()];
    if (sessionIds.length === 0) {
      return;
    }

    let resetCount = 0;
    for (const sessionId of sessionIds) {
      try {
        const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
        const meta = await sessionDoc.getMetaState();
        if (!meta) continue;
        if (meta.machineId !== this.machineId) continue;
        if (meta.status?.type === 'idle') continue;
        if (this.hasSessionActivePresence(sessionId)) continue;

        await sessionDoc.setStatus(SessionStatusFactory.idle());
        resetCount += 1;
      } catch (error) {
        this.logger.debug(
          `[${sessionId}] Failed to reset stale session status after reconnect: ${error}`
        );
      }
    }

    if (resetCount > 0) {
      this.logger.debug(`Reset ${resetCount} stale sessions to idle after reconnect`);
    }
  }

  /**
   * Wire session runtime events into doc/history updates.
   */
  private setupSessionEventHandlers(): void {
    // Session stdout/stderr (best-effort logging).
    this.sessionManager.on('output', (output) => {
      this.logger.debug(`Output from session [${output.sessionId}]: <${output.data.length} bytes>`);
    });

    // ACP updates are delivered out-of-band from the agent process and must be merged into the
    // session history. We buffer them briefly to reduce the number of CRDT writes.
    this.sessionManager.on('onACPUpdateMessage', (sessionId, update) => {
      this.getTonboHold().markActivity('acp-update');
      this.enqueueACPUpdate(sessionId, update);
    });

    this.sessionManager.on('onWriteTextFile', (sessionId, event) => {
      this.trackCodeCollabEvidenceWrite(
        sessionId,
        this.collectCodeCollabWriteTextFileEvidence(sessionId, event)
      );
    });

    this.sessionManager.on('onUsageUpdate', ({ sessionId, acpSessionId, usage, accountingId }) => {
      void this.recordTurnTokenUsage(sessionId, usage);
      const promise = this.handleUsageUpdate(sessionId, accountingId ?? acpSessionId, usage);
      const usageState = this.store.get(sessionId);
      usageState.pendingUsageHandlers.add(promise);
      void promise.finally(() => {
        usageState.pendingUsageHandlers.delete(promise);
      });
    });

    this.sessionManager.on('onPromptSuggestion', (sessionId, suggestion) => {
      this.workspaceDocument.publishPromptSuggestion(this.machineId, sessionId, suggestion);
    });

    this.sessionManager.on('onContextWindowUsageUpdate', (sessionId, usage) => {
      this.enqueueContextWindowUsageUpdate(sessionId, usage);
    });

    this.sessionManager.on(
      'onRateLimitUpdate',
      (
        machineId: MachineId,
        agentConfigId: AgentConfigId | undefined,
        cliType: string,
        snapshot: import('acp-extension-core').RateLimitsSnapshot,
        binding: import('@/session/automation-observations').ProviderBinding | undefined
      ) => {
        if (agentConfigId)
          this.executionService.noteProviderRateLimitsUpdate(agentConfigId, binding, snapshot);
        void this.workspaceDocument.updateRateLimits(
          machineId,
          agentConfigId,
          cliType,
          snapshot.rateLimits
        );
      }
    );

    this.sessionManager.on('onThreadGoalUpdated', (sessionId, goal) => {
      this.enqueueSessionNoticeHistoryPersist(sessionId, () =>
        this.persistThreadGoalUpdate(sessionId, goal)
      );
    });

    this.sessionManager.on('onThreadGoalCleared', (sessionId, threadId) => {
      this.enqueueSessionNoticeHistoryPersist(sessionId, () =>
        this.persistThreadGoalClear(sessionId, threadId)
      );
    });

    this.sessionManager.on('onNativeWorkChanged', (sessionId, work) => {
      this.sessionActivePresence.native.setNativeWork(sessionId, work);
      if (work !== 'running' && work !== 'requires_action') {
        this.automationSessionAuthority?.notifyNativeIdle(sessionId);
      }
    });

    this.sessionManager.on('onSessionTitleUpdate', (sessionId, title) => {
      void this.maybeStoreAgentSessionTitle(sessionId, title);
    });

    this.sessionManager.on('onAgentWarning', (sessionId, warning) => {
      this.enqueueSessionNoticeHistoryPersist(sessionId, () =>
        this.recordAgentWarning(sessionId, warning)
      );
    });

    this.sessionManager.on('onImageGenerationBegin', (sessionId, event) => {
      this.handleImageGenerationBegin(sessionId, event);
    });

    this.sessionManager.on('onImageGenerationEnd', (sessionId, event) => {
      this.handleImageGenerationEnd(sessionId, event);
    });

    // Session error: flush ACP updates first, then set to idle (error is turn-level, recorded in history).
    this.sessionManager.on('error', (event) => {
      void (async () => {
        this.logger.error(`[${event.sessionId}] Session error event received:`, event);
        const sessionId = event.sessionId;
        this.clearSessionActivePresence(sessionId);
        await this.cancelPendingInteractions(sessionId);
        await this.finalizeACPState(sessionId);
        await this.flushSessionUsage(sessionId);
        const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
        await sessionDoc.setStatus(SessionStatusFactory.idle());
        this.logger.debug(`[${sessionId}] Status set to idle (via error event)`);
      })();
    });

    // Session exit: flush ACP updates before marking idle.
    this.sessionManager.on('exit', (exit) => {
      this.executionService.forgetReleasedTurn(exit.sessionId);
      void (async () => {
        const sessionId = exit.sessionId;
        this.logger.debug(`[${sessionId}] Session exit event received (exitCode=${exit.exitCode})`);
        if (!this.store.has(sessionId)) {
          this.logger.debug(`[${sessionId}] Ignoring exit event for GC-cleaned session`);
          return;
        }
        this.clearSessionActivePresence(sessionId);
        await this.cancelPendingInteractions(sessionId);
        await this.finalizeACPState(sessionId);
        await this.flushSessionUsage(sessionId);
        const session = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
        await session.setStatus(SessionStatusFactory.idle());
        this.logger.debug(`[${sessionId}] Status set to idle (via exit event)`);
      })();
    });

    // Session termination can race with exit/error; always flush ACP updates first.
    // Skip if session was already cleaned by GC to avoid re-creating transient state.
    this.sessionManager.on('terminated', (event) => {
      this.executionService.forgetReleasedTurn(event.sessionId);
      this.codeCollabV2Service.releaseWorkspaceWatchForOwner(event.sessionId);
      void (async () => {
        const sessionId = event.sessionId;
        if (!this.store.has(sessionId)) {
          this.logger.debug(`[${sessionId}] Ignoring terminated event for GC-cleaned session`);
          return;
        }
        try {
          this.clearSessionActivePresence(sessionId);
          await this.cancelPendingInteractions(sessionId);
          await this.finalizeACPState(sessionId);
          await this.flushSessionUsage(sessionId);
        } catch (error) {
          this.logger.error(
            `[${sessionId}] Failed to handle termination event: ${formatErrorMessage(error)}`
          );
        }
      })();
    });
  }

  private getMachineFlockDocIdForMachine(): string {
    return getMachineFlockDocId(this.workspaceId, this.machineId);
  }

  private getMachineFlockLogContext(): string {
    const docId = this.getMachineFlockDocIdForMachine();
    return `workspaceId=${this.workspaceId}, machineId=${this.machineId}, docId=${docId}`;
  }

  /**
   * Drains the durable Machine Flock command queues.
   *
   * `impact` narrows the drain to the families a live event actually touched;
   * an authoritative rejoin passes nothing and rescans everything, which is the
   * only retry path for a queue whose earlier drain threw. Keep both callers on
   * this one method: a new command family that reaches the event path but not
   * the rejoin path fails silently — its queue simply never drains again.
   */
  private rescanMachineCommands(
    impact?: ReturnType<typeof getMachineCommandEventImpact>,
    authoritative = true
  ): void {
    if (!impact || impact.machineAgents) void this.workspaceDocument.publishMachineAgents();
    if (!impact || impact.deleteLocalProject) void this.processDeleteLocalProjectRequests();
    if (!impact || impact.localProject) {
      void reconcileMissingLocalProjectGitSummaries(
        this.workspaceDocument.repo,
        this.workspaceId,
        this.machineId,
        this.workspaceDocument,
        { verifyProjectIdentity: Boolean(this.encryptedQueryServer) }
      ).catch((error: unknown) => {
        this.logger.debug(
          `[machine-flock] Failed to reconcile local project Git summaries (${this.getMachineFlockLogContext()}): ${formatErrorMessage(error)}`
        );
      });
    }
    // A stale local setup row must not outrun a remote cancellation, so provider
    // setup drains only once the command room has established remote authority.
    if ((!impact || impact.providerSetup) && authoritative) {
      void this.providerSetupManager.kick();
    }
  }

  private async readMachineFlockCommandRows(): Promise<MachineFlockRowMap> {
    const handle = await this.workspaceDocument.repo.openFlockDoc(
      this.getMachineFlockDocIdForMachine()
    );
    return readMachineFlockRowsFromFlock(handle.flock, {
      families: ['archiveSessionCommand', 'deleteSessionCommand', 'deleteLocalProjectCommand'],
    });
  }

  private async tryReadMachineFlockCommandRows(): Promise<MachineFlockRowMap> {
    try {
      return await this.readMachineFlockCommandRows();
    } catch (error) {
      this.logger.debug(
        `[machine-flock] Failed to read command rows; falling back to machine meta queues (${this.getMachineFlockLogContext()}): ${formatErrorMessage(
          error,
          { includeStack: true }
        )}`
      );
      return {} as MachineFlockRowMap;
    }
  }

  private async readMachineCommandSnapshot(): Promise<MachineCommandSnapshot> {
    const machineRoomId = getMachineRoomId(this.machineId);
    const [machineMetaDoc, machineFlockRows] = await Promise.all([
      this.workspaceDocument.repo.getDocMeta(machineRoomId),
      this.tryReadMachineFlockCommandRows(),
    ]);
    return buildMachineCommandSnapshot(
      machineMetaDoc?.meta as MachineLegacyMetaFields | undefined,
      machineFlockRows
    );
  }

  private async deleteMachineFlockCommandRow(
    key: MachineFlockKey,
    nowMs = getServerNow()
  ): Promise<boolean> {
    const handle = await this.workspaceDocument.repo.openFlockDoc(
      this.getMachineFlockDocIdForMachine()
    );
    const changed = deleteMachineFlockRowFromFlock(handle.flock, key, nowMs);
    if (!changed) {
      return false;
    }
    await this.workspaceDocument.repo.flush();
    this.workspaceDocument.markMachineFlockDocDirty(this.machineId, {
      reason: 'command-row-delete',
    });
    return true;
  }

  private async writeMachineFlockRow(
    row: MachineFlockRow,
    nowMs = getServerNow()
  ): Promise<boolean> {
    const handle = await this.workspaceDocument.repo.openFlockDoc(
      this.getMachineFlockDocIdForMachine()
    );
    const changed = writeMachineFlockRowToFlock(handle.flock, row, nowMs);
    if (!changed) {
      return false;
    }
    await this.workspaceDocument.repo.flush();
    this.workspaceDocument.markMachineFlockDocDirty(this.machineId, {
      reason: 'machine-row-write',
    });
    return true;
  }

  private async publishMachineDotlodyPath(): Promise<void> {
    try {
      await this.writeMachineFlockRow({
        key: machineFlockKeys.dotlodyPath(),
        value: getLodyDataDir(),
      });
    } catch (error) {
      this.logger.debug(
        `[machine-flock] Failed to publish dotlodyPath (${this.getMachineFlockLogContext()}): ${formatErrorMessage(
          error,
          { includeStack: true }
        )}`
      );
    }
  }

  /**
   * Archive and delete are observed, not commanded. A Session doc whose
   * `isArchived` flips to true has its runtime released here; a Session doc
   * that becomes deleted gets the same release plus the deletion barrier. Disk
   * follows separately through the worktree reconciler, which needs no event
   * to be correct — events only make it prompt.
   */
  private setupSessionLifecycleWatchers(): void {
    if (this.sessionLifecycleWatchHandles.length > 0) {
      return;
    }
    const { repo } = this.workspaceDocument;
    this.sessionLifecycleWatchHandles = [
      repo.watch(
        (event) => {
          if (event.kind !== 'doc-metadata') return;
          if (!getSessionIdFromRoomId(event.docId)) return;
          if ((event.patch as Partial<SessionMeta>).collaborationStopped !== true) return;
          void this.executionService.reconcileCollaborationStops().catch((error: unknown) => {
            this.logger.warn(
              `[session-collaboration] Stop reconciliation failed: ${formatErrorMessage(error)}`
            );
          });
        },
        { kinds: ['doc-metadata'], metadataFields: ['collaborationStopped'] }
      ),
      repo.watch(
        (event) => {
          if (event.kind !== 'doc-metadata') return;
          const sessionId = getSessionIdFromRoomId(event.docId);
          if (!sessionId) return;
          const { isArchived: archived, createdAt } = event.patch as Partial<SessionMeta>;
          const initialActiveMetadata = archived === false && createdAt !== undefined;
          if (typeof archived !== 'boolean' || initialActiveMetadata) return;
          if (archived) {
            // Revoke media before unrelated ACP/Browser cleanup can fail.
            void this.iosSimulatorService.closeSession(sessionId);
            void this.androidEmulatorService.closeSession(sessionId);
          }
          void this.sessionManager.observeArchiveChange(sessionId, () =>
            this.handleSessionArchiveChanged(sessionId)
          );
        },
        { kinds: ['doc-metadata'], metadataFields: ['isArchived'] }
      ),
      repo.watch(
        (event) => {
          if (event.kind !== 'doc-metadata') return;
          const sessionId = getSessionIdFromRoomId(event.docId);
          if (sessionId) void this.iosSimulatorService.closeSession(sessionId);
          if (sessionId) void this.androidEmulatorService.closeSession(sessionId);
        },
        { kinds: ['doc-metadata'], metadataFields: ['userId', 'machineId'] }
      ),
      repo.watch(
        (event) => {
          if (event.kind !== 'doc-existence-changed') return;
          if (event.to !== 'deleted') return;
          const sessionId = getSessionIdFromRoomId(event.docId);
          if (!sessionId) return;
          void this.iosSimulatorService.closeSession(sessionId);
          void this.androidEmulatorService.closeSession(sessionId);
          void this.handleSessionDeleted(sessionId);
        },
        { kinds: ['doc-existence-changed'] }
      ),
    ];
    this.logger.debug('[session-lifecycle] Archive and delete watchers registered');
  }

  private startWorktreeGc(): void {
    if (this.worktreeGcTimer) {
      return;
    }
    this.worktreeGcTimer = setInterval(() => {
      void this.worktreeGc.schedule();
    }, WORKTREE_GC_INTERVAL_MS);
    this.worktreeGcTimer.unref?.();
    if (this.cloudPort.kind === 'local') {
      void this.worktreeGc.schedule();
      return;
    }
    // Every authoritative resync is a chance to catch Sessions archived or
    // deleted while this daemon was offline; sweeps coalesce and are idempotent.
    this.detachWorktreeGcSyncListener = this.workspaceDocument.onMetaRoomSynced(() => {
      void this.worktreeGc.schedule();
    });
    void this.workspaceDocument
      .waitForInitialMetaSync()
      .then((completed) => {
        if (completed) void this.worktreeGc.schedule();
      })
      .catch((error: unknown) => {
        this.logger.debug(
          `[worktree-gc] Initial sweep skipped; metadata sync failed: ${formatErrorMessage(error)}`
        );
      });
  }

  private isWorktreeRuntimeActive(sessionId: SessionId, worktreePath?: string): boolean {
    if (this.localProjectWorktreeRemovalInFlight > 0) {
      return true;
    }
    if (this.sessionManager.isWorktreeSessionBusy(sessionId)) {
      return true;
    }
    return this.hasSessionTerminals?.(sessionId, worktreePath) === true;
  }

  private async readWorktreeOwnerState(sessionId: SessionId): Promise<WorktreeOwnerState> {
    const snapshot = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    if (!snapshot) {
      return { kind: 'unknown' };
    }
    const meta = snapshot.meta as SessionMeta | undefined;
    if (snapshot.deleted) {
      return { kind: 'deleted', meta };
    }
    if (meta?.isArchived === true && !meta.parentSessionId) {
      return { kind: 'archived', meta };
    }
    if (meta) {
      const settledSinceMs = resolveSettledSinceMs(meta, getServerNow());
      if (settledSinceMs !== null) {
        return { kind: 'settled', meta, settledSinceMs };
      }
    }
    return { kind: 'active' };
  }

  private async runArchivedWorktreeCleanupScript(input: {
    sessionId: SessionId;
    meta: SessionMeta | undefined;
    worktreePath: string;
  }): Promise<void> {
    const { sessionId, meta, worktreePath } = input;
    if (!meta) {
      // The Session doc is gone; there is nowhere to record the script run and
      // no configuration to resolve it from.
      return;
    }
    const config = await resolveSessionWorktreeCleanupConfig({
      token: this.token,
      workspaceId: this.workspaceId,
      sessionMeta: meta,
      logger: this.logger,
      mayRun: (item) =>
        mayRunShared(getMachineAgentStore(this.workspaceDocument.repo, this.machineId), item),
    });
    if (!config) {
      return;
    }
    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    await runWorktreeCleanup({
      config,
      sessionId,
      workspaceId: this.workspaceId,
      workdir: worktreePath,
      branch: meta.branchName?.trim() ?? '',
      repoFullName: meta.project?.kind === 'local' ? undefined : meta.repoFullName,
      localProjectId: meta.project?.kind === 'local' ? meta.project.localProjectId : undefined,
      logger: this.logger,
      events: createWorktreeScriptHistoryRecorder({
        sessionDoc,
        sessionId,
        phase: 'cleanup',
        logger: this.logger,
        backend: await createSessionBackend(sessionDoc, meta),
      }),
    });
  }

  /**
   * Session docs of every machine flow through the same watcher; only this
   * machine's Sessions (or ones whose runtime this daemon still holds) get
   * their runtime released here. Other machines release their own.
   */
  private async isSessionOwnedByThisMachine(sessionId: SessionId): Promise<boolean> {
    if (this.sessionManager.hasSession(sessionId) || this.store.has(sessionId)) {
      return true;
    }
    const snapshot = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    return (snapshot?.meta as SessionMeta | undefined)?.machineId === this.machineId;
  }

  private async handleSessionArchiveChanged(sessionId: SessionId): Promise<void> {
    try {
      if (!(await this.isSessionOwnedByThisMachine(sessionId))) return;
      const current = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
      if (!current?.meta || isLoroRepoDocDeleted(current)) return;
      if ((current.meta as SessionMeta).isArchived === true) {
        try {
          this.workspaceDocument.releaseArchivedPluginSession(sessionId);
        } catch (error) {
          this.logger.warn(
            `[${sessionId}] Failed to release plugin session receipt: ${formatErrorMessage(error)}`
          );
        }
        await this.releaseArchivedSessionRuntime(sessionId);
      } else {
        try {
          await this.sessionManager.syncNativeSessionArchive(sessionId, false);
        } catch (error) {
          this.sessionManager.reportNativeArchiveFailure(sessionId, error);
        }
      }
    } catch (error) {
      this.logger.error(
        `[${sessionId}] Archive state reconciliation failed: ${formatErrorMessage(error)}`
      );
    }
    void this.worktreeGc.schedule();
  }

  /**
   * Everything archiving needs from the daemon except disk: presence,
   * terminals, ACP state, preview tunnel, child Sessions, and the agent
   * process. Idempotent, so repeated observations of the same archive are
   * harmless.
   */
  private async releaseArchivedSessionRuntime(
    sessionId: SessionId,
    options: { writeIdleStatus?: boolean } = {}
  ): Promise<void> {
    this.logger.debug(`[${sessionId}] Releasing archived session runtime`);
    this.executionService.withdrawNativeWorkCompletion(sessionId);

    this.clearSessionActivePresence(sessionId);
    this.closeSessionTerminals?.(sessionId);

    await Promise.all([
      this.iosSimulatorService.closeSession(sessionId),
      this.androidEmulatorService.closeSession(sessionId),
    ]);
    if (this.store.has(sessionId) || this.sessionManager.hasSession(sessionId)) {
      await this.cancelPendingInteractions(sessionId);
      await this.finalizeACPState(sessionId);
    }
    await this.previewService.closeSessionPreviewForCleanup(sessionId, 'Session archived');
    await this.terminateActiveChildSessions(sessionId, 'Parent session archived');

    let releaseFailure: string | undefined;
    if (this.sessionManager.hasSession(sessionId)) {
      this.logger.debug(`[${sessionId}] Terminating active session`);
      releaseFailure = await this.terminateSessionForRelease(sessionId);
      if (options.writeIdleStatus !== false) {
        await this.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId), {
          status: SessionStatusFactory.idle(),
        } as Partial<SessionMeta>);
      }
    }

    await this.sessionManager.archiveSession(sessionId, {
      releaseFailure,
      recordWarning: (warning) => this.recordAgentWarning(sessionId, warning),
    });
    this.pluginTurnEvents.publish(
      sessionId,
      async () => (await this.workspaceDocument.getOrCreateSessionDoc(sessionId)).getMetaState(),
      async () => ({ type: 'session.archived' })
    );
    if (this.store.has(sessionId)) {
      this.store.get(sessionId).logger = null;
    }
    this.logger.debug(`[${sessionId}] Archived session runtime released`);
  }

  private async handleSessionDeleted(sessionId: SessionId): Promise<void> {
    if (this.deletedSessionIds.has(sessionId)) {
      return;
    }
    if (!(await this.isSessionOwnedByThisMachine(sessionId))) {
      return;
    }
    this.logger.debug(`[${sessionId}] Session doc deleted; releasing runtime`);
    try {
      // Never write into a deleted doc: the idle-status patch stays archive-only.
      await this.releaseArchivedSessionRuntime(sessionId, { writeIdleStatus: false });
    } catch (error) {
      this.logger.error(
        `[${sessionId}] Failed to release deleted session runtime: ${formatErrorMessage(error)}`
      );
    }

    // Point of no return for the daemon's view of the doc: stop accepting late
    // ACP output and drop any retained retry timer/buffer, otherwise a failed
    // tail flush could write into a deleted document.
    this.deletedSessionIds.add(sessionId);
    await this.quiesceACPFlushForDeletion(sessionId);
    try {
      const { forgetPluginToolResults } = await import('../plugins/tool-result-history');
      forgetPluginToolResults(this.workspaceDocument.pluginResultRepository, sessionId);
    } catch (error) {
      this.logger.warn(`[${sessionId}] Plugin result cleanup failed: ${formatErrorMessage(error)}`);
    }

    try {
      // Transient non-owner open: skip the open-time maintenance writes so this
      // does not contend on the shared WAL store's write lock.
      this.operationCoordinator.assertInboxAvailable();
      const operationStore = new LodyOperationStore(
        getLodyOperationStorePath(this.machineId),
        undefined,
        { maintenance: false }
      );
      try {
        operationStore.deleteRequesterSession(sessionId);
      } finally {
        operationStore.close();
      }
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to delete requester-private Operation data: ${formatErrorMessage(error)}`
      );
    }

    try {
      await this.deleteMachineFlockCommandRow(machineFlockKeys.sessionLaunchConfig(sessionId));
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to remove legacy session launch config row: ${formatErrorMessage(error)}`
      );
    }

    // Some best-effort deletion tails may consult transient session state for
    // diagnostics. Re-assert the deletion barrier before returning so those
    // reads cannot leave an empty state record behind.
    this.authenticToolCallsBySession?.delete(sessionId);
    this.store.deleteSession(sessionId);
    void this.worktreeGc.schedule();
  }

  private async discardLegacySessionCommands(): Promise<void> {
    try {
      const handle = await this.workspaceDocument.repo.openFlockDoc(
        this.getMachineFlockDocIdForMachine()
      );
      const rows = readMachineFlockRowsFromFlock(handle.flock, {
        families: [...LEGACY_SESSION_COMMAND_FAMILIES],
      });
      let discarded = 0;
      for (const row of Object.values(rows)) {
        const kind = parseMachineFlockKey(row.key)?.kind;
        if (kind !== 'archiveSessionCommand' && kind !== 'deleteSessionCommand') continue;
        if (await this.deleteMachineFlockCommandRow(row.key)) discarded += 1;
      }
      const machineRoomId = getMachineRoomId(this.machineId);
      const machineMeta = (await this.workspaceDocument.repo.getDocMeta(machineRoomId))?.meta as
        | MachineLegacyMetaFields
        | undefined;
      const legacyPatch: Record<string, unknown> = {};
      if (Object.keys(machineMeta?.needToArchiveSessions ?? {}).length > 0) {
        legacyPatch.needToArchiveSessions = {};
      }
      if (Object.keys(machineMeta?.needToDeleteSessions ?? {}).length > 0) {
        legacyPatch.needToDeleteSessions = {};
      }
      if (Object.keys(legacyPatch).length > 0) {
        await this.workspaceDocument.repo.upsertDocMeta(
          machineRoomId,
          legacyPatch as RepoDocMetaPatch
        );
        discarded += 1;
      }
      if (discarded > 0) {
        this.logger.debug(
          `[session-lifecycle] Discarded ${discarded} legacy archive/delete request record(s)`
        );
      }
    } catch (error) {
      this.logger.debug(
        `[session-lifecycle] Failed to discard legacy session commands: ${formatErrorMessage(error)}`
      );
    }
  }

  private async removeDeleteLocalProjectRequest(localProjectId: LocalProjectId): Promise<void> {
    try {
      const removed = await this.deleteMachineFlockCommandRow(
        machineFlockKeys.deleteLocalProjectCommand(localProjectId)
      );
      if (removed) {
        this.logger.debug(`[local-project] Delete request removed (${localProjectId})`);
      } else {
        this.logger.debug(`[local-project] Delete request already cleared (${localProjectId})`);
      }
    } catch (error) {
      this.logger.debug(
        `[local-project] Failed to remove delete request (${localProjectId}): ${formatErrorMessage(
          error
        )}`
      );
    }
  }

  private async processDeleteLocalProjectRequests(): Promise<void> {
    const snapshot = await this.readMachineCommandSnapshot();
    const localProjectEntries = snapshot.deleteLocalProjectEntries;
    if (localProjectEntries.length === 0) {
      this.logger.debug('[local-project] No pending delete requests');
      return;
    }

    this.logger.debug(`[local-project] Processing ${localProjectEntries.length} delete request(s)`);
    for (const [localProjectId, command] of localProjectEntries) {
      if (command.status === 'completed') {
        continue;
      }
      if (this.deleteLocalProjectInFlight.has(localProjectId)) {
        this.logger.debug(`[local-project] ${localProjectId} already in progress`);
        continue;
      }
      this.deleteLocalProjectInFlight.add(localProjectId);
      try {
        const cleanupResult = await this.deleteLocalProjectResources(localProjectId, command);
        if (command.cleanupWorktrees && cleanupResult) {
          await this.writeMachineFlockRow({
            key: machineFlockKeys.deleteLocalProjectCommand(localProjectId),
            value: { ...command, status: 'completed', cleanupResult },
          });
        } else {
          await this.removeDeleteLocalProjectRequest(localProjectId);
        }
      } catch (error) {
        this.logger.error(
          `[local-project] Failed to delete ${localProjectId}: ${formatErrorMessage(error)}`
        );
      } finally {
        this.deleteLocalProjectInFlight.delete(localProjectId);
      }
    }
  }

  private async cleanupLocalProjectWorktreeSetup(localProjectId: LocalProjectId): Promise<void> {
    if (!this.cleanupLocalProjectWorktreeSetupIfUnreferenced) {
      return;
    }
    try {
      await this.cleanupLocalProjectWorktreeSetupIfUnreferenced(localProjectId);
    } catch (error) {
      this.logger.debug(
        `[local-project] Failed to cleanup worktree setup for ${localProjectId}: ${formatErrorMessage(
          error
        )}`
      );
    }
  }

  private async archiveLocalProjectSessions(localProjectId: LocalProjectId): Promise<void> {
    const sessions = (await listAliveSessionMetas(this.workspaceDocument)).filter(({ meta }) =>
      isSessionInLocalProjectRemovalScope(meta, {
        machineId: this.machineId,
        localProjectId,
      })
    );
    if (sessions.length === 0) return;

    const rootSessions = sessions.filter(
      ({ meta }) => meta.isArchived !== true && !meta.parentSessionId
    );
    const archivedRootSessionIds = new Set(rootSessions.map(({ meta }) => meta.id));
    for (const { roomId, meta } of rootSessions) {
      await this.releaseArchivedSessionRuntime(meta.id);
      await this.workspaceDocument.repo.upsertDocMeta(roomId, {
        isArchived: true,
        status: SessionStatusFactory.idle(),
      } as Partial<SessionMeta>);
    }

    for (const { roomId, meta } of sessions) {
      if (archivedRootSessionIds.has(meta.id)) continue;
      if (this.sessionManager.hasSession(meta.id)) {
        await this.releaseArchivedSessionRuntime(meta.id);
      }
      if (meta.isArchived === true) continue;
      await this.workspaceDocument.repo.upsertDocMeta(roomId, {
        isArchived: true,
        status: SessionStatusFactory.idle(),
      } as Partial<SessionMeta>);
    }

    this.logger.debug(
      `[local-project] Processed ${sessions.length} session(s) before removing ${localProjectId}`
    );
  }

  private async deleteLocalProjectResources(
    localProjectId: LocalProjectId,
    command: MachineDeleteLocalProjectCommand
  ): Promise<MachineDeleteLocalProjectCommand['cleanupResult'] | undefined> {
    this.localProjectWorktreeRemovalInFlight += 1;
    try {
      await this.worktreeGc.waitForIdle?.();
      return await this.deleteLocalProjectResourcesInner(localProjectId, command);
    } finally {
      this.localProjectWorktreeRemovalInFlight -= 1;
    }
  }

  private async deleteLocalProjectResourcesInner(
    localProjectId: LocalProjectId,
    command: MachineDeleteLocalProjectCommand
  ): Promise<MachineDeleteLocalProjectCommand['cleanupResult'] | undefined> {
    const existingProject = await resolveWorkspaceLocalProject(
      this.workspaceDocument.repo,
      this.workspaceId,
      this.machineId,
      localProjectId
    );
    if (!existingProject && !command.cleanupWorktrees) {
      this.logger.debug(`[local-project] ${localProjectId} already removed`);
      await this.cleanupLocalProjectWorktreeSetup(localProjectId);
      return undefined;
    }

    if (existingProject && !shouldApplyMachineDeleteLocalProjectCommand(existingProject, command)) {
      this.logger.debug(
        `[local-project] Skipping stale delete request for ${localProjectId}; project was created after the request`
      );
      return undefined;
    }

    if (existingProject) {
      const catalogId = getWorkspaceFlockDocId(this.workspaceId);
      // Borrow the daemon's retained catalog reader, including local-only readiness.
      // A missing baseline is not an empty list of references.
      if (
        !(await this.workspaceDocument.catalogBaselineReady(
          catalogId,
          SYNC_CONFIRMATION_TIMEOUT_MS
        ))
      ) {
        throw new Error('Project catalog is not ready');
      }
      const catalog = await this.workspaceDocument.repo.openFlockDoc(catalogId);
      const projects = readWorkspaceProjectsFromFlock(catalog.flock);
      const sessions = (await listAliveSessionMetas(this.workspaceDocument)).map(
        ({ meta }) => meta
      );
      if (isLocalProjectReferenced(existingProject, this.machineId, projects, sessions)) {
        await upsertMachineLocalProject(
          this.workspaceDocument.repo,
          this.workspaceId,
          this.machineId,
          existingProject,
          undefined,
          { sync: this.workspaceDocument, reason: 'local-project-unlink', standaloneVisible: false }
        );
        return undefined;
      }
    }

    await this.archiveLocalProjectSessions(localProjectId);

    let cleanupResult: MachineDeleteLocalProjectCommand['cleanupResult'];
    const originalRootPath = existingProject?.rootPath ?? command.originalRootPath;
    if (command.cleanupWorktrees && originalRootPath) {
      const sessions = (await listAliveSessionMetas(this.workspaceDocument)).map(
        ({ meta }) => meta
      );
      cleanupResult = await cleanupLocalProjectWorktrees({
        machineId: this.machineId,
        localProjectId,
        originalRootPath,
        sessions,
        logger: this.logger,
      });
    }

    if (existingProject) {
      await removeMachineLocalProject(
        this.workspaceDocument.repo,
        this.workspaceId,
        this.machineId,
        localProjectId,
        undefined,
        { sync: this.workspaceDocument, reason: 'local-project-delete-command' }
      );
      this.logger.debug(
        `[local-project] Removed ${existingProject.name} (${existingProject.rootPath})`
      );
    }
    await this.cleanupLocalProjectWorktreeSetup(localProjectId);
    return cleanupResult;
  }

  /**
   * Archive and delete release the Session whether or not every process tree
   * could be proven gone: the Session is not reused, so a survivor is an
   * orphan to report, not a reason to leave the archive half done.
   */
  private async terminateSessionForRelease(sessionId: SessionId): Promise<string | undefined> {
    this.executionService.withdrawNativeWorkCompletion(sessionId);
    try {
      await this.sessionManager.terminateSession(sessionId, true);
      return undefined;
    } catch (error) {
      this.logger.warn(
        `[${sessionId}] Releasing the session although its processes could not all be terminated: ${formatErrorMessage(error)}`
      );
      return `Session processes could not all be terminated: ${formatErrorMessage(error)}`;
    }
  }

  private async terminateActiveChildSessions(
    parentSessionId: SessionId,
    reason: string
  ): Promise<void> {
    const childSessionIds = this.sessionManager.getActiveChildSessionIds(parentSessionId);
    if (childSessionIds.length === 0) {
      return;
    }

    this.logger.debug(
      `[${parentSessionId}] Terminating ${childSessionIds.length} active child session(s) before workspace cleanup`
    );
    await Promise.all(
      childSessionIds.map(async (childSessionId) => {
        this.clearSessionActivePresence(childSessionId);
        this.closeSessionTerminals?.(childSessionId);
        await Promise.all([
          this.iosSimulatorService.closeSession(childSessionId),
          this.androidEmulatorService.closeSession(childSessionId),
        ]);
        await this.cancelPendingInteractions(childSessionId);
        await this.finalizeACPState(childSessionId);
        await this.previewService.closeSessionPreviewForCleanup(childSessionId, reason);
        await this.terminateSessionForRelease(childSessionId);
        this.store.get(childSessionId).logger = null;
      })
    );
  }

  private recordLiveActivity(sessionId: SessionId, notification: AcpSessionNotification): void {
    const previous = this.liveActivityBySession.get(sessionId);
    const update = notification.update as {
      sessionUpdate: string;
      toolCallId?: string;
      title?: string | null;
      status?: string | null;
    };
    let actionToolCallId = previous?.actionToolCallId;
    let actionTitle = previous?.actionTitle;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const finished = update.status === 'completed' || update.status === 'failed';
      if (finished && actionToolCallId === update.toolCallId) {
        actionToolCallId = undefined;
        actionTitle = undefined;
      } else if (!finished && update.toolCallId && update.title) {
        actionToolCallId = update.toolCallId;
        actionTitle = Array.from(truncateToolTitleForHistory(update.title)).slice(0, 200).join('');
      }
    }
    this.liveActivityBySession.set(sessionId, {
      lastOutputAt: Date.now(),
      ...(actionTitle ? { actionToolCallId, actionTitle } : {}),
    });
  }

  /**
   * Best-effort activity of a busy Session from local state. Any failure omits
   * it, so the caller keeps the ordinary live status.
   */
  private async readSessionLiveActivity(
    sessionId: SessionId
  ): Promise<SessionLiveActivity | undefined> {
    if (sessionId.startsWith('ps1_')) return undefined;
    const execution = this.executionService.getExecutionSnapshot(sessionId);
    if (!execution.hasActiveTurn || !execution.activeTurnId) return undefined;
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const history = (await this.getSessionBackend(sessionDoc)).history;
      let turnStartedAt: number | undefined;
      let queuedInputs = 0;
      // Shallow rows only: queued inputs follow the running turn, within a bounded tail.
      const rows = history.readLatestDirectoryPage
        ? (await history.readLatestDirectoryPage(50)).rows
        : await (async () => {
            const total = await history.count();
            return history.readDirectory(Math.max(0, total - 50), total);
          })();
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index]?.scalars;
        if (!row) continue;
        if (row.id === execution.activeTurnId) {
          const started = Date.parse(row.timestamp);
          if (Number.isFinite(started)) turnStartedAt = started;
          break;
        }
        if (row.role === 'user' && (row.status === 'pending' || row.status === 'pending_apply'))
          queuedInputs += 1;
      }
      const tracked = this.liveActivityBySession.get(sessionId);
      return {
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
        ...(tracked ? { lastOutputAt: tracked.lastOutputAt } : {}),
        ...(tracked?.actionTitle ? { currentAction: tracked.actionTitle } : {}),
        queuedInputs,
      };
    } catch (error) {
      this.logger.debug(`[${sessionId}] Live activity unavailable: ${formatErrorMessage(error)}`);
      return undefined;
    }
  }

  private enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void {
    if (this.deletedSessionIds.has(sessionId)) {
      this.logger.debug(
        `[${sessionId}] Dropping ACP update after permanent deletion reached its commit boundary`
      );
      return;
    }
    if (this.store.recordSuppressedAcpReplay(sessionId)) {
      return;
    }
    const state = this.store.get(sessionId);
    const target = this.store.getCurrentACPUpdateTarget(sessionId);
    const { update: event } = update;
    const isConfigSelection =
      event.sessionUpdate === 'config_option_update' ||
      event.sessionUpdate === 'current_mode_update';
    if (
      event.sessionUpdate === 'config_option_update' &&
      (!target || state.applyingConfigDepth > 0)
    ) {
      this.recordSessionObservedModelConfigOptions(
        sessionId,
        normalizeConfigOptions(event.configOptions)
      );
      return;
    }
    if (state.applyingConfigDepth > 0 && isConfigSelection) {
      return;
    }
    if (target) this.recordLiveActivity(sessionId, update);
    if (!target && event.sessionUpdate === 'available_commands_update') {
      // Standard agents advertise commands right after session/new, before any assistant entry.
      this.persistOutOfTurnAvailableCommands(sessionId, update);
      return;
    }
    if (!target) {
      this.logger.debug(
        `[${sessionId}] Dropping ACP update without an active/finalized assistant entry target (${update.update.sessionUpdate})`
      );
      return;
    }
    const isVisible = this.isVisibleACPUpdate(update.update);
    if (target.source === 'finalized_turn') {
      const reportsSessionActivity =
        this.sessionManager.getSession(sessionId)?.agentClient?.reportsSessionActivity() ?? false;
      if (reportsSessionActivity || isVisible) {
        this.touchSession(sessionId);
      }
      if (!reportsSessionActivity && isVisible) {
        this.sessionActivePresence.native.noteLateActivity(sessionId, getServerNow());
      }
    }
    this.recordTurnEvent(sessionId, target.turnEpoch, isVisible);
    state.acpUpdateBuffer.push({
      operationId: uuidV4(),
      notification: update,
      ...(isConfigSelection ? { configGeneration: state.configGeneration } : {}),
      target,
    });
    this.scheduleFlushACPUpdates(sessionId);
  }

  private persistOutOfTurnAvailableCommands(
    sessionId: SessionId,
    notification: AcpSessionNotification
  ): void {
    const patch = getAcpRuntimeConfigPatch(notification);
    if (!patch) return;
    void (async () => {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      await backend.applyAcpRuntimeConfigPatchToCurrentSnapshot(patch);
    })().catch((error: unknown) => {
      this.logger.debug(
        `[${sessionId}] Failed to persist out-of-turn ACP commands: ${formatErrorMessage(error)}`
      );
    });
  }

  private clearScheduledACPFlush(sessionId: SessionId): void {
    const state = this.store.get(sessionId);
    if (!state.acpFlushTimer) {
      return;
    }
    clearTimeout(state.acpFlushTimer);
    state.acpFlushTimer = null;
  }

  private async quiesceACPFlushForDeletion(sessionId: SessionId): Promise<void> {
    // Capture the state object once. Concurrent idempotent delete workers may
    // remove it from the store while this function awaits; calling store.get()
    // again after that point would recreate an empty record for a deleted doc.
    const state = this.store.has(sessionId) ? this.store.get(sessionId) : null;
    if (state?.acpFlushTimer) {
      clearTimeout(state.acpFlushTimer);
      state.acpFlushTimer = null;
    }
    const inFlight = state?.acpFlushInFlight;
    if (inFlight) {
      await inFlight;
    }
    // The in-flight finally callback observes deletedSessionIds and cannot
    // schedule a successor, but clear once more in case a timer was already
    // installed immediately before the deletion barrier.
    if (state?.acpFlushTimer) {
      clearTimeout(state.acpFlushTimer);
      state.acpFlushTimer = null;
    }
    if (state) {
      state.acpUpdateBuffer = [];
    }
    await this.quiesceCodeCollabTurnPersistenceForDeletion(sessionId);
    this.authenticToolCallsBySession?.delete(sessionId);
    this.store.deleteSession(sessionId);
  }

  private startACPUpdateFlush(sessionId: SessionId): Promise<void> | null {
    if (this.deletedSessionIds.has(sessionId)) {
      return null;
    }
    const state = this.store.get(sessionId);
    if (state.acpFlushInFlight) {
      return state.acpFlushInFlight;
    }

    let failed = false;
    const flushPromise = this.flushACPUpdates(sessionId)
      .then(() => {
        state.acpFlushConsecutiveFailures = 0;
      })
      .catch((error: unknown) => {
        failed = true;
        state.acpFlushConsecutiveFailures += 1;
        const detail = formatErrorMessage(error, { includeStack: true });
        this.logger.error(`[${sessionId}] Failed to flush ACP updates: ${detail}`);
      })
      .finally(() => {
        state.acpFlushInFlight = null;
        if (this.deletedSessionIds.has(sessionId)) {
          return;
        }
        if (state.acpUpdateBuffer.length === 0) {
          return;
        }
        if (
          failed &&
          state.acpFlushConsecutiveFailures >= MessageHandler.ACP_MAX_AUTOMATIC_FLUSH_FAILURES
        ) {
          this.logger.warn(
            `[${sessionId}] Pausing automatic ACP flush retries after ${state.acpFlushConsecutiveFailures} consecutive failures; buffered updates remain for a later notification or explicit drain`
          );
          return;
        }
        const retryDelayMs = failed
          ? Math.min(
              MessageHandler.ACP_FLUSH_RETRY_BASE_DELAY_MS *
                2 ** Math.max(0, state.acpFlushConsecutiveFailures - 1),
              MessageHandler.ACP_FLUSH_RETRY_MAX_DELAY_MS
            )
          : undefined;
        this.scheduleFlushACPUpdates(sessionId, retryDelayMs);
      });

    state.acpFlushInFlight = flushPromise;
    return flushPromise;
  }

  /**
   * Schedule a flush of ACP updates for the given session.
   * If a flush is already in progress, the new updates will be picked up
   * after the current flush completes (via the buffer check in flushACPUpdates).
   */
  private scheduleFlushACPUpdates(sessionId: SessionId, retryDelayMs?: number): void {
    if (this.deletedSessionIds.has(sessionId)) {
      return;
    }
    const state = this.store.get(sessionId);
    if (state.acpFlushInFlight || state.acpFlushTimer) {
      return;
    }
    const batchWindowMs =
      retryDelayMs ??
      (state.acpFlushCountInTurn === 0
        ? MessageHandler.ACP_INITIAL_UPDATE_BATCH_WINDOW_MS
        : MessageHandler.ACP_SUBSEQUENT_UPDATE_BATCH_WINDOW_MS);
    const timer = setTimeout(() => {
      state.acpFlushTimer = null;
      void this.startACPUpdateFlush(sessionId);
    }, batchWindowMs);
    timer.unref?.();
    state.acpFlushTimer = timer;
  }

  private async flushACPUpdatesNow(sessionId: SessionId): Promise<void> {
    const span = startTraceSpan(this.logger, 'acp.flush_updates_now', {
      sessionId,
      turnId: this.store.getTurnId(sessionId),
    });
    const state = this.store.get(sessionId);
    // Failed flushes re-queue their batch (at-least-once), so a persistently
    // failing append could otherwise spin this drain loop forever. Give up
    // after a bounded number of rounds; re-queued updates stay buffered for
    // the next trigger instead of being lost.
    let flushRounds = 0;
    try {
      this.clearScheduledACPFlush(sessionId);

      while (true) {
        if (!state.acpFlushInFlight) {
          if (state.acpUpdateBuffer.length === 0) {
            span.end({ pendingUpdates: 0 });
            return;
          }
          void this.startACPUpdateFlush(sessionId);
        }

        const inFlight = state.acpFlushInFlight;
        if (!inFlight) {
          span.end({ pendingUpdates: state.acpUpdateBuffer.length });
          return;
        }

        await inFlight;
        this.clearScheduledACPFlush(sessionId);

        if (state.acpUpdateBuffer.length === 0 && !state.acpFlushInFlight) {
          span.end({ pendingUpdates: 0 });
          return;
        }
        flushRounds += 1;
        if (flushRounds >= 5) {
          this.logger.warn(
            `[${sessionId}] Giving up ACP flush drain after ${flushRounds} rounds; ${state.acpUpdateBuffer.length} updates stay buffered for the next flush trigger`
          );
          span.end({ pendingUpdates: state.acpUpdateBuffer.length });
          return;
        }
      }
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  private summarizeACPUpdateBatch(batch: readonly AcpSessionNotification[]): string {
    const bySessionUpdate: Record<string, number> = {};
    const contentTypes: Record<string, number> = {};
    for (const message of batch) {
      const update = message.update;
      const updateType = update?.sessionUpdate ?? 'unknown';
      bySessionUpdate[updateType] = (bySessionUpdate[updateType] ?? 0) + 1;

      switch (update.sessionUpdate) {
        case 'agent_message_chunk':
        case 'agent_thought_chunk':
        case 'tool_call':
        case 'tool_call_update': {
          if ('content' in update) {
            const content = update.content;
            if (content && typeof content === 'object' && 'type' in content) {
              const type = (content as { type?: unknown }).type;
              if (typeof type === 'string') {
                contentTypes[type] = (contentTypes[type] ?? 0) + 1;
              } else {
                contentTypes.unknown = (contentTypes.unknown ?? 0) + 1;
              }
            }
          }
          break;
        }
        default:
          break;
      }
    }

    return JSON.stringify({
      total: batch.length,
      bySessionUpdate,
      contentTypes,
    });
  }

  private groupBufferedACPUpdates(queue: readonly BufferedACPUpdate[]): ACPUpdateGroup[] {
    const groups = new Map<string, ACPUpdateGroup>();
    for (const item of queue) {
      const { assistantEntryId, turnEpoch, source } = item.target;
      const key = `${assistantEntryId}\0${turnEpoch}\0${source}`;
      const existing = groups.get(key);
      if (existing) {
        existing.updates.push(item);
      } else {
        groups.set(key, { target: item.target, updates: [item], consumed: 0 });
      }
    }
    return [...groups.values()];
  }

  private summarizeModelInfo(model: ModelInfo | undefined): Record<string, unknown> | null {
    if (!model) return null;
    const meta = model._meta;
    const metaRecord =
      meta && typeof meta === 'object' && !Array.isArray(meta)
        ? (meta as Record<string, unknown>)
        : null;
    const metaKeys = metaRecord ? Object.keys(metaRecord) : [];
    const undefinedMetaKeys = metaRecord
      ? metaKeys.filter((key) => metaRecord[key] === undefined).slice(0, 10)
      : [];
    return {
      modelId: model.modelId,
      name: model.name,
      descriptionType: typeof model.description,
      metaType: meta === null ? 'null' : Array.isArray(meta) ? 'array' : typeof meta,
      metaKeys: metaKeys.length,
      undefinedMetaKeys,
    };
  }

  private sanitizeModelInfoForHistory(model: ModelInfo | undefined): ModelInfo | undefined {
    if (!model) return undefined;
    const out: ModelInfo = {
      modelId: model.modelId,
      name: model.name,
    };
    if (typeof model.description === 'string' || model.description === null) {
      out.description = model.description;
    }
    return out;
  }

  private recordAuthenticEncryptedToolCalls(
    sessionId: SessionId,
    assistantEntryId: string,
    persistedNotifications: readonly AcpSessionNotification[],
    model?: ModelInfo
  ): void {
    if (!this.workspaceDocument.isEncryptedWorkspace?.()) return;
    const toolUpdates = persistedNotifications.filter((notification) => {
      if (
        notification.update.sessionUpdate !== 'tool_call' &&
        notification.update.sessionUpdate !== 'tool_call_update'
      ) {
        return false;
      }
      const toolCallId = (notification.update as { toolCallId?: unknown }).toolCallId;
      return typeof toolCallId === 'string' && toolCallId.length > 0;
    });
    if (toolUpdates.length === 0) return;
    let turns = this.authenticToolCallsBySession?.get(sessionId);
    if (!turns) {
      turns = new Map<string, SessionHistoryInput>();
      this.authenticToolCallsBySession?.set(sessionId, turns);
    }
    const seed: SessionHistoryInput[] = [...turns.values()];
    if (!turns.has(assistantEntryId)) {
      seed.push({
        id: assistantEntryId,
        role: 'assistant',
        timestamp: new Date(getServerNow()).toISOString(),
        items: [],
        fileDiff: [],
      });
    }
    const next = planAgentHistoryMutation(
      seed,
      toolUpdates.map((value) => ({ kind: 'notification' as const, value })),
      model,
      { targetAssistantEntryId: assistantEntryId }
    ).history;
    for (const entry of next) {
      if (entry.role !== 'assistant' || !entry.id) continue;
      if (turns.has(entry.id)) turns.delete(entry.id);
      turns.set(entry.id, entry);
    }
    while (turns.size > 16) {
      const oldestTurnId = turns.keys().next().value;
      if (oldestTurnId === undefined) break;
      turns.delete(oldestTurnId);
    }
    const sessionListeners = this.authenticToolCallListenersBySession?.get(sessionId);
    if (sessionListeners && sessionListeners.size > 0) {
      const touchedIds = new Set<string>();
      for (const notification of toolUpdates) {
        const toolCallId = (notification.update as { toolCallId?: unknown }).toolCallId;
        if (typeof toolCallId === 'string' && sessionListeners.has(toolCallId)) {
          touchedIds.add(toolCallId);
        }
      }
      for (const toolCallId of touchedIds) {
        const latest = this.findAuthenticEncryptedToolCall(sessionId, assistantEntryId, toolCallId);
        if (
          !latest ||
          typeof latest !== 'object' ||
          Array.isArray(latest) ||
          (latest as { type?: unknown }).type !== 'tool_call'
        ) {
          continue;
        }
        const listeners = sessionListeners.get(toolCallId);
        if (!listeners) continue;
        for (const listener of [...listeners]) {
          listener(latest as Extract<MessageContent, { type: 'tool_call' }>);
        }
      }
    }
  }

  private subscribeAuthenticEncryptedToolCall(
    sessionId: SessionId,
    toolCallId: string,
    listener: (toolCall: Extract<MessageContent, { type: 'tool_call' }>) => void
  ): () => void {
    this.authenticToolCallListenersBySession ??= new Map();
    let byTool = this.authenticToolCallListenersBySession.get(sessionId);
    if (!byTool) {
      byTool = new Map();
      this.authenticToolCallListenersBySession.set(sessionId, byTool);
    }
    let listeners = byTool.get(toolCallId);
    if (!listeners) {
      listeners = new Set();
      byTool.set(toolCallId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) byTool.delete(toolCallId);
      if (byTool.size === 0) this.authenticToolCallListenersBySession?.delete(sessionId);
    };
  }

  private recordAuthenticEncryptedPermissionToolCall(
    sessionId: SessionId,
    assistantEntryId: string | undefined,
    requestId: string,
    request: RequestPermissionRequest
  ): Extract<MessageContent, { type: 'tool_call' }> {
    const prior = this.findAuthenticEncryptedToolCall(
      sessionId,
      assistantEntryId,
      request.toolCall.toolCallId
    );
    const merged = applyPermissionRequestToToolCall(requestId, request, prior);
    if (assistantEntryId && this.workspaceDocument.isEncryptedWorkspace?.()) {
      let turns = this.authenticToolCallsBySession?.get(sessionId);
      if (!turns) {
        turns = new Map<string, SessionHistoryInput>();
        this.authenticToolCallsBySession?.set(sessionId, turns);
      }
      let targetTurnId = assistantEntryId;
      if (
        !turns
          .get(targetTurnId)
          ?.items?.some(
            (item) => item.type === 'tool_call' && item.toolCallId === merged.toolCallId
          )
      ) {
        for (const [id, entry] of [...turns.entries()].reverse()) {
          if (
            entry.role === 'assistant' &&
            Array.isArray(entry.items) &&
            entry.items.some(
              (item) => item.type === 'tool_call' && item.toolCallId === merged.toolCallId
            )
          ) {
            targetTurnId = id;
            break;
          }
        }
      }
      const existing = turns.get(targetTurnId);
      const items = Array.isArray(existing?.items) ? [...existing.items] : [];
      const existingIdx = items.findIndex(
        (item) => item.type === 'tool_call' && item.toolCallId === merged.toolCallId
      );
      if (existingIdx >= 0) items[existingIdx] = merged;
      else items.push(merged);
      const updated: SessionHistoryInput = existing
        ? { ...existing, items }
        : {
            id: targetTurnId,
            role: 'assistant',
            timestamp: new Date(getServerNow()).toISOString(),
            items,
            fileDiff: [],
          };
      turns.delete(targetTurnId);
      turns.set(targetTurnId, updated);
      while (turns.size > 16) {
        const oldestTurnId = turns.keys().next().value;
        if (oldestTurnId === undefined) break;
        turns.delete(oldestTurnId);
      }
    }
    return merged;
  }

  private findAuthenticEncryptedToolCall(
    sessionId: SessionId,
    turnId: string | undefined,
    toolCallId: string
  ): unknown {
    const turns = this.authenticToolCallsBySession?.get(sessionId);
    if (!turns || turns.size === 0) return undefined;
    const findInEntry = (entry: SessionHistoryInput | undefined) => {
      if (!entry || entry.role !== 'assistant' || !Array.isArray(entry.items)) return undefined;
      for (const item of entry.items) {
        if (item.type === 'tool_call' && item.toolCallId === toolCallId) return item;
      }
      return undefined;
    };
    if (turnId) {
      const direct = findInEntry(turns.get(turnId));
      if (direct) return direct;
    }
    for (const entry of [...turns.values()].reverse()) {
      if (turnId && entry.id === turnId) continue;
      const found = findInEntry(entry);
      if (found) return found;
    }
    return undefined;
  }

  private async appendACPUpdatesToAssistantEntry(
    sessionDoc: SessionDocument,
    group: ACPUpdateGroup,
    modelInfo?: ModelInfo
  ): Promise<void> {
    const { sessionId } = sessionDoc;
    const { target } = group;
    const persistNotifications = async (updates: BufferedACPUpdate[]) => {
      if (updates.length === 0) {
        return;
      }
      const notifications = updates.map(({ notification }) => notification);
      const lateEvidenceOwners = new Set<string>();
      try {
        const backend = await this.getSessionBackend(sessionDoc);
        await appendACPNotificationsToAssistantEntry(
          sessionDoc,
          notifications,
          target.assistantEntryId,
          {
            logger: this.logger,
            operationIds: updates.map(({ operationId }) => operationId),
            editCallback: async (edits, assistantEntryId) => {
              // Edit tool calls (Codex apply_patch et al) bypass `fs/write_text_file` and
              // standard ACP diff blocks. Collect them so the turn-end persist can gap-fill
              // them into the diff store (old text chained from the prior recorded state),
              // keeping the turn-diff badge and its clickable content from the same source.
              const ownerTurnId = assistantEntryId ?? target.turnId;
              this.collectCodeCollabEditEvidence(sessionId, ownerTurnId, edits);
              if (ownerTurnId !== target.turnId) lateEvidenceOwners.add(ownerTurnId);
            },
            standardDiffCallback: async (diffs, assistantEntryId) => {
              const ownerTurnId = assistantEntryId ?? target.turnId;
              await this.collectCodeCollabStandardDiffs(sessionId, ownerTurnId, diffs);
              if (ownerTurnId !== target.turnId) lateEvidenceOwners.add(ownerTurnId);
            },
            onPersistedBatch: (persistedBatch, targetAssistantEntryId) => {
              this.recordAuthenticEncryptedToolCalls(
                sessionId,
                targetAssistantEntryId ?? target.assistantEntryId,
                persistedBatch,
                modelInfo
              );
            },
            backend,
          },
          modelInfo
        );
      } catch (error) {
        if (!(error instanceof HistoryWriteError)) throw error;
        // The writer rejects before committing history. Isolate deterministic
        // poison inputs instead of retaining them ahead of every later chunk.
        if (notifications.length > 1) {
          for (const update of updates) await persistNotifications([update]);
          return;
        }
        this.logger.error(`[${sessionId}] Rejected ACP history notification: ${error.message}`);
        group.consumed += 1;
        return;
      }
      await this.recordCommittedACPNotifications(sessionDoc, group, notifications);
      if (target.source === 'finalized_turn') {
        await this.persistLateCodeCollabTurnDiffs(sessionId, target.turnId);
      }
      for (const ownerTurnId of lateEvidenceOwners) {
        await this.persistLateCodeCollabTurnDiffs(sessionId, ownerTurnId);
      }
    };

    const flushNotifications = async (updates: BufferedACPUpdate[]) => {
      // Tool images are saved before history; the buffered copy keeps only the
      // reference, so a retried write never saves the same image again.
      for (const update of updates) {
        update.notification = await materializeToolImages(update.notification, {
          save: async (image) => await this.saveToolImage(sessionId, image),
          logger: this.logger,
        });
      }
      // Plan persistence has a second doc write (`setPlan`) after the history
      // batch. Keep plan and non-plan notifications at separate progress
      // boundaries, while retaining the existing coalescing semantics for
      // consecutive plan snapshots (only the latest snapshot is written).
      let batch: BufferedACPUpdate[] = [];
      for (const update of updates) {
        const isPlan = update.notification.update.sessionUpdate === 'plan';
        const batchIsPlan = batch[0]?.notification.update.sessionUpdate === 'plan';
        if (batch.length > 0 && isPlan !== batchIsPlan) {
          await persistNotifications(batch);
          batch = [];
        }
        batch.push(update);
      }
      await persistNotifications(batch);
    };

    const appendContents = async (contents: MessageContent[], operationIds: readonly string[]) => {
      if (contents.length === 0) {
        return;
      }
      const backend = await this.getSessionBackend(sessionDoc);
      await backend.applyAgentBatch({
        contents,
        operationIds,
        targetAssistantEntryId: target.assistantEntryId,
        createId: () => target.assistantEntryId,
        now: () => new Date(getServerNow()).toISOString(),
        ...(modelInfo ? { model: modelInfo } : {}),
      });
    };

    let pendingNotifications: BufferedACPUpdate[] = [];
    for (const update of group.updates) {
      const { notification } = update;
      if (!isACPAgentRichContentNotification(notification)) {
        pendingNotifications.push(update);
        continue;
      }

      await flushNotifications(pendingNotifications);
      pendingNotifications = [];

      const contents =
        update.materializedContents ??
        (await materializeACPAgentRichContent({
          workspaceId: this.workspaceId,
          sessionId,
          notification,
          logger: this.logger,
          resolveSessionWorkspaceRoot: (sessionId) => this.resolveSessionWorkspaceRoot(sessionId),
          resolveSessionFileRoots: async (sessionId) => {
            const resolved = await this.resolveCodeCollabV2Workspace(sessionId);
            if (!resolved.ok) throw new Error('Session file roots are unavailable');
            return resolved.fileRoots ?? [{ id: 'main', absolutePath: resolved.workspaceRoot }];
          },
          validateSessionImageUploadPath: async (filePath) =>
            await this.validateSessionImageUploadPath(filePath),
          uploadSessionImageFile: async (uploadArgs) =>
            await this.uploadSessionImageFile(uploadArgs),
          validateSessionFileUploadPath: async (filePath, options) =>
            await this.validateSessionFileUploadPath(filePath, options),
          uploadValidatedSessionFile: async (uploadArgs) =>
            await this.uploadValidatedSessionFile(uploadArgs),
        }));
      update.materializedContents = contents;
      try {
        await appendContents(contents, [update.operationId]);
      } catch (error) {
        if (!(error instanceof HistoryWriteError)) throw error;
        this.logger.error(
          `[${sessionId}] Rejected ACP rich-content history notification: ${error.message}`
        );
        group.consumed += 1;
        continue;
      }
      await this.recordCommittedACPNotifications(sessionDoc, group, [notification]);
    }

    await flushNotifications(pendingNotifications);
  }

  private async flushACPUpdates(sessionId: SessionId): Promise<void> {
    // Ordering barrier for RPC fast-path turns: persist nothing until the user
    // turn entry is local (or the gate times out). The buffer keeps
    // accumulating behind the in-flight flush, so this coalesces naturally.
    await this.awaitTurnHistoryGate(sessionId);
    const state = this.store.get(sessionId);
    this.clearScheduledACPFlush(sessionId);
    const queue = state.acpUpdateBuffer;
    if (queue.length === 0) {
      return;
    }
    state.acpUpdateBuffer = [];
    state.acpFlushCountInTurn += 1;
    const notifications = queue.map((item) => item.notification);
    const groups = this.groupBufferedACPUpdates(queue);
    // One span per streamed-token batch: kept out of the default file sink, but
    // still reported at debug when the flush fails or runs long.
    const span = startTraceSpan(
      this.logger,
      'acp.flush_updates_batch',
      {
        sessionId,
        turnId: this.store.getTurnId(sessionId),
        updates: notifications.length,
        groups: groups.length,
        flushCount: state.acpFlushCountInTurn,
      },
      { hot: true }
    );

    const session = this.sessionManager.getSession(sessionId);
    const modelInfo = session?.agentClient?.currentModel;
    const modelInfoForHistory = this.sanitizeModelInfoForHistory(modelInfo);
    let sessionDoc: SessionDocument | undefined;
    try {
      sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      for (const group of groups) {
        for (const buffered of group.updates) {
          if (buffered.notification.update.sessionUpdate === 'config_option_update') {
            this.recordSessionObservedModelConfigOptions(
              sessionId,
              normalizeConfigOptions(buffered.notification.update.configOptions),
              sessionDoc
            );
          }
        }
        const runtimeConfigPatch = mergeAcpRuntimeConfigUpdates(
          group.updates
            .filter(
              ({ configGeneration }) =>
                configGeneration === undefined || configGeneration === state.configGeneration
            )
            .map((update) => update.notification)
        );
        if (runtimeConfigPatch && group.target.userTurnId) {
          await backend.applyAcpRuntimeConfigPatch(group.target.userTurnId, runtimeConfigPatch);
        } else if (runtimeConfigPatch) {
          this.logger.debug(
            `[${sessionId}] Ignoring ACP runtime config update without a driving user turn`
          );
        }
        await this.appendACPUpdatesToAssistantEntry(sessionDoc, group, modelInfoForHistory);
      }
      span.end();
    } catch (error) {
      // A global-budget rejection is recoverable: unload idle docs now so the
      // retry below can fit, instead of waiting for the next idle sweep.
      reportIfLoroMemoryLimit(error);
      // A target can fail between text and attachment writes. Filter the original queue by
      // object identity so interleaved targets retain their order ahead of newly arrived input.
      const consumed = new Set(groups.flatMap((group) => group.updates.slice(0, group.consumed)));
      const unwritten = queue.filter((item) => !consumed.has(item));
      if (unwritten.length > 0) {
        state.acpUpdateBuffer = [...unwritten, ...state.acpUpdateBuffer];
      }
      span.fail(error);
      this.logger.error(
        `[${sessionId}] ACP update batch summary: ${this.summarizeACPUpdateBatch(notifications)}`
      );
      this.logger.error(
        `[${sessionId}] ACP model info: ${JSON.stringify(this.summarizeModelInfo(modelInfo))}`
      );
      try {
        const history = sessionDoc
          ? await (await this.getSessionBackend(sessionDoc)).readHistoryQuery()
          : undefined;
        this.logger.error(
          `[${sessionId}] ACP history diagnostics: ${
            history ? JSON.stringify(summarizeHistoryQuery(history)) : 'no doc'
          }`
        );
      } catch (diagnosticError) {
        this.logger.error(
          `[${sessionId}] Failed to collect ACP history diagnostics: ${formatErrorMessage(
            diagnosticError
          )}`
        );
      }
      this.logger.error(
        `[${sessionId}] ACP flush error: ${formatErrorMessage(error, { includeStack: true })}`
      );
      throw error;
    }
  }

  private async recordCommittedACPNotifications(
    sessionDoc: SessionDocument,
    group: ACPUpdateGroup,
    notifications: readonly AcpSessionNotification[]
  ): Promise<void> {
    // Once history commits, a later bookkeeping failure must never replay the content.
    group.consumed += notifications.length;
    const { sessionId } = sessionDoc;
    if (!notifications.some(({ update }) => update.sessionUpdate === 'agent_message_chunk')) return;
    const state = this.store.get(sessionId);
    if (state.turn.phase !== 'idle' || this.hasSessionActivePresence(sessionId)) {
      return;
    }
    try {
      // Explicit Bot bubbles and failures alert independently of private late ACP output.
      const { userTurnId } = group.target;
      await sessionDoc.setLastMessageAt(undefined, (meta) => ({
        alertUser: !userTurnId || !isBotWatchdogTurn(meta, userTurnId),
      }));
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to persist unread marker for out-of-turn ACP update: ${formatErrorMessage(error)}`
      );
    }
  }

  private async flushAllACPUpdates(): Promise<void> {
    for (const sessionId of this.store.sessionIds()) {
      if (this.store.hasPendingTurnWork(sessionId)) {
        await this.cancelPendingInteractions(sessionId);
        await this.finalizeACPState(sessionId);
      }
    }
  }

  private codeCollabTurnDiffKey(sessionId: SessionId, turnId: string): string {
    return `${sessionId}\0${turnId}`;
  }

  private trackCodeCollabEvidenceWrite(sessionId: SessionId, promise: Promise<void>): void {
    let pending = this.codeCollabV2PendingEvidenceWrites.get(sessionId);
    if (!pending) {
      pending = new Set();
      this.codeCollabV2PendingEvidenceWrites.set(sessionId, pending);
    }
    pending.add(promise);
    void promise
      .finally(() => {
        const latest = this.codeCollabV2PendingEvidenceWrites.get(sessionId);
        latest?.delete(promise);
        if (latest?.size === 0) {
          this.codeCollabV2PendingEvidenceWrites.delete(sessionId);
        }
      })
      .catch(() => {});
  }

  private async flushCodeCollabEvidenceWrites(sessionId: SessionId): Promise<void> {
    while (true) {
      const pending = this.codeCollabV2PendingEvidenceWrites.get(sessionId);
      if (!pending || pending.size === 0) {
        return;
      }
      const results = await Promise.allSettled([...pending]);
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.debug(
            `[${sessionId}] Code Collab v2 diff evidence collection failed: ${formatErrorMessage(
              result.reason
            )}`
          );
        }
      }
    }
  }

  private async flushAllCodeCollabEvidenceWrites(): Promise<void> {
    while (true) {
      const pending = [...this.codeCollabV2PendingEvidenceWrites.values()].flatMap((writes) => [
        ...writes,
      ]);
      if (pending.length === 0) {
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  private appendPendingCodeCollabTurnDiffEvent(
    key: string,
    event: CodeCollabV2PendingDiffStoreEvent
  ): void {
    // Fold repeated edits to the same path incrementally during a turn so a loop of
    // 30 edits to a large file retains 1 merged pair instead of 30 full copies in RAM.
    const existing = this.codeCollabV2TurnDiffs.get(key);
    if (!existing) {
      this.codeCollabV2TurnDiffs.set(key, [event]);
      return;
    }
    const priorIndex = existing.findIndex((item) => item.path === event.path);
    if (priorIndex < 0) {
      existing.push(event);
      return;
    }
    const prior = existing[priorIndex]!;
    const shouldReplaceOldText =
      prior.oldTextEvidence === 'standard-null' && event.oldTextEvidence === 'strong';
    existing[priorIndex] = {
      path: event.path,
      oldText: shouldReplaceOldText ? event.oldText : prior.oldText,
      newText: event.newText,
      oldTextEvidence: shouldReplaceOldText ? event.oldTextEvidence : prior.oldTextEvidence,
    };
  }

  private async collectCodeCollabStandardDiffs(
    sessionId: SessionId,
    turnId: string,
    diffs: readonly AcpStandardDiffBlockEvidence[]
  ): Promise<void> {
    if (diffs.length === 0) {
      return;
    }
    const resolved = await this.resolveCodeCollabV2Workspace(sessionId);
    if (!resolved.ok) {
      if (resolved.code === 'transient_io' || resolved.code === 'machine_offline') {
        throw new CodeCollabV2ServiceError(resolved.code, resolved.message, { retryable: true });
      }
      this.logger.debug(
        `[${sessionId}] Dropping Code Collab v2 standard diff evidence: ${resolved.code}`
      );
      return;
    }
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    for (const diff of diffs) {
      const event = await pendingEventFromStandardDiffEvidence({
        workspaceRoot: resolved.workspaceRoot,
        fileRoots: resolved.fileRoots,
        diff,
      });
      if (event) {
        this.appendPendingCodeCollabTurnDiffEvent(key, event);
      }
    }
  }

  private async collectCodeCollabWriteTextFileEvidence(
    sessionId: SessionId,
    evidence: AcpWriteTextFileEvidence
  ): Promise<void> {
    const turnId = this.store.getTurnId(sessionId);
    if (!turnId) {
      return;
    }
    await this.collectCodeCollabWriteEvidence(sessionId, turnId, evidence);
  }

  private async collectCodeCollabWriteEvidence(
    sessionId: SessionId,
    turnId: string,
    evidence: CodeCollabV2WriteTextFileEvidence
  ): Promise<void> {
    // Buffer the exact fs/write_text_file payload before resolving workspace
    // ownership. Resolution is retried by turn persistence; doing it here would
    // turn a transient machine/workspace lookup failure into permanent evidence
    // loss because this event is delivered only once.
    const event = pendingEventFromWriteTextFileEvidence(evidence);
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    this.appendPendingCodeCollabTurnDiffEvent(key, event);
  }

  private collectCodeCollabEditEvidence(
    sessionId: SessionId,
    turnId: string,
    edits: readonly AcpAgentEditEvidence[]
  ): void {
    if (edits.length === 0) {
      return;
    }
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    const existing = this.codeCollabV2TurnEdits.get(key) ?? [];
    existing.push(...edits);
    this.codeCollabV2TurnEdits.set(key, existing);
  }

  // Gap-fill edit-tool changes (apply_patch et al) that produced no fs/write_text_file or
  // standard ACP diff evidence by reverse-applying unified git patches / verified replacements
  // against the final on-disk files, falling back to `getLatestText` chaining only when needed.
  // Paths already covered by strong ACP evidence this turn are skipped (that evidence is exact).
  private async buildCodeCollabEditGapEvents(
    workspaceRoot: string,
    ownerSessionId: SessionId,
    acpEvents: readonly CodeCollabV2PendingDiffStoreEvent[],
    editEvidence: readonly AcpAgentEditEvidence[],
    fileRoots?: readonly SessionFileRoot[],
    signal?: AbortSignal
  ): Promise<CodeCollabV2PendingDiffStoreEvent[]> {
    if (editEvidence.length === 0) {
      return [];
    }
    const coveredRelativePaths = new Set<string>();
    for (const event of acpEvents) {
      const resolved = resolveCodeCollabV2EvidencePath(workspaceRoot, event.path, fileRoots);
      if (resolved) {
        coveredRelativePaths.add(resolved.relativePath);
      }
    }
    const result = await pendingEventsFromAgentEditEvidenceBatch({
      workspaceRoot,
      fileRoots,
      coveredRelativePaths,
      edits: editEvidence,
      getLatestText: (relativePath) =>
        this.codeCollabV2DiffStore.getLatestText({
          ownerSessionId,
          path: relativePath,
          maxRawBytes: CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes,
        }),
      signal,
    });
    if (!result.ok) {
      const { failure } = result;
      const message = `Code Collab v2 edit evidence for ${failure.path} (${failure.changeType}) could not be converted into a turn diff event; missing pre-image or unreadable current file`;
      this.logger.error(
        `[${ownerSessionId}] ${message} latestText=${failure.latestTextStatus} workspaceRoot=${workspaceRoot}`
      );
      throw new Error(message);
    }
    return [...result.events];
  }

  private async persistCodeCollabTurnDiffsOnce(
    sessionId: SessionId,
    turnId: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    signal?.throwIfAborted();
    await this.flushCodeCollabEvidenceWrites(sessionId);
    signal?.throwIfAborted();
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    const acpEvents = this.codeCollabV2TurnDiffs.get(key) ?? [];
    this.codeCollabV2TurnDiffs.delete(key);
    const editEvidence = this.codeCollabV2TurnEdits.get(key) ?? [];
    this.codeCollabV2TurnEdits.delete(key);
    if (acpEvents.length === 0 && editEvidence.length === 0) {
      return false;
    }
    try {
      const resolved = await this.resolveCodeCollabV2Workspace(sessionId);
      if (!resolved.ok) {
        if (resolved.code === 'transient_io' || resolved.code === 'machine_offline') {
          throw new CodeCollabV2ServiceError(resolved.code, resolved.message, { retryable: true });
        }
        this.logger.debug(
          `[${sessionId}] Dropping Code Collab v2 diff evidence for turn ${turnId}: ${resolved.code}`
        );
        return false;
      }
      signal?.throwIfAborted();
      const gapEvents = await this.buildCodeCollabEditGapEvents(
        resolved.workspaceRoot,
        resolved.ownerSessionId,
        acpEvents,
        editEvidence,
        resolved.fileRoots,
        signal
      );
      signal?.throwIfAborted();
      const mergedEvents = mergePendingDiffStoreEvents([...acpEvents, ...gapEvents]);
      if (mergedEvents.length === 0) {
        return false;
      }
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      const recordedAtMs = getServerNow();
      const turnStorageMetadata = await backend.getTurnStorageMetadata(turnId);
      const capturedAtMs = turnStorageMetadata?.capturedAtMs ?? recordedAtMs;
      signal?.throwIfAborted();
      const fileDiff = await this.codeCollabV2DiffStore.recordTurnDiffs({
        workspaceRoot: resolved.workspaceRoot,
        fileRoots: resolved.fileRoots,
        ownerSessionId: resolved.ownerSessionId,
        turnId,
        events: mergedEvents,
        capturedAtMs,
        recordedAtMs,
        orderKey:
          turnStorageMetadata?.orderKey ??
          `${capturedAtMs.toString().padStart(16, '0')}:${sessionId}:${turnId}`,
      });
      if (fileDiff.length === 0) {
        return false;
      }
      signal?.throwIfAborted();
      const updated =
        (
          await backend.applyHistoryAction({
            kind: 'assistant-file-diff',
            change: { kind: 'set', value: fileDiff },
            turnId,
          })
        ).matched ?? false;
      if (!updated) {
        this.logger.debug(
          `[${sessionId}] Code Collab v2 diff evidence persisted, but no assistant history entry matched turn ${turnId}`
        );
      }
      return updated;
    } catch (error) {
      if (signal?.aborted) return false;
      // A later finalized-turn update is a natural retry trigger. Put the
      // captured evidence back ahead of anything collected concurrently so a
      // transient workspace/SQLite/history failure cannot lose it.
      const concurrentAcpEvents = this.codeCollabV2TurnDiffs.get(key) ?? [];
      const concurrentEditEvidence = this.codeCollabV2TurnEdits.get(key) ?? [];
      const restoredAcpEvents = [...acpEvents, ...concurrentAcpEvents];
      const restoredEditEvidence = [...editEvidence, ...concurrentEditEvidence];
      if (restoredAcpEvents.length > 0) {
        this.codeCollabV2TurnDiffs.set(key, restoredAcpEvents);
      }
      if (restoredEditEvidence.length > 0) {
        this.codeCollabV2TurnEdits.set(key, restoredEditEvidence);
      }
      throw error;
    }
  }

  private async persistCodeCollabTurnDiffs(
    sessionId: SessionId,
    turnId: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    const discard = () => {
      this.codeCollabV2TurnDiffs.delete(key);
      this.codeCollabV2TurnEdits.delete(key);
      this.clearCodeCollabTurnRetry(sessionId, turnId);
    };
    signal?.addEventListener('abort', discard, { once: true });
    if (signal?.aborted) discard();
    const previous = this.codeCollabV2TurnPersistChains.get(key) ?? Promise.resolve();
    let persisted = false;
    const next = previous
      .catch(() => {})
      .then(async () => {
        signal?.throwIfAborted();
        persisted = await this.persistCodeCollabTurnDiffsOnce(sessionId, turnId, signal);
      });
    this.codeCollabV2TurnPersistChains.set(key, next);
    try {
      await next;
      return persisted;
    } finally {
      signal?.removeEventListener('abort', discard);
      if (this.codeCollabV2TurnPersistChains.get(key) === next) {
        this.codeCollabV2TurnPersistChains.delete(key);
      }
    }
  }

  private clearCodeCollabTurnRetry(sessionId: SessionId, turnId: string): void {
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    const timer = this.codeCollabV2TurnRetryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.codeCollabV2TurnRetryTimers.delete(key);
    }
    this.codeCollabV2TurnRetryFailures.delete(key);
  }

  private scheduleCodeCollabTurnRetry(sessionId: SessionId, turnId: string): void {
    if (this.cleanedUp || this.deletedSessionIds.has(sessionId)) {
      return;
    }
    const key = this.codeCollabTurnDiffKey(sessionId, turnId);
    if (this.codeCollabV2TurnRetryTimers.has(key)) {
      return;
    }
    const failures = (this.codeCollabV2TurnRetryFailures.get(key) ?? 0) + 1;
    this.codeCollabV2TurnRetryFailures.set(key, failures);
    if (failures > MessageHandler.CODE_COLLAB_EVIDENCE_MAX_AUTOMATIC_RETRIES) {
      this.logger.warn(
        `[${sessionId}] Pausing automatic Code Collab evidence retries for turn ${turnId} after ${failures - 1} failures; evidence remains buffered for a later trigger`
      );
      return;
    }
    const retryDelayMs = Math.min(
      MessageHandler.CODE_COLLAB_EVIDENCE_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, failures - 1),
      MessageHandler.CODE_COLLAB_EVIDENCE_RETRY_MAX_DELAY_MS
    );
    const timer = setTimeout(() => {
      this.codeCollabV2TurnRetryTimers.delete(key);
      if (this.cleanedUp || this.deletedSessionIds.has(sessionId)) {
        this.codeCollabV2TurnRetryFailures.delete(key);
        return;
      }
      void this.persistLateCodeCollabTurnDiffs(sessionId, turnId);
    }, retryDelayMs);
    timer.unref?.();
    this.codeCollabV2TurnRetryTimers.set(key, timer);
  }

  private cancelAllCodeCollabTurnRetryTimers(): void {
    for (const timer of this.codeCollabV2TurnRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.codeCollabV2TurnRetryTimers.clear();
  }

  private async drainCodeCollabTurnPersistenceForCleanup(): Promise<void> {
    this.cancelAllCodeCollabTurnRetryTimers();
    // Producers have stopped, but their async write_text_file collectors may
    // still be resolving workspace ownership. Wait until they have populated
    // the per-turn maps before taking any map/chain snapshot.
    await this.flushAllCodeCollabEvidenceWrites();
    const inFlight = [...this.codeCollabV2TurnPersistChains.values()];
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }

    // Cleanup cannot leave timer-backed evidence for the next process: these
    // maps are memory-only. Retry each retained turn directly while the diff
    // store and session documents are still alive, without replaying history.
    for (
      let round = 0;
      round < MessageHandler.CODE_COLLAB_EVIDENCE_MAX_AUTOMATIC_RETRIES;
      round += 1
    ) {
      const keys = new Set([
        ...this.codeCollabV2TurnDiffs.keys(),
        ...this.codeCollabV2TurnEdits.keys(),
      ]);
      if (keys.size === 0) {
        break;
      }
      for (const key of keys) {
        const separatorIndex = key.indexOf('\0');
        if (separatorIndex <= 0) {
          continue;
        }
        const sessionId = key.slice(0, separatorIndex) as SessionId;
        const turnId = key.slice(separatorIndex + 1);
        try {
          await this.persistCodeCollabTurnDiffs(sessionId, turnId);
        } catch (error) {
          this.logger.debug(
            `[${sessionId}] Cleanup retry ${round + 1} failed to persist Code Collab v2 evidence for turn ${turnId}: ${formatErrorMessage(error)}`
          );
        }
      }
    }

    const remainingKeys = new Set([
      ...this.codeCollabV2TurnDiffs.keys(),
      ...this.codeCollabV2TurnEdits.keys(),
    ]);
    if (remainingKeys.size > 0) {
      this.logger.warn(
        `Message handler cleanup could not persist Code Collab v2 evidence for ${remainingKeys.size} turn(s)`
      );
    }
    this.cancelAllCodeCollabTurnRetryTimers();
    this.codeCollabV2TurnRetryFailures.clear();
  }

  private async quiesceCodeCollabTurnPersistenceForDeletion(sessionId: SessionId): Promise<void> {
    const keyPrefix = `${sessionId}\0`;
    for (const [key, timer] of this.codeCollabV2TurnRetryTimers) {
      if (key.startsWith(keyPrefix)) {
        clearTimeout(timer);
        this.codeCollabV2TurnRetryTimers.delete(key);
      }
    }
    for (const key of this.codeCollabV2TurnRetryFailures.keys()) {
      if (key.startsWith(keyPrefix)) {
        this.codeCollabV2TurnRetryFailures.delete(key);
      }
    }
    await this.flushCodeCollabEvidenceWrites(sessionId);
    const inFlight = [...this.codeCollabV2TurnPersistChains]
      .filter(([key]) => key.startsWith(keyPrefix))
      .map(([, promise]) => promise);
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }
    for (const key of this.codeCollabV2TurnDiffs.keys()) {
      if (key.startsWith(keyPrefix)) {
        this.codeCollabV2TurnDiffs.delete(key);
      }
    }
    for (const key of this.codeCollabV2TurnEdits.keys()) {
      if (key.startsWith(keyPrefix)) {
        this.codeCollabV2TurnEdits.delete(key);
      }
    }
  }

  private async persistLateCodeCollabTurnDiffs(
    sessionId: SessionId,
    turnId: string
  ): Promise<void> {
    try {
      await this.persistCodeCollabTurnDiffs(sessionId, turnId);
      this.clearCodeCollabTurnRetry(sessionId, turnId);
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to persist late Code Collab v2 evidence for turn ${turnId}: ${formatErrorMessage(error)}`
      );
      this.scheduleCodeCollabTurnRetry(sessionId, turnId);
    }
  }

  private publishFinishedPluginTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    backend: SessionBackend,
    turnId: string,
    endedAt: number,
    stopReason: import('@lody/plugin-sdk').TurnStopReason
  ) {
    this.pluginTurnEvents.publish(
      sessionId,
      () => sessionDoc.getMetaState(),
      async () => {
        await backend.flushLocalWrites();
        const r = await backend.history.readTurn(turnId);
        if (
          r.state !== 'ready' ||
          r.turn.role !== 'assistant' ||
          !r.turn.finished ||
          r.turn.endedAt !== endedAt
        )
          return;
        const start = Date.parse(r.turn.timestamp);
        return {
          type: 'session.turn.completed',
          stopReason,
          turnId,
          userTurnId: r.turn.userTurnId,
          endedAt,
          ...(Number.isFinite(start) && endedAt >= start ? { durationMs: endedAt - start } : {}),
        };
      }
    );
  }

  private async finalizeACPState(
    sessionId: SessionId,
    turnId?: string,
    stopReason: import('@lody/plugin-sdk').TurnStopReason = 'unknown'
  ): Promise<void> {
    const finalizesCurrentTurn = !turnId || this.store.getTurnId(sessionId) === turnId;
    const gateToFinalize =
      finalizesCurrentTurn && this.store.has(sessionId)
        ? this.store.get(sessionId).turnHistoryGate
        : null;
    // Finalization marks the last assistant entry finished — that entry must
    // exist and be correctly ordered first, so wait for the turn history gate
    // (bounded; opens on user-turn sync or timeout).
    if (finalizesCurrentTurn) {
      await this.awaitTurnHistoryGate(sessionId);
    }
    // Capture timing data and turnId before clearing state
    const endedAt = Date.now();
    const state = this.store.get(sessionId);
    const currentTarget = this.store.getCurrentACPUpdateTarget(sessionId);
    const finalizedTarget = !turnId || currentTarget?.turnId === turnId ? currentTarget : undefined;
    const permissionWaitMs = state.permissionWaitMs || undefined;
    let historyFinalized = false;
    try {
      await this.flushSessionContextWindowUsage(sessionId);
      await this.flushACPUpdatesNow(sessionId);
      await this.flushThreadGoalHistoryPersists(sessionId);
      await this.flushCodexGeneratedImageUploads(sessionId, turnId);

      // Mark the owning assistant entry as finished and record timing.
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      // A deadline may have released output while its metadata callback is still
      // reading. Fence that callback before marking history finished, rather
      // than waiting for clearTurnState after the finalization tail. The captured
      // gate belongs to this finalization, never to a successor turn.
      gateToFinalize?.dispose();
      const preserveAsyncQuestions = Boolean(
        turnId &&
        (stopReason === 'end_turn' || stopReason === 'max_tokens') &&
        !this.deletedSessionIds.has(sessionId) &&
        this.sessionManager.getSession(sessionId)?.hasLiveAgentProcess?.() !== false
      );
      // Clear transient 'working' turnState at turn end while preserving explicit
      // 'blocked' or 'sleeping' states so the sidebar orbit ring does not spin when idle.
      await patchSessionBotMarkerFresh(this.workspaceDocument, sessionId, (current) =>
        current.turnState === 'working' ? { turnState: null } : null
      ).catch(() => undefined);
      const persisted = await backend.applyHistoryAction({
        kind: 'finish-assistant',
        turnId,
        endedAt,
        permissionWaitMs,
        ...(preserveAsyncQuestions ? { preserveAsyncQuestions: true } : {}),
      });
      historyFinalized = true;
      if (turnId && persisted.matched && finalizedTarget)
        this.publishFinishedPluginTurn(sessionId, sessionDoc, backend, turnId, endedAt, stopReason);
      if (finalizedTarget) {
        await this.flushTurnTokenUsage(sessionId, finalizedTarget.assistantEntryId);
      }
    } catch (error) {
      this.logger.error(`[${sessionId}] Failed to flush ACP updates during finalization:`, error);
      // Live execution must not publish a successful completion after failed history writes.
      // No-turn teardown remains best effort and still drains independent sessions.
      if (turnId && !historyFinalized) throw error;
    } finally {
      if (finalizedTarget) {
        this.store.rememberFinalizedTurnForLateACPUpdates(sessionId, finalizedTarget);
        // Usage that arrived after the flush above but before this late-target
        // switch is still pending for the entry; later reports flush on arrival.
        void this.flushTurnTokenUsage(sessionId, finalizedTarget.assistantEntryId);
      }
      if (turnId) {
        this.clearConversationTurnIfMatches(sessionId, turnId);
      } else {
        this.clearACPState(sessionId);
      }
      // Updates buffered during the finalization tail survive the turn clear
      // (each carries its enqueue-time target); make sure something drains them.
      if (this.store.get(sessionId).acpUpdateBuffer.length > 0) {
        this.scheduleFlushACPUpdates(sessionId);
      }
    }
  }

  private clearACPState(sessionId: SessionId): void {
    this.store.clearTurnState(sessionId);
  }

  private clearConversationTurnIfMatches(sessionId: SessionId, turnId: string): void {
    if (this.store.getTurnId(sessionId) !== turnId) {
      return;
    }
    this.clearACPState(sessionId);
  }

  private beginACPReplaySuppression(sessionId: SessionId): void {
    this.store.beginAcpReplaySuppression(sessionId);
  }

  private endACPReplaySuppression(sessionId: SessionId): void {
    const droppedCount = this.store.endAcpReplaySuppression(sessionId);
    if (droppedCount > 0) {
      this.logger.debug(
        `[${sessionId}] Dropped ${droppedCount} ACP replay notifications emitted during session restore before turn initialization`
      );
    }
  }

  private clearActiveTurnIdIfMatches(sessionId: SessionId, turnId: string): void {
    this.store.markPromptReturned(sessionId, turnId);
  }

  private startSessionActivePresence(
    sessionId: SessionId,
    phase?: SessionActivePresencePhase | null,
    detail?: string
  ): void {
    this.sessionActivePresence.start(sessionId, phase, detail);
  }

  private setSessionActivePresencePhase(
    sessionId: SessionId,
    phase: SessionActivePresencePhase | null,
    detail?: string
  ): void {
    this.sessionActivePresence.setPhase(sessionId, phase, detail);
  }

  private hasSessionActivePresence(sessionId: SessionId): boolean {
    return this.sessionActivePresence.has(sessionId);
  }

  private clearSessionActivePresence(sessionId: SessionId): void {
    this.sessionActivePresence.clearUnleased(sessionId);
    this.sessionActivePresence.native.clearLateActivity(sessionId);
  }

  private createRuntimeDispatchContext(): MessageDispatchContext {
    return {
      source: 'runtime',
      send: () => {},
    };
  }

  private resolveDispatchContext(context?: MessageDispatchContext): MessageDispatchContext {
    return context ?? this.createRuntimeDispatchContext();
  }

  private getAssistantEntryIdForUserTurn(userTurnId: string): string {
    return `assistant:${userTurnId}`;
  }

  private beginConversationTurn(
    sessionId: SessionId,
    userTurnId?: string,
    gateContext?: ConversationTurnGateContext
  ): string {
    const turnId = userTurnId ? this.getAssistantEntryIdForUserTurn(userTurnId) : uuidV4();
    this.store.beginTurn(sessionId, {
      turnId,
      assistantEntryId: turnId,
      ownsACPUpdates: !gateContext?.deferACPUpdateTarget,
      ...(userTurnId ? { userTurnId } : {}),
    });
    this.setTurnHistoryGate(sessionId, turnId, userTurnId, gateContext);
    return turnId;
  }

  private async recordOwnerAccessAllowedSnapshot(): Promise<void> {
    await this.recordWorkspaceAccessSnapshot({
      ownerUserId: this.userId,
      verifiedAt: new Date(getServerNow()).toISOString(),
    });
  }

  // Optimistic-allow cache write (D11). Reached only via the dispatch
  // watcher's background owner recheck (`recordOwnerAccessSnapshot` dep):
  // non-null refreshes the cached allow after a confirmed backend allow,
  // `null` clears it after a definitive backend deny. Never called from the
  // owner fast-path — snapshots reflect real online verdicts only.
  private async recordWorkspaceAccessSnapshot(
    accessSnapshot: LocalCatalogAccessSnapshot | null
  ): Promise<void> {
    await fileLocksLegacy.runPromise(
      this.localWorkspaceCatalog.recordWorkspaceAccessSnapshot({
        workspaceId: this.workspaceId,
        accessSnapshot,
      })
    );
  }

  private activateConversationTurnForACPUpdates(sessionId: SessionId, turnId: string): void {
    this.store.activateTurnACPUpdateTarget(sessionId, turnId);
  }

  /**
   * Install the turn's history-write gate. Only RPC fast-path turns get a
   * pending gate: their payload can outrun the user entry's CRDT sync, and
   * persisting turn output before that entry exists locally makes the two list
   * insertions concurrent — the Loro merge tiebreak can then permanently order
   * the agent reply before the user message. CRDT/queue-sourced turns have the
   * entry locally by construction and need no gate.
   *
   * The gate itself creates the turn's assistant entry when it opens, so every
   * gated writer resumes against an existing, correctly-ordered entry.
   */
  private setTurnHistoryGate(
    sessionId: SessionId,
    turnId: string,
    userTurnId: string | undefined,
    gateContext?: ConversationTurnGateContext
  ): void {
    const state = this.store.get(sessionId);
    state.turnHistoryGate?.dispose();
    if (gateContext?.dispatchSource !== 'rpc' || !userTurnId) {
      state.turnHistoryGate = null;
      return;
    }
    const { sessionDoc } = gateContext;
    let checkedLocalHistory = false;
    state.turnHistoryGate = TurnHistoryGate.waitForUserTurn({
      logger: this.logger,
      sessionId,
      userTurnId,
      hasUserTurn: async (id, signal) => {
        const backend = await this.getSessionBackend(sessionDoc);
        const read = await backend.readTurn(id);
        if (
          read.state === 'missing' &&
          !checkedLocalHistory &&
          sessionDoc.historyBackend === 'loro'
        ) {
          // Older one-shot clients can offer the RPC before their document
          // sync. A single durable lookup preserves the original gate timeout.
          checkedLocalHistory = true;
          return Boolean(
            await this.workspaceDocument.recoverPersistedUserTurn(sessionDoc, id, signal)
          );
        }
        return read.state === 'ready' && read.turn.role === 'user';
      },
      subscribeHistory: (listener) => subscribeSessionChanges(sessionDoc, listener),
      ...(sessionDoc.historyBackend === 'roost' && sessionDoc.syncRoostHistory
        ? {
            triggerCatchUp: async (signal: AbortSignal) => {
              await sessionDoc.syncRoostHistory?.({ timeoutMs: 2_000, signal });
            },
          }
        : {}),
      onBeforeOpen: async (_reason, signal) => {
        await this.writeAssistantEntryForTurn(
          sessionId,
          sessionDoc,
          turnId,
          this.sessionManager.getSession(sessionId)?.agentClient?.currentModel,
          userTurnId,
          signal
        );
      },
    });
  }

  /** Wait until turn-scoped history writes may proceed (no-op without a gate). */
  private async awaitTurnHistoryGate(sessionId: SessionId): Promise<void> {
    if (!this.store.has(sessionId)) {
      return;
    }
    const state = this.store.get(sessionId);
    const gate = state.turnHistoryGate;
    if (!gate) {
      return;
    }
    const turn = state.turn;
    // Runs ahead of every ACP flush, so it is as hot as the flush span itself: a
    // healthy open gate stays out of the default file sink, while a wait that
    // fails or runs long still reports at debug.
    await traceAsync(
      this.logger,
      'history.turn_gate_wait',
      {
        sessionId,
        ...(turn.phase === 'idle' ? {} : { turnId: turn.turnId }),
        ...(turn.phase === 'idle' || !turn.userTurnId ? {} : { userTurnId: turn.userTurnId }),
      },
      async () => await gate.waitUntilOpen(),
      { hot: true }
    );
  }

  private clearMachineAccessRegistrationRetryTimer(): void {
    if (this.machineAccessRegistrationRetryTimer) {
      clearTimeout(this.machineAccessRegistrationRetryTimer);
      this.machineAccessRegistrationRetryTimer = null;
    }
  }

  pauseMachineAccessRegistration(): void {
    this.machineAccessRegistrationEnabled = false;
    this.machineAccessRegistrationRetryAttempt = 0;
    this.clearMachineAccessRegistrationRetryTimer();
  }

  private scheduleMachineAccessRegistrationRetry(): void {
    if (
      this.cleanedUp ||
      !this.machineAccessRegistrationEnabled ||
      this.machineAccessRegistrationRetryTimer ||
      this.machineAccessRegistrationInFlight
    ) {
      return;
    }
    const attempt = this.machineAccessRegistrationRetryAttempt + 1;
    this.machineAccessRegistrationRetryAttempt = attempt;
    const delayMs = Math.min(
      MessageHandler.MACHINE_ACCESS_REGISTRATION_RETRY_INITIAL_DELAY_MS *
        2 ** Math.min(attempt - 1, 5),
      MessageHandler.MACHINE_ACCESS_REGISTRATION_RETRY_MAX_DELAY_MS
    );
    this.logger.debug(
      `[machine:${this.machineId}] Scheduling backend machine access registration retry attempt=${attempt} delayMs=${delayMs}`
    );
    const timer = setTimeout(() => {
      if (this.machineAccessRegistrationRetryTimer === timer) {
        this.machineAccessRegistrationRetryTimer = null;
      }
      void this.attemptMachineAccessRegistration();
    }, delayMs);
    timer.unref?.();
    this.machineAccessRegistrationRetryTimer = timer;
  }

  private async registerMachineAccess(): Promise<void> {
    await this.ensureMachineAccessRegistered();
  }

  private async attemptMachineAccessRegistration(): Promise<void> {
    if (this.cleanedUp || !this.machineAccessRegistrationEnabled) {
      return;
    }
    this.clearMachineAccessRegistrationRetryTimer();
    try {
      await this.registerMachineAccess();
    } catch (error) {
      if (this.cleanedUp || !this.machineAccessRegistrationEnabled) {
        return;
      }
      this.logger.warn(
        `Failed to register backend machine access: ${formatErrorMessage(error, {
          includeStack: true,
        })}`
      );
      this.scheduleMachineAccessRegistrationRetry();
    }
  }

  private async ensureMachineAccessRegistered(): Promise<void> {
    const now = Date.now();
    if (this.machineAccessRegistrationExpiresAtMs > now) {
      return;
    }
    if (this.machineAccessRegistrationInFlight) {
      return await this.machineAccessRegistrationInFlight;
    }
    const startedAtMs = now;
    const registration = this.cloudPort.access
      .registerMachineAccess({
        ...(this.collabReads &&
        this.machineRpcJsonStreamClient &&
        this.cloudPort.access.authorizeCollabRead
          ? { codeCollabV3StreamsContext: this.collabReads.streams }
          : {}),
        workspaceId: this.workspaceId,
        machineId: this.machineId,
      })
      .then(() => {
        if (this.cleanedUp || !this.machineAccessRegistrationEnabled) {
          return;
        }
        this.machineAccessRegistrationExpiresAtMs =
          Date.now() + MessageHandler.MACHINE_ACCESS_REGISTRATION_CACHE_TTL_MS;
        this.machineAccessRegistrationRetryAttempt = 0;
        this.clearMachineAccessRegistrationRetryTimer();
        // Note: registration success is NOT a canUseMachine verdict; access
        // snapshots are written only from real canUseMachine results.
        this.logCodeCollabDebug(
          `[machine:${this.machineId}] Code Collab machine access registration completed durationMs=${Date.now() - startedAtMs}`
        );
      })
      .finally(() => {
        if (this.machineAccessRegistrationInFlight === registration) {
          this.machineAccessRegistrationInFlight = null;
        }
      });
    this.machineAccessRegistrationInFlight = registration;
    await registration;
  }

  /**
   * Ensure machine metadata and presence runtime are live for this runtime.
   */
  async registerMachine(): Promise<void> {
    try {
      const supportsStreamsRpc = !!this.machineRpcServer;
      // Restore the machine document first to ensure it's marked as online
      await this.workspaceDocument.restoreMachineDocument(this.machineId);

      // Start watching for existence changes and auto-restore the document
      this.workspaceDocument.watchMachineDocumentExistence(this.machineId);

      const machineRoomId = getMachineRoomId(this.machineId);
      const machineMeta = (await this.workspaceDocument.repo.getDocMeta(machineRoomId))?.meta as
        | MachineMeta
        | undefined;
      const existingName = machineMeta?.name?.trim();
      // The CLI startup name is only a bootstrap default. Settings-page renames own the
      // persisted display name, so reconnect/registration must not overwrite synced edits.
      const registeredName = existingName || this.machineName;
      await this.workspaceDocument.registerMachine(this.machineId, {
        id: this.machineId,
        name: registeredName,
        ownerUserId: this.userId,
        hostType: resolveMachineHostType(),
        cliVersion: this.cliVersion,
        os: process.platform,
        rpcVersion: supportsStreamsRpc ? LORO_STREAMS_RPC_VERSION : machineMeta?.rpcVersion,
        supportsLocalProjectHistoryRpc: supportsStreamsRpc,
        protocolCapabilities: {
          ...getHostMachineProtocolCapabilities(),
          ...(this.encryptedAttachments
            ? {
                e2eeAcpInteraction: E2EE_ACP_INTERACTION_PROTOCOL_VERSION,
                e2eeSessionFork: E2EE_SESSION_FORK_PROTOCOL_VERSION,
                e2eeSessionEditAndResend: E2EE_SESSION_EDIT_AND_RESEND_PROTOCOL_VERSION,
                e2eeRemoteControl: E2EE_REMOTE_CONTROL_PROTOCOL_VERSION,
                sessionInputWithdraw: 2,
                e2eePrivateSessions: 1,
                e2eeRoostStreams: E2EE_ROOST_STREAMS_PROTOCOL_VERSION,
              }
            : {}),
          ...(getBoundMachineAgentStore(this.workspaceDocument.repo, this.machineId)
            ? { machineAgentConfig: MACHINE_AGENT_CONFIG_PROTOCOL_VERSION }
            : {}),
          ...(this.sorbetCredentials
            ? {
                sorbetCredentials: SORBET_CREDENTIALS_PROTOCOL_VERSION,
                sorbetProviders: SORBET_PROVIDERS_PROTOCOL_VERSION,
                sorbetProviderEndpoints: SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION,
                sorbetLocalProviders: SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION,
                sorbetHostSettings: SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
                sorbetPlugins: SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION,
                ...(this.encryptedAttachments
                  ? {
                      sorbetCredentialsRemote: SORBET_CREDENTIALS_REMOTE_PROTOCOL_VERSION,
                      sorbetProvidersRemote: SORBET_PROVIDERS_REMOTE_PROTOCOL_VERSION,
                      sorbetProviderEndpointsRemote:
                        SORBET_PROVIDER_ENDPOINTS_REMOTE_PROTOCOL_VERSION,
                      sorbetLocalProvidersRemote: SORBET_LOCAL_PROVIDERS_REMOTE_PROTOCOL_VERSION,
                      sorbetHostSettingsRemote: SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
                      sorbetPluginsRemote: SORBET_PLUGINS_REMOTE_PROTOCOL_VERSION,
                    }
                  : {
                      [MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc]:
                        SORBET_REMOTE_RPC_PROTOCOL_VERSION,
                    }),
              }
            : {}),
          ...(this.cloudPort.remoteAutomation ? { remoteAutomationControl: 1 } : {}),
        },
        timeZone: getDeviceTimeZone(process.env.TZ),
        supportRegistryAgentTypes: this.supportRegistryAgentTypes,
        sessions: machineMeta?.sessions ?? [],
      });
      await this.publishMachineDotlodyPath();
      this.logger.debug(`Machine registered with name: ${registeredName}`);
    } catch (error) {
      this.logger.error(`Failed to register machine: ${formatErrorMessage(error)}`);
      throw error;
    }
  }

  private async resolveCodeCollabWorkspaceRoot(
    sessionId: SessionId
  ): Promise<CodeCollabWorkspaceRootResolution> {
    const resolveActiveSessionWorkspaceRoot = (
      targetSessionId: SessionId,
      source: string
    ): CodeCollabWorkspaceRootResolution | null => {
      const session = this.sessionManager.getSession(targetSessionId);
      if (!session) {
        return null;
      }
      return {
        ok: true,
        workspaceRoot: session.getHostWorkdir() ?? session.getWorkdir(),
        source,
      };
    };

    /** No turn is recreating the reclaimed worktree, so waiting for one would only time out. */
    const awaitsNextTurn = (worktreePath: string): boolean =>
      isWorktreeReclaimed(worktreePath) &&
      !this.sessionManager.isWorktreeSessionBusy(path.basename(worktreePath) as SessionId);

    const waitForSessionWorkspaceRoot = async (input: {
      readonly targetSessionId: SessionId;
      readonly activeSource: string;
      readonly pendingSource: string;
      readonly timeoutMs: number;
    }): Promise<CodeCollabWorkspaceRootResolution | null> => {
      const deadline = Date.now() + input.timeoutMs;
      while (Date.now() <= deadline) {
        const active = resolveActiveSessionWorkspaceRoot(input.targetSessionId, input.activeSource);
        if (active) {
          return active;
        }

        const pending = this.sessionManager.getPendingSession(input.targetSessionId);
        if (pending) {
          const remainingMs = Math.max(1, deadline - Date.now());
          try {
            const session = await withTimeoutOrUndefined(pending, remainingMs);
            if (session) {
              return {
                ok: true,
                workspaceRoot: session.getHostWorkdir() ?? session.getWorkdir(),
                source: input.pendingSource,
              };
            }
          } catch (error) {
            this.logger.warn(
              `[${sessionId}] Code Collab v2 workspace resolution waited for session ${input.targetSessionId}, but session initialization failed: ${formatErrorMessage(error)}`
            );
          }
          return null;
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          break;
        }
        await delay(Math.min(CODE_COLLAB_WORKSPACE_WAIT_INTERVAL_MS, remainingMs));
      }
      return null;
    };

    const ownerSessionIdField = (
      parentSessionId: SessionId | undefined
    ): { readonly ownerSessionId?: SessionId } =>
      parentSessionId === undefined || parentSessionId === sessionId
        ? {}
        : { ownerSessionId: parentSessionId };

    const activeSession = this.sessionManager.getSession(sessionId);
    if (activeSession) {
      return {
        ok: true,
        workspaceRoot: activeSession.getHostWorkdir() ?? activeSession.getWorkdir(),
        source: 'active-session',
        ...ownerSessionIdField(activeSession.getParentSessionId()),
      };
    }

    const pendingSession = this.sessionManager.getPendingSession(sessionId);
    if (pendingSession) {
      let session: ISession | undefined;
      try {
        session = await withTimeoutOrUndefined(
          pendingSession,
          CODE_COLLAB_WORKSPACE_WAIT_TIMEOUT_MS
        );
      } catch (error) {
        this.logger.warn(
          `[${sessionId}] Code Collab v2 workspace resolution waited for session, but session initialization failed: ${formatErrorMessage(error)}`
        );
      }
      if (!session) {
        return {
          ok: false,
          error: 'session_initializing',
          message:
            'Session workspace is still being prepared. Code Collab will start after the session is ready.',
        };
      }
      return {
        ok: true,
        workspaceRoot: session.getHostWorkdir() ?? session.getWorkdir(),
        source: 'pending-session',
        ...ownerSessionIdField(session.getParentSessionId()),
      };
    }

    const metaRecord = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    const meta =
      metaRecord?.meta && !isLoroRepoDocDeleted(metaRecord)
        ? (metaRecord.meta as SessionMeta)
        : undefined;
    if (!meta) {
      return {
        ok: false,
        error: 'session_not_found',
        message: 'Session metadata is not available.',
      };
    }
    if (meta.isArchived) {
      return {
        ok: false,
        error: 'session_archived',
        message: 'Session is archived.',
      };
    }

    const project = meta.project;
    const ownerSessionId = (meta.parentSessionId ?? sessionId) as SessionId;
    const groupMeta =
      ownerSessionId === sessionId
        ? meta
        : await this.resolveCodeCollabOwnerSessionMeta(ownerSessionId);
    if (groupMeta?.projectRun) {
      if (
        groupMeta.isArchived ||
        groupMeta.machineId !== this.machineId ||
        meta.machineId !== this.machineId
      )
        return {
          ok: false,
          error: 'permission_denied',
          message: 'Project group ownership is invalid.',
        };
      const workspaceRoot = path.join(
        projectGroupDirectory(groupMeta.projectRun),
        'worktrees',
        ownerSessionId
      );
      if (!fs.existsSync(workspaceRoot))
        return {
          ok: false,
          error: 'workspace_unavailable',
          message: 'Project group workspace is unavailable.',
        };
      return { ok: true, workspaceRoot, ownerSessionId, source: 'project-group' };
    }
    if (project?.kind === 'local') {
      const originalRootPath = await resolveWorkspaceLocalProjectRootPath(
        this.workspaceDocument.repo,
        this.workspaceId,
        this.machineId,
        project.localProjectId
      );
      if (!originalRootPath) {
        return {
          ok: false,
          error: 'workspace_unavailable',
          message: `Local project not found in workspace: ${project.localProjectId}`,
        };
      }
      const isLocalWorktree = meta.isWorktree === true || project.useWorktree === true;
      if (!isLocalWorktree) {
        return {
          ok: true,
          workspaceRoot: originalRootPath,
          source: `local-project:${project.localProjectId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }

      const worktreeManager = getWorktreeManager({
        repoId: deriveRepoIdFromLocalProjectPath(originalRootPath),
        source: { kind: 'local-shared', originalRootPath },
        logger: this.logger,
      });
      if (worktreeManager.hasWorktree(ownerSessionId)) {
        return {
          ok: true,
          workspaceRoot: worktreeManager.getWorktreeHostPath(ownerSessionId),
          source: `local-worktree-existing:${ownerSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }

      if (awaitsNextTurn(worktreeManager.getWorktreeHostPath(ownerSessionId))) {
        return WORKSPACE_RECLAIMED_RESOLUTION;
      }

      // Fork metadata is persisted before asynchronous worktree creation starts. Never fall
      // back to originalRootPath here: it is the shared main checkout, so All Changes would
      // show another checkout's edits. Wait for the session, then recheck the worktree manager.
      this.logCodeCollabDebug(
        `[${sessionId}] Code Collab v2 workspace resolution waiting for local worktree ownerSessionId=${ownerSessionId} project=${project.localProjectId}`
      );
      const waited = await waitForSessionWorkspaceRoot({
        targetSessionId: ownerSessionId,
        activeSource:
          ownerSessionId === sessionId
            ? 'active-session-after-wait'
            : `active-parent-session:${ownerSessionId}`,
        pendingSource:
          ownerSessionId === sessionId
            ? 'pending-session-after-wait'
            : `pending-parent-session:${ownerSessionId}`,
        timeoutMs: CODE_COLLAB_WORKSPACE_WAIT_TIMEOUT_MS,
      });
      if (waited) {
        return waited.ok ? { ...waited, ...ownerSessionIdField(ownerSessionId) } : waited;
      }

      if (worktreeManager.hasWorktree(ownerSessionId)) {
        return {
          ok: true,
          workspaceRoot: worktreeManager.getWorktreeHostPath(ownerSessionId),
          source: `local-worktree-existing-after-wait:${ownerSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }

      return {
        ok: false,
        error: 'session_initializing',
        message:
          'Session workspace is still being prepared. Code Collab will start after the session is ready.',
      };
    }

    if (meta.parentSessionId) {
      const parentSession = this.sessionManager.getSession(meta.parentSessionId);
      if (parentSession) {
        return {
          ok: true,
          workspaceRoot: parentSession.getHostWorkdir() ?? parentSession.getWorkdir(),
          source: `active-parent-session:${meta.parentSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }
      const pendingParentSession = this.sessionManager.getPendingSession(meta.parentSessionId);
      if (pendingParentSession) {
        let session: ISession | undefined;
        try {
          session = await withTimeoutOrUndefined(
            pendingParentSession,
            CODE_COLLAB_WORKSPACE_WAIT_TIMEOUT_MS
          );
        } catch (error) {
          this.logger.warn(
            `[${sessionId}] Code Collab v2 workspace resolution waited for parent session ${meta.parentSessionId}, but session initialization failed: ${formatErrorMessage(error)}`
          );
        }
        if (!session) {
          return {
            ok: false,
            error: 'session_initializing',
            message:
              'Session workspace is still being prepared. Code Collab will start after the session is ready.',
          };
        }
        return {
          ok: true,
          workspaceRoot: session.getHostWorkdir() ?? session.getWorkdir(),
          source: `pending-parent-session:${meta.parentSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }
    }

    const managedRemoteRepoId = deriveWorktreeRepoId({
      project,
      repoFullName: resolveProjectGitHubRepo(project) ?? meta.repoFullName?.trim(),
    });
    if (managedRemoteRepoId) {
      const worktreeManager = getWorktreeManager({
        repoId: managedRemoteRepoId,
        logger: this.logger,
      });

      if (worktreeManager.hasWorktree(ownerSessionId)) {
        return {
          ok: true,
          workspaceRoot: worktreeManager.getWorktreeHostPath(ownerSessionId),
          source:
            project?.kind === 'gitlab'
              ? `gitlab-worktree-existing:${ownerSessionId}`
              : `github-worktree-existing:${ownerSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }

      if (awaitsNextTurn(worktreeManager.getWorktreeHostPath(ownerSessionId))) {
        return WORKSPACE_RECLAIMED_RESOLUTION;
      }

      this.logCodeCollabDebug(
        `[${sessionId}] Code Collab v2 workspace resolution waiting for session workspace ownerSessionId=${ownerSessionId} repo=${managedRemoteRepoId}`
      );
      const waited = await waitForSessionWorkspaceRoot({
        targetSessionId: ownerSessionId,
        activeSource:
          ownerSessionId === sessionId
            ? 'active-session-after-wait'
            : `active-parent-session:${ownerSessionId}`,
        pendingSource:
          ownerSessionId === sessionId
            ? 'pending-session-after-wait'
            : `pending-parent-session:${ownerSessionId}`,
        timeoutMs: CODE_COLLAB_WORKSPACE_WAIT_TIMEOUT_MS,
      });
      if (waited) {
        return waited.ok ? { ...waited, ...ownerSessionIdField(ownerSessionId) } : waited;
      }

      if (worktreeManager.hasWorktree(ownerSessionId)) {
        return {
          ok: true,
          workspaceRoot: worktreeManager.getWorktreeHostPath(ownerSessionId),
          source:
            project?.kind === 'gitlab'
              ? `gitlab-worktree-existing-after-wait:${ownerSessionId}`
              : `github-worktree-existing-after-wait:${ownerSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }

      return {
        ok: false,
        error: 'session_initializing',
        message:
          'Session workspace is still being prepared. Code Collab will start after the session is ready.',
      };
    }

    // Ordinary chats keep their files after the runtime is evicted. Derive the
    // same owner directory as Session.getWorkdir(), without creating it or
    // restoring an agent just to read a file. Never mask an unresolved project.
    if (!project && !meta.isWorktree) {
      const ownerMeta =
        ownerSessionId === sessionId
          ? meta
          : await this.resolveCodeCollabOwnerSessionMeta(ownerSessionId);
      if (!ownerMeta) {
        return {
          ok: false,
          error: 'session_not_found',
          message: 'Session metadata is not available.',
        };
      }
      if (ownerMeta.isArchived) {
        return { ok: false, error: 'session_archived', message: 'Session is archived.' };
      }
      if (meta.machineId !== this.machineId || ownerMeta.machineId !== this.machineId) {
        return {
          ok: false,
          error: 'permission_denied',
          message: 'Session workspace belongs to another machine.',
        };
      }
      if (
        !ownerMeta.project &&
        !ownerMeta.repoFullName?.trim() &&
        !ownerMeta.isWorktree &&
        !ownerMeta.parentSessionId
      ) {
        const workspaceRoot = getDefaultSessionWorkdir(ownerSessionId);
        if (!fs.statSync(workspaceRoot, { throwIfNoEntry: false })?.isDirectory()) {
          return {
            ok: false,
            error: 'workspace_unavailable',
            message: 'Session chat workspace directory is unavailable.',
          };
        }
        return {
          ok: true,
          workspaceRoot,
          source: `chat-workspace:${ownerSessionId}`,
          ...ownerSessionIdField(ownerSessionId),
        };
      }
    }

    return {
      ok: false,
      error: 'workspace_unavailable',
      message: 'Session workspace could not be resolved from its metadata.',
    };
  }

  /** Observe existing paths only. Ordinary Session getters may mkdir, and the
   * live local-project resolver may create/subscribe a Flock or repair links. */
  private async resolveEncryptedFileWorkspaceRoot(
    sessionId: SessionId
  ): Promise<CodeCollabWorkspaceRootResolution> {
    const meta = await this.resolveCodeCollabOwnerSessionMeta(sessionId);
    if (!meta)
      return { ok: false, error: 'session_not_found', message: 'Session metadata is unavailable.' };
    const ownerSessionId = meta.parentSessionId ?? sessionId;
    const owner =
      ownerSessionId === sessionId
        ? meta
        : await this.resolveCodeCollabOwnerSessionMeta(ownerSessionId);
    if (
      !owner ||
      meta.isArchived ||
      owner.isArchived ||
      owner.parentSessionId ||
      meta.machineId !== this.machineId ||
      owner.machineId !== this.machineId
    )
      return {
        ok: false,
        error: 'permission_denied',
        message: 'Session file ownership is invalid.',
      };

    let workspaceRoot = this.sessionManager.getSession(ownerSessionId)?.peekHostWorkdir?.() ?? null;
    if (!workspaceRoot) {
      const project = owner.project;
      if (owner.projectRun) {
        workspaceRoot = path.join(
          projectGroupDirectory(owner.projectRun),
          'worktrees',
          ownerSessionId
        );
      } else if (project?.kind === 'local') {
        const root = this.workspaceDocument.peekLocalProjectRootPath(
          this.machineId,
          project.localProjectId
        );
        if (root) {
          workspaceRoot =
            owner.isWorktree || project.useWorktree
              ? getWorktreeHostPathFromDotlodyPath(
                  deriveRepoIdFromLocalProjectPath(root),
                  ownerSessionId,
                  getLodyDataDir()
                )
              : root;
        }
      } else {
        const repoId = deriveWorktreeRepoId({
          project,
          repoFullName: owner.repoFullName?.trim(),
        });
        if (repoId) {
          workspaceRoot = getWorktreeHostPathFromDotlodyPath(
            repoId,
            ownerSessionId,
            getLodyDataDir()
          );
        } else if (!project && !owner.isWorktree) {
          workspaceRoot = getDefaultSessionWorkdir(ownerSessionId);
        }
      }
    }
    if (!workspaceRoot || !fs.statSync(workspaceRoot, { throwIfNoEntry: false })?.isDirectory())
      return {
        ok: false,
        error: 'workspace_unavailable',
        message: 'Session file workspace is unavailable.',
      };
    return { ok: true, ownerSessionId, workspaceRoot, source: 'encrypted-existing-files' };
  }

  private readonly resolveEncryptedCodeCollabV2Workspace: CodeCollabV2WorkspaceResolver = (
    sessionId,
    options
  ) => this.resolveCodeCollabWorkspaceWithPolicy(sessionId, options, true);
  private readonly resolveCodeCollabV2Workspace: CodeCollabV2WorkspaceResolver = (
    sessionId,
    options
  ) => this.resolveCodeCollabWorkspaceWithPolicy(sessionId, options, false);
  private readonly resolveCodeCollabWorkspaceWithPolicy = async (
    sessionId: SessionId,
    options: CodeCollabV2WorkspaceResolveOptions | undefined,
    readOnly: boolean
  ): ReturnType<CodeCollabV2WorkspaceResolver> => {
    try {
      const resolved = await (readOnly
        ? this.resolveEncryptedFileWorkspaceRoot(sessionId)
        : this.resolveCodeCollabWorkspaceRoot(sessionId));
      if (resolved.ok) {
        const ownerSessionId = resolved.ownerSessionId ?? sessionId;
        const ownerMeta = await this.resolveCodeCollabOwnerSessionMeta(ownerSessionId);
        if (
          options?.access === 'write' &&
          !this.canWriteCodeCollabOwnerSession({
            requestedByUserId: options.requestedByUserId,
            ownerMeta,
          })
        ) {
          return {
            ok: false,
            code: 'permission_denied',
            message: 'Code Collab write access is denied for this user.',
          };
        }
        const fileRoots = await resolveProjectFileRoots(
          resolved.workspaceRoot,
          ownerMeta?.projectRun,
          this.machineId,
          (id) =>
            readOnly
              ? Promise.resolve(this.workspaceDocument.peekLocalProjectRootPath(this.machineId, id))
              : this.sessionManager.resolveLocalProjectRootPath(id),
          (id) => this.logger.debug(`Project group file root unavailable: ${id}`),
          !readOnly
        );
        const rootId = options?.rootId ?? 'main';
        const selected = fileRoots.find((root) => root.id === rootId);
        if (!selected)
          return {
            ok: false,
            code:
              rootId.startsWith('member:') &&
              ownerMeta?.projectRun?.members[
                rootId.slice(7) as keyof typeof ownerMeta.projectRun.members
              ]
                ? 'workspace_root_unavailable'
                : 'permission_denied',
            message: 'Session file root is unavailable.',
          };
        const ownerScope =
          ownerMeta ?? this.sessionManager.getSession(ownerSessionId)?.getExecutionScope?.();
        const isWorktreeWorkspace =
          rootId === 'main' &&
          (ownerScope === undefined ? true : isWorktreeSessionMeta(ownerScope));
        const diffBaseBranch = isWorktreeWorkspace
          ? this.resolveDiffBaseBranch(ownerScope)
          : undefined;
        const allChanges: CodeCollabAllChangesPolicy = isWorktreeWorkspace
          ? {
              scope: 'branch',
              ...(diffBaseBranch === undefined ? {} : { baseBranch: diffBaseBranch }),
            }
          : { scope: 'uncommitted' };
        return {
          ok: true,
          ownerSessionId,
          workspaceRoot: selected.absolutePath,
          fileRoots,
          projectRun: rootId === 'main' ? ownerMeta?.projectRun : undefined,
          allChanges,
        };
      }
      if (resolved.error === 'session_not_found') {
        return {
          ok: false,
          code: 'session_not_found',
          message: resolved.message,
        };
      }
      if (resolved.error === 'session_archived' || resolved.error === 'permission_denied') {
        return {
          ok: false,
          code: 'permission_denied',
          message: resolved.message,
        };
      }
      return {
        ok: false,
        code: 'workspace_root_unavailable',
        message: resolved.message,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'transient_io',
        message: formatErrorMessage(error),
      };
    }
  };

  private readonly resolveLocalFilePreviewWorkspace: FilePreviewLocalWorkspaceResolver = async (
    sessionId,
    rootId
  ) => {
    // Local IPC grants filesystem reads, but must retain the session/machine and
    // child-owner checks without requiring a live agent or an existing directory.
    const meta = await this.resolveCodeCollabOwnerSessionMeta(sessionId);
    if (!meta)
      return {
        ok: false,
        code: 'session_not_found',
        message: 'Session metadata is not available.',
      };
    const ownerSessionId = meta.parentSessionId ?? sessionId;
    const ownerMeta =
      ownerSessionId === sessionId
        ? meta
        : await this.resolveCodeCollabOwnerSessionMeta(ownerSessionId);
    if (!ownerMeta)
      return {
        ok: false,
        code: 'session_not_found',
        message: 'Owner session metadata is not available.',
      };
    if (
      meta.isArchived ||
      ownerMeta.isArchived ||
      meta.machineId !== this.machineId ||
      ownerMeta.machineId !== this.machineId ||
      ownerMeta.parentSessionId
    ) {
      return {
        ok: false,
        code: 'permission_denied',
        message: 'Local file preview session ownership is invalid.',
      };
    }
    const resolved = await this.resolveCodeCollabV2Workspace(sessionId, { rootId });
    if (resolved.ok)
      return {
        ok: true,
        ownerSessionId,
        workspaceRoot: resolved.workspaceRoot,
        fileRoots: resolved.fileRoots,
      };
    if (resolved.code === 'workspace_root_unavailable') {
      return { ok: true, ownerSessionId, workspaceRoot: null };
    }
    return resolved;
  };

  private readonly resolveV3ReadTarget = async (sessionId: SessionId, rootId: string) => {
    const workspace = await this.resolveEncryptedCodeCollabV2Workspace(sessionId, { rootId });
    if (!workspace.ok) throw new Error('permission_denied');
    const ownerSessionId = workspace.ownerSessionId;
    const meta = await this.resolveCodeCollabOwnerSessionMeta(ownerSessionId);
    if (!meta || meta.machineId !== this.machineId || meta.isArchived || meta.parentSessionId)
      throw new Error('permission_denied');
    if (sessionId !== ownerSessionId) {
      const child = await this.resolveCodeCollabOwnerSessionMeta(sessionId);
      if (
        !child ||
        !isContainedSession({ ...child, id: sessionId }, { ...meta, id: ownerSessionId })
      )
        throw new Error('permission_denied');
    }
    return {
      ownerSessionId,
      workspaceRoot: workspace.workspaceRoot,
      sessionOwnerUserId: meta.userId,
      localProjectId: meta.project?.kind === 'local' ? meta.project.localProjectId : undefined,
    };
  };

  private readonly resolveEncryptedCodeCollabOwnerSessionId = async (
    sessionId: SessionId
  ): Promise<SessionId> => {
    const resolved = await this.resolveEncryptedCodeCollabV2Workspace(sessionId);
    if (resolved.ok) return resolved.ownerSessionId;
    throw new CodeCollabV2ServiceError(resolved.code, resolved.message);
  };

  private readonly resolveCodeCollabV2OwnerSessionId = async (
    sessionId: SessionId
  ): Promise<SessionId> => {
    const resolved = await this.resolveCodeCollabV2Workspace(sessionId);
    if (resolved.ok) {
      return resolved.ownerSessionId;
    }
    throw new CodeCollabV2ServiceError(resolved.code, resolved.message, {
      retryable: resolved.code === 'transient_io' || resolved.code === 'machine_offline',
    });
  };

  private async resolveCodeCollabOwnerSessionMeta(
    ownerSessionId: SessionId
  ): Promise<SessionMeta | undefined> {
    const metaRecord = await this.workspaceDocument.repo.getDocMeta(
      getSessionRoomId(ownerSessionId)
    );
    if (!metaRecord?.meta || isLoroRepoDocDeleted(metaRecord)) {
      return undefined;
    }
    return metaRecord.meta as SessionMeta;
  }

  private canWriteCodeCollabOwnerSession(args: {
    readonly requestedByUserId?: string;
    readonly ownerMeta?: SessionMeta;
  }): boolean {
    const requester = args.requestedByUserId?.trim();
    if (!requester) {
      return false;
    }
    const ownerUserId = args.ownerMeta?.userId?.trim();
    return requester === ownerUserId || requester === this.userId;
  }

  /** See `DaemonWorkspace.classifyEncryptedDerivation`. Every failure is a refusal. */
  private async classifyEncryptedDerivation(
    origin: { sessionId: string; userTurnId: string },
    target: { machineId: string; userTurnId: string }
  ): Promise<
    'owner' | { principal: 'owner' | 'member'; origin: { sessionId: string; userTurnId: string } }
  > {
    const gate = this.encryptedExecution;
    if (!gate) throw new Error('e2ee_derivation_unavailable');
    const sessionId = origin.sessionId as SessionId;
    const active = this.executionService.getActiveInvocationContext(sessionId);
    const live =
      active?.sourceTurnId === origin.userTurnId
        ? this.executionService.getEncryptedControlPrincipal(sessionId)?.kind
        : undefined;
    const resolved = await Effect.runPromise(gate.resolveDerivationOrigin(origin)).catch(
      () => undefined
    );
    const principal = decideEncryptedDerivation({
      live,
      verified: resolved?.principal ?? 'denied',
      targetMachineId: target.machineId,
      machineId: this.machineId,
    });
    if (
      live &&
      this.executionService.getActiveInvocationContext(sessionId)?.sourceTurnId !==
        origin.userTurnId
    )
      throw new Error('e2ee_derivation_denied');
    // Only an authorized same-machine member request spends a write slot.
    if (
      principal === 'member' &&
      !this.executionService.reserveEncryptedDerivation(
        sessionId,
        origin.userTurnId,
        JSON.stringify([target.machineId, target.userTurnId])
      )
    )
      throw new Error('e2ee_derivation_denied');
    // Cross-machine Owner delegation keeps the existing machine-signed path.
    // Its target cannot verify this machine's local derivation provenance.
    if (principal === 'owner' && target.machineId !== this.machineId) return 'owner';
    return resolved?.origin ? { principal, origin: resolved.origin } : 'owner';
  }

  private readActiveInvocation(sessionId: SessionId): SessionActiveInvocationContextResult {
    const invocation = this.executionService.getActiveInvocationContext(sessionId);
    return invocation
      ? { type: 'session/active-invocation-context', sessionId, active: true, ...invocation }
      : { type: 'session/active-invocation-context', sessionId, active: false };
  }

  /**
   * Commands the daemon executes always borrow its workspace replica. Cloud keeps
   * its authenticated command behavior; only the local platform adds the local host.
   */
  private withDaemonCommandScope<T>(run: () => T): T {
    const localSessionHost = {
      readLiveStatus: (sessionId, includeActivity) =>
        this.readSessionLiveStatus(sessionId, includeActivity),
      cancelSession: async (sessionId, turnId, mode) => {
        const targetTurnId =
          turnId ?? this.executionService.getExecutionSnapshot(sessionId).activeTurnId;
        if (!targetTurnId) return { success: false, error: 'Session has no active turn' };
        return this.executionService.cancelSession(
          {
            type: 'session/cancel',
            machineId: this.machineId,
            workspaceId: this.workspaceId,
            sessionId,
            turnId: targetTurnId,
            ...(mode === 'interrupt' ? { pauseInbox: false } : {}),
          },
          { pendingInput: 'preserve', prePromptSession: 'discard', pauseInbox: false }
        );
      },
      readActiveTurnId: (sessionId) =>
        this.executionService.getExecutionSnapshot(sessionId).activeTurnId,
      markTurnSettleOnCompletion: (sessionId) =>
        this.executionService.markTurnSettleOnCompletion(sessionId),
      steerSession: async (input) => await this.steerSessionWithAccessCheck(input),
      dispatchSession: async (sessionId, input) => {
        if (input?.inputOrigin === 'human')
          await this.executionService.acceptInboxHumanInput({
            sessionId,
            inputId: input.inputId,
            userId: input.userId,
            config: input.config,
          });
        void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
      },
    } satisfies import('./session-command-environment').DaemonLocalSessionHost;
    if (this.cloudPort.kind !== 'local')
      return runWithDaemonWorkspace(
        {
          workspaceId: this.workspaceId,
          userId: this.userId,
          machineId: this.machineId,
          manager: this.workspaceDocument,
          readInvocation: (sessionId) => this.readActiveInvocation(sessionId),
          readActiveAssistantTurnId: (sessionId) => this.store.getTurnId(sessionId),
          resolveUserDisplayName: (userId) => this.sessionUserResolver.resolveDisplayName(userId),
          ...(this.botRuntime.getTriggers() ? { botTriggers: this.botRuntime.getTriggers() } : {}),
          botTurnControl: this.botTurnController,
          enqueueSessionCheck: (sessionId) => this.enqueueSessionCheck(sessionId),
          memoryRepos: this.memoryRepos,
          readSessionMemoryBinding: (sessionId) =>
            this.sessionManager.getSession(sessionId)?.getMemoryBinding?.(),
          host: localSessionHost,
          wakeOperations: () => {
            void this.operationCoordinator.wake('mcp-handoff');
          },
          ...(this.readWorkspaceAccess ? { readAccess: this.readWorkspaceAccess } : {}),
          ...(this.encryptedExecution
            ? {
                classifyEncryptedDerivation: (origin, target) =>
                  this.classifyEncryptedDerivation(origin, target),
                checkEncryptedMachineAccess: (target) => this.checkEncryptedMachineAccess(target),
              }
            : {}),
        },
        run
      );
    return runWithSessionCommandEnvironment(
      createLocalSessionCommandEnvironment({
        manager: this.workspaceDocument,
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        machineName: this.machineName,
        userId: this.userId,
        host: {
          readInvocation: (sessionId) => this.readActiveInvocation(sessionId),
          readActiveAssistantTurnId: (sessionId) => this.store.getTurnId(sessionId),
          resolveUserDisplayName: (userId) => this.sessionUserResolver.resolveDisplayName(userId),
          ...(this.botRuntime.getTriggers() ? { botTriggers: this.botRuntime.getTriggers() } : {}),
          botTurnControl: this.botTurnController,
          enqueueSessionCheck: (sessionId) => this.enqueueSessionCheck(sessionId),
          memoryRepos: this.memoryRepos,
          readSessionMemoryBinding: (sessionId) =>
            this.sessionManager.getSession(sessionId)?.getMemoryBinding?.(),
          withdrawQueuedInput: async (args) => await this.withdrawQueuedInput(args),
          ...localSessionHost,
        },
      }),
      run
    );
  }

  async handleEncryptedAcpInteraction(
    request: Extract<LocalMachineRpcRequestValidated, { method: 'machine/acp-interaction' }>,
    context: import('./e2ee/feature-rpc').EncryptedFeatureContext
  ): Promise<LocalMachineRpcResponse> {
    return await this.getTonboHold().withWork(
      `e2ee-rpc:${request.method}:${context.requestId}`,
      async () => {
        if (
          !this.encryptedAttachments ||
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId ||
          this.acpInteractionStopping ||
          context.signal.aborted ||
          !context.authority ||
          context.authority.signal.aborted ||
          !context.authority.isCurrent()
        )
          throw new Error('e2ee_feature_unavailable');
        if (!this.acpInteractionOwner) {
          this.acpInteractionOwner = Promise.all([
            import('./e2ee/acp-interaction-owner'),
            import('@lody/loro-streams-rpc'),
            import('@lody/shared'),
          ]).then(
            ([
              { createAcpInteractionOwner },
              { createRpcSecretRecipient, encryptRpcSecret },
              shared,
            ]) =>
              createAcpInteractionOwner({
                workspaceId: this.workspaceId,
                machineId: this.machineId,
                // Encrypted workspaces refuse rpc-secret v1 on both sides.
                createRecipient: async () => {
                  const recipient = await createRpcSecretRecipient();
                  return {
                    publicKey: shared.RpcSecretPublicKeyV2Schema.parse(recipient.publicKey),
                    decrypt: (envelope, context) =>
                      recipient.decrypt(envelope, context, shared.RpcSecretEnvelopeV2Schema),
                    dispose: () => recipient.dispose(),
                  };
                },
                encrypt: async (key, plaintext, context) =>
                  shared.RpcSecretEnvelopeV2Schema.parse(
                    await encryptRpcSecret(
                      key,
                      plaintext,
                      context,
                      shared.RpcSecretEnvelopeV2Schema
                    )
                  ),
                start: ({ requestId, configId, kind, force, methodId, signal, onProgress }) => {
                  const common = { machineId: this.machineId, workspaceId: this.workspaceId };
                  if (kind === 'probe') {
                    return {
                      result: this.executionService.refreshMachineAcpCapabilities(
                        {
                          ...common,
                          type: 'machine/acp-capabilities-refresh',
                          configId: configId as AgentConfigId,
                          force,
                        },
                        { signal, onAcpBinaryProgress: onProgress }
                      ),
                      cancel: () => {},
                    };
                  }
                  return {
                    result: this.authenticateMachineAcpAndResumeSetup(
                      {
                        ...common,
                        type: 'machine/acp-authenticate',
                        action: 'start',
                        requestId,
                        configId: configId as AgentConfigId,
                        methodId,
                      },
                      { onProgress, signal }
                    ),
                    cancel: async () => {
                      await this.executionService.authenticateMachineAcp({
                        ...common,
                        type: 'machine/acp-authenticate',
                        action: 'cancel',
                        requestId,
                        authenticationRequestId: requestId,
                      });
                    },
                  };
                },
                submit: async ({ requestId, interactionId, input }) => {
                  let decoded: unknown;
                  try {
                    decoded = JSON.parse(input) as unknown;
                  } catch {
                    throw new Error('e2ee_acp_invalid_input');
                  }
                  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
                    throw new Error('e2ee_acp_invalid_input');
                  const keys = Object.keys(decoded);
                  if (
                    !('action' in decoded) ||
                    (decoded.action === 'submit-code'
                      ? keys.some((key) => key !== 'action' && key !== 'authorizationCode')
                      : decoded.action === 'submit-input'
                        ? keys.some((key) => key !== 'action' && key !== 'authenticationInput')
                        : true)
                  )
                    throw new Error('e2ee_acp_invalid_input');
                  const message = shared.MachineAcpAuthenticateRequestSchema.safeParse({
                    ...decoded,
                    type: 'machine/acp-authenticate',
                    machineId: this.machineId,
                    workspaceId: this.workspaceId,
                    requestId,
                    authenticationRequestId: requestId,
                    ...('action' in decoded && decoded.action === 'submit-input'
                      ? { interactionId }
                      : {}),
                  });
                  if (
                    !message.success ||
                    (message.data.action !== 'submit-input' &&
                      message.data.action !== 'submit-code')
                  )
                    throw new Error('e2ee_acp_invalid_input');
                  const result = await this.executionService.authenticateMachineAcp({
                    ...message.data,
                    machineId: this.machineId,
                    workspaceId: this.workspaceId,
                  });
                  if (!result.success || result.disposition === 'not-running')
                    throw new Error('e2ee_acp_input_rejected');
                },
              })
          );
        }
        const owner = await this.acpInteractionOwner;
        if (this.acpInteractionStopping || context.signal.aborted)
          throw new Error('e2ee_feature_unavailable');
        try {
          return { ok: true, result: await owner.handle(request.params, context) };
        } catch {
          return { ok: false, error: 'Encrypted ACP interaction failed.' };
        }
      }
    );
  }

  /** The one place that changes this machine's Agents, whichever route a request took. */
  private async controlBotTriggers(
    operation: import('@lody/shared').MachineBotTriggersOperation,
    actorUserId: string
  ): Promise<import('@lody/shared').SessionBotTriggersResponse> {
    return await dispatchBotTriggersAction(this.botRuntime.getTriggers(), operation, {
      actorUserId,
    });
  }

  private async controlBotRequests(
    operation: import('@lody/shared').MachineBotRequestsOperation
  ): Promise<import('@lody/shared').SessionBotRequestsResponse> {
    return (
      (await this.botRuntime
        .getCollabRequests()
        ?.handleAction(operation.sessionId, operation.action)) ?? {
        type: 'session/bot-requests_response',
        sessionId: operation.sessionId,
        ok: false,
        error: 'Bot collaboration request service unavailable',
      }
    );
  }

  private async verifyAndControlRemoteBotRequests(
    operation: import('@lody/shared').MachineBotRequestsSealedOperation,
    meta: BotOwnerProofRequestMeta,
    authorize: import('@lody/loro-streams-rpc').BotOwnerAuthorizer
  ): Promise<import('@lody/shared').SessionBotRequestsResponse> {
    const verified = await this.verifyRemoteBotOwner(
      { method: 'machine/bot-requests', operation },
      meta,
      authorize
    );
    if (!verified.ok) {
      return {
        type: 'session/bot-requests_response',
        sessionId: operation.sessionId,
        ok: false,
        code: 'not_owner',
        error: verified.error,
      };
    }
    return await this.controlBotRequests({
      sessionId: operation.sessionId,
      action: operation.action,
    });
  }

  private async verifyAndControlRemoteBotTriggers(
    operation: import('@lody/shared').MachineBotTriggersSealedOperation,
    meta: BotOwnerProofRequestMeta,
    authorize: import('@lody/loro-streams-rpc').BotOwnerAuthorizer
  ): Promise<import('@lody/shared').SessionBotTriggersResponse> {
    const verified = await this.verifyRemoteBotOwner(
      { method: 'machine/bot-triggers', operation },
      meta,
      authorize
    );
    if (!verified.ok) {
      return {
        type: 'session/bot-triggers_response',
        sessionId: operation.sessionId,
        ok: false,
        error: verified.error,
      };
    }
    return await this.controlBotTriggers(
      { sessionId: operation.sessionId, action: operation.action },
      verified.subjectUserId
    );
  }

  /** Ordinary Streams carries no caller auth: verify operation-bound owner proof before dispatch. */
  private async verifyRemoteBotOwner(
    call: import('@lody/loro-streams-rpc').BotOwnerSealedCall,
    meta: BotOwnerProofRequestMeta,
    authorize: import('@lody/loro-streams-rpc').BotOwnerAuthorizer
  ) {
    const { sessionId } = call.operation;
    const sessionMeta = await this.resolveCodeCollabOwnerSessionMeta(sessionId);
    const parentId =
      typeof sessionMeta?.parentSessionId === 'string'
        ? (sessionMeta.parentSessionId as SessionId)
        : undefined;
    const parentMeta = parentId
      ? await this.resolveCodeCollabOwnerSessionMeta(parentId)
      : undefined;
    const isChild =
      parentId &&
      parentMeta &&
      sessionMeta &&
      isContainedSession({ ...sessionMeta, id: sessionId }, { ...parentMeta, id: parentId });
    const ownerMeta = isChild ? parentMeta : sessionMeta;
    return await verifyBotOwnerProof({
      ...call,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      expectedOwnerUserId: this.userId,
      requestId: meta.requestId,
      runtimeNonce: meta.runtimeNonce,
      ownerSessionId: isChild ? parentId : sessionId,
      localProjectId:
        ownerMeta?.project?.kind === 'local' ? ownerMeta.project.localProjectId : undefined,
      authorize,
      signal: meta.signal,
      now: getServerNow,
    });
  }

  private controlMachineAgents(operation: AgentConfigControlOperation): AgentConfigControlResult {
    const store = getBoundMachineAgentStore(this.workspaceDocument.repo, this.machineId);
    if (!store) throw new Error('This machine does not own its Agents in this workspace');
    const outcome = store.control(operation);
    if (outcome.ok && operation.action !== 'list') void this.providerSetupManager.kick();
    return outcome;
  }

  async handleEncryptedAgentConfig(
    request: Extract<LocalMachineRpcRequestValidated, { method: 'machine/agent-config' }>,
    context: import('./e2ee/feature-rpc').EncryptedFeatureContext
  ): Promise<LocalMachineRpcResponse> {
    return await this.getTonboHold().withWork(
      `e2ee-rpc:${request.method}:${context.requestId}`,
      async () => {
        const { params } = request;
        const { authority } = context;
        if (
          !this.encryptedAttachments ||
          this.acpInteractionStopping ||
          !authority ||
          (params.action !== 'prepare' && params.action !== 'execute')
        )
          return { ok: false, error: 'Agent configuration request refused.' };
        const { AgentConfigExchanges } = await import('@lody/loro-streams-rpc');
        this.agentConfigExchanges ??= new AgentConfigExchanges({
          workspaceId: this.workspaceId,
          machineId: this.machineId,
          now: getServerNow,
          control: (operation) => this.controlMachineAgents(operation),
        });
        try {
          const result = await this.agentConfigExchanges.handle(params, {
            requesterDevice: context.requesterDevice,
            isCurrent: () =>
              !context.signal.aborted && !authority.signal.aborted && authority.isCurrent(),
          });
          return { ok: true, result };
        } catch {
          return { ok: false, error: 'Agent configuration request failed.' };
        }
      }
    );
  }

  private async downloadOwnerLocalAttachment(
    request: import('@lody/shared').FileDownloadRequest
  ): Promise<import('@lody/shared').FileDownloadResponse> {
    if (this.encryptedAttachments) return { status: 'error', code: 'unsupported_protocol' };
    return downloadLocalAttachment(request, this.machineId);
  }

  async handleEncryptedDevicePreview(
    request: Extract<
      LocalMachineRpcRequestValidated,
      { method: 'ios-simulator/control' | 'android-emulator/control' }
    >,
    context: import('./e2ee/feature-rpc').EncryptedFeatureContext
  ): Promise<LocalMachineRpcResponse> {
    return await this.getTonboHold().withWork(
      `e2ee-rpc:${request.method}:${uuidV4()}`,
      async () => {
        const isCurrent = () =>
          !!context.authority &&
          !context.signal.aborted &&
          !context.authority.signal.aborted &&
          context.authority.isCurrent();
        const authorize = async () => {
          if (!isCurrent()) throw new Error('e2ee_feature_authority_withdrawn');
        };
        await authorize();
        const result =
          request.method === 'ios-simulator/control'
            ? await this.iosSimulatorService.control(request.params, true, authorize, isCurrent)
            : await this.androidEmulatorService.control(request.params, true, authorize, isCurrent);
        await authorize();
        return { ok: true, result };
      }
    );
  }

  /**
   * Re-reads the store after a write that just succeeded. Fire-and-forget by
   * design: the write already answered the caller, and a mirror that fails only
   * means the Flock rows keep the previous read and its older stamp.
   */
  private mirrorSorbetStoreAfterWrite(): void {
    void this.refreshSorbetStoreMirror?.().catch((error: unknown) =>
      this.logger.warn(`Sorbet store mirror refresh failed: ${String(error)}`)
    );
  }

  /** Model A. The generation-bound host invocation supplies the source; payload references only narrow it. */
  private async executeLivePluginTool(
    sid: SessionId,
    turn: { turnId: string; sourceTurnId: string; userId: string; isCurrent(): boolean },
    call: Parameters<import('../plugins/machine-host-port').DispatchMachineHostCall>[0],
    signal: AbortSignal
  ) {
    const deny = (): never => {
      throw Object.assign(Error('Plugin tool forbidden'), { code: 'forbidden' });
    };
    const gate = this.encryptedExecution;
    if (
      !gate ||
      call.origin.type !== 'invoke' ||
      call.origin.frame.kind !== 'tool' ||
      call.origin.frame.actorUserId !== turn.userId ||
      call.op !== 'lody.execute' ||
      call.workspaceId !== this.workspaceId ||
      call.machineId !== this.machineId
    )
      return deny();
    const { pluginInvocationParams, pluginSessionCreateParams } =
      await import('@lody/shared/plugins/machine-rpc');
    const source = pluginInvocationParams.shape.target.parse(call.origin.frame.target);
    const target = pluginInvocationParams.shape.target.parse(call.payload.target);
    const project = source.projectId;
    if (
      !project ||
      source.sessionId !== sid ||
      source.workspaceId !== this.workspaceId ||
      source.machineId !== this.machineId ||
      target.workspaceId !== this.workspaceId ||
      target.machineId !== this.machineId ||
      target.projectId !== project
    )
      return deny();
    const root = { sessionId: sid, userTurnId: turn.sourceTurnId };
    let fence = () => false;
    const check = () => {
      signal.throwIfAborted();
      if (this.cleanedUp || !turn.isCurrent() || !fence()) deny();
    };
    const authorize = async () => {
      if (!turn.isCurrent()) deny();
      const row = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sid));
      const meta = row?.meta as SessionMeta | undefined;
      if (
        !row ||
        row.deleted ||
        !meta ||
        meta.machineId !== this.machineId ||
        meta.isArchived ||
        meta.collaborationStopped ||
        meta.project?.kind !== 'local' ||
        meta.project.localProjectId !== project
      )
        return deny();
      const scope = await this.resolveSessionExecutionScope(sid);
      if (!scope.length || scope.some((id) => id !== project)) return deny();
      const proof = await Effect.runPromise(gate.authorizePluginToolRoot(root, [project]));
      const live = this.executionService.getEncryptedControlPrincipal(sid);
      if (
        !proof ||
        proof.userId !== turn.userId ||
        !live ||
        (live.kind === 'member' &&
          (live.requesterDevice !== proof.device || !live.localProjectIds.includes(project)))
      )
        return deny();
      fence = proof.isCurrent;
      check();
    };
    await authorize();
    const reserve = (key: string) => {
      check();
      if (!this.executionService.reserveEncryptedDerivation(sid, root.userTurnId, key)) deny();
    };
    let creationKey: string | undefined;
    const sign = async (input: {
      sessionId: SessionId;
      userTurnId: string;
      inputConfig: SessionHistoryInput['inputConfig'];
    }) => {
      await authorize();
      reserve(creationKey ?? JSON.stringify([input.sessionId, input.userTurnId]));
      const e2eeIntent = await this.workspaceDocument.signMachineInput({
        ...input,
        targetMachineId: this.machineId,
        derivedFrom: root,
      });
      check();
      if (!e2eeIntent) return deny();
      return { e2eeIntent, derivedFrom: root };
    };
    const id = call.payload.descriptorId;
    if (id === 'sessionCreate') {
      const input = pluginSessionCreateParams.shape.input.parse(call.payload.input);
      const same = (r: typeof source) =>
        r.workspaceId === source.workspaceId &&
        r.machineId === source.machineId &&
        r.projectId === project &&
        r.sessionId === sid;
      if (
        target.sessionId ||
        (input.originTurn &&
          (input.originTurn.userTurnId !== root.userTurnId || !same(input.originTurn.session))) ||
        (input.parentSession && !same(input.parentSession)) ||
        input.pullRequestUrl ||
        input.skillIds?.length
      )
        return deny();
      const params = {
        pluginId: call.pluginId,
        scope: 'project' as const,
        target,
        input: {
          ...input,
          originTurn: { session: { ...source, sessionId: sid }, userTurnId: root.userTurnId },
        },
      };
      creationKey = JSON.stringify(['plugin-create', call.pluginId, project, input.requestId]);
      reserve(creationKey);
      const { acceptVerifiedPluginCreation } =
        await import('../plugins/workflow/daemon-command-runtime');
      const receipt = await acceptVerifiedPluginCreation(
        this.workspaceDocument,
        turn.userId,
        params,
        async () => {
          await authorize();
          check();
          return this.workspaceDocument.createClientPluginSession(
            params,
            turn.userId,
            this.machineId,
            check
          );
        },
        check,
        sign
      );
      return { ...target, sessionId: receipt.sessionId };
    }
    if (target.sessionId !== sid || id !== 'sessionSend') return deny();
    const { lifecycleCommandInputs } = await import('@lody/shared/commands/host-commands');
    const doc = await this.workspaceDocument.getOrCreateSessionDoc(sid);
    const meta = await doc.getMetaState();
    if (
      !meta ||
      meta.machineId !== this.machineId ||
      meta.project?.kind !== 'local' ||
      meta.project.localProjectId !== project ||
      meta.isArchived ||
      meta.collaborationStopped
    )
      return deny();
    const input = lifecycleCommandInputs.sessionSend.parse(call.payload.input);
    if (input.delivery === 'steer' || !meta.cliType || !meta.agentType) return deny();
    const userTurnId = crypto.randomUUID();
    const inputConfig = {
      prompt: input.prompt,
      inputBlocks: [{ type: 'text' as const, text: input.prompt }],
      cliType: meta.cliType,
      agentType: meta.agentType,
    };
    const signed = await sign({ sessionId: sid, userTurnId, inputConfig });
    check();
    await doc.pushMessageQueue({
      ...signed,
      userTurnId,
      operationId: 'queue:' + userTurnId,
      userId: turn.userId,
      task: input.prompt,
      timestamp: new Date().toISOString(),
      isEditing: false,
      editingStartedAt: undefined,
      project: meta.project,
      acpSessionConfig: inputConfig,
    });
    const current = await doc.getMetaState();
    if (!doc.handle) return deny();
    const frontiers = doc.handle.doc.frontiers();
    const updatedAt = Math.max(
      Date.now(),
      (current?.messageQueueUpdatedAt ?? 0) + 1,
      (current?.messageQueueCheckedAt ?? 0) + 1
    );
    check();
    await this.workspaceDocument.repo.upsertDocMeta(doc.roomId, {
      messageQueueUpdatedAt: updatedAt,
      messageQueueUpdateVersion: { updatedAt, frontiers },
    });
    return { turnId: userTurnId, disposition: 'queued' };
  }

  async handlePluginMachineRpc(
    request: PluginMachineRequest,
    userId: string,
    machineOwner: boolean,
    signal?: AbortSignal,
    scopeGrant?: { projectId?: string; sessionId?: string },
    isCurrent?: () => boolean
  ): Promise<LocalMachineRpcResponse> {
    if (
      !userId ||
      request.workspaceId !== this.workspaceId ||
      request.machineId !== this.machineId ||
      request.ownerSessionId ||
      signal?.aborted
    )
      return { ok: false, code: 'forbidden', error: 'Plugin request forbidden' };
    if (Buffer.byteLength(JSON.stringify(request)) > 262144)
      return { ok: false, code: 'validation_failed', error: 'Plugin request exceeds 256 KiB' };
    if (
      'scope' in request.params &&
      (request.params.target.machineId !== this.machineId ||
        request.params.target.workspaceId !== this.workspaceId ||
        (!machineOwner && request.params.scope === 'machine'))
    )
      return { ok: false, code: 'forbidden', error: 'Plugin target forbidden' };
    if (!this.pluginRpc) return { ok: false, error: 'Plugin host unavailable' };
    const create = async (
      p: Omit<
        Extract<PluginMachineRequest, { method: 'plugin/session-create' }>['params'],
        'clientDigest'
      >,
      check: () => void
    ) => {
      check();
      signal?.throwIfAborted();

      if (
        p.target.sessionId ||
        (p.scope === 'machine'
          ? !machineOwner || p.target.projectId !== undefined
          : !scopeGrant?.projectId || p.target.projectId !== scopeGrant.projectId)
      )
        throw Error('Plugin create forbidden');
      const origin = p.input.originTurn;
      for (const ref of [p.input.parentSession, origin?.session]) {
        if (!ref) continue;
        if (
          ref.workspaceId !== this.workspaceId ||
          ref.machineId !== this.machineId ||
          (!machineOwner && ref.projectId !== scopeGrant?.projectId)
        )
          throw Error('Plugin session reference forbidden');
        const sid = ref.sessionId as SessionId;
        const record = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sid));
        const meta = record?.meta as SessionMeta | undefined;
        if (
          !meta ||
          record?.deleted ||
          meta.machineId !== this.machineId ||
          (ref.projectId &&
            (meta.project?.kind !== 'local' || meta.project.localProjectId !== ref.projectId))
        )
          throw Error('Plugin session reference forbidden');
        if (!machineOwner) {
          const scope = await this.resolveSessionExecutionScope(sid);
          if (!scope.length || !scope.every((project) => project === scopeGrant?.projectId))
            throw Error('Plugin session reference forbidden');
        }
      }
      if (p.input.skillIds?.length) {
        const catalogs = [await this.localProjectControlService.listGlobalSkills()];
        if (p.target.projectId) {
          const root = await this.sessionManager.resolveLocalProjectRootPath(
            p.target.projectId as LocalProjectId
          );
          if (!root) throw Error('Plugin project unavailable');
          catalogs.push(
            await this.localProjectControlService.listProjectSkills(
              root,
              (await import('@lody/shared')).getSkillScanCandidateDirs()
            )
          );
        }
        const ids = new Set(
          catalogs.flatMap((c) => c.groups.flatMap((g) => g.skills.map((s) => s.id)))
        );
        for (const g of (await this.workspaceDocument.workflowSkills?.()) ?? [])
          for (const skill of g.skills) ids.add(skill.id);
        if (!p.input.skillIds.every((id) => ids.has(id))) throw Error('Plugin skill unavailable');
      }
      if (origin) {
        if (!this.encryptedExecution) throw Error('Signed turn origin unavailable');
        const ref = {
          sessionId: origin.session.sessionId,
          userTurnId: origin.userTurnId,
        };
        const verified = await Effect.runPromise(
          this.encryptedExecution.resolveDerivationOrigin(ref)
        );
        if (
          !verified?.origin ||
          verified.origin.sessionId !== ref.sessionId ||
          verified.origin.userTurnId !== ref.userTurnId ||
          (!machineOwner &&
            this.executionService.getActiveInvocationContext(ref.sessionId as SessionId)
              ?.sourceTurnId !== ref.userTurnId)
        )
          throw Error('Signed turn origin forbidden');
      }
      const admitWrite = () => {
        check();
        signal?.throwIfAborted();
        if (isCurrent && !isCurrent()) throw Error('Plugin authority withdrawn');
        if (
          origin &&
          (!isCurrent ||
            (!machineOwner &&
              this.executionService.getActiveInvocationContext(
                origin.session.sessionId as SessionId
              )?.sourceTurnId !== origin.userTurnId))
        )
          throw Error('Signed turn origin forbidden');
      };
      admitWrite();
      return this.workspaceDocument.createClientPluginSession(
        p,
        userId,
        this.machineId,
        admitWrite
      );
    };
    const check = () => {
      signal?.throwIfAborted();
      if (isCurrent && !isCurrent()) throw Error('Plugin authority withdrawn');
    };
    return {
      ok: true,
      result: await this.pluginRpc(
        request,
        {
          ...scopeGrant,
          checkProjectWrite: check,
          userId,
          machineOwner,
          ...(request.method === 'plugin/session-create'
            ? { createSession: () => create(request.params, check) }
            : {}),
          ...('descriptorId' in request.params
            ? {
                executeHostCall: bindDaemonCommands({
                  workspaceId: this.workspaceId,
                  machineId: this.machineId,
                  pluginId: request.params.pluginId,
                  userId,
                  machineOwner,
                  ...scopeGrant,
                  check,
                  create,
                  manager: this.workspaceDocument,
                  execution: this.executionService,
                  sessionScope: (sid) => this.resolveSessionExecutionScope(sid),
                  signalDispatch: (sid) => {
                    if (!this.cleanedUp) void this.sessionDispatchWatcher.enqueueSessionCheck(sid);
                  },
                }),
              }
            : {}),
        },
        signal
      ),
    };
  }
  async handleLocalMachineRpc(
    request: LocalMachineRpcRequestValidated,
    signal?: AbortSignal,
    options?: { allowMachineOwnerGitHubCredentials?: boolean; verifiedActorUserId?: string }
  ): Promise<LocalMachineRpcResponse> {
    if (!isPluginMachineRequest(request) && isCodeCollabV3Method(request.method)) {
      const reader = this.collabReads;
      const { method, params } = request;
      if (
        reader &&
        !this.cleanedUp &&
        request.workspaceId === this.workspaceId &&
        request.machineId === this.machineId &&
        method !== 'code-collab/v3-save'
      ) {
        try {
          const rootId =
            'rootId' in params && typeof params.rootId === 'string' ? params.rootId : 'main';
          if (!('sessionId' in params) || typeof params.sessionId !== 'string')
            throw new Error('invalid_request');
          const sessionId = params.sessionId as SessionId;
          signal?.throwIfAborted();
          const target = await this.resolveV3ReadTarget(sessionId, rootId);
          const result =
            method === 'code-collab/v3-context'
              ? reader.local
              : await reader.run(method, params, 'local', target, { remote: false });
          if (
            signal?.aborted ||
            this.cleanedUp ||
            JSON.stringify(target) !==
              JSON.stringify(await this.resolveV3ReadTarget(sessionId, rootId))
          )
            throw new Error('permission_denied');
          return { ok: true, result };
        } catch {
          return { ok: true, result: { status: 'error', code: 'permission_denied' } };
        }
      }
      return {
        ok: false,
        code: 'method_unavailable',
        error: 'method_unavailable',
      };
    }
    return await this.getTonboHold().withWork(
      `local-rpc:${request.method}:${uuidV4()}`,
      async () => {
        try {
          if (isPluginMachineRequest(request)) {
            const p = request.params;
            const denied = {
              ok: false as const,
              code: 'forbidden',
              error: 'Unknown plugin target',
            };
            if (request.machineId !== this.machineId || request.workspaceId !== this.workspaceId)
              return denied;
            let grant: { projectId?: string; sessionId?: string } | undefined;
            if ('scope' in p && p.scope === 'project') {
              const id = p.target.projectId as LocalProjectId | undefined;
              if (!id || !(await this.sessionManager.resolveLocalProjectRootPath(id)))
                return denied;
              grant = { projectId: id };
            } else if ('scope' in p && p.scope === 'session') {
              const id = p.target.sessionId as SessionId | undefined;
              if (!id) return denied;
              const projects = await this.resolveSessionExecutionScope(id);
              if (p.target.projectId && !projects.includes(p.target.projectId)) return denied;
              grant = { sessionId: id, projectId: p.target.projectId };
            }
            return await this.handlePluginMachineRpc(request, this.userId, true, signal, grant);
          }
          const result = await this.dispatchLocalMachineRpc(request, signal, options);
          return { ok: true, result };
        } catch (error) {
          if (isCodeCollabV2ServiceErrorForLocalRpc(error)) {
            return { ok: true, result: error.toRpcError() };
          }
          return { ok: false, error: formatErrorMessage(error) };
        }
      }
    );
  }

  async handleRemoteMachineRpcProxy(
    request: LocalMachineRpcRequestValidated,
    signal?: AbortSignal,
    deadlineAtMs?: number
  ): Promise<LocalMachineRpcResponse> {
    if (!isPluginMachineRequest(request) && isCodeCollabV3Method(request.method)) {
      return {
        ok: false,
        code: 'method_unavailable',
        error: 'method_unavailable',
      };
    }
    if (
      this.cleanedUp ||
      this.hostsEncryptedWorkspace?.() ||
      !this.machineRpcJsonStreamClient ||
      !this.machineRpcTokenProvider
    ) {
      return {
        ok: false,
        code: 'remote_rpc_unavailable',
        error: 'Remote machine RPC proxy unavailable',
      };
    }
    try {
      if (!this.machineRpcGatewayBaseUrl) {
        this.machineRpcGatewayBaseUrl = await prepareCliStreamsGatewayBaseUrl(
          this.machineRpcTokenProvider
        );
      }
    } catch (error) {
      return {
        ok: false,
        code: 'remote_rpc_unavailable',
        error: formatErrorMessage(error),
      };
    }
    if (this.cleanedUp) {
      return {
        ok: false,
        code: 'remote_rpc_unavailable',
        error: 'Remote machine RPC proxy unavailable',
      };
    }
    const remainingMs =
      deadlineAtMs !== undefined
        ? Math.round(deadlineAtMs - getServerNow())
        : (request.timeoutMs ?? 30_000);
    if (deadlineAtMs !== undefined && remainingMs <= 0) {
      return {
        ok: false,
        code: 'timeout',
        error: `Machine ${request.machineId} did not answer before the RPC deadline.`,
      };
    }
    const streamClient = this.machineRpcJsonStreamClient;
    if (!this.machineRpcResponseDispatcher) {
      this.machineRpcResponseDispatcher = new LoroStreamsRpcResponseDispatcher({
        workspaceId: this.workspaceId,
        streamClient,
        responseStreamId: `${getLoroWorkspaceRpcResponseStreamId(this.workspaceId)}:${uuidV4()}`,
        logger: this.logger,
        retentionSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
        logLabel: `daemon-proxy:${this.workspaceId}`,
        precreateResponseStream: true,
      });
    }
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: this.workspaceId,
      machineId: request.machineId,
      streamClient,
      responseDispatcher: this.machineRpcResponseDispatcher,
      rpcVersion: LORO_STREAMS_RPC_VERSION,
      retentionSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
      now: getServerNow,
      logger: this.logger,
    });
    try {
      const outcome = await client.callRaw({
        method: request.method as import('@lody/loro-streams-rpc').LoroStreamsRpcMethod,
        params: request.params,
        timeoutMs: remainingMs,
        ...(deadlineAtMs !== undefined ? { expiresAt: deadlineAtMs } : {}),
        signal,
      });
      if (!outcome) {
        return {
          ok: false,
          code: 'timeout',
          error: `Machine ${request.machineId} did not answer the RPC request.`,
        };
      }
      return outcome as LocalMachineRpcResponse;
    } catch (error) {
      return {
        ok: false,
        code: 'request_failed',
        error: formatErrorMessage(error),
      };
    } finally {
      client.stop();
    }
  }

  /** Native verified ingress. Never call this with an ordinary workspace RPC request. */
  async offerEncryptedRpcTurn(
    input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput
  ): Promise<import('@lody/shared/e2ee-rpc').E2eeDispatchAck> {
    this.getTonboHold().markActivity('e2ee-rpc-user-turn');
    const inputConfig = normalizeSessionTurnInputConfig(input.inputConfig);
    if (!this.executionService || !inputConfig) throw new Error('e2ee_rpc_input');
    const sessionId = input.sessionId as SessionId;
    // A retried encrypted delivery can outlive the watcher's in-memory retirement.
    const completed =
      this.encryptedExecution &&
      (await Effect.runPromise(
        this.encryptedExecution.readState({ sessionId, userTurnId: input.userTurnId })
      )) === 'completed';
    const disposition = completed
      ? 'already-terminal'
      : await this.sessionDispatchWatcher.offerRpcTurn({
          sessionId,
          userTurnId: input.userTurnId,
          userId: input.userId,
          timestamp: input.timestamp,
          inputConfig,
        });
    return dispatchReceipt({ sessionId, userTurnId: input.userTurnId }, disposition);
  }

  private async readSessionLiveStatus(
    sessionId: SessionId,
    includeActivity = false
  ): Promise<import('@lody/loro-streams-rpc').LoroSessionLiveStatusRpcResponse> {
    const activity = includeActivity ? await this.readSessionLiveActivity(sessionId) : undefined;
    const liveStatus = resolveSessionLiveStatus({
      presence: this.sessionActivePresence.getStatus(sessionId),
      execution: this.executionService.getExecutionSnapshot(sessionId),
      hasPendingDispatch: this.sessionDispatchWatcher.hasPendingDispatch(sessionId),
    });
    return {
      type: 'session/live-status_response' as const,
      machineId: this.machineId,
      sessionId,
      success: true,
      ...liveStatus,
      observedAtMs: getServerNow(),
      ...(activity ? { activity } : {}),
    };
  }

  /** Encrypted: act as the turn's verified principal; a shared member controls only
   * within that member's own rights for the turn's projects. */
  private async agentDeviceControlAllowed(sessionId: SessionId): Promise<boolean> {
    const gate = this.encryptedExecution;
    if (!gate) return true;
    const control = this.executionService.getEncryptedControlPrincipal(sessionId);
    if (control?.kind === 'owner') return true;
    if (control?.kind !== 'member') return false;
    return await Effect.runPromise(
      gate.authorizeAgentControl(control.requesterDevice, control.localProjectIds)
    ).catch(() => false);
  }

  /** A local CLI sync miss carries IDs only. Recover the accepted row and its
   * frozen human receipt before offering anything to the normal dispatch chain. */
  private async readLocalDispatchInput(
    sessionId: SessionId,
    userTurnId: string,
    signal?: AbortSignal
  ) {
    const meta = await this.workspaceDocument.getAliveDocMeta<SessionMeta>(
      getSessionRoomId(sessionId)
    );
    if (!meta || meta.isArchived || meta.machineId !== this.machineId || signal?.aborted) return;
    const doc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const turn = await this.workspaceDocument.recoverPersistedUserTurn(doc, userTurnId, signal);
    if (!turn || !isSessionHistoryStatusAwaitingStart(turn.status)) return;
    const receipt = (await doc.getDocState())?.humanInputReceipts?.[userTurnId];
    if (signal?.aborted || doc.isDestroyed || !receipt || receipt.userId !== this.userId) return;
    // Check the live queue head after the final await. Only its owner can dispatch a revision.
    if (turn.queueRevisionId || doc.hasOwnedInput(userTurnId, meta)) return;
    return {
      userId: receipt.userId,
      timestamp: turn.timestamp,
      inputOrigin: 'human' as const,
      inputConfig: turn.inputConfig,
    };
  }

  private async dispatchLocalMachineRpc(
    request: Exclude<LocalMachineRpcRequestValidated, PluginMachineRequest>,
    signal?: AbortSignal,
    options?: { allowMachineOwnerGitHubCredentials?: boolean; verifiedActorUserId?: string }
  ): Promise<LocalMachineRpcResult> {
    const assertOwner = async (sessionId: SessionId): Promise<void> => {
      if (!request.ownerSessionId) {
        return;
      }
      const ownerSessionId = await this.resolveCodeCollabV2OwnerSessionId(sessionId);
      if (ownerSessionId !== request.ownerSessionId) {
        throw new CodeCollabV2ServiceError(
          'permission_denied',
          'Code Collab RPC owner session mismatch.',
          { retryable: false }
        );
      }
    };

    switch (request.method) {
      case 'machine/acp-interaction':
        throw new Error('e2ee_feature_unavailable');
      case 'machine/agent-config':
        if (request.params.action === 'prepare' || request.params.action === 'execute')
          throw new Error('e2ee_feature_unavailable');
        return {
          type: 'machine/agent-config',
          action: 'operation',
          outcome: this.controlMachineAgents(request.params),
        };
      case 'machine/status':
        return this.executionService.getMachineStatus({
          type: 'machine/status',
          machineId: this.machineId,
          workspaceId: this.workspaceId,
          ...(request.params.includeDisk ? { includeDisk: true as const } : {}),
        });
      case 'machine/ping':
        return this.executionService.pingMachine({
          type: 'machine/ping',
          machineId: this.machineId,
          workspaceId: this.workspaceId,
          ...request.params,
        });
      case 'machine/acp-binary-status':
        return this.executionService.getMachineAcpBinaryStatus({
          type: 'machine/acp-binary-status',
          machineId: this.machineId,
          workspaceId: this.workspaceId,
          ...request.params,
        });
      case 'session/list-interactions':
      case 'session/respond-interaction':
      case 'session/hold-interaction':
        if (request.machineId !== this.machineId || request.workspaceId !== this.workspaceId)
          throw new Error('Interaction target mismatch');
        return this.sessionInteractions(
          request.params.sessionId as SessionId,
          request.method === 'session/list-interactions'
            ? { action: 'list' }
            : request.method === 'session/hold-interaction'
              ? { action: 'hold', hold: request.params.hold }
              : { action: 'respond', reply: request.params.reply }
        );
      case 'session/live-status':
        return await this.readSessionLiveStatus(
          request.params.sessionId as SessionId,
          request.params.includeActivity === true
        );
      case 'file/download-chunk':
        await assertOwner(request.params.sessionId as SessionId);
        return request.params.attachment
          ? this.downloadOwnerLocalAttachment(request.params)
          : this.filePreviewService.downloadFileChunk(request.params);

      case 'project/probe-local-member': {
        if (
          request.machineId !== this.machineId ||
          request.workspaceId !== this.workspaceId ||
          request.ownerSessionId
        )
          throw new Error('Project group probe scope mismatch');
        return this.probeProjectLocalMember(request.params.localProjectId as LocalProjectId);
      }
      case 'local-project/list-branches': {
        if (
          request.machineId !== this.machineId ||
          request.workspaceId !== this.workspaceId ||
          request.ownerSessionId
        )
          throw new Error('Local project branch list scope mismatch');
        return this.listLocalProjectBranchesForRpc({
          localProjectId: request.params.localProjectId as LocalProjectId,
          requestedByUserId: request.params.requestedByUserId,
          query: request.params.query,
          limit: request.params.limit,
          cursor: request.params.cursor,
        });
      }
      case 'sorbet/credentials-list':
      case 'sorbet/credentials-logout':
      case 'sorbet/providers-list':
      case 'sorbet/providers-create':
      case 'sorbet/providers-update':
      case 'sorbet/providers-delete':
      case 'sorbet/providers-refresh':
      case 'sorbet/models-list':
      case 'sorbet/provider-endpoints-list':
      case 'sorbet/provider-endpoints-set':
      case 'sorbet/provider-endpoints-reset':
      case 'sorbet/local-providers-probe':
      case 'sorbet/host-settings-get':
      case 'sorbet/host-settings-update':
      case 'sorbet/plugins-scan':
      case 'sorbet/plugins-config-get':
      case 'sorbet/plugins-config-update':
      case 'sorbet/plugins-entry-configure': {
        if (
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId ||
          request.ownerSessionId
        )
          throw new Error('Sorbet credentials scope mismatch');
        if (!this.sorbetCredentials) throw new Error('Sorbet credentials unsupported');
        const formatSorbetControlFailure = (prefix: string, cause: unknown): Error => {
          const raw = cause instanceof Error ? cause.message.trim() : '';
          const sanitized = raw
            .replace(
              /\b(?:Bearer|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,})\b/gi,
              '<redacted>'
            )
            .replace(/\s+/g, ' ')
            .slice(0, 240);
          this.logger.warn(`${prefix} (${request.method})${sanitized ? `: ${sanitized}` : ''}`);
          return new Error(prefix);
        };
        // Host settings and plugins are machine-wide; the rest resolve a builtin Sorbet config first.
        const isHostSettings =
          request.method === 'sorbet/host-settings-get' ||
          request.method === 'sorbet/host-settings-update';
        if (isHostSettings) {
          try {
            const { SorbetHostSettingsResultSchema } =
              await import('@lody/shared/local-machine-rpc');
            if (request.method === 'sorbet/host-settings-get') {
              return SorbetHostSettingsResultSchema.parse({
                type: 'sorbet/host-settings-get',
                settings: await this.sorbetCredentials.getHostSettings(
                  {
                    includeHarnessFeedback: request.params.includeHarnessFeedback === true,
                    includeLocale: request.params.includeLocale === true,
                  },
                  signal
                ),
              });
            }
            return SorbetHostSettingsResultSchema.parse({
              type: 'sorbet/host-settings-update',
              settings: await this.sorbetCredentials.updateHostSettings(
                request.params.patch,
                signal,
                { includeLocale: request.params.includeLocale === true }
              ),
            });
          } catch (cause) {
            throw formatSorbetControlFailure('Sorbet host settings operation failed', cause);
          }
        }
        const isPlugins =
          request.method === 'sorbet/plugins-scan' ||
          request.method === 'sorbet/plugins-config-get' ||
          request.method === 'sorbet/plugins-config-update' ||
          request.method === 'sorbet/plugins-entry-configure';
        if (isPlugins) {
          try {
            const { SorbetPluginsResultSchema } = await import('@lody/shared/local-machine-rpc');
            if (request.method === 'sorbet/plugins-scan') {
              return SorbetPluginsResultSchema.parse({
                type: 'sorbet/plugins-scan',
                scan: await this.sorbetCredentials.scanPlugins(request.params, signal),
              });
            }
            if (request.method === 'sorbet/plugins-config-get') {
              return SorbetPluginsResultSchema.parse({
                type: 'sorbet/plugins-config-get',
                config: await this.sorbetCredentials.getPluginsConfig(signal),
              });
            }
            if (request.method === 'sorbet/plugins-config-update') {
              return SorbetPluginsResultSchema.parse({
                type: 'sorbet/plugins-config-update',
                config: await this.sorbetCredentials.updatePluginsConfig(
                  request.params.patch,
                  signal
                ),
              });
            }
            return SorbetPluginsResultSchema.parse({
              type: 'sorbet/plugins-entry-configure',
              config: await this.sorbetCredentials.configurePluginEntry(request.params, signal),
            });
          } catch (cause) {
            throw formatSorbetControlFailure('Sorbet plugins operation failed', cause);
          }
        }
        if (request.method === 'sorbet/local-providers-probe') {
          if (!this.sorbetCredentials.probeLocalProviders)
            throw new Error('Sorbet local providers probe unsupported');
          try {
            const { SorbetProvidersResultSchema } = await import('@lody/shared/local-machine-rpc');
            return SorbetProvidersResultSchema.parse({
              type: 'sorbet/local-providers-probe',
              results: await this.sorbetCredentials.probeLocalProviders(signal),
            });
          } catch (cause) {
            throw formatSorbetControlFailure('Sorbet local providers probe failed', cause);
          }
        }
        if (
          request.method === 'sorbet/provider-endpoints-list' ||
          request.method === 'sorbet/provider-endpoints-set' ||
          request.method === 'sorbet/provider-endpoints-reset'
        ) {
          if (
            !this.sorbetCredentials.listProviderEndpoints ||
            !this.sorbetCredentials.setProviderEndpoint ||
            !this.sorbetCredentials.resetProviderEndpoint
          )
            throw new Error('Sorbet provider endpoints unsupported');
          try {
            const { SorbetProvidersResultSchema } = await import('@lody/shared/local-machine-rpc');
            const endpointConfigId = request.params.configId as AgentConfigId | undefined;
            if (request.method === 'sorbet/provider-endpoints-list') {
              return SorbetProvidersResultSchema.parse({
                type: 'sorbet/provider-endpoints-list',
                endpoints: await this.sorbetCredentials.listProviderEndpoints(
                  endpointConfigId,
                  signal
                ),
              });
            }
            if (request.method === 'sorbet/provider-endpoints-set') {
              await this.sorbetCredentials.setProviderEndpoint(
                endpointConfigId,
                request.params.providerId,
                request.params.apiType,
                request.params.baseUrl,
                signal
              );
              this.mirrorSorbetStoreAfterWrite();
              return { type: 'sorbet/provider-endpoints-set' };
            }
            await this.sorbetCredentials.resetProviderEndpoint(
              endpointConfigId,
              request.params.providerId,
              signal
            );
            this.mirrorSorbetStoreAfterWrite();
            return { type: 'sorbet/provider-endpoints-reset' };
          } catch (cause) {
            throw formatSorbetControlFailure('Sorbet provider endpoints operation failed', cause);
          }
        }
        if (request.method === 'sorbet/credentials-list') {
          try {
            const { SorbetCredentialsResultSchema } =
              await import('@lody/shared/local-machine-rpc');
            if (request.params.configId && this.sorbetCredentials.listWithCatalog) {
              return SorbetCredentialsResultSchema.parse({
                type: 'sorbet/credentials-list',
                ...(await this.sorbetCredentials.listWithCatalog(
                  request.params.configId as AgentConfigId,
                  signal
                )),
              });
            }
            const credentials = request.params.configId
              ? await this.sorbetCredentials.list(request.params.configId as AgentConfigId, signal)
              : [];
            return SorbetCredentialsResultSchema.parse({
              type: 'sorbet/credentials-list',
              ...(await this.sorbetCredentials.catalog(signal)),
              credentials,
            });
          } catch (cause) {
            throw formatSorbetControlFailure('Sorbet credentials operation failed', cause);
          }
        }
        const configId = request.params.configId as AgentConfigId;
        const config = await this.workspaceDocument.getAgentConfigForMachineLaunch(
          configId,
          this.machineId
        );
        if (
          !config ||
          config.machineId !== this.machineId ||
          config.cliType !== 'builtin' ||
          config.agentType !== 'sorbet'
        )
          throw new Error('Sorbet credentials configuration unavailable');
        try {
          const { SorbetProvidersResultSchema } = await import('@lody/shared/local-machine-rpc');
          if (request.method === 'sorbet/credentials-logout') {
            await this.sorbetCredentials.logout(configId, request.params.providerId, signal);
            this.mirrorSorbetStoreAfterWrite();
            return { type: 'sorbet/credentials-logout' };
          }
          if (request.method === 'sorbet/providers-list') {
            return SorbetProvidersResultSchema.parse({
              type: 'sorbet/providers-list',
              providers: await this.sorbetCredentials.listProviders(configId, signal),
            });
          }
          if (request.method === 'sorbet/providers-create') {
            const created = await this.sorbetCredentials.createProvider(
              configId,
              request.params.provider,
              signal
            );
            this.mirrorSorbetStoreAfterWrite();
            return SorbetProvidersResultSchema.parse({
              type: 'sorbet/providers-create',
              provider: created,
            });
          }
          if (request.method === 'sorbet/providers-update') {
            const updated = await this.sorbetCredentials.updateProvider(
              configId,
              request.params.providerId,
              request.params.provider,
              signal
            );
            this.mirrorSorbetStoreAfterWrite();
            return SorbetProvidersResultSchema.parse({
              type: 'sorbet/providers-update',
              provider: updated,
            });
          }
          if (request.method === 'sorbet/providers-delete') {
            await this.sorbetCredentials.deleteProvider(
              configId,
              request.params.providerId,
              signal
            );
            this.mirrorSorbetStoreAfterWrite();
            return { type: 'sorbet/providers-delete' };
          }
          if (request.method === 'sorbet/providers-refresh') {
            await this.sorbetCredentials.refreshProviders(
              configId,
              request.params.providerId,
              signal
            );
            this.mirrorSorbetStoreAfterWrite();
            return { type: 'sorbet/providers-refresh' };
          }
          return SorbetProvidersResultSchema.parse({
            type: 'sorbet/models-list',
            models: await this.sorbetCredentials.listModels(
              configId,
              request.params.providerId,
              signal
            ),
          });
        } catch (cause) {
          throw formatSorbetControlFailure('Sorbet provider operation failed', cause);
        }
      }
      case 'mcp/list-tools':
      case 'mcp/authentication': {
        if (
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId ||
          request.ownerSessionId
        )
          throw new Error('MCP local authentication scope mismatch.');
        if (request.method === 'mcp/list-tools') {
          const item = stdioApprovalItem(request.params.server);
          if (item && !mayRunShared(getMachineAgentStore(this.workspaceDocument.repo), item))
            throw new Error(needsOwnerApproval(item));
        }
        return request.method === 'mcp/list-tools'
          ? await this.sessionManager.mcpAuthentication.listTools(
              request.params.server,
              request.params.requesterUserId
            )
          : await this.sessionManager.mcpAuthentication.request(request);
      }
      case 'session/call-tool': {
        const { sessionId, name, arguments: args } = request.params;
        if (
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId ||
          request.ownerSessionId !== sessionId
        )
          throw new Error('Session tool scope mismatch');
        const { executeDaemonSessionTool } = await import('@/mcp/daemon-session-tools');
        const sourceWorkdir = this.resolveSessionWorkspaceRoot(sessionId);
        if (!sourceWorkdir && args && typeof args === 'object' && 'attachments' in args)
          throw new Error('Requester Session workspace is unavailable');

        return this.withDaemonCommandScope(() =>
          executeDaemonSessionTool(
            {
              machineId: this.machineId,
              workspaceId: this.workspaceId,
              sessionId,
              localControlSocketPath: undefined,
              assertOperationInboxAvailable: () => this.operationCoordinator.assertInboxAvailable(),
              workdir: sourceWorkdir ?? process.cwd(),
            },
            name,
            args
          )
        );
      }
      case 'code-collab/get-file-index':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.getFileIndex(request.params);
      case 'code-collab/open-text':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.openText(request.params);
      case 'code-collab/refresh-text':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.refreshText(request.params);
      case 'code-collab/save-text':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.saveText(request.params);
      case 'code-collab/open-diff-manifest':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.diffBlobReader.openDiffManifest(request.params);
      case 'code-collab/read-blob':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.diffBlobReader.readBlob(request.params);
      case 'code-collab/open-current-diff':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.openCurrentDiff(request.params);
      case 'code-collab/open-all-changes-diff':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.openAllChangesDiff(request.params);
      case 'code-collab/open-turn-diff':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.openTurnDiff(request.params);
      case 'code-collab/init-directory':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.initDirectory(request.params);
      case 'code-collab/search-files':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.diffBlobReader.searchFiles(request.params);
      case 'code-collab/list-dir':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.diffBlobReader.listDir(request.params);
      case 'code-collab/check-paths':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.diffBlobReader.checkPaths(request.params);
      case 'code-collab/lsp-definition':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.lspDefinition(request.params);
      case 'code-collab/lsp-references':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.codeCollabV2Service.lspReferences(request.params);
      case 'file/preview':
        await assertOwner(request.params.sessionId as SessionId);
        return await this.filePreviewService.previewFile(request.params, 'local-ipc');
      case 'file/resolve-local':
        return await this.filePreviewService.resolveLocalFile(
          request.params,
          request.ownerSessionId
        );
      case 'session/get-active-invocation-context': {
        const sessionId = request.params.sessionId as SessionId;
        const invocation = this.executionService.getActiveInvocationContext(sessionId);
        if (!invocation) {
          return {
            type: 'session/active-invocation-context' as const,
            sessionId,
            active: false as const,
          };
        }
        // Session tools consume sender in-process. Keep the legacy socket shape
        // unchanged: older MCP processes parse this response with a strict schema.
        const { sender: _sender, ...legacyInvocation } = invocation;
        return {
          type: 'session/active-invocation-context' as const,
          sessionId,
          active: true as const,
          ...legacyInvocation,
        };
      }
      case 'session/cancel': {
        const result = await this.executionService.cancelSession(
          {
            type: 'session/cancel',
            machineId: request.machineId as MachineId,
            workspaceId: request.workspaceId as WorkspaceId,
            sessionId: request.params.sessionId,
            turnId: request.params.turnId,
            subagentTaskId: request.params.subagentTaskId,
            cancelId: request.params.cancelId,
            pauseInbox: request.params.pauseInbox,
          },
          { pendingInput: 'preserve', prePromptSession: 'discard' }
        );
        return {
          type: 'session/cancel_response' as const,
          sessionId: request.params.sessionId,
          success: result.success,
          error: result.error,
        };
      }
      case 'session/queue-operation':
        // This host only supports mq. Never reinterpret a versioned operation
        // as dispatch, including after a downgrade.
        throw new Error('method_unavailable');
      case 'session/dispatch-turn': {
        const { sessionId, userTurnId } = request.params;
        const input =
          'requireHistory' in request.params
            ? await this.readLocalDispatchInput(sessionId, userTurnId, signal)
            : request.params;
        const inputConfig = normalizeSessionTurnInputConfig(input?.inputConfig);
        if (!input || !inputConfig) {
          return dispatchReceipt(
            request.params,
            'error',
            input
              ? 'Dispatch turn input config could not be parsed.'
              : 'The original user turn is not available in local history yet.'
          );
        }
        const disposition = await this.sessionDispatchWatcher.offerRpcTurn({
          sessionId,
          userTurnId,
          userId: input.userId,
          timestamp: input.timestamp,
          inputOrigin: input.inputOrigin,
          inputConfig,
        });
        return dispatchReceipt(request.params, disposition);
      }
      case 'ios-simulator/agent-control': {
        const sessionId = request.params.sessionId as SessionId;
        const invocation = this.executionService.getActiveInvocationContext(sessionId);
        if (!invocation?.requesterUserId || !(await this.agentDeviceControlAllowed(sessionId))) {
          return {
            type: 'ios-simulator/control_response' as const,
            sessionId,
            success: false,
            error: 'denied' as const,
          };
        }
        return this.iosSimulatorService.controlFromAgent({
          sessionId,
          requestedByUserId: invocation.requesterUserId,
          command: request.params.command,
        });
      }
      case 'ios-simulator/control':
        return this.iosSimulatorService.control(request.params, false);
      case 'android-emulator/agent-control': {
        const sessionId = request.params.sessionId as SessionId;
        const invocation = this.executionService.getActiveInvocationContext(sessionId);
        if (!invocation?.requesterUserId || !(await this.agentDeviceControlAllowed(sessionId))) {
          return {
            type: 'android-emulator/control_response' as const,
            sessionId,
            success: false,
            error: 'denied' as const,
          };
        }
        return this.androidEmulatorService.controlFromAgent({
          sessionId,
          requestedByUserId: invocation.requesterUserId,
          command: request.params.command,
        });
      }
      case 'android-emulator/control':
        return this.androidEmulatorService.control(request.params, false);
      case 'session/preview-endpoint-acquire':
        return await this.previewService.acquireEndpoint({
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
          sessionId: request.params.sessionId as SessionId,
          requestedByUserId: request.params.requestedByUserId,
          target: request.params.target,
        });
      case 'session/preview-create':
        return this.previewService.createPreview({
          ...request.params,
          type: request.method,
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
        });
      case 'session/preview-revoke':
        return this.previewService.revokePreview({
          ...request.params,
          type: request.method,
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
        });
      case 'session/preview-status':
        return this.previewService.getStatus({
          ...request.params,
          type: request.method,
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
        });
      case 'session/preview-endpoint-release':
        return await this.previewService.releaseEndpoint({
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
          sessionId: request.params.sessionId as SessionId,
          endpointId: request.params.endpointId,
        });
      case 'session/steer': {
        return await this.steerSessionWithAccessCheck({
          ...request.params,
          sessionId: request.params.sessionId as SessionId,
        });
      }
      case 'session/goal': {
        return await this.controlSessionGoalWithAccessCheck({
          ...request.params,
          sessionId: request.params.sessionId as SessionId,
        });
      }
      case 'session/terminate':
        return await this.terminateAcpSession(request.params.sessionId as SessionId);
      case 'machine/memory':
        return await handleMemoryProviderRequest(
          request.params,
          undefined,
          this.memoryProviderHost()
        );
      case 'machine/memory-repo':
        if (
          request.ownerSessionId ||
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId ||
          request.params.workspaceId !== this.workspaceId
        )
          throw new Error('Memory repository scope mismatch');
        return await this.memoryRepos.handleRpc(request.params, this.userId, signal);
      case 'machine/git-host-control':
        return await handleMachineGitHostControl(request.params, undefined, {
          listLocalProjects: () => this.listRegisteredLocalProjectsForGitHostDiscovery(),
          allowMachineOwnerGitHubCredentials: options?.allowMachineOwnerGitHubCredentials ?? true,
          signal,
        });
      case 'machine/bot-triggers': {
        if (
          request.ownerSessionId ||
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId
        ) {
          throw new Error('Bot trigger scope mismatch');
        }
        return await this.controlBotTriggers(
          request.params,
          options?.verifiedActorUserId ?? this.userId
        );
      }
      case 'machine/bot-requests': {
        if (
          request.ownerSessionId ||
          request.workspaceId !== this.workspaceId ||
          request.machineId !== this.machineId
        ) {
          throw new Error('Bot request scope mismatch');
        }
        return await this.controlBotRequests(request.params);
      }
      case 'machine/pi-extensions':
        return await this.executionService.listMachinePiExtensions(
          request.params.configId as AgentConfigId | undefined
        );
      case 'local-project/git-state':
        if (request.ownerSessionId) throw new Error('Local project Git state scope mismatch');
        return await this.getLocalProjectGitStateForRpc({
          localProjectId: request.params.localProjectId as LocalProjectId,
          requestedByUserId: request.params.requestedByUserId,
        });
      case 'file/list-dir':
        await assertOwner(request.params.sessionId as SessionId);
        return await listSessionDirectory(
          {
            resolveWorkspace: this.resolveFilePreviewWorkspace,
            listDirectory: async (rootPath, relativePath, limit) =>
              await this.localProjectControlService.listProjectDirectory(rootPath, relativePath, {
                limit,
              }),
          },
          request.params
        );
      // Encrypted ingress serves these through `readEncryptedMachineRequest`.
      case 'session/withdraw-input':
      case 'local-project/control':
      case 'machine/acp-binary-install':
      case 'machine/provider-rate-limits-refresh':
        throw new Error('e2ee_feature_unavailable');
      case 'session/fork':
        return await this.forkSessionWithAccessCheck(request.params);
      case 'session/generate-title':
        return await this.generateSessionTitleWithAccessCheck(request.params, undefined, {
          signal,
        });
      case 'session/edit-and-resend': {
        const inputConfig = normalizeSessionTurnInputConfig(request.params.inputConfig);
        if (!inputConfig) {
          return sessionEditAndResendFailure(
            request.params,
            'USER_TURN_NOT_EDITABLE',
            'Edit and resend input config could not be parsed.'
          );
        }
        return await this.editAndResendSessionWithAccessCheck({
          ...request.params,
          inputConfig,
        });
      }
      case 'machine/resolve-fork-claim':
      case 'machine/list-fork-conflicts': {
        throw new Error(`${request.method} requires an encrypted workspace RPC channel`);
      }
      case 'code-collab/v3-context':
      case 'code-collab/v3-query':
      case 'code-collab/v3-read':
      case 'code-collab/v3-diff':
      case 'code-collab/v3-diff-read':
      case 'code-collab/v3-save':
        throw new Error('method_unavailable');
      default: {
        const exhaustive: never = request;
        throw new Error(`Unsupported local Machine RPC method: ${String(exhaustive)}`);
      }
    }
  }

  private async terminateAcpSession(sessionId: SessionId): Promise<SessionTerminateResponse> {
    try {
      // Handles both resident and still-starting sessions: a session shown as
      // `initializing` lives in pendingSessionCreates (not `sessions`), so a plain
      // hasSession check would report success while the ACP process keeps running.
      await this.sessionManager.requestSessionTerminate(sessionId, true);
      return { type: 'session/terminate_response', sessionId, success: true };
    } catch (error) {
      return {
        type: 'session/terminate_response',
        sessionId,
        success: false,
        error: formatErrorMessage(error),
      };
    }
  }

  /**
   * Handles a validated local control message.
   */
  async handleMessage(
    message: ControlMessage,
    dispatchContext?: MessageDispatchContext
  ): Promise<void> {
    this.logger.debug(`Received message: ${message.type}`);
    const context = this.resolveDispatchContext(dispatchContext);

    switch (message.type) {
      case 'session/create':
        await this.handleSessionCreate(message, context);
        break;
      // case 'session/archive':
      //   await this.handleSessionTerminate(message);
      //   break;
      case 'session/cancel':
        await this.handleSessionCancel(message, context);
        break;
      case 'session/chat':
        await this.handleSessionChat(message, context);
        break;
      case 'machine/status':
        await this.handleMachineStatus(message, context);
        break;
      case 'machine/ping':
        await this.handleMachinePing(message, context);
        break;
      case 'machine/restart':
        await this.handleMachineRestart(message, context);
        break;
      case 'machine/upgrade':
        await this.handleMachineUpgrade(message, context);
        break;
      case 'machine/provider-rate-limits-refresh':
        if (message.machineId !== this.machineId || message.workspaceId !== this.workspaceId)
          return;
        context.send(await this.executionService.refreshProviderRateLimits(message.configId));
        break;
      case 'machine/acp-capabilities-refresh':
        await this.handleMachineAcpCapabilitiesRefresh(message, context);
        break;
      case 'machine/acp-authenticate':
        await this.handleMachineAcpAuthenticate(message, context);
        break;
      case 'machine/acp-binary-status':
        await this.handleMachineAcpBinaryStatus(message, context);
        break;
      case 'machine/acp-binary-install':
        await this.handleMachineAcpBinaryInstall(message, context);
        break;
      case 'session/image-upload':
        await this.handleSessionImageUpload(message, context);
        break;
      case 'session/file-upload':
        await this.handleSessionFileUpload(message, context);
        break;
      case 'session/image-prepare-local': {
        try {
          if (
            context.source !== 'local' ||
            message.machineId !== this.machineId ||
            message.workspaceId !== this.workspaceId ||
            this.encryptedAttachments
          )
            throw new Error('Local image preparation is unavailable for this target');
          const source =
            'path' in message.source
              ? message.source.path
              : Buffer.from(message.source.base64, 'base64');
          const image = await storeLocalSessionImage(
            this.localImageScope(message.sessionId),
            {
              imageId: message.imageId,
              localImageId: message.imageId,
              transport: 'local',
              machineId: this.machineId,
              storageSessionId: message.sessionId,
              mimeType: message.mimeType,
              fileName: message.fileName,
            },
            source
          );
          this.enqueueLocalImageBackfill(message.sessionId, image);
          context.send({
            type: 'session/image-prepare-local_response',
            sessionId: message.sessionId,
            success: true,
            image,
          });
        } catch (error) {
          context.send({
            type: 'session/image-prepare-local_response',
            sessionId: message.sessionId,
            success: false,
            error: formatErrorMessage(error),
          });
        }
        break;
      }
      case 'session/image-resolve-local': {
        try {
          if (
            context.source !== 'local' ||
            message.machineId !== this.machineId ||
            message.workspaceId !== this.workspaceId ||
            this.encryptedAttachments
          )
            throw new Error('Local image is unavailable for this target');
          const local = await readLocalSessionImage(
            this.localImageScope(message.image.storageSessionId ?? message.sessionId),
            message.image
          );
          context.send({
            type: 'session/image-resolve-local_response',
            sessionId: message.sessionId,
            success: true,
            path: local.path,
          });
        } catch (error) {
          context.send({
            type: 'session/image-resolve-local_response',
            sessionId: message.sessionId,
            success: false,
            error: formatErrorMessage(error),
          });
        }
        break;
      }
      case 'today/asset-store-local':
      case 'today/asset-resolve-local': {
        const responseType =
          message.type === 'today/asset-store-local'
            ? ('today/asset-store-local_response' as const)
            : ('today/asset-resolve-local_response' as const);
        try {
          if (
            context.source !== 'local' ||
            message.machineId !== this.machineId ||
            message.workspaceId !== this.workspaceId
          )
            throw new Error('Local Today assets are unavailable for this target');
          const target = { workspaceId: message.workspaceId, assetId: message.assetId };
          if (message.type === 'today/asset-store-local') {
            await storeTodayAsset({ ...target, bytes: Buffer.from(message.base64, 'base64') });
            context.send({ type: 'today/asset-store-local_response', success: true });
          } else {
            const assetPath = await resolveTodayAsset(target);
            context.send({
              type: 'today/asset-resolve-local_response',
              success: true,
              path: assetPath,
            });
          }
        } catch (error) {
          context.send({ type: responseType, success: false, error: formatErrorMessage(error) });
        }
        break;
      }
      case 'session/attachment-prepare': {
        try {
          if (
            context.source !== 'local' ||
            message.machineId !== this.machineId ||
            message.workspaceId !== this.workspaceId ||
            this.encryptedAttachments
          )
            throw new Error('Local attachment preparation is unavailable for this target');
          const attachment = await prepareLocalAttachment(message);
          context.send({
            type: 'session/attachment-prepare_response',
            sessionId: message.sessionId,
            success: true,
            attachment,
          });
        } catch (error) {
          context.send({
            type: 'session/attachment-prepare_response',
            sessionId: message.sessionId,
            success: false,
            error: formatErrorMessage(error),
          });
        }
        break;
      }
      case 'session/file-send-local':
        await this.handleSessionFileSendLocal(message, context);
        break;
      case 'session/history-read':
        await this.handleSessionHistoryRead(message, context);
        break;
      case 'session/history-subscription':
        await this.handleSessionHistorySubscription(message, context);
        break;
      case 'session/history-write':
        await this.handleSessionHistoryWrite(message, context);
        break;
      case 'session/preview-candidate-report':
        await this.handlePreviewCandidateReport(message, context);
        break;
      case 'session/preview-create':
        await this.handlePreviewCreate(message, context);
        break;
      case 'session/preview-revoke':
        await this.handlePreviewRevoke(message, context);
        break;
      case 'session/preview-status':
        context.send(await this.previewService.getStatus(message));
        break;
    }
  }

  /** Synced ownership/containment is the accepted UI trust boundary, not a registry. */
  /** Every local project this machine would run a session's work in (encrypted sharing). */
  async resolveSessionExecutionScope(sessionId: SessionId): Promise<readonly string[]> {
    const entry = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    if (!entry || entry.deleted || entry.meta.machineId !== this.machineId)
      throw new Error('Unknown session execution target');
    return await this.executionService.encryptedSessionExecutionScope(sessionId);
  }

  private async withdrawSessionInputWithAccessCheck(
    args: { sessionId: SessionId; userTurnId: string } & (
      | { requesterSessionId: SessionId }
      | { queueItemId: string; userId: string }
    ),
    requesterUserId: string
  ): Promise<SessionWithdrawInputResponse> {
    const access = await this.verifySessionMachineAccess(args.sessionId, requesterUserId);
    if (access.outcome !== 'allowed')
      return {
        type: 'session/withdraw-input_response',
        sessionId: args.sessionId,
        userTurnId: args.userTurnId,
        outcome: 'error',
        error: `Withdraw access verification ${access.outcome}`,
      };
    if ('requesterSessionId' in args) return await this.withdrawQueuedInput(args);

    const { sessionId, userTurnId } = args;
    const doc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const attempt = async (): Promise<SessionWithdrawInputResponse['outcome']> => {
      const meta = await doc.getMetaState();
      if (
        !meta ||
        doc.sessionId !== sessionId ||
        meta.id !== sessionId ||
        meta.machineId !== this.machineId ||
        meta.isArchived
      )
        return 'error';
      const backend = await createSessionBackend(doc, meta);
      // Promotion and its crash recovery hold this same lease from selection
      // through history acceptance and removal. Never cancel an admitted turn.
      const release = this.executionService.tryAcquireSessionRewriteConflictLease(sessionId);
      if (!release) return 'error';
      try {
        const history = await backend.readTurn(userTurnId);
        if (
          history.state === 'ready' ||
          meta.processingUserMsgId === userTurnId ||
          meta.lastHandledUserMsgId === userTurnId ||
          meta.settledActivationUserMsgId === userTurnId ||
          meta.steerTurnStatuses?.[userTurnId] !== undefined ||
          this.executionService.getActiveUserTurnId(sessionId) === userTurnId ||
          this.executionService.getTerminalUserTurnStatusWithoutEntry(sessionId, userTurnId) ||
          Object.values(meta.queuePromotionLedger ?? {}).some(
            (entry) => entry.userTurnId === userTurnId && entry.state !== 'prepared'
          )
        )
          return 'already_started';
        if (history.state !== 'missing') return 'error';
        const outcome = doc.withdrawUserDraft(args);
        if (outcome === 'withdrawn')
          await this.sessionDispatchWatcher.retireWithdrawnInput(sessionId, userTurnId);
        return outcome;
      } finally {
        release();
        // A turn may have finished while promotion was excluded.
        void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
      }
    };
    let outcome = await attempt();
    if (outcome === 'not_found') {
      // The encrypted request can overtake the queue insert on the subscription.
      // Never hold the promotion lease for a network wait.
      try {
        await this.workspaceDocument.syncDocOrThrow(doc.roomId, {
          reason: 'session-withdraw-input',
          timeoutMs: 2_000,
        });
      } catch (error) {
        this.logger.debug(`[${sessionId}] Queue catch-up failed: ${formatErrorMessage(error)}`);
      }
      outcome = await attempt();
    }
    if (outcome === 'withdrawn') {
      await doc.persistScopedWrites('doc');
    }
    return { type: 'session/withdraw-input_response', sessionId, userTurnId, outcome };
  }

  /** Session and project work the encrypted receiver admitted for a verified signer. It
   * runs as the signer's execution identity, passed beside the signed request. */
  async handleEncryptedSessionWork(
    request: LocalMachineRpcRequestValidated,
    requester: { accountId: string; executionUserId: string }
  ): Promise<LocalMachineRpcResponse> {
    return await this.getTonboHold().withWork(
      `e2ee-session:${request.method}:${uuidV4()}`,
      async () => {
        const params: object = request.params;
        const named =
          'userId' in params
            ? params.userId
            : 'requestedByUserId' in params
              ? params.requestedByUserId
              : requester.accountId;
        if (named !== requester.accountId) throw new Error('e2ee_feature_requester');
        const as = requester.executionUserId;
        const run = async (): Promise<LocalMachineRpcResult> => {
          switch (request.method) {
            case 'session/cancel':
            case 'session/terminate':
              return await this.dispatchLocalMachineRpc(request);
            case 'session/steer':
              return await this.steerSessionWithAccessCheck(
                { ...request.params, sessionId: request.params.sessionId as SessionId },
                as
              );
            case 'session/goal':
              return await this.controlSessionGoalWithAccessCheck(request.params, as);
            case 'session/generate-title':
              return await this.generateSessionTitleWithAccessCheck(request.params, as);
            case 'session/withdraw-input':
              if ('queueItemId' in request.params) {
                if (
                  !this.encryptedAttachments ||
                  request.workspaceId !== this.workspaceId ||
                  request.machineId !== this.machineId
                )
                  throw new Error('e2ee_feature_unavailable');
                return await this.withdrawSessionInputWithAccessCheck(
                  {
                    sessionId: request.params.sessionId as SessionId,
                    userTurnId: request.params.userTurnId,
                    queueItemId: request.params.queueItemId,
                    userId: requester.accountId,
                  },
                  as
                );
              }
              return await this.withdrawSessionInputWithAccessCheck(
                {
                  sessionId: request.params.sessionId as SessionId,
                  userTurnId: request.params.userTurnId,
                  requesterSessionId: request.params.requesterSessionId as SessionId,
                },
                as
              );
            case 'session/preview-create':
              return await this.previewService.createPreview(
                {
                  ...request.params,
                  type: request.method,
                  machineId: this.machineId,
                  workspaceId: this.workspaceId,
                },
                { accessRequesterUserId: as }
              );
            case 'session/preview-revoke':
              return await this.previewService.revokePreview(
                {
                  ...request.params,
                  type: request.method,
                  machineId: this.machineId,
                  workspaceId: this.workspaceId,
                },
                { accessRequesterUserId: as }
              );
            case 'session/preview-status':
              return await this.previewService.getStatus(
                {
                  ...request.params,
                  type: request.method,
                  machineId: this.machineId,
                  workspaceId: this.workspaceId,
                },
                { accessRequesterUserId: as }
              );
            case 'local-project/list-branches':
              return await this.listLocalProjectBranchesForRpc(
                {
                  ...request.params,
                  localProjectId: request.params.localProjectId as LocalProjectId,
                },
                as
              );
            case 'local-project/git-state':
              return await this.getLocalProjectGitStateForRpc(
                {
                  ...request.params,
                  localProjectId: request.params.localProjectId as LocalProjectId,
                },
                as
              );
            case 'project/probe-local-member': {
              const localProjectId = request.params.localProjectId as LocalProjectId;
              const access = await this.verifyRequesterMachineAccess({
                workspaceId: this.workspaceId,
                machineId: this.machineId,
                requesterUserId: as,
                localProjectId,
              });
              if (!access.allowed) throw new Error('Project group member access denied');
              return await this.probeProjectLocalMember(localProjectId);
            }
            default:
              throw new Error('e2ee_feature_method');
          }
        };
        try {
          return { ok: true, result: await run() };
        } catch (error) {
          return { ok: false, error: formatErrorMessage(error) };
        }
      }
    );
  }

  /**
   * Verified encrypted fork. `executionRequesterUserId` is the signer's execution identity
   * (owner account or `e2ee-member:`); `spec.requestedByUserId` stays the display account.
   */
  async handleEncryptedSessionFork(
    spec: SessionForkSpec,
    executionRequesterUserId: string
  ): Promise<LocalMachineRpcResponse> {
    return await this.getTonboHold().withWork(
      `e2ee-fork:${spec.targetSessionId}:${uuidV4()}`,
      async () => {
        try {
          const access = await this.verifySessionMachineAccess(
            spec.sourceSessionId,
            executionRequesterUserId
          );
          if (access.outcome !== 'allowed')
            return {
              ok: true,
              result: sessionForkFailure(
                spec,
                'MACHINE_ACCESS_DENIED',
                `Fork access verification ${access.outcome}.`
              ),
            };
          return {
            ok: true,
            result: await this.sessionForkService.fork({ ...spec, executionRequesterUserId }),
          };
        } catch (error) {
          return { ok: false, error: formatErrorMessage(error) };
        }
      }
    );
  }

  async resolveSessionHistoryAccessTarget(sessionId: SessionId) {
    await this.resolveSessionHistoryOwnerSessionId(sessionId);
    const entry = await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
    if (!entry || entry.deleted || entry.meta.machineId !== this.machineId)
      throw new Error('session_history_read_denied');
    const child = { ...(entry.meta as SessionMeta), id: sessionId };
    const parentId = typeof child.parentSessionId === 'string' ? child.parentSessionId : undefined;
    const parent = parentId
      ? await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(parentId as SessionId))
      : undefined;
    const root =
      parent &&
      !parent.deleted &&
      isContainedSession(child, { ...(parent.meta as SessionMeta), id: parentId })
        ? { ...(parent.meta as SessionMeta), id: parentId! }
        : child;
    const project = child.project as SessionMeta['project'];
    return {
      rootSessionId: root.id,
      sessionOwnerUserId: typeof root.userId === 'string' ? root.userId : undefined,
      localProjectId: project?.kind === 'local' ? project.localProjectId : undefined,
    };
  }

  private readonly resolveSessionHistoryOwnerSessionId = async (
    sessionId: SessionId,
    options?: { signal?: AbortSignal }
  ): Promise<SessionId> => {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, this.historyOwnerAbort.signal])
      : this.historyOwnerAbort.signal;
    return await Effect.runPromise(
      awaitSessionHistoryOwner(this.workspaceDocument.repo, sessionId, this.machineId, this.logger),
      { signal }
    );
  };

  private async subscribeSessionHistory(args: {
    sessionId: SessionId;
    subscriber: string;
    subscription: SessionHistorySubscription;
    signal?: AbortSignal;
    admit?: () => Promise<void>;
    publish: (publication: SessionHistoryPublication, signal: AbortSignal) => Promise<void>;
  }): Promise<void> {
    const { sessionId, subscriber, subscription } = args;
    const key = JSON.stringify([subscriber, sessionId, subscription.id]);
    if (subscription.action === 'close') {
      const active = this.historySubscriptions.get(key);
      if (active) active.abort();
      // The reserved close lane can run ahead of an open whose admission is
      // still pending. Keep that exact cancellation within the lease horizon.
      const cancelled = this.cancelledHistorySubscriptions;
      cancelled.delete(key);
      cancelled.set(key, Date.now() + SESSION_HISTORY_SUBSCRIPTION_LEASE_MS);
      if (cancelled.size > 128) cancelled.delete(cancelled.keys().next().value!);
      return;
    }
    const cancelledUntil = this.cancelledHistorySubscriptions.get(key);
    if (cancelledUntil !== undefined) {
      if (cancelledUntil > Date.now()) return;
      this.cancelledHistorySubscriptions.delete(key);
    }
    if (this.historySubscriptions.has(key) || this.historySubscriptions.size >= 128)
      throw new LoroStreamsRpcHandlerError(
        'rpc_request_capacity_exceeded',
        'History subscription capacity exceeded.'
      );

    const controller = new AbortController();
    const deadline = AbortSignal.timeout(SESSION_HISTORY_SUBSCRIPTION_LEASE_MS);
    const signal = AbortSignal.any([
      this.historyOwnerAbort.signal,
      this.historySubscriptionAbort.signal,
      controller.signal,
      deadline,
      ...(args.signal ? [args.signal] : []),
    ]);
    this.historySubscriptions.set(key, controller);
    try {
      signal.throwIfAborted();
      await this.resolveSessionHistoryOwnerSessionId(sessionId, { signal });
      this.touchSession(sessionId);
      const doc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(doc);
      const wait = backend.history.waitForChanges;
      if (backend.kind !== 'roost' || !wait) throw new Error('History subscription unavailable');
      await publishRoostHistorySubscription({
        subscription,
        signal,
        read: (query) =>
          this.historySubscriptionReads.enqueue(sessionId, async () => {
            signal.throwIfAborted();
            await args.admit?.();
            signal.throwIfAborted();
            return this.readSessionHistoryForRpc(sessionId, query, signal);
          }),
        waitForChange: (checkpoint) => wait(checkpoint, signal),
        publish: (publication) => args.publish(publication, signal),
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.historySubscriptions.delete(key);
    }
  }

  private async readSessionHistoryForRpc(
    sessionId: SessionId,
    query: SessionHistoryReadQuery & { inlineOnly?: true },
    signal?: AbortSignal,
    source: MessageDispatchSource = 'runtime'
  ): Promise<SessionHistoryReadResponse> {
    try {
      if (this.encryptedAttachments && source !== 'local')
        throw new Error('e2ee_history_backend_unavailable');
      await this.resolveSessionHistoryOwnerSessionId(sessionId, { signal });
      this.touchSession(sessionId);
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      if (backend.kind !== 'roost') {
        throw new Error(`Session ${sessionId} does not use Roost history.`);
      }
      if (query.kind === 'readLatestPage')
        this.workspaceDocument.prioritizeRoostCloudHistory(sessionId);
      const catchupSignal = signal
        ? AbortSignal.any([signal, this.historyOwnerAbort.signal])
        : this.historyOwnerAbort.signal;
      if (query.kind === 'readChanges') {
        if (!backend.readHistoryCatchup)
          throw new Error('History incremental recovery is unavailable');
        await backend.flushLocalWrites();
        const response = await backend.readHistoryCatchup(query, catchupSignal);
        if (!response) throw new Error('History incremental recovery is unavailable');
        if (
          query.includeBodies === undefined &&
          response.result &&
          typeof response.result === 'object' &&
          'state' in response.result &&
          (response.result as { state?: unknown }).state === 'ready'
        ) {
          const {
            structure: _structure,
            removedIds: _removedIds,
            ...legacyReady
          } = response.result as Record<string, unknown>;
          return { ...response, result: legacyReady };
        }
        return response;
      }
      if (
        (query.kind === 'readRange' || query.kind === 'readTurn' || query.kind === 'readTurns') &&
        query.atCheckpoint
      ) {
        const retained = await backend.readHistoryCatchup?.(query, catchupSignal);
        if (retained) return retained;
      }
      const history = backend.history;
      if (
        query.kind === 'readMetadata' ||
        query.kind === 'readLatestGoal' ||
        query.kind === 'readTranscript' ||
        query.kind === 'readQuerySnapshot' ||
        query.kind === 'readSelection' ||
        query.kind === 'readReplayPrompt'
      ) {
        if (!backend.readHistoryInspection)
          throw new Error('Owner history inspection is unavailable');
        await backend.flushLocalWrites();
        return await backend.readHistoryInspection(query);
      }
      for (let attempt = 0; attempt < 4; attempt += 1) {
        // The read and its revision must straddle no unpublished history write.
        // These are local durability barriers, never remote synchronization.
        await backend.flushLocalWrites();
        if (!history.getPublication) throw new Error('Native history publication is unavailable');
        const before = await history.getPublication();
        let result: unknown;
        let pageTurns: SessionHistoryReadResponse['pageTurns'];
        const readPageTurnsByRowId = async (
          rows: readonly import('@lody/shared/session-data').SessionDirectoryRow[]
        ): Promise<SessionHistoryInput[]> => {
          const ids = rows.map((row) => {
            if (!row.turnId) throw new Error('History page row is missing turn id');
            return row.turnId;
          });
          const reads = history.readTurns
            ? await history.readTurns(ids)
            : await Promise.all(ids.map((id) => history.readTurn(id)));
          return reads.map((read) => {
            if (read.state !== 'ready') throw new Error('History page body is unavailable');
            return read.turn as SessionHistoryInput;
          });
        };
        let legacyHistoryCount: number | undefined;
        const readLegacyPositionedPage = async (
          limit: number,
          cursor?: string
        ): Promise<import('@lody/shared/session-data').SessionHistoryDirectoryPage> => {
          let rawPage: import('@lody/shared/session-data').SessionHistoryDirectoryPage | undefined;
          try {
            rawPage =
              cursor === undefined
                ? await history.readLatestDirectoryPage!(limit)
                : await history.readOlderDirectoryPage!(cursor, limit);
          } catch (error) {
            if (cursor === undefined || !/^\d+$/.test(cursor)) throw error;
          }
          if (rawPage && rawPage.startPosition !== undefined && rawPage.totalCount !== undefined) {
            return rawPage;
          }
          const rawCount = await history.count();
          const allRows = await history.readDirectory(0, rawCount);
          const totalCount = allRows.length;
          legacyHistoryCount = totalCount;
          if (totalCount === 0) {
            return {
              ...(rawPage ?? {}),
              rows: [],
              startPosition: 0,
              totalCount: 0,
              hasMoreOlder: false,
              cursor: null,
            };
          }
          let end = totalCount;
          if (cursor !== undefined) {
            if (/^\d+$/.test(cursor)) {
              end = Math.max(0, Math.min(Number(cursor), totalCount));
            } else {
              let resolvedEnd = -1;
              if (cursor.startsWith('id:')) {
                const targetId = cursor.slice(3);
                resolvedEnd = allRows.findIndex((row) => row.turnId === targetId);
              } else {
                resolvedEnd = allRows.findIndex((row) => row.cursor === cursor);
              }
              if (resolvedEnd < 0 && rawPage && rawPage.rows.length > 0) {
                const lastTurnId = rawPage.rows[rawPage.rows.length - 1]?.turnId;
                const foundLast = lastTurnId
                  ? allRows.findIndex((row) => row.turnId === lastTurnId)
                  : -1;
                if (foundLast >= 0) resolvedEnd = foundLast + 1;
              }
              if (resolvedEnd < 0) {
                throw new Error('History page anchor could not be resolved for positional client');
              }
              end = resolvedEnd;
            }
          }
          const startPosition = Math.max(0, end - limit);
          const rows = allRows.slice(startPosition, end).map((row, index) => ({
            ...row,
            position: startPosition + index,
          }));
          const hasMoreOlder = startPosition > 0;
          return {
            ...(rawPage ?? {}),
            rows,
            startPosition,
            totalCount,
            hasMoreOlder,
            cursor: hasMoreOlder ? String(startPosition) : null,
          };
        };
        switch (query.kind) {
          case 'count':
            result = query.withCheckpoint
              ? { count: await history.count(), checkpoint: before.checkpoint }
              : await history.count();
            break;
          case 'readAt':
            result = await history.readAt(query.position);
            break;
          case 'readTurn':
            result = await history.readTurn(query.turnId);
            break;
          case 'readTurns':
            result = history.readTurns
              ? await history.readTurns(query.turnIds)
              : await Promise.all(query.turnIds.map((id) => history.readTurn(id)));
            break;
          case 'inputAcceptance':
            if (!backend.inputAcceptance) throw new Error('Input acceptance is unavailable');
            result = await backend.inputAcceptance.lookup(
              parseHistoryWrite(HistoryEntryWriteSchema, query.entry) as never
            );
            break;
          case 'readRange':
            result = await history.readRange(query.from, query.to);
            break;
          case 'readDirectory':
            result = await history.readDirectory(query.from, query.to);
            break;
          case 'readQuery':
            result = await backend.readHistoryQuery(query);
            break;
          case 'readLatestPage':
            if (!history.readLatestDirectoryPage) {
              throw new Error(
                `Session ${sessionId} history backend does not support reverse pages.`
              );
            }
            {
              const page = query.cursorAddressed
                ? await history.readLatestDirectoryPage(query.limit)
                : await readLegacyPositionedPage(query.limit);
              result =
                query.withCheckpoint && history.getCheckpoint
                  ? { ...page, checkpoint: await history.getCheckpoint() }
                  : page;
              pageTurns = await readPageTurnsByRowId(page.rows);
            }
            break;
          case 'readOlderPage':
            if (!history.readOlderDirectoryPage) {
              throw new Error(
                `Session ${sessionId} history backend does not support reverse pages.`
              );
            }
            {
              const page = query.cursorAddressed
                ? await history.readOlderDirectoryPage(query.cursor, query.limit)
                : await readLegacyPositionedPage(query.limit, query.cursor);
              result =
                query.withCheckpoint && history.getCheckpoint
                  ? { ...page, checkpoint: await history.getCheckpoint() }
                  : page;
              pageTurns = await readPageTurnsByRowId(page.rows);
            }
            break;
          case 'readOldestPage':
            if (!history.readOldestDirectoryPage) {
              throw new Error(
                `Session ${sessionId} history backend does not support forward pages.`
              );
            }
            {
              const page = await history.readOldestDirectoryPage(query.limit);
              result =
                query.withCheckpoint && history.getCheckpoint
                  ? { ...page, checkpoint: await history.getCheckpoint() }
                  : page;
              pageTurns = await readPageTurnsByRowId(page.rows);
            }
            break;
          case 'readNewerPage':
            if (!history.readNewerDirectoryPage) {
              throw new Error(
                `Session ${sessionId} history backend does not support forward pages.`
              );
            }
            {
              const page = await history.readNewerDirectoryPage(query.cursor, query.limit);
              result =
                query.withCheckpoint && history.getCheckpoint
                  ? { ...page, checkpoint: await history.getCheckpoint() }
                  : page;
              pageTurns = await readPageTurnsByRowId(page.rows);
            }
            break;
          case 'readAll':
            result = await history.readAll();
            break;
          case 'readTurnOutput':
            result = await history.readTurnOutput(query.userTurnId);
            break;
          default:
            throw new Error(
              `Unsupported session history read query: ${String((query as { kind?: unknown }).kind)}`
            );
        }
        await backend.flushLocalWrites();
        const after = await history.getPublication();
        if (
          before.checkpoint !== after.checkpoint ||
          before.historyRevision !== after.historyRevision
        )
          continue;
        const protectedRead =
          ((query.kind === 'readLatestPage' ||
            query.kind === 'readOlderPage' ||
            query.kind === 'readOldestPage' ||
            query.kind === 'readNewerPage') &&
            query.withCheckpoint) ||
          ((query.kind === 'readTurn' ||
            query.kind === 'readTurns' ||
            query.kind === 'readRange' ||
            query.kind === 'readQuery' ||
            query.kind === 'readDirectory') &&
            query.atCheckpoint);
        if (protectedRead) {
          if (!history.getCheckpoint) throw new Error('History checkpoints are unavailable');
          const current = await history.getCheckpoint();
          const expected =
            query.kind === 'readTurn' ||
            query.kind === 'readTurns' ||
            query.kind === 'readRange' ||
            query.kind === 'readQuery' ||
            query.kind === 'readDirectory'
              ? query.atCheckpoint
              : (result as { checkpoint?: string }).checkpoint;
          if (current !== expected)
            throw Object.assign(new Error('History checkpoint was superseded'), { code: 'stale' });
        }
        return {
          type: 'session/history-read_response',
          sessionId,
          success: true,
          result,
          historyRevision: after.historyRevision,
          ...(legacyHistoryCount !== undefined
            ? { historyCount: legacyHistoryCount }
            : after.historyCount !== undefined
              ? { historyCount: after.historyCount }
              : {}),
          historyChange: after.historyChange,
          ...(pageTurns ? { pageTurns } : {}),
        };
      }
      throw Object.assign(new Error('History changed during the read; retry the observation'), {
        code: 'stale',
      });
    } catch (error) {
      const protectedRead =
        query.kind === 'readChanges' ||
        ((query.kind === 'readLatestPage' ||
          query.kind === 'readOlderPage' ||
          query.kind === 'readOldestPage' ||
          query.kind === 'readNewerPage') &&
          query.withCheckpoint) ||
        ((query.kind === 'readTurn' ||
          query.kind === 'readTurns' ||
          query.kind === 'readRange' ||
          query.kind === 'readQuery' ||
          query.kind === 'readDirectory') &&
          query.atCheckpoint);
      if (
        (protectedRead || query.kind === 'readSelection') &&
        error instanceof Error &&
        'code' in error &&
        (error.code === 'stale' || error.code === 'superseded')
      ) {
        this.logger.trace(`[${sessionId}] History observation superseded operation=${query.kind}`);
        return {
          type: 'session/history-read_response',
          sessionId,
          success: false,
          retryReason: 'superseded',
          error: 'The history observation was superseded; retry it.',
        };
      }
      const detail =
        describeRoostHistoryFailure(error, {
          stage: 'read',
          sessionId,
          operation: query.kind,
        }) ?? formatErrorMessage(error);
      this.logger.debug(`[${sessionId}] History read failed: ${detail}`);
      return {
        type: 'session/history-read_response',
        sessionId,
        success: false,
        error: detail,
      };
    }
  }

  private async writeSessionHistoryForRpc(
    sessionId: SessionId,
    operation: SessionHistoryWriteOperation,
    rawPayload: Record<string, unknown>
  ): Promise<SessionHistoryWriteResponse> {
    try {
      await this.resolveSessionHistoryOwnerSessionId(sessionId);
      this.touchSession(sessionId);
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await this.getSessionBackend(sessionDoc);
      if (backend.kind !== 'roost') {
        throw new Error(`Session ${sessionId} does not use Roost history.`);
      }
      if (this.encryptedAttachments) throw new Error('e2ee_verified_request_required');
      const payload = rawPayload;
      let result: unknown;
      switch (operation) {
        case 'accept_input_and_dispatch': {
          if (!backend.inputAcceptance?.acceptAndDispatch)
            throw new Error('Input dispatch is unavailable');
          const receipt = await backend.inputAcceptance.acceptAndDispatch(
            parseHistoryWrite(HistoryEntryWriteSchema, payload.entry) as never
          );
          result = receipt;
          if (receipt.status === 'accepted' && receipt.active && !this.cleanedUp)
            void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
          break;
        }
        case 'accept_input':
          if (!backend.inputAcceptance) throw new Error('Input acceptance is unavailable');
          result = await backend.inputAcceptance.accept(
            parseHistoryWrite(HistoryEntryWriteSchema, payload.entry) as never
          );
          break;
        case 'append':
          if (!('entry' in payload)) throw new Error('History append payload is missing entry');
          await backend.appendHistoryTurn(
            parseHistoryWrite(HistoryEntryWriteSchema, payload.entry) as SessionHistoryInput
          );
          break;
        case 'replace': {
          if (typeof payload.turnId !== 'string' || !('entry' in payload)) {
            throw new Error('History replace payload requires turnId and entry');
          }
          const replacement = parseHistoryWrite(
            HistoryEntryWriteSchema,
            payload.entry
          ) as SessionHistoryInput;
          if (replacement.id !== payload.turnId) {
            throw new Error('History replace payload turnId does not match entry id');
          }
          const existing = await backend.readTurn(payload.turnId);
          if (existing.state !== 'ready')
            throw new Error(`History turn ${payload.turnId} was not found`);
          result = await backend.applyHistoryAction({ kind: 'upsert-turn', turn: replacement });
          break;
        }
        case 'respond_permission':
          if (typeof payload.requestId !== 'string' || !('outcome' in payload)) {
            throw new Error('Permission response payload requires requestId and outcome');
          }
          result = await backend.respondPermission(
            payload.requestId,
            parseHistoryWrite(PermissionOutcomeSchema, payload.outcome) as PermissionOutcome,
            payload.options as { readonly turnId?: string } | undefined
          );
          break;
        case 'apply_action':
          if (!('action' in payload)) throw new Error('History action payload is missing action');
          result = await backend.applyHistoryAction(payload.action as never);
          break;
        case 'replace_editable_tail':
          if (!('input' in payload)) throw new Error('Editable-tail payload is missing input');
          result = await backend.replaceEditableTail(payload.input as never);
          break;
        case 'apply_import':
          if (!('input' in payload)) throw new Error('History import payload is missing input');
          result = await backend.applyHistoryImport(payload.input as never);
          break;
        case 'copy_history': {
          if (!Array.isArray(payload.history))
            throw new Error('History copy payload is missing history');
          const entries = payload.history.map(
            (entry) => parseHistoryWrite(HistoryEntryWriteSchema, entry) as SessionHistoryInput
          );
          const existingIds = new Set((await backend.readHistoryQuery()).map((entry) => entry.id));
          for (const entry of entries) {
            if (existingIds.has(entry.id))
              throw new Error(`History copy target already contains ${entry.id}`);
            await backend.appendHistoryTurn(entry);
            existingIds.add(entry.id);
          }
          result = { copied: entries.length };
          break;
        }
      }
      await this.reconcileLocalImageReceipts(sessionId, sessionDoc);
      await backend.flushLocalWrites();
      if (
        operation === 'replace' ||
        operation === 'apply_action' ||
        operation === 'replace_editable_tail' ||
        operation === 'apply_import'
      ) {
        try {
          const { collectReplacedPluginResults } = await import('../plugins/tool-result-history');
          await collectReplacedPluginResults(
            this.workspaceDocument.pluginResultRepository,
            sessionId,
            backend
          );
        } catch (error) {
          this.logger.warn(
            `[${sessionId}] Plugin artifact cleanup failed: ${formatErrorMessage(error)}`
          );
        }
      }
      if (!backend.history.getPublication)
        throw new Error('Native history publication is unavailable');
      const historyCursor = await backend.history.getPublication();
      return {
        type: 'session/history-write_response',
        sessionId,
        operation,
        success: true,
        ...(result === undefined ? {} : { result }),
        historyRevision: historyCursor.historyRevision,
        historyCount: historyCursor.historyCount,
        historyChange: historyCursor.historyChange,
      };
    } catch (error) {
      const detail =
        describeRoostHistoryFailure(error, {
          stage: 'write',
          sessionId,
          operation,
        }) ?? formatErrorMessage(error);
      this.logger.debug(`[${sessionId}] History write failed (${operation}): ${detail}`);
      return {
        type: 'session/history-write_response',
        sessionId,
        operation,
        success: false,
        error: detail,
      };
    }
  }

  private async handleSessionHistoryRead(
    message: SessionHistoryReadRequest,
    dispatchContext: MessageDispatchContext
  ): Promise<void> {
    if (
      message.workspaceId !== this.workspaceId ||
      (this.encryptedAttachments &&
        (dispatchContext.source !== 'local' || message.machineId !== this.machineId))
    ) {
      dispatchContext.send({
        type: 'session/history-read_response',
        sessionId: message.sessionId,
        success: false,
        error: 'Session history read access was refused.',
      });
      return;
    }
    dispatchContext.send(
      await this.readSessionHistoryForRpc(
        message.sessionId,
        message.query,
        undefined,
        dispatchContext.source
      )
    );
  }

  private async handleSessionHistorySubscription(
    message: SessionHistorySubscriptionRequest,
    context: MessageDispatchContext
  ): Promise<void> {
    const { sessionId, subscription } = message;
    const response = {
      type: 'session/history-subscription_response' as const,
      sessionId,
      subscriptionId: subscription.id,
    };
    try {
      if (message.workspaceId !== this.workspaceId || message.machineId !== this.machineId)
        throw new Error('History subscription target mismatch');
      if (this.encryptedAttachments) throw new Error('e2ee_history_backend_unavailable');
      await this.subscribeSessionHistory({
        sessionId,
        subscriber: 'local',
        subscription,
        publish: async (publication) =>
          context.send({ ...response, event: 'publication', publication }),
      });
      context.send({ ...response, event: 'closed' });
    } catch (error) {
      this.logger.debug(`History subscription closed: ${formatErrorMessage(error)}`);
      context.send({ ...response, event: 'closed', error: 'History subscription unavailable' });
    }
  }

  private async handleSessionHistoryWrite(
    message: SessionHistoryWriteRequest,
    dispatchContext: MessageDispatchContext
  ): Promise<void> {
    if (message.workspaceId !== this.workspaceId || this.encryptedAttachments) {
      dispatchContext.send({
        type: 'session/history-write_response',
        sessionId: message.sessionId,
        operation: message.operation,
        success: false,
        error:
          message.workspaceId !== this.workspaceId
            ? `Workspace mismatch for session ${message.sessionId}`
            : 'Session history write access was refused.',
      });
      return;
    }
    if (
      typeof message.payload !== 'object' ||
      message.payload === null ||
      Array.isArray(message.payload)
    ) {
      dispatchContext.send({
        type: 'session/history-write_response',
        sessionId: message.sessionId,
        operation: message.operation,
        success: false,
        error: `Invalid payload for history operation ${message.operation}`,
      });
      return;
    }
    dispatchContext.send(
      await this.writeSessionHistoryForRpc(
        message.sessionId,
        message.operation,
        message.payload as Record<string, unknown>
      )
    );
  }

  private async handlePreviewCandidateReport(
    message: PreviewCandidateReportRequestValidated,
    dispatchContext: MessageDispatchContext
  ): Promise<void> {
    this.touchSession(message.sessionId);
    const response = await this.previewService.reportCandidate(message);
    dispatchContext.send(response);
  }

  private async handlePreviewCreate(
    message: SessionPreviewCreateRequestValidated,
    dispatchContext: MessageDispatchContext
  ): Promise<void> {
    this.touchSession(message.sessionId);
    const response = await this.previewService.createPreview(message);
    dispatchContext.send(response);
  }

  private async handlePreviewRevoke(
    message: SessionPreviewRevokeRequestValidated,
    dispatchContext: MessageDispatchContext
  ): Promise<void> {
    this.touchSession(message.sessionId);
    const response = await this.previewService.revokePreview(message);
    dispatchContext.send(response);
  }

  private async handleSessionImageUpload(
    message: SessionImageUploadRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext(),
    options: SessionImageUploadOptions = {}
  ): Promise<void> {
    const { sessionId } = message;
    this.touchSession(sessionId);
    this.logger.info(`Image upload received for session ${sessionId} (${message.paths.length})`);
    this.logger.debug(
      `[${sessionId}] Received image upload request (count=${message.paths.length} source=${dispatchContext.source})`
    );

    const respond = (response: Omit<SessionImageUploadResponse, 'type' | 'sessionId'>) => {
      dispatchContext.send({
        type: 'session/image-upload_response',
        sessionId,
        ...response,
      } as SessionImageUploadResponse);
    };

    const sessionMetaRecord = await this.workspaceDocument.repo.getDocMeta(
      getSessionRoomId(sessionId)
    );
    if (!sessionMetaRecord?.meta || isLoroRepoDocDeleted(sessionMetaRecord)) {
      respond({
        success: false,
        error: 'session_not_found',
        message: `Session not found: ${sessionId}`,
      });
      return;
    }

    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const meta = await sessionDoc.getMetaState();
    if (meta?.isArchived) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'session_archived',
        message: 'Session is archived',
      });
      return;
    }

    if (message.paths.length > SESSION_IMAGE_MAX_COUNT) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'too_many_images',
        message: `At most ${SESSION_IMAGE_MAX_COUNT} images are allowed per upload`,
      });
      return;
    }

    const initialAttachTarget =
      options.attachTarget ??
      (await this.resolveSessionImageUploadAttachTarget(sessionId, sessionDoc));
    if (initialAttachTarget.kind === 'unavailable') {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'active_turn_unavailable',
        message: `Session is ${initialAttachTarget.statusType} but no active assistant turn was found`,
      });
      return;
    }

    let reservedEntryId: string | undefined;
    if (initialAttachTarget.kind === 'new_entry') {
      reservedEntryId = await this.createAssistantImageGroupEntry({
        sessionId,
        sessionDoc,
      });
    }

    let files: UploadableImageFile[];
    try {
      files = await Promise.all(
        message.paths.map(async (filePath) => await this.validateSessionImageUploadPath(filePath))
      );
    } catch (error) {
      if (reservedEntryId) {
        await this.removeHistoryEntryById({
          sessionDoc,
          entryId: reservedEntryId,
        });
      }
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'invalid_file',
        message: formatErrorMessage(error),
      });
      return;
    }

    const uploadedImages: UploadedSessionImage[] = [];
    let uploadError: unknown = null;
    for (const file of files) {
      try {
        uploadedImages.push(
          await this.uploadSessionImageFile({
            workspaceId: this.workspaceId,
            sessionId,
            file,
          })
        );
      } catch (error) {
        uploadError = error;
        break;
      }
    }

    if (uploadedImages.length === 0) {
      if (reservedEntryId) {
        await this.removeHistoryEntryById({
          sessionDoc,
          entryId: reservedEntryId,
        });
      }
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'upload_failed',
        message: formatErrorMessage(uploadError),
      });
      return;
    }

    const content: SessionImageGroupContent = {
      type: 'image_group',
      images: uploadedImages.map(({ downloadUrl: _downloadUrl, ...image }) => image),
    };

    let historyEntryId: string;
    let attachedTo: SessionImageUploadResponse['attachedTo'];

    if (initialAttachTarget.kind === 'active_turn') {
      const appended = await this.appendAssistantImageGroupToActiveTurn({
        sessionDoc,
        turnId: initialAttachTarget.turnId,
        turnEpoch: initialAttachTarget.turnEpoch,
        content,
      });

      if (appended) {
        historyEntryId = initialAttachTarget.turnId;
        attachedTo = 'active_turn';
      } else {
        if (options.attachTarget)
          throw new Error('Generated image owning turn is unavailable; dropping history write');
        const latestAttachTarget = await this.resolveSessionImageUploadAttachTarget(
          sessionId,
          sessionDoc
        );
        if (latestAttachTarget.kind === 'new_entry') {
          historyEntryId = await this.createAssistantImageGroupEntry({
            sessionId,
            sessionDoc,
            content,
          });
          attachedTo = 'new_entry';
        } else {
          const failureMessage =
            latestAttachTarget.kind === 'unavailable'
              ? `Session is ${latestAttachTarget.statusType} and the original assistant turn is no longer available for image upload`
              : 'The original assistant turn is no longer available for image upload';
          respond({
            success: false,
            workspaceId: this.workspaceId,
            error: 'active_turn_unavailable',
            message: failureMessage,
          });
          return;
        }
      }
    } else {
      const targetEntryId =
        reservedEntryId ??
        (await this.createAssistantImageGroupEntry({
          sessionId,
          sessionDoc,
        }));

      const replaced = await this.replaceAssistantEntryItems({
        sessionDoc,
        entryId: targetEntryId,
        content,
      });

      if (!replaced) {
        const latestAttachTarget = await this.resolveSessionImageUploadAttachTarget(
          sessionId,
          sessionDoc
        );
        const failureMessage =
          latestAttachTarget.kind === 'active_turn'
            ? 'Session started a new assistant turn during image upload; retry after the turn completes'
            : latestAttachTarget.kind === 'unavailable'
              ? `Session is ${latestAttachTarget.statusType} and no idle assistant entry can be created`
              : 'Reserved assistant image entry is no longer available';
        respond({
          success: false,
          workspaceId: this.workspaceId,
          error: 'active_turn_unavailable',
          message: failureMessage,
        });
        return;
      }

      historyEntryId = targetEntryId;
      attachedTo = 'new_entry';
    }

    await sessionDoc.setLastMessageAt(undefined, {
      alertUser: this.executionService.shouldAlertUserForActiveTurn(sessionId),
    });

    const remainingUploads = files.length - uploadedImages.length;
    const partialUploadMessage =
      uploadError && remainingUploads > 0
        ? `Uploaded ${uploadedImages.length} of ${files.length} images; failed to upload the remaining ${remainingUploads}: ${formatErrorMessage(
            uploadError
          )}`
        : undefined;

    respond({
      success: true,
      workspaceId: this.workspaceId,
      ...(partialUploadMessage ? { message: partialUploadMessage } : {}),
      historyEntryId,
      attachedTo,
      content,
      images: uploadedImages,
    });
  }

  /**
   * Validate a file path for the agent-send upload: open with O_NOFOLLOW (no
   * symlink final component), reject non-files/empty/oversize, compute sha256
   * and text-previewability by streaming (bounded memory).
   */
  private validateSessionFileUploadPath(filePath: string, options?: { baseDir?: string }) {
    return this.attachmentTransfer().validateSessionFileUploadPath(filePath, options);
  }

  private uploadValidatedSessionFile(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    file: ValidatedUploadFile;
    signal?: AbortSignal;
  }): Promise<UploadedSessionFile> {
    return this.attachmentTransfer().uploadValidatedSessionFile(args);
  }

  /** Append uploaded file blocks to an assistant turn's items (active turn). */
  private async appendAssistantFileBlocksToActiveTurn(args: {
    sessionDoc: SessionDocument;
    turnId: string;
    files: UploadedSessionFile[];
  }): Promise<boolean> {
    const items = inputBlocksToHistoryItems(
      args.files.map(({ downloadUrl: _downloadUrl, ...file }) => file)
    );
    let appended = false;
    const backend = await this.getSessionBackend(args.sessionDoc);
    await backend
      .applyHistoryAction({ kind: 'assistant-items', turnId: args.turnId, mode: 'append', items })
      .then((result) => {
        appended = result.matched ?? false;
      });
    return appended;
  }

  /** Create a new assistant history entry carrying the uploaded file blocks. */
  private async createAssistantFileEntry(args: {
    sessionId: SessionId;
    sessionDoc: SessionDocument;
    files?: UploadedSessionFile[];
  }): Promise<string> {
    const entryId = `assistant-file-${uuidV4()}`;
    const modelInfo = this.sessionManager.getSession(args.sessionId)?.agentClient?.currentModel;
    const items = args.files
      ? inputBlocksToHistoryItems(args.files.map(({ downloadUrl: _downloadUrl, ...file }) => file))
      : ([] as NonNullable<SessionHistoryInput['items']>);
    const backend = await this.getSessionBackend(args.sessionDoc);
    await backend.appendHistoryTurn({
      id: entryId,
      role: 'assistant',
      items: items as SessionHistoryInput['items'],
      timestamp: new Date().toISOString(),
      userId: undefined,
      read: undefined,
      modelInfo,
      fileDiff: [],
      finished: true,
    });
    return entryId;
  }

  private async handleSessionFileUpload(
    message: SessionFileUploadRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const { sessionId } = message;
    this.touchSession(sessionId);
    this.logger.info(`File upload received for session ${sessionId} (${message.paths.length})`);

    const respond = (response: Omit<SessionFileUploadResponse, 'type' | 'sessionId'>) => {
      dispatchContext.send({
        type: 'session/file-upload_response',
        sessionId,
        ...response,
      } as SessionFileUploadResponse);
    };

    const sessionMetaRecord = await this.workspaceDocument.repo.getDocMeta(
      getSessionRoomId(sessionId)
    );
    if (!sessionMetaRecord?.meta || isLoroRepoDocDeleted(sessionMetaRecord)) {
      respond({
        success: false,
        error: 'session_not_found',
        message: `Session not found: ${sessionId}`,
      });
      return;
    }

    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const meta = await sessionDoc.getMetaState();
    if (meta?.isArchived) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'session_archived',
        message: 'Session is archived',
      });
      return;
    }

    if (message.paths.length > SESSION_FILE_MAX_COUNT) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'too_many_files',
        message: `At most ${SESSION_FILE_MAX_COUNT} files are allowed per upload`,
      });
      return;
    }

    const attachTarget = await this.resolveSessionImageUploadAttachTarget(sessionId, sessionDoc);
    if (attachTarget.kind === 'unavailable') {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'active_turn_unavailable',
        message: `Session is ${attachTarget.statusType} but no active assistant turn was found`,
      });
      return;
    }

    const workspaceRoot = this.resolveSessionWorkspaceRoot(sessionId);
    const rootResolution = workspaceRoot
      ? await this.resolveCodeCollabV2Workspace(sessionId)
      : null;
    const fileRoots = rootResolution?.ok
      ? (rootResolution.fileRoots ??
        (workspaceRoot ? [{ id: 'main', absolutePath: workspaceRoot }] : []))
      : workspaceRoot
        ? [{ id: 'main', absolutePath: workspaceRoot }]
        : [];
    let validatedFiles: ValidatedUploadFile[];
    try {
      validatedFiles = await Promise.all(
        message.paths.map((filePath) =>
          this.validateSessionFileUploadPath(
            filePath,
            workspaceRoot ? { baseDir: workspaceRoot } : undefined
          )
        )
      );
    } catch (error) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'invalid_file',
        message: formatErrorMessage(error),
      });
      return;
    }

    const uploadedFiles: UploadedSessionFile[] = [];
    const failures: string[] = [];
    const realFileRoots: SessionFileRoot[] = [];
    for (const root of fileRoots) {
      try {
        realFileRoots.push({
          ...root,
          absolutePath: await fs.promises.realpath(root.absolutePath),
        });
      } catch {}
    }

    for (const file of validatedFiles) {
      try {
        const uploaded = await this.uploadValidatedSessionFile({
          workspaceId: this.workspaceId,
          sessionId,
          file,
        });
        let source: ReturnType<typeof resolveSessionFilePath> | undefined;
        if (realFileRoots.length > 0) {
          try {
            source = resolveSessionFilePath(
              realFileRoots,
              await fs.promises.realpath(file.absolutePath)
            );
          } catch {}
        }
        uploadedFiles.push(
          source ? { ...uploaded, sourcePath: encodeSessionFilePath(source) } : uploaded
        );
      } catch (error) {
        failures.push(`${file.fileName}: ${formatErrorMessage(error)}`);
      }
    }

    if (uploadedFiles.length === 0) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'upload_failed',
        message: failures.length > 0 ? failures.join('; ') : 'No files were uploaded',
      });
      return;
    }

    let historyEntryId: string;
    let attachedTo: SessionFileUploadResponse['attachedTo'];
    if (attachTarget.kind === 'active_turn') {
      const appended = await this.appendAssistantFileBlocksToActiveTurn({
        sessionDoc,
        turnId: attachTarget.turnId,
        files: uploadedFiles,
      });
      if (appended) {
        historyEntryId = attachTarget.turnId;
        attachedTo = 'active_turn';
      } else {
        historyEntryId = await this.createAssistantFileEntry({
          sessionId,
          sessionDoc,
          files: uploadedFiles,
        });
        attachedTo = 'new_entry';
      }
    } else {
      historyEntryId = await this.createAssistantFileEntry({
        sessionId,
        sessionDoc,
        files: uploadedFiles,
      });
      attachedTo = 'new_entry';
    }

    await sessionDoc.setLastMessageAt(undefined, {
      alertUser: this.executionService.shouldAlertUserForActiveTurn(sessionId),
    });

    const partialMessage =
      failures.length > 0
        ? `Uploaded ${uploadedFiles.length} of ${validatedFiles.length} files; failed: ${failures.join('; ')}`
        : undefined;

    respond({
      success: true,
      workspaceId: this.workspaceId,
      ...(partialMessage ? { message: partialMessage } : {}),
      historyEntryId,
      attachedTo,
      files: uploadedFiles,
    });
  }

  /**
   * Desktop local-transport file handoff. Unlike `handleSessionFileUpload`, this
   * does NOT upload to the relay store or append history; it copies each file
   * into the local blob store and returns `transport: 'local'` blocks. The
   * composer attaches those blocks to the outgoing message (keeping them tied to
   * the user's text), then the runtime backfills the bytes to R2 in the
   * background and flips the persisted block to `transport: 'r2'`.
   */
  private async handleSessionFileSendLocal(
    message: SessionFileSendLocalRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const { sessionId } = message;
    this.touchSession(sessionId);
    this.logger.info(
      `Local file handoff received for session ${sessionId} (${message.paths.length})`
    );

    const respond = (response: Omit<SessionFileSendLocalResponse, 'type' | 'sessionId'>) => {
      dispatchContext.send({
        type: 'session/file-send-local_response',
        sessionId,
        ...response,
      } as SessionFileSendLocalResponse);
    };

    // As for local image and attachment preparation: a protected send uses encrypted transfer.
    if (this.encryptedAttachments) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'encrypted_transfer_required',
        message: 'Local file handoff is unavailable in an encrypted workspace',
      });
      return;
    }

    const sessionMetaRecord = await this.workspaceDocument.repo.getDocMeta(
      getSessionRoomId(sessionId)
    );
    if (!sessionMetaRecord?.meta || isLoroRepoDocDeleted(sessionMetaRecord)) {
      respond({
        success: false,
        error: 'session_not_found',
        message: `Session not found: ${sessionId}`,
      });
      return;
    }

    if (message.paths.length > SESSION_FILE_MAX_COUNT) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'too_many_files',
        message: `At most ${SESSION_FILE_MAX_COUNT} files are allowed per upload`,
      });
      return;
    }

    // Reuse the upload-path validation (existence/size/sha256/textPreview).
    // Deliberately NO workspace containment here: this channel's caller is the
    // user's own desktop app staging user-picked files via tmpdir (same
    // privileges as the user). The agent-facing MCP channel above is the one
    // that must be contained.
    let validatedFiles: ValidatedUploadFile[];
    try {
      validatedFiles = await Promise.all(
        message.paths.map((filePath) => this.validateSessionFileUploadPath(filePath))
      );
    } catch (error) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'invalid_file',
        message: formatErrorMessage(error),
      });
      return;
    }

    const uploadedAt = getServerNow();
    const localBlocks: SessionFilePayload[] = [];
    const failures: string[] = [];
    for (const file of validatedFiles) {
      const fileId = `file-${uuidV4()}`;
      try {
        const copied = await copyIntoSessionFileBlobStore({
          workspaceId: this.workspaceId,
          sessionId,
          fileId,
          sourcePath: file.absolutePath,
        });
        if (copied.warn) {
          this.logger.warn(
            `Local session file blob store is ${Math.round(
              (copied.usedBytes / copied.quotaBytes) * 100
            )}% full; pending offline attachments are never evicted`
          );
        }
      } catch (error) {
        failures.push(`${file.fileName}: ${formatErrorMessage(error)}`);
        continue;
      }
      localBlocks.push({
        type: 'file',
        fileId,
        fileName: file.fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        textPreview: file.textPreview,
        transport: 'local',
        machineId: this.machineId,
        uploadedAt,
      });
    }

    if (localBlocks.length === 0) {
      respond({
        success: false,
        workspaceId: this.workspaceId,
        error: 'local_handoff_failed',
        message: failures.length > 0 ? failures.join('; ') : 'No files were stored locally',
      });
      return;
    }

    // Opportunistic early backfill: the block only enters history when the user
    // sends the message, so the first attempts may retry on "not yet persisted"
    // and succeed once the send lands within the backoff window. The reliable
    // trigger is message dispatch (materializeSessionFileAttachments enqueues
    // when it serves the block), with the startup scan as the final net.
    // Re-enqueues are deduped by the in-flight key set.
    for (const block of localBlocks) {
      this.enqueueSessionFileBackfill(sessionId, block.fileId);
    }

    const partialMessage =
      failures.length > 0
        ? `Stored ${localBlocks.length} of ${validatedFiles.length} files; failed: ${failures.join('; ')}`
        : undefined;

    respond({
      success: true,
      workspaceId: this.workspaceId,
      ...(partialMessage ? { message: partialMessage } : {}),
      files: localBlocks,
    });
  }

  /**
   * Enqueue a background backfill task for a local-transport file. Idempotent:
   * a file already being backfilled is skipped. On success the persisted history
   * block is flipped `local -> r2` (single-field) and the local blob is removed.
   * Failures retry with exponential backoff up to a cap; past the cap the block
   * stays `local` (other devices keep showing pending) and the failure is logged.
   */
  /**
   * Saves an image a tool returned so the conversation can show it: cloud
   * workspaces upload it (encrypted where the workspace is), local-only
   * workspaces keep it on this machine.
   */
  private async saveToolImage(
    sessionId: SessionId,
    image: ToolImageBytes
  ): Promise<import('@lody/shared').SessionImagePayload> {
    if (this.cloudPort.attachmentUpload) {
      const key = `${sessionId}:${image.sha256}`;
      const existing = this.toolImageUploads.get(key);
      if (existing) return await existing;
      const upload = this.uploadSessionImageFile({
        workspaceId: this.workspaceId,
        sessionId,
        file: {
          absolutePath: '',
          fileName: image.fileName,
          mimeType: image.mimeType,
          sizeBytes: image.bytes.byteLength,
          bytes: image.bytes,
        },
        signal: AbortSignal.timeout(60_000),
      }).then(({ downloadUrl: _downloadUrl, ...payload }) => payload);
      this.toolImageUploads.set(key, upload);
      for (const oldest of this.toolImageUploads.keys()) {
        if (this.toolImageUploads.size <= MAX_REMEMBERED_TOOL_IMAGE_UPLOADS) break;
        this.toolImageUploads.delete(oldest);
      }
      // A failed upload is not cached: the next copy of the image tries again.
      upload.catch(() => {
        if (this.toolImageUploads.get(key) === upload) this.toolImageUploads.delete(key);
      });
      return await upload;
    }
    if (this.encryptedAttachments) throw new Error('e2ee_attachment_unavailable');
    // Content-addressed, so the same image in one session is stored once.
    const localImageId = uuidV5(image.sha256, TOOL_IMAGE_ID_NAMESPACE);
    return await storeLocalSessionImage(
      this.localImageScope(sessionId),
      {
        imageId: localImageId,
        localImageId,
        transport: 'local',
        machineId: this.machineId,
        storageSessionId: sessionId,
        mimeType: image.mimeType,
        fileName: image.fileName,
      },
      image.bytes
    );
  }

  private localImageScope(sessionId: string) {
    return {
      workspaceId: this.workspaceId,
      accountId: this.userId,
      machineId: this.machineId,
      sessionId,
    };
  }

  private async promoteLocalImageReceipt(
    doc: SessionDocument,
    image: import('@lody/shared').SessionImagePayload,
    backend: SessionBackend
  ): Promise<void> {
    await backend.applyHistoryAction({
      kind: 'image-backfilled',
      localImageId: image.localImageId!,
      machineId: this.machineId,
      image,
    });
    await doc.promoteLocalImageReferences(image);
  }

  private async reconcileLocalImageReceipts(
    sessionId: SessionId,
    doc: SessionDocument,
    dispatch?: { turnId: string | undefined }
  ): Promise<void> {
    if (this.encryptedAttachments || this.sessionFileBackfillStopped) return;
    const backend = await this.getSessionBackend(doc);
    // Dispatch checks inspect only the activation target and current queue. Full
    // shallow history reconciliation belongs to writes and upload completion.
    const target = dispatch?.turnId ? await readHistoryEntry(backend, dispatch.turnId) : undefined;
    const rows = dispatch ? (target ? [target] : []) : await backend.readHistoryQuery();
    const queue = await doc.getMessageQueue();
    const candidates = [
      ...rows.flatMap((row) => [...(row.items ?? []), ...(row.inputConfig?.inputBlocks ?? [])]),
      ...queue.flatMap(
        (row) => normalizeSessionTurnInputConfig(row.acpSessionConfig)?.inputBlocks ?? []
      ),
    ];
    const seen = new Set<string>();
    for (const block of candidates) {
      if (
        block.type !== 'image' ||
        block.transport !== 'local' ||
        block.machineId !== this.machineId ||
        typeof block.localImageId !== 'string' ||
        typeof block.storageSessionId !== 'string'
      )
        continue;
      const key = `${block.storageSessionId}:${block.localImageId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const receipt = await readLocalSessionImageReceipt(
        this.localImageScope(block.storageSessionId),
        block.localImageId
      ).catch((error) => {
        this.logger.warn(`[${sessionId}] Image receipt unavailable: ${formatErrorMessage(error)}`);
        return null;
      });
      if (!receipt) continue;
      if (this.sessionFileBackfillStopped) return;
      await this.promoteLocalImageReceipt(doc, receipt, backend);
    }
  }

  private enqueueLocalImageBackfill(
    sessionId: SessionId,
    image: import('@lody/shared').SessionImagePayload
  ): void {
    const signal = this.remoteBackfillAbort?.signal;
    if (
      this.sessionFileBackfillStopped ||
      !signal ||
      signal.aborted ||
      !this.cloudPort.attachmentUpload ||
      this.encryptedAttachments ||
      !image.localImageId
    )
      return;
    const key = `${sessionId}:${image.localImageId}`;
    if (this.localImageBackfills.has(key)) return;
    const generation = this.remoteBackfillGeneration;
    const work = async () => {
      for (let attempt = 1; !signal.aborted; attempt++) {
        try {
          this.throwIfBackfillSuperseded(generation);
          const scope = this.localImageScope(sessionId);
          let receipt = await readLocalSessionImageReceipt(scope, image.localImageId!);
          if (!receipt) {
            const local = await readLocalSessionImage(scope, image);
            const uploaded = await this.uploadSessionImageFile({
              workspaceId: this.workspaceId,
              sessionId,
              file: {
                absolutePath: local.path,
                bytes: local.bytes,
                sizeBytes: local.bytes.length,
                fileName: local.image.fileName ?? 'image',
                mimeType: local.image.mimeType,
              },
              signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
            });
            this.throwIfBackfillSuperseded(generation);
            receipt = {
              ...local.image,
              imageId: uploaded.imageId,
              transport: 'r2',
              sizeBytes: local.bytes.length,
              ...(uploaded.width ? { width: uploaded.width } : {}),
              ...(uploaded.height ? { height: uploaded.height } : {}),
            };
            await writeLocalSessionImageReceipt(scope, receipt);
          }
          this.throwIfBackfillSuperseded(generation);
          const doc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
          const backend = await this.getSessionBackend(doc);
          this.throwIfBackfillSuperseded(generation);
          await this.promoteLocalImageReceipt(doc, receipt, backend);
          // The durable receipt is also consumed by later history/queue change checks.
          void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
          return;
        } catch (error) {
          if (signal.aborted) return;
          this.logger.warn(`[${sessionId}] Image backfill deferred: ${formatErrorMessage(error)}`);
          // Pending image work does not expire after a fixed attempt count. The
          // owning bridge aborts both this wait and the actual network request.
          await backfillWait(sessionFileBackfillDelayMs(attempt), undefined, {
            signal,
            ref: false,
          }).catch(() => undefined);
        }
      }
    };
    const task = work().finally(() => {
      this.localImageBackfills.delete(key);
      if (generation !== this.remoteBackfillGeneration)
        this.enqueueLocalImageBackfill(sessionId, image);
    });
    this.localImageBackfills.set(key, task);
    void task.catch((error) =>
      this.logger.warn(`Image backfill failed: ${formatErrorMessage(error)}`)
    );
  }

  private enqueueSessionFileBackfill(sessionId: SessionId, fileId: string): void {
    if (this.sessionFileBackfillStopped || !this.remoteBackfillEnabled) {
      return;
    }
    const key = `${sessionId}:${fileId}`;
    if (this.sessionFileBackfillInFlight.has(key)) {
      return;
    }
    this.sessionFileBackfillInFlight.add(key);
    void this.runSessionFileBackfill(sessionId, fileId).finally(() => {
      this.sessionFileBackfillInFlight.delete(key);
    });
  }

  private async runSessionFileBackfill(sessionId: SessionId, fileId: string): Promise<void> {
    const blobArgs = { workspaceId: this.workspaceId, sessionId, fileId };
    for (let attempt = 1; attempt <= SESSION_FILE_BACKFILL_MAX_ATTEMPTS; attempt += 1) {
      if (this.sessionFileBackfillStopped) {
        return;
      }
      if (!this.remoteBackfillEnabled) {
        return;
      }
      // The block may have already been flipped (e.g. another device's relay
      // upload won), or the blob removed; bail without churn.
      if (!(await sessionFileBlobExists(blobArgs))) {
        return;
      }
      try {
        await this.backfillSessionFileOnce(sessionId, fileId);
        return;
      } catch (error) {
        this.logger.warn(
          `[${sessionId}] Backfill attempt ${attempt}/${SESSION_FILE_BACKFILL_MAX_ATTEMPTS} for ${fileId} failed: ${formatErrorMessage(error)}`
        );
        if (attempt >= SESSION_FILE_BACKFILL_MAX_ATTEMPTS) {
          this.logger.error(
            `[${sessionId}] Backfill gave up for ${fileId}; block stays local (pending on other devices)`
          );
          return;
        }
        // Revocation/offline transitions deliberately abort the upload. Do not
        // pay a retry delay when this task is no longer authorized to retry.
        if (this.sessionFileBackfillStopped || !this.remoteBackfillEnabled) {
          return;
        }
        await delay(sessionFileBackfillDelayMs(attempt));
      }
    }
  }

  /** Upload one local blob to R2, flip its history block, and drop the blob. */
  private async backfillSessionFileOnce(sessionId: SessionId, fileId: string): Promise<void> {
    // Capture this task's authorization window. The signal cancels the upload
    // when a revoke lands mid-flight; the generation re-checks below cover the
    // race where the upload resolves anyway (abort raced completion).
    const generation = this.remoteBackfillGeneration;
    const abortSignal = this.remoteBackfillAbort?.signal;
    if (!abortSignal) {
      throw new Error('remote backfill is disabled');
    }
    const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const backend = await this.getSessionBackend(sessionDoc);
    const history = await backend.readHistorySelection((rows) =>
      rows.flatMap((row, index) =>
        row.items?.some(
          (item) => item.type === 'file' && item.fileId === fileId && item.transport === 'local'
        )
          ? [index]
          : []
      )
    );

    // Find the persisted block so we upload with its real metadata.
    let target: Extract<SessionInputBlock, { type: 'file' }> | null = null;
    for (const entry of history) {
      const items = Array.isArray(entry.items) ? entry.items : [];
      for (const item of items) {
        if (
          item &&
          typeof item === 'object' &&
          (item as { type?: unknown }).type === 'file' &&
          (item as { fileId?: unknown }).fileId === fileId
        ) {
          const block = item as unknown as Extract<SessionInputBlock, { type: 'file' }>;
          if (block.transport === 'local') {
            target = block;
          }
        }
      }
    }
    const blobArgs = { workspaceId: this.workspaceId, sessionId, fileId };
    // A marker written before the flip lets us recover from a crash in the
    // flip→mark window (R5.3): the flip rewrites the fileId, so after it the
    // local block is gone and a naive re-run would throw "not yet persisted"
    // forever, stranding the blob and its quota.
    const receipt = await readSessionFileBlobBackfillReceipt(blobArgs).catch((error) => {
      if (this.encryptedAttachments) throw error;
      return null;
    });
    const markerRelayFileId = receipt?.relayFileId;

    if (!target) {
      if (markerRelayFileId) {
        // Flip already committed (crash before mark) — just finalize.
        await markSessionFileBlobBackfilled(blobArgs);
        this.logger.info(`[${sessionId}] Finalized backfill of local file ${fileId} after restart`);
        return;
      }
      // No history block references this blob. Retryable while recent (the user
      // may still send the draft), but reclaim genuinely-abandoned drafts (R5.4)
      // so a staged-but-never-sent file cannot hold quota forever.
      const ageMs = await getSessionFileBlobAgeMs(blobArgs);
      if (ageMs !== null && ageMs > getDraftSessionFileBlobMaxAgeMs()) {
        if (await isScheduledMessageFile({ repo: this.workspaceDocument.repo, ...blobArgs }))
          return;
        await removeSessionFileBlob(blobArgs);
        this.logger.warn(
          `[${sessionId}] Reclaimed abandoned draft file blob ${fileId} (age ${Math.round(ageMs / 1000)}s)`
        );
        return;
      }
      throw new Error('file block not yet persisted in session history');
    }

    const blobPath = getSessionFileBlobPath(blobArgs);

    // Reuse a prior upload recorded by the marker (crash before flip) instead of
    // re-uploading; otherwise upload now and record the relay key before flipping.
    let relayFileId = markerRelayFileId;
    let encryption = receipt?.encryption;
    if (relayFileId && this.encryptedAttachments && !encryption)
      throw new Error('e2ee_attachment_receipt_unprotected');
    if (!relayFileId) {
      const uploaded = await this.uploadValidatedSessionFile({
        workspaceId: this.workspaceId,
        sessionId,
        file: {
          absolutePath: blobPath,
          fileName: target.fileName,
          mimeType: target.mimeType,
          sizeBytes: target.sizeBytes,
          sha256: target.sha256,
          textPreview: target.textPreview,
        },
        signal: abortSignal,
      });
      // A revoke may have landed while the upload was in flight: do NOT record
      // or adopt the uploaded bytes. No marker is written, so restart recovery
      // sees a plain pending blob — never the "flip committed" R5.3 window.
      this.throwIfBackfillSuperseded(generation);
      relayFileId = uploaded.fileId;
      encryption = uploaded.encryption;
      await writeSessionFileBlobBackfillMarker({ ...blobArgs, relayFileId, encryption });
    }

    // Last gate before the point of no return. Past the flip we always
    // finalize: the bytes are already adopted by history, and aborting between
    // flip and mark would only recreate the R5.3 crash window on purpose.
    this.throwIfBackfillSuperseded(generation);
    // Flip transport local -> r2 and adopt the relay-store key (see
    // flipFileTransportToR2 for why fileId must change).
    await backend.applyHistoryAction({
      kind: 'file-backfilled',
      fileId,
      relayFileId,
      ...(encryption ? { encryption } : {}),
    });
    await markSessionFileBlobBackfilled(blobArgs);
    this.logger.info(`[${sessionId}] Backfilled local file ${fileId} -> relay ${relayFileId}`);
  }

  /**
   * On workspace runtime startup, re-enqueue backfill for every blob still on
   * disk in this workspace's local file store. A blob is removed only after its
   * history block is flipped to `r2`, so an on-disk blob IS a durable pending
   * task — this recovers from CLI restarts that dropped in-memory backfill tasks
   * without depending on meta-room session enumeration. Best-effort, non-blocking.
   */
  async scanAndBackfillLocalSessionFiles(): Promise<void> {
    if (this.sessionFileBackfillStopped || !this.remoteBackfillEnabled) {
      return;
    }
    if (!this.encryptedAttachments && this.cloudPort.attachmentUpload) {
      try {
        for (const pending of await listLocalSessionImages(this.localImageScope('_')))
          this.enqueueLocalImageBackfill(pending.sessionId as SessionId, pending.image);
      } catch (error) {
        this.logger.warn(`Image backfill recovery failed: ${formatErrorMessage(error)}`);
      }
    }
    let pending: Awaited<ReturnType<typeof listPendingLocalSessionFiles>>;
    try {
      pending = await listPendingLocalSessionFiles({ workspaceId: this.workspaceId });
    } catch (error) {
      this.logger.debug(`Backfill startup scan failed: ${formatErrorMessage(error)}`);
      return;
    }
    if (pending.length > 0) {
      this.logger.info(`Re-enqueuing ${pending.length} pending local file backfill task(s)`);
    }
    for (const { sessionId, fileId } of pending) {
      this.enqueueSessionFileBackfill(sessionId as SessionId, fileId);
    }
  }

  async enableRemoteBackfillAndScan(): Promise<void> {
    // Open a fresh authorization generation. Any task from a prior generation
    // (including one whose upload is still in flight) can no longer commit.
    this.remoteBackfillGeneration += 1;
    this.remoteBackfillAbort?.abort();
    this.remoteBackfillAbort = new AbortController();
    this.iosSimulatorService.enableRemote();
    this.androidEmulatorService.enableRemote();
    await this.scanAndBackfillLocalSessionFiles();
  }

  disableRemoteBackfill(): void {
    this.iosSimulatorService?.revokeRemote();
    this.androidEmulatorService?.revokeRemote();
    // Close the window: abort in-flight uploads and supersede every started
    // task so a resumed backfill cannot commit post-revoke (S5/D10).
    this.remoteBackfillGeneration += 1;
    this.remoteBackfillAbort?.abort();
    this.remoteBackfillAbort = null;
  }

  /**
   * Guard between backfill commit steps: throws when a disable/revoke (or a
   * re-enable, which starts a new generation) landed after the task captured
   * `generation`. Uploaded-but-uncommitted relay bytes are intentionally
   * orphaned — there is no client-facing delete endpoint; the R2 lifecycle
   * (90 days) reaps them.
   */
  private throwIfBackfillSuperseded(generation: number): void {
    if (this.remoteBackfillAbort === null || generation !== this.remoteBackfillGeneration) {
      throw new Error('remote_backfill_superseded');
    }
  }

  recheckPendingSessionAccess(reason: string): void {
    this.sessionDispatchWatcher.recheckPendingAccess(reason);
  }

  async cancelActiveTurnsForRemoteRevocation(): Promise<void> {
    const activeTurns = this.executionService.getActiveTurnIds();
    for (const { sessionId, turnId } of activeTurns) {
      await this.executionService.cancelSession(
        {
          type: 'session/cancel',
          machineId: this.machineId,
          workspaceId: this.workspaceId,
          sessionId,
          turnId,
        },
        { pendingInput: 'preserve', prePromptSession: 'discard', pauseInbox: false }
      );
    }
  }

  private async handleSessionChat(
    message: SessionChatRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const { sessionId, userTurnId } = message;
    try {
      await patchSessionBotMarkerFresh(this.workspaceDocument, sessionId, (current) =>
        current.turnState || current.userActionRequired
          ? { turnState: 'working', userActionRequired: null }
          : null
      );
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to reset Bot turn state: ${formatErrorMessage(error)}`
      );
    }

    if (dispatchContext.source === 'local') {
      dispatchContext.send({
        type: 'session/chat_response',
        sessionId,
        userTurnId,
        success: true,
      } as SessionChatResponse);
    }

    await this.executionService.continueSession(message);
  }

  /**
   * Handle session create
   */
  private async handleSessionCreate(
    message: SessionCreateRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const { sessionId } = message;

    // IMPORTANT: respond immediately so the web client can treat the session as "accepted" only
    // after the machine has actually received the request. Subsequent execution success/failure
    // is tracked via session metadata/status updates.
    dispatchContext.send({
      type: 'session/create_response',
      sessionId,
      success: true,
    } as SessionCreateResponse);

    await this.executionService.startSession(message);
  }

  /**
   * Handle session stop (cancel prompt without ending session)
   *
   * The cancel flow:
   * 1. Send cancel signal to agent (this makes prompt() return)
   * 2. Flush any pending ACP notifications
   * 3. Set status to cancelled
   * 4. Wait a bit for CRDT sync
   * 5. Send ACK to frontend
   */
  private async handleSessionCancel(
    message: SessionCancelRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const { sessionId } = message;
    const result = await this.executionService.cancelSession(message, {
      pendingInput: 'preserve',
      prePromptSession: 'discard',
    });
    dispatchContext.send({
      type: 'session/cancel_response',
      sessionId,
      success: result.success,
      error: result.error,
    });
  }

  /**
   * Handle machine status request.
   * Collects system resource info and container statuses.
   */
  private async readMachineStatus(
    message: MachineStatusRequestValidated
  ): Promise<MachineStatusResponse> {
    const response = await this.executionService.getMachineStatus(message);
    if (!message.includeDaemonUpdate || this.encryptedAttachments) return response;
    try {
      const operation = await readManagedOperation();
      if (!operation || operation.machineId !== this.machineId)
        return { ...response, daemonUpdate: null };
      const phase =
        (operation.phase === 'applied' && this.cliVersion !== operation.targetVersion) ||
        (operation.phase === 'rolled-back' && this.cliVersion !== operation.previousVersion)
          ? 'unconfirmed'
          : operation.phase;
      return {
        ...response,
        daemonUpdate: {
          requestId: operation.requestId,
          serviceInstanceId: operation.serviceInstanceId,
          phase,
          targetVersion: operation.targetVersion,
          previousVersion: operation.previousVersion,
        },
      };
    } catch (error) {
      this.logger.warn('Managed update outcome could not be read', error);
      return response; // Secondary update diagnostics cannot fail machine health.
    }
  }

  private async handleMachineStatus(
    message: MachineStatusRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.readMachineStatus(message);
    dispatchContext.send(response);
  }

  private async handleMachinePing(
    message: MachinePingRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.executionService.pingMachine(message);
    dispatchContext.send(response);
  }

  private machineRestartFailure(
    requestId: string,
    disposition: MachineRestartResponse['disposition'],
    error: string
  ): MachineRestartResponse {
    return {
      type: 'machine/restart_response',
      machineId: this.machineId,
      requestId,
      success: false,
      accepted: false,
      disposition,
      error,
    };
  }

  private machineUpgradeFailure(
    requestId: string,
    disposition: MachineUpgradeResponse['disposition'],
    error: string,
    targetVersion?: string
  ): MachineUpgradeResponse {
    return {
      type: 'machine/upgrade_response',
      machineId: this.machineId,
      requestId,
      success: false,
      accepted: false,
      disposition,
      ...(targetVersion === undefined ? {} : { targetVersion }),
      error,
    };
  }

  private lifecycleErrorDisposition(result: {
    ok: false;
    status?: number;
  }): MachineRestartResponse['disposition'] {
    return result.status === 401 || result.status === 403 ? 'unauthorized' : 'error';
  }

  private machineLifecycleUnsupportedMessage(action: 'restart' | 'upgrade'): string {
    const capability = this.machineLifecycleCapability;
    if (capability.reason === 'electron') {
      return `Machine ${action} is not available for the Electron-managed CLI.`;
    }
    if (capability.reason === 'not_daemon') {
      return `Machine ${action} requires the CLI to be launched with \`lody daemon start\`.`;
    }
    return `Machine ${action} is not available in this process.`;
  }

  private triggerPendingProcessLifecycleAction(requestId: string): void {
    const action = this.pendingProcessLifecycleAction;
    if (!action || action.requestId !== requestId) {
      return;
    }
    if (!this.onProcessLifecycleAction) {
      this.logger.warn(`[machine-lifecycle] no process lifecycle callback for ${action.action}`);
      return;
    }
    this.logger.info(`[machine-lifecycle] triggering ${action.action} for request ${requestId}`);
    this.onProcessLifecycleAction(action);
  }

  private async prepareMachineRestart(args: {
    restoreMachineId?: string;
    requesterUserId: string;
    requestToken: string;
    requestId: string;
  }): Promise<MachineRestartResponse> {
    if (!this.machineLifecycleCapability.canRemoteRestart) {
      return this.machineRestartFailure(
        args.requestId,
        'unsupported_launch_mode',
        this.machineLifecycleUnsupportedMessage('restart')
      );
    }
    if (this.pendingProcessLifecycleAction) {
      return this.machineRestartFailure(
        args.requestId,
        'already_pending',
        'A machine lifecycle operation is already pending.'
      );
    }
    if (!this.onProcessLifecycleAction) {
      return this.machineRestartFailure(
        args.requestId,
        'error',
        'Machine restart is not available in this process.'
      );
    }

    if (args.restoreMachineId && args.requesterUserId !== this.userId) {
      return this.machineRestartFailure(
        args.requestId,
        'unauthorized',
        'Only the signed-in daemon owner can restore its machine identity.'
      );
    }
    if (args.restoreMachineId && !this.isMachineIdentityRestoreIdle?.()) {
      return this.machineRestartFailure(
        args.requestId,
        'error',
        'Stop all tasks on this daemon before restoring its identity.'
      );
    }
    const verified = await verifyMachineLifecycleRequest({
      token: this.token,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      action: 'restart',
      restoreMachineId: args.restoreMachineId,
      requesterUserId: args.requesterUserId,
      requestId: args.requestId,
      requestToken: args.requestToken,
    });
    if (!verified.ok) {
      this.logger.warn(`[machine-lifecycle] restart verification failed: ${verified.error}`);
      return this.machineRestartFailure(
        args.requestId,
        this.lifecycleErrorDisposition(verified),
        verified.error
      );
    }

    if (args.restoreMachineId) {
      if (!this.isMachineIdentityRestoreIdle?.()) {
        return this.machineRestartFailure(
          args.requestId,
          'error',
          'Stop all tasks on this daemon before restoring its identity.'
        );
      }
      const { prepareMachineIdentityRestore, cancelPreparedMachineIdentityRestore } =
        await import('./machine-identity-restore');
      const prepared = await prepareMachineIdentityRestore({
        workspaceId: this.workspaceId,
        sourceMachineId: this.machineId,
        targetMachineId: args.restoreMachineId,
        requestId: args.requestId,
        requesterUserId: args.requesterUserId,
      });
      if (!prepared) {
        return this.machineRestartFailure(
          args.requestId,
          'already_pending',
          'This identity restore is already pending.'
        );
      }
      // Recheck after disk I/O and synchronously close every workspace's intake.
      // No task can enter between this acceptance and the bounded restart ACK.
      if (!this.sealMachineIdentityRestore?.()) {
        await cancelPreparedMachineIdentityRestore(args.requestId);
        return this.machineRestartFailure(
          args.requestId,
          'error',
          'The daemon started another task. Stop all tasks and retry recovery.'
        );
      }
    }
    this.pendingProcessLifecycleAction = {
      action: 'restart',
      exitCode: EXIT_CODE_REMOTE_RESTART,
      requestId: args.requestId,
    };
    this.logger.info(`[machine-lifecycle] restart accepted for request ${args.requestId}`);
    return {
      type: 'machine/restart_response',
      machineId: this.machineId,
      requestId: args.requestId,
      success: true,
      accepted: true,
      disposition: 'accepted',
    };
  }

  private async prepareMachineUpgrade(args: {
    requesterUserId: string;
    requestToken: string;
    requestId: string;
    targetVersion?: string;
    upgrade?: ManagedDaemonUpgradeOptions;
  }): Promise<MachineUpgradeResponse> {
    if (args.requesterUserId !== this.userId)
      return this.machineUpgradeFailure(
        args.requestId,
        'unauthorized',
        'Only the machine owner can update this daemon.'
      );
    let targetVersion: string;
    try {
      targetVersion = normalizeMachineUpgradeTargetVersion(args.targetVersion);
    } catch (error) {
      return this.machineUpgradeFailure(
        args.requestId,
        'invalid_target',
        formatErrorMessage(error)
      );
    }

    if (!this.machineLifecycleCapability.canRemoteUpgrade) {
      return this.machineUpgradeFailure(
        args.requestId,
        'unsupported_launch_mode',
        this.machineLifecycleUnsupportedMessage('upgrade'),
        targetVersion
      );
    }
    if (this.pendingProcessLifecycleAction) {
      return this.machineUpgradeFailure(
        args.requestId,
        'already_pending',
        'A machine lifecycle operation is already pending.',
        targetVersion
      );
    }
    if (!this.onProcessLifecycleAction) {
      return this.machineUpgradeFailure(
        args.requestId,
        'unsupported_install',
        'Machine upgrade is not available in this process.',
        targetVersion
      );
    }

    const verified = await verifyMachineLifecycleRequest({
      token: this.token,
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      action: 'upgrade',
      requesterUserId: args.requesterUserId,
      requestId: args.requestId,
      requestToken: args.requestToken,
      targetVersion,
      upgrade: args.upgrade,
    });
    if (!verified.ok) {
      this.logger.warn(`[machine-lifecycle] upgrade verification failed: ${verified.error}`);
      return this.machineUpgradeFailure(
        args.requestId,
        this.lifecycleErrorDisposition(verified),
        verified.error,
        targetVersion
      );
    }

    try {
      if (!this.prepareManagedUpgrade)
        throw new Error('Managed updater is unavailable; run the explicit daemon installer.');
      targetVersion = await this.prepareManagedUpgrade(args.requestId, targetVersion, args.upgrade);
    } catch (error) {
      return this.machineUpgradeFailure(
        args.requestId,
        'error',
        `Could not persist upgrade intent: ${formatErrorMessage(error)}`,
        targetVersion
      );
    }

    this.pendingProcessLifecycleAction = {
      action: 'upgrade',
      exitCode: EXIT_CODE_REMOTE_UPGRADE,
      requestId: args.requestId,
      switchPolicy: args.upgrade?.switchPolicy ?? 'when-idle',
      expiresAtMs: verified.executionExpiresAtMs ?? Date.now() + 120000,
      onAbandoned: () => {
        if (this.pendingProcessLifecycleAction?.requestId === args.requestId)
          this.pendingProcessLifecycleAction = null;
      },
      revalidate: async () =>
        (
          await verifyMachineLifecycleRequest({
            token: this.token,
            workspaceId: this.workspaceId,
            machineId: this.machineId,
            action: 'upgrade',
            requesterUserId: args.requesterUserId,
            requestId: args.requestId,
            requestToken: verified.executionToken ?? args.requestToken,
            upgrade: args.upgrade,
            targetVersion: normalizeMachineUpgradeTargetVersion(args.targetVersion),
          })
        ).ok,
    };
    this.logger.info(
      `[machine-lifecycle] upgrade accepted for request ${args.requestId} target=${targetVersion}`
    );
    return {
      type: 'machine/upgrade_response',
      machineId: this.machineId,
      requestId: args.requestId,
      success: true,
      accepted: true,
      disposition: 'accepted',
      currentVersion: this.cliVersion,
      targetVersion,
    };
  }

  private async handleMachineRestart(
    message: MachineRestartRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.prepareMachineRestart(message);
    try {
      dispatchContext.send(response);
    } finally {
      if (response.accepted) this.triggerPendingProcessLifecycleAction(response.requestId);
    }
  }

  private async handleMachineUpgrade(
    message: MachineUpgradeRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.prepareMachineUpgrade(message);
    dispatchContext.send(response);
    if (response.accepted) {
      this.triggerPendingProcessLifecycleAction(response.requestId);
    }
  }

  private async handleMachineAcpCapabilitiesRefresh(
    message: MachineAcpCapabilitiesRefreshRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.executionService.refreshMachineAcpCapabilities(message, {
      onAcpBinaryProgress: (progress) => dispatchContext.send(progress),
    });
    dispatchContext.send(response);
  }

  async refreshMachineAgentCapabilities(configId: AgentConfigId): Promise<void> {
    await this.executionService.refreshMachineAcpCapabilities({
      type: 'machine/acp-capabilities-refresh',
      machineId: this.machineId,
      workspaceId: this.workspaceId,
      configId,
    });
  }

  private async handleMachineAcpAuthenticate(
    message: MachineAcpAuthenticateRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.authenticateMachineAcpAndResumeSetup(message, {
      onProgress: (progress) => dispatchContext.send(progress),
    });
    dispatchContext.send(response);
  }

  private async authenticateMachineAcpAndResumeSetup(
    message: MachineAcpAuthenticateRequestValidated,
    options: Parameters<SessionExecutionService['authenticateMachineAcp']>[1] = {}
  ): Promise<MachineAcpAuthenticateResponse> {
    const response = await this.executionService.authenticateMachineAcp(message, options);
    if (
      !options.signal?.aborted &&
      message.action === 'start' &&
      response.success &&
      response.disposition === 'authenticated'
    ) {
      if (response.agentType === 'sorbet') {
        this.mirrorSorbetStoreAfterWrite();
      }
      try {
        // Re-read and probe the durable task's own config. Never publish based
        // on caller-supplied launch fields from this unauthenticated RPC.
        await this.providerSetupManager.resumeAfterAuthentication(message.configId);
      } catch (error) {
        this.logger.debug(
          `[provider-setup] Failed to resume ${message.configId} after authentication: ${formatErrorMessage(
            error
          )}`
        );
      }
    }
    return response;
  }

  private async handleMachineAcpBinaryStatus(
    message: MachineAcpBinaryStatusRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.executionService.getMachineAcpBinaryStatus(message);
    dispatchContext.send(response);
  }

  private async handleMachineAcpBinaryInstall(
    message: MachineAcpBinaryInstallRequestValidated,
    dispatchContext: MessageDispatchContext = this.createRuntimeDispatchContext()
  ): Promise<void> {
    const response = await this.executionService.installMachineAcpBinary(message, {
      onAcpBinaryProgress: (progress) => dispatchContext.send(progress),
    });
    dispatchContext.send(response);
  }

  private async fetchAcpCapabilities(
    cliType: AgentConfigCliType,
    agentType: string,
    env?: Record<string, string>,
    customAcp?: CustomAcpLaunchSpec,
    runtimeOverrides?: BuiltinRuntimeOverrides,
    options?: FetchAcpCapabilitiesOptions
  ): Promise<{
    modes: NonNullable<MachineAcpCapabilitiesRefreshResponse['modes']>;
    models: NonNullable<MachineAcpCapabilitiesRefreshResponse['models']>;
    configOptions?: AcpConfigOptionSummary[];
    availableCommands?: NonNullable<MachineAcpCapabilitiesRefreshResponse['availableCommands']>;
    sessionFork: boolean;
    acknowledgedSteer: boolean;
    modelReasoningEfforts?: Record<string, string[]>;
    capabilitySourceVersion?: string;
  }> {
    return fetchAcpCapabilities(
      cliType,
      agentType,
      this.logger,
      env,
      customAcp,
      runtimeOverrides,
      options
    );
  }

  private async collectMachineResources(): Promise<MachineResourceInfo> {
    const totalMemory = os.totalmem();
    const freeMemory = os.freemem();
    const cpus = os.cpus();
    const totalCpus = cpus.length;
    const loadAverage = os.loadavg()[0] ?? 0;

    return {
      totalMemoryGB: totalMemory / 1024 ** 3,
      usedMemoryGB: (totalMemory - freeMemory) / 1024 ** 3,
      freeMemoryGB: freeMemory / 1024 ** 3,
      totalCpus,
      cpuUsagePercent: totalCpus > 0 ? Math.min(100, (loadAverage / totalCpus) * 100) : 0,
    };
  }

  /**
   * Handle permission request from ACP agent.
   *
   * This method writes the permission request to LoroDoc and subscribes to wait for a client outcome.
   * Pending requests never time out; they close only on user response, Stop, agent withdrawal, or turn end.
   *
   * Flow:
   * 1. Machine writes permissionRequest to LoroDoc history
   * 2. Machine subscribes to LoroDoc for outcome changes
   * 3. Any client can see the request via LoroDoc subscription
   * 4. Client writes outcome directly to LoroDoc
   * 5. Machine detects outcome change via subscription, resolves Promise
   */
  private async handleAgentPermissionRequest(
    sessionId: SessionId,
    requestId: string,
    request: RequestPermissionRequest,
    _model?: ModelInfo,
    agentClient?: Pick<AgentClient, 'getAutomaticToolPermissionOutcome' | 'subscribeConfigOptions'>,
    agentSignal?: AbortSignal
  ): Promise<RequestPermissionResponse> {
    // Follow the same target authority as ACP tool_call updates so deferred
    // turns (`ownsACPUpdates: false`) and background continuations attach
    // permission requests to the exact assistant entry that received the tool.
    const readPermissionOwner = () => {
      const acpTarget = this.store.getCurrentACPUpdateTarget?.(sessionId);
      if (acpTarget) {
        const historyTarget: PermissionRequestTarget =
          acpTarget.source === 'finalized_turn'
            ? { mode: 'finalized-continuation', assistantEntryId: acpTarget.assistantEntryId }
            : { mode: 'active', assistantEntryId: acpTarget.assistantEntryId };
        return { acpTarget, turnId: acpTarget.turnId, historyTarget };
      }
      const turnId = this.store.getTurnId(sessionId);
      return {
        acpTarget: undefined,
        turnId,
        historyTarget: turnId
          ? ({ mode: 'active', assistantEntryId: turnId } satisfies PermissionRequestTarget)
          : undefined,
      };
    };
    const initialOwner = readPermissionOwner();
    const permissionAssistantEntryId = initialOwner.historyTarget?.assistantEntryId;
    const askUserQuestionMeta = parseAskUserQuestionPermissionMeta(
      (request as { _meta?: unknown })._meta
    );
    const isAskUserQuestionRequest = askUserQuestionMeta !== null;
    const isAsyncAskUserQuestion = isAsyncAskUserQuestionPermissionRequest(request);
    // An adapter can finish the cancelled prompt without cancelling its permission RPC.
    // A late background request belongs to the finalized entry, never to its successor.
    // Async questions outlive their turn until answered or the agent closes.
    const permissionHold =
      initialOwner.acpTarget?.source === 'finalized_turn' || isAsyncAskUserQuestion
        ? null
        : this.executionService.capturePermissionWaitHandle(sessionId);
    const stopSignal = permissionHold?.stopSignal;
    const signal =
      stopSignal && agentSignal
        ? AbortSignal.any([stopSignal, agentSignal])
        : (stopSignal ?? agentSignal);
    const requestKind = isAskUserQuestionRequest ? 'ask_user_question' : 'permission';
    const questionTitle = getAskUserQuestionDisplayTitle(askUserQuestionMeta);
    const toolTitle =
      typeof request.toolCall.title === 'string' ? request.toolCall.title.trim() : undefined;
    const toolKind =
      typeof request.toolCall.kind === 'string' ? request.toolCall.kind.trim() : undefined;
    const displayTitle = questionTitle || toolTitle || undefined;
    const permissionLabel = displayTitle || toolKind || request.toolCall.toolCallId;
    this.logger.info(`Permission requested for session ${sessionId}: ${permissionLabel}`);
    this.logger.debug(
      `[${sessionId}] Processing permission request ${requestId} for tool call ${request.toolCall.toolCallId}`
    );

    if (signal?.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const doc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
    const backend = await this.getSessionBackend(doc);
    let sessionTitle: string | undefined;
    let metaUserId: string | undefined;
    let historyUserId: string | undefined;
    let permissionRequestPersisted = false;

    const persistCancellationIfNeeded = async (): Promise<void> => {
      if (!permissionRequestPersisted || this.deletedSessionIds.has(sessionId)) return;
      const cancelled: RequestPermissionResponse['outcome'] = { outcome: 'cancelled' };
      try {
        if (
          backend.kind === 'roost' &&
          backend.adoptPermissionOutcome &&
          this.workspaceDocument.isEncryptedWorkspace?.()
        ) {
          await backend.adoptPermissionOutcome(requestId, cancelled, {
            ...(permissionAssistantEntryId ? { turnId: permissionAssistantEntryId } : {}),
          });
        } else {
          await updatePermissionOutcomeInHistory(doc, requestId, cancelled, this.logger, backend);
          if (backend.kind === 'roost' && backend.adoptPermissionOutcome) {
            await backend.adoptPermissionOutcome(requestId, cancelled, {
              ...(permissionAssistantEntryId ? { turnId: permissionAssistantEntryId } : {}),
            });
          }
        }
      } catch (error) {
        this.logger.debug(
          `[${sessionId}] Failed to cancel orphaned permission request ${requestId}: ${formatErrorMessage(error)}`
        );
      }
    };

    try {
      // Notifications only enqueue on receipt. A permission request is a
      // separate RPC and must not synthesize its tool row ahead of that queue:
      // doing so splits an already-started text block at a batch boundary.
      await this.awaitTurnHistoryGate(sessionId);
      await this.flushSessionContextWindowUsage(sessionId);
      await this.flushACPUpdatesNow(sessionId);
      if (!signal?.aborted) {
        const currentOwner = readPermissionOwner();
        const sameOwner = initialOwner.acpTarget
          ? sameACPUpdateTarget(currentOwner.acpTarget, initialOwner.acpTarget)
          : currentOwner.turnId === initialOwner.turnId &&
            currentOwner.acpTarget?.source !== 'finalized_turn';
        if (this.deletedSessionIds.has(sessionId) || !sameOwner) {
          throw new Error('Permission owner changed while draining ACP history');
        }
        const acpState = this.store.get(sessionId);
        if (acpState.acpUpdateBuffer.length > 0 || acpState.acpFlushInFlight) {
          // The bounded drain can return with failed writes still queued. Do not
          // overtake them; use the existing unobservable-permission cancellation.
          throw new Error('ACP history has not drained before permission persistence');
        }
        permissionRequestPersisted = await ensurePermissionRequestOnToolCall(
          doc,
          requestId,
          request,
          { backend, target: initialOwner.historyTarget }
        );
        await doc.setLastMessageAt();
        const meta = await backend.getMetaState();
        sessionTitle = meta?.title;
        metaUserId = meta?.userId;

        historyUserId = backend.readLatestUserId
          ? await backend.readLatestUserId()
          : await readLatestUserId(backend.history);
      }
    } catch (error) {
      this.logger.error(
        `[${sessionId}] Failed to append permission request to history: ${formatErrorMessage(
          error
        )}`
      );
    }

    if (signal?.aborted) {
      await persistCancellationIfNeeded();
      return { outcome: { outcome: 'cancelled' } };
    }

    if (
      this.deletedSessionIds.has(sessionId) ||
      (permissionHold && !permissionHold.isCurrentTurn())
    ) {
      await persistCancellationIfNeeded();
      this.logger.warn(
        `[${sessionId}] Permission request ${requestId} owner turn ended before waiting; cancelling`
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    if (!permissionRequestPersisted) {
      this.logger.warn(
        `[${sessionId}] Permission request ${requestId} for tool call ${request.toolCall.toolCallId} could not be attached to an active assistant entry; cancelling to avoid waiting for an unobservable permission outcome`
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    const automaticOutcome = isAskUserQuestionRequest
      ? undefined
      : agentClient?.getAutomaticToolPermissionOutcome(request, false);
    if (automaticOutcome) {
      try {
        if (
          backend.kind === 'roost' &&
          backend.adoptPermissionOutcome &&
          this.workspaceDocument.isEncryptedWorkspace?.()
        ) {
          await backend.adoptPermissionOutcome(requestId, automaticOutcome, {
            ...(permissionAssistantEntryId ? { turnId: permissionAssistantEntryId } : {}),
          });
        } else {
          await updatePermissionOutcomeInHistory(
            doc,
            requestId,
            automaticOutcome,
            this.logger,
            backend
          );
        }
      } catch (error) {
        this.logger.error(
          `[${sessionId}] Failed to persist automatic permission outcome: ${formatErrorMessage(error)}`
        );
        return { outcome: { outcome: 'cancelled' } };
      }
      if (stopSignal?.aborted) {
        return { outcome: { outcome: 'cancelled' } };
      }
      return { outcome: automaticOutcome };
    }

    const authenticPermissionPrompts = new Map<string, PermissionResponsePromptBinding>();
    const recordAuthenticPermissionPrompt = (
      prompt: PermissionResponsePromptBinding | undefined
    ) => {
      const key = prompt ? permissionResponsePromptKey(prompt) : undefined;
      if (!prompt || !key) return;
      if (authenticPermissionPrompts.has(key)) authenticPermissionPrompts.delete(key);
      authenticPermissionPrompts.set(key, prompt);
      while (authenticPermissionPrompts.size > 32) {
        const oldestKey = authenticPermissionPrompts.keys().next().value;
        if (oldestKey === undefined) break;
        authenticPermissionPrompts.delete(oldestKey);
      }
    };
    const recordAuthenticToolCallPrompt = (toolCall: unknown) => {
      if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return;
      const permissionRequest = (toolCall as { permissionRequest?: unknown }).permissionRequest;
      if (permissionRequest !== undefined) {
        const candidateRequestId =
          typeof permissionRequest === 'object' &&
          permissionRequest !== null &&
          !Array.isArray(permissionRequest)
            ? (permissionRequest as { requestId?: unknown }).requestId
            : undefined;
        if (candidateRequestId !== requestId) return;
        recordAuthenticPermissionPrompt(extractPermissionResponsePrompt(toolCall));
        return;
      }
      recordAuthenticPermissionPrompt(
        extractPermissionResponsePromptFromRequest(requestId, request, toolCall)
      );
    };
    let promptTool: unknown;
    let unsubscribeAuthenticToolCall: (() => void) | undefined;
    if (this.workspaceDocument.isEncryptedWorkspace?.()) {
      unsubscribeAuthenticToolCall = this.subscribeAuthenticEncryptedToolCall(
        sessionId,
        request.toolCall.toolCallId,
        recordAuthenticToolCallPrompt
      );
      const initialToolCall = this.recordAuthenticEncryptedPermissionToolCall(
        sessionId,
        permissionAssistantEntryId,
        requestId,
        request
      );
      recordAuthenticToolCallPrompt(initialToolCall);
      promptTool = initialToolCall;
    }

    // Preserve streamed details (command, paths, plan) even if no renderer has
    // hydrated this turn. Encrypted prompts always come from the ACP owner.
    let ownerId = permissionAssistantEntryId;
    if (!ownerId) {
      // Legacy and background adapters can request approval outside an active turn.
      const [owner] = await backend
        .readHistorySelection((rows) => {
          const index = rows.findIndex(
            (row) =>
              row.role === 'assistant' &&
              row.items?.some(
                (item) =>
                  item.type === 'tool_call' &&
                  (item.permissionRequest as { requestId?: unknown } | undefined)?.requestId ===
                    requestId
              )
          );
          return index < 0 ? [] : [index];
        })
        .catch(() => []);
      ownerId = owner?.id;
    }
    if (
      !promptTool &&
      permissionAssistantEntryId &&
      !this.workspaceDocument.isEncryptedWorkspace?.()
    ) {
      const read = await backend.readTurn(permissionAssistantEntryId).catch(() => undefined);
      if (read?.state === 'ready') {
        promptTool = (read.turn as SessionHistoryInput).items?.find(
          (item) => item.type === 'tool_call' && item.toolCallId === request.toolCall.toolCallId
        );
      }
    }
    const parsed = PendingInteractionSchema.safeParse({
      interactionId: crypto.randomUUID(),
      turnId: ownerId,
      createdAt: getServerNow(),
      toolCall: applyPermissionRequestToToolCall(requestId, request, promptTool),
    });
    if (
      !parsed.success ||
      signal?.aborted ||
      this.deletedSessionIds.has(sessionId) ||
      (permissionHold && !permissionHold.isCurrentTurn())
    ) {
      unsubscribeAuthenticToolCall?.();
      await persistCancellationIfNeeded();
      this.logger.warn(`[${sessionId}] Cannot publish permission request, cancelling`);
      return { outcome: { outcome: 'cancelled' } };
    }
    const pendingRequests =
      this.pendingPermissionRequests.get(sessionId) ?? new Map<string, ActiveInteraction>();

    let releasePermissionPresence: (() => void) | undefined;
    let resolved = false;
    const permissionUserId = historyUserId ?? metaUserId ?? this.userId;

    const notificationService = sessionId.startsWith('ps1_') ? null : this.notificationService;
    const workspaceSlug = this.workspaceSlug?.trim() || this.workspaceId;
    const notificationInput: PermissionRequestNotificationInput = {
      sessionId,
      sessionTitle,
      workspaceId: this.workspaceId,
      workspaceSlug,
      userId: permissionUserId,
      requestId,
      toolCallId: request.toolCall.toolCallId,
      toolTitle: displayTitle ?? undefined,
      toolKind: request.toolCall.kind ?? undefined,
      requestKind: requestKind === 'ask_user_question' ? requestKind : undefined,
    };
    return new Promise<RequestPermissionResponse>((resolve) => {
      let unsubscribe: (() => void) | null = null;
      let unsubscribeConfig: (() => void) | undefined;
      let resolving = false;
      const onSignalAbort = () => {
        if (resolved) return;
        void resolveWithOutcome({ outcome: 'cancelled' }, true);
      };

      const cleanup = () => {
        signal?.removeEventListener('abort', onSignalAbort);
        releasePermissionPresence?.();
        releasePermissionPresence = undefined;
        unsubscribeAuthenticToolCall?.();
        unsubscribeAuthenticToolCall = undefined;
        permissionHold?.endPermissionWait(requestId);
        unsubscribeConfig?.();
        unsubscribeConfig = undefined;
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      };

      const resolveWithOutcome = async (
        outcome: RequestPermissionResponse['outcome'],
        persistOutcome = false,
        directReply = false
      ): Promise<boolean> => {
        if (resolved || resolving) return false;
        resolving = true;
        let accepted = true;
        let effectiveOutcome = stripPermissionOutcomeE2eeIntent(
          outcome as PermissionOutcome
        ) as RequestPermissionResponse['outcome'];

        if (persistOutcome) {
          try {
            if (
              backend.kind === 'roost' &&
              backend.adoptPermissionOutcome &&
              this.workspaceDocument.isEncryptedWorkspace?.()
            ) {
              const storedOutcome = stopSignal?.aborted ? undefined : await readStoredOutcome();
              if (storedOutcome) {
                accepted = false;
                effectiveOutcome = stripPermissionOutcomeE2eeIntent(
                  storedOutcome as PermissionOutcome
                ) as RequestPermissionResponse['outcome'];
              }
            } else {
              const applied = directReply
                ? await backend.respondPermission(requestId, outcome as PermissionOutcome, {
                    turnId: ownerId,
                  })
                : await updatePermissionOutcomeInHistory(
                    doc,
                    requestId,
                    effectiveOutcome,
                    this.logger,
                    backend
                  );
              if (!applied && !stopSignal?.aborted) {
                accepted = false;
                // A user decision may have committed while the automatic path was
                // awaiting its history read. The history writer is conditional;
                // adopt the already-persisted outcome instead of returning the
                // automatic result that lost the race.
                const storedOutcome = await readStoredOutcome();
                effectiveOutcome = storedOutcome
                  ? (stripPermissionOutcomeE2eeIntent(
                      storedOutcome as PermissionOutcome
                    ) as RequestPermissionResponse['outcome'])
                  : { outcome: 'cancelled' };
              }
            }
          } catch (error) {
            this.logger.error(
              `[${sessionId}] Failed to persist automatic permission outcome: ${formatErrorMessage(error)}`
            );
            accepted = false;
            effectiveOutcome = { outcome: 'cancelled' };
          }
        }

        // Multi-writer Roost: the execution machine writes the adopted outcome
        // directly onto the assistant turn body (if unsealed) or its state record
        // (if sealed) so all devices converge even when concurrent responses race.
        if (backend.kind === 'roost' && backend.adoptPermissionOutcome) {
          try {
            const adopted = await backend.adoptPermissionOutcome(
              requestId,
              directReply && accepted ? outcome : effectiveOutcome,
              {
                ...(permissionAssistantEntryId ? { turnId: permissionAssistantEntryId } : {}),
              }
            );
            if (directReply && this.workspaceDocument.isEncryptedWorkspace?.() && !adopted) {
              accepted = false;
              effectiveOutcome = { outcome: 'cancelled' };
            }
          } catch (error) {
            if (directReply && this.workspaceDocument.isEncryptedWorkspace?.()) {
              accepted = false;
              effectiveOutcome = { outcome: 'cancelled' };
            }
            this.logger.debug(
              `[${sessionId}] Failed to persist adopted Roost permission outcome ${requestId}: ${formatErrorMessage(error)}`
            );
          }
        }

        // Publication may still be in flight when a second device answers.
        // Finish it before releasing presence and restoring the running state.
        await waitingStatus;
        resolved = true;
        resolving = false;
        const selectedOption =
          (effectiveOutcome as { outcome?: string; optionId?: string }).outcome === 'selected'
            ? request.options.find(
                (candidate) =>
                  candidate.optionId === (effectiveOutcome as { optionId?: string }).optionId
              )
            : undefined;
        const permissionOutcome =
          (effectiveOutcome as { outcome?: string }).outcome === 'cancelled'
            ? 'cancelled'
            : selectedOption?.kind?.startsWith('reject')
              ? 'rejected'
              : 'approved';
        void this.botDomainCards
          .settlePermissionInteraction({
            sessionId,
            interactionId: requestId,
            outcome: permissionOutcome,
          })
          .catch(() => {});
        cleanup();
        this.getTonboHold().markActivity('permission-resolved');

        const requestStartTime = this.permissionRequestStartTimes.get(requestId);
        if (requestStartTime) {
          const waitMs = Date.now() - requestStartTime;
          const state = this.store.get(sessionId);
          state.permissionWaitMs += waitMs;
          this.permissionRequestStartTimes.delete(requestId);
          this.logger.debug(
            `[${sessionId}] Permission wait time: ${waitMs}ms (total: ${state.permissionWaitMs}ms)`
          );
        }

        // A drained tool must not clear a still-pending question's waiting state.
        if (pendingRequests.get(requestId) === wait) pendingRequests.delete(requestId);
        if (
          pendingRequests.size === 0 &&
          this.pendingPermissionRequests.get(sessionId) === pendingRequests
        ) {
          this.pendingPermissionRequests.delete(sessionId);
        }
        if (!isAsyncAskUserQuestion && !this.hasBlockingPermissionRequest(sessionId)) {
          try {
            await doc.clearAwaitingUser();
          } catch (error) {
            this.logger.debug(
              `[${sessionId}] Failed to clear awaitingUserSince: ${formatErrorMessage(error)}`
            );
          }
        }

        this.logger.info(
          `Permission resolved for session ${sessionId}: ${effectiveOutcome.outcome}`
        );
        this.logger.debug(
          `[${sessionId}] Permission request ${requestId} resolved with outcome: ${effectiveOutcome.outcome}`
        );

        this.pluginTurnEvents.publish(
          sessionId,
          async () =>
            (await this.workspaceDocument.getOrCreateSessionDoc(sessionId)).getMetaState(),
          async () => ({
            type: 'session.interaction.resolved',
            requestId,
            kind: isAskUserQuestionRequest ? 'elicitation' : 'permission',
            outcome:
              effectiveOutcome.outcome === 'selected'
                ? { outcome: 'selected', optionId: effectiveOutcome.optionId }
                : { outcome: 'cancelled' },
          })
        );
        if (notificationService) {
          void permissionInboxRecordPromise.then(async () => {
            await this.runTurnCloudSideEffect(
              sessionId,
              'permission inbox resolution',
              async () => {
                await notificationService.resolvePermissionRequested(notificationInput);
              }
            );
          });
        }

        try {
          const maybeGetStatus = (
            doc as unknown as {
              getStatus?: () => Promise<SessionStatus | undefined>;
            }
          ).getStatus;
          const currentStatus =
            typeof maybeGetStatus === 'function'
              ? await maybeGetStatus.call(doc)
              : ('unknown' as const);

          // This callback fires from a mirror subscription and can run after
          // the visible active scope ended; only restore `running` while active
          // presence is still owned locally. Out-of-turn permission prompts
          // (background continuations) clear durable `requestPermission` back to
          // `idle` while live presence follows native work.
          if (!isAsyncAskUserQuestion && !this.hasBlockingPermissionRequest(sessionId)) {
            const nextStatus = resolveStatusAfterPermission({
              hasActivePresence: this.hasSessionActivePresence(sessionId),
              status: currentStatus,
            });
            if (nextStatus === 'running') {
              await doc.setStatus(SessionStatusFactory.running());
              this.setSessionActivePresencePhase(sessionId, 'thinking');
              void this.syncLiveActivitySummary(permissionUserId, { urgent: true });
            } else if (nextStatus === 'idle') {
              await doc.setStatus(SessionStatusFactory.idle());
              void this.syncLiveActivitySummary(permissionUserId, { urgent: true });
            }
          }
        } catch (error) {
          this.logger.debug(
            `[${sessionId}] Failed to restore running status after permission resolution: ${formatErrorMessage(
              error
            )}`
          );
        }

        // A decision can finish persisting concurrently with Stop. Never release
        // an approval to the adapter once its owning turn has been stopped.
        resolve({ outcome: signal?.aborted ? { outcome: 'cancelled' } : effectiveOutcome });
        return accepted && !signal?.aborted;
      };

      // Check if outcome already exists (e.g., from a previous device). Reads the
      // exact assistant turn when its identity is available. On encrypted workspaces,
      // every history-sourced outcome must carry a valid `e2eeIntent` signed by a
      // device authorized to execute on this machine and session's local projects.
      const readStoredOutcome = async (): Promise<
        RequestPermissionResponse['outcome'] | undefined
      > => {
        const readTurnOutcome = async () => {
          const history = permissionAssistantEntryId
            ? await backend
                .readTurn(permissionAssistantEntryId)
                .then((read) => (read.state === 'ready' ? [read.turn as SessionHistoryInput] : []))
            : await backend.readHistorySelection((rows) => {
                const first = rows.findIndex((row) =>
                  row.items?.some(
                    (item) =>
                      item.type === 'tool_call' &&
                      (item.permissionRequest as { requestId?: unknown } | undefined)?.requestId ===
                        requestId
                  )
                );
                return first < 0 ? [] : [first];
              });
          return findPermissionOutcomeInHistory(history, requestId);
        };
        if (!this.workspaceDocument.isEncryptedWorkspace?.()) {
          return await readTurnOutcome();
        }
        const candidates: PermissionOutcome[] = [];
        if (backend.readPermissionResponses) {
          candidates.push(
            ...(await backend.readPermissionResponses(
              requestId,
              permissionAssistantEntryId ? { turnId: permissionAssistantEntryId } : undefined
            ))
          );
        }
        const turnOutcome = await readTurnOutcome();
        if (turnOutcome) candidates.push(turnOutcome as PermissionOutcome);
        if (!candidates.length) return undefined;
        let localProjectIds: readonly string[];
        try {
          localProjectIds = await this.resolveSessionExecutionScope(sessionId);
        } catch (error) {
          this.logger.debug(
            `[${sessionId}] Refusing encrypted permission outcome ${requestId}: execution scope unavailable (${formatErrorMessage(error)})`
          );
          return undefined;
        }
        const latestTrackedToolCall = this.findAuthenticEncryptedToolCall(
          sessionId,
          permissionAssistantEntryId,
          request.toolCall.toolCallId
        );
        if (latestTrackedToolCall) {
          recordAuthenticToolCallPrompt(latestTrackedToolCall);
        }
        if (authenticPermissionPrompts.size === 0) {
          this.logger.debug(
            `[${sessionId}] Refusing encrypted permission outcome ${requestId}: prompt binding unavailable`
          );
          return undefined;
        }
        const promptsToCheck = [...authenticPermissionPrompts.values()].reverse();
        for (const candidate of candidates) {
          let lastReason: string | undefined;
          for (const prompt of promptsToCheck) {
            const verified = await this.workspaceDocument.verifyEncryptedPermissionResponse({
              sessionId,
              requestId,
              outcome: candidate,
              prompt,
              localProjectIds,
            });
            if (verified.allowed) {
              return verified.outcome as RequestPermissionResponse['outcome'];
            }
            lastReason = verified.reason;
          }
          this.logger.debug(
            `[${sessionId}] Ignoring unverified encrypted permission outcome ${requestId}: ${lastReason}`
          );
        }
        return undefined;
      };
      let checkingHistory = false;
      let historyCheckRequested = false;
      const checkForOutcome = async () => {
        if (resolved) return;
        if (checkingHistory) {
          historyCheckRequested = true;
          return;
        }
        checkingHistory = true;
        try {
          do {
            historyCheckRequested = false;
            const outcome = await readStoredOutcome();
            if (outcome) {
              await resolveWithOutcome(outcome);
              return;
            }
          } while (historyCheckRequested);
        } catch (error) {
          this.logger.debug(
            `[${sessionId}] Failed to read permission outcome ${requestId}: ${formatErrorMessage(error)}`
          );
        } finally {
          checkingHistory = false;
        }
      };

      const wait: ActiveInteraction = {
        interaction: parsed.data,
        isAsyncElicitation: isAsyncAskUserQuestion,
        respond: async ({ outcome }) => {
          if (
            outcome.outcome === 'selected' &&
            !request.options.some((o) => o.optionId === outcome.optionId)
          )
            return false;
          if (this.workspaceDocument.isEncryptedWorkspace?.()) {
            const prompt = extractPermissionResponsePrompt(wait.interaction.toolCall);
            if (!prompt) return false;
            const verified = await this.workspaceDocument.verifyEncryptedPermissionResponse({
              sessionId,
              requestId,
              prompt,
              outcome: outcome as PermissionOutcome,
              localProjectIds: await this.resolveSessionExecutionScope(sessionId),
            });
            if (!verified.allowed) return false;
          }
          if (
            signal?.aborted ||
            this.deletedSessionIds.has(sessionId) ||
            this.pendingPermissionRequests.get(sessionId)?.get(requestId) !== wait ||
            (permissionHold && !permissionHold.isCurrentTurn())
          )
            return false;
          return resolveWithOutcome(outcome as PermissionOutcome, true, true);
        },
        hold: () => {
          if (resolved || signal?.aborted) return false;
          const pr = wait.interaction.toolCall.permissionRequest;
          const stripped = stripAskUserQuestionAutoResolveMeta(
            pr._meta as Record<string, unknown> | undefined
          );
          if (stripped !== pr._meta) {
            const nextPr = { ...pr };
            if (stripped !== undefined) {
              nextPr._meta = stripped;
            } else {
              delete nextPr._meta;
            }
            wait.interaction = {
              ...wait.interaction,
              toolCall: {
                ...wait.interaction.toolCall,
                permissionRequest: nextPr,
              },
            };
          }
          return true;
        },
        cancel: async () => {
          await resolveWithOutcome({ outcome: 'cancelled' }, true);
        },
      };
      pendingRequests.set(requestId, wait);
      this.pendingPermissionRequests.set(sessionId, pendingRequests);
      permissionHold?.beginPermissionWait(requestId);
      void this.workspaceDocument.repo
        .getDocMeta(getSessionRoomId(sessionId))
        .then((record) => {
          const meta = record?.meta as SessionMeta | undefined;
          const botId = meta?.bot?.botId ?? meta?.openedByBotId;
          if (!botId) return undefined;
          const toolTitle =
            typeof request.toolCall.title === 'string' && request.toolCall.title.trim()
              ? request.toolCall.title.trim().slice(0, 60)
              : undefined;
          const toolKind =
            typeof request.toolCall.kind === 'string' && request.toolCall.kind.trim()
              ? request.toolCall.kind.trim()
              : undefined;
          return this.botDomainCards.syncPermissionRequest({
            sessionId,
            botId,
            interactionId: requestId,
            ...(toolTitle ? { title: toolTitle } : {}),
            ...(toolKind ? { summary: `Tool: ${toolKind}` } : {}),
          });
        })
        .catch(() => {});
      const waitingStatus = isAsyncAskUserQuestion
        ? Promise.resolve()
        : (async () => {
            try {
              // The durable marker rides the same meta write as the status. Status is
              // repaired to idle by the heartbeat TTL; this is not, because an offline
              // machine mid-question is still waiting on the user.
              await doc.setStatus(SessionStatusFactory.requestPermission(), {
                awaitingUserSince: getServerNow(),
              });
              this.setSessionActivePresencePhase(sessionId, 'requestPermission');
              releasePermissionPresence =
                this.sessionActivePresence?.beginPermissionWait?.(sessionId);
            } catch (error) {
              this.logger.error(
                `[${sessionId}] Failed to mark session as waiting for permission: ${formatErrorMessage(
                  error
                )}`
              );
            }
          })();
      const permissionInboxRecordPromise = notificationService
        ? notificationService.recordPermissionRequested(notificationInput)
        : Promise.resolve();
      if (notificationService) {
        void this.runTurnCloudSideEffect(
          sessionId,
          'permission inbox record',
          () => permissionInboxRecordPromise
        );
      }

      if (notificationService) {
        // Ordinary push owns the alert. Live Activity remains a silent projection;
        // provider acceptance is not proof that the user saw a permission request.
        void this.runTurnCloudSideEffect(sessionId, 'permission notification', async () => {
          if (this.isRecipientDesktopOpen(permissionUserId)) {
            // The open Lody desktop shows the request; only the mobile push is skipped.
            this.logger.debug(`[${sessionId}] Permission push skipped: recipient desktop is open`);
            return;
          }
          const invocation = this.executionService.getActiveInvocationContext(sessionId);
          const presentation =
            invocation && invocation.requesterUserId === permissionUserId
              ? await this.buildNotificationPresentation(
                  sessionId,
                  invocation.notificationOriginTurnIds.length
                    ? invocation.notificationOriginTurnIds
                    : [invocation.sourceTurnId]
                )
              : undefined;
          if (!resolved)
            await notificationService.notifyPermissionRequested({
              ...notificationInput,
              presentation,
            });
        });
        void this.syncLiveActivitySummary(permissionUserId, { urgent: true });
      }

      this.permissionRequestStartTimes.set(requestId, Date.now());

      unsubscribe = subscribeSessionChanges(doc, () => {
        void checkForOutcome();
      });

      const checkAutomaticOutcome = async (pending: boolean) => {
        // A client decision already written to history wins over a later mode toggle.
        await checkForOutcome();
        if (resolved || isAskUserQuestionRequest) return;
        const outcome = agentClient?.getAutomaticToolPermissionOutcome(request, pending);
        if (outcome) await resolveWithOutcome(outcome, true);
      };
      if (agentClient && !isAskUserQuestionRequest) {
        let wasAutomatic =
          agentClient.getAutomaticToolPermissionOutcome(request, true) !== undefined;
        unsubscribeConfig = agentClient.subscribeConfigOptions(() => {
          const isAutomatic =
            agentClient.getAutomaticToolPermissionOutcome(request, true) !== undefined;
          const enabled = isAutomatic && !wasAutomatic;
          wasAutomatic = isAutomatic;
          // Unrelated config updates must not drain a request queued while YOLO was already on.
          if (enabled) void checkAutomaticOutcome(true);
        });
      }

      // Check immediately in case outcome was already written
      // or the config changed while history/status/notifications were being prepared.
      if (signal?.aborted) {
        onSignalAbort();
      } else {
        signal?.addEventListener('abort', onSignalAbort, { once: true });
        void checkAutomaticOutcome(false);
      }
    });
  }

  private async resolveIsolatedTitleProvider(
    meta: Pick<SessionMeta, 'agentConfigId' | 'cliType' | 'agentType'> | null | undefined,
    overrides?: {
      cliType?: IsolatedTitleLaunchOptions['cliType'];
      agentType?: IsolatedTitleLaunchOptions['agentType'];
      customAcp?: CustomAcpLaunchSpec;
      runtimeOverrides?: BuiltinRuntimeOverrides;
      env?: Record<string, string>;
      titleConfig?: TitleGenerationConfig;
    }
  ): Promise<{ ok: true; launch: IsolatedTitleLaunchOptions } | { ok: false; message: string }> {
    const provider = meta?.agentConfigId
      ? await this.workspaceDocument.getAgentConfigById(meta.agentConfigId, this.machineId)
      : null;
    if (meta?.agentConfigId && !provider) {
      return {
        ok: false,
        message: 'The session provider configuration is unavailable on this machine.',
      };
    }

    if (getMachineAgentStore(this.workspaceDocument.repo)) {
      if (!provider) return { ok: false, message: 'The session has no configured agent provider.' };
      overrides = { titleConfig: overrides?.titleConfig };
    }

    const cliType = overrides?.cliType ?? provider?.cliType ?? meta?.cliType;
    const agentType = overrides?.agentType ?? provider?.agentType ?? meta?.agentType;
    if (!cliType || !agentType) {
      return {
        ok: false,
        message: 'The session has no configured agent provider.',
      };
    }

    let managedProfile: ResolvedManagedProfile | undefined;
    if (provider) {
      try {
        managedProfile = await resolveProfileForProvider(
          { workspaceId: this.workspaceId, machineId: this.machineId },
          provider
        );
      } catch (error) {
        if (error instanceof MissingBoundAccountProfileError) {
          return { ok: false, message: error.message };
        }
        throw error;
      }
    }

    return {
      ok: true,
      launch: {
        agentConfigId: provider?.id,
        magpieGatewayUrl: provider?.magpieGatewayUrl,
        managedProfile: managedProfile ? toProfileExecution(managedProfile) : undefined,
        cliType,
        agentType,
        customAcp: overrides?.customAcp ?? provider?.customAcp,
        runtimeOverrides: overrides?.runtimeOverrides ?? provider?.runtimeOverrides,
        env: overrides?.env ?? provider?.env,
        userExplicitEnv: overrides?.env ?? provider?.env,
        titleConfig: overrides?.titleConfig ?? provider?.titleGeneration,
      },
    };
  }

  /**
   * Stores a session title pushed by the agent via ACP session_info_update
   * Builtin Claude skips the isolated local generator, so the pushed title is
   * its only generated source. Never overwrites a user-set title; the conditional
   * write guards against renames racing in via sync.
   */
  private async maybeStoreAgentSessionTitle(sessionId: SessionId, title: string): Promise<void> {
    if (sessionId.startsWith('ps1_')) return;
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const sanitized = sanitizeTitle(sanitizeLodyInternalInstructions(title));
      if (!sanitized) {
        return;
      }
      const meta = await sessionDoc.getMetaState();
      if (meta?.title?.trim() === sanitized) {
        return;
      }
      const applied = await sessionDoc.setTitleIfSourceIn(sanitized, 'generated', [
        'draft',
        'generated',
      ]);
      if (applied) {
        this.logger.debug(`[${sessionId}] Session title updated from agent: ${sanitized}`);
      }
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to store agent-provided session title: ${formatErrorMessage(error)}`
      );
    }
  }

  /**
   * Persists runtime and host-control warnings as system notices, keeping titles
   * and replay prompts free of diagnostic text. Ordinary runtime warnings dedupe
   * by message; a supplied notice identity upserts an exact turn/phase diagnostic
   * so a later turn can still report the same error. A machine condition is told
   * in one conversation only: Settings keeps showing a missing sandbox, and a daemon restart
   * tells it again.
   */
  private async recordAgentWarning(
    sessionId: SessionId,
    warning: AgentSessionWarning,
    options?: { noticeId: string }
  ): Promise<void> {
    const condition = warning.machineCondition ? `${warning.source}\0${warning.message}` : null;
    if (condition && this.toldMachineConditions.has(condition)) {
      this.logger.debug(`[${sessionId}] Machine condition already told: ${warning.message}`);
      return;
    }
    if (condition) this.toldMachineConditions.add(condition);
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      // Order the notice after the user turn that triggered it (RPC fast-path turns).
      await this.awaitTurnHistoryGate(sessionId);
      type SessionHistoryItemInput = NonNullable<SessionHistoryInput['items']>[number];
      const noticeItem: SessionHistoryItemInput = {
        type: 'system_notice',
        text: undefined,
        name: 'agent_warning',
        meta: {
          message: warning.message,
          ...(warning.source ? { source: warning.source } : {}),
          ...(warning.branch ? { branch: warning.branch } : {}),
          ...(warning.machineCondition ? { machineCondition: true } : {}),
        },
      };
      const systemNotice: SessionHistoryInput = {
        id: options?.noticeId ?? `agent-warning-${uuidV4()}`,
        role: 'system',
        timestamp: new Date(getServerNow()).toISOString(),
        read: undefined,
        userId: undefined,
        fileDiff: [],
        items: [noticeItem],
      };
      const backend = await this.getSessionBackend(sessionDoc);
      if (options?.noticeId) {
        // Stop failures are per turn: the same error on a later turn must remain visible.
        await backend.applyHistoryAction({ kind: 'upsert-turn', turn: systemNotice });
        return;
      }
      await backend.applyHistoryAction({
        kind: 'agent-warning',
        turn: systemNotice,
        message: warning.message,
      });
    } catch (error) {
      if (condition) this.toldMachineConditions.delete(condition);
      this.logger.debug(
        `[${sessionId}] Failed to record agent warning: ${formatErrorMessage(error)}`
      );
    }
  }

  private async maybeGenerateAndStoreSessionTitle(
    sessionId: SessionId,
    cliType: AgentConfigCliType,
    agentType: string,
    taskPrompt: string,
    env?: Record<string, string>,
    customAcp?: CustomAcpLaunchSpec,
    runtimeOverrides?: BuiltinRuntimeOverrides,
    titleConfig?: TitleGenerationConfig
  ): Promise<void> {
    if (sessionId.startsWith('ps1_')) return;
    // Builtin Claude and Grok generate their own titles and publish them
    // as session_info_update; the isolated agent would only duplicate that work.
    if (acpOwnsSessionTitleGeneration(cliType, agentType, runtimeOverrides)) {
      return;
    }
    const existingGeneration = this.titleGenerationInFlight.get(sessionId);
    if (existingGeneration) {
      try {
        await existingGeneration;
      } catch (error) {
        this.logger.debug(
          `[${sessionId}] Existing session title generation failed: ${formatErrorMessage(error)}`
        );
      }
      return;
    }

    const generation = (async (): Promise<string | null> => {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const meta = await sessionDoc.getMetaState();
      const existingTitle = meta?.title?.trim();
      const canOverwriteExistingTitle = meta?.titleSource === 'draft';
      if (existingTitle && !canOverwriteExistingTitle) {
        this.logger.debug(
          `[${sessionId}] Skipping session title generation because title already set: ${existingTitle}`
        );
        return meta?.titleSource === 'generated' ? existingTitle : null;
      }

      this.logger.debug(`[${sessionId}] Generating session title because title is missing`);
      const resolvedProvider = await this.resolveIsolatedTitleProvider(meta, {
        cliType,
        agentType,
        customAcp,
        runtimeOverrides,
        env,
        titleConfig,
      });
      if (!resolvedProvider.ok) {
        this.logger.debug(
          `[${sessionId}] Skipping session title generation: ${resolvedProvider.message}`
        );
        return null;
      }
      const title = await generateTitleIsolated({
        ...resolvedProvider.launch,
        taskPrompt,
        logger: this.logger,
      });
      if (!title) {
        this.logger.debug(`[${sessionId}] Session title generation returned empty result`);
        return null;
      }
      // Conditional write: a title may have landed while generation was in flight
      // (agent-pushed title, user rename); only a draft may still be replaced.
      const applied = await sessionDoc.setTitleIfSourceIn(title, 'generated', ['draft']);
      if (!applied) {
        this.logger.debug(
          `[${sessionId}] Skipping generated title because title changed while generation was in flight`
        );
      } else {
        this.logger.debug(`[${sessionId}] Session title stored in metadata: ${title}`);
      }
      // The generated value is still safe to reuse for a branch name even when a
      // concurrent user rename prevented it from being written as the session title.
      return title;
    })();
    this.titleGenerationInFlight.set(sessionId, generation);
    try {
      await generation;
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Failed to generate/store session title: ${formatErrorMessage(error)}`
      );
    } finally {
      if (this.titleGenerationInFlight.get(sessionId) === generation) {
        this.titleGenerationInFlight.delete(sessionId);
      }
    }
  }

  async startSessionDispatchWatcher(): Promise<void> {
    await this.sessionDispatchWatcher.start();
    this.operationCoordinator.start();
    this.botRuntime?.start();
  }

  startMachineRpcServer(): void {
    if (!this.machineRpcServer) {
      this.logger.debug(
        'Loro Streams machine RPC request listener not started: server unavailable'
      );
      return;
    }
    this.startMachineRpcServerAttempt();
  }

  async activateRemoteServices(): Promise<void> {
    this.machineAccessRegistrationEnabled = true;
    this.startMachineRpcServer();
    await this.attemptMachineAccessRegistration();
  }

  private startMachineRpcServerAttempt(): void {
    if (
      this.cleanedUp ||
      !this.machineRpcServer ||
      this.machineRpcServerStarted ||
      this.machineRpcServerStartPromise ||
      this.machineRpcServerRetryTimer
    ) {
      return;
    }

    const server = this.machineRpcServer;
    const tokenProvider = this.machineRpcTokenProvider;
    if (!tokenProvider) {
      this.logger.error('Loro Streams machine RPC server has no platform token provider');
      return;
    }

    const attempt = this.machineRpcServerStartAttempt + 1;
    const startedAt = Date.now();
    const startPromise = prepareCliStreamsGatewayBaseUrl(tokenProvider)
      .then(async (gatewayBaseUrl) => {
        this.machineRpcGatewayBaseUrl = gatewayBaseUrl;
        if (!this.cleanedUp) {
          await server.start();
        }
      })
      .then(() => {
        if (this.cleanedUp) {
          return;
        }
        this.machineRpcServerStarted = true;
        this.machineRpcServerStartAttempt = 0;
        this.logger.debug(
          `[startup] Machine RPC listener ready durationMs=${Date.now() - startedAt} attempt=${attempt}`
        );
      })
      .catch((error: unknown) => {
        if (this.cleanedUp) {
          return;
        }
        this.machineRpcServerStartAttempt = attempt;
        const delayMs = Math.min(1_000 * 2 ** Math.min(attempt - 1, 5), 30_000);
        this.logger.warn(
          `[startup] Machine RPC listener start failed durationMs=${
            Date.now() - startedAt
          } attempt=${attempt}; retrying in ${delayMs}ms: ${formatErrorMessage(error)}`
        );
        this.machineRpcServerRetryTimer = setTimeout(() => {
          this.machineRpcServerRetryTimer = null;
          this.startMachineRpcServerAttempt();
        }, delayMs);
        this.machineRpcServerRetryTimer.unref?.();
      })
      .finally(() => {
        if (this.machineRpcServerStartPromise === startPromise) {
          this.machineRpcServerStartPromise = null;
        }
      });
    this.machineRpcServerStartPromise = startPromise;
  }

  private toLocalProjectControlError(
    type: LocalProjectControlRequest['type'],
    error: LocalProjectControlErrorCode,
    message: string,
    data?: unknown
  ): LocalProjectControlResponse {
    return {
      ok: false,
      type,
      error,
      message,
      data,
    };
  }

  private async dispatchOwnerOnlyLocalProjectControlViaRpc(
    request: LocalProjectOwnerOnlyRpcRequest
  ): Promise<LocalProjectControlResponse> {
    const requestType = request.type;
    if (request.machineId !== this.machineId) {
      return this.toLocalProjectControlError(
        requestType,
        'machine_mismatch',
        `Machine mismatch: expected ${this.machineId}`
      );
    }

    try {
      if (request.type === 'local-project/list-roots') {
        return {
          ok: true,
          type: 'local-project/list-roots',
          result: await this.localProjectControlService.listBrowseRoots(),
        };
      }

      if (request.type === 'local-project/browse-dir') {
        return {
          ok: true,
          type: 'local-project/browse-dir',
          result: await this.localProjectControlService.browseDirectory({
            absolutePath: request.absolutePath,
            showHidden: request.showHidden,
            limit: request.limit,
            cursor: request.cursor,
            registeredProjects: await this.listRegisteredLocalProjectRootPathsForCurrentWorkspace(),
          }),
        };
      }

      if (request.type === 'local-project/create-directory') {
        if (request.workspaceId !== this.workspaceId) {
          return this.toLocalProjectControlError(
            requestType,
            'workspace_not_found',
            'Workspace mismatch.'
          );
        }
        return {
          ok: true,
          type: request.type,
          result: await this.localProjectControlService.createDirectory(
            request.parentPath,
            request.name
          ),
        };
      }

      if (request.type === 'local-project/prepare-add') {
        if (request.workspaceId !== this.workspaceId) {
          return this.toLocalProjectControlError(
            requestType,
            'workspace_not_found',
            `Workspace mismatch: expected ${this.workspaceId}`
          );
        }
        const preparedProject = this.localProjectControlService.prepareProject(request.rootPath);
        const existingProject = await resolveWorkspaceLocalProjectWithSyncOnMiss(
          this.workspaceDocument.repo,
          this.workspaceId,
          this.machineId,
          preparedProject.localProjectId,
          {
            requestSync: () =>
              this.workspaceDocument.syncMachineFlockDoc(this.machineId, {
                reason: 'local-project-prepare-add-resolve',
                timeoutMs: readTimeoutEnv('LODY_LOCAL_PROJECT_RESOLVE_SYNC_TIMEOUT_MS', 1_500),
              }),
          }
        );
        return {
          ok: true,
          type: 'local-project/prepare-add',
          result: {
            localProjectId: preparedProject.localProjectId,
            name: existingProject?.name ?? preparedProject.name,
            rootPath: existingProject?.rootPath ?? preparedProject.rootPath,
            alreadyRegistered: existingProject !== null,
            ...(request.inspect
              ? {
                  inspection: await worktreeGitLegacy.probeLocalProjectMember(
                    preparedProject.rootPath
                  ),
                }
              : {}),
          },
        };
      }

      const addedProject = this.localProjectControlService.prepareProject(request.rootPath);
      const stored = await this.upsertLocalProjectMetaInCurrentWorkspace(
        {
          localProjectId: addedProject.localProjectId,
          name: addedProject.name,
          rootPath: addedProject.rootPath,
        },
        request.name
      );

      return {
        ok: true,
        type: 'local-project/add',
        result: {
          localProjectId: addedProject.localProjectId,
          name: stored.name,
          rootPath: addedProject.rootPath,
          workspaceIds: [this.workspaceId],
        },
      };
    } catch (error) {
      return this.toLocalProjectControlError(
        requestType,
        error instanceof LocalProjectCreateDirectoryError ? error.code : 'execution_failed',
        formatErrorMessage(error)
      );
    }
  }

  private async listRegisteredLocalProjectsWithRootPaths(): Promise<
    Array<{ localProjectId: LocalProjectId; name: string; rootPath: string }>
  > {
    const projects = await readMachineLocalProjects(
      this.workspaceDocument.repo,
      this.workspaceId,
      this.machineId
    );
    const result: Array<{ localProjectId: LocalProjectId; name: string; rootPath: string }> = [];
    for (const [localProjectId, project] of Object.entries(projects)) {
      // Legacy machine meta is not validated on read, so a row can omit rootPath.
      const rootPath = (project as { rootPath?: unknown } | undefined)?.rootPath;
      if (typeof rootPath !== 'string' || !rootPath.trim()) continue;
      const rawName = (project as { name?: unknown } | undefined)?.name;
      const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : localProjectId;
      result.push({
        localProjectId: localProjectId as LocalProjectId,
        name,
        rootPath: rootPath.trim(),
      });
    }
    return result;
  }

  private async listRegisteredLocalProjectsForGitHostDiscovery(): Promise<
    Array<{ name: string; rootPath: string }>
  > {
    return (await this.listRegisteredLocalProjectsWithRootPaths()).map(({ name, rootPath }) => ({
      name,
      rootPath,
    }));
  }

  private async listRegisteredLocalProjectRootPathsForCurrentWorkspace(): Promise<
    Record<LocalProjectId, string>
  > {
    const rootPaths: Record<string, string> = {};
    for (const {
      localProjectId,
      rootPath,
    } of await this.listRegisteredLocalProjectsWithRootPaths()) {
      rootPaths[localProjectId] = rootPath;
    }
    return rootPaths as Record<LocalProjectId, string>;
  }

  private async upsertLocalProjectMetaInCurrentWorkspace(
    entry: { localProjectId: LocalProjectId; name: string; rootPath: string },
    requestedName?: string
  ): Promise<{ name: string }> {
    const existing = await readMachineLocalProjects(
      this.workspaceDocument.repo,
      this.workspaceId,
      this.machineId
    );
    const previous = existing[entry.localProjectId];
    const nowMs = getServerNow();

    return await upsertMachineLocalProject(
      this.workspaceDocument.repo,
      this.workspaceId,
      this.machineId,
      {
        ...(previous ?? {}),
        id: entry.localProjectId,
        name: previous?.name ?? entry.name,
        rootPath: entry.rootPath,
        createdAtMs: previous?.createdAtMs ?? nowMs,
        lastOpenedAtMs: nowMs,
      },
      nowMs,
      {
        sync: this.workspaceDocument,
        reason: 'local-project-add',
        refreshGitHubRemote: true,
        standaloneVisible: true,
        name: requestedName,
      }
    );
  }

  /**
   * Shared async authorization for local-project RPC dispatch: confirm the CLI
   * token may act for the requesting user on this project, then resolve its root
   * path. Returns either the resolved root or a ready-to-send error response so
   * the file and history dispatchers stay in lockstep on access/not-found errors.
   */
  private async authorizeLocalProjectRoot(args: {
    requestType: LocalProjectControlRequest['type'];
    requesterUserId: string;
    localProjectId: LocalProjectId;
  }): Promise<
    { ok: true; rootPath: string } | { ok: false; response: LocalProjectControlResponse }
  > {
    const access = await this.verifyRequesterMachineAccess({
      workspaceId: this.workspaceId,
      machineId: this.machineId,
      requesterUserId: args.requesterUserId,
      localProjectId: args.localProjectId,
    });
    if (!access.allowed) {
      return {
        ok: false,
        response: this.toLocalProjectControlError(
          args.requestType,
          'access_denied',
          `Machine access denied: ${access.reason}`
        ),
      };
    }

    // Encrypted control acts only on a root that hashes to the requested project ID.
    const rootPath = this.encryptedQueryServer
      ? await this.resolveLocalProjectRootForRpc(args.localProjectId, 'local-project-control')
      : await resolveWorkspaceLocalProjectRootPath(
          this.workspaceDocument.repo,
          this.workspaceId,
          this.machineId,
          args.localProjectId
        );
    if (!rootPath) {
      return {
        ok: false,
        response: this.toLocalProjectControlError(
          args.requestType,
          'local_project_not_found',
          `Local project not found in workspace: ${args.localProjectId}`
        ),
      };
    }

    return { ok: true, rootPath };
  }

  /**
   * Shared synchronous prechecks for the file + global-skills RPC dispatchers:
   * machine, workspace, then requesterUserId, in that precedence order. Returns
   * the validated requester id or a ready-to-return error response. (History /
   * setup requests use `precheckLocalProjectHistoryRequest`, which interleaves a
   * request-type check and so keeps its own order.)
   */
  private precheckLocalProjectControlRequester(
    request: LocalProjectFileRpcRequest | LocalProjectGlobalSkillsRpcRequest,
    missingRequesterMessage: string
  ): { ok: true; requesterUserId: string } | { ok: false; response: LocalProjectControlResponse } {
    const requestType = request.type;
    if (request.machineId !== this.machineId) {
      return {
        ok: false,
        response: this.toLocalProjectControlError(
          requestType,
          'machine_mismatch',
          `Machine mismatch: expected ${this.machineId}`
        ),
      };
    }

    if (request.workspaceId !== this.workspaceId) {
      return {
        ok: false,
        response: this.toLocalProjectControlError(
          requestType,
          'workspace_not_found',
          `Workspace mismatch: expected ${this.workspaceId}`
        ),
      };
    }

    const requesterUserId = request.requestedByUserId?.trim();
    if (!requesterUserId) {
      return {
        ok: false,
        response: this.toLocalProjectControlError(
          requestType,
          'invalid_request',
          missingRequesterMessage
        ),
      };
    }

    return { ok: true, requesterUserId };
  }

  private async dispatchLocalProjectFileControlViaRpc(
    request: LocalProjectFileRpcRequest
  ): Promise<LocalProjectControlResponse> {
    const requestType = request.type;
    const precheck = this.precheckLocalProjectControlRequester(
      request,
      'Local project file requests require requestedByUserId'
    );
    if (!precheck.ok) {
      return precheck.response;
    }
    const { requesterUserId } = precheck;

    try {
      const authorized = await this.authorizeLocalProjectRoot({
        requestType,
        requesterUserId,
        localProjectId: request.localProjectId,
      });
      if (!authorized.ok) {
        return authorized.response;
      }
      const { rootPath } = authorized;

      if (request.type === 'local-project/list-files') {
        return {
          ok: true,
          type: 'local-project/list-files',
          result: await this.localProjectControlService.listProjectFiles(rootPath, {
            maxFiles: request.maxFiles,
          }),
        };
      }

      if (request.type === 'local-project/search-files') {
        return {
          ok: true,
          type: 'local-project/search-files',
          result: await this.localProjectControlService.searchProjectFiles(rootPath, {
            query: request.query,
            limit: request.limit,
          }),
        };
      }

      if (request.type === 'local-project/list-dir') {
        return {
          ok: true,
          type: 'local-project/list-dir',
          result: await this.localProjectControlService.listProjectDirectory(
            rootPath,
            request.relativePath,
            { limit: request.limit }
          ),
        };
      }

      if (request.type === 'local-project/list-skills') {
        return {
          ok: true,
          type: 'local-project/list-skills',
          result: await this.localProjectControlService.listProjectSkills(
            rootPath,
            request.skillDirs,
            {
              knownFingerprint: request.knownFingerprint,
              includeDisplayNames: request.includeDisplayNames,
            }
          ),
        };
      }

      return {
        ok: true,
        type: 'local-project/read-file',
        result: await this.localProjectControlService.readProjectFileAsync(
          rootPath,
          request.relativePath,
          {
            maxBytes: request.maxBytes,
            remoteEntitlement: this.canDownloadLargeFiles,
          }
        ),
      };
    } catch (error) {
      return this.toLocalProjectControlError(
        requestType,
        'execution_failed',
        formatErrorMessage(error)
      );
    }
  }

  private async dispatchLocalProjectGlobalSkillsControlViaRpc(
    request: LocalProjectGlobalSkillsRpcRequest
  ): Promise<LocalProjectControlResponse> {
    const requestType = request.type;
    const precheck = this.precheckLocalProjectControlRequester(
      request,
      'Global skill requests require requestedByUserId'
    );
    if (!precheck.ok) {
      return precheck.response;
    }
    const { requesterUserId } = precheck;

    try {
      const access = await this.verifyRequesterMachineAccess({
        workspaceId: this.workspaceId,
        machineId: this.machineId,
        requesterUserId,
      });
      if (!access.allowed) {
        return this.toLocalProjectControlError(
          requestType,
          'access_denied',
          `Machine access denied: ${access.reason}`
        );
      }

      const native = await this.localProjectControlService.listGlobalSkills({
        magpieGatewayUrl: request.magpieGatewayUrl,
        includeDisplayNames: request.includeDisplayNames,
      });
      const workflow = (await this.workspaceDocument.workflowSkills()).map((group) =>
        skillGroupForClient(group, request.includeDisplayNames)
      );
      const contentFingerprint = crypto
        .createHash('sha256')
        .update(JSON.stringify([native.contentFingerprint, workflow]))
        .digest('hex');
      const unchanged = request.knownFingerprint === contentFingerprint;
      return {
        ok: true,
        type: 'local-project/list-global-skills',
        result: {
          groups: unchanged ? [] : [...native.groups, ...workflow],
          contentFingerprint,
          ...(unchanged ? { unchanged: true } : {}),
        },
      };
    } catch (error) {
      return this.toLocalProjectControlError(
        requestType,
        'execution_failed',
        formatErrorMessage(error)
      );
    }
  }

  private async dispatchLocalProjectControlViaRpc(
    message: LocalProjectControlRequest
  ): Promise<LocalProjectControlResponse> {
    const requestType = message.type;
    if (isLocalProjectOwnerOnlyRpcRequest(message)) {
      return await this.dispatchOwnerOnlyLocalProjectControlViaRpc(message);
    }

    if (isLocalProjectFileRpcRequest(message)) {
      return await this.dispatchLocalProjectFileControlViaRpc(message);
    }

    if (isLocalProjectGlobalSkillsRpcRequest(message)) {
      return await this.dispatchLocalProjectGlobalSkillsControlViaRpc(message);
    }

    const precheck = precheckLocalProjectHistoryRequest({
      request: message,
      expectedMachineId: this.machineId,
      expectedWorkspaceId: this.workspaceId,
    });
    if (!precheck.ok) {
      return this.toLocalProjectControlError(requestType, precheck.error, precheck.message);
    }
    const { requesterUserId, request } = precheck;

    try {
      const authorized = await this.authorizeLocalProjectRoot({
        requestType,
        requesterUserId,
        localProjectId: request.localProjectId,
      });
      if (!authorized.ok) {
        return authorized.response;
      }
      const { rootPath } = authorized;

      if (request.type === 'local-project/removal-preflight') {
        const sessions = (await listAliveSessionMetas(this.workspaceDocument)).map(
          ({ meta }) => meta
        );
        return {
          ok: true,
          type: 'local-project/removal-preflight',
          result: await preflightLocalProjectWorktreeRemoval({
            machineId: this.machineId,
            localProjectId: request.localProjectId,
            originalRootPath: rootPath,
            sessions,
            logger: this.logger,
          }),
        };
      }

      if (isLocalProjectWorktreeConfigRequest(request)) {
        return await handleLocalProjectWorktreeConfigRequest(request);
      }

      const service = new LocalProjectHistorySyncService(
        this.workspaceDocument,
        this.logger,
        {
          workspaceId: this.workspaceId,
          machineId: this.machineId,
          userId: this.userId,
        },
        request.provider
      );

      if (request.type === 'local-project/sync-history') {
        const result = await service.syncLocalProject({
          localProjectId: request.localProjectId,
          rootPath,
        });
        return {
          ok: true,
          type: 'local-project/sync-history',
          result,
        };
      }

      if (request.type === 'local-project/import-history') {
        const result = await service.importLocalProjectSessions({
          localProjectId: request.localProjectId,
          rootPath,
          acpSessionIds: request.acpSessionIds,
        });
        return {
          ok: true,
          type: 'local-project/import-history',
          result,
        };
      }

      const result = await service.resolveHistoryConflict({
        localProjectId: request.localProjectId,
        rootPath,
        sessionId: request.sessionId,
        acpSessionId: request.acpSessionId,
      });
      return {
        ok: true,
        type: 'local-project/resolve-history-conflict',
        result,
      };
    } catch (error) {
      return this.toLocalProjectControlError(
        requestType,
        'execution_failed',
        formatErrorMessage(error)
      );
    }
  }

  cancelPendingPermissionRequests(): void {
    this.permissionRequestStartTimes.clear();
    this.pendingPermissionRequests.clear();
    this.authenticToolCallsBySession?.clear();
  }

  /**
   * Release parked observers before the processor drains; shared writes keep their owner.
   */
  cancelPendingHistorySubscriptions(): void {
    this.historySubscriptionAbort.abort();
    this.cancelledHistorySubscriptions.clear();
  }

  inspectClientLoss() {
    const watcher = this.sessionDispatchWatcher.inspectClientLoss();
    const execution = this.executionService.inspectClientLoss();
    return {
      watcherStopped: watcher.stopped,
      watcherChecks: watcher.pending,
      executionTurns: execution.turns,
      executionBookkeeping: execution.bookkeeping,
    };
  }

  /** Stop intake synchronously after the daemon-wide idle check wins. */
  stopNewIdentityRestoreDispatch(): void {
    this.executionService.stopNewIdentityRestoreExecutions();
    this.sessionDispatchWatcher.stop();
    void this.botRuntime
      .stop()
      .catch((cause) =>
        this.logger.warn('Identity restore retains Bot runtime shutdown for cleanup', cause)
      );
    void this.operationCoordinator
      .stop()
      .catch((cause) =>
        this.logger.warn('Identity restore retains Inbox shutdown for cleanup', cause)
      );
  }

  /** Flush pending ACP updates and tear down session resources. */
  async prepareForShutdown(): Promise<void> {
    this.acpInteractionStopping = true;
    this.agentConfigExchanges?.close();
    await (await this.acpInteractionOwner)?.close();
    this.sessionDispatchWatcher.stop();
    await this.botRuntime.stop();
    this.executionService.stopCompletionPublication();
    void this.operationCoordinator
      .recoverStop()
      .catch((cause) => this.logger.warn('Inbox shutdown incomplete', cause));
    await this.executionService.waitForInboxReleases();
  }

  async cleanup(): Promise<void> {
    this.acpInteractionStopping = true;
    this.agentConfigExchanges?.close();
    await (await this.acpInteractionOwner)?.close();
    await this.botRuntime.stop();
    this.executionService.stopCompletionPublication();
    const inboxShutdown = this.operationCoordinator.recoverStop();
    void inboxShutdown.catch((cause) =>
      this.logger.error('Inbox shutdown retains resources', cause)
    );
    this.cancelPendingHistorySubscriptions();
    this.pluginTurnEvents.close();
    this.historyOwnerAbort.abort();
    await Promise.all([
      this.iosSimulatorService.closeAll(),
      this.androidEmulatorService.closeAll(),
    ]);
    this.logger.debug('Cleaning up message handler resources');
    this.cleanedUp = true;
    this.liveActivitySyncCoordinator.dispose();
    this.sessionActivePresence.native.retire();
    this.cancelAllCodeCollabTurnRetryTimers();
    this.pauseMachineAccessRegistration();
    if (this.machineRpcServerRetryTimer) {
      clearTimeout(this.machineRpcServerRetryTimer);
      this.machineRpcServerRetryTimer = null;
    }
    this.machineRpcServerStarted = false;
    // Stop scheduling/retrying local-file backfill; in-flight uploads finish but
    // no new attempts start. Pending blobs are recovered on next startup scan.
    this.sessionFileBackfillStopped = true;
    this.remoteBackfillAbort?.abort();
    await Promise.allSettled(this.localImageBackfills.values());
    this.cancelPendingPermissionRequests();
    this.machineRpcServer?.stop();
    this.machineRpcResponseDispatcher?.stop();
    this.machineRpcResponseDispatcher = null;
    this.encryptedQueryServer?.stop();
    this.sessionDispatchWatcher.stop();
    this.diffBlobReader?.dispose();
    this.collabReads?.dispose();
    this.codeCollabV2Service.dispose();
    for (const handle of this.sessionLifecycleWatchHandles) handle.unsubscribe();
    this.sessionLifecycleWatchHandles = [];
    if (this.worktreeGcTimer) {
      clearInterval(this.worktreeGcTimer);
      this.worktreeGcTimer = null;
    }
    this.detachWorktreeGcSyncListener?.();
    this.detachWorktreeGcSyncListener = null;
    this.detachUsageOnlineFlushListener?.();
    this.detachUsageOnlineFlushListener = null;
    this.machineFlockCommandWatcher.stop();
    this.providerSetupManager.stop();
    // Terminating sessions is the producer barrier: agent callbacks may still
    // enqueue their final ACP notifications while termination is in progress,
    // but none can arrive after this await. Keep the document manager open so
    // those callbacks can be flushed below.
    await this.sessionManager.cleanUp({ keepWorkspaceDocumentOpen: true });
    // Turn finalizers can still write history/evidence after producers stop.
    // Keep every store open until their leases and monitoring actually release.
    await this.sessionActivePresence.close();
    await inboxShutdown;
    await this.flushAllACPUpdates();
    const inFlightPromises = this.store
      .sessionIds()
      .map((id) => this.store.get(id).acpFlushInFlight)
      .filter((p): p is Promise<void> => p !== null);
    await Promise.all(inFlightPromises);
    await this.drainCodeCollabTurnPersistenceForCleanup();
    await this.flushWorkspaceUsageForCleanup();
    const cleanupErrors: unknown[] = [];
    for (const close of [
      async () => await this.diffBlobStoreReader?.close(),
      async () => await this.codeCollabV2DiffStore.close(),
      async () =>
        await this.previewService.closeAllActiveTunnelsForCleanup('Message handler cleanup'),
      async () => await this.sessionManager.cleanUp(),
    ]) {
      try {
        await close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length)
      throw new AggregateError(cleanupErrors, 'Message handler cleanup failed.');
  }

  private async buildNotificationPresentation(
    sessionId: SessionId,
    originTurnIds: readonly string[],
    assistantTurnId?: string
  ): Promise<NotificationPresentation | undefined> {
    // Read exact originating inputs and the completed assistant entry, never all history.
    // Mixed/large batches fall back to the conversation name.
    try {
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const meta = await sessionDoc.getMetaState();
      if (!meta) return undefined;
      const backend = await this.getSessionBackend(sessionDoc);
      const inputs: { id: string; scheduleRun?: unknown }[] = [];
      if (originTurnIds.length <= 32) {
        for (const id of originTurnIds) {
          const read = await backend.history.readTurn(id);
          inputs.push(read.state === 'ready' ? read.turn : { id });
        }
      }
      let projectName: string | undefined;
      if (meta.project?.kind === 'local') {
        try {
          projectName = (
            await resolveWorkspaceLocalProject(
              this.workspaceDocument.repo,
              this.workspaceId,
              meta.machineId,
              meta.project.localProjectId
            )
          )?.name;
        } catch {
          /* The repository name remains a useful fallback. */
        }
      }
      let reply: SessionTurn | undefined;
      if (assistantTurnId) {
        try {
          const read = await backend.history.readTurn(assistantTurnId);
          if (read.state === 'ready') reply = read.turn;
        } catch {
          // An unavailable reply must not discard the existing display context.
        }
      }
      return resolveNotificationPresentation(meta, inputs, {
        localProjectName: projectName,
        reply,
      });
    } catch {
      return undefined;
    }
  }

  private async notifyTurnOutcome(
    sessionId: SessionId,
    userId: string,
    occurrenceId: string,
    outcome: TerminalOutcome,
    presentation?: NotificationPresentation
  ): Promise<void> {
    if (sessionId.startsWith('ps1_') || !this.notificationService) {
      return;
    }
    const notificationService = this.notificationService;
    await this.runTurnCloudSideEffect(sessionId, 'turn outcome notification', async () => {
      if (this.isRecipientDesktopOpen(userId)) {
        // The user has a Lody desktop open: the desktop channel is enough. Only the
        // mobile push is skipped; the silent Live Activity summary stays current.
        this.logger.debug(`[${sessionId}] Mobile push skipped: recipient desktop is open`);
        await this.syncLiveActivitySummary(userId);
        return;
      }
      const sessionDoc = await this.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const meta = await sessionDoc.getMetaState();
      const workspaceSlug = this.workspaceSlug?.trim() || this.workspaceId;
      await notificationService.notifySessionCompleted({
        sessionId,
        occurrenceId,
        outcome,
        presentation,
        sessionTitle: meta?.title,
        pullRequests: resolveSessionPullRequests(meta),
        workspaceId: this.workspaceId,
        workspaceSlug,
        userId,
      });
      await this.syncLiveActivitySummary(userId);
    });
  }

  /**
   * True only on positive evidence: a fresh `desktop-foreground` presence entry
   * (published while a Lody desktop app is open and awake) for the recipient in a
   * hosted workspace. Unjoined rooms, read failures and stale entries answer
   * false, so the mobile push is sent as before.
   */
  private isRecipientDesktopOpen(userId: string): boolean {
    try {
      const snapshots = this.readHostedPresenceStates?.() ?? [
        this.workspaceDocument.getPresenceStates() ?? {},
      ];
      return hasFreshDesktopForegroundPresence(snapshots, userId, getServerNow());
    } catch (error) {
      reportIfWasmFault(error);
      this.logger.debug(`Desktop foreground presence read failed: ${formatErrorMessage(error)}`);
      return false;
    }
  }

  private resolveLiveActivitySessionStatuses(
    sessionMetas: readonly SessionMeta[],
    nowMs: number
  ): ReadonlyMap<string, SessionStatus> {
    const freshPresenceBySession = new Map<string, SessionStatus>();
    try {
      const states = this.workspaceDocument.getPresenceStates?.() ?? {};
      for (const state of Object.values(states)) {
        if (state.kind !== 'session') continue;
        if (!isFreshLodyPresenceState(state, nowMs)) continue;
        freshPresenceBySession.set(state.sessionId, state.status);
      }
    } catch (error) {
      reportIfWasmFault(error);
    }

    const liveStatuses = new Map<string, SessionStatus>();
    for (const meta of sessionMetas) {
      if (meta.status?.type === 'idle') continue;
      if (this.hasBlockingPermissionRequest(meta.id)) {
        liveStatuses.set(meta.id, SessionStatusFactory.requestPermission());
        continue;
      }
      const presenceStatus = freshPresenceBySession.get(meta.id);
      const hasActivePresence = this.hasSessionActivePresence(meta.id) || presenceStatus != null;
      const isHeartbeatActive = isSessionActiveWithHeartbeat(meta.status, meta.lastRunningSeen);
      if (!hasActivePresence && !isHeartbeatActive) continue;
      if (meta.status?.type === 'requestPermission') {
        liveStatuses.set(meta.id, SessionStatusFactory.requestPermission());
      } else if (meta.status != null) {
        liveStatuses.set(meta.id, meta.status);
      } else if (presenceStatus != null) {
        liveStatuses.set(meta.id, presenceStatus);
      }
    }
    return liveStatuses;
  }

  private async buildLiveActivitySummary(
    userId: string,
    previousItems: readonly LiveActivityConversationItem[] = []
  ): Promise<LiveActivitySummary> {
    const sessionMetas = (
      await Promise.all(
        [...this.workspaceDocument.sessions.values()].map(async (sessionDoc) => {
          try {
            return await sessionDoc.getMetaState();
          } catch {
            return undefined;
          }
        })
      )
    ).filter((meta): meta is SessionMeta => meta !== undefined);
    const nowMs = getServerNow();
    const liveSessionStatuses = this.resolveLiveActivitySessionStatuses(sessionMetas, nowMs);
    const items = buildLiveActivityConversationItems({
      sessions: sessionMetas,
      currentUserId: userId,
      defaultTitle: 'New Task',
      statusLabels: {
        permission: 'Permission',
        question: 'Question',
        running: 'Running',
        unread: 'Completed',
      },
      formatUpdatedAt: (updatedAt) => formatLiveActivityUpdatedAt(updatedAt, nowMs),
      maxItems: 4,
      liveSessionStatuses,
      previousItems,
    });
    const statusCounts = countLiveActivityConversationStatuses({
      sessions: sessionMetas,
      currentUserId: userId,
      liveSessionStatuses,
    });
    const totalCount = countLiveActivityConversationCandidates({
      sessions: sessionMetas,
      currentUserId: userId,
      liveSessionStatuses,
    });
    const maxContentStateBytes = 3200;
    const boundedItems = [...items];
    while (
      boundedItems.length > 0 &&
      Buffer.byteLength(
        JSON.stringify({ totalCount, statusCounts, items: boundedItems, updatedAt: nowMs }),
        'utf8'
      ) > maxContentStateBytes
    ) {
      boundedItems.pop();
    }
    const summary: LiveActivitySummary = {
      activityId: buildLodyConversationsLiveActivityId({
        workspaceId: this.workspaceId,
        userId,
        schemaVersion: LODY_CONVERSATIONS_LIVE_ACTIVITY_SCHEMA_VERSION,
      }),
      totalCount,
      statusCounts,
      items: boundedItems,
      updatedAt: nowMs,
    };
    return summary;
  }

  private async syncLiveActivitySummary(
    userId: string,
    options?: LiveActivitySyncRequestOptions
  ): Promise<LiveActivitySummarySyncResult> {
    if (!this.notificationService) {
      return { sent: false, reason: 'notifications_disabled' };
    }
    return await this.liveActivitySyncCoordinator.sync(userId, options);
  }

  /**
   * Recheck after natural completion or explicit interrupt-and-send.
   * Ordinary Stop leaves the queue paused.
   */
  private async processMessageQueue(sessionId: SessionId): Promise<void> {
    void this.sessionDispatchWatcher.enqueueSessionCheck(sessionId);
  }

  /**
   * Check if a session has pending ACP updates that haven't been flushed yet.
   */
  hasPendingUpdates(sessionId: SessionId): boolean {
    return this.store.has(sessionId) && this.store.get(sessionId).acpUpdateBuffer.length > 0;
  }

  /**
   * Conservative guard for prompt replay: any owned ACP or image lifecycle
   * event means the adapter may have acted on the user prompt, so execution
   * recovery must stop and surface the failure instead of retrying.
   */
  private hasPromptEventsForTurn(sessionId: SessionId, turnId: string): boolean {
    if (!this.store.has(sessionId) || this.store.getTurnId(sessionId) !== turnId) {
      return true;
    }
    const { turn } = this.store.get(sessionId);
    return turn.phase !== 'idle' && turn.hasPromptEvents;
  }

  private recordTurnEvent(
    sessionId: SessionId,
    turnEpoch: number | undefined,
    visible = false
  ): void {
    if (!this.store.has(sessionId)) return;
    const state = this.store.get(sessionId);
    if (
      state.suppressAcpReplayUntilTurnStart ||
      state.turn.phase === 'idle' ||
      state.turn.turnEpoch !== turnEpoch
    )
      return;
    state.turn.hasPromptEvents = true;
    state.turn.hasVisibleOutput ||= visible;
    if (visible) {
      this.sessionActivePresence.native.noteOutput(sessionId, getServerNow());
    }
  }

  /** Drain the existing image owner before observing content, while this epoch still owns the turn. */
  async observePromptContentForTurn(
    sessionId: SessionId,
    turnId: string
  ): Promise<boolean | undefined> {
    if (!this.store.has(sessionId)) return undefined;
    const state = this.store.get(sessionId);
    const turn = state.turn;
    if (turn.phase === 'idle' || turn.turnId !== turnId) return undefined;
    await this.flushCodexGeneratedImageUploads(sessionId, turnId);
    if (state.imageGenerationUploads.size > 0 && !turn.hasVisibleOutput) return undefined;
    return state.turn.phase !== 'idle' && state.turn.turnEpoch === turn.turnEpoch
      ? state.turn.hasVisibleOutput
      : undefined;
  }

  private isVisibleACPUpdate(update: AcpSessionNotification['update']): boolean {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        // Non-text assistant content is materialized as attachments by the flush pipeline.
        return update.content.type !== 'text' || update.content.text.trim().length > 0;
      case 'agent_thought_chunk':
        return update.content.type === 'text' && update.content.text.trim().length > 0;
      case 'tool_call':
      case 'tool_call_update':
        // Sparse updates also materialize tool rows, including tool-only turns.
        return update.toolCallId.length > 0;
      case 'plan_update':
        // A proposed markdown answer differs from the checklist/status plan channel.
        return update.plan.type === 'markdown' && update.plan.content.trim().length > 0;
      case 'subagent_event':
        if (update.event.type !== 'output') return false;
        const child = update.event.update;
        // Child rich chunks only mark outputIncomplete in the shared reducer.
        if (child.sessionUpdate === 'agent_message_chunk' && child.content.type !== 'text')
          return false;
        return this.isVisibleACPUpdate(child);
      default:
        return false;
    }
  }

  /**
   * Check if a session still has user work pending in metadata.
   * This protects sessions that are waiting for history CRDT sync from being
   * evicted under memory pressure.
   */
  async hasPendingUserWork(sessionId: SessionId): Promise<boolean> {
    const meta = (await this.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId)))
      ?.meta as SessionMeta | undefined;
    if (!meta) {
      return false;
    }

    // Same predicate the dispatch watcher uses: a retired activation leaves the
    // pointers unequal on purpose, and a raw comparison would pin the session
    // in memory forever.
    return hasPendingUserTurnActivation(meta);
  }

  /**
   * Persistent active goals may drive a later autonomous ACP cycle even while
   * no prompt is running. They are not a live-presence signal, but evicting the
   * ACP process would discard that resumable session state.
   */
  async hasActiveGoal(sessionId: SessionId): Promise<boolean> {
    // Peek first: GC asks this of cached docs, and an open would count as an access.
    if (!this.workspaceDocument.peekSessionDoc(sessionId)) {
      const idle = await this.workspaceDocument.openIdleSessionReader(sessionId);
      if (idle) {
        const legacyMeta = (await idle.getMetaState()) as SessionLegacyMetaFields | undefined;
        return isSessionGoalActive((await idle.readLatestGoal()) ?? legacyMeta?.latestGoal);
      }
    }
    const sessionDoc =
      this.workspaceDocument.peekSessionDoc(sessionId) ??
      (await this.workspaceDocument.getOrCreateSessionDoc(sessionId));
    const meta = await sessionDoc.getMetaState();
    const legacyMeta = meta as SessionLegacyMetaFields | null | undefined;
    const backend = await this.getSessionBackend(sessionDoc);
    const historyGoal = await backend.readLatestGoal();
    return isSessionGoalActive(historyGoal ?? legacyMeta?.latestGoal);
  }

  /**
   * Check if a session is currently being archived.
   */
  isArchiveInFlight(sessionId: SessionId): boolean {
    return this.sessionManager.isArchiveInFlight(sessionId);
  }

  /**
   * Native agent work outside Lody turns, shared by GC and automation settlement:
   * Core `sessionActivity` v1 is authoritative (no update yet = idle); agents
   * without it fall back to `lateActivity`'s passive 30s pulse.
   */
  getNativeWork(sessionId: SessionId): NativeAgentWork {
    const session = this.sessionManager.getSession(sessionId);
    if (!session || session.hasLiveAgentProcess?.() === false) return null;
    if (this.pendingPermissionRequests.has(sessionId)) return 'running';
    const client = session.agentClient;
    if (client?.reportsSessionActivity()) return client.getNativeWork();
    return this.sessionActivePresence.native.hasLateActivity(sessionId) ? 'running' : null;
  }

  /**
   * Get the last activity timestamp for a session.
   */
  getLastActivity(sessionId: SessionId): number | undefined {
    if (!this.store.has(sessionId)) return undefined;
    return this.store.get(sessionId).lastActivityMs;
  }

  getSessionMonitorState(sessionId: SessionId): {
    status: import('@lody/shared').MachineMonitorSessionStatus;
    lastActivityAtMs: number | null;
  } {
    const activeStatus = this.sessionActivePresence.getStatus(sessionId);
    let status: import('@lody/shared').MachineMonitorSessionStatus = 'idle';
    if (activeStatus?.type === 'requestPermission') {
      status = 'waiting_permission';
    } else if (activeStatus?.type === 'initializing') {
      status = 'initializing';
    } else if (activeStatus?.type === 'running') {
      status = 'running';
    } else {
      const turnPhase = this.store.getTurnPhase(sessionId);
      if (turnPhase === 'prompting') status = 'running';
      if (turnPhase === 'finalizing') status = 'finalizing';
    }
    return {
      status,
      lastActivityAtMs: this.getLastActivity(sessionId) ?? null,
    };
  }

  /**
   * Get all session IDs that have activity tracking.
   */
  getTrackedSessionIds(): SessionId[] {
    return this.store.sessionIds();
  }

  /** GC candidates and idle clocks: tracked sessions plus every cached Session doc. */
  getGCSessionSources(): Pick<SessionGCDeps, 'getSessionIds' | 'getSessionLastActivity'> {
    return combineGCSessionSources(
      {
        sessionIds: () => this.store.sessionIds(),
        has: (sessionId) => this.store.has(sessionId),
        lastActivityMs: (sessionId) => this.getLastActivity(sessionId),
      },
      {
        sessionIds: () => this.workspaceDocument.cachedSessionDocIds(),
        lastActivityMs: (sessionId) =>
          this.workspaceDocument.cachedSessionDocLastAccessMs(sessionId),
      }
    );
  }

  /** Host-local admission snapshot; durable pending input is checked by its caller. */
  hasAutomationSessionWork(sessionId: SessionId): boolean {
    return (
      this.hasAutomationTurnWork(sessionId) ||
      this.operationCoordinator.hasPendingWorkForRequester(sessionId)
    );
  }

  /** Work that occupies this chat's own Turns; delegated Operations still running elsewhere do not. */
  hasAutomationTurnWork(sessionId: SessionId): boolean {
    const execution = this.executionService.getExecutionSnapshot(sessionId);
    return (
      execution.hasActiveTurn ||
      execution.hasBlockingPendingCreate ||
      execution.hasRewriteBarrier ||
      this.operationCoordinator.hasTurnWorkForRequester(sessionId) ||
      this.hasSessionActivePresence(sessionId) ||
      this.hasBlockingPermissionRequest(sessionId) ||
      this.sessionDispatchWatcher.hasPendingDispatch(sessionId)
    );
  }

  private automationSessionAuthority: SessionAutomationAuthority | undefined;
  getAutomationSessionAuthority(): SessionAutomationAuthority {
    return (this.automationSessionAuthority ??= new SessionAutomationAuthority({
      manager: this.workspaceDocument,
      execution: this.executionService,
      machineId: this.machineId,
      hasOtherWork: (sessionId) =>
        this.operationCoordinator.hasPendingWorkForRequester(sessionId) ||
        this.hasSessionActivePresence(sessionId) ||
        this.hasBlockingPermissionRequest(sessionId) ||
        this.sessionDispatchWatcher.hasPendingDispatch(sessionId),
      hasOtherWorkExcluding: (sessionId, turnId) =>
        this.operationCoordinator.hasPendingWorkForRequester(sessionId) ||
        this.hasSessionActivePresence(sessionId) ||
        this.hasBlockingPermissionRequest(sessionId) ||
        this.sessionDispatchWatcher.hasPendingDispatchOtherThan(sessionId, turnId),
      hasGoal: (sessionId) => this.hasActiveGoal(sessionId),
      nativeActivity: (sessionId) => {
        const work = this.getNativeWork(sessionId);
        return work === 'running' || work === 'requires_action' ? 'running' : 'idle';
      },
      author: (sessionId) =>
        this.executionService.getActiveInvocationContext(sessionId)?.requesterUserId,
      canEdit: (sessionId, userId) => this.verifyAutomationEditAccess(sessionId, userId),
    }));
  }

  /**
   * Check if a session has an active turn (prompting or finalizing).
   */
  hasActiveTurn(sessionId: SessionId): boolean {
    if (!this.store.has(sessionId)) return false;
    const state = this.store.get(sessionId);
    return state.turn.phase !== 'idle' || this.hasSessionActivePresence(sessionId);
  }

  /**
   * Set the memory pressure eviction callback.
   * Called by MachineRuntime after GC manager is initialized.
   */
  setEvictForMemoryPressure(
    fn: (excludeSessionId?: SessionId) => Promise<MemoryPressureEvictionResult>
  ): void {
    this.evictForMemoryPressureFn = fn;
  }

  setReadMemoryPressureReason(fn: () => Promise<string | null>): void {
    this.readMemoryPressureReasonFn = fn;
  }

  /**
   * Returns the number of sessions that are actively executing.
   * Uses active presence count rather than turnId count to include sessions
   * still initializing (container/worktree setup) before a turn ID is assigned.
   */
  getActiveTurnCount(): number {
    return this.sessionActivePresence.activeSessionCount();
  }

  isIdentityRestoreExecutionIdle(): boolean {
    return this.getActiveTurnCount() === 0 && this.executionService.isMachineIdentityRestoreIdle();
  }

  private logCodeCollabDebug(message: string): void {
    this.logger.debug(message);
  }

  /**
   * Clean all transient state for a session.
   * Called by GC manager when a session has been idle or evicted under memory pressure.
   */
  async cleanSessionForGC(sessionId: SessionId): Promise<void> {
    this.logger.debug(`[GC] Cleaning session ${sessionId}`);
    // Read before cleanup: later steps may create tracking state lazily.
    const tracked = this.store.has(sessionId);

    // 1. Clear active presence
    this.clearSessionActivePresence(sessionId);

    await Promise.all([
      this.iosSimulatorService.closeSession(sessionId),
      this.androidEmulatorService.closeSession(sessionId),
    ]);
    await this.previewService.closeSessionPreviewForCleanup(sessionId, 'Session cleaned by GC');

    // 2. Terminate session process first — if later steps throw, the process
    //    is already gone and the session stays tracked for retry/cleanup.
    if (this.sessionManager.hasSession(sessionId)) {
      await this.sessionManager.terminateSession(sessionId, true);
    }

    // 3. Clean Loro documents (main memory savings). A doc that is only cached
    //    never ran a turn here, so its synced status is not this machine's to reset.
    await this.workspaceDocument.cleanSessionDoc(sessionId, {
      preserveStatus: !tracked,
    });

    // 4. Drop transient tracking last — only after all cleanup succeeded,
    //    so getTrackedSessionIds() can still see it for retry if steps above throw.
    this.authenticToolCallsBySession?.delete(sessionId);
    this.store.deleteSession(sessionId);

    this.logger.debug(`[GC] Session ${sessionId} cleaned`);
  }
}
import {
  MissingBoundAccountProfileError,
  resolveProfileForProvider,
  toProfileExecution,
  type ResolvedManagedProfile,
} from '@/agent/managed-profile';
