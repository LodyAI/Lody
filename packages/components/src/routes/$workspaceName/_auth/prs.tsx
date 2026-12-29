import { createFileRoute } from '@tanstack/react-router';
import { lazy } from 'react';
import { RouteSuspense } from '@/components/route-suspense';
import { parsePrOverviewSearch } from '@/components/prs/pr-overview-view';
import { loadPrOverviewView } from '@/lib/workspace-route-code';

const LazyPrOverviewView = lazy(loadPrOverviewView);

export const Route = createFileRoute('/$workspaceName/_auth/prs')({
  component: PullRequestsRoute,
  validateSearch: parsePrOverviewSearch,
});

function PullRequestsRoute() {
  return (
    <RouteSuspense>
      <LazyPrOverviewView />
    </RouteSuspense>
  );
}
