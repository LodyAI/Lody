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
  readonly agentRoleId?: string;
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
}

export interface CanonicalInteractionRespondResult {
  readonly requestId: string;
  readonly outcome: CanonicalInteractionRespondOutcome;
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
  readonly inputId: string;
  readonly text: string;
  readonly mode: CanonicalWorkspaceSendMode;
  readonly expectedTurnId?: string;
  readonly attachments?: readonly CanonicalWorkspaceAttachmentDescriptor[];
  readonly quotes?: readonly CanonicalWorkspaceQuote[];
  readonly runConfig?: CanonicalTurnRunConfig;
  readonly createSession?: CanonicalCreateSessionParams;
}

export interface CanonicalWorkspaceInputTransport {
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
  readonly title?: string;
  readonly kind?: string;
  readonly options: readonly CanonicalInteractionOptionRow[];
  readonly requestedAtMs: number;
  readonly deadlineMs: number | null;
  readonly contextComplete: boolean;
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
      readonly botKind: CanonicalBotKind;
      readonly visibility: CanonicalBotVisibility;
      readonly ownerUserId: string;
      readonly machineId: string;
      readonly isArchived: boolean;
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
      readonly kind: 'gitCommitIdentity';
      readonly id: string;
      readonly label: string;
      readonly name: string;
      readonly email: string;
      readonly isDefault: boolean;
      readonly revision: number;
    };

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
