import {
  BOT_BLOCKER_RETENTION_LIMIT,
  BOT_CHILD_WATCH_RETENTION_LIMIT,
  BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  BOT_GENERAL_WORK_ITEMS_RETENTION_LIMIT,
  BOT_INBOX_RETENTION_LIMIT,
  BOT_PROMISE_RETENTION_LIMIT,
  BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT,
  canAccessBotChat,
  canAccessBotSessionForUser,
  canManageWorkspaceBot,
  deleteBotAutoMergeFenceFromBotFlock,
  deleteBotBlockerFromBotFlock,
  deleteBotBoardFromBotFlock,
  deleteBotChatFromFlock,
  deleteBotChildWatchFromBotFlock,
  deleteBotInboxCardFromFlock,
  deleteBotMetricFromBotFlock,
  deleteBotPromiseFromBotFlock,
  deleteBotRequestFromFlock,
  deleteBotTicketFromBotFlock,
  deleteBotWatchedPrFromBotFlock,
  deleteBotWorkItemFromBotFlock,
  findWorkspaceBotBySessionId,
  getBotChatsFlockDocId,
  getBotInboxFlockDocId,
  getBotRequestsFlockDocId,
  getBotStateFlockDocId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isBotSession,
  isLodyMemoryBinding,
  isSupportedBotAgentConfig,
  isVerifiedSpecialistBot,
  normalizeBotInboxCardDoc,
  normalizeBotWorkItemsMap,
  readAllBotRequestsFromFlock,
  readBotAutoMergeFencesFromBotFlock,
  readBotBlockersFromBotFlock,
  readBotBoardsFromBotFlock,
  readBotBudgetsFromBotFlock,
  readBotChatsFromFlock,
  readBotChildWatchesFromBotFlock,
  readBotCollabHistoryFromBotFlock,
  readBotInboxCardsFromFlock,
  readBotMetricsFromBotFlock,
  readBotPromisesFromBotFlock,
  readBotRequestFromFlock,
  readBotRequestsForBotFromFlock,
  readBotTicketsFromBotFlock,
  readBotTurnDigestFromBotFlock,
  readBotWatchedPrsFromBotFlock,
  readBotWorkItemsFromBotFlock,
  patchSessionBotMarker,
  readSessionBotContextKind,
  readSessionBotId,
  readSessionBotKind,
  readWorkspaceBotFromFlock,
  readWorkspaceBotsFromFlock,
  writeBotChatToFlock,
  writeBotTurnDigestToBotFlock,
  type BotChatDoc,
  type BotTurnDigestPointer,
  resolveBotChildSessionScope,
  resolveBotWorkItemsFlockBotId,
  saveBotCollabHistoryToBotFlock,
  selectPrunableBotBlockerIds,
  selectPrunableBotChildWatchIds,
  selectPrunableBotInboxCardIds,
  selectPrunableBotPromiseIds,
  selectPrunableCollabRequestIds,
  selectPrunableGeneralWorkItemIds,
  selectPrunableTriggerWorkItemIds,
  serializeWorkspaceBotRow,
  toBotProfile,
  verifyWorkspaceBot,
  writeBotAutoMergeFenceToBotFlock,
  writeBotBlockerToBotFlock,
  writeBotBoardToBotFlock,
  writeBotBudgetToBotFlock,
  writeBotChildWatchToBotFlock,
  writeBotInboxCardToFlock,
  writeBotMetricToBotFlock,
  writeBotPromiseToBotFlock,
  writeBotRequestToFlock,
  writeBotTicketToBotFlock,
  writeBotWatchedPrToBotFlock,
  writeBotWorkItemToBotFlock,
  writeWorkspaceBotToFlock,
  type BotAutoMergeFenceDoc,
  type BotBlockerDoc,
  type BotBoardDoc,
  type BotBudgetDoc,
  type BotChildSessionScope,
  type BotChildWatchDoc,
  type BotCollabRequestDoc,
  type BotFlockReadable,
  type BotFlockWritable,
  type BotId,
  type BotInboxCardDoc,
  type BotInboxCardKey,
  type BotMetricDoc,
  type BotProfile,
  type BotPromiseDoc,
  type BotRequestsFlockKey,
  type BotStateAutoMergeFenceKey,
  type BotStateBlockerKey,
  type BotStateBoardKey,
  type BotStateBudgetKey,
  type BotStateChildWatchKey,
  type BotStateCollabKey,
  type BotStateMetricKey,
  type BotStatePromiseKey,
  type BotStateTicketKey,
  type BotStateWatchedPrKey,
  type BotStateWorkItemKey,
  type BotTicketDoc,
  type BotWatchedPrDoc,
  type BotWorkItemDoc,
  type MachineId,
  type McpServerId,
  type MemoryBinding,
  type SessionId,
  type SessionMeta,
  type VerifiedSpecialistBot,
  type VerifiedWorkspaceBot,
  type WorkspaceBot,
  type WorkspaceFlockReadableFlock,
  type WorkspaceId,
} from '@lody/shared';
import type { RepoRoomSubscription } from 'loro-repo';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { computeLoroReconnectDelayMs } from '@/lib/loro/connection-recovery';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import {
  isRecoverableStreamsRoomStatus,
  streamsRoomBinding,
} from '@/lib/loro/streams-room-binding';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { commitWorkspaceFlockChange, type McpCatalogWriteResult } from '@/lib/workspace-mcp-store';
import type { BotToolsExposure } from '@/mcp/lody-mcp-http-protocol';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { resolveBotSystemPrompt, type MemoryPromptBootstrap } from './bot-system-prompt';
import { resolveBotToolsExposureForSession } from './bot-tools-policy';

type ReadableFlockDoc = WorkspaceFlockReadableFlock & BotFlockReadable;

type FlockDocHandleLike<TFlock> = {
  readonly flock: TFlock;
  readonly joinRoom?: () => Promise<RepoRoomSubscription>;
  readonly syncOnce?: (options?: { skipHealthyLive?: boolean }) => Promise<unknown>;
};

type WorkspaceFlockRepoLike = {
  openFlockDoc?: (docId: string) => Promise<FlockDocHandleLike<ReadableFlockDoc>>;
  sync?: (options: { scope: 'doc'; flockDocIds: string[] }) => Promise<unknown>;
};

type BotWritableFlockDoc = BotFlockWritable<BotStateWorkItemKey> &
  BotFlockWritable<BotStateCollabKey> &
  BotFlockWritable<BotStateChildWatchKey> &
  BotFlockWritable<BotStatePromiseKey> &
  BotFlockWritable<BotStateBoardKey> &
  BotFlockWritable<BotStateTicketKey> &
  BotFlockWritable<BotStateWatchedPrKey> &
  BotFlockWritable<BotStateAutoMergeFenceKey> &
  BotFlockWritable<BotStateMetricKey> &
  BotFlockWritable<BotStateBudgetKey> &
  BotFlockWritable<BotStateBlockerKey> &
  BotFlockWritable<import('@lody/shared').BotStateTurnDigestKey> &
  BotFlockWritable<import('@lody/shared').BotChatsFlockKey> &
  BotFlockWritable<BotRequestsFlockKey> &
  BotFlockWritable<BotInboxCardKey>;

