import type { E2eeMemberOffer } from '@lody/cloud-api';
import { parseMemberLinkSecret } from '@lody/e2ee-client/member';
const hash = /^[0-9a-f]{64}$/;
const INVITE_LINK_SECRETS_STORAGE_KEY = 'lody:e2ee:invite-link-secrets:v1';
const PENDING_JOIN_SECRET_PREFIX = 'lody:e2ee:join-link-secret:';

type StoredLinkSecrets = Record<string, { secret: string; expiresAt: number }>;

function readStoredLinkSecrets(now = Date.now()): StoredLinkSecrets {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(INVITE_LINK_SECRETS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: StoredLinkSecrets = {};
    let changed = false;
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { secret?: unknown }).secret === 'string' &&
        typeof (entry as { expiresAt?: unknown }).expiresAt === 'number' &&
        (entry as { expiresAt: number }).expiresAt > now &&
        parseMemberLinkSecret((entry as { secret: string }).secret) !== null
      ) {
        next[key] = {
          secret: (entry as { secret: string }).secret.trim(),
          expiresAt: (entry as { expiresAt: number }).expiresAt,
        };
      } else {
        changed = true;
      }
    }
    if (changed) writeStoredLinkSecrets(next);
    return next;
  } catch {
    return {};
  }
}

function writeStoredLinkSecrets(entries: StoredLinkSecrets): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (Object.keys(entries).length === 0) {
      window.localStorage.removeItem(INVITE_LINK_SECRETS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(INVITE_LINK_SECRETS_STORAGE_KEY, JSON.stringify(entries));
    }
  } catch {
    /* Storage unavailable or full; degrade gracefully. */
  }
}

/** Persist the creating device's local `#fragment` link secret (never sent to the server). */
export function saveMemberInviteLinkSecret(
  workspaceId: string,
  token: string,
  secret: string,
  expiresAt: number
): void {
  if (parseMemberLinkSecret(secret) === null) return;
  const entries = readStoredLinkSecrets();
  entries[`${workspaceId}:${token}`] = { secret: secret.trim(), expiresAt };
  writeStoredLinkSecrets(entries);
}

/** Read this device's locally stored `#fragment` link secret for an invitation, if still valid. */
export function readMemberInviteLinkSecret(
  workspaceId: string,
  token: string,
  now = Date.now()
): string | null {
  const entries = readStoredLinkSecrets(now);
  return entries[`${workspaceId}:${token}`]?.secret ?? null;
}

/** Remove the locally stored `#fragment` link secret once revoked, approved, or expired. */
export function deleteMemberInviteLinkSecret(workspaceId: string, token: string): void {
  const entries = readStoredLinkSecrets();
  const key = `${workspaceId}:${token}`;
  if (!(key in entries)) return;
  delete entries[key];
  writeStoredLinkSecrets(entries);
}

/** Clear the invitee's transient tab-scoped `#fragment` secret after submitting a join request. */
export function clearPendingJoinLinkSecret(token: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(`${PENDING_JOIN_SECRET_PREFIX}${token}`);
  } catch {
    /* Ignore restricted sessionStorage. */
  }
}

function savePendingJoinLinkSecret(token: string, secret: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(`${PENDING_JOIN_SECRET_PREFIX}${token}`, secret);
  } catch {
    /* Ignore restricted sessionStorage. */
  }
}

function loadPendingJoinLinkSecret(token: string): string | undefined {
  if (typeof window === 'undefined' || !window.sessionStorage) return undefined;
  try {
    const raw = window.sessionStorage.getItem(`${PENDING_JOIN_SECRET_PREFIX}${token}`);
    return raw && parseMemberLinkSecret(raw) !== null ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

function scrubLinkSecretFromHash(token: string, offer: E2eeMemberOffer): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const hashValue = window.location.hash;
    const marker = hashValue.lastIndexOf('e2ee=');
    if (marker < 0) return;
    const params = new URLSearchParams(hashValue.slice(marker));
    if (!params.has('s')) return;
    const prefix = hashValue.slice(0, marker);
    const cleaned = `${prefix}e2ee=${encodeURIComponent(JSON.stringify(publicMemberOffer(offer)))}`;
    const nextUrl = `${window.location.pathname}${window.location.search}${cleaned.startsWith('#') ? cleaned : `#${cleaned}`}`;
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    /* Ignore history restrictions in sandboxed/test environments. */
  }
  void token;
}
export function parseMemberOffer(input: string, token?: string): E2eeMemberOffer | null {
  if (input.length > 20480) return null;
  try {
    const value = JSON.parse(input) as E2eeMemberOffer;
    if (
      value.version !== 2 ||
      typeof value.workspaceId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(value.workspaceId) ||
      !hash.test(value.genesisHash) ||
      !hash.test(value.endorser) ||
      !hash.test(value.token) ||
      (token !== undefined && value.token !== token) ||
      (value.genesisRecordHex !== undefined &&
        (typeof value.genesisRecordHex !== 'string' ||
          value.genesisRecordHex.length > 16384 ||
          !/^(?:[0-9a-f]{2})+$/.test(value.genesisRecordHex))) ||
      !['email', 'link'].includes(value.mode) ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= 0 ||
      !Number.isSafeInteger(value.checkpointPosition) ||
      value.checkpointPosition < 0 ||
      value.checkpointPosition % 129 !== 0 ||
      !hash.test(value.checkpointHash)
    )
      return null;
    return publicMemberOffer(value);
  } catch {
    return null;
  }
}
export function readMemberOffer(token: string): E2eeMemberOffer | null {
  if (typeof window === 'undefined') return null;
  // The desktop hash router can place the invitation fragment after its route hash.
  const marker = window.location.hash.lastIndexOf('e2ee=');
  const fragment = marker < 0 ? '' : window.location.hash.slice(marker);
  const value = new URLSearchParams(fragment).get('e2ee');
  return value ? parseMemberOffer(value, token) : null;
}

