import {
  getMachineRoomId,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isSessionHistoryStatusAwaitingStart,
  machineSupportsSessionInputAcceptance,
  machineSupportsSessionInputDispatch,
  normalizeSessionInputBlocks,
  type MachineMeta,
  type SessionMeta,
  type SessionId,
} from '@lody/shared';
import i18next from 'i18next';
import {
  createAppServerInputPorts,
  deleteLegacySessionInputRow,
  drainLegacySessionInputs,
} from './app-server-input-owner';
import { createAcceptedSessionInputs, SessionInputNotSentError } from './session-accepted-inputs';
import {
  createCloudCanonicalInputStorage,
  isExplicitCanonicalRefusal,
  isMissingOrDeniedSession,
  isTransientCanonicalSendError,
} from './cloud-canonical-input-storage';
import { acceptOwnerInput, projectedQueue, resolveInputOwner } from './session-queue-owner';
import { isSavedQueueEdit } from './session-send-status';
import { createSessionInputStorage, isLegacyLoroCreationSend } from './session-input-storage';
import { commitSessionState } from './session-store-commit';
import type { SessionDocDraft } from '@/atoms/runtime';
import { assertProtectedAttachmentReferences } from './encrypted-session-attachment';
import { requireEncryptedRoostStreamsOwner } from './encrypted-roost-streams';
import { encryptedLocalInstance, type E2eeLocalDataIdentity } from './e2ee-local-data';
import {
  cancelSessionTurn,
  deliverUserTurn,
  prepareSignedIntent,
  prepareUserTurnWrite,
  persistHumanInputReceipt,
  type SessionSendDelivery,
  type SessionSendRuntime,
} from './session-send-delivery';
import type { PendingSessionSend } from './session-pending-sends';
import { compressSessionImage } from './session-image-compression';
import { throwIfSendAborted } from './session-send-resources';
import {
  getCanonicalWorkspaceTransportProvider,
  type CanonicalConfigOptionValue,
  type CanonicalCreateSessionParams,
  type CanonicalTurnRunConfig,
  type CanonicalWorkspaceAttachmentDescriptor,
  type CanonicalWorkspaceAttachmentUpload,
  type CanonicalWorkspaceInputTransport,
  type CanonicalWorkspaceSendMode,
} from '../providers/canonical-app-server-registry';

const CLOUD_INPUT_REFUSAL_I18N_KEYS: Readonly<Record<string, string>> = {
  'Your workspace plan or billing status does not allow sending messages right now.':
    'sessions.inputRefusedBilling',
  'You have read-only access in this workspace and cannot send messages.':
    'sessions.inputRefusedReadOnly',
  'This conversation is archived and cannot receive new messages.': 'sessions.inputRefusedArchived',
  'This conversation was deleted or is no longer available.': 'sessions.inputRefusedDeleted',
};

const EXPLICIT_LEGACY_REFUSAL_RE =
  /\b(?:native_doc_read_denied|native_doc_write_denied|e2ee_member_removed|e2ee_device_revoked|e2ee_local_identity_mismatch|signed_out|unauthenticated|account_mismatch)\b/i;

const isExplicitLegacyRefusal = (error: unknown): boolean => {
  if (error instanceof SessionInputNotSentError) return true;
  if (isExplicitCanonicalRefusal(error)) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return EXPLICIT_LEGACY_REFUSAL_RE.test(message);
};