type WorkspaceFlockWritableRepoLike = {
  openFlockDoc?: (docId: string) => Promise<FlockDocHandleLike<BotWritableFlockDoc>>;
  flush?: () => Promise<void>;
};

export const BOT_COLLAB_REQUEST_SYNC_TIMEOUT_MS = 10_000;
const BOT_FLOCK_WRITE_SYNC_TIMEOUT_MS = 5_000;

export type MemoryBootstrapReader = (
  binding: MemoryBinding,
  requesterUserId: string
) => Promise<MemoryPromptBootstrap | null>;

export type BotConnectedChannelsReader = (botId: BotId) => readonly string[];

export interface BotSessionBootstrap {
  readonly systemPrompt?: string;
  readonly exposeBotTools: BotToolsExposure;
  readonly defaultMcpServerIds: readonly McpServerId[];
  readonly defaultMemory?: MemoryBinding;
  readonly bot: VerifiedWorkspaceBot | null;
  readonly profile: BotProfile | null;
}

const ORDINARY_SESSION_BOOTSTRAP: BotSessionBootstrap = Object.freeze({
  systemPrompt: undefined,
  exposeBotTools: 'none',
  defaultMcpServerIds: [],
  defaultMemory: undefined,
  bot: null,
  profile: null,
});

export type StrictWorkspaceBotReadResult =
  | { readonly ok: true; readonly bot: WorkspaceBot | null }
  | { readonly ok: false; readonly error: unknown };

export type StrictVerifiedWorkspaceBotReadResult =
  | { readonly status: 'ok'; readonly bot: VerifiedWorkspaceBot }
  | { readonly status: 'not_found' }
  | { readonly status: 'unverified' }
  | { readonly status: 'read_error'; readonly error: unknown };

export type StrictSessionBotReadResult =
  | { readonly status: 'ok'; readonly bot: VerifiedWorkspaceBot | null }
  | { readonly status: 'missing_explicit' }
  | { readonly status: 'unverified' }
  | { readonly status: 'read_error'; readonly error: unknown };

async function withFlockDocRead<T>(
  repo: WorkspaceFlockRepoLike | null | undefined,
  docId: string | null | undefined,
  fn: (flock: ReadableFlockDoc) => T,
  fallback: T
): Promise<T> {
  if (!docId || typeof repo?.openFlockDoc !== 'function') return fallback;
  try {
    const handle = await repo.openFlockDoc(docId);
    return fn(handle.flock);
  } catch (error) {
    reportIfWasmFault(error);
    return fallback;
  }
}

async function flushAndSyncFlockWrite(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  handle: FlockDocHandleLike<BotWritableFlockDoc>
): Promise<void> {
  if (typeof repo?.flush === 'function') {
    await repo.flush();
  }
  if (typeof handle.syncOnce !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handle.syncOnce({ skipHealthyLive: true }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, BOT_FLOCK_WRITE_SYNC_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    reportIfWasmFault(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withFlockDocWrite<T>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  docId: string,
  fn: (flock: BotWritableFlockDoc) => T,
  onUnavailableOrError?: {
    readonly fallback: T;
    readonly catchErrors?: boolean;
    readonly shouldSync?: (result: T) => boolean;
  }
): Promise<T> {
  if (typeof repo?.openFlockDoc !== 'function') {
    if (onUnavailableOrError) return onUnavailableOrError.fallback;
    throw new Error('Flock repository unavailable');
  }
  try {
    const handle = await repo.openFlockDoc(docId);
    const result = fn(handle.flock);
    const shouldSync = onUnavailableOrError?.shouldSync
      ? onUnavailableOrError.shouldSync(result)
      : true;
    if (shouldSync) {
      await flushAndSyncFlockWrite(repo, handle);
    }
    return result;
  } catch (error) {
    if (onUnavailableOrError?.catchErrors) {
      reportIfWasmFault(error);
      return onUnavailableOrError.fallback;
    }
    throw error;
  }
}

/**
 * Bounded on-demand pull/sync for `{workspaceId}:br` before concluding a
 * collaboration request does not exist locally.
 */
export async function syncBotRequestsFlock(
  manager: {
    readonly repo?: WorkspaceFlockRepoLike | null;
    syncFlockDocOrThrow?: (
      flockDocId: string,
      options?: { timeoutMs?: number; reason?: string }
    ) => Promise<void>;
  },
  workspaceId: WorkspaceId,
  reason: string,
  timeoutMs: number = BOT_COLLAB_REQUEST_SYNC_TIMEOUT_MS
): Promise<void> {
  const docId = getBotRequestsFlockDocId(workspaceId);
  if (typeof manager.syncFlockDocOrThrow === 'function') {
    await manager.syncFlockDocOrThrow(docId, { timeoutMs, reason });
    return;
  }
  if (typeof manager.repo?.sync === 'function') {
    await manager.repo.sync({ scope: 'doc', flockDocIds: [docId] });
  }
}

/** Opens Workspace Flock once for a read, reporting WASM faults and returning `fallback` on error. */
export async function withWorkspaceFlockRead<T>(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  fn: (flock: WorkspaceFlockReadableFlock) => T,
  fallback: T
): Promise<T> {
  return await withFlockDocRead(
    repo,
    workspaceId ? getWorkspaceFlockDocId(workspaceId) : null,
    fn,
    fallback
  );
}

/** Resolves the `WorkspaceBot` backing `meta` from an already-open Workspace Flock handle. */
export function readWorkspaceBotForSessionFromFlock(
  flock: WorkspaceFlockReadableFlock,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): WorkspaceBot | null {
  if (!meta) return null;
  const botId = readSessionBotId(meta);
  if (botId) {
    const direct = readWorkspaceBotFromFlock(flock, botId);
    if (direct) return direct;
  }
  const bots = readWorkspaceBotsFromFlock(flock);
  return bots.length > 0 ? findWorkspaceBotBySessionId(bots, meta.id) : null;
}

/** Reads every `WorkspaceBot` entity from the workspace Flock catalog (`['bot', BotId]`). */
export async function readWorkspaceBotsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<WorkspaceBot[]> {
  return await withWorkspaceFlockRead(repo, workspaceId, readWorkspaceBotsFromFlock, []);
}

/**
 * Fail-closed read of a single `WorkspaceBot` entity by `botId` from Workspace
 * Flock. Distinguishes an absent row from a repository or Flock read error.
 */
export async function readWorkspaceBotByIdStrict(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId
): Promise<StrictWorkspaceBotReadResult> {
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') {
    return { ok: false, error: new Error('Workspace Flock repository unavailable') };
  }
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return { ok: true, bot: readWorkspaceBotFromFlock(handle.flock, botId) ?? null };
  } catch (error) {
    reportIfWasmFault(error);
    return { ok: false, error };
  }
}

/** Reads every ownership-verified `WorkspaceBot` entity from the workspace Flock catalog. */
export async function readVerifiedWorkspaceBotsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<VerifiedWorkspaceBot[]> {
  if (!workspaceId) return [];
  const raw = await readWorkspaceBotsFromRepo(repo, workspaceId);
  const verified: VerifiedWorkspaceBot[] = [];
  for (const bot of raw) {
    const checked = verifyWorkspaceBot(bot, workspaceId);
    if (checked) verified.push(checked);
  }
  return verified;
}

/**
 * Fail-closed single-row read + ownership verification by `botId`.
 * Distinguishes absent rows, failed ownership verification, and repository read errors.
 */
export async function readVerifiedWorkspaceBotByIdStrict(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId
): Promise<StrictVerifiedWorkspaceBotReadResult> {
  const read = await readWorkspaceBotByIdStrict(repo, workspaceId, botId);
  if (!read.ok) return { status: 'read_error', error: read.error };
  if (!read.bot) return { status: 'not_found' };
  const verified = workspaceId ? verifyWorkspaceBot(read.bot, workspaceId) : null;
  if (!verified) return { status: 'unverified' };
  return { status: 'ok', bot: verified };
}

/**
 * Resolves and verifies the `WorkspaceBot` backing `meta`.
 * Explicit `meta.bot.botId` pointers use single-row fail-closed lookup;
 * legacy `botId`-less sessions fall back to scanning by `activeSessionId`.
 */
export async function readVerifiedWorkspaceBotForSessionStrict(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): Promise<StrictSessionBotReadResult> {
  if (!meta) return { status: 'ok', bot: null };
  const botId = readSessionBotId(meta);
  if (botId) {
    const read = await readVerifiedWorkspaceBotByIdStrict(repo, workspaceId, botId);
    switch (read.status) {
      case 'ok':
        return { status: 'ok', bot: read.bot };
      case 'not_found':
        return { status: 'missing_explicit' };
      case 'unverified':
        return { status: 'unverified' };
      case 'read_error':
        return { status: 'read_error', error: read.error };
    }
  }
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') {
    return { status: 'read_error', error: new Error('Workspace Flock repository unavailable') };
  }
  let rawBot: WorkspaceBot | null;
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    rawBot = readWorkspaceBotForSessionFromFlock(handle.flock, meta);
  } catch (error) {
    reportIfWasmFault(error);
    return { status: 'read_error', error };
  }
  if (!rawBot) return { status: 'ok', bot: null };
  const verified = verifyWorkspaceBot(rawBot, workspaceId);
  if (!verified) return { status: 'unverified' };
  return { status: 'ok', bot: verified };
}

