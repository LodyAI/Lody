import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import type {
  MachineId,
  MemoryCreateInput,
  MemoryProviderRequest,
  MemoryProviderResponse,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useLodyQueryClient } from '@/lib/query-client';
import { memoryProviderQueryOptions, settingsMachineRpcKeys } from '@/queries/settings';

/** A request minus the provider the hook is already bound to. */
type MemoryProviderCommand =
  | { action: 'list'; fresh: true }
  | { action: 'create' | 'update'; input: MemoryCreateInput }
  | { action: 'connect' | 'disconnect'; targets: string[] }
  | {
      action:
        | 'signIn'
        | 'signInPoll'
        | 'install'
        | 'installPoll'
        | 'uninstall'
        | 'uninstallPoll'
        | 'connectPoll';
    };

const ERROR_RESULT: MemoryProviderResponse = {
  type: 'machine/memory',
  status: 'error',
  memories: [],
};

/** Results belong to one runtime/machine/provider; late replies cannot retarget the UI. */
export function useMemoryProvider(
  machineId: MachineId | null,
  providerId: string,
  enabled: boolean,
  refreshToken = 0
) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = runtime?.workspaceId ?? '';
  const queryClient = useLodyQueryClient();
  const scopeKey = `${workspaceId}:${machineId ?? ''}:${providerId}`;
  const queryKey = useMemo(
    () => settingsMachineRpcKeys.memoryProvider(workspaceId, machineId ?? '', providerId),
    [workspaceId, machineId, providerId]
  );
  const query = useQuery(
    memoryProviderQueryOptions({
      runtime,
      workspaceId,
      machineId,
      providerId,
      enabled,
    }),
    queryClient
  );

  // `generation` keeps the newest reply on screen; `scope` only moves when the
  // hook is retargeted or unmounted. A poll that overtakes the click it watches
  // must not strip that click of its own reply, or the click reads as failed.
  const generation = useRef(0);
  const scope = useRef(0);
  const pendingCommandsByScope = useRef(new Map<string, number>());
  /** The refresh token last read, so only a new click asks for a fresh read. */
  const readToken = useRef(refreshToken);
  const prevRef = useRef({ enabled, queryKey });
  const [commandBusyByScope, setCommandBusyByScope] = useState<Readonly<Record<string, number>>>(
    {}
  );
  const [commandErrorByScope, setCommandErrorByScope] = useState<Readonly<Record<string, true>>>(
    {}
  );

  const request = useCallback(
    async (command?: MemoryProviderCommand) => {
      if (!runtime || !machineId || !enabled) return undefined;
      const current = ++generation.current;
      const owner = scope.current;
      const targetScopeKey = scopeKey;
      const targetQueryKey = queryKey;
      void queryClient.cancelQueries({ queryKey: targetQueryKey, exact: true });
      pendingCommandsByScope.current.set(
        targetScopeKey,
        (pendingCommandsByScope.current.get(targetScopeKey) ?? 0) + 1
      );
      setCommandBusyByScope((prev) => ({
        ...prev,
        [targetScopeKey]: (prev[targetScopeKey] ?? 0) + 1,
      }));
      const params: MemoryProviderRequest = !command
        ? { action: 'list', providerId }
        : 'input' in command
          ? { action: command.action, providerId, input: command.input }
          : 'targets' in command
            ? { action: command.action, providerId, targets: command.targets }
            : 'fresh' in command
              ? { action: 'list', providerId, fresh: true }
              : { action: command.action, providerId };
      let result: MemoryProviderResponse;
      let failed = false;
      try {
        result = await runtime.requestMemoryProvider(machineId, params);
      } catch {
        failed = true;
        result = ERROR_RESULT;
      } finally {
        const nextPending = Math.max(
          0,
          (pendingCommandsByScope.current.get(targetScopeKey) ?? 0) - 1
        );
        if (nextPending === 0) {
          pendingCommandsByScope.current.delete(targetScopeKey);
        } else {
          pendingCommandsByScope.current.set(targetScopeKey, nextPending);
        }
        setCommandBusyByScope((prev) => {
          const nextCount = Math.max(0, (prev[targetScopeKey] ?? 0) - 1);
          if (nextCount === 0) {
            if (!(targetScopeKey in prev)) return prev;
            const { [targetScopeKey]: _, ...rest } = prev;
            return rest;
          }
          return { ...prev, [targetScopeKey]: nextCount };
        });
      }
      if (generation.current === current) {
        if (failed) {
          setCommandErrorByScope((prev) =>
            prev[targetScopeKey] ? prev : { ...prev, [targetScopeKey]: true }
          );
        } else {
          setCommandErrorByScope((prev) => {
            if (!(targetScopeKey in prev)) return prev;
            const { [targetScopeKey]: _, ...rest } = prev;
            return rest;
          });
          queryClient.setQueryData<MemoryProviderResponse>(targetQueryKey, result);
        }
      }
      return scope.current === owner ? result : undefined;
    },
    [enabled, machineId, providerId, queryClient, queryKey, runtime, scopeKey]
  );

  useEffect(() => {
    return () => {
      scope.current++;
      generation.current++;
      setCommandErrorByScope((prev) => {
        if (!(scopeKey in prev)) return prev;
        const { [scopeKey]: _, ...rest } = prev;
        return rest;
      });
    };
  }, [runtime, scopeKey, enabled]);

  // Mark cached state stale only when an active hook is disabled, so re-enabling
  // performs a single list fetch without triggering duplicate RPCs on first enable
  // or losing cache across tab switches.
  useEffect(() => {
    if (prevRef.current.enabled && !enabled) {
      void queryClient.invalidateQueries({
        queryKey: prevRef.current.queryKey,
        exact: true,
        refetchType: 'none',
      });
    }
    prevRef.current = { enabled, queryKey };
  }, [enabled, queryClient, queryKey]);

  useEffect(() => {
    if (readToken.current === refreshToken) return;
    readToken.current = refreshToken;
    if (enabled && runtime && machineId) {
      void request({ action: 'list', fresh: true });
    }
  }, [enabled, machineId, refreshToken, request, runtime]);

  const refetch = query.refetch;
  useEffect(() => {
    if (!enabled || !runtime || !machineId) return undefined;
    const refreshVisible = () => {
      if (
        document.visibilityState === 'visible' &&
        (pendingCommandsByScope.current.get(scopeKey) ?? 0) === 0 &&
        !queryClient.isFetching({ queryKey, exact: true })
      ) {
        setCommandErrorByScope((prev) => {
          if (!(scopeKey in prev)) return prev;
          const { [scopeKey]: _, ...rest } = prev;
          return rest;
        });
        void refetch();
      }
    };
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    const timer = window.setInterval(refreshVisible, 30_000);
    return () => {
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      window.clearInterval(timer);
    };
  }, [enabled, machineId, queryClient, queryKey, refetch, runtime, scopeKey]);

  const active = Boolean(enabled && runtime && machineId);
  const result = !active
    ? undefined
    : commandErrorByScope[scopeKey]
      ? ERROR_RESULT
      : query.isError && query.errorUpdatedAt >= query.dataUpdatedAt
        ? ERROR_RESULT
        : query.data;
  const busy = active && (query.isFetching || (commandBusyByScope[scopeKey] ?? 0) > 0);

  return {
    result,
    busy,
    /** Reads the provider again, the way the page's refresh button does. */
    refresh: () => request(),
    create: (input?: MemoryCreateInput) => request(input ? { action: 'create', input } : undefined),
    update: (input: MemoryCreateInput) => request({ action: 'update', input }),
    /** Agent-connect providers only; `connectPoll` watches the job these start. */
    connect: (targets: string[]) => request({ action: 'connect', targets }),
    disconnect: (targets: string[]) => request({ action: 'disconnect', targets }),
    connectPoll: () => request({ action: 'connectPoll' }),
    /** Opens a browser sign-in; `signInPoll` asks whether it has been approved. */
    signIn: () => request({ action: 'signIn' }),
    signInPoll: () => request({ action: 'signInPoll' }),
    /** Puts the provider on the machine; `installPoll` watches the job land. */
    install: () => request({ action: 'install' }),
    installPoll: () => request({ action: 'installPoll' }),
    /** Removes the provider's global package; `uninstallPoll` watches it go. */
    uninstall: () => request({ action: 'uninstall' }),
    uninstallPoll: () => request({ action: 'uninstallPoll' }),
  };
}
