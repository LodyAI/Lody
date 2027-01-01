import { usageSharingAllowed } from '@/lib/usage-sharing';
import { writePluginAnnotation } from '@lody/shared/plugins/annotations';
import { lifecycleCommandInputs } from '@lody/shared/commands/host-commands';
import { executeSessionLifecycle } from '../commands/session-lifecycle';
import { userAtom } from '../atoms';
import { lodyCommands, type WorkspaceRef } from '@lody/plugin-sdk';
import { clientPluginEvents } from '../plugins/client-events';
import { createWorkspaceCommandExecutor } from '../commands/workspace-command-executor';
import { useSessionOwnerAccess } from './use-session-owner-access';
import { useSessionManagementGuard } from './use-session-management-guard';
import { useSessionDeleteGuard } from './use-session-delete-guard';
import { useEnsureCloudMachineAwake } from './use-ensure-cloud-machine-awake';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import { useCallback, useMemo, useRef } from 'react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useCloudQuery, useCloudMutation } from '@lody/platform/react';
import type {
  Session,
  SessionStatus,
  SessionHistory,
  SessionHistoryInput,
  SessionId,
  SessionMeta,
  SessionToCreate,
  MachineId,
  MachineLegacyMetaFields,
  SessionTurnInputConfig,
  MachineFlockKey,
  SessionGoalAction,
  SessionGoalResponse,
} from '@lody/shared';
import {
  getMachineRoomId,
  getMachineFlockDocId,
  getMachineFlockDeleteLocalProjectIds,
  getMachineFlockLocalProjects,
  getSessionRoomId,
  machineFlockKeys,
  SessionStatusFactory,
  getLocalProjectHistoryProviderKey,
  getServerNow,
  hasUnseenFailedLatestTurn,
  LEGACY_SESSION_HISTORY_BACKEND,
  ROOST_SESSION_HISTORY_BACKEND,
  evaluateSessionCreateQuota,
  formatSessionQuotaRejection,
  isConvexUnauthenticatedError,
  isLoroRepoDocDeleted,
  readMachineFlockRowsFromFlock,
  computeActivityWatermarkPatch,
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  planStatusViewCommand,
  statusViewTier,
  resolveSessionEffectiveUnreadAt,
  resolveSessionOperationTargetsFromMetas,
  resolveSessionTreeParentId,
  validateSetParentConversation,
  type StatusViewCommand,
  type StatusViewState,
  type StatusViewWrite,
} from '@lody/shared';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
// Default import: `debug` is CJS. Named `{ debug }` breaks Vite 8 / TanStack
// module-runner interop used by site-docs SSR (UNEXPECTED named-export error).
import debug from 'debug';
import { toast } from '@/lib/toast';
import i18next from 'i18next';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '@/atoms/presence';
import {
  buildStatusViewSessionsWithPresence,
  readActiveStatusViewState,
} from '@/atoms/status-view-state';
import {
  clearSessionRunConfigDraftsAtom,
  sessionRunConfigDraftAccountAtom,
} from '@/atoms/session-run-config-drafts';
import {
  readWarmArchiveTreeTargets,
  setDocMetaByRoomIdAtom,
  sessionMetaCacheAtom,
  sessionMetaCountAtom,
  withBatchedLocalDocMetaEvents,
  type RepoArchiveTreeTargets,
} from '@/atoms/doc-meta';
import { createScanYielder } from '@/lib/doc-meta-batch';
import {
  addRpcDeliveredTurn,
  getRpcDeliveredTurnKey,
  rpcDeliveredTurnsAtom,
} from '@/atoms/session-dispatch-delivery';
import {
  captureSessionChatEvent,
  countSessionMentions,
  resolveSessionChatType,
  type SessionChatType,
  type SessionMentionCounts,
} from '@/lib/session-chat-analytics';
import { recordClientError } from '@/lib/client-log';
import { sendIpc } from '@/lib/electron-ipc-client';
import { useAuthenticatedConvex } from './use-authenticated-convex';
import { roostHistoryFeatureEnabledAtom } from '@/atoms/settings';
import { resolveSidebarLogicalParentRowId } from '@/lib/session-opened-by-tree';
import { statusViewPatchToMeta, statusViewSessionsFromMetas } from '@/lib/status-view-state';
import { deleteWorkspacePinSection, writeWorkspacePinSection } from '@/lib/workspace-catalog-write';
import {
  createSessionSubmission,
  type CreateSessionResult,
  type StartSessionResult,
} from '@/lib/session-submission';
import { cancelSessionTurn } from '@/lib/session-send-delivery';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalWorkspaceCommandTransport,
} from '../providers/canonical-app-server-registry';

const log = debug('lody:session-actions');

function getCanonicalCommandTransport(
  workspaceId: string
): CanonicalWorkspaceCommandTransport | null {
  return (
    getCanonicalWorkspaceTransportProvider()?.createWorkspaceCommandTransport?.(workspaceId) ?? null
  );
}

function createCanonicalBatchOutcomeError(errorCode: string | undefined): Error {
  return Object.assign(
    new Error(errorCode ?? 'canonical_session_batch_failed'),
    errorCode ? { code: errorCode } : {}
  );
}

type RepoDocMetaPatch = Parameters<WorkspaceRuntime['repo']['upsertDocMeta']>[1];

export {
  countSessionMentions,
  resolveSessionChatType,
  type SessionChatType,
  type SessionMentionCounts,
};

/**
 * Local workspace state rejected creating this session for billing reasons
 * (free session limit, or the workspace is waiting on checkout). Callers surface
 * an upgrade/checkout prompt instead of a generic failure toast.
 */
export class SessionCreateBillingError extends Error {
  constructor(
    readonly code: 'free_session_limit_reached' | 'workspace_payment_required',
    readonly limit: number,
    readonly current: number,
    message: string
  ) {
    super(message);
    this.name = 'SessionCreateBillingError';
  }
}

/**
 * Restoring an archived local-project Session would make it active without a
 * valid execution target. Keep this error public so every restore surface can
 * explain the same recoverable action: add the project back first.
 */
export class ArchivedLocalProjectRestoreUnavailableError extends Error {
  constructor() {
    super('Re-add this local project to restore its conversations.');
    this.name = 'ArchivedLocalProjectRestoreUnavailableError';
  }
}

export function isArchivedLocalProjectRestoreUnavailableError(
  error: unknown
): error is ArchivedLocalProjectRestoreUnavailableError {
  return error instanceof ArchivedLocalProjectRestoreUnavailableError;
}

/**
 * Archive cancels pending input after its commit. While a failed cancellation
 * still cannot complete, un-archiving would make the surviving input deliverable,
 * so restore refuses. Retrying succeeds once input storage recovers; `cause`
 * keeps the original storage error.
 */
export class ArchivedInputCleanupPendingError extends Error {
  constructor(cause: unknown) {
    super('Messages queued before archiving could not be canceled yet.', { cause });
    this.name = 'ArchivedInputCleanupPendingError';
  }
}

export function isArchivedInputCleanupPendingError(
  error: unknown
): error is ArchivedInputCleanupPendingError {
  return error instanceof ArchivedInputCleanupPendingError;
}

async function assertArchivedLocalProjectCanRestore(
  runtime: WorkspaceRuntime,
  sessionMeta: SessionMeta
): Promise<void> {
  const project = sessionMeta.project;
  if (project?.kind !== 'local') return;

  const machineMeta = (await runtime.repo.getDocMeta(getMachineRoomId(sessionMeta.machineId)))
    ?.meta as MachineLegacyMetaFields | undefined;
  const machineFlockHandle = await runtime.repo.openFlockDoc(
    getMachineFlockDocId(runtime.workspaceId, sessionMeta.machineId)
  );
  const rows = readMachineFlockRowsFromFlock(machineFlockHandle.flock, {
    families: ['localProject', 'deleteLocalProjectCommand'],
  });
  const pendingRemovalIds = getMachineFlockDeleteLocalProjectIds(rows);
  const availableProjects = {
    ...(machineMeta?.localProjects ?? {}),
    ...getMachineFlockLocalProjects(rows),
  };

  if (
    pendingRemovalIds.has(project.localProjectId) ||
    availableProjects[project.localProjectId] === undefined
  ) {
    throw new ArchivedLocalProjectRestoreUnavailableError();
  }
}

/**
 * Archive cancels pending input after its commit. Per runtime, each archived
 * Session keeps that cleanup's outcome until it is confirmed (`true`) or as a
 * failure (`false`), and each restored root bumps a generation that fences the
 * archive's late-Tab repair.
 */
type ArchiveLifecycle = {
  readonly cleanups: Map<SessionId, Promise<boolean>>;
  readonly restores: Map<SessionId, number>;
};
const archiveLifecycles = new WeakMap<WorkspaceRuntime, ArchiveLifecycle>();

function archiveLifecycle(runtime: WorkspaceRuntime): ArchiveLifecycle {
  let lifecycle = archiveLifecycles.get(runtime);
  if (!lifecycle) {
    lifecycle = { cleanups: new Map(), restores: new Map() };
    archiveLifecycles.set(runtime, lifecycle);
  }
  return lifecycle;
}

type SessionMetadataWrite = (sessionId: SessionId, patch: Record<string, unknown>) => Promise<void>;

export const ARCHIVE_BATCH_CHUNK_SIZE = 20;

export type ArchiveBatchOptions = {
  canArchive?: (sessionId: SessionId) => boolean;
  onBatchArchived?: (archivedIds: readonly SessionId[]) => void;
  chunkSize?: number;
  yieldBatch?: () => Promise<void>;
};

export type ArchiveBatchResult = {
  archived: Set<SessionId>;
  firstError?: unknown;
};

function yieldToNextPaint(): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    // Bound by a short timer so background tabs (where rAF is paused) still make progress.
    const timer = setTimeout(finish, 16);
    if (
      typeof requestAnimationFrame === 'function' &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    ) {
      requestAnimationFrame(() => {
        clearTimeout(timer);
        setTimeout(finish, 0);
      });
    }
  });
}

function closeSessionTerminalBestEffort(sessionId: SessionId): void {
  if (typeof window === 'undefined') return;
  try {
    sendIpc('terminal.closeSession', { sessionId });
  } catch (error) {
    log('[session-archive] terminal cleanup failed', { sessionId, error });
  }
}

async function writeSessionArchived(write: SessionMetadataWrite, sessionId: SessionId) {
  // The archived state is the whole request: the owning machine observes
  // it, releases the runtime, and reconciles the worktree directory.
  await write(sessionId, {
    isArchived: true,
    status: SessionStatusFactory.idle(),
  } as Partial<SessionMeta>);
  closeSessionTerminalBestEffort(sessionId);
}