/**
 * Resolves and verifies the `WorkspaceBot` backing either a Bot session or a
 * child execution session carrying `openedByBotId`.
 */
export async function readVerifiedWorkspaceBotForSessionOrChildStrict(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot' | 'openedByBotId'> | null | undefined
): Promise<StrictSessionBotReadResult> {
  if (!meta) return { status: 'ok', bot: null };
  if (readSessionBotKind(meta) === 'v1') {
    return await readVerifiedWorkspaceBotForSessionStrict(repo, workspaceId, meta);
  }
  const openedByBotId = meta.openedByBotId?.trim() as BotId | undefined;
  if (!openedByBotId) return { status: 'ok', bot: null };
  const read = await readVerifiedWorkspaceBotByIdStrict(repo, workspaceId, openedByBotId);
  switch (read.status) {
    case 'ok':
      return { status: 'ok', bot: read.bot };
    case 'not_found':
      return { status: 'missing_explicit' };
    case 'unverified':
      return { status: 'unverified' };
    case 'read_error':
      return { status: 'read_error', error: read.error };
  }
}

/** Reads an ownership-verified Bot owned by `requesterUserId`, failing closed on every check. */
export async function readOwnedWorkspaceBotStrict(args: {
  readonly repo: WorkspaceFlockRepoLike | null | undefined;
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId;
  readonly requesterUserId: string;
  readonly kind: 'specialist';
  readonly allowArchived?: boolean;
}): Promise<VerifiedSpecialistBot>;
export async function readOwnedWorkspaceBotStrict(args: {
  readonly repo: WorkspaceFlockRepoLike | null | undefined;
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId;
  readonly requesterUserId: string;
  readonly kind?: 'any';
  readonly allowArchived?: boolean;
}): Promise<VerifiedWorkspaceBot>;
export async function readOwnedWorkspaceBotStrict(args: {
  readonly repo: WorkspaceFlockRepoLike | null | undefined;
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId;
  readonly requesterUserId: string;
  readonly kind?: 'any' | 'specialist';
  readonly allowArchived?: boolean;
}): Promise<VerifiedWorkspaceBot> {
  const { repo, workspaceId, botId, requesterUserId, kind = 'any', allowArchived = false } = args;
  const read = await readVerifiedWorkspaceBotByIdStrict(repo, workspaceId, botId);
  if (read.status === 'read_error') {
    throw new Error('Unable to read Bot from workspace catalog');
  }
  if (read.status !== 'ok' || !canManageWorkspaceBot(read.bot, requesterUserId)) {
    throw new Error(
      kind === 'specialist'
        ? `Specialist Bot not found or not managed by you: ${botId}`
        : `Target Bot not found or not owned by you: ${botId}`
    );
  }
  if (kind === 'specialist' && !isVerifiedSpecialistBot(read.bot)) {
    throw new Error(
      'Only Specialist Bots can be modified, reset, or archived with lody_bot_manage'
    );
  }
  if (!allowArchived && read.bot.isArchived) {
    throw new Error(
      kind === 'specialist'
        ? `Specialist Bot is already archived: ${botId}`
        : `Target Bot not found or not owned by you: ${botId}`
    );
  }
  return read.bot;
}

/** Persists a verified `WorkspaceBot` row into Workspace Flock with local durability and best-effort sync. */
export async function writeVerifiedWorkspaceBot(
  repo: Parameters<typeof commitWorkspaceFlockChange>[0],
  workspaceId: WorkspaceId,
  bot: VerifiedWorkspaceBot,
  options: { readonly sync?: boolean } = {}
): Promise<McpCatalogWriteResult> {
  const serialized = serializeWorkspaceBotRow(bot);
  return await commitWorkspaceFlockChange(repo, workspaceId, options, (flock) =>
    writeWorkspaceBotToFlock(flock, serialized)
  );
}

export type FlockChangeBatch = {
  readonly events?: ReadonlyArray<{ readonly key?: readonly unknown[] }>;
};

export interface FlockPrefixWatcher {
  readonly dispose: () => void;
}

