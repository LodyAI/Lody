import { z } from 'zod';

const KEY = 'lody:cloudWorkspaceSnapshot';

const SnapshotSchema = z.array(
  z.object({ id: z.string(), slug: z.string(), name: z.string(), encrypted: z.boolean() })
);
export type CloudWorkspaceSnapshot = z.infer<typeof SnapshotSchema>;

/**
 * The account's workspaces as last listed. A page showing a local workspace has no cloud
 * connection, so its switcher uses this. Opening one still checks access.
 */
export function readCloudWorkspaceSnapshot(): CloudWorkspaceSnapshot {
  try {
    return SnapshotSchema.parse(JSON.parse(localStorage.getItem(KEY) ?? '[]'));
  } catch {
    return [];
  }
}

/** `null` on sign-out. */
export function writeCloudWorkspaceSnapshot(workspaces: CloudWorkspaceSnapshot | null): void {
  try {
    if (workspaces === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(workspaces));
  } catch {
    // Only the switcher of a local workspace misses them.
  }
}
