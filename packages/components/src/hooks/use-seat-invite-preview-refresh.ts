import { useCallback, useEffect, useRef, useState } from 'react';
import type { SeatInvitePreview } from '@lody/cloud-api';
import { useCloudAction } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';

export function needsSeatInvitePreviewRefresh(preview?: SeatInvitePreview | null): boolean {
  return preview?.status === 'billed' && preview.proratedAmount === null;
}

/**
 * Self-heals stale paid seat invite previews once per workspace via the
 * read-only-on-Stripe `billing:refreshWorkspaceSeatInvitePreview` action and
 * exposes a manual Refresh handler when pricing remains unavailable.
 */
export function useSeatInvitePreviewRefresh({
  workspaceId,
  preview,
  enabled = true,
  onAfterRefresh,
}: {
  workspaceId?: string | null;
  preview?: SeatInvitePreview | null;
  enabled?: boolean;
  onAfterRefresh?: () => Promise<unknown> | void;
}): {
  refreshSeatPreview: (() => void) | undefined;
  refreshingSeatPreview: boolean;
} {
  const canRefresh = Boolean(workspaceId);
  const refreshAction = useCloudAction(cloudOperations.billing.refreshWorkspaceSeatInvitePreview);
  const [refreshingSeatPreview, setRefreshingSeatPreview] = useState(false);
  const inFlightRef = useRef(false);
  const autoAttemptedWorkspaceRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const onAfterRefreshRef = useRef(onAfterRefresh);
  onAfterRefreshRef.current = onAfterRefresh;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runRefresh = useCallback(async () => {
    if (!workspaceId || !canRefresh || inFlightRef.current) return;
    inFlightRef.current = true;
    if (mountedRef.current) setRefreshingSeatPreview(true);
    try {
      await refreshAction({ workspaceId });
    } catch {
      // Best-effort: SeatCostNotice remains visible with a manual Refresh button.
    } finally {
      try {
        await onAfterRefreshRef.current?.();
      } catch {
        // Ignore secondary refresh errors so the UI unlocks cleanly.
      }
      inFlightRef.current = false;
      if (mountedRef.current) setRefreshingSeatPreview(false);
    }
  }, [canRefresh, refreshAction, workspaceId]);

  useEffect(() => {
    if (!enabled || !canRefresh || !workspaceId) return;
    if (!needsSeatInvitePreviewRefresh(preview)) return;
    if (autoAttemptedWorkspaceRef.current === workspaceId) return;
    autoAttemptedWorkspaceRef.current = workspaceId;
    void runRefresh();
  }, [canRefresh, enabled, preview, runRefresh, workspaceId]);

  const refreshSeatPreview = useCallback(() => {
    void runRefresh();
  }, [runRefresh]);

  return {
    refreshSeatPreview: canRefresh ? refreshSeatPreview : undefined,
    refreshingSeatPreview,
  };
}