/** Opens `docId`, coalesces `keyPrefix` changes on a microtask, and disposes idempotently. */
export async function watchFlockKeyPrefix(options: {
  readonly repo: WorkspaceFlockRepoLike | null | undefined;
  readonly docId: string;
  readonly keyPrefix: 'bot' | 'request';
  readonly isDisposed: () => boolean;
  readonly onChange: () => void;
  /** Join the Flock doc's live sync room and rejoin on recoverable room errors (never on `detached`). */
  readonly joinRoom?: boolean;
  readonly onSynced?: () => void;
  readonly logger?: Logger;
}): Promise<FlockPrefixWatcher> {
  if (typeof options.repo?.openFlockDoc !== 'function') return { dispose: () => {} };
  const handle = await options.repo.openFlockDoc(options.docId);
  if (options.isDisposed()) return { dispose: () => {} };

  const subscribe = (
    handle.flock as ReadableFlockDoc & {
      readonly subscribe?: (listener: (batch?: FlockChangeBatch) => void) => () => void;
    }
  ).subscribe;
  let disposed = false;
  let changeScheduled = false;
  let syncedScheduled = false;
  const scheduleChange = () => {
    if (disposed || options.isDisposed() || changeScheduled) return;
    changeScheduled = true;
    queueMicrotask(() => {
      changeScheduled = false;
      if (!disposed && !options.isDisposed()) options.onChange();
    });
  };
  const scheduleSynced = () => {
    const callback = options.onSynced;
    if (!callback) {
      scheduleChange();
      return;
    }
    if (disposed || options.isDisposed() || syncedScheduled) return;
    syncedScheduled = true;
    queueMicrotask(() => {
      syncedScheduled = false;
      if (!disposed && !options.isDisposed()) callback();
    });
  };

  const rawUnsub =
    typeof subscribe === 'function'
      ? subscribe.call(handle.flock, (batch) => {
          if (disposed || options.isDisposed()) return;
          const events = batch?.events;
          if (
            Array.isArray(events) &&
            events.length > 0 &&
            events.every((e) => Array.isArray(e?.key) && e.key[0] !== options.keyPrefix)
          ) {
            return;
          }
          scheduleChange();
        })
      : null;

  let roomSub: RepoRoomSubscription | null = null;
  let unsubRoomStatus: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let joinInFlight = false;

  const releaseRoom = (target: RepoRoomSubscription | null) => {
    if (!target || roomSub !== target) return;
    const stopStatus = unsubRoomStatus;
    unsubRoomStatus = null;
    roomSub = null;
    if (stopStatus) {
      try {
        stopStatus();
      } catch (error) {
        reportIfWasmFault(error);
      }
    }
    try {
      target.unsubscribe();
    } catch (error) {
      reportIfWasmFault(error);
    }
  };

  const scheduleRejoin = () => {
    if (disposed || options.isDisposed() || retryTimer) return;
    const delayMs = computeLoroReconnectDelayMs(retryAttempt);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed || options.isDisposed()) return;
      void joinLiveRoom();
    }, delayMs);
    retryTimer.unref?.();
  };

  const failRoom = (target: RepoRoomSubscription, reason: string) => {
    if (disposed || options.isDisposed() || roomSub !== target) return;
    options.logger?.debug(
      `[bot-flock] Room ${options.docId} ${reason}; scheduling rejoin (attempt=${retryAttempt + 1})`
    );
    releaseRoom(target);
    scheduleRejoin();
  };

  const joinLiveRoom = async (): Promise<void> => {
    if (
      disposed ||
      options.isDisposed() ||
      roomSub ||
      joinInFlight ||
      typeof handle.joinRoom !== 'function'
    ) {
      return;
    }
    joinInFlight = true;
    try {
      const sub = await handle.joinRoom();
      if (disposed || options.isDisposed()) {
        try {
          sub.unsubscribe();
        } catch (error) {
          reportIfWasmFault(error);
        }
        return;
      }
      roomSub = sub;
      if (typeof sub.subscription === 'function') {
        const binding = streamsRoomBinding(sub);
        unsubRoomStatus = binding.onStatusChange((status) => {
          if (!isRecoverableStreamsRoomStatus(status)) return;
          failRoom(sub, `became ${status}`);
        });
        if (isRecoverableStreamsRoomStatus(binding.status)) {
          failRoom(sub, `joined as ${binding.status}`);
          return;
        }
        void binding.firstSyncedWithRemote.then(
          () => {
            if (disposed || options.isDisposed() || roomSub !== sub) return;
            retryAttempt = 0;
            scheduleSynced();
          },
          (error: unknown) => {
            reportIfWasmFault(error);
            failRoom(sub, `initial sync failed: ${formatErrorMessage(error)}`);
          }
        );
      } else if (sub.firstSyncedWithRemote) {
        void sub.firstSyncedWithRemote.then(
          () => {
            if (disposed || options.isDisposed() || roomSub !== sub) return;
            retryAttempt = 0;
            scheduleSynced();
          },
          (error: unknown) => {
            reportIfWasmFault(error);
            failRoom(sub, `initial sync failed: ${formatErrorMessage(error)}`);
          }
        );
      }
    } catch (error) {
      reportIfWasmFault(error);
      if (!disposed && !options.isDisposed()) {
        options.logger?.debug(
          `[bot-flock] Failed joining room ${options.docId}: ${formatErrorMessage(error)}`
        );
        scheduleRejoin();
      }
    } finally {
      joinInFlight = false;
    }
  };

  if (options.joinRoom) {
    await joinLiveRoom();
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    changeScheduled = false;
    syncedScheduled = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    releaseRoom(roomSub);
    if (typeof rawUnsub === 'function') {
      try {
        rawUnsub();
      } catch (error) {
        reportIfWasmFault(error);
      }
    }
  };
  if (options.isDisposed()) dispose();
  return { dispose };
}

export type BotHostStatus =
  | { readonly kind: 'hosted'; readonly bot: VerifiedWorkspaceBot | null }
  | { readonly kind: 'moved'; readonly bot: VerifiedWorkspaceBot }
  | { readonly kind: 'unavailable'; readonly transient: boolean };

/** Authoritative, fail-closed host check for a `WorkspaceBot` on `machineId`. */
export async function resolveBotHostStatus(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  botId: BotId | null | undefined
): Promise<BotHostStatus> {
  if (!botId) return { kind: 'hosted', bot: null };
  const read = await readVerifiedWorkspaceBotByIdStrict(repo, workspaceId, botId);
  if (read.status === 'read_error') return { kind: 'unavailable', transient: true };
  if (read.status !== 'ok' || read.bot.isArchived) {
    return { kind: 'unavailable', transient: false };
  }
  return read.bot.machineId === machineId
    ? { kind: 'hosted', bot: read.bot }
    : { kind: 'moved', bot: read.bot };
}

/** Reads a single `WorkspaceBot` entity by `botId` from Workspace Flock. */
export async function readWorkspaceBotByIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<WorkspaceBot | null> {
  if (!botId) return null;
  const result = await readWorkspaceBotByIdStrict(repo, workspaceId, botId);
  return result.ok ? result.bot : null;
}

/** Resolves the first-class `WorkspaceBot` backing `meta` (by `botId` pointer or `activeSessionId`). */
export async function readWorkspaceBotForSession(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): Promise<WorkspaceBot | null> {
  if (!meta) return null;
  return await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => readWorkspaceBotForSessionFromFlock(flock, meta),
    null
  );
}

/** Resolves the owning `BotId` from `SessionMeta.bot.botId` or Workspace Flock lookup. */
export async function resolveSessionBotIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): Promise<BotId | null> {
  const direct = readSessionBotId(meta);
  if (direct) return direct;
  const bot = await readWorkspaceBotForSession(repo, workspaceId, meta);
  return bot?.id ?? null;
}

/** Reads all `BotWorkItemDoc` entries owned by `botId` from its lazy per-Bot state Flock (`{workspaceId}:bot:{botKey}`). */
export async function readBotWorkItemsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotWorkItemDoc>> {
  if (!workspaceId || !botId) return {};
  return await withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    readBotWorkItemsFromBotFlock,
    {}
  );
}

/**
 * Reads the effective WorkItem map for a Bot session.
 *
 * Returns the Bot's shared per-Bot state Flock WorkItems
 * (`{workspaceId}:bot:{botKey}`) for the Bot's active thread (including shared
 * Team Bot threads used by all workspace members) and owner-owned contexts.
 * Falls back to `sessionWorkItems` only when no `botId` can be resolved or for
 * legacy non-active non-owner sessions.
 */
