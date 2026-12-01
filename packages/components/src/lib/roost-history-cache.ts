import type { SessionHistoryChange, SessionHistoryInput } from '@lody/shared';
import type { SessionDirectoryRow, SessionHistoryDirectoryPage } from '@lody/shared/session-data';
import { createRoostDirectoryRow, type SessionEntry } from '@lody/shared/session-data';

/** A durable, read-only projection of owner-accepted history; never an outbox. */
// v4 keys rows by message id (`[scope, slot, turnId]`) instead of dense array
// positions, matching Roost 0.4.0's ID-addressed partial history model.
export const ROOST_HISTORY_CACHE_DB = 'lody:roost-history-v4';
const HEADS = 'heads';
const ROWS = 'rows';
const MAX_RECENT_CHANGES = 16;

export type RoostCachedChange = {
  checkpoint: string;
  baseCheckpoint: string;
  structure: boolean;
  removedIds: readonly string[];
  ids: readonly string[];
};

export type RoostCachedHead = {
  checkpoint?: string;
  /** A covered change interval, usable only with complete bodies, never patches. */
  recoveryCheckpoint?: string;
  /** Adjacent, verified changes ending at this head. A replacement clears coverage. */
  changes?: readonly RoostCachedChange[];
  directoryRevision?: number;
  revision: number;
  /** Retained business turn ids in chronological order (oldest to newest). */
  turnIds: readonly string[];
  /** Whether older turns exist before `turnIds[0]` on the owner. */
  hasMoreOlder: boolean;
  /** Owner cursor for paging turns older than `turnIds[0]`, or null at start. */
  olderCursor: string | null;
  slot: number;
};

export function roostCachedChangesSince(head: RoostCachedHead, checkpoint: string) {
  const changes = head.changes;
  if (!changes || changes.at(-1)?.checkpoint !== head.checkpoint) return undefined;
  const start = changes.findIndex((change) => change.baseCheckpoint === checkpoint);
  return start < 0 ? undefined : changes.slice(start);
}

const sameTurnIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

const sameHead = (left: RoostCachedHead, right: RoostCachedHead) =>
  left.slot === right.slot &&
  left.revision === right.revision &&
  left.hasMoreOlder === right.hasMoreOlder &&
  left.olderCursor === right.olderCursor &&
  left.checkpoint === right.checkpoint &&
  left.recoveryCheckpoint === right.recoveryCheckpoint &&
  sameTurnIds(left.turnIds, right.turnIds);

export type CachedRow = {
  scope: string;
  slot: number;
  turnId: string;
  row: SessionDirectoryRow;
  turn: SessionHistoryInput;
};

export type RoostCachedPage = {
  head: RoostCachedHead;
  page: SessionHistoryDirectoryPage;
  turns: readonly SessionHistoryInput[];
};

export function roostCacheCursor(revision: number, beforeTurnId: string): string {
  return `roost-cache:${revision}:${beforeTurnId}`;
}

export function parseRoostCacheCursor(
  cursor: string
): { revision: number; beforeTurnId: string } | undefined {
  const match = /^roost-cache:(\d+):(.+)$/.exec(cursor);
  if (!match) return undefined;
  const revision = Number(match[1]);
  const beforeTurnId = match[2];
  return Number.isSafeInteger(revision) && beforeTurnId && beforeTurnId.length > 0
    ? { revision, beforeTurnId }
    : undefined;
}

export const roostHistoryDatabase = (namespace?: string) =>
  namespace ? `${ROOST_HISTORY_CACHE_DB}:${namespace}` : ROOST_HISTORY_CACHE_DB;

function dedupeOrderedIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

function stripRowPosition(row: SessionDirectoryRow): SessionDirectoryRow {
  if (row.position === undefined) return row;
  const { position: _position, ...rest } = row;
  return rest;
}

