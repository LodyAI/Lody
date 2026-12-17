export type PendingOAuthProvider = 'github' | 'google' | 'apple' | 'discord';

export type PendingOAuth = {
  provider: PendingOAuthProvider;
  login_surface: string;
  started_at_ms: number;
  last_method_recorded?: boolean;
};

const OAUTH_PENDING_STORAGE_KEY = 'lody.auth.oauth_pending';
const OAUTH_PENDING_MAX_AGE_MS = 10 * 60 * 1000;
const OAUTH_NEW_USER_WINDOW_MS = 2 * 60 * 1000;

function parsePendingOAuth(raw: string | null): PendingOAuth | null {
  if (!raw) return null;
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

export function writePendingOAuth(marker: PendingOAuth): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage?.setItem(OAUTH_PENDING_STORAGE_KEY, JSON.stringify(marker));
  } catch {
    return;
  }
}

export function consumePendingOAuthLastMethod(): PendingOAuthProvider | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.sessionStorage?.getItem(OAUTH_PENDING_STORAGE_KEY) ?? null;
    if (!raw) return null;
    const marker = parsePendingOAuth(raw);
    if (!marker) {
      window.sessionStorage?.removeItem(OAUTH_PENDING_STORAGE_KEY);
      return null;
    }
    if (marker.last_method_recorded) {
      return null;
    }
    window.sessionStorage?.setItem(
      OAUTH_PENDING_STORAGE_KEY,
      JSON.stringify({ ...marker, last_method_recorded: true })
    );
    return marker.provider;
  } catch {
    return null;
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
  return parsePendingOAuth(raw);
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
