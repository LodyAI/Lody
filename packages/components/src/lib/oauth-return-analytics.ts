export type PendingOAuthProvider = 'github' | 'google' | 'apple' | 'discord';

export type PendingOAuth = {
  provider: PendingOAuthProvider;
  login_surface: string;
  started_at_ms: number;
};

// OAuth is a full-page redirect away from the app, so success cannot be observed
// inline in handleSocialLogin. We stash a short-lived marker before redirecting
// and read it back once an authenticated route has a ready PostHog client.
const OAUTH_PENDING_STORAGE_KEY = 'lody.auth.oauth_pending';
const OAUTH_PENDING_MAX_AGE_MS = 10 * 60 * 1000;
// Heuristic only — the authoritative is_new_user comes from better-auth on the
// server. Treat accounts created within this window as new signups.
const OAUTH_NEW_USER_WINDOW_MS = 2 * 60 * 1000;

export function writePendingOAuth(marker: PendingOAuth): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage?.setItem(OAUTH_PENDING_STORAGE_KEY, JSON.stringify(marker));
  } catch {
    // sessionStorage can be unavailable (private mode / sandboxed iframe); the
    // marker is best-effort and oauth_returned simply degrades to not firing.
  }
}

export function readAndClearPendingOAuth(): PendingOAuth | null {
  if (typeof window === 'undefined') {
    return null;
  }
  let raw: string | null = null;
  try {
    raw = window.sessionStorage?.getItem(OAUTH_PENDING_STORAGE_KEY) ?? null;
    window.sessionStorage?.removeItem(OAUTH_PENDING_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as PendingOAuth).provider !== 'string' ||
      typeof (parsed as PendingOAuth).started_at_ms !== 'number'
    ) {
      return null;
    }
    const marker = parsed as PendingOAuth;
    if (Date.now() - marker.started_at_ms > OAUTH_PENDING_MAX_AGE_MS) {
      return null;
    }
    return marker;
  } catch {
    return null;
  }
}

type SessionUserWithCreatedAt = { id?: string; createdAt?: string | number | Date };

export function inferIsNewUser(sessionUser: unknown): boolean | null {
  if (!sessionUser || typeof sessionUser !== 'object') {
    return null;
  }
  const createdAt = (sessionUser as SessionUserWithCreatedAt).createdAt;
  if (createdAt == null) {
    return null;
  }
  const createdAtMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdAtMs)) {
    return null;
  }
  return Date.now() - createdAtMs <= OAUTH_NEW_USER_WINDOW_MS;
}
