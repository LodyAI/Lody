import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  RoostCloudHistoryTransportError,
  SESSION_HISTORY_READ_MAX_PAGE,
  buildReplayPromptFromHistory,
  getMachineRoomId,
  machineSupportsE2eeRoostStreams,
  resolveLatestSessionGoalFromHistory,
  type MachineMeta,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  createRoostDirectoryRow,
  createRoostSessionData,
  historyQueryRow,
  isValidRoostPrimaryContent,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  projectRoostEntry,
  readSessionHistoryMetadata,
  selectTranscriptHistoryPositions,
  selectTurnOutput,
  type HistoryAction,
  type HistoryQueryRow,
  type RoostPermissionResponseRecord,
  type SessionDataChangeListener,
  type SessionDirectoryRow,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
  type SessionHistoryReader,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';
import {
  toApplicationJson,
  type NodeLodyHistory,
  type VisibleMessageEntry,
  type VisiblePrimaryPage,
} from '@loro-dev/roost/lody-history';
import type { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import { acquireRoostStreamsSyncOwner, createRoostNodeSessionServices } from './roost-node-session';
import { RoostStreamsSyncLegacy, isRoostHandleReleaseUnconfirmed } from './roost-streams-sync';
import {
  createRoostSessionBackendFactory,
  type RoostSessionBackendServices,
} from './roost-session-backend';
import type { SessionBackend, SessionBackendFactory } from './session-backend';
import type {
  RecentRemoteWriteRecord,
  RemoteWriteNote,
  RoostRemoteReadRoomHandle,
  RoostRemoteReadSyncLegacy,
} from './roost-remote-read-sync';

const PAGE_SIZE = 40;
const HEX_32 = /^[0-9a-f]{32}$/;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const unhex = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'hex'));
const clone = <T>(value: T): T => structuredClone(value);
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.byteLength === b.byteLength && a.every((byte, idx) => byte === b[idx]);
const isAssistantPrimary = (content: unknown): boolean =>
  typeof content === 'object' &&
  content !== null &&
  !Array.isArray(content) &&
  (content as Record<string, unknown>).role === 'assistant';

function selectValidVisibleEntry(
  entries: readonly VisibleMessageEntry[],
  encrypted: boolean
): VisibleMessageEntry | undefined {
  const valid = entries.filter((item) =>
    isValidRoostPrimaryContent(toApplicationJson(item.primary.content), item.primary.businessId)
  );
  if (valid.length === 0) return undefined;
  if (
    encrypted &&
    valid.length > 1 &&
    isAssistantPrimary(toApplicationJson(valid[0]!.primary.content))
  ) {
    return valid[0];
  }
  return valid.at(-1);
}

async function selectCanonicalPrimaryTurnIds(
  history: NodeLodyHistory,
  turnIdsByBusinessId: ReadonlyMap<string, readonly Uint8Array[]>,
  encrypted: boolean,
  knownPrimariesByTurnHex?: ReadonlyMap<string, VisibleMessageEntry['primary']>
): Promise<Map<string, Uint8Array>> {
  const selected = new Map<string, Uint8Array>();
  const groups: Array<{ businessId: string; turnIds: readonly Uint8Array[] }> = [];
  const toFetch: Uint8Array[] = [];
  const fetchedKeys = new Set<string>();
  for (const [businessId, turnIds] of turnIdsByBusinessId) {
    if (turnIds.length === 0) continue;
    groups.push({ businessId, turnIds });
    for (const turnId of turnIds) {
      const key = hex(turnId);
      if (!knownPrimariesByTurnHex?.has(key) && !fetchedKeys.has(key)) {
        fetchedKeys.add(key);
        toFetch.push(turnId);
      }
    }
  }
  if (groups.length === 0) return selected;

  const fetchedByHex = new Map<string, VisibleMessageEntry['primary']>();
  for (let offset = 0; offset < toFetch.length; offset += 256) {
    const primaries = await history.readVisibleMessagesByTurnIds(
      toFetch.slice(offset, offset + 256)
    );
    for (const primary of primaries) {
      fetchedByHex.set(hex(primary.turnId), primary);
    }
  }
  for (const { businessId, turnIds } of groups) {
    const valid: Array<{ turnId: Uint8Array; content: Record<string, unknown> }> = [];
    for (const turnId of turnIds) {
      const key = hex(turnId);
      const primary = knownPrimariesByTurnHex?.get(key) ?? fetchedByHex.get(key);
      const content = primary ? toApplicationJson(primary.content) : undefined;
      if (isValidRoostPrimaryContent(content, businessId)) {
        valid.push({ turnId, content });
      }
    }
    if (valid.length === 0) continue;
    selected.set(
      businessId,
      encrypted && isAssistantPrimary(valid[0]!.content) ? valid[0]!.turnId : valid.at(-1)!.turnId
    );
  }
  return selected;
}

const queryRow = (entry: SessionHistoryInput, visibility = false): HistoryQueryRow =>
  historyQueryRow(
    entry,
    {
      field: (value, key) =>
        value && typeof value === 'object' ? Reflect.get(value, key) : undefined,
      scalar: (value) => value,
      length: (value) => (Array.isArray(value) ? value.length : 0),
      at: (value, index) => (value as unknown[])[index],
    },
    visibility
  );

