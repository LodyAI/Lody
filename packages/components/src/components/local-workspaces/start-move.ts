import { getIpcServices } from '@/lib/electron-ipc-client';
import { refreshLocalWorkspaces } from '../../providers/local-platform-provider';

const KEY = 'lody:localWorkspaceMoveToStart';

/** The local workspace whose move into `targetWorkspaceId` was chosen but not taken over by
 * the daemon yet. */
export function readMoveToStart(targetWorkspaceId: string): string | null {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? 'null') as {
      from?: unknown;
      to?: unknown;
    } | null;
    return value?.to === targetWorkspaceId && typeof value.from === 'string' ? value.from : null;
  } catch {
    return null;
  }
}

/**
 * Hands the move to the daemon, which then retries by itself. Remembered first, so a new
 * workspace whose move did not start offers it again instead of staying empty.
 */
export async function startLocalWorkspaceMove(from: string, to: string): Promise<void> {
  localStorage.setItem(KEY, JSON.stringify({ from, to }));
  const services = getIpcServices();
  if (!services) throw new Error('Local workspaces need the desktop app');
  await services.localWorkspaces.move({ workspaceId: from, targetWorkspaceId: to });
  localStorage.removeItem(KEY);
  await refreshLocalWorkspaces();
}
