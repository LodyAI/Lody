import {
  notifyManager,
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
} from '@tanstack/react-query';
import { createElement, useContext, useEffect, useState, type ReactNode } from 'react';

// React 19 batches updates automatically across microtasks; scheduling TanStack
// Query notifications on the microtask queue commits optimistic state before
// the next frame and stays deterministic under fake timers in tests.
notifyManager.setScheduler((callback) => {
  queueMicrotask(callback);
});

/**
 * Default stale window for Machine RPC queries. Keeps tab switches inside
 * settings and recent machine switches instant from cache while mutations
 * update or invalidate exact keys.
 */
export const MACHINE_RPC_DEFAULT_STALE_TIME_MS = 30_000;
export const MACHINE_RPC_DEFAULT_GC_TIME_MS = 5 * 60_000;

export interface CreateLodyQueryClientOptions {
  staleTime?: number;
  gcTime?: number;
}

/**
 * Application QueryClient tuned for Lody's desktop/mobile Machine RPC stack:
 * - No automatic window-focus or browser-online storms against local/E2EE machines
 *   (recovery is owned by WorkspaceRuntime & presence).
 * - No blind retries on typed/long-timeout Machine RPC errors.
 */
export function createLodyQueryClient(options: CreateLodyQueryClientOptions = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: options.staleTime ?? MACHINE_RPC_DEFAULT_STALE_TIME_MS,
        gcTime: options.gcTime ?? MACHINE_RPC_DEFAULT_GC_TIME_MS,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        // Local daemon IPC and LAN/E2EE paths remain reachable when navigator.onLine is false.
        networkMode: 'always',
      },
      mutations: {
        retry: false,
        networkMode: 'always',
      },
    },
  });
}

/**
 * Isolated QueryClient factory for component/unit tests and stories.
 * Preserves cache across unmount/remount within a single test while avoiding
 * cross-test singleton leakage.
 */
export function createTestQueryClient(options: CreateLodyQueryClientOptions = {}): QueryClient {
  return createLodyQueryClient({
    staleTime: options.staleTime ?? 0,
    gcTime: options.gcTime ?? MACHINE_RPC_DEFAULT_GC_TIME_MS,
  });
}

/** Root key prefix for every Machine RPC query so workspace teardown can evict cleanly. */
export const machineRpcKeys = {
  all: ['machine-rpc'] as const,
  workspace: (workspaceId: string) => ['machine-rpc', workspaceId] as const,
  machine: (workspaceId: string, machineId: string) =>
    ['machine-rpc', workspaceId, machineId] as const,
};

/**
 * Returns the ambient QueryClient when inside `QueryClientProvider`, or an
 * isolated fallback client whose cache is cleared on unmount so standalone
 * mounts/tests never leak 5-minute GC timers.
 */
export function useLodyQueryClient(): QueryClient {
  const existing = useContext(QueryClientContext);
  const [fallbackClient] = useState(() =>
    existing ? null : createLodyQueryClient({ gcTime: Infinity })
  );
  useEffect(() => {
    if (!fallbackClient) return undefined;
    return () => {
      fallbackClient.clear();
    };
  }, [fallbackClient]);
  return existing ?? fallbackClient!;
}

/**
 * Ensures a QueryClientProvider is present for standalone mounts (Storybook,
 * isolated dialogs, or unit tests that mount a surface directly without RootApp).
 * Under the real app shell, it is a zero-overhead pass-through.
 */
export function EnsureQueryClientProvider({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext);
  const client = useLodyQueryClient();
  if (existing) {
    return children;
  }
  return createElement(QueryClientProvider, { client }, children);
}
