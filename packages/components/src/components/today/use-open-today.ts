import { useNavigate } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { useCallback } from 'react';
import { todayPinnedAtom, todayPinnedTargetAtom } from '@/atoms/sidebar-state';
import { useIsCompactDesktop, useIsMobile } from '@/hooks/use-mobile';
import type { TodayFocus } from '@lody/shared';
import { todayRouteOutcome } from './today-stream';

/**
 * Opens a member's day. While Today is pinned beside the sidebar of this
 * workspace the column shows it and the main area stays where it is; otherwise
 * the Today page opens. An empty target means today, the viewer's own page.
 * Behavior: specs/today-outline.md (Entry and surfaces).
 */
export function useOpenToday(): (input: {
  workspaceSlug: string;
  /** The day belongs to the workspace this window shows. */
  sameWorkspace: boolean;
  member?: string;
  date?: string;
  focus?: TodayFocus;
}) => void {
  const navigate = useNavigate();
  const pinned = useAtomValue(todayPinnedAtom);
  const compact = useIsCompactDesktop();
  const isMobile = useIsMobile();
  const setPinnedTarget = useSetAtom(todayPinnedTargetAtom);
  return useCallback(
    ({ workspaceSlug, sameWorkspace, member, date, focus }) => {
      const target = {
        ...(member ? { member } : {}),
        ...(date ? { date } : {}),
        ...(focus ? { focus } : {}),
      };
      if (
        sameWorkspace &&
        todayRouteOutcome({ pinned, compact: compact || isMobile }) === 'to-column'
      ) {
        setPinnedTarget(target);
        return;
      }
      void navigate({
        to: '/$workspaceName/today',
        params: { workspaceName: workspaceSlug },
        search: target,
      });
    },
    [compact, isMobile, navigate, pinned, setPinnedTarget]
  );
}