export async function readMergedBotWorkItems(args: {
  repo: WorkspaceFlockRepoLike | null | undefined;
  workspaceId: WorkspaceId | null | undefined;
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined;
  /** Optional pre-resolved Bot row to avoid re-opening Workspace Flock. */
  bot?: WorkspaceBot | null;
  sessionWorkItems?: unknown;
}): Promise<Record<string, BotWorkItemDoc>> {
  const readSessionItems = () => normalizeBotWorkItemsMap(args.sessionWorkItems);
  if (!args.meta) return readSessionItems();
  const bot =
    args.bot !== undefined
      ? args.bot
      : await readWorkspaceBotForSession(args.repo, args.workspaceId, args.meta);
  const botId = resolveBotWorkItemsFlockBotId(bot, args.meta);
  if (!botId) return readSessionItems();
  return await readBotWorkItemsFromRepo(args.repo, args.workspaceId, botId);
}

export interface BotCoordinatorWorkContext {
  readonly bot: VerifiedWorkspaceBot | null;
  readonly botId: BotId | null;
  readonly workItems: Record<string, BotWorkItemDoc>;
  readonly childScope: BotChildSessionScope | null;
}

/**
 * Single-pass coordinator work context reader for Watchdog and `bot.workItems`
 * watches: resolves the verified `WorkspaceBot` once, derives its authoritative
 * `BotChildSessionScope` (failing closed to `owner_only` when the Bot row is
 * missing, unverified, or unreadable), and reads the matching WorkItems store.
 */
export async function readBotCoordinatorWorkContext(
  manager: Pick<LoroDocumentManager, 'repo' | 'getOrCreateSessionDoc'>,
  workspaceId: WorkspaceId,
  coordinatorMeta: SessionMeta
): Promise<BotCoordinatorWorkContext> {
  const botRead = await readVerifiedWorkspaceBotForSessionStrict(
    manager.repo,
    workspaceId,
    coordinatorMeta
  );
  const bot = botRead.status === 'ok' ? botRead.bot : null;
  const botId = resolveBotWorkItemsFlockBotId(bot, coordinatorMeta);
  const workItems = botId
    ? await readBotWorkItemsFromRepo(manager.repo, workspaceId, botId)
    : normalizeBotWorkItemsMap(
        (await (await manager.getOrCreateSessionDoc(coordinatorMeta.id)).getDocState())?.workItems
      );
  return {
    bot,
    botId: bot?.id ?? readSessionBotId(coordinatorMeta),
    workItems,
    childScope: resolveBotChildSessionScope(bot, coordinatorMeta),
  };
}

/** Reads the effective WorkItem map for a session from alive metadata and per-Bot state Flock. */
export async function readBotWorkItemsForSession(
  manager: Pick<LoroDocumentManager, 'repo' | 'getOrCreateSessionDoc'>,
  workspaceId: WorkspaceId,
  sessionId: SessionId
): Promise<Record<string, BotWorkItemDoc>> {
  const meta = await getAliveDocMeta<SessionMeta>(manager, getSessionRoomId(sessionId)).catch(
    () => undefined
  );
  if (meta) {
    return (await readBotCoordinatorWorkContext(manager, workspaceId, meta)).workItems;
  }
  const doc = await manager.getOrCreateSessionDoc(sessionId);
  return normalizeBotWorkItemsMap((await doc.getDocState())?.workItems);
}

/**
 * Checks whether a Bot session's runtime agent is permitted to execute.
 *
 * Any ACP agent supporting `sessionCapabilities.systemPrompt` is permitted
 * (`AgentClient` enforces `[ACP_SYSTEM_PROMPT_UNSUPPORTED]` at startup if the
 * upstream adapter declines `systemPrompt`). Unpackaged desktop E2E runs
 * (`LODY_E2E=1`) additionally allow deterministic local `custom-e2e-*` agents.
 */
export const isBotRuntimeAgentAllowed = (
  agent: Partial<Pick<SessionMeta, 'cliType' | 'agentType'>> | null | undefined,
  capability?: { readonly systemPrompt?: boolean } | null
): boolean =>
  isSupportedBotAgentConfig(agent, {
    allowE2eScripted: process.env.LODY_E2E === '1',
    capability,
  });

/**
 * Authoritative CLI-side Bot execution gate evaluated on every Bot turn
 * (`session/create`, `session/chat`, `edit-and-resend`, and `fork`).
 *
 * Enforces in order:
 * 1. Visibility, archive, and ownership verification (`[BOT_ACCESS_REVOKED]`)
 *    before inspecting runtime details so unauthorized callers cannot probe
 *    Bot runtime metadata.
 * 2. ACP `systemPrompt`-capable runtime check (`[BOT_AGENT_UNSUPPORTED]`)
 *    against `agent ?? meta`.
 *
 * Returns the verified `WorkspaceBot` row (`null` for ordinary or legacy
 * `botId`-less Bot sessions).
 */
export async function assertBotSessionExecutionAccess(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot' | 'cliType' | 'agentType'> | null | undefined,
  requesterUserId: string | null | undefined,
  agent?: Partial<Pick<SessionMeta, 'cliType' | 'agentType'>>
): Promise<VerifiedWorkspaceBot | null> {
  if (!meta || !isBotSession(meta)) return null;
  const botRead = await readVerifiedWorkspaceBotForSessionStrict(repo, workspaceId, meta);
  let verifiedBot: VerifiedWorkspaceBot | null;
  switch (botRead.status) {
    case 'ok':
      verifiedBot = botRead.bot;
      break;
    case 'read_error':
      throw new Error(
        '[BOT_ACCESS_REVOKED] Unable to verify Bot access from the workspace catalog.'
      );
    case 'missing_explicit':
      throw new Error('[BOT_ACCESS_REVOKED] This Bot is no longer present in the workspace.');
    case 'unverified':
      throw new Error('[BOT_ACCESS_REVOKED] Bot ownership verification failed.');
  }
  const verdict = canAccessBotSessionForUser(verifiedBot, meta, requesterUserId);
  if (!verdict.allowed) {
    // Allow authorized group-chat members when a matching BotChatDoc backs this session.
    if (
      (verdict.reason === 'bot_private' || verdict.reason === 'bot_owner_only') &&
      verifiedBot &&
      workspaceId &&
      requesterUserId
    ) {
      const chats = await readBotChatsFromRepo(repo, workspaceId);
      const groupChat = Object.values(chats).find((c) => c.sessionId === meta.id);
      if (groupChat && canAccessBotChat(groupChat, verifiedBot, requesterUserId)) {
        if (!isBotRuntimeAgentAllowed(agent ?? meta)) {
          throw new Error(
            '[BOT_AGENT_UNSUPPORTED] This agent does not support Bot conversations (ACP systemPrompt is required). Choose an agent that supports system prompts.'
          );
        }
        return verifiedBot;
      }
    }
    switch (verdict.reason) {
      case 'bot_archived':
        throw new Error('[BOT_ACCESS_REVOKED] This Bot has been archived by its owner.');
      case 'bot_private':
        throw new Error(
          '[BOT_ACCESS_REVOKED] This Bot is now private and no longer shared with the workspace.'
        );
      case 'bot_owner_only':
        throw new Error(
          '[BOT_ACCESS_REVOKED] Only the Bot owner can run turns in this Bot conversation.'
        );
    }
  }
  if (!isBotRuntimeAgentAllowed(agent ?? meta)) {
    throw new Error(
      '[BOT_AGENT_UNSUPPORTED] This agent does not support Bot conversations (ACP systemPrompt is required). Choose an agent that supports system prompts.'
    );
  }
  return verifiedBot;
}

