import { lazy } from 'react';

type PinnedColumnModule = { default: typeof import('./today-pinned-column').TodayPinnedColumn };

let loading: Promise<PinnedColumnModule> | undefined;
let prepared: PinnedColumnModule | undefined;
let LazyTodayPinnedColumn = lazy(preloadTodayPinnedColumn);

export function preloadTodayPinnedColumn(): Promise<PinnedColumnModule> {
  return (loading ??= import('./today-pinned-column').then(
    (module) => {
      const resolved: PinnedColumnModule = { default: module.TodayPinnedColumn };
      prepared = resolved;
      return resolved;
    },
    (error: unknown) => {
      loading = undefined;
      // React.lazy also caches its rejection; the next pin needs a fresh type.
      LazyTodayPinnedColumn = lazy(preloadTodayPinnedColumn);
      throw error;
    }
  ));
}

export function getTodayPinnedColumnComponent() {
  return prepared?.default ?? LazyTodayPinnedColumn;
}
