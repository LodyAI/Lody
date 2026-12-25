import { createFileRoute } from '@tanstack/react-router';
import { lazy } from 'react';
import { RouteSuspense } from '@/components/route-suspense';
import { loadAnnualReviewPage } from '@/lib/workspace-route-code';

const LazyAnnualReviewPage = lazy(loadAnnualReviewPage);

export const Route = createFileRoute('/$workspaceName/_auth/annual-review')({
  validateSearch: (search: Record<string, unknown>): { year?: number } => {
    const raw = search.year;
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    if (Number.isInteger(parsed) && parsed >= 2020 && parsed <= 2100) {
      return { year: parsed };
    }
    return {};
  },
  component: AnnualReviewRoute,
});

function AnnualReviewRoute() {
  const { year } = Route.useSearch();
  return (
    <RouteSuspense>
      <LazyAnnualReviewPage initialYear={year} />
    </RouteSuspense>
  );
}
