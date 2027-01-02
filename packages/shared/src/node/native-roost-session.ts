import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { StoreError } from '@loro-dev/roost';
import {
  NodeLodyHistory,
  fromApplicationJson,
  isPrimarySegmentId,
  stateTargetTurnId,
  toApplicationJson,
  type LodyNodeHost,
  type VisibleMessageEntry,
  type VisiblePageInput,
  type VisiblePrimaryPage,
} from '@loro-dev/roost/lody-history';
import {
  E2EE_INTENT_KIND,
  decodeE2eeIntentRecord,
  hasUnsafePrototypeOrProtoKey,
} from '../e2ee-execution-intent';
import { getLoroSessionHistoryStreamId } from '../loro-streams-routing';
import { type PermissionOutcome } from '../message';
import { PermissionOutcomeSchema, SESSION_HISTORY_READ_MAX_PAGE } from '../message-schemas';
import {
  RoostCloudHistoryTransportError,
  type RoostHistorySyncState,
} from '../roost-cloud-history';
import type { SessionId, WorkspaceId } from '../ids';
import { createRoostDirectoryRow } from '../session-data/roost';
import {
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  isValidEncryptedProposalOutcomeUpdate,
  isValidRoostDispatchScalars,
  isValidRoostPrimaryContent,
  jsonStringifyRoostSafe,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  preservesImmutableEncryptedUserFields,
  projectRoostEntry,
  sanitizeInheritedInvalidRoostFields,
  selectAuthoritativeRoostPrimary,
  stripMutableUserTurnFields,
  type RoostPermissionResponseRecord,
} from '../session-data/roost-message-state';
import {
  applyHistoryAction as reduceHistoryAction,
  type HistoryAction,
} from '../session-data/history-actions';
import { readSessionHistoryMetadata, selectTurnOutput } from '../session-data/read';
import type {
  SessionDirectoryRow,
  SessionEntry,
  SessionHistoryMetadata,
  SessionTurn,
  SessionTurnRead,
} from '../session-data/domain';
import type {
  SessionActionResult,
  SessionDataChange,
  SessionHistoryDirectoryPage,
} from '../session-data/types';
import {
  type NativeRoostOwner,
  isNativeNamespaceReceiveHalted,
  nativeNamespaceRemote,
  nativeRoomEncryption,
  nativeWriteOptions,
  nativeWriterState,
  syncNativeColdRooms,
} from './native-repo';
import {
  isLocalRoostRoomBlocked,
  nativeRoostOwnerFromLegacySeed,
  roostRoomKey,
  type NativeRoostEventRecord,
  type RepoRoostNativeClient,
} from './native-roost-client';

const SEED_FILENAME = 'native-roost-desktop-seed.bin';
const SEED_BYTES = 32;
const HEX_32 = /^[0-9a-f]{32}$/;
const DEFAULT_SCAN_PAGE_SIZE = 40;
const OBSERVE_EVENTS_LIMIT = 256;

const bytesHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const hexBytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'hex'));
const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.byteLength === right.byteLength && left.every((byte, idx) => byte === right[idx]);
const clone = <T>(value: T): T => structuredClone(value);

function toStorageJson(value: unknown): unknown {
  return JSON.parse(jsonStringifyRoostSafe(value));
}

function jsonValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, idx) => jsonValueEqual(item, right[idx]))
    );
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(rightObj, key) && jsonValueEqual(leftObj[key], rightObj[key])
  );
}

function isAssistantPrimaryContent(content: unknown): boolean {
  return (
    content !== null &&
    typeof content === 'object' &&
    !Array.isArray(content) &&
    (content as Record<string, unknown>).role === 'assistant'
  );
}

function requiresSameOwnerStates(
  item: VisibleMessageEntry,
  primaryContent: unknown,
  encrypted: boolean
): boolean {
  if (!item.primary.sealed) return true;
  if (!encrypted) return false;
  if (isAssistantPrimaryContent(primaryContent)) return true;
  const role =
    primaryContent !== null && typeof primaryContent === 'object' && !Array.isArray(primaryContent)
      ? (primaryContent as Record<string, unknown>).role
      : undefined;
  return role !== 'user' && role !== 'system';
}

function filterTrustedStates(
  item: VisibleMessageEntry,
  primaryContent: unknown,
  encrypted: boolean
) {
  if (!requiresSameOwnerStates(item, primaryContent, encrypted)) {
    return item.states;
  }
  const primaryOwnerHex = bytesHex(item.primary.owner);
  return item.states.filter((state) => bytesHex(state.owner) === primaryOwnerHex);
}

function validateSeed(bytes: Uint8Array, seedPath: string): Uint8Array {
  if (bytes.byteLength !== SEED_BYTES) {
    throw new Error(
      `Invalid native Roost desktop seed at ${seedPath}: expected ${SEED_BYTES} bytes, got ${bytes.byteLength}`
    );
  }
  return new Uint8Array(bytes);
}

/**
 * This desktop's public Roost owner. The file keeps the seed wire v1 signed with, so existing turns
 * stay ours and an older build still opens it; only the derived owner may leave this function.
 */
export async function loadOrCreateNativeRoostDesktopOwner(
  dataDir: string,
  accountScope?: string
): Promise<NativeRoostOwner> {
  return nativeRoostOwnerFromLegacySeed(await loadOrCreateDesktopSeed(dataDir, accountScope));
}

