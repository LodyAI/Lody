import { Navigate, createFileRoute } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { lazy, useEffect, useRef } from 'react';
import { mobileWorkspaceBaseContextAtom } from '@/atoms';
import { todayPinnedAtom, todayPinnedTargetAtom } from '@/atoms/sidebar-state';
import { todayRouteOutcome, validateTodaySearch } from '@/components/today/today-stream';
import { useIsCompactDesktop, useIsMobile } from '@/hooks/use-mobile';
import { RouteSuspense } from '@/components/route-suspense';
import { loadTodayPage, peekTodayPage } from '@/lib/workspace-route-code';

const LazyTodayPage = lazy(loadTodayPage);

export const Route = createFileRoute('/$workspaceName/_auth/today')({
  validateSearch: validateTodaySearch,
  component: TodayRoute,
});

function TodayRoute() {
  const TodayPage = useRef(peekTodayPage() ?? LazyTodayPage).current;
  const pinned = useAtomValue(todayPinnedAtom);
  const { workspaceName } = Route.useParams();
  const search = Route.useSearch();
  const compact = useIsCompactDesktop();
  const isMobile = useIsMobile();
  const setPinnedTarget = useSetAtom(todayPinnedTargetAtom);
  const setMobileBaseContext = useSetAtom(mobileWorkspaceBaseContextAtom);
  const outcome = todayRouteOutcome({ pinned, compact: compact || isMobile });
  useEffect(() => {
    // Pinned beside the sidebar: the column shows the requested day instead.
    if (outcome === 'to-column') {
      setPinnedTarget({
        ...(search.member ? { member: search.member } : {}),
        ...(search.date ? { date: search.date } : {}),
        ...(search.focus ? { focus: search.focus } : {}),
      });
    }
  }, [outcome, search.date, search.focus, search.member, setPinnedTarget]);
  useEffect(() => {
    if (!isMobile || outcome !== 'page') return;
    setMobileBaseContext((prev) => ({
      ...prev,
      returnToToday: {
        ...(search.member ? { member: search.member } : {}),
        ...(search.date ? { date: search.date } : {}),
        ...(search.focus ? { focus: search.focus } : {}),
      },
    }));
  }, [isMobile, outcome, search.date, search.focus, search.member, setMobileBaseContext]);
  if (outcome !== 'page') {
    return <Navigate to="/$workspaceName/chat" params={{ workspaceName }} replace />;
  }
  // Mobile keeps Today mounted in MobileWorkspaceStack beneath open sessions.
  if (isMobile) {
    return null;
  }
  return (
    <RouteSuspense>
      <TodayPage memberId={search.member} anchorDate={search.date} focus={search.focus} />
    </RouteSuspense>
  );
}