async function filterLatestVisibleEntries(
  history: NodeLodyHistory,
  items: readonly VisibleMessageEntry[],
  encrypted = false
): Promise<VisibleMessageEntry[]> {
  const businessIds = [...new Set(items.map((item) => item.primary.businessId))];
  if (businessIds.length === 0) return [];
  const knownByTurnHex = new Map<string, VisibleMessageEntry['primary']>();
  for (const item of items) knownByTurnHex.set(hex(item.primary.turnId), item.primary);
  const latestByBusinessId = new Map<string, Uint8Array>();
  for (let offset = 0; offset < businessIds.length; offset += 256) {
    const batch = await history.readVisiblePrimaryTurnIdsByBusinessIds(
      businessIds.slice(offset, offset + 256)
    );
    const canonical = await selectCanonicalPrimaryTurnIds(
      history,
      batch,
      encrypted,
      knownByTurnHex
    );
    for (const [businessId, turnId] of canonical) {
      latestByBusinessId.set(businessId, turnId);
    }
  }
  return items.filter((item) => {
    if (
      !isValidRoostPrimaryContent(toApplicationJson(item.primary.content), item.primary.businessId)
    )
      return false;
    const latest = latestByBusinessId.get(item.primary.businessId);
    return latest !== undefined && hex(latest) === hex(item.primary.turnId);
  });
}

