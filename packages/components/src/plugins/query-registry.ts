import type { QueryResult, ReadonlyJsonValue } from '@lody/plugin-sdk/client';
import { pluginQueryCacheKey, type PluginQueryCacheKey } from './identity';

const DEFAULT_MAX_IDLE_ENTRIES = 64;

interface ActiveQuery {
  id: string;
  target: string;
  hasSubscribers: () => boolean;
  refresh: () => void;
  close: () => void;
}

export class PluginQueryRegistry {
  private readonly entries = new Map<PluginQueryCacheKey, ActiveQuery>();
  private readonly idleOrder = new Set<PluginQueryCacheKey>();
  private readonly invalidationListeners = new Set<(id?: string, target?: string) => void>();

  constructor(
    private readonly signal: AbortSignal,
    private readonly maxIdleEntries = DEFAULT_MAX_IDLE_ENTRIES
  ) {
    signal.addEventListener(
      'abort',
      () => {
        for (const q of this.entries.values()) q.close();
        this.entries.clear();
        this.idleOrder.clear();
        this.invalidationListeners.clear();
      },
      { once: true }
    );
  }

  onInvalidate(listener: (id?: string, target?: string) => void): () => void {
    if (this.signal.aborted) return () => {};
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  private markIdle(key: PluginQueryCacheKey): void {
    this.idleOrder.delete(key);
    this.idleOrder.add(key);
    while (this.idleOrder.size > this.maxIdleEntries) {
      const oldest = this.idleOrder.values().next().value;
      if (oldest === undefined) break;
      this.idleOrder.delete(oldest);
      const entry = this.entries.get(oldest);
      if (entry && !entry.hasSubscribers()) {
        entry.close();
        this.entries.delete(oldest);
      }
    }
  }

  query<T>(
    id: string,
    scope: string,
    target: string,
    input: ReadonlyJsonValue,
    fetch: (signal: AbortSignal) => Promise<T>
  ) {
    const key = pluginQueryCacheKey(id, scope, target, input);
    type Handle = {
      getSnapshot: () => QueryResult<T>;
      subscribe: (listener: () => void) => () => void;
    };
    const prior = this.entries.get(key) as (ActiveQuery & Handle) | undefined;
    if (prior) return prior;

    let snapshot: QueryResult<T> = { status: 'loading' };
    let current: AbortController | undefined;
    const listeners = new Set<() => void>();

    function update(next: QueryResult<T>) {
      snapshot = next;
      for (const listener of listeners) listener();
    }

    const refresh = () => {
      if (!listeners.size || this.signal.aborted) return;
      current?.abort();
      const controller = new AbortController();
      current = controller;
      if (snapshot.status !== 'ready') update({ status: 'loading' });
      void Promise.resolve()
        .then(() => {
          controller.signal.throwIfAborted();
          return fetch(controller.signal);
        })
        .then(
          (data) => {
            if (!controller.signal.aborted) update({ status: 'ready', data, refresh });
          },
          (error) => {
            if (controller.signal.aborted) return;
            const code = error?.code;
            if (code === 'forbidden' || code === 'machine_offline' || code === 'not_found')
              update({ status: 'unavailable', reason: code, refresh });
            else update({ status: 'error', message: String(error), refresh });
          }
        );
    };

    const entry: ActiveQuery & Handle = {
      id,
      target,
      hasSubscribers: () => listeners.size > 0,
      refresh,
      close: () => {
        current?.abort();
        listeners.clear();
      },
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        if (this.signal.aborted) return () => {};
        this.idleOrder.delete(key);
        if (!this.entries.has(key)) {
          this.entries.set(key, entry);
        }
        listeners.add(listener);
        if (listeners.size === 1) refresh();
        return () => {
          listeners.delete(listener);
          if (!listeners.size) {
            current?.abort();
            if (!this.signal.aborted) {
              this.markIdle(key);
            }
          }
        };
      },
    };

    if (!this.signal.aborted) {
      this.entries.set(key, entry);
      this.markIdle(key);
    }
    return entry;
  }

  invalidate(id: string, target?: string) {
    for (const q of this.entries.values()) {
      if (q.id === id && (target === undefined || target === q.target)) q.refresh();
    }
    for (const listener of this.invalidationListeners) {
      listener(id, target);
    }
  }

  /** Machine invalidations carry no client-side target key; refresh every cached query. */
  invalidateAll() {
    for (const q of this.entries.values()) q.refresh();
    for (const listener of this.invalidationListeners) {
      listener();
    }
  }
}