function flushArchiveInBackground(
  runtime: WorkspaceRuntime,
  store: ReturnType<typeof useStore>,
  flushToastId: string,
  details: Parameters<typeof recordClientError>[2]
): void {
  let showedFlushError = false;
  const flushArchive = () => {
    void runtime.repo.flush().then(
      () => {
        if (showedFlushError) {
          showedFlushError = false;
          toast.dismiss(flushToastId);
        }
      },
      (error: unknown) => {
        recordClientError('session.archive_flush_failed', error, details, 'warn');
        if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
        showedFlushError = true;
        toast.error(i18next.t('archive.saveFailed', 'Could not save archive to disk'), {
          id: flushToastId,
          description: error instanceof Error ? error.message : String(error),
          duration: 10_000,
          action: {
            label: i18next.t('common.retry', 'Retry'),
            onClick: () => {
              if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
              flushArchive();
            },
          },
        });
      }
    );
  };
  flushArchive();
}

/**
 * A held Tab creation already past its abort check when the archive scanned can
 * still commit. Once the cancellation has joined it, archive the Tabs it created
 * while `stillArchived` holds: a restore of the root or a workspace switch ends it.
 */
async function archiveLateCreatedTabs(
  runtime: WorkspaceRuntime,
  archived: readonly [SessionMeta, ...SessionMeta[]],
  operation: 'archive' | 'archive-tree',
  stillArchived: () => boolean,
  write: SessionMetadataWrite
): Promise<void> {
  const root = await runtime.repo.getDocMeta(getSessionRoomId(archived[0].id));
  if (isLoroRepoDocDeleted(root) || root?.meta?.isArchived !== true || !stillArchived()) return;
  const known = new Set(archived.map((session) => session.id));
  const [, ...tabs] = await runtime.readSessionOperationTargets(archived[0].id, operation);
  for (const tab of tabs) {
    if (known.has(tab.id) || tab.isArchived === true) continue;
    if (!stillArchived()) return;
    await writeSessionArchived(write, tab.id);
  }
}

async function deleteMachineFlockRowsBestEffort(
  runtime: WorkspaceRuntime,
  machineId: string,
  keys: MachineFlockKey[],
  reason: string
): Promise<void> {
  try {
    const flockDocId = getMachineFlockDocId(runtime.workspaceId, machineId as MachineId);
    for (const key of keys) {
      await runtime.writer.flockRowDelete(flockDocId, key);
    }
  } catch (error) {
    log('[machine-flock] failed to delete command row', { machineId, reason, error });
  }
}

export type SessionActions = {
  executePluginSessionCommand: (
    workspaceId: string,
    machineId: string,
    id: SessionId,
    command: string,
    input: unknown,
    signal: AbortSignal,
    pluginId?: string
  ) => Promise<
    | void
    | import('@lody/plugin-sdk').SendSessionMessageReceipt
    | import('@lody/plugin-sdk').SessionRef
  >;
  createSession: (payload: SessionToCreate) => Promise<CreateSessionResult>;
  startSession: (
    payload: SessionToCreate,
    history: Omit<SessionHistoryInput, 'id'> & { id?: string },
    attachments?: SessionAttachmentDraft[]
  ) => Promise<StartSessionResult>;
  addSessionHistory: (
    sessionId: SessionId,
    history: Omit<SessionHistoryInput, 'id'>,
    options?: {
      dispatch?: boolean;
      guideExpectedTurnId?: string;
      attachments?: SessionAttachmentDraft[];
      onAccepted?: () => void;
    }
  ) => Promise<SessionHistory>;
  requestSessionDispatch: (
    sessionId: SessionId,
    userTurnId: string,
    options?: {
      entry?: SessionHistory;
      inputConfig?: SessionTurnInputConfig;
      machineId?: MachineId | null;
      receiptPersisted?: boolean;
    }
  ) => Promise<void>;
  /**
   * Stop by default. `interrupt` only ends the turn so queued input runs next
   * (interrupt-and-send): it carries no Stop identity, so no daemon pauses the
   * Inbox or cancels the queued input's eligibility.
   */
  requestSessionCancel: (
    sessionId: SessionId,
    turnId: string,
    options?: { interrupt?: boolean; confirm?: boolean }
  ) => Promise<void>;
  requestSessionSteer: (
    sessionId: SessionId,
    expectedTurnId: string,
    userTurnId: string,
    options?: { machineId?: MachineId | null }
  ) => Promise<boolean>;
  /**
   * Run a goal action through the agent's control extension.
   *
   * Status-only actions reach a goal whose prompt is still open, which the chat
   * path cannot do: that prompt is the session's only turn slot.
   */
  requestSessionGoal: (
    sessionId: SessionId,
    action: SessionGoalAction,
    options?: { objective?: string; userId?: string; machineId?: MachineId | null }
  ) => Promise<SessionGoalResponse | null>;
  touchSessionActivity: (sessionId: SessionId) => Promise<void>;
  updateSessionStatus: (sessionId: SessionId, status: SessionStatus) => Promise<void>;
  updateSessionTitle: (sessionId: SessionId, title: string) => Promise<void>;
  updateSessionMetadata: (sessionId: SessionId, patch: Record<string, unknown>) => Promise<void>;
  /** Reassign `SessionMeta.userId` to another workspace member. */
  transferSessionOwner: (sessionId: SessionId, nextUserId: string) => Promise<void>;
  /** Attach, reparent, or detach (`null`) a root conversation's logical parent. */
  setSessionParentConversation: (
    sessionId: SessionId,
    parentConversationId: SessionId | null
  ) => Promise<void>;
  markSessionRead: (sessionId: SessionId, lastMessageAt?: number | null) => Promise<void>;
  acknowledgeSessionFailure: (sessionId: SessionId, failedUserMsgId: string) => Promise<void>;
  markSessionUnread: (sessionId: SessionId) => Promise<void>;
  /** Delete exactly the supplied Sessions without discovering related Sessions. */
  deleteSessions: (sessionIds: SessionId[]) => Promise<void>;
  /** Archives contained Tabs; opened Sessions only with `includeOpenedSessions`. */
  archiveSession: (
    sessionId: SessionId,
    options?: { includeOpenedSessions?: boolean; prefetchedTargets?: RepoArchiveTreeTargets }
  ) => Promise<void>;
  /** Skip a row that has left Settled or been settled again since the user selected it. */
  archiveSettledSession: (sessionId: SessionId, settledAt: number) => Promise<boolean>;
  /**
   * Archive a batch of Settled conversations in small frame-yielding chunks,
   * reusing one live containment index and batching local projection, cleanup,
   * and persistence per chunk.
   */
  archiveSettledSessions: (
    targets: readonly { id: SessionId; settledAt: number }[],
    options?: ArchiveBatchOptions
  ) => Promise<ArchiveBatchResult>;
  /** Archive a batch of conversations in small frame-yielding chunks. */
  archiveSessions: (
    sessionIds: readonly SessionId[],
    options?: ArchiveBatchOptions
  ) => Promise<ArchiveBatchResult>;
  setTreeCollaborationStopped: (sessionId: SessionId, stopped: boolean) => Promise<void>;
  setSessionTabClosed: (sessionId: SessionId, closed: boolean) => Promise<void>;
  restoreSession: (sessionId: SessionId) => Promise<void>;
  deleteArchivedSession: (sessionId: SessionId) => Promise<void>;
  /** Permanently delete a batch of archived conversations after preflighting all targets. */
  deleteArchivedSessions: (sessionIds: readonly SessionId[]) => Promise<void>;
  setSessionPinned: (sessionId: SessionId, isPinned: boolean) => Promise<void>;
  /**
   * Plan a Status view or pin-section command with the shared planner and
   * write the result. `state` is what the caller's list shows (order, presence,
   * permissions); opened sub-conversations and the target's own metadata are
   * read from the Repo. Every affected Session passes the guard before any write.
   */
  runStatusViewCommand: (
    command: StatusViewCommand,
    state?: StatusViewState
  ) => Promise<StatusViewWrite[]>;
  /** Snooze a session until `snoozedUntil` (epoch ms) in the Status view's Later section. */
  snoozeSession: (
    sessionId: SessionId,
    snoozedUntil: number,
    options?: { includeOpenedSessions?: boolean }
  ) => Promise<void>;
  /** Mark a session as settled in the Status view's Settled section. */
  settleSession: (
    sessionId: SessionId,
    options?: { includeOpenedSessions?: boolean }
  ) => Promise<void>;
  /** Restore a snoozed or settled session back to Focus. */
  moveSessionToFocus: (
    sessionId: SessionId,
    options?: { includeOpenedSessions?: boolean }
  ) => Promise<void>;
};

const randomByte = () => Math.floor(Math.random() * 256);

const emptyStatusViewState = (): StatusViewState => ({
  sessions: [],
  sections: [],
  sectionsLoaded: false,
  canManageSections: true,
  nowMs: getServerNow(),
});

const extractSessionStatus = (value: unknown): Session['status'] | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const maybeMeta = 'meta' in value ? (value as { meta?: unknown }).meta : value;

  if (!maybeMeta || typeof maybeMeta !== 'object' || !('status' in maybeMeta)) {
    return undefined;
  }

  const status = (maybeMeta as { status?: unknown }).status;
  if (!status || typeof status !== 'object') {
    return undefined;
  }

  const type = (status as { type?: unknown }).type;
  if (typeof type !== 'string') {
    return undefined;
  }

  return status as Session['status'];
};

type SessionActivityProposal = {
  lastMessageAt?: number;
  lastReadAt?: number;
  lastSeenFailedUserMsgId?: string;
};

function getFiniteTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function buildSessionActivityPatch(
  meta: SessionMeta | undefined,
  proposal: SessionActivityProposal
): Partial<SessionMeta> {
  const patch: Partial<SessionMeta> = {};
  if (proposal.lastMessageAt !== undefined) {
    const current = getFiniteTimestamp(meta?.lastMessageAt);
    if (current === null || proposal.lastMessageAt > current) {
      patch.lastMessageAt = proposal.lastMessageAt;
    }
  }
  if (proposal.lastReadAt !== undefined) {
    const current = getFiniteTimestamp(meta?.lastReadAt);
    if (current === null || proposal.lastReadAt > current) {
      patch.lastReadAt = proposal.lastReadAt;
    }
  }
  if (
    proposal.lastSeenFailedUserMsgId !== undefined &&
    proposal.lastSeenFailedUserMsgId.length > 0 &&
    meta?.lastSeenFailedUserMsgId !== proposal.lastSeenFailedUserMsgId
  ) {
    patch.lastSeenFailedUserMsgId = proposal.lastSeenFailedUserMsgId;
  }
  return patch;
}

async function upsertSessionActivityPatch(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  proposal: SessionActivityProposal,
  assertCanManage?: (ids: readonly SessionId[]) => Promise<void>
): Promise<SessionMeta | undefined> {
  const roomId = getSessionRoomId(sessionId);
  const existing = await runtime.repo.getDocMeta(roomId);
  if (isLoroRepoDocDeleted(existing)) return undefined;
  const meta = existing?.meta as SessionMeta | undefined;
  // A held creation is written with its first message. Activity must not
  // publish a partial session that hides its local placeholder meanwhile.
  if (!meta?.id && runtime.pendingSends?.hasPendingCreation(sessionId)) return undefined;
  const patch = buildSessionActivityPatch(meta, proposal);
  if (Object.keys(patch).length > 0) {
    await assertCanManage?.([sessionId]);
    await runtime.writer.upsertDocMeta(roomId, patch as RepoDocMetaPatch);
  }
  return meta;
}

