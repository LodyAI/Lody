import { useQueries } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import {
  mcpConnectionFingerprint,
  type McpAuthenticationResult,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { userAtom } from '@/atoms';
import { useLodyQueryClient } from '@/lib/query-client';
import {
  mcpAuthStatusQueryOptions,
  mcpToolsQueryOptions,
  settingsMachineRpcKeys,
} from '@/queries/settings';
import type { McpToolProbe } from './mcp-row-state';

type Probe = { tools?: McpToolProbe; authentication?: McpAuthenticationResult };

/** Probes belong to one connection: editing it starts from nothing. */
const probeKey = (entry: WorkspaceMcpServerMeta) =>
  `${entry.id}:${mcpConnectionFingerprint(entry.connection)}`;

/**
 * What this window learned from its own daemon about each entry: sign-in state
 * and tool listings. Sign-in lives in this machine's vault, so each entry's
 * status is asked once rather than trusted from an older published row.
 * Query keys are scoped by workspace, machine, user, server and connection
 * fingerprint so context changes isolate replies automatically.
 */
export function useLocalMcpProbes(servers: readonly WorkspaceMcpServerMeta[]) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const userId = useAtomValue(userAtom)?.id;
  const workspaceId = runtime?.workspaceId ?? '';
  const queryClient = useLodyQueryClient();

  const authQueries = useQueries(
    {
      queries: servers.map((server) =>
        mcpAuthStatusQueryOptions({
          runtime,
          workspaceId,
          machineId: localMachineId,
          requesterUserId: userId,
          server,
          enabled: Boolean(
            runtime && localMachineId && userId && server.connection?.authentication === 'local'
          ),
        })
      ),
    },
    queryClient
  );

  const toolQueries = useQueries(
    {
      queries: servers.map((server) =>
        mcpToolsQueryOptions({
          runtime,
          workspaceId,
          machineId: localMachineId,
          requesterUserId: userId,
          server,
          enabled: false,
        })
      ),
    },
    queryClient
  );

  const probeByKey = useMemo(() => {
    const map = new Map<string, Probe>();
    for (let index = 0; index < servers.length; index += 1) {
      const server = servers[index]!;
      const authQuery = authQueries[index];
      const toolQuery = toolQueries[index];
      const tools: McpToolProbe | undefined = toolQuery?.isFetching
        ? { status: 'loading' }
        : toolQuery?.isError
          ? { status: 'error' }
          : toolQuery?.data;
      const authentication = authQuery?.data;
      if (tools !== undefined || authentication !== undefined) {
        map.set(probeKey(server), {
          ...(tools !== undefined ? { tools } : {}),
          ...(authentication !== undefined ? { authentication } : {}),
        });
      }
    }
    return map;
  }, [authQueries, servers, toolQueries]);

  const reachable = Boolean(runtime && localMachineId);

  /** Lists the entry's tools on this machine; on failure, asks why. */
  const check = useCallback(
    async (entry: WorkspaceMcpServerMeta) => {
      if (!runtime || !localMachineId || !entry.connection) return;
      try {
        await queryClient.fetchQuery({
          ...mcpToolsQueryOptions({
            runtime,
            workspaceId,
            machineId: localMachineId,
            requesterUserId: userId,
            server: entry,
            enabled: true,
          }),
          staleTime: 0,
        });
      } catch {
        if (userId) {
          await queryClient
            .fetchQuery({
              ...mcpAuthStatusQueryOptions({
                runtime,
                workspaceId,
                machineId: localMachineId,
                requesterUserId: userId,
                server: entry,
                enabled: true,
              }),
              staleTime: 0,
            })
            .catch(() => undefined);
        }
      }
    },
    [localMachineId, queryClient, runtime, userId, workspaceId]
  );

  const setAuthentication = useCallback(
    (entry: WorkspaceMcpServerMeta, status: McpAuthenticationResult) => {
      if (!localMachineId || !userId) return;
      if (status.status === 'error' && status.reason === 'connection_failed') return;
      const key = settingsMachineRpcKeys.mcpAuthStatus(
        workspaceId,
        localMachineId,
        userId,
        entry.id,
        mcpConnectionFingerprint(entry.connection)
      );
      if (Object.is(queryClient.getQueryData<McpAuthenticationResult>(key), status)) return;
      queryClient.setQueryData(key, status);
    },
    [localMachineId, queryClient, userId, workspaceId]
  );

  return {
    reachable,
    probe: (entry: WorkspaceMcpServerMeta): Probe => probeByKey.get(probeKey(entry)) ?? {},
    check,
    setAuthentication,
  };
}
