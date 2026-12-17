import { useLayoutEffect, useMemo, useRef } from 'react';
import type { SessionSharingState } from '@/lib/session-sharing';

/**
 * Sidebar rows are memoized, so a row re-renders only when its props change
 * identity. The sidebar rebuilds its row objects from every session, presence or
 * sharing change; these helpers hand an unchanged row its previous object so one
 * session's update re-renders that session's row instead of the whole list.
 *
 * Equality is by content for plain data (objects, arrays, Dates) and by identity
 * for anything else, functions included.
 */
export function sidebarRowValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
      if (!sidebarRowValueEqual(a[index], b[index])) return false;
    }
    return true;
  }
  const prototype = Object.getPrototypeOf(a);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getPrototypeOf(b) !== prototype) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!sidebarRowValueEqual(left[key], right[key])) return false;
  }
  return true;
}

/**
 * Returns `next` with every row whose content equals the previous row of the same
 * id replaced by that previous object. When nothing changed, returns `previous`
 * itself so list-level memos see no change either.
 */
export function reuseUnchangedSidebarRows<T>(
  previous: T[],
  next: T[],
  getId: (row: T) => string
): T[] {
  if (previous.length === 0) return next;
  const previousById = new Map<string, T>();
  for (const row of previous) previousById.set(getId(row), row);
  let allReused = previous.length === next.length;
  const rows = next.map((row, index) => {
    const before = previousById.get(getId(row));
    const kept = before !== undefined && sidebarRowValueEqual(before, row) ? before : row;
    if (kept !== previous[index]) allReused = false;
    return kept;
  });
  return allReused ? previous : rows;
}

/** {@link reuseUnchangedSidebarRows} for a map keyed by row id. */
export function reuseUnchangedSidebarEntries<V>(
  previous: ReadonlyMap<string, V>,
  next: ReadonlyMap<string, V>,
  equal: (a: V, b: V) => boolean = sidebarRowValueEqual
): ReadonlyMap<string, V> {
  if (previous.size === 0) return next;
  let allReused = previous.size === next.size;
  const entries = new Map<string, V>();
  for (const [id, value] of next) {
    const before = previous.get(id);
    const kept = before !== undefined && equal(before, value) ? before : value;
    if (kept !== before) allReused = false;
    entries.set(id, kept);
  }
  return allReused ? previous : entries;
}

/** Keeps row identity across rebuilds of a sidebar row list; see {@link reuseUnchangedSidebarRows}. */
export function useStableSidebarRows<T>(rows: T[], getId: (row: T) => string): T[] {
  const previousRef = useRef<T[]>([]);
  const getIdRef = useRef(getId);
  getIdRef.current = getId;
  return useMemo(() => {
    const stable = reuseUnchangedSidebarRows(previousRef.current, rows, getIdRef.current);
    previousRef.current = stable;
    return stable;
  }, [rows]);
}

/** Returns `value` while `isEqual(previous, value)` holds, keeping its reference identity. */
export function useStableValue<T>(value: T, isEqual: (prev: T, next: T) => boolean): T {
  const ref = useRef(value);
  const stable = isEqual(ref.current, value) ? ref.current : value;
  useLayoutEffect(() => {
    ref.current = stable;
  }, [stable]);
  return stable;
}

/** Keeps entry identity across rebuilds of a per-row map; see {@link reuseUnchangedSidebarEntries}. */
export function useStableSidebarEntries<V>(
  entries: ReadonlyMap<string, V>,
  equal: (a: V, b: V) => boolean = sidebarRowValueEqual
): ReadonlyMap<string, V> {
  const previousRef = useRef<ReadonlyMap<string, V>>(new Map());
  const equalRef = useRef(equal);
  equalRef.current = equal;
  return useMemo(() => {
    const stable = reuseUnchangedSidebarEntries(previousRef.current, entries, equalRef.current);
    previousRef.current = stable;
    return stable;
  }, [entries]);
}

/**
 * The part of a sharing state a sidebar row displays. Its actions are rebuilt
 * on every resolve and rows never call them: the share flow reads the live
 * state from the sidebar's own map when the person asks.
 */
export function toSidebarRowSharing(
  state: SessionSharingState | undefined
): SessionSharingState | undefined {
  if (!state) return state;
  const {
    retryMembers: _retryMembers,
    setMemberReadAccess: _setMemberReadAccess,
    openMachineSettings: _openMachineSettings,
    setReadAccess: _setReadAccess,
    ...display
  } = state;
  return display;
}

/**
 * `memo` equality for a sidebar row: props named in `valueKeys` (per-render
 * objects such as tree nodes) compare by content, everything else by identity.
 */
export function sidebarRowPropsEqual<P extends object>(
  prev: P,
  next: P,
  valueKeys: ReadonlySet<string>
): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    const before = prev[key as keyof P];
    const after = next[key as keyof P];
    if (Object.is(before, after)) continue;
    if (!valueKeys.has(key) || !sidebarRowValueEqual(before, after)) return false;
  }
  return true;
}
