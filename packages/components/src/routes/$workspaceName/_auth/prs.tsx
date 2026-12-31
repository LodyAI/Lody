import { createFileRoute } from '@tanstack/react-router';
import { lazy, useRef } from 'react';
import { RouteSuspense } from '@/components/route-suspense';
import { parsePrOverviewSearch } from '@/components/prs/pr-overview-view';
import { loadPrOverviewView, peekPrOverviewView } from '@/lib/workspace-route-code';

const LazyPrOverviewView = lazy(loadPrOverviewView);

export const Route = createFileRoute('/$workspaceName/_auth/prs')({
  component: PullRequestsRoute,
  validateSearch: parsePrOverviewSearch,
});

function PullRequestsRoute() {
  const PrOverviewView = useRef(peekPrOverviewView() ?? LazyPrOverviewView).current;
  return (
    <RouteSuspense>
      <PrOverviewView />
    </RouteSuspense>
  );
}
