import {
  captureStoredHistory,
  prepareReplacement,
  prepareStoredHistoryCopy,
} from '@lody/shared/history-writer';
import { isMissingHistoryUserTurn } from '@lody/shared';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { readRoostHistoryPatches } from './roost-history-patches';
import { readRoostSelectedEntries, roostTranscriptShape } from './roost-selected-fields';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Effect, Semaphore } from 'effect';
import {
  planAgentHistoryMutation,
  targetLocalHistoryTargets,
  type AgentHistoryTextAppend,
  type AgentHistoryMutationPath,
  inheritHistoryStreamText,
  type SessionPlanEntry,
  type SessionHistoryInput,
  type SessionGoalMessage,
  HistoryEntryWriteSchema,
  HistoryWriteError,
  parseHistoryWrite,
  PermissionOutcomeSchema,
  isSessionHistoryStatusAwaitingStart,
  createReplayPromptBuilder,
  SESSION_HISTORY_READ_MAX_PAGE,
  type SessionHistoryChanges,
  type SessionHistoryInspectionQuery,
  type SessionHistoryReadResponse,
  type PermissionOutcome,
} from '@lody/shared';
import {
  planHistoryAction as planDomainHistoryAction,
  historyActionTarget,
  applyMarkTurnSeen,
  applyOpenAssistantTurn,
  applyRespondPermission,
  createAssistantTurn,
  markTurnSeenBlocked,
  type RoostHistoryChange,
  type RoostHistorySegment,
  type RoostSessionData,
  type SessionDataChangeListener,
  type SessionDirectoryRow,
  type SessionEntry,
  type SessionHistoryReader,
  type SessionHistoryDirectoryPage,
  type SessionEditableTailResult,
  type SessionHistoryCommands,
  type SessionObservation,
  type SessionSnapshotService,
  type SessionTurn,
  type SessionTurnRead,
  createRoostDirectoryRow,
  isValidEncryptedProposalOutcomeUpdate,
  isValidRoostDispatchScalars,
  isValidRoostPrimaryContent,
  preservesImmutableEncryptedUserFields,
  sanitizeInheritedInvalidRoostFields,
  selectAuthoritativeRoostPrimary,
  jsonStringifyRoostSafe,
  stripMutableUserTurnFields,
  selectTurnOutput,
  selectHistoryActionRows,
  selectAgentHistoryRows,
  canAttachPermissionToEntry,
  isActivePermissionEntry,
  type HistoryAction,
  type HistoryQueryRow,
  selectTranscriptHistoryPositions,
  ROOST_CLEAR_FIELDS_KEY,
  type SessionInputAcceptanceResult,
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  pickDirectoryScalars,
  projectRoostEntry,
  type RoostPermissionResponseRecord,
} from '@lody/shared/session-data';
import {
  createImportCursor,
  hashHistoryEntryForVersion,
  planEditableTailReplacement,
  planHistoryImport,
  resolveImportHashVersion,
} from '@lody/shared/session-data';
import { isSessionHistoryPendingForDispatch } from '@lody/shared';
import {
  NodeLodyHistory,
  isPrimarySegmentId,
  stateSegmentId,
  toApplicationJson,
  type HistoryProjectedMessage,
  type VisibleMessageEntry,
  type VisiblePrimaryPage,
} from '@loro-dev/roost/lody-history';
import { StoreError, type ParentRef } from '@loro-dev/roost';
import {
  RoostNativeClient,
  type Write,
  type IndexPut,
  type RoostNodeStream,
} from '@loro-dev/roost-node';
import type { SessionDocument } from '@/lib/loro/doc';
import type { SessionAgentWrites } from '@/lib/loro/session-agent-writes';
import { latestSessionModel } from '@/lib/loro/session-model-summary';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  createRoostSessionBackendFactory,
  type RoostSessionBackendServices,
} from './roost-session-backend';
import {
  adaptRoostProjectedMessage,
  encodeRoostContent,
  encodeRoostContentText,
} from './roost-history-port';
import {
  readInlineRoostHistory,
  RoostHistoryCatchup,
  type RoostCatchupQuery,
} from './roost-history-catchup';
import { registerSessionBackendFactory, type SessionBackendFactory } from './session-backend';
import { RoostHistoryGeneration } from './roost-history-generation';
import { closeRoostNativeClient } from './roost-native-client-close';
import { RoostHistoryHead } from './roost-history-head';
import {
  RoostDispatchIndex,
  RoostDispatchIndexCorrupt,
  inspectHistoryEntry,
  type RoostDispatchRow,
  type RoostDispatchUpdate,
  type RoostDispatchCheckpoint,
} from './roost-dispatch-index';
import {
  dispatchEntry,
  selectDispatchHistory,
  type SessionDispatchEntry,
  type SessionDispatchSelection,
  type SessionDispatchSelector,
} from './session-dispatch-history';
import {
  createRoostHistoryChanges,
  roostCheckpointCursor,
  ROOST_HISTORY_RECEIPT_PAGE_SIZE,
} from './roost-history-changes';
import {
  roostContentPatches,
  agentReceiptPut,
  stageRoostContent,
  coalesceAgentTextAppends,
  type AgentReceiptIdentity,
  type TextAppendHints,
} from './roost-content-patches';
import {
  createRoostMessageState,
  planRoostMessageState,
  roostMessageStatePatches,
} from './roost-message-state';
import { reportRoostHistoryFailure } from './roost-history-diagnostics';
import { loadRoostOwnerLegacy } from './roost-writer-identity';
import {
  projectLatestGoal,
  projectChangedGoal,
  goalProjectionPut,
  readGoalProjection,
  writeGoalProjection,
  type RoostGoalProjection,
} from './roost-goal-projection';
import {
  isLegacyRustProjectionEligible,
  hasLegacyRustAssistant,
  isLegacyRustTurnRecord,
  legacyAssistantCursor,
  parseLegacyAssistantCursor,
  projectLegacyRustTurnEntries,
  resolveLegacyRustTurnRecord,
} from './roost-legacy-rust-projection';

type RoostNativeOptions = {
  readonly dbPath?: string;
  /** Initial stored identity for a new database; existing databases must already hold the same one. */
  readonly legacySeed?: Uint8Array;
  readonly allowedOwners?: 'any' | 'owner-only';
  readonly maxQueuedRequests?: number;
  readonly maxQueuedBytes?: number;
};

export type RoostNativeClientLike = Pick<RoostNativeClient, 'stream' | 'onChanges'>;

export type RoostOwnerLease = {
  readonly client: RoostNativeClientLike;
  readonly owner: Uint8Array;
  readonly projectionLanes: Semaphore.Semaphore;
  readonly isSyncedToCloud?: () => boolean | Promise<boolean>;
  release(): Promise<void>;
};

type OwnerLease = RoostOwnerLease & {
  readonly client: RoostNativeClient;
};

type AgentReceiptSpec = {
  readonly identity: AgentReceiptIdentity;
  readonly digest: string;
};

const bytesHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const HEX_32 = /^[0-9a-f]{32}$/;

export const defaultRoostDatabasePath = (): string =>
  process.env.LODY_ROOST_DB_PATH?.trim() ||
  join(getLodyDataDir(undefined, homedir()), 'roost-history.sqlite3');

const defaultDatabase = defaultRoostDatabasePath;

type OwnerPool = {
  client: RoostNativeClient;
  owner: Uint8Array;
  projectionLanes: Semaphore.Semaphore;
  refs: number;
};
const ownerPools = new Map<string, OwnerPool>();

const acquireOwnerUnlocked = async (options: RoostNativeOptions): Promise<OwnerLease> => {
  const dbPath = resolve(options.dbPath ?? defaultDatabase());
  const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath, options.legacySeed);
  const key = dbPath;
  const makeLease = (
    client: RoostNativeClient,
    ownerBytes: Uint8Array,
    projectionLanes: Semaphore.Semaphore
  ): OwnerLease => {
    let releasePromise: Promise<void> | undefined;
    return {
      client,
      owner: ownerBytes.slice(),
      projectionLanes,
      release: () => {
        releasePromise ??= releaseOwner(key);
        return releasePromise;
      },
    };
  };
  const ownerPool = ownerPools.get(key);
  if (ownerPool) {
    if (bytesHex(ownerPool.owner) !== bytesHex(owner))
      throw new Error('Roost owner identity changed while open');
    ownerPool.refs += 1;
    return makeLease(ownerPool.client, ownerPool.owner, ownerPool.projectionLanes);
  }
  await mkdir(dirname(dbPath), { recursive: true });
  const client = new RoostNativeClient({
    dbPath,
    owner,
    allowedOwners: options.allowedOwners === 'owner-only' ? [owner] : 'any',
    maxQueuedRequests: options.maxQueuedRequests ?? 32,
    maxQueuedBytes: options.maxQueuedBytes ?? 40 * 1024 * 1024,
  });
  void client.exited.then(({ code }) => {
    if (client.failure) {
      reportRoostHistoryFailure(client.failure, { stage: 'worker', exitCode: code });
    }
  });
  try {
    await client.ready;
    if (
      !client.capabilities.includes('commit-metadata-v1') ||
      !client.capabilities.includes('derived-indexes-v1') ||
      !client.capabilities.includes('receipt-checks-v1') ||
      !client.capabilities.includes('commit-observation-v1') ||
      !client.capabilities.includes('any-owner-v1') ||
      !client.capabilities.includes('explicit-sync-v1') ||
      !client.capabilities.includes('purge-stream-v1')
    )
      throw new Error(
        'Roost Native atomic publication and explicit sync support are required; update the CLI package'
      );
  } catch (error) {
    reportRoostHistoryFailure(error, { stage: 'initialize' });
    await client.close().catch(() => undefined);
    throw error;
  }
  const projectionLanes = Effect.runSync(
    Semaphore.make(Math.max(1, Math.min(8, Math.floor((options.maxQueuedRequests ?? 32) / 2))))
  );
  ownerPools.set(key, { client, owner, projectionLanes, refs: 1 });
  return makeLease(client, owner, projectionLanes);
};

let ownerTransitionSerial: Promise<void> = Promise.resolve();
const serializeOwnerTransition = <T>(operation: () => Promise<T>): Promise<T> => {
  const next = ownerTransitionSerial.then(operation);
  ownerTransitionSerial = next.then(
    () => undefined,
    () => undefined
  );
  return next;
};

const acquireOwner = (options: RoostNativeOptions): Promise<OwnerLease> => {
  return serializeOwnerTransition(() => acquireOwnerUnlocked(options));
};

let installedNativeOptions: RoostNativeOptions = {};

export async function acquireRoostStreamsSyncOwner(options?: RoostNativeOptions) {
  const lease = await acquireOwner(options ?? installedNativeOptions);
  return {
    client: lease.client,
    owner: lease.owner,
    release: lease.release,
  };
}

const releaseOwner = (key: string): Promise<void> =>
  serializeOwnerTransition(async () => {
    const pool = ownerPools.get(key);
    if (!pool || --pool.refs > 0) return;
    try {
      await closeRoostNativeClient(pool.client);
    } finally {
      ownerPools.delete(key);
    }
  });

const clone = <T>(value: T): T => structuredClone(value);

const equal = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (typeof left === 'bigint' || typeof right === 'bigint') return left === right;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => equal(item, right[index]));
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  return [...keys].every((key) => equal(leftRecord[key], rightRecord[key]));
};

const operationDigest = (value: unknown): string =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item) =>
        typeof item === 'bigint' ? `${item.toString()}n` : item
      )
    )
    .digest('hex');

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const identityKey = (identity: { businessId: string; segmentId: string }): string =>
  `${identity.businessId}\u0000${identity.segmentId}`;

const historyCatchup = new RoostHistoryCatchup();

