import type { E2eeMemberOffer } from '@lody/cloud-api';
import { parseMemberLinkSecret } from '@lody/e2ee-client/member';
const hash = /^[0-9a-f]{64}$/;
const INVITE_LINK_SECRETS_STORAGE_KEY = 'lody:e2ee:invite-link-secrets:v1';
const PENDING_JOIN_SECRET_PREFIX = 'lody:e2ee:join-link-secret:';
const BROWSER_JOIN_PREFIX = 'lody:e2ee:join-in-browser:';

type StoredLinkSecrets = Record<
  string,
  {
    secret: string;
    expiresAt: number;
    /** What this device signed; absent once the link must not be handed out again. */
    offer?: E2eeMemberOffer;
  }
>;

const linkKey = (workspaceId: string, token: string) => `${workspaceId}:${token}`;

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
        const offer = parseMemberOffer(JSON.stringify('offer' in entry ? entry.offer : null));
        next[key] = {
          secret: (entry as { secret: string }).secret.trim(),
          expiresAt: (entry as { expiresAt: number }).expiresAt,
          ...(offer && linkKey(offer.workspaceId, offer.token) === key ? { offer } : {}),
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

/** Persist a link this device made: its `#fragment` secret, never sent to the server, and the
 * offer this device signed. */
export function saveMemberInviteLink(offer: E2eeMemberOffer, secret: string): void {
  if (parseMemberLinkSecret(secret) === null) return;
  const entries = readStoredLinkSecrets();
  entries[linkKey(offer.workspaceId, offer.token)] = {
    secret: secret.trim(),
    expiresAt: offer.expiresAt,
    offer: publicMemberOffer(offer),
  };
  writeStoredLinkSecrets(entries);
}

/** A link this device made, from its own signed offer: the server's list could name another
 * genesis or checkpoint under the same token. Null for every other link. */
export function readMemberInviteLink(
  workspaceId: string,
  token: string
): { offer: E2eeMemberOffer; secret: string } | null {
  const entry = readStoredLinkSecrets()[linkKey(workspaceId, token)];
  return entry?.offer ? { offer: entry.offer, secret: entry.secret } : null;
}

/** Hand this link out no more. Its secret stays: it still checks requests that came through it. */
export function retireMemberInviteLink(workspaceId: string, token: string): void {
  const entries = readStoredLinkSecrets();
  const entry = entries[linkKey(workspaceId, token)];
  if (!entry?.offer) return;
  delete entry.offer;
  writeStoredLinkSecrets(entries);
}

/** Read this device's locally stored `#fragment` link secret for an invitation, if still valid. */
export function readMemberInviteLinkSecret(
  workspaceId: string,
  token: string,
  now = Date.now()
): string | null {
  const entries = readStoredLinkSecrets(now);
  return entries[linkKey(workspaceId, token)]?.secret ?? null;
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

/** The person said that this browser is theirs, so it may join. Kept for the tab, because
 * signing in leaves the invitation and comes back to it. */
export function chooseBrowserForJoin(token: string): void {
  try {
    window.sessionStorage.setItem(`${BROWSER_JOIN_PREFIX}${token}`, '1');
  } catch {
    /* Restricted sessionStorage: the page asks again after signing in. */
  }
}

export function isBrowserChosenForJoin(token: string): boolean {
  try {
    return window.sessionStorage.getItem(`${BROWSER_JOIN_PREFIX}${token}`) === '1';
  } catch {
    return false;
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