async function projectVisibleEntries(
  history: NodeLodyHistory,
  visible: readonly VisibleMessageEntry[],
  encrypted = false
): Promise<SessionEntry[]> {
  const permissionCache = new Map<string, Promise<RoostPermissionResponseRecord[]>>();
  const loadResponses = (requestId: string): Promise<RoostPermissionResponseRecord[]> => {
    let pending = permissionCache.get(requestId);
    if (!pending) {
      pending = history.listPermissionResponses(requestId).then((messages) => {
        const parsed: RoostPermissionResponseRecord[] = [];
        for (const msg of messages) {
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
    const ignoreForeignStates =
      item.primary.sealed === false || (encrypted && isAssistantPrimary(primaryContent));
    const states = ignoreForeignStates
      ? item.states.filter((state) => bytesEqual(state.owner, item.primary.owner))
      : item.states;
    const stateContents = states.map((state) => toApplicationJson(state.content));
    let projected = projectRoostEntry(
      primaryContent,
      hex(item.primary.turnId),
      stateContents,
      undefined,
      { businessId: item.primary.businessId, strictState: false }
    );
    if (!encrypted) {
      const pendingRequestIds = collectPendingPermissionRequestIds(projected);
      if (pendingRequestIds.length > 0) {
        const responses = (
          await Promise.all(pendingRequestIds.map((id) => loadResponses(id)))
        ).flat();
        if (responses.length > 0) {
          projected = applyRoostPermissionResponses(projected, responses);
        }
      }
    }
    entries.push(normalizeRoostSessionEntry(item.primary.businessId, projected));
  }
  return entries;
}

async function decodeCursor(
  handle: RoostRemoteReadRoomHandle,
  cursor: string,
  encrypted = false
): Promise<Uint8Array> {
  if (HEX_32.test(cursor)) return unhex(cursor);
  if (cursor.startsWith('id:')) {
    const businessId = cursor.slice(3);
    if (businessId) {
      await handle.history.catchUpIndex();
      const lookup = async () => {
        const batch = await handle.history.readVisiblePrimaryTurnIdsByBusinessIds([businessId]);
        return (await selectCanonicalPrimaryTurnIds(handle.history, batch, encrypted)).get(
          businessId
        );
      };
      let turnId = await lookup();
      if (!turnId && handle.ready) {
        await handle.ensureBackwardSatisfied(async () => (await lookup()) !== undefined);
        await handle.history.catchUpIndex();
        turnId = await lookup();
        if (!turnId && !(await handle.readBackwardState()).reachedStart) {
          await handle.ensureBackfilledToStart();
          await handle.history.catchUpIndex();
          turnId = await lookup();
        }
      }
      if (turnId) return turnId;
    }
  }
  throw new Error('Roost history page cursor is stale or unknown');
}

function noteForHistoryAction(action: HistoryAction): RemoteWriteNote {
  if ('turnId' in action && typeof action.turnId === 'string' && action.turnId.length > 0) {
    return { mutatedTurnId: action.turnId };
  }
  if ('turn' in action && action.turn && typeof action.turn.id === 'string') {
    return { writtenTurnId: action.turn.id, mutatedTurnId: action.turn.id };
  }
  return { untargetedMutation: true };
}

async function toDirectoryPage(
  handle: RoostRemoteReadRoomHandle,
  page: VisiblePrimaryPage,
  forward?: { readonly hasPreviousCursor: boolean },
  encrypted = false
): Promise<SessionHistoryDirectoryPage> {
  const latestEntries = await filterLatestVisibleEntries(handle.history, page.entries, encrypted);
  const projected = await projectVisibleEntries(handle.history, latestEntries, encrypted);
  const rows: SessionDirectoryRow[] = projected.map((entry, idx) =>
    createRoostDirectoryRow(
      undefined,
      entry,
      latestEntries[idx] ? hex(latestEntries[idx]!.primary.turnId) : undefined
    )
  );
  if (forward) {
    const olderCursor =
      forward.hasPreviousCursor && page.oldestTurnId ? hex(page.oldestTurnId) : null;
    const forwardCursor = page.hasMore && page.newestTurnId ? hex(page.newestTurnId) : null;
    return {
      rows,
      hasMoreOlder: olderCursor !== null,
      cursor: olderCursor,
      hasMoreNewer: forwardCursor !== null,
      forwardCursor,
    };
  }
  const back = await handle.readBackwardState();
  const moreBehind = page.hasMore || !(back.reachedStart || !handle.ready);
  const cursor = page.oldestTurnId && moreBehind ? hex(page.oldestTurnId) : null;
  return {
    rows,
    hasMoreOlder: cursor !== null,
    cursor,
  };
}

export type RoostRemoteReadSyncSource =
  | (() => RoostRemoteReadSyncLegacy | undefined)
  | {
      readonly getSync: () => RoostRemoteReadSyncLegacy | undefined;
      readonly subscribe: (sessionId: SessionId, listener: SessionDataChangeListener) => () => void;
    };

/**
 * Hybrid Stage 1 daemon services for remote-owned plaintext Roost sessions:
 * - Reads + live `observe()` run against a local read-only `roost-node` partial
 *   replica synced over Loro Streams (`RoostRemoteReadSyncLegacy`).
 * - Writes lazily delegate to the executing machine over Machine RPC so offline
 *   owners never block read-only inspection, MCP, automations, or export.
 */
export function createRoostRemoteReadSessionServices(
  doc: SessionDocument,
  syncSource: RoostRemoteReadSyncSource,
  writeFallbackFactory: SessionBackendFactory,
  meta?: Pick<SessionMeta, 'historyBackend'> | null,
  options?: { readonly directStreamsWrites?: boolean }
): RoostSessionBackendServices {
  const getSync = typeof syncSource === 'function' ? syncSource : syncSource.getSync;
  const subscribeSource = typeof syncSource === 'function' ? undefined : syncSource.subscribe;
  const sessionId = doc.sessionId;
  const encrypted = Boolean(doc.encryptedRepositoryDirectory);
  const readTimeoutMs = doc.transientRemoteSyncTimeoutMs;
  const directStreamsWrites = options?.directStreamsWrites === true;
  const allowWriteReadThrough = !directStreamsWrites && readTimeoutMs !== 0;
  let disposed = false;
  let writeBackendPromise: Promise<SessionBackend> | undefined;
  let resolvedWriteBackend: SessionBackend | undefined;
  const activeUnsubscribes = new Set<() => void>();

  const noteWrite = (note: RemoteWriteNote): void => {
    if (directStreamsWrites) return;
    getSync()?.noteRemoteWrite(sessionId, note);
  };

  const syncAfterDirectWrite = async (): Promise<void> => {
    if (!directStreamsWrites || disposed) return;
    await getSync()
      ?.syncSession(sessionId)
      .catch(() => {});
  };

  const readRecentWriteState = (): RecentRemoteWriteRecord | undefined =>
    allowWriteReadThrough ? getSync()?.getRecentRemoteWrite(sessionId) : undefined;

  const tryReadFromWriteBackend = async <T>(
    fn: (writeBackend: SessionBackend) => Promise<T>
  ): Promise<T | undefined> => {
    if (disposed) return undefined;
    try {
      const writeBackend = await getWriteBackend();
      return await fn(writeBackend);
    } catch {
      return undefined;
    }
  };

  const requireSync = (): RoostRemoteReadSyncLegacy => {
    if (disposed) throw new Error('Remote Roost history reader is disposed');
    const sync = getSync();
    if (!sync) throw new RoostCloudHistoryTransportError();
    return sync;
  };

  const withRoom = <A>(
    fn: (handle: RoostRemoteReadRoomHandle) => Promise<A>,
    options?: { readonly timeoutMs?: number; readonly sync?: boolean }
  ): Promise<A> => {
    const sync = requireSync();
    const timeoutMs = options?.timeoutMs ?? readTimeoutMs;
    return sync.withRoom(sessionId, fn, {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(options?.sync !== undefined ? { sync: options.sync } : {}),
    });
  };

  const getWriteBackend = async (): Promise<SessionBackend> => {
    if (disposed) throw new Error('Remote Roost history writer is disposed');
    if (resolvedWriteBackend) return resolvedWriteBackend;
    if (!writeBackendPromise) {
      writeBackendPromise = Promise.resolve()
        .then(() => writeFallbackFactory(doc, meta))
        .then(async (backend) => {
          if (disposed) {
            await Promise.resolve(backend.dispose?.()).catch(() => {});
            throw new Error('Remote Roost history writer is disposed');
          }
          resolvedWriteBackend = backend;
          return backend;
        })
        .catch((error) => {
          writeBackendPromise = undefined;
          throw error;
        });
    }
    return await writeBackendPromise;
  };

  const readPublishedSnapshot = async (): Promise<SessionEntry[]> =>
    await withRoom(async (handle) => {
      await handle.ensureBackfilledToStart();
      await handle.history.catchUpIndex();
      const visible = await filterLatestVisibleEntries(
        handle.history,
        await handle.history.readVisiblePrimaries(),
        encrypted
      );
      return await projectVisibleEntries(handle.history, visible, encrypted);
    });

  const sliceSnapshot = async (from: number, to: number) => {
    const all = await readPublishedSnapshot();
    const lo = Math.max(0, Math.min(from, all.length));
    const hi = Math.max(lo, Math.min(to, all.length));
    return { lo, slice: all.slice(lo, hi) };
  };

  const readLatestDirectoryPage = async (limit: number): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    return await withRoom(async (handle) => {
      if (handle.ready) {
        await handle.ensureBackwardSatisfied(
          async () => (await handle.history.countVisiblePrimaries(bounded)) >= bounded
        );
      }
      await handle.history.catchUpIndex();
      const page = await handle.history.readVisiblePrimaryPage({ latest: true, limit: bounded });
      return await toDirectoryPage(handle, page, undefined, encrypted);
    });
  };

  const readOlderDirectoryPage = async (
    cursor: string,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    return await withRoom(async (handle) => {
      const before = await decodeCursor(handle, cursor, encrypted);
      if (handle.ready) {
        await handle.ensureBackwardSatisfied(
          async () =>
            (await handle.history.readVisiblePrimaryPage({ before, limit: bounded })).entries
              .length >= bounded
        );
      }
      await handle.history.catchUpIndex();
      const page = await handle.history.readVisiblePrimaryPage({ before, limit: bounded });
      return await toDirectoryPage(handle, page, undefined, encrypted);
    });
  };

  const readOldestDirectoryPage = async (limit: number): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    return await withRoom(async (handle) => {
      await handle.ensureBackfilledToStart();
      await handle.history.catchUpIndex();
      const page = await handle.history.readVisiblePrimaryPage({ oldest: true, limit: bounded });
      return await toDirectoryPage(handle, page, { hasPreviousCursor: false }, encrypted);
    });
  };

  const readNewerDirectoryPage = async (
    cursor: string,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    return await withRoom(async (handle) => {
      if (handle.ready && !(await handle.readBackwardState()).reachedStart) {
        await handle.ensureBackfilledToStart();
      }
      const after = await decodeCursor(handle, cursor, encrypted);
      await handle.history.catchUpIndex();
      const page = await handle.history.readVisiblePrimaryPage({ after, limit: bounded });
      return await toDirectoryPage(handle, page, { hasPreviousCursor: true }, encrypted);
    });
  };

  const readTurnFromStreams = async (turnId: string): Promise<SessionTurnRead> =>
    await withRoom(async (handle) => {
      await handle.history.catchUpIndex();
      let visible = await handle.history.readVisibleByBusinessId(turnId);
      let entry = selectValidVisibleEntry(visible, encrypted);
      if (!entry && handle.ready) {
        await handle.ensureBackwardSatisfied(
          async () =>
            selectValidVisibleEntry(
              await handle.history.readVisibleByBusinessId(turnId),
              encrypted
            ) !== undefined
        );
        await handle.history.catchUpIndex();
        visible = await handle.history.readVisibleByBusinessId(turnId);
        entry = selectValidVisibleEntry(visible, encrypted);
        if (!entry && !(await handle.readBackwardState()).reachedStart) {
          await handle.ensureBackfilledToStart();
          await handle.history.catchUpIndex();
          visible = await handle.history.readVisibleByBusinessId(turnId);
          entry = selectValidVisibleEntry(visible, encrypted);
        }
      }
      if (!entry) return { state: 'missing' as const };
      const [projected] = await projectVisibleEntries(handle.history, [entry], encrypted);
      return projected
        ? { state: 'ready' as const, turn: clone(projected) as SessionTurn }
        : { state: 'missing' as const };
    });

  const readTurn = async (turnId: string): Promise<SessionTurnRead> => {
    const recent = readRecentWriteState();
    if (recent && (recent.hasUntargetedMutation || recent.mutatedTurnIds.has(turnId))) {
      const ownerRead = await tryReadFromWriteBackend((wb) => wb.readTurn(turnId));
      if (ownerRead !== undefined) return ownerRead;
    }
    const streamsRead = await readTurnFromStreams(turnId);
    if (streamsRead.state === 'missing' && recent?.writtenTurnIds.has(turnId)) {
      const ownerRead = await tryReadFromWriteBackend((wb) => wb.readTurn(turnId));
      if (ownerRead !== undefined) return ownerRead;
    }
    return streamsRead;
  };

  const readTurns = async (turnIds: readonly string[]): Promise<readonly SessionTurnRead[]> => {
    if (turnIds.length === 0) return [];
    return await withRoom(async (handle) => {
      await handle.history.catchUpIndex();
      const loadIdsMap = async (ids: readonly string[]) => {
        const map = new Map<string, readonly Uint8Array[]>();
        for (let offset = 0; offset < ids.length; offset += 256) {
          const found = await handle.history.readVisiblePrimaryTurnIdsByBusinessIds(
            ids.slice(offset, offset + 256)
          );
          for (const [businessId, list] of found) map.set(businessId, list);
        }
        return map;
      };
      const idsMap = await loadIdsMap(turnIds);
      let canonicalIds = await selectCanonicalPrimaryTurnIds(handle.history, idsMap, encrypted);
      let missingIds = turnIds.filter((id) => !canonicalIds.has(id));
      if (missingIds.length > 0 && handle.ready) {
        await handle.ensureBackwardSatisfied(async () => {
          const found = await loadIdsMap(missingIds);
          const valid = await selectCanonicalPrimaryTurnIds(handle.history, found, encrypted);
          return missingIds.every((id) => valid.has(id));
        });
        await handle.history.catchUpIndex();
        for (const [businessId, list] of await loadIdsMap(missingIds)) {
          idsMap.set(businessId, list);
        }
        canonicalIds = await selectCanonicalPrimaryTurnIds(handle.history, idsMap, encrypted);
        missingIds = turnIds.filter((id) => !canonicalIds.has(id));
        if (missingIds.length > 0 && !(await handle.readBackwardState()).reachedStart) {
          await handle.ensureBackfilledToStart();
          await handle.history.catchUpIndex();
          for (const [businessId, list] of await loadIdsMap(missingIds)) {
            idsMap.set(businessId, list);
          }
          canonicalIds = await selectCanonicalPrimaryTurnIds(handle.history, idsMap, encrypted);
        }
      }
      const physicalIds = turnIds
        .map((id) => canonicalIds.get(id))
        .filter((id): id is Uint8Array => id !== undefined);
      const primaries = physicalIds.length
        ? await handle.history.readVisibleMessagesByTurnIds(physicalIds)
        : [];
      const visibleEntries: VisibleMessageEntry[] = await Promise.all(
        primaries.map(async (primary) => ({
          primary,
          states: await handle.history.listStateSegments(primary.turnId),
        }))
      );
      const byId = new Map(
        (await projectVisibleEntries(handle.history, visibleEntries, encrypted)).map((entry) => [
          entry.id,
          entry,
        ])
      );
      return turnIds.map((id) => {
        const entry = byId.get(id);
        return entry
          ? { state: 'ready' as const, turn: clone(entry) as SessionTurn }
          : { state: 'missing' as const };
      });
    });
  };

  const compareTurnOrder = async (
    leftTurnId: string,
    rightTurnId: string
  ): Promise<number | null> =>
    await withRoom(async (handle) => {
      await handle.history.catchUpIndex();
      const loadCanonical = async () => {
        const found = await handle.history.readVisiblePrimaryTurnIdsByBusinessIds([
          leftTurnId,
          rightTurnId,
        ]);
        return await selectCanonicalPrimaryTurnIds(handle.history, found, encrypted);
      };
      let canonical = await loadCanonical();
      const hasBoth = () => canonical.has(leftTurnId) && canonical.has(rightTurnId);
      if (!hasBoth() && handle.ready) {
        await handle.ensureBackwardSatisfied(async () => {
          canonical = await loadCanonical();
          return hasBoth();
        });
        await handle.history.catchUpIndex();
        canonical = await loadCanonical();
        if (!hasBoth() && !(await handle.readBackwardState()).reachedStart) {
          await handle.ensureBackfilledToStart();
          await handle.history.catchUpIndex();
          canonical = await loadCanonical();
        }
      }
      const left = canonical.get(leftTurnId);
      const right = canonical.get(rightTurnId);
      if (!left || !right) return null;
      const len = Math.min(left.length, right.length);
      for (let i = 0; i < len; i += 1) {
        if (left[i] !== right[i]) return left[i]! - right[i]!;
      }
      return left.length - right.length;
    });

  const readTurnOutputFromStreams = async (userTurnId: string): Promise<SessionEntry[]> =>
    await withRoom(async (handle) => {
      await handle.history.catchUpIndex();
      const hasValidUserTurn = async () =>
        selectValidVisibleEntry(
          await handle.history.readVisibleByBusinessId(userTurnId),
          encrypted
        ) !== undefined;
      let found = await hasValidUserTurn();
      if (!found && handle.ready) {
        await handle.ensureBackwardSatisfied(hasValidUserTurn);
        await handle.history.catchUpIndex();
        found = await hasValidUserTurn();
        if (!found && !(await handle.readBackwardState()).reachedStart) {
          await handle.ensureBackfilledToStart();
          await handle.history.catchUpIndex();
        }
      }
      const visible = await filterLatestVisibleEntries(
        handle.history,
        await handle.history.readVisiblePrimaries(),
        encrypted
      );
      const entries = await projectVisibleEntries(handle.history, visible, encrypted);
      const rows = entries.map((entry, idx) => createRoostDirectoryRow(idx, entry));
      return selectTurnOutput(
        entries.length,
        userTurnId,
        (index) => rows[index]?.scalars,
        (index) => (entries[index] ? clone(entries[index]!) : undefined)
      );
    });

  const history: SessionHistoryReader = {
    readMetadata: async () => {
      const recent = readRecentWriteState();
      const all = await readPublishedSnapshot();
      if (recent) {
        const needsOwnerMetadata =
          recent.hasUntargetedMutation ||
          recent.mutatedTurnIds.size > 0 ||
          [...recent.writtenTurnIds].some((id) => !all.some((entry) => entry.id === id));
        if (needsOwnerMetadata) {
          const ownerMeta = await tryReadFromWriteBackend(async (wb) =>
            wb.history.readMetadata
              ? await wb.history.readMetadata()
              : await readSessionHistoryMetadata(wb.history)
          );
          if (ownerMeta !== undefined) return ownerMeta;
        }
      }
      return readSessionHistoryMetadata({
        readDirectory: () => all.map((entry, idx) => createRoostDirectoryRow(idx, entry)),
      });
    },
    count: async () =>
      await withRoom(async (handle) => {
        await handle.ensureBackfilledToStart();
        await handle.history.catchUpIndex();
        return (
          await filterLatestVisibleEntries(
            handle.history,
            await handle.history.readVisiblePrimaries(),
            encrypted
          )
        ).length;
      }),
    readAt: async (position) => {
      const entry = (await readPublishedSnapshot())[position];
      return entry ? { state: 'ready', turn: clone(entry) as SessionTurn } : { state: 'missing' };
    },
    readTurn,
    readTurns,
    readRange: async (from, to) =>
      (await sliceSnapshot(from, to)).slice.map((entry) => ({
        state: 'ready' as const,
        turn: clone(entry) as SessionTurn,
      })),
    readDirectory: async (from, to) => {
      const { lo, slice } = await sliceSnapshot(from, to);
      return slice.map((entry, offset) => createRoostDirectoryRow(lo + offset, entry));
    },
    readLatestDirectoryPage,
    readOlderDirectoryPage,
    readOldestDirectoryPage,
    readNewerDirectoryPage,
    compareTurnOrder,
    readAll: readPublishedSnapshot,
    readTurnOutput: async (userTurnId) => {
      const recent = readRecentWriteState();
      if (recent && (recent.hasUntargetedMutation || recent.mutatedTurnIds.has(userTurnId))) {
        const ownerOutput = await tryReadFromWriteBackend((wb) => wb.readTurnOutput(userTurnId));
        if (ownerOutput !== undefined) return ownerOutput as unknown as SessionEntry[];
      }
      const streamsOutput = await readTurnOutputFromStreams(userTurnId);
      if (
        recent?.writtenTurnIds.has(userTurnId) &&
        !streamsOutput.some((entry) => entry.id === userTurnId)
      ) {
        const ownerOutput = await tryReadFromWriteBackend((wb) => wb.readTurnOutput(userTurnId));
        if (ownerOutput !== undefined) return ownerOutput as unknown as SessionEntry[];
      }
      return streamsOutput;
    },
    observe(listener) {
      if (disposed) {
        const initial = Promise.reject(new Error('Remote Roost history reader is disposed'));
        void initial.catch(() => {});
        return {
          initial,
          unsubscribe: () => {},
        };
      }
      let unsubscribeSync: (() => void) | undefined;
      if (subscribeSource) {
        unsubscribeSync = subscribeSource(sessionId, listener);
      } else {
        const sync = getSync();
        if (!sync) {
          const initial = Promise.reject(new RoostCloudHistoryTransportError());
          void initial.catch(() => {});
          return {
            initial,
            unsubscribe: () => {},
          };
        }
        unsubscribeSync = sync.subscribe(sessionId, listener);
      }
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        activeUnsubscribes.delete(cleanup);
        unsubscribeSync?.();
      };
      activeUnsubscribes.add(cleanup);
      const initialPage = readLatestDirectoryPage(PAGE_SIZE);
      const initial = initialPage.then((page) => page.rows.map((row) => clone(row)));
      void initialPage.catch(() => {});
      void initial.catch(() => {});
      return {
        initial,
        initialPage,
        unsubscribe: cleanup,
      };
    },
  };

  const unsupported = async (): Promise<never> => {
    throw new Error('Agent execution requires the session history owner');
  };

  const readAllInputs = async (): Promise<SessionHistoryInput[]> =>
    (await readPublishedSnapshot()) as unknown as SessionHistoryInput[];

  return {
    disableAutoRead: true,
    readHistoryEntry: async (turnId) => {
      const read = await readTurn(turnId);
      if (read.state === 'ready') return read.turn as unknown as SessionHistoryInput;
      if (read.state === 'missing') return undefined;
      throw new Error('Remote Roost history entry is unavailable');
    },
    readLatestGoal: async () => resolveLatestSessionGoalFromHistory(await readAllInputs()),
    readHistoryTranscript: async ({ limit, reverse }) => {
      const entries = await readAllInputs();
      const rows = entries.map((entry) => queryRow(entry, true));
      const selected = selectTranscriptHistoryPositions(rows, { limit, reverse });
      return {
        total: selected.total,
        positions: selected.positions,
        entries: selected.positions.map((position) => entries[position]!),
      };
    },
    readHistoryQuery: async (options) =>
      (await readAllInputs())
        .slice(options?.from ?? 0, options?.to)
        .map((entry) => queryRow(entry, options?.transcriptVisibility)),
    readHistorySelection: async (select, options) => {
      const entries = await readAllInputs();
      return select(entries.map((entry) => queryRow(entry, options?.transcriptVisibility))).map(
        (position) => {
          const entry = entries[position];
          if (!Number.isSafeInteger(position) || !entry) {
            throw new Error('Invalid history selection');
          }
          return entry;
        }
      );
    },
    foldHistory: async <T>(
      create: () => T,
      visit: (state: T, entry: SessionHistoryInput) => void
    ) => {
      const state = create();
      for (const entry of await readAllInputs()) visit(state, entry);
      return state;
    },
    readHistoryReplay: async (excludeTurnId) =>
      buildReplayPromptFromHistory({ history: await readAllInputs(), excludeTurnId }),
    waitUntilSynced: async (options) => {
      const sync = getSync();
      if (!sync) return false;
      return await sync.syncSession(sessionId, options);
    },
    sessionData: createRoostSessionData({
      sessionId,
      history,
      commands: {
        applyHistoryAction: async (action) => {
          const note = noteForHistoryAction(action);
          noteWrite(note);
          const result = await (await getWriteBackend()).applyHistoryAction(action);
          noteWrite(note);
          await syncAfterDirectWrite();
          return result;
        },
        appendTurn: async (entry) => {
          const note: RemoteWriteNote = { writtenTurnId: entry.id };
          noteWrite(note);
          await (
            await getWriteBackend()
          ).appendHistoryTurn(entry as unknown as SessionHistoryInput);
          noteWrite(note);
          await syncAfterDirectWrite();
        },
        replaceTurn: async () => {
          throw new Error('Remote Roost turn replacement requires the session history owner');
        },
        respondPermission: async (requestId, outcome, options) => {
          const note: RemoteWriteNote = { untargetedMutation: true };
          noteWrite(note);
          const result = await (
            await getWriteBackend()
          ).respondPermission(requestId, outcome, options);
          noteWrite(note);
          await syncAfterDirectWrite();
          return result;
        },
        applyHistoryImport: async (input) => {
          const note: RemoteWriteNote = { untargetedMutation: true };
          noteWrite(note);
          const result = await (await getWriteBackend()).applyHistoryImport(input);
          noteWrite(note);
          await syncAfterDirectWrite();
          return result;
        },
        replaceEditableTail: async () => ({ status: 'rejected', reason: { code: 'unsupported' } }),
      },
      snapshots: {
        capture: async () => {
          throw new Error('Fork snapshots require the session history owner');
        },
        copyFrom: async () => {
          throw new Error('Fork history copy requires the session history owner');
        },
      },
    }),
    agentWrites: {
      setTurnField: unsupported,
      openAssistantTurn: unsupported,
      applyAgentBatch: unsupported,
      markTurnSeen: () => {
        throw new Error('Auto-read belongs to the history owner');
      },
    },
    setPlan: unsupported,
    dispose: async () => {
      disposed = true;
      for (const unsub of [...activeUnsubscribes]) unsub();
      activeUnsubscribes.clear();
      const writeBackend =
        resolvedWriteBackend ?? (await writeBackendPromise?.catch(() => undefined));
      resolvedWriteBackend = undefined;
      writeBackendPromise = undefined;
      await writeBackend?.dispose?.();
    },
  };
}

/**
 * Daemon composition factory for remote-owned Roost sessions:
 * local read-only partial replica over Streams for reads + live `observe()`,
 * lazy write backend fallback (Machine RPC for plaintext, direct `lody-ec` sync for E2EE).
 */
export function createDaemonRemoteRoostSessionHistoryFactory(
  syncSource: RoostRemoteReadSyncSource,
  writeFallbackFactory: SessionBackendFactory,
  options?: { readonly directStreamsWrites?: boolean }
): SessionBackendFactory {
  return createRoostSessionBackendFactory((doc, meta) =>
    createRoostRemoteReadSessionServices(doc, syncSource, writeFallbackFactory, meta, options)
  );
}

/**
 * Direct `lody-ec` write backend for remote-owned (or one-shot command) encrypted Roost sessions.
 * Isolates writes in an ephemeral SQLite store inside `<encryptedRepositoryDirectory>/roost/`,
 * syncs current `lody-ec` state before mutating, seals and confirms upload on `lody-ec`, and
 * erases the ephemeral files on dispose.
 */
export function createEncryptedRoostDirectWriteFactory(
  getManager: () => Pick<LoroDocumentManager, 'repo' | 'resolveEncryptedRoostDirectWriteConfig'>
): SessionBackendFactory {
  return createRoostSessionBackendFactory(async (doc) => {
    const manager = getManager();
    const sessionMeta = await doc.getMetaState?.();
    if (!sessionMeta?.machineId) {
      throw new Error('Session history owner is unavailable');
    }
    const ownerDoc = await manager.repo.getDocMeta(getMachineRoomId(sessionMeta.machineId));
    const ownerMachine = ownerDoc?.meta as MachineMeta | undefined;
    if (!machineSupportsE2eeRoostStreams(ownerMachine)) {
      throw new Error('Update Lody on the conversation machine to use encrypted Roost history.');
    }
    const initialConfig = await manager.resolveEncryptedRoostDirectWriteConfig();
    const dbPath = join(
      initialConfig.repositoryDirectory,
      'roost',
      `remote-write-${randomUUID()}.sqlite3`
    );
    const cleanupDbFiles = async () => {
      const files = [
        dbPath,
        `${dbPath}-wal`,
        `${dbPath}-shm`,
        `${dbPath}.identity.sqlite3`,
        `${dbPath}.identity.sqlite3-wal`,
        `${dbPath}.identity.sqlite3-shm`,
      ];
      await Promise.allSettled(files.map((file) => rm(file, { force: true })));
    };
    await mkdir(dirname(dbPath), { recursive: true });
    let baseServices: RoostSessionBackendServices | undefined;
    let activeSync: RoostStreamsSyncLegacy | undefined;
    let untrackSync: (() => void) | undefined;
    const detachedSyncs = new Set<RoostStreamsSyncLegacy>();
    const detachedDrainPromises = new Set<Promise<void>>();
    let detachedSyncFailed = false;
    let detachedSyncFailure: unknown;
    let reportDrainFailure: ((error: unknown) => void) | undefined =
      initialConfig.reportDrainFailure;

    const recordDetachedFailure = (error: unknown): void => {
      if (!isRoostHandleReleaseUnconfirmed(error)) return;
      detachedSyncFailed = true;
      detachedSyncFailure ??= error;
      reportDrainFailure?.(error);
    };

    const drainDetachedSyncs = async (): Promise<{
      readonly clean: boolean;
      readonly firstError: unknown;
    }> => {
      for (;;) {
        const pendingSyncs = [...detachedSyncs];
        const pendingPromises = [...detachedDrainPromises];
        if (pendingSyncs.length === 0 && pendingPromises.length === 0) break;
        for (const sync of pendingSyncs) {
          try {
            await sync.close();
          } catch (error) {
            recordDetachedFailure(error);
          } finally {
            detachedSyncs.delete(sync);
          }
        }
        for (const drainPromise of pendingPromises) {
          try {
            await drainPromise;
          } catch (error) {
            recordDetachedFailure(error);
          } finally {
            detachedDrainPromises.delete(drainPromise);
          }
        }
      }
      return { clean: !detachedSyncFailed, firstError: detachedSyncFailure };
    };

    const createTrackedSync = (
      config: Awaited<ReturnType<typeof manager.resolveEncryptedRoostDirectWriteConfig>>
    ): RoostStreamsSyncLegacy => {
      if (config.reportDrainFailure) reportDrainFailure = config.reportDrainFailure;
      const sync = new RoostStreamsSyncLegacy({
        workspaceId: config.workspaceId,
        streamsBaseUrl: config.streamsBaseUrl,
        bucketId: config.bucketId,
        payloadProtection: config.payloadProtection,
        ...(config.shardHostSuffix !== undefined
          ? { shardHostSuffix: config.shardHostSuffix }
          : {}),
        webSocketEnabled: false,
        auth: config.auth,
        isOwned: async () => true,
        isSessionActive: () => false,
        acquireOwner: () => acquireRoostStreamsSyncOwner({ dbPath }),
        ...(config.fetch ? { fetch: config.fetch } : {}),
        logger: config.logger,
      });
      let detach: () => void;
      try {
        detach = config.trackSync(sync, (drainPromise) => {
          if (activeSync === sync) {
            activeSync = undefined;
            untrackSync = undefined;
          }
          detachedSyncs.add(sync);
          if (drainPromise) {
            detachedDrainPromises.add(drainPromise);
            void drainPromise.then(
              () => {
                detachedDrainPromises.delete(drainPromise);
                detachedSyncs.delete(sync);
              },
              (error) => {
                detachedDrainPromises.delete(drainPromise);
                detachedSyncs.delete(sync);
                recordDetachedFailure(error);
              }
            );
          }
        });
      } catch (error) {
        void sync.close().catch(() => {});
        throw error;
      }
      activeSync = sync;
      untrackSync = detach;
      return sync;
    };
    const ensureActiveSync = async (): Promise<RoostStreamsSyncLegacy> => {
      for (;;) {
        if (disposed) throw new Error('Encrypted Roost write backend is disposed');
        if (activeSync) return activeSync;
        const drained = await drainDetachedSyncs();
        if (!drained.clean) {
          throw (
            drained.firstError ??
            new Error('Prior encrypted Roost write sync failed to drain cleanly')
          );
        }
        if (disposed) throw new Error('Encrypted Roost write backend is disposed');
        if (activeSync) return activeSync;
        const freshConfig = await manager.resolveEncryptedRoostDirectWriteConfig();
        if (disposed) throw new Error('Encrypted Roost write backend is disposed');
        if (activeSync) return activeSync;
        if (detachedSyncs.size > 0 || detachedDrainPromises.size > 0) continue;
        return createTrackedSync(freshConfig);
      }
    };
    let disposed = false;
    let disposePromise: Promise<void> | undefined;
    try {
      createTrackedSync(initialConfig);
      baseServices = await createRoostNodeSessionServices(doc, {
        dbPath,
        overrideEncryptedDbPath: true,
      });
    } catch (error) {
      disposed = true;
      let cleanRelease = !detachedSyncFailed;
      await Promise.resolve(baseServices?.dispose?.()).catch((disposeError) => {
        cleanRelease = false;
        reportDrainFailure?.(disposeError);
      });
      const pendingSync = activeSync;
      activeSync = undefined;
      const releaseTrack = untrackSync;
      untrackSync = undefined;
      if (pendingSync) {
        await pendingSync.close().catch((closeError) => {
          if (isRoostHandleReleaseUnconfirmed(closeError)) {
            cleanRelease = false;
            reportDrainFailure?.(closeError);
          }
        });
      }
      const detachedResult = await drainDetachedSyncs();
      if (!detachedResult.clean) cleanRelease = false;
      releaseTrack?.();
      if (cleanRelease) await cleanupDbFiles();
      throw error;
    }

    const activeServices = baseServices;
    let writeSerial: Promise<void> = Promise.resolve();
    const runWrite = <T>(work: () => Promise<T>): Promise<T> => {
      const next = writeSerial.then(async () => {
        if (disposed) throw new Error('Encrypted Roost write backend is disposed');
        const syncForWrite = await ensureActiveSync();
        const pulled = await syncForWrite.syncSession(doc.sessionId);
        if (!pulled) {
          throw new Error('Encrypted Roost history stream is unavailable; retry when online.');
        }
        const result = await work();
        await activeServices.flushLocalWrites?.();
        const pushed = await syncForWrite.syncSession(doc.sessionId);
        if (!pushed) {
          throw new Error('Encrypted Roost history write was not confirmed by Loro Streams.');
        }
        return result;
      });
      writeSerial = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    };

    const baseCommands = activeServices.sessionData.commands;
    return {
      ...activeServices,
      disableAutoRead: true,
      sessionData: {
        ...activeServices.sessionData,
        commands: {
          ...baseCommands,
          appendTurn: (entry) => runWrite(() => baseCommands.appendTurn(entry)),
          replaceTurn: (turnId, entry) => runWrite(() => baseCommands.replaceTurn(turnId, entry)),
          applyHistoryAction: (action) => runWrite(() => baseCommands.applyHistoryAction(action)),
          respondPermission: (requestId, outcome, options) =>
            runWrite(() => baseCommands.respondPermission(requestId, outcome, options)),
          applyHistoryImport: (input) => runWrite(() => baseCommands.applyHistoryImport(input)),
        },
      },
      waitUntilSynced: async (options) => {
        await writeSerial;
        const syncForWait = await ensureActiveSync();
        return await syncForWait.syncSession(doc.sessionId, options);
      },
      dispose: () => {
        if (disposePromise) return disposePromise;
        disposed = true;
        disposePromise = (async () => {
          let cleanRelease = !detachedSyncFailed;
          let firstError: unknown = detachedSyncFailure;
          try {
            await writeSerial;
          } finally {
            const pendingSync = activeSync;
            activeSync = undefined;
            const releaseTrack = untrackSync;
            untrackSync = undefined;
            try {
              await activeServices.dispose?.();
            } catch (error) {
              cleanRelease = false;
              firstError ??= error;
              reportDrainFailure?.(error);
            }
            if (pendingSync) {
              try {
                await pendingSync.close();
              } catch (error) {
                if (isRoostHandleReleaseUnconfirmed(error)) {
                  cleanRelease = false;
                  firstError ??= error;
                  reportDrainFailure?.(error);
                }
              }
            }
            const detachedResult = await drainDetachedSyncs();
            if (!detachedResult.clean) {
              cleanRelease = false;
              firstError ??= detachedResult.firstError;
            }
            releaseTrack?.();
            if (cleanRelease) await cleanupDbFiles();
          }
          if (firstError !== undefined) throw firstError;
        })();
        return disposePromise;
      },
    };
  });
}
