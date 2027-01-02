import type { SnapshotSource } from './external-snapshot';

/** Whether an encrypted workspace opens on this device. `missing`: the host has no identity
 * for it, which another window can change. `refused`: the workspace turned this device away,
 * so only opening it proves otherwise, even where the host still keeps an identity.
 * `unknown`: the host was asked and could not say. */
export type E2eeWorkspaceAccess = 'open' | 'missing' | 'refused' | 'unknown';

let known: ReadonlyMap<string, E2eeWorkspaceAccess> = new Map();
const listeners = new Set<() => void>();

/** What this window has found out so far, by `e2eeWorkspaceAccessKey`. Display only: opening
 * a workspace always asks the host. */
export const e2eeWorkspaceAccess: SnapshotSource<typeof known> = {
  getSnapshot: () => known,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export const e2eeWorkspaceAccessKey = (accountId: string, workspaceId: string) =>
  JSON.stringify([accountId, workspaceId]);

export function setE2eeWorkspaceAccess(
  accountId: string,
  workspaceId: string,
  access: E2eeWorkspaceAccess
) {
  const key = e2eeWorkspaceAccessKey(accountId, workspaceId);
  if (known.get(key) === access) return;
  known = new Map(known).set(key, access);
  for (const listener of listeners) listener();
}
