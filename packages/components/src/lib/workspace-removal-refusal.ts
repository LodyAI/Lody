export type WorkspaceRemovalRefusal = {
  reason: 'not-owner' | 'billing' | 'other';
  detail?: string;
};

/** A definite server refusal, or null when the outcome is unknown (transport failure,
 * timeout, unclassified server error). Only the server's answer refuses; a missing
 * status never does. */
export function workspaceRemovalRefusal(error: unknown): WorkspaceRemovalRefusal | null {
  if (!error || typeof error !== 'object') return null;
  const value = error as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof value.status === 'number' ? value.status : undefined;
  const code = typeof value.code === 'string' ? value.code : '';
  const message = typeof value.message === 'string' ? value.message : '';
  if (status === undefined) return null;
  if (/billing|subscription/i.test(`${code} ${message}`))
    return { reason: 'billing', ...(code || message ? { detail: code || message } : {}) };
  if (status === 403) return { reason: 'not-owner' };
  if (status >= 400 && status < 500 && status !== 408 && status !== 429)
    return { reason: 'other', ...(code || message ? { detail: code || message } : {}) };
  return null;
}
