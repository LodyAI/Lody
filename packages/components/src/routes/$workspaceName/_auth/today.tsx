import { Navigate, createFileRoute } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { lazy, useEffect } from 'react';
import { mobileWorkspaceBaseContextAtom } from '@/atoms';
import { todayFeatureEnabledAtom } from '@/atoms/settings';
import { todayPinnedAtom, todayPinnedTargetAtom } from '@/atoms/sidebar-state';
import { todayRouteOutcome, validateTodaySearch } from '@/components/today/today-stream';
import { useIsCompactDesktop, useIsMobile } from '@/hooks/use-mobile';
import { RouteSuspense } from '@/components/route-suspense';

const LazyTodayPage = lazy(async () => {
  const module = await import('@/components/today/today-page');
  return { default: module.TodayPage };
});

export const Route = createFileRoute('/$workspaceName/_auth/today')({
  validateSearch: validateTodaySearch,
  component: TodayRoute,
});

function TodayRoute() {
  const enabled = useAtomValue(todayFeatureEnabledAtom);
  const pinned = useAtomValue(todayPinnedAtom);
  const { workspaceName } = Route.useParams();
  const search = Route.useSearch();
  const compact = useIsCompactDesktop();
  const isMobile = useIsMobile();
  const setPinnedTarget = useSetAtom(todayPinnedTargetAtom);
  const setMobileBaseContext = useSetAtom(mobileWorkspaceBaseContextAtom);
  const outcome = todayRouteOutcome({ enabled, pinned, compact: compact || isMobile });
  useEffect(() => {
    // Pinned beside the sidebar: the column shows the requested day instead.
    if (outcome === 'to-column') setPinnedTarget({ member: search.member, date: search.date });
  }, [outcome, search.date, search.member, setPinnedTarget]);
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
  // On mobile, `MobileWorkspaceStack` owns the Today surface so opening a
  // conversation keeps Today mounted underneath with its scroll and focus stack.
  if (isMobile) {
    return null;
  }
  return (
    <RouteSuspense>
      <LazyTodayPage memberId={search.member} anchorDate={search.date} focus={search.focus} />
    </RouteSuspense>
  );
}