export function cloudInputRefusalI18nKey(message: string): string | undefined {
  return CLOUD_INPUT_REFUSAL_I18N_KEYS[message.trim()];
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Projects a new-session `SessionMeta` (`send.creation`) onto the canonical
 * `CreateSessionParams` contract when every creation option is lossless on
 * canonical cloud `input/submit`; returns `null` to keep specialized origins
 * (project groups, bots, GitLab, forks, pinned-at-create, private grants) on
 * the existing Roost path without dropping features.
 */
export function buildCanonicalCreateSessionParams(
  creation: unknown,
  inputConfig?: unknown
): CanonicalCreateSessionParams | null {
  if (!creation || typeof creation !== 'object' || Array.isArray(creation)) {
    return null;
  }
  const meta = creation as Partial<SessionMeta> & Record<string, unknown>;
  const sessionId = nonEmptyTrimmed(meta.id);
  const machineId = nonEmptyTrimmed(meta.machineId);
  const agentConfigId = nonEmptyTrimmed(meta.agentConfigId);
  if (!machineId || !agentConfigId) return null;
  if (sessionId?.startsWith('ps1_')) return null;
  if (
    meta.projectRun !== undefined ||
    meta.bot !== undefined ||
    meta.fromFeedbackPostId !== undefined ||
    meta.openedBySessionId !== undefined ||
    meta.openedByRootSessionId !== undefined ||
    meta.parentConversationId !== undefined ||
    meta.childSessionPlacement !== undefined ||
    meta.isPinned === true ||
    meta.pinSectionId !== undefined
  ) {
    return null;
  }
  if (inputConfig && typeof inputConfig === 'object' && !Array.isArray(inputConfig)) {
    const rawConfig = inputConfig as Record<string, unknown>;
    if (
      rawConfig.forkContext !== undefined ||
      rawConfig.customAcp !== undefined ||
      rawConfig.runtimeOverrides !== undefined
    ) {
      return null;
    }
  }

  const title = nonEmptyTrimmed(meta.title);
  const parentSessionId = nonEmptyTrimmed(meta.parentSessionId);
  const project = meta.project;

  if (parentSessionId) {
    const baseBranch = nonEmptyTrimmed(meta.baseBranch);
    const useWorktree = meta.isWorktree === true ? true : undefined;
    return {
      source: { kind: 'parentSession', parentSessionId },
      ...(title !== undefined ? { title } : {}),
      ...(baseBranch !== undefined ? { baseBranch } : {}),
      ...(useWorktree ? { useWorktree: true } : {}),
    };
  }
  if (!project || typeof project !== 'object') return null;

  if (project.kind === 'local') {
    const projectId = nonEmptyTrimmed(project.localProjectId);
    if (!projectId) return null;
    const baseBranch = nonEmptyTrimmed(project.branch) ?? nonEmptyTrimmed(meta.baseBranch);
    const useWorktree = project.useWorktree === true || meta.isWorktree === true ? true : undefined;
    return {
      source: { kind: 'project', projectId },
      ...(title !== undefined ? { title } : {}),
      ...(baseBranch !== undefined ? { baseBranch } : {}),
      ...(useWorktree ? { useWorktree: true } : {}),
    };
  }
  if (project.kind === 'github') {
    const repoFullName = nonEmptyTrimmed(project.repoFullName);
    if (!repoFullName) return null;
    const baseBranch = nonEmptyTrimmed(project.branch) ?? nonEmptyTrimmed(meta.baseBranch);
    const useWorktree = meta.isWorktree === true ? true : undefined;
    return {
      source: { kind: 'githubRepo', repoFullName },
      ...(title !== undefined ? { title } : {}),
      ...(baseBranch !== undefined ? { baseBranch } : {}),
      ...(useWorktree ? { useWorktree: true } : {}),
    };
  }
  return null;
}

function hasUnsupportedCanonicalCloudInputConfig(inputConfig: unknown): boolean {
  if (!inputConfig || typeof inputConfig !== 'object' || Array.isArray(inputConfig)) {
    return false;
  }
  const raw = inputConfig as Record<string, unknown>;
  if (raw.replyTo !== undefined && raw.replyTo !== null) return true;
  if (Array.isArray(raw.issuePRMentions) && raw.issuePRMentions.length > 0) return true;
  if (raw.customAcp !== undefined && raw.customAcp !== null) return true;
  if (raw.runtimeOverrides !== undefined && raw.runtimeOverrides !== null) return true;
  if (Array.isArray(raw.inputBlocks)) {
    for (const block of raw.inputBlocks) {
      if (!block || typeof block !== 'object') return true;
      const record = block as Record<string, unknown>;
      if (record.type !== 'text') return true;
      if (Array.isArray(record.spans) && record.spans.length > 0) return true;
    }
  }
  return false;
}

export function canUseCanonicalInputForSend(args: {
  readonly transport?: Pick<CanonicalWorkspaceInputTransport, 'cloudDirectOnly'> | null;
  readonly contentMode?: SessionSendRuntime['contentMode'];
  readonly historyBackend?: string;
  readonly creation?: unknown;
  readonly inputConfig?: unknown;
  readonly queue?: unknown;
  readonly queueReplace?: unknown;
  readonly attachments?: readonly unknown[];
  readonly delivery: SessionSendDelivery;
}): boolean {
  if (!args.transport) return false;
  if (args.contentMode === 'e2ee') return false;
  if (args.historyBackend !== 'roost') return false;
  if (args.queueReplace) return false;
  if (!args.transport.cloudDirectOnly) return true;
  if (hasUnsupportedCanonicalCloudInputConfig(args.inputConfig)) return false;
  if (
    (args.delivery.kind === 'dispatch' || args.delivery.kind === 'guide') &&
    args.delivery.source === 'mq'
  ) {
    return false;
  }
  if (args.creation) {
    if (args.attachments && args.attachments.length > 0) return false;
    if (args.delivery.kind !== 'dispatch' || args.delivery.interruptTurnId) return false;
    return buildCanonicalCreateSessionParams(args.creation, args.inputConfig) !== null;
  }
  if (
    args.attachments &&
    args.attachments.some((attachment) => {
      if (!attachment || typeof attachment !== 'object') return true;
      const source = (attachment as { source?: unknown }).source;
      return !(
        source instanceof Blob ||
        (source !== null &&
          typeof source === 'object' &&
          typeof (source as Blob).arrayBuffer === 'function')
      );
    })
  ) {
    return false;
  }
  if (args.delivery.kind === 'guide') return true;
  if (args.delivery.kind === 'dispatch') return true;
  if (args.delivery.kind === 'queue') return true;
  return false;
}

/**
 * Projects a session/queue `inputConfig` onto the strictly allowlisted
 * `TurnRunConfig` wire contract (`lody-app-protocol::commands::TurnRunConfig`).
 * Never forwards `agentRoleSnapshot`, `cliType`, `agentType`, executables,
 * commands, environment variables, or working directories.
 */
export function extractCanonicalTurnRunConfig(
  inputConfig: unknown
): CanonicalTurnRunConfig | undefined {
  if (!inputConfig || typeof inputConfig !== 'object' || Array.isArray(inputConfig)) {
    return undefined;
  }
  const raw = inputConfig as Record<string, unknown>;
  const nonEmpty = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const agentConfigId = nonEmpty(raw.agentConfigId);
  const agentRoleId = raw.agentRoleId === null ? null : nonEmpty(raw.agentRoleId);
  const agentRoleRevision =
    typeof raw.agentRoleRevision === 'number' &&
    Number.isInteger(raw.agentRoleRevision) &&
    raw.agentRoleRevision >= 0
      ? raw.agentRoleRevision
      : undefined;
  const modeId = nonEmpty(raw.modeId);
  const modelId = nonEmpty(raw.modelId);

  let configOptionValues: Record<string, CanonicalConfigOptionValue> | undefined;
  if (
    raw.configOptionValues &&
    typeof raw.configOptionValues === 'object' &&
    !Array.isArray(raw.configOptionValues)
  ) {
    const entries: Array<[string, CanonicalConfigOptionValue]> = [];
    for (const [key, value] of Object.entries(raw.configOptionValues)) {
      if (key.trim().length === 0) continue;
      if (typeof value === 'string' || typeof value === 'boolean') {
        entries.push([key, value]);
      }
    }
    if (entries.length > 0) {
      configOptionValues = Object.fromEntries(entries);
    }
  }

  let mcpServerIds: string[] | undefined;
  if (Array.isArray(raw.mcpServerIds)) {
    const seen = new Set<string>();
    for (const id of raw.mcpServerIds) {
      const normalized = nonEmpty(id);
      if (normalized) seen.add(normalized);
    }
    mcpServerIds = [...seen];
  }

  let memory: { providerId: string; memoryId: string } | undefined;
  if (raw.memory && typeof raw.memory === 'object' && !Array.isArray(raw.memory)) {
    const rawMemory = raw.memory as Record<string, unknown>;
    const providerId = nonEmpty(rawMemory.providerId);
    const memoryId = nonEmpty(rawMemory.memoryId);
    if (providerId && memoryId) {
      memory = { providerId, memoryId };
    }
  }

  if (
    agentConfigId === undefined &&
    agentRoleId === undefined &&
    agentRoleRevision === undefined &&
    modeId === undefined &&
    modelId === undefined &&
    configOptionValues === undefined &&
    mcpServerIds === undefined &&
    memory === undefined
  ) {
    return undefined;
  }

  return {
    ...(agentConfigId !== undefined ? { agentConfigId } : {}),
    ...(agentRoleId !== undefined ? { agentRoleId } : {}),
    ...(agentRoleRevision !== undefined ? { agentRoleRevision } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(configOptionValues !== undefined ? { configOptionValues } : {}),
    ...(mcpServerIds !== undefined ? { mcpServerIds } : {}),
    ...(memory !== undefined ? { memory } : {}),
  };
}

type InputPorts = Parameters<typeof createAcceptedSessionInputs>[0];

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .flatMap((block) => {
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return [(block as { text: string }).text];
      }
      return [];
    })
    .join('\n');
}

function extractCanonicalSubmissionText(send: PendingSessionSend): {
  text: string;
  prompt?: string;
} {
  const fromBlocks = extractTextFromBlocks(send.entry.inputConfig?.inputBlocks);
  const fromItems = extractTextFromBlocks(send.entry.items);
  const rawPrompt = send.entry.inputConfig?.prompt;
  const promptStr = typeof rawPrompt === 'string' && rawPrompt.length > 0 ? rawPrompt : undefined;
  if (fromBlocks.length > 0) {
    return promptStr && promptStr !== fromBlocks
      ? { text: fromBlocks, prompt: promptStr }
      : { text: fromBlocks };
  }
  if (fromItems.length > 0) {
    return promptStr && promptStr !== fromItems
      ? { text: fromItems, prompt: promptStr }
      : { text: fromItems };
  }
  if (promptStr) return { text: promptStr };
  if (send.queue) {
    const acpConfig = send.queue.acpSessionConfig;
    if (
      acpConfig &&
      typeof acpConfig === 'object' &&
      typeof (acpConfig as { prompt?: unknown }).prompt === 'string'
    ) {
      const queuedPrompt = (acpConfig as { prompt: string }).prompt;
      if (queuedPrompt.length > 0) return { text: queuedPrompt };
    }
    if (typeof send.queue.task === 'string' && send.queue.task.length > 0) {
      return { text: send.queue.task };
    }
  }
  return { text: '' };
}

