import type { CanonicalNavigationTransport } from '../hooks/use-navigation-view';
import type { AppServerInputReceipt } from '../lib/app-server-input-owner';
import type { CanonicalHistoryTransport } from './canonical-next-history-reader';

export interface CanonicalWorkspaceAttachmentDescriptor {
  readonly kind: 'image' | 'file';
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface CanonicalWorkspaceAttachmentUpload extends CanonicalWorkspaceAttachmentDescriptor {
  readonly bytes: Uint8Array;
}

export interface CanonicalWorkspaceQuote {
  readonly id: string;
  readonly text: string;
}

export type CanonicalWorkspaceSendMode = 'send' | 'queue' | 'steer' | 'interruptAndSend';

export type CanonicalConfigOptionValue = string | boolean;

export interface CanonicalMemoryBinding {
  readonly providerId: string;
  readonly memoryId: string;
}

/**
 * Strictly allowlisted per-turn execution configuration matching
 * `lody-app-protocol::commands::TurnRunConfig`.
 */
export interface CanonicalTurnRunConfig {
  readonly agentConfigId?: string;
  readonly agentRoleId?: string | null;
  readonly agentRoleRevision?: number;
  readonly modeId?: string;
  readonly modelId?: string;
  readonly configOptionValues?: Readonly<Record<string, CanonicalConfigOptionValue>>;
  readonly mcpServerIds?: readonly string[];
  readonly memory?: CanonicalMemoryBinding;
}

export interface CanonicalProjectGroupMemberBranch {
  readonly projectId: string;
  readonly branch: string;
}

export type CanonicalCreateSessionSource =
  | { readonly kind: 'project'; readonly projectId: string }
  | { readonly kind: 'githubRepo'; readonly repoFullName: string }
  | {
      readonly kind: 'projectGroup';
      readonly projectGroupId: string;
      readonly members?: readonly CanonicalProjectGroupMemberBranch[];
    }
  | { readonly kind: 'parentSession'; readonly parentSessionId: string };

export interface CanonicalCreateSessionParams {
  readonly source: CanonicalCreateSessionSource;
  readonly title?: string;
  readonly baseBranch?: string;
  readonly useWorktree?: boolean;
}

export interface CanonicalWorkspaceTarget {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly machineId: string;
}

export interface CanonicalWorkspaceInputKey {
  readonly target: CanonicalWorkspaceTarget;
  readonly inputId: string;
}

export interface CanonicalInputRetryResult {
  readonly key: CanonicalWorkspaceInputKey;
  readonly receipt: AppServerInputReceipt;
  readonly retried: boolean;
}

export interface CanonicalInputAbandonResult {
  readonly key: CanonicalWorkspaceInputKey;
  readonly abandoned: boolean;
  readonly receipt: AppServerInputReceipt;
}

export interface CanonicalQueueMoveParams {
  readonly sessionId: string;
  readonly queueItemId: string;
  readonly inputId: string;
  readonly beforeQueueItemId?: string | null;
}

export interface CanonicalQueueMoveResult {
  readonly moved: boolean;
  readonly queueItemId: string;
  readonly inputId: string;
}

export type CanonicalQueueEditAction =
  | { readonly action: 'start'; readonly requestId?: string }
  | { readonly action: 'renew'; readonly editToken: string }
  | {
      readonly action: 'save';
      readonly editToken: string;
      readonly expectedVersion: string;
      readonly operationId: string;
      readonly text: string;
      readonly quotes?: readonly CanonicalWorkspaceQuote[];
      readonly inputBlocks?: readonly Record<string, unknown>[];
      readonly runConfig?: CanonicalTurnRunConfig;
    }
  | { readonly action: 'cancel'; readonly editToken: string };

export type CanonicalQueueEditParams = {
  readonly sessionId: string;
  readonly queueItemId: string;
  readonly inputId: string;
} & CanonicalQueueEditAction;

export interface CanonicalQueueEditResult {
  readonly queueItemId: string;
  readonly inputId: string;
  readonly editing: boolean;
  readonly paused: boolean;
  readonly text?: string;
  readonly editToken?: string;
  readonly editingStartedAt?: number;
  readonly version?: string;
  readonly operationId?: string;
  readonly hasAttachments?: boolean;
  readonly hasQuotes?: boolean;
  readonly replayed?: boolean;
}

export interface CanonicalQueuePromoteParams {
  readonly sessionId: string;
  readonly queueItemId: string;
  readonly inputId: string;
  readonly interruptExpectedTurnId?: string;
}

export interface CanonicalQueuePromoteResult {
  readonly promoted: boolean;
  readonly queueItemId: string;
  readonly inputId: string;
  readonly interruptedTurnId?: string;
  readonly queuePaused: boolean;
}

export type CanonicalQueueWithdrawOutcome = 'withdrawn' | 'started' | 'unconfirmed' | 'missing';

export interface CanonicalQueueWithdrawParams {
  readonly sessionId: string;
  readonly queueItemId: string;
  readonly inputId: string;
}

export interface CanonicalQueueWithdrawResult {
  readonly queueItemId: string;
  readonly inputId: string;
  readonly outcome: CanonicalQueueWithdrawOutcome;
}

export type CanonicalInteractionAnswer =
  | { readonly kind: 'select'; readonly optionIds: readonly string[] }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'decline' };

