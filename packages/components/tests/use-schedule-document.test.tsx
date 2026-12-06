// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { activeWorkspaceRuntimeAtom } from '../src/atoms/runtime';
import { useScheduleDocument } from '../src/hooks/use-schedules';

const scope = vi.hoisted(() => ({ workspaceId: 'workspace-a', enabled: true }));
vi.mock('../src/atoms/runtime', async () => {
  const { atom } = await import('jotai');
  return { activeWorkspaceRuntimeAtom: atom(null) };
});
vi.mock('../src/hooks/use-resolved-workspace-scope', () => ({
  useResolvedWorkspaceScope: () => scope,
}));
vi.mock('../src/lib/client-log', () => ({ recordClientError: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function documentHarness(cached: unknown, firstSynced: Promise<void>) {
  const listeners = new Set<() => void>();
  let current = cached;
  const runtime = {
    workspaceId: 'workspace-a',
    acquireScheduleStore: async () => ({
      roomId: 'schedule-a',
      firstSynced,
      getState: () => current,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      dispose() {},
      waitUntilSynced: async () => {},
    }),
    releaseScheduleStoreRef: () => {},
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    replace: (value: unknown) => {
      current = value;
      listeners.forEach((listener) => listener());
    },
  };
}

function DocumentHost({ onValue }: { onValue: (value: unknown) => void }) {
  onValue(useScheduleDocument('schedule-a'));
  return null;
}

describe('Schedule document readiness', () => {
  let root: Root;
  let container: HTMLDivElement;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    store = createStore();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('stays not ready on a cached replica until the first sync lands', async () => {
    const hydrate = deferred();
    const stale = { definition: { activationId: 'stale' } };
    const harness = documentHarness(stale, hydrate.promise);
    const seen: Array<{ ready: boolean; document: unknown }> = [];
    await act(async () => {
      store.set(activeWorkspaceRuntimeAtom, harness.runtime);
      root.render(
        <Provider store={store}>
          <DocumentHost onValue={(value) => seen.push(value as never)} />
        </Provider>
      );
    });
    await act(async () => {});
    expect(seen.at(-1)).toMatchObject({ ready: false, document: stale });
    const fresh = { definition: { activationId: 'fresh' } };
    await act(async () => {
      harness.replace(fresh);
      hydrate.resolve();
    });
    expect(seen.at(-1)).toMatchObject({ ready: true, document: fresh });
  });

  it('stays unavailable rather than mounting a stale replica after the sync wait times out', async () => {
    vi.useFakeTimers();
    const stale = { definition: { activationId: 'stale' } };
    const harness = documentHarness(stale, new Promise<void>(() => {}));
    const seen: Array<{ ready: boolean; syncTimedOut: boolean; document: unknown }> = [];
    await act(async () => {
      store.set(activeWorkspaceRuntimeAtom, harness.runtime);
      root.render(
        <Provider store={store}>
          <DocumentHost onValue={(value) => seen.push(value as never)} />
        </Provider>
      );
    });
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await act(async () => {});
    expect(seen.at(-1)).toMatchObject({
      ready: false,
      syncTimedOut: true,
      document: null,
    });
  });
});
