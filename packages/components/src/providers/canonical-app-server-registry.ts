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
 * Platform-neutral factory that lets host shells (e.g. Electron renderer's
 * `app-server-doc-bridge`) supply canonical `lody-app-protocol` history and
 * input transports to `@lody/components` without introducing any host import.
 */
export interface CanonicalWorkspaceTransportProvider {
  createHistoryTransport(workspaceId: string, sessionId: string): CanonicalHistoryTransport | null;
  createInputTransport?(workspaceId: string): CanonicalWorkspaceInputTransport | null;
  createNavigationTransport?(workspaceId: string): CanonicalNavigationTransport | null;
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