/**
 * Atomically upserts one Bot-owned WorkItem in its lazy per-Bot state Flock
 * (`{workspaceId}:bot:{botKey}`) and enforces bounded retention for settled
 * chat/channel WorkItems.
 */
export async function upsertBotWorkItemInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  workItemId: string,
  updater: (existing: BotWorkItemDoc | undefined) => BotWorkItemDoc
): Promise<BotWorkItemDoc> {
  return await withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const current = readBotWorkItemsFromBotFlock(flock);
    const next = updater(current[workItemId]);
    writeBotWorkItemToBotFlock(flock, next);
    const prunable = selectPrunableGeneralWorkItemIds(
      { ...current, [next.id]: next },
      BOT_GENERAL_WORK_ITEMS_RETENTION_LIMIT
    );
    for (const staleId of prunable) {
      if (staleId !== next.id) {
        deleteBotWorkItemFromBotFlock(flock, staleId);
      }
    }
    return next;
  });
}

// ---------------------------------------------------------------------------
// Per-Bot State Flock helpers: Child Watches, Promises, Boards, Tickets, PRs
// ---------------------------------------------------------------------------

export const readBotChildWatchesFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotChildWatchDoc>> =>
  withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    readBotChildWatchesFromBotFlock,
    {}
  );

/**
 * Runs an atomic synchronous read-modify-write closure over one Bot's entire
 * lazy state Flock (`{workspaceId}:bot:{botKey}`), preventing cross-entity
 * check-then-act races (boards/tickets/dependencies/watches/promises/PRs).
 */
export const withBotStateFlockWrite = <T>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  fn: (flock: BotWritableFlockDoc) => T
): Promise<T> => withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), fn);

/**
 * Runs an atomic synchronous read-modify-write closure over one user's private
 * Bot Inbox Flock (`{workspaceId}:bi:{userKey}`), preventing concurrent PR
 * conflict/dedup check-then-act races.
 */
export const withBotInboxFlockWrite = <T>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  userId: string,
  fn: (flock: BotWritableFlockDoc) => T
): Promise<T> => withFlockDocWrite(repo, getBotInboxFlockDocId(workspaceId, userId), fn);

const botMarkerPatchLocks = new Map<string, Promise<void>>();

/**
 * Re-reads live `SessionMeta.bot` right before writing, serialized per session
 * inside the daemon process so concurrent `blocked` / `userActionRequired`
 * transitions cannot be clobbered by a read-modify-write race.
 */
export async function patchSessionBotMarkerFresh(
  manager: Pick<LoroDocumentManager, 'repo'>,
  sessionId: SessionId,
  updater: (
    current: NonNullable<SessionMeta['bot']>
  ) => Parameters<typeof patchSessionBotMarker>[1] | null
): Promise<void> {
  const prev = botMarkerPatchLocks.get(sessionId) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      const roomId = getSessionRoomId(sessionId);
      const record = await manager.repo.getDocMeta(roomId).catch(() => undefined);
      const meta = record?.meta as SessionMeta | undefined;
      if (!meta?.bot) return;
      const patch = updater(meta.bot);
      if (!patch) return;
      await manager.repo
        .upsertDocMeta(roomId, {
          bot: patchSessionBotMarker(meta.bot, patch),
        })
        .catch(() => {});
    });
  botMarkerPatchLocks.set(sessionId, run);
  try {
    await run;
  } finally {
    if (botMarkerPatchLocks.get(sessionId) === run) {
      botMarkerPatchLocks.delete(sessionId);
    }
  }
}

export const readBotChatsFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId
): Promise<Record<string, BotChatDoc>> =>
  withFlockDocRead(repo, getBotChatsFlockDocId(workspaceId), readBotChatsFromFlock, {});

export const upsertBotChatInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  chatId: string,
  updater: (existing: BotChatDoc | undefined) => BotChatDoc | null
): Promise<BotChatDoc | null> =>
  withFlockDocWrite(repo, getBotChatsFlockDocId(workspaceId), (flock) => {
    const current = readBotChatsFromFlock(flock);
    const next = updater(current[chatId]);
    if (!next) return null;
    writeBotChatToFlock(flock, next);
    return next;
  });

export const deleteBotChatInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  chatId: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotChatsFlockDocId(workspaceId),
    (flock) => deleteBotChatFromFlock(flock, chatId),
    { fallback: false, catchErrors: true }
  );

export const readBotTurnDigestFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  sessionId: SessionId
): Promise<BotTurnDigestPointer | undefined> =>
  withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => readBotTurnDigestFromBotFlock(flock, sessionId),
    undefined
  );

export const writeBotTurnDigestInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  sessionId: SessionId,
  pointer: BotTurnDigestPointer
): Promise<void> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => {
      writeBotTurnDigestToBotFlock(flock, sessionId, pointer);
    },
    { fallback: undefined, catchErrors: true }
  );

export const upsertBotChildWatchInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  childSessionId: SessionId,
  updater: (existing: BotChildWatchDoc | undefined) => BotChildWatchDoc | null
): Promise<BotChildWatchDoc | null> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const current = readBotChildWatchesFromBotFlock(flock);
    const next = updater(current[childSessionId]);
    if (!next) return null;
    writeBotChildWatchToBotFlock(flock, next);
    const prunable = selectPrunableBotChildWatchIds(
      { ...current, [next.childSessionId]: next },
      BOT_CHILD_WATCH_RETENTION_LIMIT
    );
    for (const staleId of prunable) {
      if (staleId !== next.childSessionId) deleteBotChildWatchFromBotFlock(flock, staleId);
    }
    return next;
  });

export const deleteBotChildWatchInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  childSessionId: SessionId
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotChildWatchFromBotFlock(flock, childSessionId),
    { fallback: false, catchErrors: true }
  );

export const readBotPromisesFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotPromiseDoc>> =>
  withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    readBotPromisesFromBotFlock,
    {}
  );

export const upsertBotPromiseInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  promiseId: string,
  updater: (existing: BotPromiseDoc | undefined) => BotPromiseDoc | null
): Promise<BotPromiseDoc | null> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const current = readBotPromisesFromBotFlock(flock);
    const next = updater(current[promiseId]);
    if (!next) return null;
    writeBotPromiseToBotFlock(flock, next);
    const prunable = selectPrunableBotPromiseIds(
      { ...current, [next.id]: next },
      BOT_PROMISE_RETENTION_LIMIT
    );
    for (const staleId of prunable) {
      if (staleId !== next.id) deleteBotPromiseFromBotFlock(flock, staleId);
    }
    return next;
  });

export const deleteBotPromiseInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  promiseId: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotPromiseFromBotFlock(flock, promiseId),
    { fallback: false, catchErrors: true }
  );

export const readBotBoardsFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotBoardDoc>> =>
  withFlockDocRead(repo, getBotStateFlockDocId(workspaceId, botId), readBotBoardsFromBotFlock, {});

