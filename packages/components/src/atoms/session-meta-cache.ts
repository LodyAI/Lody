import { atom, type Getter, type Setter, type WritableAtom } from 'jotai';
import { atomFamily, selectAtom } from 'jotai/utils';
import type { SessionMeta } from '@lody/shared';

type SessionMetas = Record<string, SessionMeta>;
type SessionRow = { roomId: string; order: number; meta: SessionMeta };
type SessionBucket = ReadonlyMap<string, SessionRow>;
type UpdateValue = Record<string, unknown> | undefined;
type ReplaceSessionMetas = SessionMetas | ((previous: SessionMetas) => SessionMetas);
export type UnhydratedArchivedRooms = ReadonlyMap<string, string | null>;

const EMPTY_UNHYDRATED_ARCHIVED_ROOMS: UnhydratedArchivedRooms = new Map();

/**
 * Archived root sessions that have not yet been hydrated into full SessionMeta
 * objects. Kept strictly disjoint from `buckets` so counts stay exact.
 */
export const unhydratedArchivedRoomsAtom = atom<UnhydratedArchivedRooms>(
  EMPTY_UNHYDRATED_ARCHIVED_ROOMS
);

// A live update only copies the buckets containing the changed rooms. Keep
// insertion order separately so existing list ordering survives bucketing.
const buckets = Array.from({ length: 128 }, () => atom<SessionBucket>(new Map()));
const nextOrderAtom = atom(0);

function getBucket(roomId: string) {
  let hash = 0;
  for (let i = 0; i < roomId.length; i++) {
    hash = Math.imul(hash ^ roomId.charCodeAt(i), 16777619);
  }
  return buckets[(hash >>> 0) % buckets.length]!;
}

export function getCachedSessionMeta(get: Getter, roomId: string): SessionMeta | undefined {
  return get(getBucket(roomId)).get(roomId)?.meta;
}

function byInsertionOrder(a: SessionRow, b: SessionRow): number {
  return a.order - b.order;
}

/** Whole-cache reads and replacements are reserved for bootstrap and bulk callers. */
export const sessionMetaCacheAtom: WritableAtom<SessionMetas, [ReplaceSessionMetas], void> = atom(
  (get): SessionMetas => {
    const rows = buckets.flatMap((bucket) => [...get(bucket).values()]).sort(byInsertionOrder);
    return Object.fromEntries(rows.map(({ roomId, meta }) => [roomId, meta]));
  },
  (get, set, update) => {
    const metas = typeof update === 'function' ? update(get(sessionMetaCacheAtom)) : update;
    const byBucket = new Map<(typeof buckets)[number], Map<string, SessionRow>>();
    let order = 0;
    const unhydrated = get(unhydratedArchivedRoomsAtom);
    let nextUnhydrated: Map<string, string | null> | null = null;
    for (const [roomId, meta] of Object.entries(metas)) {
      const bucket = getBucket(roomId);
      let rows = byBucket.get(bucket);
      if (!rows) byBucket.set(bucket, (rows = new Map()));
      rows.set(roomId, { roomId, order: order++, meta });
      if (unhydrated.has(roomId)) {
        nextUnhydrated ??= new Map(unhydrated);
        nextUnhydrated.delete(roomId);
      }
    }
    for (const bucket of buckets) {
      const rows = byBucket.get(bucket);
      if (rows || get(bucket).size) set(bucket, rows ?? new Map());
    }
    if (nextUnhydrated) {
      set(
        unhydratedArchivedRoomsAtom,
        nextUnhydrated.size > 0 ? nextUnhydrated : EMPTY_UNHYDRATED_ARCHIVED_ROOMS
      );
    }
    set(nextOrderAtom, order);
  }
);

export const updateSessionMetasAtom = atom(
  null,
  (
    get: Getter,
    set: Setter,
    updates: Iterable<readonly [roomId: string, value: UpdateValue]>,
    update: (
      roomId: string,
      previous: SessionMeta | undefined,
      value: UpdateValue
    ) => SessionMeta | undefined
  ) => {
    const changed = new Map<(typeof buckets)[number], Map<string, SessionRow>>();
    const initialOrder = get(nextOrderAtom);
    let nextOrder = initialOrder;
    const unhydrated = get(unhydratedArchivedRoomsAtom);
    let nextUnhydrated: Map<string, string | null> | null = null;
    for (const [roomId, value] of updates) {
      if (unhydrated.has(roomId)) {
        nextUnhydrated ??= new Map(unhydrated);
        nextUnhydrated.delete(roomId);
      }
      const bucket = getBucket(roomId);
      const rows = changed.get(bucket) ?? get(bucket);
      const previous = rows.get(roomId);
      const meta = update(roomId, previous?.meta, value);
      if (previous?.meta === meta) continue;

      let nextRows = changed.get(bucket);
      if (!nextRows) changed.set(bucket, (nextRows = new Map(rows)));
      if (meta) nextRows.set(roomId, { roomId, order: previous?.order ?? nextOrder++, meta });
      else nextRows.delete(roomId);
    }
    for (const [bucket, rows] of changed) set(bucket, rows);
    if (nextUnhydrated) {
      set(
        unhydratedArchivedRoomsAtom,
        nextUnhydrated.size > 0 ? nextUnhydrated : EMPTY_UNHYDRATED_ARCHIVED_ROOMS
      );
    }
    if (nextOrder !== initialOrder) set(nextOrderAtom, nextOrder);
  }
);