function mapCanonicalDelivery(delivery: PendingSessionSend['delivery']): {
  mode: CanonicalWorkspaceSendMode;
  expectedTurnId?: string;
} {
  switch (delivery.kind) {
    case 'dispatch':
      return delivery.interruptTurnId
        ? { mode: 'interruptAndSend', expectedTurnId: delivery.interruptTurnId }
        : { mode: 'send' };
    case 'guide':
      return { mode: 'steer', expectedTurnId: delivery.expectedTurnId };
    case 'queue':
      return { mode: 'queue' };
    case 'history':
      throw new SessionInputNotSentError(
        'History-only send is not supported on canonical transport'
      );
  }
}

function sanitizeAttachmentFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop()?.trim() ?? '';
  return base.length > 0 ? base : 'attachment';
}

const CLOUD_RETRY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

/** Own ready Roost input for one workspace. The host supplies its existing document and RPC ports. */
export function createWorkspaceAcceptedInputs(args: {
  runtime: SessionSendRuntime;
  runtimeForDelivery?(signal: AbortSignal): SessionSendRuntime;
  accountId: string;
  workspaceId: string;
  localIdentity?: E2eeLocalDataIdentity;
  /** Optional injected IndexedDB factory (defaults to global `indexedDB`). */
  idbFactory?: IDBFactory;
  /** Optional cross-window lock override (defaults to `navigator.locks`). */
  lockOverride?: <T>(
    sessionId: SessionId,
    signal: AbortSignal,
    work: () => Promise<T>
  ) => Promise<T>;
  /** Optional BroadcastChannel factory override for deterministic multi-window tests. */
  broadcastChannelFactory?: (
    name: string
  ) => Pick<BroadcastChannel, 'postMessage' | 'addEventListener' | 'close'>;
  paused?: boolean;
  /** Additional host admission for device-local references, beyond shared preparation. */
  validateLocalAttachments?(send: PendingSessionSend): Promise<void>;
  visible: InputPorts['visible'];
  diagnose?: InputPorts['diagnose'];
  onDelivered?(sessionId: SessionId, turnId: string): void;
  onGuideOutcome?: Parameters<typeof deliverUserTurn>[2];
}) {
  const { runtime } = args;
  const text = (key: string) => i18next.t(key) || key;
  if (runtime.contentMode === 'e2ee' && !args.localIdentity)
    throw new Error('e2ee_local_identity_required');
  const canonicalInput =
    runtime.contentMode === 'e2ee'
      ? null
      : (getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(args.workspaceId) ??
        null);

  /** Most wire errors carry only a code word. Keep the code and any real reason. */
  const formatReadableCloudError = (error: unknown): unknown => {
    if (error instanceof SessionInputNotSentError || !(error instanceof Error)) return error;
    const key = /^Bridge RPC '[^']+' timed out after \d+ms$/u.test(error.message)
      ? 'sessions.inputOutcomeUnknown'
      : isTransientCanonicalSendError(error)
        ? 'sessions.inputWaitingToSend'
        : (cloudInputRefusalI18nKey(error.message) ??
          (isExplicitCanonicalRefusal(error) && !/\s/.test(error.message)
            ? 'sessions.sendError'
            : undefined));
    if (!key) return error;
    const code = (error as { code?: unknown }).code ?? 'busy';
    return Object.assign(new Error(text(key), { cause: error }), { code });
  };

  const buildCanonicalOwner = (
    transport: CanonicalWorkspaceInputTransport,
    options: { readonly drainLegacyIdb: boolean; readonly durableCloud?: boolean }
  ) => {
    const durableCloud = options.durableCloud === true;
    const cloudScope = args.localIdentity
      ? encryptedLocalInstance(args.localIdentity)
      : JSON.stringify([args.accountId, args.workspaceId]);
    const cloudChannel = durableCloud
      ? args.broadcastChannelFactory
        ? args.broadcastChannelFactory(`lody-cloud-inputs:${cloudScope}`)
        : typeof BroadcastChannel === 'undefined'
          ? null
          : new BroadcastChannel(`lody-cloud-inputs:${cloudScope}`)
      : null;
    const inProcessMutexes = new Map<SessionId, Promise<void>>();
    const cloudLock = async <T>(
      sessionId: SessionId,
      signal: AbortSignal,
      work: () => Promise<T>
    ): Promise<T> => {
      if (args.lockOverride) return args.lockOverride(sessionId, signal, work);
      if (typeof navigator !== 'undefined' && navigator.locks) {
        return navigator.locks.request(
          `lody-cloud-input:${cloudScope}:${sessionId}`,
          { signal },
          work
        );
      }
      const prev = inProcessMutexes.get(sessionId) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => gate);
      inProcessMutexes.set(sessionId, tail);
      await prev;
      try {
        if (signal.aborted) throw new DOMException('Input wait canceled', 'AbortError');
        return await work();
      } finally {
        release();
        if (inProcessMutexes.get(sessionId) === tail) inProcessMutexes.delete(sessionId);
      }
    };

    const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const retryAttempts = new Map<string, number>();
    const clearRetryTimer = (id: string) => {
      const timer = retryTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
        retryTimers.delete(id);
      }
    };
    const clearAllRetryTimers = () => {
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryAttempts.clear();
    };
    const scheduleTransientRetry = (id: string) => {
      if (!durableCloud || legacyDrainController.signal.aborted || retryTimers.has(id)) return;
      const attempt = retryAttempts.get(id) ?? 0;
      const delayMs = CLOUD_RETRY_BACKOFF_MS[Math.min(attempt, CLOUD_RETRY_BACKOFF_MS.length - 1)]!;
      retryAttempts.set(id, attempt + 1);
      const timer = setTimeout(() => {
        retryTimers.delete(id);
        if (legacyDrainController.signal.aborted) return;
        inputOwnerRef?.retry(id);
      }, delayMs);
      retryTimers.set(id, timer);
    };
    const wakeTransientRetries = () => {
      if (!durableCloud || legacyDrainController.signal.aborted) return;
      const due = [...retryTimers.keys()];
      for (const id of due) {
        clearRetryTimer(id);
        retryAttempts.set(id, 0);
        inputOwnerRef?.retry(id);
      }
    };
    if (
      durableCloud &&
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      window.addEventListener('online', wakeTransientRetries);
    }

    // `createMemoryInputEchoStore` intentionally strips `attachment.source` from
    // echo rows; retain live Blob handles here only until submit/cancel settles
    // so retries after a staging failure can still upload the original bytes.
    const pendingAttachmentSources = new Map<string, Map<string, Blob>>();
    const stashAttachmentSources = (send: Pick<PendingSessionSend, 'id' | 'attachments'>) => {
      const blobs = new Map<string, Blob>();
      for (const attachment of send.attachments) {
        if (attachment.source) blobs.set(attachment.id, attachment.source);
      }
      if (blobs.size > 0) pendingAttachmentSources.set(send.id, blobs);
    };

    const validateCanonicalTarget = async (send: PendingSessionSend) => {
      const found = await runtime.repo.getDocMeta(getSessionRoomId(send.sessionId));
      const meta = found?.meta as SessionMeta | undefined;
      if (isLoroRepoDocDeleted(found) || meta?.isArchived)
        throw new SessionInputNotSentError(text('sessions.inputTargetUnavailable'));
      const target = meta?.machineId ?? send.creation?.machineId;
      const backend = meta?.historyBackend ?? send.creation?.historyBackend;
      if (backend !== 'roost') {
        throw new SessionInputNotSentError(text('sessions.inputTargetChanged'));
      }
      if (send.targetMachineId && target && target !== send.targetMachineId) {
        throw new SessionInputNotSentError(text('sessions.inputTargetChanged'));
      }
      if (runtime.contentMode === 'e2ee') {
        const machineId = send.targetMachineId ?? target;
        const machine = machineId
          ? await runtime.repo.getDocMeta(getMachineRoomId(machineId))
          : undefined;
        requireEncryptedRoostStreamsOwner(machine?.meta as MachineMeta | undefined);
        if (send.entry.userId !== args.accountId)
          throw new SessionInputNotSentError(text('sessions.sendError'));
      }
      return send.targetMachineId ?? target;
    };

    const isCanonicalVisible = (
      sessionId: SessionId,
      inputId: string,
      delivery: PendingSessionSend['delivery'],
      signal: AbortSignal
    ) => {
      if (delivery.kind === 'queue') {
        return runtime.sendResources.withSessionStore(
          sessionId,
          (store) => {
            const queued = projectedQueue(store.getState()).some(
              (item) => item.userTurnId === inputId
            );
            if (queued) return true;
            const index = store.history.indexOf(inputId);
            return index >= 0 && store.history.turn(index) !== undefined;
          },
          signal
        );
      }
      return args.visible(
        {
          id: inputId,
          sessionId,
          workspaceId: args.workspaceId,
          sequence: 1,
          delivery,
          entry: {
            id: inputId,
            role: 'user',
            timestamp: '',
            status: 'pending',
            read: false,
            finished: true,
            fileDiff: [],
            items: [],
          },
          attachments: [],
        },
        signal
      );
    };

    const legacyIdbFactory = options.drainLegacyIdb
      ? (args.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined))
      : undefined;
    const legacyDrainController = new AbortController();
    let legacyDrainDone: Promise<void> | undefined;
    let inputOwnerRef: ReturnType<typeof createAcceptedSessionInputs> | undefined;

    const submitCanonicalSend = async (send: PendingSessionSend, signal: AbortSignal) => {
      const targetMachineId = await validateCanonicalTarget(send);
      const { text: messageText, prompt: executionPrompt } = extractCanonicalSubmissionText(send);
      const { mode, expectedTurnId } = mapCanonicalDelivery(send.delivery);
      const extractedRunConfig = extractCanonicalTurnRunConfig(
        send.entry.inputConfig ?? send.queue?.acpSessionConfig
      );
      const cloudCreateSession =
        send.creation && transport.cloudDirectOnly
          ? buildCanonicalCreateSessionParams(send.creation, send.entry.inputConfig)
          : null;
      let runConfig = extractedRunConfig;
      if (cloudCreateSession && send.creation) {
        const creationAgentConfigId = nonEmptyTrimmed(send.creation.agentConfigId);
        const creationRoleId = nonEmptyTrimmed(send.creation.agentRoleId);
        const creationRoleRev =
          typeof send.creation.agentRoleRevision === 'number' &&
          Number.isInteger(send.creation.agentRoleRevision) &&
          send.creation.agentRoleRevision > 0
            ? send.creation.agentRoleRevision
            : undefined;
        runConfig = {
          ...extractedRunConfig,
          ...(extractedRunConfig?.agentConfigId === undefined && creationAgentConfigId !== undefined
            ? { agentConfigId: creationAgentConfigId }
            : {}),
          ...(extractedRunConfig?.agentRoleId === undefined && creationRoleId !== undefined
            ? {
                agentRoleId: creationRoleId,
                ...(creationRoleRev !== undefined ? { agentRoleRevision: creationRoleRev } : {}),
              }
            : {}),
        };
      }
      if (send.creation && !cloudCreateSession) {
        await prepareUserTurnWrite(runtime, send, signal);
      }
      throwIfSendAborted(signal);
      const descriptors: CanonicalWorkspaceAttachmentDescriptor[] = [];
      if (send.attachments.length > 0) {
        const stashed = pendingAttachmentSources.get(send.id);
        const uploads: CanonicalWorkspaceAttachmentUpload[] = [];
        for (const attachment of send.attachments) {
          const source = attachment.source ?? stashed?.get(attachment.id);
          if (!source) {
            throw new SessionInputNotSentError(text('sessions.sendError'));
          }
          let kind: 'image' | 'file' = attachment.kind;
          let fileName = sanitizeAttachmentFileName(attachment.name);
          let mimeType = attachment.mimeType?.trim() || 'application/octet-stream';
          let payloadBlob: Blob = source;
          if (attachment.kind === 'image') {
            const sourceFile = new File([source], fileName, {
              type: attachment.mimeType?.trim() || '',
              lastModified: attachment.lastModified,
            });
            try {
              const prepared = await compressSessionImage(sourceFile, { signal });
              throwIfSendAborted(signal);
              if (prepared.kind === 'fallback-file') {
                kind = 'file';
                fileName = sanitizeAttachmentFileName(prepared.file.name);
                mimeType = prepared.file.type?.trim() || mimeType;
                payloadBlob = prepared.file;
              } else {
                kind = 'image';
                fileName = sanitizeAttachmentFileName(prepared.file.name);
                mimeType = prepared.file.type;
                payloadBlob = prepared.file;
              }
            } catch (error) {
              throwIfSendAborted(signal);
              throw new SessionInputNotSentError(
                error instanceof Error ? error.message : text('sessions.sendError')
              );
            }
          }
          const bytes = new Uint8Array(await payloadBlob.arrayBuffer());
          const descriptor: CanonicalWorkspaceAttachmentDescriptor = {
            kind,
            fileName,
            mimeType,
            sizeBytes: bytes.byteLength,
          };
          descriptors.push(descriptor);
          uploads.push({ ...descriptor, bytes });
        }
        throwIfSendAborted(signal);
        try {
          await transport.stageAttachments(
            {
              sessionId: send.sessionId,
              inputId: send.id,
              text: messageText,
              ...(executionPrompt !== undefined ? { prompt: executionPrompt } : {}),
              mode,
              ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
              ...(runConfig !== undefined ? { runConfig } : {}),
              attachments: uploads,
            },
            signal
          );
        } catch (error) {
          if (error instanceof SessionInputNotSentError) throw error;
          if (durableCloud && isTransientCanonicalSendError(error)) {
            scheduleTransientRetry(send.id);
            throw error;
          }
          if (durableCloud && isExplicitCanonicalRefusal(error)) {
            clearRetryTimer(send.id);
            retryAttempts.delete(send.id);
            throw error;
          }
          throw new SessionInputNotSentError(
            error instanceof Error ? error.message : text('sessions.sendError')
          );
        }
      }
      throwIfSendAborted(signal);
      try {
        const receipt = await transport.submit(
          {
            sessionId: send.sessionId,
            ...(targetMachineId ? { machineId: targetMachineId } : {}),
            inputId: send.id,
            text: messageText,
            ...(executionPrompt !== undefined ? { prompt: executionPrompt } : {}),
            mode,
            ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
            ...(descriptors.length > 0 ? { attachments: descriptors } : {}),
            ...(runConfig !== undefined ? { runConfig } : {}),
            ...(cloudCreateSession !== null ? { createSession: cloudCreateSession } : {}),
          },
          signal
        );
        if (durableCloud && receipt === 'unknown') {
          scheduleTransientRetry(send.id);
        } else {
          clearRetryTimer(send.id);
          retryAttempts.delete(send.id);
          pendingAttachmentSources.delete(send.id);
        }
        return receipt;
      } catch (error) {
        if (durableCloud && isTransientCanonicalSendError(error)) {
          scheduleTransientRetry(send.id);
        } else {
          clearRetryTimer(send.id);
          retryAttempts.delete(send.id);
          pendingAttachmentSources.delete(send.id);
        }
        throw error;
      } finally {
        if (!durableCloud) {
          pendingAttachmentSources.delete(send.id);
        }
      }
    };

    const lookupCanonicalReceipt = async (
      sessionId: SessionId,
      inputId: string,
      signal: AbortSignal
    ) => {
      try {
        const receipt = await transport.lookupReceipt(sessionId, inputId, signal);
        if (durableCloud && receipt !== 'unknown') {
          clearRetryTimer(inputId);
          retryAttempts.delete(inputId);
          pendingAttachmentSources.delete(inputId);
        }
        return receipt;
      } catch (error) {
        if (durableCloud && isTransientCanonicalSendError(error)) {
          scheduleTransientRetry(inputId);
        }
        throw error;
      }
    };

    const basePorts = createAppServerInputPorts({
      resources: runtime.sendResources,
      accountId: args.accountId,
      workspaceId: args.workspaceId,
      paused: args.paused,
      listPending: async () => [],
      submit: submitCanonicalSend,
      lookupReceipt: lookupCanonicalReceipt,
      abandonInput: async (sessionId, inputId) => {
        clearRetryTimer(inputId);
        retryAttempts.delete(inputId);
        pendingAttachmentSources.delete(inputId);
        if (transport.abandonInput) {
          await transport.abandonInput({
            sessionId,
            inputId,
            acknowledgeRemoteMayRun: true,
          });
        }
        await transport.cancelAttachmentStaging(sessionId, inputId).catch(() => false);
      },
      ...(transport.retryInput
        ? {
            retryInput: async (sessionId: SessionId, inputId: string, signal: AbortSignal) => {
              const res = await transport.retryInput!({ sessionId, inputId }, signal);
              return res.receipt;
            },
          }
        : {}),
      isVisible: isCanonicalVisible,
      confirmed: (send) => {
        clearRetryTimer(send.id);
        retryAttempts.delete(send.id);
        pendingAttachmentSources.delete(send.id);
        if (send.delivery.kind !== 'guide') args.onDelivered?.(send.sessionId, send.id);
      },
      unknownMessage: () => text('sessions.inputOutcomeUnknown'),
      diagnose: args.diagnose,
      ...(legacyIdbFactory
        ? {
            beforeFirstList: async (storage) => {
              if (!legacyDrainDone) {
                legacyDrainDone = drainLegacySessionInputs({
                  accountId: args.accountId,
                  workspaceId: args.workspaceId,
                  localIdentity: args.localIdentity,
                  idbFactory: legacyIdbFactory,
                  storage,
                  lookupReceipt: (sessionId, inputId, signal) =>
                    transport.lookupReceipt(sessionId, inputId, signal),
                  isVisible: isCanonicalVisible,
                  unknownMessage: () => text('sessions.inputOutcomeUnknown'),
                  diagnose: args.diagnose,
                  signal: legacyDrainController.signal,
                }).then((result) => {
                  const hasHydrated =
                    result.queuedIds.length > 0 ||
                    result.unknownIds.length > 0 ||
                    result.confirmedIds.length > 0 ||
                    result.failedIds.length > 0;
                  if (hasHydrated && !args.paused && !legacyDrainController.signal.aborted) {
                    queueMicrotask(() => {
                      if (!legacyDrainController.signal.aborted) {
                        void inputOwnerRef?.resume().catch(() => {});
                      }
                    });
                  }
                });
              }
              await legacyDrainDone;
            },
            onLegacyRowRemove: (id) =>
              deleteLegacySessionInputRow(
                args.accountId,
                args.workspaceId,
                id,
                legacyIdbFactory,
                args.localIdentity
              ),
          }
        : {}),
    });
    const mapCloudReceipt = (
      inputId: string,
      receipt: Awaited<ReturnType<typeof transport.submit>>
    ) => {
      switch (receipt) {
        case 'unknown':
          return { status: 'unobserved' as const };
        case 'accepted':
        case 'savedInOrder':
        case 'taken':
          return { status: 'accepted' as const, turnId: inputId, active: true };
        case 'rejected':
          // Never ran: keep the row failed and editable instead of settling it away.
          throw Object.assign(new Error(text('sessions.sendError')), { code: 'rejected' });
        case 'abandoned':
          return { status: 'accepted' as const, turnId: inputId, active: false };
      }
    };
    /** Most wire errors carry only a code word. Keep the code and any real reason. */
    const readable = formatReadableCloudError;
    const durableStorage = durableCloud
      ? createCloudCanonicalInputStorage(
          args.accountId,
          args.workspaceId,
          args.idbFactory,
          args.localIdentity
        )
      : null;
    const ports: InputPorts = durableStorage
      ? {
          ...basePorts,
          storage: {
            ...durableStorage,
            patch: async (id, patch) => {
              if (patch.canceled) {
                const current = await durableStorage.get(id);
                if (current && !current.canceled) {
                  clearRetryTimer(id);
                  retryAttempts.delete(id);
                  if (transport.abandonInput) {
                    await transport
                      .abandonInput({
                        sessionId: current.send.sessionId,
                        inputId: id,
                        acknowledgeRemoteMayRun: true,
                      })
                      .catch((error: unknown) => {
                        if (!current.send.creation || !isMissingOrDeniedSession(error)) throw error;
                      });
                  }
                  pendingAttachmentSources.delete(id);
                  await transport
                    .cancelAttachmentStaging(current.send.sessionId, id)
                    .catch(() => false);
                }
              }
              return durableStorage.patch(id, patch);
            },
          },
          lock: cloudLock,
          lookup: async (send, signal) => {
            try {
              return mapCloudReceipt(
                send.id,
                await lookupCanonicalReceipt(send.sessionId, send.id, signal)
              );
            } catch (error) {
              // The create request authorizes itself and is idempotent per input id.
              if (send.creation && isMissingOrDeniedSession(error))
                return { status: 'unobserved' as const };
              throw readable(error);
            }
          },
          write: async (send, signal) => {
            const receipt = await basePorts.resources
              .run(() => submitCanonicalSend(send, signal))
              .catch((error: unknown) => {
                throw readable(error);
              });
            return {
              ...mapCloudReceipt(send.id, receipt),
              dispatchHandled: true,
            };
          },
          isExplicitRefusal: isExplicitCanonicalRefusal,
          rollbackCancelOnError: true,
          changed: () => cloudChannel?.postMessage('changed'),
        }
      : basePorts;
    const inputOwner = createAcceptedSessionInputs(ports);
    inputOwnerRef = inputOwner;
    cloudChannel?.addEventListener('message', () => {
      void inputOwner.refresh().catch(() => {});
    });
    return {
      ...inputOwner,
      enqueue(send: Omit<PendingSessionSend, 'sequence' | 'error'>) {
        stashAttachmentSources(send);
        try {
          inputOwner.enqueue(send);
        } catch (error) {
          pendingAttachmentSources.delete(send.id);
          throw error;
        }
      },
      retry(id: string) {
        clearRetryTimer(id);
        retryAttempts.delete(id);
        if (durableCloud) {
          // Receipt-first recovery: `inputOwner.retry` runs `lookupReceipt` before resubmitting
          // with the exact same `inputId`. Never swallow errors silently.
          inputOwner.retry(id);
          return;
        }
        const snapshot = inputOwner.getSnapshot().find((item) => item.id === id);
        if (snapshot?.inputState === 'unknown' && transport.retryInput) {
          void transport
            .retryInput({ sessionId: snapshot.sessionId, inputId: id })
            .catch(() => undefined)
            .finally(() => {
              if (!legacyDrainController.signal.aborted) {
                inputOwner.retry(id);
              }
            });
          return;
        }
        inputOwner.retry(id);
      },
      cancel: async (id: string) => {
        clearRetryTimer(id);
        retryAttempts.delete(id);
        try {
          await inputOwner.cancel(id);
          pendingAttachmentSources.delete(id);
        } catch (error) {
          throw error;
        }
      },
      async dispose() {
        legacyDrainController.abort();
        clearAllRetryTimers();
        if (
          durableCloud &&
          typeof window !== 'undefined' &&
          typeof window.removeEventListener === 'function'
        ) {
          window.removeEventListener('online', wakeTransientRetries);
        }
        cloudChannel?.close();
        pendingAttachmentSources.clear();
        await inputOwner.dispose();
      },
    };
  };

  if (canonicalInput && !canonicalInput.cloudDirectOnly) {
    return buildCanonicalOwner(canonicalInput, { drainLegacyIdb: true });
  }

  const scope = args.localIdentity
    ? encryptedLocalInstance(args.localIdentity)
    : JSON.stringify([args.accountId, args.workspaceId]);
  const channel =
    typeof BroadcastChannel === 'undefined'
      ? null
      : new BroadcastChannel(`lody-session-inputs:${scope}`);
  const validateTarget = async (send: PendingSessionSend) => {
    if (
      normalizeSessionInputBlocks(send.entry.inputConfig?.inputBlocks, '').some(
        (block) => block.type === 'local_attachment'
      )
    )
      await args.validateLocalAttachments?.(send);
    const found = await runtime.repo.getDocMeta(getSessionRoomId(send.sessionId));
    const meta = found?.meta as SessionMeta | undefined;
    if (isLoroRepoDocDeleted(found) || meta?.isArchived)
      throw new SessionInputNotSentError(text('sessions.inputTargetUnavailable'));
    const target = meta?.machineId ?? send.creation?.machineId;
    const backend = meta?.historyBackend ?? send.creation?.historyBackend;
    const legacyLoroCreation = isLegacyLoroCreationSend(send);
    if (
      !send.targetMachineId ||
      target !== send.targetMachineId ||
      (send.operation || legacyLoroCreation
        ? (backend ?? 'loro') !== send.historyBackend
        : backend !== 'roost')
    ) {
      throw new SessionInputNotSentError(text('sessions.inputTargetChanged'));
    }
    if (legacyLoroCreation) {
      if (send.workspaceId !== args.workspaceId || send.entry.userId !== args.accountId) {
        throw new SessionInputNotSentError(text('sessions.sendError'));
      }
      return;
    }
    if (send.operation) {
      const owner = await resolveInputOwner(
        runtime,
        meta,
        args.accountId,
        send.operation.command.action === 'dispatch'
      );
      if (
        !owner ||
        send.workspaceId !== args.workspaceId ||
        send.operation.userId !== owner.userId ||
        send.operation.machineId !== owner.machineId ||
        send.operation.sessionId !== send.sessionId
      )
        throw new SessionInputNotSentError(text('sessions.inputTargetChanged'));
      return;
    }
    const machine = await runtime.repo.getDocMeta(getMachineRoomId(send.targetMachineId));
    if (runtime.contentMode === 'e2ee') {
      requireEncryptedRoostStreamsOwner(machine?.meta as MachineMeta | undefined);
      if (send.entry.userId !== args.accountId)
        throw new SessionInputNotSentError(text('sessions.sendError'));
      assertProtectedAttachmentReferences([
        ...normalizeSessionInputBlocks(send.entry.inputConfig?.inputBlocks, ''),
        ...send.attachments.flatMap((item) => (item.ready ? [item.ready] : [])),
      ]);
    }
    if (
      !machineSupportsSessionInputAcceptance(machine?.meta as MachineMeta | undefined) ||
      (send.delivery.kind === 'dispatch' &&
        !machineSupportsSessionInputDispatch(machine?.meta as MachineMeta | undefined))
    ) {
      throw new SessionInputNotSentError(text('sessions.inputOwnerNeedsUpdate'));
    }
  };
  const legacyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const legacyRetryAttempts = new Map<string, number>();
  let legacyDisposed = false;
  let legacyInputOwnerRef: ReturnType<typeof createAcceptedSessionInputs> | undefined;
  const clearLegacyRetryTimer = (id: string) => {
    const timer = legacyRetryTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      legacyRetryTimers.delete(id);
    }
  };
  const clearAllLegacyRetryTimers = () => {
    for (const timer of legacyRetryTimers.values()) clearTimeout(timer);
    legacyRetryTimers.clear();
    legacyRetryAttempts.clear();
  };
  const allowsLegacyTransientRetry = (send: PendingSessionSend) =>
    Boolean(canonicalInput) || isLegacyLoroCreationSend(send);
  const scheduleLegacyTransientRetry = (id: string) => {
    if (legacyDisposed || legacyRetryTimers.has(id)) return;
    const attempt = legacyRetryAttempts.get(id) ?? 0;
    const delayMs = CLOUD_RETRY_BACKOFF_MS[Math.min(attempt, CLOUD_RETRY_BACKOFF_MS.length - 1)]!;
    legacyRetryAttempts.set(id, attempt + 1);
    const timer = setTimeout(() => {
      legacyRetryTimers.delete(id);
      if (legacyDisposed) return;
      legacyInputOwnerRef?.retry(id);
    }, delayMs);
    legacyRetryTimers.set(id, timer);
  };
  const wakeLegacyTransientRetries = () => {
    if (legacyDisposed) return;
    const due = [...legacyRetryTimers.keys()];
    for (const id of due) {
      clearLegacyRetryTimer(id);
      legacyRetryAttempts.set(id, 0);
      legacyInputOwnerRef?.retry(id);
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', wakeLegacyTransientRetries);
  }
  const access = async (send: PendingSessionSend, signal: AbortSignal, inspect: boolean) => {
    try {
      await validateTarget(send);
      if (send.operation) {
        const opResult = await acceptOwnerInput(runtime, send, signal, inspect);
        clearLegacyRetryTimer(send.id);
        legacyRetryAttempts.delete(send.id);
        return opResult;
      }
      if (isLegacyLoroCreationSend(send)) {
        if (!inspect) {
          await prepareUserTurnWrite(runtime, send, signal);
          throwIfSendAborted(signal);
        }
        const result = await runtime.sendResources.withSessionStore(
          send.sessionId,
          async (store) => {
            await validateTarget(send);
            throwIfSendAborted(signal);
            // Remote Loro appendTurn is not idempotent by turn id; check history
            // under the session lease before appending so retries deliver once.
            const existing = await store.sessionData.history.readTurn(send.entry.id);
            if (existing.state === 'ready') {
              if (existing.turn.role !== 'user') {
                throw new SessionInputNotSentError(text('sessions.sendError'));
              }
              return {
                status: 'accepted' as const,
                turnId: send.entry.id,
                active: true,
                localReplica: true,
              };
            }
            if (existing.state !== 'missing') {
              throw new Error('Accepted conversation history is not readable');
            }
            if (inspect) return { status: 'unobserved' as const };
            const userId = send.entry.userId?.trim();
            if (!userId) throw new SessionInputNotSentError(text('sessions.sendError'));
            if (store.getState().humanInputReceipts?.[send.entry.id]?.userId !== userId) {
              await commitSessionState(store, (draft: SessionDocDraft) => {
                draft.humanInputReceipts ??= {};
                draft.humanInputReceipts[send.entry.id] = { userId };
              });
            }
            await validateTarget(send);
            throwIfSendAborted(signal);
            await store.sessionData.commands.appendTurn(send.entry);
            return {
              status: 'accepted' as const,
              turnId: send.entry.id,
              active: true,
              localReplica: true,
            };
          },
          signal
        );
        clearLegacyRetryTimer(send.id);
        legacyRetryAttempts.delete(send.id);
        return result;
      }
      if (!inspect) {
        await prepareUserTurnWrite(runtime, send, signal);
        await persistHumanInputReceipt(runtime, send.sessionId, send.entry, signal);
        throwIfSendAborted(signal);
      }
      const result = await runtime.sendResources.withSessionStore(
        send.sessionId,
        async (store) => {
          if (!store.sessionData.inputAcceptance)
            throw new SessionInputNotSentError(text('sessions.inputOwnerNeedsUpdate'));
          await validateTarget(send);
          const port = store.sessionData.inputAcceptance;
          if (port.targetMachineId !== send.targetMachineId)
            throw new SessionInputNotSentError(text('sessions.inputTargetChanged'));
          throwIfSendAborted(signal);
          if (inspect) return port.lookup(send.entry);
          if (send.delivery.kind !== 'dispatch') return port.accept(send.entry);
          if (!port.acceptAndDispatch)
            throw new SessionInputNotSentError(text('sessions.inputOwnerNeedsUpdate'));
          const accepted = await port.acceptAndDispatch(send.entry);
          return accepted.status === 'accepted' && accepted.localReplica
            ? accepted
            : { ...accepted, dispatchHandled: true };
        },
        signal
      );
      clearLegacyRetryTimer(send.id);
      legacyRetryAttempts.delete(send.id);
      return result;
    } catch (error) {
      if (allowsLegacyTransientRetry(send) && isTransientCanonicalSendError(error)) {
        scheduleLegacyTransientRetry(send.id);
        throw formatReadableCloudError(error);
      }
      throw error;
    }
  };
  const inputOwner = createAcceptedSessionInputs({
    resources: runtime.sendResources,
    storage: createSessionInputStorage(
      args.accountId,
      args.workspaceId,
      args.idbFactory,
      args.localIdentity
    ),
    paused: args.paused,
    lock: async <T>(
      sessionId: import('@lody/shared').SessionId,
      signal: AbortSignal,
      work: () => Promise<T>
    ): Promise<T> => {
      if (!navigator.locks)
        return Promise.reject(
          new SessionInputNotSentError(text('sessions.inputStorageUnavailable'))
        );
      return navigator.locks.request(`lody-session-input:${scope}:${sessionId}`, { signal }, work);
    },
    ...(runtime.contentMode === 'e2ee' && {
      prepareIntent: async (send: PendingSessionSend, signal: AbortSignal) => {
        await validateTarget(send);
        return prepareSignedIntent(runtime, send.sessionId, {
          ...send.entry,
          machineId: send.targetMachineId,
          signal,
        });
      },
    }),
    write: (send, signal) => access(send, signal, false),
    lookup: (send, signal) => access(send, signal, true),
    isExplicitRefusal: isExplicitLegacyRefusal,
    confirmed: (send) => {
      if (!send.operation && send.delivery.kind !== 'guide')
        args.onDelivered?.(send.sessionId, send.id);
    },
    deliver: async (send, signal, receipt) => {
      try {
        // The host owns activation and Steer. Only a separately requested
        // interrupt may still need the existing targeted cancel path.
        if (send.operation && !(send.delivery.kind === 'dispatch' && send.delivery.interruptTurnId))
          return;
        if (send.delivery.kind === 'dispatch' && receipt.dispatchHandled) {
          if (send.delivery.interruptTurnId && receipt.status === 'accepted' && receipt.active) {
            throwIfSendAborted(signal);
            await cancelSessionTurn(
              args.runtimeForDelivery?.(signal) ?? runtime,
              send.sessionId,
              send.delivery.interruptTurnId,
              { mode: 'interrupt', machineId: send.targetMachineId ?? null }
            );
          }
          return undefined;
        }
        await validateTarget(send);
        throwIfSendAborted(signal);
        const deliverWithAck = (
          waitForUploadAck?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>
        ) =>
          deliverUserTurn(
            args.runtimeForDelivery?.(signal) ?? runtime,
            send,
            args.onGuideOutcome,
            waitForUploadAck ? { waitForUploadAck, signal } : undefined
          );
        if (send.delivery.kind === 'dispatch') {
          if (receipt.status === 'accepted' && receipt.localReplica) {
            await deliverWithAck(receipt.waitForUploadAck);
            return undefined;
          }
          const delivered = await runtime.sendResources.withSessionStore(
            send.sessionId,
            (store) => {
              const port = store.sessionData.inputAcceptance;
              if (!port?.acceptAndDispatch || port.targetMachineId !== send.targetMachineId)
                throw new SessionInputNotSentError(text('sessions.inputOwnerNeedsUpdate'));
              return port.acceptAndDispatch(send.entry);
            },
            signal
          );
          if (delivered.status === 'accepted' && delivered.localReplica && delivered.active) {
            await deliverWithAck(delivered.waitForUploadAck);
            return undefined;
          }
          if (
            delivered.status === 'accepted' &&
            delivered.active &&
            send.delivery.interruptTurnId
          ) {
            throwIfSendAborted(signal);
            await cancelSessionTurn(
              args.runtimeForDelivery?.(signal) ?? runtime,
              send.sessionId,
              send.delivery.interruptTurnId,
              { mode: 'interrupt', machineId: send.targetMachineId ?? null }
            );
          }
          return delivered;
        }
        const replicaWait =
          receipt.status === 'accepted' && receipt.localReplica
            ? receipt.waitForUploadAck
            : undefined;
        const current = await runtime.sendResources.withSessionStore(
          send.sessionId,
          (store) => store.sessionData.history.readTurn(send.id),
          signal
        );
        if (current.state !== 'ready') {
          if (current.state === 'missing') {
            if (send.delivery.kind === 'guide' && receipt.status === 'accepted' && receipt.active) {
              throwIfSendAborted(signal);
              await deliverWithAck(replicaWait);
            }
            return undefined;
          }
          throw new Error('Accepted Roost input history is not readable');
        }
        if (
          !isSessionHistoryStatusAwaitingStart(current.turn.status) &&
          send.delivery.kind !== 'guide'
        ) {
          return undefined;
        }
        throwIfSendAborted(signal);
        await deliverWithAck(replicaWait);
        return undefined;
      } catch (error) {
        if (allowsLegacyTransientRetry(send) && isTransientCanonicalSendError(error)) {
          scheduleLegacyTransientRetry(send.id);
          throw formatReadableCloudError(error);
        }
        throw error;
      }
    },
    visible: args.visible,
    unknownMessage: () => text('sessions.inputOutcomeUnknown'),
    changed: () => channel?.postMessage('changed'),
    diagnose: args.diagnose,
  });
  channel?.addEventListener('message', () => {
    void inputOwner.refresh().catch(() => {});
  });
  legacyInputOwnerRef = inputOwner;
  const legacyOwner = {
    ...inputOwner,
    retry(id: string) {
      clearLegacyRetryTimer(id);
      legacyRetryAttempts.delete(id);
      inputOwner.retry(id);
    },
    async cancel(id: string) {
      clearLegacyRetryTimer(id);
      legacyRetryAttempts.delete(id);
      await inputOwner.cancel(id);
    },
    async dispose() {
      legacyDisposed = true;
      clearAllLegacyRetryTimers();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', wakeLegacyTransientRetries);
      }
      channel?.close();
      await inputOwner.dispose();
    },
  };
  if (!canonicalInput) {
    return legacyOwner;
  }

  // Plaintext cloud hybrid: Send/Steer/Queue/InterruptAndSend (including raw-source
  // attachments) on existing Roost sessions and supported atomic createSession
  // first-turn submits without attachments go through canonical `input/submit`, while
  // unsupported creation sources, creation with attachments, ready-only attachments,
  // and legacy/e2ee sessions stay on `legacyOwner`.
  const canonicalOwner = buildCanonicalOwner(canonicalInput, {
    drainLegacyIdb: false,
    durableCloud: true,
  });
  const listeners = new Set<() => void>();
  let mergedSnapshot: readonly PendingSessionSend[] = [];
  const recompute = () => {
    mergedSnapshot = [
      ...new Map(
        [...legacyOwner.getSnapshot(), ...canonicalOwner.getSnapshot()].map((send) => [
          send.id,
          send,
        ])
      ).values(),
    ].sort((left, right) => left.sequence - right.sequence);
    for (const listener of listeners) listener();
  };
  const stopSubs = [legacyOwner.subscribe(recompute), canonicalOwner.subscribe(recompute)];
  recompute();
  const routesToCanonical = (
    send: Pick<
      PendingSessionSend,
      | 'historyBackend'
      | 'creation'
      | 'entry'
      | 'queue'
      | 'queueReplace'
      | 'attachments'
      | 'delivery'
    >
  ) =>
    canUseCanonicalInputForSend({
      transport: canonicalInput,
      contentMode: runtime.contentMode,
      historyBackend: send.historyBackend,
      creation: send.creation,
      inputConfig: send.entry.inputConfig,
      queue: send.queue,
      queueReplace: send.queueReplace,
      attachments: send.attachments,
      delivery: send.delivery,
    });
  return {
    getSnapshot: () => mergedSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    enqueue(send: Omit<PendingSessionSend, 'sequence' | 'error'>) {
      if (routesToCanonical(send)) canonicalOwner.enqueue(send);
      else legacyOwner.enqueue(send);
    },
    retainQueueEdit: legacyOwner.retainQueueEdit,
    hasOtherBackendPending(sessionId: SessionId, forCanonical: boolean): boolean {
      const other = forCanonical ? legacyOwner : canonicalOwner;
      return other
        .getSnapshot()
        .some((send) => send.sessionId === sessionId && !isSavedQueueEdit(send));
    },
    retry(id: string) {
      if (canonicalOwner.getSnapshot().some((item) => item.id === id)) canonicalOwner.retry(id);
      else legacyOwner.retry(id);
    },
    cancel: (id: string) =>
      Promise.all([canonicalOwner.cancel(id), legacyOwner.cancel(id)]).then(() => undefined),
    cancelSessions: (ids: Iterable<SessionId>) => {
      const targets = [...ids];
      return Promise.all([
        canonicalOwner.cancelSessions(targets),
        legacyOwner.cancelSessions(targets),
      ]).then(() => undefined);
    },
    rememberDelivery(send: Parameters<typeof legacyOwner.rememberDelivery>[0]) {
      if (canonicalOwner.getSnapshot().some((item) => item.id === send.id)) {
        canonicalOwner.rememberDelivery(send);
      } else {
        legacyOwner.rememberDelivery(send);
      }
    },
    ownsDelivery: (
      id: Parameters<typeof legacyOwner.ownsDelivery>[0],
      kind: Parameters<typeof legacyOwner.ownsDelivery>[1]
    ) => canonicalOwner.ownsDelivery(id, kind) || legacyOwner.ownsDelivery(id, kind),
    async capturePredecessors(sessionId: SessionId): Promise<readonly string[]> {
      const [canon, legacy] = await Promise.all([
        canonicalOwner.capturePredecessors(sessionId),
        legacyOwner.capturePredecessors(sessionId),
      ]);
      return [...new Set([...canon, ...legacy])];
    },
    afterInputs<T>(
      sessionId: SessionId,
      ids: readonly string[],
      signal: AbortSignal,
      work: () => Promise<T>
    ): Promise<T> {
      return canonicalOwner.afterInputs(sessionId, ids, signal, () =>
        legacyOwner.afterInputs(sessionId, ids, signal, work)
      );
    },
    resume: () =>
      Promise.all([canonicalOwner.resume(), legacyOwner.resume()]).then(() => undefined),
    refresh: () =>
      Promise.all([canonicalOwner.refresh(), legacyOwner.refresh()]).then(() => undefined),
    acknowledgeLanded(ids: Iterable<string>) {
      const list = [...ids];
      return Promise.all([
        canonicalOwner.acknowledgeLanded(list),
        legacyOwner.acknowledgeLanded(list),
      ]).then(() => undefined);
    },
    async dispose() {
      for (const stop of stopSubs) stop();
      listeners.clear();
      await Promise.all([canonicalOwner.dispose(), legacyOwner.dispose()]);
    },
  };
}