/**
 * Rolls a Tab's activity onto its workspace's main session as activity only,
 * like the CLI: unread and read receipts stay per Tab, so reading a Tab never
 * clears the main tab's own output and a send never marks the main tab unread.
 */
async function rollActivityUpToParent(
  runtime: WorkspaceRuntime,
  parentSessionId: SessionId,
  lastMessageAt: number,
  assertCanManage?: (ids: readonly SessionId[]) => Promise<void>
): Promise<void> {
  const roomId = getSessionRoomId(parentSessionId);
  const existing = await runtime.repo.getDocMeta(roomId);
  if (isLoroRepoDocDeleted(existing)) return;
  const meta = existing?.meta as SessionMeta | undefined;
  if (!meta?.id && runtime.pendingSends?.hasPendingCreation(parentSessionId)) return;
  const patch = computeActivityWatermarkPatch(meta, lastMessageAt, { alertUser: false });
  if (Object.keys(patch).length > 0) {
    await assertCanManage?.([parentSessionId]);
    await runtime.writer.upsertDocMeta(roomId, patch as RepoDocMetaPatch);
  }
}

export async function touchSessionActivityMeta(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  proposal: SessionActivityProposal,
  assertCanManage?: (ids: readonly SessionId[]) => Promise<void>
): Promise<void> {
  const rollsUpToParent = proposal.lastMessageAt !== undefined;
  if (assertCanManage) {
    const target = (await runtime.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta as
      | SessionMeta
      | undefined;
    await assertCanManage(
      rollsUpToParent && target?.parentSessionId ? [sessionId, target.parentSessionId] : [sessionId]
    );
  }
  const meta = await upsertSessionActivityPatch(runtime, sessionId, proposal, assertCanManage);
  const parentSessionId = meta?.parentSessionId;
  if (proposal.lastMessageAt !== undefined && parentSessionId && parentSessionId !== sessionId) {
    await rollActivityUpToParent(runtime, parentSessionId, proposal.lastMessageAt, assertCanManage);
  }
}

export function useSessionActions(): SessionActions {
  const getOwnerAccessReason = useSessionOwnerAccess();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const assertCanManageSessions = useSessionManagementGuard(runtime);
  const assertCanDeleteSessions = useSessionDeleteGuard(runtime, assertCanManageSessions);
  const roostHistoryEnabled = useAtomValue(roostHistoryFeatureEnabledAtom);
  const setDocMetaByRoomId = useSetAtom(setDocMetaByRoomIdAtom);
  const store = useStore();
  // Convex dedupes identical subscriptions client-side, so this shares the
  // entitlement subscription already held by the chat surfaces.
  const billingEntitlement = useCloudQuery(
    cloudOperations.billing.getWorkspaceBillingEntitlement,
    runtime?.workspaceId ? { workspaceId: runtime.workspaceId } : 'skip'
  );
  const postHog = usePostHog();
  const { isAuthenticated: isConvexAuthenticated, requestAuthRecovery } = useAuthenticatedConvex();
  const recordMyWorkspaceDailyActiveUser = useCloudMutation(
    cloudOperations.activity.recordMyWorkspaceDailyActiveUser
  );
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();

  const recordWorkspaceActivity = useCallback(
    (workspaceId: string | undefined) => {
      if (!workspaceId || !isConvexAuthenticated) return;
      // Best-effort DAU recording: never block the chat/session flow.
      if (!usageSharingAllowed()) return;
      void recordMyWorkspaceDailyActiveUser({ workspaceId }).catch((error: unknown) => {
        if (isConvexUnauthenticatedError(error)) {
          requestAuthRecovery();
          return;
        }
        console.warn('[session-actions] Failed to record daily active user:', error);
      });
    },
    [isConvexAuthenticated, recordMyWorkspaceDailyActiveUser, requestAuthRecovery]
  );

  const assertSessionCreateAllowed = useCallback(
    (sessionId: SessionId) => {
      if (!runtime?.workspaceId) return;
      if (store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)] !== undefined) return;

      const admission = evaluateSessionCreateQuota({
        effectivePlanTier: billingEntitlement?.effectivePlanTier,
        checkoutPending: billingEntitlement?.checkoutPending,
        sessionCount: store.get(sessionMetaCountAtom),
      });
      if (admission.allowed) return;

      throw new SessionCreateBillingError(
        admission.reason === 'checkout_pending'
          ? 'workspace_payment_required'
          : 'free_session_limit_reached',
        admission.limit,
        admission.current,
        formatSessionQuotaRejection('session_create', admission)
      );
    },
    [billingEntitlement, runtime, store]
  );

  const {
    createSession,
    startSession,
    addSessionHistory,
    requestSessionDispatch,
    requestSessionSteer,
  } = useMemo(
    () =>
      createSessionSubmission({
        runtime,
        defaultHistoryBackend: roostHistoryEnabled
          ? ROOST_SESSION_HISTORY_BACKEND
          : LEGACY_SESSION_HISTORY_BACKEND,
        assertSessionCreateAllowed,
        assertSessionEditable: (sessionId) => assertCanManageSessions([sessionId]),
        recordWorkspaceActivity,
        publishSessionMeta: setDocMetaByRoomId,
        readSessionMeta: (sessionId) =>
          store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)],
        // Key below every existing orderKey so a new top-level conversation
        // lands at the top of Status Focus; child Sessions get none (they
        // render nested under their opener row).
        planNewSessionOrderKey: () => {
          const write = planStatusViewCommand(
            {
              ...emptyStatusViewState(),
              related: statusViewSessionsFromMetas(Object.values(store.get(sessionMetaCacheAtom))),
            },
            { type: 'newSessionOrder', sessionId: '' },
            { nowMs: getServerNow(), randomByte }
          )[0];
          return write?.type === 'session' ? write.patch.orderKey : undefined;
        },
        onRpcDelivered: (sessionId, turnId) =>
          store.set(rpcDeliveredTurnsAtom, (previous) =>
            addRpcDeliveredTurn(previous, getRpcDeliveredTurnKey(sessionId, turnId))
          ),
        recordChat: (meta, sessionId, first, items) =>
          captureSessionChatEvent(postHog, {
            meta,
            workspaceId: runtime?.workspaceId,
            sessionId,
            isFirstMessage: first,
            items,
          }),
      }),
    [
      runtime,
      roostHistoryEnabled,
      assertSessionCreateAllowed,
      assertCanManageSessions,
      recordWorkspaceActivity,
      setDocMetaByRoomId,
      store,
      postHog,
    ]
  );

  const isRoostSession = useCallback(
    async (sessionId: SessionId): Promise<boolean> => {
      const roomId = getSessionRoomId(sessionId);
      const cached = store.get(sessionMetaCacheAtom)[roomId];
      if (cached) return cached.historyBackend === 'roost';
      if (!runtime) return false;
      const existing = await runtime.repo.getDocMeta(roomId);
      return (existing?.meta as SessionMeta | undefined)?.historyBackend === 'roost';
    },
    [runtime, store]
  );

  const updateSessionMetadata = useCallback(
    async (sessionId: SessionId, patch: Record<string, unknown>) => {
      if (!runtime) throw new Error('Runtime not ready');
      await assertCanManageSessions([sessionId]);
      const keys = Object.keys(patch);
      const isPlainTitleRename =
        !sessionId.startsWith('ps1_') &&
        keys.length > 0 &&
        keys.every((key) => key === 'title' || key === 'titleSource') &&
        typeof patch.title === 'string' &&
        patch.title.trim().length > 0 &&
        (patch.titleSource === undefined || patch.titleSource === 'user');
      if (isPlainTitleRename && (await isRoostSession(sessionId))) {
        const commandTransport = getCanonicalCommandTransport(runtime.workspaceId);
        if (commandTransport) {
          try {
            await commandTransport.renameSession({
              sessionId,
              title: (patch.title as string).trim(),
            });
            return;
          } catch (error) {
            if (!isCanonicalUnsupportedError(error)) {
              throw error;
            }
          }
        }
      }
      await runtime.writer.upsertDocMeta(getSessionRoomId(sessionId), patch);
    },
    [runtime, assertCanManageSessions, isRoostSession]
  );

  const assertReadablePreferences = useCallback(
    (ids: readonly SessionId[]) => assertCanManageSessions(ids, true),
    [assertCanManageSessions]
  );
  const updateSessionPreference = useCallback(
    async (
      sessionId: SessionId,
      patch: {
        isPinned?: boolean;
        pinSectionId?: string | undefined;
        orderKey?: string | undefined;
        lastReadAt?: number;
        unreadMessageAt?: number | null;
      }
    ) => {
      if (!runtime) throw new Error('Runtime not ready');
      await assertReadablePreferences([sessionId]);
      await runtime.writer.upsertDocMeta(getSessionRoomId(sessionId), patch);
    },
    [runtime, assertReadablePreferences]
  );

  const updateSessionStatus = useCallback(
    async (sessionId: SessionId, status: SessionStatus) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const roomId = getSessionRoomId(sessionId);
      const existing = await runtime.repo.getDocMeta(roomId);
      if (isLoroRepoDocDeleted(existing)) return;
      const prevStatus = extractSessionStatus(existing);
      if (prevStatus?.type === 'running' && status.type === 'idle') {
        // Web should not drive running -> idle; only CLI owns that transition.
        log('[session-status] ignore running -> idle transition from web', {
          sessionId,
          prevStatus,
          nextStatus: status,
        });
        return;
      }
      // Keep web writes aligned with the shared state machine to avoid regressions.
      const nextStatus = status;
      if (prevStatus && nextStatus === prevStatus) {
        return;
      }
      await updateSessionMetadata(sessionId, { status: nextStatus } as Partial<SessionMeta>);
    },
    [runtime, updateSessionMetadata]
  );

  const requestSessionCancel = useCallback(
    async (
      sessionId: SessionId,
      turnId: string,
      options?: { interrupt?: boolean; confirm?: boolean }
    ) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      await assertCanManageSessions([sessionId]);
      await cancelSessionTurn(runtime, sessionId, turnId, {
        mode: options?.interrupt === true ? 'interrupt' : 'stop',
        confirm: options?.confirm,
      });
    },
    [runtime, assertCanManageSessions]
  );

  const requestSessionGoal = useCallback(
    async (
      sessionId: SessionId,
      action: SessionGoalAction,
      options?: { objective?: string; userId?: string; machineId?: MachineId | null }
    ): Promise<SessionGoalResponse | null> => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      await assertCanManageSessions([sessionId]);
      const roomId = getSessionRoomId(sessionId);
      const existing = await runtime.repo.getDocMeta(roomId);
      const meta = isLoroRepoDocDeleted(existing)
        ? undefined
        : (existing?.meta as SessionMeta | undefined);
      const machineId = options?.machineId ?? meta?.machineId ?? null;
      const userId = options?.userId?.trim() || meta?.userId;
      if (!machineId || !userId) {
        return null;
      }
      return await runtime.requestSessionGoal(machineId, {
        sessionId,
        action,
        ...(options?.objective ? { objective: options.objective } : {}),
        userId,
      });
    },
    [runtime, assertCanManageSessions]
  );

  const touchSessionActivity = useCallback(
    async (sessionId: SessionId) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const now = getServerNow();
      await assertCanManageSessions([sessionId]);
      await touchSessionActivityMeta(
        runtime,
        sessionId,
        { lastMessageAt: now, lastReadAt: now },
        assertCanManageSessions
      );
      await runStatusViewCommandRef.current({ type: 'touchOnSend', sessionId });
    },
    [runtime, assertCanManageSessions]
  );

  const updateSessionTitle = useCallback(
    async (sessionId: SessionId, title: string) => {
      if (sessionId.startsWith('ps1_')) return;
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const nextTitle = title.trim();
      if (!nextTitle) {
        return;
      }
      const roomId = getSessionRoomId(sessionId);
      const existing = await runtime.repo.getDocMeta(roomId);
      if (isLoroRepoDocDeleted(existing)) return;
      await updateSessionMetadata(sessionId, {
        title: nextTitle,
        titleSource: 'user',
      } as Partial<SessionMeta>);
    },
    [runtime, updateSessionMetadata]
  );

  /**
   * Hand a session to another workspace member. `SessionMeta.userId` is the
   * owner: it drives the My/Team scope split, the sidebar author avatar, and
   * CLI-side owner checks (Code Collab writes, usage attribution). Assignment never changes machine/project sharing.
   */
  const transferSessionOwner = useCallback(
    async (sessionId: SessionId, nextUserId: string) => {
      if (sessionId.startsWith('ps1_')) throw new Error('private_session_owner_is_immutable');
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const userId = nextUserId.trim();
      if (!userId) {
        return;
      }
      const roomId = getSessionRoomId(sessionId);
      const existing = await runtime.repo.getDocMeta(roomId);
      if (isLoroRepoDocDeleted(existing)) return;
      if (!existing) throw new Error('Session not found');
      await assertCanManageSessions([sessionId]);
      const reason = getOwnerAccessReason(existing?.meta as SessionMeta, userId);
      if (reason) throw new Error(reason);
      await updateSessionMetadata(sessionId, {
        userId,
      } as Partial<SessionMeta>);
    },
    [runtime, updateSessionMetadata, assertCanManageSessions, getOwnerAccessReason]
  );

  const setSessionParentConversation = useCallback(
    async (sessionId: SessionId, parentConversationId: SessionId | null) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      await assertCanManageSessions([sessionId]);
      const sessionsById = new Map<SessionId, SessionMeta>();
      for (const cached of Object.values(store.get(sessionMetaCacheAtom))) {
        if (cached?.id) sessionsById.set(cached.id, cached);
      }

      const loadFreshMeta = async (id: SessionId): Promise<SessionMeta | undefined> => {
        const entry = await runtime.repo.getDocMeta(getSessionRoomId(id));
        if (isLoroRepoDocDeleted(entry)) {
          sessionsById.delete(id);
          return undefined;
        }
        if (entry?.meta) {
          const meta = { ...(entry.meta as SessionMeta), id };
          sessionsById.set(id, meta);
          return meta;
        }
        return sessionsById.get(id);
      };

      const targetMeta = await loadFreshMeta(sessionId);
      if (!targetMeta) {
        throw new Error('Session not found');
      }

      if (parentConversationId !== null) {
        let cursor: SessionId | null = parentConversationId;
        const visited = new Set<string>();
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const meta = await loadFreshMeta(cursor);
          if (!meta) break;
          cursor = (resolveSessionTreeParentId(meta) as SessionId | undefined) ?? null;
        }
      }

      if (store.get(activeWorkspaceRuntimeAtom) !== runtime) {
        throw new Error('Workspace changed before updating parent conversation');
      }

      const validation = validateSetParentConversation({
        sessionId,
        parentConversationId,
        sessionsById,
      });
      if (!validation.ok) {
        throw new Error(validation.error.message);
      }
      if (validation.resolvedParentId !== null) {
        await assertCanManageSessions([sessionId, validation.resolvedParentId]);
      }

      await updateSessionMetadata(sessionId, {
        parentConversationId: validation.resolvedParentId,
      });
    },
    [runtime, store, assertCanManageSessions, updateSessionMetadata]
  );

  const markSessionRead = useCallback(
    async (sessionId: SessionId, lastMessageAt?: number | null) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const now = getServerNow();
      const baseReadAt = getFiniteTimestamp(lastMessageAt) ?? now;
      const roomId = getSessionRoomId(sessionId);
      let cachedMeta = store.get(sessionMetaCacheAtom)[roomId] as SessionMeta | undefined;
      if (!cachedMeta) {
        const existing = await runtime.repo.getDocMeta(roomId);
        if (!isLoroRepoDocDeleted(existing) && existing?.meta) {
          cachedMeta = existing.meta as SessionMeta;
        }
      }
      const unreadMessageAt = getFiniteTimestamp(cachedMeta?.unreadMessageAt) ?? 0;
      const snoozedUntil = getFiniteTimestamp(cachedMeta?.snoozedUntil);
      const expiredSnoozeAt = snoozedUntil !== null && snoozedUntil <= now ? snoozedUntil : 0;
      const readAt = Math.max(baseReadAt, unreadMessageAt, expiredSnoozeAt);
      const seenFailedUserMsgId =
        cachedMeta && hasUnseenFailedLatestTurn(cachedMeta)
          ? cachedMeta.lastFailedUserMsgId
          : undefined;
      await assertReadablePreferences([sessionId]);
      await touchSessionActivityMeta(
        runtime,
        sessionId,
        {
          lastReadAt: readAt,
          ...(seenFailedUserMsgId ? { lastSeenFailedUserMsgId: seenFailedUserMsgId } : {}),
        },
        assertReadablePreferences
      );
      const rootId = cachedMeta?.parentSessionId;
      let rootMeta = rootId
        ? (store.get(sessionMetaCacheAtom)[getSessionRoomId(rootId)] as SessionMeta | undefined)
        : undefined;
      if (rootId && !rootMeta) {
        const existingRoot = await runtime.repo.getDocMeta(getSessionRoomId(rootId));
        if (!isLoroRepoDocDeleted(existingRoot) && existingRoot?.meta) {
          rootMeta = existingRoot.meta as SessionMeta;
        }
      }
      const rootSnoozedUntil = getFiniteTimestamp(rootMeta?.snoozedUntil);
      const rootLastReadAt = getFiniteTimestamp(rootMeta?.lastReadAt);
      // Reading a Tab acknowledges its conversation's wake-up, never the main
      // tab's own output: compare against the root's own receipt.
      if (
        rootId &&
        rootSnoozedUntil !== null &&
        rootSnoozedUntil <= now &&
        (rootLastReadAt === null || rootSnoozedUntil > rootLastReadAt)
      ) {
        await touchSessionActivityMeta(
          runtime,
          rootId,
          { lastReadAt: rootSnoozedUntil },
          assertReadablePreferences
        );
      }
    },
    [runtime, store, assertReadablePreferences]
  );

  const acknowledgeSessionFailure = useCallback(
    async (sessionId: SessionId, failedUserMsgId: string) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      if (!failedUserMsgId) return;
      await assertReadablePreferences([sessionId]);
      await upsertSessionActivityPatch(
        runtime,
        sessionId,
        { lastSeenFailedUserMsgId: failedUserMsgId },
        assertReadablePreferences
      );
    },
    [runtime, assertReadablePreferences]
  );

  const markSessionUnread = useCallback(
    async (sessionId: SessionId) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const roomId = getSessionRoomId(sessionId);
      const existing = await runtime.repo.getDocMeta(roomId);
      if (isLoroRepoDocDeleted(existing)) return;
      // Prefer the repo read, but fall back to the same rendered metadata cache
      // as Archive. A sidebar row can arrive before the repo read hydrates; an
      // action offered on that visible row must not become a silent no-op.
      const repoMeta = existing?.meta as SessionMeta | undefined;
      const cachedMeta = store.get(sessionMetaCacheAtom)[roomId] as SessionMeta | undefined;
      const lastMessageAt =
        getFiniteTimestamp(repoMeta?.lastMessageAt) ??
        getFiniteTimestamp(cachedMeta?.lastMessageAt);
      const now = getServerNow();
      const snoozedUntil =
        getFiniteTimestamp(repoMeta?.snoozedUntil) ?? getFiniteTimestamp(cachedMeta?.snoozedUntil);
      const expiredSnoozeAt = snoozedUntil !== null && snoozedUntil <= now ? snoozedUntil : null;
      const effectiveLastMessageAt =
        lastMessageAt !== null && expiredSnoozeAt !== null
          ? Math.max(lastMessageAt, expiredSnoozeAt)
          : (lastMessageAt ?? expiredSnoozeAt);
      if (effectiveLastMessageAt === null) return;

      // Unread is the durable comparison `effectiveUnreadAt > lastReadAt`. Move
      // this receipt behind the latest known activity, and if this session had
      // quiet Agent-consumed turns (`unreadMessageAt: null` or lagging), lift
      // `unreadMessageAt` so the manual unread mark actually shows without
      // touching `lastMessageAt` (which would reorder the sidebar).
      const sourceMeta = repoMeta ?? cachedMeta;
      const currentUnreadAt = sourceMeta ? resolveSessionEffectiveUnreadAt(sourceMeta) : null;
      const needsUnreadWatermark =
        currentUnreadAt === null || currentUnreadAt < effectiveLastMessageAt;
      await updateSessionPreference(sessionId, {
        lastReadAt: effectiveLastMessageAt - 1,
        ...(needsUnreadWatermark ? { unreadMessageAt: effectiveLastMessageAt } : {}),
      });
    },
    [runtime, store, updateSessionPreference]
  );

  const invalidateExternalHistoryCatalog = useCallback(
    async (sessionMeta: SessionMeta | undefined) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const externalHistory = sessionMeta?.externalHistory;
      if (!sessionMeta || !externalHistory || sessionMeta.project?.kind !== 'local') {
        return;
      }

      const machineRoomId = getMachineRoomId(sessionMeta.machineId);
      const machineMeta = (await runtime.repo.getDocMeta(machineRoomId))?.meta as
        | MachineLegacyMetaFields
        | undefined;
      const flockDocId = getMachineFlockDocId(runtime.workspaceId, sessionMeta.machineId);
      const handle = await runtime.repo.openFlockDoc(flockDocId);
      const localProjects = {
        ...(machineMeta?.localProjects ?? {}),
        ...getMachineFlockLocalProjects(
          readMachineFlockRowsFromFlock(handle.flock, { families: ['localProject'] })
        ),
      };
      const project = localProjects?.[sessionMeta.project.localProjectId];
      const providerKey = getLocalProjectHistoryProviderKey(externalHistory.provider);
      const catalog = project?.history?.[providerKey];
      const item = catalog?.sessions[externalHistory.sourceAcpSessionId];
      if (!project || !catalog || !item) {
        return;
      }
      if (item.importedSessionId && item.importedSessionId !== sessionMeta.id) {
        return;
      }

      const nextItem = {
        acpSessionId: item.acpSessionId,
        title: item.title,
        ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
        status: 'available' as const,
      };

      const key = machineFlockKeys.localProject(sessionMeta.project.localProjectId);
      await runtime.writer.flockRowPut(flockDocId, key, {
        ...project,
        history: {
          ...(project.history ?? {}),
          [providerKey]: {
            ...catalog,
            sessions: {
              ...catalog.sessions,
              [externalHistory.sourceAcpSessionId]: nextItem,
            },
          },
        },
      });
    },
    [runtime]
  );

  const deleteSessionDocuments = useCallback(
    async (sessionId: SessionId, options?: { cleanupLaunchConfig?: boolean }) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }

      await assertCanDeleteSessions([sessionId]);
      const draftOwner = store.get(sessionRunConfigDraftAccountAtom);
      const sessionRoomId = getSessionRoomId(sessionId);
      const sessionMeta = (await runtime.repo.getDocMeta(sessionRoomId))?.meta as
        | SessionMeta
        | undefined;
      // An admin without access to this machine's Flock doc must still write
      // the deletion mark. A deleted conversation does not reappear on its own,
      // and the external history catalog corrects itself on the next sync.
      try {
        await invalidateExternalHistoryCatalog(sessionMeta);
      } catch (error) {
        log('[session-delete] external history catalog invalidation skipped', {
          sessionId,
          error,
        });
      }
      if (options?.cleanupLaunchConfig !== false && sessionMeta?.machineId) {
        await deleteMachineFlockRowsBestEffort(
          runtime,
          sessionMeta.machineId,
          [machineFlockKeys.sessionLaunchConfig(sessionId)],
          'deleteSessionDocuments'
        );
      }

      // Held sends never write after this: cancellation joins any in-flight write.
      await runtime.pendingSends?.cancelSessions([sessionId]);
      await assertCanDeleteSessions([sessionId]);
      await runtime.writer.deleteDoc(sessionRoomId);
      if (runtime.accountId) {
        store.set(clearSessionRunConfigDraftsAtom, {
          accountId: runtime.accountId,
          lifetime: draftOwner.lifetime,
          workspaceId: runtime.workspaceId,
          sessionIds: [sessionId],
        });
      }
      await runtime.repo.flush();
      await runtime.releaseSessionStore(sessionId);
    },
    [invalidateExternalHistoryCatalog, runtime, store, assertCanDeleteSessions]
  );

  const deleteSessions = useCallback(
    async (sessionIds: SessionId[]) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const uniqueIds = Array.from(new Set(sessionIds));
      if (uniqueIds.length === 0) return;
      await assertCanDeleteSessions(uniqueIds);
      const idSet = new Set<SessionId>(uniqueIds);
      const childrenByParent = new Map<SessionId, SessionId[]>();
      const rootsInBatch: SessionId[] = [];
      for (const id of uniqueIds) {
        const meta = (await runtime.repo.getDocMeta(getSessionRoomId(id)))?.meta as
          | SessionMeta
          | undefined;
        const parentId = meta?.parentSessionId;
        if (parentId && parentId !== id && idSet.has(parentId)) {
          const list = childrenByParent.get(parentId) ?? [];
          list.push(id);
          childrenByParent.set(parentId, list);
        } else {
          rootsInBatch.push(id);
        }
      }
      // Delete children before their parents, sequentially, so a child's
      // permission check still sees its parent metadata and is never left behind.
      const orderedIds: SessionId[] = [];
      const visited = new Set<SessionId>();
      const visit = (id: SessionId) => {
        if (visited.has(id)) return;
        visited.add(id);
        for (const childId of childrenByParent.get(id) ?? []) {
          visit(childId);
        }
        orderedIds.push(id);
      };
      for (const rootId of rootsInBatch) visit(rootId);
      for (const id of uniqueIds) visit(id);

      for (const id of orderedIds) {
        await deleteSessionDocuments(id);
      }
    },
    [runtime, deleteSessionDocuments, assertCanDeleteSessions]
  );

  const setTreeCollaborationStopped = useCallback(
    async (sessionId: SessionId, stopped: boolean) => {
      if (!runtime) throw new Error('Runtime not ready');
      const targets = await runtime.readSessionOperationTargets(sessionId, 'collaboration');
      await assertCanManageSessions(targets.map((target) => target.id));
      for (const machineId of new Set(targets.map((target) => target.machineId))) {
        const machine = await runtime.repo.getDocMeta(getMachineRoomId(machineId));
        if (
          !machineSupportsProtocolCapability(
            machine?.meta,
            MACHINE_PROTOCOL_CAPABILITIES.sessionCollaborationControl
          )
        )
          throw new Error(
            'Update every machine in this conversation tree before controlling collaboration'
          );
      }
      if (store.get(activeWorkspaceRuntimeAtom) !== runtime) {
        throw new Error('Workspace changed before controlling collaboration');
      }
      // Stop the root first, so late descendants inherit its barrier. Restore it last.
      for (const target of stopped ? targets : [...targets].reverse()) {
        await updateSessionMetadata(target.id, {
          collaborationStopped: stopped,
        } as Partial<SessionMeta>);
      }
      if (stopped) await runtime.pendingSends?.cancelSessions(targets.map((target) => target.id));
    },
    [runtime, store, assertCanManageSessions, updateSessionMetadata]
  );

  const archive = useCallback(
    async (
      sessionId: SessionId,
      options?: { includeOpenedSessions?: boolean; prefetchedTargets?: RepoArchiveTreeTargets },
      expectedSettledAt?: number
    ) => {
      const includeOpenedSessions = options?.includeOpenedSessions === true;
      log('[session-archive] start', { sessionId, includeOpenedSessions });
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      // Only a creation whose metadata is not yet written decides whether there is
      // anything to archive, and an in-flight write may yet create it. Once the
      // metadata exists, the owner RPC still in flight is the ordinary tail below.
      const roomId = getSessionRoomId(sessionId);
      const metadataWritten = async () =>
        Boolean((await runtime.repo.getDocMeta(roomId))?.meta?.id);
      if (
        expectedSettledAt === undefined &&
        runtime.pendingSends?.hasPendingCreation(sessionId) === true &&
        !(await metadataWritten())
      ) {
        // Only a runtime-owned, uncommitted creation is cancelled here; no Repo mutation.
        if (store.get(activeWorkspaceRuntimeAtom) !== runtime)
          throw new Error('Workspace changed before archiving');
        await runtime.pendingSends.cancelSessions([sessionId]);
        if (!(await metadataWritten())) {
          log('[session-archive] canceled unwritten conversation', { sessionId });
          return true;
        }
      }
      const operation = includeOpenedSessions ? 'archive-tree' : 'archive';
      const prefetched = options?.prefetchedTargets;
      const archiveTargets =
        prefetched &&
        prefetched.runtime === runtime &&
        prefetched.rootId === sessionId &&
        !includeOpenedSessions
          ? resolveSessionOperationTargetsFromMetas(prefetched.targets, sessionId, 'archive')
          : await runtime.readSessionOperationTargets(sessionId, operation);
      // A long batch must not cancel new work. Reuse the same ready snapshot as
      // archive, including Tab activity, before any cancellation or write.
      if (expectedSettledAt !== undefined) {
        const [row] = buildStatusViewSessionsWithPresence(
          archiveTargets,
          store.get(lodyPresenceStatesAtom),
          store.get(lodyPresenceNowMsAtom)
        );
        if (
          !row ||
          row.id !== sessionId ||
          row.isPinned ||
          row.settledAt !== expectedSettledAt ||
          statusViewTier(row, getServerNow()) !== 'settled'
        )
          return false;
      }
      await assertCanManageSessions(archiveTargets.map((target) => target.id));
      if (store.get(activeWorkspaceRuntimeAtom) !== runtime) {
        throw new Error('Workspace changed before archiving');
      }
      const lifecycle = archiveLifecycle(runtime);
      const generation = lifecycle.restores.get(sessionId) ?? 0;
      const stillArchived = () =>
        store.get(activeWorkspaceRuntimeAtom) === runtime &&
        (lifecycle.restores.get(sessionId) ?? 0) === generation;
      const targetIds = archiveTargets.map((session) => session.id);
      // Only a held creation under these targets can commit a Tab after the scan.
      const lateTabPossible =
        runtime.pendingSends?.getSnapshot().some((send) => {
          const parentId = send.creation?.parentSessionId;
          return parentId !== undefined && targetIds.includes(parentId);
        }) === true;
      // Cancellation aborts this window's held work synchronously, and the archived
      // flag makes every later Roost write refuse its target. Joining in-flight
      // owner writes (up to their RPC deadline) and the input-storage cleanup is the
      // tail; the archive does not wait for it, and its failure cannot undo it.
      const cleanup = (runtime.pendingSends?.cancelSessions(targetIds) ?? Promise.resolve()).then(
        () => true,
        (error: unknown) => {
          // Restore finishes a failed cancellation before un-archiving. Teardown
          // aborts the tail of a workspace that is going away.
          const teardown =
            (error instanceof DOMException && error.name === 'AbortError') ||
            store.get(activeWorkspaceRuntimeAtom) !== runtime;
          recordClientError(
            'session.archive_cleanup_failed',
            error,
            { sessionId },
            teardown ? 'info' : 'error'
          );
          return false;
        }
      );
      let resolveWritesSettled!: () => void;
      const writesSettled = new Promise<void>((resolve) => {
        resolveWritesSettled = resolve;
      });
      for (const id of targetIds) lifecycle.cleanups.set(id, cleanup);
      void cleanup
        .then(async (confirmed) => {
          if (!confirmed) return;
          for (const id of targetIds)
            if (lifecycle.cleanups.get(id) === cleanup) lifecycle.cleanups.delete(id);
          if (lateTabPossible) {
            await writesSettled;
            await archiveLateCreatedTabs(
              runtime,
              archiveTargets,
              operation,
              stillArchived,
              updateSessionMetadata
            );
          }
        })
        .catch((error: unknown) => {
          recordClientError('session.archive_late_tabs_failed', error, { sessionId }, 'warn');
        });
      let wroteLegacy = false;
      try {
        const allRoostTargets = archiveTargets.every((target) => target.historyBackend === 'roost');
        const commandTransport = allRoostTargets
          ? getCanonicalCommandTransport(runtime.workspaceId)
          : null;
        let usedCanonical = false;
        if (commandTransport) {
          let batchResult: Awaited<ReturnType<typeof commandTransport.batchSessions>> | null = null;
          try {
            if (targetIds.length === 1) {
              await assertCanManageSessions(targetIds);
              await commandTransport.setSessionArchived({
                sessionId: targetIds[0]!,
                archived: true,
              });
              closeSessionTerminalBestEffort(targetIds[0]!);
              usedCanonical = true;
            } else if (targetIds.length > 1) {
              await assertCanManageSessions(targetIds);
              batchResult = await commandTransport.batchSessions({
                sessionIds: targetIds,
                op: 'archive',
              });
              usedCanonical = true;
            }
          } catch (error) {
            if (!isCanonicalUnsupportedError(error)) {
              throw error;
            }
          }
          if (batchResult) {
            const appliedById = new Map(
              batchResult.outcomes.map((outcome) => [outcome.sessionId, outcome])
            );
            let batchFailure: Error | undefined;
            for (const id of targetIds) {
              const outcome = appliedById.get(id);
              if (outcome?.applied) {
                closeSessionTerminalBestEffort(id);
              } else {
                batchFailure ??= createCanonicalBatchOutcomeError(outcome?.errorCode);
              }
            }
            if (batchFailure) throw batchFailure;
          }
        }
        if (!usedCanonical) {
          wroteLegacy = true;
          for (const id of targetIds) await writeSessionArchived(updateSessionMetadata, id);
        }
      } finally {
        resolveWritesSettled();
        // Start persistence now rather than after the meta debounce; nothing waits
        // for it, so unrelated dirty documents never delay the archive.
        if (wroteLegacy) {
          flushArchiveInBackground(runtime, store, `archive-flush-failed:${sessionId}`, {
            sessionId,
          });
        }
      }

      log('[session-archive] archived', {
        sessionId,
        targetSessionIds: archiveTargets.map((session) => session.id),
      });
      return true;
    },
    [runtime, store, assertCanManageSessions, updateSessionMetadata]
  );

  const archiveBatch = useCallback(
    async (
      items: readonly { id: SessionId; settledAt?: number }[],
      options?: ArchiveBatchOptions
    ): Promise<ArchiveBatchResult> => {
      const archived = new Set<SessionId>();
      if (items.length === 0) return { archived };
      if (!runtime) throw new Error('Runtime not ready');

      const seenIds = new Set<SessionId>();
      const uniqueItems: Array<{ id: SessionId; settledAt?: number }> = [];
      for (const item of items) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        uniqueItems.push(item);
      }

      const chunkSize = Math.max(1, Math.floor(options?.chunkSize ?? ARCHIVE_BATCH_CHUNK_SIZE));
      const yieldBatch = options?.yieldBatch ?? yieldToNextPaint;
      const scanYielder = createScanYielder();
      const targetIndex = runtime.openSessionArchiveTargetIndex
        ? await runtime.openSessionArchiveTargetIndex({ yieldSlice: scanYielder.yield })
        : null;
      let firstError: unknown;
      const archivePatch = {
        isArchived: true,
        status: SessionStatusFactory.idle(),
      } as Partial<SessionMeta>;

      try {
        for (let offset = 0; offset < uniqueItems.length; offset += chunkSize) {
          if (store.get(activeWorkspaceRuntimeAtom) !== runtime) break;
          const rawChunk = uniqueItems.slice(offset, offset + chunkSize);
          const candidateItems = options?.canArchive
            ? rawChunk.filter((item) => options.canArchive!(item.id))
            : rawChunk;
          if (candidateItems.length === 0) {
            if (offset + chunkSize < uniqueItems.length) await yieldBatch();
            continue;
          }

          // Uncommitted pending creations (non-settled bulk archive) keep the single-item
          // path because cancellation decides whether any metadata was ever written.
          const repoItems: Array<{ id: SessionId; settledAt?: number }> = [];
          const chunkArchivedRoots: SessionId[] = [];
          for (const item of candidateItems) {
            if (
              item.settledAt === undefined &&
              runtime.pendingSends?.hasPendingCreation(item.id) === true
            ) {
              try {
                if (await archive(item.id)) {
                  archived.add(item.id);
                  chunkArchivedRoots.push(item.id);
                }
              } catch (error) {
                firstError ??= error;
              }
              continue;
            }
            repoItems.push(item);
          }

          if (repoItems.length > 0 && store.get(activeWorkspaceRuntimeAtom) === runtime) {
            const rootIds = repoItems.map((item) => item.id);
            let targetsByRoot: Map<SessionId, [SessionMeta, ...SessionMeta[]]>;
            let errorsByRoot: Map<SessionId, Error>;

            if (targetIndex) {
              ({ targetsByRoot, errorsByRoot } = await targetIndex.readTargetsForRoots(rootIds));
            } else {
              targetsByRoot = new Map();
              errorsByRoot = new Map();
              await Promise.all(
                rootIds.map(async (rootId) => {
                  try {
                    targetsByRoot.set(
                      rootId,
                      await runtime.readSessionOperationTargets(rootId, 'archive')
                    );
                  } catch (error) {
                    errorsByRoot.set(
                      rootId,
                      error instanceof Error ? error : new Error(String(error))
                    );
                  }
                })
              );
            }

            for (const error of errorsByRoot.values()) firstError ??= error;

            const presenceStates = store.get(lodyPresenceStatesAtom);
            const presenceNowMs = store.get(lodyPresenceNowMsAtom);
            const nowMs = getServerNow();
            const eligibleGroups: Array<{
              rootId: SessionId;
              targets: [SessionMeta, ...SessionMeta[]];
            }> = [];

            for (const item of repoItems) {
              const groupTargets = targetsByRoot.get(item.id);
              if (!groupTargets) continue;
              if (groupTargets.every((session) => session.isArchived === true)) continue;
              if (item.settledAt !== undefined) {
                const [row] = buildStatusViewSessionsWithPresence(
                  groupTargets,
                  presenceStates,
                  presenceNowMs
                );
                if (
                  !row ||
                  row.id !== item.id ||
                  row.isPinned ||
                  row.settledAt !== item.settledAt ||
                  statusViewTier(row, nowMs) !== 'settled'
                ) {
                  continue;
                }
              }
              eligibleGroups.push({ rootId: item.id, targets: groupTargets });
            }

            if (eligibleGroups.length > 0 && store.get(activeWorkspaceRuntimeAtom) === runtime) {
              const allTargetIds = [
                ...new Set(eligibleGroups.flatMap((group) => group.targets.map((s) => s.id))),
              ];
              let authorizedGroups = eligibleGroups;
              try {
                await assertCanManageSessions(allTargetIds);
              } catch (batchGuardError) {
                // One unmanageable session must not block the rest of the chunk.
                // Check groups concurrently, then re-verify the surviving set in
                // one batch immediately before writing so no target's authority
                // can go stale across sequential awaits.
                const checks = await Promise.allSettled(
                  eligibleGroups.map((group) =>
                    assertCanManageSessions(group.targets.map((s) => s.id))
                  )
                );
                authorizedGroups = [];
                for (let i = 0; i < checks.length; i++) {
                  const outcome = checks[i]!;
                  if (outcome.status === 'fulfilled') {
                    authorizedGroups.push(eligibleGroups[i]!);
                  } else {
                    firstError ??= outcome.reason;
                  }
                }
                if (
                  authorizedGroups.length > 0 &&
                  store.get(activeWorkspaceRuntimeAtom) === runtime
                ) {
                  try {
                    await assertCanManageSessions([
                      ...new Set(
                        authorizedGroups.flatMap((group) => group.targets.map((s) => s.id))
                      ),
                    ]);
                  } catch (recheckError) {
                    firstError ??= recheckError;
                    authorizedGroups = [];
                  }
                }
                if (authorizedGroups.length === 0) firstError ??= batchGuardError;
              }

              if (
                authorizedGroups.length > 0 &&
                store.get(activeWorkspaceRuntimeAtom) === runtime
              ) {
                const authorizedTargetIds = [
                  ...new Set(authorizedGroups.flatMap((group) => group.targets.map((s) => s.id))),
                ];
                const lifecycle = archiveLifecycle(runtime);
                const pendingSnapshot = runtime.pendingSends?.getSnapshot() ?? [];
                const activePendingSessionIds = new Set<SessionId>();
                const pendingCreationParentIds = new Set<SessionId>();
                for (const send of pendingSnapshot) {
                  activePendingSessionIds.add(send.sessionId);
                  if (send.creation?.parentSessionId) {
                    activePendingSessionIds.add(send.creation.parentSessionId);
                    pendingCreationParentIds.add(send.creation.parentSessionId);
                  }
                }

                let resolveWritesSettled!: () => void;
                const writesSettled = new Promise<void>((resolve) => {
                  resolveWritesSettled = resolve;
                });

                const startCleanup = (ids: readonly SessionId[]): Promise<boolean> => {
                  const cleanup = (
                    runtime.pendingSends?.cancelSessions(ids) ?? Promise.resolve()
                  ).then(
                    () => true,
                    (error: unknown) => {
                      const teardown =
                        (error instanceof DOMException && error.name === 'AbortError') ||
                        store.get(activeWorkspaceRuntimeAtom) !== runtime;
                      recordClientError(
                        'session.archive_cleanup_failed',
                        error,
                        { sessionCount: ids.length },
                        teardown ? 'info' : 'error'
                      );
                      return false;
                    }
                  );
                  for (const id of ids) lifecycle.cleanups.set(id, cleanup);
                  void cleanup.then((confirmed) => {
                    if (!confirmed) return;
                    for (const id of ids) {
                      if (lifecycle.cleanups.get(id) === cleanup) lifecycle.cleanups.delete(id);
                    }
                  });
                  return cleanup;
                };

                // Keep one shared storage cancellation for idle sessions, while isolating
                // any session with active local/in-flight sends so its slow RPC never
                // delays restoring an unrelated session from the same chunk.
                const activeIds: SessionId[] = [];
                const idleIds: SessionId[] = [];
                for (const id of authorizedTargetIds) {
                  if (activePendingSessionIds.has(id)) activeIds.push(id);
                  else idleIds.push(id);
                }
                const cleanupById = new Map<SessionId, Promise<boolean>>();
                if (idleIds.length > 0) {
                  const sharedCleanup = startCleanup(idleIds);
                  for (const id of idleIds) cleanupById.set(id, sharedCleanup);
                }
                for (const id of activeIds) {
                  cleanupById.set(id, startCleanup([id]));
                }

                for (const group of authorizedGroups) {
                  const hasLateTab = group.targets.some((session) =>
                    pendingCreationParentIds.has(session.id)
                  );
                  if (!hasLateTab) continue;
                  const generation = lifecycle.restores.get(group.rootId) ?? 0;
                  const stillArchived = () =>
                    store.get(activeWorkspaceRuntimeAtom) === runtime &&
                    (lifecycle.restores.get(group.rootId) ?? 0) === generation;
                  const groupCleanups = [
                    ...new Set(
                      group.targets.flatMap((session) => {
                        const c = cleanupById.get(session.id);
                        return c ? [c] : [];
                      })
                    ),
                  ];
                  void Promise.all(groupCleanups)
                    .then(async (outcomes) => {
                      if (outcomes.includes(false)) return;
                      await writesSettled;
                      await archiveLateCreatedTabs(
                        runtime,
                        group.targets,
                        'archive',
                        stillArchived,
                        updateSessionMetadata
                      );
                    })
                    .catch((error: unknown) => {
                      recordClientError(
                        'session.archive_late_tabs_failed',
                        error,
                        { sessionId: group.rootId },
                        'warn'
                      );
                    });
                }

                const writeResults = new Map<SessionId, boolean>();
                let wroteLegacy = false;
                try {
                  const allRoostTargets = authorizedGroups.every((group) =>
                    group.targets.every((target) => target.historyBackend === 'roost')
                  );
                  const commandTransport = allRoostTargets
                    ? getCanonicalCommandTransport(runtime.workspaceId)
                    : null;
                  let usedCanonical = false;
                  if (commandTransport) {
                    let batchResult: Awaited<
                      ReturnType<typeof commandTransport.batchSessions>
                    > | null = null;
                    try {
                      batchResult = await commandTransport.batchSessions({
                        sessionIds: authorizedTargetIds,
                        op: 'archive',
                      });
                      usedCanonical = true;
                    } catch (error) {
                      if (!isCanonicalUnsupportedError(error)) {
                        usedCanonical = true;
                        firstError ??= error;
                        for (const id of authorizedTargetIds) {
                          writeResults.set(id, false);
                        }
                      }
                    }
                    if (batchResult) {
                      const appliedById = new Map(
                        batchResult.outcomes.map((outcome) => [outcome.sessionId, outcome])
                      );
                      for (const id of authorizedTargetIds) {
                        const outcome = appliedById.get(id);
                        if (outcome?.applied) {
                          writeResults.set(id, true);
                          closeSessionTerminalBestEffort(id);
                        } else {
                          writeResults.set(id, false);
                          firstError ??= createCanonicalBatchOutcomeError(outcome?.errorCode);
                        }
                      }
                    }
                  }
                  if (!usedCanonical) {
                    wroteLegacy = true;
                    await withBatchedLocalDocMetaEvents(runtime.repo, async () => {
                      const settled = await Promise.allSettled(
                        authorizedTargetIds.map(async (id) => {
                          await runtime.writer.upsertDocMeta(getSessionRoomId(id), archivePatch);
                          closeSessionTerminalBestEffort(id);
                          return id;
                        })
                      );
                      for (let i = 0; i < settled.length; i++) {
                        const id = authorizedTargetIds[i]!;
                        const outcome = settled[i]!;
                        if (outcome.status === 'fulfilled') {
                          writeResults.set(id, true);
                        } else {
                          writeResults.set(id, false);
                          firstError ??= outcome.reason;
                        }
                      }
                    });
                  }
                } finally {
                  resolveWritesSettled();
                  if (wroteLegacy) {
                    flushArchiveInBackground(runtime, store, 'archive-batch-flush-failed', {
                      sessionCount: authorizedTargetIds.length,
                    });
                  }
                }

                for (const group of authorizedGroups) {
                  if (writeResults.get(group.rootId)) {
                    archived.add(group.rootId);
                    chunkArchivedRoots.push(group.rootId);
                  }
                }
              }
            }
          }

          if (chunkArchivedRoots.length > 0) {
            options?.onBatchArchived?.(chunkArchivedRoots);
          }

          if (
            offset + chunkSize < uniqueItems.length &&
            store.get(activeWorkspaceRuntimeAtom) === runtime
          ) {
            await yieldBatch();
          }
        }
      } finally {
        targetIndex?.close();
        scanYielder.close();
      }

      log('[session-archive] batch archived', {
        requestedCount: uniqueItems.length,
        archivedCount: archived.size,
      });
      return { archived, ...(firstError !== undefined ? { firstError } : {}) };
    },
    [runtime, store, archive, assertCanManageSessions, updateSessionMetadata]
  );

  const archiveSession = useCallback<SessionActions['archiveSession']>(
    async (sessionId, options) => {
      await archive(sessionId, options);
    },
    [archive]
  );
  const archiveSettledSession = useCallback(
    (sessionId: SessionId, settledAt: number) => archive(sessionId, undefined, settledAt),
    [archive]
  );
  const archiveSettledSessions = useCallback<SessionActions['archiveSettledSessions']>(
    (targets, options) => archiveBatch(targets, options),
    [archiveBatch]
  );
  const archiveSessions = useCallback<SessionActions['archiveSessions']>(
    (sessionIds, options) =>
      archiveBatch(
        sessionIds.map((id) => ({ id })),
        options
      ),
    [archiveBatch]
  );

  const restoreSession = useCallback(
    async (sessionId: SessionId) => {
      log('[session-restore] start', { sessionId });
      if (!runtime) {
        throw new Error('Runtime not ready');
      }

      // From here on, a late-Tab repair of an earlier archive of this root stops.
      const lifecycle = archiveLifecycle(runtime);
      lifecycle.restores.set(sessionId, (lifecycle.restores.get(sessionId) ?? 0) + 1);

      const restoreTargets = await runtime.readSessionOperationTargets(sessionId, 'restore');
      await assertCanManageSessions(restoreTargets.map((target) => target.id));
      const [sessionMeta] = restoreTargets;
      await assertArchivedLocalProjectCanRestore(runtime, sessionMeta);
      // Archive cancels pending input only after its commit. Only a cleanup this
      // runtime has not confirmed can leave stored input that un-archiving would make
      // deliverable: wait for one still running, retry a failed one, and refuse
      // restore while it cannot complete. Other restores never touch input storage.
      const cleanups = restoreTargets.flatMap((session) => {
        const cleanup = lifecycle.cleanups.get(session.id);
        return cleanup ? [cleanup] : [];
      });
      if (cleanups.length > 0 && (await Promise.all(cleanups)).includes(false)) {
        const ids = restoreTargets.map((session) => session.id);
        try {
          await runtime.pendingSends?.cancelSessions(ids);
        } catch (error) {
          throw new ArchivedInputCleanupPendingError(error);
        }
        for (const id of ids) lifecycle.cleanups.delete(id);
      }
      if (store.get(activeWorkspaceRuntimeAtom) !== runtime) {
        throw new Error('Workspace changed before restoring');
      }
      // Restore is a lifecycle change only; every tab keeps its close flag.
      const restoreTargetIds = restoreTargets.map((session) => session.id);
      const allRoostTargets = restoreTargets.every((target) => target.historyBackend === 'roost');
      const commandTransport = allRoostTargets
        ? getCanonicalCommandTransport(runtime.workspaceId)
        : null;
      let usedCanonical = false;
      if (commandTransport) {
        let batchResult: Awaited<ReturnType<typeof commandTransport.batchSessions>> | null = null;
        try {
          if (restoreTargetIds.length === 1) {
            await commandTransport.setSessionArchived({
              sessionId: restoreTargetIds[0]!,
              archived: false,
            });
            usedCanonical = true;
          } else if (restoreTargetIds.length > 1) {
            batchResult = await commandTransport.batchSessions({
              sessionIds: restoreTargetIds,
              op: 'unarchive',
            });
            usedCanonical = true;
          }
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
        if (batchResult) {
          const appliedById = new Map(
            batchResult.outcomes.map((outcome) => [outcome.sessionId, outcome])
          );
          for (const id of restoreTargetIds) {
            const outcome = appliedById.get(id);
            if (!outcome?.applied) {
              throw createCanonicalBatchOutcomeError(outcome?.errorCode);
            }
          }
        }
      }
      if (!usedCanonical) {
        for (const session of restoreTargets) {
          await updateSessionMetadata(session.id, {
            isArchived: false,
          } as Partial<SessionMeta>);
        }
      }
      log('[session-restore] restored', {
        sessionId,
        targetSessionIds: restoreTargetIds,
      });
    },
    [runtime, store, assertCanManageSessions, updateSessionMetadata]
  );

  const setSessionTabClosed = useCallback(
    async (sessionId: SessionId, closed: boolean) => {
      if (!runtime) throw new Error('Runtime not ready');
      const roomId = getSessionRoomId(sessionId);
      const entry = await runtime.repo.getDocMeta(roomId);
      if (isLoroRepoDocDeleted(entry)) throw new Error('Session was deleted');
      const meta = entry?.meta ?? store.get(sessionMetaCacheAtom)[roomId];
      if (!meta) throw new Error('Session metadata is still loading');
      await updateSessionMetadata(sessionId, { isTabClosed: closed });
    },
    [runtime, store, updateSessionMetadata]
  );

  const deleteArchivedSessionMeta = useCallback(
    async (sessionMeta: SessionMeta) => {
      if (!runtime) throw new Error('Runtime not ready');
      // Deleting the doc leaves a deletion marker the owning machine reconciles
      // its worktree directory against; no machine command is needed.
      await deleteSessionDocuments(sessionMeta.id);
    },
    [runtime, deleteSessionDocuments]
  );

  const deleteArchivedSessions = useCallback(
    async (sessionIds: readonly SessionId[]) => {
      const uniqueIds = [...new Set(sessionIds)];
      if (uniqueIds.length === 0) return;
      log('[session-delete] start', { sessionIds: uniqueIds });
      if (!runtime) throw new Error('Runtime not ready');

      const targetsByRoot: SessionMeta[][] = [];
      const seenTargetIds = new Set<SessionId>();
      const orderedTargets: SessionMeta[] = [];
      for (const sessionId of uniqueIds) {
        const targets = await runtime.readSessionOperationTargets(sessionId, 'delete');
        targetsByRoot.push(targets);
        for (const target of targets) {
          if (!seenTargetIds.has(target.id)) {
            seenTargetIds.add(target.id);
            orderedTargets.push(target);
          }
        }
      }

      // Preflight every discovered target across the whole batch before deleting any doc.
      await assertCanDeleteSessions(orderedTargets.map((target) => target.id));
      if (store.get(activeWorkspaceRuntimeAtom) !== runtime) {
        throw new Error('Workspace changed before deleting');
      }

      const deletedIds = new Set<SessionId>();
      for (const targets of targetsByRoot) {
        for (const session of [...targets].reverse()) {
          if (deletedIds.has(session.id)) continue;
          await deleteArchivedSessionMeta(session);
          deletedIds.add(session.id);
        }
      }
      log('[session-delete] deleted', {
        sessionIds: uniqueIds,
        targetSessionIds: [...deletedIds],
      });
    },
    [runtime, store, deleteArchivedSessionMeta, assertCanDeleteSessions]
  );

  const deleteArchivedSession = useCallback(
    async (sessionId: SessionId) => {
      await deleteArchivedSessions([sessionId]);
    },
    [deleteArchivedSessions]
  );

  const readSessionMetas = useCallback(
    async (sessionId: SessionId, includeOpened: boolean): Promise<SessionMeta[]> => {
      if (!runtime) throw new Error('Runtime not ready');
      if (includeOpened) {
        const tree = [...(await readWarmArchiveTreeTargets(store, runtime, sessionId))];
        if (store.get(activeWorkspaceRuntimeAtom) !== runtime) {
          throw new Error('Workspace changed during session operation');
        }
        return tree;
      }
      const roomId = getSessionRoomId(sessionId);
      const existing = await runtime.repo.getDocMeta(roomId);
      if (isLoroRepoDocDeleted(existing)) return [];
      const meta =
        (existing?.meta as SessionMeta | undefined) ??
        (store.get(sessionMetaCacheAtom)[roomId] as SessionMeta | undefined);
      return meta ? [{ ...meta, id: sessionId }] : [];
    },
    [runtime, store]
  );

  /** Every affected Session passes its guard before the first write. */
  const applyStatusViewWrites = useCallback(
    async (writes: readonly StatusViewWrite[]) => {
      if (!runtime) throw new Error('Runtime not ready');
      const managed: SessionId[] = [];
      const preferred: SessionId[] = [];
      for (const write of writes) {
        if (write.type !== 'session') continue;
        if (write.access === 'prefer') preferred.push(write.sessionId as SessionId);
        if (
          write.access === 'manage' ||
          'settledAt' in write.patch ||
          'snoozedUntil' in write.patch
        ) {
          managed.push(write.sessionId as SessionId);
        }
      }
      if (managed.length > 0) await assertCanManageSessions(managed);
      if (preferred.length > 0) await assertReadablePreferences(preferred);
      await Promise.all(
        writes.map((write) => {
          if (write.type === 'session') {
            return runtime.writer.upsertDocMeta(
              getSessionRoomId(write.sessionId as SessionId),
              statusViewPatchToMeta(write.patch) as RepoDocMetaPatch
            );
          }
          if (write.type === 'putSection') {
            return writeWorkspacePinSection(runtime, write.section);
          }
          return deleteWorkspacePinSection(runtime, write.sectionId);
        })
      );
    },
    [runtime, assertCanManageSessions, assertReadablePreferences]
  );

  /** The conversations above `meta`, nearest first, as far as this window knows them. */
  const cachedParentMetas = useCallback(
    (meta: SessionMeta | undefined): SessionMeta[] => {
      const byId = new Map<string, SessionMeta>();
      for (const cached of Object.values(store.get(sessionMetaCacheAtom))) {
        if (cached?.id) byId.set(cached.id, cached);
      }
      const parents: SessionMeta[] = [];
      const seen = new Set<string>();
      let cursor = meta;
      while (cursor && !seen.has(cursor.id)) {
        seen.add(cursor.id);
        const parentId = resolveSidebarLogicalParentRowId(cursor, (id) => byId.get(id));
        cursor = parentId && !seen.has(parentId) ? byId.get(parentId) : undefined;
        if (cursor) parents.push(cursor);
      }
      return parents;
    },
    [store]
  );
  const runStatusViewCommand = useCallback(
    async (requested: StatusViewCommand, state?: StatusViewState) => {
      if (!runtime) throw new Error('Runtime not ready');
      let command = requested;
      const isVisiblePartitionCommand = command.type === 'snooze' || command.type === 'settle';
      const commandSessionId = 'sessionId' in command ? command.sessionId : undefined;
      const activeVisibleState =
        !state && isVisiblePartitionCommand
          ? readActiveStatusViewState(store, runtime.workspaceId)
          : null;
      const base =
        state ??
        (activeVisibleState &&
        commandSessionId !== undefined &&
        activeVisibleState.sessions.some((session) => session.id === commandSessionId)
          ? activeVisibleState
          : emptyStatusViewState());
      const listed = new Set(base.sessions.map((session) => session.id));
      let reached: SessionMeta[] = [];
      let setPinnedTargetIsRoost = false;
      switch (command.type) {
        case 'snooze':
        case 'settle':
          if (!listed.has(command.sessionId)) {
            reached = await readSessionMetas(command.sessionId as SessionId, command.includeOpened);
            // The planner refuses to snooze a row its parent places.
            if (command.type === 'snooze') reached.push(...cachedParentMetas(reached[0]));
          }
          break;
        case 'moveToFocus':
          reached = await readSessionMetas(command.sessionId as SessionId, command.includeOpened);
          reached.push(...cachedParentMetas(reached[0]));
          break;
        case 'move':
          reached = await readSessionMetas(command.sessionId as SessionId, false);
          break;
        case 'touchOnSend': {
          reached = await readSessionMetas(command.sessionId as SessionId, false);
          const rootId = reached[0]?.parentSessionId;
          if (rootId) {
            command = { type: 'touchOnSend', sessionId: rootId };
            reached = await readSessionMetas(rootId, false);
          }
          break;
        }
        case 'setPinned': {
          const pinnedId = command.sessionId;
          const target = await readSessionMetas(pinnedId as SessionId, false);
          if (target.length === 0) return [];
          setPinnedTargetIsRoost = target[0]?.historyBackend === 'roost';
          // The new pin's key is planned against every pin in the default section.
          reached = [
            ...Object.values(store.get(sessionMetaCacheAtom)).filter(
              (meta) => meta.isArchived !== true && meta.id !== pinnedId
            ),
            ...target,
          ];
          break;
        }
        default:
          break;
      }
      const related = (
        isVisiblePartitionCommand
          ? buildStatusViewSessionsWithPresence(
              reached,
              store.get(lodyPresenceStatesAtom),
              store.get(lodyPresenceNowMsAtom),
              { keepArchivedId: 'sessionId' in command ? command.sessionId : undefined }
            )
          : statusViewSessionsFromMetas(reached, {
              keepArchivedId: 'sessionId' in command ? command.sessionId : undefined,
            })
      ).filter((session) => !listed.has(session.id));
      const writes = planStatusViewCommand(
        { ...base, related: [...(base.related ?? []), ...related] },
        command,
        { nowMs: getServerNow(), randomByte }
      );
      if (
        command.type === 'setPinned' &&
        setPinnedTargetIsRoost &&
        writes.length === 1 &&
        writes[0]?.type === 'session' &&
        writes[0].patch.pinSectionId == null &&
        !('settledAt' in writes[0].patch) &&
        !('snoozedUntil' in writes[0].patch)
      ) {
        const commandTransport = getCanonicalCommandTransport(runtime.workspaceId);
        if (commandTransport) {
          await assertReadablePreferences([command.sessionId as SessionId]);
          try {
            await commandTransport.setSessionPinned({
              sessionId: command.sessionId,
              pinned: command.pinned,
            });
            return writes;
          } catch (error) {
            if (!isCanonicalUnsupportedError(error)) {
              throw error;
            }
          }
        }
      }
      await applyStatusViewWrites(writes);
      return writes;
    },
    [runtime, store, readSessionMetas, cachedParentMetas, applyStatusViewWrites]
  );
  const runStatusViewCommandRef = useRef(runStatusViewCommand);
  runStatusViewCommandRef.current = runStatusViewCommand;

  const dispatch = useMemo(
    () =>
      createWorkspaceCommandExecutor({
        runStatusViewCommand,
        markSessionRead,
        markSessionUnread,
        updateSessionTitle,
      }),
    [runStatusViewCommand, markSessionRead, markSessionUnread, updateSessionTitle]
  );
  const execute = useCallback(
    async (...args: Parameters<typeof dispatch>) => {
      await dispatch(...args);
      if (runtime)
        clientPluginEvents.publish('ui.command.invoked', {
          workspace: { workspaceId: String(runtime.workspaceId) } as WorkspaceRef,
          commandId: args[1],
        });
    },
    [runtime, dispatch]
  );
  const triage = useMemo<
    Pick<
      SessionActions,
      | 'updateSessionTitle'
      | 'markSessionRead'
      | 'markSessionUnread'
      | 'setSessionPinned'
      | 'snoozeSession'
      | 'settleSession'
      | 'moveSessionToFocus'
    >
  >(
    () => ({
      updateSessionTitle: (id, title) => execute(id, lodyCommands.sessionUpdateTitle.id, { title }),
      markSessionRead: (id, at) => execute(id, lodyCommands.sessionMarkRead.id, undefined, at),
      markSessionUnread: (id) => execute(id, lodyCommands.sessionMarkUnread.id),
      setSessionPinned: (id, pinned) => execute(id, lodyCommands.sessionSetPinned.id, { pinned }),
      snoozeSession: (id, until, opts) =>
        execute(id, lodyCommands.sessionSnooze.id, { until, ...opts }),
      settleSession: (id, opts) => execute(id, lodyCommands.sessionSettle.id, opts),
      moveSessionToFocus: (id, opts) => execute(id, lodyCommands.sessionMoveToFocus.id, opts),
    }),
    [execute]
  );
  return {
    ...triage,
    executePluginSessionCommand: async (
      workspaceId,
      machineId,
      id,
      command,
      input,
      signal,
      pluginId
    ) => {
      signal.throwIfAborted();
      if (
        !runtime ||
        runtime.workspaceId !== workspaceId ||
        store.get(activeWorkspaceRuntimeAtom) !== runtime
      )
        throw Object.assign(Error('Workspace unavailable'), { code: 'forbidden' });
      const [meta] = await readSessionMetas(id, false);
      signal.throwIfAborted();
      if (meta?.machineId !== machineId || store.get(activeWorkspaceRuntimeAtom) !== runtime)
        throw Object.assign(Error('Session outside installation'), { code: 'forbidden' });
      if (command === 'sessionSetAnnotation') {
        await assertCanManageSessions([id]);
        const [current] = await readSessionMetas(id, false);
        signal.throwIfAborted();
        if (
          !pluginId ||
          !current ||
          current.machineId !== machineId ||
          store.get(activeWorkspaceRuntimeAtom) !== runtime ||
          store.get(userAtom)?.id !== current.userId
        )
          throw Error('Session annotation forbidden');
        await runtime.writer.upsertDocMeta(getSessionRoomId(id), {
          annotations: writePluginAnnotation(current.annotations, pluginId, input),
        });
        return;
      }
      if (Object.hasOwn(lifecycleCommandInputs, command)) {
        await assertCanManageSessions([id]);
        signal.throwIfAborted();
        const actor = store.get(userAtom)?.id;
        if (!actor || store.get(activeWorkspaceRuntimeAtom) !== runtime)
          throw Object.assign(Error('Authenticated member required'), { code: 'forbidden' });
        const result = await executeSessionLifecycle(
          command as keyof typeof lifecycleCommandInputs,
          input,
          meta,
          runtime,
          actor,
          { archiveSession, restoreSession, requestSessionCancel },
          signal
        );
        if (command === 'sessionRespondInteraction' || command === 'sessionSend') {
          void ensureCloudMachineAwake(machineId, { reason: 'send' });
        }
        clientPluginEvents.publish('ui.command.invoked', {
          workspace: { workspaceId } as WorkspaceRef,
          commandId: command,
        });
        return result;
      }
      await execute(id, command, input);
    },
    createSession,
    startSession,
    addSessionHistory,
    requestSessionDispatch,
    requestSessionCancel,
    requestSessionSteer,
    requestSessionGoal,
    touchSessionActivity,
    updateSessionStatus,
    updateSessionMetadata,
    acknowledgeSessionFailure,
    setSessionTabClosed,
    transferSessionOwner,
    setSessionParentConversation,
    deleteSessions,
    archiveSession,
    archiveSettledSession,
    archiveSettledSessions,
    archiveSessions,
    setTreeCollaborationStopped,
    restoreSession,
    deleteArchivedSession,
    deleteArchivedSessions,
    runStatusViewCommand,
  };
}
