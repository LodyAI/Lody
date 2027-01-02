import type { PendingE2eeRequestLists } from './create-e2ee-workspace';
import { listPendingE2eeWorkspacesByArchive } from './e2ee-workspace-storage';

export function readPendingRequestLists(accountId: string | null): PendingE2eeRequestLists {
  if (!accountId) return { active: [], archived: [] };
  try {
    return listPendingE2eeWorkspacesByArchive(localStorage, accountId);
  } catch {
    return { active: [], archived: [] };
  }
}