export const upsertBotBoardInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  boardId: string,
  updater: (existing: BotBoardDoc | undefined) => BotBoardDoc
): Promise<BotBoardDoc> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const next = updater(readBotBoardsFromBotFlock(flock)[boardId]);
    writeBotBoardToBotFlock(flock, next);
    return next;
  });

export const deleteBotBoardInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  boardId: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotBoardFromBotFlock(flock, boardId),
    { fallback: false, catchErrors: true }
  );

export const readBotTicketsFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotTicketDoc>> =>
  withFlockDocRead(repo, getBotStateFlockDocId(workspaceId, botId), readBotTicketsFromBotFlock, {});

export const upsertBotTicketInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  ticketId: string,
  updater: (existing: BotTicketDoc | undefined) => BotTicketDoc
): Promise<BotTicketDoc> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const next = updater(readBotTicketsFromBotFlock(flock)[ticketId]);
    writeBotTicketToBotFlock(flock, next);
    return next;
  });

export const deleteBotTicketInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  ticketId: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotTicketFromBotFlock(flock, ticketId),
    { fallback: false, catchErrors: true }
  );

export const readBotWatchedPrsFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotWatchedPrDoc>> =>
  withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    readBotWatchedPrsFromBotFlock,
    {}
  );

export const upsertBotWatchedPrInRepo = <T extends BotWatchedPrDoc | null>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  prKey: string,
  updater: (existing: BotWatchedPrDoc | undefined) => T
): Promise<T> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const next = updater(readBotWatchedPrsFromBotFlock(flock)[prKey]);
    if (!next) return null as T;
    writeBotWatchedPrToBotFlock(flock, next);
    return next;
  });

export const deleteBotWatchedPrInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  prKey: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotWatchedPrFromBotFlock(flock, prKey),
    { fallback: false, catchErrors: true }
  );

export const readBotAutoMergeFencesFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotAutoMergeFenceDoc>> =>
  withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    readBotAutoMergeFencesFromBotFlock,
    {}
  );

export const upsertBotAutoMergeFenceInRepo = <T extends BotAutoMergeFenceDoc | null>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  fenceId: string,
  updater: (existing: BotAutoMergeFenceDoc | undefined) => T
): Promise<T> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const next = updater(readBotAutoMergeFencesFromBotFlock(flock)[fenceId]);
    if (!next) return null as T;
    writeBotAutoMergeFenceToBotFlock(flock, next);
    return next;
  });

export const deleteBotAutoMergeFenceInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  fenceId: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotAutoMergeFenceFromBotFlock(flock, fenceId),
    { fallback: false, catchErrors: true }
  );

export const readBotMetricsFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotMetricDoc>> =>
  withFlockDocRead(repo, getBotStateFlockDocId(workspaceId, botId), readBotMetricsFromBotFlock, {});

export const upsertBotMetricInRepo = <T extends BotMetricDoc | null>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  metricId: string,
  updater: (existing: BotMetricDoc | undefined) => T
): Promise<T> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const next = updater(readBotMetricsFromBotFlock(flock)[metricId]);
    if (!next) return null as T;
    writeBotMetricToBotFlock(flock, next);
    return next;
  });

export const deleteBotMetricInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  metricId: string
): Promise<boolean> =>
  withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) => deleteBotMetricFromBotFlock(flock, metricId),
    { fallback: false, catchErrors: true }
  );

export const readBotBudgetsFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotBudgetDoc>> =>
  withFlockDocRead(repo, getBotStateFlockDocId(workspaceId, botId), readBotBudgetsFromBotFlock, {});

export const mutateBotBudgetsInRepo = <T>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  mutator: (
    existing: Readonly<Record<string, BotBudgetDoc>>,
    write: (doc: BotBudgetDoc) => void
  ) => T
): Promise<T> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    const existing = readBotBudgetsFromBotFlock(flock);
    return mutator(existing, (doc) => {
      writeBotBudgetToBotFlock(flock, doc);
    });
  });

export const readBotBlockersFromRepo = (
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId
): Promise<Record<string, BotBlockerDoc>> =>
  withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    readBotBlockersFromBotFlock,
    {}
  );

export const appendBotBlockerInRepo = (
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  blocker: BotBlockerDoc
): Promise<BotBlockerDoc> =>
  withFlockDocWrite(repo, getBotStateFlockDocId(workspaceId, botId), (flock) => {
    writeBotBlockerToBotFlock(flock, blocker);
    const all = readBotBlockersFromBotFlock(flock);
    const prunable = selectPrunableBotBlockerIds(all, BOT_BLOCKER_RETENTION_LIMIT);
    for (const id of prunable) {
      deleteBotBlockerFromBotFlock(flock, id);
    }
    return blocker;
  });

export async function readBotInboxCardsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  userId: string | null | undefined
): Promise<Record<string, BotInboxCardDoc>> {
  if (!workspaceId || !userId?.trim()) return {};
  return await withFlockDocRead(
    repo,
    getBotInboxFlockDocId(workspaceId, userId),
    readBotInboxCardsFromFlock,
    {}
  );
}

/**
 * Atomically upserts one per-user Bot Inbox card in `{workspaceId}:bi:{userKey}`
 * and prunes settled cards beyond the retention limit.
 */
export async function upsertBotInboxCardInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  userId: string,
  cardId: string,
  updater: (existing: BotInboxCardDoc | undefined) => BotInboxCardDoc
): Promise<BotInboxCardDoc> {
  return await withFlockDocWrite(repo, getBotInboxFlockDocId(workspaceId, userId), (flock) => {
    const current = readBotInboxCardsFromFlock(flock);
    const next = updater(current[cardId]);
    const normalized = normalizeBotInboxCardDoc(next, cardId);
    if (!normalized || normalized.id !== cardId || normalized.forUserId !== userId) {
      throw new Error('Invalid Bot Inbox card or identity mismatch');
    }
    writeBotInboxCardToFlock(flock, normalized);
    const prunable = selectPrunableBotInboxCardIds(
      { ...current, [normalized.id]: normalized },
      BOT_INBOX_RETENTION_LIMIT
    );
    for (const staleId of prunable) {
      if (staleId !== normalized.id) deleteBotInboxCardFromFlock(flock, staleId);
    }
    return normalized;
  });
}

/** Deletes one card from the per-user Bot Inbox document. */
export async function deleteBotInboxCardInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  userId: string,
  cardId: string
): Promise<boolean> {
  return await withFlockDocWrite(
    repo,
    getBotInboxFlockDocId(workspaceId, userId),
    (flock) => deleteBotInboxCardFromFlock(flock, cardId),
    { fallback: false, catchErrors: true }
  );
}

/**
 * Prunes the oldest settled (`done`, accepted, or archived) `origin === 'trigger'`
 * WorkItems for `botId` in its per-Bot state Flock beyond `maxRetained`.
 */
export async function pruneCompletedTriggerWorkItemsInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  maxRetained: number = BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT
): Promise<string[]> {
  return await withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, botId),
    (flock) =>
      selectPrunableTriggerWorkItemIds(readBotWorkItemsFromBotFlock(flock), maxRetained).filter(
        (id) => deleteBotWorkItemFromBotFlock(flock, id)
      ),
    { fallback: [], catchErrors: true, shouldSync: (pruned) => pruned.length > 0 }
  );
}