/**
 * Parse the invitation offer and optional out-of-band `#fragment` link secret (`s=`).
 * Immediately scrubs `s=` from the browser URL bar via `history.replaceState` so it
 * does not linger in history or leak on copy, while keeping a transient tab-scoped
 * copy in `sessionStorage` so a `/login` redirect preserves it until submission.
 */
export function readMemberOfferWithSecret(
  token: string
): { offer: E2eeMemberOffer; linkSecret?: string } | null {
  if (typeof window === 'undefined') return null;
  const marker = window.location.hash.lastIndexOf('e2ee=');
  const fragment = marker < 0 ? '' : window.location.hash.slice(marker);
  const params = new URLSearchParams(fragment);
  const value = params.get('e2ee');
  const offer = value ? parseMemberOffer(value, token) : null;
  if (!offer) return null;
  const rawSecret = params.get('s');
  const validSecret =
    rawSecret && parseMemberLinkSecret(rawSecret) !== null ? rawSecret.trim() : undefined;
  if (validSecret) {
    savePendingJoinLinkSecret(token, validSecret);
    scrubLinkSecretFromHash(token, offer);
    return { offer, linkSecret: validSecret };
  }
  const cachedSecret = loadPendingJoinLinkSecret(token);
  return cachedSecret ? { offer, linkSecret: cachedSecret } : { offer };
}
/** Public invitation pins only (formats-v1 §18.1): no endorsement and no genesis record,
 * which a joiner takes from the preview and checks against `genesisHash`. */
export const publicMemberOffer = (offer: E2eeMemberOffer): Omit<E2eeMemberOffer, 'signature'> => ({
  version: offer.version,
  workspaceId: offer.workspaceId,
  genesisHash: offer.genesisHash,
  endorser: offer.endorser,
  token: offer.token,
  mode: offer.mode,
  expiresAt: offer.expiresAt,
  checkpointPosition: offer.checkpointPosition,
  checkpointHash: offer.checkpointHash,
});
export const memberJoinPath = (offer: E2eeMemberOffer, linkSecret?: string) => {
  const base = `/join/${offer.token}#e2ee=${encodeURIComponent(JSON.stringify(publicMemberOffer(offer)))}`;
  return linkSecret && parseMemberLinkSecret(linkSecret) !== null
    ? `${base}&s=${encodeURIComponent(linkSecret.trim())}`
    : base;
};
/** Same signed pins; relay previews omit the genesis record, which `genesisHash` pins. */
export const sameMemberOffer = (a: E2eeMemberOffer, b: E2eeMemberOffer) =>
  a.version === b.version &&
  a.workspaceId === b.workspaceId &&
  a.genesisHash === b.genesisHash &&
  a.endorser === b.endorser &&
  a.token === b.token &&
  a.mode === b.mode &&
  a.expiresAt === b.expiresAt &&
  a.checkpointPosition === b.checkpointPosition &&
  a.checkpointHash === b.checkpointHash;
export const desktopMemberJoinLink = (offer: E2eeMemberOffer, linkSecret?: string) => {
  const base = `lody://invite/open?${new URLSearchParams({ memberOffer: JSON.stringify(publicMemberOffer(offer)) })}`;
  return linkSecret && parseMemberLinkSecret(linkSecret) !== null
    ? `${base}#s=${encodeURIComponent(linkSecret.trim())}`
    : base;
};