const createNodeServicesForLease = async (
  sessionDoc: SessionDocument,
  lease: RoostOwnerLease,
  options?: { readonly remotePeerWrite?: boolean; readonly disableAutoRead?: boolean }
): Promise<RoostSessionBackendServices> => {
  const remotePeerWrite = options?.remotePeerWrite === true;
  const catchupOwner = Symbol();
  const ownerHex = bytesHex(lease.owner);
  const historyGeneration = new RoostHistoryGeneration(
    lease.client,
    lease.owner,
    sessionDoc.sessionId,
    sessionDoc.workspaceId,
    lease.isSyncedToCloud ? { isSyncedToCloud: lease.isSyncedToCloud } : undefined
  );
  await historyGeneration.resolve();
  let historyHost = historyGeneration.host;
  if (!historyHost.fieldReads || !historyHost.exclusiveBatches)
    throw new Error(
      'Roost selective history requires matching field-reads-v1 and exclusive-batch-v1 SDK/Native builds'
    );
  let historyScope = historyGeneration.observationScope;
  let roostHistory = historyGeneration.history;
  await roostHistory.catchUpIndex();

  const viewId = sessionDoc.sessionId;
  let disposed = false;
  let closing = false;
  let visibleWindow: VisiblePrimaryPage | undefined;
  let loadedSegments: RoostHistorySegment[] = [];
  let entries: SessionEntry[] = [];
  let directory: SessionDirectoryRow[] = [];
  let windowHistory: NodeLodyHistory | undefined;
  let reloadPromise: Promise<RoostHistoryChange | undefined> | undefined;
  let loadedStartPosition = 0;
  let totalHistoryCount = 0;
  const branchPageSize = 40;
  const projectedByIdentity = new Map<string, HistoryProjectedMessage>();
  const positionById = new Map<string, number>();
  const listeners = new Set<SessionDataChangeListener>();
  const checkpointObservers = new Set<() => void>();
  let pendingChange: RoostHistoryChange | undefined;
  let pendingModelSummary = false;
  let latestAssistantId: string | undefined;
  let latestModelTurnId: string | undefined;
  let syncModelSummary: (() => Promise<void>) | undefined;
  let fullEntriesCache: SessionEntry[] | undefined;
  let hasLegacyRustRecords = false;
  let readGeneration = 0;
  let writeSerial: Promise<void> = Promise.resolve();
  let operationCursor: bigint | undefined;
  let knownCursor: bigint | undefined;
  let goalProjection: RoostGoalProjection | undefined;
  let goalCoveredStart = 0;
  let needsRefresh = false;
  let disposePromise: Promise<void> | undefined;
  const publication = new RoostHistoryHead(
    () => historyHost,
    () => historyScope
  );
  let refreshCommitSubscription = () => {};
  const dispatchIndexes = new WeakMap<RoostNodeStream, RoostDispatchIndex>();
  const dispatchIndex = () => {
    let index = dispatchIndexes.get(historyHost);
    if (!index) {
      index = new RoostDispatchIndex(historyHost);
      dispatchIndexes.set(historyHost, index);
    }
    return index;
  };
  const pendingDispatchUpdates = new Map<string, RoostDispatchUpdate>();
  let dispatchMembershipKnown = true;
  const rememberDispatch = (update: RoostDispatchUpdate) => {
    const previous = pendingDispatchUpdates.get(update.after.id);
    pendingDispatchUpdates.set(update.after.id, {
      ...update,
      before: previous ? previous.before : update.before,
      position: update.position ?? previous?.position,
      segments: update.segments ?? previous?.segments,
    });
  };
  const decodedContents = new WeakMap<HistoryProjectedMessage, unknown>();
  const permissionCache = new Map<
    string,
    { cursor: bigint; promise: Promise<RoostPermissionResponseRecord[]> }
  >();

  const historyChanges = createRoostHistoryChanges(
    () => historyHost,
    () => historyScope
  );
  const pendingChangedIds = new Set<string>();
  const pendingRemovedIds = new Set<string>();
  let pendingStructuralFrom: number | undefined;
  let commandPrimarySetState: 'none' | 'preserved' | 'changed' = 'none';
  const markCommandPreservedPrimarySet = (): void => {
    if (commandPrimarySetState === 'none') commandPrimarySetState = 'preserved';
  };
  const markCommandChangedPrimarySet = (): void => {
    commandPrimarySetState = 'changed';
  };

  const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  const isOwnedByLocal = (message: HistoryProjectedMessage): boolean =>
    bytesHex(message.owner) === ownerHex;

  const isEncryptedExecutionSession = Boolean(
    sessionDoc.encryptedRepositoryDirectory && !remotePeerWrite
  );
  const allowLegacyRustRecords = isLegacyRustProjectionEligible({
    workspaceId: sessionDoc.workspaceId,
    encryptedRepositoryDirectory: sessionDoc.encryptedRepositoryDirectory,
    remotePeerWrite,
  });

  type ProjectedReadRow = {
    readonly entry: SessionEntry;
    readonly item: VisibleMessageEntry;
    readonly cursor: string;
    readonly synthetic: boolean;
  };

  const decodedContent = (message: HistoryProjectedMessage): unknown => {
    const cached = decodedContents.get(message);
    if (cached !== undefined) return cached;
    const key = identityKey(message);
    if (projectedByIdentity.get(key) === message) {
      const row = loadedSegments.find(
        (candidate) =>
          candidate.businessId === message.businessId && candidate.segmentId === message.segmentId
      );
      if (row) return row.content;
    }
    const content = toApplicationJson(message.content);
    decodedContents.set(message, content);
    return content;
  };

  const isLegacyRustPrimary = (primary: HistoryProjectedMessage): boolean =>
    allowLegacyRustRecords && isLegacyRustTurnRecord(decodedContent(primary), primary.businessId);

  const isValidPrimary = (primary: HistoryProjectedMessage): boolean => {
    const content = decodedContent(primary);
    if (allowLegacyRustRecords && isLegacyRustTurnRecord(content, primary.businessId)) return true;
    if (!isValidRoostPrimaryContent(content, primary.businessId)) return false;
    if (isEncryptedExecutionSession && !isOwnedByLocal(primary)) {
      return primary.sealed && record(content) && content.role === 'user';
    }
    return true;
  };

  const isAuthoritativeExecutionPrimary = (primary: HistoryProjectedMessage): boolean => {
    if (!isEncryptedExecutionSession) return true;
    if (!isOwnedByLocal(primary)) return false;
    const content = decodedContent(primary);
    return record(content) && content.role !== 'user';
  };

  const isAssistantPrimary = (primary: HistoryProjectedMessage): boolean => {
    const content = decodedContent(primary);
    return record(content) && content.role === 'assistant';
  };

  const effectiveStatesForEntry = (entry: VisibleMessageEntry): HistoryProjectedMessage[] => {
    if (!entry.primary.sealed) {
      return entry.states.filter((state) => bytesEqual(state.owner, entry.primary.owner));
    }
    if (!sessionDoc.encryptedRepositoryDirectory) {
      return entry.states;
    }
    const content = decodedContent(entry.primary);
    const role = record(content) ? content.role : undefined;
    if (role === 'assistant') {
      return entry.states.filter((state) => bytesEqual(state.owner, entry.primary.owner));
    }
    if (role === 'user' && !remotePeerWrite) {
      const localStates = entry.states.filter(isOwnedByLocal);
      if (localStates.length > 0) return localStates;
      return entry.states.filter((state) => bytesEqual(state.owner, entry.primary.owner));
    }
    return entry.states;
  };

  let cachedSessionMachineId: string | undefined;

  const choosePreferredPrimaryMessage = (
    candidates: readonly HistoryProjectedMessage[]
  ): HistoryProjectedMessage | undefined => {
    if (allowLegacyRustRecords) {
      const valid = candidates.filter(isValidPrimary);
      return valid.at(-1);
    }
    return selectAuthoritativeRoostPrimary(candidates, {
      encrypted: Boolean(sessionDoc.encryptedRepositoryDirectory),
      getContent: decodedContent,
      getBusinessId: (candidate) => candidate.businessId,
      isLocalOwner: isOwnedByLocal,
      preferLocalAssistant: !remotePeerWrite,
      ...(sessionDoc.verifyEncryptedUserPrimary
        ? {
            isVerifiedUserPrimary: (candidate, content) =>
              sessionDoc.verifyEncryptedUserPrimary!({
                sessionId: sessionDoc.sessionId,
                businessId: candidate.businessId,
                content,
                ...(cachedSessionMachineId ? { targetMachineId: cachedSessionMachineId } : {}),
              }),
          }
        : {}),
    });
  };

  const hasCommittedLocalExecutionState = (
    primary: HistoryProjectedMessage,
    states: readonly HistoryProjectedMessage[]
  ): boolean => {
    const localStates = states.filter(isOwnedByLocal);
    if (localStates.length === 0) return false;
    const projected = projectRoostEntry(
      decodedContent(primary),
      bytesHex(primary.turnId),
      localStates.map((state) => decodedContent(state)),
      undefined,
      {
        businessId: primary.businessId,
        strictState: false,
        encrypted: true,
        isPrimaryOwnerState: (index) => bytesEqual(localStates[index]!.owner, primary.owner),
      }
    );
    return (
      record(projected) &&
      (projected.status === 'processing' ||
        projected.status === 'handled' ||
        projected.status === 'canceled')
    );
  };

  const choosePreferredVisibleEntry = (
    candidates: readonly VisibleMessageEntry[]
  ): VisibleMessageEntry | undefined => {
    const valid = candidates.filter((item) => isValidPrimary(item.primary));
    if (valid.length === 0) return undefined;
    if (valid.length === 1 || !sessionDoc.encryptedRepositoryDirectory) {
      return valid.at(-1);
    }
    let pool = valid;
    if (isEncryptedExecutionSession && !valid.some((item) => isOwnedByLocal(item.primary))) {
      const localAnchored = valid.filter((item) =>
        hasCommittedLocalExecutionState(item.primary, effectiveStatesForEntry(item))
      );
      if (localAnchored.length > 0) pool = localAnchored;
    }
    const winner = choosePreferredPrimaryMessage(pool.map((item) => item.primary));
    return winner ? pool.find((item) => item.primary === winner) : pool.at(-1);
  };

  const selectPreferredPrimaryTurnIds = async (
    source: NodeLodyHistory,
    idsByBusiness: ReadonlyMap<string, readonly Uint8Array[]>,
    knownItems?: readonly VisibleMessageEntry[]
  ): Promise<Map<string, Uint8Array>> => {
    const selected = new Map<string, Uint8Array>();
    const knownByHex = new Map<string, HistoryProjectedMessage>();
    const knownEntryByHex = new Map<string, VisibleMessageEntry>();
    if (knownItems) {
      for (const item of knownItems) {
        const key = bytesHex(item.primary.turnId);
        knownByHex.set(key, item.primary);
        knownEntryByHex.set(key, item);
      }
    }
    const groups: Array<{ businessId: string; turnIds: readonly Uint8Array[] }> = [];
    const missingTurnIds: Uint8Array[] = [];
    const missingSeen = new Set<string>();
    for (const [businessId, turnIds] of idsByBusiness) {
      if (turnIds.length === 0) continue;
      groups.push({ businessId, turnIds });
      for (const turnId of turnIds) {
        const key = bytesHex(turnId);
        if (!knownByHex.has(key) && !missingSeen.has(key)) {
          missingSeen.add(key);
          missingTurnIds.push(turnId);
        }
      }
    }
    const byHex = new Map(knownByHex);
    for (let offset = 0; offset < missingTurnIds.length; offset += 256) {
      const hydrated = await source.readVisibleMessagesByTurnIds(
        missingTurnIds.slice(offset, offset + 256)
      );
      for (const message of hydrated) {
        byHex.set(bytesHex(message.turnId), message);
      }
    }
    for (const { businessId, turnIds } of groups) {
      const primaries = turnIds
        .map((turnId) => byHex.get(bytesHex(turnId)))
        .filter(
          (message): message is HistoryProjectedMessage =>
            message !== undefined && isValidPrimary(message)
        );
      let pool = primaries;
      if (isEncryptedExecutionSession && primaries.length > 1 && !primaries.some(isOwnedByLocal)) {
        const localAnchored: HistoryProjectedMessage[] = [];
        for (const message of primaries) {
          const knownEntry = knownEntryByHex.get(bytesHex(message.turnId));
          const states = knownEntry
            ? effectiveStatesForEntry(knownEntry)
            : await source.listStateSegments(message.turnId);
          if (hasCommittedLocalExecutionState(message, states)) localAnchored.push(message);
        }
        if (localAnchored.length > 0) pool = localAnchored;
      }
      const winner = choosePreferredPrimaryMessage(pool);
      if (winner) selected.set(businessId, winner.turnId);
    }
    return selected;
  };

  const readPermissionResponses = (
    source: NodeLodyHistory,
    requestId: string,
    cache = true,
    cacheCursor?: bigint
  ): Promise<RoostPermissionResponseRecord[]> => {
    const canCache = cache && source === roostHistory && cacheCursor !== undefined;
    if (canCache) {
      const existing = permissionCache.get(requestId);
      if (existing && existing.cursor === cacheCursor) return existing.promise;
    }
    const promise = source.listPermissionResponses(requestId).then((messages) => {
      const parsed: RoostPermissionResponseRecord[] = [];
      for (const message of messages) {
        const recordItem = parseRoostPermissionResponse(
          requestId,
          toApplicationJson(message.content),
          message.sealed
        );
        if (recordItem) parsed.push(recordItem);
      }
      return parsed;
    });
    if (canCache) {
      const entry = { cursor: cacheCursor, promise };
      permissionCache.set(requestId, entry);
      void promise.catch(() => {
        if (permissionCache.get(requestId) === entry) permissionCache.delete(requestId);
      });
      while (permissionCache.size > 500)
        permissionCache.delete(permissionCache.keys().next().value!);
    }
    return promise;
  };

  const projectVisibleEntryWithoutPermissions = (entry: VisibleMessageEntry): SessionEntry => {
    const primaryContent = decodedContent(entry.primary);
    const states = effectiveStatesForEntry(entry);
    const stateContents = states.map((state) => decodedContent(state));
    const projected = projectRoostEntry(
      primaryContent,
      bytesHex(entry.primary.turnId),
      stateContents,
      undefined,
      {
        businessId: entry.primary.businessId,
        strictState: false,
        encrypted: Boolean(sessionDoc.encryptedRepositoryDirectory),
        isPrimaryOwnerState: (index) => bytesEqual(states[index]!.owner, entry.primary.owner),
      }
    );
    return normalizeRoostSessionEntry(entry.primary.businessId, projected);
  };

  const projectVisibleEntries = async (
    source: NodeLodyHistory,
    visible: readonly VisibleMessageEntry[],
    detach = true,
    cache = true,
    cacheCursor?: bigint
  ): Promise<SessionEntry[]> => {
    const validVisible = visible.filter((item) => isValidPrimary(item.primary));
    const result: SessionEntry[] = [];
    const projectOne = async (item: VisibleMessageEntry): Promise<SessionEntry> => {
      let turn = projectVisibleEntryWithoutPermissions(item);
      if (!sessionDoc.encryptedRepositoryDirectory) {
        const pendingRequestIds = collectPendingPermissionRequestIds(turn);
        if (pendingRequestIds.length) {
          const responses = (
            await Promise.all(
              pendingRequestIds.map((requestId) =>
                readPermissionResponses(source, requestId, cache, cacheCursor)
              )
            )
          ).flat();
          if (responses.length) {
            turn = applyRoostPermissionResponses(turn, responses);
          }
        }
      }
      return detach ? clone(turn) : turn;
    };
    for (let start = 0; start < validVisible.length; start += 8) {
      result.push(
        ...(await Promise.all(
          validVisible.slice(start, start + 8).map(async (item) => {
            await Effect.runPromise(Semaphore.take(lease.projectionLanes, 1));
            try {
              return await projectOne(item);
            } finally {
              Effect.runSync(Semaphore.release(lease.projectionLanes, 1));
            }
          })
        ))
      );
    }
    return result;
  };

  const legacyTurn = (item: VisibleMessageEntry) =>
    resolveLegacyRustTurnRecord(
      decodedContent(item.primary),
      bytesHex(item.primary.turnId),
      item.primary.businessId,
      effectiveStatesForEntry(item).map((state) => decodedContent(state))
    );

  const expandPageEntries = async (
    source: NodeLodyHistory,
    visible: readonly VisibleMessageEntry[],
    cache = true,
    cacheCursor?: bigint
  ): Promise<ProjectedReadRow[]> => {
    // A winning primary or a real assistant may live on another physical page.
    const validVisible = await filterLatestVisibleEntries(source, visible);
    const candidateAssistantIds = validVisible
      .filter((item) => isLegacyRustPrimary(item.primary))
      .map((item) => `assistant:${item.primary.businessId}`);
    const existingIds = new Set(validVisible.map((item) => item.primary.businessId));
    if (candidateAssistantIds.length > 0) {
      const found = await source.readVisiblePrimaryTurnIdsByBusinessIds(candidateAssistantIds);
      const valid = await selectPreferredPrimaryTurnIds(source, found);
      for (const id of valid.keys()) existingIds.add(id);
    }
    const rows: ProjectedReadRow[] = [];
    for (const item of validVisible) {
      if (isLegacyRustPrimary(item.primary)) {
        const turnIdHex = bytesHex(item.primary.turnId);
        const resolved = legacyTurn(item);
        if (!resolved) continue;
        const projected = projectLegacyRustTurnEntries(resolved, item.primary.businessId);
        for (const [index, entry] of projected.entries()) {
          if (index > 0 && existingIds.has(entry.id)) continue;
          rows.push({
            entry: clone(entry),
            item,
            cursor: index === 0 ? turnIdHex : legacyAssistantCursor(turnIdHex),
            synthetic: index > 0,
          });
        }
        continue;
      }
      const [projected] = await projectVisibleEntries(source, [item], true, cache, cacheCursor);
      if (projected) {
        rows.push({
          entry: projected,
          item,
          cursor: bytesHex(item.primary.turnId),
          synthetic: false,
        });
      }
    }
    return rows;
  };

  const readLegacyTurnById = async (
    source: NodeLodyHistory,
    turnId: string,
    cacheCursor?: bigint
  ): Promise<ProjectedReadRow | undefined> => {
    const direct = await selectPreferredPrimaryTurnIds(
      source,
      await source.readVisiblePrimaryTurnIdsByBusinessIds([turnId])
    );
    const directTurn = direct.get(turnId);
    if (directTurn) {
      const rows = await expandPageEntries(
        source,
        await hydrateVisibleByTurnIds(source, [directTurn]),
        true,
        cacheCursor
      );
      return rows.find((row) => row.entry.id === turnId);
    }
    if (allowLegacyRustRecords && turnId.startsWith('assistant:')) {
      const baseId = turnId.slice('assistant:'.length);
      if (!baseId) return undefined;
      const base = await selectPreferredPrimaryTurnIds(
        source,
        await source.readVisiblePrimaryTurnIdsByBusinessIds([baseId])
      );
      const baseTurn = base.get(baseId);
      if (!baseTurn) return undefined;
      const rows = await expandPageEntries(
        source,
        await hydrateVisibleByTurnIds(source, [baseTurn]),
        true,
        cacheCursor
      );
      return rows.find((row) => row.entry.id === turnId);
    }
    return undefined;
  };

  const resolveLegacyCursor = async (
    source: NodeLodyHistory,
    cursor: string
  ): Promise<{ turnId: Uint8Array; part: 'user' | 'assistant' }> => {
    const assistantHex = parseLegacyAssistantCursor(cursor);
    if (assistantHex) {
      return { turnId: Uint8Array.from(Buffer.from(assistantHex, 'hex')), part: 'assistant' };
    }
    if (HEX_32.test(cursor)) {
      return { turnId: Uint8Array.from(Buffer.from(cursor, 'hex')), part: 'user' };
    }
    if (cursor.startsWith('id:')) {
      const row = await readLegacyTurnById(source, cursor.slice(3));
      if (row) {
        return {
          turnId: row.item.primary.turnId,
          part: row.synthetic ? 'assistant' : 'user',
        };
      }
    }
    throw new Error('Roost history page cursor is stale or unknown');
  };

  const readLegacyDirectoryPage = async (
    source: NodeLodyHistory,
    input:
      | { latest: true; limit: number }
      | { oldest: true; limit: number }
      | { before: string; limit: number }
      | { after: string; limit: number },
    mode: 'backward' | 'forward',
    hasPreviousCursor = false,
    cacheCursor?: bigint
  ): Promise<SessionHistoryDirectoryPage> => {
    const limit = Math.max(0, Math.min(input.limit, SESSION_HISTORY_READ_MAX_PAGE));
    if (limit === 0) {
      return {
        rows: [],
        hasMoreOlder: false,
        cursor: null,
        ...(mode === 'forward' ? { hasMoreNewer: false, forwardCursor: null } : {}),
      };
    }
    let anchorRows: ProjectedReadRow[] = [];
    let boundary: Parameters<NodeLodyHistory['readVisiblePrimaryPage']>[0];
    if ('latest' in input) boundary = { latest: true, limit };
    else if ('oldest' in input) boundary = { oldest: true, limit };
    else if ('before' in input) {
      const anchor = await resolveLegacyCursor(source, input.before);
      if (anchor.part === 'assistant') {
        const rows = await expandPageEntries(
          source,
          await hydrateVisibleByTurnIds(source, [anchor.turnId]),
          true,
          cacheCursor
        );
        if (rows[0] && isLegacyRustPrimary(rows[0].item.primary)) anchorRows = [rows[0]];
      }
      boundary = { before: anchor.turnId, limit };
    } else {
      const anchor = await resolveLegacyCursor(source, input.after);
      if (anchor.part === 'user') {
        const rows = await expandPageEntries(
          source,
          await hydrateVisibleByTurnIds(source, [anchor.turnId]),
          true,
          cacheCursor
        );
        if (rows[1]?.synthetic) anchorRows = [rows[1]];
      }
      boundary = { after: anchor.turnId, limit };
    }

    const chunks: ProjectedReadRow[][] = [];
    let collected = anchorRows.length;
    // Read one extra logical row so hidden or superseded primaries cannot
    // manufacture a continuation to an empty page.
    while (collected <= limit) {
      if (closing || disposed) throw new Error('Roost session backend is disposed');
      const raw = await source.readVisiblePrimaryPage(boundary);
      const expanded = await expandPageEntries(source, raw.entries, true, cacheCursor);
      if (expanded.length) {
        chunks.push(expanded);
        collected += expanded.length;
      }
      const nextBoundary = mode === 'backward' ? raw.oldestTurnId : raw.newestTurnId;
      if (!raw.hasMore || !nextBoundary) break;
      const remaining = Math.max(1, Math.min(limit, limit + 1 - collected));
      boundary =
        mode === 'backward'
          ? { before: nextBoundary, limit: remaining }
          : { after: nextBoundary, limit: remaining };
    }

    const merged: ProjectedReadRow[] = [];
    if (mode === 'backward') {
      for (let i = chunks.length - 1; i >= 0; i -= 1) merged.push(...chunks[i]!);
      merged.push(...anchorRows);
    } else {
      merged.push(...anchorRows);
      for (const chunk of chunks) merged.push(...chunk);
    }
    const trimmed = merged.length > limit;
    const slice = trimmed
      ? mode === 'backward'
        ? merged.slice(merged.length - limit)
        : merged.slice(0, limit)
      : merged;
    const hasMoreOlder = mode === 'backward' ? trimmed : hasPreviousCursor;
    const hasMoreNewer = mode === 'forward' && trimmed;
    const olderCursor = hasMoreOlder && slice.length > 0 ? slice[0]!.cursor : null;
    const forwardCursor = hasMoreNewer && slice.length > 0 ? slice.at(-1)!.cursor : null;
    return {
      rows: slice.map((row) => createRoostDirectoryRow(undefined, row.entry, row.cursor)),
      hasMoreOlder: olderCursor !== null,
      cursor: olderCursor,
      ...(mode === 'forward' ? { hasMoreNewer: forwardCursor !== null, forwardCursor } : {}),
    };
  };

  const readLegacySlice = async (
    source: NodeLodyHistory,
    from: number,
    to: number,
    cacheCursor?: bigint
  ): Promise<ProjectedReadRow[]> => {
    const out: ProjectedReadRow[] = [];
    if (to <= from) return out;
    let offset = 0;
    let page = await source.readVisiblePrimaryPage({ oldest: true, limit: branchPageSize });
    while (offset < to) {
      if (closing || disposed) throw new Error('Roost session backend is disposed');
      const expanded = await expandPageEntries(source, page.entries, true, cacheCursor);
      for (const row of expanded) {
        if (offset >= from && offset < to) out.push(row);
        offset += 1;
        if (offset >= to) return out;
      }
      if (!page.hasMore || !page.newestTurnId) break;
      page = await source.readVisiblePrimaryPage({
        after: page.newestTurnId,
        limit: branchPageSize,
      });
    }
    return out;
  };

  const findLegacyFromLatest = async <T>(
    source: NodeLodyHistory,
    match: (entry: SessionEntry) => T | undefined
  ): Promise<T | undefined> => {
    let page = await source.readVisiblePrimaryPage({ latest: true, limit: branchPageSize });
    for (;;) {
      if (closing || disposed) throw new Error('Roost session backend is disposed');
      const expanded = await expandPageEntries(source, page.entries, false);
      for (let i = expanded.length - 1; i >= 0; i -= 1) {
        const hit = match(expanded[i]!.entry);
        if (hit !== undefined) return hit;
      }
      if (!page.hasMore || !page.oldestTurnId) return undefined;
      page = await source.readVisiblePrimaryPage({
        before: page.oldestTurnId,
        limit: branchPageSize,
      });
    }
  };

  const pageEntries = new Map<string, { position: number; turn: SessionEntry }>();
  const pageIdsByPosition = new Map<number, string>();
  const pageBodyLimit = 500;

  const projectAuthoritativeGoalPage = (
    projected: readonly SessionEntry[],
    start: number,
    visibleEntries?: readonly VisibleMessageEntry[]
  ): RoostGoalProjection => {
    if (!isEncryptedExecutionSession || !visibleEntries) {
      return projectLatestGoal(projected, start);
    }
    const eligible = projected.map((entry, idx) => {
      const primary = visibleEntries[idx]?.primary;
      return primary && entry.role !== 'user' && isAuthoritativeExecutionPrimary(primary)
        ? entry
        : { id: entry.id };
    });
    return projectLatestGoal(eligible, start);
  };

  const rememberGoalPage = async (
    source: NodeLodyHistory,
    host: typeof historyHost,
    cursor: bigint,
    projected: readonly SessionEntry[],
    start: number,
    visibleEntries?: readonly VisibleMessageEntry[]
  ): Promise<void> => {
    if (
      source !== roostHistory ||
      cursor !== knownCursor ||
      start > goalCoveredStart ||
      start + projected.length < goalCoveredStart
    )
      return;
    goalCoveredStart = start;
    if (goalProjection === undefined) {
      const latest = projectAuthoritativeGoalPage(projected, start, visibleEntries);
      if (latest || start === 0) goalProjection = latest;
    }
    if (goalProjection !== undefined && operationCursor === undefined)
      await writeGoalProjection(host, cursor, goalProjection).catch(() => {});
  };

  const currentWindow = (): VisiblePrimaryPage => {
    if (!visibleWindow) throw new Error(`Roost visible window for ${viewId} is not initialized`);
    return visibleWindow;
  };

  const windowPrimaries = (): HistoryProjectedMessage[] =>
    visibleWindow ? visibleWindow.entries.map((item) => item.primary) : [];

  const sanitizePublishedChange = (change: RoostHistoryChange): RoostHistoryChange =>
    change.kind === 'changed'
      ? { kind: 'changed', businessIds: [...change.businessIds] }
      : {
          kind: 'structure',
          ...(change.from !== undefined && change.to !== undefined
            ? {
                from: Math.min(change.from, change.to),
                to: Math.max(change.from, change.to),
              }
            : {
                ...(change.from !== undefined ? { from: change.from } : {}),
                ...(change.to !== undefined ? { to: change.to } : {}),
              }),
          ...(change.ids !== undefined ? { ids: [...change.ids] } : {}),
        };

  const recordChange = (change: RoostHistoryChange): void => {
    if (change.kind === 'changed') {
      for (const id of change.businessIds) {
        pendingChangedIds.add(id);
        pendingRemovedIds.delete(id);
      }
    } else {
      markCommandChangedPrimarySet();
      const from = change.from ?? 0;
      pendingStructuralFrom = Math.min(pendingStructuralFrom ?? from, from);
      for (const id of change.removedIds ?? []) {
        pendingRemovedIds.add(id);
        pendingChangedIds.delete(id);
      }
      for (const id of change.ids ?? []) {
        pendingChangedIds.add(id);
        pendingRemovedIds.delete(id);
      }
    }
    const published = sanitizePublishedChange(change);
    if (!pendingChange) {
      pendingChange = published;
      return;
    }
    if (pendingChange.kind === 'structure' && published.kind === 'structure') {
      const from =
        pendingChange.from !== undefined && published.from !== undefined
          ? Math.min(pendingChange.from, published.from)
          : 0;
      const to =
        pendingChange.to !== undefined && published.to !== undefined
          ? Math.max(pendingChange.to, published.to)
          : totalHistoryCount;
      pendingChange = { kind: 'structure', from, to };
      return;
    }
    if (pendingChange.kind === 'changed' && published.kind === 'changed') {
      pendingChange = {
        kind: 'changed',
        businessIds: [...new Set([...pendingChange.businessIds, ...published.businessIds])],
      };
      return;
    }
    pendingChange = { kind: 'structure', from: 0, to: totalHistoryCount };
  };

  const updateLatestSummaryTargets = (): void => {
    latestAssistantId = undefined;
    latestModelTurnId = undefined;
    for (let position = directory.length - 1; position >= 0; position -= 1) {
      const row = directory[position];
      if (!row?.turnId || row.state !== 'ready') continue;
      if (isEncryptedExecutionSession) {
        const primary = visibleWindow?.entries[position]?.primary;
        if (!primary || !isOwnedByLocal(primary)) continue;
      }
      if (!latestAssistantId && row.scalars?.role === 'assistant') latestAssistantId = row.turnId;
      if (
        !latestModelTurnId &&
        row.scalars?.role === 'assistant' &&
        ((row.itemCount ?? 0) > 0 || (row.planCount ?? 0) > 0)
      ) {
        latestModelTurnId = row.turnId;
      }
    }
  };

  const rebuildLogicalProjection = (
    page: VisiblePrimaryPage,
    projected: SessionEntry[],
    cursors?: readonly string[]
  ): void => {
    entries = projected;
    directory = entries.map((entry, idx) =>
      createRoostDirectoryRow(
        undefined,
        entry,
        cursors
          ? cursors[idx]
          : page.entries[idx]
            ? bytesHex(page.entries[idx]!.primary.turnId)
            : undefined
      )
    );
    positionById.clear();
    entries.forEach((entry, position) => positionById.set(entry.id, position));
    updateLatestSummaryTargets();
  };

  const rebuildSegmentIndexes = (messages: readonly HistoryProjectedMessage[]): void => {
    projectedByIdentity.clear();
    for (const message of messages) {
      projectedByIdentity.set(identityKey(message), message);
    }
  };

  const decodeMessages = (
    messages: readonly HistoryProjectedMessage[]
  ): readonly RoostHistorySegment[] =>
    messages.map((message) => {
      const known =
        windowHistory === roostHistory ? projectedByIdentity.get(identityKey(message)) : undefined;
      if (
        message.sealed &&
        known?.sealed &&
        message.sealedHash &&
        known.sealedHash &&
        message.nextSeq === known.nextSeq &&
        bytesHex(message.turnId) === bytesHex(known.turnId) &&
        bytesHex(message.sealedHash) === bytesHex(known.sealedHash) &&
        message.parents.length === known.parents.length &&
        message.parents.every(
          (parent, i) =>
            bytesHex(parent.id) === bytesHex(known.parents[i]!.id) &&
            bytesHex(parent.hash) === bytesHex(known.parents[i]!.hash)
        )
      ) {
        const row = loadedSegments.find(
          (candidate) => identityKey(candidate) === identityKey(message)
        );
        if (row) return row;
      }
      return adaptRoostProjectedMessage(message);
    });

  const changeBetween = (
    previous: readonly RoostHistorySegment[],
    next: readonly RoostHistorySegment[]
  ): RoostHistoryChange | undefined => {
    const previousIds = [...new Set(previous.map((row) => row.businessId))];
    const nextIds = [...new Set(next.map((row) => row.businessId))];
    if (
      previousIds.length !== nextIds.length ||
      previousIds.some((businessId, index) => businessId !== nextIds[index])
    ) {
      let from = 0;
      while (
        from < previousIds.length &&
        from < nextIds.length &&
        previousIds[from] === nextIds[from]
      )
        from += 1;
      return { kind: 'structure', from, to: Math.max(previousIds.length, nextIds.length) };
    }
    const oldByKey = new Map(previous.map((row) => [identityKey(row), row]));
    const changed = new Set<string>();
    for (const row of next) {
      const old = oldByKey.get(identityKey(row));
      if (
        !old ||
        old.nextSeq !== row.nextSeq ||
        old.sealed !== row.sealed ||
        !equal(old.content, row.content)
      )
        changed.add(row.businessId);
    }
    return changed.size ? { kind: 'changed', businessIds: [...changed] } : undefined;
  };

  const notifyHistoryChange = (change: RoostHistoryChange): void => {
    const logicalChange =
      change.kind === 'changed'
        ? { kind: 'changed' as const, ids: [...change.businessIds] }
        : change;
    for (const listener of listeners) {
      try {
        listener(logicalChange);
      } catch (error) {
        console.error(`Roost session history observer failed for ${viewId}`, error);
      }
    }
  };

  const decodePageCursor = async (source: NodeLodyHistory, cursor: string): Promise<Uint8Array> => {
    if (HEX_32.test(cursor)) return Uint8Array.from(Buffer.from(cursor, 'hex'));
    if (cursor.startsWith('id:')) {
      const businessId = cursor.slice(3);
      if (businessId) {
        const found = await source.readVisiblePrimaryTurnIdsByBusinessIds([businessId]);
        const selected = await selectPreferredPrimaryTurnIds(source, found);
        const turnId = selected.get(businessId);
        if (turnId) return turnId;
      }
    }
    throw new Error('Roost history page cursor is stale or unknown');
  };

  const directoryPageFromVisible = (
    page: VisiblePrimaryPage,
    projected: readonly SessionEntry[],
    mode: 'backward' | 'forward',
    hasPreviousCursor = false
  ): SessionHistoryDirectoryPage => {
    const olderCursor =
      (mode === 'backward' ? page.hasMore : hasPreviousCursor) && page.oldestTurnId
        ? bytesHex(page.oldestTurnId)
        : null;
    const forwardCursor =
      mode === 'forward' && page.hasMore && page.newestTurnId ? bytesHex(page.newestTurnId) : null;
    return {
      rows: projected.map((entry, idx) =>
        createRoostDirectoryRow(
          undefined,
          entry,
          page.entries[idx] ? bytesHex(page.entries[idx]!.primary.turnId) : undefined
        )
      ),
      hasMoreOlder: olderCursor !== null,
      cursor: olderCursor,
      ...(mode === 'forward'
        ? {
            hasMoreNewer: forwardCursor !== null,
            forwardCursor,
          }
        : {}),
    };
  };

  const dedupeVisibleEntries = (items: readonly VisibleMessageEntry[]): VisibleMessageEntry[] => {
    const validItems = items.filter((item) => isValidPrimary(item.primary));
    if (!sessionDoc.encryptedRepositoryDirectory) {
      const seen = new Set<string>();
      const kept: VisibleMessageEntry[] = [];
      for (let i = validItems.length - 1; i >= 0; i -= 1) {
        const item = validItems[i]!;
        const id = item.primary.businessId;
        if (seen.has(id)) continue;
        seen.add(id);
        kept.push(item);
      }
      kept.reverse();
      return kept;
    }
    const groups = new Map<string, VisibleMessageEntry[]>();
    for (const item of validItems) {
      const id = item.primary.businessId;
      const group = groups.get(id);
      if (group) group.push(item);
      else groups.set(id, [item]);
    }
    const winners = new Map<string, VisibleMessageEntry>();
    for (const [id, group] of groups) {
      const winner = choosePreferredVisibleEntry(group);
      if (winner) winners.set(id, winner);
    }
    return validItems.filter((item) => winners.get(item.primary.businessId) === item);
  };
  const filterLatestVisibleEntries = async (
    source: NodeLodyHistory,
    items: readonly VisibleMessageEntry[],
    duplicateBusinessIds?: Set<string>
  ): Promise<VisibleMessageEntry[]> => {
    const validItems = items.filter((item) => isValidPrimary(item.primary));
    const businessIds = [...new Set(validItems.map((item) => item.primary.businessId))];
    if (businessIds.length === 0) return [];
    const idsByBusiness = new Map<string, readonly Uint8Array[]>();
    for (let offset = 0; offset < businessIds.length; offset += 256) {
      const batch = await source.readVisiblePrimaryTurnIdsByBusinessIds(
        businessIds.slice(offset, offset + 256)
      );
      for (const [businessId, turnIds] of batch) {
        idsByBusiness.set(businessId, turnIds);
        if (duplicateBusinessIds && turnIds.length > 1) {
          duplicateBusinessIds.add(businessId);
        }
      }
    }
    const latestByBusinessId = await selectPreferredPrimaryTurnIds(
      source,
      idsByBusiness,
      validItems
    );
    return validItems.filter((item) => {
      const latest = latestByBusinessId.get(item.primary.businessId);
      return latest !== undefined && bytesHex(latest) === bytesHex(item.primary.turnId);
    });
  };
  const readLogicalVisiblePrimaryPage = async (
    source: NodeLodyHistory,
    input: Parameters<NodeLodyHistory['readVisiblePrimaryPage']>[0],
    mode: 'backward' | 'forward',
    limit: number,
    options?: { readonly alwaysFilterExternal?: boolean }
  ): Promise<{
    readonly page: VisiblePrimaryPage;
    readonly rawEntries: readonly VisibleMessageEntry[];
    readonly rawPagesCount: number;
    readonly exhaustedStream: boolean;
    readonly totalLogicalIfExhausted?: number;
    readonly checkedAllDuplicates: boolean;
    readonly checkedExternalDuplicates: ReadonlySet<string>;
  }> => {
    const checkedExternalDuplicates = new Set<string>();
    const rawPages: VisibleMessageEntry[][] = [];
    const logicalPages: VisibleMessageEntry[][] = [];
    let logicalCount = 0;
    let rawPagesCount = 0;
    let checkedAllDuplicates = false;
    let rawPage = await source.readVisiblePrimaryPage({ ...input, limit });
    for (;;) {
      if (disposed) throw new Error('Roost session backend is disposed');
      rawPagesCount += 1;
      rawPages.push([...rawPage.entries]);
      let batchLogical = dedupeVisibleEntries(rawPage.entries);
      const nextBoundary = mode === 'backward' ? rawPage.oldestTurnId : rawPage.newestTurnId;
      const willContinue =
        logicalCount + batchLogical.length < limit && rawPage.hasMore && Boolean(nextBoundary);
      const needsExternalFilter =
        options?.alwaysFilterExternal === true ||
        rawPagesCount > 1 ||
        willContinue ||
        (Boolean(sessionDoc.encryptedRepositoryDirectory) &&
          (batchLogical.length < rawPage.entries.length ||
            batchLogical.some((item) => !isOwnedByLocal(item.primary))));
      if (needsExternalFilter) {
        checkedAllDuplicates = true;
        batchLogical = await filterLatestVisibleEntries(
          source,
          rawPage.entries,
          checkedExternalDuplicates
        );
      }
      if (batchLogical.length > 0) {
        logicalPages.push(batchLogical);
        logicalCount += batchLogical.length;
      }
      if (logicalCount >= limit || !rawPage.hasMore || !nextBoundary) {
        break;
      }
      rawPage = await source.readVisiblePrimaryPage(
        mode === 'backward' ? { before: nextBoundary, limit } : { after: nextBoundary, limit }
      );
    }

    const rawEntries: VisibleMessageEntry[] = [];
    const mergedLogical: VisibleMessageEntry[] = [];
    if (mode === 'backward') {
      for (let i = rawPages.length - 1; i >= 0; i -= 1) rawEntries.push(...rawPages[i]!);
      for (let i = logicalPages.length - 1; i >= 0; i -= 1) mergedLogical.push(...logicalPages[i]!);
    } else {
      for (const pageEntries of rawPages) rawEntries.push(...pageEntries);
      for (const pageEntries of logicalPages) mergedLogical.push(...pageEntries);
    }
    const uniqueLogical = rawPagesCount > 1 ? dedupeVisibleEntries(mergedLogical) : mergedLogical;
    const trimmed = uniqueLogical.length > limit;
    const entriesSlice = trimmed
      ? mode === 'backward'
        ? uniqueLogical.slice(uniqueLogical.length - limit)
        : uniqueLogical.slice(0, limit)
      : uniqueLogical;
    const hasMore = trimmed || rawPage.hasMore;
    const oldestTurnId =
      mode === 'backward'
        ? trimmed
          ? entriesSlice[0]?.primary.turnId
          : (rawPage.oldestTurnId ?? entriesSlice[0]?.primary.turnId)
        : entriesSlice[0]?.primary.turnId;
    const newestTurnId =
      mode === 'forward'
        ? trimmed
          ? entriesSlice[entriesSlice.length - 1]?.primary.turnId
          : (rawPage.newestTurnId ?? entriesSlice[entriesSlice.length - 1]?.primary.turnId)
        : entriesSlice[entriesSlice.length - 1]?.primary.turnId;
    return {
      page: {
        entries: entriesSlice,
        hasMore,
        oldestTurnId: oldestTurnId ?? null,
        newestTurnId: newestTurnId ?? null,
      },
      rawEntries,
      rawPagesCount,
      exhaustedStream: !rawPage.hasMore,
      ...(rawPage.hasMore ? {} : { totalLogicalIfExhausted: uniqueLogical.length }),
      checkedAllDuplicates,
      checkedExternalDuplicates,
    };
  };

  let dedupedCursorCount: { host: RoostNodeStream; cursor: bigint; count: number } | undefined;
  let knownExcludedPrimaryCount: { host: RoostNodeStream; excluded: number } | undefined;
  let previousRawWindowState:
    | {
        host: RoostNodeStream;
        cursor: bigint;
        rawCount: number;
        supersededSignature: string;
        rawTurnIds: ReadonlySet<string>;
        excludedTurnIds: ReadonlySet<string>;
      }
    | undefined;
  const advanceNonStructuralCursor = (
    host: RoostNodeStream,
    fromCursor: bigint,
    toCursor: bigint
  ): void => {
    if (toCursor <= fromCursor) return;
    if (
      previousRawWindowState?.host === host &&
      previousRawWindowState.cursor >= fromCursor &&
      previousRawWindowState.cursor < toCursor
    ) {
      previousRawWindowState = {
        ...previousRawWindowState,
        cursor: toCursor,
      };
    }
    if (
      dedupedCursorCount?.host === host &&
      dedupedCursorCount.cursor >= fromCursor &&
      dedupedCursorCount.cursor < toCursor
    ) {
      dedupedCursorCount = {
        ...dedupedCursorCount,
        cursor: toCursor,
      };
    }
  };
  const hasOnlySafeIncrementalEvents = async (
    host: RoostNodeStream,
    fromCursor: bigint,
    toCursor: bigint,
    windowTurnIds: ReadonlySet<string>
  ): Promise<boolean> => {
    if (toCursor === fromCursor) return true;
    const count = toCursor - fromCursor;
    if (count < 0n || count > 256n) return false;
    const events = await host.eventsAfter(fromCursor, count);
    if (BigInt(events.length) !== count) return false;
    let expected = fromCursor;
    for (const record of events) {
      expected += 1n;
      if (record.cursor !== expected) return false;
      if (record.event.kind === 'changed') {
        if (
          record.event.update.seq > 0n &&
          !windowTurnIds.has(bytesHex(record.event.update.turnId))
        ) {
          return false;
        }
        continue;
      }
      if (record.event.kind !== 'indexChanged') return false;
    }
    return true;
  };
  const readSupersededSignature = async (source: NodeLodyHistory): Promise<string> => {
    let count = 0;
    let after: Uint8Array | undefined;
    let lastHex = '';
    for (;;) {
      const page = await source.listSuperseded(after, 256);
      if (page.length === 0) break;
      count += page.length;
      const last = page[page.length - 1]!.targetTurnId;
      lastHex = bytesHex(last);
      if (page.length < 256) break;
      after = last;
    }
    return `${count}:${lastHex}`;
  };

  const countLogicalVisiblePrimaries = async (source: NodeLodyHistory) => {
    // Only the most recent valid plaintext primary for a business ID wins.
    // Keep IDs, never full bodies or projected transcripts, across page reads.
    const seen = new Set<string>();
    const synthetic = new Set<string>();
    let hasLegacyRust = false;
    let page = await source.readVisiblePrimaryPage({ latest: true, limit: branchPageSize });
    for (;;) {
      if (closing || disposed) throw new Error('Roost session backend is disposed');
      if (!page.entries.length) break;
      for (let i = page.entries.length - 1; i >= 0; i -= 1) {
        const item = page.entries[i]!;
        const id = item.primary.businessId;
        if (seen.has(id) || !isValidPrimary(item.primary)) continue;
        seen.add(id);
        if (!allowLegacyRustRecords) continue;
        synthetic.delete(id);
        if (!isLegacyRustPrimary(item.primary)) continue;
        hasLegacyRust = true;
        const assistantId = `assistant:${id}`;
        if (seen.has(assistantId)) continue;
        const turn = legacyTurn(item);
        if (turn && hasLegacyRustAssistant(turn)) synthetic.add(assistantId);
      }
      if (!page.hasMore || !page.oldestTurnId) break;
      page = await source.readVisiblePrimaryPage({
        before: page.oldestTurnId,
        limit: branchPageSize,
      });
    }
    return { logicalCount: seen.size, expandedCount: seen.size + synthetic.size, hasLegacyRust };
  };

  const installWindow = (
    page: VisiblePrimaryPage,
    count: number,
    projected: SessionEntry[],
    decoded: readonly RoostHistorySegment[],
    cursors?: readonly string[]
  ): void => {
    visibleWindow = page;
    windowHistory = roostHistory;
    totalHistoryCount = count;
    loadedStartPosition = Math.max(0, count - projected.length);
    loadedSegments = decoded.map((row) => ({ ...row }));
    rebuildSegmentIndexes(page.entries.map((item) => item.primary));
    rebuildLogicalProjection(page, projected, cursors);
    readGeneration += 1;
    pageEntries.clear();
    pageIdsByPosition.clear();
    fullEntriesCache = undefined;
  };

  const performBranchReload = async (
    preserveDispatchMembership = false
  ): Promise<RoostHistoryChange | undefined> => {
    markCommandChangedPrimarySet();
    if (operationCursor !== undefined && !preserveDispatchMembership) {
      dispatchMembershipKnown = false;
    }
    const preservedGoal = operationCursor === undefined ? undefined : goalProjection;
    if (await historyGeneration.resolve()) {
      historyCatchup.release(catchupOwner);
    }
    roostHistory = historyGeneration.history;
    historyHost = historyGeneration.host;
    historyScope = historyGeneration.observationScope;
    refreshCommitSubscription();
    permissionCache.clear();
    readGeneration += 1;
    pageEntries.clear();
    pageIdsByPosition.clear();
    fullEntriesCache = undefined;
    const previous = loadedSegments;
    const previousEntries = entries;
    const previousStart = loadedStartPosition;
    const previousCursor = knownCursor;
    if (
      sessionDoc.encryptedRepositoryDirectory &&
      sessionDoc.verifyEncryptedUserPrimary &&
      !cachedSessionMachineId
    ) {
      const meta = await sessionDoc.getMetaState?.().catch(() => undefined);
      if (typeof meta?.machineId === 'string' && meta.machineId) {
        cachedSessionMachineId = meta.machineId;
      }
    }
    await roostHistory.catchUpIndex();
    const cursor = await roostHistory.observedEventCursor();
    await publication.read();
    const [logicalPageResult, rawNextCount] = await Promise.all([
      readLogicalVisiblePrimaryPage(roostHistory, { latest: true }, 'backward', branchPageSize),
      roostHistory.countVisiblePrimaries(),
    ]);
    if (disposed) throw new Error('Roost session backend is disposed');
    const dedupedPageEntries = logicalPageResult.page.entries;
    const checkedExternalDuplicates = logicalPageResult.checkedExternalDuplicates;
    const checkedAllWindowDuplicates = logicalPageResult.checkedAllDuplicates;
    const rawPagesCount = logicalPageResult.rawPagesCount;
    let sawLegacyRust =
      allowLegacyRustRecords &&
      logicalPageResult.rawEntries.some((item) => isLegacyRustPrimary(item.primary));
    let nextPage: VisiblePrimaryPage = logicalPageResult.page;
    const rawTurnIds = new Set(
      logicalPageResult.rawEntries.map((item) => bytesHex(item.primary.turnId))
    );
    const windowEventTurnIds = new Set(rawTurnIds);
    for (const item of logicalPageResult.rawEntries) {
      for (const state of item.states) {
        windowEventTurnIds.add(bytesHex(state.turnId));
      }
    }
    const dedupedTurnIds = new Set(dedupedPageEntries.map((item) => bytesHex(item.primary.turnId)));
    const excludedTurnIds = new Set<string>();
    for (const hex of rawTurnIds) {
      if (!dedupedTurnIds.has(hex)) excludedTurnIds.add(hex);
    }
    let exactExpandedCount: number | undefined;
    const prevWindow =
      previousRawWindowState?.host === historyHost ? previousRawWindowState : undefined;
    let nextCount: number;
    let supersededSignatureForWindow: string | undefined;
    if (dedupedCursorCount?.host === historyHost && dedupedCursorCount.cursor === cursor) {
      nextCount = dedupedCursorCount.count;
    } else if (
      logicalPageResult.exhaustedStream &&
      logicalPageResult.totalLogicalIfExhausted !== undefined
    ) {
      nextCount = logicalPageResult.totalLogicalIfExhausted;
      if (cursor === (await roostHistory.observedEventCursor())) {
        knownExcludedPrimaryCount = {
          host: historyHost,
          excluded: Math.max(0, rawNextCount - nextCount),
        };
        dedupedCursorCount = { host: historyHost, cursor, count: nextCount };
      }
    } else {
      const dispatch = dispatchIndex();
      const currentDispatch = dispatch.current();
      const dispatchCheckpoint =
        currentDispatch?.header.cursor === cursor.toString()
          ? currentDispatch
          : await dispatch.checkpointAtCursor(cursor).catch(() => undefined);
      if (
        dispatchCheckpoint?.header.cursor === cursor.toString() &&
        dispatchCheckpoint.header.count >= dedupedPageEntries.length &&
        // Older Node checkpoints excluded compact Rust turns. Even at this cursor they
        // cannot explain a count below the physical total. Recount those local pages
        // before deciding that the entire history is writable and needs no projection.
        (allowLegacyRustRecords
          ? dispatchCheckpoint.header.count === rawNextCount
          : dispatchCheckpoint.header.count <= rawNextCount)
      ) {
        nextCount = dispatchCheckpoint.header.count;
        knownExcludedPrimaryCount = {
          host: historyHost,
          excluded: Math.max(0, rawNextCount - nextCount),
        };
        dedupedCursorCount = { host: historyHost, cursor, count: nextCount };
      } else {
        const supersededSignature = await readSupersededSignature(roostHistory);
        supersededSignatureForWindow = supersededSignature;
        let incrementalCount: number | undefined;
        if (
          rawPagesCount === 1 &&
          knownExcludedPrimaryCount?.host === historyHost &&
          prevWindow &&
          prevWindow.supersededSignature === supersededSignature
        ) {
          const delta = rawNextCount - prevWindow.rawCount;
          if (delta >= 0 && delta <= branchPageSize) {
            const newRawEntries = logicalPageResult.rawEntries.filter(
              (item) => !prevWindow.rawTurnIds.has(bytesHex(item.primary.turnId))
            );
            const existingInclusionUnchanged = logicalPageResult.rawEntries.every((item) => {
              const hex = bytesHex(item.primary.turnId);
              if (!prevWindow.rawTurnIds.has(hex)) return true;
              return prevWindow.excludedTurnIds.has(hex) === excludedTurnIds.has(hex);
            });
            if (
              newRawEntries.length === delta &&
              existingInclusionUnchanged &&
              newRawEntries.every((item) => dedupedTurnIds.has(bytesHex(item.primary.turnId))) &&
              (await hasOnlySafeIncrementalEvents(
                historyHost,
                prevWindow.cursor,
                cursor,
                windowEventTurnIds
              ))
            ) {
              let hasExternalDup = newRawEntries.some((item) =>
                checkedExternalDuplicates.has(item.primary.businessId)
              );
              if (!hasExternalDup && !checkedAllWindowDuplicates && newRawEntries.length > 0) {
                const newIds = [...new Set(newRawEntries.map((item) => item.primary.businessId))];
                const batch = await roostHistory.readVisiblePrimaryTurnIdsByBusinessIds(newIds);
                for (const turnIds of batch.values()) {
                  if (turnIds.length > 1) {
                    hasExternalDup = true;
                    break;
                  }
                }
              }
              if (!hasExternalDup) {
                incrementalCount = Math.max(
                  dedupedPageEntries.length,
                  rawNextCount - knownExcludedPrimaryCount.excluded
                );
              }
            }
          }
        }
        if (incrementalCount !== undefined) {
          nextCount = incrementalCount;
          if (cursor === (await roostHistory.observedEventCursor())) {
            dedupedCursorCount = { host: historyHost, cursor, count: nextCount };
          }
        } else {
          const exact = await countLogicalVisiblePrimaries(roostHistory);
          if (exact.hasLegacyRust) {
            sawLegacyRust = true;
            exactExpandedCount = exact.expandedCount;
          }
          nextCount = Math.max(dedupedPageEntries.length, exact.logicalCount);
          if (!sawLegacyRust && cursor === (await roostHistory.observedEventCursor())) {
            knownExcludedPrimaryCount = {
              host: historyHost,
              excluded: Math.max(0, rawNextCount - nextCount),
            };
            dedupedCursorCount = { host: historyHost, cursor, count: nextCount };
          }
        }
      }
    }
    hasLegacyRustRecords = sawLegacyRust;
    let nextRows: readonly RoostHistorySegment[];
    let projected: SessionEntry[];
    let windowCursors: string[] | undefined;
    if (sawLegacyRust) {
      dedupedCursorCount = undefined;
      knownExcludedPrimaryCount = undefined;
      previousRawWindowState = undefined;
      const expandedWindow = await expandPageEntries(
        roostHistory,
        logicalPageResult.page.entries,
        true,
        cursor
      );
      const windowRows = expandedWindow.slice(Math.max(0, expandedWindow.length - branchPageSize));
      nextCount =
        logicalPageResult.exhaustedStream && !logicalPageResult.page.hasMore
          ? expandedWindow.length
          : (exactExpandedCount ??
            (await countLogicalVisiblePrimaries(roostHistory)).expandedCount);
      const seenTurnHex = new Set<string>();
      const windowVisibleEntries: VisibleMessageEntry[] = [];
      for (const row of windowRows) {
        const hex = bytesHex(row.item.primary.turnId);
        if (seenTurnHex.has(hex)) continue;
        seenTurnHex.add(hex);
        windowVisibleEntries.push(row.item);
      }
      nextPage = {
        entries: windowVisibleEntries,
        hasMore: nextCount > windowRows.length,
        oldestTurnId: windowVisibleEntries[0]?.primary.turnId ?? null,
        newestTurnId: windowVisibleEntries.at(-1)?.primary.turnId ?? null,
      };
      nextRows = decodeMessages(windowVisibleEntries.map((item) => item.primary));
      projected = windowRows.map((row) => row.entry);
      windowCursors = windowRows.map((row) => row.cursor);
    } else {
      if (nextPage.hasMore && nextPage.entries.length >= nextCount) {
        nextPage = {
          ...nextPage,
          hasMore: false,
          ...(nextPage.entries[0]?.primary.turnId
            ? { oldestTurnId: nextPage.entries[0]!.primary.turnId }
            : {}),
        };
      }
      if (rawPagesCount === 1 && cursor === (await roostHistory.observedEventCursor())) {
        previousRawWindowState = {
          host: historyHost,
          cursor,
          rawCount: rawNextCount,
          supersededSignature:
            supersededSignatureForWindow ?? (await readSupersededSignature(roostHistory)),
          rawTurnIds,
          excludedTurnIds,
        };
      } else {
        previousRawWindowState = undefined;
      }
      const primaries = nextPage.entries.map((item) => item.primary);
      nextRows = decodeMessages(primaries);
      projected = await projectVisibleEntries(roostHistory, nextPage.entries, true, true, cursor);
    }
    let change =
      previous.length === 0 && nextRows.length === 0
        ? undefined
        : changeBetween(previous, nextRows);
    if (change?.kind !== 'structure') {
      const previousById = new Map(previousEntries.map((entry) => [entry.id, entry]));
      const changed = new Set(change?.businessIds ?? []);
      for (const entry of projected) {
        if (!equal(previousById.get(entry.id), entry)) changed.add(entry.id);
      }
      if (changed.size) change = { kind: 'changed', businessIds: [...changed] };
    }
    installWindow(nextPage, nextCount, projected, nextRows, windowCursors);
    knownCursor = cursor;
    if (operationCursor === undefined)
      await publication.publish(
        cursor,
        totalHistoryCount,
        { kind: 'structure', from: 0, to: totalHistoryCount },
        []
      );
    else if (!publication.current()) await publication.read();
    goalCoveredStart = totalHistoryCount;
    goalProjection = sawLegacyRust
      ? null
      : preservedGoal === undefined
        ? await readGoalProjection(historyHost, cursor, totalHistoryCount).catch(() => undefined)
        : preservedGoal;
    if (!sawLegacyRust) {
      await rememberGoalPage(
        roostHistory,
        historyHost,
        cursor,
        projected,
        loadedStartPosition,
        nextPage.entries
      );
    }
    if (change?.kind === 'structure') {
      const movedStart = previousStart !== loadedStartPosition;
      const from = movedStart
        ? Math.min(previousStart, loadedStartPosition)
        : loadedStartPosition + (change.from ?? 0);
      change = {
        kind: 'structure',
        from,
        to: loadedStartPosition + (change.to ?? projected.length),
      };
    }
    if (change) {
      notifyHistoryChange(change);
      pendingModelSummary = true;
    } else if (
      sessionDoc.encryptedRepositoryDirectory &&
      previousCursor !== undefined &&
      cursor !== previousCursor
    ) {
      notifyHistoryChange({ kind: 'structure', from: 0, to: totalHistoryCount });
    }
    if (change || (previousCursor !== undefined && cursor !== previousCursor)) {
      for (const wake of checkpointObservers) wake();
    }
    return change;
  };

  const reloadBranch = async (
    options: { readonly publish?: boolean; readonly preserveDispatchMembership?: boolean } = {}
  ) => {
    const next =
      reloadPromise ??
      (async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await performBranchReload(options.preserveDispatchMembership === true);
          } catch (error) {
            if (
              attempt >= 2 ||
              !(error instanceof Error) ||
              !('code' in error) ||
              error.code !== 'stale'
            )
              throw error;
          }
        }
      })();
    reloadPromise = next;
    try {
      const change = await next;
      if (change && options.publish) recordChange(change);
      return change;
    } finally {
      if (reloadPromise === next) reloadPromise = undefined;
    }
  };

  await reloadBranch();

  let commitSubscriptionArmed = false;
  let watchedStream: string | undefined;
  let unsubscribeCommits = () => {};
  let pendingCommitHint:
    | { stream: string; cursor: bigint | null; indexChange: boolean }
    | undefined;
  let commitRefreshQueued = false;
  const queueCommitRefresh = () => {
    if (commitRefreshQueued || !pendingCommitHint || closing || disposed) return;
    commitRefreshQueued = true;
    const next = writeSerial.then(async () => {
      const hint = pendingCommitHint;
      pendingCommitHint = undefined;
      if (!hint || disposed || closing || watchedStream !== hint.stream) return;
      const generationChanged = hint.indexChange && (await historyGeneration.resolve());
      const before = publication.current();
      if (
        !generationChanged &&
        hint.cursor !== null &&
        before &&
        BigInt(before.cursor) >= hint.cursor &&
        !needsRefresh
      )
        return;
      await reloadBranch();
      needsRefresh = false;
      const after = publication.current();
      const completeHint =
        before &&
        after?.scope === before.scope &&
        after.historyRevision === before.historyRevision + 1
          ? after.change
          : undefined;
      notifyHistoryChange(completeHint ?? { kind: 'structure', from: 0, to: totalHistoryCount });
      for (const wake of checkpointObservers) wake();
      if (pendingModelSummary) {
        await syncModelSummary?.();
        pendingModelSummary = false;
      }
    });
    const settled = next.catch((error) => {
      needsRefresh = true;
      for (const wake of checkpointObservers) wake();
      console.error(`Roost session history refresh failed for ${viewId}`, error);
    });
    writeSerial = settled;
    void settled.then(() => {
      commitRefreshQueued = false;
      if (!closing && !disposed) queueCommitRefresh();
    });
  };
  refreshCommitSubscription = () => {
    if (!commitSubscriptionArmed || closing || disposed) return;
    const stream = historyGeneration.observationStream;
    if (watchedStream === stream) return;
    unsubscribeCommits();
    pendingCommitHint = undefined;
    watchedStream = stream;
    unsubscribeCommits = lease.client.onChanges(
      stream,
      (cursor, indexChange) => {
        if (disposed || closing || watchedStream !== stream) return;
        if (!remotePeerWrite) sessionDoc.onRoostHistoryCommit?.(stream);
        if (!pendingCommitHint) pendingCommitHint = { stream, cursor, indexChange };
        else {
          pendingCommitHint.indexChange ||= indexChange;
          pendingCommitHint.cursor =
            pendingCommitHint.cursor === null || cursor === null
              ? null
              : pendingCommitHint.cursor > cursor
                ? pendingCommitHint.cursor
                : cursor;
        }
        queueCommitRefresh();
      },
      { indexKeys: historyGeneration.observationIndexKeys }
    );
  };

  const readyTurn = (turn: SessionEntry): Extract<SessionTurnRead, { state: 'ready' }> => ({
    state: 'ready',
    turn: clone(turn) as SessionTurn,
  });
  const staleRead = () =>
    Object.assign(new Error(`Roost history for ${viewId} changed during a read`), {
      code: 'stale',
    });
  const publishedNativeCursor = async (): Promise<bigint> => {
    const cursor = await roostHistory.observedEventCursor();
    const published = await publication.read();
    if (
      published?.cursor !== cursor.toString() ||
      knownCursor !== cursor ||
      published.historyCount !== totalHistoryCount
    ) {
      if (operationCursor === undefined) {
        needsRefresh = true;
        recordChange({ kind: 'structure', from: 0, to: totalHistoryCount });
      }
      throw staleRead();
    }
    return cursor;
  };
  const readStable = async <T>(read: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      await historyGeneration.resolve();
      if (needsRefresh || reloadPromise || windowHistory !== historyGeneration.history) {
        await reloadBranch({ publish: true });
        needsRefresh = false;
      }
      const generation = readGeneration;
      try {
        const result = await read();
        if (disposed) throw new Error('Roost session backend is disposed');
        if (generation !== readGeneration) throw staleRead();
        return result;
      } catch (error) {
        const stale =
          generation !== readGeneration ||
          (error instanceof Error && 'code' in error && error.code === 'stale');
        if (stale) dispatchIndex().forget();
        if (disposed || !stale || attempt >= 2) throw error;
      }
    }
  };
  const readCompleteEntries = (): Promise<SessionEntry[]> =>
    readStable(async () => {
      if (fullEntriesCache) return fullEntriesCache.map((entry) => clone(entry));
      const generation = readGeneration;
      const cursor = await roostHistory.observedEventCursor();
      const visible = await roostHistory.readVisiblePrimaries();
      const projected = hasLegacyRustRecords
        ? (await expandPageEntries(roostHistory, visible, true, cursor)).map((row) => row.entry)
        : await projectVisibleEntries(
            roostHistory,
            dedupeVisibleEntries(visible),
            true,
            true,
            cursor
          );
      if (generation === readGeneration) fullEntriesCache = projected.map((entry) => clone(entry));
      return projected.map((entry) => clone(entry));
    });
  const readCertifiedGoal = async (cursor: bigint, count: number) => {
    let latest =
      operationCursor === undefined && cursor === knownCursor ? goalProjection : undefined;
    if (latest === undefined)
      latest = await readGoalProjection(historyHost, cursor, count).catch(() => undefined);
    return latest;
  };
  const readGoalAtInspection: InspectionQuery<RoostGoalProjection> = async (
    index,
    checkpoint,
    source
  ) => {
    for (let end = checkpoint.header.count; end > 0; end -= 500) {
      const rows = await index.range(checkpoint, Math.max(0, end - 500), end);
      const candidates = rows.filter((row) =>
        Boolean(projectLatestGoal([{ id: row.entry.id, items: index.inspection(row).goals }]))
      );
      const eligible = await filterLocalOwnedDispatchRows(source, candidates);
      for (const row of eligible.reverse()) {
        const latest = projectLatestGoal(await readIndexedEntries(source, [row]), row.position);
        if (latest) return latest;
      }
    }
    return null;
  };
  const rememberPageEntries = (start: number, projected: readonly SessionEntry[]): void => {
    for (const [offset, turn] of projected.entries()) {
      const position = start + offset;
      const prior = pageEntries.get(turn.id);
      if (prior) pageIdsByPosition.delete(prior.position);
      pageEntries.delete(turn.id);
      pageEntries.set(turn.id, { position, turn });
      pageIdsByPosition.set(position, turn.id);
    }
    while (pageEntries.size > pageBodyLimit) {
      const oldest = pageEntries.keys().next().value;
      if (oldest === undefined) break;
      const prior = pageEntries.get(oldest);
      if (prior) pageIdsByPosition.delete(prior.position);
      pageEntries.delete(oldest);
    }
  };

  const hydrateVisibleByTurnIds = async (
    source: NodeLodyHistory,
    turnIds: readonly Uint8Array[]
  ): Promise<VisibleMessageEntry[]> => {
    if (!turnIds.length) return [];
    const primaries = await source.readVisibleMessagesByTurnIds(turnIds);
    const byHex = new Map(primaries.map((primary) => [bytesHex(primary.turnId), primary]));
    const orderedPrimaries = turnIds
      .map((id) => byHex.get(bytesHex(id)))
      .filter((primary): primary is HistoryProjectedMessage => primary !== undefined);
    const results: VisibleMessageEntry[] = [];
    for (let start = 0; start < orderedPrimaries.length; start += 8) {
      const slice = orderedPrimaries.slice(start, start + 8);
      results.push(
        ...(await Promise.all(
          slice.map(async (primary) => ({
            primary,
            states: await source.listStateSegments(primary.turnId),
          }))
        ))
      );
    }
    return results;
  };

  const filterLocalOwnedDispatchRows = async <
    T extends { readonly segments: RoostDispatchRow['segments'] },
  >(
    source: NodeLodyHistory,
    dispatchRows: readonly T[]
  ): Promise<T[]> => {
    if (!isEncryptedExecutionSession || !dispatchRows.length) return [...dispatchRows];
    const primaryHexByRow = dispatchRows.map(
      (row) => row.segments.find((segment) => isPrimarySegmentId(segment.segmentId))?.turnId
    );
    const uniqueHex = [...new Set(primaryHexByRow.filter((id): id is string => Boolean(id)))];
    const localHex = new Set<string>();
    for (let offset = 0; offset < uniqueHex.length; offset += 256) {
      const chunk = uniqueHex
        .slice(offset, offset + 256)
        .map((id) => Uint8Array.from(Buffer.from(id, 'hex')));
      const primaries = await source.readVisibleMessagesByTurnIds(chunk);
      for (const primary of primaries) {
        if (isAuthoritativeExecutionPrimary(primary)) localHex.add(bytesHex(primary.turnId));
      }
    }
    return dispatchRows.filter((_, index) => {
      const id = primaryHexByRow[index];
      return id !== undefined && localHex.has(id);
    });
  };

  const readIndexedEntries = async (
    source: NodeLodyHistory,
    dispatchRows: readonly {
      entry: Pick<SessionDispatchEntry, 'id'>;
      segments: RoostDispatchRow['segments'];
    }[]
  ): Promise<SessionEntry[]> => {
    if (!dispatchRows.length) return [];
    const primaryTurnIds = dispatchRows.map((row) => {
      const primary = row.segments.find((segment) => isPrimarySegmentId(segment.segmentId));
      if (!primary) throw new Error('Roost indexed history is missing primary turn');
      return Uint8Array.from(Buffer.from(primary.turnId, 'hex'));
    });
    const visible = await hydrateVisibleByTurnIds(source, primaryTurnIds);
    if (visible.length !== dispatchRows.length)
      throw new Error('Roost indexed history is incomplete');
    const projected = await projectVisibleEntries(source, visible);
    if (
      projected.length !== dispatchRows.length ||
      projected.some((entry, i) => entry.id !== dispatchRows[i]?.entry.id)
    )
      throw new Error('Roost indexed logical history is incomplete');
    return projected;
  };

  const readVisibleDirectoryPage = async (
    input: Parameters<NodeLodyHistory['readVisiblePrimaryPage']>[0],
    mode: 'backward' | 'forward',
    hasPreviousCursor = false
  ): Promise<SessionHistoryDirectoryPage> => {
    const source = roostHistory,
      host = historyHost,
      generation = readGeneration;
    const cursor = await source.observedEventCursor();
    const limit = Math.min(input?.limit ?? branchPageSize, SESSION_HISTORY_READ_MAX_PAGE);
    const { page } = await readLogicalVisiblePrimaryPage(source, input, mode, limit, {
      alwaysFilterExternal: true,
    });
    const projected = await projectVisibleEntries(source, page.entries, true, true, cursor);
    await historyGeneration.resolve();
    if (
      source !== historyGeneration.history ||
      host !== historyGeneration.host ||
      generation !== readGeneration ||
      cursor !== (await source.observedEventCursor())
    ) {
      needsRefresh = true;
      throw staleRead();
    }
    return directoryPageFromVisible(page, projected, mode, hasPreviousCursor);
  };

  const readLatestDirectoryPageOnOwner = (limit: number): Promise<SessionHistoryDirectoryPage> =>
    readStable(async () => {
      if (hasLegacyRustRecords) {
        const source = roostHistory,
          host = historyHost,
          generation = readGeneration;
        const cursor = await source.observedEventCursor();
        const page = await readLegacyDirectoryPage(
          source,
          { latest: true, limit },
          'backward',
          false,
          cursor
        );
        await historyGeneration.resolve();
        if (
          source !== historyGeneration.history ||
          host !== historyGeneration.host ||
          generation !== readGeneration ||
          cursor !== (await source.observedEventCursor())
        ) {
          needsRefresh = true;
          throw staleRead();
        }
        return page;
      }
      return limit === branchPageSize && visibleWindow
        ? directoryPageFromVisible(visibleWindow, entries, 'backward')
        : readVisibleDirectoryPage({ latest: true, limit }, 'backward');
    });

  const readLatestDirectoryPage = (limit: number): Promise<SessionHistoryDirectoryPage> =>
    onOwner(() => readLatestDirectoryPageOnOwner(limit));

  const readBodyRangeOnOwner = (from: number, to: number): Promise<SessionEntry[]> =>
    readStable(async () => {
      const source = roostHistory,
        host = historyHost,
        generation = readGeneration;
      const cursor = await source.observedEventCursor();
      const start = Math.max(0, Math.min(from, totalHistoryCount)),
        end = Math.max(start, Math.min(to, totalHistoryCount));
      if (start === end) return [];
      if (
        cursor === knownCursor &&
        start >= loadedStartPosition &&
        end <= loadedStartPosition + entries.length
      ) {
        return entries
          .slice(start - loadedStartPosition, end - loadedStartPosition)
          .map((entry) => clone(entry));
      }
      if (hasLegacyRustRecords) {
        const result = (await readLegacySlice(source, start, end, cursor)).map((row) =>
          clone(row.entry)
        );
        rememberPageEntries(start, result);
        return result;
      }
      const index = dispatchIndex();
      const checkpoint = await index.checkpoint(cursor, totalHistoryCount);
      const result: SessionEntry[] = [];
      let useIndex = Boolean(checkpoint);
      for (let position = start; position < end; position += 500) {
        const stop = Math.min(end, position + 500);
        let selected: SessionEntry[] | undefined;
        if (useIndex && checkpoint) {
          try {
            selected = await readIndexedEntries(
              source,
              await index.range(checkpoint, position, stop)
            );
          } catch (error) {
            if (
              !(error instanceof z.ZodError) &&
              !(error instanceof SyntaxError) &&
              !(error instanceof RoostDispatchIndexCorrupt)
            )
              throw error;
            index.forget();
            useIndex = false;
          }
        }
        if (!selected) {
          const rawAll = await source.readVisiblePrimaries();
          const all = dedupeVisibleEntries(rawAll);
          if (all.length !== totalHistoryCount) {
            if (source === historyGeneration.history && host === historyGeneration.host) {
              const rawIndexCount = await source.countVisiblePrimaries();
              if (cursor === (await source.observedEventCursor())) {
                const confirmedComplete =
                  rawAll.length === rawIndexCount ||
                  ((await countLogicalVisiblePrimaries(source)).logicalCount === all.length &&
                    cursor === (await source.observedEventCursor()));
                if (confirmedComplete) {
                  dedupedCursorCount = { host, cursor, count: all.length };
                  knownExcludedPrimaryCount = {
                    host,
                    excluded: Math.max(0, rawIndexCount - all.length),
                  };
                }
              }
            }
            needsRefresh = true;
            throw staleRead();
          }
          selected = await projectVisibleEntries(source, all.slice(position, stop), false, false);
        }
        result.push(...selected);
      }
      if (useIndex && checkpoint) await index.validate(checkpoint);
      await historyGeneration.resolve();
      if (
        source !== historyGeneration.history ||
        host !== historyGeneration.host ||
        generation !== readGeneration ||
        cursor !== (await source.observedEventCursor())
      ) {
        needsRefresh = true;
        throw staleRead();
      }
      rememberPageEntries(start, result);
      return result;
    });

  const readBodyRange = (from: number, to: number) => onOwner(() => readBodyRangeOnOwner(from, to));

  const getHistoryPublication = (signal?: AbortSignal) =>
    readStable(async () => {
      signal?.throwIfAborted();
      const cursor = await publishedNativeCursor();
      const head = publication.current();
      if (head?.cursor !== cursor.toString()) throw staleRead();
      return {
        checkpoint: await historyChanges.checkpoint(cursor, signal),
        historyRevision: head.historyRevision,
        historyCount: head.historyCount,
        historyChange:
          head.change === null
            ? null
            : head.change.kind === 'changed'
              ? { kind: 'changed' as const, ids: [...head.change.businessIds] }
              : {
                  kind: 'structure' as const,
                  from: head.change.from ?? 0,
                  to: Math.max(head.change.from ?? 0, head.change.to ?? head.historyCount),
                },
      };
    });

  const withHistoryPatches = async (
    changes: SessionHistoryChanges,
    checkpoint: string,
    through: bigint,
    signal?: AbortSignal
  ): Promise<SessionHistoryChanges> => {
    if (
      changes.state !== 'ready' ||
      changes.from !== undefined ||
      changes.structure ||
      !changes.ids.length
    )
      return changes;
    const win = currentWindow();
    for (const item of win.entries) {
      signal?.throwIfAborted();
      if (
        !item.primary.sealed &&
        changes.ids.includes(item.primary.businessId) &&
        effectiveStatesForEntry(item).length > 0
      )
        return changes;
    }
    const patches = await readRoostHistoryPatches(
      historyHost,
      windowPrimaries(),
      changes,
      checkpoint,
      through
    );
    return patches ? { ...changes, patches } : changes;
  };

  const readBodyTurns = (turnIds: readonly string[]) =>
    readStable(async () => {
      const result = new Map<string, ReturnType<typeof readyTurn>>();
      if (!turnIds.length) return result;
      const source = roostHistory,
        host = historyHost,
        generation = readGeneration;
      const cursor = await source.observedEventCursor();
      const uncached: string[] = [];
      for (const turnId of turnIds) {
        const position = positionById.get(turnId);
        const cached = position === undefined ? pageEntries.get(turnId)?.turn : entries[position];
        if (cached && cursor === knownCursor) result.set(turnId, readyTurn(cached));
        else uncached.push(turnId);
      }
      if (!uncached.length) return result;
      if (hasLegacyRustRecords) {
        for (const businessId of uncached) {
          const found = await readLegacyTurnById(source, businessId, cursor);
          if (found) result.set(businessId, readyTurn(found.entry));
        }
        await historyGeneration.resolve();
        if (
          source !== historyGeneration.history ||
          host !== historyGeneration.host ||
          generation !== readGeneration ||
          cursor !== (await source.observedEventCursor())
        ) {
          needsRefresh = true;
          throw staleRead();
        }
        return result;
      }
      const idsByBusiness = new Map<string, readonly Uint8Array[]>();
      for (let offset = 0; offset < uncached.length; offset += 256) {
        const chunk = uncached.slice(offset, offset + 256);
        const found = await source.readVisiblePrimaryTurnIdsByBusinessIds(chunk);
        for (const [businessId, list] of found) {
          idsByBusiness.set(businessId, list);
        }
      }
      const preferredByBusiness = await selectPreferredPrimaryTurnIds(source, idsByBusiness);
      const selectedTurnIds: Uint8Array[] = [];
      for (const businessId of uncached) {
        const turnId = preferredByBusiness.get(businessId);
        if (turnId) selectedTurnIds.push(turnId);
      }
      const visible = await hydrateVisibleByTurnIds(source, selectedTurnIds);
      for (const entry of await projectVisibleEntries(source, visible, true, true, cursor)) {
        result.set(entry.id, readyTurn(entry));
      }
      await historyGeneration.resolve();
      if (
        source !== historyGeneration.history ||
        host !== historyGeneration.host ||
        generation !== readGeneration ||
        cursor !== (await source.observedEventCursor())
      ) {
        needsRefresh = true;
        throw staleRead();
      }
      return result;
    });

  const history: SessionHistoryReader = {
    waitForChanges: async (checkpoint, signal) => {
      if (closing || disposed || signal.aborted) throw new Error('History observer closed');
      let wake!: () => void;
      const changed = new Promise<void>((observed) => {
        wake = observed;
      });
      checkpointObservers.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      try {
        if ((await history.getCheckpoint!()) === checkpoint) await changed;
        if (closing || disposed || signal.aborted) throw new Error('History observer closed');
      } finally {
        checkpointObservers.delete(wake);
        signal.removeEventListener('abort', wake);
      }
    },
    getPublication: getHistoryPublication,
    getCheckpoint: () =>
      readStable(async () => historyChanges.checkpoint(await publishedNativeCursor())),
    readChanges: (checkpoint, options) =>
      readStable(async () => {
        const through = await publishedNativeCursor();
        const changes = await historyChanges.read(checkpoint, through);
        return options?.withPatches ? withHistoryPatches(changes, checkpoint, through) : changes;
      }),
    count: () => readStable(async () => totalHistoryCount),
    readAt: async (position) => {
      const [entry] = await readBodyRange(position, position + 1);
      return entry ? readyTurn(entry) : { state: 'missing' };
    },
    readTurn: async (turnId) => (await readBodyTurns([turnId])).get(turnId) ?? { state: 'missing' },
    readTurns: async (turnIds) => {
      const reads = await readBodyTurns(turnIds);
      return turnIds.map((id) => reads.get(id) ?? { state: 'missing' });
    },
    readRange: async (from, to) => (await readBodyRange(from, to)).map(readyTurn),
    readDirectory: (from, to) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const start = Math.max(0, Math.min(from, totalHistoryCount));
            const end = Math.max(start, Math.min(to, totalHistoryCount));
            return (await readLegacySlice(roostHistory, start, end)).map((row, offset) =>
              createRoostDirectoryRow(start + offset, row.entry, row.cursor)
            );
          }
          return inspectAtCursor(
            await roostHistory.observedEventCursor(),
            async (index, checkpoint) => {
              const start = Math.max(0, Math.min(from, checkpoint.header.count));
              const end = Math.max(start, Math.min(to, checkpoint.header.count));
              const result: SessionDirectoryRow[] = [];
              for (let position = start; position < end; position += 500) {
                for (const row of await index.range(
                  checkpoint,
                  position,
                  Math.min(end, position + 500)
                )) {
                  const fields = index.inspection(row);
                  const primarySegment = row.segments.find((s) => isPrimarySegmentId(s.segmentId));
                  result.push({
                    metadataVersion: 1,
                    position: row.position,
                    ...(primarySegment ? { cursor: primarySegment.turnId } : {}),
                    state: 'ready',
                    turnId: row.entry.id,
                    scalars: fields.scalars,
                    ...(row.entry.role === 'user' ? { inputConfig: fields.inputConfig } : {}),
                    ...(fields.itemCount !== undefined ? { itemCount: fields.itemCount } : {}),
                    ...(fields.planCount !== undefined ? { planCount: fields.planCount } : {}),
                    ...(fields.userId !== undefined ? { userId: fields.userId } : {}),
                    ...(fields.scheduleRun !== undefined
                      ? { scheduleRun: fields.scheduleRun }
                      : {}),
                  });
                }
              }
              return result;
            }
          );
        })
      ),
    readLatestDirectoryPage,
    readOlderDirectoryPage: (cursor, limit) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const source = roostHistory,
              host = historyHost,
              generation = readGeneration;
            const eventCursor = await source.observedEventCursor();
            const page = await readLegacyDirectoryPage(
              source,
              { before: cursor, limit },
              'backward',
              false,
              eventCursor
            );
            await historyGeneration.resolve();
            if (
              source !== historyGeneration.history ||
              host !== historyGeneration.host ||
              generation !== readGeneration ||
              eventCursor !== (await source.observedEventCursor())
            ) {
              needsRefresh = true;
              throw staleRead();
            }
            return page;
          }
          const before = await decodePageCursor(roostHistory, cursor);
          return readVisibleDirectoryPage({ before, limit }, 'backward');
        })
      ),
    readOldestDirectoryPage: (limit) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const source = roostHistory,
              host = historyHost,
              generation = readGeneration;
            const eventCursor = await source.observedEventCursor();
            const page = await readLegacyDirectoryPage(
              source,
              { oldest: true, limit },
              'forward',
              false,
              eventCursor
            );
            await historyGeneration.resolve();
            if (
              source !== historyGeneration.history ||
              host !== historyGeneration.host ||
              generation !== readGeneration ||
              eventCursor !== (await source.observedEventCursor())
            ) {
              needsRefresh = true;
              throw staleRead();
            }
            return page;
          }
          return readVisibleDirectoryPage({ oldest: true, limit }, 'forward', false);
        })
      ),
    readNewerDirectoryPage: (cursor, limit) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const source = roostHistory,
              host = historyHost,
              generation = readGeneration;
            const eventCursor = await source.observedEventCursor();
            const page = await readLegacyDirectoryPage(
              source,
              { after: cursor, limit },
              'forward',
              true,
              eventCursor
            );
            await historyGeneration.resolve();
            if (
              source !== historyGeneration.history ||
              host !== historyGeneration.host ||
              generation !== readGeneration ||
              eventCursor !== (await source.observedEventCursor())
            ) {
              needsRefresh = true;
              throw staleRead();
            }
            return page;
          }
          const after = await decodePageCursor(roostHistory, cursor);
          return readVisibleDirectoryPage({ after, limit }, 'forward', true);
        })
      ),
    compareTurnOrder: (leftTurnId, rightTurnId) =>
      readStable(async () => {
        if (hasLegacyRustRecords) {
          const [left, right] = await Promise.all([
            readLegacyTurnById(roostHistory, leftTurnId),
            readLegacyTurnById(roostHistory, rightTurnId),
          ]);
          if (!left || !right) return null;
          const cmp = Buffer.compare(
            Buffer.from(left.item.primary.turnId),
            Buffer.from(right.item.primary.turnId)
          );
          return cmp !== 0 ? cmp : Number(left.synthetic) - Number(right.synthetic);
        }
        const found = await roostHistory.readVisiblePrimaryTurnIdsByBusinessIds([
          leftTurnId,
          rightTurnId,
        ]);
        const selected = await selectPreferredPrimaryTurnIds(roostHistory, found);
        const left = selected.get(leftTurnId);
        const right = selected.get(rightTurnId);
        if (!left || !right) return null;
        return Buffer.compare(Buffer.from(left), Buffer.from(right));
      }),
    readAll: async () => (await readCompleteEntries()).map((entry) => clone(entry)),
    readTurnOutput: (userTurnId) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const user = await readLegacyTurnById(roostHistory, userTurnId);
            if (!user || user.entry.role !== 'user') return [];
            const candidates: SessionEntry[] = isLegacyRustPrimary(user.item.primary)
              ? (await expandPageEntries(roostHistory, [user.item])).map((row) => row.entry)
              : [
                  user.entry,
                  ...(
                    await expandPageEntries(
                      roostHistory,
                      (
                        await roostHistory.readVisiblePrimaryPage({
                          after: user.item.primary.turnId,
                          limit: 16,
                        })
                      ).entries
                    )
                  ).map((row) => row.entry),
                ];
            return selectTurnOutput(
              candidates.length,
              userTurnId,
              (position) => pickDirectoryScalars(candidates[position]!),
              (position) => candidates[position]
            );
          }
          return inspectAtCursor(
            await roostHistory.observedEventCursor(),
            async (index, checkpoint, source) => {
              const user = await index.row(userTurnId, checkpoint);
              if (!user || user.entry.role !== 'user') return [];
              const rawOutputs = isEncryptedExecutionSession
                ? await index.owners(checkpoint, 'output', userTurnId, user.position + 1)
                : await index.owners(checkpoint, 'output', userTurnId, user.position + 1, 1);
              const outputs = isEncryptedExecutionSession
                ? (await filterLocalOwnedDispatchRows(source, rawOutputs)).slice(0, 1)
                : rawOutputs;
              const rawSystems =
                user.entry.status === 'failed'
                  ? await index.owners(checkpoint, 'system', '', user.position + 1)
                  : [];
              const systems = isEncryptedExecutionSession
                ? await filterLocalOwnedDispatchRows(source, rawSystems)
                : rawSystems;
              const selected = [user, ...outputs, ...systems].sort(
                (left, right) => left.position - right.position
              );
              const bodies = new Map(
                (
                  await readIndexedEntries(
                    source,
                    selected.filter((row) => row !== user)
                  )
                ).map((entry) => [entry.id, entry])
              );
              return selectTurnOutput(
                selected.length,
                userTurnId,
                (position) => index.inspection(selected[position]!).scalars,
                (position) => bodies.get(selected[position]!.entry.id)
              );
            }
          );
        })
      ),
    observe(listener): SessionObservation {
      if (disposed) {
        return {
          initial: Promise.reject(new Error('Roost session backend is disposed')),
          unsubscribe: () => {},
        };
      }
      listeners.add(listener);
      const initialPage = readLatestDirectoryPage(branchPageSize);
      let active = true;
      return {
        initial: initialPage.then((page) => page.rows.map((row) => clone(row))),
        initialPage,
        unsubscribe: () => {
          if (!active) return;
          active = false;
          listeners.delete(listener);
        },
      };
    },
  };

  const enqueueOwner = <T>(query: () => Promise<T>): Promise<T> => {
    const next = writeSerial.then(query);
    writeSerial = next.then(
      () => {},
      () => {}
    );
    return next;
  };

  // Only a read or an uncommitted command may yield for a missing projection.
  // Never keep the history writer behind a rebuild (including a repair started
  // by a permission lookup). A retry makes a new cursor observation.
  class MissingProjection {
    readonly generation = readGeneration;
    constructor(
      readonly index: RoostDispatchIndex,
      readonly cursor: bigint
    ) {
      index.forget();
    }
  }
  let repair:
    | {
        request: MissingProjection;
        controller: AbortController;
        done: Promise<void>;
      }
    | undefined;
  const repairDispatch = (request: MissingProjection) => {
    const { index, cursor, generation } = request;
    if (closing || disposed) throw new Error('Roost session backend is disposed');
    if (generation !== readGeneration || cursor !== knownCursor || index !== dispatchIndex())
      throw staleRead();
    if (
      repair?.request.index === index &&
      repair.request.cursor === cursor &&
      repair.request.generation === generation
    )
      return repair.done;
    repair?.controller.abort(staleRead());
    const controller = new AbortController();
    const { signal } = controller;
    const done = new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      // The builder must not populate the writer's row cache after a cursor change.
      void rebuildDispatchIndex(new RoostDispatchIndex(index.host, signal), cursor).then(
        resolve,
        reject
      );
    }).finally(() => {
      if (repair?.controller === controller) repair = undefined;
    });
    repair = { request, controller, done };
    return done;
  };
  const onOwner = async <T>(query: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await enqueueOwner(query);
      } catch (error) {
        if (!(error instanceof MissingProjection)) throw error;
        if (attempt >= 3) throw staleRead();
        try {
          await repairDispatch(error);
        } catch (failure) {
          if (!(failure instanceof Error && 'code' in failure && failure.code === 'stale'))
            throw failure;
        }
      }
    }
  };

  const dispatchRow = (
    entry: SessionEntry,
    { primary }: VisibleMessageEntry,
    position: number
  ): RoostDispatchRow => ({
    position,
    entry: dispatchEntry(entry),
    inspection: inspectHistoryEntry(entry),
    segments: [
      {
        turnId: bytesHex(primary.turnId),
        segmentId: 'primary',
        ...(primary.segmentId !== 'primary' ? { physicalSegmentId: primary.segmentId } : {}),
      },
    ],
  });

  const rebuildDispatchIndex = async (index: RoostDispatchIndex, cursor: bigint) => {
    if (hasLegacyRustRecords) {
      throw new HistoryWriteError([{ path: ['history'], code: 'legacy_rust_readonly' }]);
    }
    const count = totalHistoryCount;
    const source = roostHistory;
    const host = historyHost;
    const generation = readGeneration;
    const verify = async () => {
      index.signal?.throwIfAborted();
      await validateHistoryCursor(cursor, source, host, generation);
    };
    const duplicatePrimarySentinel = Symbol('duplicate-primary');
    const pages = async function* (): AsyncGenerator<readonly RoostDispatchRow[]> {
      let page = await source.readVisiblePrimaryPage({ latest: true, limit: branchPageSize });
      let end = count;
      const seen = new Set<string>();
      for (;;) {
        if (closing || disposed) throw new Error('Roost session backend is disposed');
        if (!page.entries.length) {
          if (end !== 0) {
            if (cursor === (await source.observedEventCursor())) throw duplicatePrimarySentinel;
            throw staleRead();
          }
          break;
        }
        if (page.entries.some((item) => !isValidPrimary(item.primary))) {
          throw duplicatePrimarySentinel;
        }
        const projected = await projectVisibleEntries(source, page.entries, false, false);
        const start = end - projected.length;
        if (start < 0) throw duplicatePrimarySentinel;
        const selected = projected.map((entry, offset): RoostDispatchRow => {
          if (seen.has(entry.id)) throw duplicatePrimarySentinel;
          seen.add(entry.id);
          return dispatchRow(entry, page.entries[offset]!, start + offset);
        });
        yield selected;
        end = start;
        if (end === 0) {
          if (page.hasMore) throw duplicatePrimarySentinel;
          break;
        }
        if (!page.hasMore || !page.oldestTurnId) {
          if (cursor === (await source.observedEventCursor())) throw duplicatePrimarySentinel;
          throw staleRead();
        }
        page = await source.readVisiblePrimaryPage({
          before: page.oldestTurnId,
          limit: branchPageSize,
        });
      }
    };
    try {
      await index.rebuild(cursor, count, pages(), () => enqueueOwner(verify));
    } catch (error) {
      if (error !== duplicatePrimarySentinel) throw error;
      const rawCount = await source.countVisiblePrimaries();
      const rawPagesNewestFirst: VisibleMessageEntry[][] = [];
      let rawSeen = 0;
      let page = await source.readVisiblePrimaryPage({ latest: true, limit: branchPageSize });
      for (;;) {
        if (closing || disposed) throw new Error('Roost session backend is disposed');
        if (!page.entries.length) break;
        rawPagesNewestFirst.push([...page.entries]);
        rawSeen += page.entries.length;
        if (!page.hasMore || !page.oldestTurnId) break;
        page = await source.readVisiblePrimaryPage({
          before: page.oldestTurnId,
          limit: branchPageSize,
        });
      }
      if (cursor !== (await source.observedEventCursor())) throw staleRead();
      const rawVisible: VisibleMessageEntry[] = [];
      for (let i = rawPagesNewestFirst.length - 1; i >= 0; i -= 1) {
        rawVisible.push(...rawPagesNewestFirst[i]!);
      }
      const dedupedVisible = dedupeVisibleEntries(rawVisible);
      const projected = await projectVisibleEntries(source, dedupedVisible, false, false);
      const dedupedRows = projected.map((entry, position) =>
        dispatchRow(entry, dedupedVisible[position]!, position)
      );
      const singleStream = async function* (): AsyncGenerator<readonly RoostDispatchRow[]> {
        for (let offset = 0; offset < dedupedRows.length; offset += branchPageSize) {
          yield dedupedRows.slice(offset, offset + branchPageSize);
        }
      };
      await index.rebuild(cursor, dedupedRows.length, singleStream(), () => enqueueOwner(verify));
      await enqueueOwner(async () => {
        await verify();
        totalHistoryCount = dedupedRows.length;
        dedupedCursorCount = { host, cursor, count: dedupedRows.length };
        knownExcludedPrimaryCount = { host, excluded: Math.max(0, rawCount - dedupedRows.length) };
        if (previousRawWindowState?.host === host && previousRawWindowState.rawCount !== rawCount) {
          previousRawWindowState = undefined;
        }
        loadedStartPosition = Math.max(0, dedupedRows.length - entries.length);
        pageEntries.clear();
        pageIdsByPosition.clear();
        fullEntriesCache = undefined;
        if (
          operationCursor === undefined &&
          publication.current()?.historyCount !== dedupedRows.length
        ) {
          await publication.publish(
            cursor,
            dedupedRows.length,
            { kind: 'structure', from: 0, to: dedupedRows.length },
            []
          );
        }
      });
    }
  };

  const validateHistoryCursor = async (
    cursor: bigint,
    source: NodeLodyHistory,
    host: RoostNodeStream,
    generation: number
  ) => {
    await historyGeneration.resolve();
    if (
      source !== historyGeneration.history ||
      host !== historyGeneration.host ||
      generation !== readGeneration ||
      cursor !== (await source.observedEventCursor())
    ) {
      needsRefresh = true;
      throw staleRead();
    }
  };

  type InspectionQuery<T> = (
    index: RoostDispatchIndex,
    checkpoint: RoostDispatchCheckpoint,
    source: NodeLodyHistory
  ) => Promise<T>;
  const inspectAtCursor = async <T>(
    cursor: bigint,
    query: InspectionQuery<T>,
    options?: { dispatchOnly?: boolean; fromMembers?: (source: NodeLodyHistory) => Promise<T> }
  ): Promise<T> => {
    if (knownCursor !== cursor) await reloadBranch({ publish: true });
    const source = roostHistory,
      host = historyHost,
      generation = readGeneration;
    const index = dispatchIndex();
    let result: T;
    try {
      const checkpoint =
        options?.fromMembers && repair?.request.index === index
          ? undefined
          : await index.checkpoint(cursor, totalHistoryCount);
      if (!checkpoint || (!options?.dispatchOnly && checkpoint.header.inspectionVersion !== 2))
        throw new MissingProjection(index, cursor);
      result = await query(index, checkpoint, source);
      await index.validate(checkpoint);
    } catch (error) {
      if (options?.fromMembers) {
        // Finalization drains these notices. Read the same history directly,
        // without yielding the command to a potentially blocked repair.
        index.forget();
        result = await options.fromMembers(source);
      } else if (
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        error instanceof RoostDispatchIndexCorrupt
      ) {
        throw new MissingProjection(index, cursor);
      } else throw error;
    }
    await validateHistoryCursor(cursor, source, host, generation);
    return result;
  };
  const inspectHistory = <T>(query: InspectionQuery<T>): Promise<T> =>
    onOwner(() =>
      readStable(async () => inspectAtCursor(await roostHistory.observedEventCursor(), query))
    );
  const inspectionRows = async (
    index: RoostDispatchIndex,
    checkpoint: RoostDispatchCheckpoint,
    options?: { from?: number; to?: number }
  ) => {
    const from = Math.max(0, Math.min(options?.from ?? 0, checkpoint.header.count));
    const end = Math.max(
      from,
      Math.min(options?.to ?? checkpoint.header.count, checkpoint.header.count)
    );
    const rows: RoostDispatchRow[] = [];
    for (let start = from; start < end; start += 500)
      rows.push(...(await index.range(checkpoint, start, Math.min(end, start + 500))));
    return rows;
  };
  const inspectionToken = (rows: readonly HistoryQueryRow[]) =>
    createHash('sha256').update(jsonStringifyRoostSafe(rows)).digest('hex');
  const readGoalFromMembers = async (source: NodeLodyHistory): Promise<RoostGoalProjection> => {
    let end = totalHistoryCount;
    let before: Uint8Array | undefined;
    while (end > 0) {
      if (closing || disposed) throw new Error('Roost session backend is disposed');
      const { page } = await readLogicalVisiblePrimaryPage(
        source,
        before ? { before } : { latest: true },
        'backward',
        branchPageSize,
        { alwaysFilterExternal: true }
      );
      end -= page.entries.length;
      if (end < 0 || !page.entries.length || (end > 0 && (!page.hasMore || !page.oldestTurnId)))
        throw staleRead();
      const entries = await projectVisibleEntries(source, page.entries, false, false);
      const latest = projectAuthoritativeGoalPage(entries, end, page.entries);
      if (latest) return latest;
      before = page.oldestTurnId ?? undefined;
    }
    return null;
  };
  const readGoalDirect = async () => {
    const cursor = await roostHistory.observedEventCursor();
    if (cursor !== knownCursor) {
      needsRefresh = true;
      throw staleRead();
    }
    let latest = await readCertifiedGoal(cursor, totalHistoryCount);
    if (latest === undefined)
      latest = await inspectAtCursor(cursor, readGoalAtInspection, {
        fromMembers: readGoalFromMembers,
      });
    goalProjection = latest;
    goalCoveredStart = latest?.position ?? 0;
    return latest ? clone(latest.goal) : null;
  };
  const foldMemberHistory = async <T>(
    source: NodeLodyHistory,
    create: () => T,
    visit: (state: T, entry: SessionHistoryInput, member: VisibleMessageEntry) => void,
    excludeTurnId?: string
  ): Promise<T> => {
    const state = create();
    let page = await source.readVisiblePrimaryPage({ oldest: true, limit: branchPageSize });
    for (;;) {
      if (closing || disposed) throw new Error('Roost session backend is disposed');
      if (hasLegacyRustRecords) {
        const rows = await expandPageEntries(source, page.entries, false);
        for (const row of rows) {
          if (closing || disposed) throw new Error('Roost session backend is disposed');
          if (row.entry.id === excludeTurnId) continue;
          visit(state, row.entry, row.item);
        }
      } else {
        const keepEntries = await filterLatestVisibleEntries(source, page.entries);
        const projected = await projectVisibleEntries(source, keepEntries, false, false);
        for (const [offset, entry] of projected.entries()) {
          if (closing || disposed) throw new Error('Roost session backend is disposed');
          if (entry.id === excludeTurnId) continue;
          visit(state, entry, keepEntries[offset]!);
        }
      }
      if (!page.hasMore || !page.newestTurnId) break;
      page = await source.readVisiblePrimaryPage({
        after: page.newestTurnId,
        limit: branchPageSize,
      });
    }
    return state;
  };
  const readReplayFromMembers = async (source: NodeLodyHistory, excludeTurnId?: string) =>
    (
      await foldMemberHistory(
        source,
        () => createReplayPromptBuilder({ excludeTurnId }),
        (builder, entry) => builder.add(entry),
        excludeTurnId
      )
    ).finish();
  const readObservedHistory = <T>(read: () => Promise<T>) =>
    onOwner(() =>
      readStable(async () => {
        const source = roostHistory,
          host = historyHost,
          generation = readGeneration,
          cursor = await source.observedEventCursor();
        if (cursor !== knownCursor) {
          needsRefresh = true;
          throw staleRead();
        }
        const result = await read();
        await validateHistoryCursor(cursor, source, host, generation);
        return result;
      })
    );
  const readLatestGoal = () =>
    readObservedHistory(async () =>
      hasLegacyRustRecords
        ? clone(
            (await findLegacyFromLatest(
              roostHistory,
              (entry) => projectLatestGoal([entry])?.goal
            )) ?? null
          )
        : readGoalDirect()
    );
  const readLatestUserId = () =>
    onOwner(() =>
      readStable(async () => {
        if (hasLegacyRustRecords) {
          return findLegacyFromLatest(roostHistory, (entry) =>
            entry.role === 'user' && typeof entry.userId === 'string' && entry.userId.trim()
              ? entry.userId
              : undefined
          );
        }
        return inspectAtCursor(
          await roostHistory.observedEventCursor(),
          async (index, checkpoint) => {
            for (let end = checkpoint.header.count; end > 0; end -= 500) {
              const rows = await index.range(checkpoint, Math.max(0, end - 500), end);
              for (let position = rows.length - 1; position >= 0; position--) {
                const row = rows[position]!;
                if (row.entry.role !== 'user') continue;
                const userId = index.inspection(row).userId;
                if (userId?.trim()) return userId;
              }
            }
            return undefined;
          }
        );
      })
    );

  const readDispatch = (
    includeTurnIds: readonly string[],
    select?: SessionDispatchSelector
  ): Promise<SessionDispatchSelection> => {
    if (closing || disposed) return Promise.reject(new Error('Roost session backend is disposed'));
    const requested = [...includeTurnIds];
    return onOwner(() =>
      readStable(async () => {
        const cursor = await roostHistory.observedEventCursor();
        if (knownCursor !== cursor) await reloadBranch({ publish: true });
        if (hasLegacyRustRecords) {
          const rows = await readLegacySlice(roostHistory, 0, totalHistoryCount, cursor);
          const result = selectDispatchHistory(
            rows.map((row) => dispatchEntry(row.entry)),
            requested
          );
          const turnId = select?.(result);
          const body =
            turnId === undefined ? undefined : rows.find((row) => row.entry.id === turnId)?.entry;
          const turn =
            turnId === undefined
              ? undefined
              : body
                ? readyTurn(body)
                : { state: 'missing' as const };
          return { history: result, turnId, turn };
        }
        return inspectAtCursor(
          cursor,
          async (index, checkpoint, source) => {
            const result = await index.read(checkpoint, requested);
            const turnId = select?.(result);
            const selected = turnId === undefined ? undefined : await index.row(turnId, checkpoint);
            const [body] = selected ? await readIndexedEntries(source, [selected]) : [];
            const turn =
              turnId === undefined
                ? undefined
                : body
                  ? readyTurn(body)
                  : { state: 'missing' as const };
            return { history: result, turnId, turn };
          },
          { dispatchOnly: true }
        );
      })
    );
  };

  if (totalHistoryCount === 0) {
    if (knownCursor !== (await roostHistory.observedEventCursor())) needsRefresh = true;
    await readStable(async () => {
      if (totalHistoryCount !== 0) return;
      const cursor = await roostHistory.observedEventCursor();
      if (knownCursor !== cursor) {
        needsRefresh = true;
        throw staleRead();
      }
      if (!(await dispatchIndex().checkpoint(cursor, 0))) {
        await rebuildDispatchIndex(dispatchIndex(), cursor);
      }
    });
  }

  const { createRoostSessionData } = await import('@lody/shared/session-data');
  syncModelSummary = remotePeerWrite
    ? async () => {}
    : async () => {
        if (!latestModelTurnId && totalHistoryCount > directory.length) return;
        const position = latestModelTurnId ? positionById.get(latestModelTurnId) : undefined;
        const cached = position === undefined ? undefined : entries[position];
        const read = cached
          ? { state: 'ready' as const, turn: cached }
          : latestModelTurnId
            ? operationCursor !== undefined
              ? await readPrivateTurn(latestModelTurnId)
              : await history.readTurn(latestModelTurnId)
            : { state: 'missing' as const };
        const turn = read.state === 'ready' ? [read.turn] : [];
        await sessionDoc.setLastModel(clone(latestSessionModel(turn)));
      };
  await syncModelSummary();

  const pendingSeen = new Map<string, Promise<void>>();

  let committedGoal:
    | { host: RoostNodeStream; cursor: bigint; latest: RoostGoalProjection }
    | undefined;
  const publishCursor = async (
    commandStartCursor: bigint,
    verifyGoalCursor?: (cursor: bigint) => Promise<boolean>,
    metadataCovered?: (cursor: bigint) => boolean
  ): Promise<void> => {
    const settled = historyGeneration.settledWriteCursor();
    const cursor =
      settled !== undefined && publication.current()?.cursor === settled.toString()
        ? settled
        : await roostHistory.observedEventCursor();
    const owned = verifyGoalCursor && (await verifyGoalCursor(cursor).catch(() => false));
    if (verifyGoalCursor && !owned) {
      needsRefresh = true;
      goalProjection = undefined;
      await reloadBranch({ publish: true });
    }
    if (owned && commandPrimarySetState === 'preserved' && pendingStructuralFrom === undefined) {
      advanceNonStructuralCursor(historyHost, commandStartCursor, cursor);
    }
    const dispatch = dispatchIndex();
    const dispatchBase = dispatch.current();
    if (
      owned &&
      dispatchMembershipKnown &&
      dispatchBase &&
      BigInt(dispatchBase.header.cursor) >= commandStartCursor &&
      BigInt(dispatchBase.header.cursor) < cursor &&
      (pendingStructuralFrom === undefined || pendingStructuralFrom >= dispatchBase.header.count)
    ) {
      try {
        const plan = await dispatch.plan(dispatchBase, cursor, totalHistoryCount, [
          ...pendingDispatchUpdates.values(),
        ]);
        const added = plan.changed.filter((row) => row.position >= dispatchBase.header.count);
        if (totalHistoryCount !== dispatchBase.header.count + added.length) throw staleRead();
        await dispatch.commit(plan);
      } catch (error) {
        dispatch.forget();
        console.error(`Roost dispatch projection needs repair for ${viewId}`, error);
      }
    }
    if (goalProjection !== undefined) {
      if (
        owned &&
        !(
          committedGoal?.host === historyHost &&
          committedGoal.cursor === cursor &&
          equal(committedGoal.latest, goalProjection)
        )
      ) {
        await writeGoalProjection(historyHost, cursor, goalProjection).catch(() => {
          goalProjection = undefined;
          needsRefresh = true;
        });
      } else if (!owned) {
        goalProjection = undefined;
      }
    }
    const change = pendingChange;
    if (!owned || !metadataCovered?.(cursor))
      await historyChanges.record(
        commandStartCursor,
        cursor,
        pendingStructuralFrom === undefined
          ? undefined
          : {
              kind: 'structure',
              from: Math.min(pendingStructuralFrom, totalHistoryCount),
              to: Math.max(pendingStructuralFrom, totalHistoryCount),
              ...(pendingRemovedIds.size > 0 ? { removedIds: [...pendingRemovedIds] } : {}),
            },
        Boolean(owned),
        [...pendingChangedIds]
      );
    if (
      publication.current()?.cursor !== cursor.toString() ||
      publication.current()?.historyCount !== totalHistoryCount
    )
      await publication.publish(cursor, totalHistoryCount, change, []);
    knownCursor = cursor;
    for (const wake of checkpointObservers) wake();
    if (pendingChange === change) {
      pendingChange = undefined;
      pendingChangedIds.clear();
      pendingRemovedIds.clear();
      pendingStructuralFrom = undefined;
    }
    if (change) notifyHistoryChange(change);
    if (pendingModelSummary) {
      await syncModelSummary?.();
      pendingModelSummary = false;
    }
  };

  const withWrites = async (
    operationId: string,
    operation: () => Promise<boolean | void>,
    idempotent?: { optimistic: boolean }
  ): Promise<void> => {
    if (closing || disposed) throw new Error('Roost session backend is disposed');
    await onOwner(async () => {
      for (let attempt = 0; ; attempt += 1) {
        let evidence: ReturnType<RoostHistoryGeneration['trackWrites']> | undefined;
        let operationCompleted = false;
        try {
          pendingDispatchUpdates.clear();
          commandPrimarySetState = 'none';
          const warm = Boolean(
            idempotent?.optimistic &&
            !needsRefresh &&
            !reloadPromise &&
            windowHistory === historyGeneration.history &&
            knownCursor !== undefined &&
            publication.current()?.cursor === knownCursor.toString()
          );
          if (!warm) await historyGeneration.resolve();
          if (needsRefresh || reloadPromise || windowHistory !== historyGeneration.history) {
            await reloadBranch({ publish: true });
            needsRefresh = false;
          }
          let cursor = warm ? knownCursor! : await roostHistory.observedEventCursor();
          if (knownCursor !== undefined && knownCursor !== cursor) {
            await reloadBranch({ publish: true });
            cursor = await roostHistory.observedEventCursor();
          }
          operationCursor = cursor;
          dispatchMembershipKnown = true;
          // A projection is optional for primary writes. A repair owns its
          // incomplete marker until publication, so skip it entirely here.
          const index = dispatchIndex();
          if (repair?.request.index === index) index.forget();
          else await index.checkpoint(cursor, totalHistoryCount).catch(() => index.forget());
          evidence = historyGeneration.trackWrites(cursor);
          goalProjection =
            totalHistoryCount === 0
              ? null
              : committedGoal?.host === historyHost && committedGoal.cursor === cursor
                ? clone(committedGoal.latest)
                : await readGoalProjection(historyHost, cursor, totalHistoryCount).catch(
                    () => undefined
                  );
          const changed = await operation();
          operationCompleted = true;
          if (changed !== false || pendingChange || pendingModelSummary) {
            for (let publicationAttempt = 0; ; publicationAttempt++) {
              try {
                await publishCursor(cursor, evidence.verify, evidence.metadataCovered);
                break;
              } catch (error) {
                if (
                  !(error instanceof Error) ||
                  !('code' in error) ||
                  error.code !== 'stale' ||
                  publicationAttempt >= 2
                )
                  throw error;
                needsRefresh = true;
                goalProjection = undefined;
                await reloadBranch({ publish: true });
              }
            }
          }
          return;
        } catch (failure) {
          const committed = operationCompleted || Boolean(evidence?.hasCommitted());
          if (failure instanceof MissingProjection) {
            if (!committed) throw failure;
            failure = staleRead();
          }
          const error =
            committed && failure instanceof Error && 'code' in failure && failure.code === 'stale'
              ? Object.assign(
                  new Error('Roost history observation could not safely retry after durable work', {
                    cause: failure,
                  }),
                  { code: operationCompleted ? 'publication_stale' : 'write_stale' }
                )
              : failure;
          committedGoal = undefined;
          dispatchIndex().forget();
          operationCursor = undefined;
          needsRefresh = true;
          const stale = error instanceof Error && 'code' in error && error.code === 'stale';
          if (idempotent) idempotent.optimistic = false;
          if (!stale || attempt >= 2) {
            for (const wake of checkpointObservers) wake();
            reportRoostHistoryFailure(error, {
              stage: 'write',
              sessionId: viewId,
              operation: operationId.split(':')[0],
            });
            throw error;
          }
          await reloadBranch({ publish: true });
          needsRefresh = false;
        } finally {
          evidence?.stop();
          operationCursor = undefined;
          pendingDispatchUpdates.clear();
          commandPrimarySetState = 'none';
        }
      }
    });
  };

  const prepareTurn = (
    before: SessionHistoryInput | undefined,
    after: SessionHistoryInput
  ): SessionHistoryInput => {
    if (Object.hasOwn(after, ROOST_CLEAR_FIELDS_KEY))
      throw new HistoryWriteError([{ path: [ROOST_CLEAR_FIELDS_KEY], code: 'reserved_field' }]);
    if (before && before.id !== after.id)
      throw new HistoryWriteError([{ path: ['id'], code: 'invalid_input' }]);
    return (
      before ? prepareReplacement(before, after) : parseHistoryWrite(HistoryEntryWriteSchema, after)
    ) as SessionHistoryInput;
  };

  const rememberGoal = (
    entry: SessionHistoryInput,
    position: number | undefined,
    localOwned = true
  ): void => {
    if (isEncryptedExecutionSession && (!localOwned || entry.role === 'user')) return;
    const next = projectChangedGoal(goalProjection, entry, position, totalHistoryCount);
    goalProjection = next.latest;
    if (next.invalidated) goalCoveredStart = totalHistoryCount;
  };

  const lookupVisibleEntry = async (
    businessId: string
  ): Promise<VisibleMessageEntry | undefined> => {
    const windowEntries = visibleWindow?.entries;
    if (windowEntries) {
      for (let i = windowEntries.length - 1; i >= 0; i -= 1) {
        const item = windowEntries[i]!;
        if (item.primary.businessId === businessId) {
          if (sessionDoc.encryptedRepositoryDirectory && !isOwnedByLocal(item.primary)) {
            break;
          }
          return item;
        }
      }
    }
    const found = await roostHistory.readVisibleByBusinessId(businessId);
    return choosePreferredVisibleEntry(found);
  };

  const lookupAllVisibleEntries = async (businessId: string): Promise<VisibleMessageEntry[]> =>
    roostHistory.readVisibleByBusinessId(businessId);

  const nextStateSuffix = (states: readonly HistoryProjectedMessage[]): string | undefined => {
    const ownStates = states.filter(isOwnedByLocal);
    if (!ownStates.length) return undefined;
    const used = new Set(ownStates.map((s) => s.segmentId));
    for (let n = ownStates.length; ; n += 1) {
      const suffix = String(n);
      if (![...used].some((seg) => seg.endsWith(`:${suffix}`))) return suffix;
    }
  };

  const resolveParentsForNewTurn = async (entry: SessionHistoryInput): Promise<ParentRef[]> => {
    if (entry.role === 'assistant') {
      if (entry.userTurnId) {
        const userEntry = await lookupVisibleEntry(entry.userTurnId);
        if (userEntry?.primary.sealedHash) {
          return [
            {
              id: userEntry.primary.turnId.slice(),
              hash: userEntry.primary.sealedHash.slice(),
            },
          ];
        }
      }
      return [];
    }
    const latest = await roostHistory.latestSealedTurn();
    return latest ? [latest] : [];
  };

  const choosePrimarySegmentId = async (
    businessId: string,
    operationId: string,
    prepared: SessionHistoryInput
  ): Promise<string> => {
    const existing = await roostHistory.listSegments('message', businessId);
    const used = new Set(existing.map((seg) => seg.segmentId));
    if (!used.has('primary')) return 'primary';
    const base = `primary:${operationDigest([operationId, prepared])}`;
    if (!used.has(base)) return base;
    for (let attempt = 1; ; attempt += 1) {
      const candidate = `${base}:${attempt}`;
      if (!used.has(candidate)) return candidate;
    }
  };

  const lodyMessageBindingKey = (businessId: string, segmentId: string): Uint8Array =>
    Buffer.from(JSON.stringify(['message', businessId, segmentId]), 'utf8');

  const lodyMessageEnvelopeJson = (
    businessId: string,
    segmentId: string,
    content: unknown
  ): string =>
    encodeRoostContentText({
      lodyHistory: {
        version: '1',
        kind: 'message',
        businessId,
        segmentId,
      },
      content,
      attachments: [],
    });

  const refreshTurnProjections = async (
    changed: readonly string[],
    staged?: ReadonlyMap<
      string,
      {
        message: HistoryProjectedMessage;
        row: RoostHistorySegment;
        entry?: SessionEntry;
        states: HistoryProjectedMessage[];
      }
    >
  ): Promise<void> => {
    if (!changed.length) return;
    const ids = new Set(changed);
    for (const id of ids) {
      const cached = pageEntries.get(id);
      if (cached) pageIdsByPosition.delete(cached.position);
      pageEntries.delete(id);
    }
    fullEntriesCache = undefined;
    const win = currentWindow();
    const retainedRows = new Map(
      win.entries.map((item, index) => [item.primary, loadedSegments[index]])
    );
    const affectedEntries = win.entries.filter((item) => ids.has(item.primary.businessId));
    if (!affectedEntries.length) {
      readGeneration += 1;
      return;
    }
    const freshByHex = new Map<string, VisibleMessageEntry>();
    if (staged) {
      for (const item of affectedEntries) {
        const value = staged.get(bytesHex(item.primary.turnId));
        if (!value) throw new Error('Roost staged projection is missing');
        freshByHex.set(bytesHex(item.primary.turnId), {
          primary: value.message,
          states: value.states,
        });
      }
    } else {
      const refreshed = await hydrateVisibleByTurnIds(
        roostHistory,
        affectedEntries.map((item) => item.primary.turnId)
      );
      for (const item of refreshed) {
        freshByHex.set(bytesHex(item.primary.turnId), item);
      }
    }
    const nextWindowEntries = win.entries.map(
      (item) => freshByHex.get(bytesHex(item.primary.turnId)) ?? item
    );
    const changedVisible = affectedEntries.map((item) => {
      const fresh = freshByHex.get(bytesHex(item.primary.turnId));
      if (!fresh) throw new Error('Roost changed history is incomplete');
      return fresh;
    });
    const projected = await projectVisibleEntries(roostHistory, changedVisible, !staged);
    for (const [idx, entry] of projected.entries()) {
      const position = positionById.get(entry.id);
      if (position === undefined) throw new Error('Roost changed history has no position');
      const physical = changedVisible[idx]!.primary;
      const source = staged?.get(bytesHex(physical.turnId))?.entry;
      for (const [index, item] of (entry.items ?? []).entries())
        inheritHistoryStreamText(source?.items?.[index], item);
      entries[position] = staged ? entry : clone(entry);
      directory[position] = createRoostDirectoryRow(undefined, entry, bytesHex(physical.turnId));
    }
    visibleWindow = { ...win, entries: nextWindowEntries };
    loadedSegments = nextWindowEntries.map(
      (item) =>
        retainedRows.get(item.primary) ??
        staged?.get(bytesHex(item.primary.turnId))?.row ??
        adaptRoostProjectedMessage(item.primary)
    );
    rebuildSegmentIndexes(nextWindowEntries.map((item) => item.primary));
    readGeneration += 1;
    updateLatestSummaryTargets();
    pendingModelSummary = true;
  };

  const querySnapshot = (action?: HistoryAction) => {
    const cursor = operationCursor!;
    const notice =
      action?.kind === 'agent-warning' ||
      action?.kind === 'upsert-goal' ||
      action?.kind === 'clear-goal' ||
      (action?.kind === 'upsert-turn' &&
        action.turn.role === 'system' &&
        action.turn.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'agent_warning'
        ));
    const snapshot = (rows: RoostDispatchRow[]) => {
      const index = dispatchIndex();
      return {
        cursor,
        rows,
        query: rows.map((row) => index.inspection(row).query as HistoryQueryRow),
      };
    };
    const fromMembers = async (source: NodeLodyHistory) =>
      snapshot(
        await foldMemberHistory(
          source,
          () => [] as RoostDispatchRow[],
          (rows, entry, member) => rows.push(dispatchRow(entry, member, rows.length))
        )
      );
    return inspectAtCursor(
      cursor,
      async (index, checkpoint) => snapshot(await inspectionRows(index, checkpoint)),
      notice ? { fromMembers } : undefined
    );
  };
  const historyQueryRows = async (
    rows: readonly RoostDispatchRow[],
    index: RoostDispatchIndex,
    source: NodeLodyHistory,
    visibility?: boolean
  ): Promise<HistoryQueryRow[]> => {
    if (!visibility) return rows.map((row) => index.inspection(row).query as HistoryQueryRow);
    const checkpoint = index.current();
    if (!checkpoint) throw staleRead();
    const cached = await index
      .readTranscriptItems(checkpoint, rows)
      .catch(() => rows.map(() => undefined));
    const missing = rows.filter((_row, position) => cached[position] === undefined);
    const refreshed = new Map<string, HistoryQueryRow>();
    for (let from = 0; from < missing.length; from += 40) {
      const page = missing.slice(from, from + 40);
      const members = page.flatMap((row) =>
        row.segments.map((segment) => ({
          ...segment,
          businessId: row.entry.id,
          turnId: Buffer.from(segment.turnId, 'hex'),
        }))
      );
      const selected = await readRoostSelectedEntries(
        historyHost,
        source,
        members,
        roostTranscriptShape,
        {
          encrypted: Boolean(sessionDoc.encryptedRepositoryDirectory),
          ...(remotePeerWrite ? {} : { localOwner: lease.owner }),
        }
      );
      for (const entry of selected)
        refreshed.set(entry.id, inspectHistoryEntry(entry, true).query as HistoryQueryRow);
    }
    await index
      .rememberTranscriptItems(
        checkpoint,
        [...refreshed].map(([id, row]) => ({ id, items: row.items ?? [] }))
      )
      .catch(() => {});
    return rows.map((row, position) => {
      const query = refreshed.get(row.entry.id);
      if (query) return query;
      const items = cached[position];
      if (!items) throw staleRead();
      return { ...index.inspection(row).query, items } as HistoryQueryRow;
    });
  };
  type QuerySnapshot = Awaited<ReturnType<typeof querySnapshot>>;

  const verifyPendingAgentReceipts = async (
    receipts: readonly AgentReceiptSpec[]
  ): Promise<'pending' | 'replayed'> => {
    if (!receipts.length) return 'pending';
    let matchedCount = 0;
    for (const spec of receipts) {
      const prior = await historyGeneration.lookupOperation(spec.identity);
      if (prior === undefined) continue;
      if (!record(prior) || prior.digest !== spec.digest) {
        throw Object.assign(new Error('Agent operation identity conflict'), { code: 'conflict' });
      }
      matchedCount += 1;
    }
    if (matchedCount === 0) return 'pending';
    if (matchedCount === receipts.length) return 'replayed';
    throw staleRead();
  };

  const commitAgentReceipts = async (receipts: readonly AgentReceiptSpec[]): Promise<boolean> => {
    if (!receipts.length) return false;
    const puts = receipts.map((r) => agentReceiptPut(r.identity, r.digest));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const commit = await historyHost.writeBatch([], {
          indexPuts: puts,
          receiptChecks: puts.map(({ table, key, value }) => ({ table, key, value })),
          expectedIndexes: puts.map(({ table, key }) => ({ table, key, value: null })),
        });
        return commit.replayed?.some(Boolean) ?? false;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'conflict') {
          throw Object.assign(new Error('Agent operation identity conflict', { cause: error }), {
            code: 'conflict',
          });
        }
        if (attempt < 7 && error instanceof Error && 'code' in error && error.code === 'stale') {
          if (
            sessionDoc.encryptedRepositoryDirectory &&
            sessionDoc.verifyEncryptedUserPrimary &&
            !cachedSessionMachineId
          ) {
            const meta = await sessionDoc.getMetaState?.().catch(() => undefined);
            if (typeof meta?.machineId === 'string' && meta.machineId) {
              cachedSessionMachineId = meta.machineId;
            }
          }
          await roostHistory.catchUpIndex();
          continue;
        }
        throw error;
      }
    }
    throw staleRead();
  };

  const buildAtomicTurnEditWrites = (
    entry: SessionHistoryInput,
    visible: NonNullable<Awaited<ReturnType<typeof lookupVisibleEntry>>>
  ): Write[] => {
    const writes: Write[] = [];
    const { primary, states } = visible;
    const latestState = effectiveStatesForEntry(visible).at(-1);
    if (latestState && !latestState.sealed && isOwnedByLocal(latestState)) {
      const stateContent = createRoostMessageState(
        decodedContent(primary),
        bytesHex(primary.turnId),
        entry
      );
      const ops = roostMessageStatePatches(decodedContent(latestState), stateContent);
      if (ops.length) {
        writes.push({
          kind: 'edit',
          turnId: latestState.turnId,
          expectedNextSeq: latestState.nextSeq,
          ops,
        });
      }
    } else if (!latestState && !primary.sealed && isOwnedByLocal(primary)) {
      const ops = roostContentPatches(decodedContent(primary), entry);
      if (ops.length) {
        writes.push({
          kind: 'edit',
          turnId: primary.turnId,
          expectedNextSeq: primary.nextSeq,
          ops,
        });
      }
      if (entry.finished === true) {
        writes.push({
          kind: 'seal',
          turnId: primary.turnId,
          expectedNextSeq: primary.nextSeq + BigInt(ops.length),
        });
      }
    } else {
      const suffix = nextStateSuffix(states);
      const segmentId = stateSegmentId(primary.turnId, lease.owner, suffix);
      const stateContent = createRoostMessageState(
        decodedContent(primary),
        bytesHex(primary.turnId),
        entry
      );
      writes.push({
        kind: 'createOnce',
        key: lodyMessageBindingKey(entry.id, segmentId),
        parents: primary.sealedHash ? [{ id: primary.turnId, hash: primary.sealedHash }] : [],
        contentJson: lodyMessageEnvelopeJson(entry.id, segmentId, stateContent),
      });
    }
    return writes;
  };

  const commitAtomicAgentWrites = async (
    writes: Write[],
    receiptPuts: ReturnType<typeof agentReceiptPut>[],
    changedIds: string[],
    structuralFrom?: number
  ): Promise<void> => {
    if (!writes.length && !receiptPuts.length) return;
    const commit = await historyGeneration
      .commitPatches(writes, receiptPuts, operationCursor, changedIds, [], [], structuralFrom)
      .catch((error) => {
        if (
          receiptPuts.length &&
          error instanceof Error &&
          'code' in error &&
          error.code === 'conflict'
        )
          throw Object.assign(new Error('Agent operation identity conflict', { cause: error }), {
            code: 'conflict',
          });
        throw error;
      });
    if (commit.replayed?.some(Boolean)) throw staleRead();
    if (
      sessionDoc.encryptedRepositoryDirectory &&
      sessionDoc.verifyEncryptedUserPrimary &&
      !cachedSessionMachineId
    ) {
      const meta = await sessionDoc.getMetaState?.().catch(() => undefined);
      if (typeof meta?.machineId === 'string' && meta.machineId) {
        cachedSessionMachineId = meta.machineId;
      }
    }
    await roostHistory.catchUpIndex();
  };

  const replaceUnsealedForeignHistory = async (
    updatesById: Map<string, SessionHistoryInput>,
    appended: readonly SessionHistoryInput[],
    operationId: string,
    extra: readonly AgentReceiptSpec[]
  ): Promise<void> => {
    if (hasLegacyRustRecords) {
      throw new HistoryWriteError([{ path: ['history'], code: 'legacy_rust_readonly' }]);
    }
    if (await historyGeneration.isSyncedToCloud()) {
      throw new HistoryWriteError([{ path: ['history'], code: 'unsealed_foreign_primary' }]);
    }
    const fullBefore = await readAll();
    const fullNext = [...fullBefore.map((row) => updatesById.get(row.id) ?? row), ...appended];
    const receiptPuts = extra.map((r) => agentReceiptPut(r.identity, r.digest));
    await historyGeneration.replace(fullNext, operationId, operationCursor, {
      receipts: receiptPuts,
    });
    await reloadBranch({ publish: true });
    goalProjection = projectLatestGoal(fullNext);
    recordChange({
      kind: 'structure',
      from: 0,
      to: fullNext.length,
      ids: [...updatesById.keys(), ...appended.map((entry) => entry.id)],
    });
    pendingModelSummary = true;
  };

  const commitTurnChanges = async (
    before: readonly SessionHistoryInput[],
    nextTurns: readonly SessionHistoryInput[],
    operationId: string,
    extra: readonly AgentReceiptSpec[] = [],
    textAppends?: readonly AgentHistoryTextAppend[],
    changes?: readonly AgentHistoryMutationPath[]
  ): Promise<boolean> => {
    const oldById = new Map(before.map((entry) => [entry.id, entry]));
    const prepared = nextTurns.map((entry) => prepareTurn(oldById.get(entry.id), entry));
    const positions = new Map(
      prepared.map((entry) => {
        const position = positionById.get(entry.id);
        return [
          entry.id,
          position === undefined
            ? pageEntries.get(entry.id)?.position
            : loadedStartPosition + position,
        ];
      })
    );
    const patchWrites: Write[] = [];
    const patchReceipts: IndexPut[] = extra.map((r) => agentReceiptPut(r.identity, r.digest));
    const patchIds: string[] = [];
    const patchTargets = new Map<
      string,
      {
        visible: VisibleMessageEntry;
        primary: HistoryProjectedMessage;
        target: HistoryProjectedMessage;
        state: boolean;
        appends?: TextAppendHints;
      }
    >();
    const resolvedEntries = new Map<string, VisibleMessageEntry>();
    let canPatch = true;
    for (const entry of prepared) {
      const old = oldById.get(entry.id);
      if (!old) throw new Error('A structural history change requires creating a new turn');
      if (equal(old, entry)) continue;
      const visible = await lookupVisibleEntry(entry.id);
      if (!visible) throw new Error(`Roost turn ${entry.id} not found`);
      if (isLegacyRustPrimary(visible.primary)) {
        throw new HistoryWriteError([{ path: ['history'], code: 'legacy_rust_readonly' }]);
      }
      resolvedEntries.set(entry.id, visible);
      const { primary } = visible;
      if (sessionDoc.encryptedRepositoryDirectory) {
        const primaryRaw = decodedContent(primary);
        const isOwnPrimary = isOwnedByLocal(primary);
        if (!primary.sealed && !isOwnPrimary) {
          throw new Error(`Cannot modify unsealed foreign encrypted Roost turn ${entry.id}`);
        }
        const primaryRole = record(primaryRaw) ? primaryRaw.role : undefined;
        if (primaryRole !== entry.role) {
          throw new Error(`Cannot change Roost turn role for ${entry.id}`);
        }
        if (entry.role === 'assistant' && !isOwnPrimary) {
          throw new Error(`Cannot modify foreign encrypted assistant turn ${entry.id}`);
        }
        if (entry.role === 'user') {
          if (remotePeerWrite && !isOwnPrimary) {
            throw new Error(`Cannot modify foreign encrypted user turn ${entry.id}`);
          }
          const sanitized = sanitizeInheritedInvalidRoostFields(
            primaryRaw,
            entry as unknown as Record<string, unknown>
          );
          if (!isValidRoostDispatchScalars(sanitized)) {
            throw new Error(`Invalid Roost turn scalar fields for ${entry.id}`);
          }
          if (!preservesImmutableEncryptedUserFields(primaryRaw, sanitized)) {
            throw new Error(`Cannot modify immutable encrypted user fields for ${entry.id}`);
          }
        } else if (entry.role === 'system' && !isOwnPrimary) {
          const sanitized = sanitizeInheritedInvalidRoostFields(
            primaryRaw,
            entry as unknown as Record<string, unknown>
          );
          if (!isValidEncryptedProposalOutcomeUpdate(primaryRaw, sanitized)) {
            throw new Error(`Cannot modify immutable encrypted system fields for ${entry.id}`);
          }
        }
      }
      const latestState = effectiveStatesForEntry(visible).at(-1);
      const target = latestState ?? primary;
      if (target.sealed || !isOwnedByLocal(target)) {
        canPatch = false;
        continue;
      }
      if (!canPatch) continue;
      const fieldChanges = changes?.filter((change) => change.turnId === entry.id);
      const appends = textAppends ? coalesceAgentTextAppends(textAppends, entry.id) : undefined;
      const statePlan = latestState
        ? planRoostMessageState(
            decodedContent(primary),
            bytesHex(primary.turnId),
            decodedContent(latestState),
            old,
            entry,
            appends,
            fieldChanges
          )
        : undefined;
      const content = statePlan?.content ?? entry;
      const hints = latestState ? statePlan?.appends : appends;
      const ops = latestState
        ? roostMessageStatePatches(decodedContent(target), content, hints)
        : roostContentPatches(decodedContent(target), content, hints, fieldChanges);
      patchTargets.set(bytesHex(target.turnId), {
        visible,
        primary,
        target,
        state: Boolean(latestState),
        appends: hints,
      });
      if (ops.length) {
        patchWrites.push({
          kind: 'edit',
          turnId: target.turnId,
          expectedNextSeq: target.nextSeq,
          ops,
        });
        if (!latestState && entry.finished === true)
          patchWrites.push({
            kind: 'seal',
            turnId: target.turnId,
            expectedNextSeq: target.nextSeq + BigInt(ops.length),
          });
        patchIds.push(entry.id);
      }
    }
    if (canPatch && patchWrites.length <= 64) {
      if (!patchWrites.length && !patchReceipts.length) return false;
      const win = currentWindow();
      const generation = readGeneration;
      const staged = new Map<
        string,
        {
          message: HistoryProjectedMessage;
          row: RoostHistorySegment;
          entry?: SessionEntry;
          states: HistoryProjectedMessage[];
        }
      >();
      const seals: { key: string; turnId: Uint8Array; nextSeq: bigint; isState: boolean }[] = [];
      let stagedWrites = 0;
      for (const write of patchWrites) {
        if (write.kind === 'seal') {
          const writeTurnHex = bytesHex(write.turnId);
          const found = [...staged].find(
            ([, value]) =>
              bytesHex(value.message.turnId) === writeTurnHex ||
              value.states.some((state) => bytesHex(state.turnId) === writeTurnHex)
          );
          if (!found) break;
          const [key, value] = found;
          const stateIndex = value.states.findIndex(
            (state) => bytesHex(state.turnId) === writeTurnHex
          );
          const isState = stateIndex >= 0;
          const target = isState ? value.states[stateIndex]! : value.message;
          if (target.nextSeq !== write.expectedNextSeq) break;
          const sealed: HistoryProjectedMessage = {
            ...target,
            nextSeq: target.nextSeq + 1n,
            sealed: true,
            sealedHash: null,
          };
          const content = decodedContents.get(target);
          if (content !== undefined) decodedContents.set(sealed, content);
          staged.set(
            key,
            isState
              ? {
                  ...value,
                  states: value.states.map((state, idx) => (idx === stateIndex ? sealed : state)),
                }
              : {
                  ...value,
                  message: sealed,
                  row: { ...value.row, nextSeq: sealed.nextSeq, sealed: true },
                }
          );
          seals.push({ key, turnId: write.turnId, nextSeq: sealed.nextSeq, isState });
          stagedWrites++;
          continue;
        }
        if (write.kind !== 'edit') break;
        const plan = patchTargets.get(bytesHex(write.turnId));
        if (!plan) break;
        const index = win.entries.findIndex(
          (item) => bytesHex(item.primary.turnId) === bytesHex(plan.primary.turnId)
        );
        const winItem = win.entries[index];
        const row = loadedSegments[index];
        if (!winItem || !row || plan.target.sealed || plan.target.nextSeq !== write.expectedNextSeq)
          break;
        const content = stageRoostContent(plan.target.content, write.ops, plan.appends, 'sdk');
        const decoded = plan.state
          ? row.content
          : stageRoostContent(row.content, write.ops, plan.appends);
        if (content === undefined || decoded === undefined) break;
        const target: HistoryProjectedMessage = {
          ...plan.target,
          content,
          nextSeq: plan.target.nextSeq + BigInt(write.ops.length),
        };
        const decodedTarget = plan.state
          ? stageRoostContent(decodedContent(plan.target), write.ops, plan.appends)
          : decoded;
        if (decodedTarget === undefined) break;
        decodedContents.set(target, decodedTarget);
        const stagedPrimary = plan.state ? winItem.primary : target;
        const stagedStates = plan.state
          ? winItem.states.map((state) =>
              bytesHex(state.turnId) === bytesHex(plan.target.turnId) ? target : state
            )
          : winItem.states;
        const stagedEntry = projectVisibleEntryWithoutPermissions({
          primary: stagedPrimary,
          states: stagedStates,
        });
        const sourceEntry = prepared.find((entry) => entry.id === winItem.primary.businessId);
        for (const [itemIndex, item] of (stagedEntry.items ?? []).entries()) {
          inheritHistoryStreamText(sourceEntry?.items?.[itemIndex], item);
        }
        staged.set(bytesHex(winItem.primary.turnId), {
          message: stagedPrimary,
          row: plan.state ? row : { ...row, content: decoded, nextSeq: target.nextSeq },
          entry: stagedEntry,
          states: stagedStates,
        });
        stagedWrites++;
      }
      const stagedById = new Map<string, SessionEntry>();
      for (const value of staged.values()) {
        if (value.entry) stagedById.set(value.entry.id, value.entry);
      }
      const stagedPrepared = prepared.map((entry) => stagedById.get(entry.id) ?? entry);
      let nextGoal = goalProjection;
      for (const entry of stagedPrepared) {
        const resolved = resolvedEntries.get(entry.id);
        if (
          isEncryptedExecutionSession &&
          (entry.role === 'user' || !resolved || !isAuthoritativeExecutionPrimary(resolved.primary))
        ) {
          continue;
        }
        nextGoal = projectChangedGoal(
          nextGoal,
          entry,
          positions.get(entry.id),
          totalHistoryCount
        ).latest;
      }
      const stagedGoal = clone(nextGoal);
      const commitHost = historyGeneration.host;
      const through =
        operationCursor === undefined
          ? undefined
          : operationCursor +
            patchWrites.reduce(
              (count, write) => count + (write.kind === 'edit' ? BigInt(write.ops.length) : 1n),
              0n
            );
      const dispatch = dispatchIndex();
      const dispatchBase = dispatch.current();
      const dispatchUpdates = stagedPrepared.map((entry) => ({
        before: oldById.get(entry.id),
        after: dispatchEntry(entry),
        inspection: inspectHistoryEntry(entry),
        position: positions.get(entry.id),
      }));
      const dispatchPlan =
        dispatchBase &&
        dispatchBase.header.cursor === operationCursor?.toString() &&
        dispatchBase.header.count === totalHistoryCount &&
        through !== undefined
          ? await dispatch
              .plan(dispatchBase, through, totalHistoryCount, dispatchUpdates)
              .catch(() => {
                dispatch.forget();
                return undefined;
              })
          : undefined;
      const publicationChange =
        pendingChange?.kind === 'structure'
          ? pendingChange
          : {
              kind: 'changed' as const,
              businessIds: [...new Set([...(pendingChange?.businessIds ?? []), ...patchIds])],
            };
      const headPlan =
        through === undefined
          ? undefined
          : publication.plan(
              through,
              totalHistoryCount,
              publicationChange.kind === 'changed' && !publicationChange.businessIds.length
                ? undefined
                : publicationChange
            );
      const derived = [
        ...(stagedGoal !== undefined && through !== undefined
          ? [goalProjectionPut(through, stagedGoal)]
          : []),
        ...(headPlan ? [headPlan.put] : []),
      ];
      const dispatchPuts = dispatchPlan
        ? dispatch.derivedPuts(dispatchPlan, derived.length)
        : undefined;
      const commit = await historyGeneration
        .commitPatches(
          patchWrites,
          patchReceipts,
          operationCursor,
          patchIds,
          [...derived, ...(dispatchPuts ?? [])],
          [
            ...(dispatchPlan && dispatchPuts ? [dispatch.expected(dispatchPlan)] : []),
            ...(headPlan ? [headPlan.expected] : []),
          ]
        )
        .catch((error) => {
          if (
            patchReceipts.length &&
            error instanceof Error &&
            'code' in error &&
            error.code === 'conflict'
          )
            throw Object.assign(new Error('Agent operation identity conflict', { cause: error }), {
              code: 'conflict',
            });
          throw error;
        });
      if (commit.replayed?.some(Boolean)) throw staleRead();
      if (
        headPlan &&
        commit.derivedIndexesApplied &&
        commit.before === operationCursor &&
        commit.through === through
      )
        publication.accept(headPlan);
      if (
        dispatchPlan &&
        dispatchPuts &&
        commit.derivedIndexesApplied &&
        commit.before === operationCursor &&
        commit.through === through
      )
        dispatch.accept(dispatchPlan);
      if (
        stagedGoal !== undefined &&
        commit.derivedIndexesApplied &&
        commit.before === operationCursor &&
        commit.through === through &&
        through !== undefined
      )
        committedGoal = { host: commitHost, cursor: through, latest: stagedGoal };
      let stagedReady =
        commit.metadataAttached &&
        commit.before === operationCursor &&
        currentWindow() === win &&
        readGeneration === generation &&
        stagedWrites === patchWrites.length &&
        (![...staged.values()].some(
          (value) =>
            effectiveStatesForEntry({ primary: value.message, states: value.states }).length > 0
        ) ||
          commit.derivedIndexesApplied);
      if (stagedReady) {
        for (const seal of seals) {
          const header = await historyHost.readTurnHeader(seal.turnId);
          if (
            header.kind !== 'found' ||
            !header.turn.sealed ||
            header.turn.nextSeq !== seal.nextSeq
          ) {
            stagedReady = false;
            break;
          }
          const value = staged.get(seal.key);
          if (!value) {
            stagedReady = false;
            break;
          }
          const sealTurnHex = bytesHex(seal.turnId);
          const stateIndex = seal.isState
            ? value.states.findIndex((state) => bytesHex(state.turnId) === sealTurnHex)
            : -1;
          const target = seal.isState ? value.states[stateIndex] : value.message;
          if (!target) {
            stagedReady = false;
            break;
          }
          const sealed: HistoryProjectedMessage = {
            ...target,
            sealedHash: header.turn.sealed.slice(),
          };
          staged.set(
            seal.key,
            seal.isState
              ? {
                  ...value,
                  states: value.states.map((state, idx) => (idx === stateIndex ? sealed : state)),
                }
              : { ...value, message: sealed }
          );
        }
      }
      await refreshTurnProjections(
        patchIds,
        stagedReady && currentWindow() === win && readGeneration === generation ? staged : undefined
      );
      if (
        stagedReady &&
        commit.before === operationCursor &&
        commit.through === through &&
        through !== undefined &&
        [...staged.values()].every((value) => isValidPrimary(value.message))
      ) {
        advanceNonStructuralCursor(commitHost, commit.before, through);
      }
      markCommandPreservedPrimarySet();
      for (const update of dispatchUpdates) rememberDispatch(update);
      for (const entry of stagedPrepared) {
        const resolved = resolvedEntries.get(entry.id);
        rememberGoal(
          entry,
          positions.get(entry.id),
          !isEncryptedExecutionSession || Boolean(resolved && isOwnedByLocal(resolved.primary))
        );
      }
      if (patchIds.length) recordChange({ kind: 'changed', businessIds: patchIds });
      if (patchIds.length) pendingModelSummary = true;
      return patchIds.length > 0;
    }

    const stripContentRoot = <
      T extends {
        readonly path: readonly ({ readonly key: string } | { readonly index: bigint })[];
      },
    >(
      ops: readonly T[]
    ): T[] =>
      ops.map((op) => {
        const head = op.path[0];
        return head && 'key' in head && head.key === 'content'
          ? { ...op, path: op.path.slice(1) }
          : op;
      });

    // Multi-writer / post-seal fallback: create writer-scoped state segments or
    // apply edits turn-by-turn via NodeLodyHistory. If any modified target is an
    // unsealed foreign primary (SDK `acceptState` requires a sealed primary),
    // fall back to a generation replacement.
    const pendingEdits: {
      entry: SessionHistoryInput;
      visible: NonNullable<Awaited<ReturnType<typeof lookupVisibleEntry>>>;
    }[] = [];
    let hasUnsealedForeignPrimary = false;
    for (const entry of prepared) {
      const old = oldById.get(entry.id);
      if (!old) throw new Error('A structural history change requires creating a new turn');
      if (equal(old, entry)) continue;
      const visible = resolvedEntries.get(entry.id) ?? (await lookupVisibleEntry(entry.id));
      if (!visible) throw new Error(`Roost turn ${entry.id} not found`);
      if (!visible.primary.sealed && !isOwnedByLocal(visible.primary)) {
        hasUnsealedForeignPrimary = true;
      }
      pendingEdits.push({ entry, visible });
    }
    if ((await verifyPendingAgentReceipts(extra)) === 'replayed') return false;
    if (hasUnsealedForeignPrimary) {
      await replaceUnsealedForeignHistory(
        new Map(pendingEdits.map(({ entry }) => [entry.id, entry])),
        [],
        operationId,
        extra
      );
      return true;
    }

    const changed: string[] = [];
    if (extra.length > 0) {
      const atomicFallbackWrites: Write[] = [];
      for (const { entry, visible } of pendingEdits) {
        atomicFallbackWrites.push(...buildAtomicTurnEditWrites(entry, visible));
        changed.push(entry.id);
      }
      await commitAtomicAgentWrites(atomicFallbackWrites, patchReceipts, changed);
    } else {
      for (const { entry, visible } of pendingEdits) {
        changed.push(entry.id);
        const { primary, states } = visible;
        const latestState = effectiveStatesForEntry(visible).at(-1);
        if (latestState && !latestState.sealed && isOwnedByLocal(latestState)) {
          const stateContent = createRoostMessageState(
            decodedContent(primary),
            bytesHex(primary.turnId),
            entry
          );
          const ops = roostMessageStatePatches(decodedContent(latestState), stateContent);
          if (ops.length) {
            await roostHistory.append(
              latestState.turnId,
              latestState.nextSeq,
              stripContentRoot(ops)
            );
          }
        } else if (!latestState && !primary.sealed && isOwnedByLocal(primary)) {
          const ops = roostContentPatches(decodedContent(primary), entry);
          if (ops.length) {
            await roostHistory.append(primary.turnId, primary.nextSeq, stripContentRoot(ops));
          }
          if (entry.finished === true) {
            await roostHistory.finish(primary.turnId, primary.nextSeq + BigInt(ops.length));
          }
        } else {
          const suffix = nextStateSuffix(states);
          const stateContent = createRoostMessageState(
            decodedContent(primary),
            bytesHex(primary.turnId),
            entry
          );
          await roostHistory.acceptState({
            businessId: entry.id,
            primaryTurnId: primary.turnId,
            content: encodeRoostContent(stateContent),
            ...(suffix ? { suffix } : {}),
            parents: primary.sealedHash ? [{ id: primary.turnId, hash: primary.sealedHash }] : [],
            seal: false,
          });
        }
      }
    }
    if (!changed.length && !extra.length) return false;
    await refreshTurnProjections(changed);
    markCommandPreservedPrimarySet();
    for (const entry of prepared) {
      if (!changed.includes(entry.id)) continue;
      const pos = positionById.get(entry.id);
      let projectedEntry: SessionEntry | undefined = pos !== undefined ? entries[pos] : undefined;
      if (!projectedEntry) {
        const fresh = await lookupVisibleEntry(entry.id);
        projectedEntry = fresh ? projectVisibleEntryWithoutPermissions(fresh) : entry;
      }
      rememberDispatch({
        before: oldById.get(entry.id),
        after: dispatchEntry(projectedEntry),
        inspection: inspectHistoryEntry(projectedEntry),
        position: positions.get(entry.id),
      });
      const resolved = resolvedEntries.get(entry.id);
      rememberGoal(
        projectedEntry,
        positions.get(entry.id),
        !isEncryptedExecutionSession || Boolean(resolved && isOwnedByLocal(resolved.primary))
      );
    }
    if (changed.length) recordChange({ kind: 'changed', businessIds: changed });
    pendingModelSummary = true;
    return changed.length > 0;
  };

  const commitSparseHistory = async (
    snapshot: QuerySnapshot,
    next: readonly SessionHistoryInput[],
    bodies: ReadonlyMap<string, SessionHistoryInput>,
    operationId: string,
    extra: readonly AgentReceiptSpec[] = [],
    storedCopy = false
  ): Promise<boolean> => {
    if (snapshot.cursor !== operationCursor) throw staleRead();
    const oldById = new Map(
      snapshot.rows.map((row, index) => [row.entry.id, { row, query: snapshot.query[index]! }])
    );
    const ids = new Set<string>();
    for (const entry of next) {
      if (ids.has(entry.id))
        throw new HistoryWriteError([{ path: ['history'], code: 'duplicate_id' }]);
      ids.add(entry.id);
    }
    const isPrefix =
      next.length >= snapshot.rows.length &&
      snapshot.rows.every((row, i) => row.entry.id === next[i]?.id);
    if (isPrefix) {
      const modifiedBefore: SessionHistoryInput[] = [];
      const modifiedAfter: SessionHistoryInput[] = [];
      for (let i = 0; i < snapshot.rows.length; i += 1) {
        const entry = next[i]!;
        const old = oldById.get(entry.id)!;
        const before = bodies.get(entry.id);
        if (equal(before ?? old.query, entry)) continue;
        if (!before)
          throw new HistoryWriteError([{ path: ['history'], code: 'unselected_change' }]);
        modifiedBefore.push(before);
        modifiedAfter.push(storedCopy ? entry : prepareTurn(before, entry));
      }
      const appended = next
        .slice(snapshot.rows.length)
        .map((entry) => (storedCopy ? entry : prepareTurn(undefined, entry)));
      if (!modifiedAfter.length && !appended.length && !extra.length) return false;
      if ((await verifyPendingAgentReceipts(extra)) === 'replayed') return false;
      if (appended.length > 0) markCommandChangedPrimarySet();
      const appendedAccepted: {
        entry: SessionHistoryInput;
        turnId: Uint8Array;
        segmentId: string;
      }[] = [];
      if (extra.length > 0) {
        const atomicWrites: Write[] = [];
        const atomicChangedIds: string[] = [];
        let hasUnsealedForeignInPrefix = false;
        const resolvedModified: {
          before: SessionHistoryInput;
          entry: SessionHistoryInput;
          visible: NonNullable<Awaited<ReturnType<typeof lookupVisibleEntry>>>;
        }[] = [];
        for (let i = 0; i < modifiedAfter.length; i += 1) {
          const before = modifiedBefore[i]!;
          const entry = modifiedAfter[i]!;
          const visible = await lookupVisibleEntry(entry.id);
          if (!visible) throw new Error(`Roost turn ${entry.id} not found`);
          if (!visible.primary.sealed && !isOwnedByLocal(visible.primary)) {
            hasUnsealedForeignInPrefix = true;
          }
          resolvedModified.push({ before, entry, visible });
        }
        if (hasUnsealedForeignInPrefix) {
          await replaceUnsealedForeignHistory(
            new Map(modifiedAfter.map((entry) => [entry.id, entry])),
            appended,
            operationId,
            extra
          );
          return true;
        }
        for (const { entry, visible } of resolvedModified) {
          atomicWrites.push(...buildAtomicTurnEditWrites(entry, visible));
          atomicChangedIds.push(entry.id);
        }
        const appendedMeta: { entry: SessionHistoryInput; segmentId: string }[] = [];
        for (const entry of appended) {
          const segmentId = await choosePrimarySegmentId(entry.id, operationId, entry);
          const parents = await resolveParentsForNewTurn(entry);
          const seal = entry.role !== 'assistant' || entry.finished === true;
          const key = lodyMessageBindingKey(entry.id, segmentId);
          atomicWrites.push({
            kind: 'createOnce',
            key,
            parents,
            contentJson: lodyMessageEnvelopeJson(entry.id, segmentId, entry),
          });
          if (seal) {
            atomicWrites.push({ kind: 'sealOnce', key, expectedNextSeq: 1n });
          }
          appendedMeta.push({ entry, segmentId });
          atomicChangedIds.push(entry.id);
        }
        await commitAtomicAgentWrites(
          atomicWrites,
          extra.map((r) => agentReceiptPut(r.identity, r.digest)),
          atomicChangedIds,
          appended.length > 0 ? Math.max(0, snapshot.rows.length) : undefined
        );
        if (resolvedModified.length) {
          const modifiedIds = resolvedModified.map(({ entry }) => entry.id);
          await refreshTurnProjections(modifiedIds);
          if (appended.length === 0) markCommandPreservedPrimarySet();
          for (const { before, entry, visible } of resolvedModified) {
            const pos = positionById.get(entry.id);
            rememberDispatch({
              before,
              after: dispatchEntry(entry),
              inspection: inspectHistoryEntry(entry),
              position:
                pos === undefined ? pageEntries.get(entry.id)?.position : loadedStartPosition + pos,
            });
            rememberGoal(
              entry,
              pos === undefined ? pageEntries.get(entry.id)?.position : loadedStartPosition + pos,
              !isEncryptedExecutionSession || isOwnedByLocal(visible.primary)
            );
          }
          recordChange({ kind: 'changed', businessIds: modifiedIds });
          pendingModelSummary = true;
        }
        for (const { entry, segmentId } of appendedMeta) {
          const visible = choosePreferredVisibleEntry(
            await roostHistory.readVisibleByBusinessId(entry.id)
          );
          if (visible) {
            appendedAccepted.push({ entry, turnId: visible.primary.turnId, segmentId });
          }
        }
      } else {
        if (modifiedAfter.length) {
          await commitTurnChanges(modifiedBefore, modifiedAfter, operationId);
        }
        for (const entry of appended) {
          const segmentId = await choosePrimarySegmentId(entry.id, operationId, entry);
          const parents = await resolveParentsForNewTurn(entry);
          const seal = entry.role !== 'assistant' || entry.finished === true;
          const accepted = await roostHistory.accept(
            {
              kind: 'message',
              businessId: entry.id,
              segmentId,
              parents,
              content: encodeRoostContent(entry),
            },
            { seal }
          );
          appendedAccepted.push({ entry, turnId: accepted.turnId, segmentId });
        }
      }
      if (appendedAccepted.length) {
        const from = snapshot.rows.length;
        await reloadBranch({ publish: false, preserveDispatchMembership: true });
        for (const [offset, { entry, turnId, segmentId }] of appendedAccepted.entries()) {
          rememberDispatch({
            after: dispatchEntry(entry),
            inspection: inspectHistoryEntry(entry as SessionEntry),
            position: from + offset,
            segments: [
              {
                turnId: bytesHex(turnId),
                segmentId: 'primary',
                ...(segmentId !== 'primary' ? { physicalSegmentId: segmentId } : {}),
              },
            ],
          });
          rememberGoal(entry, from + offset);
        }
        recordChange({
          kind: 'structure',
          from: Math.min(from, totalHistoryCount),
          to: Math.max(from, totalHistoryCount),
        });
        pendingModelSummary = true;
      }
      return true;
    }

    markCommandChangedPrimarySet();

    // Check if this is an in-order subset removal (e.g. `remove-turn`), which
    // Roost 0.4.0 commits in place via `supersede` without replacing the stream.
    let orderCursor = 0;
    let isInOrderSubset = next.length < snapshot.rows.length;
    if (isInOrderSubset) {
      for (const entry of next) {
        while (
          orderCursor < snapshot.rows.length &&
          snapshot.rows[orderCursor]!.entry.id !== entry.id
        ) {
          orderCursor += 1;
        }
        if (orderCursor >= snapshot.rows.length) {
          isInOrderSubset = false;
          break;
        }
        orderCursor += 1;
      }
    }
    let hasUnsealedForeign = false;
    if (isInOrderSubset) {
      if ((await verifyPendingAgentReceipts(extra)) === 'replayed') return false;
      const keptIds = new Set(next.map((entry) => entry.id));
      const removedRows = snapshot.rows.filter((row) => !keptIds.has(row.entry.id));
      const removedPrimaries: {
        turnId: Uint8Array;
        sealed: boolean;
        nextSeq: bigint;
        owned: boolean;
      }[] = [];
      let canSupersedeAll = removedRows.length > 0;
      for (const row of removedRows) {
        const allVisible = await lookupAllVisibleEntries(row.entry.id);
        if (!allVisible.length) {
          canSupersedeAll = false;
          break;
        }
        for (const item of allVisible) {
          const primary = item.primary;
          const owned = isOwnedByLocal(primary);
          if (
            isEncryptedExecutionSession &&
            !primary.sealed &&
            !owned &&
            !isValidPrimary(primary)
          ) {
            continue;
          }
          if (!primary.sealed && !owned) {
            hasUnsealedForeign = true;
            canSupersedeAll = false;
            break;
          }
          removedPrimaries.push({
            turnId: primary.turnId,
            sealed: primary.sealed,
            nextSeq: primary.nextSeq,
            owned,
          });
        }
        if (!canSupersedeAll) break;
      }
      const modifiedBefore: SessionHistoryInput[] = [];
      const modifiedAfter: SessionHistoryInput[] = [];
      if (canSupersedeAll) {
        for (const entry of next) {
          const old = oldById.get(entry.id)!;
          const before = bodies.get(entry.id);
          if (equal(before ?? old.query, entry)) continue;
          if (!before)
            throw new HistoryWriteError([{ path: ['history'], code: 'unselected_change' }]);
          const visible = await lookupVisibleEntry(entry.id);
          if (!visible) {
            canSupersedeAll = false;
            break;
          }
          if (!visible.primary.sealed && !isOwnedByLocal(visible.primary)) {
            hasUnsealedForeign = true;
            canSupersedeAll = false;
            break;
          }
          modifiedBefore.push(before);
          modifiedAfter.push(storedCopy ? entry : prepareTurn(before, entry));
        }
      }
      if (canSupersedeAll) {
        if (modifiedAfter.length) {
          await commitTurnChanges(modifiedBefore, modifiedAfter, operationId);
        }
        for (const target of removedPrimaries) {
          if (!target.sealed && target.owned) {
            await roostHistory.finish(target.turnId, target.nextSeq);
          }
        }
        const targetTurnIds = removedPrimaries.map((target) => target.turnId);
        const supersedeOpId = `${operationId}:${operationDigest(targetTurnIds.map(bytesHex).sort())}`;
        await roostHistory.supersede({
          operationId: supersedeOpId,
          supersedes: targetTurnIds,
        });
        await commitAgentReceipts(extra);
        const firstRemovedIndex = snapshot.rows.findIndex((row) => !keptIds.has(row.entry.id));
        await reloadBranch({ publish: true });
        goalProjection = undefined;
        recordChange({
          kind: 'structure',
          from: firstRemovedIndex >= 0 ? firstRemovedIndex : 0,
          to: Math.max(snapshot.rows.length, totalHistoryCount),
          removedIds: removedRows.map((row) => row.entry.id),
        });
        pendingModelSummary = true;
        return true;
      }
    }

    // Check if this is a bounded suffix rewrite (e.g. `upsert-turn` with
    // `beforeLastUser` / `beforeTurnId`), which Roost 0.4.0 commits in place
    // via `supersedeAndAppend` without rotating the synced stream generation.
    let firstDiff = 0;
    while (
      firstDiff < snapshot.rows.length &&
      firstDiff < next.length &&
      snapshot.rows[firstDiff]!.entry.id === next[firstDiff]!.id
    ) {
      firstDiff += 1;
    }
    const removedTailRows = snapshot.rows.slice(firstDiff);
    const replacementTailRaw = next.slice(firstDiff);
    if (
      removedTailRows.length > 0 &&
      replacementTailRaw.length > 0 &&
      replacementTailRaw.length <= 64
    ) {
      if ((await verifyPendingAgentReceipts(extra)) === 'replayed') return false;
      const removedTailPrimaries: {
        turnId: Uint8Array;
        sealed: boolean;
        nextSeq: bigint;
        owned: boolean;
      }[] = [];
      let canRewriteTailInPlace = true;
      for (const row of removedTailRows) {
        const allVisible = await lookupAllVisibleEntries(row.entry.id);
        if (!allVisible.length) {
          canRewriteTailInPlace = false;
          break;
        }
        for (const item of allVisible) {
          const primary = item.primary;
          const owned = isOwnedByLocal(primary);
          if (
            isEncryptedExecutionSession &&
            !primary.sealed &&
            !owned &&
            !isValidPrimary(primary)
          ) {
            continue;
          }
          if (!primary.sealed && !owned) {
            hasUnsealedForeign = true;
            canRewriteTailInPlace = false;
            break;
          }
          removedTailPrimaries.push({
            turnId: primary.turnId,
            sealed: primary.sealed,
            nextSeq: primary.nextSeq,
            owned,
          });
        }
        if (!canRewriteTailInPlace) break;
      }
      const prefixModifiedBefore: SessionHistoryInput[] = [];
      const prefixModifiedAfter: SessionHistoryInput[] = [];
      if (canRewriteTailInPlace) {
        for (let i = 0; i < firstDiff; i += 1) {
          const entry = next[i]!;
          const old = oldById.get(entry.id)!;
          const before = bodies.get(entry.id);
          if (equal(before ?? old.query, entry)) continue;
          if (!before)
            throw new HistoryWriteError([{ path: ['history'], code: 'unselected_change' }]);
          const visible = await lookupVisibleEntry(entry.id);
          if (!visible) {
            canRewriteTailInPlace = false;
            break;
          }
          if (!visible.primary.sealed && !isOwnedByLocal(visible.primary)) {
            hasUnsealedForeign = true;
            canRewriteTailInPlace = false;
            break;
          }
          prefixModifiedBefore.push(before);
          prefixModifiedAfter.push(storedCopy ? entry : prepareTurn(before, entry));
        }
      }
      if (canRewriteTailInPlace) {
        const existingTailById = new Map(
          (await readIndexedEntries(roostHistory, removedTailRows)).map((entry) => [
            entry.id,
            entry as SessionHistoryInput,
          ])
        );
        const preparedReplacements = replacementTailRaw.map((entry) => {
          const old = oldById.get(entry.id);
          const before = bodies.get(entry.id);
          if (old && equal(before ?? old.query, entry)) {
            const full = before ?? existingTailById.get(entry.id);
            if (full) return full;
          }
          const existing = before ?? existingTailById.get(entry.id);
          if (existing && equal(existing, entry)) return existing;
          return storedCopy ? entry : prepareTurn(existing, entry);
        });
        if (prefixModifiedAfter.length) {
          await commitTurnChanges(prefixModifiedBefore, prefixModifiedAfter, operationId);
        }
        for (const target of removedTailPrimaries) {
          if (!target.sealed && target.owned) {
            await roostHistory.finish(target.turnId, target.nextSeq);
          }
        }
        let anchorParents: ParentRef[] = [];
        if (firstDiff > 0) {
          const prevRow = snapshot.rows[firstDiff - 1];
          const prevVisible = prevRow ? await lookupVisibleEntry(prevRow.entry.id) : undefined;
          if (prevVisible?.primary.sealedHash) {
            anchorParents = [
              {
                id: prevVisible.primary.turnId.slice(),
                hash: prevVisible.primary.sealedHash.slice(),
              },
            ];
          }
        }
        const replacementSpecs: {
          businessId: string;
          segmentId: string;
          parents: ParentRef[];
          content: ReturnType<typeof encodeRoostContent>;
          seal: boolean;
        }[] = [];
        for (const [idx, rep] of preparedReplacements.entries()) {
          const segmentId = await choosePrimarySegmentId(rep.id, `${operationId}:${idx}`, rep);
          replacementSpecs.push({
            businessId: rep.id,
            segmentId,
            parents: anchorParents,
            content: encodeRoostContent(rep),
            seal: rep.role !== 'assistant' || rep.finished === true,
          });
        }
        const targetTurnIds = removedTailPrimaries.map((target) => target.turnId);
        const supersedeOpId = `${operationId}:${operationDigest(targetTurnIds.map(bytesHex).sort())}`;
        await roostHistory.supersedeAndAppend({
          operationId: supersedeOpId,
          supersedes: targetTurnIds,
          replacements: replacementSpecs,
        });
        await commitAgentReceipts(extra);
        await reloadBranch({ publish: true });
        goalProjection = undefined;
        const replacedIdSet = new Set(preparedReplacements.map((rep) => rep.id));
        const removedIds = removedTailRows
          .map((row) => row.entry.id)
          .filter((id) => !replacedIdSet.has(id));
        recordChange({
          kind: 'structure',
          from: Math.min(firstDiff, totalHistoryCount),
          to: Math.max(snapshot.rows.length, totalHistoryCount),
          ids: preparedReplacements.map((rep) => rep.id),
          ...(removedIds.length ? { removedIds } : {}),
        });
        pendingModelSummary = true;
        return true;
      }
    }

    if (hasLegacyRustRecords) {
      throw new HistoryWriteError([{ path: ['history'], code: 'legacy_rust_readonly' }]);
    }
    if (hasUnsealedForeign && (await historyGeneration.isSyncedToCloud())) {
      throw new HistoryWriteError([{ path: ['history'], code: 'unsealed_foreign_primary' }]);
    }
    if (await historyGeneration.isSyncedToCloud()) {
      throw new HistoryWriteError([
        { path: ['history'], code: 'synced_generation_rotation_unsupported' },
      ]);
    }

    // Non-prefix structural change (reordering or non-supersede rewrite): replace via new generation stream.
    const fullBefore = await readAll();
    const byId = new Map(fullBefore.map((entry) => [entry.id, entry]));
    const fullNext = next.map((entry) => {
      const old = oldById.get(entry.id);
      const before = bodies.get(entry.id);
      if (old && equal(before ?? old.query, entry)) {
        const full = before ?? byId.get(entry.id);
        if (full) return full;
      }
      const existing = before ?? byId.get(entry.id);
      if (existing && equal(existing, entry)) return existing;
      return storedCopy ? entry : prepareTurn(existing, entry);
    });
    const receiptPuts = extra.map((r) => agentReceiptPut(r.identity, r.digest));
    await historyGeneration.replace(fullNext, operationId, operationCursor, {
      receipts: receiptPuts,
    });
    await reloadBranch({ publish: true });
    goalProjection = projectLatestGoal(fullNext);
    recordChange({
      kind: 'structure',
      from: 0,
      to: Math.max(snapshot.rows.length, fullNext.length),
    });
    pendingModelSummary = true;
    return true;
  };

  const updateTurn = async (
    before: SessionHistoryInput | undefined,
    after: SessionHistoryInput,
    operationId: string,
    options?: { readonly ignoreForeignDuplicate?: boolean }
  ): Promise<boolean> => {
    const prepared = prepareTurn(before, after);
    if (before) return commitTurnChanges([before], [prepared], operationId);
    if (!options?.ignoreForeignDuplicate) {
      const existing = await readPrivateTurn(prepared.id);
      if (existing.state === 'ready') {
        if (equal(existing.turn, prepared)) return false;
        throw new HistoryWriteError([{ path: ['id'], code: 'duplicate_id' }]);
      }
    }
    const segmentId = await choosePrimarySegmentId(prepared.id, operationId, prepared);
    const parents = await resolveParentsForNewTurn(prepared);
    const seal = prepared.role !== 'assistant' || prepared.finished === true;
    const accepted = await roostHistory.accept(
      {
        kind: 'message',
        businessId: prepared.id,
        segmentId,
        parents,
        content: encodeRoostContent(prepared),
      },
      { seal }
    );
    const priorCount = totalHistoryCount;
    const shadowedForeign = Boolean(options?.ignoreForeignDuplicate);
    await reloadBranch({ publish: false, preserveDispatchMembership: !shadowedForeign });
    const windowPosition = positionById.get(prepared.id);
    const resolvedPosition =
      windowPosition === undefined ? totalHistoryCount - 1 : loadedStartPosition + windowPosition;
    if (accepted.created) {
      if (!shadowedForeign) {
        rememberDispatch({
          after: dispatchEntry(prepared),
          inspection: inspectHistoryEntry(prepared as SessionEntry),
          position: resolvedPosition,
          segments: [
            {
              turnId: bytesHex(accepted.turnId),
              segmentId: 'primary',
              ...(segmentId !== 'primary' ? { physicalSegmentId: segmentId } : {}),
            },
          ],
        });
      }
      recordChange({
        kind: 'structure',
        from: shadowedForeign ? 0 : Math.min(priorCount, totalHistoryCount),
        to: Math.max(priorCount, totalHistoryCount),
      });
      pendingModelSummary = true;
    }
    rememberGoal(prepared, resolvedPosition);
    return accepted.created;
  };

  const readAll = async (): Promise<SessionHistoryInput[]> => {
    if (!isEncryptedExecutionSession) {
      const all = (await history.readAll()) as SessionHistoryInput[];
      goalProjection = projectLatestGoal(all);
      return all;
    }
    const snapshot = await readStable(async () => {
      const cursor = await roostHistory.observedEventCursor();
      const visible = dedupeVisibleEntries(await roostHistory.readVisiblePrimaries());
      const projected = await projectVisibleEntries(roostHistory, visible, true, true, cursor);
      return {
        all: projected.map((entry) => clone(entry)) as SessionHistoryInput[],
        goal: projectAuthoritativeGoalPage(projected, 0, visible),
      };
    });
    goalProjection = snapshot.goal;
    return snapshot.all;
  };

  const replaceActiveHistory = async (
    next: readonly SessionHistoryInput[],
    operationId: string,
    extra: readonly AgentReceiptSpec[] = [],
    options: { storedCopy?: boolean } = {}
  ): Promise<boolean> => {
    const current = await readAll();
    const byId = new Map(current.map((entry) => [entry.id, entry]));
    const ids = new Set<string>();
    const prepared = next.map((entry) => {
      if (ids.has(entry.id))
        throw new HistoryWriteError([{ path: ['history'], code: 'duplicate_id' }]);
      ids.add(entry.id);
      return options.storedCopy ? entry : prepareTurn(byId.get(entry.id), entry);
    });
    if (equal(current, prepared) && !extra.length) return false;
    if (
      current.length === prepared.length &&
      current.every((entry, index) => entry.id === prepared[index]?.id) &&
      prepared.filter((entry, index) => !equal(entry, current[index])).length * 2 + extra.length <=
        64
    ) {
      return commitTurnChanges(current, prepared, operationId, extra);
    }
    if (
      !extra.length &&
      prepared.length >= current.length &&
      current.every((entry, index) => equal(entry, prepared[index]))
    ) {
      const delta = prepared.slice(current.length);
      if (delta.length === 1 && !options.storedCopy) {
        const entry = delta[0]!;
        if (!(await lookupVisibleEntry(entry.id))) return updateTurn(undefined, entry, operationId);
      }
      if (delta.length > 0) {
        for (const [offset, entry] of delta.entries()) {
          const segmentId = await choosePrimarySegmentId(
            entry.id,
            `${operationId}:${offset}`,
            entry
          );
          const parents = await resolveParentsForNewTurn(entry);
          const seal =
            current.length + offset < prepared.length - 1 ||
            entry.role !== 'assistant' ||
            entry.finished === true;
          await roostHistory.accept(
            {
              kind: 'message',
              businessId: entry.id,
              segmentId,
              parents,
              content: encodeRoostContent(entry),
            },
            { seal }
          );
        }
        await reloadBranch({ publish: true });
        if (isEncryptedExecutionSession) {
          for (const [offset, entry] of delta.entries()) {
            rememberGoal(entry, current.length + offset, true);
          }
        } else {
          goalProjection = projectLatestGoal(prepared);
        }
        recordChange({ kind: 'structure', from: current.length, to: prepared.length });
        return true;
      }
    }
    if (hasLegacyRustRecords) {
      throw new HistoryWriteError([{ path: ['history'], code: 'legacy_rust_readonly' }]);
    }
    if (await historyGeneration.isSyncedToCloud()) {
      throw new HistoryWriteError([
        { path: ['history'], code: 'synced_generation_rotation_unsupported' },
      ]);
    }
    await historyGeneration.replace(prepared, operationId, operationCursor, {
      receipts: extra.map((r) => agentReceiptPut(r.identity, r.digest)),
    });
    await reloadBranch({ publish: true });
    goalProjection = projectLatestGoal(prepared);
    recordChange({ kind: 'structure', from: 0, to: Math.max(current.length, prepared.length) });
    return true;
  };

  const readPrivateTurn = async (turnId: string) => {
    const position = positionById.get(turnId);
    const cached = position === undefined ? pageEntries.get(turnId)?.turn : entries[position];
    if (cached) return { state: 'ready' as const, turn: cached };
    if (hasLegacyRustRecords) {
      const found = await readLegacyTurnById(roostHistory, turnId);
      return found ? { state: 'ready' as const, turn: found.entry } : { state: 'missing' as const };
    }
    const found = await roostHistory.readVisibleByBusinessId(turnId);
    const visible = choosePreferredVisibleEntry(found);
    if (!visible) return { state: 'missing' as const };
    const [entry] = await projectVisibleEntries(roostHistory, [visible], false);
    return entry ? { state: 'ready' as const, turn: entry } : { state: 'missing' as const };
  };

  const LOCAL_OWNED_TARGET_ACTIONS = new Set<HistoryAction['kind']>([
    'finish-assistant',
    'assistant-items',
    'assistant-file-diff',
    'assistant-token-usage',
    'operation-batch-status',
  ]);
  const LOCAL_OWNED_SWEEP_ACTIONS = new Set<HistoryAction['kind']>([
    'upsert-goal',
    'clear-goal',
    'finish-assistant',
    'assistant-file-diff',
    'operation-progress',
    'operation-completion',
    'image-backfilled',
    'file-backfilled',
  ]);

  const adoptPermissionOutcome = async (
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean> => {
    const validated = parseHistoryWrite(PermissionOutcomeSchema, outcome) as PermissionOutcome;
    let persisted = false;
    await withWrites(`adopt-permission:${requestId}`, async () => {
      let targetTurnId = options?.turnId;
      if (!targetTurnId) {
        const found = await inspectAtCursor(operationCursor!, async (index, checkpoint, source) => {
          if (isEncryptedExecutionSession) {
            const owners = await index.owners(checkpoint, 'permission', requestId);
            const localOwners = await filterLocalOwnedDispatchRows(source, owners);
            const row =
              localOwners.find(
                (candidate) => index.inspection(candidate).scalars.role === 'assistant'
              ) ?? localOwners[0];
            return row?.entry.id;
          }
          const row = (await index.owners(checkpoint, 'permission', requestId, 0, 1))[0];
          return row?.entry.id;
        });
        targetTurnId = found;
      }
      if (!targetTurnId) return false;
      const visible = await lookupVisibleEntry(targetTurnId);
      if (
        !visible ||
        (isEncryptedExecutionSession && !isAuthoritativeExecutionPrimary(visible.primary))
      ) {
        return false;
      }
      // Compare against the un-overlaid primary+state so we still persist an
      // authoritative outcome even when a client `permission_response` exists.
      const baseTurn = projectVisibleEntryWithoutPermissions(visible) as SessionHistoryInput;
      if (baseTurn.role !== 'assistant') return false;
      const draft = clone(baseTurn) as Record<string, unknown>;
      if (!applyRespondPermission(draft, requestId, validated)) return false;
      const changed = await commitTurnChanges(
        [baseTurn],
        [draft as SessionHistoryInput],
        `adopt-permission:${requestId}`
      );
      permissionCache.delete(requestId);
      persisted = changed;
      return changed;
    });
    return persisted;
  };

  const commands: SessionHistoryCommands = {
    async applyHistoryAction(action) {
      let matched = false;
      await withWrites(`action:${operationDigest(action)}`, async () => {
        if (action.kind === 'permission-request') {
          const before = await inspectAtCursor(
            operationCursor!,
            async (index, checkpoint, source) => {
              const candidateFor = (row: RoostDispatchRow) => {
                const scalars = index.inspection(row).scalars;
                return {
                  id: row.entry.id,
                  role: scalars.role,
                  finished: scalars.finished,
                  endedAt: scalars.endedAt,
                };
              };
              const rawOwners = await index.owners(
                checkpoint,
                'tool',
                action.request.toolCall.toolCallId
              );
              const owners = isEncryptedExecutionSession
                ? await filterLocalOwnedDispatchRows(source, rawOwners)
                : rawOwners;
              const selected = owners.filter((row) =>
                canAttachPermissionToEntry(candidateFor(row), action.target)
              );
              if (!selected.length && totalHistoryCount) {
                if (action.target) {
                  const candidate = await index.row(action.target.assistantEntryId, checkpoint);
                  if (candidate) {
                    const allowed = isEncryptedExecutionSession
                      ? (await filterLocalOwnedDispatchRows(source, [candidate]))[0]
                      : candidate;
                    if (allowed) {
                      const targetCandidate = candidateFor(allowed);
                      if (
                        targetCandidate.role === 'assistant' &&
                        canAttachPermissionToEntry(targetCandidate, action.target)
                      ) {
                        selected.push(allowed);
                      }
                    }
                  }
                } else {
                  for (let end = totalHistoryCount; end > 0 && !selected.length; end -= 64) {
                    const start = Math.max(0, end - 64);
                    const slice = await index.range(checkpoint, start, end);
                    const assistantRows = slice.filter(
                      (row) => index.inspection(row).scalars.role === 'assistant'
                    );
                    if (!assistantRows.length) continue;
                    const ownedAssistants = isEncryptedExecutionSession
                      ? await filterLocalOwnedDispatchRows(source, assistantRows)
                      : assistantRows;
                    const latestAssistant = ownedAssistants.at(-1);
                    if (!latestAssistant) continue;
                    if (isActivePermissionEntry(candidateFor(latestAssistant))) {
                      selected.push(latestAssistant);
                    }
                    break;
                  }
                }
              }
              return readIndexedEntries(source, selected);
            }
          );
          if (!before.length) return false;
          const result = planDomainHistoryAction(before as never, action);
          matched = result.matched;
          return commitTurnChanges(
            before,
            result.turns as SessionHistoryInput[],
            `action:${operationDigest(action)}`,
            [],
            undefined,
            result.changes
          );
        }
        const target = historyActionTarget(action);
        if (target !== undefined) {
          if (isEncryptedExecutionSession && LOCAL_OWNED_TARGET_ACTIONS.has(action.kind)) {
            const visible = await lookupVisibleEntry(target);
            if (!visible || !isAuthoritativeExecutionPrimary(visible.primary)) return false;
          }
          const selected = await readPrivateTurn(target);
          const before = selected.state === 'ready' ? [selected.turn as SessionHistoryInput] : [];
          const result = planDomainHistoryAction(before as never, action);
          matched = result.matched;
          return commitTurnChanges(
            before,
            result.turns as SessionHistoryInput[],
            `action:${operationDigest(action)}`,
            [],
            undefined,
            result.changes
          );
        }
        const snapshot = await querySnapshot(action);
        if (isEncryptedExecutionSession && LOCAL_OWNED_SWEEP_ACTIONS.has(action.kind)) {
          const localRows = await filterLocalOwnedDispatchRows(roostHistory, snapshot.rows);
          const localIdSet = new Set(localRows.map((row) => row.entry.id));
          const indexMap: number[] = [];
          const filteredQuery: HistoryQueryRow[] = [];
          for (let i = 0; i < snapshot.rows.length; i += 1) {
            if (localIdSet.has(snapshot.rows[i]!.entry.id)) {
              indexMap.push(i);
              filteredQuery.push(snapshot.query[i]!);
            }
          }
          const selectedFiltered = selectHistoryActionRows(filteredQuery, action);
          const bodyRows = selectedFiltered.map(
            (filteredIndex) => snapshot.rows[indexMap[filteredIndex]!]!
          );
          const bodies = new Map(
            (await readIndexedEntries(roostHistory, bodyRows)).map((entry) => [
              entry.id,
              entry as SessionHistoryInput,
            ])
          );
          const filteredBefore = filteredQuery.map(
            (row) => bodies.get(row.id as string) ?? (row as SessionHistoryInput)
          );
          const result = planDomainHistoryAction(filteredBefore as never, action);
          matched = result.matched;
          const filteredNext = result.turns as SessionHistoryInput[];
          if (
            filteredNext.length === filteredBefore.length &&
            filteredNext.every((entry, i) => entry.id === filteredBefore[i]?.id)
          ) {
            const changed = filteredNext.flatMap((entry, i) =>
              equal(entry, filteredBefore[i]) ? [] : [entry]
            );
            for (const entry of changed)
              if (!bodies.has(entry.id))
                throw new HistoryWriteError([{ path: ['history'], code: 'unselected_change' }]);
            return commitTurnChanges(
              changed.map((entry) => bodies.get(entry.id)!),
              changed,
              `action:${operationDigest(action)}`,
              [],
              undefined,
              result.changes
            );
          }
          const filteredNextById = new Map(filteredNext.map((entry) => [entry.id, entry]));
          const next: SessionHistoryInput[] = [];
          for (let i = 0; i < snapshot.rows.length; i += 1) {
            const row = snapshot.query[i]!;
            const id = row.id as string;
            if (!localIdSet.has(id)) {
              next.push(bodies.get(id) ?? (row as SessionHistoryInput));
            } else {
              const updated = filteredNextById.get(id);
              if (updated) next.push(updated);
            }
          }
          for (const entry of filteredNext) {
            if (!localIdSet.has(entry.id)) next.push(entry);
          }
          return commitSparseHistory(snapshot, next, bodies, `action:${operationDigest(action)}`);
        }
        const selected = selectHistoryActionRows(snapshot.query, action);
        const bodyRows = selected.map((index) => snapshot.rows[index]!);
        const bodies = new Map(
          (await readIndexedEntries(roostHistory, bodyRows)).map((entry) => [
            entry.id,
            entry as SessionHistoryInput,
          ])
        );
        const before = snapshot.query.map(
          (row) => bodies.get(row.id as string) ?? (row as SessionHistoryInput)
        );
        const result = planDomainHistoryAction(before as never, action);
        matched = result.matched;
        const next = result.turns as SessionHistoryInput[];
        if (next.length === before.length && next.every((entry, i) => entry.id === before[i]?.id)) {
          const changed = next.flatMap((entry, i) => (equal(entry, before[i]) ? [] : [entry]));
          for (const entry of changed)
            if (!bodies.has(entry.id))
              throw new HistoryWriteError([{ path: ['history'], code: 'unselected_change' }]);
          return commitTurnChanges(
            changed.map((entry) => bodies.get(entry.id)!),
            changed,
            `action:${operationDigest(action)}`,
            [],
            undefined,
            result.changes
          );
        }
        return commitSparseHistory(snapshot, next, bodies, `action:${operationDigest(action)}`);
      });
      return { matched };
    },
    async appendTurn(turn) {
      await withWrites(`append:${turn.id}`, () =>
        updateTurn(undefined, turn as SessionHistoryInput, `append:${turn.id}`)
      );
    },
    async replaceTurn(turnId, turn) {
      if (turn.id !== turnId) throw new Error(`Cannot change Roost turn id ${turnId}`);
      await withWrites(`replace:${turnId}`, async () => {
        const read = await readPrivateTurn(turnId);
        const before = read.state === 'ready' ? (read.turn as SessionHistoryInput) : undefined;
        if (!before) throw new Error(`Roost turn ${turnId} not found`);
        await updateTurn(before, turn as SessionHistoryInput, `replace:${turnId}`);
      });
    },
    async respondPermission(requestId, outcome, options) {
      const validated = parseHistoryWrite(PermissionOutcomeSchema, outcome);
      let matched = false;
      await withWrites(`permission:${requestId}`, async () => {
        const turn = await inspectAtCursor(operationCursor!, async (index, checkpoint, source) => {
          let row: RoostDispatchRow | undefined;
          if (options?.turnId) {
            const candidate = await index.row(options.turnId, checkpoint);
            if (candidate) {
              row = isEncryptedExecutionSession
                ? (await filterLocalOwnedDispatchRows(source, [candidate]))[0]
                : candidate;
            }
          } else if (isEncryptedExecutionSession) {
            const owners = await index.owners(checkpoint, 'permission', requestId);
            const localOwners = await filterLocalOwnedDispatchRows(source, owners);
            row =
              localOwners.find(
                (candidate) => index.inspection(candidate).scalars.role === 'assistant'
              ) ?? localOwners[0];
          } else {
            row = (await index.owners(checkpoint, 'permission', requestId, 0, 1))[0];
          }
          return (await readIndexedEntries(source, row ? [row] : []))[0];
        });
        if (!turn || turn.role !== 'assistant') return false;
        const request = turn.items?.find(
          (item) => item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
        );
        if (
          !request ||
          request.type !== 'tool_call' ||
          !request.permissionRequest ||
          request.permissionRequest.outcome !== undefined
        )
          return false;
        await roostHistory.respondPermission({
          requestId,
          assistantBusinessId: turn.id,
          outcome: encodeRoostContent(validated),
          parents: [],
        });
        permissionCache.delete(requestId);
        await refreshTurnProjections([turn.id]);
        markCommandPreservedPrimarySet();
        recordChange({ kind: 'changed', businessIds: [turn.id] });
        matched = true;
        return true;
      });
      return matched;
    },
    async replaceEditableTail(input): Promise<SessionEditableTailResult> {
      const operationId = `supersede:${operationDigest([input.expectedUserTurnId, input.replacement])}`;
      let result: SessionEditableTailResult | undefined,
        writeAttempted = false;
      try {
        await withWrites(operationId, async () => {
          const snapshot = await querySnapshot();
          const localGoalIds = isEncryptedExecutionSession
            ? new Set(
                (await filterLocalOwnedDispatchRows(roostHistory, snapshot.rows)).map(
                  (row) => row.entry.id
                )
              )
            : undefined;
          const stripForeignGoals = <T extends { readonly id?: unknown; readonly items?: unknown }>(
            row: T
          ): T => {
            if (!localGoalIds || (typeof row.id === 'string' && localGoalIds.has(row.id))) {
              return row;
            }
            if (!Array.isArray(row.items)) return row;
            return {
              ...row,
              items: row.items.filter(
                (item) =>
                  !(
                    item &&
                    typeof item === 'object' &&
                    (item as { type?: unknown }).type === 'goal'
                  )
              ),
            };
          };
          const boundary = planEditableTailReplacement(
            snapshot.query.map(stripForeignGoals) as never,
            input
          );
          const selected = snapshot.rows.slice(boundary.turns.length - 1);
          const bodies = new Map(
            (await readIndexedEntries(roostHistory, selected)).map((entry) => [
              entry.id,
              entry as SessionHistoryInput,
            ])
          );
          const before = snapshot.query.map(
            (row) => bodies.get(row.id as string) ?? (row as SessionHistoryInput)
          );
          const plan = planEditableTailReplacement(before.map(stripForeignGoals) as never, input);
          const next = plan.turns as SessionHistoryInput[];
          if (new Set(next.map((entry) => entry.id)).size !== next.length)
            throw new HistoryWriteError([{ path: ['history'], code: 'duplicate_id' }]);
          const start = next.length - 1;
          const removedRows = snapshot.rows.slice(start);
          const replacement = prepareTurn(undefined, input.replacement as SessionHistoryInput);

          // Pass 1: validate every target before mutating or sealing any turn.
          const resolvedTargets: {
            turnId: Uint8Array;
            sealed: boolean;
            nextSeq: bigint;
          }[] = [];
          for (const row of removedRows) {
            const allVisible = await lookupAllVisibleEntries(row.entry.id);
            if (!allVisible.length)
              throw Object.assign(new Error('Editable tail target is missing'), {
                code: 'stale_boundary',
              });
            for (const visible of allVisible) {
              if (isLegacyRustPrimary(visible.primary)) {
                throw Object.assign(new Error('Cannot modify legacy Rust history record'), {
                  code: 'stale_boundary',
                });
              }
              if (
                isEncryptedExecutionSession &&
                !visible.primary.sealed &&
                !isOwnedByLocal(visible.primary) &&
                !isValidPrimary(visible.primary)
              ) {
                continue;
              }
              if (!visible.primary.sealed && !isOwnedByLocal(visible.primary)) {
                throw Object.assign(new Error('Cannot supersede unsealed foreign turn'), {
                  code: 'stale_boundary',
                });
              }
              resolvedTargets.push({
                turnId: visible.primary.turnId.slice(),
                sealed: visible.primary.sealed,
                nextSeq: visible.primary.nextSeq,
              });
            }
          }

          let parents: ParentRef[] = [];
          if (start > 0) {
            const prevRow = snapshot.rows[start - 1];
            const prevVisible = prevRow ? await lookupVisibleEntry(prevRow.entry.id) : undefined;
            if (prevVisible?.primary.sealedHash) {
              parents = [
                {
                  id: prevVisible.primary.turnId.slice(),
                  hash: prevVisible.primary.sealedHash.slice(),
                },
              ];
            }
          }
          const supersedes = resolvedTargets.map((target) => target.turnId);
          const supersedeOpId = `${operationId}:${operationDigest(supersedes.map(bytesHex).sort())}`;
          const segmentId = await choosePrimarySegmentId(
            replacement.id,
            supersedeOpId,
            replacement
          );
          writeAttempted = true;
          for (const target of resolvedTargets) {
            if (!target.sealed) {
              await roostHistory.finish(target.turnId, target.nextSeq);
            }
          }
          await roostHistory.supersedeAndAppend({
            operationId: supersedeOpId,
            supersedes,
            replacements: [
              {
                businessId: replacement.id,
                segmentId,
                parents,
                content: encodeRoostContent(replacement),
                seal: true,
              },
            ],
          });
          await reloadBranch({ publish: true });
          goalProjection = undefined;
          goalCoveredStart = totalHistoryCount;
          const supersededIds = removedRows
            .map((row) => row.entry.id)
            .filter((id) => id !== replacement.id);
          recordChange({
            kind: 'structure',
            from: start,
            to: Math.max(snapshot.rows.length, totalHistoryCount),
            ids: [replacement.id],
            ...(supersededIds.length ? { removedIds: supersededIds } : {}),
          });
          pendingModelSummary = true;
          result = {
            status: 'accepted',
            ...(plan.previousUserTurnId ? { previousUserTurnId: plan.previousUserTurnId } : {}),
            rollback: async () => {
              throw new HistoryWriteError([{ path: ['history'], code: 'rollback_unsupported' }]);
            },
          };
          return true;
        });
      } catch (cause) {
        if (
          !writeAttempted &&
          cause instanceof Error &&
          'code' in cause &&
          ['active_goal', 'stale_boundary', 'invalid_input'].includes(String(cause.code))
        )
          return {
            status: 'rejected',
            reason: { code: cause.code as 'active_goal' | 'stale_boundary' | 'invalid_input' },
          };
        if (!writeAttempted && cause instanceof HistoryWriteError)
          return { status: 'rejected', reason: { code: 'invalid_input', issues: cause.issues } };
        return { status: 'indeterminate', cause };
      }
      return result ?? { status: 'rejected', reason: { code: 'stale_boundary' } };
    },
    async applyHistoryImport(input) {
      let appended = 0;
      let writeAttempted = false;
      try {
        await withWrites(`history-import:${input.replay.replayDigest}`, async () => {
          const cursor =
            historyGeneration.externalHistoryCursor ??
            (await sessionDoc.getExternalHistoryCursor());
          const current = await readAll();
          const external = 'externalHistory' in input ? input.externalHistory : undefined;
          const hashVersion = external
            ? resolveImportHashVersion(external, cursor)
            : input.replay.hashVersion;
          const plan = planHistoryImport(
            input,
            current,
            cursor,
            current.map((entry) => hashHistoryEntryForVersion(entry, hashVersion)),
            current.some(isSessionHistoryPendingForDispatch)
          );
          const previous = new Map(current.map((entry) => [entry.id, entry]));
          const prepared = plan.turns.map((entry) =>
            prepareTurn(previous.get(entry.id), entry as SessionHistoryInput)
          );
          const nextCursor = createImportCursor(
            input.replay.turnHashes,
            prepared,
            input.replay.hashVersion
          );
          const isPureAppend =
            prepared.length >= current.length &&
            current.every((entry, index) => equal(entry, prepared[index]));
          if (isPureAppend) {
            const delta = prepared.slice(current.length);
            if (delta.length > 0) {
              writeAttempted = true;
              for (const [offset, entry] of delta.entries()) {
                const segmentId = await choosePrimarySegmentId(
                  entry.id,
                  `history-import:${input.replay.replayDigest}:${offset}`,
                  entry
                );
                const parents = await resolveParentsForNewTurn(entry);
                const seal = entry.role !== 'assistant' || entry.finished === true;
                await roostHistory.accept(
                  {
                    kind: 'message',
                    businessId: entry.id,
                    segmentId,
                    parents,
                    content: encodeRoostContent(entry),
                  },
                  { seal }
                );
              }
            }
            appended = plan.appended;
            await reloadBranch({ publish: true });
            await sessionDoc.setExternalHistoryCursor(nextCursor);
            recordChange({
              kind: 'structure',
              from: Math.min(current.length, totalHistoryCount),
              to: Math.max(current.length, totalHistoryCount),
            });
            return true;
          }
          if (hasLegacyRustRecords) {
            throw new HistoryWriteError([{ path: ['history'], code: 'legacy_rust_readonly' }]);
          }
          if (await historyGeneration.isSyncedToCloud()) {
            throw new HistoryWriteError([
              { path: ['history'], code: 'synced_generation_rotation_unsupported' },
            ]);
          }
          writeAttempted = true;
          await historyGeneration.replace(
            prepared,
            `history-import:${input.replay.replayDigest}`,
            operationCursor,
            { externalHistoryCursor: nextCursor }
          );
          appended = plan.appended;
          await reloadBranch({ publish: true });
          await sessionDoc.setExternalHistoryCursor(nextCursor);
          recordChange({
            kind: 'structure',
            from: 0,
            to: Math.max(current.length, prepared.length),
          });
          return true;
        });
        return { status: 'accepted', appended };
      } catch (error) {
        if (writeAttempted) return { status: 'indeterminate', cause: error };
        if (error instanceof HistoryWriteError)
          return { status: 'rejected', reason: { code: 'invalid_input', issues: error.issues } };
        if (
          error instanceof Error &&
          'code' in error &&
          typeof error.code === 'string' &&
          error.code !== 'stale'
        )
          return { status: 'rejected', reason: { code: error.code } };
        return { status: 'indeterminate', cause: error };
      }
    },
  };

  const snapshots: SessionSnapshotService = {
    capture: async () => captureStoredHistory(await readAll()),
    async copyFrom(snapshot, selection) {
      const operationId = `copy:${operationDigest(selection)}`;
      await withWrites(operationId, async () => {
        const current = await readAll();
        const values = prepareStoredHistoryCopy(
          snapshot,
          selection as SessionHistoryInput[],
          current
        );
        return replaceActiveHistory([...values, ...current], operationId, [], { storedCopy: true });
      });
    },
  };

  const agentWrites: SessionAgentWrites = {
    async setTurnField(turnId, key, change) {
      await withWrites(`field:${turnId}:${String(key)}`, async () => {
        const read = await readPrivateTurn(turnId);
        const before = read.state === 'ready' ? (read.turn as SessionHistoryInput) : undefined;
        if (!before) throw new Error(`Roost turn ${turnId} not found`);
        const next = { ...before } as Record<string, unknown>;
        if (change.kind === 'clear') delete next[key];
        else next[key] = clone(change.value);
        await updateTurn(before, next as SessionHistoryInput, `field:${turnId}:${String(key)}`);
      });
    },
    markTurnSeen(turnId) {
      const promise = withWrites(`seen:${turnId}`, async () => {
        if (hasLegacyRustRecords) {
          const match = await readLegacyTurnById(roostHistory, turnId);
          if (match && (match.synthetic || isLegacyRustPrimary(match.item.primary))) return;
        }
        const read = await readPrivateTurn(turnId);
        const before = read.state === 'ready' ? (read.turn as SessionHistoryInput) : undefined;
        if (!before || markTurnSeenBlocked(before as never)) return;
        const next = { ...before } as Record<string, unknown>;
        applyMarkTurnSeen(next);
        await updateTurn(before, next as SessionHistoryInput, `seen:${turnId}`);
      });
      pendingSeen.set(turnId, promise);
      void promise.then(
        () => pendingSeen.delete(turnId),
        (error) => {
          pendingSeen.delete(turnId);
          console.error(`Roost mark seen failed for ${viewId}/${turnId}`, error);
        }
      );
      return true;
    },
    async openAssistantTurn(input) {
      await withWrites(`open:${input.turnId}`, async () => {
        const encrypted = Boolean(sessionDoc.encryptedRepositoryDirectory);
        let before: SessionHistoryInput | undefined;
        let ignoreForeignDuplicate = false;
        if (encrypted) {
          const visible = await lookupAllVisibleEntries(input.turnId);
          const localAssistant = visible
            .filter((entry) => isAssistantPrimary(entry.primary) && isOwnedByLocal(entry.primary))
            .at(-1);
          if (localAssistant) {
            const [projected] = await projectVisibleEntries(roostHistory, [localAssistant], false);
            before = projected as SessionHistoryInput | undefined;
          } else {
            ignoreForeignDuplicate = visible.length > 0;
          }
        } else {
          const read = await readPrivateTurn(input.turnId);
          before = read.state === 'ready' ? (read.turn as SessionHistoryInput) : undefined;
        }
        if (!before) {
          await updateTurn(
            undefined,
            createAssistantTurn(input) as SessionHistoryInput,
            `open:${input.turnId}`,
            { ignoreForeignDuplicate }
          );
          return;
        }
        if (before.role !== 'assistant')
          throw new Error(`Roost turn ${input.turnId} is not assistant`);
        const next = { ...before } as Record<string, unknown>;
        applyOpenAssistantTurn(next, input);
        await updateTurn(before, next as SessionHistoryInput, `open:${input.turnId}`);
      });
    },
    async applyAgentBatch(input) {
      const notifications = input.notifications ?? [];
      const contents = input.contents ?? [];
      if (!notifications.length && !contents.length) return;
      const events = [
        ...notifications.map((value) => ({ kind: 'notification' as const, value })),
        ...contents.map((value) => ({ kind: 'content' as const, value })),
      ];
      if (
        input.operationIds &&
        (input.operationIds.length !== events.length ||
          new Set(input.operationIds).size !== events.length)
      )
        throw new HistoryWriteError([{ path: ['operationIds'], code: 'invalid_input' }]);
      const identified = events.map((event, index) => ({
        ...event,
        id: input.operationIds?.[index] ?? randomBytes(16).toString('hex'),
        digest: operationDigest([event, input.targetAssistantEntryId, input.model]),
      }));
      const operationId = `agent:${operationDigest(identified.map((event) => event.id))}`;
      const idempotent = {
        optimistic: Boolean(
          historyGeneration.generationStreams.length <= 1 &&
          input.targetAssistantEntryId &&
          (positionById.has(input.targetAssistantEntryId) ||
            pageEntries.has(input.targetAssistantEntryId))
        ),
      };
      await withWrites(
        operationId,
        async () => {
          let anyChanged = false;
          for (let offset = 0; offset < identified.length; offset += 30) {
            const pending: typeof identified = [];
            const receipts: AgentReceiptSpec[] = [];
            let recovered = false;
            for (const event of identified.slice(offset, offset + 30)) {
              const identity: AgentReceiptIdentity = {
                kind: 'publication',
                businessId: viewId,
                segmentId: `agent:${operationDigest(event.id)}`,
              };
              const prior = idempotent.optimistic
                ? undefined
                : await historyGeneration.lookupOperation(identity);
              if (prior !== undefined) {
                if (!record(prior) || prior.digest !== event.digest)
                  throw new Error('Agent operation identity conflict');
                recovered = true;
                continue;
              }
              pending.push(event);
              receipts.push({ identity, digest: event.digest });
            }
            if (recovered) {
              await reloadBranch({ publish: true });
              anyChanged = true;
            }
            if (!pending.length) continue;
            const position = input.targetAssistantEntryId
              ? positionById.get(input.targetAssistantEntryId)
              : undefined;
            const cached =
              position !== undefined
                ? entries[position]
                : input.targetAssistantEntryId
                  ? pageEntries.get(input.targetAssistantEntryId)?.turn
                  : undefined;
            const selected = cached
              ? { state: 'ready' as const, turn: cached }
              : input.targetAssistantEntryId
                ? await readPrivateTurn(input.targetAssistantEntryId)
                : undefined;
            let snapshot: QuerySnapshot | undefined;
            let localBatchIdSet: Set<string> | undefined;
            const bodies = new Map<string, SessionHistoryInput>();
            let before: SessionHistoryInput[];
            if (input.targetAssistantEntryId) {
              before =
                selected?.state === 'ready' && selected.turn.role === 'assistant'
                  ? [selected.turn as SessionHistoryInput]
                  : [];
              for (const entry of before) bodies.set(entry.id, entry);
            } else {
              snapshot = await querySnapshot();
              const pendingNotifications = pending.flatMap((event) =>
                event.kind === 'notification' ? [event.value] : []
              );
              const dependencies = pendingNotifications.flatMap(
                (notification) => targetLocalHistoryTargets([notification]) ?? []
              );
              const tools = new Set(dependencies.flatMap((target) => target.toolCallIds)),
                tasks = new Set(dependencies.flatMap((target) => target.taskIds));
              for (const event of pending) {
                if (event.kind === 'notification') {
                  const update = event.value.update;
                  if (
                    update.sessionUpdate === 'tool_call' ||
                    update.sessionUpdate === 'tool_call_update'
                  )
                    tools.add(update.toolCallId);
                } else {
                  if (event.value.type === 'tool_call') tools.add(event.value.toolCallId);
                  if (event.value.type === 'subagent_task') tasks.add(event.value.taskId);
                }
              }
              if (isEncryptedExecutionSession) {
                const localRows = await filterLocalOwnedDispatchRows(roostHistory, snapshot.rows);
                localBatchIdSet = new Set(localRows.map((row) => row.entry.id));
                const indexMap: number[] = [];
                const filteredQuery: HistoryQueryRow[] = [];
                for (let i = 0; i < snapshot.rows.length; i += 1) {
                  if (localBatchIdSet.has(snapshot.rows[i]!.entry.id)) {
                    indexMap.push(i);
                    filteredQuery.push(snapshot.query[i]!);
                  }
                }
                const positions = selectAgentHistoryRows(filteredQuery, {
                  toolCallIds: tools,
                  taskIds: tasks,
                  runs: dependencies.flatMap((target) => target.runs),
                });
                const selectedBodies = await readIndexedEntries(
                  roostHistory,
                  positions.map((index) => snapshot!.rows[indexMap[index]!]!)
                );
                for (const entry of selectedBodies)
                  bodies.set(entry.id, entry as SessionHistoryInput);
                before = filteredQuery.map(
                  (row) => bodies.get(row.id as string) ?? (row as SessionHistoryInput)
                );
              } else {
                const positions = selectAgentHistoryRows(snapshot.query, {
                  toolCallIds: tools,
                  taskIds: tasks,
                  runs: dependencies.flatMap((target) => target.runs),
                });
                const selectedBodies = await readIndexedEntries(
                  roostHistory,
                  positions.map((index) => snapshot!.rows[index]!)
                );
                for (const entry of selectedBodies)
                  bodies.set(entry.id, entry as SessionHistoryInput);
                before = snapshot.query.map(
                  (row) => bodies.get(row.id as string) ?? (row as SessionHistoryInput)
                );
              }
            }
            const planned = planAgentHistoryMutation(before, pending, input.model, {
              ...(input.createId ? { createId: input.createId } : {}),
              ...(input.now ? { now: input.now } : {}),
              ...(input.targetAssistantEntryId
                ? { targetAssistantEntryId: input.targetAssistantEntryId }
                : {}),
              stampToolTimings: true,
              summarizeSuccessfulCommands: true,
            });
            const next = planned.history;
            if (
              next.length === before.length &&
              next.every((entry, index) => entry.id === before[index]?.id)
            ) {
              const changed = next.filter((entry, index) => !equal(entry, before[index]));
              for (const entry of changed)
                if (!bodies.has(entry.id))
                  throw new HistoryWriteError([{ path: ['history'], code: 'unselected_change' }]);
              await commitTurnChanges(
                changed.map((entry) => bodies.get(entry.id)!),
                changed,
                operationId,
                receipts,
                planned.textAppends,
                planned.changes
              );
            } else {
              const current = snapshot ?? (await querySnapshot());
              const replacements = new Map(next.map((entry) => [entry.id, entry]));
              let combined: SessionHistoryInput[];
              if (input.targetAssistantEntryId) {
                combined = current.query.map(
                  (row) => replacements.get(row.id as string) ?? (row as SessionHistoryInput)
                );
                for (const entry of next)
                  if (!current.rows.some((row) => row.entry.id === entry.id)) combined.push(entry);
              } else if (localBatchIdSet) {
                combined = [];
                for (let i = 0; i < current.rows.length; i += 1) {
                  const row = current.query[i]!;
                  const id = row.id as string;
                  if (!localBatchIdSet.has(id)) {
                    combined.push(bodies.get(id) ?? (row as SessionHistoryInput));
                  } else {
                    const updated = replacements.get(id);
                    if (updated) combined.push(updated);
                  }
                }
                for (const entry of next) {
                  if (!localBatchIdSet.has(entry.id)) combined.push(entry);
                }
              } else {
                combined = [...next];
              }
              await commitSparseHistory(current, combined, bodies, operationId, receipts);
            }
            anyChanged = true;
            operationCursor =
              historyGeneration.settledWriteCursor() ?? (await roostHistory.observedEventCursor());
          }
          return anyChanged;
        },
        idempotent
      );
    },
  };

  const validateUserInput = (entry: SessionTurn): SessionHistoryInput => {
    const prepared = prepareTurn(undefined, entry as SessionHistoryInput);
    if (prepared.role !== 'user' || !prepared.userId?.trim()) {
      throw new HistoryWriteError([{ path: ['role'], code: 'invalid_user_input' }]);
    }
    return prepared;
  };
  const verifyAcceptedInputActive = async (prepared: SessionTurn): Promise<boolean> => {
    const read = await history.readTurn(prepared.id);
    if (read.state === 'missing') return false;
    if (read.state !== 'ready') throw new Error('Accepted Roost input history is not readable');
    return equal(stripMutableUserTurnFields(read.turn), stripMutableUserTurnFields(prepared));
  };
  const acceptInput = async (
    entry: SessionTurn,
    dispatch = false,
    assertCurrent?: () => void
  ): Promise<SessionInputAcceptanceResult> => {
    const prepared = validateUserInput(entry);
    const operationId = `input:${prepared.id}`;
    const matchesPrepared = (content: unknown) => equal(content, prepared);
    await withWrites(
      operationId,
      async () => {
        const priorMatch = await historyGeneration.findAcceptedInput(prepared.id, matchesPrepared);
        if (priorMatch === 'conflict') {
          throw new StoreError('conflict', 'Accepted user input identity conflict');
        }
        const prior = priorMatch !== undefined;
        let created = false;
        if (dispatch && prior) {
          const current = await readPrivateTurn(prepared.id);
          if (
            current.state === 'missing' ||
            (current.state === 'ready' &&
              (!isSessionHistoryStatusAwaitingStart(current.turn.status) ||
                !equal(
                  stripMutableUserTurnFields(current.turn),
                  stripMutableUserTurnFields(prepared)
                )))
          )
            return false;
          if (current.state !== 'ready')
            throw new Error('Accepted Roost input history is not readable');
        }
        if (dispatch) {
          const userId = prepared.userId?.trim();
          if (!userId)
            throw new HistoryWriteError([{ path: ['userId'], code: 'invalid_user_input' }]);
          const existing = (await sessionDoc.getDocState())?.humanInputReceipts?.[prepared.id];
          if (existing && existing.userId !== userId)
            throw new HistoryWriteError([{ path: ['userId'], code: 'input_identity_conflict' }]);
          assertCurrent?.();
          sessionDoc.recordHumanInputReceipt(prepared.id, userId);
        }
        if (!prior) {
          const parents = await resolveParentsForNewTurn(prepared);
          assertCurrent?.();
          let accepted: { created: boolean; turnId: Uint8Array } | undefined;
          try {
            accepted = await roostHistory.accept(
              {
                kind: 'message',
                businessId: prepared.id,
                segmentId: 'primary',
                parents,
                content: encodeRoostContent(prepared),
              },
              { seal: true }
            );
          } catch (error) {
            if (error instanceof StoreError && error.code === 'conflict') {
              const racedMatch = await historyGeneration.findAcceptedInput(
                prepared.id,
                matchesPrepared
              );
              if (racedMatch && racedMatch !== 'conflict') {
                accepted = undefined;
              } else {
                throw error;
              }
            } else {
              throw error;
            }
          }
          created = accepted?.created === true;
          const priorCount = totalHistoryCount;
          await reloadBranch({ publish: false, preserveDispatchMembership: true });
          if (created && accepted) {
            rememberDispatch({
              after: dispatchEntry(prepared),
              inspection: inspectHistoryEntry(prepared as SessionEntry),
              position: totalHistoryCount - 1,
              segments: [{ turnId: bytesHex(accepted.turnId), segmentId: 'primary' }],
            });
            recordChange({
              kind: 'structure',
              from: Math.min(priorCount, totalHistoryCount),
              to: Math.max(priorCount, totalHistoryCount),
            });
            pendingModelSummary = true;
          }
          rememberGoal(prepared, totalHistoryCount - 1);
        }
        if (dispatch) {
          const current = await readPrivateTurn(prepared.id);
          if (current.state !== 'ready' && current.state !== 'missing')
            throw new Error('Accepted Roost input history is not readable');
          if (
            current.state === 'ready' &&
            isSessionHistoryStatusAwaitingStart(current.turn.status)
          ) {
            let latestUserId: string | undefined;
            for (let i = entries.length - 1; i >= 0; i -= 1) {
              if (entries[i]?.role === 'user') {
                latestUserId = entries[i]!.id;
                break;
              }
            }
            const meta = await sessionDoc.getMetaState();
            if (
              meta &&
              !meta.isArchived &&
              !isMissingHistoryUserTurn(meta, prepared.id) &&
              meta.lastHandledUserMsgId !== prepared.id
            ) {
              if (latestUserId === prepared.id && meta.latestUserMsgId !== prepared.id) {
                assertCurrent?.();
                await sessionDoc.publishUserTurnActivation(prepared.id);
              }
            }
          }
        }
        return created;
      },
      { optimistic: false }
    );
    await writeSerial;
    await historyGeneration.resolve();
    const active = await verifyAcceptedInputActive(prepared);
    return { status: 'accepted', turnId: prepared.id, active };
  };
  const inputAcceptance: import('@lody/shared/session-data').SessionInputAcceptance = {
    async lookup(entry) {
      const prepared = validateUserInput(entry);
      await writeSerial;
      await historyGeneration.resolve();
      const match = await historyGeneration.findAcceptedInput(prepared.id, (content) =>
        equal(content, prepared)
      );
      if (match === 'conflict') {
        throw new StoreError('conflict', 'Accepted user input identity conflict');
      }
      return match
        ? {
            status: 'accepted',
            turnId: prepared.id,
            active: await verifyAcceptedInputActive(prepared),
          }
        : { status: 'unobserved' };
    },
    accept: (entry, assertCurrent) => acceptInput(entry, false, assertCurrent),
    acceptAndDispatch: (entry, assertCurrent) => acceptInput(entry, true, assertCurrent),
  };

  const sessionData: RoostSessionData = createRoostSessionData({
    inputAcceptance,
    sessionId: sessionDoc.sessionId,
    history,
    commands,
    snapshots,
    dispose: () => undefined,
  });

  const flushHistoryWrites = async (): Promise<void> => {
    await writeSerial;
    await Promise.all([...pendingSeen.values()]);
    if (needsRefresh || pendingChange || pendingModelSummary) {
      await withWrites(`projection-recovery:${randomBytes(8).toString('hex')}`, async () => false);
    }
  };

  try {
    commitSubscriptionArmed = true;
    refreshCommitSubscription();
    const cursorAfterSubscribe = await roostHistory.observedEventCursor();
    if (knownCursor !== cursorAfterSubscribe) {
      if (!pendingCommitHint) {
        pendingCommitHint = {
          stream: historyGeneration.observationStream,
          cursor: cursorAfterSubscribe,
          indexChange: true,
        };
      } else {
        pendingCommitHint.indexChange = true;
        pendingCommitHint.cursor =
          pendingCommitHint.cursor === null
            ? null
            : pendingCommitHint.cursor < cursorAfterSubscribe
              ? cursorAfterSubscribe
              : pendingCommitHint.cursor;
      }
      queueCommitRefresh();
    }
  } catch (error) {
    closing = true;
    historyCatchup.release(catchupOwner);
    unsubscribeCommits();
    await writeSerial.catch(() => undefined);
    disposed = true;
    throw error;
  }
  const readHistoryCatchup = async (query: RoostCatchupQuery, signal?: AbortSignal) => {
    const assertAvailable = (readSignal?: AbortSignal) => {
      readSignal?.throwIfAborted();
      if (closing || disposed) throw new Error('Roost session backend is disposed');
    };
    assertAvailable(signal);
    if (query.kind !== 'readChanges') return historyCatchup.read(catchupOwner, query);
    const resumed = historyCatchup.resume(catchupOwner, query, signal);
    if (resumed) return resumed;
    const scan = async (checkpoint: string, readSignal?: AbortSignal) => {
      assertAvailable(readSignal);
      const before = await getHistoryPublication(readSignal);
      const through = roostCheckpointCursor(before.checkpoint);
      const changes = await historyChanges.read(checkpoint, through, readSignal);
      assertAvailable(readSignal);
      if (changes.checkpoint !== before.checkpoint) throw staleRead();
      return { through, changes };
    };
    const extend = async (interval: Awaited<ReturnType<typeof scan>>, readSignal?: AbortSignal) => {
      assertAvailable(readSignal);
      const published = await getHistoryPublication(readSignal);
      const through = roostCheckpointCursor(published.checkpoint);
      if (published.checkpoint === interval.changes.checkpoint)
        return { published, through, changes: interval.changes };
      if (
        interval.changes.state !== 'ready' ||
        through <= interval.through ||
        through - interval.through > ROOST_HISTORY_RECEIPT_PAGE_SIZE
      )
        throw staleRead();
      const changes = await historyChanges.read(interval.changes, through, readSignal);
      if (changes.state !== 'ready' || changes.checkpoint !== published.checkpoint)
        throw staleRead();
      return { published, through, changes };
    };
    const reply = (
      published: Awaited<ReturnType<typeof getHistoryPublication>>,
      result: SessionHistoryChanges
    ) => ({
      type: 'session/history-read_response' as const,
      sessionId: sessionDoc.sessionId,
      success: true,
      result,
      historyRevision: published.historyRevision,
      historyCount: published.historyCount,
      historyChange: published.historyChange,
    });
    const validate = async (
      expected: { result: SessionHistoryChanges },
      readSignal?: AbortSignal
    ) => {
      if ((await getHistoryPublication(readSignal)).checkpoint !== expected.result.checkpoint)
        throw staleRead();
      assertAvailable(readSignal);
    };
    const bodies = {
      query,
      readRange: async (from: number, to: number) =>
        (await readBodyRangeOnOwner(from, to)).map(readyTurn),
      readTurns: readBodyTurns,
      readLatestPage: readLatestDirectoryPageOnOwner,
      validate,
      signal,
    };
    const wantsBodies = query.includeBodiesFrom !== undefined || query.includeBodies === true;
    for (let attempt = 0; ; attempt++) {
      try {
        const interval = await scan(query.checkpoint, signal);
        const finish = async () => {
          const { published, through, changes: verified } = await extend(interval, signal);
          let changes = verified;
          if (query.withPatches)
            changes = await withHistoryPatches(changes, query.checkpoint, through, signal);
          const response = reply(published, changes);
          const inline = await readInlineRoostHistory({ ...bodies, response });
          if (inline) return inline;
          await validate(response, signal);
          return response;
        };
        const response = await (interval.changes.state === 'ready' && wantsBodies
          ? onOwner(finish)
          : finish());
        const initial = response.result;
        if (
          initial.state !== 'ready' ||
          initial.bodies ||
          query.includeBodiesFrom === undefined ||
          query.inlineOnly
        )
          return response;
        const source = roostHistory;
        const scope = historyScope;
        return await historyCatchup.prepare({
          ...bodies,
          response,
          owner: catchupOwner,
          assertAvailable,
          onOwner: (read, readSignal) =>
            onOwner(async () => {
              assertAvailable(readSignal);
              const result = await read();
              assertAvailable(readSignal);
              if (roostHistory !== source || historyScope !== scope) throw staleRead();
              return result;
            }),
          finish: async (capture, readSignal) => {
            const scanned = await scan(initial.checkpoint, readSignal);
            return onOwner(async () => {
              const { published, changes: tail } = await extend(scanned, readSignal);
              if (tail.state !== 'ready' || roostHistory !== source || historyScope !== scope)
                throw staleRead();
              if (tail.checkpoint === initial.checkpoint) return capture(response, tail);
              const from = Math.min(initial.from ?? Infinity, tail.from ?? Infinity);
              const mergedIds = new Set(initial.ids);
              const mergedRemoved = new Set(initial.removedIds ?? []);
              for (const id of tail.removedIds ?? []) {
                mergedRemoved.add(id);
                mergedIds.delete(id);
              }
              for (const id of tail.ids) {
                mergedIds.add(id);
                mergedRemoved.delete(id);
              }
              return capture(
                reply(published, {
                  state: 'ready',
                  checkpoint: tail.checkpoint,
                  ids: [...mergedIds],
                  ...(from < Infinity ? { from, structure: true as const } : {}),
                  ...(mergedRemoved.size > 0 ? { removedIds: [...mergedRemoved] } : {}),
                }),
                tail
              );
            });
          },
        });
      } catch (error) {
        assertAvailable(signal);
        if (attempt >= 2 || !(error instanceof Error && 'code' in error && error.code === 'stale'))
          throw error;
      }
    }
  };

  const readHistoryInspection = (
    query: SessionHistoryInspectionQuery
  ): Promise<SessionHistoryReadResponse> =>
    onOwner(() =>
      readStable(async () => {
        const source = roostHistory,
          host = historyHost,
          generation = readGeneration,
          cursor = await source.observedEventCursor();
        if (cursor !== knownCursor) {
          needsRefresh = true;
          throw staleRead();
        }
        const result = await (async () => {
          if (!hasLegacyRustRecords) {
            return query.kind === 'readLatestGoal'
              ? await readGoalDirect()
              : query.kind === 'readReplayPrompt'
                ? await readReplayFromMembers(source, query.excludeTurnId)
                : await inspectAtCursor(cursor, async (index, checkpoint, selectedSource) => {
                    const rows = await inspectionRows(
                      index,
                      checkpoint,
                      query.kind === 'readQuerySnapshot' ? query : undefined
                    );
                    if (query.kind === 'readMetadata')
                      return rows.map((row) => {
                        const fields = index.inspection(row);
                        return {
                          ...fields.scalars,
                          inputConfig: fields.inputConfig,
                          ...(fields.userId === undefined ? {} : { userId: fields.userId }),
                          ...(fields.scheduleRun === undefined
                            ? {}
                            : { scheduleRun: fields.scheduleRun }),
                        };
                      });
                    if (query.kind === 'readTranscript') {
                      const projected = await historyQueryRows(rows, index, selectedSource, true);
                      const selected = selectTranscriptHistoryPositions(projected, query);
                      return {
                        ...selected,
                        entries: await readIndexedEntries(
                          selectedSource,
                          selected.positions.map((position) => rows[position]!)
                        ),
                      };
                    }
                    const projected = await historyQueryRows(
                      rows,
                      index,
                      selectedSource,
                      query.transcriptVisibility
                    );
                    const token = inspectionToken(projected);
                    if (query.kind === 'readQuerySnapshot') return { rows: projected, token };
                    if (query.token !== token)
                      throw Object.assign(new Error('History selection changed'), {
                        code: 'superseded',
                      });
                    const positions = [...new Set(query.positions)];
                    const selected = positions.map((position) => {
                      const row = rows[position];
                      if (!Number.isSafeInteger(position) || !row)
                        throw new Error('Invalid history selection');
                      return row;
                    });
                    const bodies = await readIndexedEntries(selectedSource, selected);
                    const byPosition = new Map(
                      positions.map((position, offset) => [position, bodies[offset]])
                    );
                    return query.positions.map((position) => {
                      const entry = byPosition.get(position);
                      if (!entry) throw new Error('Owner history selection is incomplete');
                      return entry;
                    });
                  });
          }
          if (query.kind === 'readLatestGoal') {
            return clone(
              (await findLegacyFromLatest(source, (entry) => projectLatestGoal([entry])?.goal)) ??
                null
            );
          }
          if (query.kind === 'readReplayPrompt') {
            return readReplayFromMembers(source, query.excludeTurnId);
          }
          const from = Math.max(
            0,
            Math.min(query.kind === 'readQuerySnapshot' ? (query.from ?? 0) : 0, totalHistoryCount)
          );
          const to = Math.max(
            from,
            Math.min(
              query.kind === 'readQuerySnapshot'
                ? (query.to ?? totalHistoryCount)
                : totalHistoryCount,
              totalHistoryCount
            )
          );
          const sliced = await readLegacySlice(source, from, to, cursor);
          if (query.kind === 'readMetadata') {
            return sliced.map((row) => {
              const fields = inspectHistoryEntry(row.entry);
              return {
                ...fields.scalars,
                inputConfig: fields.inputConfig,
                ...(fields.userId === undefined ? {} : { userId: fields.userId }),
                ...(fields.scheduleRun === undefined ? {} : { scheduleRun: fields.scheduleRun }),
              };
            });
          }
          if (query.kind === 'readTranscript') {
            const projected = sliced.map(
              (row) => inspectHistoryEntry(row.entry, true).query as HistoryQueryRow
            );
            const selected = selectTranscriptHistoryPositions(projected, query);
            return {
              ...selected,
              entries: selected.positions.map((position) => clone(sliced[position]!.entry)),
            };
          }
          const projected = sliced.map(
            (row) =>
              inspectHistoryEntry(row.entry, query.transcriptVisibility).query as HistoryQueryRow
          );
          const token = inspectionToken(projected);
          if (query.kind === 'readQuerySnapshot') return { rows: projected, token };
          if (query.token !== token)
            throw Object.assign(new Error('History selection changed'), {
              code: 'superseded',
            });
          const positions = [...new Set(query.positions)];
          const byPosition = new Map<number, SessionEntry>();
          for (const position of positions) {
            const row = sliced[position];
            if (!Number.isSafeInteger(position) || !row)
              throw new Error('Invalid history selection');
            byPosition.set(position, clone(row.entry));
          }
          return query.positions.map((position) => {
            const entry = byPosition.get(position);
            if (!entry) throw new Error('Owner history selection is incomplete');
            return entry;
          });
        })();
        if (!history.getPublication) throw new Error('Native history publication is unavailable');
        const published = await history.getPublication();
        await validateHistoryCursor(cursor, source, host, generation);
        return {
          type: 'session/history-read_response',
          sessionId: sessionDoc.sessionId,
          success: true,
          result,
          historyRevision: published.historyRevision,
          historyCount: published.historyCount,
          historyChange: published.historyChange,
        };
      })
    );
  return {
    sessionData,
    readHistoryInspection,
    readHistoryCatchup,
    readHistoryReplay: (excludeTurnId) =>
      readObservedHistory(() => readReplayFromMembers(roostHistory, excludeTurnId)),
    readLatestGoal,
    readLatestUserId,
    foldHistory: (create, visit) =>
      readObservedHistory(() => foldMemberHistory(roostHistory, create, visit)),
    readHistoryQuery: (options) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const from = Math.max(0, Math.min(options?.from ?? 0, totalHistoryCount));
            const end = Math.max(
              from,
              Math.min(options?.to ?? totalHistoryCount, totalHistoryCount)
            );
            return (await readLegacySlice(roostHistory, from, end)).map(
              (row) =>
                inspectHistoryEntry(row.entry, options?.transcriptVisibility)
                  .query as HistoryQueryRow
            );
          }
          return inspectAtCursor(
            await roostHistory.observedEventCursor(),
            async (index, checkpoint, source) => {
              const rows = await inspectionRows(index, checkpoint, options);
              return historyQueryRows(rows, index, source, options?.transcriptVisibility);
            }
          );
        })
      ),
    readHistorySelection: (select, options) =>
      onOwner(() =>
        readStable(async () => {
          if (hasLegacyRustRecords) {
            const sliced = await readLegacySlice(roostHistory, 0, totalHistoryCount);
            const selected = select(
              sliced.map(
                (row) =>
                  inspectHistoryEntry(row.entry, options?.transcriptVisibility)
                    .query as HistoryQueryRow
              )
            );
            return selected.map((position) => {
              const row = sliced[position];
              if (!Number.isSafeInteger(position) || !row)
                throw new Error('Invalid history selection');
              return clone(row.entry);
            });
          }
          return inspectAtCursor(
            await roostHistory.observedEventCursor(),
            async (index, checkpoint, source) => {
              const rows: RoostDispatchRow[] = [];
              for (let from = 0; from < checkpoint.header.count; from += 500)
                rows.push(
                  ...(await index.range(
                    checkpoint,
                    from,
                    Math.min(checkpoint.header.count, from + 500)
                  ))
                );
              const selected = select(
                await historyQueryRows(rows, index, source, options?.transcriptVisibility)
              );
              return readIndexedEntries(
                source,
                selected.map((position) => {
                  const row = rows[position];
                  if (!Number.isSafeInteger(position) || !row)
                    throw new Error('Invalid history selection');
                  return row;
                })
              );
            }
          );
        })
      ),
    readDispatchHistory: async (ids, options) => {
      if (options?.repair !== false) return (await readDispatch(ids)).history;
      // A Stop cannot wait for repair. Prefer the warm index, then the loaded
      // window, and page authoritative members only when neither is complete.
      return readObservedHistory(async () => {
        const index = dispatchIndex();
        const checkpoint = hasLegacyRustRecords ? undefined : index.current();
        if (
          checkpoint &&
          checkpoint.header.cursor === knownCursor?.toString() &&
          checkpoint.header.count === totalHistoryCount
        ) {
          const rows = await index.read(checkpoint, ids).catch(() => undefined);
          if (rows) return rows;
        }
        const rows =
          entries.length === totalHistoryCount
            ? entries.map(dispatchEntry)
            : await foldMemberHistory(
                roostHistory,
                () => [] as SessionDispatchEntry[],
                (result, entry) => result.push(dispatchEntry(entry))
              );
        return selectDispatchHistory(rows, ids);
      });
    },
    readDispatchSelection: readDispatch,
    agentWrites,
    adoptPermissionOutcome,
    readPermissionResponses: async (requestId, options) => {
      const records = await readObservedHistory(() =>
        readPermissionResponses(roostHistory, requestId, false)
      );
      return records
        .filter((record) => !options?.turnId || record.assistantBusinessId === options.turnId)
        .map((record) => clone(record.outcome));
    },
    setPlan: async (planEntries: readonly SessionPlanEntry[]) => {
      let targetId = latestAssistantId;
      if (!targetId && isEncryptedExecutionSession && totalHistoryCount > directory.length) {
        targetId = await inspectHistory(async (index, checkpoint, source) => {
          for (let end = checkpoint.header.count; end > 0; end -= 64) {
            const start = Math.max(0, end - 64);
            const slice = await index.range(checkpoint, start, end);
            const assistantRows = slice.filter(
              (row) => index.inspection(row).scalars.role === 'assistant'
            );
            if (!assistantRows.length) continue;
            const localAssistants = await filterLocalOwnedDispatchRows(source, assistantRows);
            const latestLocal = localAssistants.at(-1);
            if (latestLocal) return latestLocal.entry.id;
          }
          return undefined;
        });
      }
      if (!targetId) return;
      if (isEncryptedExecutionSession) {
        const visible = await lookupVisibleEntry(targetId);
        if (!visible || !isAuthoritativeExecutionPrimary(visible.primary)) return;
      }
      await agentWrites.setTurnField(targetId, 'plan', {
        kind: 'set',
        value: planEntries,
      });
    },
    initialize: async () => undefined,
    ...(options?.disableAutoRead ? { disableAutoRead: true } : {}),
    flushLocalWrites: flushHistoryWrites,
    waitUntilSynced: async (options) => {
      await flushHistoryWrites();
      return (await sessionDoc.syncRoostHistory?.(options)) ?? true;
    },
    dispose: () => {
      disposePromise ??= (async () => {
        closing = true;
        repair?.controller.abort(new Error('Roost session backend is disposed'));
        historyCatchup.release(catchupOwner);
        for (const wake of checkpointObservers) wake();
        unsubscribeCommits();
        try {
          await Promise.allSettled([...pendingSeen.values()]);
          await writeSerial;
        } finally {
          disposed = true;
          pageEntries.clear();
          pageIdsByPosition.clear();
          await lease.release();
        }
      })();
      return disposePromise;
    },
  } satisfies RoostSessionBackendServices;
};

