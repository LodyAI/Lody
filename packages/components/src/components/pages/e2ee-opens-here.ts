import type { RestoreOutcome } from './e2ee-restore-from-backup';

/** This workspace's own restore is done. Another one's never opens it, even under the same
 * name. */
export const opensHere = (outcome: RestoreOutcome | undefined, workspaceId: string) =>
  outcome?.results?.some(
    (row) => row.workspaceId === workspaceId && row.outcome === 'Committed'
  ) === true;
