import type { GitHostControlScope } from '@lody/shared';

export type GitHostControlTokenMintArgs = {
  workspaceId: string;
  machineId: string;
  scope: 'manage' | 'repo';
  repoKey?: string;
};

export type GitHostControlTokenMintResult =
  | { ok: true; requestToken: string; expiresAt: number }
  | { ok: false; error: string };

export type GitHostControlTokenMinter = (
  args: GitHostControlTokenMintArgs
) => Promise<GitHostControlTokenMintResult>;

const DEFAULT_SAFETY_MARGIN_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 128;

export function createGitHostControlTokenCache(options: {
  workspaceId: string;
  minter: GitHostControlTokenMinter;
  now?: () => number;
  safetyMarginMs?: number;
  maxEntries?: number;
}) {
  const now = options.now ?? Date.now;
  const safetyMarginMs = options.safetyMarginMs ?? DEFAULT_SAFETY_MARGIN_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const entries = new Map<string, { token: string; expiresAt: number }>();
  const inFlight = new Map<string, Promise<GitHostControlTokenMintResult>>();

  const keyFor = (machineId: string, scopeInfo: GitHostControlScope): string =>
    `${machineId}::${scopeInfo.scope}::${scopeInfo.scope === 'repo' ? scopeInfo.repoKey : ''}`;

  const getToken = async (
    machineId: string,
    scopeInfo: GitHostControlScope
  ): Promise<{ ok: true; token: string } | { ok: false; error: string }> => {
    const cacheKey = keyFor(machineId, scopeInfo);
    const cached = entries.get(cacheKey);
    if (cached && cached.expiresAt - safetyMarginMs > now()) {
      return { ok: true, token: cached.token };
    }
    entries.delete(cacheKey);

    let pending = inFlight.get(cacheKey);
    if (!pending) {
      pending = options
        .minter({
          workspaceId: options.workspaceId,
          machineId,
          scope: scopeInfo.scope,
          ...(scopeInfo.scope === 'repo' ? { repoKey: scopeInfo.repoKey } : {}),
        })
        .finally(() => {
          inFlight.delete(cacheKey);
        });
      inFlight.set(cacheKey, pending);
    }

    const minted = await pending;
    if (!minted.ok) {
      return minted;
    }
    if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
    entries.set(cacheKey, { token: minted.requestToken, expiresAt: minted.expiresAt });
    return { ok: true, token: minted.requestToken };
  };

  const clear = () => {
    entries.clear();
    inFlight.clear();
  };

  return { getToken, clear };
}