export function createRoostHistoryCache(scope: string, namespace?: string) {
  let opening: Promise<IDBDatabase> | undefined;
  let disposed = false;

  const open = () => {
    if (disposed) return Promise.reject(new Error('History cache is disposed'));
    if (!opening) {
      const currentOpen = new Promise<IDBDatabase>((resolve, reject) => {
        let blocked = false;
        const request = indexedDB.open(roostHistoryDatabase(namespace), 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore(HEADS);
          db.createObjectStore(ROWS, { keyPath: ['scope', 'slot', 'turnId'] });
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
          blocked = true;
          reject(new Error('History cache upgrade is blocked'));
        };
        request.onsuccess = () => {
          const db = request.result;
          if (disposed || blocked) {
            db.close();
            reject(new Error('History cache is disposed'));
          } else {
            db.onversionchange = () => {
              db.close();
              if (opening === currentOpen) opening = undefined;
            };
            db.onclose = () => {
              if (opening === currentOpen) opening = undefined;
            };
            resolve(db);
          }
        };
      }).catch((error) => {
        if (opening === currentOpen) opening = undefined;
        throw error;
      });
      opening = currentOpen;
    }
    return opening;
  };

  const key = (kind: 'head' | 'staging') => [scope, kind];
  const slotRange = (slot: number) =>
    IDBKeyRange.bound([scope, slot], [scope, slot + 1], false, true);

  const transact = async <T>(
    mode: IDBTransactionMode,
    run: (tx: IDBTransaction, result: (value: T) => void) => void
  ): Promise<T> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const currentOpen = open();
      const db = await currentOpen;
      if (disposed) throw new Error('History cache is disposed');
      try {
        return await new Promise<T>((resolve, reject) => {
          const tx = db.transaction([HEADS, ROWS], mode);
          let value: T;
          tx.oncomplete = () => resolve(value);
          tx.onabort = () => reject(tx.error ?? new Error('History cache transaction aborted'));
          tx.onerror = () => reject(tx.error);
          run(tx, (result) => {
            value = result;
          });
        });
      } catch (error) {
        if (
          attempt === 0 &&
          !disposed &&
          error instanceof DOMException &&
          error.name === 'InvalidStateError'
        ) {
          if (opening === currentOpen) opening = undefined;
          continue;
        }
        throw error;
      }
    }
    throw new Error('History cache is disposed');
  };

  const getRowsByIds = (
    store: IDBObjectStore,
    slot: number,
    ids: readonly string[],
    onDone: (rows: CachedRow[] | undefined) => void
  ) => {
    if (ids.length === 0) {
      onDone([]);
      return;
    }
    const found: (CachedRow | undefined)[] = new Array(ids.length);
    let remaining = ids.length;
    let missing = false;
    ids.forEach((turnId, index) => {
      const request = store.get([scope, slot, turnId]);
      request.onsuccess = () => {
        const record = request.result as CachedRow | undefined;
        if (!record) missing = true;
        else found[index] = record;
        if (--remaining === 0) {
          onDone(missing ? undefined : (found as CachedRow[]));
        }
      };
    });
  };

  const parseRoostCheckpointScopeAndCursor = (
    checkpoint: string | undefined
  ): { readonly scope: string; readonly cursor: bigint } | undefined => {
    if (!checkpoint) return undefined;
    try {
      const parsed = JSON.parse(checkpoint) as unknown;
      if (
        !Array.isArray(parsed) ||
        parsed.length !== 3 ||
        typeof parsed[0] !== 'string' ||
        typeof parsed[1] !== 'string' ||
        !/^(0|[1-9][0-9]*)$/.test(parsed[1])
      ) {
        return undefined;
      }
      return { scope: parsed[0], cursor: BigInt(parsed[1]) };
    } catch {
      return undefined;
    }
  };

  const putPageRows = (
    rowsStore: IDBObjectStore,
    slot: number,
    page: SessionHistoryDirectoryPage,
    turns: readonly SessionHistoryInput[]
  ) => {
    page.rows.forEach((row, index) => {
      const turn = turns[index]!;
      rowsStore.put({
        scope,
        slot,
        turnId: turn.id,
        row: stripRowPosition(row),
        turn,
      } satisfies CachedRow);
    });
  };

  const getHead = () =>
    transact<RoostCachedHead | undefined>('readonly', (tx, done) => {
      const request = tx.objectStore(HEADS).get(key('head'));
      request.onsuccess = () => done(request.result as RoostCachedHead | undefined);
    });

  const readPage = (limit: number, before?: { revision: number; beforeTurnId: string }) =>
    transact<RoostCachedPage | undefined>('readonly', (tx, done) => {
      const request = tx.objectStore(HEADS).get(key('head'));
      request.onsuccess = () => {
        const head = request.result as RoostCachedHead | undefined;
        if (
          !head ||
          (before &&
            (before.revision > head.revision ||
              before.revision < (head.directoryRevision ?? head.revision)))
        ) {
          return done(undefined);
        }
        const boundedLimit = Math.max(1, Math.floor(limit));
        let sliceIds: readonly string[];
        let startIndex: number;
        if (!before) {
          startIndex = Math.max(0, head.turnIds.length - boundedLimit);
          sliceIds = head.turnIds.slice(startIndex);
        } else {
          const anchorIndex = head.turnIds.indexOf(before.beforeTurnId);
          if (anchorIndex <= 0) return done(undefined);
          startIndex = Math.max(0, anchorIndex - boundedLimit);
          sliceIds = head.turnIds.slice(startIndex, anchorIndex);
        }

        const hasMoreOlder = startIndex > 0 || head.hasMoreOlder;
        const firstId = sliceIds[0];
        const cursor = hasMoreOlder
          ? firstId
            ? roostCacheCursor(head.revision, firstId)
            : head.olderCursor
          : null;

        getRowsByIds(tx.objectStore(ROWS), head.slot, sliceIds, (stored) => {
          if (!stored) return done(undefined);
          done({
            head,
            turns: stored.map((entry) => entry.turn),
            page: {
              ...(head.checkpoint ? { checkpoint: head.checkpoint } : {}),
              rows: stored.map((entry) => entry.row),
              hasMoreOlder,
              cursor,
            },
          });
        });
      };
    });

  const retainOlderPage = (
    base: RoostCachedHead,
    olderPage: SessionHistoryDirectoryPage,
    turns: readonly SessionHistoryInput[],
    options?: { readonly allowMonotonicNonStructuralBridge?: boolean }
  ) =>
    transact<SessionHistoryDirectoryPage | null>('readwrite', (tx, done) => {
      if (
        turns.length !== olderPage.rows.length ||
        turns.some((turn, index) => turn.id !== olderPage.rows[index]?.turnId)
      ) {
        tx.abort();
        return;
      }
      const heads = tx.objectStore(HEADS);
      const rowsStore = tx.objectStore(ROWS);
      const request = heads.get(key('head'));
      request.onsuccess = () => {
        const head = request.result as RoostCachedHead | undefined;
        if (!head || head.slot !== base.slot) return done(null);
        if (head.turnIds[0] !== base.turnIds[0]) return done(null);
        const incomingIds = new Set(turns.map((turn) => turn.id));
        const changesPreserveOlder = (
          changes: readonly RoostCachedChange[] | undefined
        ): boolean =>
          changes !== undefined &&
          !changes.some(
            (change) =>
              change.structure ||
              change.ids.some((id) => incomingIds.has(id)) ||
              change.removedIds.some((id) => incomingIds.has(id))
          );
        if (head.checkpoint === base.checkpoint) {
          if (head.checkpoint) {
            if (olderPage.checkpoint && olderPage.checkpoint !== head.checkpoint) {
              const directChain = roostCachedChangesSince(head, olderPage.checkpoint);
              if (!changesPreserveOlder(directChain)) return done(null);
            }
          } else if (head.revision !== base.revision || head.olderCursor !== base.olderCursor) {
            return done(null);
          }
        } else {
          const alreadyAtCurrentCheckpoint =
            Boolean(head.checkpoint) && olderPage.checkpoint === head.checkpoint;
          if (!alreadyAtCurrentCheckpoint) {
            if (!head.checkpoint || !base.checkpoint) return done(null);
            const directChain = olderPage.checkpoint
              ? roostCachedChangesSince(head, olderPage.checkpoint)
              : undefined;
            if (directChain) {
              if (!changesPreserveOlder(directChain)) return done(null);
            } else if (olderPage.checkpoint === base.checkpoint) {
              const baseChain = roostCachedChangesSince(head, base.checkpoint);
              if (!changesPreserveOlder(baseChain)) return done(null);
            } else if (options?.allowMonotonicNonStructuralBridge === true) {
              const basePos = parseRoostCheckpointScopeAndCursor(base.checkpoint);
              const olderPos = parseRoostCheckpointScopeAndCursor(olderPage.checkpoint);
              const headPos = parseRoostCheckpointScopeAndCursor(head.checkpoint);
              if (
                !basePos ||
                !olderPos ||
                !headPos ||
                basePos.scope !== olderPos.scope ||
                olderPos.scope !== headPos.scope ||
                olderPos.cursor < basePos.cursor ||
                olderPos.cursor > headPos.cursor
              ) {
                return done(null);
              }
              const baseChain = roostCachedChangesSince(head, base.checkpoint);
              if (!changesPreserveOlder(baseChain)) return done(null);
            } else {
              return done(null);
            }
          }
        }
        const existingSet = new Set(head.turnIds);
        const prependedRows: SessionDirectoryRow[] = [];
        const prependedTurns: SessionHistoryInput[] = [];
        olderPage.rows.forEach((row, index) => {
          const turn = turns[index]!;
          if (existingSet.has(turn.id)) return;
          existingSet.add(turn.id);
          const cleanRow = stripRowPosition(row);
          prependedRows.push(cleanRow);
          prependedTurns.push(turn);
          rowsStore.put({
            scope,
            slot: head.slot,
            turnId: turn.id,
            row: cleanRow,
            turn,
          } satisfies CachedRow);
        });
        const nextTurnIds = [...prependedTurns.map((turn) => turn.id), ...head.turnIds];
        const nextHasMoreOlder = olderPage.hasMoreOlder;
        const nextOlderCursor = nextHasMoreOlder ? olderPage.cursor : null;
        heads.put(
          {
            ...head,
            turnIds: nextTurnIds,
            hasMoreOlder: nextHasMoreOlder,
            olderCursor: nextOlderCursor,
          } satisfies RoostCachedHead,
          key('head')
        );
        const oldestReturned = prependedTurns[0]?.id ?? head.turnIds[0];
        done({
          ...(head.checkpoint ? { checkpoint: head.checkpoint } : {}),
          rows: prependedRows,
          hasMoreOlder: nextHasMoreOlder,
          cursor: nextHasMoreOlder
            ? oldestReturned
              ? roostCacheCursor(head.revision, oldestReturned)
              : nextOlderCursor
            : null,
        });
      };
    });

  /**
   * Commit a coherent latest window atomically. A reset replaces the active
   * slot with the latest window; invalidated older pages are fetched on demand.
   */
  const acceptPage = (
    page: SessionHistoryDirectoryPage,
    turns: readonly SessionHistoryInput[],
    revision: number,
    change?: SessionHistoryChange | null,
    replaceHead?: RoostCachedHead,
    ownerReset = false,
    isLatest = true
  ) =>
    transact<boolean>('readwrite', (tx, done) => {
      if (
        turns.length !== page.rows.length ||
        turns.some((turn, index) => turn.id !== page.rows[index]?.turnId)
      ) {
        tx.abort();
        return;
      }
      const heads = tx.objectStore(HEADS);
      const rowsStore = tx.objectStore(ROWS);
      const request = heads.get(key('head'));
      request.onsuccess = () => {
        const head = request.result as RoostCachedHead | undefined;
        if (replaceHead && (!head || !sameHead(head, replaceHead))) return done(false);
        if (head && head.revision > revision && !(ownerReset && replaceHead && page.checkpoint)) {
          return done(false);
        }
        const incomingIds = dedupeOrderedIds(turns.map((turn) => turn.id));

        if (!head) {
          if (!isLatest) return done(false);
          putPageRows(rowsStore, 0, page, turns);
          heads.put(
            {
              revision,
              directoryRevision: revision,
              ...(page.checkpoint ? { checkpoint: page.checkpoint } : {}),
              turnIds: incomingIds,
              hasMoreOlder: page.hasMoreOlder,
              olderCursor: page.hasMoreOlder ? page.cursor : null,
              slot: 0,
            } satisfies RoostCachedHead,
            key('head')
          );
          return done(true);
        }

        const incomingSet = new Set(incomingIds);
        const coversWindow =
          isLatest &&
          (!page.hasMoreOlder || head.turnIds.every((id) => incomingSet.has(id)));

        if (!replaceHead && head.revision === revision) {
          if (!page.checkpoint && (head.checkpoint || head.recoveryCheckpoint)) return done(false);
          if (
            !coversWindow &&
            (head.checkpoint || head.recoveryCheckpoint) &&
            page.checkpoint !== head.checkpoint
          ) {
            return done(false);
          }
          putPageRows(rowsStore, head.slot, page, turns);
          const merged = mergeWindowIds(head, incomingIds, page);
          const checkpoint =
            head.checkpoint === page.checkpoint || coversWindow ? page.checkpoint : undefined;
          heads.put(
            {
              ...head,
              checkpoint,
              changes: checkpoint === head.checkpoint ? head.changes : undefined,
              recoveryCheckpoint: checkpoint
                ? undefined
                : (head.checkpoint ?? head.recoveryCheckpoint),
              turnIds: merged.turnIds,
              hasMoreOlder: merged.hasMoreOlder,
              olderCursor: merged.olderCursor,
            } satisfies RoostCachedHead,
            key('head')
          );
          return done(false);
        }

        if (
          !replaceHead &&
          !coversWindow &&
          page.checkpoint &&
          (head.checkpoint || head.recoveryCheckpoint)
        ) {
          return done(false);
        }

        const tailOnlyStructure =
          change?.kind === 'structure' &&
          (coversWindow ||
            (change.from !== undefined &&
              !head.hasMoreOlder &&
              change.from >= head.turnIds.length));
        const coversDelta =
          !replaceHead &&
          isLatest &&
          revision === head.revision + 1 &&
          (change === null ||
            (change?.kind === 'changed' &&
              change.ids.every((id) => turns.some((turn) => turn.id === id))) ||
            tailOnlyStructure);
        if (coversDelta) {
          const merged = mergeWindowIds(head, incomingIds, page);
          const nextSlot = merged.replacedSlot ? 1 - head.slot : head.slot;
          if (merged.replacedSlot) rowsStore.delete(slotRange(nextSlot));
          putPageRows(rowsStore, nextSlot, page, turns);
          const checkpoint =
            head.checkpoint !== undefined || coversWindow ? page.checkpoint : undefined;
          heads.put(
            {
              ...head,
              slot: nextSlot,
              revision,
              changes: undefined,
              directoryRevision:
                change?.kind === 'structure' ? revision : (head.directoryRevision ?? head.revision),
              checkpoint,
              recoveryCheckpoint: checkpoint
                ? undefined
                : (head.checkpoint ?? head.recoveryCheckpoint),
              turnIds: merged.turnIds,
              hasMoreOlder: merged.hasMoreOlder,
              olderCursor: merged.olderCursor,
            } satisfies RoostCachedHead,
            key('head')
          );
          heads.delete(key('staging'));
          if (merged.replacedSlot) rowsStore.delete(slotRange(head.slot));
          return done(true);
        }

        if (!isLatest) return done(false);
        if (!replaceHead && !coversWindow && (head.checkpoint || head.recoveryCheckpoint)) {
          return done(false);
        }

        const slot = 1 - head.slot;
        rowsStore.delete(slotRange(slot));
        putPageRows(rowsStore, slot, page, turns);
        heads.put(
          {
            revision,
            directoryRevision: revision,
            ...(page.checkpoint ? { checkpoint: page.checkpoint } : {}),
            turnIds: incomingIds,
            hasMoreOlder: page.hasMoreOlder,
            olderCursor: page.hasMoreOlder ? page.cursor : null,
            slot,
          } satisfies RoostCachedHead,
          key('head')
        );
        heads.delete(key('staging'));
        rowsStore.delete(slotRange(head.slot));
        done(true);
      };
    });

  return {
    getHead,
    readPage,
    retainOlderPage,
    readCompleteDirectory: (expected: RoostCachedHead) =>
      transact<SessionDirectoryRow[] | undefined>('readonly', (tx, done) => {
        const request = tx.objectStore(HEADS).get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          if (!head || head.hasMoreOlder || !sameHead(head, expected)) return done(undefined);
          getRowsByIds(tx.objectStore(ROWS), head.slot, head.turnIds, (stored) => {
            if (!stored) return done(undefined);
            done(
              stored.map((entry) => createRoostDirectoryRow(undefined, entry.turn as SessionEntry))
            );
          });
        };
      }),
    readAllTurns: () =>
      transact<SessionHistoryInput[] | undefined>('readonly', (tx, done) => {
        const request = tx.objectStore(HEADS).get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          if (!head || head.hasMoreOlder) return done(undefined);
          getRowsByIds(tx.objectStore(ROWS), head.slot, head.turnIds, (stored) => {
            done(stored?.map((entry) => entry.turn));
          });
        };
      }),
    acceptPage,
    readAffected: (ids: readonly string[]) =>
      transact<CachedRow[]>('readonly', (tx, done) => {
        const request = tx.objectStore(HEADS).get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          if (!head || ids.length === 0) return done([]);
          const activeIds = new Set(head.turnIds);
          const targetIds = ids.filter((id) => activeIds.has(id));
          if (targetIds.length === 0) return done([]);
          const found: CachedRow[] = [];
          let remaining = targetIds.length;
          for (const id of targetIds) {
            const row = tx.objectStore(ROWS).get([scope, head.slot, id]);
            row.onsuccess = () => {
              if (row.result) found.push(row.result as CachedRow);
              if (--remaining === 0) done(found);
            };
          }
        };
      }),
    applyChanges: (
      expected: RoostCachedHead,
      revision: number,
      checkpoint: string,
      delta: {
        readonly structure?: boolean;
        readonly replacePrefix?: boolean;
        readonly removedIds?: readonly string[];
        readonly changedTurns: readonly SessionHistoryInput[];
        readonly latestPage?: SessionHistoryDirectoryPage;
        readonly latestTurns?: readonly SessionHistoryInput[];
        readonly completeBodies?: boolean;
        readonly changedIds?: readonly string[];
      }
    ) =>
      transact<boolean>('readwrite', (tx, done) => {
        const heads = tx.objectStore(HEADS);
        const rowsStore = tx.objectStore(ROWS);
        const request = heads.get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          if (
            !head ||
            !(head.checkpoint || (delta.completeBodies && head.recoveryCheckpoint)) ||
            !sameHead(head, expected) ||
            revision < head.revision
          ) {
            return done(false);
          }

          const removed = new Set(delta.removedIds ?? []);
          const structure = Boolean(delta.structure);
          let nextSlot = head.slot;
          let nextTurnIds = head.turnIds.filter((id) => !removed.has(id));
          let nextHasMoreOlder = head.hasMoreOlder;
          let nextOlderCursor = head.olderCursor;

          if (structure && delta.latestPage && delta.latestTurns) {
            if (
              delta.latestTurns.length !== delta.latestPage.rows.length ||
              delta.latestTurns.some(
                (turn, index) => turn.id !== delta.latestPage!.rows[index]?.turnId
              )
            ) {
              tx.abort();
              return;
            }
            const latestIds = dedupeOrderedIds(delta.latestTurns.map((turn) => turn.id));
            const merged = delta.replacePrefix
              ? {
                  turnIds: [...latestIds],
                  hasMoreOlder: delta.latestPage.hasMoreOlder,
                  olderCursor: delta.latestPage.hasMoreOlder ? delta.latestPage.cursor : null,
                  replacedSlot: true,
                }
              : mergeWindowIds({ ...head, turnIds: nextTurnIds }, latestIds, delta.latestPage);
            nextTurnIds = merged.turnIds;
            nextHasMoreOlder = merged.hasMoreOlder;
            nextOlderCursor = merged.olderCursor;

            if (merged.replacedSlot) {
              nextSlot = 1 - head.slot;
              rowsStore.delete(slotRange(nextSlot));
              putPageRows(rowsStore, nextSlot, delta.latestPage, delta.latestTurns);
              rowsStore.delete(slotRange(head.slot));
            } else {
              for (const id of removed) rowsStore.delete([scope, nextSlot, id]);
              putPageRows(rowsStore, nextSlot, delta.latestPage, delta.latestTurns);
            }
          } else {
            for (const id of removed) rowsStore.delete([scope, nextSlot, id]);
          }

          const retainedSet = new Set(nextTurnIds);
          for (const turn of delta.changedTurns) {
            if (!retainedSet.has(turn.id)) continue;
            rowsStore.put({
              scope,
              slot: nextSlot,
              turnId: turn.id,
              row: createRoostDirectoryRow(undefined, turn as SessionEntry),
              turn,
            } satisfies CachedRow);
          }

          heads.put(
            {
              ...head,
              slot: nextSlot,
              revision,
              turnIds: nextTurnIds,
              hasMoreOlder: nextHasMoreOlder,
              olderCursor: nextOlderCursor,
              checkpoint,
              recoveryCheckpoint: undefined,
              changes:
                head.checkpoint && delta.changedIds && delta.changedIds.length <= 500
                  ? [
                      ...(head.changes ?? []).slice(1 - MAX_RECENT_CHANGES),
                      {
                        checkpoint,
                        baseCheckpoint: head.checkpoint,
                        structure,
                        removedIds: [...removed],
                        ids: delta.changedIds,
                      },
                    ]
                  : undefined,
              directoryRevision: structure ? revision : (head.directoryRevision ?? head.revision),
            } satisfies RoostCachedHead,
            key('head')
          );
          heads.delete(key('staging'));
          done(true);
        };
      }),
    updateTurns: (revision: number, turns: readonly SessionHistoryInput[]) =>
      transact<boolean>('readwrite', (tx, done) => {
        const heads = tx.objectStore(HEADS);
        const rowsStore = tx.objectStore(ROWS);
        const request = heads.get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          if (!head || head.revision + 1 !== revision) return done(false);
          const retainedSet = new Set(head.turnIds);
          for (const turn of turns) {
            if (!retainedSet.has(turn.id)) continue;
            rowsStore.put({
              scope,
              slot: head.slot,
              turnId: turn.id,
              turn,
              row: createRoostDirectoryRow(undefined, turn as SessionEntry),
            } satisfies CachedRow);
          }
          heads.put(
            {
              ...head,
              revision,
              checkpoint: undefined,
              changes: undefined,
              recoveryCheckpoint: head.checkpoint ?? head.recoveryCheckpoint,
              directoryRevision: head.directoryRevision ?? head.revision,
            } satisfies RoostCachedHead,
            key('head')
          );
          heads.delete(key('staging'));
          done(true);
        };
      }),
    readTurn: (turnId: string) =>
      transact<SessionHistoryInput | undefined>('readonly', (tx, done) => {
        const request = tx.objectStore(HEADS).get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          if (!head || !head.turnIds.includes(turnId)) return done(undefined);
          const row = tx.objectStore(ROWS).get([scope, head.slot, turnId]);
          row.onsuccess = () => done((row.result as CachedRow | undefined)?.turn);
        };
      }),
    readTurns: (turnIds: readonly string[]) =>
      transact<Map<string, SessionHistoryInput>>('readonly', (tx, done) => {
        const request = tx.objectStore(HEADS).get(key('head'));
        request.onsuccess = () => {
          const head = request.result as RoostCachedHead | undefined;
          const result = new Map<string, SessionHistoryInput>();
          if (!head || turnIds.length === 0) return done(result);
          const retained = new Set(head.turnIds);
          const wanted = turnIds.filter((id) => retained.has(id));
          if (wanted.length === 0) return done(result);
          let remaining = wanted.length;
          for (const turnId of wanted) {
            const row = tx.objectStore(ROWS).get([scope, head.slot, turnId]);
            row.onsuccess = () => {
              const stored = row.result as CachedRow | undefined;
              if (stored) result.set(turnId, stored.turn);
              if (--remaining === 0) done(result);
            };
          }
        };
      }),
    dispose() {
      disposed = true;
      void opening?.then(
        (db) => db.close(),
        () => {}
      );
      opening = undefined;
    },
  };
}

