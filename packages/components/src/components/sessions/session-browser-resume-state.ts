import type * as S from '@lody/shared';
import { LRUCache } from '@/lib/lru-cache';
import { hasUsableManagedPreviewUrl } from '@/lib/session-browser-url';

export type SessionBrowserNavigationHistory = { entries: string[]; index: number };
export type CachedRemotePreviewLink = { connection: S.PreviewConnection; expiresAt: number };
export type SessionBrowserResumeState = {
  currentAddress?: S.BrowserAddress;
  history: SessionBrowserNavigationHistory;
  machinePlane?: 'local' | 'cloud';
  localEndpoint?: S.SessionPreviewEndpoint;
  remotePreview?: CachedRemotePreviewLink;
};
export type BackgroundBrowserSessionEntry<T extends { id: S.SessionId } = { id: S.SessionId }> = {
  readonly session: T;
  readonly parkedAt: number | null;
  readonly lastActiveAt: number;
};
type Bg<T extends { id: S.SessionId }> = BackgroundBrowserSessionEntry<T>;
const states = new LRUCache<S.SessionId, SessionBrowserResumeState>(50);
const pos = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

export const resolveRemotePreviewExpiresAt = (
  c: S.PreviewConnection,
  exp?: number,
  now = Date.now()
) => (pos(exp) ? exp : now + (pos(c.idleTimeoutMs) ? c.idleTimeoutMs : 3_600_000));
export const isCachedRemotePreviewValid = (
  c: CachedRemotePreviewLink | undefined,
  now = Date.now()
): c is CachedRemotePreviewLink & {
  connection: S.PreviewConnection & { status: 'active'; publicUrl: string };
} => Boolean(c && hasUsableManagedPreviewUrl(c.connection) && c.expiresAt > now);
export const readSessionBrowserResumeState = (id: S.SessionId) => states.get(id) ?? null;
export const clearSessionBrowserResumeState = (id: S.SessionId) => void states.delete(id);
export const clearAllSessionBrowserResumeStates = () => states.clear();

export const rememberSessionBrowserResumeState = (
  id: S.SessionId,
  patch: Partial<SessionBrowserResumeState>
) => {
  const prev = states.get(id);
  const next: SessionBrowserResumeState = {
    ...prev,
    ...patch,
    history: patch.history ?? prev?.history ?? { entries: [], index: -1 },
  };
  if ('localEndpoint' in patch && patch.localEndpoint === undefined) delete next.localEndpoint;
  if ('remotePreview' in patch && patch.remotePreview === undefined) delete next.remotePreview;
  states.set(id, next);
};
export const rememberSessionRemotePreview = (
  id: S.SessionId,
  conn: S.PreviewConnection | undefined,
  exp?: number,
  now = Date.now()
) => {
  const remotePreview = hasUsableManagedPreviewUrl(conn)
    ? { connection: conn, expiresAt: resolveRemotePreviewExpiresAt(conn, exp, now) }
    : undefined;
  return (rememberSessionBrowserResumeState(id, { remotePreview }), remotePreview);
};
export const reconcileBackgroundBrowserSessions = <T extends { id: S.SessionId }>(
  entries: readonly Bg<T>[],
  active: T | null,
  { now, maxEntries, ttlMs }: { now: number; maxEntries: number; ttlMs: number }
): Bg<T>[] => {
  let changed = false;
  let found = false;
  const next: Bg<T>[] = [];
  for (const e of entries) {
    if (active && e.session.id === active.id) {
      found = true;
      const dirty = e.parkedAt !== null || e.session !== active;
      (next.push(dirty ? { session: active, parkedAt: null, lastActiveAt: now } : e),
        (changed ||= dirty));
    } else if (e.parkedAt !== null && now - e.parkedAt >= ttlMs) changed = true;
    else
      (next.push(e.parkedAt === null ? { ...e, parkedAt: now } : e),
        (changed ||= e.parkedAt === null));
  }
  if (active && !found)
    (next.push({ session: active, parkedAt: null, lastActiveAt: now }), (changed = true));
  while (next.length > maxEntries) {
    let ev = -1;
    next.forEach(
      (e, i) =>
        e.parkedAt !== null && (ev < 0 || e.lastActiveAt < next[ev]!.lastActiveAt) && (ev = i)
    );
    (next.splice(ev >= 0 ? ev : 0, 1), (changed = true));
  }
  return changed ? next : (entries as Bg<T>[]);
};
export const removeBackgroundBrowserSession = <T extends { id: S.SessionId }>(
  entries: readonly Bg<T>[],
  id: S.SessionId
) =>
  entries.some((e) => e.session.id === id)
    ? entries.filter((e) => e.session.id !== id)
    : (entries as Bg<T>[]);
export const nextBackgroundBrowserExpiryDelay = <T extends { id: S.SessionId }>(
  entries: readonly Bg<T>[],
  { now, ttlMs }: { now: number; ttlMs: number }
) => {
  const rem = entries.flatMap((e) =>
    e.parkedAt === null ? [] : [Math.max(0, e.parkedAt + ttlMs - now)]
  );
  return rem.length > 0 ? Math.min(...rem) : null;
};
