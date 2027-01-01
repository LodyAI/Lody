import { useEffect } from 'react';
import { safeStorage } from '@/lib/e2ee-actionable-failure';
import { markE2eeSetupSeen } from '@/lib/e2ee-setup-state';

/** Remembers that the setup card was on screen. The card on screen does not change by it. */
export function E2eeSetupSeen({
  accountId,
  workspaceId,
}: {
  accountId: string;
  workspaceId: string;
}) {
  useEffect(
    () => markE2eeSetupSeen(safeStorage(), accountId, workspaceId),
    [accountId, workspaceId]
  );
  return null;
}