/** Reads all collaboration requests across every Bot from `{workspaceId}:br`. */
export async function readAllBotCollabRequestsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<BotCollabRequestDoc[]> {
  return await withFlockDocRead(
    repo,
    workspaceId ? getBotRequestsFlockDocId(workspaceId) : null,
    readAllBotRequestsFromFlock,
    []
  );
}

/** Reads all collaboration requests targeting `botId` from `{workspaceId}:br`. */
export async function readBotCollabRequestsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotCollabRequestDoc>> {
  if (!workspaceId || !botId) return {};
  return await withFlockDocRead(
    repo,
    getBotRequestsFlockDocId(workspaceId),
    (flock) => readBotRequestsForBotFromFlock(flock, botId),
    {}
  );
}

/** Reads a single collaboration request by `(botId, requestId)` from `{workspaceId}:br`. */
export async function readBotCollabRequestByIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined,
  requestId: string | null | undefined
): Promise<BotCollabRequestDoc | null> {
  if (!workspaceId || !botId || !requestId) return null;
  return await withFlockDocRead(
    repo,
    getBotRequestsFlockDocId(workspaceId),
    (flock) => readBotRequestFromFlock(flock, botId, requestId) ?? null,
    null
  );
}

/** Writes one collaboration request row into `{workspaceId}:br`. */
export function writeBotCollabRequestInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  _botId: BotId,
  request: BotCollabRequestDoc
): Promise<boolean> {
  return withFlockDocWrite(
    repo,
    getBotRequestsFlockDocId(workspaceId),
    (flock) => writeBotRequestToFlock(flock, request),
    { fallback: false, shouldSync: (changed) => changed }
  );
}

/** Prunes oldest or expired settled collaboration requests for `botId` in `{workspaceId}:br`. */
export async function pruneSettledCollabRequestsInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  maxRetained: number = BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  now?: number
): Promise<string[]> {
  return await withFlockDocWrite(
    repo,
    getBotRequestsFlockDocId(workspaceId),
    (flock) =>
      selectPrunableCollabRequestIds(
        readBotRequestsForBotFromFlock(flock, botId),
        maxRetained,
        now
      ).filter((id) => deleteBotRequestFromFlock(flock, botId, id)),
    { fallback: [], catchErrors: true, shouldSync: (pruned) => pruned.length > 0 }
  );
}

/** One person's own copy of settled requests, in their Primary Bot's private state Flock. */
export async function readBotCollabHistoryFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  primaryBotId: BotId
): Promise<BotCollabRequestDoc[]> {
  return await withFlockDocRead(
    repo,
    getBotStateFlockDocId(workspaceId, primaryBotId),
    (flock) => Object.values(readBotCollabHistoryFromBotFlock(flock)),
    []
  );
}

export async function saveBotCollabHistoryInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  primaryBotId: BotId,
  requests: readonly BotCollabRequestDoc[]
): Promise<boolean> {
  return await withFlockDocWrite(
    repo,
    getBotStateFlockDocId(workspaceId, primaryBotId),
    (flock) => saveBotCollabHistoryToBotFlock(flock, requests),
    { fallback: false, shouldSync: (changed) => changed }
  );
}

/** Resolves the effective memory binding for a session turn, scoping Lody Memory to Bots only. */
export function resolveEffectiveTurnMemoryBinding(options: {
  readonly isBot: boolean;
  readonly isCollabRequest: boolean;
  readonly explicitMemory: MemoryBinding | undefined;
  readonly defaultMemory: MemoryBinding | undefined;
}): MemoryBinding | undefined {
  if (options.isCollabRequest) {
    return isLodyMemoryBinding(options.defaultMemory) ? options.defaultMemory : undefined;
  }
  if (
    options.explicitMemory !== undefined &&
    (options.isBot || !isLodyMemoryBinding(options.explicitMemory))
  ) {
    return options.explicitMemory;
  }
  return options.defaultMemory;
}

/**
 * Resolves the generic ACP session bootstrap parameters (`systemPrompt`,
 * `exposeBotTools`, Bot default MCP servers, and default memory binding) for any session.
 *
 * Ordinary sessions return immediately without touching Workspace Flock;
 * unsupported Bot versions throw `[BOT_SESSION_UNSUPPORTED]`.
 */
export async function resolveBotSessionBootstrap(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot' | 'openedByBotId'> | null | undefined,
  options?: {
    readonly readMemoryBootstrap?: MemoryBootstrapReader;
    readonly listConnectedChannels?: BotConnectedChannelsReader;
    readonly requesterUserId?: string;
    readonly explicitMemory?: MemoryBinding;
  }
): Promise<BotSessionBootstrap> {
  const botKind = readSessionBotKind(meta);
  if (botKind === 'none') {
    if (meta?.openedByBotId?.trim()) {
      const childBotRead = await readVerifiedWorkspaceBotForSessionOrChildStrict(
        repo,
        workspaceId,
        meta
      );
      const owningBot = childBotRead.status === 'ok' ? childBotRead.bot : null;
      const exposeBotTools = resolveBotToolsExposureForSession(
        meta,
        owningBot,
        options?.requesterUserId
      );
      if (exposeBotTools !== 'none') {
        return { ...ORDINARY_SESSION_BOOTSTRAP, exposeBotTools };
      }
    }
    return ORDINARY_SESSION_BOOTSTRAP;
  }
  if (botKind === 'unsupported') {
    resolveBotSystemPrompt('unsupported', null);
  }
  const contextKind = readSessionBotContextKind(meta);
  const isCollabRequest = contextKind === 'collab_request';
  const includeChannels = !isCollabRequest && contextKind !== 'channel';
  const botRead = await readVerifiedWorkspaceBotForSessionStrict(repo, workspaceId, meta);
  const bot = botRead.status === 'ok' ? botRead.bot : null;
  const profile = bot ? toBotProfile(bot) : null;
  const connectedChannels =
    bot && includeChannels && options?.listConnectedChannels
      ? [...new Set(options.listConnectedChannels(bot.id))]
      : [];
  const defaultMemory = isCollabRequest
    ? isLodyMemoryBinding(bot?.memory)
      ? bot.memory
      : undefined
    : bot?.memory;
  const effectiveMemory = resolveEffectiveTurnMemoryBinding({
    isBot: true,
    isCollabRequest,
    explicitMemory: options?.explicitMemory,
    defaultMemory,
  });
  const effectiveRequester = isCollabRequest
    ? bot?.ownerUserId
    : (options?.requesterUserId ?? meta?.userId);
  let memoryBootstrap: MemoryPromptBootstrap | null = null;
  if (options?.readMemoryBootstrap && isLodyMemoryBinding(effectiveMemory) && effectiveRequester) {
    try {
      memoryBootstrap = await options.readMemoryBootstrap(effectiveMemory, effectiveRequester);
    } catch {
      memoryBootstrap = null;
    }
  }
  return {
    systemPrompt: resolveBotSystemPrompt(botKind, profile, {
      memoryBootstrap,
      contextKind,
      ...(connectedChannels.length > 0 ? { connectedChannels } : {}),
    }),
    exposeBotTools: resolveBotToolsExposureForSession(meta, bot, options?.requesterUserId),
    defaultMcpServerIds: isCollabRequest ? [] : (bot?.mcpServerIds ?? []),
    defaultMemory,
    bot,
    profile,
  };
}