const createNodeServices = async (
  sessionDoc: SessionDocument,
  ownerOptions: RoostNativeOptions & { readonly overrideEncryptedDbPath?: boolean } = {}
) => {
  let lease: OwnerLease | undefined;
  try {
    if (sessionDoc.handle?.doc.getByPath('roostHistoryCursor/cursor') !== undefined)
      throw new Error('Unsupported Roost control publication format; create a new test session');
    lease = await acquireOwner(
      ownerOptions.overrideEncryptedDbPath && ownerOptions.dbPath
        ? ownerOptions
        : sessionDoc.encryptedRepositoryDirectory
          ? {
              dbPath: join(sessionDoc.encryptedRepositoryDirectory, 'roost', 'history.sqlite3'),
            }
          : ownerOptions
    );
    return await createNodeServicesForLease(sessionDoc, lease, {
      remotePeerWrite: ownerOptions.overrideEncryptedDbPath === true,
    });
  } catch (error) {
    reportRoostHistoryFailure(error, { stage: 'initialize', sessionId: sessionDoc.sessionId });
    await lease?.release().catch(() => undefined);
    throw error;
  }
};

/** Create Roost Node services over an existing `RoostOwnerLease` (e.g. native repo adapter). */
export const createRoostNodeSessionServicesForLease = createNodeServicesForLease;

/** Create Roost Node services targeting an explicit or default SQLite store. */
export const createRoostNodeSessionServices = createNodeServices;

/** Create a Roost Node SessionBackend factory targeting an explicit or default SQLite store. */
export function createRoostNodeSessionBackendFactory(
  options: RoostNativeOptions = {}
): SessionBackendFactory {
  return createRoostSessionBackendFactory((sessionDoc) => createNodeServices(sessionDoc, options));
}

let installed = false;

/** Install the local Node owner adapter once for the daemon process. */
export function installRoostNodeSessionBackend(options: RoostNativeOptions = {}): void {
  if (installed) return;
  installedNativeOptions = options;
  registerSessionBackendFactory('roost', createRoostNodeSessionBackendFactory(options));
  installed = true;
}

export type { RoostNativeOptions };
