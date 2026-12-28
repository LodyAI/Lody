import type { RegisteredRouter } from '@tanstack/react-router';
import { preloadSessionDetail } from '@/components/session-detail-code';

export const loadTodayPage = () =>
  import('@/components/today/today-page').then(({ TodayPage }) => ({ default: TodayPage }));

export const loadArchiveView = () =>
  import('@/components/archive/archive-view').then(({ ArchiveView }) => ({ default: ArchiveView }));

export const loadAnnualReviewDialog = () =>
  import('@/components/annual-review/annual-review-dialog').then(({ AnnualReviewDialog }) => ({
    default: AnnualReviewDialog,
  }));

export const loadPrOverviewView = () =>
  import('@/components/prs/pr-overview-view').then(({ PrOverviewView }) => ({
    default: PrOverviewView,
  }));

export function* workspaceRouteCode(router: RegisteredRouter): Iterable<() => Promise<unknown>> {
  yield preloadSessionDetail;
  yield loadTodayPage;
  yield loadArchiveView;
  yield loadAnnualReviewDialog;
  yield loadPrOverviewView;
  for (const route of Object.values(router.routesById)) {
    // Import the registered module without starting a route match or caching a failed match.
    if (route.lazyFn) yield route.lazyFn;
    // Auto-split route components need no .lazy.tsx file.
    for (const key of [
      'component',
      'pendingComponent',
      'errorComponent',
      'notFoundComponent',
    ] as const) {
      const preload = route.options[key]?.preload;
      if (preload) yield preload;
    }
  }
}