/** Placeholders held in memory until their first send writes durable metadata. */
export const pendingSendSessionMetasAtom = atom<SessionMetas>({});

export function getVisibleSessionMeta(get: Getter, roomId: string): SessionMeta | undefined {
  return getCachedSessionMeta(get, roomId) ?? get(pendingSendSessionMetasAtom)[roomId];
}

export const visibleSessionCountAtom = atom((get) => {
  const unhydrated = get(unhydratedArchivedRoomsAtom);
  let count = unhydrated.size;
  for (const bucket of buckets) count += get(bucket).size;
  for (const roomId of Object.keys(get(pendingSendSessionMetasAtom))) {
    if (!getCachedSessionMeta(get, roomId) && !unhydrated.has(roomId)) count++;
  }
  return count;
});

export const ownUnhydratedArchivedCountAtomFamily = atomFamily((userId: string) =>
  atom((get) => {
    if (!userId) return 0;
    const unhydrated = get(unhydratedArchivedRoomsAtom);
    if (unhydrated.size === 0) return 0;
    let count = 0;
    for (const owner of unhydrated.values()) {
      if (owner === userId) count++;
    }
    return count;
  })
);

function collectVisibleRows(
  get: Getter,
  rows: SessionRow[],
  include: (meta: SessionMeta) => boolean
): SessionRow[] {
  const pending = get(pendingSendSessionMetasAtom);
  rows.sort(byInsertionOrder);
  if (Object.keys(pending).length === 0) return rows;

  // Pending sessions retain their first position when the durable row arrives.
  const first: SessionRow[] = [];
  for (const [roomId, placeholder] of Object.entries(pending)) {
    const meta = getCachedSessionMeta(get, roomId) ?? placeholder;
    if (include(meta)) first.push({ roomId, order: 0, meta });
  }
  return first.concat(rows.filter((row) => !Object.hasOwn(pending, row.roomId)));
}

export function createSessionListAtom<T>(
  include: (meta: SessionMeta) => boolean,
  project: (roomId: string, meta: SessionMeta) => T,
  equal: (a: SessionMeta, b: SessionMeta) => boolean,
  { includePending = true } = {}
) {
  const lists = buckets.map((bucket) =>
    selectAtom(
      bucket,
      (rows) => [...rows.values()].filter(({ meta }) => include(meta)),
      (prev, next) =>
        prev.length === next.length &&
        prev.every((row, i) => {
          const other = next[i]!;
          return (
            row === other ||
            (row.roomId === other.roomId &&
              row.order === other.order &&
              equal(row.meta, other.meta))
          );
        })
    )
  );
  return selectAtom(
    atom((get) => {
      const rows = lists.flatMap((list) => get(list));
      return includePending ? collectVisibleRows(get, rows, include) : rows.sort(byInsertionOrder);
    }),
    (rows) => rows.map(({ roomId, meta }) => project(roomId, meta)),
    (prev, next) => prev.length === next.length && prev.every((entry, i) => entry === next[i])
  );
}

export type SessionReadRootMeta = Pick<
  SessionMeta,
  'id' | 'parentSessionId' | 'machineId' | 'userId'
>;
const sessionReadRootRowsAtom = createSessionListAtom(
  () => true,
  (_roomId, { id, parentSessionId, machineId, userId }): SessionReadRootMeta => ({
    id,
    parentSessionId,
    machineId,
    userId,
  }),
  (a, b) =>
    a.id === b.id &&
    a.parentSessionId === b.parentSessionId &&
    a.machineId === b.machineId &&
    a.userId === b.userId,
  { includePending: false }
);

/** Only the durable fields that determine inheritance of session read grants. */
export const sessionReadRootsAtom = atom(
  (get) => new Map(get(sessionReadRootRowsAtom).map((meta) => [meta.id, meta]))
);

// Build each relationship once per changed bucket, shared by all parent and
// opener views. Checking containment and access still happens in the caller.
const relatedRows = buckets.map((bucket) =>
  atom((get) => {
    const byId = new Map<string, SessionRow[]>();
    for (const row of get(bucket).values()) {
      for (const id of [row.meta.parentSessionId, row.meta.openedBySessionId]) {
        if (!id || byId.get(id)?.at(-1) === row) continue;
        const group = byId.get(id);
        if (group) group.push(row);
        else byId.set(id, [row]);
      }
    }
    return byId;
  })
);

export function listRelatedSessionMetas(
  get: Getter,
  id: string | undefined,
  include: (meta: SessionMeta) => boolean
): SessionMeta[] {
  const rows: SessionRow[] = [];
  if (id) {
    for (const bucket of relatedRows) {
      for (const row of get(bucket).get(id) ?? []) {
        if (include(row.meta)) rows.push(row);
      }
    }
  }
  return collectVisibleRows(get, rows, include).map(({ meta }) => meta);
}
