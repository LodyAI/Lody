import type { RegisteredRouter } from '@tanstack/react-router';
import { preloadSessionDetail } from '@/components/session-detail-code';

function createPreloadableComponent<T>(importer: () => Promise<{ default: T }>): {
  load: () => Promise<{ default: T }>;
  peek: () => T | undefined;
} {
  let loading: Promise<{ default: T }> | undefined;
  let prepared: T | undefined;
  return {
    load: () =>
      (loading ??= importer().then(
        (module) => {
          prepared = module.default;
          return module;
        },
        (error: unknown) => {
          loading = undefined;
          throw error;
        }
      )),
    peek: () => prepared,
  };
}

const todayPage = createPreloadableComponent(() =>
  import('@/components/today/today-page').then(({ TodayPage }) => ({ default: TodayPage }))
);
const archiveView = createPreloadableComponent(() =>
  import('@/components/archive/archive-view').then(({ ArchiveView }) => ({ default: ArchiveView }))
);
const prOverviewView = createPreloadableComponent(() =>
  import('@/components/prs/pr-overview-view').then(({ PrOverviewView }) => ({
    default: PrOverviewView,
  }))
);

export const loadTodayPage = todayPage.load;
export const peekTodayPage = todayPage.peek;

export const loadArchiveView = archiveView.load;
export const peekArchiveView = archiveView.peek;

export const loadAnnualReviewDialog = () =>
  import('@/components/annual-review/annual-review-dialog').then(({ AnnualReviewDialog }) => ({
    default: AnnualReviewDialog,
  }));

export const loadPrOverviewView = prOverviewView.load;
export const peekPrOverviewView = prOverviewView.peek;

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