function mergeWindowIds(
  head: Pick<RoostCachedHead, 'turnIds' | 'hasMoreOlder' | 'olderCursor'>,
  latestIds: readonly string[],
  latestPage: SessionHistoryDirectoryPage
): {
  turnIds: string[];
  hasMoreOlder: boolean;
  olderCursor: string | null;
  replacedSlot: boolean;
} {
  if (!latestPage.hasMoreOlder) {
    return {
      turnIds: [...latestIds],
      hasMoreOlder: false,
      olderCursor: null,
      replacedSlot: true,
    };
  }
  const anchorId = latestIds[0];
  const overlapIndex = anchorId !== undefined ? head.turnIds.indexOf(anchorId) : -1;
  if (overlapIndex < 0) {
    return {
      turnIds: [...latestIds],
      hasMoreOlder: latestPage.hasMoreOlder,
      olderCursor: latestPage.cursor,
      replacedSlot: true,
    };
  }
  const latestSet = new Set(latestIds);
  const olderPrefix = head.turnIds.slice(0, overlapIndex);
  if (olderPrefix.some((id) => latestSet.has(id))) {
    return {
      turnIds: [...latestIds],
      hasMoreOlder: latestPage.hasMoreOlder,
      olderCursor: latestPage.cursor,
      replacedSlot: true,
    };
  }
  if (olderPrefix.length === 0) {
    return {
      turnIds: [...latestIds],
      hasMoreOlder: latestPage.hasMoreOlder,
      olderCursor: latestPage.cursor,
      replacedSlot: false,
    };
  }
  return {
    turnIds: [...olderPrefix, ...latestIds],
    hasMoreOlder: head.hasMoreOlder,
    olderCursor: head.olderCursor,
    replacedSlot: false,
  };
}
