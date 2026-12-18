import { useCallback } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { pendingDesktopScheduleModalAtom } from '@/atoms/schedules';
import { useIsMobile } from './use-mobile';

/**
 * Single entry point for opening a schedule (or `'new'`) from anywhere in the app.
 *
 * Desktop (non-mobile): schedule detail is a modal over `/$workspaceName/schedules` —
 * hand off the schedule id via `pendingDesktopScheduleModalAtom` and navigate to
 * `/$workspaceName/schedules` only when not already there (so `/schedules/$scheduleId`
 * never occupies router history and `/schedules` is never duplicated).
 *
 * Mobile: schedule detail remains a pushed full-page route.
 */
export function useOpenSchedule() {
  const isMobile = useIsMobile();
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const setPendingDesktopModal = useSetAtom(pendingDesktopScheduleModalAtom);

  const openSchedule = useCallback(
    (scheduleId: string) => {
      if (!workspaceSlug) return;

      if (isMobile) {
        void router.navigate({
          to: '/$workspaceName/schedules/$scheduleId',
          params: { workspaceName: workspaceSlug, scheduleId },
        });
        return;
      }

      setPendingDesktopModal({ workspaceName: workspaceSlug, scheduleId });
      const currentPath = router.state.location.pathname.replace(/\/+$/, '');
      const schedulesPath = `/${workspaceSlug}/schedules`;
      const encodedSchedulesPath = `/${encodeURIComponent(workspaceSlug)}/schedules`;
      if (currentPath !== schedulesPath && currentPath !== encodedSchedulesPath) {
        void router.navigate({
          to: '/$workspaceName/schedules',
          params: { workspaceName: workspaceSlug },
        });
      }
    },
    [isMobile, router, setPendingDesktopModal, workspaceSlug]
  );

  return { openSchedule };
}