export type CanonicalInteractionRespondOutcome =
  | 'accepted'
  | 'alreadyAnswered'
  | 'expired'
  | 'stale'
  | 'withdrawn';

export interface CanonicalInteractionRespondParams {
  readonly sessionId: string;
  readonly requestId: string;
  readonly bindingToken: string;
  readonly answer: CanonicalInteractionAnswer;
  readonly notes?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface CanonicalInteractionRespondResult {
  readonly requestId: string;
  readonly outcome: CanonicalInteractionRespondOutcome;
}

export type CanonicalInteractionHoldOutcome = 'held' | 'stale' | 'unsupported';

export interface CanonicalInteractionHoldParams {
  readonly sessionId: string;
  readonly requestId: string;
  readonly bindingToken: string;
}

export interface CanonicalInteractionHoldResult {
  readonly requestId: string;
  readonly outcome: CanonicalInteractionHoldOutcome;
}

export interface CanonicalDraftSaveParams {
  readonly sessionId: string;
  readonly draftId: string;
  readonly expectedVersion?: number;
  readonly text: string;
  readonly quotes?: readonly CanonicalWorkspaceQuote[];
  readonly attachments?: readonly CanonicalWorkspaceAttachmentDescriptor[];
  readonly runConfig?: CanonicalTurnRunConfig;
}

export interface CanonicalDraftSaveResult {
  readonly draftId: string;
  readonly version: number;
  readonly updatedAtMs?: number;
}

export interface CanonicalDraftClearParams {
  readonly sessionId: string;
  readonly draftId: string;
  readonly expectedVersion?: number;
}

export interface CanonicalDraftClearResult {
  readonly draftId: string;
  readonly cleared: boolean;
}

export interface CanonicalWorkspaceSubmitParams {
  readonly sessionId: string;
  readonly machineId?: string;
  readonly inputId: string;
  readonly text: string;
  readonly prompt?: string;
  readonly mode: CanonicalWorkspaceSendMode;
  readonly expectedTurnId?: string;
  readonly attachments?: readonly CanonicalWorkspaceAttachmentDescriptor[];
  readonly quotes?: readonly CanonicalWorkspaceQuote[];
  readonly runConfig?: CanonicalTurnRunConfig;
  readonly createSession?: CanonicalCreateSessionParams;
}

export interface CanonicalWorkspaceInputTransport {
  /**
   * When true (plaintext cloud), `send`, `steer`, `queue`, and `interruptAndSend`
   * (including raw-source attachments) on existing plaintext Roost sessions, plus
   * supported atomic `createSession` first-turn submits without attachments, route
   * through canonical `input/submit`; unsupported creation sources, creation with
   * attachments, ready-only attachments, and legacy/E2EE sessions stay on the
   * existing Roost path.
   */
  readonly cloudDirectOnly?: boolean;
  submit(
    params: CanonicalWorkspaceSubmitParams,
    signal?: AbortSignal
  ): Promise<AppServerInputReceipt>;
  lookupReceipt(
    sessionId: string,
    inputId: string,
    signal?: AbortSignal
  ): Promise<AppServerInputReceipt>;
  stopTurn(
    sessionId: string,
    expectedTurnId: string,
    signal?: AbortSignal
  ): Promise<'applied' | 'stale'>;
  stageAttachments(
    params: {
      readonly sessionId: string;
      readonly inputId: string;
      readonly text: string;
      readonly prompt?: string;
      readonly mode: CanonicalWorkspaceSendMode;
      readonly expectedTurnId?: string;
      readonly quotes?: readonly CanonicalWorkspaceQuote[];
      readonly runConfig?: CanonicalTurnRunConfig;
      readonly createSession?: CanonicalCreateSessionParams;
      readonly attachments: readonly CanonicalWorkspaceAttachmentUpload[];
    },
    signal?: AbortSignal
  ): Promise<void>;
  cancelAttachmentStaging(sessionId: string, inputId: string): Promise<boolean>;
  retryInput?(
    params: {
      readonly sessionId: string;
      readonly inputId: string;
      readonly requestId?: string;
    },
    signal?: AbortSignal
  ): Promise<CanonicalInputRetryResult>;
  abandonInput?(
    params: {
      readonly sessionId: string;
      readonly inputId: string;
      readonly acknowledgeRemoteMayRun: boolean;
    },
    signal?: AbortSignal
  ): Promise<CanonicalInputAbandonResult>;
  moveQueuedItem?(
    params: CanonicalQueueMoveParams,
    signal?: AbortSignal
  ): Promise<CanonicalQueueMoveResult>;
  editQueuedItem?(
    params: CanonicalQueueEditParams,
    signal?: AbortSignal
  ): Promise<CanonicalQueueEditResult>;
  promoteQueuedItem?(
    params: CanonicalQueuePromoteParams,
    signal?: AbortSignal
  ): Promise<CanonicalQueuePromoteResult>;
  withdrawQueuedItem?(
    params: CanonicalQueueWithdrawParams,
    signal?: AbortSignal
  ): Promise<CanonicalQueueWithdrawResult>;
  respondInteraction?(
    params: CanonicalInteractionRespondParams,
    signal?: AbortSignal
  ): Promise<CanonicalInteractionRespondResult>;
  holdInteraction?(
    params: CanonicalInteractionHoldParams,
    signal?: AbortSignal
  ): Promise<CanonicalInteractionHoldResult>;
  saveDraft?(
    params: CanonicalDraftSaveParams,
    signal?: AbortSignal
  ): Promise<CanonicalDraftSaveResult>;
  clearDraft?(
    params: CanonicalDraftClearParams,
    signal?: AbortSignal
  ): Promise<CanonicalDraftClearResult>;
}

/**
 * Secret-free live runtime status matching `lody-app-protocol::RuntimeStateRow`.
 */
export interface CanonicalRuntimeStateRow {
  readonly agent: 'starting' | 'running' | 'draining' | 'stopped';
  readonly access: 'owner' | 'unconfirmed';
  readonly meta: 'ready' | 'unavailable' | 'unknown';
  readonly permissions: 'readWrite' | 'readOnly' | 'unknown';
  readonly cloud: 'notApplicable' | 'offline' | 'connecting' | 'connected' | 'unauthorized';
}

export interface CanonicalInteractionOptionRow {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

/**
 * Secret-free pending interaction matching `lody-app-protocol::InteractionRow`.
 */
export interface CanonicalInteractionRow {
  readonly requestId: string;
  readonly bindingToken: string;
  readonly turnId?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly options: readonly CanonicalInteractionOptionRow[];
  readonly requestedAtMs: number;
  readonly deadlineMs: number | null;
  readonly contextComplete: boolean;
  readonly toolCall?: Readonly<Record<string, unknown>>;
}

export type CanonicalBotKind = 'primary' | 'specialist';
export type CanonicalBotVisibility = 'private' | 'workspace';
export type CanonicalBotSessionStatus =
  | 'idle'
  | 'running'
  | 'waitingPermission'
  | 'error'
  | 'unavailable';

export interface CanonicalBotWorkItemSummary {
  readonly id: string;
  readonly status: string;
  readonly updatedAtMs: number;
  readonly title?: string;
}

/**
 * Secret-free tagged union matching `lody-app-protocol::WorkspaceCatalogRow`.
 */
export type CanonicalWorkspaceCatalogRow =
  | {
      readonly kind: 'pinSection';
      readonly id: string;
      readonly label: string;
      readonly orderKey?: string;
      readonly collapsedByDefault: boolean;
      readonly revision: number;
    }
  | {
      readonly kind: 'mcpServer';
      readonly id: string;
      readonly name: string;
      readonly description?: string;
      readonly enabledByDefault: boolean;
      readonly revisionHash: string;
      readonly canEdit: boolean;
      readonly canDelete: boolean;
    }
  | {
      readonly kind: 'agentRole';
      readonly id: string;
      readonly name: string;
      readonly description?: string;
      readonly visibility: string;
      readonly emoji?: string;
      readonly targetCount: number;
      readonly revisionHash: string;
      readonly canEdit: boolean;
      readonly canDelete: boolean;
    }
  | {
      readonly kind: 'bot';
      readonly id: string;
      readonly name: string;
      readonly description?: string;
      readonly activeSessionId?: string;
      readonly avatarRev?: string;
      readonly memory?: { readonly providerId: string; readonly memoryId: string };
      readonly botKind: CanonicalBotKind;
      readonly visibility: CanonicalBotVisibility;
      readonly ownerUserId: string;
      readonly machineId: string;
      readonly isArchived: boolean;
      readonly createdAtMs?: number;
      readonly updatedAtMs: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'memoryRepo';
      readonly id: string;
      readonly name: string;
      readonly description?: string;
      readonly ownerUserId: string;
      readonly visibility: CanonicalBotVisibility;
      readonly storage:
        | { readonly kind: 'local'; readonly machineId: string }
        | { readonly kind: 'cloud' };
      readonly isArchived?: boolean;
      readonly createdAtMs?: number;
      readonly updatedAtMs: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'projectGroup';
      readonly id: string;
      readonly name: string;
      readonly memberProjectIds?: readonly string[];
      readonly orderKey?: string;
      readonly revision: number;
    }
  | {
      readonly kind: 'projectMcpDefault';
      readonly id: string;
      readonly ids: readonly string[];
      readonly revision: number;
    }
  | {
      readonly kind: 'gitCommitIdentity';
      readonly id: string;
      readonly label: string;
      readonly name: string;
      readonly email: string;
      readonly isDefault: boolean;
      readonly revision: number;
    };

export interface CanonicalAcpSessionModeSummary {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface CanonicalAcpModelSummary {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
}

export interface CanonicalAcpConfigOptionChoice {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface CanonicalAcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly currentValue?: string;
  readonly options?: readonly CanonicalAcpConfigOptionChoice[];
}

export interface CanonicalAcpCommandSummary {
  readonly name: string;
  readonly description?: string;
}

/**
 * Secret-free tagged union matching `lody-app-protocol::MachineFlockRow`.
 */
export type CanonicalMachineFlockRow =
  | {
      readonly kind: 'agentConfig';
      readonly id: string;
      readonly machineId: string;
      readonly name: string;
      readonly agentType: string;
      readonly cliType: string;
      readonly modelId?: string;
      readonly modeId?: string;
      readonly enabled: boolean;
      readonly hasAuth: boolean;
      readonly capabilityFlags?: readonly string[];
      readonly updatedAtMs: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'localProject';
      readonly id: string;
      readonly machineId: string;
      readonly name: string;
      readonly repoFullName?: string;
      readonly repoProvider?: string;
      readonly enabled: boolean;
      readonly archived: boolean;
      readonly hasGit: boolean;
      readonly updatedAtMs: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'dotlodyPath';
      readonly id: string;
      readonly machineId: string;
      readonly label: string;
      readonly relativePath: string;
      readonly pathKind: string;
      readonly exists: boolean;
      readonly revision: number;
    }
  | {
      readonly kind: 'capability';
      readonly id: string;
      readonly machineId: string;
      readonly name: string;
      readonly enabled: boolean;
      readonly version?: string;
      readonly status: string;
      readonly revision: number;
    }
  | {
      readonly kind: 'acpCapability';
      readonly id: string;
      readonly machineId: string;
      readonly cliType: string;
      readonly agentType: string;
      readonly cacheVersion?: number;
      readonly provenance?: string;
      readonly sourceVersion?: string;
      readonly acknowledgedSteer?: boolean;
      readonly sessionFork?: boolean;
      readonly sessionTitle?: boolean;
      readonly systemPrompt?: boolean;
      readonly sessionForkWorktree?: boolean;
      readonly goalActions?: readonly string[];
      readonly modes?: readonly CanonicalAcpSessionModeSummary[];
      readonly models?: readonly CanonicalAcpModelSummary[];
      readonly configOptions?: readonly CanonicalAcpConfigOption[];
      readonly availableCommands?: readonly CanonicalAcpCommandSummary[];
      readonly fetchedAt: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'providerSetup';
      readonly id: string;
      readonly machineId: string;
      readonly provider: string;
      readonly status: string;
      readonly failureCode?: string;
      readonly failureDetail?: string;
      readonly updatedAtMs: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'rateLimit';
      readonly id: string;
      readonly machineId: string;
      readonly agentConfigId?: string;
      readonly cliType?: string;
      readonly limitId: string;
      readonly status: string;
      readonly resetAtMs?: number;
      readonly updatedAtMs: number;
      readonly revision: number;
    };

/**
 * Secret-free schedule registry row matching `lody-app-protocol::ScheduleRow`.
 */
export interface CanonicalScheduleRow {
  readonly scheduleId: string;
  readonly title: string;
  readonly machineId: string;
  readonly ownerId: string;
  readonly enabled: boolean;
  readonly status: string;
  readonly triggerKind: string;
  readonly timeZone?: string;
  readonly nextRunAtMs?: number;
  readonly lastRunAtMs?: number;
  readonly lastRunStatus?: string;
  readonly destinationSessionId?: string;
  readonly contentRevision: number;
  readonly activationId: string;
  readonly definitionFingerprint: string;
  readonly updatedAtMs: number;
}

/**
 * Secret-free bot catalog row matching `lody-app-protocol::BotRow`.
 */
export interface CanonicalBotRow {
  readonly id: string;
  readonly botKind: CanonicalBotKind;
  readonly visibility: CanonicalBotVisibility;
  readonly ownerUserId: string;
  readonly name: string;
  readonly description?: string;
  readonly machineId: string;
  readonly isOwner: boolean;
  readonly canDirectChat: boolean;
  readonly canManage: boolean;
  readonly sessionStatus: CanonicalBotSessionStatus;
  readonly activeSessionId?: string;
  readonly hasAvatar: boolean;
  readonly hasMemory: boolean;
  readonly hasRunConfig: boolean;
  readonly mcpServerCount: number;
  readonly skillCount: number;
  readonly workItems?: readonly CanonicalBotWorkItemSummary[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly revision: number;
}

/**
 * Secret-free single session header returned by `Query::Session`.
 */
export interface CanonicalSessionMetaRow {
  readonly id: string;
  readonly title: string;
  readonly machineId: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly updatedAt: number;
  readonly createdAt: number;
  readonly status: string;
  readonly archived: boolean;
  readonly activeTurnId?: string;
  readonly isPinned: boolean;
  readonly unread: boolean;
  readonly failedUserMsgId?: string;
  readonly readOnly: boolean;
}

export interface CanonicalDataWatchHandle {
  close(): void | Promise<void>;
}

export type CanonicalViewWatchEvent<T> =
  | {
      readonly kind: 'snapshot';
      readonly items: readonly T[];
      readonly revision: number;
      readonly consistency: 'snapshot' | 'live';
    }
  | {
      readonly kind: 'replace';
      readonly items: readonly T[];
      readonly revision: number;
      readonly consistency: 'snapshot' | 'live';
    }
  | {
      readonly kind: 'upsert';
      readonly items: readonly T[];
      readonly revision: number;
    }
  | {
      readonly kind: 'remove';
      readonly ids: readonly string[];
      readonly revision: number;
    }
  | { readonly kind: 'closed'; readonly reason?: string }
  | { readonly kind: 'invalidated'; readonly scopeId?: number; readonly reason?: string };

/**
 * Platform-neutral canonical workspace data transport backed by
 * `Query::{RuntimeState, WorkspaceCatalog, MachineFlock, Schedules, Bots, Interactions, Session}`.
 */
export interface CanonicalWorkspaceDataTransport {
  readRuntimeState(signal?: AbortSignal): Promise<CanonicalRuntimeStateRow | null>;
  watchWorkspaceCatalog(
    onEvent: (event: CanonicalViewWatchEvent<CanonicalWorkspaceCatalogRow>) => void
  ): Promise<CanonicalDataWatchHandle>;
  watchMachineFlock(
    machineId: string,
    families: readonly string[] | undefined,
    onEvent: (event: CanonicalViewWatchEvent<CanonicalMachineFlockRow>) => void
  ): Promise<CanonicalDataWatchHandle>;
  watchSchedules(
    onEvent: (event: CanonicalViewWatchEvent<CanonicalScheduleRow>) => void
  ): Promise<CanonicalDataWatchHandle>;
  watchBots(
    onEvent: (event: CanonicalViewWatchEvent<CanonicalBotRow>) => void
  ): Promise<CanonicalDataWatchHandle>;
  watchInteractions(
    sessionId: string,
    onEvent: (event: CanonicalViewWatchEvent<CanonicalInteractionRow>) => void
  ): Promise<CanonicalDataWatchHandle>;
  readSessionMeta(sessionId: string, signal?: AbortSignal): Promise<CanonicalSessionMetaRow | null>;
}

/**
 * Closed set of operations supported by `session/batch` matching
 * `lody-app-protocol::workspace_commands::SessionBatchOp`.
 */
export type CanonicalSessionBatchOp =
  | 'archive'
  | 'unarchive'
  | 'pin'
  | 'unpin'
  | 'delete'
  | 'markRead'
  | 'markUnread';

/**
 * Closed catalog entity families addressed by `catalog/{create,update,delete}`
 * matching `lody-app-protocol::workspace_commands::CatalogEntityKind`.
 */
export type CanonicalCatalogEntityKind =
  | 'mcp'
  | 'role'
  | 'shortcut'
  | 'pinSection'
  | 'projectGroup'
  | 'gitCommitIdentity';

export interface CanonicalSessionCreateCommandParams {
  readonly machineId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly projectId?: string;
  readonly agentConfigId?: string;
  readonly baseBranch?: string;
}

export interface CanonicalSessionCreateCommandResult {
  readonly sessionId: string;
  readonly created: boolean;
}

export interface CanonicalSessionRenameCommandParams {
  readonly sessionId: string;
  readonly title: string;
  readonly expectedRevision?: number;
}

export interface CanonicalSessionRenameCommandResult {
  readonly sessionId: string;
  readonly title: string;
  readonly revision: number;
}

export interface CanonicalSessionSetArchivedCommandParams {
  readonly sessionId: string;
  readonly archived: boolean;
  readonly expectedRevision?: number;
}

export interface CanonicalSessionSetArchivedCommandResult {
  readonly sessionId: string;
  readonly archived: boolean;
  readonly revision: number;
}

export interface CanonicalSessionSetPinnedCommandParams {
  readonly sessionId: string;
  readonly pinned: boolean;
  readonly pinSectionId?: string;
  readonly expectedRevision?: number;
}

export interface CanonicalSessionSetPinnedCommandResult {
  readonly sessionId: string;
  readonly pinned: boolean;
  readonly pinSectionId?: string;
  readonly revision: number;
}

export interface CanonicalSessionDeleteCommandParams {
  readonly sessionId: string;
  readonly expectedRevision?: number;
}

export interface CanonicalSessionDeleteCommandResult {
  readonly sessionId: string;
  readonly deleted: boolean;
}

export interface CanonicalSessionBatchCommandParams {
  readonly op: CanonicalSessionBatchOp;
  readonly sessionIds: readonly string[];
  readonly requestId?: string;
}

export interface CanonicalSessionBatchItemOutcome {
  readonly sessionId: string;
  readonly applied: boolean;
  readonly errorCode?: string;
}

export interface CanonicalSessionBatchCommandResult {
  readonly op: CanonicalSessionBatchOp;
  readonly outcomes: readonly CanonicalSessionBatchItemOutcome[];
}

export interface CanonicalSessionCreateTabCommandParams {
  readonly parentSessionId: string;
  readonly tabSessionId: string;
  readonly title?: string;
  readonly agentConfigId?: string;
}

export interface CanonicalSessionCreateTabCommandResult {
  readonly parentSessionId: string;
  readonly tabSessionId: string;
  readonly created: boolean;
}

export interface CanonicalSessionNewChildCommandParams {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly title?: string;
  readonly agentConfigId?: string;
}

export interface CanonicalSessionNewChildCommandResult {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly created: boolean;
}

export interface CanonicalSettingsChangeCommandParams {
  readonly scope: string;
  readonly targetId?: string;
  readonly expectedVersion?: string;
  readonly changes: Readonly<Record<string, unknown>>;
}

export interface CanonicalSettingsChangeCommandResult {
  readonly scope: string;
  readonly targetId?: string;
  readonly version: string;
  readonly applied: boolean;
}

export interface CanonicalScheduleSaveCommandParams {
  readonly scheduleId: string;
  readonly requestId: string;
  readonly expectedContentRevision?: number;
  readonly expectedActivationId?: string;
  readonly draft: Readonly<Record<string, unknown>>;
}

export interface CanonicalScheduleSaveCommandResult {
  readonly scheduleId: string;
  readonly contentRevision: number;
  readonly activationId: string;
  readonly saved: boolean;
}

export interface CanonicalScheduleRunCommandParams {
  readonly scheduleId: string;
  readonly requestId: string;
  readonly expectedContentRevision?: number;
}

export interface CanonicalScheduleRunCommandResult {
  readonly scheduleId: string;
  readonly runId: string;
  readonly accepted: boolean;
}

export interface CanonicalAutomationConfigureCommandParams {
  readonly sessionId: string;
  readonly optionKey: string;
  readonly value: unknown;
  readonly expectedRevision?: number;
}

export interface CanonicalAutomationConfigureCommandResult {
  readonly sessionId: string;
  readonly optionKey: string;
  readonly revision: number;
}

export interface CanonicalAutomationCancelCommandParams {
  readonly waitId: string;
  readonly sessionId?: string;
}

export interface CanonicalAutomationCancelCommandResult {
  readonly waitId: string;
  readonly canceled: boolean;
}

export interface CanonicalProviderInstallCommandParams {
  readonly machineId: string;
  readonly providerKind: string;
  readonly targetVersion?: string;
  readonly requestId: string;
}

export interface CanonicalProviderInstallCommandResult {
  readonly jobId: string;
  readonly stage: string;
}

export interface CanonicalProviderProbeCommandParams {
  readonly machineId: string;
  readonly agentConfigId: string;
  readonly requestId?: string;
}

export interface CanonicalProviderProbeCommandResult {
  readonly agentConfigId: string;
  readonly stage: string;
  readonly version?: string;
}

export interface CanonicalProviderAuthenticateCommandParams {
  readonly machineId: string;
  readonly agentConfigId: string;
  readonly flow: string;
  readonly requestId: string;
}

export interface CanonicalProviderAuthenticateCommandResult {
  readonly attemptId: string;
  readonly stage: string;
}

export interface CanonicalCatalogCreateCommandParams {
  readonly kind: CanonicalCatalogEntityKind;
  readonly id: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface CanonicalCatalogCreateCommandResult {
  readonly kind: CanonicalCatalogEntityKind;
  readonly id: string;
  readonly version: string;
}

export interface CanonicalCatalogUpdateCommandParams {
  readonly kind: CanonicalCatalogEntityKind;
  readonly id: string;
  readonly expectedVersion: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface CanonicalCatalogUpdateCommandResult {
  readonly kind: CanonicalCatalogEntityKind;
  readonly id: string;
  readonly version: string;
}

export interface CanonicalCatalogDeleteCommandParams {
  readonly kind: CanonicalCatalogEntityKind;
  readonly id: string;
  readonly expectedVersion: string;
}

export interface CanonicalCatalogDeleteCommandResult {
  readonly kind: CanonicalCatalogEntityKind;
  readonly id: string;
  readonly deleted: boolean;
}

export interface CanonicalProjectAddCommandParams {
  readonly machineId: string;
  readonly projectId?: string;
  readonly displayName?: string;
  readonly selectionToken?: string;
}

export interface CanonicalProjectAddCommandResult {
  readonly projectId: string;
  readonly added: boolean;
}

export interface CanonicalProjectRemoveCommandParams {
  readonly machineId: string;
  readonly projectId: string;
}

export interface CanonicalProjectRemoveCommandResult {
  readonly projectId: string;
  readonly removed: boolean;
}

export interface CanonicalProjectArchiveCommandParams {
  readonly machineId: string;
  readonly projectId: string;
  readonly archived: boolean;
}

export interface CanonicalProjectArchiveCommandResult {
  readonly projectId: string;
  readonly archived: boolean;
}

export interface CanonicalProjectEnableCommandParams {
  readonly machineId: string;
  readonly projectId: string;
  readonly enabled: boolean;
}

export interface CanonicalProjectEnableCommandResult {
  readonly projectId: string;
  readonly enabled: boolean;
}

export interface CanonicalProjectStopCommandParams {
  readonly machineId: string;
  readonly projectId: string;
}

export interface CanonicalProjectStopCommandResult {
  readonly projectId: string;
  readonly stopped: boolean;
}

export interface CanonicalAgentRenameCommandParams {
  readonly machineId: string;
  readonly agentConfigId: string;
  readonly name: string;
  readonly expectedRevision?: number;
}

export interface CanonicalAgentRenameCommandResult {
  readonly agentConfigId: string;
  readonly name: string;
  readonly revision: number;
}

export interface CanonicalAgentDeleteCommandParams {
  readonly machineId: string;
  readonly agentConfigId: string;
  readonly expectedRevision?: number;
}

export interface CanonicalAgentDeleteCommandResult {
  readonly agentConfigId: string;
  readonly deleted: boolean;
}

export interface CanonicalAgentSelectSessionModelCommandParams {
  readonly sessionId: string;
  readonly runConfig: CanonicalTurnRunConfig;
}

export interface CanonicalAgentSelectSessionModelCommandResult {
  readonly sessionId: string;
  readonly agentConfigId?: string;
  readonly modelId?: string;
  readonly modeId?: string;
}

/**
 * Platform-neutral canonical workspace domain command transport covering the
 * Phase 3E §3.5 mutations (alongside `navigation/{moveSession,moveSection}` on
 * `CanonicalNavigationTransport`).
 */
export interface CanonicalWorkspaceCommandTransport {
  createSession(
    params: CanonicalSessionCreateCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionCreateCommandResult>;
  renameSession(
    params: CanonicalSessionRenameCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionRenameCommandResult>;
  setSessionArchived(
    params: CanonicalSessionSetArchivedCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionSetArchivedCommandResult>;
  setSessionPinned(
    params: CanonicalSessionSetPinnedCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionSetPinnedCommandResult>;
  deleteSession(
    params: CanonicalSessionDeleteCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionDeleteCommandResult>;
  batchSessions(
    params: CanonicalSessionBatchCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionBatchCommandResult>;
  createSessionTab(
    params: CanonicalSessionCreateTabCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionCreateTabCommandResult>;
  createChildSession(
    params: CanonicalSessionNewChildCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSessionNewChildCommandResult>;
  changeSettings(
    params: CanonicalSettingsChangeCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalSettingsChangeCommandResult>;
  saveSchedule(
    params: CanonicalScheduleSaveCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalScheduleSaveCommandResult>;
  runSchedule(
    params: CanonicalScheduleRunCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalScheduleRunCommandResult>;
  configureAutomation(
    params: CanonicalAutomationConfigureCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalAutomationConfigureCommandResult>;
  cancelAutomation(
    params: CanonicalAutomationCancelCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalAutomationCancelCommandResult>;
  installProvider(
    params: CanonicalProviderInstallCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProviderInstallCommandResult>;
  probeProvider(
    params: CanonicalProviderProbeCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProviderProbeCommandResult>;
  authenticateProvider(
    params: CanonicalProviderAuthenticateCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProviderAuthenticateCommandResult>;
  createCatalogEntity(
    params: CanonicalCatalogCreateCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalCatalogCreateCommandResult>;
  updateCatalogEntity(
    params: CanonicalCatalogUpdateCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalCatalogUpdateCommandResult>;
  deleteCatalogEntity(
    params: CanonicalCatalogDeleteCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalCatalogDeleteCommandResult>;
  addProject(
    params: CanonicalProjectAddCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProjectAddCommandResult>;
  removeProject(
    params: CanonicalProjectRemoveCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProjectRemoveCommandResult>;
  archiveProject(
    params: CanonicalProjectArchiveCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProjectArchiveCommandResult>;
  enableProject(
    params: CanonicalProjectEnableCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProjectEnableCommandResult>;
  stopProject(
    params: CanonicalProjectStopCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalProjectStopCommandResult>;
  renameAgent(
    params: CanonicalAgentRenameCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalAgentRenameCommandResult>;
  deleteAgent(
    params: CanonicalAgentDeleteCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalAgentDeleteCommandResult>;
  selectSessionModel(
    params: CanonicalAgentSelectSessionModelCommandParams,
    signal?: AbortSignal
  ): Promise<CanonicalAgentSelectSessionModelCommandResult>;
}

/**
 * Returns true only when a canonical transport explicitly reports the method
 * or query is unsupported during incremental rollout (`unsupported`, JSON-RPC
 * `-32601` METHOD_NOT_FOUND, or `-32005` UNAVAILABLE with `data.code: "unsupported"`).
 * Auth, network, timeout, conflict, and busy errors return false.
 */
export function isCanonicalUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; data?: unknown };
  if (candidate.code === 'unsupported') return true;
  if (candidate.code === -32601) return true;
  if (
    candidate.code === -32005 &&
    typeof candidate.data === 'object' &&
    candidate.data !== null &&
    (candidate.data as { code?: unknown }).code === 'unsupported'
  ) {
    return true;
  }
  return false;
}

/**
 * Platform-neutral factory that lets host shells (e.g. Electron renderer's
 * `app-server-doc-bridge`) supply canonical `lody-app-protocol` history and
 * input transports to `@lody/components` without introducing any host import.
 */
export interface CanonicalWorkspaceTransportProvider {
  createHistoryTransport(workspaceId: string, sessionId: string): CanonicalHistoryTransport | null;
  createInputTransport?(workspaceId: string): CanonicalWorkspaceInputTransport | null;
  createNavigationTransport?(workspaceId: string): CanonicalNavigationTransport | null;
  createWorkspaceDataTransport?(workspaceId: string): CanonicalWorkspaceDataTransport | null;
  createWorkspaceCommandTransport?(workspaceId: string): CanonicalWorkspaceCommandTransport | null;
  disposeWorkspace?(workspaceId: string): void;
}

let canonicalWorkspaceTransportProvider: CanonicalWorkspaceTransportProvider | null = null;

/**
 * Registers (or clears) the active canonical workspace transport provider.
 * When unset (default Stable), existing session stores keep their default path.
 */
export function setCanonicalWorkspaceTransportProvider(
  provider: CanonicalWorkspaceTransportProvider | null
): void {
  canonicalWorkspaceTransportProvider = provider;
}

export function getCanonicalWorkspaceTransportProvider(): CanonicalWorkspaceTransportProvider | null {
  return canonicalWorkspaceTransportProvider;
}

export function getCanonicalWorkspaceDataTransport(
  workspaceId: string
): CanonicalWorkspaceDataTransport | null {
  return canonicalWorkspaceTransportProvider?.createWorkspaceDataTransport?.(workspaceId) ?? null;
}