async function loadOrCreateDesktopSeed(
  dataDir: string,
  accountScope?: string
): Promise<Uint8Array> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const filename = accountScope
    ? `native-roost-desktop-seed-${createHash('sha256').update(accountScope).digest('hex').slice(0, 32)}.bin`
    : SEED_FILENAME;
  const seedPath = join(dataDir, filename);
  try {
    const existing = await readFile(seedPath);
    return validateSeed(existing, seedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const generated = new Uint8Array(randomBytes(SEED_BYTES));
  const tmpPath = `${seedPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.chmod(0o600).catch(() => {});
      await handle.writeFile(generated);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tmpPath, seedPath);
      await chmod(seedPath, 0o600).catch(() => {});
      return generated;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const raced = await readFile(seedPath);
        return validateSeed(raced, seedPath);
      }
      throw error;
    }
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

export type NativeRoostPageDirection = 'latest' | 'older' | 'oldest' | 'newer';

export type NativeRoostAcceptedUserTurn = {
  readonly turnId: string;
  readonly active: boolean;
};

export type NativeRoostLookupUserTurnResult =
  | { readonly status: 'accepted'; readonly turnId: string; readonly active: boolean }
  | { readonly status: 'unobserved' };

export interface NativeRoostSessionHandle {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly streamId: string;
  readPage(input: {
    readonly direction: NativeRoostPageDirection;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<SessionHistoryDirectoryPage>;
  readTurns(turnIds: readonly string[]): Promise<readonly SessionTurnRead[]>;
  readSnapshot(): Promise<SessionEntry[]>;
  readMetadata(): Promise<readonly SessionHistoryMetadata[]>;
  count(): Promise<number>;
  compareTurnOrder(leftTurnId: string, rightTurnId: string): Promise<-1 | 0 | 1 | null>;
  readTurnOutput(userTurnId: string): Promise<SessionEntry[]>;
  acceptUserTurn(
    entry: SessionTurn,
    options?: { readonly expectedUserId?: string }
  ): Promise<NativeRoostAcceptedUserTurn>;
  lookupUserTurn(entry: SessionTurn): Promise<NativeRoostLookupUserTurnResult>;
  replaceTurn(turnId: string, turn: SessionTurn): Promise<void>;
  respondPermission(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  applyHistoryAction(action: HistoryAction): Promise<SessionActionResult>;
  sync(options?: { readonly pullOnly?: boolean; readonly timeoutMs?: number }): Promise<boolean>;
  getSyncState(): Promise<RoostHistorySyncState>;
  observe(listener: (change: SessionDataChange) => void): {
    readonly ready: Promise<void>;
    close(): void;
  };
  activeObserverCount(): number;
  close(): void;
}

export function createNativeRoostSessionHandle(
  adapter: RepoRoostNativeClient,
  workspaceId: WorkspaceId,
  sessionId: SessionId
): NativeRoostSessionHandle {
  const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
  const room = roostRoomKey(streamId);
  const stream = adapter.stream(streamId);
  const history = new NodeLodyHistory(stream as unknown as LodyNodeHost, adapter.owner);
  const localOwnerHex = bytesHex(adapter.owner);
  const isEncrypted = () => nativeRoomEncryption(adapter.repoClient, workspaceId) === 'encrypted';
  let closed = false;
  let writeSerial: Promise<void> = Promise.resolve();
  const activeObservers = new Set<() => void>();

  const assertOpen = (): void => {
    if (isNativeNamespaceReceiveHalted(adapter.repoClient, workspaceId)) {
      throw new Error('e2ee_upgrade_required');
    }
    if (closed || adapter.isClosed()) {
      throw new StoreError('closed', `Native Roost session ${sessionId} is closed`);
    }
  };

  const serializeWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeSerial.then(work, work);
    writeSerial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const ensureReady = async (options?: { readonly skipColdPull?: boolean }): Promise<void> => {
    assertOpen();
    await adapter.ensureRoom(streamId);
    assertOpen();
    if (!options?.skipColdPull) {
      await syncNativeColdRooms(adapter.repoClient, workspaceId, [room], { once: true });
      assertOpen();
    }
    await history.catchUpIndex();
    assertOpen();
  };

  const selectAuthoritativeVisibleEntry = (
    entries: readonly VisibleMessageEntry[]
  ): VisibleMessageEntry | undefined =>
    selectAuthoritativeRoostPrimary(entries, {
      encrypted: isEncrypted(),
      getContent: (item) => toApplicationJson(item.primary.content),
      getBusinessId: (item) => item.primary.businessId,
      isLocalOwner: (item) => bytesHex(item.primary.owner) === localOwnerHex,
      preferLocalAssistant: false,
    });

  const selectAuthoritativePrimaryTurnIds = async (
    batch: ReadonlyMap<string, readonly Uint8Array[]>,
    knownItems?: readonly VisibleMessageEntry[]
  ): Promise<Map<string, Uint8Array>> => {
    const encrypted = isEncrypted();
    const selected = new Map<string, Uint8Array>();
    const groups: Array<{
      readonly businessId: string;
      readonly turnIds: readonly Uint8Array[];
    }> = [];
    const knownByTurnHex = new Map<string, VisibleMessageEntry>();
    if (knownItems) {
      for (const item of knownItems) {
        knownByTurnHex.set(bytesHex(item.primary.turnId), item);
      }
    }
    const missingTurnIds: Uint8Array[] = [];
    const missingSeen = new Set<string>();

    for (const [businessId, turnIds] of batch) {
      if (turnIds.length === 0) continue;
      groups.push({ businessId, turnIds });
      for (const turnId of turnIds) {
        const turnHex = bytesHex(turnId);
        if (!knownByTurnHex.has(turnHex) && !missingSeen.has(turnHex)) {
          missingSeen.add(turnHex);
          missingTurnIds.push(turnId);
        }
      }
    }

    if (groups.length === 0) return selected;

    const loadedByTurnHex = new Map<string, { content: unknown; ownerHex: string }>();
    for (let offset = 0; offset < missingTurnIds.length; offset += 256) {
      const loaded = await history.readVisibleMessagesByTurnIds(
        missingTurnIds.slice(offset, offset + 256)
      );
      for (const msg of loaded) {
        loadedByTurnHex.set(bytesHex(msg.turnId), {
          content: toApplicationJson(msg.content),
          ownerHex: bytesHex(msg.owner),
        });
      }
    }
    for (const { businessId, turnIds } of groups) {
      const candidates: Array<{ turnId: Uint8Array; content: unknown; ownerHex: string }> = [];
      for (const turnId of turnIds) {
        const turnHex = bytesHex(turnId);
        const known = knownByTurnHex.get(turnHex);
        if (known) {
          candidates.push({
            turnId,
            content: toApplicationJson(known.primary.content),
            ownerHex: bytesHex(known.primary.owner),
          });
        } else {
          const loaded = loadedByTurnHex.get(turnHex);
          if (loaded) {
            candidates.push({ turnId, content: loaded.content, ownerHex: loaded.ownerHex });
          }
        }
      }
      const winner = selectAuthoritativeRoostPrimary(candidates, {
        encrypted,
        getContent: (candidate) => candidate.content,
        getBusinessId: () => businessId,
        isLocalOwner: (candidate) => candidate.ownerHex === localOwnerHex,
        preferLocalAssistant: false,
      });
      if (winner) {
        selected.set(businessId, winner.turnId);
      }
    }
    return selected;
  };

  const dedupeVisibleEntries = (items: readonly VisibleMessageEntry[]): VisibleMessageEntry[] => {
    const validItems = items.filter((item) =>
      isValidRoostPrimaryContent(toApplicationJson(item.primary.content), item.primary.businessId)
    );
    if (!isEncrypted()) {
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
      const winner = selectAuthoritativeVisibleEntry(group);
      if (winner) winners.set(id, winner);
    }
    return validItems.filter((item) => winners.get(item.primary.businessId) === item);
  };

  const filterLatestVisibleEntries = async (
    items: readonly VisibleMessageEntry[]
  ): Promise<VisibleMessageEntry[]> => {
    const validItems = items.filter((item) =>
      isValidRoostPrimaryContent(toApplicationJson(item.primary.content), item.primary.businessId)
    );
    const businessIds = [...new Set(validItems.map((item) => item.primary.businessId))];
    if (businessIds.length === 0) return [];
    const latestByBusinessId = new Map<string, Uint8Array>();
    for (let offset = 0; offset < businessIds.length; offset += 256) {
      const batch = await history.readVisiblePrimaryTurnIdsByBusinessIds(
        businessIds.slice(offset, offset + 256)
      );
      for (const [businessId, selected] of await selectAuthoritativePrimaryTurnIds(
        batch,
        validItems
      )) {
        latestByBusinessId.set(businessId, selected);
      }
    }
    return validItems.filter((item) => {
      const latest = latestByBusinessId.get(item.primary.businessId);
      return latest !== undefined && bytesEqual(latest, item.primary.turnId);
    });
  };

  const readLogicalVisiblePrimaryPage = async (
    input: VisiblePageInput,
    mode: 'backward' | 'forward',
    limit: number
  ): Promise<VisiblePrimaryPage> => {
    const logicalPages: VisibleMessageEntry[][] = [];
    const seenBusinessIds = new Set<string>();
    let rawPagesCount = 0;
    let prevBoundaryHex: string | undefined;
    let stuckBoundary = false;
    let rawPage = await history.readVisiblePrimaryPage({ ...input, limit });
    for (;;) {
      assertOpen();
      rawPagesCount += 1;
      const batchLogical = await filterLatestVisibleEntries(rawPage.entries);
      assertOpen();
      if (batchLogical.length > 0) {
        logicalPages.push(batchLogical);
        for (const item of batchLogical) seenBusinessIds.add(item.primary.businessId);
      }
      const nextBoundary = mode === 'backward' ? rawPage.oldestTurnId : rawPage.newestTurnId;
      if (seenBusinessIds.size >= limit || !rawPage.hasMore || !nextBoundary) {
        break;
      }
      const nextBoundaryHex = bytesHex(nextBoundary);
      if (nextBoundaryHex === prevBoundaryHex) {
        stuckBoundary = true;
        break;
      }
      prevBoundaryHex = nextBoundaryHex;
      rawPage = await history.readVisiblePrimaryPage(
        mode === 'backward' ? { before: nextBoundary, limit } : { after: nextBoundary, limit }
      );
    }

    const mergedLogical: VisibleMessageEntry[] = [];
    if (mode === 'backward') {
      for (let i = logicalPages.length - 1; i >= 0; i -= 1) {
        mergedLogical.push(...logicalPages[i]!);
      }
    } else {
      for (const pageEntries of logicalPages) {
        mergedLogical.push(...pageEntries);
      }
    }
    const uniqueLogical = rawPagesCount > 1 ? dedupeVisibleEntries(mergedLogical) : mergedLogical;
    const trimmed = uniqueLogical.length > limit;
    const entriesSlice = trimmed
      ? mode === 'backward'
        ? uniqueLogical.slice(uniqueLogical.length - limit)
        : uniqueLogical.slice(0, limit)
      : uniqueLogical;
    const hasMore = trimmed || (!stuckBoundary && rawPage.hasMore);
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
      entries: entriesSlice,
      hasMore,
      oldestTurnId: oldestTurnId ?? null,
      newestTurnId: newestTurnId ?? null,
    };
  };

  const projectVisibleEntries = async (
    visible: readonly VisibleMessageEntry[]
  ): Promise<SessionEntry[]> => {
    const encrypted = isEncrypted();
    const permissionCache = new Map<string, Promise<RoostPermissionResponseRecord[]>>();
    const loadResponses = (requestId: string): Promise<RoostPermissionResponseRecord[]> => {
      let pending = permissionCache.get(requestId);
      if (!pending) {
        pending = history.listPermissionResponses(requestId).then((messages) => {
          const parsed: RoostPermissionResponseRecord[] = [];
          for (const msg of messages) {
            if (encrypted && bytesHex(msg.owner) !== localOwnerHex) continue;
            const recordItem = parseRoostPermissionResponse(
              requestId,
              toApplicationJson(msg.content),
              msg.sealed
            );
            if (recordItem) parsed.push(recordItem);
          }
          return parsed;
        });
        permissionCache.set(requestId, pending);
      }
      return pending;
    };

    const entries: SessionEntry[] = [];
    for (const item of visible) {
      const primaryContent = toApplicationJson(item.primary.content);
      if (!isValidRoostPrimaryContent(primaryContent, item.primary.businessId)) continue;
      const trustedStates = filterTrustedStates(item, primaryContent, encrypted);
      const primaryOwnerHex = bytesHex(item.primary.owner);
      let projected = projectRoostEntry(
        primaryContent,
        bytesHex(item.primary.turnId),
        trustedStates.map((state) => toApplicationJson(state.content)),
        undefined,
        {
          businessId: item.primary.businessId,
          strictState: false,
          encrypted,
          isPrimaryOwnerState: (index) => bytesHex(trustedStates[index]!.owner) === primaryOwnerHex,
        }
      );
      const pendingRequestIds = collectPendingPermissionRequestIds(projected);
      if (pendingRequestIds.length > 0) {
        const responses = (
          await Promise.all(pendingRequestIds.map((id) => loadResponses(id)))
        ).flat();
        if (responses.length > 0) {
          projected = applyRoostPermissionResponses(
            projected,
            responses,
            encrypted ? { requireE2eeIntent: true } : undefined
          );
        }
      }
      entries.push(normalizeRoostSessionEntry(item.primary.businessId, projected));
    }
    return entries;
  };

  const decodeCursor = async (cursor: string): Promise<Uint8Array> => {
    if (HEX_32.test(cursor)) return hexBytes(cursor);
    if (cursor.startsWith('id:')) {
      const businessId = cursor.slice(3);
      if (businessId) {
        const found = await history.readVisiblePrimaryTurnIdsByBusinessIds([businessId]);
        const selected = await selectAuthoritativePrimaryTurnIds(found);
        const turnId = selected.get(businessId);
        if (turnId) return turnId;
      }
    }
    throw new Error('Roost history page cursor is stale or unknown');
  };

  const directoryPageFromLogical = async (
    page: VisiblePrimaryPage,
    forward?: { readonly hasPreviousCursor: boolean }
  ): Promise<SessionHistoryDirectoryPage> => {
    const projected = await projectVisibleEntries(page.entries);
    assertOpen();
    const rows: SessionDirectoryRow[] = projected.map((entry, idx) =>
      createRoostDirectoryRow(
        undefined,
        entry,
        page.entries[idx] ? bytesHex(page.entries[idx]!.primary.turnId) : undefined
      )
    );
    if (forward) {
      const olderCursor =
        forward.hasPreviousCursor && page.oldestTurnId ? bytesHex(page.oldestTurnId) : null;
      const forwardCursor = page.hasMore && page.newestTurnId ? bytesHex(page.newestTurnId) : null;
      return {
        rows,
        hasMoreOlder: olderCursor !== null,
        cursor: olderCursor,
        hasMoreNewer: forwardCursor !== null,
        forwardCursor,
      };
    }
    const cursor = page.hasMore && page.oldestTurnId ? bytesHex(page.oldestTurnId) : null;
    return {
      rows,
      hasMoreOlder: cursor !== null,
      cursor,
    };
  };

  const findMatchingPrimarySegment = async (
    businessId: string,
    normalizedEntry: unknown
  ): Promise<{ matched: { turnId: Uint8Array }; active: boolean } | 'conflict' | undefined> => {
    const primaries = (await history.listSegments('message', businessId)).filter((seg) =>
      isPrimarySegmentId(seg.segmentId)
    );
    if (primaries.length === 0) return undefined;
    let fallbackMatch: { turnId: Uint8Array } | undefined;
    for (let i = primaries.length - 1; i >= 0; i -= 1) {
      const candidate = primaries[i]!;
      if (!jsonValueEqual(toApplicationJson(candidate.content), normalizedEntry)) continue;
      const superseded = await history.isSuperseded(candidate.turnId);
      if (!superseded) return { matched: candidate, active: true };
      fallbackMatch ??= candidate;
    }
    if (fallbackMatch) {
      const visible = await history.readVisibleByBusinessId(businessId);
      const latestVisible = selectAuthoritativeVisibleEntry(visible);
      const sameInput =
        latestVisible !== undefined &&
        jsonValueEqual(
          stripMutableUserTurnFields(toApplicationJson(latestVisible.primary.content)),
          stripMutableUserTurnFields(normalizedEntry)
        );
      return { matched: fallbackMatch, active: sameInput };
    }
    return 'conflict';
  };

  const readSnapshot = async (): Promise<SessionEntry[]> => {
    await ensureReady();
    const visible = await filterLatestVisibleEntries(await history.readVisiblePrimaries());
    assertOpen();
    return await projectVisibleEntries(visible);
  };

  const readPage = async (input: {
    readonly direction: NativeRoostPageDirection;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<SessionHistoryDirectoryPage> => {
    if (typeof input.limit !== 'number' || !Number.isFinite(input.limit)) {
      throw new RangeError('Roost history page limit must be a finite number');
    }
    const bounded = Math.max(1, Math.min(Math.trunc(input.limit), SESSION_HISTORY_READ_MAX_PAGE));
    await ensureReady();
    if (input.direction === 'latest') {
      const page = await readLogicalVisiblePrimaryPage({ latest: true }, 'backward', bounded);
      return await directoryPageFromLogical(page);
    }
    if (input.direction === 'older') {
      if (!input.cursor) throw new Error('Roost history page cursor is required');
      const before = await decodeCursor(input.cursor);
      const page = await readLogicalVisiblePrimaryPage({ before }, 'backward', bounded);
      return await directoryPageFromLogical(page);
    }
    if (input.direction === 'oldest') {
      const page = await readLogicalVisiblePrimaryPage({ oldest: true }, 'forward', bounded);
      return await directoryPageFromLogical(page, { hasPreviousCursor: false });
    }
    if (input.direction === 'newer') {
      if (!input.cursor) throw new Error('Roost history page cursor is required');
      const after = await decodeCursor(input.cursor);
      const page = await readLogicalVisiblePrimaryPage({ after }, 'forward', bounded);
      return await directoryPageFromLogical(page, { hasPreviousCursor: true });
    }
    throw new Error(`Invalid Roost history page direction: ${String(input.direction)}`);
  };

  const readTurns = async (turnIds: readonly string[]): Promise<readonly SessionTurnRead[]> => {
    assertOpen();
    if (turnIds.length === 0) return [];
    await ensureReady();
    const uniqueTurnIds = [...new Set(turnIds)];
    const idsMap = new Map<string, readonly Uint8Array[]>();
    for (let offset = 0; offset < uniqueTurnIds.length; offset += 256) {
      const found = await history.readVisiblePrimaryTurnIdsByBusinessIds(
        uniqueTurnIds.slice(offset, offset + 256)
      );
      for (const [businessId, list] of found) idsMap.set(businessId, list);
    }
    const canonicalIds = await selectAuthoritativePrimaryTurnIds(idsMap);
    const physicalIds = uniqueTurnIds
      .map((id) => canonicalIds.get(id))
      .filter((id): id is Uint8Array => id !== undefined);
    const primaries: VisibleMessageEntry['primary'][] = [];
    for (let offset = 0; offset < physicalIds.length; offset += 256) {
      const loaded = await history.readVisibleMessagesByTurnIds(
        physicalIds.slice(offset, offset + 256)
      );
      primaries.push(...loaded);
    }
    assertOpen();
    const visibleEntries: VisibleMessageEntry[] = await Promise.all(
      primaries.map(async (primary) => ({
        primary,
        states: await history.listStateSegments(primary.turnId),
      }))
    );
    assertOpen();
    const byId = new Map(
      (await projectVisibleEntries(visibleEntries)).map((entry) => [entry.id, entry])
    );
    assertOpen();
    return turnIds.map((id) => {
      const entry = byId.get(id);
      return entry
        ? { state: 'ready' as const, turn: clone(entry) as SessionTurn }
        : { state: 'missing' as const };
    });
  };

  const readMetadata = async (): Promise<readonly SessionHistoryMetadata[]> => {
    const all = await readSnapshot();
    return readSessionHistoryMetadata({
      readDirectory: () => all.map((entry, idx) => createRoostDirectoryRow(idx, entry)),
    });
  };

  const count = async (): Promise<number> => {
    await ensureReady();
    const visible = await filterLatestVisibleEntries(await history.readVisiblePrimaries());
    assertOpen();
    return visible.length;
  };

  const compareTurnOrder = async (
    leftTurnId: string,
    rightTurnId: string
  ): Promise<-1 | 0 | 1 | null> => {
    await ensureReady();
    if (leftTurnId === rightTurnId) {
      const found = await history.readVisiblePrimaryTurnIdsByBusinessIds([leftTurnId]);
      const canonical = await selectAuthoritativePrimaryTurnIds(found);
      return canonical.has(leftTurnId) ? 0 : null;
    }
    const found = await history.readVisiblePrimaryTurnIdsByBusinessIds([leftTurnId, rightTurnId]);
    const canonical = await selectAuthoritativePrimaryTurnIds(found);
    const left = canonical.get(leftTurnId);
    const right = canonical.get(rightTurnId);
    if (!left || !right) return null;
    const len = Math.min(left.length, right.length);
    for (let i = 0; i < len; i += 1) {
      if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
    }
    return left.length < right.length ? -1 : left.length > right.length ? 1 : 0;
  };

  const readTurnOutput = async (userTurnId: string): Promise<SessionEntry[]> => {
    const entries = await readSnapshot();
    const rows = entries.map((entry, idx) => createRoostDirectoryRow(idx, entry));
    return selectTurnOutput(
      entries.length,
      userTurnId,
      (index) => rows[index]?.scalars,
      (index) => (entries[index] ? clone(entries[index]!) : undefined)
    );
  };

  const acceptUserTurn = (
    entry: SessionTurn,
    options?: { readonly expectedUserId?: string }
  ): Promise<NativeRoostAcceptedUserTurn> =>
    serializeWrite(async () => {
      assertOpen();
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        hasUnsafePrototypeOrProtoKey(entry) ||
        entry.role !== 'user' ||
        typeof entry.id !== 'string' ||
        entry.id.trim().length === 0 ||
        entry.id.trim() !== entry.id ||
        typeof entry.timestamp !== 'string' ||
        entry.timestamp.trim().length === 0
      ) {
        throw new Error('Native Roost direct write requires a valid user turn');
      }
      if (options?.expectedUserId !== undefined && entry.userId !== options.expectedUserId) {
        throw new Error('native_roost_user_id_mismatch');
      }
      const encrypted = isEncrypted();
      if (encrypted) {
        if (
          !Object.hasOwn(entry, 'e2eeIntent') ||
          decodeE2eeIntentRecord((entry as { e2eeIntent?: unknown }).e2eeIntent)?.kind !==
            E2EE_INTENT_KIND.memberInput
        ) {
          throw new Error('Encrypted user turn requires a signed e2eeIntent');
        }
      }
      const normalizedEntry = toStorageJson(entry);
      await ensureReady();
      const matched = await findMatchingPrimarySegment(entry.id, normalizedEntry);
      if (matched === 'conflict') throw new StoreError('conflict', 'User turn identity conflict');
      if (matched) {
        return { turnId: entry.id, active: matched.active };
      }
      const latest = await history.latestSealedTurn();
      assertOpen();
      try {
        await history.accept(
          {
            kind: 'message',
            businessId: entry.id,
            segmentId: 'primary',
            parents: latest ? [latest] : [],
            content: fromApplicationJson(normalizedEntry),
          },
          { seal: true }
        );
        return { turnId: entry.id, active: true };
      } catch (error) {
        const raced = await findMatchingPrimarySegment(entry.id, normalizedEntry).catch(
          () => 'unknown' as const
        );
        if (
          raced &&
          raced !== 'conflict' &&
          raced !== 'unknown' &&
          error instanceof StoreError &&
          error.code === 'conflict'
        ) {
          return { turnId: entry.id, active: raced.active };
        }
        throw error;
      }
    });

  const lookupUserTurn = async (entry: SessionTurn): Promise<NativeRoostLookupUserTurnResult> => {
    assertOpen();
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      hasUnsafePrototypeOrProtoKey(entry) ||
      typeof entry.id !== 'string' ||
      entry.id.trim().length === 0 ||
      entry.id.trim() !== entry.id
    ) {
      throw new Error('Native Roost lookup requires a valid user turn');
    }
    const normalizedEntry = toStorageJson(entry);
    await ensureReady({ skipColdPull: true });
    let pulled = !adapter.isCloudSynced();
    if (adapter.isCloudSynced()) {
      pulled = await adapter.syncStream(streamId, { pullOnly: true, timeoutMs: 5_000 });
      assertOpen();
      await history.catchUpIndex();
      assertOpen();
    }
    const matched = await findMatchingPrimarySegment(entry.id, normalizedEntry);
    assertOpen();
    if (matched === 'conflict') throw new StoreError('conflict', 'User turn identity conflict');
    if (matched) {
      return { status: 'accepted', turnId: entry.id, active: matched.active };
    }
    if (!pulled) {
      throw new RoostCloudHistoryTransportError();
    }
    return { status: 'unobserved' };
  };

  const writeTurnReplacement = async (
    turnId: string,
    turn: SessionTurn,
    latest: VisibleMessageEntry,
    existing: SessionEntry
  ): Promise<void> => {
    if (
      !turn ||
      typeof turn !== 'object' ||
      Array.isArray(turn) ||
      hasUnsafePrototypeOrProtoKey(turn)
    ) {
      throw new Error(`Invalid Roost turn replacement for ${turnId}`);
    }
    if (turn.id !== turnId) throw new Error(`Cannot change Roost turn id ${turnId}`);
    if (typeof turn.timestamp !== 'string') {
      throw new Error(`Roost turn ${turnId} must include a timestamp`);
    }
    if (existing.role !== turn.role) {
      throw new Error(`Cannot change Roost turn role for ${turnId}`);
    }
    const isOwnPrimary = bytesHex(latest.primary.owner) === localOwnerHex;
    if (!latest.primary.sealed && !isOwnPrimary) {
      throw new Error(`Cannot replace unsealed foreign Roost turn ${turnId}`);
    }
    const normalizedEntry = toStorageJson(turn);
    if (isEncrypted()) {
      if (
        normalizedEntry === null ||
        typeof normalizedEntry !== 'object' ||
        Array.isArray(normalizedEntry)
      ) {
        throw new Error(`Invalid Roost turn replacement for ${turnId}`);
      }
      const primaryContent = toApplicationJson(latest.primary.content);
      const sanitized = sanitizeInheritedInvalidRoostFields(
        primaryContent,
        normalizedEntry as Record<string, unknown>
      );
      if (!isValidRoostDispatchScalars(sanitized)) {
        throw new Error(`Invalid Roost turn scalar fields for ${turnId}`);
      }
      if (turn.role === 'assistant') {
        if (!isOwnPrimary) {
          throw new Error(`Cannot replace foreign encrypted assistant Roost turn ${turnId}`);
        }
      } else if (turn.role === 'user') {
        if (!isOwnPrimary) {
          throw new Error(`Cannot replace foreign encrypted user Roost turn ${turnId}`);
        }
        if (!preservesImmutableEncryptedUserFields(primaryContent, sanitized)) {
          throw new Error(`Cannot modify immutable encrypted user fields for ${turnId}`);
        }
      } else if (turn.role === 'system') {
        if (!isOwnPrimary && !isValidEncryptedProposalOutcomeUpdate(primaryContent, sanitized)) {
          throw new Error(`Cannot modify immutable encrypted system fields for ${turnId}`);
        }
      } else if (!isOwnPrimary) {
        throw new Error(`Cannot replace foreign encrypted Roost turn ${turnId}`);
      }
    }
    assertOpen();
    await history.acceptState({
      businessId: turnId,
      primaryTurnId: latest.primary.turnId,
      suffix: randomUUID(),
      content: fromApplicationJson(normalizedEntry),
      parents: [],
      seal: true,
    });
  };

  const replaceTurn = (turnId: string, turn: SessionTurn): Promise<void> =>
    serializeWrite(async () => {
      assertOpen();
      if (
        !turn ||
        typeof turn !== 'object' ||
        Array.isArray(turn) ||
        hasUnsafePrototypeOrProtoKey(turn)
      ) {
        throw new Error(`Invalid Roost turn replacement for ${turnId}`);
      }
      if (turn.id !== turnId) throw new Error(`Cannot change Roost turn id ${turnId}`);
      if (typeof turn.timestamp !== 'string') {
        throw new Error(`Roost turn ${turnId} must include a timestamp`);
      }
      await ensureReady();
      const visible = await history.readVisibleByBusinessId(turnId);
      const latest = selectAuthoritativeVisibleEntry(visible);
      if (!latest) throw new Error(`Roost turn ${turnId} not found`);
      const [existing] = await projectVisibleEntries([latest]);
      if (!existing) throw new Error(`Roost turn ${turnId} not found`);
      await writeTurnReplacement(turnId, turn, latest, existing);
    });

  const applyHistoryAction = (action: HistoryAction): Promise<SessionActionResult> =>
    serializeWrite(async () => {
      assertOpen();
      if (
        !action ||
        typeof action !== 'object' ||
        Array.isArray(action) ||
        hasUnsafePrototypeOrProtoKey(action)
      ) {
        throw new Error('Invalid Roost history action');
      }
      await ensureReady();
      if (action.kind === 'bot-action-resolved' || action.kind === 'user-status') {
        const visible = await history.readVisibleByBusinessId(action.turnId);
        const latest = selectAuthoritativeVisibleEntry(visible);
        if (!latest) return { matched: false };
        const [existing] = await projectVisibleEntries([latest]);
        if (!existing) return { matched: false };
        const reduced = reduceHistoryAction([clone(existing)], action);
        if (!reduced.matched || !reduced.turns[0]) return { matched: false };
        const updated = reduced.turns[0];
        if (jsonValueEqual(toStorageJson(existing), toStorageJson(updated))) {
          return { matched: true };
        }
        await writeTurnReplacement(action.turnId, updated, latest, existing);
        return { matched: true };
      }
      if (action.kind === 'bot-output') {
        let targetId = action.turnId;
        if (!targetId) {
          const all = await readSnapshot();
          for (let i = all.length - 1; i >= 0; i -= 1) {
            const candidate = all[i]!;
            if (
              candidate.role === 'assistant' &&
              candidate.finished !== true &&
              candidate.endedAt === undefined
            ) {
              targetId = candidate.id;
              break;
            }
          }
        }
        if (!targetId) return { matched: false };
        const visible = await history.readVisibleByBusinessId(targetId);
        const latest = selectAuthoritativeVisibleEntry(visible);
        if (!latest) return { matched: false };
        const [existing] = await projectVisibleEntries([latest]);
        if (!existing) return { matched: false };
        const reduced = reduceHistoryAction([clone(existing)], action);
        if (!reduced.matched || !reduced.turns[0]) return { matched: false };
        const updated = reduced.turns[0];
        if (jsonValueEqual(toStorageJson(existing), toStorageJson(updated))) {
          return { matched: true };
        }
        await writeTurnReplacement(targetId, updated, latest, existing);
        return { matched: true };
      }
      if (action.kind === 'upsert-turn') {
        const turn = action.turn;
        if (
          !turn ||
          typeof turn !== 'object' ||
          Array.isArray(turn) ||
          hasUnsafePrototypeOrProtoKey(turn) ||
          typeof turn.id !== 'string' ||
          turn.id.trim().length === 0 ||
          turn.id.trim() !== turn.id ||
          typeof turn.timestamp !== 'string' ||
          turn.timestamp.trim().length === 0
        ) {
          throw new Error('upsert-turn requires a valid turn');
        }
        const visible = await history.readVisibleByBusinessId(turn.id);
        const latest = selectAuthoritativeVisibleEntry(visible);
        if (latest) {
          const [existing] = await projectVisibleEntries([latest]);
          if (existing) {
            if (jsonValueEqual(toStorageJson(existing), toStorageJson(turn))) {
              return { matched: true };
            }
            await writeTurnReplacement(turn.id, turn, latest, existing);
            return { matched: true };
          }
        }
        if (
          isEncrypted() &&
          turn.role === 'user' &&
          (!Object.hasOwn(turn, 'e2eeIntent') ||
            decodeE2eeIntentRecord((turn as { e2eeIntent?: unknown }).e2eeIntent)?.kind !==
              E2EE_INTENT_KIND.memberInput)
        ) {
          throw new Error('Encrypted user turn requires a signed e2eeIntent');
        }
        const latestPrimary = await history.latestSealedTurn();
        assertOpen();
        await history.accept(
          {
            kind: 'message',
            businessId: turn.id,
            segmentId: 'primary',
            parents: latestPrimary ? [latestPrimary] : [],
            content: fromApplicationJson(toStorageJson(turn)),
          },
          { seal: true }
        );
        return { matched: true };
      }
      throw new Error(`native_roost_history_action_unsupported:${action.kind}`);
    });

  const respondPermission = (
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean> =>
    serializeWrite(async () => {
      assertOpen();
      if (!requestId.trim()) return false;
      if (
        !outcome ||
        typeof outcome !== 'object' ||
        Array.isArray(outcome) ||
        hasUnsafePrototypeOrProtoKey(outcome) ||
        !PermissionOutcomeSchema.safeParse(outcome).success
      ) {
        throw new Error('Invalid permission outcome');
      }
      const encrypted = isEncrypted();
      if (encrypted) {
        if (!Object.hasOwn(outcome, 'e2eeIntent')) {
          throw new Error('Encrypted permission response requires a signed e2eeIntent');
        }
        const decodedIntent = decodeE2eeIntentRecord(
          (outcome as { e2eeIntent?: unknown }).e2eeIntent
        );
        if (!decodedIntent || decodedIntent.kind !== E2EE_INTENT_KIND.permissionResponse) {
          throw new Error('Encrypted permission response requires a signed e2eeIntent');
        }
      }
      await ensureReady();
      let targetTurnId = options?.turnId;
      let targetEntry: SessionEntry | undefined;

      if (targetTurnId) {
        const visible = await history.readVisibleByBusinessId(targetTurnId);
        const selected = selectAuthoritativeVisibleEntry(visible);
        if (selected) {
          const [projected] = await projectVisibleEntries([selected]);
          if (projected && projected.role === 'assistant') {
            targetEntry = projected;
          }
        }
      } else {
        let before: Uint8Array | undefined;
        let prevBoundaryHex: string | undefined;
        for (;;) {
          assertOpen();
          const page = await history.readVisiblePrimaryPage(
            before
              ? { before, limit: DEFAULT_SCAN_PAGE_SIZE }
              : { latest: true, limit: DEFAULT_SCAN_PAGE_SIZE }
          );
          assertOpen();
          const latestVisible = await filterLatestVisibleEntries(page.entries);
          const entries = await projectVisibleEntries(latestVisible);
          for (let i = entries.length - 1; i >= 0; i -= 1) {
            const candidate = entries[i]!;
            if (candidate.role !== 'assistant') continue;
            if (
              candidate.items?.some(
                (item) =>
                  item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
              )
            ) {
              targetEntry = candidate;
              targetTurnId = candidate.id;
              break;
            }
          }
          if (targetEntry || !page.hasMore || !page.oldestTurnId) break;
          const nextBoundaryHex = bytesHex(page.oldestTurnId);
          if (nextBoundaryHex === prevBoundaryHex) break;
          prevBoundaryHex = nextBoundaryHex;
          before = page.oldestTurnId;
        }
      }

      if (!targetEntry || !targetTurnId) return false;
      const toolCall = targetEntry.items?.find(
        (item) => item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
      );
      if (
        !toolCall ||
        toolCall.type !== 'tool_call' ||
        !toolCall.permissionRequest ||
        toolCall.permissionRequest.outcome !== undefined
      ) {
        return false;
      }

      assertOpen();
      await history.respondPermission({
        requestId,
        assistantBusinessId: targetTurnId,
        outcome: fromApplicationJson(toStorageJson(outcome)),
        parents: [],
      });
      return true;
    });

  const sync = async (options?: {
    readonly pullOnly?: boolean;
    readonly timeoutMs?: number;
  }): Promise<boolean> => {
    if (closed || adapter.isClosed()) {
      throw new StoreError('closed', `Native Roost session ${sessionId} is closed`);
    }
    if (isNativeNamespaceReceiveHalted(adapter.repoClient, workspaceId)) {
      return false;
    }
    return await adapter.syncStream(streamId, options);
  };

  const getSyncState = async (): Promise<RoostHistorySyncState> => {
    if (closed || adapter.isClosed()) {
      return { source: 'streams', phase: 'refused', httpStatus: 403, writeBlocked: true };
    }
    if (isNativeNamespaceReceiveHalted(adapter.repoClient, workspaceId)) {
      throw new Error('e2ee_upgrade_required');
    }
    if (!adapter.isCloudSynced()) {
      return { source: 'streams', phase: 'ready' };
    }
    const remoteId = nativeNamespaceRemote(adapter.repoClient, workspaceId);
    if (!remoteId) {
      return { source: 'streams', phase: 'retrying' };
    }
    const statuses = await adapter.repoClient
      .getRemoteStatus(workspaceId, remoteId)
      .catch(() => []);
    if (closed || adapter.isClosed()) {
      return { source: 'streams', phase: 'refused', httpStatus: 403, writeBlocked: true };
    }
    if (isNativeNamespaceReceiveHalted(adapter.repoClient, workspaceId)) {
      throw new Error('e2ee_upgrade_required');
    }
    if (statuses.length === 0) {
      return { source: 'streams', phase: 'retrying' };
    }
    const localWriter = nativeWriteOptions(adapter.repoClient, workspaceId).writer;
    const writerState = nativeWriterState(adapter.repoClient, workspaceId);
    const localWriterPermanentlyBlocked = writerState === 'read-only' || writerState === 'retired';
    for (const status of statuses) {
      if (status.paused || status.health === 'paused') {
        return { source: 'streams', phase: 'retrying' };
      }
      const streamBlocks = status.blockedRooms.filter((blocked) =>
        isLocalRoostRoomBlocked(blocked, streamId, localWriter)
      );
      if (streamBlocks.length > 0) {
        const permanentlyRefused = streamBlocks.some(
          (blocked) =>
            blocked.kind === 'invalid_frame' ||
            (blocked.direction === 'seal' &&
              blocked.kind === 'unauthorized' &&
              localWriterPermanentlyBlocked)
        );
        if (permanentlyRefused || status.health === 'write_denied') {
          return { source: 'streams', phase: 'refused', httpStatus: 403, writeBlocked: true };
        }
        return { source: 'streams', phase: 'retrying' };
      }
      if (status.health === 'write_denied') {
        return { source: 'streams', phase: 'refused', httpStatus: 403, writeBlocked: true };
      }
      if (
        status.health === 'auth_required' ||
        status.health === 'retrying' ||
        (status.health === 'protection_blocked' && status.blockedRooms.length === 0)
      ) {
        return { source: 'streams', phase: 'retrying' };
      }
      if (status.health === 'catching_up') {
        return { source: 'streams', phase: 'syncing' };
      }
    }
    return { source: 'streams', phase: 'ready' };
  };

  const classifyEvents = async (
    events: readonly NativeRoostEventRecord[]
  ): Promise<SessionDataChange | undefined> => {
    const byTurnHex = new Map<string, { turnId: Uint8Array; hasCreate: boolean }>();
    for (const record of events) {
      if (record.event.kind !== 'changed') continue;
      const update = record.event.update;
      const key = bytesHex(update.turnId);
      const existing = byTurnHex.get(key);
      if (existing) {
        if (update.seq === 0n) existing.hasCreate = true;
      } else {
        byTurnHex.set(key, { turnId: update.turnId, hasCreate: update.seq === 0n });
      }
    }
    if (byTurnHex.size === 0) return undefined;

    const changedIds = new Set<string>();
    for (const { turnId, hasCreate } of byTurnHex.values()) {
      const snap = await stream.readTurn(turnId);
      if (snap.kind !== 'found') return { kind: 'structure' };
      let envelope: unknown;
      try {
        envelope = JSON.parse(snap.turn.contentJson);
      } catch {
        return { kind: 'structure' };
      }
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        return { kind: 'structure' };
      }
      const env = envelope as Record<string, unknown>;
      const meta = env.lodyHistory;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        return { kind: 'structure' };
      }
      const metaObj = meta as Record<string, unknown>;
      const kind = metaObj.kind;
      const businessId = metaObj.businessId;
      const segmentId = metaObj.segmentId;
      if (
        metaObj.version !== '1' ||
        typeof kind !== 'string' ||
        typeof businessId !== 'string' ||
        typeof segmentId !== 'string'
      ) {
        return { kind: 'structure' };
      }
      if (kind === 'supersession') return { kind: 'structure' };
      if (kind === 'message') {
        if (isPrimarySegmentId(segmentId)) {
          if (hasCreate) return { kind: 'structure' };
          changedIds.add(businessId);
          continue;
        }
        if (stateTargetTurnId(segmentId)) {
          changedIds.add(businessId);
          continue;
        }
        return { kind: 'structure' };
      }
      if (kind === 'permission_response') {
        const payload = env.content;
        if (
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          typeof (payload as Record<string, unknown>).assistantBusinessId === 'string' &&
          (payload as Record<string, unknown>).assistantBusinessId
        ) {
          changedIds.add((payload as Record<string, unknown>).assistantBusinessId as string);
          continue;
        }
        return { kind: 'structure' };
      }
      return { kind: 'structure' };
    }
    return changedIds.size > 0 ? { kind: 'changed', ids: [...changedIds] } : undefined;
  };

  const observe = (listener: (change: SessionDataChange) => void) => {
    let active = true;
    const closeController = new AbortController();
    let stopChanges: (() => void) | undefined;
    let lastEventCursor: bigint | undefined;
    let pendingTargetCursor: bigint | null | undefined;
    let draining = false;
    let settleInitial: ((error?: unknown) => void) | undefined;

    const closedError = () =>
      new StoreError('closed', `Native Roost observation closed for ${sessionId}`);
    const abortSignal = AbortSignal.any([closeController.signal, adapter.closeSignal]);

    const awaitOrClose = <T>(work: Promise<T>): Promise<T> => {
      if (abortSignal.aborted || !active || closed || adapter.isClosed()) {
        return Promise.reject(closedError());
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(closedError());
        abortSignal.addEventListener('abort', onAbort, { once: true });
        work.then(
          (value) => {
            abortSignal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error: unknown) => {
            abortSignal.removeEventListener('abort', onAbort);
            reject(error);
          }
        );
      });
    };

    const emitChange = (change: SessionDataChange) => {
      if (!active || closed) return;
      try {
        listener(change);
      } catch (error) {
        console.error(`Native Roost session observer failed for ${sessionId}`, error);
      }
    };

    const drain = async () => {
      if (draining || !active || closed) return;
      draining = true;
      try {
        while (active && !closed && pendingTargetCursor !== undefined) {
          const target = pendingTargetCursor;
          pendingTargetCursor = undefined;
          if (target === null) {
            lastEventCursor = undefined;
            emitChange({ kind: 'structure' });
            continue;
          }
          if (lastEventCursor === undefined) {
            lastEventCursor = target;
            emitChange({ kind: 'structure' });
            continue;
          }
          if (target <= lastEventCursor) continue;
          let changeToEmit: SessionDataChange | undefined;
          try {
            const events = await stream.eventsAfter(lastEventCursor, BigInt(OBSERVE_EVENTS_LIMIT));
            if (!active || closed) return;
            if (events.length === 0) {
              lastEventCursor = target;
              changeToEmit = { kind: 'structure' };
            } else {
              const lastLoaded = events.at(-1)!.cursor;
              lastEventCursor = lastLoaded > target ? lastLoaded : target;
              if (events.length >= OBSERVE_EVENTS_LIMIT) {
                changeToEmit = { kind: 'structure' };
              } else {
                changeToEmit = await classifyEvents(events);
              }
            }
          } catch {
            if (!active || closed) return;
            lastEventCursor = target;
            changeToEmit = { kind: 'structure' };
          }
          if (!active || closed) return;
          if (changeToEmit) emitChange(changeToEmit);
        }
      } finally {
        draining = false;
      }
    };

    const enqueue = (cursor: bigint | null) => {
      if (!active || closed) return;
      if (cursor === null) {
        pendingTargetCursor = null;
      } else if (pendingTargetCursor !== null) {
        pendingTargetCursor =
          pendingTargetCursor === undefined || cursor > pendingTargetCursor
            ? cursor
            : pendingTargetCursor;
      }
      void drain().catch(() => {});
    };

    const closeObserver = () => {
      if (!active) return;
      active = false;
      activeObservers.delete(closeObserver);
      if (!closeController.signal.aborted) {
        closeController.abort(closedError());
      }
      stopChanges?.();
      stopChanges = undefined;
      const pending = settleInitial;
      settleInitial = undefined;
      pending?.(closedError());
    };
    activeObservers.add(closeObserver);

    const ready = (async () => {
      assertOpen();
      if (!active || closed) throw closedError();
      await awaitOrClose(adapter.ensureRoom(streamId));
      assertOpen();
      if (!active || closed) throw closedError();
      await awaitOrClose(
        syncNativeColdRooms(adapter.repoClient, workspaceId, [room], { once: true })
      );
      assertOpen();
      if (!active || closed) throw closedError();
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          settleInitial = undefined;
          if (error !== undefined) reject(error);
          else resolve();
        };
        settleInitial = finish;
        if (!active || closed || abortSignal.aborted) {
          finish(closedError());
          return;
        }
        const unsub = adapter.onChanges(
          streamId,
          (cursor) => {
            enqueue(cursor);
          },
          {
            onInitialOpen: (result) => {
              if (!active || closed) {
                finish(closedError());
                return;
              }
              if (result.ok) {
                lastEventCursor = result.cursor ?? 0n;
                finish();
              } else {
                finish(result.error);
              }
            },
          }
        );
        if (!active || closed) {
          unsub();
          finish(closedError());
          return;
        }
        stopChanges = unsub;
      });
    })().catch((error: unknown) => {
      const normalized =
        !closed &&
        active &&
        !adapter.isClosed() &&
        isNativeNamespaceReceiveHalted(adapter.repoClient, workspaceId) &&
        error instanceof StoreError &&
        error.code === 'closed'
          ? new Error('e2ee_upgrade_required')
          : error;
      closeObserver();
      throw normalized;
    });
    ready.catch(() => {});

    return {
      ready,
      close: closeObserver,
    };
  };

  return {
    workspaceId,
    sessionId,
    streamId,
    readPage,
    readTurns,
    readSnapshot,
    readMetadata,
    count,
    compareTurnOrder,
    readTurnOutput,
    acceptUserTurn,
    lookupUserTurn,
    replaceTurn,
    respondPermission,
    applyHistoryAction,
    sync,
    getSyncState,
    observe,
    activeObserverCount: () => activeObservers.size,
    close: () => {
      closed = true;
      for (const stop of [...activeObservers]) stop();
      activeObservers.clear();
    },
  };
}
