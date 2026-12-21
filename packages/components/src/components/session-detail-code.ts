import { lazy } from 'react';

type DetailModule = typeof import('./sessions/session-detail');

let loading: Promise<DetailModule> | undefined;
let prepared: DetailModule | undefined;
let LazyDetail = lazy(preloadSessionDetail);

export function preloadSessionDetail(): Promise<DetailModule> {
  return (loading ??= import('./sessions/session-detail').then(
    (module) => {
      prepared = module;
      return module;
    },
    (error: unknown) => {
      loading = undefined;
      // React.lazy also caches its rejection; the next route entry needs a fresh type.
      LazyDetail = lazy(preloadSessionDetail);
      throw error;
    }
  ));
}

export function getSessionDetailComponent() {
  return prepared?.default ?? LazyDetail;
}
